/**
 * Adaptive per-provider concurrency (AIMD). A limiter starts unlimited, so a provider that never
 * answers 429 is never queued. A 429 halves the limit (and honours Retry-After for every request
 * to that provider); consecutive successes raise it by one; a quiet period lifts it again.
 * Requests over the limit wait in a FIFO queue that an abort leaves at once.
 */

/** Successes in a row (at least this many, or the current limit) before the limit rises by one. */
export const RATE_MIN_SUCCESSES = 2
/** Without a 429 for this long the limit is lifted entirely. */
export const RATE_QUIET_MS = 60_000
/** A Retry-After longer than this pauses the provider for this long only. */
export const RATE_MAX_PAUSE_MS = 120_000
/** Above this the limit is no restriction worth keeping: it becomes unlimited. */
export const RATE_UNLIMITED_ABOVE = 64

export interface RateClock {
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

const realClock: RateClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
}

/** A held concurrency slot. release() is idempotent. */
export interface RateSlot {
  /** The request finished with a complete reply: counts toward raising the limit. */
  succeeded(): void
  /** The provider answered 429; retryAfterMs is its Retry-After, when given. */
  rateLimited(retryAfterMs?: number): void
  release(): void
}

export interface RateLimiterOptions {
  /** Hard cap on concurrent requests (the limit never exceeds it). Default: none. */
  maxConcurrent?: number
  clock?: RateClock
}

interface Waiter {
  resolve(slot: RateSlot | undefined): void
}

export class RateLimiter {
  #limit: number
  #inFlight = 0
  #successes = 0
  #pausedUntil = 0
  #cuts = 0
  #lastRateAt = Number.NEGATIVE_INFINITY
  #queue: Waiter[] = []
  #timer: unknown
  readonly #cap: number
  readonly #clock: RateClock

  constructor(opts: RateLimiterOptions = {}) {
    this.#cap =
      opts.maxConcurrent && opts.maxConcurrent > 0 ? Math.floor(opts.maxConcurrent) : Number.POSITIVE_INFINITY
    this.#clock = opts.clock ?? realClock
    this.#limit = this.#cap
  }

  get limit(): number {
    return this.#limit
  }
  get inFlight(): number {
    return this.#inFlight
  }
  get queued(): number {
    return this.#queue.length
  }

  /** Whether a request made now would have to wait. */
  wouldWait(): boolean {
    this.#decay()
    return this.#queue.length > 0 || !this.#canStart()
  }

  /** Resolves with a slot, or undefined once the signal aborts (the waiter is gone by then). */
  acquire(signal: AbortSignal): Promise<RateSlot | undefined> {
    if (signal.aborted) return Promise.resolve(undefined)
    this.#decay()
    if (this.#queue.length === 0 && this.#canStart()) return Promise.resolve(this.#grant())
    return new Promise((resolve) => {
      const waiter: Waiter = {
        resolve: (slot) => {
          signal.removeEventListener("abort", onAbort)
          resolve(slot)
        },
      }
      const onAbort = () => {
        const i = this.#queue.indexOf(waiter)
        if (i >= 0) this.#queue.splice(i, 1)
        waiter.resolve(undefined)
        this.#pump()
      }
      signal.addEventListener("abort", onAbort, { once: true })
      this.#queue.push(waiter)
      this.#pump()
    })
  }

  #canStart(): boolean {
    return this.#inFlight < this.#limit && this.#clock.now() >= this.#pausedUntil
  }

  #decay() {
    if (this.#limit !== this.#cap && this.#clock.now() - this.#lastRateAt >= RATE_QUIET_MS) {
      this.#limit = this.#cap
      this.#successes = 0
    }
  }

  #grant(): RateSlot {
    this.#inFlight++
    const cutsAtStart = this.#cuts
    let released = false
    return {
      succeeded: () => {
        if (!released) this.#success()
      },
      rateLimited: (retryAfterMs) => {
        if (!released) this.#rateLimited(cutsAtStart, retryAfterMs)
      },
      release: () => {
        if (released) return
        released = true
        this.#inFlight--
        this.#pump()
      },
    }
  }

  #success() {
    if (this.#limit >= this.#cap) return
    if (++this.#successes < Math.max(RATE_MIN_SUCCESSES, this.#limit)) return
    this.#successes = 0
    this.#limit = this.#limit + 1 > RATE_UNLIMITED_ABOVE ? this.#cap : Math.min(this.#cap, this.#limit + 1)
    this.#pump()
  }

  #rateLimited(cutsAtStart: number, retryAfterMs: number | undefined) {
    const now = this.#clock.now()
    this.#lastRateAt = now
    this.#successes = 0
    if (retryAfterMs !== undefined && retryAfterMs > 0) {
      this.#pausedUntil = Math.max(this.#pausedUntil, now + Math.min(retryAfterMs, RATE_MAX_PAUSE_MS))
    }
    // One cut per burst: a request sent before the last cut says nothing new.
    if (cutsAtStart < this.#cuts) return
    this.#cuts++
    const basis = Math.min(this.#limit, Math.max(1, this.#inFlight))
    this.#limit = Math.max(1, Math.floor(basis / 2))
  }

  #pump() {
    this.#clock.clearTimeout(this.#timer)
    this.#timer = undefined
    this.#decay()
    while (this.#queue.length > 0 && this.#canStart()) this.#queue.shift()!.resolve(this.#grant())
    if (this.#queue.length === 0) return
    const now = this.#clock.now()
    // Wake for the end of a Retry-After pause, or for the quiet period that lifts a lowered limit.
    const pause = this.#pausedUntil - now
    const quiet =
      this.#limit !== this.#cap ? this.#lastRateAt + RATE_QUIET_MS - now : Number.POSITIVE_INFINITY
    const wait = pause > 0 ? pause : quiet
    if (wait > 0 && Number.isFinite(wait)) this.#timer = this.#clock.setTimeout(() => this.#pump(), wait)
  }
}

/** One limiter per provider, created on first use. */
export class RateLimiters {
  readonly #byProvider = new Map<string, RateLimiter>()
  constructor(private readonly clock?: RateClock) {}
  for(providerId: string): RateLimiter {
    let limiter = this.#byProvider.get(providerId)
    if (!limiter) {
      limiter = new RateLimiter(this.clock ? { clock: this.clock } : {})
      this.#byProvider.set(providerId, limiter)
    }
    return limiter
  }
}
