import type { ContextWindowSource } from "@amira/ai"
import type { ModelSettings, ProviderSettings } from "./settings.ts"

/** Where a provider's API key comes from; "oauth": a sign-in (Sign in with ChatGPT) supplies tokens. */
export type ProviderKeySource = "auth" | "env" | "none" | "oauth"

/** A vendor from the model catalog, with a protocol and endpoint when supported. */
export interface ProviderVendor {
  id: string
  name: string
  env: string[]
  dialect?: string
  baseUrl?: string
  /** Model ids available in the cached catalog. */
  models?: string[]
}

/** A provider as `/provider add` and `/provider edit` fill it in. */
export interface ProviderDraft {
  id: string
  /** Catalog identity; an explicit own id resets a prior override, false disables matching. */
  catalogId?: string | false
  dialect: string
  baseUrl: string
  /** auth: stored in ~/.amira/auth.json; env: read from `apiKeyEnv`; none: no key (a local server). */
  keySource: ProviderKeySource
  /** keySource auth: a key to store; blank or unset keeps the live configured key on edit. Never persisted elsewhere. */
  apiKey?: string
  /** keySource env: the variable holding the key. */
  apiKeyEnv?: string
  /** Variables tried in order when the primary variable is unset; omitted keeps existing fallbacks. */
  apiKeyEnvFallbacks?: string[]
  /** Custom request headers; omitted keeps existing headers. */
  headers?: Record<string, string>
  /** Protocol compatibility settings; omitted keeps existing settings. */
  compat?: ProviderSettings["compat"]
  /**
   * Per-model settings by model id. Unrelated overrides are retained; an included model's
   * `fast` replaces its old descriptor (omitting `fast` restores catalog/default behavior).
   * Omitting modelOverrides keeps every existing override.
   */
  modelOverrides?: Record<string, ModelSettings>
  /** Model ids to offer (e.g. in /model completion). */
  models: string[]
  /** Used for models the catalog does not describe. */
  defaults?: {
    contextWindow?: number
    maxOutput?: number
    thinking?: boolean
    images?: boolean
    promptCache?: boolean
  }
}

/** A model as the provider lists it, with what the catalog knows. */
export interface ProviderModelInfo {
  id: string
  name?: string
  contextWindow?: number
  /** Where contextWindow came from; "default" marks the built-in guess. */
  contextWindowSource?: ContextWindowSource
  maxOutput?: number
  /** USD per million tokens. */
  cost?: { input: number; output: number }
  /** The model catalog describes it; otherwise the provider's defaults apply. */
  inCatalog: boolean
}

/** The provider of ChatGPT plan usage (Sign in with ChatGPT); its models are `chatgpt/<slug>`. */
export const CHATGPT_PROVIDER = "chatgpt"
/** Where a ChatGPT plan's usage is managed ("Manage usage"). */
export const CHATGPT_USAGE_URL = "https://chatgpt.com/settings/usage"
/** The one-time notice after an account's first sign-in (with a single "Got it"), per OpenAI's guidelines. */
export const CHATGPT_FIRST_USE_TITLE = "You're using your ChatGPT plan"
export const CHATGPT_FIRST_USE_TEXT = `Eligible AI requests in Amira use your ChatGPT plan. You can manage usage in ChatGPT settings: ${CHATGPT_USAGE_URL}`

/** An account a sign-in provider holds; never with its tokens. */
export interface ProviderAccount {
  /**
   * Stable id of the registration (one account in one workspace); the same email may show up
   * under several ids.
   */
  id: string
  email?: string
  name?: string
  /** The account requests use. */
  active: boolean
  /** The sign-in no longer works (it was refused): sign in again to use it. */
  signedOut: boolean
}

/**
 * A registration the user signed out of. It is not an account any more, but signing in again
 * with its id (login `account`) reuses it instead of registering Amira anew.
 */
export interface ProviderRememberedAccount {
  id: string
  email?: string
  /** When it last signed in, in ms since the epoch. */
  lastSignedInAt?: number
}

/** What a sign-in came to. */
export interface ProviderLoginResult {
  /** Fit to show. */
  message: string
  account: ProviderAccount
  /** The account's first use here: show the one-time plan notice, then call noticeShown. */
  firstUse: boolean
}

export interface ProviderTestResult {
  ok: boolean
  latencyMs: number
  /** Fit to show; never holds the key. */
  message: string
}

/**
 * Managing the configured providers (settings.json `providers`, keys in auth.json), for
 * /provider. There are no built-in providers: only the ones added here or in settings.json
 * exist. Keys never come back out: only a hint of the last characters of a stored one.
 */
export interface ProviderAdmin {
  /** Catalog vendors; the host fetches once if missing. onLoading runs before that fetch starts. */
  vendors?(opts?: { onLoading?: () => void }): Promise<ProviderVendor[]>
  /** Vendors already in memory; never fetches or waits for the catalog. */
  cachedVendors?(): ProviderVendor[]
  /** The exact settings entry save would write, including retained unknown keys, without an API key. */
  preview?(draft: ProviderDraft): ProviderSettings
  /** The dialects (protocols) providers can speak. */
  dialects(): string[]
  /** A provider configured now. */
  exists(id: string): boolean
  /** A configured provider as a draft to edit, without its key. */
  draft(id: string): ProviderDraft | undefined
  /** "…abcd" when auth.json holds a key for the provider. */
  storedKeyHint(id: string): string | undefined
  /** Whether an environment variable is set; its value never leaves the host. */
  envIsSet(name: string): boolean
  /** Asks the provider for its models, with the draft's key; rejects with a message to show. */
  listModels(draft: ProviderDraft, signal?: AbortSignal): Promise<ProviderModelInfo[]>
  /** What the catalog says about these model ids for this provider. */
  describeModels(draft: ProviderDraft, ids: string[]): ProviderModelInfo[]
  /** Sends one tiny request to `model`. */
  test(draft: ProviderDraft, model: string, signal?: AbortSignal): Promise<ProviderTestResult>
  /** Writes settings and credentials. persistKeySource defaults to true; false preserves legacy flags-only output. */
  save(draft: ProviderDraft, opts?: { persistKeySource?: boolean }): Promise<string>
  /** Removes the provider from the user settings, and its stored key when asked. */
  remove(id: string, opts: { removeKey: boolean }): Promise<string>
  /** Stores a new key for the provider in auth.json and uses it at once. */
  setKey(id: string, apiKey: string): Promise<string>
  /** Accounts of a provider that signs in instead of using a key (CHATGPT_PROVIDER). */
  accounts?(provider: string): ProviderAccount[]
  /** Registrations signed out of, most recent first: "Sign in again as …". */
  rememberedAccounts?(provider: string): ProviderRememberedAccount[]
  /**
   * Signs in through the browser ("Continue with ChatGPT"): `account` (email or id of an
   * account or a remembered registration) again, a new account with `new`, or by default the
   * active account when it is signed out, else the only signed-out one, else the only
   * remembered registration, else a new account. `onUrl` gets a URL to show in case no browser
   * opens (without identifying hints). `onBrowser` then says whether the system browser was
   * started (false: no opener, e.g. no display; hosts before API 0.1.79 never call it). The
   * account becomes the active one. Rejects with a message to show.
   */
  login?(
    provider: string,
    opts?: {
      account?: string
      new?: boolean
      onUrl?: (url: string) => void
      onBrowser?: (opened: boolean) => void
      signal?: AbortSignal
    },
  ): Promise<ProviderLoginResult>
  /**
   * Signs out `account` (default the active one), or all with `all`, removing it from
   * `accounts` (it is remembered); says what happened.
   */
  logout?(provider: string, opts?: { account?: string; all?: boolean }): Promise<string>
  /** Makes a saved account the one requests use. */
  useAccount?(provider: string, account: string): Promise<string>
  /** Records that the one-time plan notice was shown for an account. */
  noticeShown?(provider: string, account: string): Promise<void>
}

/** "provider/model", or "(no model)" while none is selected (NO_MODEL has no provider). */
export function modelLabel(m: { provider: string; model: string }): string {
  return m.provider ? `${m.provider}/${m.model}` : "(no model)"
}
