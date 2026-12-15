import { readJsonFile } from "../config/load.ts"
import { isPlainObject } from "../config/merge.ts"
import { SettingsError } from "../config/schema.ts"
import { updateAuthEntry } from "../config/write.ts"

/** The auth.json key and entry type of ChatGPT sign-ins. */
export const CHATGPT_AUTH_ID = "chatgpt"
export const CHATGPT_AUTH_TYPE = "chatgpt_oauth"

/** One signed-in (or formerly signed-in) ChatGPT account, by its verified `sub`. */
export interface ChatgptAccount {
  /** The client id issued for this account's registration. */
  clientId: string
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
  /** The sign-in stopped working (a refresh or request was rejected) or the user signed out. */
  signedOut?: boolean
  /** The one-time "You're using your ChatGPT plan" notice was shown for this account. */
  noticeShown?: boolean
}

/** The `chatgpt` entry of auth.json. */
export interface ChatgptAuth {
  type: typeof CHATGPT_AUTH_TYPE
  /** This installation's ext_agent_host_id; made before the first sign-in and kept. */
  hostId: string
  /** The account requests use; unset when there is none. */
  active?: string
  /** Issued client id by account; kept after sign-out for the next sign-in. */
  clients: Record<string, string>
  /** A client id issued whose code exchange did not finish yet; reused rather than registering again. */
  pending?: string
  accounts: Record<string, ChatgptAccount>
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined)
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined)

function accountFrom(v: unknown): ChatgptAccount | undefined {
  if (!isPlainObject(v)) return undefined
  const clientId = str(v.clientId)
  if (!clientId) return undefined
  const out: ChatgptAccount = { clientId }
  for (const k of ["email", "name", "accessToken", "refreshToken", "idToken", "scope"] as const) {
    const s = str(v[k])
    if (s) out[k] = s
  }
  const expiresAt = num(v.expiresAt)
  if (expiresAt !== undefined) out.expiresAt = expiresAt
  if (v.earliestRefreshAt !== undefined) out.earliestRefreshAt = v.earliestRefreshAt
  if (v.signedOut === true) out.signedOut = true
  if (v.noticeShown === true) out.noticeShown = true
  return out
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
  const clients: Record<string, string> = {}
  if (isPlainObject(raw.clients)) {
    for (const [sub, id] of Object.entries(raw.clients)) if (str(id)) clients[sub] = id as string
  }
  const accounts: Record<string, ChatgptAccount> = {}
  if (isPlainObject(raw.accounts)) {
    for (const [sub, a] of Object.entries(raw.accounts)) {
      const account = accountFrom(a)
      if (account) accounts[sub] = account
    }
  }
  const active = str(raw.active)
  const pending = str(raw.pending)
  return {
    type: CHATGPT_AUTH_TYPE,
    hostId: hostId ?? "",
    ...(active && accounts[active] ? { active } : {}),
    clients,
    ...(pending ? { pending } : {}),
    accounts,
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
 * Another process changing auth.json at the same moment is waited out briefly.
 */
export async function updateChatgptAuth(
  file: string,
  change: (current: ChatgptAuth) => ChatgptAuth,
  opts: { waitMs?: number } = {},
): Promise<ChatgptAuth> {
  const deadline = Date.now() + (opts.waitMs ?? 3000)
  for (;;) {
    let result: ChatgptAuth | undefined
    try {
      updateAuthEntry(file, CHATGPT_AUTH_ID, (raw) => {
        const current = parseChatgptAuth(raw, file) ?? emptyAuth()
        if (!current.hostId) current.hostId = newHostId()
        result = change(current)
        return result
      })
      return result!
    } catch (err) {
      const busy = err instanceof SettingsError && err.message.includes("another amira process")
      if (!busy || Date.now() > deadline) throw err
      await Bun.sleep(50)
    }
  }
}

function emptyAuth(): ChatgptAuth {
  return { type: CHATGPT_AUTH_TYPE, hostId: newHostId(), clients: {}, accounts: {} }
}

/** An opaque host id: a UUIDv4 URN, made once per installation. */
export function newHostId(): string {
  return `urn:uuid:${crypto.randomUUID()}`
}
