/**
 * Credentials a provider gets from its host instead of a fixed API key, e.g. a sign-in whose
 * access token expires and is refreshed. The ai package never stores or refreshes them: the
 * host does, behind this callback.
 */
export interface ProviderAuth {
  /** Whether an account is signed in now; a request without one fails at once. */
  ready(): boolean
  /**
   * A current access token of `account` (default: the one in use now). Refreshes it first
   * when it is about to expire, or always with `force` (after the server rejected it).
   * Rejects with a ProviderAuthError whose message is fit to show and never holds a token.
   */
  token(opts?: { force?: boolean; signal?: AbortSignal; account?: string }): Promise<string>
  /**
   * The server rejected `token`, freshly refreshed, of `account`: that sign-in no longer works
   * (unless its tokens changed since).
   */
  rejected?(account?: string, token?: string): void | Promise<void>
  /**
   * A stable, non-secret key of the account in use, for what is remembered per account; a
   * request asks once and keeps using that account.
   */
  account?(): string | undefined
  /** How the user knows an account (an email, say), for messages; never a secret. */
  label?(account?: string): string | undefined
}

/** A credential that could not be had; `code` says why, `retryable` whether a retry may help. */
export class ProviderAuthError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly retryable = false,
    /** The account it concerns, as the user knows it. */
    readonly account?: string,
  ) {
    super(message)
    this.name = "ProviderAuthError"
  }
}

/**
 * Request features an endpoint turned out to refuse, remembered by key (provider, account and
 * model) so later requests leave them out. Implementations persist them, e.g. in a cache file.
 */
export interface CapabilityMemory {
  disabled(key: string): readonly string[]
  /** `reason` is the provider's error text, for a debug log; it never holds a credential. */
  disable(key: string, capability: string, reason: string): void
}

/** CapabilityMemory bound to one request's provider, account and model. */
export interface RequestCapabilities {
  disabled(): readonly string[]
  disable(capability: string, reason: string): void
}
