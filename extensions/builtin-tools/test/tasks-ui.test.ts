import { expect, test } from "bun:test"
import {
  type CommandContext,
  type Message,
  type PanelLine,
  type SessionControl,
  type SubagentInfo,
  subagentTranscriptText,
  type TaskEntry,
  type TasksHubOptions,
  type TasksSource,
} from "@amira/api"
import { JobRegistry } from "../../../packages/proc/src/index.ts"
import { setup, waitFor } from "../../../packages/tui/test/app-harness.ts"
import { agentTasks } from "../../agent/src/agent-tasks.ts"
import { subagentView } from "../../agent/src/subagent-view.ts"
import { jobTasks, registerJobs } from "../src/jobs-ui.ts"
import { combineTasks, tasksCommands, tasksPanel, tasksSummaryText } from "../src/tasks-ui.ts"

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

/** The three commands by name, over the fixture's jobs and its sub-agents. */
function commands(f: ReturnType<typeof fixture>) {
  const list = tasksCommands(f.registry, (ctx) => agentTasks(ctx))
  return Object.fromEntries(list.map((c) => [c.name, c]))
}

/** A frontend with the hub: records what it was asked to open, and answers `answer`. */
function withHub(f: ReturnType<typeof fixture>, answer = true) {
  const opened: { source: TasksSource; options: TasksHubOptions | undefined }[] = []
  const ctx = {
    ...f.ctx,
    frontend: "tui",
    openTasks: async (source: TasksSource, options?: TasksHubOptions) => {
      opened.push({ source, options })
      return answer
    },
  } as unknown as CommandContext
  return { ctx, opened }
}

test("/tasks opens the hub on All; the hidden /agents and /jobs open it on their tabs", async () => {
  const f = fixture()
  const all = commands(f)
  expect(Object.keys(all)).toEqual(["tasks", "agents", "jobs"])
  expect(all.tasks!.hidden).toBeUndefined()
  expect(all.agents!.hidden).toBe(true)
  expect(all.jobs!.hidden).toBe(true)
  for (const c of Object.values(all)) expect(c.args).toBeUndefined()
  const { ctx, opened } = withHub(f)
  await all.tasks!.run("", ctx)
  await all.agents!.run("", ctx)
  await all.jobs!.run("", ctx)
  expect(opened.map((o) => o.options?.tab)).toEqual(["all", "agents", "jobs"])
  expect(f.output).toEqual([])
  // One source for everything: sub-agents first, then jobs and monitors.
  const ids = opened[0]!.source.entries().map((e) => `${e.tab}:${e.id}`)
  expect(ids).toEqual([
    "agents:child",
    "agents:finished",
    "agents:idle",
    "agents:paused",
    "jobs:job1",
    "jobs:job2",
  ])
})

test("arguments are ignored with a one-line hint that the hub is interactive", async () => {
  const f = fixture()
  const all = commands(f)
  const { ctx, opened } = withHub(f)
  await all.tasks!.run("stop all", ctx)
  await all.agents!.run("view 2", ctx)
  await all.jobs!.run("stop job1", ctx)
  expect(f.output).toEqual([
    "/tasks takes no arguments: the tasks hub is interactive, its keys open, print, stop and review.",
    "/agents takes no arguments: the tasks hub is interactive, its keys open, print, stop and review.",
    "/jobs takes no arguments: the tasks hub is interactive, its keys open, print, stop and review.",
  ])
  expect(opened.map((o) => o.options?.tab)).toEqual(["all", "agents", "jobs"])
  // Nothing was stopped by the arguments.
  expect(f.stopped).toEqual([])
  expect(f.registry.running()).toHaveLength(2)
})

test("without the hub (print mode, RPC) the commands print a read-only summary by tab", async () => {
  const f = fixture()
  const all = commands(f)
  await all.tasks!.run("", f.ctx)
  const text = f.output.at(-1)!
  expect(text).toBe(
    [
      "Sub-agents (4)",
      "  working  child · Build the feature · coder · 2s",
      "  done     finished · Build the feature · coder · 2s",
      "  idle     idle · Build the feature · coder · 2s",
      "  paused   paused · Build the feature · coder · 2s",
      "Background jobs and monitors (2)",
      "  working  job1 · npm run dev · job · 0s",
      "  working  job2 · Watch build · monitor · 0s",
      "Stopping, opening and reviewing these needs the interactive terminal UI: /tasks there.",
    ].join("\n"),
  )
  // A hub that cannot open now gives the same list, and says why it did not open.
  const { ctx } = withHub(f, false)
  await all.jobs!.run("", ctx)
  const busy = f.output.at(-1)!
  expect(busy.split("\n").slice(0, -1)).toEqual(text.split("\n").slice(0, -1))
  expect(busy.split("\n").at(-1)).toBe(
    "The tasks hub could not open over the view or dialog on screen (or the command was cancelled); close it and run /tasks again to stop, open or review these.",
  )
  expect(tasksSummaryText([])).toBe(
    "Nothing in the background: no sub-agents, background jobs, monitors or kept worktrees.",
  )
})

test("job entries carry their kind, state, facts and latest output; view, print and stop act on them", async () => {
  const f = fixture()
  const source = jobTasks(f.registry)
  const [job, monitor] = source.entries()
  expect(job).toMatchObject({
    id: "job1",
    tab: "jobs",
    kind: "job",
    state: "working",
    live: true,
    title: "npm run dev",
  })
  // Rows read no output; the details (asked for the selected one) do, at most once a second.
  expect(job!.tail).toBeUndefined()
  const details = source.details!("job1")!
  expect(details.tail).toEqual({ title: "Latest output", lines: ["first", "ready"] })
  expect(details.facts?.map((x) => x.label)).toEqual(["State", "In", "Id"])
  expect(source.details!("job1")).toBe(details)
  expect(monitor).toMatchObject({ id: "job2", kind: "monitor", title: "Watch build" })
  expect(source.details!("job2")!.facts?.[0]).toEqual({ label: "Command", value: "tail -f build.log" })
  expect(source.view!("job2")).toEqual({ kind: "background-job", data: { id: "job2" } })
  expect(source.print!("job1")).toContain("job1 · running")
  expect(source.print!("job1")).toContain("first\nready")
  expect(await source.stop!(["job2"])).toEqual({ text: "Stopped job2." })
  expect(source.entries()[1]).toMatchObject({ state: "stopped", live: false })
  expect(await source.stop!(["job1", "job2"])).toEqual({ text: "Stopped job1." })
  expect(await source.stop!(["job1"])).toEqual({ text: "No background job is running." })
})

test("the summary gives each kept worktree's directory and patch, and how to take it over", () => {
  const kept: TaskEntry = {
    id: "sa_fix",
    tab: "worktrees",
    kind: "worktree",
    live: false,
    title: "Fix the parser",
    aside: "+40 -3",
    facts: [
      { label: "Path", value: "~/.amira/worktrees/repo/sa_fix" },
      { label: "Patch", value: "~/.amira/worktrees/repo/sa_fix.patch" },
    ],
  }
  expect(tasksSummaryText([kept]).split("\n")).toEqual([
    "Worktrees kept with their changes (1)",
    "  review  sa_fix · Fix the parser · worktree · +40 -3",
    "          ~/.amira/worktrees/repo/sa_fix",
    "          patch: ~/.amira/worktrees/repo/sa_fix.patch",
    "  git apply <patch> takes a worktree's changes over by hand.",
    "Stopping, opening and reviewing these needs the interactive terminal UI: /tasks there.",
  ])
})

test("one source failing to reload does not stop the others; the failures are told together", async () => {
  const reloaded: string[] = []
  const source = (name: string, fails = false): TasksSource => ({
    entries: () => [],
    refresh: async () => {
      if (fails) throw new Error(`${name} is unreadable`)
      reloaded.push(name)
    },
  })
  const combined = combineTasks([source("worktrees", true), source("jobs"), source("more", true)])
  await expect(combined.refresh!()).rejects.toThrow("worktrees is unreadable; more is unreadable")
  expect(reloaded).toEqual(["jobs"])
})

test("the combined source sends each action to the entry's own source", async () => {
  const f = fixture()
  const agents = agentTasks(f.ctx)
  const source = combineTasks([agents, jobTasks(f.registry)])
  expect(source.view!("child")).toEqual({ kind: "subagent", data: { sessionId: "child" } })
  expect(source.view!("job1")).toEqual({ kind: "background-job", data: { id: "job1" } })
  expect(source.print!("child")).toBe(
    subagentTranscriptText(f.session.subagents()[0]!, f.messages, f.session.subagents()),
  )
  const stopped = await source.stop!(["child", "idle", "paused", "job1", "job2"])
  expect(stopped.text).toBe(
    [
      "Stopped 3 sub-agents: Build the feature (coder child), Build the feature (coder idle), Build the feature (coder paused).",
      "Stopped 2 background jobs (job1, job2).",
    ].join("\n"),
  )
  expect(f.stopped).toEqual(["child", "idle", "paused"])
  expect(f.registry.running()).toEqual([])
})

test("a sub-agent's entry has its badge, nesting, facts and the last lines of its reply", () => {
  const f = fixture()
  const nested = { ...agent("deep"), depth: 2, model: { provider: "mock", model: "m1" } }
  const list = [...f.session.subagents(), nested]
  f.session.subagents = () => list
  const source = agentTasks(f.ctx)
  const entries = source.entries()
  const child = entries.find((e) => e.id === "child")!
  expect(child).toMatchObject({
    tab: "agents",
    kind: "coder",
    state: "working",
    live: true,
    depth: 0,
    aside: "2s",
  })
  expect(source.details!("child")!.tail).toEqual({ title: "Latest", lines: ["Working", "Tests pass"] })
  expect(source.details!("child")!.facts?.map((x) => x.label)).toEqual([
    "State",
    "Role",
    "Usage",
    "Id",
    "Task",
  ])
  expect(entries.find((e) => e.id === "finished")).toMatchObject({ state: "done", live: false })
  expect(entries.find((e) => e.id === "idle")).toMatchObject({ state: "idle", live: true })
  expect(entries.find((e) => e.id === "paused")).toMatchObject({ state: "paused", live: true })
  const deep = entries.find((e) => e.id === "deep")!
  expect(deep.depth).toBe(1)
  expect(source.details!("deep")!.facts?.find((x) => x.label === "Role")?.value).toBe("coder · mock/m1")
})

test("printing a sub-agent keeps tool-only transcripts, results and fork boundaries", () => {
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
  const output = agentTasks(f.ctx).print!("child")!
  expect(output).toContain("read feature.ts  ✗ File missing")
  expect(output).toContain("web_search API docs  ✓ done")
  expect(output).toContain("⠋ bash bun test")
  expect(output).toContain("Implement it")
  expect(output).not.toContain("parent_tool")
  expect(output).not.toContain("assistant:")
})

test("unified tasks panel, folding, the hub over jobs and agents, its views and stop-all", async () => {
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
        api.provideService("agent.tasks", (ctx) => agentTasks(ctx))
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
    app.terminal.send("/jobs\r")
    await waitFor(
      () => app.live().includes("╭─ Tasks") && app.live().includes("Watch build"),
      "the hub on Jobs",
    )
    expect(app.live()).toMatch(/All 6 · Agents 4 · Jobs 2 · Worktrees 0/)
    expect(app.live()).not.toMatch(/Live \d[\s\S]*Build the feature/)
    // Enter opens the job's live view; Esc comes back to the hub.
    app.terminal.send("\x1b[B\r")
    await waitFor(() => app.live().includes("job2 · tail -f build.log"), "job view")
    expect(app.live()).toContain("ready")
    expect(app.live()).toContain("esc back to tasks")
    app.terminal.send("\x1b")
    await waitFor(() => app.live().includes("╭─ Tasks"), "back to the hub")
    // Two tabs on (Worktrees, then All), X stops every live one after one question.
    app.terminal.send("\t\t")
    await waitFor(() => /All 6/.test(app.live()) && app.live().includes("Live 5"), "the All tab")
    app.terminal.send("X")
    await waitFor(() => app.live().includes("Stop the 5 live tasks in All"), "the question")
    app.terminal.send("y")
    await app.shows("Stopped 3 sub-agents")
    await waitFor(() => !app.live().includes("Live 5"), "nothing live")
    expect(f.registry.running()).toHaveLength(0)
    expect(f.stopped).toEqual(["child", "idle", "paused"])
    app.terminal.send("\x1b")
    await waitFor(() => !app.live().includes("╭─ Tasks"), "closed hub")
    expect(app.screen.altSwitches).toEqual([true])
  } finally {
    app.terminal.send("\x03")
    await app.exited
  }
  expect(app.screen.altSwitches).toEqual([true, false])
  expect(app.screen.mainText).toContain("Stopped 2 background jobs (job1, job2).")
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
    const text = agentTasks(f.ctx).print!("child")!
    expect(text).toContain("Implement it")
    expect(text).toContain("monitor watch build")
    expect(text).toContain("Started monitor job3")
  },
)
