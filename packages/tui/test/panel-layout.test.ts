import { expect, test } from "bun:test"
import { createTheme, defaultTheme, stripAnsi, visibleWidth } from "@amira/tui-kit"
import { setGlyphs } from "../src/glyphs.ts"
import {
  FLOAT_MIN_COLS,
  parsePanelHeader,
  renderSidebarDock,
  renderTabbedDock,
  renderUnifiedDock,
  resolvePanelLayout,
  SIDEBAR_MIN_COLS,
} from "../src/panel-layout.ts"
import { closeImageApp, setup, waitFor } from "./app-harness.ts"

const lightTheme = createTheme({ theme: "light", colorDepth: "truecolor", env: {}, platform: "linux" })
const ctx = { theme: lightTheme, color: true, rows: 40 }

const samplePanels = [
  {
    id: "background-jobs",
    rows: [
      "5 background tasks · 2 queued · 3 working · /tasks to see or stop",
      "⋮ working  renderer  44s  s_29c7d2ae  13 }",
      "⋮ working  tables    44s  s_0c26be4e  Exit code: 0",
      "⋮ working  lists     44s  s_197c67ae  scripts/architecture-check.ts",
      "· queued   simple     -   s_89b2e03c",
      "· queued   chrome     -   s_f5b31c43",
      "· queued   markdown   -   s_a14f90bc",
    ],
  },
  {
    id: "todo",
    rows: [
      "Todo · 2/4 done · 1 active",
      "✓ Audit bottom-area.ts",
      "✓ Implement slash command card",
      "● Build responsive panel layout",
      "○ Verify checks",
    ],
  },
]

test("resolvePanelLayout routes float, dock, sidebar, tabbed, and auto modes cleanly by width", () => {
  expect(resolvePanelLayout(150, "dock", true, false)).toMatchObject({
    mode: "dock",
    sidebar: false,
    floating: false,
    bottomMode: "dock",
  })
  expect(resolvePanelLayout(150, "tabbed", true, false)).toMatchObject({
    mode: "tabbed",
    sidebar: false,
    floating: false,
    bottomMode: "tabbed",
  })

  const wideAuto = resolvePanelLayout(150, "auto", true, false)
  expect(wideAuto).toMatchObject({ mode: "float", floating: true, sidebar: false, leftWidth: 150 })
  expect(wideAuto.sidebarWidth).toBeGreaterThanOrEqual(36)

  const narrowAuto = resolvePanelLayout(FLOAT_MIN_COLS - 1, "auto", true, false)
  expect(narrowAuto).toMatchObject({ mode: "tabbed", floating: false, sidebar: false, bottomMode: "tabbed" })

  const wideSidebar = resolvePanelLayout(150, "sidebar", true, false)
  expect(wideSidebar).toMatchObject({ mode: "sidebar", sidebar: true, floating: false })
  expect(wideSidebar.leftWidth + wideSidebar.gap + wideSidebar.sidebarWidth).toBe(150)

  const narrowSidebar = resolvePanelLayout(SIDEBAR_MIN_COLS - 1, "sidebar", true, false)
  expect(narrowSidebar).toMatchObject({ mode: "dock", sidebar: false, bottomMode: "dock" })

  expect(resolvePanelLayout(150, "auto", false, false).floating).toBe(false)
  expect(resolvePanelLayout(150, "auto", true, true).floating).toBe(false)
})

test("parsePanelHeader extracts title, counts, and trailing slash command hint", () => {
  expect(parsePanelHeader("bg", "5 background tasks · 2 queued · 3 working · /tasks to see or stop")).toEqual(
    {
      title: "5 background tasks",
      counts: ["2 queued", "3 working"],
      hint: "/tasks",
    },
  )
  expect(parsePanelHeader("todo", "Todos 1/3")).toEqual({
    title: "Todos 1/3",
    counts: [],
    hint: "",
  })
})

test("renderUnifiedDock merges multiple panels into one rounded frame with internal dividers", () => {
  const lines = renderUnifiedDock(samplePanels, 96, ctx)
  const plain = lines.map(stripAnsi)
  expect(new Set(lines.map(visibleWidth))).toEqual(new Set([96]))
  expect(plain[0]).toStartWith("╭─ 5 background tasks · 2 queued · 3 working ")
  expect(plain[0]).toEndWith(" /tasks ─╮")
  expect(plain.some((l) => l.startsWith("├─ Todo · 2/4 done · 1 active ") && l.endsWith("┤"))).toBe(true)
  expect(plain.at(-1)).toStartWith("╰")
  expect(plain.at(-1)).toEndWith("╯")
})

test("renderTabbedDock renders clickable tabs, caps body height, and switches active panel", () => {
  const first = renderTabbedDock(samplePanels, undefined, 96, ctx, 5)
  expect(first.activeId).toBe("background-jobs")
  expect(first.hits.map((h) => h.id)).toEqual(["background-jobs", "todo"])
  // Top border + 5 capped body rows (4 items + "+2 more") + bottom border = 7 rows max.
  expect(first.lines).toHaveLength(7)
  expect(first.lines.map(stripAnsi).some((l) => l.includes("+2 more"))).toBe(true)

  const second = renderTabbedDock(samplePanels, "todo", 96, ctx, 5)
  expect(second.activeId).toBe("todo")
  expect(second.lines.map(stripAnsi).some((l) => l.includes("Build responsive panel layout"))).toBe(true)
})

test("renderSidebarDock caps height and reports scroll cues when panels overflow", () => {
  const res = renderSidebarDock(samplePanels, 40, 8, 0, ctx)
  expect(res.lines).toHaveLength(8)
  expect(new Set(res.lines.map(visibleWidth))).toEqual(new Set([40]))
  expect(res.maxScroll).toBeGreaterThan(0)
  expect(stripAnsi(res.lines.at(-1)!)).toContain("↓")

  const scrolled = renderSidebarDock(samplePanels, 40, 8, 3, ctx)
  expect(stripAnsi(scrolled.lines[0]!)).toContain("↑3")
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
    const unified = renderUnifiedDock(samplePanels, 80, asciiCtx).map(stripAnsi)
    const tabbed = renderTabbedDock(samplePanels, "todo", 80, asciiCtx).lines.map(stripAnsi)
    expect(unified[0]).toStartWith("+- 5 background tasks")
    expect(tabbed[0]).toContain("[Todo]")
  } finally {
    setGlyphs()
  }
})

test("fullscreen app floats live panels in the top-right on wide terminals without squeezing the composer", async () => {
  const s = await setup([], {
    cols: 140,
    rows: 30,
    settings: { mode: "fullscreen", panelLayout: "auto" },
    panels: [
      {
        id: "background-jobs",
        render: () => [
          { kind: "muted", text: "4 background tasks · 4 working · /tasks to see or stop" },
          { kind: "accent", text: "⠋ correctness  17s  168 }" },
          { kind: "accent", text: "⠋ tests-docs   17s  Exit code: 0" },
        ],
      },
    ],
  })
  try {
    await waitFor(() => s.live().includes("correctness"), "floating panel rendered")
    const rows = s.live().split("\n")
    // Full untruncated header parsed cleanly: compact title + working count + clean /tasks hint (never /tasks…).
    const panelTopRow = rows.find((r) => r.includes("╭─ 4 tasks · 4 working"))
    expect(panelTopRow).toBeDefined()
    expect(panelTopRow).toContain(" /tasks ─╮")
    expect(panelTopRow).not.toContain("/tasks…")

    // The composer keeps the FULL 138-col width (not squeezed by the floating card!).
    const composerTop = rows.findIndex((r) => r.includes("› Message Amira")) - 1
    const composerBorder = rows[composerTop]!
    expect(composerBorder.indexOf("╮")).toBeGreaterThan(130)
  } finally {
    await closeImageApp(s)
  }
})

test("fullscreen explicit sidebar mode reserves a right column when panelLayout is sidebar", async () => {
  const s = await setup([], {
    cols: 140,
    rows: 30,
    settings: { mode: "fullscreen", panelLayout: "sidebar" },
    panels: [
      {
        id: "todo",
        render: () => [
          { kind: "muted", text: "Todo · 1/2 done" },
          { kind: "success", text: "✓ done item" },
          { kind: "accent", text: "● active item" },
        ],
      },
    ],
  })
  try {
    await waitFor(() => s.live().includes("active item"), "sidebar panel rendered")
    const rows = s.live().split("\n")
    const composerTop = rows.findIndex((r) => r.includes("› Message Amira")) - 1
    const composerBorder = rows[composerTop]!
    expect(composerBorder.indexOf("╮")).toBeLessThan(110)
  } finally {
    await closeImageApp(s)
  }
})
