import { expect, test } from "bun:test"
import type { PanelDefinition, PanelLine } from "@amira/api"
import { createTheme, defaultTheme, stripAnsi, visibleWidth } from "@amira/tui-kit"
import { setGlyphs } from "../src/glyphs.ts"
import {
  blankFrom,
  bottomPanelMode,
  FLOAT_CARD_WIDTH,
  FLOAT_FALLBACK_MAX_BODY_ROWS,
  FLOAT_MIN_COLS,
  parsePanelHeader,
  preferredPanelMode,
  type RenderedPanel,
  renderCappedDock,
  renderCollapsedPanels,
  renderFloatCard,
  renderSidebarColumn,
  renderTabbedDock,
  renderUnifiedDock,
  SIDEBAR_MIN_COLS,
  SIDEBAR_WIDTH,
  sidebarBodyRows,
} from "../src/panel-layout.ts"
import { closeImageApp, exchange, setup, waitFor } from "./app-harness.ts"

/** A background colour opened anywhere: frames must not paint a fill. */
const FILL = new RegExp(`${String.fromCharCode(27)}\\[48[;:]`)

const lightTheme = createTheme({ theme: "light", colorDepth: "truecolor", env: {}, platform: "linux" })
const ctx = { theme: lightTheme, color: true, rows: 40 }
const plain = (lines: readonly string[]) => lines.map(stripAnsi)
const widths = (lines: readonly string[]) => new Set(lines.map(visibleWidth))

const tasks: RenderedPanel = {
  id: "background-jobs",
  rows: [
    "Tasks · 6 tasks · 2 queued · 3 working · 1 failed · /tasks to see or stop",
    "⠋ working  renderer  44s  13 }",
    "⠋ working  tables    44s  Exit code: 0",
    "⠋ working  lists     44s  scripts/architecture-check.ts",
    "✗ failed   simple     3s",
    "· queued   chrome     -",
    "· queued   markdown   -",
  ],
}
const todo: RenderedPanel = {
  id: "todo",
  rows: [
    "Todos 2/4 · ◐ Building the panel layout",
    "✓ Audit bottom-area.ts",
    "✓ Implement slash command card",
    "◐ Build responsive panel layout",
    "○ Verify checks",
  ],
}
/** An extension's panel: its first line keeps the styling and wording it chose. */
const notes: RenderedPanel = {
  id: "notes",
  rows: [
    `${lightTheme.accent("笔记 Notes")}${lightTheme.muted(" · 2 pinned · /notes")}`,
    "• 实时面板 keep CJK widths aligned",
    "• 🙂 emoji rows line up too",
  ],
}
const samplePanels = [tasks, todo]

test("panel modes: auto floats wide and tabs narrow; float and sidebar dock when narrow", () => {
  expect(preferredPanelMode(150, "auto")).toBe("float")
  expect(preferredPanelMode(FLOAT_MIN_COLS - 1, "auto")).toBe("tabbed")
  expect(preferredPanelMode(150, "float")).toBe("float")
  expect(preferredPanelMode(FLOAT_MIN_COLS - 1, "float")).toBe("dock")
  expect(preferredPanelMode(150, "sidebar")).toBe("sidebar")
  expect(preferredPanelMode(SIDEBAR_MIN_COLS - 1, "sidebar")).toBe("dock")
  expect(preferredPanelMode(150, "dock")).toBe("dock")
  expect(preferredPanelMode(60, "tabbed")).toBe("tabbed")
  // Where the panels go when they cannot be at the side: float and sidebar fall back to the dock.
  expect(bottomPanelMode(150, "auto")).toBe("dock")
  expect(bottomPanelMode(100, "auto")).toBe("tabbed")
  expect(bottomPanelMode(150, "float")).toBe("dock")
  expect(bottomPanelMode(150, "sidebar")).toBe("dock")
})

test("parsePanelHeader extracts title, counts, and trailing slash command hint", () => {
  expect(parsePanelHeader("bg", "Tasks · 5 tasks · 2 queued · 3 working · /tasks to see or stop")).toEqual({
    title: "Tasks",
    counts: ["5 tasks", "2 queued", "3 working"],
    hint: "/tasks",
  })
  expect(parsePanelHeader("todo", "Todos 1/3")).toEqual({ title: "Todos 1/3", counts: [], hint: "" })
})

test("the dock: one frame in the border token, built-in titles split, extension first lines as styled", () => {
  const lines = renderUnifiedDock([...samplePanels, notes], 96, ctx)
  const rows = plain(lines)
  expect(widths(lines)).toEqual(new Set([96]))
  expect(lines[0]!.startsWith(lightTheme.border("╭─"))).toBe(true)
  // Weaker than the composer: never the focused border, never a fill.
  expect(lines.join("")).not.toContain(lightTheme.borderFocused("╭─"))
  expect(lines.join("")).not.toMatch(FILL)
  expect(rows[0]).toStartWith("╭─ Tasks · 6 tasks · 2 queued · 3 working · 1 failed ")
  expect(rows[0]).toEndWith(" /tasks ─╮")
  expect(
    rows.some((l) => l.startsWith("├─ Todos 2/4 · ◐ Building the panel layout ") && l.endsWith("┤")),
  ).toBe(true)
  // The extension's first line is not split into a title and a hint: it shows as it styled it.
  const ext = lines.find((l) => stripAnsi(l).startsWith("├─ 笔记 Notes"))!
  expect(stripAnsi(ext)).toMatch(/^├─ 笔记 Notes · 2 pinned · \/notes ─+┤$/)
  expect(ext).toContain(lightTheme.accent("笔记 Notes"))
  expect(rows.at(-1)).toMatch(/^╰─+╯$/)
})

test("a narrow dock title keeps failures and live work before the command hint and other counts", () => {
  const rows = plain(renderUnifiedDock([tasks], 40, ctx))
  expect(rows[0]).toBe("╭─ Tasks · 3 working · 1 failed ───────╮")
})

test("the tabbed dock: tabs with status, a cycle key, capped body and the active panel's rows", () => {
  const first = renderTabbedDock(samplePanels, undefined, 96, ctx, { maxBodyRows: 5, cycleKey: "alt+t" })
  expect(first.activeId).toBe("background-jobs")
  expect(first.hits.map((h) => h.id)).toEqual(["background-jobs", "todo"])
  const top = stripAnsi(first.lines[0]!)
  expect(top).toMatch(/^╭─ Tasks ⠋3 ✗1 ·2 · Todo 2\/4 ─+ \/tasks · alt\+t next ─╮$/)
  // Hit areas sit on the tab names.
  for (const hit of first.hits) {
    const label = top.slice(hit.x, hit.x + hit.width)
    expect(label).toStartWith(hit.id === "todo" ? "Todo" : "Tasks")
  }
  // Top border + 5 capped body rows (4 rows + "+2 more") + bottom border.
  expect(first.lines).toHaveLength(7)
  expect(plain(first.lines).some((l) => l.includes("+2 more"))).toBe(true)
  // The active tab is accent bold, not underlined.
  expect(first.lines[0]).not.toContain("\x1b[4m")

  const second = renderTabbedDock(samplePanels, "todo", 96, ctx, { cycleKey: "alt+t" })
  expect(second.activeId).toBe("todo")
  expect(plain(second.lines).some((l) => l.includes("Build responsive panel layout"))).toBe(true)
})

test("tabs that do not fit show as +N, the active one and the cycle key always stay", () => {
  const many = [tasks, todo, notes, { ...todo, id: "swarm", rows: ["Swarm audit · 2 working", "row"] }]
  const narrow = renderTabbedDock(many, "swarm", 44, ctx, { cycleKey: "alt+t" })
  const top = stripAnsi(narrow.lines[0]!)
  expect(visibleWidth(narrow.lines[0]!)).toBe(44)
  expect(top).toContain("Swarm")
  expect(top).toMatch(/\+\d/)
  expect(top).toContain("alt+t next")
  expect(narrow.hits.map((h) => h.id)).toContain("swarm")
  expect(narrow.hits.length).toBeLessThan(many.length)
  // A panel's own spinner does not turn in an inactive tab: the still symbol shows there.
  expect(top).not.toMatch(/[⠙⠹⠸⠼⠴⠦⠧⠇⠏]/)
})

test("the float card: compact frame in the border token, no fill, capped with scroll cues", () => {
  const res = renderFloatCard(samplePanels, FLOAT_CARD_WIDTH, 8, 0, ctx)
  expect(res.lines).toHaveLength(8)
  expect(widths(res.lines)).toEqual(new Set([FLOAT_CARD_WIDTH]))
  expect(res.lines[0]!.startsWith(lightTheme.border("╭─"))).toBe(true)
  expect(res.lines.join("")).not.toMatch(FILL)
  expect(res.maxScroll).toBeGreaterThan(0)
  expect(stripAnsi(res.lines.at(-1)!)).toContain("↓")
  const scrolled = renderFloatCard(samplePanels, FLOAT_CARD_WIDTH, 8, 3, ctx)
  expect(stripAnsi(scrolled.lines[0]!)).toContain("↑3")
  // Short panels make a short card; fewer than its three rows, none.
  expect(renderFloatCard([notes], FLOAT_CARD_WIDTH, 30, 0, ctx).lines).toHaveLength(4)
  expect(renderFloatCard([notes], FLOAT_CARD_WIDTH, 2, 0, ctx).lines).toEqual([])
})

test("the dock a float card falls back to: the dock's frame, its body capped and scrolled", () => {
  // Tasks has six rows; Todo's header rule and four rows follow: eleven body rows in all.
  const res = renderCappedDock(samplePanels, 100, 0, ctx)
  expect(res.lines).toHaveLength(FLOAT_FALLBACK_MAX_BODY_ROWS + 2)
  expect(widths(res.lines)).toEqual(new Set([100]))
  expect(plain(res.lines)[0]).toStartWith("╭─ Tasks")
  expect(res.maxScroll).toBe(11 - FLOAT_FALLBACK_MAX_BODY_ROWS)
  expect(plain(res.lines).at(-1)).toMatch(/╰─+ ↓5 ─╯$/)
  const scrolled = renderCappedDock(samplePanels, 100, 2, ctx)
  expect(plain(scrolled.lines)[0]).toMatch(/ ↑2 ─╮$/)
  expect(plain(scrolled.lines).at(-1)).toMatch(/ ↓3 ─╯$/)
  // Short panels keep their own height, with no cue.
  const short = plain(renderCappedDock([notes], 100, 0, ctx).lines)
  expect(short).toHaveLength(4)
  expect(short.at(-1)).toMatch(/^╰─+╯$/)
})

test("the sidebar column runs the full height behind a hairline, sections under rules", () => {
  const res = renderSidebarColumn([...samplePanels, notes], SIDEBAR_WIDTH, 30, 0, ctx)
  expect(res.lines).toHaveLength(30)
  expect(widths(res.lines)).toEqual(new Set([SIDEBAR_WIDTH]))
  const rows = plain(res.lines)
  for (const row of rows) expect(row.slice(0, 3)).toBe(" │ ")
  expect(rows[0]!.trim()).toBe("│")
  expect(rows[1]).toMatch(/^ │ Tasks · 3 working · 1 failed +\/tasks $/)
  expect(rows[2]).toMatch(/^ │ ─{40} $/)
  expect(rows.some((r) => r.includes("笔记 Notes · 2 pinned"))).toBe(true)
  expect(sidebarBodyRows([...samplePanels, notes])).toBe(12)
  // Overflow scrolls, with cues at either end.
  const short = renderSidebarColumn(samplePanels, SIDEBAR_WIDTH, 8, 2, ctx)
  expect(short.lines).toHaveLength(8)
  expect(stripAnsi(short.lines[1]!)).toContain("↑ 2 more")
  expect(stripAnsi(short.lines.at(-1)!)).toMatch(/↓ \d+ more/)
})

test("folded panels: one summary line with status symbols and the expand key at the right", () => {
  const { line, spinning } = renderCollapsedPanels([todo, tasks, notes], 100, ctx, {
    spin: "⠹",
    expandKey: "ctrl+t",
  })
  expect(visibleWidth(line)).toBeLessThanOrEqual(99)
  expect(stripAnsi(line)).toMatch(/^▸ Todo 2\/4 · Tasks ⠹3 ✗1 ·2 · 笔记 Notes +ctrl\+t expand$/)
  expect(spinning).toBe(true)
  // Without the key (folded for want of room) the hint is left out; with no working task, nothing spins.
  const quiet = renderCollapsedPanels([todo], 40, ctx, { spin: "⠹" })
  expect(stripAnsi(quiet.line)).toBe("▸ Todo 2/4")
  expect(quiet.spinning).toBe(false)
})

test("blankFrom: text, painted backgrounds and wide characters crossing the column count", () => {
  expect(blankFrom("short line", 20)).toBe(true)
  expect(blankFrom(`${"x".repeat(30)}`, 20)).toBe(false)
  expect(blankFrom(`abc\x1b[48;2;1;2;3m${" ".repeat(30)}\x1b[49m`, 20)).toBe(false)
  expect(blankFrom(`abc\x1b[48;5;7m \x1b[0m${" ".repeat(30)}`, 20)).toBe(true)
  // A CJK character in columns 19–20 crosses column 20.
  expect(blankFrom(`${" ".repeat(19)}实`, 20)).toBe(false)
  expect(blankFrom(`${" ".repeat(18)}实`, 20)).toBe(true)
  expect(blankFrom(`\x1b[38;2;200;200;200m${"a".repeat(10)}\x1b[39m${" ".repeat(20)}`, 12)).toBe(true)
})

test("CJK and emoji rows keep every frame the same width", () => {
  const panels = [notes, todo]
  for (const lines of [
    renderUnifiedDock(panels, 60, ctx),
    renderTabbedDock(panels, "notes", 60, ctx, { cycleKey: "alt+t" }).lines,
    renderFloatCard(panels, FLOAT_CARD_WIDTH, 20, 0, ctx).lines,
    renderSidebarColumn(panels, SIDEBAR_WIDTH, 20, 0, ctx).lines,
  ]) {
    expect(widths(lines).size).toBe(1)
  }
})

test("ASCII glyph profile uses pure ASCII frame borders in unified, tabbed, and sidebar docks", () => {
  try {
    setGlyphs({
      pointer: ">",
      rule: "-",
      separator: ".",
      boxTopLeft: "+",
      boxTopRight: "+",
      boxBottomLeft: "+",
      boxBottomRight: "+",
    })
    const asciiCtx = { theme: defaultTheme, color: false, rows: 30 }
    const unified = plain(renderUnifiedDock(samplePanels, 80, asciiCtx))
    const tabbed = plain(renderTabbedDock(samplePanels, "todo", 80, asciiCtx).lines)
    const side = plain(renderSidebarColumn(samplePanels, SIDEBAR_WIDTH, 10, 0, asciiCtx).lines)
    expect(unified[0]).toStartWith("+- Tasks")
    expect(tabbed[0]).toContain("[Todo 2/4]")
    expect(side[0]).toStartWith(" | ")
    expect(plain([renderCollapsedPanels([todo], 40, asciiCtx, { spin: "*" }).line])[0]).toStartWith("> Todo")
  } finally {
    setGlyphs()
  }
})

// ── In the app ────────────────────────────────────────────────────────────────────────────────

const tasksPanel = (rows = 2, failed = 0): PanelDefinition => ({
  id: "background-jobs",
  render: () => [
    {
      kind: "muted",
      text: `Tasks · ${rows} tasks · ${rows - failed} working${failed ? ` · ${failed} failed` : ""} · /tasks to see or stop`,
    },
    ...Array.from(
      { length: rows },
      (_, i): PanelLine => ({ kind: "accent", text: `⠋ job-${i + 1}  17s  step ${i}` }),
    ),
  ],
})
const todoPanel = (items = 3): PanelDefinition => ({
  id: "todo",
  render: () => [
    { kind: "muted", text: `Todos 1/${items}` },
    ...Array.from({ length: items }, (_, i): PanelLine => ({ kind: "text", text: `○ todo item ${i + 1}` })),
  ],
})
const rowsOf = (s: { screen: { lines: string[] } }) => s.screen.lines
const press = (x: number, y: number) => `\x1b[<0;${x + 1};${y + 1}M`
const drag = (x: number, y: number) => `\x1b[<32;${x + 1};${y + 1}M`
const release = (x: number, y: number) => `\x1b[<0;${x + 1};${y + 1}m`
const wheel = (x: number, y: number, down = true) => `\x1b[<${down ? 65 : 64};${x + 1};${y + 1}M`

/** The float card's rows on screen: those whose right part is a frame row. */
function cardRows(lines: readonly string[], cols: number) {
  const left = cols - FLOAT_CARD_WIDTH
  return lines.flatMap((line, y) => (/^[╭│├╰]/.test(line.slice(left)) && line.length >= cols ? [y] : []))
}

test("float: a card at the bottom right just above the input, over blank rows, the input at full width", async () => {
  const s = await setup([], {
    cols: 140,
    rows: 30,
    settings: { panelLayout: "auto" },
    panels: [tasksPanel()],
  })
  try {
    await waitFor(() => s.live().includes("job-2"), "float card")
    const lines = rowsOf(s)
    const card = cardRows(lines, 140)
    expect(card.length).toBe(4)
    expect(lines[card[0]!]!.slice(140 - FLOAT_CARD_WIDTH)).toMatch(
      /^╭─ Tasks · 2 tasks · 2 working ─+ \/tasks ─╮$/,
    )
    // Right below the card, the input box: nothing of it is covered, and it keeps the full width.
    const boxTop = lines.findIndex((r, y) => y > card.at(-1)! && r.startsWith("╭"))
    expect(boxTop).toBeGreaterThan(card.at(-1)!)
    expect(lines[boxTop]!.indexOf("╮")).toBe(139)
    expect(lines.slice(boxTop).some((r) => r.includes("job-1"))).toBe(false)
    // Its frame is the border token, not the composer's focused border, and it has no fill.
    expect(s.terminal.output).not.toMatch(new RegExp(`${FILL.source}[^m]*m╭─ Tasks`))
  } finally {
    await closeImageApp(s)
  }
})

test("float docks instead when the card would cover transcript text", async () => {
  const wide = "word ".repeat(40).trim()
  const s = await setup([], {
    cols: 140,
    rows: 30,
    settings: { panelLayout: "float" },
    history: [...exchange(wide), ...exchange(wide), ...exchange(wide)],
    panels: [tasksPanel()],
  })
  try {
    await waitFor(() => s.live().includes("job-2"), "panels")
    const lines = rowsOf(s)
    expect(cardRows(lines, 140)).toEqual([])
    const dock = lines.findIndex((r) => r.startsWith("╭─ Tasks · 2 tasks"))
    expect(dock).toBeGreaterThan(-1)
    expect(lines[dock]!.indexOf("╮")).toBe(139)
  } finally {
    await closeImageApp(s)
  }
})

test("the dock a float card falls back to is capped near its height, and the wheel over it scrolls it", async () => {
  const wide = "word ".repeat(40).trim()
  const s = await setup([], {
    cols: 140,
    rows: 34,
    settings: { panelLayout: "float" },
    history: [...exchange(wide), ...exchange(wide), ...exchange(wide)],
    panels: [tasksPanel(12)],
  })
  try {
    await waitFor(() => s.live().includes("job-2"), "panels")
    const lines = rowsOf(s)
    expect(cardRows(lines, 140)).toEqual([])
    const top = lines.findIndex((r) => r.startsWith("╭─ Tasks · 12 tasks"))
    expect(top).toBeGreaterThan(-1)
    const bottom = lines.findIndex((r, y) => y > top && r.startsWith("╰"))
    // Six body rows, not all twelve: the rest scroll, as the ↓ cue says.
    expect(bottom - top - 1).toBe(FLOAT_FALLBACK_MAX_BODY_ROWS)
    expect(lines[bottom]).toMatch(/ ↓5 ─╯$/)
    expect(s.live()).toContain("job-6")
    expect(s.live()).not.toContain("job-7 ")
    const before = lines.slice(0, top).join("\n")
    s.terminal.send(wheel(20, top + 2))
    await waitFor(() => s.live().includes("job-9"), "the dock to scroll")
    expect(rowsOf(s)[top]).toMatch(/ ↑3 ─╮$/)
    // The transcript stayed where it was.
    expect(rowsOf(s).slice(0, top).join("\n")).toBe(before)
    expect(s.live()).not.toContain("rows below")
  } finally {
    await closeImageApp(s)
  }
})

test("a message's right-aligned clock does not keep the float card from floating over it", async () => {
  const s = await setup([{ text: "short reply\nsecond line" }], {
    cols: 140,
    rows: 30,
    settings: { panelLayout: "float" },
    panels: [tasksPanel(2)],
  })
  try {
    s.terminal.send("go\r")
    await waitFor(() => s.live().includes("second line") && s.live().includes("job-2"), "the reply")
    await Bun.sleep(40)
    const lines = rowsOf(s)
    const card = cardRows(lines, 140)
    expect(card.length).toBe(4)
    // The reply's first row carries its clock in the card's columns: the card covers the clock only.
    const reply = lines.findIndex((r) => r.includes("short reply"))
    expect(card).toContain(reply)
    expect(lines[reply]!.slice(140 - FLOAT_CARD_WIDTH)).toMatch(/^│ ⠋ job-1/)
  } finally {
    await closeImageApp(s)
  }
})

test("blankFrom: text in the ignored cells (a clock) passes, a background painted there does not", () => {
  const row = `  reply${" ".repeat(20)}12:00:00`
  expect(blankFrom(row, 10)).toBe(false)
  expect(blankFrom(row, 10, { from: 27, to: 35 })).toBe(true)
  expect(blankFrom(row, 10, { from: 28, to: 35 })).toBe(false)
  const painted = `\x1b[48;5;236m  reply${" ".repeat(20)}12:00:00\x1b[49m`
  expect(blankFrom(painted, 10, { from: 27, to: 35 })).toBe(false)
})

test("a short terminal: the float card never covers the input, the status rows or a dialog", async () => {
  const s = await setup([], {
    cols: 140,
    rows: 13,
    settings: { panelLayout: "auto" },
    panels: [tasksPanel(6)],
  })
  try {
    await waitFor(() => s.live().includes("Message Amira"), "input")
    await Bun.sleep(60)
    let lines = rowsOf(s)
    const boxTop = lines.findIndex((r) => r.startsWith("╭") && r.trimEnd().endsWith("╮") && r.length >= 139)
    const input = lines.findIndex((r) => r.includes("Message Amira"))
    expect(boxTop).toBe(input - 1)
    expect(lines[boxTop]).toMatch(/^╭─+╮$/)
    for (const y of cardRows(lines, 140)) expect(y).toBeLessThan(boxTop)
    // A dialog takes the bottom area: the card stays above it, or docks out of the way.
    const answer = s.host.ui.api("x").confirm("Proceed with the long and important operation?")
    await waitFor(() => s.live().includes("Proceed with the long"), "dialog")
    lines = rowsOf(s)
    const title = lines.findIndex((r) => r.includes("Proceed with the long"))
    expect(lines[title]).not.toMatch(/job-|Tasks ·/)
    for (const y of cardRows(lines, 140)) expect(y).toBeLessThan(title)
    s.terminal.send("\x1b")
    await answer
  } finally {
    await closeImageApp(s)
  }
})

test("pointer: presses and drags on the float card never reach the transcript under it", async () => {
  const s = await setup([], {
    cols: 140,
    rows: 30,
    settings: { panelLayout: "auto" },
    history: [
      { role: "user", content: [{ type: "text", text: "select me" }] },
      {
        role: "assistant",
        content: [{ type: "text", text: "re select me\n\nsecond line\n\nthird line\n\nfourth line" }],
        model: { provider: "mock", model: "m1" },
      },
    ],
    panels: [tasksPanel()],
  })
  try {
    await waitFor(() => s.live().includes("job-2"), "float card")
    const lines = rowsOf(s)
    const card = cardRows(lines, 140)
    expect(card.length).toBeGreaterThan(0)
    const textRow = lines.findIndex((r) => r.includes("re select me"))
    const textCol = lines[textRow]!.indexOf("re select me")
    // From the card onto the transcript's text: nothing is selected, nothing copied.
    s.terminal.clearWrites()
    s.terminal.send(press(120, card[1]!) + drag(textCol, textRow) + release(textCol, textRow))
    await Bun.sleep(60)
    expect(s.terminal.output).not.toContain("\x1b]52;")
    // The same drag from the transcript copies, so the card was what stopped it.
    s.terminal.send(press(textCol + 11, textRow) + drag(textCol, textRow) + release(textCol, textRow))
    await waitFor(() => s.terminal.output.includes("\x1b]52;"), "copied selection")
  } finally {
    await closeImageApp(s)
  }
})

test("pointer: a tab is clicked where it is drawn, and alt+t cycles the tabs", async () => {
  const s = await setup([], {
    cols: 100,
    rows: 30,
    settings: { panelLayout: "tabbed" },
    panels: [todoPanel(), tasksPanel()],
  })
  try {
    await waitFor(() => s.live().includes("todo item 1"), "tabbed dock")
    let lines = rowsOf(s)
    const tabRow = lines.findIndex((r) => r.startsWith("╭─ Todo 1/3"))
    expect(lines[tabRow]).toContain("alt+t next")
    const x = lines[tabRow]!.indexOf("Tasks")
    s.terminal.send(press(x + 1, tabRow) + release(x + 1, tabRow))
    await waitFor(() => s.live().includes("job-1") && !s.live().includes("todo item 1"), "tasks tab")
    // A click a row off the tabs does nothing to them.
    lines = rowsOf(s)
    const todoX = lines[tabRow]!.indexOf("Todo")
    s.terminal.send(press(todoX, tabRow + 1) + release(todoX, tabRow + 1))
    await Bun.sleep(60)
    expect(s.live()).toContain("job-1")
    s.terminal.send("\x1bt")
    await waitFor(() => s.live().includes("todo item 1"), "cycled back to todo")
  } finally {
    await closeImageApp(s)
  }
})

test("tabbed: a new panel and a newly failing one come to the front", async () => {
  let showTasks = false
  let failed = 0
  const s = await setup([], {
    cols: 100,
    rows: 30,
    settings: { panelLayout: "tabbed" },
    panels: [
      todoPanel(),
      { id: "background-jobs", render: (o) => (showTasks ? tasksPanel(2, failed).render(o) : []) },
    ],
  })
  const redraw = (name: string) => s.host.load((api) => api.requestRender(), name)
  try {
    await waitFor(() => s.live().includes("todo item 1"), "todo tab")
    showTasks = true
    await redraw("show-tasks")
    await waitFor(() => s.live().includes("job-1"), "new tasks panel to the front")
    s.terminal.send("\x1bt")
    await waitFor(() => s.live().includes("todo item 1"), "back on todo")
    failed = 1
    await redraw("fail")
    await waitFor(() => s.live().includes("job-1"), "failing tasks panel to the front")
  } finally {
    await closeImageApp(s)
  }
})

test("the sidebar: a full-height column with a hairline; the wheel scrolls it; few rows dock instead", async () => {
  const s = await setup([], {
    cols: 140,
    rows: 20,
    commands: [],
    tuiCommands: true,
    settings: { panelLayout: "sidebar" },
    panels: [todoPanel(12), tasksPanel(6)],
  })
  try {
    await waitFor(() => s.live().includes("todo item 1"), "sidebar")
    let lines = rowsOf(s)
    const rail = 140 - SIDEBAR_WIDTH + 1
    for (const row of lines) expect(row.padEnd(140)[rail]).toBe("│")
    // The input box ends before the column.
    const box = lines[lines.findIndex((r) => r.includes("Message Amira")) - 1]!
    expect(box.indexOf("╮")).toBeLessThan(rail)
    // Presses on the column do not reach the transcript; the wheel scrolls the column.
    s.terminal.send(wheel(rail + 5, 5))
    await waitFor(() => s.live().includes("↑ 3 more"), "scrolled sidebar")
    // Docked on a screen this short, they fold to their summary above the input; the column goes.
    s.terminal.send("/settings panelLayout dock\r")
    await waitFor(() => rowsOf(s).some((r) => r.startsWith("▸ Todo 1/12 · Tasks")), "docked")
    lines = rowsOf(s)
    expect(lines.filter((r) => r.padEnd(140)[rail] === "│").length).toBeLessThan(lines.length / 2)
  } finally {
    await closeImageApp(s)
  }
})

test("a sidebar with fewer than six panel rows docks above the input", async () => {
  const s = await setup([], {
    cols: 140,
    rows: 30,
    settings: { panelLayout: "sidebar" },
    panels: [todoPanel(3)],
  })
  try {
    await waitFor(() => s.live().includes("todo item 1"), "panel")
    expect(rowsOf(s).some((r) => r.startsWith("╭─ Todos 1/3"))).toBe(true)
  } finally {
    await closeImageApp(s)
  }
})

test("both settings switch live, and invalid values are refused", async () => {
  const saved: unknown[] = []
  const s = await setup([], {
    cols: 140,
    rows: 30,
    commands: [],
    tuiCommands: true,
    settings: { panelLayout: "dock" },
    saveTuiSettings: (patch) => {
      saved.push(patch)
    },
    panels: [todoPanel(8)],
  })
  try {
    await waitFor(() => rowsOf(s).some((r) => r.startsWith("╭─ Todos 1/8")), "dock")
    s.terminal.send("/settings panelLayout sidebar\r")
    await waitFor(() => rowsOf(s).every((r) => r.padEnd(140)[140 - SIDEBAR_WIDTH + 1] === "│"), "sidebar")
    s.terminal.send("/settings panelStyle collapsed\r")
    await waitFor(() => s.live().includes("▸ Todo 1/8") && !s.live().includes("todo item 1"), "collapsed")
    expect(s.live()).toMatch(/▸ Todo 1\/8 +ctrl\+t expand/)
    // The fold key unfolds it where it was set: here, the sidebar.
    s.terminal.send("\x14")
    await waitFor(() => s.live().includes("todo item 1"), "expanded")
    expect(rowsOf(s).every((r) => r.padEnd(140)[140 - SIDEBAR_WIDTH + 1] === "│")).toBe(true)
    s.terminal.send("/settings panelLayout top-right\r")
    await waitFor(
      () => s.all().includes("panelLayout must be one of: auto, float, dock, tabbed, sidebar."),
      "refused",
    )
    expect(saved).toEqual([{ panelLayout: "sidebar" }, { panelStyle: "collapsed" }])
  } finally {
    await closeImageApp(s)
  }
})

test("a cut-short active tab leaves room for the +N of the hidden ones", () => {
  const long = { ...todo, id: "swarm", rows: ["Swarm audit of everything at once · 2 working", "row"] }
  for (const width of [18, 22, 28, 30]) {
    for (const cycleKey of [undefined, "alt+t"]) {
      const dock = renderTabbedDock([tasks, todo, notes, long], "swarm", width, ctx, { cycleKey })
      const top = stripAnsi(dock.lines[0]!)
      expect(visibleWidth(dock.lines[0]!)).toBe(width)
      expect(top).toMatch(/\+[23]/)
      expect(top).toContain("Swa")
    }
  }
})

test("pointer: a drag from the transcript goes on over the float card, held at its left edge", async () => {
  const s = await setup([], {
    cols: 140,
    rows: 30,
    settings: { panelLayout: "auto" },
    history: [
      { role: "user", content: [{ type: "text", text: "select me" }] },
      {
        role: "assistant",
        content: [{ type: "text", text: "re select me\n\nsecond line\n\nthird line\n\nfourth line" }],
        model: { provider: "mock", model: "m1" },
      },
    ],
    panels: [tasksPanel()],
  })
  try {
    await waitFor(() => s.live().includes("job-2"), "float card")
    const lines = rowsOf(s)
    const card = cardRows(lines, 140)
    expect(card.length).toBeGreaterThan(0)
    const textRow = lines.findIndex((r) => r.includes("re select me"))
    const textCol = lines[textRow]!.indexOf("re select me")
    const second = lines.findIndex((r) => r.includes("second line"))
    const fourth = lines.findIndex((r) => r.includes("fourth line"))
    expect(card.at(-1)!).toBeGreaterThanOrEqual(fourth)
    s.terminal.clearWrites()
    // Down the transcript's rows, then over the card: the selection keeps up, to its left edge.
    s.terminal.send(press(textCol, textRow) + drag(textCol + 3, second) + drag(120, card.at(-1)!))
    await Bun.sleep(60)
    s.terminal.send(release(120, card.at(-1)!))
    await waitFor(() => s.terminal.output.includes("\x1b]52;"), "copied selection")
    const osc = s.terminal.output.split("\x1b]52;c;")[1] ?? ""
    const payload = /^[A-Za-z0-9+/=]+/.exec(osc)?.[0] ?? ""
    expect(Buffer.from(payload, "base64").toString("utf8")).toContain("fourth line")
  } finally {
    await closeImageApp(s)
  }
})

test("the sidebar, once shown, stays while its rows drop a little, so the transcript does not rewrap", async () => {
  let extra = 1
  const s = await setup([], {
    cols: 160,
    rows: 30,
    settings: { panelLayout: "sidebar" },
    panels: [
      todoPanel(5),
      {
        id: "extra",
        render: (): PanelLine[] =>
          extra
            ? [
                { kind: "muted", text: "Extra" },
                ...Array.from({ length: extra }, () => ({ kind: "text" as const, text: "x" })),
              ]
            : [],
      },
    ],
  })
  const redraw = (name: string) => s.host.load((api) => api.requestRender(), name)
  const rail = 160 - SIDEBAR_WIDTH + 1
  const hasRail = () => rowsOf(s).every((row) => row.padEnd(160)[rail] === "│")
  try {
    await waitFor(() => s.live().includes("todo item 1") && hasRail(), "sidebar at six rows")
    extra = 0
    await redraw("five-rows")
    await Bun.sleep(80)
    expect(s.live()).not.toContain("Extra")
    expect(hasRail()).toBe(true)
  } finally {
    await closeImageApp(s)
  }
})

test("folded, a panel that starts failing still comes to the front when unfolded", async () => {
  let failed = 0
  const s = await setup([], {
    cols: 100,
    rows: 30,
    settings: { panelLayout: "tabbed", panelStyle: "collapsed" },
    panels: [todoPanel(), { id: "background-jobs", render: (o) => tasksPanel(2, failed).render(o) }],
  })
  const redraw = (name: string) => s.host.load((api) => api.requestRender(), name)
  try {
    await waitFor(() => s.live().includes("▸ Todo"), "folded panels")
    failed = 1
    await redraw("fail")
    await Bun.sleep(60)
    s.terminal.send("\x14")
    await waitFor(() => s.live().includes("job-1") && !s.live().includes("todo item 1"), "the failing tab")
  } finally {
    await closeImageApp(s)
  }
})

test("pointer: a press in the sidebar beside the composer leaves the caret where it was", async () => {
  const s = await setup([], {
    cols: 140,
    rows: 20,
    settings: { panelLayout: "sidebar" },
    panels: [todoPanel(12)],
  })
  try {
    await waitFor(() => s.live().includes("todo item 1"), "sidebar")
    s.terminal.send("hello")
    await waitFor(() => s.live().includes("hello"), "typed text")
    s.terminal.send("\x1b[H")
    await Bun.sleep(30)
    const row = rowsOf(s).findIndex((r) => r.includes("hello"))
    s.terminal.send(press(140 - SIDEBAR_WIDTH + 5, row) + release(140 - SIDEBAR_WIDTH + 5, row))
    await Bun.sleep(30)
    s.terminal.send("X")
    await waitFor(() => /Xhello|helloX/.test(s.live()), "typed X")
    expect(s.live()).toContain("Xhello")
  } finally {
    await closeImageApp(s)
  }
})
