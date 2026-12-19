import { expect, test } from "bun:test"
import {
  type AssistantMessage,
  createAi,
  createMockDialect,
  type Dialect,
  type Message,
  type MockStep,
  userMessage,
} from "@amira/ai"
import { type AnyEvent, defineTool, textResult } from "@amira/api"
import { Agent, AgentAbortedError } from "../src/agent.ts"
import { EventBus } from "../src/event-bus.ts"

function setup(steps: MockStep[]) {
  const mock = createMockDialect(steps)
  const ai = createAi({ dialects: [mock], providers: [{ id: "mock", dialect: "mock", baseUrl: "" }] })
  const bus = new EventBus()
  const events: AnyEvent[] = []
  bus.subscribe((e) => void events.push(e))
  const agent = new Agent({ ai, model: ai.model("mock/test"), cwd: process.cwd(), systemPrompt: "", bus })
  return { agent, mock, bus, events }
}

/** A tool that waits until released, so a test can steer while it runs. */
function gate() {
  let release!: () => void
  let started!: () => void
  const running = new Promise<void>((r) => {
    started = r
  })
  const released = new Promise<void>((r) => {
    release = r
  })
  const tool = defineTool({
    name: "wait",
    description: "",
    parameters: {},
    execute: async () => {
      started()
      await released
      return textResult("waited")
    },
  })
  return { tool, running, release }
}

const texts = (messages: Message[]) =>
  messages.map((m) =>
    m.role === "toolResult"
      ? "result"
      : `${m.role}:${m.content.map((b) => (b.type === "text" ? b.text : b.type)).join("|")}`,
  )

test("a steering message waits for the running tool and joins the history before the next call", async () => {
  const { agent, mock, bus, events } = setup([{ toolCalls: [{ name: "wait", args: {} }] }, { text: "ok" }])
  const g = gate()
  agent.tools.register(g.tool, "test")
  const done = agent.prompt("go")
  const turnId = agent.turnId
  await g.running
  agent.steer("also do B")
  expect(mock.requests.length).toBe(1)
  g.release()
  expect(await done).toEqual({ reason: "done", steps: 2 })
  await bus.flush()
  expect(texts(mock.requests[1]!.messages)).toEqual([
    "user:go",
    "assistant:toolCall",
    "result",
    "user:also do B",
  ])
  const steer = events.filter((e) => e.type === "turn.steer")
  expect(steer.map((e) => e.type === "turn.steer" && e.data.state)).toEqual(["queued", "injected"])
  expect(steer.every((e) => e.turnId === turnId)).toBe(true)
  const order = events.map((e) => e.type)
  expect(order.indexOf("tool.execute.end")).toBeLessThan(order.lastIndexOf("turn.steer"))
})

test("a steer aborts the steer signal of running tools only until it reaches the model", async () => {
  const { agent } = setup([
    { toolCalls: [{ name: "wait", args: {} }] },
    { toolCalls: [{ name: "probe", args: {} }] },
    { text: "ok" },
  ])
  const g = gate()
  const seen: (boolean | undefined)[] = []
  agent.tools.register(
    defineTool({
      name: "wait",
      description: "",
      parameters: {},
      execute: async (_args, ctx) => {
        const result = await g.tool.execute({}, ctx)
        seen.push(ctx.steerSignal?.aborted)
        return result
      },
    }),
    "test",
  )
  agent.tools.register(
    defineTool({
      name: "probe",
      description: "",
      parameters: {},
      execute: async (_args, ctx) => {
        seen.push(ctx.steerSignal?.aborted)
        return textResult("probed")
      },
    }),
    "test",
  )
  const done = agent.prompt("go")
  await g.running
  agent.steer("also do B")
  g.release()
  expect(await done).toEqual({ reason: "done", steps: 3 })
  // The waiting call saw the steer; the call after the model read it waits normally again.
  expect(seen).toEqual([true, false])
})

test("messages queued when the turn ends become the next prompt, as one turn", async () => {
  const { agent, bus, events } = setup([{ text: "first reply", delayMs: 5 }, { text: "second" }])
  const done = agent.prompt("go")
  await Bun.sleep(8)
  agent.steer("one")
  agent.steer("two")
  await done
  while (agent.turnId || agent.messages.length < 4) await Bun.sleep(5)
  await bus.flush()
  expect(texts(agent.messages)).toEqual([
    "user:go",
    "assistant:first reply",
    "user:one|two",
    "assistant:second",
  ])
  const starts = events.filter((e) => e.type === "turn.start")
  expect(starts.length).toBe(2)
  // Each queued message is marked promoted, pointing at the turn it starts.
  const steers = events.flatMap((e) => (e.type === "turn.steer" ? [e] : []))
  expect(steers.map((e) => e.data.state)).toEqual(["queued", "queued", "promoted", "promoted"])
  for (const e of steers.slice(2)) {
    expect(e.data.state === "promoted" && e.data.nextTurnId).toBe(starts[1]!.turnId!)
    expect(e.turnId).toBe(starts[0]!.turnId!)
    expect(e.seq).toBeLessThan(starts[1]!.seq)
  }
})

test("promoted messages keep their display: one as it is, several joined in order", async () => {
  const { agent } = setup([{ text: "first", delayMs: 5 }, { text: "second", delayMs: 5 }, { text: "third" }])
  const done = agent.prompt("go")
  await Bun.sleep(8)
  const skill = userMessage("skill text", { text: "/s", note: "Loaded skill s (1 line)" })
  agent.steer(skill)
  await done
  // The promoted turn has started, and is still waiting for its reply.
  expect(agent.turnId).toBeDefined()
  expect(agent.messages[2]).toBe(skill)
  agent.steer("plain")
  agent.steer(userMessage("more skill", { text: "/t", note: "Loaded skill t (2 lines)" }))
  while (agent.messages.length < 6 || agent.turnId) await Bun.sleep(5)
  expect(agent.messages[4]).toEqual({
    role: "user",
    content: [
      { type: "text", text: "plain" },
      { type: "text", text: "more skill" },
    ],
    display: { text: "plain\n/t", note: "Loaded skill t (2 lines)" },
  })
})

test("steering with no turn running starts one", async () => {
  const { agent } = setup([{ text: "hi" }])
  agent.steer("hello")
  expect(agent.turnId).toBeDefined()
  while (agent.turnId) await Bun.sleep(5)
  expect(texts(agent.messages)).toEqual(["user:hello", "assistant:hi"])
})

test("an abort drops queued steering messages and says so", async () => {
  const { agent, bus, events } = setup([{ toolCalls: [{ name: "wait", args: {} }] }, { text: "never" }])
  const g = gate()
  agent.tools.register(g.tool, "test")
  const done = agent.prompt("go")
  await g.running
  agent.steer("later")
  agent.abort()
  g.release()
  expect((await done).reason).toBe("aborted")
  await Bun.sleep(20)
  await bus.flush()
  const states = events.flatMap((e) => (e.type === "turn.steer" ? [e.data.state] : []))
  expect(states).toEqual(["queued", "dropped"])
  expect(agent.turnId).toBeUndefined()
  expect(texts(agent.messages)).not.toContain("user:later")
})

test("prompt takes a caller-chosen turn id and exposes it synchronously", async () => {
  const { agent, bus, events } = setup([{ text: "hi" }])
  const done = agent.prompt("go", { turnId: "t_mine" })
  expect(agent.turnId).toBe("t_mine")
  await done
  await bus.flush()
  expect(agent.turnId).toBeUndefined()
  expect(events.filter((e) => e.type === "turn.start")[0]!.turnId).toBe("t_mine")
})

test("messages sent during a manual compaction start one turn when it ends", async () => {
  const { agent, mock, bus, events } = setup([
    { text: "r1" },
    { text: "r2" },
    { text: "SUMMARY", delayMs: 50 },
    { text: "after" },
  ])
  await agent.prompt("q1")
  await agent.prompt("q2")
  const compacted = agent.compact()
  expect(agent.busy).toBe(true)
  const result = agent.prompt("sent while compacting", { turnId: "t_later" })
  agent.steer("and this too")
  // A second prompt is refused, as it is while a turn runs.
  await expect(agent.prompt("third")).rejects.toThrow("already running")
  expect(agent.turnId).toBeUndefined()
  expect(await compacted).toBe(true)
  // The turn is running by the time compact() resolves.
  expect(agent.turnId).toBe("t_later")
  expect(await result).toEqual({ reason: "done", steps: 1 })
  await bus.flush()
  expect(mock.requests).toHaveLength(4)
  const last = mock.requests[3]!.messages.at(-1)!
  expect(texts([last])).toEqual(["user:sent while compacting|and this too"])
  const steers = events.filter((e) => e.type === "turn.steer")
  expect(steers.map((e) => [e.data.state, e.turnId])).toEqual([
    ["queued", undefined],
    ["promoted", undefined],
  ])
  expect(steers[1]!.data).toMatchObject({ nextTurnId: "t_later" })
})

test("aborting a manual compaction drops what was sent meanwhile, like aborting a turn", async () => {
  const { agent, mock, bus, events } = setup([{ text: "r1" }, { text: "r2" }, { text: "S", delayMs: 200 }])
  await agent.prompt("q1")
  await agent.prompt("q2")
  const compacted = agent.compact()
  const held = agent.prompt("held")
  agent.steer("steered")
  agent.abort()
  expect(await compacted).toBe(false)
  await expect(held).rejects.toBeInstanceOf(AgentAbortedError)
  await bus.flush()
  expect(agent.busy).toBe(false)
  expect(JSON.stringify(mock.requests)).not.toContain("held")
  expect(events.filter((e) => e.type === "turn.start")).toHaveLength(2)
  const steers = events
    .filter((e) => e.type === "turn.steer")
    .map((e) => [e.data.state, texts([e.data.message])[0]])
  expect(steers).toEqual([
    ["queued", "user:steered"],
    ["dropped", "user:held"],
    ["dropped", "user:steered"],
  ])
})

test("a steer during a manual compaction is not lost when the compaction fails", async () => {
  const { agent, mock } = setup([
    { text: "r1" },
    { text: "r2" },
    { error: { message: "no" } },
    { text: "after" },
  ])
  await agent.prompt("q1")
  await agent.prompt("q2")
  const compacted = agent.compact()
  agent.steer("keep me")
  expect(await compacted).toBe(false)
  while (agent.busy) await Bun.sleep(5)
  expect(texts([mock.requests.at(-1)!.messages.at(-1)!])).toEqual(["user:keep me"])
})

test("a failed work hold promotes queued input once and keeps its chosen turn id", async () => {
  const { agent, mock, bus, events } = setup([{ text: "done" }])
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const held = agent.hold("reload", async () => {
    await gate
    throw new Error("reload failed")
  })
  const failed = held.catch((error: unknown) => error)
  expect(agent.busy).toBe(true)
  expect(agent.holdingFor).toBe("reload")
  const reply = agent.prompt("held prompt", { turnId: "t_held" })
  agent.steer("held steer")
  await expect(agent.hold("other work", async () => {})).rejects.toThrow("already running")
  await expect(agent.prompt("second prompt")).rejects.toThrow("already running")
  expect(mock.requests).toHaveLength(0)
  release()
  expect(await failed).toMatchObject({ message: "reload failed" })
  expect((await reply).reason).toBe("done")
  await bus.flush()
  expect(agent.holdingFor).toBeUndefined()
  expect(mock.requests).toHaveLength(1)
  expect(texts(mock.requests[0]!.messages)).toEqual(["user:held prompt|held steer"])
  expect(events.find((e) => e.type === "turn.start")?.turnId).toBe("t_held")
  expect(events.filter((e) => e.type === "turn.steer").map((e) => e.data)).toMatchObject([
    { state: "queued" },
    { state: "promoted", nextTurnId: "t_held" },
  ])
  await agent.dispose()
})

test("disposal drops held input without promoting a turn when the work finishes", async () => {
  const { agent, mock, bus, events } = setup([{ text: "must not run" }])
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const held = agent.hold("reload", async () => gate)
  const reply = agent.prompt("held prompt")
  const rejected = reply.catch((error: unknown) => error)
  agent.steer("held steer")
  await agent.dispose()
  expect(await rejected).toBeInstanceOf(AgentAbortedError)
  release()
  await held
  await bus.flush()
  expect(agent.holdingFor).toBeUndefined()
  expect(mock.requests).toHaveLength(0)
  expect(events.some((e) => e.type === "turn.start")).toBe(false)
  expect(events.filter((e) => e.type === "turn.steer").map((e) => e.data.state)).toEqual([
    "queued",
    "dropped",
    "dropped",
  ])
})

test("a reply that still ends done after an abort ends the turn aborted and drops the steering", async () => {
  // A dialect that does not look at its signal: it finishes the reply whatever happens.
  let finish!: () => void
  const finishing = new Promise<void>((r) => {
    finish = r
  })
  let calls = 0
  const stubborn: Dialect = {
    id: "stubborn",
    async *stream(req) {
      calls++
      const message: AssistantMessage = {
        role: "assistant",
        content: [{ type: "text", text: "first after" }],
        model: { provider: req.model.provider, model: req.model.id },
        stopReason: "end",
      }
      yield { type: "start" }
      yield { type: "text.delta", index: 0, text: "first" }
      await finishing
      yield { type: "text.delta", index: 0, text: " after" }
      yield { type: "done", message }
    },
  }
  const ai = createAi({ dialects: [stubborn], providers: [{ id: "s", dialect: "stubborn", baseUrl: "" }] })
  const bus = new EventBus()
  const events: AnyEvent[] = []
  bus.subscribe((e) => void events.push(e))
  const agent = new Agent({ ai, model: ai.model("s/m"), cwd: process.cwd(), systemPrompt: "", bus })
  let interrupted = false
  bus.subscribe((e) => {
    if (e.type !== "message.delta" || interrupted) return
    interrupted = true
    agent.steer("queued follow-up")
    agent.abort()
    finish()
  })
  const r = await agent.prompt("go")
  await bus.flush()
  expect(r.reason).toBe("aborted")
  expect(calls).toBe(1)
  const steer = events.filter((e) => e.type === "turn.steer")
  expect(steer.map((e) => e.type === "turn.steer" && e.data.state)).toEqual(["queued", "dropped"])
  expect(agent.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" })
})

test("a rider joins a model call that happens anyway, once, and never starts a turn", async () => {
  const mock = createMockDialect([{ text: "one" }, { text: "two" }])
  const ai = createAi({ dialects: [mock], providers: [{ id: "mock", dialect: "mock", baseUrl: "" }] })
  let pending: string | undefined
  const agent = new Agent({
    ai,
    model: ai.model("mock/test"),
    cwd: process.cwd(),
    systemPrompt: "S",
    bus: new EventBus(),
    // Says it once: it sees the conversation, so it can tell what was already said.
    rider: (messages) =>
      pending && !messages.some((m) => m.role === "user" && JSON.stringify(m.content).includes(pending!))
        ? userMessage(pending)
        : undefined,
  })
  await agent.prompt("first")
  expect(mock.requests).toHaveLength(1)
  // Nothing to say yet, and having something to say starts nothing.
  pending = "MODE ON"
  await new Promise((r) => setTimeout(r, 30))
  expect(mock.requests).toHaveLength(1)
  await agent.prompt("second")
  expect(mock.requests).toHaveLength(2)
  const texts = mock.requests[1]!.messages.filter((m) => m.role === "user").map((m) =>
    JSON.stringify(m.content),
  )
  // After the user's own message, at the tail, and stored in the history.
  expect(texts.at(-2)).toContain("second")
  expect(texts.at(-1)).toContain("MODE ON")
  expect(agent.messages.filter((m) => JSON.stringify(m.content).includes("MODE ON"))).toHaveLength(1)
  expect(mock.requests[1]!.systemPrompt).toBe(mock.requests[0]!.systemPrompt)
  await agent.dispose("exit")
})

test("a rider that throws is skipped and the turn goes on", async () => {
  const mock = createMockDialect([{ text: "fine" }])
  const ai = createAi({ dialects: [mock], providers: [{ id: "mock", dialect: "mock", baseUrl: "" }] })
  const agent = new Agent({
    ai,
    model: ai.model("mock/test"),
    cwd: process.cwd(),
    systemPrompt: "",
    bus: new EventBus(),
    rider: () => {
      throw new Error("broken hook")
    },
  })
  const result = await agent.prompt("hello")
  expect(result.reason).toBe("done")
  expect(mock.requests).toHaveLength(1)
  await agent.dispose("exit")
})
