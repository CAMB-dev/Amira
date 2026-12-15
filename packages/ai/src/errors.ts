import type { ModelError } from "./types.ts"

/**
 * What kind of failure a model request met, for what to tell the user:
 * - `auth`: the key was rejected (401, 403);
 * - `rate`: a rate limit (429);
 * - `server`: the provider failed (5xx, overloaded);
 * - `network`: the provider could not be reached, or the connection broke;
 * - `context`: the request did not fit the model's context window;
 * - `config`: nothing was sent (no model, no provider, no key);
 * - `other`: anything else, e.g. a request the provider refused.
 */
export type ModelErrorKind = "auth" | "rate" | "server" | "network" | "context" | "config" | "other"

/** A failed model request as the user reads it: one line, the next step, and the raw text. */
export interface ModelErrorInfo {
  kind: ModelErrorKind
  /** One line in plain words, e.g. "The API key was rejected by api.deepseek.com (HTTP 401)". */
  summary: string
  /** What to do next, e.g. "Set a new key with /provider key deepseek". */
  hint?: string
  /** What the provider said, as it said it (JSON bodies included), when that adds to the summary. */
  detail?: string
}

/** Recovery after a partial reply times out: shared by the raw error and the TUI notice. */
export const IDLE_TIMEOUT_HINT = "Type a message to continue, or press ↑ to resend."

/** Codes of failures that happen before anything is sent (the ai client's own). */
const CONFIG_CODES = new Set(["no_model", "unknown_provider", "unknown_dialect", "missing_api_key"])

/** How providers say a request is over the context window, in their codes or messages. */
const CONTEXT_CODES = new Set(["context_length_exceeded", "string_above_max_length", "request_too_large"])
const CONTEXT_TEXT =
  /context[ _-]?(length|window|limit)|maximum context|prompt is too long|input is too long|too many (input )?tokens|exceeds? the (model'?s? )?(context|token limit|maximum)|reduce the length of the messages|input token count|input (length|tokens?) exceeds?/i

/** Whether the error says the request did not fit the model's context window. */
export function isContextOverflow(e: ModelError): boolean {
  if (e.code && CONTEXT_CODES.has(e.code)) return true
  if (e.status !== undefined && e.status !== 400 && e.status !== 413 && e.status !== 422) return false
  return CONTEXT_TEXT.test(e.message)
}

const N = String.raw`(\d{1,3}(?:,\d{3})+|\d+)`
/**
 * How providers state the real limit when a request overflows, most specific first; the
 * captured number is the limit, never the size that was asked for.
 */
const EXPLICIT_LIMITS: RegExp[] = [
  // Anthropic: "input length and `max_tokens` exceed context limit: 188240 + 21333 > 200000"
  new RegExp(String.raw`context limit:?\s*${N}\s*\+\s*${N}\s*>\s*${N}`, "i"),
  // Anthropic: "prompt is too long: 210000 tokens > 200000 maximum"
  new RegExp(`${N} tokens? > ${N}(?: tokens?)? maximum`, "i"),
  // OpenAI, DeepSeek, vLLM: "This model's maximum context length is 65536 tokens."
  new RegExp(String.raw`maximum (?:context|input) (?:length|size|window)(?: is| of)?:?\s*${N}`, "i"),
  // Mistral: "too large for model with 32768 maximum context length"
  new RegExp(`${N} maximum context length`, "i"),
  // Gemini: "exceeds the maximum number of tokens allowed (1048576)"
  new RegExp(String.raw`maximum number of tokens allowed(?: is)?\s*\(?${N}`, "i"),
]
/** Looser wordings, trusted only with "tokens" right after the number. */
const LOOSE_LIMITS: RegExp[] = [
  // "context window of 32768 tokens", "context size (4096 tokens)"
  new RegExp(String.raw`context (?:window|length|limit|size)(?: is| of)?:?\s*\(?${N}\s*tokens\b`, "i"),
  // "input length exceeds the limit of 32768 tokens", "exceeds the maximum of 131072 tokens"
  new RegExp(String.raw`exceed(?:s|ed)? the (?:\w+ )?(?:limit|maximum) of ${N}\s*tokens\b`, "i"),
]
/** Limits on something other than the context window: request size, characters, rates. */
const OTHER_LIMIT = /\bbytes?\b|\bchar(?:acter)?s?\b|per (?:minute|day)|\brate\b/i

/** Below this a number in an error message is no context window (a count, a code, a typo). */
const MIN_PLAUSIBLE_WINDOW = 2048

/**
 * The context window an overflow error states, e.g. 65536 from "maximum context length is
 * 65536 tokens"; undefined when the error is no overflow, may be about another limit, or
 * names no plausible window. A request_too_large error counts only in an explicit wording.
 */
export function overflowLimit(e: ModelError): number | undefined {
  if (!isContextOverflow(e) || OTHER_LIMIT.test(e.message)) return undefined
  const patterns = e.code === "request_too_large" ? EXPLICIT_LIMITS : [...EXPLICIT_LIMITS, ...LOOSE_LIMITS]
  for (const pattern of patterns) {
    const m = pattern.exec(e.message)
    if (!m) continue
    const n = Number(m[m.length - 1]!.replace(/,/g, ""))
    return Number.isSafeInteger(n) && n >= MIN_PLAUSIBLE_WINDOW ? n : undefined
  }
  return undefined
}

/** Where a ChatGPT plan's usage is managed (CHATGPT_USAGE_URL; spelled out: dialects import this file). */
const CHATGPT_USAGE = "https://chatgpt.com/settings/usage"
const CHATGPT_SIGN_IN = "Sign in again with /provider chatgpt (or amira provider login chatgpt)"
const signInAgain = (account: string | undefined) =>
  account
    ? `Sign in again as ${account} with /provider chatgpt (or amira provider login chatgpt ${account})`
    : CHATGPT_SIGN_IN

/** ChatGPT plan errors by code, as the user reads them; undefined for other errors. */
function chatgptError(e: ModelError, http: string, retried: string): ModelErrorInfo | undefined {
  const detail = e.message
  const said = short(providerMessage(e.message))
  switch (e.code) {
    case "subscription_sharing_usage_limit_exceeded":
      return {
        kind: "other",
        summary: `Usage limit reached for your ChatGPT plan${http}`,
        // An app can reach its own weekly limit while plan usage remains, and on personal plans
        // it uses credits past plan limits only when the user allowed that.
        hint: `Manage usage: ${CHATGPT_USAGE}. Check this app's limit and credit use in ChatGPT Settings → Usage → App limits.`,
        detail,
      }
    case "subscription_sharing_usage_unavailable":
    case "subscription_sharing_user_unavailable":
      return {
        kind: "server",
        summary: `ChatGPT plan usage is unavailable right now${http}${retried}`,
        hint: "Try again later",
        detail,
      }
    case "subscription_sharing_user_not_eligible":
      return {
        kind: "auth",
        summary: `This ChatGPT account cannot use its plan here${http}: ${said}`,
        hint: "Using a ChatGPT plan needs ChatGPT Plus or Pro",
        detail,
      }
    case "subscription_sharing_invalid_user":
    case "chatgpt_signed_out":
      return {
        kind: "auth",
        summary: `The ChatGPT sign-in${e.account ? ` of ${e.account}` : ""} no longer works${http}`,
        hint: signInAgain(e.account),
        detail,
      }
    case "subscription_sharing_unsupported_capability":
      return {
        kind: "other",
        summary: `The ChatGPT plan does not support part of this request${http}: ${said}`,
        hint: "Switch models with /model, or leave out what it named",
        detail,
      }
    case "subscription_sharing_route_not_supported":
    case "chatpass_v2_scope_not_authorized":
    case "chatpass_v2_invalid_authorization_context":
    case "chatgpt_forbidden":
      return {
        kind: "auth",
        summary: `The ChatGPT plan refused the request${http}: ${said}`,
        hint: `Check the account and its permissions; ${CHATGPT_SIGN_IN.toLowerCase()}`,
        detail,
      }
  }
  return undefined
}

export function modelErrorKind(e: ModelError): ModelErrorKind {
  if (e.code && CONFIG_CODES.has(e.code)) return "config"
  // A plan's usage limit is no rate limit: requests are not slowed or retried, the user decides.
  if (e.code === "subscription_sharing_usage_limit_exceeded") return "other"
  if (e.code === "subscription_sharing_unsupported_capability") return "other"
  if (isContextOverflow(e)) return "context"
  const s = e.status
  if (s === 401 || s === 403) return "auth"
  if (s === 429) return "rate"
  if (s !== undefined && (s >= 500 || s === 408)) return "server"
  if (s === undefined && /^(request|stream) failed/.test(e.message)) return "network"
  return "other"
}

export interface DescribeOptions {
  /** The provider's id, for the commands in hints (e.g. /provider key <id>). */
  provider?: string
}

/**
 * The user's reading of a failed model request (the wording follows the provider probe's):
 * a line, the next step, and the provider's own text as detail. `error.host` and
 * `error.retries` (set by the ai client) name the host and say it was retried.
 */
export function describeModelError(e: ModelError, opts: DescribeOptions = {}): ModelErrorInfo {
  const kind = e.kind ?? modelErrorKind(e)
  const where = e.host || "the provider"
  const said = providerMessage(e.message)
  const http = e.status !== undefined ? ` (HTTP ${e.status})` : ""
  const retried = e.retries ? `, retried ${e.retries} ${e.retries === 1 ? "time" : "times"}` : ""
  const detail = e.message
  const id = opts.provider
  // Locally generated idle timeouts after visible content need the continuation hint in
  // the primary TUI notice, not folded into the generic server error's detail.
  const idleSuffix = `. ${IDLE_TIMEOUT_HINT}`
  if (e.code === "timeout" && e.message.endsWith(idleSuffix)) {
    return {
      kind,
      summary: `${capitalize(e.message.slice(0, -idleSuffix.length))}${retried}`,
      hint: IDLE_TIMEOUT_HINT,
      detail,
    }
  }
  const plan = chatgptError(e, http, retried)
  if (plan) return { ...plan, kind }
  switch (kind) {
    case "auth":
      return {
        kind,
        summary: `The API key was rejected by ${where}${http}`,
        hint: id ? `Set a new key with /provider key ${id}` : "Set a new key with /provider key <id>",
        detail,
      }
    case "rate":
      return {
        kind,
        summary: `Rate limited by ${where}${http}${retried}`,
        hint: "Try again in a moment, or switch models with /model",
        detail,
      }
    case "server":
      return {
        kind,
        summary: `${where} failed to answer${http}${retried}`,
        hint: "Try again later, or switch models with /model",
        detail,
      }
    case "network": {
      const why = e.message.replace(/^(request|stream) failed:\s*/, "")
      const broke = e.message.startsWith("stream failed")
      return {
        kind,
        summary: broke
          ? `The connection to ${where} broke off${retried}: ${short(why)}`
          : `Cannot reach ${where}${retried}: ${short(why)}`,
        hint: id
          ? `Check your network, or the provider's base URL with /provider edit ${id}`
          : "Check your network, or the provider's base URL with /provider",
      }
    }
    case "context":
      return {
        kind,
        summary: `The conversation is too long for the model's context window${http}`,
        hint: "Run /compact, or switch to a model with a larger window with /model",
        detail,
      }
    case "config":
      return { kind, summary: capitalize(e.message) }
    default:
      return {
        kind,
        summary: `Model request failed${http}: ${short(said)}`,
        hint: "Send again, or switch models with /model",
        ...(said !== e.message ? { detail } : {}),
      }
  }
}

/** The message inside an HTTP error body ("HTTP 400: {"error":{"message":…}}"), else the text itself. */
export function providerMessage(message: string): string {
  const m = /^HTTP \d{3}: ([\s\S]*)$/.exec(message)
  if (!m) return message
  const body = m[1]!.trim()
  try {
    const j = JSON.parse(body)
    const e = Array.isArray(j) ? j[0]?.error : j?.error
    const text = typeof e === "string" ? e : (e?.message ?? j?.message ?? j?.detail)
    if (typeof text === "string" && text) return text
  } catch {}
  return body || message
}

function short(s: string, max = 200): string {
  const t = s.replace(/\s+/g, " ").trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

function capitalize(s: string): string {
  return s ? s[0]!.toUpperCase() + s.slice(1) : s
}
