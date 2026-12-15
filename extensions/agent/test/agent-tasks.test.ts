import { afterAll, afterEach, expect, test } from "bun:test"
import { existsSync, readFileSync, utimesSync, writeFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
  type AnyEvent,
  type AssistantMessage,
  type CommandContext,
  defineTool,
  type FrontendView,
  type Message,
  type SessionControl,
  type SubagentInfo,
  subagentTranscriptText,
  type TasksSource,
  textResult,
  type ViewDefinition,
} from "@amira/api"
import {
  createAi,
  createMockDialect,
  type MockReply,
  type ModelRequest,
} from "../../../packages/ai/src/index.ts"
import { Agent, EventBus, InterceptorRegistry, ToolRegistry } from "../../../packages/core/src/index.ts"
import { AgentTree, CommandHost, ExtensionHost, listSubagents } from "../../../packages/host/src/index.ts"
import { runCommand } from "../../../packages/proc/src/index.ts"
import { ExtensionViewer } from "../../../packages/tui/src/extension-view.ts"
import { monoTheme, stripAnsi } from "../../../packages/tui-kit/src/index.ts"
import { SPAWN_TEST_TIMEOUT_MS, waitForSpawnCondition } from "../../../scripts/spawn-test.ts"
import { cleanupSpawnWork, spawnWorkScope } from "../../builtin-tools/test/util.ts"
import {
  createAgentExtension,
  createWorktree,
  DISCARD_KEPT,
  hostGit,
  KEEP_KEPT,
  keepChanges,
  MERGE_KEPT,
  type RunGit,
  STALE_WORKTREE_MS,
  subagentSummary,
} from "../src/index.ts"
import { subagentView } from "../src/subagent-view.ts"

const gitWork = spawnWorkScope("git runner cleanup")
const runGitCommand: typeof runCommand = (argv, options) =>
  gitWork.run((signal) => runCommand(argv, { ...options, signal }), options.signal)
const roots: Agent[] = []
afterEach(async () => {
  gitWork.abort()
  try {
    await cleanupSpawnWork(
      "agent teardown",
      roots.splice(0).map((root) => () => root.dispose()),
    )
  } finally {
    await gitWork.cleanup()
  }
}, SPAWN_TEST_TIMEOUT_MS)

const dirs: string[] = []
const savedHome = process.env.AMIRA_HOME
afterAll(async () => {
  if (savedHome === undefined) delete process.env.AMIRA_HOME
  else process.env.AMIRA_HOME = savedHome
  for (const d of dirs) await rm(d, { recursive: true, force: true })
}, SPAWN_TEST_TIMEOUT_MS)

function who(req: ModelRequest): string {
  const m = /You are an? (explorer|coder|reviewer)\b/.exec(req.systemPrompt)
  return m ? m[1]! : req.systemPrompt.includes("# Sub-agent") ? "agent" : "commander"
}

async function setup(
  reply: (req: ModelRequest) => MockReply | Promise<MockReply>,
  opts: { git?: RunGit; cwd?: string } = {},
) {
  const home = await mkdtemp(path.join(os.tmpdir(), "amira-agents-cmd-"))
  dirs.push(home)
  process.env.AMIRA_HOME = home
  const mock = createMockDialect()
  for (let i = 0; i < 100; i++) mock.push(reply as (req: ModelRequest) => MockReply)
  const ai = createAi({
    dialects: [mock],
    providers: [{ id: "mock", dialect: "mock", baseUrl: "" }],
    retry: { retries: 0 },
  })
  const bus = new EventBus()
  const events: AnyEvent[] = []
  bus.subscribe((e) => void events.push(e))
  const tools = new ToolRegistry()
  // The commander waits for its sub-agents, so a finished prompt means finished sub-agents.
  const settings = { subagents: { background: false } }
  const cwd = opts.cwd ?? home
  const host = new ExtensionHost({ bus, interceptors: new InterceptorRegistry(), tools, cwd, settings })
  const git = opts.git ?? (async () => ({ output: "", ok: false }))
  expect(await host.load(createAgentExtension({ git }), "builtin:agent")).toBe(true)
  tools.register(
    defineTool<{ path: string }>({
      name: "read",
      description: "read",
      parameters: { type: "object" },
      concurrency: "parallel",
      execute: async (p) => textResult(`contents of ${p.path}\nline 2\nline 3`),
    }),
    "test",
  )
  const tree = new AgentTree({ ai, sections: () => [{ name: "identity", text: "child" }] })
  const root = new Agent({
    ai,
    model: ai.model("mock/big"),
    cwd,
    systemPrompt: "commander",
    bus,
    tools,
    tree,
  })
  const control = {
    subagents: () => listSubagents(root, tree).map((e) => e.info),
    subagentMessages: (id: string) =>
      listSubagents(root, tree)
        .find((e) => e.info.id === id)
        ?.messages(),
    stopSubagent: (id: string) =>
      listSubagents(root, tree).some((e) => e.info.id === id) && tree.stop(id, "stopped by the user"),
  } as Partial<SessionControl> as SessionControl
  host.setSessionControl(control, () => root)
  const commands = new CommandHost({ registry: host.commands, bus, ui: host.ui, control, agent: root })
  const views: FrontendView[] = []
  /** Whether the frontend can show the view now (a form may hold the screen). */
  const screen = { free: true }
  const run = async (line: string, frontend: "tui" | "rpc" | "print" = "tui") => {
    const r = await commands.run(line, {
      frontend,
      ...(frontend === "tui" ? { openView: (v: FrontendView) => screen.free && views.push(v) > 0 } : {}),
    })
    return { ...r, text: r.output.join("\n") }
  }
  /** What the next /tasks-source run does with the source it gets, inside the command. */
  let action: ((source: TasksSource, ctx: CommandContext) => unknown) | undefined
  let captured: TasksSource | undefined
  await host.load((api) => {
    api.registerCommand({
      name: "tasks-source",
      description: "the agent.tasks source, for tests",
      async run(_args, ctx) {
        const source = api.useService("agent.tasks")?.(ctx)
        if (!source) throw new Error("no agent.tasks service")
        await source.refresh?.()
        captured = source
        await action?.(source, ctx)
      },
    })
  }, "test:tasks-source")
  /** The agent.tasks source bound to a command's context, its worktrees loaded. */
  const tasks = async (frontend: "tui" | "rpc" | "print" = "tui") => {
    action = undefined
    const r = await run("/tasks-source", frontend)
    if (!r.ok) throw new Error(r.error)
    return captured!
  }
  /** Runs `fn` on the source inside the command, so what it prints is the command's output. */
  const act = async (fn: (source: TasksSource, ctx: CommandContext) => unknown) => {
    action = fn
    try {
      return await run("/tasks-source")
    } finally {
      action = undefined
    }
  }
  roots.push(root)
  return { root, tree, tools, bus, events, host, commands, control, run, views, screen, home, tasks, act }
}

test.each(["maxTurns", "graceful stop"] as const)(
  "persistent %s shows stopped in the entries, the printed transcript and the details without changing done lifecycle",
  async (ending) => {
    let finish!: () => void
    const until = new Promise<void>((resolve) => {
      finish = resolve
    })
    const { root, tree, host, bus, control, tasks } = await setup(() => ({
      text: "finished work",
      hold: { chunks: 0, until },
    }))
    let definition!: ViewDefinition<{ sessionId: string }>
    await host.load((api) => {
      definition = subagentView(api)
    }, "test:details")
    const child = tree.spawn(root, {
      prompt: "work",
      persistent: true,
      ...(ending === "maxTurns" ? { maxTurns: 1 } : {}),
    })
    while (child.state !== "working") await Bun.sleep(1)
    const source = await tasks()
    expect(source.entries()[0]).toMatchObject({ id: child.id, state: "working", live: true })
    try {
      if (ending === "graceful stop") child.stop("commander requested a stop")
      finish()
      const result = await child.result()
      const note = ending === "maxTurns" ? "reached its limit of 1 turn" : "commander requested a stop"
      expect(result.status).toBe("done")
      expect(result.note).toBe(note)
      await bus.flush()
      const info = control.subagents()[0]!
      expect(info).toMatchObject({ status: "done", note: result.note })
      const entry = source.entries()[0]!
      expect(entry).toMatchObject({ state: "stopped", live: false })
      expect(source.details!(child.id)?.facts?.[0]?.value).toContain(note)
      const printed = source.print!(child.id)!
      expect(printed).toContain("‖ stopped")
      expect(printed).toContain(note)
      expect(await source.stop!([child.id])).toEqual({ text: "No sub-agent is running." })
      const viewer = new ExtensionViewer(definition, { sessionId: child.id })
      const details = viewer
        .render(100, { theme: monoTheme, color: false, rows: 30 })
        .map(stripAnsi)
        .join("\n")
      expect(details).toContain("‖ stopped")
      expect(details).toContain(`stopped: ${result.note}`)
      expect(details).not.toContain("── done ──")
      // A source made later sees it the same.
      expect((await tasks()).entries()[0]).toMatchObject({ state: "stopped" })
    } finally {
      finish()
      tree.stop(child.id, "test cleanup")
      await child.result()
      host.unload("test:details")
    }
  },
)

/** The commander starts a coder that reads a file and starts an explorer of its own. */
function nested(req: ModelRequest): MockReply {
  const role = who(req)
  const last = req.messages.at(-1)
  const answered = req.messages.filter((m) => m.role === "toolResult").length
  if (role === "commander") {
    return last?.role === "toolResult"
      ? { text: "all done" }
      : {
          toolCalls: [
            {
              name: "agent",
              args: { tasks: [{ role: "coder", title: "Fix the bug", prompt: "fix the bug\nin a.ts" }] },
            },
          ],
        }
  }
  if (role === "coder") {
    if (answered === 0) return { toolCalls: [{ name: "read", args: { path: "a.ts" } }] }
    if (answered === 1) {
      return {
        text: "Let me ask an explorer.\nIt knows more.",
        toolCalls: [
          {
            name: "agent",
            args: { tasks: [{ role: "explorer", title: "Find its uses", prompt: "where is it used" }] },
          },
        ],
        usage: { input: 1200, output: 34, cost: 0.0021 },
      }
    }
    return { text: "Fixed the bug.\nAll tests pass." }
  }
  return { text: "Used in b.ts." }
}

test.each([
  ["done", "done"],
  ["error", "failed"],
  ["aborted", "stopped"],
  ["paused", "paused"],
  ["idle", "idle"],
] as const)("a source's entries follow working -> %s through the host API", async (status, badge) => {
  let finish!: () => void
  const until = new Promise<void>((resolve) => {
    finish = resolve
  })
  const { root, tree, bus, control, tasks } = await setup(() =>
    status === "error"
      ? { error: { message: "failed on purpose" }, delayMs: 100 }
      : { text: "finished", hold: { chunks: 0, until }, usage: { input: 1234, output: 12 } },
  )
  const child = tree.spawn(root, { prompt: "work", persistent: status === "idle" })
  while (child.state !== "working") await Bun.sleep(1)
  const source = await tasks()
  expect(source.entries().map((e) => e.state)).toEqual(["working"])
  expect(source.details!(child.id)?.facts?.find((f) => f.label === "Usage")?.value).toContain("0 tok")
  try {
    if (status === "paused") tree.pause(child.id)
    else if (status === "aborted") {
      tree.stop(child.id, "stopped by the user")
      finish()
    } else if (status !== "error") finish()
    if (status === "idle" || status === "paused") {
      const deadline = Date.now() + 1000
      while (control.subagents()[0]?.status !== status && Date.now() < deadline) await Bun.sleep(1)
      expect(control.subagents()[0]?.status).toBe(status)
    } else await child.result()
    await bus.flush()
    const entry = source.entries()[0]!
    expect(entry.state).toBe(badge)
    expect(entry.live).toBe(status === "idle" || status === "paused")
    if (status === "done" || status === "idle")
      expect(source.details!(child.id)?.facts?.find((f) => f.label === "Usage")?.value).toContain("1.2k tok")
  } finally {
    tree.stop(child.id, "test cleanup")
    finish()
    await child.result()
  }
})

test("a source's entry follows a working persistent agent back to queued", async () => {
  let finishFirst!: () => void
  let finishBlocker!: () => void
  const firstGate = new Promise<void>((resolve) => {
    finishFirst = resolve
  })
  const blockerGate = new Promise<void>((resolve) => {
    finishBlocker = resolve
  })
  const { root, tree, bus, tasks } = await setup((req) => ({
    text: "finished",
    hold: {
      chunks: 0,
      until:
        req.messages[0]?.content[0]?.type === "text" && req.messages[0].content[0].text === "blocker"
          ? blockerGate
          : firstGate,
    },
  }))
  const group = tree.createGroup(root, { name: "One at a time", maxConcurrent: 1 })
  const child = group.spawn({ prompt: "first", persistent: true })
  const source = await tasks()
  while (source.entries()[0]?.state !== "working") await Bun.sleep(1)
  let blocker: ReturnType<typeof group.spawn> | undefined
  try {
    finishFirst()
    while (child.state !== "idle") await Bun.sleep(1)
    blocker = group.spawn({ prompt: "blocker" })
    while (blocker.state !== "working") await Bun.sleep(1)
    child.send("another turn")
    while (tree.subagent(child.id)?.info.status !== "queued") await Bun.sleep(1)
    await bus.flush()
    const entry = source.entries().find((e) => e.id === child.id)!
    expect(entry).toMatchObject({ state: "queued", live: true })
    // Waiting for a place to run, it has no time to show yet.
    expect(entry.aside).toBeUndefined()
  } finally {
    tree.stop(child.id, "test cleanup")
    if (blocker) tree.stop(blocker.id, "test cleanup")
    finishFirst()
    finishBlocker()
    await child.result()
    await blocker?.result()
  }
})

test("stop takes paused children too, and the print of a paused one says so", async () => {
  const { root, tree, tasks } = await setup(() => ({ text: "done", delayMs: 100 }))
  const child = tree.spawn(root, { prompt: "work" })
  while (child.state !== "working") await Bun.sleep(1)
  expect(tree.pause(child.id)).toBe(true)
  const source = await tasks()
  try {
    const text = source.print!(child.id)!
    expect(text.split("\n")[0]).toContain("◆ ‖ paused ")
    expect(text).not.toContain("… paused")
    expect(text).not.toContain("… still running")
    expect(source.entries()[0]).toMatchObject({ state: "paused", live: true })
  } finally {
    expect((await source.stop!([child.id])).text).toBe(`Stopped work (agent ${child.id}).`)
    expect((await child.result()).status).toBe("aborted")
  }
})

test("entries list nested sub-agents under their parent; print gives the transcript", async () => {
  const { root, tasks, control } = await setup(nested)
  await root.prompt("go")
  const source = await tasks("rpc")
  const [coder, explorer] = control.subagents()
  const entries = source.entries()
  expect(entries.map((e) => [e.id, e.tab, e.kind, e.title, e.depth, e.state, e.live])).toEqual([
    [coder!.id, "agents", "coder", "Fix the bug", 0, "done", false],
    [explorer!.id, "agents", "explorer", "Find its uses", 1, "done", false],
  ])
  expect(entries[0]!.aside).toMatch(/^\d+(?:\.\d)?s$/)
  // The row carries no details: those (which read the transcript) come for the selected one.
  expect(entries[0]!.facts).toBeUndefined()
  const details = source.details!(coder!.id)!
  expect(details.facts?.map((f) => f.label)).toEqual(["State", "Role", "Usage", "Id", "Task"])
  expect(details.facts?.find((f) => f.label === "Usage")?.value).toBe("1.2k tok · $0.0021")
  expect(details.facts?.find((f) => f.label === "Task")?.value).toBe("fix the bug in a.ts")
  expect(details.tail).toEqual({ title: "Latest", lines: ["Fixed the bug.", "All tests pass."] })
  // An ended one's details are read once and reused while it stays as it is.
  expect(source.details!(coder!.id)).toBe(details)
  const lines = source.print!(coder!.id)!.split("\n")
  expect(lines[0]).toMatch(/^◆ ✓ done Fix the bug · coder · s_\w+ · \d+(?:\.\d)?s · 1\.2k tok · \$0\.0021$/)
  expect(lines.slice(1)).toEqual([
    "  › fix the bug",
    "    in a.ts",
    "",
    "  └ read a.ts  ✓ contents of a.ts (+2 lines)",
    "",
    "  Let me ask an explorer. …",
    "",
    expect.stringMatching(/^ {2}└ agent {2}✓ ## Find its uses · explorer · s_\w+ · done/),
    expect.stringMatching(
      /^ {5}◆ ✓ done Find its uses · explorer · s_\w+ · \d+(?:\.\d)?s · 0 tok · where is it used$/,
    ),
    "",
    "  Fixed the bug.",
    "  All tests pass.",
  ])
  expect(source.print!(explorer!.id)).toContain("  › where is it used")
  // Enter opens the live view on it; unknown ids have neither.
  expect(source.view!(explorer!.id)).toEqual({ kind: "subagent", data: { sessionId: explorer!.id } })
  expect(source.view!("s_nope")).toBeUndefined()
  expect(source.print!("s_nope")).toBeUndefined()
})

test("a running sub-agent prints its transcript so far", async () => {
  let release!: () => void
  const gate = new Promise<void>((r) => {
    release = r
  })
  const { root, tools, control, tasks } = await setup((req) => {
    const role = who(req)
    const last = req.messages.at(-1)
    if (role === "commander") {
      return last?.role === "toolResult"
        ? { text: "ok" }
        : { toolCalls: [{ name: "agent", args: { tasks: [{ title: "Do look", prompt: "look" }] } }] }
    }
    return last?.role === "toolResult"
      ? { text: "looked" }
      : { text: "Checking.", toolCalls: [{ name: "slow", args: { what: "the disk" } }] }
  })
  tools.register(
    defineTool({
      name: "slow",
      description: "",
      parameters: {},
      execute: () => gate.then(() => textResult("done")),
    }),
    "test",
  )
  const turn = root.prompt("go")
  const source = await tasks()
  const printed = () => {
    const id = control.subagents()[0]?.id
    return id ? (source.print!(id) ?? "") : ""
  }
  const deadline = Date.now() + 3000
  while (!printed().includes("  └ ⠋ slow the disk")) {
    if (Date.now() > deadline) throw new Error("the child never called its tool")
    await Bun.sleep(10)
  }
  expect(printed().split("\n")).toEqual([
    expect.stringMatching(/^◆ ⠋ working Do look · agent · s_\w+ · \d+(?:\.\d)?s · 0 tok$/),
    "  › look",
    "",
    "  Checking.",
    "",
    "  └ ⠋ slow the disk",
  ])
  expect(source.entries()[0]).toMatchObject({ state: "working", live: true })
  expect(source.details!(source.entries()[0]!.id)).toMatchObject({ tail: { lines: ["Checking."] } })
  release()
  await turn
  expect(printed()).toContain("looked")
})

test("stop stops one running sub-agent or several, and says when none is running", async () => {
  const { root, control, events, bus, tasks } = await setup((req) => {
    if (who(req) === "commander") {
      // Anything after the first message (the tool result, the stopped ones' reports) is answered.
      return req.messages.length > 1
        ? { text: "noted" }
        : {
            toolCalls: [
              {
                name: "agent",
                args: {
                  tasks: [
                    { title: "Do one", prompt: "one" },
                    { title: "Do two", prompt: "two" },
                    { title: "Do three", prompt: "three" },
                  ],
                  background: true,
                },
              },
            ],
          }
    }
    return { text: "slow", delayMs: 30_000 }
  })
  await root.prompt("go")
  const source = await tasks()
  const [a, b, c] = control.subagents()
  expect(source.entries().map((e) => e.live)).toEqual([true, true, true])
  expect(await source.stop!([b!.id])).toEqual({ text: `Stopped Do two (agent ${b!.id}).` })
  const ended = async (n: number) => {
    while (events.filter((e) => e.type === "subagent.end").length < n) await Bun.sleep(5)
  }
  await ended(1)
  expect(control.subagents()[1]).toMatchObject({ status: "aborted", error: "stopped by the user" })
  expect(source.entries()[1]).toMatchObject({ state: "stopped", live: false })
  expect(await source.stop!([b!.id])).toEqual({ text: "No sub-agent is running." })
  expect(await source.stop!([a!.id, b!.id, c!.id])).toEqual({
    text: `Stopped 2 sub-agents: Do one (agent ${a!.id}), Do three (agent ${c!.id}).`,
  })
  await ended(3)
  await bus.flush()
  expect(await source.stop!([a!.id, b!.id, c!.id])).toEqual({ text: "No sub-agent is running." })
})

/** A repository with one commit holding f.txt, outside the Amira home. */
async function repository(git: RunGit) {
  const repo = await mkdtemp(path.join(os.tmpdir(), "amira-agents-repo-"))
  dirs.push(repo)
  const run = async (...args: string[]) => {
    const r = await git(args, repo)
    if (!r.ok) throw new Error(`git ${args.join(" ")}: ${r.output}`)
  }
  await run("init", "-q")
  writeFileSync(path.join(repo, "f.txt"), "a\nb\nc\n")
  await run("add", ".")
  await run(
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@t",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-q",
    "-m",
    "init",
  )
  return repo
}

test(
  "kept worktrees are entries to review over their diff, or to merge, keep or discard at once",
  async () => {
    const git = hostGit({ runCommand: runGitCommand })
    const repo = await repository(git)
    const { host, home, tasks, act } = await setup(nested, { git, cwd: repo })
    const kept = async (name: string, title: string) => {
      const wt = await createWorktree(git, { cwd: repo, home, name, about: { title, role: "coder" } })
      if ("error" in wt) throw new Error(wt.error)
      return wt
    }
    const fix = await kept("sa_fix", "Fix the parser")
    writeFileSync(path.join(fix.dir, "f.txt"), "a\nB\nc\n")
    const old = await kept("sa_old", "Tidy the docs")
    writeFileSync(path.join(old.dir, "new.txt"), "new\n")
    // As the sub-agents left them: their changes collected into a patch.
    await keepChanges(git, fix)
    await keepChanges(git, old)
    // Nine days old and announced: the cleanup deletes it from a day after the notice.
    const then = new Date(Date.now() - STALE_WORKTREE_MS - 2 * 86_400_000)
    utimesSync(old.dir, then, then)
    writeFileSync(`${old.dir}.expiring`, "")
    const next = async () => {
      await waitForSpawnCondition("a dialog", () => host.ui.pending.length > 0)
      return host.ui.pending[0]!
    }
    /** Reviews a kept worktree inside the command, answering the diff (and the confirm). */
    const review = async (id: string, choice: string, confirm?: boolean) => {
      const running = act((source) => source.review!(id))
      const diff = await next()
      expect(diff.kind).toBe("diff-review")
      host.ui.respond(diff.requestId, choice)
      if (confirm !== undefined) {
        const ask = await next()
        expect(ask.kind).toBe("confirm")
        host.ui.respond(ask.requestId, confirm)
      }
      return { diff, ...(await running) }
    }
    const source = await tasks()
    const entries = source.entries()
    expect(entries.map((e) => [e.id, e.tab, e.kind, e.title, e.aside, e.live, e.warn])).toEqual([
      ["sa_fix", "worktrees", "worktree", "Fix the parser", "+1 -1", false, undefined],
      ["sa_old", "worktrees", "worktree", "Tidy the docs", "+1 -0", false, true],
    ])
    // Its details: whose, how much, which files, when the cleanup deletes it and where it is.
    const facts = (id: string) =>
      Object.fromEntries(
        (source.entries().find((e) => e.id === id)?.facts ?? []).map((f) => [f.label, f.value]),
      )
    expect(facts("sa_fix")).toMatchObject({
      "Sub-agent": "coder",
      Changes: "1 file, +1 -1",
      "": "f.txt",
      Cleanup: "changed today · deleted in 8 days at the earliest",
      Id: "sa_fix",
    })
    expect(facts("sa_fix").Path?.replaceAll("\\", "/")).toMatch(/\/sa_fix$/)
    expect(facts("sa_old").Cleanup).toBe("changed 9 days ago · deleted in 1 day (announced)")
    expect(source.view!("sa_fix")).toBeUndefined()
    expect(source.print!("sa_fix")).toContain("(/tasks merges, keeps or discards them;")

    const first = await review("sa_old", KEEP_KEPT)
    expect(first.diff).toMatchObject({
      title: 'The changes "Tidy the docs" (coder) left in its worktree (1 file, +1 -0)',
      options: [MERGE_KEPT, KEEP_KEPT, DISCARD_KEPT],
    })
    expect(first.text).toBe(
      'Keeping the worktree of "Tidy the docs" (coder); deleted in 8 days at the earliest.',
    )
    expect(existsSync(`${old.dir}.expiring`)).toBe(false)
    // Changed in the working tree meanwhile: nothing is merged, the worktree stays.
    writeFileSync(path.join(repo, "f.txt"), "a\nX\nc\n")
    const conflict = await review("sa_fix", MERGE_KEPT)
    expect(conflict.output[0]).toStartWith(
      'The changes of "Fix the parser" (coder) do not apply cleanly to the working tree, so nothing was merged; they stay in',
    )
    expect(existsSync(fix.dir)).toBe(true)
    // The same at once with m: the outcome comes back, as a warning.
    const direct = await source.merge!("sa_fix")
    expect(direct.level).toBe("warning")
    expect(direct.text).toContain("nothing was merged")
    writeFileSync(path.join(repo, "f.txt"), "a\nb\nc\n")
    // Changed in the worktree since the sub-agent ended: the review shows it as it is now.
    writeFileSync(path.join(fix.dir, "g.txt"), "g\n")
    const merged = await review("sa_fix", MERGE_KEPT)
    expect(merged.diff?.title).toBe(
      'The changes "Fix the parser" (coder) left in its worktree (2 files, +2 -1)',
    )
    expect(merged.text).toBe(
      'Merged the changes of "Fix the parser" (coder) into the working tree: 2 files, +2 -1.',
    )
    expect(existsSync(path.join(repo, "g.txt"))).toBe(true)
    expect(readFileSync(path.join(repo, "f.txt"), "utf8").replace(/\r\n/g, "\n")).toBe("a\nB\nc\n")
    expect(existsSync(fix.dir)).toBe(false)
    expect(existsSync(`${fix.dir}.json`)).toBe(false)
    // Reloaded (as the hub does after a review), only the other one is left.
    await source.refresh?.()
    expect(source.entries().map((e) => e.id)).toEqual(["sa_old"])
    const cancelled = await review("sa_old", DISCARD_KEPT, false)
    expect(cancelled.text).toBe('Kept the worktree of "Tidy the docs" (coder).')
    expect(existsSync(old.dir)).toBe(true)
    // k at once: kept, the cleanup starts over.
    expect(await source.keep!("sa_old")).toEqual({
      text: 'Keeping the worktree of "Tidy the docs" (coder); deleted in 8 days at the earliest.',
    })
    // d at once (the hub has asked): gone with its changes, and gone from the list.
    expect(await source.discard!("sa_old")).toEqual({
      text: 'Discarded the worktree of "Tidy the docs" (coder).',
    })
    expect(existsSync(old.dir)).toBe(false)
    expect(existsSync(path.join(repo, "new.txt"))).toBe(false)
    expect(source.entries()).toEqual([])
    expect(await source.merge!("sa_old")).toEqual({
      text: "The worktree sa_old is no longer kept.",
      level: "warning",
    })
  },
  SPAWN_TEST_TIMEOUT_MS,
)

test(
  "with sub-agents too, the kept worktrees follow them as entries of their own tab",
  async () => {
    const git = hostGit({ runCommand: runGitCommand })
    const repo = await repository(git)
    const { root, home, tasks } = await setup(nested, { git, cwd: repo })
    const wt = await createWorktree(git, {
      cwd: repo,
      home,
      name: "sa_x",
      about: { title: "Fix it", role: "coder" },
    })
    if ("error" in wt) throw new Error(wt.error)
    writeFileSync(path.join(wt.dir, "f.txt"), "x\n")
    await keepChanges(git, wt)
    await root.prompt("go")
    const entries = (await tasks()).entries()
    expect(entries.map((e) => [e.tab, e.state])).toEqual([
      ["agents", "done"],
      ["agents", "done"],
      ["worktrees", undefined],
    ])
    expect(entries[2]).toMatchObject({ id: "sa_x", title: "Fix it", aside: "+1 -3" })
    expect(entries[2]!.facts?.find((f) => f.label === "Cleanup")?.value).toMatch(/^changed today · /)
  },
  SPAWN_TEST_TIMEOUT_MS,
)

test("plain transcripts group visible tools, keep outcomes inline and start at the fork's own task", () => {
  const info: SubagentInfo = {
    id: "s_child",
    parentSessionId: "p",
    depth: 1,
    role: "agent",
    title: "Look around",
    task: "own task\nsecond line",
    status: "running",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  }
  const assistant = (content: AssistantMessage["content"]): AssistantMessage => ({
    role: "assistant",
    model: { provider: "mock", model: "big" },
    content,
  })
  const messages: Message[] = [
    { role: "user", content: [{ type: "text", text: "parent task" }] },
    assistant([{ type: "toolCall", id: "old", name: "parent_tool", args: {} }]),
    { role: "user", content: [{ type: "text", text: "own task\nsecond line" }] },
    assistant([{ type: "toolCall", id: "read", name: "read", args: { path: "a.ts" } }]),
    {
      role: "toolResult",
      toolCallId: "read",
      toolName: "read",
      isError: false,
      content: [{ type: "text", text: "contents\nsecond" }],
    },
    assistant([
      { type: "thinking", text: "hidden" },
      { type: "text", text: " " },
      { type: "toolCall", id: "fail", name: "fail", args: {} },
      { type: "toolCall", id: "deny", name: "deny", args: {} },
    ]),
    {
      role: "toolResult",
      toolCallId: "fail",
      toolName: "fail",
      isError: true,
      content: [{ type: "text", text: "bad" }],
    },
    {
      role: "toolResult",
      toolCallId: "deny",
      toolName: "deny",
      isError: true,
      rejected: "blocked",
      content: [{ type: "text", text: "not approved" }],
    },
    assistant([
      { type: "text", text: "Checking.\nMore detail." },
      { type: "serverTool", id: "search", name: "web_search", input: { query: "news" }, status: "done" },
      { type: "serverTool", id: "open", name: "open_page", input: {}, status: "failed" },
      { type: "serverTool", id: "pending", name: "web_search", input: {}, status: "running" },
      { type: "toolCall", id: "wait", name: "wait", args: {} },
    ]),
  ]
  const rows = subagentTranscriptText(info, messages, [], 0).split("\n").slice(1)
  expect(rows).toEqual([
    "  › own task",
    "    second line",
    "",
    "  ├ read a.ts  ✓ contents (+1 line)",
    "  ├ fail  ✗ bad",
    "  └ deny  ⊘ not approved",
    "",
    "  Checking. …",
    "",
    "  ├ web_search news  ✓ done",
    "  ├ open_page  ✗ failed",
    "  ├ ⠋ web_search",
    "  └ ⠋ wait",
  ])
  expect(
    subagentTranscriptText({ ...info, status: "done" }, messages, [], 0)
      .split("\n")
      .slice(-2),
  ).toEqual(["  ├ web_search  ⊘ did not finish", "  └ wait  ⊘ no result"])
})

test("plain summaries and transcript headings use static badges before titles and preserve details", () => {
  const info: SubagentInfo = {
    id: "s_badges",
    parentSessionId: "p",
    depth: 1,
    role: "coder",
    title: "Fix parser",
    task: "repair it",
    status: "done",
    durationMs: 12_000,
    usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, cost: 0.0012 },
  }
  for (const [status, badge] of [
    ["queued", "· queued"],
    ["running", "⠋ working"],
    ["idle", "○ idle"],
    ["paused", "‖ paused"],
    ["done", "✓ done"],
    ["error", "✗ failed"],
    ["aborted", "‖ stopped"],
  ] as const) {
    const agent = { ...info, status }
    const details = `Fix parser · coder · s_badges${status === "queued" ? "" : " · 12.0s"} · 120 tok · $0.0012`
    expect(subagentSummary(agent, 0)).toBe(`${badge} ${details} · repair it`)
    expect(subagentTranscriptText(agent, [], [], 0).split("\n")[0]).toBe(`◆ ${badge} ${details}`)
  }
})

test("print uses the public subagentTranscriptText renderer and keeps its legacy export alias", async () => {
  const { root, control, tasks } = await setup(nested)
  await root.prompt("go")
  const agents = control.subagents()
  const info = agents[0]!
  const expected = subagentTranscriptText(info, control.subagentMessages(info.id) ?? [], agents)
  expect((await tasks("print")).print!(info.id)).toBe(expected)
  const extension = await import("../src/index.ts")
  expect(extension.transcriptText).toBe(subagentTranscriptText)
  expect("subagentOwnMessages" in extension).toBe(false)
})

test("transcripts and summaries of ended sub-agents say how they ended", () => {
  const info = (id: string) => ({
    id,
    parentSessionId: "p",
    depth: 1,
    role: "agent",
    title: "Look around",
    task: "",
    status: "done" as const,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  })
  const list = [info("s_aa11"), info("s_ab22")]
  expect(subagentTranscriptText({ ...list[0]!, status: "error", error: "boom" }, [], list)).toContain(
    "✗ boom",
  )
  expect(
    subagentTranscriptText({ ...list[0]!, note: "stopped early" }, [], list)
      .split("\n")
      .slice(1),
  ).toEqual(["  › (no task)", "", "⊘ stopped early"])
  expect(subagentTranscriptText(list[0]!, [], list).split("\n").slice(1)).toEqual([
    "  › (no task)",
    "",
    "(no reply)",
  ])
  // One that never started has no time to show.
  expect(subagentSummary({ ...list[0]!, status: "aborted" }, 0)).toBe(
    "‖ stopped Look around · agent · s_aa11 · 0 tok · ",
  )
})
