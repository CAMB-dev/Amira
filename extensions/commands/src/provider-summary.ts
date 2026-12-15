import {
  CHATGPT_PROVIDER,
  type ProviderAccount,
  type ProviderAdmin,
  type ProviderInfo,
  type ProviderRememberedAccount,
  type SessionControl,
  type ViewSegment,
  type ViewTextTone,
} from "@amira/api"
import { accountName, canSignIn, isPlanProvider } from "./chatgpt-command.ts"
import type { ProviderConnectionTests } from "./provider-tests.ts"

export const ADD_PROVIDER_KEY = "__add__"
/** The fixed ChatGPT entry (Sign in with ChatGPT), whatever is signed in. */
export const CHATGPT_KEY = "__chatgpt__"

/** How a provider connects; the card wall groups by it. */
export type ConnectionGroup = "Sign in" | "API key" | "Local"
export const GROUP_ORDER: readonly ConnectionGroup[] = ["Sign in", "API key", "Local"]

export interface Status {
  text: string
  tone: ViewTextTone
}

/** What the wall and the provider pages say about one key, keyless or local provider. */
export interface KeyProviderSummary {
  kind: "key"
  provider: ProviderInfo
  group: ConnectionGroup
  /** "API key · auth.json", "API key · $VAR", "local · no key", "no key" (· the host separator). */
  connection: string
  source: string
  variable?: string
  keyMissing: boolean
  status: Status
  models: number
  /** The session's last connection test of the saved configuration, as recorded. */
  test?: string
  active: boolean
}

export interface ChatgptSummary {
  kind: "chatgpt"
  accounts: ProviderAccount[]
  /** Registrations signed out of earlier: "Sign in again as …". */
  remembered: ProviderRememberedAccount[]
  /** What Continue with ChatGPT signs in again, when there is one to reuse (as the host picks). */
  reuse?: { id: string; name: string }
  activeAccount?: ProviderAccount
  /** The active account works: requests can use the plan. */
  ready: boolean
  status: Status
  models: number
  test?: string
  active: boolean
  /** Reading the accounts failed; the message says why. */
  error?: string
}

export interface SummaryContext {
  sessionId: string
  session: SessionControl
  admin: ProviderAdmin
  tests: ProviderConnectionTests
  /** The host's separator glyph ("·", or an ASCII one). */
  sep: string
  /** Summaries already made for this frame, so one frame reads accounts and settings once. */
  memo?: Map<string, KeyProviderSummary | ChatgptSummary>
}

function remember<T extends KeyProviderSummary | ChatgptSummary>(
  ctx: SummaryContext,
  key: string,
  make: () => T,
): T {
  const hit = ctx.memo?.get(key)
  if (hit) return hit as T
  const made = make()
  ctx.memo?.set(key, made)
  return made
}

/** Whether a recorded test ("test: passed (…)" or "passed (…)") passed. */
export const testPassed = (test: string) => test.replace(/^test:\s*/, "").startsWith("passed")

const LOOPBACK = /^https?:\/\/(?:127\.\d+\.\d+\.\d+|localhost|\[::1\])(?::\d+)?(?:[/?#]|$)/i

/** A server on this computer: no key and a loopback URL. */
export const isLoopback = (url: string) => LOOPBACK.test(url.trim())

/** The providers listed by id: the ChatGPT plan one has its own fixed entry instead. */
export function listedProviders(ctx: Pick<SummaryContext, "session" | "admin">): ProviderInfo[] {
  const all = ctx.session.providers()
  return canSignIn(ctx.admin) ? all.filter((p) => !isPlanProvider(p)) : all
}

export function keyProviderSummary(ctx: SummaryContext, p: ProviderInfo): KeyProviderSummary {
  return remember(ctx, `key:${p.id}`, () => makeKeyProviderSummary(ctx, p))
}

function makeKeyProviderSummary(ctx: SummaryContext, p: ProviderInfo): KeyProviderSummary {
  const draft = ctx.admin.draft(p.id)
  const source = draft?.keySource ?? (p.apiKeyEnv ? "env" : "none")
  const variable = draft?.apiKeyEnv ?? p.apiKeyEnv
  const keyMissing = source !== "none" && source !== "oauth" && !p.hasKey
  const local = source === "none" && isLoopback(p.baseUrl)
  const sep = ctx.sep
  const connection =
    source === "auth"
      ? `API key ${sep} auth.json`
      : source === "env"
        ? variable
          ? `API key ${sep} $${variable}`
          : `API key ${sep} environment`
        : source === "oauth"
          ? "sign-in"
          : local
            ? `local ${sep} no key`
            : "no key"
  const status: Status = keyMissing
    ? { text: "key missing", tone: "warning" }
    : source === "none"
      ? { text: "no key needed", tone: "muted" }
      : source === "oauth"
        ? // Listed by id only where this host cannot sign in.
          { text: "sign-in not available here", tone: "warning" }
        : { text: "key ready", tone: "success" }
  const test = ctx.tests.status(ctx.sessionId, ctx.admin, p.id)
  return {
    kind: "key",
    provider: p,
    group: local ? "Local" : "API key",
    connection,
    source,
    ...(variable ? { variable } : {}),
    keyMissing,
    status,
    models: draft?.models.length ?? 0,
    ...(test ? { test } : {}),
    active: ctx.session.info().model.provider === p.id,
  }
}

/** The plan's models are the ones the session lists under chatgpt/. */
export function chatgptModels(session: SessionControl): string[] {
  return session
    .models()
    .filter((m) => m.startsWith(`${CHATGPT_PROVIDER}/`))
    .map((m) => m.slice(CHATGPT_PROVIDER.length + 1))
}

export function chatgptSummary(ctx: SummaryContext): ChatgptSummary {
  return remember(ctx, CHATGPT_KEY, () => makeChatgptSummary(ctx))
}

function makeChatgptSummary(ctx: SummaryContext): ChatgptSummary {
  let accounts: ProviderAccount[] = []
  let remembered: ProviderRememberedAccount[] = []
  let error: string | undefined
  try {
    accounts = canSignIn(ctx.admin) ? ctx.admin.accounts(CHATGPT_PROVIDER) : []
    remembered = canSignIn(ctx.admin) ? (ctx.admin.rememberedAccounts?.(CHATGPT_PROVIDER) ?? []) : []
  } catch (err) {
    error = err instanceof Error ? err.message : String(err)
  }
  const activeAccount = accounts.find((a) => a.active)
  const ready = !!activeAccount && !activeAccount.signedOut
  const status: Status = error
    ? { text: error, tone: "error" }
    : !accounts.length
      ? remembered.length
        ? { text: `signed out ${ctx.sep} ${remembered[0]!.email ?? remembered[0]!.id}`, tone: "warning" }
        : { text: "not signed in", tone: "muted" }
      : !activeAccount
        ? { text: "no active account", tone: "warning" }
        : activeAccount.signedOut
          ? { text: `signed out ${ctx.sep} ${accountName(activeAccount)}`, tone: "warning" }
          : { text: `signed in ${ctx.sep} ${accountName(activeAccount)}`, tone: "success" }
  const test = ctx.admin.draft(CHATGPT_PROVIDER)
    ? ctx.tests.status(ctx.sessionId, ctx.admin, CHATGPT_PROVIDER)
    : undefined
  // As the host picks for Continue with ChatGPT: an account whose sign-in no longer works,
  // else the only remembered registration; with several signed out, a new account.
  const signedOut = accounts.filter((a) => a.signedOut)
  const again =
    signedOut.find((a) => a.active) ??
    (signedOut.length === 1 ? signedOut[0] : undefined) ??
    (!signedOut.length && remembered.length === 1 ? remembered[0] : undefined)
  return {
    kind: "chatgpt",
    accounts,
    remembered,
    ...(again ? { reuse: { id: again.id, name: again.email ?? again.id } } : {}),
    ...(activeAccount ? { activeAccount } : {}),
    ready,
    status,
    models: chatgptModels(ctx.session).length,
    ...(test ? { test } : {}),
    active: ctx.session.info().model.provider === CHATGPT_PROVIDER,
    ...(error ? { error } : {}),
  }
}

/** The recorded test, short: "test passed" or "test failed" with a host badge, else "not tested". */
export function shortTest(test: string | undefined): ViewSegment[] {
  if (!test) return [{ kind: "dim", text: "not tested" }]
  if (testPassed(test)) return [{ kind: "badge", state: "done", label: "test passed" }]
  return [{ kind: "badge", state: "failed", label: "test failed" }]
}

/** The recorded test in full: "passed (model, 412 ms)". */
export function fullTest(test: string | undefined): ViewSegment[] {
  if (!test) return [{ kind: "muted", text: "not tested this session" }]
  const detail = test.replace(/^test:\s*/, "")
  return [{ kind: "badge", state: testPassed(detail) ? "done" : "failed", label: detail }]
}
