import { readJsonFile } from "../config/load.ts"
import { isPlainObject } from "../config/merge.ts"
import { SettingsError } from "../config/schema.ts"
import { updateAuthEntry } from "../config/write.ts"

/** The auth.json key and entry type of ChatGPT sign-ins. */
export const CHATGPT_AUTH_ID = "chatgpt"
export const CHATGPT_AUTH_TYPE = "chatgpt_oauth"

/**
 * One registration: a ChatGPT account (its verified `sub`) and the workspace chosen when Amira
 * was registered for it, identified by the client id issued then. The same account may have
 * several registrations (one per workspace); each keeps its own tokens.
 */
export interface ChatgptAccount {
  /** The client id issued for this registration; also its key in `accounts`. */
  clientId: string
  /** The account's verified subject (from the ID token). */
  sub: string
  /** From the ID token's claims; for display and as a login hint only. */
  email?: string
  name?: string
  accessToken?: string
  refreshToken?: string
  /** Kept to identify the account at the next sign-in (id_token_hint); cleared on sign-out. */
  idToken?: string
  /** When the access token expires, in ms since the epoch. */
  expiresAt?: number
  /** As the token endpoint returned it; not interpreted (its meaning is not documented). */
  earliestRefreshAt?: unknown
  scope?: string
  /** When this registration last signed in, in ms since the epoch. */
  signedInAt?: number
  /**
   * The sign-in stopped working (a refresh or request was rejected). Signing out on purpose
   * removes the registration from `accounts` instead (see ChatgptRemembered).
   */
  signedOut?: boolean
  /** The one-time "You're using your ChatGPT plan" notice was shown for this account. */
  noticeShown?: boolean
}

/**
 * A registration the user signed out of, kept only to sign in with its client id again rather
 * than registering Amira anew. Never holds tokens or an ID token, and is not listed as an account.
 */
export interface ChatgptRemembered {
  clientId: string
  /** From the verified ID token of its last sign-in; the login hint when signing in again. */
  email?: string
  lastSignedInAt?: number
  /** The one-time plan notice was shown for it. */
  noticeShown?: boolean
}

/** The `chatgpt` entry of auth.json. */
export interface ChatgptAuth {
  type: typeof CHATGPT_AUTH_TYPE
  /** This installation's ext_agent_host_id; made before the first sign-in and kept. */
  hostId: string
  /** The registration requests use; unset when there is none. */
  active?: string
  /** A client id issued whose code exchange did not finish yet; reused rather than registering again. */
  pending?: string
  /** Registrations listed as accounts, by issued client id. */
  accounts: Record<string, ChatgptAccount>
  /** Registrations signed out of, by issued client id; never also in `accounts`. */
  remembered: Record<string, ChatgptRemembered>
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined)
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined)

function accountFrom(v: unknown, key: string): ChatgptAccount | undefined {
  if (!isPlainObject(v)) return undefined
  const clientId = str(v.clientId)
  const sub = str(v.sub)
  if (!clientId || clientId !== key || !sub) return undefined
  const out: ChatgptAccount = { clientId, sub }
  for (const k of ["email", "name", "accessToken", "refreshToken", "idToken", "scope"] as const) {
    const s = str(v[k])
    if (s) out[k] = s
  }
  for (const k of ["expiresAt", "signedInAt"] as const) {
    const n = num(v[k])
    if (n !== undefined) out[k] = n
  }
  if (v.earliestRefreshAt !== undefined) out.earliestRefreshAt = v.earliestRefreshAt
  if (v.signedOut === true) out.signedOut = true
  if (v.noticeShown === true) out.noticeShown = true
  return out
}

function rememberedFrom(v: unknown, key: string): ChatgptRemembered | undefined {
  if (!isPlainObject(v)) return undefined
  const clientId = str(v.clientId)
  if (!clientId || clientId !== key) return undefined
  const email = str(v.email)
  const lastSignedInAt = num(v.lastSignedInAt)
  return {
    clientId,
    ...(email ? { email } : {}),
    ...(lastSignedInAt !== undefined ? { lastSignedInAt } : {}),
    ...(v.noticeShown === true ? { noticeShown: true } : {}),
  }
}

/** Whether a registration holds tokens (a sign-in that may still work, or newer tokens to keep). */
export const hasTokens = (a: ChatgptAccount): boolean => Boolean(a.accessToken || a.refreshToken)

/** Emails compare without case. */
export const sameEmail = (a: string | undefined, b: string | undefined): boolean =>
  Boolean(a && b && a.toLowerCase() === b.toLowerCase())

/** What a registration leaves behind when it is signed out of: no tokens. */
export function rememberedOf(a: ChatgptAccount): ChatgptRemembered {
  return {
    clientId: a.clientId,
    ...(a.email ? { email: a.email } : {}),
    ...(a.signedInAt !== undefined ? { lastSignedInAt: a.signedInAt } : {}),
    ...(a.noticeShown ? { noticeShown: true } : {}),
  }
}

/**
 * Reads an entry as stored; fields of the wrong type are dropped. Throws a SettingsError for
 * an entry under the `chatgpt` key that is not a ChatGPT sign-in, so nothing overwrites it.
 */
export function parseChatgptAuth(raw: unknown, file: string): ChatgptAuth | undefined {
  if (raw === undefined) return undefined
  if (!isPlainObject(raw) || raw.type !== CHATGPT_AUTH_TYPE) {
    throw new SettingsError(file, [
      `"${CHATGPT_AUTH_ID}" is not a ChatGPT sign-in (type "${CHATGPT_AUTH_TYPE}")`,
    ])
  }
  const hostId = str(raw.hostId)
  const accounts: Record<string, ChatgptAccount> = {}
  if (isPlainObject(raw.accounts)) {
    for (const [key, a] of Object.entries(raw.accounts)) {
      const account = accountFrom(a, key)
      if (account) accounts[key] = account
    }
  }
  const remembered: Record<string, ChatgptRemembered> = {}
  if (isPlainObject(raw.remembered)) {
    for (const [key, r] of Object.entries(raw.remembered)) {
      const rec = rememberedFrom(r, key)
      if (rec && !accounts[key]) remembered[key] = rec
    }
  }
  // A tokenless signed-out registration of an email another registration is signed in with is
  // a leftover of signing in again (OpenAI's subject differs per registration): it is no
  // longer listed, only remembered.
  const live = Object.values(accounts).filter((a) => hasTokens(a) && !a.signedOut)
  for (const [key, a] of Object.entries(accounts)) {
    if (!a.signedOut || hasTokens(a) || !live.some((b) => b !== a && sameEmail(b.email, a.email))) continue
    delete accounts[key]
    remembered[key] = rememberedOf(a)
  }
  const active = str(raw.active)
  const pending = str(raw.pending)
  return {
    type: CHATGPT_AUTH_TYPE,
    hostId: hostId ?? "",
    ...(active && accounts[active] ? { active } : {}),
    ...(pending ? { pending } : {}),
    accounts,
    remembered,
  }
}

/** The ChatGPT sign-ins in auth.json; undefined when there are none. */
export function readChatgptAuth(file: string): ChatgptAuth | undefined {
  const raw = readJsonFile(file)
  if (raw === undefined) return undefined
  if (!isPlainObject(raw)) throw new SettingsError(file, ["must hold a JSON object"])
  return parseChatgptAuth(Object.hasOwn(raw, CHATGPT_AUTH_ID) ? raw[CHATGPT_AUTH_ID] : undefined, file)
}

/**
 * Changes the `chatgpt` entry under auth.json's lock (atomic, owner-only; see updateAuthEntry).
 * `change` gets the current entry, or a new one with a fresh host id, and returns the new one.
 * Another process changing auth.json at the same moment is waited out briefly. With
 * `retryAll`, any failure to write (a locked or read-only moment, a full disk) is tried again
 * with growing pauses until `waitMs`: for writes that must not be lost, such as rotated tokens.
 */
export async function updateChatgptAuth(
  file: string,
  change: (current: ChatgptAuth) => ChatgptAuth,
  opts: { waitMs?: number; retryAll?: boolean } = {},
): Promise<ChatgptAuth> {
  const deadline = Date.now() + (opts.waitMs ?? 3000)
  let pause = 50
  for (;;) {
    let result: ChatgptAuth | undefined
    // Where it failed says whether trying again can help: not for a damaged file or entry, nor
    // for an error of `change` itself; yes for the lock, the write and the rename.
    let stage = "lock" as "lock" | "parse" | "change" | "write"
    try {
      updateAuthEntry(file, CHATGPT_AUTH_ID, (raw) => {
        stage = "parse"
        const current = parseChatgptAuth(raw, file) ?? emptyAuth()
        if (!current.hostId) current.hostId = newHostId()
        stage = "change"
        result = change(current)
        stage = "write"
        return result
      })
      return result!
    } catch (err) {
      if (stage === "parse" || stage === "change") throw err
      // Before the entry was reached: the lock, or reading the file itself.
      if (stage === "lock" && !readable(file)) throw err
      const busy = err instanceof SettingsError && err.message.includes("another amira process")
      if ((!busy && !opts.retryAll) || Date.now() > deadline) throw err
      await Bun.sleep(busy ? 50 : pause)
      pause = Math.min(pause * 2, 1000)
    }
  }
}

/** Whether auth.json reads as a JSON object (or is missing): a damaged one is not retried. */
function readable(file: string): boolean {
  try {
    const raw = readJsonFile(file)
    return raw === undefined || isPlainObject(raw)
  } catch {
    return false
  }
}

function emptyAuth(): ChatgptAuth {
  return { type: CHATGPT_AUTH_TYPE, hostId: newHostId(), accounts: {}, remembered: {} }
}

/** An opaque host id: a UUIDv4 URN, made once per installation. */
export function newHostId(): string {
  return `urn:uuid:${crypto.randomUUID()}`
}
