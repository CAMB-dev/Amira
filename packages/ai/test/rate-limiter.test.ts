import { expect, test } from "bun:test"
import { createAi } from "../src/client.ts"
import { RATE_QUIET_MS, type RateClock, RateLimiter, type RateSlot } from "../src/rate-limiter.ts"
import type { StreamEvent } from "../src/types.ts"
import { delta, events, sseResponse } from "./helpers.ts"

/** A manual clock: timers fire only through advance(). */
function fakeClock() {
  let now = 1_000_000
  let seq = 0
  const timers = new Map<number, { at: number; fn: () => void }>()
  const clock: RateClock = {
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = ++seq
      timers.set(id, { at: now + ms, fn })
      return id
    },
    clearTimeout: (h) => void timers.delete(h as number),
  }
  const advance = (ms: number) => {
    const end = now + ms
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
      if (!due) break
      timers.delete(due[0])
      now = Math.max(now, due[1].at)
      due[1].fn()
    }
    now = end
  }
  return { clock, advance, timers }
}

const live = () => new AbortController().signal
const flush = () => new Promise((r) => setTimeout(r, 0))
async function take(l: RateLimiter, n: number): Promise<RateSlot[]> {
  const out: RateSlot[] = []
  for (let i = 0; i < n; i++) out.push((await l.acquire(live()))!)
  return out
}

test("starts unlimited: nothing queues, wouldWait is false", async () => {
  const l = new RateLimiter()
  expect(l.wouldWait()).toBe(false)
  const slots = await take(l, 50)
  expect(l.inFlight).toBe(50)
  expect(l.queued).toBe(0)
  for (const s of slots) s.release()
  expect(l.inFlight).toBe(0)
})

test("a 429 halves the limit; later callers queue FIFO and start as slots free", async () => {
  const f = fakeClock()
  const l = new RateLimiter({ clock: f.clock })
  const slots = await take(l, 4)
  slots[0]!.rateLimited()
  expect(l.limit).toBe(2)
  // The rest of the same burst do not cut again.
  slots[1]!.rateLimited()
  slots[2]!.rateLimited()
  expect(l.limit).toBe(2)
  slots[0]!.release()
  slots[1]!.release()
  slots[2]!.release()
  expect(l.inFlight).toBe(1)
  const order: number[] = []
  const waiting = [1, 2, 3].map((i) =>
    l.acquire(live()).then((s) => {
      order.push(i)
      return s!
    }),
  )
  await flush()
  expect(order).toEqual([1]) // limit 2, one already in flight
  expect(l.queued).toBe(2)
  const s1 = (await waiting[0])!
  s1.release()
  await flush()
  expect(order).toEqual([1, 2])
  ;(await waiting[1])!.release()
  await flush()
  expect(order).toEqual([1, 2, 3])
  ;(await waiting[2])!.release()
  slots[3]!.release()
  expect(l.inFlight).toBe(0)
})

test("Retry-After pauses the whole provider", async () => {
  const f = fakeClock()
  const l = new RateLimiter({ clock: f.clock })
  const [a] = await take(l, 1)
  a!.rateLimited(5000)
  a!.release()
  let got = false
  void l.acquire(live()).then(() => {
    got = true
  })
  await flush()
  expect(got).toBe(false)
  expect(l.wouldWait()).toBe(true)
  f.advance(4999)
  await flush()
  expect(got).toBe(false)
  f.advance(1)
  await flush()
  expect(got).toBe(true)
})

test("successes raise the limit by one (additive increase), until the quiet period lifts it", async () => {
  const f = fakeClock()
  const l = new RateLimiter({ clock: f.clock })
  const slots = await take(l, 8)
  slots[0]!.rateLimited()
  expect(l.limit).toBe(4)
  for (const s of slots) s.release()
  const succeed = async (n: number) => {
    for (let i = 0; i < n; i++) {
      const s = (await l.acquire(live()))!
      s.succeeded()
      s.release()
    }
  }
  await succeed(3)
  expect(l.limit).toBe(4)
  await succeed(1)
  expect(l.limit).toBe(5)
  f.advance(RATE_QUIET_MS)
  expect(l.wouldWait()).toBe(false)
  expect(l.limit).toBe(Number.POSITIVE_INFINITY)
})

test("the quiet period frees callers already queued, without waiting for a new request", async () => {
  const f = fakeClock()
  const l = new RateLimiter({ clock: f.clock })
  const slots = await take(l, 2)
  slots[0]!.rateLimited()
  expect(l.limit).toBe(1)
  // Both still run (a long stream); a third caller queues behind the lowered limit.
  let got = false
  void l.acquire(live()).then(() => {
    got = true
  })
  await flush()
  expect(got).toBe(false)
  f.advance(RATE_QUIET_MS - 1)
  await flush()
  expect(got).toBe(false)
  f.advance(1)
  await flush()
  expect(got).toBe(true)
})

test("a hard cap bounds the limit and the recovery", async () => {
  const l = new RateLimiter({ maxConcurrent: 2 })
  expect(l.limit).toBe(2)
  const [a, b] = await take(l, 2)
  let third = false
  void l.acquire(live()).then(() => {
    third = true
  })
  await flush()
  expect(third).toBe(false)
  a!.rateLimited()
  expect(l.limit).toBe(1)
  a!.release()
  b!.release()
  await flush()
  expect(third).toBe(true)
})

test("an abort while queued leaves the queue at once", async () => {
  const l = new RateLimiter({ maxConcurrent: 1 })
  const [a] = await take(l, 1)
  const ctl = new AbortController()
  const queued = l.acquire(ctl.signal)
  const next = l.acquire(live())
  expect(l.queued).toBe(2)
  ctl.abort()
  expect(await queued).toBeUndefined()
  expect(l.queued).toBe(1)
  a!.release()
  expect(await next).toBeDefined()
  expect(await l.acquire(ctl.signal)).toBeUndefined()
})

test("release is idempotent", async () => {
  const l = new RateLimiter()
  const [a] = await take(l, 1)
  a!.release()
  a!.release()
  expect(l.inFlight).toBe(0)
  a!.rateLimited() // after release: ignored
  expect(l.limit).toBe(Number.POSITIVE_INFINITY)
})

// ---- through the client ----

const provider = (id: string) => ({ id, dialect: "openai-chat", baseUrl: `http://${id}/v1` })
const ok = () => sseResponse([delta({ content: "hi" }), delta({}, "stop")])

function client(fetchImpl: (url: string, init: RequestInit) => Promise<Response>, ids = ["test"]) {
  const ai = createAi({
    retry: { baseDelayMs: 1, retries: 6 },
    fetch: ((url: string | URL | Request, init: RequestInit = {}) =>
      fetchImpl(String(url), init)) as typeof fetch,
    providers: ids.map(provider),
  })
  const run = (id = "test", signal?: AbortSignal) =>
    events(ai.stream({ model: ai.model(`${id}/m`), systemPrompt: "", messages: [], tools: [] }, signal))
  return { ai, run }
}

const last = (evs: StreamEvent[]) => evs.at(-1)!

test("a provider that never answers 429 is untouched: no rate.wait, no queueing", async () => {
  let open = 0
  let peak = 0
  const { run } = client(async () => {
    peak = Math.max(peak, ++open)
    await flush()
    open--
    return ok()
  })
  const all = await Promise.all(Array.from({ length: 12 }, () => run()))
  expect(peak).toBe(12)
  for (const evs of all) {
    expect(evs.some((e) => e.type === "rate.wait")).toBe(false)
    expect(last(evs).type).toBe("done")
  }
})

test("16 callers against a server that allows 3 concurrent all finish without exhausting retries", async () => {
  let open = 0
  let peak = 0
  let rejected = 0
  const { run } = client(async () => {
    if (open >= 3) {
      rejected++
      return new Response("slow down", { status: 429 })
    }
    peak = Math.max(peak, ++open)
    await new Promise((r) => setTimeout(r, 15))
    open--
    return ok()
  })
  const all = await Promise.all(Array.from({ length: 16 }, () => run()))
  for (const evs of all) expect(last(evs).type).toBe("done")
  expect(peak).toBe(3)
  expect(rejected).toBeLessThan(16 * 3) // a handful of 429s teach the limit; then callers queue
  expect(all.some((evs) => evs.some((e) => e.type === "rate.wait"))).toBe(true)
})

test("each retry attempt takes a slot again, and none is held while backing off", async () => {
  let calls = 0
  const { ai, run } = client(async () => (++calls <= 1 ? new Response("x", { status: 429 }) : ok()))
  const evs = await run()
  expect(calls).toBe(2)
  expect(last(evs).type).toBe("done")
  // Both slots are back: the limiter does not leak.
  const again = await run()
  expect(last(again).type).toBe("done")
  expect(ai.providers()).toHaveLength(1)
})

test("providers are independent", async () => {
  const gate = Promise.withResolvers<void>()
  let calls = 0
  const { run } = client(
    async (url) => {
      if (url.includes("//a/")) {
        if (++calls === 1) return new Response("x", { status: 429, headers: { "retry-after": "30" } })
        await gate.promise
      }
      return ok()
    },
    ["a", "b"],
  )
  const a = run("a")
  await flush()
  await flush()
  const b = await run("b")
  expect(last(b).type).toBe("done")
  expect(b.some((e) => e.type === "rate.wait")).toBe(false)
  gate.resolve()
  void a
})

test("an abort while waiting in the queue ends with an aborted error and frees the queue", async () => {
  const { run } = client(async () => new Response("x", { status: 429, headers: { "retry-after": "60" } }))
  const ctl = new AbortController()
  const first = run("test", ctl.signal)
  await flush()
  await flush()
  const second = run("test", ctl.signal)
  await flush()
  ctl.abort()
  const evs = await second
  expect(last(evs)).toMatchObject({ type: "error", error: { code: "aborted" } })
  await first
})
