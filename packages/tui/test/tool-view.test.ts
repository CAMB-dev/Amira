// A deliberate oracles: fixed two-cell marker gutter, hanging output and ASCII arms consuming the gap.
import { expect, test } from "bun:test"
import {
  AGENT_STATUS_BADGES,
  outputPreview,
  type ThemeDefinition,
  type ToolDetailLevel,
  type ToolPresenter,
  textResult,
} from "@amira/api"
import { bold, createTheme, defaultTheme, monoTheme, stripAnsi, visibleWidth } from "@amira/tui-kit"
import { builtinPresenters } from "../../../extensions/builtin-tools/src/index.ts"
import { webFetchPresenter, webSearchPresenter } from "../../../extensions/web/src/presenters.ts"
import ascii from "../../cli/themes/ascii.json"
import mono from "../../cli/themes/mono.json"
import type { BlockEnv } from "../src/blocks/base.ts"
import { ExploredBlock, ToolBlock } from "../src/blocks/tool.ts"
import { parseUnifiedDiff, renderToolLines } from "../src/diff-view.ts"
import { glyphs, setGlyphs } from "../src/glyphs.ts"
import {
  explorationOf,
  exploredLines,
  type FinishedCall,
  finishedToolLines,
  relativePaths,
  runningToolLines,
  treeArm,
} from "../src/tool-view.ts"
import { viewMarkers } from "../src/view-lines.ts"

const theme = defaultTheme
const plain = (l: string[]) => l.map(stripAnsi)
const show = (
  presenter: ToolPresenter | undefined,
  call: FinishedCall,
  detail: ToolDetailLevel = "summary",
  width = 60,
) => plain(finishedToolLines(theme, presenter, call, detail, width))

const numbered = (n: number) => Array.from({ length: n }, (_, i) => `out ${i + 1}`).join("\n")

test("a background qualifier is muted after the command; a job id is styled as a target", () => {
  const bash = builtinPresenters.bash
  const head = finishedToolLines(
    theme,
    bash,
    { name: "bash", args: { command: "bun run dev", background: true }, result: textResult("ok") },
    "summary",
    80,
  )[0]!
  expect(head).toContain(`${theme.command("bun run dev")}${theme.muted(" · background")}`)
  const job = finishedToolLines(
    theme,
    builtinPresenters.job_output,
    { name: "job_output", args: { job_id: "job1", wait_for: "GET" }, result: textResult("ok") },
    "summary",
    80,
  )[0]!
  expect(stripAnsi(job)).toContain("Checked job1 · wait for /GET/")
  expect(job).toContain(`${theme.path("job1")}${theme.muted(" · wait for /GET/")}`)
})

test("a presenter's outcome replaces the success mark of a call that did not fail", () => {
  const call: FinishedCall = { name: "ask", args: {}, result: textResult("declined") }
  const mark = (outcome?: "done" | "interrupted" | "failed") =>
    finishedToolLines(theme, { outcome: () => outcome }, call, "summary", 60)[0]!
  expect(mark()).toContain(`${theme.success(glyphs.toolDone)}${theme.muted(" declined")}`)
  expect(mark("interrupted")).toContain(theme.muted(`${glyphs.toolInterrupted} declined`))
  expect(mark("failed")).toContain(theme.error(`${glyphs.toolFailed} declined`))
  // A call that failed stays failed, whatever its presenter says.
  const failed = { ...call, result: textResult("boom", true) }
  expect(stripAnsi(finishedToolLines(theme, { outcome: () => "done" }, failed, "summary", 60)[0]!)).toContain(
    `${glyphs.toolFailed} boom`,
  )
})

test("a working outcome badges the row as working, points to /tasks and keeps its block live", () => {
  let state: "working" | "done" = "working"
  const presenter: ToolPresenter = { result: () => "started job1", outcome: () => state }
  const call: FinishedCall = { name: "bash", args: { command: "bun run dev" }, result: textResult("ok") }
  const head = finishedToolLines(theme, presenter, call, "summary", 80)[0]!
  // The working badge's spinner frame and the result share the badge's colour.
  const working = theme[AGENT_STATUS_BADGES.working.role]
  const frame = stripAnsi(head).match(/ {2}(\S) started job1/)?.[1]
  expect(frame).toBeDefined()
  expect(head).toContain(working(`${frame} started job1`))
  expect(head).toContain(theme.muted(" · /tasks"))
  expect(stripAnsi(head)).not.toContain(glyphs.toolDone)
  const block = new ToolBlock("call", "bash", { command: "bun run dev" }, "session")
  block.end = { result: textResult("ok") }
  const env = {
    theme,
    width: 80,
    now: 0,
    spinner: "*",
    detail: "summary",
    hyperlinks: false,
    presenters: new Map([["bash", presenter]]),
    nodes: new Map(),
  } as unknown as BlockEnv
  block.lines(env)
  expect(block.live).toBe(true)
  state = "done"
  expect(stripAnsi(block.lines(env)[0]!)).toContain(`${glyphs.toolDone} started job1`)
  expect(block.live).toBe(false)
})

test("built-in heads use bold text verbs while targets keep their semantic tokens", () => {
  for (const [name, args, past, running, target, style] of [
    ["read", { path: "a.ts" }, "Read", "Reading", "a.ts", theme.path],
    ["edit", { path: "a.ts" }, "Edited", "Editing", "a.ts", theme.path],
    ["write", { path: "a.ts" }, "Wrote", "Writing", "a.ts", theme.path],
    ["bash", { command: "bun test" }, "Ran", "Running", "bun test", theme.command],
    ["grep", { pattern: "TODO" }, "Searched", "Searching", "/TODO/", theme.text],
    ["glob", { pattern: "*.ts" }, "Found", "Finding", "*.ts", theme.text],
  ] as const) {
    const presenter = builtinPresenters[name]
    const call = { name, args, result: textResult("ok") }
    for (const detail of ["collapsed", "summary", "full"] as const) {
      const head = finishedToolLines(theme, presenter, call, detail, 100)[0]!
      expect(head).toContain(bold(theme.text(past)))
      expect(head).toContain(style(target))
      expect(stripAnsi(head)).toStartWith(`├─${past} ${target}`)
    }
    const live = runningToolLines(theme, presenter, { name, args, startedAt: 0 }, 0, "⠋", 100)[0]!
    expect(live).toContain(bold(theme.text(running)))
    expect(live).toContain(style(target))
    expect(stripAnsi(live)).toStartWith(`⠋ ${running} ${target}`)
    const failed = finishedToolLines(
      theme,
      presenter,
      { ...call, result: textResult("bad", true) },
      "summary",
      100,
    )[0]!
    expect(failed).toContain(bold(theme.text(past)))
    expect(failed).toContain(theme.error("✗ bad"))
  }
})

test("bundled web heads use search and fetch verbs while preserving queries and URLs", () => {
  for (const [name, presenter, args, past, running, target] of [
    ["web_search", webSearchPresenter, { query: "bun releases" }, "Searched", "Searching", '"bun releases"'],
    ["web_fetch", webFetchPresenter, { url: "https://x.dev" }, "Fetched", "Fetching", "https://x.dev"],
  ] as const) {
    const call = { name, args, result: textResult("ok") }
    for (const detail of ["collapsed", "summary", "full"] as const) {
      const head = finishedToolLines(theme, presenter, call, detail, 100)[0]!
      expect(head).toContain(bold(theme.text(past)))
      expect(stripAnsi(head)).toStartWith(`├─${past} ${target}`)
    }
    const live = runningToolLines(theme, presenter, { name, args, startedAt: 0 }, 0, "⠋", 100)[0]!
    expect(live).toContain(bold(theme.text(running)))
    expect(stripAnsi(live)).toStartWith(`⠋ ${running} ${target}`)
  }
})

test("successful diff results use a slash without a redundant mark; failures and commands keep marks", () => {
  const call = { name: "edit", args: { path: "a.ts" }, result: textResult("changed") }
  for (const result of ["+12 -3", "+12 / -3", "✓ +12 -3"]) {
    const presenter: ToolPresenter = { verbs: { past: "Edited", running: "Editing" }, result: () => result }
    for (const detail of ["collapsed", "summary"] as const) {
      expect(show(presenter, call, detail, 100)).toEqual(["├─Edited a.ts  +12 / -3"])
      expect(show(presenter, call, detail, 24)).toEqual(["├─Edited a.ts  +12 / -3"])
    }
    expect(show(presenter, call, "full", 100)).toEqual(["├─Edited a.ts", "│ +12 / -3"])
    expect(show(presenter, { ...call, result: textResult("bad", true) }, "collapsed", 100)).toEqual([
      `├─Edited a.ts  ✗ ${result}`,
    ])
  }
  expect(show({ result: () => "+12 -3 · 2 replacements" }, call)).toEqual([
    "├─edit a.ts  +12 / -3 · 2 replacements",
  ])
  expect(show({ result: () => "2 files · +12 -3" }, call)).toEqual(["├─edit a.ts  2 files · +12 / -3"])
  const command = { name: "bash", args: { command: "git diff --stat" }, result: textResult("ok") }
  expect(show({ result: () => "412 pass" }, command)).toEqual(["├─bash git diff --stat  ✓ 412 pass"])
  expect(show({ result: () => "+12 -3" }, command)).toEqual(["├─bash git diff --stat  ✓ +12 / -3"])
})

test("extension and MCP presenters without verbs keep the existing name fallback", () => {
  const presenter: ToolPresenter = { summary: () => "target", result: () => "ok" }
  for (const [name, label] of [
    ["extension_tool", "extension_tool"],
    ["mcp__server__tool", "server · tool"],
  ]) {
    const call = { name: name!, args: {}, result: textResult("ok") }
    expect(show(presenter, call)).toEqual([`${treeArm()}${label} target  ✓ ok`])
    const running = plain(runningToolLines(theme, presenter, { ...call, startedAt: 0 }, 0, "⠋", 100))[0]!
    expect(running).toStartWith(`⠋ ${label} target`)
  }
})

test("compact completions append the whole marked result with two spaces, only when it fits", () => {
  const call = {
    name: "bash",
    args: { command: "bun test" },
    result: textResult("412 pass"),
    durationMs: 3100,
  }
  const compact = "├─bash bun test  ✓ 412 pass · 3.1s"
  for (const detail of ["summary", "collapsed"] as const) {
    expect(show(undefined, call, detail, visibleWidth(compact))).toEqual([compact])
    expect(show(undefined, call, detail, 80)).toEqual([compact])
    expect(show(undefined, call, detail, visibleWidth(compact) - 1)).toEqual([
      "├─bash bun test",
      "│ ✓ 412 pass · 3.1s",
    ])
  }
  expect(show(undefined, call, "full", 80)).toEqual(["├─bash bun test", "│ ✓ 412 pass · 3.1s"])
})

test("multiline and wrapping results retain continuation rows rather than flattening or clipping", () => {
  const call = { name: "t", args: {}, result: textResult("ok") }
  expect(show({ result: () => "first\n\nlast" }, call, "summary", 80)).toEqual([
    "├─t",
    "│ ✓ first",
    "│ ",
    "│ last",
  ])
  expect(show(undefined, { ...call, result: textResult("blocked\nwhy", true), rejected: "blocked" })).toEqual(
    ["├─t", "│ ⊘ blocked", "│ why"],
  )
  expect(show({ result: () => "abcdefghijklmno" }, call, "summary", 12)).toEqual([
    "├─t",
    "│ ✓",
    "│ abcdefghij",
    "│ klmno",
  ])
  expect(show({ result: () => "done", body: () => [{ kind: "code", text: "one\ntwo" }] }, call)).toEqual([
    "├─t  ✓ done",
    "│   one",
    "│   two",
  ])
})

test("outcomes remain explicit in NO_COLOR, 16-color and monochrome themes, including ASCII", () => {
  const before = { ...glyphs }
  const themes = [
    createTheme({ env: { NO_COLOR: "1" } }),
    createTheme({ colorDepth: "16", env: {} }),
    createTheme({ definition: mono as ThemeDefinition, colorDepth: "truecolor", env: {} }),
    monoTheme,
  ]
  try {
    for (const overrides of [{}, ascii.glyphs]) {
      setGlyphs(overrides)
      for (const theme of themes) {
        const render = (call: FinishedCall) => plain(finishedToolLines(theme, undefined, call, "summary", 80))
        const call = { name: "t", args: {}, result: textResult("ok") }
        expect(render(call)).toEqual([`${treeArm()}t  ${glyphs.toolDone} ok`])
        expect(render({ ...call, result: textResult("bad", true) })).toEqual([
          `${treeArm()}t  ${glyphs.toolFailed} bad`,
        ])
        expect(render({ ...call, rejected: "aborted" })).toEqual([
          `${treeArm()}t  ${glyphs.toolInterrupted} interrupted`,
        ])
        expect(render({ ...call, rejected: "blocked" })).toEqual([`${treeArm()}t  ${glyphs.toolBlocked} ok`])
        for (const [rejected, mark] of [
          ["unknownTool", glyphs.toolUnknown],
          ["invalidArgs", glyphs.toolInvalid],
        ] as const) {
          expect(mark).not.toBe(glyphs.toolFailed)
          expect(render({ ...call, rejected })).toEqual([`${treeArm()}t  ${mark} ok`])
        }
        expect(render({ ...call, result: textResult("partial", true), interrupted: true })).toEqual([
          `${treeArm()}t  ${glyphs.toolInterrupted} interrupted`,
          `${glyphs.treePipe}   partial`,
        ])
      }
    }
  } finally {
    setGlyphs(before)
  }
})

test("a presenter that already starts with the current outcome mark does not get a duplicate", () => {
  const before = { ...glyphs }
  try {
    for (const overrides of [{}, ascii.glyphs]) {
      setGlyphs(overrides)
      for (const isError of [false, true]) {
        const mark = isError ? glyphs.toolFailed : glyphs.toolDone
        const call = { name: "t", args: {}, result: textResult("ok", isError) }
        expect(show({ result: () => `${mark} done` }, call)).toEqual([`${treeArm()}t  ${mark} done`])
      }
      const call = {
        name: "t",
        args: {},
        result: textResult(`${glyphs.toolInterrupted} interrupted`, true),
        interrupted: true,
      }
      expect(show({ result: () => `${glyphs.toolInterrupted} interrupted` }, call)).toEqual([
        `${treeArm()}t  ${glyphs.toolInterrupted} interrupted`,
      ])
    }
  } finally {
    setGlyphs(before)
  }
})

test("sub-agent insertion after the head preserves compact results and every expanded output row", () => {
  const block = new ToolBlock("call", "t", {}, "session")
  block.end = { result: textResult("done") }
  const env: BlockEnv = {
    theme: monoTheme,
    width: 80,
    now: 0,
    spinner: "*",
    detail: "summary",
    hyperlinks: false,
    presenters: undefined,
    nodes: new Map([
      [
        "child",
        {
          id: "child",
          parent: "session",
          toolCallId: "call",
          title: "child",
          role: "agent",
          depth: 1,
          startedAt: 0,
          tokens: 0,
          end: { status: "done", durationMs: 1000, tokens: 0 },
        },
      ],
    ]),
  }
  const compact = plain(block.lines(env))
  expect(compact[0]).toBe("├─t  ✓ done")
  expect(compact[1]).toContain("child")
  expect(compact).toHaveLength(2)
  block.end = { result: textResult("one\ntwo\nthree") }
  const expanded = plain(block.lines({ ...env, detail: "full" }))
  expect(expanded[0]).toBe("├─t")
  expect(expanded[1]).toContain("child")
  expect(expanded.slice(2)).toEqual(["│ ✓ one (+2 lines)", "│   two", "│   three"])
  const inline = plain(finishedToolLines(monoTheme, undefined, block.finished(), "full", 80))
  inline.splice(1, 0, "│ child")
  expect(inline).toEqual(["├─t", "│ child", "│ ✓ one (+2 lines)", "│   two", "│   three"])
})

test("a tool without a presenter: its main argument, the first result line and how many more", () => {
  expect(
    show(undefined, {
      name: "mcp_x",
      args: { query: "q", limit: 3 },
      result: textResult("a\nb\nc"),
      durationMs: 1500,
    }),
  ).toEqual(["├─mcp_x q · limit=3  ✓ a (+2 lines) · 1.5s"])
})

test("a large output saved as an artifact: its preview's own lines show as short notes", () => {
  const text = numbered(3000)
  const preview = outputPreview({
    text,
    artifact: {
      id: "a_0123456789",
      path: "/s/x.assets/outputs/a_0123456789.txt",
      tool: "mcp_x",
      sessionId: "s",
      chars: text.length,
      lines: 3000,
      bytes: text.length,
      complete: true,
      createdAt: "",
    },
    previewChars: 1200,
  })
  const saved = `… output saved as a_0123456789 · 3,000 lines · ${text.length.toLocaleString("en-US")} chars`
  const call = { name: "mcp_x", args: {}, result: textResult(preview) }
  const lines = show(undefined, call, "full", 80)
  expect(lines[1]).toBe("│ ✓ 3,000 lines · saved as a_0123456789")
  // The header is the result line's to say; the body starts with the output.
  expect(lines[2]).toBe("│   out 1")
  expect(lines.some((l) => /^│ {3}… [\d,]+ lines omitted \(\d+–\d+\)$/.test(l))).toBe(true)
  expect(lines.at(-1)).toBe("│   out 3000")
  // A shell command's preview under its result, in full and in the summary view.
  const shell = {
    name: "bash",
    args: { command: "make" },
    result: { ...textResult(`${preview}\n\nExit code: 0`), details: { exitCode: 0, outputLines: 3000 } },
  }
  const full = show(builtinPresenters.bash, shell, "full", 80)
  expect(full[1]).toStartWith("│ ✓ 3000 lines")
  expect(full[2]).toBe(`│   ${saved}`)
  expect(full.join("\n")).not.toContain("[Output saved")
  expect(show(builtinPresenters.bash, shell).at(-1)).toBe("│   out 3000")
})

test("a failure shows its output under the result, its start and end when it is long", () => {
  const call = { name: "mcp_x", args: {}, result: textResult(`boom\n${numbered(20)}`, true) }
  const lines = show(undefined, call)
  expect(lines.slice(0, 1)).toEqual(["├─mcp_x  ✗ boom (+20 lines)"])
  expect(lines.slice(1)).toEqual([
    "│   out 1",
    "│   out 2",
    "│   out 3",
    "│   out 4",
    "│   … 13 more lines",
    "│   out 18",
    "│   out 19",
    "│   out 20",
  ])
  // collapsed keeps the result line alone; full shows everything.
  expect(show(undefined, call, "collapsed")).toHaveLength(1)
  expect(show(undefined, call, "full")).toHaveLength(22)
})

test("ASCII views mark omitted tool-body lines with three periods, as transcripts do", () => {
  const before = { ...glyphs }
  const body = Array.from({ length: 25 }, (_, i) => ({
    kind: "text" as const,
    text: `line ${i + 1} ${"x".repeat(50)}`,
  }))
  const presenter: ToolPresenter = { body: () => body }
  const call: FinishedCall = { name: "long", args: {}, result: textResult("ok") }
  try {
    setGlyphs(ascii.glyphs)
    const view = finishedToolLines(theme, presenter, call, "summary", 40, { markers: viewMarkers() })
    expect(view.join("\n")).not.toMatch(/[^\p{ASCII}]/u)
    const plainView = view.map(stripAnsi)
    expect(plainView).toContain("|   ... 6 more lines")
    expect(plainView.every((row) => visibleWidth(row) <= 40)).toBe(true)
    // A body row cut to the width is exactly 40 cells and ends with three periods.
    expect(visibleWidth(view[1]!)).toBe(40)
    expect(plainView[1]).toEndWith("...")
    // Transcripts mark omitted text the same way: a lone period would read as punctuation.
    expect(finishedToolLines(theme, presenter, call, "summary", 40).map(stripAnsi)).toContain(
      "|   ... 6 more lines",
    )

    // In Unicode the view marker is the theme marker, so view and transcript rows are identical.
    setGlyphs()
    const unicodeView = finishedToolLines(theme, presenter, call, "summary", 40, {
      markers: viewMarkers(),
    })
    expect(unicodeView).toEqual(finishedToolLines(theme, presenter, call, "summary", 40))
    expect(unicodeView.map(stripAnsi)).toContain("│   … 6 more lines")
  } finally {
    setGlyphs(before)
  }
})

test("calls that did not run to completion are muted with their own marker, never the red cross", () => {
  const aborted = show(undefined, {
    name: "bash",
    args: { command: "sleep 9" },
    result: textResult("Aborted by the user before this tool finished.", true),
    rejected: "aborted",
  })
  expect(aborted).toEqual(["├─bash sleep 9  ⊘ interrupted"])
  const blocked = show(undefined, {
    name: "edit",
    args: { path: "a" },
    result: textResult("Tool call blocked: read-only mode", true),
    rejected: "blocked",
  })
  expect(blocked).toEqual(["├─edit a  ⊘ Tool call blocked: read-only mode"])
  // A tool that failed because the user interrupted the turn reads as interrupted too.
  const cut = show(undefined, {
    name: "bash",
    args: { command: "x" },
    result: textResult("Command was aborted.", true),
    interrupted: true,
  })
  expect(cut).toEqual(["├─bash x  ⊘ interrupted", "│   Command was aborted."])
  // Nothing of it is red.
  const colored = finishedToolLines(
    theme,
    undefined,
    { name: "bash", args: {}, result: textResult("x", true), rejected: "unknownTool" },
    "summary",
    60,
  ).join("\n")
  expect(colored).not.toContain("\x1b[31m")
})

test("a call rejected at its approval prompt reads as interrupted or blocked, with the command named", () => {
  // What the live view makes of the tool.execute.end of a question dismissed (aborted) or
  // answered no (blocked): the saved result's text is the same, the rejection says which.
  const dismissed = show(builtinPresenters.bash, {
    name: "bash",
    args: { command: "npm publish" },
    result: textResult("Aborted by the user before this tool ran.", true),
    rejected: "aborted",
  })
  expect(dismissed).toEqual(["├─bash npm publish  ⊘ interrupted"])
  const saidNo = show(builtinPresenters.bash, {
    name: "bash",
    args: { command: "npm publish" },
    result: textResult("Tool call not approved: the user said no.", true),
    rejected: "blocked",
  })
  expect(saidNo).toEqual(["├─bash npm publish", "│ ⊘ Tool call not approved: the user said no."])
  // Without the rejection (a session stored before it was kept) the same text is a failure.
  const before = show(builtinPresenters.bash, {
    name: "bash",
    args: { command: "npm publish" },
    result: textResult("Aborted by the user before this tool ran.", true),
  })
  expect(before[0]).toBe("├─Ran npm publish")
})

test("an edit shows +added −removed and a compact numbered diff, cut after 20 lines", () => {
  const hunk = (start: number, n: number) => ({
    oldStart: start,
    oldLines: n,
    newStart: start,
    newLines: n,
    lines: Array.from({ length: n }, (_, i) => `${i % 2 ? "+" : "-"}line ${start + i}`),
  })
  const small = show(builtinPresenters.edit, {
    name: "edit",
    args: { path: "src/a.ts", old_string: "x", new_string: "y" },
    result: {
      content: [{ type: "text", text: "Edited src/a.ts: replaced 1 occurrence" }],
      details: { path: "/p/src/a.ts", replacements: 1, added: 1, removed: 1, hunks: [hunk(9, 2)] },
    },
  })
  expect(small).toEqual(["├─Edited src/a.ts  +1 / -1", "│ 9 - line 9", "│ 9 + line 10"])
  const big = show(builtinPresenters.edit, {
    name: "edit",
    args: { path: "a.ts", old_string: "x", new_string: "y" },
    result: {
      content: [{ type: "text", text: "Edited" }],
      details: { path: "a.ts", replacements: 1, added: 15, removed: 15, hunks: [hunk(1, 30)] },
    },
  })
  expect(big).toHaveLength(1 + 20)
  // The note lines up with the text, past the gutter.
  expect(big.at(-1)).toBe("│      … 11 more lines")
})

test("a presenter that throws falls back to the generic presentation", () => {
  const broken: ToolPresenter = {
    summary: () => {
      throw new Error("bad")
    },
    result: () => {
      throw new Error("bad")
    },
  }
  expect(show(broken, { name: "t", args: { path: "p" }, result: textResult("ok") })).toEqual(["├─t p  ✓ ok"])
})

test("finished and running lines fit the width, the running spinner replaces the tree and keeps time on the right", () => {
  const long = { command: "x".repeat(300) }
  const done = finishedToolLines(
    theme,
    undefined,
    { name: "bash", args: long, result: textResult("y".repeat(300)) },
    "summary",
    40,
  )
  expect(done.every((l) => visibleWidth(l) <= 40)).toBe(true)
  const running = plain(
    runningToolLines(
      theme,
      undefined,
      { name: "bash", args: { command: "bun test" }, startedAt: 0, partial: textResult("a\n\nb\nc\nd\n") },
      12_400,
      "⠋",
      40,
    ),
  )
  expect(running).toEqual([`⠋ bash bun test${" ".repeat(22)}12s`, "│   b", "│   c", "│   d"])
  const narrow = runningToolLines(theme, undefined, { name: "bash", args: long, startedAt: 0 }, 0, "⠋", 30)
  expect(narrow.every((l) => visibleWidth(l) <= 30)).toBe(true)
})

test("long running commands reserve two cells before elapsed time; long finished results keep their rail", () => {
  const command = `printf '%s' ${"very-long-argument/".repeat(12)} | head -5)`
  const call = { name: "bash", args: { command }, startedAt: 0 }
  for (const width of [24, 40, 80, 100]) {
    for (const now of [9000, 99_000, 600_000]) {
      const head = stripAnsi(runningToolLines(theme, builtinPresenters.bash, call, now, "⠋", width)[0]!)
      expect(visibleWidth(head)).toBe(width)
      expect(head).toMatch(/\S {2,}\d+(?:m \d+)?s$/)
      if (width === 80) expect(head).toContain("head -5)")
    }
    const finished = show(
      builtinPresenters.bash,
      {
        ...call,
        result: { ...textResult(numbered(22)), details: { exitCode: 0, outputLines: 22 } },
        durationMs: 17_600,
      },
      "collapsed",
      width,
    )
    expect(finished).toHaveLength(2)
    expect(finished[1]).toBe("│ ✓ 22 lines · 17.6s")
    expect(finished.every((row) => visibleWidth(row) <= width)).toBe(true)
  }
})

test("a failed built-in call shows why under its result, whatever its presenter shows", () => {
  const lines = show(builtinPresenters.read, {
    name: "read",
    args: { path: "gone.ts" },
    result: textResult("File not found: gone.ts\nDid you mean done.ts?", true),
  })
  expect(lines).toEqual(["├─Read gone.ts  ✗ File not found: gone.ts (+1 line)", "│   Did you mean done.ts?"])
})

test("a long path in the head is cut in its middle, keeping the file name; the working directory goes", () => {
  const deep = `${process.cwd()}/packages/some/very/deep/folder/structure/that/goes/on/file-name.ts`
  const [head] = show(
    builtinPresenters.read,
    { name: "read", args: { path: deep }, result: textResult("") },
    "summary",
    50,
  )
  expect(head).toStartWith("├─Read packages/")
  expect(head).toEndWith("/file-name.ts")
  expect(head).toContain("…")
  expect(visibleWidth(head!)).toBeLessThanOrEqual(50)
})

test("only a path that starts with the working directory is made relative", () => {
  const cwd = ["/home/me/", "/home/me\\"]
  expect(relativePaths("/home/me/src/a.ts", cwd, false)).toBe("src/a.ts")
  expect(relativePaths('grep "x" /home/me/src', cwd, false)).toBe('grep "x" src')
  // Inside another path, the same letters are not the working directory.
  expect(relativePaths("/mnt/home/me/src/a.ts", cwd, false)).toBe("/mnt/home/me/src/a.ts")
  // Windows paths ignore case.
  expect(relativePaths("d:\\Dev\\app\\src\\a.ts", ["D:\\dev\\app\\"], true)).toBe("src\\a.ts")
})

test("progress output rewritten with carriage returns shows as the terminal left it, tabs at their stops", () => {
  const running = plain(
    runningToolLines(
      theme,
      undefined,
      { name: "bash", args: {}, startedAt: 0, partial: textResult("0%\r10%\r45%\r99%\r\na\tb\nabc\b\bx") },
      0,
      "⠋",
      40,
    ),
  )
  expect(running.slice(1)).toEqual(["│   99%", "│   a   b", "│   ax"])
})

test("on a narrow screen the result and time wrap under the head without exceeding the width", () => {
  const lines = finishedToolLines(
    theme,
    undefined,
    { name: "t", args: {}, result: textResult("some result text"), durationMs: 12_000 },
    "summary",
    14,
  )
  expect(lines.every((l) => visibleWidth(l) <= 14)).toBe(true)
  expect(plain(lines)).toEqual(["├─t", "│ ✓ some", "│ result text", "│ · 12.0s"])
})

test("an MCP tool's head names its server, muted, and a JSON answer is summed up", () => {
  const lines = finishedToolLines(
    theme,
    undefined,
    { name: "mcp__github__search_issues", args: { query: "bug" }, result: textResult('[{"a":1},{"a":2}]') },
    "summary",
    60,
  )
  expect(plain(lines)).toEqual(["├─github · search_issues bug  ✓ 2 items"])
  expect(lines[0]).toContain(theme.muted("github ·"))
  const wrapped = show(undefined, {
    name: "mcp__x__list",
    args: {},
    result: textResult('{"issues":[1,2,3],"total":3}'),
  })
  expect(wrapped).toEqual(["├─x · list  ✓ 3 items (issues)"])
})

test("a call that never ran appends its marked rejection without a trailing blank", () => {
  const [head] = show(undefined, {
    name: "nope",
    args: {},
    result: textResult("Unknown tool", true),
    rejected: "unknownTool",
  })
  expect(head).toBe("├─nope  ⊘ Unknown tool")
})

test("successful exploring calls read as one row: what was done, in order, each call counted", () => {
  const calls = [
    { name: "read", args: { path: "a.ts" } },
    { name: "read", args: { path: "b.ts" } },
    { name: "grep", args: { pattern: "foo" } },
    { name: "read", args: { path: "a.ts" } },
  ].map((c) => ({ call: { ...c, result: textResult("x") }, presenter: builtinPresenters[c.name] }))
  expect(plain(exploredLines(theme, calls, false, "summary", 80))).toEqual([
    "├─Read 3 files · Searched 1 pattern  ▸",
  ])
  // Unfolded, each call takes its original place without an extra summary row.
  const open = plain(exploredLines(theme, calls, true, "summary", 80))
  expect(open[0]).toBe("├─Read a.ts")
  expect(open).toHaveLength(4 * 2)
  // A failed one is no exploring: it keeps its own lines.
  const failed = { name: "read", args: { path: "c.ts" }, result: textResult("gone", true) }
  expect(explorationOf(builtinPresenters.read, failed)).toBeUndefined()
})

test("diff lines: a unified diff keeps its signs, numbered from its hunk headers", () => {
  const unified = plain(
    renderToolLines(
      parseUnifiedDiff("--- a/f\n+++ b/f\n@@ -1 +1 @@\n-old\n+new\n ctx\n@@ -40,2 +40,2 @@\n x\n-y\n"),
      theme,
      40,
    ),
  )
  // The first hunk's header gives way to the numbers, a later one to "⋯".
  expect(unified).toEqual([
    "--- a/f",
    "+++ b/f",
    " 1 - old",
    " 1 + new",
    " 2   ctx",
    " ⋯",
    "40   x",
    "41 - y",
  ])
  const gutter = plain(
    renderToolLines(
      [
        { kind: "diff-context", text: "a", lineNo: 9 },
        { kind: "diff-add", text: "b", lineNo: 10 },
        { kind: "diff-hunk", text: "⋯" },
      ],
      theme,
      40,
      "  ",
    ),
  )
  expect(gutter).toEqual(["   9   a", "  10 + b", "   ⋯"])
})

test("a failure whose one line of output is its result line says it once", () => {
  const text = "Aborted by the user before this tool ran."
  const call: FinishedCall = {
    name: "bash",
    args: { command: "make clean" },
    result: { content: [{ type: "text", text }], isError: true },
  }
  const lines = show(builtinPresenters.bash, call)
  expect(lines.filter((l) => l.includes(text))).toHaveLength(1)
  expect(lines).toEqual(["├─Ran make clean", "│ ✗ Aborted by the user before this tool ran."])
})

test("views can change the last tool flag without leaving cached tree rows stale", () => {
  const call = new ToolBlock("call", "read", { path: "a.ts" }, "session")
  for (const block of [call, new ExploredBlock([call])]) {
    expect(block.last).toBe(false)
    const version = block.version
    block.last = true
    expect(block.version).toBe(version + 1)
    block.last = true
    expect(block.version).toBe(version + 1)
    block.last = false
    expect(block.version).toBe(version + 2)
  }
})

test("tool trees close their last sibling and continue beside wrapped diffs in Unicode and ASCII", () => {
  const before = { ...glyphs }
  const presenter: ToolPresenter = {
    summary: () => "src/界.ts",
    result: () => "updated",
    body: () => [{ kind: "diff-add", text: "界".repeat(40), lineNo: 12 }],
  }
  const call = { name: "edit", args: { path: "src/界.ts" }, result: textResult("ok") }
  try {
    for (const [branch, last, pipe] of [
      ["├", "└", "│"],
      ["|-", "`-", "|"],
    ] as const) {
      setGlyphs({ treeBranch: branch, treeLast: last, treePipe: pipe })
      for (const width of [1, 3, 8, 24, 60]) {
        for (const isLast of [false, true]) {
          const rows = finishedToolLines(theme, presenter, call, "full", width, { last: isLast })
          expect(rows.every((row) => visibleWidth(row) <= width)).toBe(true)
          if (width < 24) continue
          const shown = plain(rows)
          expect(shown[0]).toBe(`${treeArm(isLast)}edit src/界.ts`)
          const prefix = branch === "├" ? (isLast ? "  " : "│ ") : isLast ? "  " : "| "
          expect(shown[1]).toBe(`${prefix}✓ updated`)
          expect(shown.slice(2).every((row) => row.startsWith(prefix))).toBe(true)
          expect(shown.length).toBeGreaterThan(3)
        }
      }
      const running = plain(
        runningToolLines(
          theme,
          undefined,
          {
            name: "bash",
            args: { command: "make" },
            startedAt: 0,
            partial: textResult("output"),
          },
          1000,
          "*",
          24,
          { last: true },
        ),
      )
      expect(running[0]).toStartWith("* bash make")
      expect(running[1]).toBe(`${pipe}   output`)
    }
  } finally {
    setGlyphs(before)
  }
})

test("a finished shell command shows as many lines by default as while it ran", async () => {
  const { OUTPUT_LINES, RUNNING_LINES } = await import("../src/tool-view.ts")
  expect(OUTPUT_LINES).toBe(RUNNING_LINES)
})

test("tool output is muted and indented two cells past the label, in summary, full and live rows", () => {
  const shell = {
    name: "bash",
    args: { command: "bun test" },
    result: {
      ...textResult("✓ greets a visitor\n1 pass\n\nExit code: 0"),
      details: { exitCode: 0, timedOut: false, aborted: false, outputLines: 2 },
    },
  }
  const summary = finishedToolLines(theme, builtinPresenters.bash, shell, "summary", 80)
  expect(plain(summary)).toEqual(["├─Ran bun test  ✓ 2 lines", "│   ✓ greets a visitor", "│   1 pass"])
  expect(summary[2]).toContain(theme.muted("1 pass"))
  // The last call of a step closes its rail; the output keeps its column.
  expect(
    plain(finishedToolLines(theme, builtinPresenters.bash, shell, "summary", 80, { last: true })),
  ).toEqual(["└─Ran bun test  ✓ 2 lines", "    ✓ greets a visitor", "    1 pass"])
  // ctrl+o: the result takes its own row under the label, the output stays further in.
  const full = finishedToolLines(theme, builtinPresenters.bash, shell, "full", 80)
  expect(plain(full)).toEqual(["├─Ran bun test", "│ ✓ 2 lines", "│   ✓ greets a visitor", "│   1 pass"])
  expect(full[3]).toContain(theme.muted("1 pass"))
  // Live output starts where it stays.
  const live = runningToolLines(
    theme,
    undefined,
    { name: "bash", args: { command: "bun test" }, startedAt: 0, partial: textResult("1 pass") },
    0,
    "⠋",
    40,
  )
  expect(plain(live)[1]).toBe("│   1 pass")
  // File content keeps its line numbers, behind the same gutter.
  const read: ToolPresenter = {
    verbs: { past: "Read", running: "Reading" },
    result: () => "2 lines",
    body: () => [
      { kind: "code", text: "export const a = 1", lineNo: 9 },
      { kind: "code", text: "export const b = 2", lineNo: 10 },
    ],
  }
  const readCall = { name: "read", args: { path: "a.ts" }, result: textResult("x") }
  const content = finishedToolLines(theme, read, readCall, "full", 80)
  expect(plain(content).slice(2)).toEqual(["│    9 export const a = 1", "│   10 export const b = 2"])
  expect(content[2]).toContain(theme.muted("export const a = 1"))
  // A diff is not output: it stays under the label with its own colors.
  const edit: ToolPresenter = {
    verbs: { past: "Edited", running: "Editing" },
    result: () => "+1 -0",
    body: () => [{ kind: "diff-add", text: "x", lineNo: 3 }],
  }
  const editCall = { name: "edit", args: { path: "a.ts" }, result: textResult("x") }
  expect(plain(finishedToolLines(theme, edit, editCall, "summary", 80))[1]).toBe("│ 3 + x")
})

test("only the success mark is green; diff counts keep their colors and the rest recedes", () => {
  const call = { name: "t", args: {}, result: textResult("ok") }
  const head = finishedToolLines(theme, { result: () => "5 lines" }, call, "summary", 80)[0]!
  expect(head).toContain(`${theme.success(glyphs.toolDone)}${theme.muted(" 5 lines")}`)
  expect(head).not.toContain(theme.success(`${glyphs.toolDone} 5 lines`))
  const edited = { ...call, args: { path: "a.ts" } }
  const edit = finishedToolLines(theme, { result: () => "+3 -1" }, edited, "summary", 80)[0]!
  expect(edit).toContain(`${theme.success("+3")}${theme.muted(" / ")}${theme.error("-1")}`)
  // A failure keeps its whole chip red.
  const failedCall = { ...call, result: textResult("exit 1", true) }
  const failed = finishedToolLines(theme, undefined, failedCall, "summary", 80)[0]!
  expect(failed).toContain(theme.error(`${glyphs.toolFailed} exit 1`))
})

test("tree arms reach the label; a folded group's verbs stay bold like a single call's", () => {
  expect(treeArm()).toBe("├─")
  expect(treeArm(true)).toBe("└─")
  const before = { ...glyphs }
  try {
    setGlyphs(ascii.glyphs)
    // A one-cell ASCII arm is extended with the ASCII rule; a two-cell one already reaches.
    expect(treeArm()).toBe(`${glyphs.treeBranch}${glyphs.rule}`)
    setGlyphs({ treeBranch: "|-", treeLast: "`-" })
    expect(treeArm()).toBe("|-")
  } finally {
    setGlyphs(before)
  }
  const calls = [
    { name: "read", args: { path: "a.ts" } },
    { name: "read", args: { path: "b.ts" } },
  ].map((c) => ({ call: { ...c, result: textResult("x") }, presenter: builtinPresenters[c.name] }))
  const [row] = exploredLines(theme, calls, false, "summary", 80, { last: true })
  expect(stripAnsi(row!)).toBe("└─Read 2 files  ▸")
  expect(row).toContain(bold(theme.text("Read")))
  expect(row).toContain(theme.fg2("2 files"))
})
