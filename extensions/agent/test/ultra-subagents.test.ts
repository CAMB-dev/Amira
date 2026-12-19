import { afterAll, afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
  type AnyEvent,
  defineExtension,
  type Message,
  type Settings,
  type UltraSubagentsApi,
  type UltraSubagentsBy,
} from "@amira/api"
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

const USER: UltraSubagentsBy = { kind: "user" }
const FLAG: UltraSubagentsBy = { kind: "flag" }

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
const noGit: RunGit = async () => ({ ok: false, output: "not a repository" })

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
  const confirms: string[] = []
  let answer: boolean | undefined = true
  let unavailable: string | undefined
  let current: Agent | undefined
  const ultra = new UltraSubagents({
    tree,
    bus,
    settings: () => settings,
    sessionId: () => current?.sessionId,
    confirm: async (title, message) => {
      confirms.push(`${title}\n${message}`)
      return answer
    },
    unavailable: () => unavailable,
  })
  /** A top-level agent the way the session factory makes them: the ultra state rides along. */
  const newRoot = (messages?: Message[]) => {
    const agent = new Agent({
      ai,
      model: ai.model("mock/big"),
      cwd,
      systemPrompt: "commander",
      bus,
      interceptors,
      tools,
      tree,
      abortGraceMs: 30_000,
      noticeRetryMs: [20, 20, 20],
      ...(messages ? { messages } : {}),
      rider: (m) => ultra.rider(m),
    })
    roots.push(agent)
    current = agent
    return agent
  }
  const root = newRoot()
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
    newRoot,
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
  on.ultra.set(true, USER)
  expect(on.tree.maxDepth).toBe(3)
  await on.root.prompt("go")
  expect(toolNames(requestFor(on.mock, "L2"))).toContain("agent")
  expect(requestFor(on.mock, "L3")).toBeDefined()
  // L3 is at the limit: it gets no agent tools.
  expect(toolNames(requestFor(on.mock, "L3"))).not.toContain("agent")
  on.ultra.set(false, USER)
  expect(on.tree.maxDepth).toBe(2)
})

test("turning on swaps depth and concurrency for new spawns, off restores them, and 0 means unlimited", async () => {
  const { tree, ultra } = await setup(() => ({ text: "ok" }), {
    settings: { subagents: { maxConcurrent: 3, ultra: { maxDepth: 0, maxConcurrent: 0, maxAgents: 0 } } },
  })
  expect([tree.maxDepth, tree.maxConcurrent]).toEqual([2, 3])
  ultra.set(true, USER)
  expect([tree.maxDepth, tree.maxConcurrent]).toEqual([Infinity, Infinity])
  // A reload while on changes the configured limit, not the one in force.
  tree.setMaxConcurrent(5)
  expect(tree.maxConcurrent).toBe(Infinity)
  ultra.set(false, USER)
  expect([tree.maxDepth, tree.maxConcurrent]).toEqual([2, 5])
})

test("the ON and OFF messages reach the model in the conversation; system prompt and tools stay byte-identical", async () => {
  const { root, mock, ultra } = await setup(() => ({ text: "ok" }), {
    settings: { subagents: { ultra: { maxAgents: 7, budget: { tokens: 90000 } } } },
  })
  await root.prompt("first")
  ultra.set(true, USER)
  await root.prompt("second")
  ultra.set(false, USER)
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

const ON = ultraOnMessage({ maxDepth: 3, maxConcurrent: 16, maxAgents: 50 })
const countOn = (req: ModelRequest) => req.messages.filter((m) => textOf(m) === ON).length
const settle = () => new Promise((r) => setTimeout(r, 120))

test("after a real compaction the ON message is told again, once", async () => {
  const { root, mock, ultra } = await setup(() => ({ text: "ok" }))
  ultra.set(true, USER)
  for (const p of ["one", "two", "three", "four", "five", "six"]) await root.prompt(p)
  expect(countOn(mock.requests[0]!)).toBe(1)
  expect(await root.compact()).toBe(true)
  expect(root.messages.some((m) => textOf(m) === ON)).toBe(false)
  await root.prompt("after compaction")
  expect(countOn(mock.requests.at(-1)!)).toBe(1)
  await root.prompt("and again")
  expect(countOn(mock.requests.at(-1)!)).toBe(1)
})

test("a conversation becoming current is told the state it lacks, and a stale one is corrected", async () => {
  const { root, newRoot, mock, ultra } = await setup(() => ({ text: "ok" }))
  ultra.set(true, USER)
  await root.prompt("first")
  // Like /clear: a fresh conversation is told.
  await newRoot().prompt("fresh")
  expect(countOn(mock.requests.at(-1)!)).toBe(1)
  // Like /resume of a conversation that was told ON, while the mode is now off.
  const told = [...root.messages]
  ultra.set(false, USER)
  await newRoot(told).prompt("resumed")
  expect(textOf(mock.requests.at(-1)!.messages.at(-1))).toBe(ULTRA_OFF_MESSAGE)
  // A conversation never told anything hears nothing while the mode is off.
  await newRoot().prompt("plain")
  expect(allText(mock.requests.at(-1)!)).not.toContain("Ultra sub-agents")
})

test("toggling during a turn never starts or prolongs a turn; the message rides with the next one", async () => {
  const { root, mock, ultra, tree } = await setup((req) =>
    taskOf(req).startsWith("S") ? { text: "slow", delayMs: 5000 } : { text: "reply", delayMs: 80 },
  )
  const turn = root.prompt("first")
  await new Promise((r) => setTimeout(r, 20))
  ultra.set(true, USER)
  await turn
  await settle()
  expect(mock.requests).toHaveLength(1)
  await root.prompt("second")
  expect(countOn(mock.requests[1]!)).toBe(1)
  const third = root.prompt("third")
  await new Promise((r) => setTimeout(r, 20))
  ultra.set(false, USER)
  await third
  await settle()
  expect(mock.requests).toHaveLength(3)
  ultra.set(true, USER)
  tree.spawn(root, { prompt: "S1" })
  const fourth = root.prompt("fourth")
  await new Promise((r) => setTimeout(r, 20))
  expect(ultra.stop(USER)).toBe(1)
  await fourth
  await settle()
  expect(mock.requests.filter((r) => taskOf(r) !== "S1")).toHaveLength(4)
})

test("a failed turn that carried the ON message is not resent by itself", async () => {
  let fail = true
  const { root, mock, ultra, events, bus } = await setup(() =>
    fail ? { error: { message: "rate limited", status: 429 } } : { text: "ok" },
  )
  ultra.set(true, USER)
  const r = await root.prompt("go")
  expect(r.reason).toBe("error")
  fail = false
  await settle()
  await bus.flush()
  expect(mock.requests).toHaveLength(1)
  expect(events.some((e) => e.type === "notice.retry")).toBe(false)
  // The message stayed in the conversation: the next turn does not repeat it.
  await root.prompt("again")
  expect(countOn(mock.requests.at(-1)!)).toBe(1)
})

test("children are told they may delegate only when ultra is on and they can spawn", async () => {
  const off = await setup(nested)
  await off.root.prompt("go")
  expect(requestFor(off.mock, "L1")!.systemPrompt).not.toContain(ULTRA_CHILD_INSTRUCTIONS)

  const on = await setup(nested)
  on.ultra.set(true, USER)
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
  ultra.set(true, USER)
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
  capped.ultra.set(true, USER)
  await capped.root.prompt("go")
  const text = textOf(capped.root.messages.find((m) => m.role === "toolResult"))
  expect(text).toContain("setting subagents.ultra.maxAgents")
  expect(capped.ultra.state().started).toBe(2)
  expect((await capped.notices()).some((n) => n.includes("raise subagents.ultra.maxAgents"))).toBe(true)

  const open = await setup(reply, { settings: { subagents: { ultra: { maxAgents: 0 } } } })
  open.ultra.set(true, USER)
  await open.root.prompt("go")
  expect(open.ultra.state().started).toBe(3)
})

test("sub-agents an extension starts in a group count toward maxAgents", async () => {
  const { root, tree, ultra } = await setup(() => ({ text: "ok" }), {
    settings: { subagents: { ultra: { maxAgents: 2 } } },
  })
  ultra.set(true, USER)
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
  ultra.set(true, USER)
  const kids = ["S1", "S2", "S3"].map((prompt) => tree.spawn(root, { prompt }))
  expect(kids.map((k) => k.state)).toContain("queued")
  expect(ultra.stop(USER)).toBe(3)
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
  ultra.set(true, FLAG)
  await root.prompt("go")
  expect(
    (await notices()).some((n) =>
      n.startsWith("Ultra sub-agents (on by --ultra-subagents): 10 sub-agents started"),
    ),
  ).toBe(true)
  expect((await notices()).some((n) => n.includes(": 25 sub-agents"))).toBe(false)
  ultra.set(false, USER)
  expect((await notices())[0]).toContain("Ultra sub-agents mode is on (by --ultra-subagents)")
  expect((await notices())[0]).toContain("No budget is set; set one with subagents.ultra.budget")
  expect((await notices()).at(-1)).toContain("Ultra sub-agents mode is off (by you): 10 sub-agents started")
  expect(await changes()).toEqual([
    { on: true, by: FLAG, maxDepth: 3, maxConcurrent: 16, maxAgents: 50 },
    { on: false, by: USER, maxDepth: 3, maxConcurrent: 16, maxAgents: 50 },
  ])
})

test("the budget reminder fires at 80 percent", async () => {
  const { root, ultra, notices } = await setup(() => ({ text: "ok", usage: { input: 850 } }), {
    settings: { subagents: { ultra: { budget: { tokens: 1000 } } } },
  })
  ultra.set(true, USER)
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
  expect(api!.state()).toMatchObject({
    on: true,
    by: { kind: "extension", name: "test-ext" },
    maxDepth: 3,
    maxConcurrent: 16,
  })
  expect((await ask.notices())[0]).toContain("(by extension test-ext)")
  expect((await ask.changes())[0]).toMatchObject({ on: true, by: { kind: "extension", name: "test-ext" } })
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
  expect(ultra.state()).toMatchObject({ on: true, by: USER })
  await command.def.run("", ctx)
  expect(printed[1]).toContain("Ultra sub-agents mode: on (by you)")
  expect(printed[1]).toContain("Limits: depth 3, 16 at once, at most 50 sub-agents")
  expect(printed[1]).toContain("Since it was turned on: 0 sub-agents started, 0 tokens spent")
  await command.def.run("off", ctx)
  expect(ultra.on).toBe(false)
  expect(() => command.def.run("sideways", ctx)).toThrow("use on, off or stop")
})

test("private (ephemeral) children are checked, counted and stopped like any other", async () => {
  const { root, tree, ultra } = await setup(() => ({ text: "slow", delayMs: 5000 }), {
    settings: { subagents: { ultra: { maxAgents: 2 } } },
  })
  ultra.set(true, USER)
  const kids = [
    tree.spawn(root, { prompt: "a", ephemeral: true }),
    tree.spawn(root, { prompt: "b", ephemeral: true }),
  ]
  expect(() => tree.spawn(root, { prompt: "c", ephemeral: true })).toThrow("subagents.ultra.maxAgents")
  expect(ultra.state().started).toBe(2)
  expect(ultra.stop(USER)).toBe(2)
  expect((await Promise.all(kids.map((k) => k.result()))).map((r) => r.status)).toEqual([
    "aborted",
    "aborted",
  ])
})

test("a spent ultra budget refuses private children too", async () => {
  const { root, tree, ultra } = await setup(() => ({ text: "ok", usage: { input: 900 } }), {
    settings: { subagents: { ultra: { budget: { tokens: 500 } } } },
  })
  ultra.set(true, USER)
  await root.prompt("spend")
  expect(() => tree.spawn(root, { prompt: "p", ephemeral: true })).toThrow(
    "the ultra sub-agents budget is spent",
  )
})

test("a spent ultra budget stops only the sub-agents the mode started", async () => {
  let main = 0
  const { root, tree, ultra } = await setup(
    (req) =>
      taskOf(req) === "old" || taskOf(req) === "new"
        ? { text: "slow", delayMs: 3000 }
        : { text: "spend", usage: { input: main++ === 0 ? 0 : 900 } },
    { settings: { subagents: { ultra: { budget: { tokens: 500 } } } } },
  )
  const old = tree.spawn(root, { prompt: "old" })
  ultra.set(true, USER)
  const fresh = tree.spawn(root, { prompt: "new" })
  await root.prompt("warm")
  await root.prompt("spend")
  const r = await fresh.result()
  expect(r.status).toBe("aborted")
  expect(r.error).toContain("the ultra sub-agents budget ran out")
  expect(old.state).not.toBe("ended")
  expect((await old.result()).status).toBe("done")
})

test("stop ends extension groups so nothing starts right after", async () => {
  const { root, tree, ultra } = await setup(() => ({ text: "slow", delayMs: 3000 }))
  ultra.set(true, USER)
  const group = tree.createGroup(root, { name: "workflow" })
  group.spawn({ prompt: "a" })
  expect(ultra.stop(USER)).toBe(1)
  expect(group.info().state).not.toBe("active")
  expect(() => group.spawn({ prompt: "b" })).toThrow()
  await tree.waitForChildren()
})

test("stop reaches nested children down to depth 3", async () => {
  const { root, mock, ultra, tree } = await setup((req) =>
    taskOf(req) === "L3" && req.messages.at(-1)?.role !== "toolResult"
      ? { text: "deep", delayMs: 20_000 }
      : nested(req),
  )
  ultra.set(true, USER)
  const turn = root.prompt("go")
  for (let i = 0; i < 200 && !requestFor(mock, "L3"); i++) await new Promise((r) => setTimeout(r, 10))
  expect(requestFor(mock, "L3")).toBeDefined()
  expect(ultra.stop(USER)).toBe(3)
  await turn
  await tree.waitForChildren()
  expect(tree.children).toHaveLength(0)
})

test("raising the budget and reloading clears the spent latch", async () => {
  const settings = { subagents: { background: false, ultra: { budget: { tokens: 500 } } } }
  const { root, tree, ultra } = await setup(() => ({ text: "ok", usage: { input: 900 } }), { settings })
  ultra.set(true, USER)
  await root.prompt("spend")
  expect(() => tree.spawn(root, { prompt: "x" })).toThrow("budget is spent")
  // The controller reads the settings object the test built: raise the budget and reload.
  settings.subagents.ultra.budget.tokens = 1_000_000
  ultra.settingsChanged()
  expect(() => tree.spawn(root, { prompt: "y" })).not.toThrow()
  await tree.waitForChildren()
})

test("limits shrink on off without dropping queued children; no more than the normal limit start after", async () => {
  const { root, tree, ultra } = await setup(() => ({ text: "ok", delayMs: 150 }), {
    settings: { subagents: { maxConcurrent: 2, ultra: { maxConcurrent: 3 } } },
  })
  ultra.set(true, USER)
  const kids = ["Q1", "Q2", "Q3", "Q4", "Q5"].map((prompt) => tree.spawn(root, { prompt }))
  const working = () => kids.filter((k) => k.state === "working").length
  await new Promise((r) => setTimeout(r, 30))
  expect(working()).toBe(2)
  ultra.set(false, USER)
  expect(kids.filter((k) => k.state === "queued")).toHaveLength(3)
  let most = 0
  const watch = setInterval(() => {
    if (kids.slice(2).some((k) => k.state === "working")) most = Math.max(most, working())
  }, 5)
  const results = await Promise.all(kids.map((k) => k.result()))
  clearInterval(watch)
  expect(results.map((r) => r.status)).toEqual(["done", "done", "done", "done", "done"])
  expect(most).toBeLessThanOrEqual(1)
})

test("under allow, an extension's off and on keep the user's count and budget baseline", async () => {
  let api: UltraSubagentsApi | undefined
  const { root, tree, ultra } = await setup(() => ({ text: "ok", usage: { input: 100 } }), {
    extension: (a) => {
      api = a
    },
    settings: { subagents: { ultra: { extensions: "allow", maxAgents: 2 } } },
  })
  ultra.set(true, USER)
  tree.spawn(root, { prompt: "a" })
  tree.spawn(root, { prompt: "b" })
  await tree.waitForChildren()
  const before = ultra.state()
  expect(await api!.request(false, "reset")).toEqual({ on: false })
  expect(await api!.request(true, "again")).toEqual({ on: true })
  expect(ultra.state().started).toBe(2)
  expect(ultra.state().tokens).toBeGreaterThanOrEqual(before.tokens)
  expect(() => tree.spawn(root, { prompt: "c" })).toThrow("subagents.ultra.maxAgents")
  // The user turning it on starts a new count.
  ultra.set(false, USER)
  ultra.set(true, USER)
  expect(ultra.state().started).toBe(0)
})

test("every notice says who switched the mode, and an extension named like a kind stays an extension", async () => {
  let api: UltraSubagentsApi | undefined
  const { root, tree, ultra, notices, changes, host } = await setup(() => ({ text: "ok" }), {
    settings: { subagents: { ultra: { extensions: "allow", maxAgents: 1 } } },
  })
  expect(
    await host.load(
      defineExtension((x) => {
        api = x.ultraSubagents
      }),
      "you",
    ),
  ).toBe(true)
  await api!.request(true, "go")
  tree.spawn(root, { prompt: "a" })
  expect(() => tree.spawn(root, { prompt: "b" })).toThrow()
  ultra.stop(USER)
  const all = await notices()
  expect(all[0]).toContain("(by extension you)")
  expect(all.find((n) => n.includes("limit of 1 sub-agents"))).toStartWith(
    "Ultra sub-agents (on by extension you):",
  )
  expect(all.find((n) => n.startsWith("Stopped"))).toContain("(by you)")
  expect((await changes())[0]!.by).toEqual({ kind: "extension", name: "you" })
  await tree.waitForChildren()
})

test("what is spent while the mode is off does not count against a continued run", async () => {
  let api: UltraSubagentsApi | undefined
  const { root, tree, ultra, notices } = await setup(() => ({ text: "ok", usage: { input: 400 } }), {
    extension: (a) => {
      api = a
    },
    settings: { subagents: { background: false, ultra: { extensions: "allow", budget: { tokens: 1000 } } } },
  })
  ultra.set(true, USER)
  await root.prompt("in the mode")
  const spentOn = ultra.state().tokens
  expect(spentOn).toBeGreaterThanOrEqual(400)
  ultra.set(false, USER)
  // Ordinary work with the mode off: well past the ultra budget, and none of it the run's.
  await root.prompt("off 1")
  await root.prompt("off 2")
  await root.prompt("off 3")
  expect(await api!.request(true, "continue")).toEqual({ on: true })
  expect(ultra.state().tokens).toBe(spentOn)
  expect(() => tree.spawn(root, { prompt: "still allowed" })).not.toThrow()
  await tree.waitForChildren()
  expect((await notices()).some((n) => n.includes("its budget is spent"))).toBe(false)
})

test("a continued run that had spent its budget says so at once and stops its own sub-agents", async () => {
  let api: UltraSubagentsApi | undefined
  const settings = {
    subagents: { background: false, ultra: { extensions: "allow" as const, budget: { tokens: 5000 } } },
  }
  const { root, tree, ultra, notices } = await setup(() => ({ text: "ok", usage: { input: 900 } }), {
    extension: (a) => {
      api = a
    },
    settings,
  })
  ultra.set(true, USER)
  await root.prompt("spend 900 in the mode")
  ultra.set(false, USER)
  // The user lowers the budget below what the run already spent, then an extension continues it.
  settings.subagents.ultra.budget.tokens = 500
  ultra.settingsChanged()
  expect(await api!.request(true, "continue")).toEqual({ on: true })
  expect((await notices()).some((n) => n.includes("its budget is spent"))).toBe(true)
  expect(() => tree.spawn(root, { prompt: "x" })).toThrow("the ultra sub-agents budget is spent")
})

test("lowering the budget below what is spent while the mode is on is announced", async () => {
  const settings = { subagents: { background: false, ultra: { budget: { tokens: 5000 } } } }
  const { root, tree, ultra, notices } = await setup(() => ({ text: "ok", usage: { input: 900 } }), {
    settings,
  })
  ultra.set(true, USER)
  await root.prompt("spend")
  expect((await notices()).some((n) => n.includes("its budget is spent"))).toBe(false)
  settings.subagents.ultra.budget.tokens = 500
  ultra.settingsChanged()
  expect((await notices()).some((n) => n.includes("its budget is spent"))).toBe(true)
  expect(() => tree.spawn(root, { prompt: "x" })).toThrow("the ultra sub-agents budget is spent")
})
