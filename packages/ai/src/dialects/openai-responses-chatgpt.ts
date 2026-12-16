import type { Dialect, DialectContext } from "../dialect.ts"
import { ProviderAuthError } from "../provider-auth.ts"
import { parseSSE } from "../sse.ts"
import { adaptThinking } from "../thinking.ts"
import type { ModelError, ModelRequest, StreamEvent } from "../types.ts"
import { type ErrorEvent, parseJSON, postStream } from "./http-stream.ts"
import { bodyError } from "./openai-chat-errors.ts"
import { ResponsesAccumulator } from "./openai-responses-accumulate.ts"
import { type ResponsesItem, toResponsesInput } from "./openai-responses-input.ts"

/**
 * The Responses API used with a ChatGPT plan (Sign in with ChatGPT): the public
 * POST /v1/responses endpoint with the signed-in account's access token. Unlike the plain
 * Responses dialect it sends only what plan usage accepts: `store: false` and `stream: true`
 * always, function tools grouped in one namespace, no hosted tools, and none of the fields the
 * plan refuses (output limits, temperature, metadata, service tiers and the like).
 */
export const CHATGPT_DIALECT = "openai-responses-chatgpt"

/** The namespace Amira's function tools are grouped in. */
export const CHATGPT_TOOL_NAMESPACE = "amira"

/** Where a ChatGPT plan's usage is managed. */
export const CHATGPT_USAGE_URL = "https://chatgpt.com/settings/usage"

/** Features dropped (and remembered) when the plan refuses them. */
export type ChatgptCapability = "reasoning" | "namespace"

/** Error codes the plan's usage path returns, with the status each stands for. */
export const CHATGPT_ERROR_STATUS: Record<string, number> = {
  subscription_sharing_user_not_eligible: 403,
  subscription_sharing_usage_limit_exceeded: 429,
  subscription_sharing_usage_unavailable: 503,
  subscription_sharing_unsupported_capability: 400,
  subscription_sharing_route_not_supported: 403,
  subscription_sharing_invalid_user: 401,
  chatpass_v2_scope_not_authorized: 403,
  chatpass_v2_invalid_authorization_context: 403,
  subscription_sharing_user_unavailable: 503,
}

/** Errors that must not be sent again as they are (they say what to change, or to stop). */
const FINAL_CODES = new Set([
  "subscription_sharing_user_not_eligible",
  "subscription_sharing_usage_limit_exceeded",
  "subscription_sharing_unsupported_capability",
  "subscription_sharing_route_not_supported",
  "subscription_sharing_invalid_user",
  "chatpass_v2_scope_not_authorized",
  "chatpass_v2_invalid_authorization_context",
])

/** The code the ai package gives a sign-in that no longer works. */
export const CHATGPT_SIGNED_OUT = "chatgpt_signed_out"

export function chatgptBody(
  req: ModelRequest,
  disabled: ReadonlySet<string> = new Set(),
  account?: string,
): Record<string, unknown> {
  const namespaced = !disabled.has("namespace")
  const tools =
    req.tools.length && req.model.caps.tools === "native"
      ? req.tools.map((t) => ({
          type: "function",
          name: t.name,
          description: t.description,
          parameters: t.parameters,
          strict: false,
        }))
      : []
  const input: ResponsesItem[] = toResponsesInput(adaptThinking(req.messages, CHATGPT_DIALECT), {
    images: req.model.caps.images,
    dialect: CHATGPT_DIALECT,
    ...(namespaced && tools.length ? { namespace: CHATGPT_TOOL_NAMESPACE } : {}),
    ...(account ? { account } : {}),
  })
  // Without namespaces, the other documented way: tools offered from the start of the input.
  if (tools.length && !namespaced) input.unshift({ type: "additional_tools", role: "developer", tools })
  const body: Record<string, unknown> = { model: req.model.id }
  if (req.systemPrompt) body.instructions = req.systemPrompt
  body.input = input
  body.stream = true
  body.store = false
  if (tools.length && namespaced) {
    body.tools = [
      {
        type: "namespace",
        name: CHATGPT_TOOL_NAMESPACE,
        description: "Tools of the Amira coding agent: files, shell, search and more.",
        tools,
      },
    ]
  }
  if (req.toolChoice === "none" && tools.length) body.tool_choice = "none"
  if (req.reasoning && !disabled.has("reasoning")) {
    body.reasoning = { effort: req.reasoning.effort, summary: "auto" }
  }
  return body
}

/** Maps an `error` from a response body or event, with the plan's codes and their statuses. */
export function chatgptError(raw: unknown): { error: ModelError; retryable: boolean } {
  const { error, retryable } = bodyError(raw)
  const status = error.code ? CHATGPT_ERROR_STATUS[error.code] : undefined
  if (status === undefined) return { error, retryable }
  return {
    error: { ...error, status: error.status ?? status },
    retryable: !FINAL_CODES.has(error.code!) && status >= 500,
  }
}

/** A feature a refusal names; `remember` when later requests should leave it out too. */
export interface Refusal {
  capability: ChatgptCapability
  remember: boolean
}

/**
 * Which feature a 400 refuses, when it is one that can be left out. Only the plan's
 * unsupported-capability code or an error `param` naming the feature count (never the
 * message text). A refused reasoning effort value is left out of this request only: another
 * effort may well be accepted.
 */
export function refusedCapability(
  e: ModelError,
  disabled: ReadonlySet<string>,
  sent: { reasoning: boolean; namespace: boolean } = { reasoning: true, namespace: true },
): Refusal | undefined {
  if (e.status !== 400) return undefined
  const param = (e.param ?? "").toLowerCase()
  if (!param) return undefined
  const unsupported = e.code === "subscription_sharing_unsupported_capability"
  const found: Refusal[] = []
  if (sent.reasoning && (param === "reasoning" || param.startsWith("reasoning."))) {
    found.push({ capability: "reasoning", remember: param !== "reasoning.effort" })
  }
  // The namespace is the only tool sent (tools[0]); its type or the namespace itself is named.
  if (
    sent.namespace &&
    (param.includes("namespace") ||
      param === "tools" ||
      param === "tools[0]" ||
      param === "tools[0].type" ||
      (unsupported && param.startsWith("tools")))
  ) {
    found.push({ capability: "namespace", remember: true })
  }
  return found.find((r) => !disabled.has(r.capability))
}

const OUTPUT = new Set<StreamEvent["type"]>([
  "content.start",
  "text.delta",
  "thinking.start",
  "thinking.delta",
  "toolCall.delta",
  "serverTool",
])

export const openaiResponsesChatgpt: Dialect = {
  id: CHATGPT_DIALECT,
  async *stream(req: ModelRequest, ctx: DialectContext): AsyncGenerator<StreamEvent> {
    const disabled = new Set<string>(ctx.capabilities?.disabled() ?? [])
    const ref = { provider: req.model.provider, model: req.model.id }
    // The account is fixed for the whole request: a switch meanwhile does not change it.
    const account = ctx.auth?.account?.()
    // Refusals to remember once a request without them has been admitted.
    const pending: { capability: string; reason: string }[] = []
    const admitted = () => {
      for (const p of pending.splice(0)) ctx.capabilities?.disable(p.capability, p.reason)
    }
    // Force a refresh for the next send only; once one forced token came, never again.
    let force = false
    let refreshed = false
    let started = false
    // At most one forced refresh and one retry per feature left out, all before any output.
    for (let round = 0; round < 4; round++) {
      const acc = new ResponsesAccumulator(ref, undefined, {
        dialect: CHATGPT_DIALECT,
        ...(account ? { account } : {}),
        errorOf: chatgptError,
      })
      let token: string | undefined
      try {
        token = ctx.auth
          ? await ctx.auth.token({ force, signal: ctx.signal, ...(account ? { account } : {}) })
          : ctx.endpoint.apiKey
      } catch (err) {
        if (ctx.signal.aborted) {
          yield acc.fail({ message: "aborted", code: "aborted" }, false)
          return
        }
        yield authFailure(acc, err)
        return
      }
      if (!token) {
        yield acc.fail({ message: "not signed in to ChatGPT", code: CHATGPT_SIGNED_OUT, status: 401 }, false)
        return
      }
      // This send's token is the forced refresh; later sends (feature retries) use it as it is.
      const fresh = force
      if (force) refreshed = true
      force = false
      const body = chatgptBody(req, disabled, account)
      const reasoning = body.reasoning as { summary?: string } | undefined
      const sent = { reasoning: Boolean(body.reasoning), namespace: Boolean(body.tools) }
      let output = false
      let again: "auth" | "capability" | undefined
      for await (const ev of postStream({
        ctx,
        acc,
        url: `${ctx.endpoint.baseUrl.replace(/\/$/, "")}/responses`,
        // `session-id` is not in OpenAI's public docs: a documented exception (docs/providers.md),
        // measured to be what lets ChatGPT reuse a conversation's cached prompt prefix.
        headers: {
          authorization: `Bearer ${token}`,
          ...(req.cacheKey ? { "session-id": req.cacheKey } : {}),
        },
        body,
        thinkingDisplay: reasoning?.summary === "auto" ? "summarized" : undefined,
        readSSE,
        readPlain,
        errorOf: (raw) => chatgptError(raw),
      })) {
        if (ev.type !== "error") {
          // One start per request, however many times it is sent.
          if (ev.type === "start") {
            if (started) continue
            started = true
          }
          if (OUTPUT.has(ev.type) || ev.type === "done") {
            output = output || OUTPUT.has(ev.type)
            admitted()
          }
          yield ev
          continue
        }
        const failure = settle(ev)
        if (!output && failure.error.status === 401 && ctx.auth && !refreshed) {
          again = "auth"
          break
        }
        const refused = output ? undefined : refusedCapability(failure.error, disabled, sent)
        if (refused) {
          disabled.add(refused.capability)
          if (refused.remember) {
            pending.push({ capability: refused.capability, reason: failure.error.message.slice(0, 300) })
          }
          again = "capability"
          break
        }
        // Only a token refreshed for this very request and refused before any output means the
        // sign-in is gone; a 401 later in a stream is reported and the tokens kept.
        if (!output && fresh && failure.error.status === 401 && ctx.auth) {
          await Promise.resolve(ctx.auth.rejected?.(account, token)).catch(() => {})
          const label = ctx.auth.label?.(account)
          yield {
            ...failure,
            error: {
              ...failure.error,
              code: CHATGPT_SIGNED_OUT,
              message: `${failure.error.message} (the ChatGPT sign-in no longer works)`,
              ...(label ? { account: label } : {}),
            },
            retryable: false,
          }
          return
        }
        yield failure
        return
      }
      if (!again) return
      if (again === "auth") force = true
    }
  },
}

/** No retry for the plan's final errors; a bare 403 with no code gets one, for its hint. */
function settle(ev: ErrorEvent): ErrorEvent {
  const code = ev.error.code
  if (code && FINAL_CODES.has(code)) return { ...ev, retryable: false }
  if (!code && ev.error.status === 403) return { ...ev, error: { ...ev.error, code: "chatgpt_forbidden" } }
  return ev
}

function authFailure(acc: ResponsesAccumulator, err: unknown): ErrorEvent {
  if (err instanceof ProviderAuthError) {
    return acc.fail(
      {
        message: err.message,
        code: err.code,
        ...(err.retryable ? {} : { status: 401 }),
        ...(err.account ? { account: err.account } : {}),
      },
      err.retryable,
    )
  }
  const why = err instanceof Error ? err.message : String(err)
  return acc.fail({ message: `request failed: could not refresh the ChatGPT sign-in: ${why}` }, true)
}

async function* readSSE(
  body: ReadableStream<Uint8Array>,
  acc: ResponsesAccumulator,
  signal: AbortSignal,
): AsyncGenerator<StreamEvent> {
  yield { type: "start" }
  for await (const sse of parseSSE(body, signal)) {
    if (sse.data === "[DONE]") break
    const ev = parseJSON(sse.data)
    if (!ev) continue
    if (!ev.type && sse.event) ev.type = sse.event
    yield* acc.apply(ev)
    if (acc.terminal) {
      yield acc.terminal
      return
    }
  }
  // Only response.completed is success: a stream that stops short is a failure.
  yield acc.fail({ message: "the event stream ended before the response completed" }, true)
}

/** The plan always streams; anything else is an error body or junk. */
async function* readPlain(
  text: string,
  type: string,
  acc: ResponsesAccumulator,
): AsyncGenerator<StreamEvent> {
  const json = parseJSON(text)
  if (json?.error) {
    const { error, retryable } = chatgptError(json.error)
    yield acc.fail(error, retryable)
    return
  }
  yield acc.fail({ message: `expected an event stream, got ${type}: ${text.slice(0, 500)}` }, false)
}
