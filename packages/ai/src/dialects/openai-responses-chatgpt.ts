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

/** Which feature a refusal names, when it is one that can be left out. */
export function refusedCapability(
  e: ModelError,
  disabled: ReadonlySet<string>,
): ChatgptCapability | undefined {
  if (e.status !== 400) return undefined
  const param = (e.param ?? "").toLowerCase()
  const said = e.message.toLowerCase()
  const unsupported = e.code === "subscription_sharing_unsupported_capability"
  const candidates: ChatgptCapability[] = []
  if (param.startsWith("reasoning") || (unsupported && said.includes("reasoning")))
    candidates.push("reasoning")
  if (param.includes("namespace") || said.includes("namespace") || (unsupported && param.startsWith("tools")))
    candidates.push("namespace")
  return candidates.find((c) => !disabled.has(c))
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
    let force = false
    // At most one forced refresh and one retry per feature left out, all before any output.
    for (let round = 0; round < 4; round++) {
      const acc = new ResponsesAccumulator(ref, undefined, {
        dialect: CHATGPT_DIALECT,
        errorOf: chatgptError,
      })
      let token: string | undefined
      try {
        token = ctx.auth ? await ctx.auth.token({ force, signal: ctx.signal }) : ctx.endpoint.apiKey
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
      const body = chatgptBody(req, disabled)
      const reasoning = body.reasoning as { summary?: string } | undefined
      let output = false
      let again: "auth" | "capability" | undefined
      for await (const ev of postStream({
        ctx,
        acc,
        url: `${ctx.endpoint.baseUrl.replace(/\/$/, "")}/responses`,
        headers: { authorization: `Bearer ${token}` },
        body,
        thinkingDisplay: reasoning?.summary === "auto" ? "summarized" : undefined,
        readSSE,
        readPlain,
        errorOf: (raw) => chatgptError(raw),
      })) {
        if (ev.type !== "error") {
          if (OUTPUT.has(ev.type)) output = true
          yield ev
          continue
        }
        const failure = settle(ev)
        if (!output && failure.error.status === 401 && ctx.auth && !force) {
          again = "auth"
          break
        }
        const refused = output ? undefined : refusedCapability(failure.error, disabled)
        if (refused) {
          disabled.add(refused)
          ctx.capabilities?.disable(refused, failure.error.message.slice(0, 300))
          again = "capability"
          break
        }
        if (failure.error.status === 401 && ctx.auth) {
          await Promise.resolve(ctx.auth.rejected?.()).catch(() => {})
          yield {
            ...failure,
            error: {
              ...failure.error,
              code: CHATGPT_SIGNED_OUT,
              message: `${failure.error.message} (the ChatGPT sign-in no longer works)`,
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
      { message: err.message, code: err.code, ...(err.retryable ? {} : { status: 401 }) },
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
