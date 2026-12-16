import { expect, test } from "bun:test"
import {
  type AgentStatusState,
  type AssistantMessage,
  type CommandDefinition,
  defineTool,
  emptyUsage,
  type Message,
  type SessionControl,
  type SubagentInfo,
  subagentStateText,
  textResult,
  type ViewDefinition,
  type ViewLine,
  type ViewSegment,
  type ViewTextSegment,
  type ViewTextTone,
} from "@amira/api"
import statusExtension from "../../../extensions/commands/src/status.ts"
import terminalStatusExtension from "../../../extensions/terminal-status/src/index.ts"
import { createAi, createMockDialect, type MockStep, userMessage } from "../../../packages/ai/src/index.ts"
import { Agent, EventBus, InterceptorRegistry, ToolRegistry } from "../../../packages/core/src/index.ts"
import { AgentTree, CommandHost, ExtensionHost, listSubagents } from "../../../packages/host/src/index.ts"
import { runInteractive } from "../../../packages/tui/src/app.ts"
import { ExtensionViewer } from "../../../packages/tui/src/extension-view.ts"
import { userLines } from "../../../packages/tui/src/format.ts"
import { glyphs, setGlyphs } from "../../../packages/tui/src/glyphs.ts"
import {
  defaultTheme,
  FakeTerminal,
  monoTheme,
  stripAnsi,
  surfaceTheme,
} from "../../../packages/tui-kit/src/index.ts"
import { VirtualScreen } from "../../../packages/tui-kit/test/screen.ts"
import { subagentView } from "../src/subagent-view.ts"

/**
 * A stand-in for the removed /agents view: `/agents view` opens the latest running sub-agent
 * (else the latest), `/agents view <n>` the n-th, so these tests reach the viewer by command.
 */
const viewCommand: CommandDefinition = {
  name: "agents",
  description: "open the sub-agent viewer (test)",
  run(args, ctx) {
    const list = ctx.session.subagents()
    const n = /^view\s+(\d+)$/.exec(args)?.[1]
    const target = n ? list[Number(n) - 1] : (list.findLast((s) => s.status === "running") ?? list.at(-1))
    if (!target) throw new Error("no sub-agent")
    ctx.openView?.({ kind: "subagent", data: { sessionId: target.id } })
  },
}

// Exact viewer oracles follow the shared two-cell grid and semantic status badges.

async function waitFor(check: () => boolean, what: string, timeoutMs = 3000) {
  const deadline = performance.now() + timeoutMs
  while (!check()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(5)
  }
}

/**
 * The interactive UI on a fake terminal with an agent tree and a /agents view stand-in. The `delegate` tool
 * starts one sub-agent per role in `roles`, one after the other; `wait` blocks until
 * `release()` is called.
 */
async function setup(steps: MockStep[], o: { cols?: number; rows?: number } = {}) {
  const bus = new EventBus()
  const tools = new ToolRegistry()
  const host = new ExtensionHost({ bus, interceptors: new InterceptorRegistry(), tools })
  await host.load(statusExtension, "builtin:status")
  await host.load(terminalStatusExtension, "builtin:terminal-status")
  await host.load((api) => {
    api.registerCommand(viewCommand)
    api.registerView(subagentView(api))
  }, "builtin:agent")
  const ai = createAi({
    dialects: [createMockDialect(steps)],
    providers: [{ id: "mock", dialect: "mock", baseUrl: "" }],
  })
  const tree = new AgentTree({ ai, sections: () => [] })
  const agent = new Agent({
    ai,
    model: ai.model("mock/m1"),
    cwd: "/work",
    systemPrompt: "",
    bus,
    tools,
    tree,
  })
  let release!: () => void
  let waiting = false
  const gate = new Promise<void>((r) => {
    release = r
  })
  tools.register(
    defineTool<{ path: string }>({
      name: "read",
      description: "",
      parameters: {},
      execute: async (p) => textResult(`contents of ${p.path}\nline 2\nline 3`),
    }),
    "test",
  )
  tools.register(
    defineTool({
      name: "wait",
      description: "",
      parameters: {},
      execute: async () => {
        waiting = true
        await gate
        return textResult("waited")
      },
    }),
    "test",
  )
  tools.register(
    defineTool<{ roles: string[] }>({
      name: "delegate",
      description: "",
      parameters: {},
      execute: async (p, ctx) => {
        const answers: string[] = []
        for (const role of p.roles) {
          const r = await ctx.session!.spawn!({
            role,
            title: `Check ${role}`,
            prompt: `task for the ${role}`,
          }).result()
          answers.push(r.text)
        }
        return textResult(answers.join("\n"))
      },
    }),
    "test",
  )
  const control = {
    subagents: () => listSubagents(agent, tree).map((e) => e.info),
    subagentMessages: (id: string) =>
      listSubagents(agent, tree)
        .find((e) => e.info.id === id)
        ?.messages(),
    stopSubagent: (id: string) => tree.stop(id, "stopped by the user"),
  } as Partial<SessionControl> as SessionControl
  host.setSessionControl(control, () => agent)
  const commands = new CommandHost({ registry: host.commands, bus, ui: host.ui, control, agent })
  const cols = o.cols ?? 60
  const rows = o.rows ?? 20
  const terminal = new FakeTerminal(cols, rows)
  const screen = new VirtualScreen(cols, rows)
  const write = terminal.write.bind(terminal)
  terminal.write = (d: string) => {
    write(d)
    screen.write(d)
  }
  const resize = (c: number, r: number) => {
    screen.resize(c, r)
    terminal.setSize(c, r)
  }
  const exited = runInteractive({
    bindTerminal: (t) => host.bindTerminal(t),
    agent,
    status: host.status,
    ui: host.ui,
    commands,
    views: host.views,
    toolRenderers: host.renderers,
    terminal,
    setup: async () => ({
      capabilities: {
        win32InputMode: false,
        kittyKeyboard: true,
        synchronizedOutput: false,
        shiftEnter: true,
      },
      leftoverInput: "",
    }),
    env: {},
    settings: { margin: 0, marginRows: 0 },
    onReady: () => agent.start("startup"),
  })
  const view = () => screen.lines.join("\n")
  const idle = async () => {
    await waitFor(() => agent.status === "idle", "idle")
    await bus.flush()
    await Bun.sleep(40)
  }
  await waitFor(() => screen.text.includes("Amira"), "startup")
  return {
    agent,
    bus,
    host,
    control,
    terminal,
    screen,
    resize,
    view,
    idle,
    exited,
    release,
    isWaiting: () => waiting,
  }
}

const ESC = "\x1b[27u"

async function waitForMain(s: Awaited<ReturnType<typeof setup>>) {
  await waitFor(() => s.view().includes("shift+tab mode  ·  ctrl+o detail  ·  ? keys"), "the main UI")
  expect(s.screen.altSwitches).toEqual([true])
  expect(s.screen.mainText).toBe("")
}

function lineText(line: string | ViewLine): string {
  if (typeof line === "string") return line
  return line.kind === "segments"
    ? line.parts
        .map((part) =>
          part.kind === "chip"
            ? `[${part.text}]`
            : part.kind === "badge"
              ? (part.label ?? part.state)
              : part.kind === "spinner"
                ? "⠋"
                : part.kind === "elapsed"
                  ? `${part.since}`
                  : part.text,
        )
        .join("")
    : line.text
}

function requireRenderer<D>(
  view: ViewDefinition<D>,
): asserts view is ViewDefinition<D> & Required<Pick<ViewDefinition<D>, "render">> {
  if (!view.render) throw new Error("The legacy subagent view must provide render")
}

async function snapshotView() {
  const bus = new EventBus()
  const tools = new ToolRegistry()
  const host = new ExtensionHost({ bus, interceptors: new InterceptorRegistry(), tools })
  const ai = createAi({
    dialects: [createMockDialect([])],
    providers: [{ id: "mock", dialect: "mock", baseUrl: "" }],
  })
  const agent = new Agent({ ai, model: ai.model("mock/m1"), cwd: "/work", systemPrompt: "", bus, tools })
  const list: SubagentInfo[] = ["a", "b"].map((id) => ({
    id,
    parentSessionId: agent.sessionId,
    depth: 1,
    role: "explorer",
    title: `Child ${id}`,
    task: `Task ${id}`,
    status: "running",
    startedAt: 1000,
    usage: { ...emptyUsage(), input: 1500, output: 50, cost: 0.0123 },
  }))
  const histories = new Map<string, Message[]>()
  for (const info of list) histories.set(info.id, [userMessage("parent history"), userMessage(info.task)])
  const stopped: string[] = []
  const control = {
    subagents: () => list,
    subagentMessages: (id: string) => histories.get(id),
    stopSubagent: (id: string) => {
      stopped.push(id)
      return true
    },
  } as Partial<SessionControl> as SessionControl
  host.setSessionControl(control, () => agent)
  let definition!: ViewDefinition<{ sessionId: string }>
  await host.load((api) => {
    definition = subagentView(api)
    api.registerView(definition)
  }, "builtin:agent")
  requireRenderer(definition)
  const data = { sessionId: "a" }
  const context = { theme: monoTheme, color: false, rows: 20 }
  const viewer = new ExtensionViewer(definition, data, { now: () => 6500 })
  const render = () => viewer.render(80, context).map(stripAnsi).join("\n")
  const meta = { sessionId: "a", parentSessionId: agent.sessionId }
  return { bus, host, agent, list, histories, stopped, definition, data, viewer, render, meta }
}

test("subagent view does not request renders for unrelated main-session events", async () => {
  const s = await snapshotView()
  let renders = 0
  const unsubscribe = s.bus.subscribe(
    () => {
      renders++
    },
    { types: ["ui.render"] },
  )
  const settle = async () => {
    await s.bus.flush()
    await Bun.sleep(5)
    await s.bus.flush()
  }
  try {
    await settle()
    renders = 0
    const meta = { sessionId: s.agent.sessionId }
    s.bus.emit("message.delta", { kind: "text", text: "main reply" }, meta)
    await settle()
    expect(renders).toBe(0)

    s.bus.emit("message.start", { model: { provider: "mock", model: "m1" } }, meta)
    s.bus.emit(
      "message.end",
      { message: { role: "assistant", model: { provider: "mock", model: "m1" }, content: [] } },
      meta,
    )
    s.bus.emit("turn.end", { reason: "aborted", steps: 1 }, meta)
    s.bus.emit("ui.request", { kind: "confirm", requestId: "main", title: "Continue?" }, meta)
    s.bus.emit("ui.resolved", { requestId: "main", cancelled: false, value: true }, meta)
    s.bus.emit(
      "session.start",
      { reason: "clear", cwd: "/work", model: { provider: "mock", model: "m1" } },
      meta,
    )
    s.bus.emit("session.end", { reason: "switch" }, meta)
    await settle()
    expect(renders).toBe(0)
  } finally {
    unsubscribe()
    s.host.unload("builtin:agent")
  }
})

test("subagent view requests renders for child activity and parent-reported child status", async () => {
  const s = await snapshotView()
  let renders = 0
  const unsubscribe = s.bus.subscribe(
    () => {
      renders++
    },
    { types: ["ui.render"] },
  )
  const expectRender = async (emit: () => void) => {
    await s.bus.flush()
    await Bun.sleep(5)
    await s.bus.flush()
    const before = renders
    emit()
    await s.bus.flush()
    await Bun.sleep(5)
    await s.bus.flush()
    expect(renders).toBe(before + 1)
  }
  try {
    await expectRender(() =>
      s.bus.emit("message.start", { model: { provider: "mock", model: "m1" } }, s.meta),
    )
    await expectRender(() => s.bus.emit("message.delta", { kind: "thinking", text: "reason" }, s.meta))
    expect(s.render().split("\n")[0]).toStartWith("⠋ working Child a · ")
    expect(s.render()).not.toContain("… thinking")
    await expectRender(() => s.bus.emit("message.delta", { kind: "text", text: "child reply" }, s.meta))
    expect(s.render()).toContain("child reply")
    await expectRender(() =>
      s.bus.emit("ui.request", { kind: "confirm", requestId: "child", title: "Continue?" }, s.meta),
    )
    await expectRender(() =>
      s.bus.emit("ui.resolved", { requestId: "child", cancelled: false, value: true }, s.meta),
    )
    await expectRender(() =>
      s.bus.emit(
        "message.end",
        { message: { role: "assistant", model: { provider: "mock", model: "m1" }, content: [] } },
        s.meta,
      ),
    )
    expect(s.render()).not.toContain("child reply")
    await expectRender(() => s.bus.emit("turn.end", { reason: "aborted", steps: 1 }, s.meta))
    const meta = { sessionId: s.agent.sessionId }
    await expectRender(() =>
      s.bus.emit(
        "subagent.start",
        {
          childSessionId: "a",
          prompt: "Task a",
          model: { provider: "mock", model: "m1" },
          depth: 1,
          cwd: "/work",
          context: "fresh",
          queued: false,
        },
        meta,
      ),
    )
    s.list[0]!.status = "paused"
    await expectRender(() =>
      s.bus.emit("subagent.state", { childSessionId: "a", state: "paused", turns: 1 }, meta),
    )
    expect(s.render().split("\n")[0]).toStartWith("‖ paused Child a · ")
    await expectRender(() => s.bus.emit("message.delta", { kind: "text", text: "partial reply" }, s.meta))
    s.list[0]!.status = "done"
    await expectRender(() =>
      s.bus.emit(
        "subagent.end",
        { childSessionId: "a", status: "done", usage: emptyUsage(), durationMs: 1000 },
        meta,
      ),
    )
    expect(s.render()).not.toContain("partial reply")
    expect(s.render()).toContain("── done ──")
  } finally {
    unsubscribe()
    s.host.unload("builtin:agent")
  }
})

test("subagent view requests a render when main-session lifecycle clears live streams", async () => {
  const s = await snapshotView()
  let renders = 0
  const unsubscribe = s.bus.subscribe(
    () => {
      renders++
    },
    { types: ["ui.render"] },
  )
  const settle = async () => {
    await s.bus.flush()
    await Bun.sleep(5)
    await s.bus.flush()
  }
  try {
    for (const type of ["session.start", "session.end"] as const) {
      s.bus.emit("message.delta", { kind: "text", text: "stale reply" }, s.meta)
      await settle()
      expect(s.render()).toContain("stale reply")
      const before = renders
      const meta = { sessionId: s.agent.sessionId }
      const clear = () => {
        if (type === "session.start")
          s.bus.emit(type, { reason: "clear", cwd: "/work", model: { provider: "mock", model: "m1" } }, meta)
        else s.bus.emit(type, { reason: "switch" }, meta)
      }
      clear()
      await settle()
      expect(renders).toBe(before + 1)
      expect(s.render()).not.toContain("stale reply")
      clear()
      await settle()
      expect(renders).toBe(before + 1)
    }
  } finally {
    unsubscribe()
    s.host.unload("builtin:agent")
  }
})

test("streaming before opening is visible, thinking changes live, and snapshots replace deltas", async () => {
  const s = await snapshotView()
  s.bus.emit("message.start", { model: { provider: "mock", model: "m1" } }, s.meta)
  s.bus.emit("message.delta", { kind: "thinking", text: "reason" }, s.meta)
  await s.bus.flush()
  expect(s.render().split("\n")[0]).toStartWith("⠋ working Child a · ")
  expect(s.render()).not.toContain("… thinking")
  expect(s.render()).not.toContain("parent history")
  s.bus.emit("message.delta", { kind: "text", text: "streamed " }, s.meta)
  s.bus.emit("message.delta", { kind: "text", text: "reply" }, s.meta)
  s.bus.emit("message.delta", { kind: "text", text: "main session reply" }, { sessionId: s.agent.sessionId })
  await s.bus.flush()
  expect(s.render()).toContain("streamed reply")
  expect(s.render()).not.toContain("… working")
  expect(s.render()).not.toContain("main session reply")
  const reply: AssistantMessage = {
    role: "assistant",
    model: { provider: "mock", model: "m1" },
    content: [{ type: "text", text: "streamed reply" }],
  }
  s.histories.get("a")!.push(reply)
  s.bus.emit("message.end", { message: reply }, s.meta)
  await s.bus.flush()
  expect(s.render().split("streamed reply")).toHaveLength(2)
  s.bus.emit("message.delta", { kind: "text", text: "aborted partial" }, s.meta)
  s.bus.emit("turn.end", { reason: "aborted", steps: 1 }, s.meta)
  await s.bus.flush()
  expect(s.render()).not.toContain("aborted partial")
  s.bus.emit("message.delta", { kind: "text", text: "old session" }, s.meta)
  s.bus.emit(
    "session.start",
    { reason: "clear", cwd: "/work", model: { provider: "mock", model: "m1" } },
    { sessionId: "next" },
  )
  await s.bus.flush()
  expect(s.render()).not.toContain("old session")
  s.host.unload("builtin:agent")
  s.bus.emit("message.delta", { kind: "text", text: "after unload" }, s.meta)
  await s.bus.flush()
  expect(s.render()).not.toContain("after unload")
})

test("working, queued, idle, paused, finished, failed and stopped children retain their status, usage and reasons", async () => {
  const s = await snapshotView()
  expect(lineText(s.definition.title(s.data, { width: 80, now: 6500 }))).toBe(
    "⠋ working Child a · 5s · 1.6k tok · $0.0123 · explorer · a",
  )
  expect(s.definition.titleAside!(s.data)).toBe("1 of 2")
  expect(s.definition.header!(s.data, { width: 80, now: 6500 })[0]).toEqual({
    kind: "muted",
    text: "  task: Task a",
  })
  s.list[0]!.status = "queued"
  expect(s.render().split("\n")[0]).toStartWith("· queued Child a · 1.6k tok")
  s.list[0]!.status = "idle"
  expect(s.render().split("\n")[0]).toStartWith("○ idle Child a · ")
  expect(s.definition.keys?.map((key) => key.key)).toContain("x")
  s.list[0]!.status = "paused"
  expect(s.render().split("\n")[0]).toStartWith("‖ paused Child a · ")
  expect(s.render()).not.toContain("… working")
  expect(s.definition.keys?.map((key) => key.key)).toContain("x")
  s.list[0]!.status = "error"
  s.list[0]!.error = "failed to start"
  expect(s.render()).toContain("✗ failed to start")
  expect(s.definition.keys?.map((key) => key.key)).not.toContain("x")
  s.list[0]!.status = "aborted"
  expect(s.definition.render(s.data, { width: 80, now: 6500 }).at(-1)).toEqual({
    kind: "warning",
    text: "‖ failed to start",
  })
  delete s.list[0]!.error
  s.list[0]!.note = "turn limit"
  expect(s.render()).toContain("⊘ stopped: turn limit")
  s.list[0]!.status = "done"
  s.list[0]!.durationMs = 2100
  expect(s.render().split("\n")[0]).toStartWith("‖ stopped Child a · 2.1s · ")
  expect(s.definition.render(s.data, { width: 80, now: 6500 }).at(-1)).toEqual({
    kind: "warning",
    text: "⊘ stopped: turn limit",
  })
  expect(s.render()).not.toContain("── done ──")
  s.list[0]!.note = ""
  expect(s.definition.render(s.data, { width: 80, now: 6500 }).at(-1)).toEqual({
    kind: "warning",
    text: "── stopped ──",
  })
  delete s.list[0]!.note
  expect(s.render()).toContain("── done ──")
  expect(s.render().split("\n")[0]).toStartWith("✓ done Child a · 2.1s · ")
  s.data.sessionId = "missing"
  expect(s.render()).toContain("No sub-agent missing in this session.")
})

test("the extension associates nested children with calls and delegates completed and provider tools", async () => {
  const s = await snapshotView()
  const own = s.histories.get("a")!
  const callId = "call_1"
  s.list[1]!.parentSessionId = "a"
  s.list[1]!.toolCallId = callId
  own.push(
    {
      role: "assistant",
      model: { provider: "mock", model: "m1" },
      content: [
        { type: "toolCall", id: callId, name: "agent", args: { tasks: [{ prompt: "Task b" }] } },
        {
          type: "serverTool",
          id: "search",
          name: "web_search",
          input: { query: "typescript" },
          status: "done",
        },
      ],
    },
    {
      role: "toolResult",
      toolCallId: callId,
      toolName: "agent",
      content: [{ type: "text", text: "started" }],
      isError: false,
    },
  )
  const calls: { name: string; text: string; detail: string }[] = []
  const lines = s.definition.render(s.data, {
    width: 80,
    now: 6500,
    renderTool: (name, call, detail) => {
      calls.push({ name, text: call.text, detail })
      return [{ kind: "accent", text: `presented ${name}` }]
    },
  })
  expect(calls).toMatchObject([
    { name: "agent", text: "started", detail: "summary" },
    { name: "web_search", detail: "summary" },
  ])
  expect(lines.map(lineText)).toContain("presented agent")
  const child = lines.filter((line) => lineText(line).includes("⠋ working Child b"))
  expect(child).toHaveLength(1)
  expect(lineText(child[0]!)).toStartWith("  │  ⠋ working Child b")
  expect(child[0]?.kind === "segments" && child[0].parts[0]).toEqual({ kind: "text", text: "  │  " })
})

test("the agents viewer forwards durable ask details at full detail", async () => {
  const s = await snapshotView()
  const questions = [
    {
      question: "Which?",
      header: "Choice",
      options: [
        { label: "a, b", description: "Together" },
        { label: "b", description: "Alone" },
      ],
    },
  ]
  const details = { questions, outcome: { answers: [{ selected: ["a, b"], other: "Keep it small" }] } }
  const history = s.histories.get("a")!
  history.push(
    {
      role: "assistant",
      model: { provider: "mock", model: "m1" },
      content: [{ type: "toolCall", id: "ask1", name: "ask_user", args: { questions } }],
    },
    {
      role: "toolResult",
      toolCallId: "ask1",
      toolName: "ask_user",
      content: [{ type: "text", text: "answered" }],
      isError: false,
      details,
    },
  )
  let presented = false
  s.definition.render(s.data, {
    width: 90,
    now: 6500,
    toolDetail: "full",
    renderTool: (name, call, detail) => {
      expect(name).toBe("ask_user")
      expect(detail).toBe("full")
      expect(call.args).toEqual({ questions })
      expect(call.result.details).toEqual(details)
      presented = true
      return []
    },
  })
  expect(presented).toBe(true)
})

const statuses: {
  status: SubagentInfo["status"]
  state: AgentStatusState
  symbol: string
  text: string
  kind: ViewTextTone
}[] = [
  { status: "running", state: "working", symbol: "⠋", text: "working", kind: "accent" },
  { status: "queued", state: "queued", symbol: "·", text: "queued", kind: "dim" },
  { status: "idle", state: "idle", symbol: "○", text: "idle", kind: "muted" },
  { status: "paused", state: "paused", symbol: "‖", text: "paused", kind: "warning" },
  { status: "done", state: "done", symbol: "✓", text: "done", kind: "success" },
  { status: "error", state: "failed", symbol: "✗", text: "failed", kind: "error" },
  { status: "aborted", state: "stopped", symbol: "‖", text: "stopped", kind: "warning" },
]

test("child transcript badge padding aligns names and is requested from the host", async () => {
  const s = await snapshotView()
  s.list[1]!.parentSessionId = "a"
  try {
    const columns: number[] = []
    for (const { status } of statuses) {
      s.list[1]!.status = status
      const row = s.definition
        .render(s.data, { width: 80, now: 6500 })
        .find((line) => line.kind === "segments")!
      columns.push(lineText(row).indexOf("Child b"))
    }
    expect(new Set(columns).size).toBe(1)
    const options: ({ pad?: boolean } | undefined)[] = []
    s.definition.render(s.data, {
      width: 80,
      now: 6500,
      statusBadge: (_state, option) => {
        options.push(option)
        return [{ kind: "muted", text: "badge" }]
      },
    })
    expect(options).toEqual([{ pad: true }])
  } finally {
    s.host.unload("builtin:agent")
  }
})

for (const { status, state, symbol, text, kind } of statuses) {
  test(`${status} titles and child rows preserve semantic styles`, async () => {
    const s = await snapshotView()
    s.list[0]!.status = status
    s.list[1]!.status = status
    s.list[1]!.parentSessionId = "a"
    const opts = { width: 80, now: 6500 }
    const timing = status === "queued" ? "" : " · 5s"
    const badge: ViewSegment = { kind, text: `${symbol} ${text}` }
    const childBadge: ViewSegment = { kind, text: `${symbol} ${text.padEnd(7)}` }
    const stats: ViewSegment[] = [{ kind: "muted", text: `${timing} · 1.6k tok · $0.0123` }]
    expect(subagentStateText(status)).toBe(text)
    expect(s.definition.title(s.data, opts)).toEqual({
      kind: "segments",
      parts: [
        badge,
        { kind: "text", text: " Child a" },
        ...stats,
        { kind: "muted", text: " · explorer · a" },
      ],
    })
    // Exact theme calls cover the host badge as well as the fallback API shape.
    const theme = { ...defaultTheme, ...surfaceTheme("dark") }
    const rows = s.viewer.render(120, { theme, color: true, rows: 20 })
    const styledBadge = theme[kind](`${symbol} ${text}`)
    const styledStats = theme.muted(`${timing} · 1.6k tok · $0.0123`)
    const title = `${styledBadge} Child a${styledStats}${theme.muted(" · explorer · a")}`
    expect(rows[0]).toBe(title + " ".repeat(120 - stripAnsi(title).length - 7) + theme.muted(" 1 of 2"))
    expect(rows).toContain(
      `${theme[kind](`${symbol} ${text.padEnd(7)}`)} Child b ${theme.muted("· explorer · b")}${styledStats} ${theme.muted("· Task b")}`,
    )
    const task = userLines(theme, userMessage("Task a"), 120)
    expect(rows.slice(3, 3 + task.length)).toEqual(task)
    expect(s.definition.render(s.data, opts).find((line) => line.kind === "segments")).toEqual({
      kind: "segments",
      parts: [
        { kind: "text", text: "" },
        childBadge,
        { kind: "text", text: " Child b " },
        { kind: "muted", text: "· explorer · b" },
        ...stats,
        { kind: "text", text: " " },
        { kind: "muted", text: "· Task b" },
      ],
    })
    s.host.unload("builtin:agent")
  })

  test(`${status} titles and child rows use the host status badge helper`, async () => {
    const s = await snapshotView()
    s.list[0]!.status = status
    s.list[1]!.status = status
    s.list[1]!.parentSessionId = "a"
    const requested: AgentStatusState[] = []
    const badge: ViewTextSegment[] = [
      { kind, text: "host symbol" },
      { kind: "text", text: ` host ${text}` },
    ]
    const opts = {
      width: 80,
      now: 6500,
      statusBadge: (value: AgentStatusState) => {
        requested.push(value)
        return badge
      },
    }
    const timing = status === "queued" ? "" : " · 5s"
    expect(s.definition.title(s.data, opts)).toEqual({
      kind: "segments",
      parts: [
        ...badge,
        { kind: "text", text: " Child a" },
        { kind: "muted", text: `${timing} · 1.6k tok · $0.0123` },
        { kind: "muted", text: " · explorer · a" },
      ],
    })
    expect(s.definition.render(s.data, opts).find((line) => line.kind === "segments")).toEqual({
      kind: "segments",
      parts: [
        { kind: "text", text: "" },
        ...badge,
        { kind: "text", text: " Child b " },
        { kind: "muted", text: "· explorer · b" },
        { kind: "muted", text: `${timing} · 1.6k tok · $0.0123` },
        { kind: "text", text: " " },
        { kind: "muted", text: "· Task b" },
      ],
    })
    expect(requested).toEqual([state, state])
    s.host.unload("builtin:agent")
  })
}

test("task bands use semantic user messages and retain display text and empty-task fallback", async () => {
  const s = await snapshotView()
  const opts = { width: 80, now: 6500 }
  expect(s.definition.render(s.data, opts)[0]).toEqual({ kind: "user-message", text: "Task a" })
  s.histories.set("a", [userMessage("first line\nsecond line")])
  expect(s.definition.render(s.data, opts)[0]).toEqual({
    kind: "user-message",
    text: "first line\nsecond line",
  })
  s.histories.set("a", [{ ...userMessage("hidden"), display: { text: "visible task" } }])
  expect(s.definition.render(s.data, opts)[0]).toEqual({ kind: "user-message", text: "visible task" })
  const message = { ...userMessage("hidden"), display: { text: "visible task", note: "task note" } }
  s.histories.set("a", [message])
  expect(s.definition.render(s.data, opts)[0]).toEqual({
    kind: "user-message",
    text: "visible task",
    note: "task note",
  })
  const theme = { ...defaultTheme, ...surfaceTheme("dark") }
  const expected = userLines(theme, message, 80)
  expect(s.viewer.render(80, { theme, color: true, rows: 20 }).slice(3, 3 + expected.length)).toEqual(
    expected,
  )
  s.histories.set("a", [])
  s.list[0]!.task = ""
  expect(s.definition.render(s.data, opts)[0]).toEqual({ kind: "user-message", text: "(no task)" })
})

test("missing children have a warning title without an automatic diamond", async () => {
  const s = await snapshotView()
  s.data.sessionId = "missing"
  expect(s.definition.title(s.data, { width: 80, now: 6500 })).toEqual({
    kind: "warning",
    text: "No sub-agent missing in this session.",
  })
  expect(s.render()).toContain("No sub-agent missing in this session.")
  expect(s.render()).not.toContain("◆")
  expect(s.viewer.render(80, { theme: defaultTheme, color: true, rows: 20 })[0]).toBe(
    defaultTheme.warning("No sub-agent missing in this session."),
  )
})

test("each child keeps its scroll position and follows independently when switching with Shift+Tab", async () => {
  const s = await snapshotView()
  for (const info of s.list)
    s.histories.get(info.id)!.push({
      role: "assistant",
      model: { provider: "mock", model: "m1" },
      content: [
        { type: "text", text: Array.from({ length: 40 }, (_, i) => `${info.id} row ${i}`).join("\n") },
      ],
    })
  const event = (name: string, shift = false) => ({
    type: "key" as const,
    name,
    ctrl: false,
    alt: false,
    shift,
  })
  s.render()
  s.viewer.handleInput(event("home"))
  s.viewer.handleInput(event("down"))
  const first = s.viewer.scroll
  s.viewer.handleInput(event("tab"))
  expect(s.render()).toContain("b row 39")
  expect(s.viewer.scroll.position.following).toBe(true)
  s.viewer.handleInput(event("pageup"))
  const secondTop = s.viewer.scroll.position.top
  s.viewer.handleInput(event("tab", true))
  s.render()
  expect(s.data.sessionId).toBe("a")
  expect(s.viewer.scroll).toBe(first)
  expect(first.position).toMatchObject({ top: 1, following: false })
  s.viewer.handleInput(event("right"))
  s.render()
  expect(s.viewer.scroll.position.top).toBe(secondTop)
})

for (const status of ["paused", "queued", "idle"] as const) {
  for (const type of ["toolCall", "serverTool"] as const) {
    test(`${status} unstarted ${type} uses a static semantic badge and argument summary`, async () => {
      const s = await snapshotView()
      s.list[0]!.status = status
      const args = { path: "a.ts", lines: 10 }
      s.histories.get("a")!.push({
        role: "assistant",
        model: { provider: "mock", model: "m1" },
        content: [
          type === "toolCall"
            ? { type, id: "pending", name: "read", args }
            : { type, id: "pending", name: "read", input: args, status: "running" },
        ],
      })
      try {
        let running = 0
        const requested: AgentStatusState[] = []
        const parts: ViewTextSegment[] = [{ kind: "warning", text: `host ${status}` }]
        const rows = s.definition.render(s.data, {
          width: 80,
          now: 6500,
          statusBadge: (state) => {
            requested.push(state)
            return parts
          },
          renderRunningTool: () => {
            running++
            return []
          },
        })
        expect(requested).toEqual([status])
        expect(running).toBe(0)
        expect(rows.find((line) => line.kind === "segments")).toEqual({
          kind: "segments",
          parts: [...parts, { kind: "text", text: " read" }, { kind: "muted", text: " a.ts · lines=10" }],
        })
        const fallback = statuses.find((entry) => entry.status === status)!
        expect(s.definition.render(s.data, { width: 80, now: 6500 }).map(lineText)).toContain(
          `${fallback.symbol} ${status} read a.ts · lines=10`,
        )
        expect(s.render()).toContain(`${fallback.symbol} ${status} read a.ts · lines=10`)
        expect(s.viewer.animating).toBe(false)
        expect(s.viewer.refreshIntervalMs).toBeUndefined()
      } finally {
        s.host.unload("builtin:agent")
      }
    })
  }
}

test("unstarted tool markers use the host's ASCII status badge", async () => {
  const s = await snapshotView()
  const before = { ...glyphs }
  s.list[0]!.status = "paused"
  s.histories.get("a")!.push({
    role: "assistant",
    model: { provider: "mock", model: "m1" },
    content: [{ type: "toolCall", id: "pending", name: "read", args: { path: "a.ts" } }],
  })
  try {
    setGlyphs({ pointer: ">" })
    expect(s.render()).toContain("| paused read a.ts")
    expect(s.render()).not.toContain("‖")
    expect(s.viewer.animating).toBe(false)
    expect(s.viewer.refreshIntervalMs).toBeUndefined()
  } finally {
    setGlyphs(before)
    s.host.unload("builtin:agent")
  }
})

test("paused provider tools with execution metadata still use the running renderer", async () => {
  const s = await snapshotView()
  s.list[0]!.status = "paused"
  s.histories.get("a")!.push({
    role: "assistant",
    model: { provider: "mock", model: "m1" },
    content: [
      {
        type: "serverTool",
        id: "search",
        name: "web_search",
        input: { query: "typescript" },
        status: "running",
      },
    ],
  })
  try {
    const start = s.bus.emit(
      "tool.execute.start",
      { toolCallId: "search", name: "web_search", args: { query: "typescript" } },
      s.meta,
    )
    start.ts = 0
    await s.bus.flush()
    const calls: unknown[] = []
    s.definition.render(s.data, {
      width: 80,
      now: 6500,
      renderRunningTool: (_name, call) => {
        calls.push(call)
        return []
      },
    })
    expect(calls).toEqual([{ args: { query: "typescript" }, startedAt: 0 }])
    s.render()
    expect(s.viewer.animating).toBe(true)
    expect(s.viewer.refreshIntervalMs).toBe(80)
  } finally {
    s.host.unload("builtin:agent")
  }
})

test("terminal agents retain the no-result historical tool fallback", async () => {
  const s = await snapshotView()
  s.list[0]!.status = "done"
  s.histories.get("a")!.push({
    role: "assistant",
    model: { provider: "mock", model: "m1" },
    content: [{ type: "toolCall", id: "pending", name: "read", args: { path: "a.ts" } }],
  })
  try {
    expect(s.render()).toContain("read a.ts")
    expect(s.render()).toContain("interrupted")
    expect(s.definition.render(s.data, { width: 80, now: 6500 }).map(lineText).join("\n")).toContain(
      "no result",
    )
    expect(s.render()).toContain("── done ──")
    expect(s.viewer.animating).toBe(false)
    expect(s.viewer.refreshIntervalMs).toBeUndefined()
  } finally {
    s.host.unload("builtin:agent")
  }
})

for (const pauseBeforeExecution of [true, false]) {
  test(`real-core details ${pauseBeforeExecution ? "do not animate an unstarted tool emitted while paused" : "keep animating a started tool during cooperative pause"}`, async () => {
    const modelRelease = Promise.withResolvers<void>()
    const toolRelease = Promise.withResolvers<void>()
    const mock = createMockDialect([
      {
        text: "Preparing the read.",
        hold: { chunks: 0, until: modelRelease.promise },
        toolCalls: [{ id: "held-read", name: "read", args: { path: "a.ts" } }],
      },
      { text: "done" },
    ])
    const ai = createAi({
      dialects: [mock],
      providers: [{ id: "mock", dialect: "mock", baseUrl: "" }],
    })
    const bus = new EventBus()
    const tools = new ToolRegistry()
    let executions = 0
    let starts = 0
    let renders = 0
    bus.subscribe(() => void starts++, { types: ["tool.execute.start"] })
    bus.subscribe(() => void renders++, { types: ["ui.render"] })
    tools.register(
      defineTool({
        name: "read",
        description: "",
        parameters: {},
        execute: async () => {
          executions++
          await toolRelease.promise
          return textResult("read finished")
        },
      }),
      "test",
    )
    const tree = new AgentTree({ ai, sections: () => [] })
    const agent = new Agent({ ai, model: ai.model("mock/m1"), cwd: "/work", bus, tools, tree })
    const host = new ExtensionHost({ bus, interceptors: new InterceptorRegistry(), tools })
    const control = {
      subagents: () => listSubagents(agent, tree).map((e) => e.info),
      subagentMessages: (id: string) =>
        listSubagents(agent, tree)
          .find((e) => e.info.id === id)
          ?.messages(),
    } as Partial<SessionControl> as SessionControl
    host.setSessionControl(control, () => agent)
    let definition!: ViewDefinition<{ sessionId: string }>
    await host.load((api) => {
      definition = subagentView(api)
      api.registerView(definition)
    }, "builtin:agent")
    const child = tree.spawn(agent, { title: "Held read", prompt: "Read a.ts" })
    const messages = () => control.subagentMessages(child.id) ?? []
    const hasResult = () => messages().some((m) => m.role === "toolResult")
    const settle = async () => {
      await bus.flush()
      await Bun.sleep(5)
      await bus.flush()
    }
    try {
      await waitFor(() => mock.requests.length === 1, "the model call")
      if (!pauseBeforeExecution) {
        modelRelease.resolve()
        await waitFor(() => executions === 1, "tool execution")
      }
      expect(tree.pause(child.id)).toBe(true)
      modelRelease.resolve()
      await waitFor(
        () => messages().some((m) => m.role === "assistant" && m.content.some((b) => b.type === "toolCall")),
        "the model's tool call while paused",
      )
      await settle()
      expect(control.subagents()[0]!.status).toBe("paused")
      expect(executions).toBe(pauseBeforeExecution ? 0 : 1)
      expect(starts).toBe(pauseBeforeExecution ? 0 : 1)
      expect(hasResult()).toBe(false)

      // Open details only after the model returned, just as the reported race does.
      const viewer = new ExtensionViewer(definition, { sessionId: child.id })
      const render = () =>
        viewer.render(80, { theme: monoTheme, color: false, rows: 20 }).map(stripAnsi).join("\n")
      const paused = render()
      expect(paused.split("\n")[0]).toStartWith("‖ paused Held read")
      expect(viewer.animating).toBe(!pauseBeforeExecution)
      expect(viewer.refreshIntervalMs).toBe(pauseBeforeExecution ? undefined : 80)
      if (pauseBeforeExecution) {
        expect(paused).toContain("‖ paused read a.ts")
        await Bun.sleep(100)
        expect(executions).toBe(0)
        expect(starts).toBe(0)
        expect(render()).toBe(paused)
        const before = renders
        expect(tree.resume(child.id)).toBe(true)
        await waitFor(() => executions === 1, "tool execution after resume")
        await settle()
        expect(renders).toBeGreaterThan(before)
        expect(starts).toBe(1)
        expect(render()).toMatch(/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] read a.ts +\d+s$/m)
        expect(viewer.animating).toBe(true)
        expect(viewer.refreshIntervalMs).toBe(80)
      } else {
        expect(paused).toMatch(/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] read a.ts +\d+s$/m)
      }
      toolRelease.resolve()
      await waitFor(hasResult, "the tool result")
      await settle()
      expect(render()).toContain("read finished")
      if (!pauseBeforeExecution) {
        expect(control.subagents()[0]!.status).toBe("paused")
        expect(viewer.animating).toBe(false)
        expect(viewer.refreshIntervalMs).toBeUndefined()
        expect(mock.requests).toHaveLength(1)
        expect(tree.resume(child.id)).toBe(true)
      }
      expect((await child.result()).status).toBe("done")
      await settle()
      render()
      expect(viewer.animating).toBe(false)
      expect(viewer.refreshIntervalMs).toBeUndefined()
    } finally {
      modelRelease.resolve()
      toolRelease.resolve()
      tree.resume(child.id)
      await agent.dispose()
      host.unload("builtin:agent")
    }
  })
}

test("/agents view shows a running sub-agent live; main-session output returns after Esc and prints on exit", async () => {
  const s = await setup(
    [
      { toolCalls: [{ name: "delegate", args: { roles: ["explorer"] } }] },
      { toolCalls: [{ name: "read", args: { path: "a.ts" } }], usage: { input: 1500, output: 20 } },
      { text: "Now waiting.", toolCalls: [{ name: "wait", args: {} }] },
      { text: "child final answer" },
      { text: "all done" },
    ],
    { cols: 100, rows: 35 },
  )
  s.terminal.send("go\r")
  await waitFor(s.isWaiting, "the child to block")
  const before = s.screen.mainText
  s.terminal.send("/agents view\r")
  await waitFor(() => s.view().includes("task: task for the explorer"), "the viewer")
  await waitFor(() => /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] wait +\d+s$/m.test(s.view()), "the transcript")
  const lines = s.screen.lines
  expect(lines[0]).toMatch(/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] working Check explorer · \d+(?:\.\d)?s · 1\.5k tok · .+ 1 of 1$/)
  expect(lines[1]).toBe("  task: task for the explorer")
  // Shared transcript rendering: one gap, closed tool groups, and inset reply text.
  expect(lines.slice(3, 13)).toEqual([
    "",
    "› task for the explorer",
    "",
    "",
    "└─read a.ts  ✓ contents of a.ts (+2 lines)",
    "",
    "  Now waiting.",
    "",
    "  ───",
    "",
  ])
  expect(lines[13]).toMatch(/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] wait +\d+s$/)
  expect(s.view()).not.toContain("└ running")
  expect(s.view()).not.toContain("… working")
  expect(lines.at(-1)).toMatch(/^ {2}following · /)
  // The viewer does not claim the input: it is hidden, and the main model and mode end the footer.
  expect(lines.at(-1)).toMatch(/ {2}m1 · auto$/)
  expect(s.view()).not.toContain("Message Amira")
  const atOpen = s.screen.mainText
  expect(atOpen).toBe(before)
  expect(atOpen).toBe("")
  expect(s.screen.altSwitches).toEqual([true])
  // The child goes on: its reply shows up at the bottom, and the main session finishes.
  s.release()
  await waitFor(() => s.view().includes("── done ──"), "the child to finish in the viewer")
  expect(s.view()).toContain("child final answer")
  await s.idle()
  expect(s.screen.inAltScreen).toBe(true)
  // Nothing was drawn on the main screen meanwhile.
  expect(s.screen.mainText).toBe(atOpen)
  s.terminal.send(ESC)
  await waitForMain(s)
  // Fullscreen keeps the delegate block at its original position as it completes in the background.
  const orderedOutput = ["› go", "└─delegate", "✓ child final answer", "› /agents view", "all done"]
  const expectOutput = (shown: string) => {
    // Full-screen frames draw a fold marker in its own slot after the arm; the printout has none.
    const text = shown.replace(/([├└]─)[▸▾] /g, "$1")
    const order = orderedOutput.map((t) => text.indexOf(t))
    expect(order.every((i) => i >= 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
    expect(text.split("all done").length).toBe(2)
    expect(text).not.toContain("⠋ working Check explorer")
  }
  expectOutput(s.view())
  expect(s.view()).toMatch(/^│ › Message Amira +│$/m)
  s.terminal.send("\x03")
  await s.exited
  expect(s.screen.altSwitches).toEqual([true, false])
  expectOutput(s.screen.mainText)
  expect(s.screen.mainText).not.toContain("Message Amira")
})

test("elapsed time redraws every second while no child event arrives", async () => {
  const s = await setup([
    { toolCalls: [{ name: "delegate", args: { roles: ["explorer"] } }] },
    { toolCalls: [{ name: "wait", args: {} }] },
    { text: "child done" },
    { text: "all done" },
  ])
  s.terminal.send("go\r")
  await waitFor(s.isWaiting, "the waiting child")
  s.terminal.send("/agents view\r")
  await waitFor(() => /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] wait +\d+s$/m.test(s.view()), "the view")
  const elapsed = () => s.screen.lines[0]!.match(/working Check explorer · (\d+s)/)?.[1]
  const before = elapsed()
  expect(before).toBeDefined()
  const spin = () => s.view().match(/^([⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]) wait/m)?.[1]
  const firstFrame = spin()
  await waitFor(() => spin() !== firstFrame, "the overlay spinner frame", 400)
  await waitFor(() => elapsed() !== before, "the elapsed tick", 2500)
  expect(s.screen.lines[0]).toMatch(/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] working Check explorer · \d+(?:\.\d)?s/)
  s.release()
  await s.idle()
  s.terminal.send(ESC)
  await waitForMain(s)
  s.terminal.send("\x03")
  await s.exited
})

test("x in the viewer stops the running sub-agent after y confirms; another key keeps it", async () => {
  const s = await setup(
    [
      { toolCalls: [{ name: "delegate", args: { roles: ["explorer"] } }] },
      { text: "Now waiting.", toolCalls: [{ name: "wait", args: {} }] },
      { text: "all done" },
    ],
    { cols: 90 },
  )
  s.terminal.send("go\r")
  await waitFor(s.isWaiting, "the child to block")
  s.terminal.send("/agents view\r")
  await waitFor(() => /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] wait +\d+s$/m.test(s.view()), "the viewer")
  // The generic footer lists a view's keys before the scroll keys (dropped first when narrow).
  expect(s.screen.lines.at(-1)).toContain("following · x stop · p print · ")
  expect(s.screen.lines.at(-1)).toMatch(/ · esc close +m1 · auto$/)
  const child = s.control.subagents()[0]!
  const question = `  Stop Check explorer (explorer ${child.id})? y stops it · any other key keeps it running`
  s.terminal.send("x")
  await waitFor(() => s.screen.lines.at(-2) === question, "the question")
  expect(s.screen.lines.at(-1)).toMatch(/^ +m1 · auto$/)
  s.terminal.send("n")
  await waitFor(() => s.screen.lines.at(-1)!.includes("x stop"), "kept")
  expect(s.control.subagents()[0]?.status).toBe("running")
  s.terminal.send("x")
  await waitFor(() => s.screen.lines.at(-2) === question, "asked again")
  s.terminal.send("y")
  s.release()
  await waitFor(() => s.view().includes("‖ stopped by the user"), "stopped")
  expect(s.control.subagents()[0]?.status).toBe("aborted")
  expect(s.screen.lines.at(-1)).not.toContain("x stop")
  // Once the stop shortcut is gone, x does nothing: no composer is under the viewer to take it.
  s.terminal.send("x")
  await s.idle()
  expect(s.view()).not.toContain("Stop Check explorer")
  expect(s.view()).not.toContain("│ › x")
  s.terminal.send(ESC)
  await waitForMain(s)
  await s.idle()
  s.terminal.send("\x03")
  await s.exited
})

test("Ctrl+L and focus reports in the viewer leave the main screen alone", async () => {
  const s = await setup([
    { toolCalls: [{ name: "delegate", args: { roles: ["explorer"] } }] },
    { text: "child answer" },
    { text: "done" },
  ])
  s.terminal.send("go\r")
  await s.idle()
  s.terminal.send("/agents view\r")
  await waitFor(() => s.view().includes("task: task for the explorer"), "the viewer")
  await waitFor(() => s.view().includes("child answer"), "the transcript")
  const atOpen = s.screen.mainText
  // Ctrl+L, focus out and in.
  s.terminal.send("\x1b[108;5u\x1b[O\x1b[I")
  await Bun.sleep(40)
  expect(s.screen.inAltScreen).toBe(true)
  expect(s.screen.mainText).toBe(atOpen)
  expect(s.view()).toContain("child answer")
  s.terminal.send(ESC)
  await waitForMain(s)
  expect(s.screen.mainText).toBe(atOpen)
  expect(s.view()).toContain("done")
  expect(s.screen.scrollback.join("\n")).not.toContain("Message Amira")
  expect(s.view()).toMatch(/^│ › Message Amira +│$/m)
  s.terminal.send("\x03")
  await s.exited
  expect(s.screen.altSwitches).toEqual([true, false])
  expect(s.screen.mainText.split("› go").length).toBe(2)
  expect(s.screen.mainText).not.toContain("Message Amira")
})

test("the viewer scrolls, follows the tail again at the end, and redraws on resize", async () => {
  const long = Array.from({ length: 40 }, (_, i) => `answer line ${i + 1}`).join("\n")
  const s = await setup([
    { toolCalls: [{ name: "delegate", args: { roles: ["explorer"] } }] },
    { text: long },
    { text: "done" },
  ])
  s.terminal.send("go\r")
  await s.idle()
  s.terminal.send("/agents view 1\r")
  await waitFor(() => s.view().includes("── done ──"), "the viewer")
  expect(s.screen.lines.at(-2)).toBe("── done ──")
  expect(s.screen.lines.at(-1)).toContain("following")
  s.terminal.send("\x1b[5~") // PgUp
  await waitFor(() => !s.screen.lines.at(-1)!.includes("following"), "scrolled up")
  expect(s.screen.lines.at(-1)).toMatch(/^ {2}\d+–\d+ of 46 · /)
  expect(s.view()).not.toContain("── done ──")
  s.terminal.send("\x1b[H") // Home
  await waitFor(() => s.screen.lines[3] === "" && s.screen.lines[4] === "› task for the explorer", "the top")
  expect(s.screen.lines.at(-1)).toMatch(/^ {2}1–16 of 46 · /)
  s.terminal.send("\x1b[B") // ↓
  await waitFor(
    () => s.screen.lines[3] === "› task for the explorer" && s.screen.lines[4] === "",
    "one row down",
  )
  s.terminal.send("\x1b[F") // End
  await waitFor(() => s.screen.lines.at(-1)!.includes("following"), "the end")
  s.resize(70, 12)
  await waitFor(() => s.screen.lines.at(-1)!.includes("following") && s.screen.lines.length === 12, "resized")
  await Bun.sleep(60)
  expect(s.screen.lines[0]).toMatch(/^✓ done Check explorer/)
  expect(s.screen.lines.at(-2)).toBe("── done ──")
  expect(s.screen.lines.at(-3)).toBe("")
  expect(s.screen.lines.at(-4)).toBe("  answer line 40")
  s.terminal.send("q")
  await waitForMain(s)
  s.terminal.send("\x03")
  await s.exited
})

test("←/→ and Tab switch between sub-agents; Ctrl+C closes the viewer instead of quitting", async () => {
  const s = await setup([
    { toolCalls: [{ name: "delegate", args: { roles: ["explorer", "coder"] } }] },
    { text: "explored" },
    { text: "coded" },
    { text: "done" },
  ])
  s.terminal.send("go\r")
  await s.idle()
  s.terminal.send("/agents view\r")
  await waitFor(() => /^✓ done Check coder .* 2 of 2$/.test(s.screen.lines[0]!), "the latest sub-agent")
  expect(s.view()).toContain("coded")
  s.terminal.send("\x1b[D") // ←
  await waitFor(() => /^✓ done Check explorer .* 1 of 2$/.test(s.screen.lines[0]!), "the previous one")
  expect(s.view()).toContain("explored")
  s.terminal.send("\x1b[C") // →
  await waitFor(() => s.screen.lines[0]!.startsWith("✓ done Check coder"), "the next one")
  s.terminal.send("\t")
  await waitFor(() => s.screen.lines[0]!.startsWith("✓ done Check explorer"), "Tab wraps around")
  s.terminal.send("\x03")
  await waitForMain(s)
  expect(s.view()).toContain("  shift+tab mode  ·  ctrl+o detail  ·  ? keys")
  s.terminal.send("\x03")
  expect(await s.exited).toBe(0)
})

test("a main-session dialog shows as a banner in the viewer, rings once, and is answered after Esc", async () => {
  const s = await setup([
    { toolCalls: [{ name: "delegate", args: { roles: ["explorer"] } }] },
    { text: "explored" },
    { text: "done" },
  ])
  s.terminal.send("go\r")
  await s.idle()
  s.terminal.send("/agents view\r")
  await waitFor(() => s.view().includes("── done ──"), "the viewer")
  const bells = s.screen.bells
  const answer = s.host.ui.api("approval").confirm("Allow bash?", "rm -rf build")
  await waitFor(() => s.view().includes("⚠️ Waiting for you: Allow bash? · esc to answer"), "the banner")
  // Bells only: a BEL ending an OSC string (a title, the progress indicator) is not one.
  expect(s.screen.bells - bells).toBe(1)
  expect(s.screen.inAltScreen).toBe(true)
  // Unhandled y stays with the viewer: there is no composer under it, and the dialog is hidden.
  s.terminal.send("y")
  await s.idle()
  expect(s.view()).not.toContain("│ › y")
  expect(s.host.ui.pending).toHaveLength(1)
  s.terminal.send(ESC)
  await waitFor(() => s.view().includes("╭─ Allow bash? ─"), "the main dialog")
  expect(s.screen.altSwitches).toEqual([true])
  expect(s.screen.mainText).toBe("")
  s.terminal.send("\x1b[B\r")
  expect(await answer).toBe(true)
  // Answered: the dialog is gone and leaves no echo.
  await waitFor(() => !s.view().includes("╭─ Allow bash? ─"), "the dialog gone")
  s.terminal.send("\x03")
  await s.exited
})

test("the live view of a sub-agent: p adds its transcript and prints it on exit", async () => {
  const s = await setup(
    [
      { toolCalls: [{ name: "delegate", args: { roles: ["explorer"] } }] },
      { toolCalls: [{ name: "read", args: { path: "b.ts" } }] },
      { text: "b.ts is fine" },
      { text: "done" },
    ],
    { rows: 35 },
  )
  s.terminal.send("go\r")
  await s.idle()
  // The tasks hub opens it with Enter; the stand-in command does the same.
  s.terminal.send("/agents view 1\r")
  await waitFor(() => s.view().includes("task: task for the explorer"), "the viewer drawn")
  // p closes the viewer and appends a snapshot; normal-screen printout waits for quit.
  s.terminal.send("p")
  await waitForMain(s)
  await waitFor(() => s.view().includes("└ read b.ts  ✓ contents"), "the transcript")
  const expectTranscript = (text: string) => {
    expect(text).toMatch(/◆ ✓ done Check explorer · explorer · s_\w+ · \d/)
    expect(text).toContain("› task for the explorer")
    expect(text).toContain("└ read b.ts  ✓ contents of b.ts (+2 lines)")
    expect(text.lastIndexOf("b.ts is fine")).toBeGreaterThan(text.indexOf("└ read b.ts"))
    expect(text.split("└ read b.ts").length).toBe(2)
  }
  expectTranscript(s.view())
  s.terminal.send("\x03")
  await s.exited
  expect(s.screen.altSwitches).toEqual([true, false])
  expectTranscript(s.screen.mainText)
  expect(s.screen.mainText).not.toContain("Message Amira")
})

test("viewer tool groups close before replies and reuse host reply/running renderers", async () => {
  const s = await snapshotView()
  s.histories.get("a")!.push(
    {
      role: "assistant",
      model: { provider: "mock", model: "m1" },
      content: [
        { type: "toolCall", id: "c1", name: "read", args: { path: "a.ts" } },
        { type: "toolCall", id: "c2", name: "read", args: { path: "b.ts" } },
        { type: "text", text: "**Now waiting.**" },
        { type: "toolCall", id: "c3", name: "wait", args: {} },
      ],
    },
    { role: "toolResult", toolCallId: "c1", toolName: "read", ...textResult("first"), isError: false },
    { role: "toolResult", toolCallId: "c2", toolName: "read", ...textResult("second"), isError: false },
  )
  const tools: boolean[] = []
  const replies: string[] = []
  const running: boolean[] = []
  const rows = s.definition
    .render(s.data, {
      width: 80,
      now: 6500,
      renderTool: (_name, _call, _detail, options) => {
        tools.push(options?.last ?? false)
        return [{ kind: "code", text: "tool" }]
      },
      renderReply: (text) => {
        replies.push(text)
        return [{ kind: "code", text: "  Now waiting." }]
      },
      renderRunningTool: (_name, _call, options) => {
        running.push(options?.last ?? false)
        return [{ kind: "code", text: "  └ ⠋ wait" }]
      },
    })
    .map(lineText)
  expect(tools).toEqual([false, true])
  expect(replies).toEqual(["**Now waiting.**"])
  expect(running).toEqual([true])
  expect(rows).toEqual(["Task a", "", "tool", "tool", "", "  Now waiting.", "", "  └ ⠋ wait", ""])
  s.host.unload("builtin:agent")
})

test("restyled viewer frame uses the main transcript renderers and keeps its own chrome", async () => {
  const s = await snapshotView()
  s.histories.get("a")!.push(
    {
      role: "assistant",
      model: { provider: "mock", model: "m1" },
      content: [{ type: "toolCall", id: "read", name: "read", args: { path: "a.ts" } }],
    },
    {
      role: "toolResult",
      toolCallId: "read",
      toolName: "read",
      ...textResult("contents of a.ts\nline 2\nline 3"),
      isError: false,
    },
    {
      role: "assistant",
      model: { provider: "mock", model: "m1" },
      content: [
        { type: "text", text: "**Now waiting.**" },
        { type: "toolCall", id: "wait", name: "wait", args: {} },
      ],
    },
  )
  expect(s.render()).toMatchSnapshot()
  s.host.unload("builtin:agent")
})

test("viewer keeps equal live tool call IDs separate across concurrent children", async () => {
  const s = await snapshotView()
  const toolCallId = "call_1"
  const runningFor = (sessionId: string) => {
    const calls: unknown[] = []
    s.definition.render(
      { sessionId },
      {
        width: 80,
        now: 6500,
        renderRunningTool: (_name, call) => {
          calls.push(call)
          return []
        },
      },
    )
    return calls
  }
  try {
    for (const [index, sessionId] of ["a", "b"].entries()) {
      s.histories.get(sessionId)!.push({
        role: "assistant",
        model: { provider: "mock", model: "m1" },
        content: [{ type: "toolCall", id: toolCallId, name: "bash", args: { command: sessionId } }],
      })
      const meta = { ...s.meta, sessionId }
      const start = s.bus.emit(
        "tool.execute.start",
        { toolCallId, name: "bash", args: { command: sessionId } },
        meta,
      )
      start.ts = 1000 + index * 1000
      s.bus.emit(
        "tool.execute.update",
        { toolCallId, name: "bash", partial: textResult(`output ${sessionId}`) },
        meta,
      )
    }
    await s.bus.flush()
    expect(runningFor("a")).toEqual([
      { args: { command: "a" }, startedAt: 1000, partial: textResult("output a") },
    ])
    expect(runningFor("b")).toEqual([
      { args: { command: "b" }, startedAt: 2000, partial: textResult("output b") },
    ])

    s.bus.emit(
      "tool.execute.end",
      { toolCallId, name: "bash", result: textResult("done a"), durationMs: 3000 },
      s.meta,
    )
    await s.bus.flush()
    expect(runningFor("a")).toEqual([{ args: { command: "a" } }])
    expect(runningFor("b")).toEqual([
      { args: { command: "b" }, startedAt: 2000, partial: textResult("output b") },
    ])
  } finally {
    s.host.unload("builtin:agent")
  }
})

test("viewer streams partial tool output through the host's running renderer", async () => {
  const s = await snapshotView()
  s.histories.get("a")!.push({
    role: "assistant",
    model: { provider: "mock", model: "m1" },
    content: [{ type: "toolCall", id: "live", name: "bash", args: { command: "build" } }],
  })
  s.bus.emit("tool.execute.start", { toolCallId: "live", name: "bash", args: { command: "build" } }, s.meta)
  s.bus.emit(
    "tool.execute.update",
    { toolCallId: "live", name: "bash", partial: textResult("one\ntwo") },
    s.meta,
  )
  await s.bus.flush()
  const rows = s.render().split("\n")
  expect(rows).toContain("│   one")
  expect(rows).toContain("│   two")
  expect(rows.some((row) => /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] bash build/.test(row))).toBe(true)
  s.host.unload("builtin:agent")
})
