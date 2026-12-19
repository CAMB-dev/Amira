import { afterAll, afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { type AnyEvent, defineExtension, type Settings, type UltraSubagentsApi } from "@amira/api"
import {
  createAi,
  createMockDialect,
  type MockReply,
  type ModelRequest,
} from "../../../packages/ai/src/index.ts"
import { Agent, EventBus, InterceptorRegistry, ToolRegistry } from "../../../packages/core/src/index.ts"
import {
  AgentTree,
  ExtensionHost,
  ULTRA_OFF_MESSAGE,
  UltraSubagents,
  ultraOnMessage,
  ultraSubagentsCommand,
} from "../../../packages/host/src/index.ts"
import { SPAWN_TEST_TIMEOUT_MS } from "../../../scripts/spawn-test.ts"
import { cleanupSpawnWork } from "../../builtin-tools/test/util.ts"
import { createAgentExtension, type RunGit } from "../src/index.ts"
import { ULTRA_CHILD_INSTRUCTIONS } from "../src/start-child.ts"

setDefaultTimeout(60_000)

const roots: Agent[] = []
const dirs: string[] = []
const savedHome = process.env.AMIRA_HOME
afterEach(async () => {
  await cleanupSpawnWork(
    "ultra teardown",
    roots.splice(0).map((root) => () => root.dispose()),
  )
}, SPAWN_TEST_TIMEOUT_MS)
afterAll(async () => {
  if (savedHome === undefined) delete process.env.AMIRA_HOME
  else process.env.AMIRA_HOME = savedHome
  for (const d of dirs) await rm(d, { recursive: true, force: true })
}, SPAWN_TEST_TIMEOUT_MS)

async function tempDir(prefix: string) {
  const d = await mkdtemp(path.join(os.tmpdir(), prefix))
  dirs.push(d)
  return d
}

/** No repository here: the workspace provider's git calls just fail. */
const noGit: RunGit = async () => ({ code: 1, stdout: "", stderr: "not a repository" })

const textOf = (m: ModelRequest["messages"][number] | undefined) =>
  m?.content.map((b) => (b.type === "text" ? b.text : "")).join("") ?? ""
const allText = (req: ModelRequest) => req.messages.map(textOf).join("\n")
/** The task a request's session was given: its first user message. */
const taskOf = (req: ModelRequest) => textOf(req.messages[0])
const spawn = (...prompts: string[]): MockReply => ({
  toolCalls: [
    {
      name: "agent",
      args: { tasks: prompts.map((prompt) => ({ title: `Task ${prompt}`, prompt })) },
    },
  ],
})

async function setup(
  reply: (req: ModelRequest) => MockReply,
  opts: { settings?: Settings; extension?: (api: UltraSubagentsApi | undefined) => void } = {},
) {
  process.env.AMIRA_HOME = await tempDir("amira-ultra-home-")
  const cwd = await tempDir("amira-ultra-cwd-")
  const mock = createMockDialect()
  for (let i = 0; i < 300; i++) mock.push(reply)
  const ai = createAi({
    dialects: [mock],
    providers: [{ id: "mock", dialect: "mock", baseUrl: "" }],
    retry: { retries: 0 },
  })
  const bus = new EventBus()
  const events: AnyEvent[] = []
  bus.subscribe((e) => void events.push(e))
  const interceptors = new InterceptorRegistry()
  const tools = new ToolRegistry()
  const settings: Settings = {
    ...opts.settings,
    subagents: { background: false, ...opts.settings?.subagents },
  }
  const host = new ExtensionHost({ bus, interceptors, tools, cwd, settings })
  const tree = new AgentTree({
    ai,
    sections: () => [{ name: "identity", text: "child" }],
    ...(settings.subagents?.maxDepth ? { maxDepth: settings.subagents.maxDepth } : {}),
    ...(settings.subagents?.maxConcurrent ? { maxConcurrent: settings.subagents.maxConcurrent } : {}),
    ...(settings.budget ? { budget: settings.budget } : {}),
  })
  const root = new Agent({
    ai,
    model: ai.model("mock/big"),
    cwd,
    systemPrompt: "commander",
    bus,
    interceptors,
    tools,
    tree,
    abortGraceMs: 30_000,
  })
  roots.push(root)
  const confirms: string[] = []
  let answer: boolean | undefined = true
  let unavailable: string | undefined
  const ultra = new UltraSubagents({
    tree,
    bus,
    settings: () => settings,
    agent: () => root,
    confirm: async (title, message) => {
      confirms.push(`${title}\n${message}`)
      return answer
    },
    unavailable: () => unavailable,
  })
  host.setUltraSubagents(ultra)
  host.commands.register(ultraSubagentsCommand(ultra), "builtin:host")
  expect(await host.load(createAgentExtension({ git: noGit }), "builtin:agent")).toBe(true)
  if (opts.extension) {
    const ext = opts.extension
    expect(
      await host.load(
        defineExtension((api) => ext(api.ultraSubagents)),
        "test-ext",
      ),
    ).toBe(true)
  }
  const notices = async () => {
    await bus.flush()
    return events.flatMap((e) =>
      e.type === "extension.notice" && e.data.source === "ultra-subagents" ? [e.data.text] : [],
    )
  }
  const changes = async () => {
    await bus.flush()
    return events.flatMap((e) => (e.type === "subagents.ultra.changed" ? [e.data] : []))
  }
  return {
    root,
    mock,
    bus,
    events,
    tree,
    ultra,
    host,
    notices,
    changes,
    confirms,
    setAnswer: (a: boolean | undefined) => {
      answer = a
    },
    setUnavailable: (u: string | undefined) => {
      unavailable = u
    },
  }
}

/** Commander starts L1; each level starts the next until L3, which answers. */
const nested = (req: ModelRequest): MockReply => {
  const task = taskOf(req)
  if (req.messages.at(-1)?.role === "toolResult") return { text: `done ${task}` }
  if (task === "L1") return spawn("L2")
  if (task === "L2") return spawn("L3")
  if (task === "L3") return { text: "deepest" }
  return spawn("L1")
}
const requestFor = (mock: { requests: ModelRequest[] }, task: string) =>
  mock.requests.find((r) => taskOf(r) === task)
const toolNames = (req: ModelRequest | undefined) => req?.tools?.map((t) => t.name) ?? []

test("normal depth 2 gives the grandchild no agent tools; ultra depth 3 lets it start a level-3 sub-agent", async () => {
  const off = await setup(nested)
  await off.root.prompt("go")
  expect(toolNames(requestFor(off.mock, "L1"))).toContain("agent")
  expect(toolNames(requestFor(off.mock, "L2"))).not.toContain("agent")
  expect(requestFor(off.mock, "L3")).toBeUndefined()

  const on = await setup(nested)
  on.ultra.set(true, "you")
  expect(on.tree.maxDepth).toBe(3)
  await on.root.prompt("go")
  expect(toolNames(requestFor(on.mock, "L2"))).toContain("agent")
  expect(requestFor(on.mock, "L3")).toBeDefined()
  // L3 is at the limit: it gets no agent tools.
  expect(toolNames(requestFor(on.mock, "L3"))).not.toContain("agent")
  on.ultra.set(false, "you")
  expect(on.tree.maxDepth).toBe(2)
})

test("turning on swaps depth and concurrency for new spawns, off restores them, and 0 means unlimited", async () => {
  const { tree, ultra } = await setup(() => ({ text: "ok" }), {
    settings: { subagents: { maxConcurrent: 3, ultra: { maxDepth: 0, maxConcurrent: 0, maxAgents: 0 } } },
  })
  expect([tree.maxDepth, tree.maxConcurrent]).toEqual([2, 3])
  ultra.set(true, "you")
  expect([tree.maxDepth, tree.maxConcurrent]).toEqual([Infinity, Infinity])
  // A reload while on changes the configured limit, not the one in force.
  tree.setMaxConcurrent(5)
  expect(tree.maxConcurrent).toBe(Infinity)
  ultra.set(false, "you")
  expect([tree.maxDepth, tree.maxConcurrent]).toEqual([2, 5])
})

test("the ON and OFF messages reach the model in the conversation; system prompt and tools stay byte-identical", async () => {
  const { root, mock, ultra } = await setup(() => ({ text: "ok" }), {
    settings: { subagents: { ultra: { maxAgents: 7, budget: { tokens: 90000 } } } },
  })
  await root.prompt("first")
  ultra.set(true, "you")
  await root.prompt("second")
  ultra.set(false, "you")
  await root.prompt("third")
  const [a, b, c] = mock.requests
  const on = ultraOnMessage({ maxDepth: 3, maxConcurrent: 16, maxAgents: 7, budget: { tokens: 90000 } })
  expect(on).toContain("down to 3 levels")
  expect(on).toContain("Up to 16 run at once; the rest wait their turn.")
  expect(on).toContain("At most 7 sub-agents may be started in all.")
  expect(on).toContain("This mode may spend up to 90000 tokens.")
  expect(allText(a!)).not.toContain("Ultra sub-agents")
  expect(allText(b!)).toContain(on)
  expect(allText(c!)).toContain(ULTRA_OFF_MESSAGE)
  // It is a message of the conversation, never part of the cached prefix.
  expect(b!.messages.some((m) => m.role === "user" && textOf(m) === on)).toBe(true)
  expect(b!.systemPrompt).toBe(a!.systemPrompt)
  expect(c!.systemPrompt).toBe(a!.systemPrompt)
  expect(JSON.stringify(b!.tools)).toBe(JSON.stringify(a!.tools))
  expect(JSON.stringify(c!.tools)).toBe(JSON.stringify(a!.tools))
})

test("the ON message is delivered again after a compaction and to another conversation", async () => {
  const { root, mock, ultra, bus } = await setup(() => ({ text: "ok" }))
  ultra.set(true, "you")
  await root.prompt("first")
  const on = ultraOnMessage({ maxDepth: 3, maxConcurrent: 16, maxAgents: 50 })
  const count = (req: ModelRequest) => req.messages.filter((m) => textOf(m) === on).length
  expect(count(mock.requests[0]!)).toBe(1)
  bus.emit("compact.end", { replaced: 2, summary: "", tokensBefore: 10, tokensAfter: 5 } as never, {
    sessionId: root.sessionId,
  })
  await bus.flush()
  await root.prompt("after compaction")
  expect(count(mock.requests.at(-1)!)).toBe(2)
})

test("children are told they may delegate only when ultra is on and they can spawn", async () => {
  const off = await setup(nested)
  await off.root.prompt("go")
  expect(requestFor(off.mock, "L1")!.systemPrompt).not.toContain(ULTRA_CHILD_INSTRUCTIONS)

  const on = await setup(nested)
  on.ultra.set(true, "you")
  await on.root.prompt("go")
  expect(requestFor(on.mock, "L1")!.systemPrompt).toContain(ULTRA_CHILD_INSTRUCTIONS)
  expect(requestFor(on.mock, "L2")!.systemPrompt).toContain(ULTRA_CHILD_INSTRUCTIONS)
  // At depth 3 nobody can spawn further.
  expect(requestFor(on.mock, "L3")!.systemPrompt).not.toContain(ULTRA_CHILD_INSTRUCTIONS)
})

test("the ultra budget counts from when the mode is turned on and refuses with its own error", async () => {
  let round = 0
  const { root, ultra, notices } = await setup(
    (req) => {
      const task = taskOf(req)
      if (task.startsWith("B")) return { text: "spent", usage: { input: 600 } }
      if (req.messages.at(-1)?.role === "toolResult") return { text: "done" }
      round++
      return round === 1 ? { text: "warm up", usage: { input: 5000 } } : spawn(`B${round}`)
    },
    { settings: { subagents: { ultra: { budget: { tokens: 500 } } } } },
  )
  await root.prompt("warm up")
  ultra.set(true, "you")
  expect(ultra.state().tokens).toBe(0)
  await root.prompt("spend")
  expect(ultra.state().tokens).toBeGreaterThanOrEqual(600)
  await root.prompt("again")
  const results = root.messages.filter((m) => m.role === "toolResult").map(textOf)
  expect(results.at(-1)).toContain("the ultra sub-agents budget is spent")
  expect(results.at(-1)).toContain("finish the task with the sub-agents and results you already have")
  expect((await notices()).some((n) => n.includes("its budget is spent"))).toBe(true)
})

test("maxAgents refuses spawns past the limit with a notice; 0 means unlimited", async () => {
  const reply = (req: ModelRequest): MockReply =>
    taskOf(req).startsWith("T")
      ? { text: "ok" }
      : req.messages.at(-1)?.role === "toolResult"
        ? { text: "done" }
        : spawn("T1", "T2", "T3")
  const capped = await setup(reply, { settings: { subagents: { ultra: { maxAgents: 2 } } } })
  capped.ultra.set(true, "you")
  await capped.root.prompt("go")
  const text = textOf(capped.root.messages.find((m) => m.role === "toolResult"))
  expect(text).toContain("setting subagents.ultra.maxAgents")
  expect(capped.ultra.state().started).toBe(2)
  expect((await capped.notices()).some((n) => n.includes("raise subagents.ultra.maxAgents"))).toBe(true)

  const open = await setup(reply, { settings: { subagents: { ultra: { maxAgents: 0 } } } })
  open.ultra.set(true, "you")
  await open.root.prompt("go")
  expect(open.ultra.state().started).toBe(3)
})

test("sub-agents an extension starts in a group count toward maxAgents", async () => {
  const { root, tree, ultra } = await setup(() => ({ text: "ok" }), {
    settings: { subagents: { ultra: { maxAgents: 2 } } },
  })
  ultra.set(true, "you")
  const group = tree.createGroup(root, { name: "swarm", maxAgents: 10 })
  group.spawn({ prompt: "a" })
  group.spawn({ prompt: "b" })
  expect(() => group.spawn({ prompt: "c" })).toThrow("subagents.ultra.maxAgents")
  expect(ultra.state().started).toBe(2)
  await tree.waitForChildren()
})

test("stop turns the mode off and stops running and queued sub-agents, reporting the count", async () => {
  const { root, tree, ultra, notices } = await setup(
    (req) =>
      taskOf(req).startsWith("S")
        ? { text: "slow", delayMs: 20_000 }
        : req.messages.at(-1)?.role === "toolResult"
          ? { text: "done" }
          : { text: "idle" },
    { settings: { subagents: { ultra: { maxConcurrent: 2 } } } },
  )
  ultra.set(true, "you")
  const kids = ["S1", "S2", "S3"].map((prompt) => tree.spawn(root, { prompt }))
  expect(kids.map((k) => k.state)).toContain("queued")
  expect(ultra.stop("you")).toBe(3)
  const results = await Promise.all(kids.map((k) => k.result()))
  expect(results.map((r) => r.status)).toEqual(["aborted", "aborted", "aborted"])
  expect(ultra.on).toBe(false)
  expect((await notices()).some((n) => n.startsWith("Stopped 3 sub-agents"))).toBe(true)
})

test("user reminders fire at 10 sub-agents started, and on/off notices say who switched", async () => {
  const tasks = Array.from({ length: 10 }, (_, i) => `R${i}`)
  const { root, ultra, notices, changes } = await setup((req) =>
    taskOf(req).startsWith("R")
      ? { text: "ok" }
      : req.messages.at(-1)?.role === "toolResult"
        ? { text: "done" }
        : spawn(...tasks),
  )
  ultra.set(true, "--ultra-subagents")
  await root.prompt("go")
  expect((await notices()).some((n) => n.startsWith("Ultra sub-agents: 10 sub-agents started"))).toBe(true)
  expect((await notices()).some((n) => n.startsWith("Ultra sub-agents: 25"))).toBe(false)
  ultra.set(false, "you")
  expect((await notices())[0]).toContain("Ultra sub-agents mode is on (by --ultra-subagents)")
  expect((await notices())[0]).toContain("No budget is set; set one with subagents.ultra.budget")
  expect((await notices()).at(-1)).toContain("Ultra sub-agents mode is off (by you): 10 sub-agents started")
  expect(await changes()).toEqual([
    { on: true, by: "--ultra-subagents", maxDepth: 3, maxConcurrent: 16, maxAgents: 50 },
    { on: false, by: "you", maxDepth: 3, maxConcurrent: 16, maxAgents: 50 },
  ])
})

test("the budget reminder fires at 80 percent", async () => {
  const { root, ultra, notices } = await setup(() => ({ text: "ok", usage: { input: 850 } }), {
    settings: { subagents: { ultra: { budget: { tokens: 1000 } } } },
  })
  ultra.set(true, "you")
  await root.prompt("go")
  expect((await notices()).some((n) => n.includes("80% of its budget"))).toBe(true)
})

test("extension requests follow subagents.ultra.extensions and are attributed to the extension", async () => {
  let api: UltraSubagentsApi | undefined
  const capture = (a: UltraSubagentsApi | undefined) => {
    api = a
  }
  // ask: the user is asked, with the reason and the limits.
  const ask = await setup(() => ({ text: "ok" }), { extension: capture })
  expect(await api!.request(true, "fan out the audit")).toEqual({ on: true })
  expect(ask.confirms[0]).toContain("Extension test-ext asks: fan out the audit")
  expect(ask.confirms[0]).toContain("depth 3, 16 at once, at most 50 sub-agents")
  expect(api!.state()).toMatchObject({ on: true, by: "test-ext", maxDepth: 3, maxConcurrent: 16 })
  expect((await ask.notices())[0]).toContain("(by extension test-ext)")
  expect((await ask.changes())[0]).toMatchObject({ on: true, by: "test-ext" })
  // Any extension may turn it off.
  expect(await api!.request(false, "done")).toEqual({ on: false })

  ask.setAnswer(false)
  expect(await api!.request(true, "again")).toEqual({ on: false, refused: "the user declined" })
  ask.setUnavailable("print mode")
  expect(await api!.request(true, "again")).toEqual({
    on: false,
    refused: "nobody can confirm it here (print mode)",
  })

  // allow: on without asking; limits are the user's whatever the request carries.
  const allow = await setup(() => ({ text: "ok" }), {
    extension: capture,
    settings: { subagents: { ultra: { extensions: "allow", maxConcurrent: 4 } } },
  })
  const loose = api!.request as unknown as (on: boolean, reason: string, limits: unknown) => Promise<unknown>
  expect(await loose(true, "go wide", { maxConcurrent: 0, maxAgents: 0 })).toEqual({ on: true })
  expect(allow.confirms).toEqual([])
  expect(allow.tree.maxConcurrent).toBe(4)
  expect(api!.state()).toMatchObject({ maxConcurrent: 4, maxAgents: 50 })

  // deny: refused.
  const deny = await setup(() => ({ text: "ok" }), {
    extension: capture,
    settings: { subagents: { ultra: { extensions: "deny" } } },
  })
  expect(await api!.request(true, "go")).toEqual({
    on: false,
    refused: 'settings "subagents.ultra.extensions" is "deny"',
  })
  expect(deny.ultra.on).toBe(false)
})

test("/ultra-subagents prints the state and switches the mode; the model cannot", async () => {
  const { root, ultra, host } = await setup(() => ({ text: "/ultra-subagents on" }))
  await root.prompt("turn on ultra mode")
  expect(ultra.on).toBe(false)
  const printed: string[] = []
  const command = host.commands.get("ultra-subagents")!
  expect(command.source).toBe("builtin:host")
  const ctx = { print: (text: string) => void printed.push(text) } as never
  await command.def.run("", ctx)
  expect(printed[0]).toContain("Ultra sub-agents mode: off")
  expect(printed[0]).toContain("Budget: no budget (set subagents.ultra.budget)")
  await command.def.run("on", ctx)
  expect(ultra.state()).toMatchObject({ on: true, by: "you" })
  await command.def.run("", ctx)
  expect(printed[1]).toContain("Ultra sub-agents mode: on (by you)")
  expect(printed[1]).toContain("Limits: depth 3, 16 at once, at most 50 sub-agents")
  expect(printed[1]).toContain("Since it was turned on: 0 sub-agents started, 0 tokens spent")
  await command.def.run("off", ctx)
  expect(ultra.on).toBe(false)
  expect(() => command.def.run("sideways", ctx)).toThrow("use on, off or stop")
})
