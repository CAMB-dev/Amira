import { statSync } from "node:fs"
import { type ProviderAuth, ProviderAuthError } from "@amira/ai"
import { type FileLock, waitFileLock } from "@amira/core"
import { ChatgptAuthError, ChatgptOAuth, hasPlanScope, type OAuthOptions, type TokenSet } from "./oauth.ts"
import {
  type ChatgptAccount,
  type ChatgptAuth,
  hasTokens,
  readChatgptAuth,
  rememberedOf,
  sameEmail,
  updateChatgptAuth,
} from "./store.ts"

/** Refresh this long before the access token expires. */
export const REFRESH_MARGIN_MS = 5 * 60_000
/** The machine-wide refresh lock: taken over when its holder stops renewing it for this long. */
const LOCK_STALE_MS = 60_000
const LOCK_HEARTBEAT_MS = 10_000
const LOCK_WAIT_MS = 45_000
/** How long a rotated token set keeps being written before it is only held in memory. */
const TOKEN_WRITE_MS = 10_000

const signInAgain = (label?: string) =>
  `sign in again with /provider chatgpt or amira provider login chatgpt${label ? ` ${label}` : ""}`

/** A registration as lists show it; never with tokens. */
export interface ChatgptAccountInfo {
  /** The registration's issued client id; stable, and distinct per account and workspace. */
  id: string
  email?: string
  name?: string
  active: boolean
  /** The sign-in no longer works (it was refused): sign in again to use it. */
  signedOut: boolean
}

/** A registration signed out of: not an account any more, but signing in again reuses it. */
export interface ChatgptRememberedInfo {
  /** Its issued client id. */
  id: string
  email?: string
  lastSignedInAt?: number
}

/** What a sign-in is for: a listed account, or a remembered registration (`remembered`). */
export interface ChatgptLoginTarget {
  id: string
  email?: string
  remembered: boolean
}

export interface ChatgptAccountsOptions extends OAuthOptions {
  /** auth.json. */
  file: string
  /** Makes auth.json private on Windows after a write (restrictToCurrentUser); warnings come back. */
  restrict?: (file: string) => Promise<string | undefined>
  /** Writes the entry (default updateChatgptAuth); tests make it fail. */
  update?: typeof updateChatgptAuth
}

export interface ChatgptLoginOptions {
  /** Signs in again this account or remembered registration (by email, name or id). */
  account?: string
  /** Registers a new account even when one is signed out or remembered. */
  new?: boolean
  openUrl: (url: string) => void | Promise<void>
  onUrl?: (url: string) => void
  timeoutMs?: number
  signal?: AbortSignal
}

export interface ChatgptLoginResult {
  account: ChatgptAccountInfo
  /** Show the one-time "You're using your ChatGPT plan" notice (then call noticeShown). */
  firstUse: boolean
  warnings: string[]
}

/** Tokens newer than auth.json holds (its write failed), and the refresh token they replaced. */
interface Unsaved {
  from: string
  account: ChatgptAccount
}

/** Callback errors after which a pending registration is not tried again. */
const BAD_CLIENT = new Set(["client_mismatch", "invalid_client", "unauthorized_client"])

/**
 * The ChatGPT sign-ins in auth.json: signing in and out, picking the registration requests
 * use, and access tokens refreshed under a lock shared by every Amira process on the machine.
 */
export class ChatgptAccounts {
  readonly oauth: ChatgptOAuth
  readonly file: string
  readonly #now: () => number
  readonly #restrict: ChatgptAccountsOptions["restrict"]
  readonly #write: typeof updateChatgptAuth
  readonly #refreshing = new Map<string, Promise<string>>()
  readonly #unsaved = new Map<string, Unsaved>()
  /** The save of unsaved tokens in flight per registration; saves run one after another. */
  readonly #saving = new Map<string, Promise<boolean>>()
  /** The access token last handed out per registration, to tell which one a rejection is about. */
  readonly #handed = new Map<string, string>()
  #cache: { stamp: string; auth: ChatgptAuth | undefined } | undefined
  /** The last write's permission fix (Windows), for its warning. */
  #restricted: Promise<string | undefined> = Promise.resolve(undefined)

  constructor(opts: ChatgptAccountsOptions) {
    this.file = opts.file
    this.oauth = new ChatgptOAuth(opts)
    this.#now = opts.now ?? Date.now
    this.#restrict = opts.restrict
    this.#write = opts.update ?? updateChatgptAuth
  }

  /** auth.json's entry; parsed again only when the file changed. */
  read(): ChatgptAuth | undefined {
    let stamp: string
    try {
      const st = statSync(this.file)
      stamp = `${st.mtimeMs}:${st.size}:${st.ino}`
    } catch {
      this.#cache = undefined
      return undefined
    }
    if (this.#cache?.stamp === stamp) return this.#cache.auth
    const auth = readChatgptAuth(this.file)
    this.#cache = { stamp, auth }
    return auth
  }

  list(): ChatgptAccountInfo[] {
    const auth = this.#tryRead()
    if (!auth) return []
    return Object.entries(auth.accounts).map(([id, a]) => info(id, this.#effective(id, a)!, auth.active))
  }

  active(): ChatgptAccountInfo | undefined {
    return this.list().find((a) => a.active)
  }

  /** Registrations signed out of, which a sign-in can reuse; most recently signed in first. */
  remembered(): ChatgptRememberedInfo[] {
    const auth = this.#tryRead()
    if (!auth) return []
    return Object.values(auth.remembered)
      .map((r) => ({
        id: r.clientId,
        ...(r.email ? { email: r.email } : {}),
        ...(r.lastSignedInAt !== undefined ? { lastSignedInAt: r.lastSignedInAt } : {}),
      }))
      .sort((a, b) => (b.lastSignedInAt ?? 0) - (a.lastSignedInAt ?? 0))
  }

  /** The account a selector (email, name or id) names; throws when none or several do. */
  find(selector: string): ChatgptAccountInfo {
    const all = this.list()
    const matches = matching(all, selector)
    if (matches.length === 1) return matches[0]!
    if (!matches.length) throw new Error(`no ChatGPT account "${selector}"; accounts: ${labels(all)}`)
    throw new Error(`"${selector}" names several ChatGPT accounts; use its id: ${labels(matches)}`)
  }

  /** Makes a saved registration the one requests use. */
  async use(selector: string): Promise<ChatgptAccountInfo> {
    const target = this.find(selector)
    await this.#update((auth) => ({ ...auth, active: target.id }))
    return { ...target, active: true }
  }

  /**
   * Which registration a sign-in is for. `account` names an account, else a remembered
   * registration (by email or id). Without it: the active account when its sign-in no longer
   * works, else the only such account, else the only remembered registration; none (register
   * anew) otherwise. Several accounts whose sign-in no longer works need a name, or `new`.
   */
  loginTarget(opts: { account?: string; new?: boolean } = {}): ChatgptLoginTarget | undefined {
    const all = this.list()
    const remembered = this.remembered()
    const asTarget = (a: ChatgptAccountInfo | ChatgptRememberedInfo, r: boolean): ChatgptLoginTarget => ({
      id: a.id,
      ...(a.email ? { email: a.email } : {}),
      remembered: r,
    })
    if (opts.account) {
      const selector = opts.account
      const accounts = matching(all, selector)
      if (accounts.length === 1) return asTarget(accounts[0]!, false)
      if (accounts.length > 1)
        throw new Error(`"${selector}" names several ChatGPT accounts; use its id: ${labels(accounts)}`)
      const exact = remembered.filter((r) => r.id === selector)
      const known = exact.length ? exact : remembered.filter((r) => sameEmail(r.email, selector))
      if (known.length === 1) return asTarget(known[0]!, true)
      if (known.length > 1)
        throw new Error(`"${selector}" names several earlier ChatGPT sign-ins; use its id: ${labels(known)}`)
      throw new Error(
        `no ChatGPT account "${selector}"; accounts: ${labels(all)}${remembered.length ? `; signed out earlier: ${labels(remembered)}` : ""}`,
      )
    }
    if (opts.new) return undefined
    const active = all.find((a) => a.active)
    if (active?.signedOut) return asTarget(active, false)
    const out = all.filter((a) => a.signedOut)
    if (out.length === 1) return asTarget(out[0]!, false)
    if (out.length > 1) {
      throw new Error(
        `several ChatGPT accounts are signed out (${labels(out)}): name the one to sign in again, or add a new account with --new`,
      )
    }
    return remembered.length === 1 ? asTarget(remembered[0]!, true) : undefined
  }

  async login(opts: ChatgptLoginOptions): Promise<ChatgptLoginResult> {
    const before = await this.#update((auth) => auth)
    const target = this.loginTarget(opts)
    const saved = target && !target.remembered ? before.accounts[target.id] : undefined
    // Signing in again with a remembered registration's client id (re-authorization), not anew.
    const known = target?.remembered ? before.remembered[target.id] : undefined
    const pending = target ? undefined : before.pending
    const clientId = saved?.clientId ?? known?.clientId ?? pending
    const loginHint = saved?.email ?? known?.email
    let signIn: Awaited<ReturnType<ChatgptOAuth["signIn"]>>
    try {
      signIn = await this.oauth.signIn({
        hostId: before.hostId,
        ...(clientId ? { clientId } : {}),
        ...(loginHint ? { loginHint } : {}),
        ...(saved?.idToken && !saved.signedOut ? { idTokenHint: saved.idToken } : {}),
        openUrl: opts.openUrl,
        ...(opts.onUrl ? { onUrl: opts.onUrl } : {}),
        // Kept before the exchange, so a failed exchange does not register Amira again.
        onClientIssued: async (issued) => {
          if (!clientId) await this.#update((auth) => ({ ...auth, pending: issued }))
        },
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      })
    } catch (err) {
      // Only a registration the server says is wrong is dropped; network errors, timeouts and
      // refused codes keep it for the next try.
      if (pending && err instanceof ChatgptAuthError && BAD_CLIENT.has(err.code)) {
        await this.#update(({ pending: _, ...auth }) => auth).catch(() => {})
      }
      if (known && err instanceof ChatgptAuthError && BAD_CLIENT.has(err.code)) {
        await this.#update((auth) => {
          const { [known.clientId]: _, ...remembered } = auth.remembered
          return { ...auth, remembered }
        }).catch(() => {})
      }
      throw err
    }
    const { clientId: issued, claims, tokens } = signIn
    // A sign-in that is not kept gives its fresh refresh token back.
    const abandon = async (message: string): Promise<never> => {
      if (tokens.refreshToken) await this.oauth.revoke(issued, tokens.refreshToken).catch(() => false)
      throw new Error(message)
    }
    if (saved && claims.sub !== saved.sub) {
      await abandon("the browser signed in a different ChatGPT account; nothing was replaced")
    }
    const existing = before.accounts[issued]
    if (!saved && existing && existing.sub !== claims.sub) {
      await abandon(
        "the browser signed in a different ChatGPT account than this registration's; nothing was replaced",
      )
    }
    const planned = hasPlanScope(tokens.scope)
    if (!planned && tokens.refreshToken)
      await this.oauth.revoke(issued, tokens.refreshToken).catch(() => false)
    let after: ChatgptAuth
    try {
      after = await this.#update((auth) => {
        const { pending: _, ...rest } = auth
        const old = auth.accounts[issued]
        const { [issued]: oldRemembered, ...remembered } = auth.remembered
        const base: ChatgptAccount = {
          clientId: issued,
          sub: claims.sub,
          ...(claims.email ? { email: claims.email } : {}),
          ...(claims.name ? { name: claims.name } : {}),
          ...(old?.noticeShown || oldRemembered?.noticeShown ? { noticeShown: true } : {}),
        }
        // Without plan usage only the registration is kept for the next try: a listed account
        // stays listed (signed out), a new or remembered one stays remembered.
        if (!planned) {
          if (old) return { ...rest, accounts: { ...auth.accounts, [issued]: { ...base, signedOut: true } } }
          const kept = {
            ...rememberedOf(base),
            ...(oldRemembered?.lastSignedInAt !== undefined
              ? { lastSignedInAt: oldRemembered.lastSignedInAt }
              : {}),
          }
          return { ...rest, remembered: { ...remembered, [issued]: kept } }
        }
        // Earlier registrations of the same email without tokens are leftovers of signing out
        // and in again: dropped. Ones with tokens (another workspace) stay.
        const accounts: Record<string, ChatgptAccount> = {}
        for (const [id, a] of Object.entries(auth.accounts)) {
          if (id === issued || hasTokens(a) || !sameEmail(a.email, claims.email)) accounts[id] = a
        }
        for (const [id, r] of Object.entries(remembered)) {
          if (sameEmail(r.email, claims.email)) delete remembered[id]
        }
        const account: ChatgptAccount = {
          ...base,
          signedInAt: this.#now(),
          accessToken: tokens.accessToken,
          ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
          ...(tokens.idToken ? { idToken: tokens.idToken } : {}),
          expiresAt: tokens.expiresAt,
          ...(tokens.earliestRefreshAt !== undefined ? { earliestRefreshAt: tokens.earliestRefreshAt } : {}),
          ...(tokens.scope !== undefined ? { scope: tokens.scope } : {}),
        }
        return { ...rest, active: issued, accounts: { ...accounts, [issued]: account }, remembered }
      })
    } catch (err) {
      // Not saved: the fresh sign-in is given back rather than left valid somewhere.
      if (planned && tokens.refreshToken)
        await this.oauth.revoke(issued, tokens.refreshToken).catch(() => false)
      throw err
    }
    this.#unsaved.delete(issued)
    if (!planned) {
      throw new Error(
        "This ChatGPT account has no plan usage available here (it needs ChatGPT Plus or Pro, with plan use allowed); nothing was saved",
      )
    }
    const warning = await this.#restricted
    const account = after.accounts[issued]!
    return {
      account: info(issued, account, after.active),
      firstUse: !account.noticeShown,
      warnings: warning ? [warning] : [],
    }
  }

  /** Records that the one-time plan notice was shown for a registration. */
  async noticeShown(id: string): Promise<void> {
    await this.#update((auth) => {
      const a = auth.accounts[id]
      return a ? { ...auth, accounts: { ...auth.accounts, [id]: { ...a, noticeShown: true } } } : auth
    })
  }

  /**
   * Signs registrations out: revokes their refresh tokens, deletes their tokens and takes them
   * off the account list. Each is remembered (client id, email, last sign-in) so that signing
   * in again reuses it; the host id stays. Local tokens go even when the revocation could not
   * be confirmed; `unconfirmed` lists those accounts. Holds the refresh lock, so no refresh
   * writes tokens back meanwhile.
   */
  async logout(
    selector?: string,
    opts: { all?: boolean } = {},
  ): Promise<{
    signedOut: ChatgptAccountInfo[]
    unconfirmed: ChatgptAccountInfo[]
  }> {
    const targets = opts.all
      ? this.list()
      : selector
        ? [this.find(selector)]
        : this.active()
          ? [this.active()!]
          : []
    if (!targets.length) throw new Error("no ChatGPT account is signed in")
    const lock = await this.#lock()
    try {
      const auth = this.read()
      const unconfirmed: ChatgptAccountInfo[] = []
      for (const t of targets) {
        const a = this.#effective(t.id, auth?.accounts[t.id])
        if (a?.refreshToken) {
          const ok = await this.oauth.revoke(a.clientId, a.refreshToken).catch(() => false)
          if (!ok) unconfirmed.push(t)
        }
      }
      const ids = new Set(targets.map((t) => t.id))
      await this.#update((cur) => {
        const accounts = { ...cur.accounts }
        const remembered = { ...cur.remembered }
        for (const id of ids) {
          const a = accounts[id]
          if (!a) continue
          delete accounts[id]
          remembered[id] = rememberedOf(a)
        }
        const { active, ...rest } = cur
        return { ...rest, ...(active && !ids.has(active) ? { active } : {}), accounts, remembered }
      })
      for (const id of ids) this.#unsaved.delete(id)
      return { signedOut: targets.map((t) => ({ ...t, active: false, signedOut: true })), unconfirmed }
    } finally {
      lock.release()
    }
  }

  /**
   * A registration's access token (default: the active one), refreshed first when it nears
   * expiry or with `force`.
   */
  async token(opts: { force?: boolean; signal?: AbortSignal; account?: string } = {}): Promise<string> {
    opts.signal?.throwIfAborted()
    const auth = this.#tryRead()
    const id = opts.account ?? auth?.active
    const a = id ? this.#effective(id, auth?.accounts[id]) : undefined
    if (!id || !a)
      throw new ProviderAuthError(`Not signed in to ChatGPT; ${signInAgain()}`, "chatgpt_not_signed_in")
    if (a.signedOut || !a.accessToken) throw signedOutError(a)
    if (!opts.force && this.#fresh(a)) {
      // A refresh writes its own tokens; only a token used as it is retries an earlier write.
      if (this.#unsaved.has(id)) void this.#saveUnsaved(id)
      return this.#hand(id, a.accessToken)
    }
    const key = `${id}\n${opts.force ? a.accessToken : ""}`
    let flight = this.#refreshing.get(key)
    if (!flight) {
      // Shared by every caller, so no caller's signal reaches it (one Esc must not lose a token
      // the server already rotated); the request time limit bounds it, callers just stop waiting.
      flight = this.#refresh(id, opts.force ? a.accessToken : undefined).finally(() =>
        this.#refreshing.delete(key),
      )
      this.#refreshing.set(key, flight)
    }
    const token = await abortable(flight, opts.signal)
    return this.#hand(id, token)
  }

  /**
   * The server refused a freshly refreshed token of a registration (default: the active one):
   * it is marked signed out, unless its tokens changed since that token was handed out.
   */
  async rejected(account?: string, token?: string): Promise<void> {
    const id = account ?? this.#tryRead()?.active
    if (!id) return
    const sent = token ?? this.#handed.get(id)
    await this.#markSignedOut(id, sent ? { accessToken: sent } : {})
  }

  /** The provider's credential callback (ai ProviderAuth). */
  providerAuth(): ProviderAuth {
    return {
      ready: () => {
        const auth = this.#tryRead()
        const id = auth?.active
        const a = id ? this.#effective(id, auth.accounts[id]) : undefined
        return Boolean(a?.accessToken && !a.signedOut)
      },
      token: (o) => this.token(o ?? {}),
      rejected: (account, token) => this.rejected(account, token),
      account: () => this.#tryRead()?.active,
      label: (account) => {
        const auth = this.#tryRead()
        const id = account ?? auth?.active
        const a = id ? auth?.accounts[id] : undefined
        return a ? accountLabel({ id: id!, ...a }) : undefined
      },
    }
  }

  #hand(id: string, token: string): string {
    this.#handed.set(id, token)
    return token
  }

  #fresh(a: ChatgptAccount): boolean {
    return a.expiresAt !== undefined && a.expiresAt - this.#now() > REFRESH_MARGIN_MS
  }

  /**
   * A registration with tokens this process got but could not write yet, when auth.json still
   * holds the ones they replaced. Once auth.json has them (or something else), the file wins.
   *
   * Known gap: another Amira process only sees auth.json, so while these are unsaved it may
   * refresh with the spent token on disk, get a terminal error and mark the account signed out
   * (which this process then follows). Saves retrying with backoff keep that window short; a
   * cross-process marker for unsaved tokens was judged not worth its complexity.
   */
  #effective(id: string, disk: ChatgptAccount | undefined): ChatgptAccount | undefined {
    const mine = this.#unsaved.get(id)
    if (!mine || !disk) return disk
    if (disk.signedOut || disk.refreshToken !== mine.from) {
      this.#unsaved.delete(id)
      return disk
    }
    return { ...disk, ...tokensOf(mine.account) }
  }

  #lock(signal?: AbortSignal): Promise<FileLock> {
    return waitFileLock(`${this.file}.chatgpt-refresh.lock`, {
      staleMs: LOCK_STALE_MS,
      heartbeatMs: LOCK_HEARTBEAT_MS,
      waitMs: LOCK_WAIT_MS,
      ...(signal ? { signal } : {}),
    }).catch((err) => {
      signal?.throwIfAborted()
      throw new ProviderAuthError(
        `another Amira process is refreshing the ChatGPT sign-in; try again (${err instanceof Error ? err.message : err})`,
        "chatgpt_busy",
        true,
      )
    })
  }

  /**
   * Refreshes under a machine-wide lock: re-reads auth.json first and uses a token another
   * process refreshed meanwhile, since every refresh replaces the refresh token.
   */
  async #refresh(id: string, rejected: string | undefined): Promise<string> {
    const lock = await this.#lock()
    try {
      const cur = this.#effective(id, this.read()?.accounts[id])
      if (!cur || cur.signedOut || !cur.refreshToken) throw signedOutError(cur)
      if (cur.accessToken && cur.accessToken !== rejected && this.#fresh(cur)) return cur.accessToken
      let tokens: TokenSet
      try {
        tokens = await this.oauth.refresh(cur.clientId, cur.refreshToken)
      } catch (err) {
        if (err instanceof ChatgptAuthError && err.terminal) {
          await this.#markSignedOut(id, { refreshToken: cur.refreshToken })
          throw signedOutError(cur)
        }
        const why = err instanceof Error ? err.message : String(err)
        throw new ProviderAuthError(
          `request failed: could not refresh the ChatGPT sign-in: ${why}`,
          "chatgpt_refresh_failed",
          true,
        )
      }
      const next: ChatgptAccount = {
        ...cur,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken ?? cur.refreshToken,
        expiresAt: tokens.expiresAt,
        ...(tokens.idToken ? { idToken: tokens.idToken } : {}),
        ...(tokens.scope !== undefined ? { scope: tokens.scope } : {}),
        ...(tokens.earliestRefreshAt !== undefined ? { earliestRefreshAt: tokens.earliestRefreshAt } : {}),
      }
      // Held in memory first: the old refresh token no longer works, so these must not be lost.
      // `from` stays what auth.json holds, however many refreshes were not written since.
      const from = this.#unsaved.get(id)?.from ?? cur.refreshToken
      this.#unsaved.set(id, { from, account: next })
      const signedOut = await this.#saveUnsaved(id)
      if (signedOut) throw signedOutError(cur)
      return tokens.accessToken
    } finally {
      lock.release()
    }
  }

  /**
   * Writes tokens held in memory, trying again for a while; they stay in memory (and are used)
   * when the write keeps failing. Saves of one registration run one after another and each
   * attempt writes the newest tokens, so an older save can never land after a newer one.
   * Resolves true when the registration was signed out meanwhile.
   */
  #saveUnsaved(id: string): Promise<boolean> {
    const before = this.#saving.get(id) ?? Promise.resolve(false)
    const run = before.then(() => this.#saveLatest(id))
    this.#saving.set(id, run)
    void run.finally(() => {
      if (this.#saving.get(id) === run) this.#saving.delete(id)
    })
    return run
  }

  async #saveLatest(id: string): Promise<boolean> {
    if (!this.#unsaved.has(id)) return false
    let signedOut = false
    let written: Unsaved | undefined
    try {
      await this.#update(
        (auth) => {
          // Read on every attempt: a refresh meanwhile makes newer tokens the ones to write.
          const mine = this.#unsaved.get(id)
          written = undefined
          const a = auth.accounts[id]
          // Signed out meanwhile, or newer tokens already there: nothing to write.
          if (!a || a.signedOut) {
            signedOut = true
            return auth
          }
          if (!mine || a.refreshToken !== mine.from) return auth
          written = mine
          return { ...auth, accounts: { ...auth.accounts, [id]: { ...a, ...tokensOf(mine.account) } } }
        },
        { retryAll: true, waitMs: TOKEN_WRITE_MS },
      )
      const now = this.#unsaved.get(id)
      if (written && now === written) this.#unsaved.delete(id)
      // Newer tokens came while these were written: they now replace what the file holds.
      else if (written && now) now.from = written.account.refreshToken!
    } catch {
      // Kept in memory; the next token() tries again.
    }
    return signedOut
  }

  /**
   * Marks a registration signed out, after reading auth.json again: not when its tokens are no
   * longer the refused ones (another process refreshed, or the user signed in again).
   */
  async #markSignedOut(id: string, refused: { accessToken?: string; refreshToken?: string }): Promise<void> {
    await this.#update((auth) => {
      const a = this.#effective(id, auth.accounts[id])
      if (!a) return auth
      if (refused.refreshToken && a.refreshToken !== refused.refreshToken) return auth
      if (refused.accessToken && a.accessToken !== refused.accessToken) return auth
      this.#unsaved.delete(id)
      // The ID token stays: it may identify the account at the next sign-in.
      const { accessToken: _a, refreshToken: _r, ...rest } = auth.accounts[id]!
      return { ...auth, accounts: { ...auth.accounts, [id]: { ...rest, signedOut: true } } }
    })
  }

  /** Every write replaces auth.json, so its permissions are fixed again each time. */
  async #update(
    change: (auth: ChatgptAuth) => ChatgptAuth,
    opts: { retryAll?: boolean; waitMs?: number } = {},
  ): Promise<ChatgptAuth> {
    const out = await this.#write(this.file, change, opts)
    this.#cache = undefined
    if (this.#restrict) this.#restricted = this.#restrict(this.file).catch((e) => String(e))
    return out
  }

  #tryRead(): ChatgptAuth | undefined {
    try {
      return this.read()
    } catch {
      return undefined
    }
  }
}

function tokensOf(a: ChatgptAccount): Partial<ChatgptAccount> {
  const out: Partial<ChatgptAccount> = {}
  for (const k of [
    "accessToken",
    "refreshToken",
    "idToken",
    "expiresAt",
    "earliestRefreshAt",
    "scope",
  ] as const) {
    if (a[k] !== undefined) (out as Record<string, unknown>)[k] = a[k]
  }
  return out
}

/** Waits for a shared refresh, or stops waiting (only this caller) when `signal` aborts. */
function abortable<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p
  signal.throwIfAborted()
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener("abort", onAbort, { once: true })
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort))
  })
}

function signedOutError(a?: ChatgptAccount): ProviderAuthError {
  const label = a ? accountLabel({ id: a.clientId, ...a }) : undefined
  return new ProviderAuthError(
    `The ChatGPT sign-in${label ? ` of ${label}` : ""} no longer works; ${signInAgain(label)}`,
    "chatgpt_signed_out",
    false,
    label,
  )
}

function info(id: string, a: ChatgptAccount, active: string | undefined): ChatgptAccountInfo {
  return {
    id,
    ...(a.email ? { email: a.email } : {}),
    ...(a.name ? { name: a.name } : {}),
    active: id === active,
    signedOut: Boolean(a.signedOut || !a.accessToken),
  }
}

/** Accounts a selector names: by id, else by email (any case) or name. */
function matching(all: ChatgptAccountInfo[], selector: string): ChatgptAccountInfo[] {
  const exact = all.filter((a) => a.id === selector)
  return exact.length ? exact : all.filter((a) => sameEmail(a.email, selector) || a.name === selector)
}

function labels(accounts: { id: string; email?: string }[]): string {
  return accounts.map((a) => (a.email ? `${a.email} (${a.id})` : a.id)).join(", ") || "none"
}

/** How an account reads in lists: its email, else its name, else its id. */
export function accountLabel(a: Pick<ChatgptAccountInfo, "id" | "email" | "name">): string {
  return a.email ?? a.name ?? a.id
}
