import type { DialectContext } from "../dialect.ts"
import { requestHeaders } from "../request-headers.ts"
import type { ModelError, StreamEvent } from "../types.ts"
import { bodyError, isRetryableBodyError, isRetryableStatus } from "./openai-chat-errors.ts"
import { withRetryAfter } from "./retry-after.ts"

export type ErrorEvent = Extract<StreamEvent, { type: "error" }>

/** The part of an accumulator the HTTP driver needs to report failures. */
export interface Failable {
  fail(error: ModelError, retryable: boolean): ErrorEvent
}

export interface StreamRequest<A extends Failable> {
  ctx: DialectContext
  acc: A
  url: string
  headers: Record<string, string>
  body: unknown
  /** How readable reasoning was requested in the actual body, not its eventual text length. */
  thinkingDisplay?: Extract<StreamEvent, { type: "request.start" }>["thinkingDisplay"]
  /** Reads an event stream; must end with one done or error event. */
  readSSE(body: ReadableStream<Uint8Array>, acc: A, signal: AbortSignal): AsyncGenerator<StreamEvent>
  /** Reads a 200 response that is not an event stream. */
  readPlain(text: string, contentType: string, acc: A): AsyncGenerator<StreamEvent>
  /** Reads response metadata before either the success or HTTP-error path. */
  responseHeaders?(headers: Headers, acc: A): void
  /** Transforms merged request headers before dispatch (e.g. appending feature beta flags). */
  transformHeaders?(headers: Record<string, string>): Record<string, string>
  /** Maps an HTTP error body's `error` field; defaults to the OpenAI shape. */
  errorOf?(raw: unknown, status?: number): { error: ModelError; retryable: boolean }
  /** Overrides HTTP status retryability; defaults to OpenAI status rules (429 / 5xx). */
  retryableStatus?(status: number): boolean
}

/**
 * POSTs a streaming request and hands the body to the dialect. Owns the failure paths
 * shared by all dialects: aborts, network errors, HTTP errors, and cancelling the body
 * when the consumer stops early.
 */
export async function* postStream<A extends Failable>(r: StreamRequest<A>): AsyncGenerator<StreamEvent> {
  const { ctx, acc } = r
  const aborted = () => acc.fail({ message: "aborted", code: "aborted" }, false)
  if (ctx.signal.aborted) {
    yield aborted()
    return
  }
  let res: Response
  try {
    const baseHeaders = requestHeaders(
      { "content-type": "application/json", ...r.headers },
      ctx.endpoint.headers,
      ctx.userAgent,
    )
    const init = {
      method: "POST",
      headers: r.transformHeaders ? r.transformHeaders(baseHeaders) : baseHeaders,
      body: JSON.stringify(r.body),
      signal: ctx.signal,
    }
    if (ctx.signal.aborted) {
      yield aborted()
      return
    }
    yield {
      type: "request.start",
      ...(r.thinkingDisplay ? { thinkingDisplay: r.thinkingDisplay } : {}),
    }
    res = await ctx.fetch(r.url, init)
  } catch (e) {
    if (ctx.signal.aborted) yield aborted()
    else yield acc.fail({ message: `request failed: ${(e as Error).message}` }, true)
    return
  }
  r.responseHeaders?.(res.headers, acc)
  if (!res.ok) {
    const detail = await res.text().catch(() => "")
    yield withRetryAfter(
      acc.fail(...httpError(res.status, detail, r.errorOf ?? bodyError, r.retryableStatus)),
      res.headers,
    )
    return
  }
  if (!res.body) {
    yield acc.fail({ message: `HTTP ${res.status} with an empty body`, status: res.status }, true)
    return
  }

  let body = res.body
  try {
    const type = res.headers.get("content-type") ?? ""
    let sse = type.includes("text/event-stream")
    // Some servers stream events without a content type; recognise them by their first bytes.
    if (!sse && !type) {
      const sniffed = await sniffEventStream(body)
      body = sniffed.body
      sse = sniffed.sse
    }
    const events = sse
      ? r.readSSE(body, acc, ctx.signal)
      : r.readPlain(await new Response(body).text(), type || "no content-type", acc)
    // Exactly one terminal event, whatever the reader does.
    for await (const ev of events) {
      yield ev
      if (ev.type === "done" || ev.type === "error") return
    }
    yield acc.fail({ message: "the response ended without a result" }, true)
  } catch (e) {
    if (ctx.signal.aborted) yield aborted()
    else yield acc.fail({ message: `stream failed: ${(e as Error).message}` }, true)
  } finally {
    // Covers consumers that stop before the body is read to the end.
    await body.cancel().catch(() => {})
  }
}

/**
 * Reads the first chunk of a body without a content type and says whether it starts like an
 * event stream (`event:`, `data:`, `id:`, `retry:` or a `:` comment line). The returned body
 * replays that chunk, so nothing is lost either way.
 */
export async function sniffEventStream(
  body: ReadableStream<Uint8Array>,
): Promise<{ sse: boolean; body: ReadableStream<Uint8Array> }> {
  const reader = body.getReader()
  const first = await reader.read()
  const head = first.done ? "" : new TextDecoder().decode(first.value.subarray(0, 64))
  const sse = /^\uFEFF?\s*(event:|data:|id:|retry:|:)/.test(head)
  const replay = new ReadableStream<Uint8Array>({
    start(controller) {
      if (first.done) controller.close()
      else controller.enqueue(first.value)
    },
    async pull(controller) {
      const next = await reader.read()
      if (next.done) controller.close()
      else controller.enqueue(next.value)
    },
    cancel(reason) {
      return reader.cancel(reason)
    },
  })
  return { sse, body: replay }
}

/** Keeps the HTTP status, but uses only the provider error's message/code from structured bodies. */
export function httpError(
  status: number,
  detail: string,
  errorOf: NonNullable<StreamRequest<Failable>["errorOf"]> = bodyError,
  retryableStatus: (status: number) => boolean = isRetryableStatus,
): [ModelError, boolean] {
  const error: ModelError = { message: `HTTP ${status}: ${detail.slice(0, 500)}`, status }
  let bodyRetryable = isRetryableBodyError(error)
  try {
    const parsed = JSON.parse(detail)
    const raw = Array.isArray(parsed) ? parsed[0]?.error : parsed?.error
    if (raw !== undefined) {
      const mapped = errorOf(raw, status)
      error.message = `HTTP ${status}: ${mapped.error.message.slice(0, 500)}`
      bodyRetryable = isRetryableBodyError({ ...mapped.error, status })
      const code = mapped.error.code
      if (code) error.code = code
      if (mapped.error.param) error.param = mapped.error.param
    }
  } catch {}
  return [error, retryableStatus(status) || bodyRetryable]
}

/** Parses an SSE data field as JSON, or returns undefined for junk. */
export function parseJSON(data: string): any {
  try {
    return JSON.parse(data)
  } catch {
    return undefined
  }
}
