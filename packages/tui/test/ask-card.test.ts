import { expect, test } from "bun:test"
import type { AskOutcome, AskQuestion } from "@amira/api"
import { defaultTheme, stripAnsi, visibleWidth } from "@amira/tui-kit"
import { builtinPresenters } from "../../../extensions/builtin-tools/src/index.ts"
import ascii from "../../cli/themes/ascii.json"
import { plain as plainCtx } from "../../tui-kit/test/context.ts"
import type { BlockEnv } from "../src/blocks/base.ts"
import { ToolBlock } from "../src/blocks/tool.ts"
import { setGlyphs } from "../src/glyphs.ts"
import { historyLines } from "../src/history.ts"
import { sliceCells } from "../src/text-selection.ts"
import { type FinishedCall, finishedToolLines } from "../src/tool-view.ts"
import { TranscriptPane } from "../src/transcript-pane.ts"

const questions: AskQuestion[] = [
  {
    header: "Summary",
    question: "How much detail should the summary include when the fixture results are reported back?",
    options: [
      { label: "Short summary (Recommended)", description: "A few lines" },
      { label: "Full report", description: "Everything" },
    ],
  },
  {
    header: "Checks",
    question: "Which fixture results should be included in the summary?",
    multiSelect: true,
    options: [
      { label: "Tests (Recommended)", description: "Unit tests" },
      { label: "Type check", description: "tsc" },
      { label: "Lint", description: "biome" },
    ],
  },
]
const answered: AskOutcome = {
  answers: [
    { selected: ["Short summary (Recommended)"] },
    { selected: ["Tests (Recommended)", "Type check"] },
  ],
}
const askCall = (outcome: AskOutcome, qs = questions): FinishedCall => ({
  name: "ask_user",
  args: { questions: qs },
  result: { content: [{ type: "text", text: "The user answered:" }], details: { questions: qs, outcome } },
  durationMs: 11_900,
})
const summary = (call: FinishedCall, width: number, theme = defaultTheme) =>
  finishedToolLines(theme, builtinPresenters.ask_user, call, "summary", width, { last: true })
const plain = (rows: string[]) => rows.map((row) => stripAnsi(row).trimEnd())
const env = (width: number): BlockEnv => ({
  theme: defaultTheme,
  width,
  now: 0,
  spinner: "*",
  detail: "summary",
  presenters: { get: (name) => builtinPresenters[name] },
  hyperlinks: false,
  nodes: new Map(),
})

test("an answered ask is a card at 120 columns: short names, cut questions, answers on one row", () => {
  const rows = summary(askCall(answered), 120)
  const text = plain(rows)
  expect(text[0]).toBe(`╭─ Asked · 2 answers · 11.9s ${"─".repeat(120 - 30)}╮`)
  expect(text.slice(1)).toEqual([
    `│ Summary  How much detail should the summary include when the fixture results are reported back?${" ".repeat(21)} │`,
    `│   ✓ Short summary (Recommended)${" ".repeat(85)} │`,
    `│ Checks   Which fixture results should be included in the summary?${" ".repeat(51)} │`,
    `│   ✓ Tests (Recommended)  ✓ Type check${" ".repeat(79)} │`,
    `╰${"─".repeat(118)}╯`,
  ])
  expect(rows.every((row) => visibleWidth(row) === 120)).toBe(true)
  // Only the mark is green; the label is in the normal foreground, the question muted.
  const answer = rows[2]!
  expect(answer).toContain(defaultTheme.success("✓"))
  expect(answer).toContain(defaultTheme.text("Short summary (Recommended)"))
  expect(rows[1]).toContain(defaultTheme.muted(questions[0]!.question))
  expect(rows[0]).toContain(defaultTheme.border("╭─"))
})

test("at 64 columns questions are cut with an ellipsis and answers wrap", () => {
  const many: AskOutcome = {
    answers: [
      { selected: ["Short summary (Recommended)"] },
      { selected: ["Tests (Recommended)", "Type check", "Lint"], other: "Also the coverage report" },
    ],
  }
  const rows = summary(askCall(many), 64)
  expect(rows.every((row) => visibleWidth(row) === 64)).toBe(true)
  const text = plain(rows)
  expect(text.slice(1)).toEqual([
    "│ Summary  How much detail should the summary include when th… │",
    "│   ✓ Short summary (Recommended)                              │",
    "│ Checks   Which fixture results should be included in the su… │",
    "│   ✓ Tests (Recommended)  ✓ Type check  ✓ Lint                │",
    '│   ✓ "Also the coverage report"                               │',
    `╰${"─".repeat(62)}╯`,
  ])
})

test("a long free-text answer wraps under its mark and stops after a few rows", () => {
  const other = "word ".repeat(200).trim()
  const rows = summary(askCall({ answers: [{ selected: [], other }, { selected: ["Lint"] }] }), 64)
  expect(rows.every((row) => visibleWidth(row) === 64)).toBe(true)
  const text = plain(rows)
  expect(text[2]).toStartWith('│   ✓ "word word')
  expect(text[3]).toStartWith("│     word")
  expect(text[5]).toMatch(/…\s*│$/)
  expect(text[6]).toStartWith("│ Checks")
  // A 2 MiB answer is cut before it is wrapped.
  const huge = summary(
    askCall({ answers: [{ selected: [], other: "x".repeat(2 * 1024 * 1024) }] }, [questions[0]!]),
    64,
  )
  expect(huge).toHaveLength(2 + 1 + 4)
})

test("a declined or unanswerable dialog is one muted line", () => {
  expect(plain(summary(askCall({ declined: true }), 120))).toEqual(["  Asked · declined · 11.9s"])
  expect(summary(askCall({ declined: true }), 120)[0]).toBe(
    `  ${defaultTheme.muted("Asked · declined · 11.9s")}`,
  )
  expect(plain(summary(askCall({ declined: true, by: "the parent agent" }), 64))).toEqual([
    "  Asked · declined by the parent agent · 11.9s",
  ])
  expect(plain(summary(askCall({ unavailable: "no UI" }), 64))).toEqual([
    "  Asked · nobody could answer (no UI) · 11.9s",
  ])
})

test("unanswered questions and headerless ones still read", () => {
  const qs: AskQuestion[] = [
    { question: "Proceed?", options: [{ label: "Yes" }, { label: "No" }] },
    questions[1]!,
  ]
  const text = plain(summary(askCall({ answers: [{ selected: [] }] }, qs), 64))
  expect(text.slice(1, 5)).toEqual([
    `│ Proceed?${" ".repeat(52)} │`,
    `│   no answer${" ".repeat(49)} │`,
    "│ Checks  Which fixture results should be included in the sum… │",
    `│   no answer${" ".repeat(49)} │`,
  ])
})

test("ASCII glyphs and a theme without colours keep the card plain", () => {
  setGlyphs(ascii.glyphs)
  try {
    const rows = summary(askCall(answered), 64, plainCtx.theme)
    const text = rows.join("\n")
    expect(text).not.toMatch(/[^\x20-\x7e\n]/)
    expect(text).not.toContain("\x1b")
    expect(rows.every((row) => visibleWidth(row) === 64)).toBe(true)
    expect(rows[0]).toStartWith("+- Asked . 2 answers . 11.9s -")
    expect(rows[2]).toBe(`|   v Short summary (Recommended)${" ".repeat(29)} |`)
    expect(rows[1]).toEndWith("include when ... |")
  } finally {
    setGlyphs()
  }
})

test("copy and find see the card's text, never its frame", () => {
  const block = new ToolBlock("ask1", "ask_user", { questions }, "session")
  block.end = { result: askCall(answered).result, durationMs: 11_900 }
  block.last = true
  const e = env(64)
  const lines = block.lines(e)
  const text = lines.map(stripAnsi)
  const copy = block.copyRows(text, lines)
  const copied = text
    .map((row, i) => (copy[i]!.skip ? undefined : sliceCells(row, copy[i]!.from, copy[i]!.to ?? Infinity)))
    .filter((row) => row !== undefined)
  expect(copied).toEqual([
    "Summary  How much detail should the summary include when th…",
    "  ✓ Short summary (Recommended)",
    "Checks   Which fixture results should be included in the su…",
    "  ✓ Tests (Recommended)  ✓ Type check",
  ])
  expect(copied.join("")).not.toMatch(/[│╭╮╰╯─]/)
  const pane = new TranscriptPane()
  pane.add(block)
  pane.render(e, 30)
  for (const query of ["Asked", "Type check", "Short summary"]) {
    pane.find(query)
    expect(pane.matchCount).toBe(1)
  }
  pane.find("│")
  expect(pane.matchCount).toBe(0)
  // ctrl+o: the full questions and every offered option, as before.
  block.toggleFold(e)
  const full = plain(block.lines(e))
  expect(full[0]).toStartWith("└─Asked How much detail")
  expect(full).toContain("  How much detail should the summary include when the fixture")
  expect(full.some((row) => row.includes("[ ] Full report"))).toBe(true)
})

test("the turn's clock sits in the card's top border", () => {
  const at = new Date(2026, 0, 1, 1, 54, 13).getTime()
  const rows = finishedToolLines(defaultTheme, builtinPresenters.ask_user, askCall(answered), "summary", 64, {
    last: true,
    timestamp: at,
  })
  const top = stripAnsi(rows[0]!)
  expect(visibleWidth(top)).toBe(64)
  expect(top).toStartWith("╭─ Asked · 2 answers · 11.9s ─")
  expect(top).toEndWith(" 01:54:13 ─╮")
})

test("resumed history draws the same card", () => {
  const messages = JSON.parse(
    JSON.stringify([
      {
        role: "assistant",
        model: { provider: "mock", model: "m1" },
        content: [{ type: "toolCall", id: "ask1", name: "ask_user", args: { questions } }],
      },
      {
        role: "toolResult",
        toolCallId: "ask1",
        toolName: "ask_user",
        content: [],
        isError: false,
        details: { questions, outcome: answered },
      },
    ]),
  )
  const rows = plain(
    historyLines(defaultTheme, messages, {
      width: 90,
      detail: "summary",
      presenters: { get: (name) => builtinPresenters[name] },
    }),
  )
  expect(rows.some((row) => row.startsWith("╭─ Asked · 2 answers"))).toBe(true)
  expect(rows.some((row) => row.includes("✓ Tests (Recommended)  ✓ Type check"))).toBe(true)
})
