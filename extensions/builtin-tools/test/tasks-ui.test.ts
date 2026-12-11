import { expect, test } from "bun:test"
import {
  type CommandContext,
  type Message,
  type PanelLine,
  type SessionControl,
  type SubagentInfo,
  subagentTranscriptText,
} from "@amira/api"
import { JobRegistry } from "../../../packages/proc/src/index.ts"
import { setup, waitFor } from "../../../packages/tui/test/app-harness.ts"
import { subagentView } from "../../agent/src/subagent-view.ts"
import { registerJobs } from "../src/jobs-ui.ts"
import { tasksCommand, tasksPanel } from "../src/tasks-ui.ts"

function agent(id: string, status: SubagentInfo["status"] = "running"): SubagentInfo {
  return {
    id,
    status,
    parentSessionId: "root",
    depth: 1,
    role: "coder",
    title: "Build the feature",
    task: "Implement it",
    startedAt: Date.now() - 2000,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  }
}

/** A panel row as plain text, its segments joined. */
const rowText = (line: PanelLine) =>
  line.kind === "segments" ? line.parts.map((part) => ("text" in part ? part.text : "")).join("") : line.text

function fixture() {
  const registry = new JobRegistry({
    start(_spec, emit) {
      emit({ type: "spawned", pid: 7, contained: true })
      emit({ type: "output", data: "first\nready\n" })
      return { stop: () => emit({ type: "exit", code: null, signal: null }) }
    },
  })
  const job = registry.start({ command: "npm run dev", argv: [], cwd: "/work" })
  const monitor = registry.start({
    command: "tail -f build.log",
    kind: "monitor",
    meta: { description: "Watch build" },
    argv: [],
    cwd: "/work",
  })
  let agents = [agent("child"), agent("finished", "done"), agent("idle", "idle"), agent("paused", "paused")]
  const messages: Message[] = [
    { role: "user", content: [{ type: "text", text: "Implement it" }] },
    {
      role: "assistant",
      model: { provider: "mock", model: "m1" },
      content: [{ type: "text", text: "Working\nTests pass" }],
    },
  ]
  const stopped: string[] = []
  const session = {
    subagents: () => agents,
    subagentMessages: () => messages,
    stopSubagent(id: string) {
      stopped.push(id)
      agents = agents.filter((s) => s.id !== id)
      return true
    },
  } as unknown as SessionControl
  const output: string[] = []
  const opened: unknown[] = []
  const ctx = {
    session,
    frontend: "print",
    signal: new AbortController().signal,
    print: (text: string) => output.push(text),
  } as unknown as CommandContext
  return { registry, job, monitor, session, messages, stopped, output, opened, ctx }
}

test("tasks panel combines jobs, monitors and active agents, folds and clips rows", () => {
  const { registry, session } = fixture()
  const panel = tasksPanel(registry, () => session)
  const options = { width: 120, now: Date.now(), sessionId: "root", collapsed: false }
  const rows = panel.render(options).map(rowText)
  expect(rows).toHaveLength(6)
  expect(rows[0]).toBe("Tasks · 5 tasks · 3 working · 1 idle · 1 paused · /tasks to see or stop")
  // Badge, readable label, elapsed time, task id, and latest output line up cleanly.
  expect(rows[1]).toBe("working  npm run dev        0s  job1          ready")
  expect(rows[2]).toBe("working  Watch build        0s  job2 monitor  ready")
  expect(rows[3]).toBe("working  Build the feature  2s  child         Tests pass")
  expect(rows[4]).toBe("idle     Build the feature  2s  idle          Tests pass")
  // Below about 120 terminal columns the id gives way first.
  const narrow = panel.render({ ...options, width: 100 }).map(rowText)
  expect(narrow[1]).toBe("working  npm run dev        0s  ready")
  expect(narrow[3]).toBe("working  Build the feature  2s  Tests pass")
  expect(panel.render({ ...options, collapsed: true })).toHaveLength(1)
})

test("tasks panel rows use the host badge, separator and cut marker", () => {
  const { registry, session } = fixture()
  const badges: string[] = []
  const rows = tasksPanel(registry, () => session).render({
    width: 64,
    now: Date.now(),
    sessionId: "root",
    collapsed: false,
    glyphs: { separator: ".", more: "..." },
    statusBadge: (state, options) => {
      badges.push(`${state}${options?.pad ? " padded" : ""}`)
      return [{ kind: "accent", text: `* ${state.padEnd(7)}` }]
    },
  })
  expect(rows[0]).toEqual({
    kind: "muted",
    text: "Tasks . 5 tasks . 3 working . 1 idle . 1 paused . /tasks to see or stop",
  })
  expect(badges).toEqual([
    "working padded",
    "working padded",
    "working padded",
    "idle padded",
    "paused padded",
  ])
  const job = rows[1]!
  expect(job.kind).toBe("segments")
  if (job.kind !== "segments") return
  expect(job.parts[0]).toEqual({ kind: "accent", text: "* working" })
  // The label keeps its full length while the row has room; the output takes the rest.
  expect(job.parts[1]).toEqual({ kind: "text", text: "  npm run dev      " })
  expect(rowText(rows[3]!)).toContain("Build the feature")
  expect(rowText(rows[3]!)).toContain("Tests pass")
  // Short of room, the output goes first, then the label is cut with the host's marker
  // while the elapsed time stays.
  const tight = tasksPanel(registry, () => session).render({
    width: 20,
    now: Date.now(),
    sessionId: "root",
    collapsed: false,
    glyphs: { separator: ".", more: "..." },
  })
  expect(rowText(tight[3]!)).toBe("⠋ Build the f...  2s")

  // Compact sidebar width omits the long id and asks for symbol-only badges.
  const compactBadges: string[] = []
  const compactRows = tasksPanel(registry, () => session).render({
    width: 38,
    now: Date.now(),
    sessionId: "root",
    collapsed: false,
    statusBadge: (state, options) => {
      compactBadges.push(`${state}:${options?.label ?? "default"}`)
      return [{ kind: "accent", text: "*" }]
    },
  })
  expect(compactBadges[0]).toBe("working:")
  expect(rowText(compactRows[1]!)).not.toContain("job1")
  expect(rowText(compactRows[1]!)).toContain("npm run dev")
})

test("the word badge never cuts the label short, and the clock does not change the choice", () => {
  const registry = new JobRegistry({
    start(_spec, emit) {
      emit({ type: "spawned", pid: 7, contained: true })
      return { stop: () => emit({ type: "exit", code: null, signal: null }) }
    },
  })
  const job = registry.start({
    command: "x",
    meta: { description: "Inspect delayed status fixture" },
    argv: [],
    cwd: "/work",
  })
  const panel = tasksPanel(registry)
  const at = (width: number, ms: number) =>
    rowText(
      panel.render({
        width,
        now: (job.startedAt ?? Date.now()) + ms,
        sessionId: "root",
        collapsed: false,
        statusBadge: (state, options) => [
          { kind: "accent", text: options?.pad ? `* ${state.padEnd(7)}` : `*${options?.label ?? ""}` },
        ],
      })[1]!,
    )
  // A float card's row: the whole label fits only beside the bare symbol, at 2s and at 1m 20s.
  expect(at(40, 2000)).toBe("* Inspect delayed status fixture  2s")
  expect(at(40, 80_000)).toBe("* Inspect delayed status fixture  1m 20s")
  // With room for the whole label beside it, the word shows, also as the time grows.
  expect(at(60, 2000)).toMatch(/^\* working {2}Inspect delayed status fixture {2}2s$/)
  expect(at(60, 80_000)).toMatch(/^\* working {2}Inspect delayed status fixture {2}1m 20s$/)
  // Just past the room with a short time: the time's reserve keeps the symbol.
  expect(at(47, 2000)).toMatch(/^\* Inspect delayed status fixture +2s$/)
})

test("/tasks lists, opens existing views, and prints output when a view is unavailable", async () => {
  const f = fixture()
  const command = tasksCommand(f.registry)
  await command.run("list", f.ctx)
  expect(f.output[0]).toContain("working job2 monitor · 0s · Watch build")
  expect(f.output[0]).not.toContain("finished")
  const ctx = {
    ...f.ctx,
    openView: (view: unknown) => {
      f.opened.push(view)
      return true
    },
  }
  await command.run("view job2", ctx)
  await command.run("child", ctx)
  expect(f.opened).toEqual([
    { kind: "background-job", data: { id: "job2" } },
    { kind: "subagent", data: { sessionId: "child" } },
  ])
  await command.run("view job1", { ...ctx, openView: () => false })
  expect(f.output.at(-1)).toContain("first\nready")
  await command.run("view child", f.ctx)
  expect(f.output.at(-1)).toContain("  Working\n  Tests pass")
})

test("/tasks uses the public subagentTranscriptText renderer when no view opens", async () => {
  const f = fixture()
  const agents = f.session.subagents()
  const child = agents[0]!
  child.durationMs = 2000
  const expected = subagentTranscriptText(child, f.messages, agents)
  for (const openView of [undefined, () => false]) {
    await tasksCommand(f.registry).run("view child", { ...f.ctx, openView })
    expect(f.output.at(-1)).toBe(expected)
  }
})

test("/tasks fallback keeps tool-only transcripts, results and fork boundaries", async () => {
  const f = fixture()
  f.messages.splice(
    0,
    f.messages.length,
    { role: "user", content: [{ type: "text", text: "Parent history" }] },
    {
      role: "assistant",
      model: { provider: "mock", model: "m1" },
      content: [{ type: "toolCall", id: "old", name: "parent_tool", args: {} }],
    },
    { role: "user", content: [{ type: "text", text: "Implement it" }] },
    {
      role: "assistant",
      model: { provider: "mock", model: "m1" },
      content: [
        { type: "toolCall", id: "read", name: "read", args: { path: "feature.ts" } },
        {
          type: "serverTool",
          id: "search",
          name: "web_search",
          input: { query: "API docs" },
          status: "done",
        },
        { type: "toolCall", id: "pending", name: "bash", args: { command: "bun test" } },
      ],
    },
    {
      role: "toolResult",
      toolCallId: "read",
      toolName: "read",
      isError: true,
      content: [{ type: "text", text: "File missing" }],
    },
  )
  for (const openView of [undefined, () => false]) {
    await tasksCommand(f.registry).run("view child", { ...f.ctx, openView })
    const output = f.output.at(-1)!
    expect(output).toContain("read feature.ts  ✗ File missing")
    expect(output).toContain("web_search API docs  ✓ done")
    expect(output).toContain("⠋ bash bun test")
    expect(output).toContain("Implement it")
    expect(output).not.toContain("parent_tool")
    expect(output).not.toContain("assistant:")
  }
})

test("/tasks picker rows of tasks that end while it is open show the final state and stop their time", async () => {
  const f = fixture()
  type Live = () => { optionLabels: string[]; optionStatuses: string[] }
  let live: Live | undefined
  let close: (value: undefined) => void = () => {}
  const ctx = {
    ...f.ctx,
    frontend: "tui",
    ui: {
      choose: (_title: string, _rows: string[], options: { live: Live }) => {
        live = options.live
        return new Promise((resolve) => (close = resolve))
      },
    },
  } as unknown as CommandContext
  const picking = tasksCommand(f.registry).run("", ctx)
  await waitFor(() => live !== undefined, "picker")
  expect(live!().optionStatuses).toEqual(["working", "working", "working", "idle", "paused"])
  // job2 is stopped and the child agent fails after 1.4 s; job1 keeps running.
  await f.registry.stop("job2", 0)
  const child = agent("child", "error")
  child.durationMs = 1400
  const agents = f.session.subagents()
  f.session.subagents = () => agents.map((a) => (a.id === "child" ? child : a))
  const later = Date.now() + 5000
  const realNow = Date.now
  Date.now = () => later
  try {
    const shown = live!()
    expect(shown.optionStatuses).toEqual(["working", "stopped", "failed", "idle", "paused"])
    expect(shown.optionLabels[2]).toBe("child · 1s · Build the feature")
    const stoppedAt = shown.optionLabels[1]
    Date.now = () => later + 3000
    // An ended row is frozen; a live one keeps counting.
    expect(live!().optionLabels[1]).toBe(stoppedAt)
    expect(live!().optionLabels[0]).toBe("job1 · 8s · npm run dev")
  } finally {
    Date.now = realNow
  }
  close(undefined)
  await picking
})

test("/tasks shows idle and paused states without counting them as running, and targets both", async () => {
  const f = fixture()
  const command = tasksCommand(f.registry)
  const rows = tasksPanel(f.registry, () => f.session)
    .render({
      width: 160,
      now: Date.now(),
      sessionId: "root",
      collapsed: false,
    })
    .map(rowText)
  expect(rows[0]).toBe("Tasks · 5 tasks · 3 working · 1 idle · 1 paused · /tasks to see or stop")
  expect(rows.join("\n")).toContain("idle     Build the feature  2s  idle")
  expect(rows.join("\n")).toContain("paused   Build the feature  2s  paused")
  expect(command.args!.complete!("view ", f.ctx)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ value: "view idle" }),
      expect.objectContaining({ value: "view paused" }),
    ]),
  )
  expect(command.args!.complete!("stop ", f.ctx)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ value: "stop idle" }),
      expect.objectContaining({ value: "stop paused" }),
    ]),
  )
  await command.run("view idle", f.ctx)
  expect(f.output.at(-1)).toContain("idle Build the feature")
  await command.run("view paused", f.ctx)
  expect(f.output.at(-1)).toContain("paused Build the feature")
  await command.run("stop paused", f.ctx)
  expect(f.stopped).toEqual(["paused"])
  await command.run("stop all", f.ctx)
  expect(f.stopped).toEqual(["paused", "child", "idle"])
  expect(f.output.at(-1)).toBe("Stopped 4 background tasks.")
})

test("/tasks stop all includes every nonterminal agent but not completed outcomes", async () => {
  const f = fixture()
  const states = ["running", "queued", "idle", "paused", "done", "error", "aborted"] as const
  f.session.subagents = () =>
    states.filter((state) => !f.stopped.includes(state)).map((state) => agent(state, state))
  await tasksCommand(f.registry).run("stop all", f.ctx)
  expect(f.stopped).toEqual(["running", "queued", "idle", "paused"])
  expect(f.output.at(-1)).toBe("Stopped 6 background tasks.")
  expect(
    tasksPanel(f.registry, () => f.session).render({
      width: 100,
      now: Date.now(),
      sessionId: "root",
      collapsed: false,
    }),
  ).toEqual([])
})

test("/tasks keeps idle and paused agents visible with no running work", async () => {
  const f = fixture()
  await tasksCommand(f.registry).run("stop job1", f.ctx)
  await tasksCommand(f.registry).run("stop job2", f.ctx)
  await tasksCommand(f.registry).run("stop child", f.ctx)
  const rows = tasksPanel(f.registry, () => f.session)
    .render({
      width: 160,
      now: Date.now(),
      sessionId: "root",
      collapsed: false,
    })
    .map(rowText)
  expect(rows[0]).toBe("Tasks · 2 tasks · 1 idle · 1 paused · /tasks to see or stop")
  expect(rows.join("\n")).not.toContain("working")
  await tasksCommand(f.registry).run("stop idle", f.ctx)
  expect(f.output.at(-1)).toBe("Stopped idle.")
  await tasksCommand(f.registry).run("stop paused", f.ctx)
  expect(f.output.at(-1)).toBe("Stopped paused.")
})

test("/tasks stops each kind, stops all, handles missing refs and hides at zero", async () => {
  const f = fixture()
  const command = tasksCommand(f.registry)
  await expect(command.run("stop", f.ctx)).rejects.toThrow("/tasks stop <id|all>")
  await expect(command.run("view", f.ctx)).rejects.toThrow("/tasks view <id>")
  await expect(command.run("stop unknown", f.ctx)).rejects.toThrow("no live task")
  expect(command.args!.complete!("stop ", f.ctx)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ value: "stop job1" }),
      expect.objectContaining({ value: "stop job2" }),
      expect.objectContaining({ value: "stop child" }),
      expect.objectContaining({ value: "stop all" }),
    ]),
  )
  await command.run("stop job2", f.ctx)
  expect(f.registry.get("job2")?.status).toBe("stopped")
  await command.run("stop all", f.ctx)
  expect(f.registry.running()).toEqual([])
  expect(f.stopped).toEqual(["child", "idle", "paused"])
  expect(f.output.at(-1)).toBe("Stopped 4 background tasks.")
  expect(
    tasksPanel(f.registry, () => f.session).render({
      width: 80,
      now: Date.now(),
      sessionId: "root",
      collapsed: false,
    }),
  ).toEqual([])
  await command.run("", f.ctx)
  expect(f.output.at(-1)).toContain("No live background tasks.")
})

test("unified tasks panel, folding, job/agent views and stop-all", async () => {
  const f = fixture()
  const app = await setup([], {
    // Wide enough for task ids (about 120 columns), docked so the rows are full width.
    cols: 130,
    rows: 35,
    settings: { panelLayout: "dock" },
    control: f.session,
    extensions: [
      (api) => {
        registerJobs(api, f.registry)
        api.registerView(subagentView(api))
      },
    ],
  })
  try {
    app.host.setSessionControl(f.session, () => app.agent)
    app.bus.emit("ui.render", {}, { sessionId: app.agent.sessionId })
    await waitFor(() => app.live().includes("Tasks · 5 tasks · 3 working"), "combined panel")
    expect(app.live()).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] working {2}Watch build +0s {2}job2 monitor/)
    expect(app.live()).toMatch(/working {2}Build the feature +2s {2}child/)
    expect(app.live()).toMatch(/○ idle +Build the feature +2s {2}idle/)
    expect(app.live()).toMatch(/‖ paused +Build the feature +2s {2}paused/)
    // Only a complete line shows: the one still streaming waits for its line break.
    const delta = (text: string) =>
      app.bus.emit(
        "message.delta",
        { kind: "text", text },
        { sessionId: "child", parentSessionId: app.agent.sessionId },
      )
    delta("Streaming prog")
    await Bun.sleep(50)
    app.bus.emit("ui.render", {}, { sessionId: app.agent.sessionId })
    await Bun.sleep(50)
    expect(app.live()).not.toContain("Streaming prog")
    delta("ress\nnext")
    await waitFor(() => app.live().includes("Streaming progress"), "streaming agent preview")
    expect(app.live()).not.toContain("Streaming progress next")
    app.terminal.send("\x14")
    await waitFor(() => !app.live().includes("job2 monitor"), "folded panel")
    // Folded to one summary line: the counts as status symbols.
    expect(app.live()).toMatch(/▸ Tasks [⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]3 ‖1 ○1 +ctrl\+t expand/)
    app.terminal.send("/tasks\r")
    await waitFor(
      () => app.live().includes("Background tasks") && /job2 monitor · \d+s · Watch build/.test(app.live()),
      "combined picker",
    )
    app.terminal.send("\x1b[B\r")
    await waitFor(() => app.live().includes("job2 · tail -f build.log"), "job view")
    expect(app.live()).toContain("ready")
    app.terminal.send("q")
    await waitFor(() => !app.live().includes("job2 · tail -f build.log"), "closed job view")
    app.terminal.send("/tasks view child\r")
    await waitFor(
      () => app.live().includes("Implement it") && app.live().includes("Tests pass"),
      "agent transcript view",
    )
    app.terminal.send("q")
    await waitFor(() => !app.live().includes("Implement it"), "closed agent view")
    app.terminal.send("/tasks view paused\r")
    await waitFor(
      () => app.live().includes("Implement it") && app.live().includes("paused"),
      "paused agent transcript view",
    )
    app.terminal.send("q")
    await waitFor(() => !app.live().includes("Implement it"), "closed paused agent view")
    app.terminal.send("/tasks stop all\r")
    await app.shows("Stopped 5 background tasks.")
    await waitFor(() => !app.live().includes("Tasks · 5 tasks · 3 working"), "hidden tasks panel")
    expect(f.registry.running()).toHaveLength(0)
    expect(f.stopped).toEqual(["child", "idle", "paused"])
    expect(app.screen.altSwitches).toEqual([true])
    expect(app.screen.mainText).toBe("")
  } finally {
    app.terminal.send("\x03")
    await app.exited
  }
  expect(app.screen.altSwitches).toEqual([true, false])
  expect(app.screen.mainText).toContain("Stopped 5 background tasks.")
})

test.each([false, true])(
  "automatic monitor notices and follow-ups do not replace the child's task boundary (%s)",
  async (followUp) => {
    const f = fixture()
    f.messages.push(
      {
        role: "assistant",
        model: { provider: "mock", model: "m1" },
        content: [
          { type: "toolCall", id: "monitor-start", name: "monitor", args: { command: "watch build" } },
        ],
      },
      {
        role: "toolResult",
        toolCallId: "monitor-start",
        toolName: "monitor",
        content: [{ type: "text", text: "Started monitor job3" }],
        isError: false,
      },
      {
        role: "user",
        content: [{ type: "text", text: "Monitor job3 output: build ready" }],
        display: { text: "Monitor job3 output", origin: "job" },
      },
    )
    if (followUp) f.messages.push({ role: "user", content: [{ type: "text", text: "Continue with tests" }] })
    await tasksCommand(f.registry).run("view child", f.ctx)
    const text = f.output.at(-1)!
    expect(text).toContain("Implement it")
    expect(text).toContain("monitor watch build")
    expect(text).toContain("Started monitor job3")
  },
)
