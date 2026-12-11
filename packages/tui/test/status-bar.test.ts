// A deliberate oracles: text starts at content column2; recovered gutter cell shifts fitting thresholds by one.
import { expect, test } from "bun:test"
import { defaultTheme, Editor, key, stripAnsi, visibleWidth } from "@amira/tui-kit"
import { plain } from "../../tui-kit/test/context.ts"
import { InputBox } from "../src/input-box.ts"
import { type StatusEntry, statusBorder, statusLine } from "../src/status-bar.ts"

const entry = (
  id: string,
  text: string,
  priority: number,
  align: "left" | "right" = "right",
  tone: StatusEntry["tone"] = "muted",
): StatusEntry => ({ id, align, tone, priority, text })

/** The built-in items as the status extension gives them, and one of another extension's. */
const items = [
  entry("model", "deepseek-flash", 40, "left", "accent"),
  entry("context", "ctx 29.4k/128k (23%)", 30),
  entry("cost", "$0.042", 20),
  entry("place", "feat/status-bar*", 10),
  entry("mine", "custom", 0),
]

test("the status sits in the bottom border, left items after the corner, right ones before the other", () => {
  const line = statusBorder(items, 90, plain)
  expect(line).toBe(
    `╰ deepseek-flash ${"─".repeat(12)} ctx 29.4k/128k (23%) · $0.042 · feat/status-bar* · custom ─╯`,
  )
  expect(visibleWidth(line)).toBe(90)
  // At least three rules keep the two sides apart.
  expect(statusBorder(items, 82, plain)).toContain("deepseek-flash ──── ctx")
})

test("as the border narrows, items go lowest priority first: other extensions', branch, cost, context", () => {
  const at = (width: number) => statusBorder(items, width, plain)
  for (let width = 6; width <= 90; width++) {
    const line = at(width)
    expect([width, visibleWidth(line)]).toEqual([width, width])
    expect(line.startsWith(width >= 10 ? "╰ " : "╰─")).toBe(true)
    expect(line.endsWith("─╯")).toBe(true)
  }
  expect(at(80)).toBe(
    `╰ deepseek-flash ${"─".repeat(11)} ctx 29.4k/128k (23%) · $0.042 · feat/status-bar* ─╯`,
  )
  expect(at(60)).toBe(`╰ deepseek-flash ${"─".repeat(10)} ctx 29.4k/128k (23%) · $0.042 ─╯`)
  expect(at(45)).toBe(`╰ deepseek-flash ${"─".repeat(4)} ctx 29.4k/128k (23%) ─╯`)
  expect(at(30)).toBe(`╰ deepseek-flash ${"─".repeat(12)}╯`)
  // A lone item too wide is cut; the border keeps its corners.
  expect(at(12)).toBe("╰ deeps… ──╯")
  // With less room than a few characters, it is left out.
  expect(at(9)).toBe("╰───────╯")
  expect(at(7)).toBe("╰─────╯")
})

test("items of equal priority go from the last one", () => {
  const line = statusBorder(
    [entry("a", "aaaa", 0, "left"), entry("b", "bbbb", 0), entry("c", "cccc", 0)],
    20,
    plain,
  )
  expect(line).toBe("╰ aaaa ───── bbbb ─╯")
})

test("the border and separators take the border and muted colors, items their tone", () => {
  const ctx = {
    ...plain,
    theme: { ...plain.theme, border: (s: string) => `<${s}>`, warning: (s: string) => `!${s}!` },
  }
  const line = statusBorder([entry("context", "ctx 90k/100k (90%)", 30, "right", "warning")], 30, ctx)
  expect(line).toBe(`<╰─><${"─".repeat(6)}> !ctx 90k/100k (90%)! <─╯>`)
  // Real colors: nothing but the texts and the border when stripped.
  const colored = statusBorder(items, 90, { ...plain, theme: defaultTheme, color: true })
  expect(stripAnsi(colored)).toBe(statusBorder(items, 90, plain))
})

test("without items the border is plain", () => {
  expect(statusBorder([], 10, plain)).toBe("╰────────╯")
})

test("as a line of its own, left items from the left edge and right ones against the right", () => {
  expect(statusLine(items.slice(0, 3), 60, plain)).toEqual([
    "  deepseek-flash               ctx 29.4k/128k (23%) · $0.042",
  ])
  expect(statusLine(items, 40, plain)).toEqual(["  deepseek-flash    ctx 29.4k/128k (23%)"])
  expect(statusLine(items, 20, plain)).toEqual(["  deepseek-flash"])
  expect(statusLine(items, 10, plain)).toEqual(["  deepsee…"])
  expect(statusLine([], 40, plain)).toEqual([])
  for (let width = 1; width <= 90; width++) {
    expect(visibleWidth(statusLine(items, width, plain)[0] ?? "")).toBeLessThanOrEqual(width)
  }
})

test("the input box carries the status and hidden counts in its bottom border", () => {
  const editor = new Editor({ prompt: "› " })
  const box = new InputBox(editor, () => items.slice(0, 2))
  expect(box.render(50, plain).map(stripAnsi)).toEqual([
    `╭${"─".repeat(48)}╮`,
    `│ ›${" ".repeat(46)}│`,
    `╰ deepseek-flash ${"─".repeat(9)} ctx 29.4k/128k (23%) ─╯`,
  ])
  editor.setText(Array.from({ length: 12 }, (_, i) => `line ${i}`).join("\n"))
  for (let i = 0; i < 12; i++) editor.handleInput(key("up"))
  const rows = box.render(50, { ...plain, rows: 9 })
  const bottom = rows.at(-1)!
  expect(visibleWidth(bottom)).toBe(50)
  // The count of hidden rows stays; the status gives way around it.
  expect(bottom).toMatch(/ ↓ \d+ rows ─╯$/)
  expect(bottom.startsWith("╰ deepseek-flash")).toBe(true)
  // Narrower, the hidden rows' count outlasts every status item.
  const narrow = box
    .render(16, { ...plain, rows: 9 })
    .map(stripAnsi)
    .at(-1)!
  expect(narrow).toMatch(/^╰─+ ↓ \d+ rows ─╯$/)
  expect(visibleWidth(narrow)).toBe(16)
  // Too narrow for a border, the box is bare and so is the status.
  expect(box.render(7, plain).some((r) => r.includes("deepseek"))).toBe(false)
})

test("unframed (too few rows for edges), the status takes a row under the bare editor", () => {
  const editor = new Editor({ prompt: "› " })
  const box = new InputBox(editor, () => items.slice(0, 1))
  box.maxRows = 3
  expect(box.render(40, plain).map(stripAnsi)).toEqual(["› ", "  deepseek-flash"])
  expect(box.statusHits).toEqual([{ id: "model", x: 2, width: 14, row: 1 }])
})

/** The composer's own items, as the bottom area hands them: agents, then model and mode. */
const composerItems = [
  entry("tasks", "⠹ 1 agent", 5, "right", "accent"),
  entry("model", "main", 40, "right", "accent"),
  entry("mode", "auto", 41, "right", "warning"),
]

test("model · mode sit against the right corner of the bottom border at 160, 100 and 64 columns", () => {
  const editor = new Editor({ prompt: "› " })
  const box = new InputBox(editor, () => composerItems)
  for (const width of [160, 100, 64]) {
    const rows = box.render(width, plain).map(stripAnsi)
    expect(rows).toHaveLength(3)
    const bottom = rows.at(-1)!
    expect(visibleWidth(bottom)).toBe(width)
    expect(bottom).toBe(`╰${"─".repeat(width - 28)} ⠹ 1 agent · main · auto ─╯`)
    // Each item's hit span lands on its text in the border row.
    for (const hit of box.statusHits) {
      expect(hit.row).toBe(2)
      const text = composerItems.find((i) => i.id === hit.id)!.text
      expect(
        Array.from(bottom)
          .slice(hit.x, hit.x + hit.width)
          .join(""),
      ).toBe(text)
    }
  }
  // Narrow, the agent count goes before model and mode.
  expect(box.render(24, plain).map(stripAnsi).at(-1)).toBe(`╰${"─".repeat(8)} main · auto ─╯`)
})

test("wide characters and emoji are measured by their cells", () => {
  const wide = [entry("model", "模型名", 40, "left", "accent"), entry("place", "分支🚀*", 10)]
  for (let width = 6; width <= 30; width++) {
    expect([width, visibleWidth(statusBorder(wide, width, plain))]).toEqual([width, width])
  }
  // 模型名 is six cells, 分支🚀* seven.
  expect(statusBorder(wide, 24, plain)).toBe("╰ 模型名 ──── 分支🚀* ─╯")
  expect(statusBorder(wide, 20, plain)).toBe("╰ 模型名 ──────────╯")
  // A wide character that would straddle the cut is left out, not split.
  expect(visibleWidth(statusBorder(wide, 12, plain))).toBe(12)
})

test("a lone item with room for fewer than a few characters is left out, not cut to a stub", () => {
  const lone = [entry("model", "deepseek-flash", 40, "left")]
  expect(statusBorder(lone, 11, plain)).toBe("╰ deep… ──╯")
  expect(statusBorder(lone, 9, plain)).toBe("╰───────╯")
  expect(statusLine(lone, 4, plain)).toEqual([])
  expect(statusLine(lone, 3, plain)).toEqual([])
})
