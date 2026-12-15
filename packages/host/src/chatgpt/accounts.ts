import { type ProviderAuth, ProviderAuthError } from "@amira/ai"
import { waitFileLock } from "@amira/core"
import { ChatgptAuthError, ChatgptOAuth, hasPlanScope, type OAuthOptions } from "./oauth.ts"
import { type ChatgptAccount, type ChatgptAuth, readChatgptAuth, updateChatgptAuth } from "./store.ts"

/** Refresh this long before the access token expires. */
export const REFRESH_MARGIN_MS = 5 * 60_000

const SIGN_IN_AGAIN = "sign in again with /provider chatgpt or amira provider login chatgpt"

/** An account as lists show it; never with tokens. */
export interface ChatgptAccountInfo {
  /** The account's verified subject; stable. */
  id: string
  email?: string
  name?: string
  active: boolean
  /** The sign-in no longer works or was signed out: sign in again to use it. */
  signedOut: boolean
}

export interface ChatgptAccountsOptions extends OAuthOptions {
  /** auth.json. */
  file: string
  /** Makes auth.json private on Windows after a write (restrictToCurrentUser); warnings come back. */
  restrict?: (file: string) => Promise<string | undefined>
}

export interface ChatgptLoginOptions {
  /** Signs in again this saved account (by email or id); otherwise adds whichever the user picks. */
  account?: string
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

/**
 * The ChatGPT sign-ins in auth.json: signing in and out, picking the account requests use,
 * and access tokens refreshed under a lock shared by every Amira process on the machine.
 */
export class ChatgptAccounts {
  readonly oauth: ChatgptOAuth
  readonly file: string
  readonly #now: () => number
  readonly #restrict: ChatgptAccountsOptions["restrict"]
  readonly #refreshing = new Map<string, Promise<string>>()
  /** The last write's permission fix (Windows), for its warning. */
  #restricted: Promise<string | undefined> = Promise.resolve(undefined)

  constructor(opts: ChatgptAccountsOptions) {
    this.file = opts.file
    this.oauth = new ChatgptOAuth(opts)
    this.#now = opts.now ?? Date.now
    this.#restrict = opts.restrict
  }

  read(): ChatgptAuth | undefined {
    return readChatgptAuth(this.file)
  }

  list(): ChatgptAccountInfo[] {
    const auth = this.#tryRead()
    if (!auth) return []
    return Object.entries(auth.accounts).map(([id, a]) => info(id, a, auth.active))
  }

  active(): ChatgptAccountInfo | undefined {
    return this.list().find((a) => a.active)
  }

  /** The saved account a selector (email, name or id) names; throws when none or several do. */
  find(selector: string): ChatgptAccountInfo {
    const all = this.list()
    const exact = all.filter((a) => a.id === selector)
    const matches = exact.length ? exact : all.filter((a) => a.email === selector || a.name === selector)
    if (matches.length === 1) return matches[0]!
    if (!matches.length) throw new Error(`no ChatGPT account "${selector}"; accounts: ${labels(all)}`)
    throw new Error(`"${selector}" names several ChatGPT accounts; use its id: ${labels(matches)}`)
  }

  /** Makes a saved account the one requests use. */
  async use(selector: string): Promise<ChatgptAccountInfo> {
    const target = this.find(selector)
    await this.#update((auth) => ({ ...auth, active: target.id }))
    return { ...target, active: true }
  }

  async login(opts: ChatgptLoginOptions): Promise<ChatgptLoginResult> {
    const before = await this.#update((auth) => auth)
    const known = opts.account ? this.find(opts.account) : undefined
    const saved = known ? before.accounts[known.id] : undefined
    const pending = known ? undefined : before.pending
    const clientId = saved?.clientId ?? (known ? before.clients[known.id] : undefined) ?? pending
    let signIn: Awaited<ReturnType<ChatgptOAuth["signIn"]>>
    try {
      signIn = await this.oauth.signIn({
        hostId: before.hostId,
        ...(clientId ? { clientId } : {}),
        ...(saved?.email ? { loginHint: saved.email } : {}),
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
      // A pending registration the browser did not accept is not tried again.
      if (pending && err instanceof ChatgptAuthError && err.code !== "cancelled" && err.code !== "timeout") {
        await this.#update(({ pending: _, ...auth }) => auth).catch(() => {})
      }
      throw err
    }
    const { clientId: issued, claims, tokens } = signIn
    if (known && claims.sub !== known.id) {
      throw new Error("the browser signed in a different ChatGPT account; nothing was replaced")
    }
    const planned = hasPlanScope(tokens.scope)
    const after = await this.#update((auth) => {
      const { pending: _, ...rest } = auth
      const next: ChatgptAuth = { ...rest, clients: { ...auth.clients, [claims.sub]: issued } }
      if (!planned) return next
      const old = auth.accounts[claims.sub]
      const account: ChatgptAccount = {
        clientId: issued,
        ...(claims.email ? { email: claims.email } : {}),
        ...(claims.name ? { name: claims.name } : {}),
        accessToken: tokens.accessToken,
        ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
        ...(tokens.idToken ? { idToken: tokens.idToken } : {}),
        expiresAt: tokens.expiresAt,
        ...(tokens.earliestRefreshAt !== undefined ? { earliestRefreshAt: tokens.earliestRefreshAt } : {}),
        ...(tokens.scope !== undefined ? { scope: tokens.scope } : {}),
        ...(old?.noticeShown ? { noticeShown: true } : {}),
      }
      return { ...next, active: claims.sub, accounts: { ...auth.accounts, [claims.sub]: account } }
    })
    if (!planned) {
      throw new Error(
        "This ChatGPT account has no plan usage available here (it needs ChatGPT Plus or Pro, with plan use allowed); nothing was saved",
      )
    }
    const warning = await this.#restricted
    const account = after.accounts[claims.sub]!
    return {
      account: info(claims.sub, account, after.active),
      firstUse: !account.noticeShown,
      warnings: warning ? [warning] : [],
    }
  }

  /** Records that the one-time plan notice was shown for an account. */
  async noticeShown(id: string): Promise<void> {
    await this.#update((auth) => {
      const a = auth.accounts[id]
      return a ? { ...auth, accounts: { ...auth.accounts, [id]: { ...a, noticeShown: true } } } : auth
    })
  }

  /**
   * Signs accounts out: revokes their refresh tokens and deletes their tokens, keeping the
   * registrations (client ids) and host id. Local tokens go even when the revocation could
   * not be confirmed; `unconfirmed` lists those accounts.
   */
  async logout(
    selector?: string,
    opts: { all?: boolean } = {},
  ): Promise<{
    signedOut: ChatgptAccountInfo[]
    unconfirmed: ChatgptAccountInfo[]
  }> {
    const auth = this.read()
    const targets = opts.all
      ? this.list()
      : selector
        ? [this.find(selector)]
        : this.active()
          ? [this.active()!]
          : []
    if (!targets.length) throw new Error("no ChatGPT account is signed in")
    const unconfirmed: ChatgptAccountInfo[] = []
    for (const t of targets) {
      const a = auth?.accounts[t.id]
      if (a?.refreshToken) {
        const ok = await this.oauth.revoke(a.clientId, a.refreshToken).catch(() => false)
        if (!ok) unconfirmed.push(t)
      }
    }
    const ids = new Set(targets.map((t) => t.id))
    await this.#update((cur) => {
      const accounts = { ...cur.accounts }
      for (const id of ids) {
        const a = accounts[id]
        if (a) accounts[id] = signedOutAccount(a)
      }
      const { active, ...rest } = cur
      return { ...rest, ...(active && !ids.has(active) ? { active } : {}), accounts }
    })
    return { signedOut: targets.map((t) => ({ ...t, active: false, signedOut: true })), unconfirmed }
  }

  /** The active account's access token, refreshed first when it nears expiry or with `force`. */
  async token(opts: { force?: boolean } = {}): Promise<string> {
    const auth = this.#tryRead()
    const id = auth?.active
    const a = id ? auth.accounts[id] : undefined
    if (!id || !a)
      throw new ProviderAuthError(`Not signed in to ChatGPT; ${SIGN_IN_AGAIN}`, "chatgpt_not_signed_in")
    if (a.signedOut || !a.accessToken) throw signedOutError()
    if (!opts.force && this.#fresh(a)) return a.accessToken
    const key = `${id}\n${opts.force ? a.accessToken : ""}`
    let flight = this.#refreshing.get(key)
    if (!flight) {
      flight = this.#refresh(id, opts.force ? a.accessToken : undefined).finally(() =>
        this.#refreshing.delete(key),
      )
      this.#refreshing.set(key, flight)
    }
    return flight
  }

  /** The server refused a freshly refreshed token: the active account is marked signed out. */
  async rejected(): Promise<void> {
    const id = this.#tryRead()?.active
    if (id) await this.#markSignedOut(id)
  }

  /** The provider's credential callback (ai ProviderAuth). */
  providerAuth(): ProviderAuth {
    return {
      ready: () => {
        const auth = this.#tryRead()
        const a = auth?.active ? auth.accounts[auth.active] : undefined
        return Boolean(a?.accessToken && !a.signedOut)
      },
      token: (o) => this.token(o?.force ? { force: true } : {}),
      rejected: () => this.rejected(),
      account: () => this.#tryRead()?.active,
    }
  }

  #fresh(a: ChatgptAccount): boolean {
    return a.expiresAt !== undefined && a.expiresAt - this.#now() > REFRESH_MARGIN_MS
  }

  /**
   * Refreshes under a machine-wide lock: re-reads auth.json first and uses a token another
   * process refreshed meanwhile, since every refresh replaces the refresh token.
   */
  async #refresh(id: string, rejected: string | undefined): Promise<string> {
    const lock = await waitFileLock(`${this.file}.chatgpt-refresh.lock`, {
      staleMs: 60_000,
      waitMs: 45_000,
    }).catch(() => {
      throw new ProviderAuthError(
        "another Amira process is refreshing the ChatGPT sign-in; try again",
        "chatgpt_busy",
        true,
      )
    })
    try {
      const cur = this.read()?.accounts[id]
      if (!cur || cur.signedOut || !cur.refreshToken) throw signedOutError()
      if (cur.accessToken && cur.accessToken !== rejected && this.#fresh(cur)) return cur.accessToken
      let tokens: Awaited<ReturnType<ChatgptOAuth["refresh"]>>
      try {
        tokens = await this.oauth.refresh(cur.clientId, cur.refreshToken)
      } catch (err) {
        if (err instanceof ChatgptAuthError && err.terminal) {
          await this.#markSignedOut(id)
          throw signedOutError()
        }
        const why = err instanceof Error ? err.message : String(err)
        throw new ProviderAuthError(
          `request failed: could not refresh the ChatGPT sign-in: ${why}`,
          "chatgpt_refresh_failed",
          true,
        )
      }
      await this.#update((auth) => {
        const a = auth.accounts[id]
        if (!a) return auth
        const next: ChatgptAccount = {
          ...a,
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken ?? a.refreshToken!,
          expiresAt: tokens.expiresAt,
          ...(tokens.idToken ? { idToken: tokens.idToken } : {}),
          ...(tokens.scope !== undefined ? { scope: tokens.scope } : {}),
          ...(tokens.earliestRefreshAt !== undefined ? { earliestRefreshAt: tokens.earliestRefreshAt } : {}),
        }
        return { ...auth, accounts: { ...auth.accounts, [id]: next } }
      })
      return tokens.accessToken
    } finally {
      lock.release()
    }
  }

  async #markSignedOut(id: string): Promise<void> {
    await this.#update((auth) => {
      const a = auth.accounts[id]
      // The ID token stays: it may identify the account at the next sign-in.
      if (!a) return auth
      const { accessToken: _a, refreshToken: _r, ...rest } = a
      return { ...auth, accounts: { ...auth.accounts, [id]: { ...rest, signedOut: true } } }
    })
  }

  /** Every write replaces auth.json, so its permissions are fixed again each time. */
  async #update(change: (auth: ChatgptAuth) => ChatgptAuth): Promise<ChatgptAuth> {
    const out = await updateChatgptAuth(this.file, change)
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

function signedOutAccount(a: ChatgptAccount): ChatgptAccount {
  const { accessToken: _a, refreshToken: _r, idToken: _i, ...rest } = a
  return { ...rest, signedOut: true }
}

function signedOutError(): ProviderAuthError {
  return new ProviderAuthError(`The ChatGPT sign-in no longer works; ${SIGN_IN_AGAIN}`, "chatgpt_signed_out")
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

function labels(accounts: ChatgptAccountInfo[]): string {
  return accounts.map((a) => (a.email ? `${a.email} (${a.id})` : a.id)).join(", ") || "none"
}

/** How an account reads in lists: its email, else its name, else its id. */
export function accountLabel(a: Pick<ChatgptAccountInfo, "id" | "email" | "name">): string {
  return a.email ?? a.name ?? a.id
}
