// A/B/D deliberate UI oracles: shared two-cell grid, fill-only code, rounded dialogs, › and ·.
import { afterEach, expect, test } from "bun:test"
import { createAi, createMockDialect, type MockStep } from "@amira/ai"
import { type AskQuestion, defineTool, textResult } from "@amira/api"
import { Agent, type Approver, type Asker, EventBus, InterceptorRegistry, ToolRegistry } from "@amira/core"
import { ExtensionHost } from "@amira/host"
import { FakeTerminal, setColorEnabled } from "@amira/tui-kit"
import statusExtension from "../../../extensions/commands/src/status.ts"
import { SPAWN_TEST_TIMEOUT_MS } from "../../../scripts/spawn-test.ts"
import { builtinToolsWithoutWarmup as builtinTools } from "../../../scripts/test-builtin-tools.ts"
import { VirtualScreen } from "../../tui-kit/test/screen.ts"
import { runInteractive } from "../src/app.ts"
import { fileList } from "../src/file-index.ts"

/**
 * The unified dialog on the fake terminal, in both modes: ask_user asked by the model, an
 * approval, the free-text choice, narrow screens, CJK and NO_COLOR.
 */

type Mode = "fullscreen"
const MODES: Mode[] = ["fullscreen"]

const ESC = "\x1b[27u"
const UP = "\x1b[A"
const DOWN = "\x1b[B"
const LEFT = "\x1b[D"
const TIMESTAMP = "(?:\\d+(?:\\.\\d)?s · )?(?:[01]\\d|2[0-3]):[0-5]\\d:[0-5]\\d"

async function waitFor(check: () => boolean, what: string, timeoutMs = 3000) {
  const deadline = performance.now() + timeoutMs
  while (!check()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(5)
  }
}

const QUESTIONS: AskQuestion[] = [
  {
    question: "Which approach do you prefer?",
    header: "Approach",
    options: [
      { label: "Rewrite (Recommended)", description: "Start over" },
      { label: "Patch", description: "Fix it in place" },
    ],
  },
  {
    question: "What else should I do?",
    header: "Extras",
    options: [{ label: "Tests" }, { label: "Docs" }, { label: "Changelog" }],
    multiSelect: true,
  },
]

const askUser = (questions: AskQuestion[] = QUESTIONS): MockStep => ({
  toolCalls: [{ name: "ask_user", args: { questions } }],
})

interface Options {
  mode: Mode
  cols?: number
  rows?: number
  /** Tools whose calls need approval. */
  approve?: string[]
}

async function setup(steps: MockStep[], o: Options) {
  const bus = new EventBus()
  const tools = new ToolRegistry()
  const interceptors = new InterceptorRegistry()
  const host = new ExtensionHost({ bus, interceptors, tools })
  await host.load(statusExtension, "builtin:status")
  await host.load(builtinTools, "builtin:tools")
  const ai = createAi({
    dialects: [createMockDialect(steps)],
    providers: [{ id: "mock", dialect: "mock", baseUrl: "" }],
  })
  // Like the CLI's userAsker and userApprover (which key "always" by tool and reason, not tool alone).
  const ask: Asker = async (req, signal) => {
    const answers = await host.ui.api().ask(req.questions, { signal })
    return answers ? { answers } : { declined: true }
  }
  const allowed = new Set<string>()
  const approve: Approver = async (req, signal) => {
    if (allowed.has(req.name)) return { approved: true, by: "rule" }
    const answer = await host.ui.ask(
      { kind: "confirm", title: `Allow ${req.name}?`, message: req.reason, always: true, other: true },
      { signal, source: "approval" },
    )
    if (answer === "always") allowed.add(req.name)
    if (answer === true || answer === "always") return { approved: true, by: "user" }
    if (typeof answer === "object") return { approved: false, reason: `the user said no: ${answer.other}` }
    if (answer === undefined && !signal.aborted)
      return { approved: false, reason: "dismissed", interrupt: true }
    return { approved: false, reason: "the user said no" }
  }
  const agent = new Agent({
    ai,
    model: ai.model("mock/m1"),
    cwd: "/work/proj",
    systemPrompt: "",
    bus,
    tools,
    interceptors,
    ask,
    approve,
  })
  tools.register(
    defineTool({ name: "wipe", description: "", parameters: {}, execute: async () => textResult("wiped") }),
    "test",
  )
  for (const name of o.approve ?? []) {
    interceptors.add("tool.call.before", (v) =>
      v.name === name ? { action: "ask", reason: "it deletes files" } : { action: "pass" },
    )
  }
  const cols = o.cols ?? 60
  const rows = o.rows ?? 24
  const terminal = new FakeTerminal(cols, rows)
  const screen = new VirtualScreen(cols, rows)
  const write = terminal.write.bind(terminal)
  terminal.write = (d: string) => {
    write(d)
    screen.write(d)
  }
  const exited = runInteractive({
    agent,
    status: host.status,
    ui: host.ui,
    toolRenderers: host.renderers,
    terminal,
    mode: o.mode,
    setup: async () => ({
      capabilities: {
        win32InputMode: false,
        kittyKeyboard: true,
        synchronizedOutput: false,
        shiftEnter: true,
      },
      leftoverInput: "",
    }),
    onReady: () => agent.start("startup"),
    files: fileList([]),
    env: {},
  })
  const live = () => screen.lines.join("\n")
  const all = () => [...screen.scrollback, ...screen.lines].join("\n")
  /** Semantic rows of the open rounded frame; raw geometry is covered by layout-grid.test. */
  const dialog = () => {
    const lines = screen.lines
    // The bottom edge carries the status (model · mode) the composer had.
    const end = lines.findLastIndex((line) => /^╰─.*─╯$/.test(line.trimStart()))
    if (end === -1) return []
    // The top edge of that same frame: a card above the composer is not a dialog.
    const start = lines.findLastIndex((line, i) => i < end && line.trimStart().startsWith("╭"))
    if (start === -1 || !/^╭(?: |─ )/.test(lines[start]!.trimStart())) return []
    const left = lines[start]!.indexOf("╭")
    // The footer is an interior row; normalize only the intact frame and marker gutter.
    expect(lines[end]!.slice(left)).toMatch(/^╰─+(?: m1 · \w+ ─)?╯$/)
    return lines.slice(start, end).map((line, i) => {
      const row = line.slice(left)
      if (lines[start]!.includes("╭─ ")) {
        if (i === 0) return `  ${row.slice(3, -1).replace(/─+$/, "").trimEnd()}`
        const content = row.slice(2, -2).trimEnd()
        return !content || /^\s|^›/.test(content) ? content : `  ${content}`
      }
      if (i === 0) return `  ${row.slice(2, -1).replace(/─+$/, "").trimEnd()}`
      expect(row).toStartWith("│")
      expect(row).toEndWith("│")
      if (row.startsWith("│›")) return `› ${row.slice(2, -1).trimEnd()}`
      const text = row.slice(2, -1).trimEnd()
      return text ? `  ${text}` : ""
    })
  }
  const shows = (s: string) => waitFor(() => all().includes(s), JSON.stringify(s))
  const idle = async () => {
    await waitFor(() => agent.status === "idle", "idle")
    await bus.flush()
    await Bun.sleep(40)
  }
  const toolResult = (name: string) => {
    const m = agent.messages.find((m) => m.role === "toolResult" && m.toolName === name)
    return m?.role === "toolResult" && m.content[0]?.type === "text" ? m.content[0].text : undefined
  }
  await waitFor(() => all().includes("Amira"), "the banner")
  return { agent, host, terminal, screen, live, all, dialog, shows, idle, toolResult, exited }
}

afterEach(() => setColorEnabled(true))

for (const mode of MODES) {
  test(
    `${mode}: the model's questions are asked in one barred block and answered together`,
    async () => {
      const s = await setup([askUser(), { text: "Patching it." }], { mode })
      s.terminal.send("fix the bug\r")
      await waitFor(() => s.dialog().length > 0, "the dialog")
      expect(s.dialog()).toEqual([
        "  Which approach do you prefer?",
        "",
        "  1/2 · Approach",
        "",
        "› 1  Rewrite (Recommended)",
        "       Start over",
        "  2  Patch",
        "       Fix it in place",
        "  3  Other…",
        "",
        "  ←→ question · ↑↓ move · enter next · esc cancel",
      ])
      s.terminal.send("2")
      await waitFor(() => s.dialog()[2] === "  2/2 · Extras", "the second question")
      // Back to the first and forward again: the answer is kept.
      s.terminal.send(LEFT)
      await waitFor(() => s.dialog().includes("› 2  Patch"), "back")
      s.terminal.send("\x1b[C")
      await waitFor(() => s.dialog()[2] === "  2/2 · Extras", "forward")
      s.terminal.send(" ")
      s.terminal.send("3")
      await waitFor(() => s.dialog().includes("› 3  [x] Changelog"), "checked")
      expect(s.dialog()).toContain("  1  [x] Tests")
      s.terminal.send("\r")
      await s.shows("Patching it.")
      await s.idle()
      expect(s.toolResult("ask_user")).toBe(
        [
          "The user answered:",
          "1. Which approach do you prefer?",
          "   → Patch",
          "2. What else should I do?",
          "   → Tests, Changelog",
        ].join("\n"),
      )
      // No echo of the dialog: the tool call's result shows the answers.
      expect(s.all()).not.toContain("  Which approach do you prefer? ›")
      // A card: each question's label and text, its answers under it.
      expect(s.all()).toMatch(/│ Approach {2}Which approach do you prefer\? +│\n│ {3}✓ Patch +│\n/)
      expect(s.all()).toMatch(/│ Extras {4}What else should I do\? +│\n│ {3}✓ Tests {2}✓ Changelog +│\n/)
      expect(s.dialog()).toEqual([])
      s.terminal.send("\x03")
      await s.exited
    },
    SPAWN_TEST_TIMEOUT_MS,
  )

  test(
    `${mode}: full detail commits all offered choices and selected marks, including own words`,
    async () => {
      const s = await setup([askUser(), { text: "Done." }], { mode, cols: 60, rows: 40 })
      s.terminal.send("\x0f")
      s.terminal.send("go\r")
      await waitFor(() => s.dialog().length > 0, "the dialog")
      s.terminal.send("2")
      await waitFor(() => s.dialog()[2] === "  2/2 · Extras", "the second question")
      s.terminal.send(" ")
      s.terminal.send("2")
      s.terminal.send("4")
      await waitFor(() => s.dialog().some((line) => line.includes("Type your answer")), "own words")
      s.terminal.send("Keep it small\r")
      await waitFor(
        () => s.dialog().some((line) => line.includes('[x] Other… "Keep it small"')),
        "saved own words",
      )
      s.terminal.send("\r")
      await s.shows("Done.")
      await s.idle()
      expect(s.all()).toContain("[ ] Rewrite (Recommended)  Start over")
      expect(s.all()).toContain("✓ Patch  Fix it in place")
      expect(s.all()).toContain("✓ Tests")
      expect(s.all()).toContain("✓ Docs")
      expect(s.all()).toContain("[ ] Changelog")
      expect(s.all()).toContain('✓ (own words) "Keep it small"')
      const message = s.agent.messages.find((message) => message.role === "toolResult")
      expect(message?.role === "toolResult" && message.details).toMatchObject({
        questions: QUESTIONS,
        outcome: {
          answers: [{ selected: ["Patch"] }, { selected: ["Tests", "Docs"], other: "Keep it small" }],
        },
      })
      expect(s.dialog()).toEqual([])
      s.terminal.send("\x03")
      await s.exited
    },
    SPAWN_TEST_TIMEOUT_MS,
  )

  test(
    `${mode}: Other takes free text; Esc leaves the field, a second Esc declines`,
    async () => {
      const s = await setup(
        [askUser([QUESTIONS[0]!]), { text: "ok" }, askUser([QUESTIONS[0]!]), { text: "fine" }],
        {
          mode,
        },
      )
      s.terminal.send("go\r")
      await waitFor(() => s.dialog().length > 0, "the dialog")
      s.terminal.send("3")
      await waitFor(() => s.dialog().some((l) => l.includes("Type your answer")), "the text field")
      // Digits and y are text in the field.
      s.terminal.send("both, 2 steps")
      await waitFor(() => s.dialog().includes("› 3  both, 2 steps"), "typed")
      expect(s.dialog().at(-1)).toBe("  enter submit · esc back")
      s.terminal.send("\r")
      await s.shows("ok")
      await s.idle()
      expect(s.toolResult("ask_user")).toBe(
        'The user answered:\n1. Which approach do you prefer?\n   → (own words) "both, 2 steps"',
      )
      expect(s.all()).toMatch(
        new RegExp(
          `^╭─ Asked · 1 answer ─+ ${TIMESTAMP} ─╮\\n│ Approach {2}Which approach do you prefer\\? +│\\n│ {3}✓ "both, 2 steps" +│$`,
          "m",
        ),
      )
      s.terminal.send("again\r")
      await waitFor(() => s.dialog().length > 0, "the second dialog")
      s.terminal.send(`${UP}\r`)
      await waitFor(() => s.dialog().some((l) => l.includes("Type your answer")), "the text field")
      s.terminal.send(ESC)
      await waitFor(() => s.dialog().includes("› 3  Other…"), "the field closed")
      s.terminal.send(ESC)
      await s.shows("fine")
      await s.idle()
      const results = s.agent.messages.filter((m) => m.role === "toolResult")
      expect(JSON.stringify(results.at(-1))).toContain("The user declined to answer.")
      expect(s.all()).not.toContain("  Which approach do you prefer? ›")
      s.terminal.send("\x03")
      await s.exited
    },
    SPAWN_TEST_TIMEOUT_MS,
  )

  test(
    `${mode}: narrow screens put descriptions under their labels, and CJK fits its cells`,
    async () => {
      const cjk: AskQuestion = {
        question: "你想用哪种方法来实现这个功能？",
        options: [
          { label: "重写（推荐）", description: "从头开始写这个模块" },
          { label: "修补", description: "就地修复" },
        ],
      }
      const s = await setup([askUser([QUESTIONS[0]!]), { text: "a" }, askUser([cjk]), { text: "b" }], {
        mode,
        cols: 32,
        rows: 30,
      })
      s.terminal.send("go\r")
      await waitFor(() => s.dialog().length > 0, "the dialog")
      expect(s.dialog()).toEqual([
        "  Which approach do you",
        "",
        "  prefer?",
        "",
        "› 1  Rewrite (Recommended)",
        "       Start over",
        "  2  Patch",
        "       Fix it in place",
        "  3  Other…",
        "",
        "  enter choose · esc cancel",
      ])
      s.terminal.send("1")
      await s.shows("a")
      await s.idle()
      s.terminal.send("again\r")
      await waitFor(() => s.dialog().length > 0, "the CJK dialog")
      expect(s.dialog()).toEqual([
        "  你想用哪种方法来实现这个功",
        "",
        "  能？",
        "",
        "› 1  重写（推荐）",
        "       从头开始写这个模块",
        "  2  修补",
        "       就地修复",
        "  3  Other…",
        "",
        "  enter choose · esc cancel",
      ])
      s.terminal.send("2")
      await s.shows("b")
      await s.idle()
      // Narrow cards cut the question to fit and keep the answer whole; the clock gives way.
      expect(s.all()).toMatch(/^╭─ Asked · 1 answer ─+╮\n│ 你想用哪种方法来实现这个功… *│\n│ {3}✓ 修补 +│$/m)
      expect(s.all()).toMatch(
        /^╭─ Asked · 1 answer ─+╮\n│ Approach {2}Which approach do… *│\n│ {3}✓ Rewrite \(Recommended\) +│$/m,
      )
      s.terminal.send("\x03")
      await s.exited
    },
    SPAWN_TEST_TIMEOUT_MS,
  )

  test(
    `${mode}: an approval is a list in the warning color; "don't ask again" holds, Other says what instead`,
    async () => {
      const s = await setup(
        [
          { toolCalls: [{ name: "wipe", args: {} }] },
          { toolCalls: [{ name: "wipe", args: {} }] },
          { text: "wiped twice" },
        ],
        { mode, approve: ["wipe"] },
      )
      s.terminal.send("clean up\r")
      await waitFor(() => s.dialog().length > 0, "the approval")
      // Built-in askers go unnamed; a blank row sets the message off from the title, as in ask_user.
      expect(s.dialog()).toEqual([
        "  Allow wipe?",
        "",
        "  it deletes files",
        "",
        "  Yes",
        "  Yes, and don't ask again this session",
        "  No",
        "  Other…  reject and tell the model what to do",
        "",
        "  ↑↓ select · n no · esc stop turn",
      ])
      // Nothing is preselected: an Enter typed now does not answer it.
      s.terminal.send("\r")
      await Bun.sleep(30)
      expect(s.host.ui.pending.length).toBe(1)
      s.terminal.send(`${DOWN}${DOWN}`)
      await waitFor(() => s.dialog().includes("› Yes, and don't ask again this session"), "moved")
      // The bar is drawn in the palette warning, the ❯ in the accent.
      expect(s.terminal.output).toContain("\x1b[38;2;226;179;86m╭")
      expect(s.terminal.output).toContain("\x1b[38;2;120;219;226m›")
      s.terminal.send("\r")
      await s.shows("wiped twice")
      await s.idle()
      expect(s.host.ui.pending).toEqual([])
      expect(s.all()).not.toContain("  Allow wipe? ›")
      // Asked once for both calls.
      expect(s.all().split("╭─ Allow wipe? ─").length).toBeLessThanOrEqual(2)
      // Each call says who let it run.
      expect(s.all()).toMatch(
        new RegExp(
          `^${mode === "fullscreen" ? "├─" : "└─"}wipe {2}✓ wiped · allowed by you +${TIMESTAMP}\\n└─wipe {2}✓ wiped · allowed · session rule$`,
          "m",
        ),
      )
      s.terminal.send("\x03")
      await s.exited
    },
    SPAWN_TEST_TIMEOUT_MS,
  )
}

test(
  "Esc on an approval denies the call and stops the turn; meanwhile no spinning activity line duplicates it",
  async () => {
    const s = await setup([{ toolCalls: [{ name: "wipe", args: {} }] }, { text: "tried another way" }], {
      mode: "fullscreen",
      approve: ["wipe"],
    })
    s.terminal.send("clean up\r")
    await waitFor(() => s.dialog().length > 0, "the approval")
    // As with ask_user, the warning-framed dialog is the static waiting state: no spinner,
    // shimmer or clock row duplicates it, and its own footer says what Esc does.
    expect(s.live()).not.toContain("Waiting for you")
    expect(s.live()).not.toMatch(/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] /m)
    s.terminal.send(ESC)
    await s.idle()
    expect(s.host.ui.pending).toEqual([])
    expect(s.all()).toContain("Interrupted")
    // The turn stopped: the model was not asked again.
    expect(s.all()).not.toContain("tried another way")
    s.terminal.send("\x03")
    await s.exited
  },
  SPAWN_TEST_TIMEOUT_MS,
)

test(
  "an approval refused with free text tells the model what to do instead",
  async () => {
    const s = await setup([{ toolCalls: [{ name: "wipe", args: {} }] }, { text: "ok, moving to trash" }], {
      mode: "fullscreen",
      approve: ["wipe"],
    })
    s.terminal.send("clean up\r")
    await waitFor(() => s.dialog().length > 0, "the approval")
    s.terminal.send(`${UP}\r`)
    s.terminal.send("move them to the trash\r")
    await s.shows("ok, moving to trash")
    await s.idle()
    expect(s.toolResult("wipe")).toContain("the user said no: move them to the trash")
    expect(s.all()).toMatch(
      new RegExp(
        `^└─wipe +${TIMESTAMP}\\n {2}⊘ Tool call not approved: the user said no: move them to\\n {2}the trash$`,
        "m",
      ),
    )
    s.terminal.send("\x03")
    await s.exited
  },
  SPAWN_TEST_TIMEOUT_MS,
)

test(
  "with NO_COLOR the bar and › still mark the dialog and its selection",
  async () => {
    setColorEnabled(false)
    for (const mode of MODES) {
      const s = await setup([askUser([QUESTIONS[0]!]), { text: "done" }], { mode })
      s.terminal.send("go\r")
      await waitFor(() => s.dialog().length > 0, "the dialog")
      expect(s.dialog().slice(0, 4)).toEqual([
        "  Which approach do you prefer?",
        "",
        "› 1  Rewrite (Recommended)",
        "       Start over",
      ])
      // No colors at all: foreground colors are SGR 30–39 and 90–97.
      expect(s.terminal.output).not.toMatch(new RegExp(`${String.fromCharCode(27)}\\[(3\\d|9[0-7])m`))
      s.terminal.send(`${DOWN}`)
      await waitFor(() => s.dialog().includes("› 2  Patch"), "moved")
      s.terminal.send("\r")
      await s.shows("done")
      await s.idle()
      s.terminal.send("\x03")
      await s.exited
    }
  },
  SPAWN_TEST_TIMEOUT_MS,
)
