import { IDLE_TIMEOUT_HINT, modelErrorKind } from "./errors.ts"
import type { RateLimiter, RateSlot } from "./rate-limiter.ts"
import {
  DEFAULT_FIRST_CONTENT_TIMEOUT_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_RETRY_ATTEMPTS,
  DEFAULT_RETRY_BASE_DELAY_MS,
  DEFAULT_RETRY_MAX_DELAY_MS,
} from "./settings-defaults.ts"
import type { AssistantMessage, ModelRef, StreamEvent } from "./types.ts"

type ErrorEvent = Extract<StreamEvent, { type: "error" }>

export interface RetryOptions {
  /** Attempts after the first. See DEFAULT_RETRY_ATTEMPTS; 0 turns retrying off. */
  retries?: number
  /** Backoff before the first retry, doubling each time. See DEFAULT_RETRY_BASE_DELAY_MS. */
  baseDelayMs?: number
  /** A Retry-After longer than this is not waited out; the error is returned instead. See DEFAULT_RETRY_MAX_DELAY_MS. */
  maxDelayMs?: number
  /** Maximum time to wait for the first content event. See DEFAULT_FIRST_CONTENT_TIMEOUT_MS; 0 disables it. */
  firstContentTimeoutMs?: number
  /**
   * Maximum silence after content has streamed. See DEFAULT_IDLE_TIMEOUT_MS; 0 disables it. While a hosted
   * tool (a web search the provider runs) is in progress, at least SERVER_TOOL_IDLE_MS.
   */
  idleTimeoutMs?: number
  /** Deadline for all native compaction attempts and backoff. See DEFAULT_NATIVE_COMPACTION_TIMEOUT_MS; 0 disables it. */
  nativeCompactionTimeoutMs?: number
}

/** The idle limit while a hosted tool runs: the server may be quiet (pings only) the whole time. */
export const SERVER_TOOL_IDLE_MS = 600_000

// Content already streamed: sending again would repeat it. A hosted search already shown (and
// paid for) counts too: sending again would search again.
const CONTENT = new Set<StreamEvent["type"]>(["text.delta", "thinking.delta", "toolCall.delta", "serverTool"])
// Native block starts and reasoning boundaries end the first-content wait (the model is working,
// silently), but nothing was shown or kept yet, so the attempt can still be sent again.
const ACTIVITY = new Set<StreamEvent["type"]>([...CONTENT, "content.start", "thinking.start", "thinking.end"])

/**
 * Sends a request again after a retryable failure, as long as nothing was streamed yet (D52):
 * exponential backoff, or the server's Retry-After when it gave one. Each retry is announced
 * with a retry event. An abort during the wait ends the stream with an aborted error.
 *
 * Two timers end an attempt that stalls: no content event within firstContentTimeoutMs
 * (retried like any transient failure), or silence longer than idleTimeoutMs after content
 * (not sent again: the partial reply was already shown, and a hosted search would run twice;
 * it ends with a timeout error that keeps the partial text). A reasoning start alone switches
 * to the idle timer but streams nothing, so a later failure is still retried. Keep-alives never
 * reach this layer, so they reset neither timer.
 *
 * With a limiter, every attempt first takes a concurrency slot (announced by a rate.wait event
 * when it has to queue; the timers start only after that) and gives it back when the attempt
 * ends, before any backoff. A 429 tells the limiter to slow down; a finished reply to speed up.
 */
export async function* withRetry(
  open: (signal: AbortSignal) => AsyncIterable<StreamEvent>,
  signal: AbortSignal,
  opts: RetryOptions = {},
  model?: ModelRef,
  limiter?: RateLimiter,
): AsyncGenerator<StreamEvent> {
  const retries = opts.retries ?? DEFAULT_RETRY_ATTEMPTS
  const base = opts.baseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS
  const max = opts.maxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS
  const firstContentTimeoutMs = timeoutValue(opts.firstContentTimeoutMs, DEFAULT_FIRST_CONTENT_TIMEOUT_MS)
  const idleTimeoutMs = timeoutValue(opts.idleTimeoutMs, DEFAULT_IDLE_TIMEOUT_MS)
  let started = false
  for (let attempt = 0; ; attempt++) {
    if (signal.aborted) {
      yield aborted(undefined)
      return
    }
    let slot: RateSlot | undefined
    if (limiter) {
      if (limiter.wouldWait()) {
        yield { type: "rate.wait", provider: model?.provider ?? "", queued: limiter.queued + 1 }
      }
      slot = await limiter.acquire(signal)
      if (!slot || signal.aborted) {
        slot?.release()
        yield aborted(undefined)
        return
      }
    }
    let content = false
    let active = false
    let attemptObserved = false
    let failed: ErrorEvent | undefined
    let partial: AssistantMessage | undefined
    const runningServerTools = new Set<string>()
    const attemptController = new AbortController()
    const abortAttempt = () => attemptController.abort()
    signal.addEventListener("abort", abortAttempt, { once: true })

    const iterator = open(attemptController.signal)[Symbol.asyncIterator]()
    let timer: ReturnType<typeof setTimeout> | undefined
    let deadline = 0
    let timerDeadline = 0
    let armedMs = 0
    let timedOut = false
    let resolveTimeout: (() => void) | undefined
    const checkTimeout = () => {
      const remaining = deadline - performance.now()
      if (remaining > 0) {
        timerDeadline = deadline
        timer = setTimeout(checkTimeout, remaining)
        return
      }
      timer = undefined
      timedOut = true
      attemptController.abort()
      resolveTimeout?.()
    }
    const arm = (ms: number) => {
      armedMs = ms
      if (ms <= 0) {
        clearTimeout(timer)
        timer = undefined
        return
      }
      deadline = performance.now() + ms
      // Extensions only move the deadline; the existing timer will recheck it. A shorter
      // allowance (notably after a hosted tool finishes) must take effect immediately.
      if (timer !== undefined && deadline >= timerDeadline) return
      clearTimeout(timer)
      timerDeadline = deadline
      timer = setTimeout(checkTimeout, ms)
    }
    arm(firstContentTimeoutMs)

    try {
      while (true) {
        const next = iterator.next().then((result) => ({ result }))
        // Keep only the current wait's resolver, not one pending promise accumulating a
        // Promise.race reaction for every delta in a long stream.
        const outcome =
          armedMs > 0
            ? await new Promise<{ result: IteratorResult<StreamEvent> } | { timedOut: true }>(
                (resolve, reject) => {
                  resolveTimeout = () => resolve({ timedOut: true })
                  if (timedOut) resolveTimeout()
                  next.then(resolve, reject)
                },
              )
            : await next
        resolveTimeout = undefined
        if ("timedOut" in outcome) {
          void Promise.resolve(iterator.return?.()).catch(() => {})
          if (signal.aborted) {
            yield aborted(partial)
            return
          }
          const timeoutError = timeoutFailure(active, content, armedMs, model, partial)
          if (!content && attempt < retries) {
            failed = timeoutError
            break
          }
          yield attempt > 0 ? retried(timeoutError, attempt) : timeoutError
          return
        }
        const { value, done } = outcome.result
        if (done) break
        const ev = value
        // Non-start events distinguish an opened retry from backoff, except an abort:
        // it looks just like the synthetic backoff abort below. Give that first event
        // an explicit boundary, without splitting an already-observed attempt or
        // changing real request.start events (including their metadata).
        if (attempt > 0 && !attemptObserved && ev.type === "error" && ev.error.code === "aborted") {
          yield { type: "request.start" }
        }
        if (ev.type === "start") {
          if (!started) yield ev
          started = true
          continue
        }
        attemptObserved = true
        if (slot) {
          if (ev.type === "done") slot.succeeded()
          else if (ev.type === "error" && (ev.error.kind ?? modelErrorKind(ev.error)) === "rate") {
            slot.rateLimited(ev.retryAfterMs)
          }
        }
        if (ev.type === "error" && ev.retryable && !content && attempt < retries && !signal.aborted) {
          failed = ev
          break
        }
        if (ACTIVITY.has(ev.type)) {
          active = true
          if (
            CONTENT.has(ev.type) &&
            ((ev.type !== "text.delta" && ev.type !== "thinking.delta") || ev.text.length > 0) &&
            (ev.type !== "toolCall.delta" || Boolean(ev.name || ev.argsDelta))
          ) {
            content = true
          }
          partial = notePartial(partial, ev, model)
          if (ev.type === "serverTool") {
            if (ev.block.status === "running") runningServerTools.add(ev.block.id)
            else runningServerTools.delete(ev.block.id)
          }
          arm(
            runningServerTools.size && idleTimeoutMs > 0
              ? Math.max(idleTimeoutMs, SERVER_TOOL_IDLE_MS)
              : idleTimeoutMs,
          )
        }
        // The final failure says how often it was retried.
        yield ev.type === "error" && attempt > 0 && ev.error.code !== "aborted" ? retried(ev, attempt) : ev
      }
    } finally {
      slot?.release()
      clearTimeout(timer)
      if (!signal.aborted) attemptController.abort()
      if (failed) void Promise.resolve(iterator.return?.()).catch(() => {})
      signal.removeEventListener("abort", abortAttempt)
    }
    if (!failed) return
    const delayMs = failed.retryAfterMs ?? base * 2 ** attempt
    if (delayMs > max) {
      yield attempt > 0 ? retried(failed, attempt) : failed
      return
    }
    yield { type: "request.end", message: failed.message }
    yield { type: "retry", attempt: attempt + 1, maxRetries: retries, delayMs, error: failed.error }
    if (!(await sleep(delayMs, signal))) {
      yield {
        type: "error",
        error: { message: "aborted", code: "aborted" },
        retryable: false,
        message: { ...failed.message, stopReason: "aborted" },
      }
      return
    }
  }
}

const timeoutValue = (value: number | undefined, fallback: number) =>
  value === undefined ? fallback : Math.max(0, Math.floor(value))

function notePartial(
  partial: AssistantMessage | undefined,
  ev: StreamEvent,
  model: ModelRef | undefined,
): AssistantMessage | undefined {
  if ((ev.type !== "text.delta" && ev.type !== "thinking.delta") || !ev.text) return partial
  const base =
    partial ??
    ({
      role: "assistant",
      content: [],
      model: model ?? { provider: "", model: "" },
      stopReason: "error",
    } satisfies AssistantMessage)
  const last = base.content.at(-1)
  if (ev.type === "text.delta" && last?.type === "text") {
    return {
      ...base,
      content: [...base.content.slice(0, -1), { ...last, text: last.text + ev.text }],
    }
  }
  if (ev.type === "thinking.delta" && last?.type === "thinking") {
    return {
      ...base,
      content: [...base.content.slice(0, -1), { ...last, text: last.text + ev.text }],
    }
  }
  return {
    ...base,
    content: [
      ...base.content,
      ev.type === "text.delta" ? { type: "text", text: ev.text } : { type: "thinking", text: ev.text },
    ],
  }
}

function timeoutFailure(
  hadActivity: boolean,
  hadContent: boolean,
  timeoutMs: number,
  model: ModelRef | undefined,
  lastMessage: AssistantMessage | undefined,
): ErrorEvent {
  const message = hadActivity
    ? `model stream was idle for ${timeoutMs} ms`
    : `model produced no content within ${timeoutMs} ms`
  const hint = hadContent ? `. ${IDLE_TIMEOUT_HINT}` : ""
  return {
    type: "error",
    error: { message: message + hint, code: "timeout", status: 408 },
    retryable: true,
    message:
      lastMessage ??
      ({
        role: "assistant",
        content: [],
        model: model ?? { provider: "", model: "" },
        stopReason: "error",
      } satisfies AssistantMessage),
  }
}

function aborted(lastMessage: AssistantMessage | undefined): ErrorEvent {
  return {
    type: "error",
    error: { message: "aborted", code: "aborted" },
    retryable: false,
    message: lastMessage
      ? { ...lastMessage, stopReason: "aborted" }
      : { role: "assistant", content: [], model: { provider: "", model: "" }, stopReason: "aborted" },
  }
}

function retried(ev: ErrorEvent, retries: number): ErrorEvent {
  return { ...ev, error: { ...ev.error, retries } }
}

/** Resolves true after ms, or false as soon as the signal aborts. */
export function sleep(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(false)
    const done = (ok: boolean) => {
      clearTimeout(timer)
      signal.removeEventListener("abort", onAbort)
      resolve(ok)
    }
    const onAbort = () => done(false)
    const timer = setTimeout(() => done(true), ms)
    signal.addEventListener("abort", onAbort, { once: true })
  })
}
