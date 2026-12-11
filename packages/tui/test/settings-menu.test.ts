import { describe, expect, test } from "bun:test"
import type { ShimmerEffect, TuiSettings } from "@amira/api"
import {
  defaultTheme,
  key,
  type MouseInput,
  type RenderContext,
  stripAnsi,
  textKey,
  visibleWidth,
} from "@amira/tui-kit"
import { SettingsView, type SettingsViewOptions } from "../src/settings-menu.ts"
import { type PreviewHit, renderSettingsFieldRows } from "../src/settings-preview.ts"
import { defaultEditableSettings, SETTINGS_FIELDS } from "../src/settings-schema.ts"
import { setup, waitFor } from "./app-harness.ts"

const ctx: RenderContext = { theme: defaultTheme, color: true, rows: 36 }
const BOLD = "\x1b[1m"
const INVERSE = "\x1b[7m"

function mouse(
  x: number,
  y: number,
  action: MouseInput["action"],
  button: MouseInput["button"] = "left",
): MouseInput {
  return { type: "mouse", x, y, action, button, ctrl: false, alt: false, shift: false }
}

function findCell(rows: string[], text: string, offset = 0, rowMatch?: string): { x: number; y: number } {
  const y = rows.findIndex((row) => {
    const plain = stripAnsi(row)
    return plain.includes(text) && (!rowMatch || plain.includes(rowMatch))
  })
  if (y === -1) throw new Error(`Target not found: ${text}\n${rows.map(stripAnsi).join("\n")}`)
  const plain = stripAnsi(rows[y]!)
  return { x: visibleWidth(plain.slice(0, plain.indexOf(text))) + offset, y }
}

function click(view: SettingsView, rows: string[], text: string, offset = 0, rowMatch?: string): void {
  const pt = findCell(rows, text, offset, rowMatch)
  view.handleInput(mouse(pt.x, pt.y, "press"))
  view.handleInput(mouse(pt.x, pt.y, "release"))
}

/** The row that contains `text`, ANSI intact. */
function rowWith(rows: string[], text: string): string {
  const row = rows.find((r) => stripAnsi(r).includes(text))
  if (!row) throw new Error(`Row not found: ${text}\n${rows.map(stripAnsi).join("\n")}`)
  return row
}

function makeView(over: Partial<SettingsViewOptions> = {}, viewport = { columns: 120, rows: 36 }) {
  const previews: { margin: number; panelLayout: string; tab: string; floating?: string }[] = []
  const saved: Partial<TuiSettings>[] = []
  let cancelled = 0
  const view = new SettingsView({
    initial: { margin: 1, marginRows: 0 },
    themeNames: ["amira", "amber", "burnt", "lavender", "mono", "ascii", "terminal"],
    viewport: () => viewport,
    now: () => 500,
    onPreview: (draft, mode) =>
      previews.push({
        margin: draft.margin,
        panelLayout: draft.panelLayout,
        tab: mode.tab,
        floating: mode.floating,
      }),
    onSave: (patch) => {
      saved.push(patch)
    },
    onCancel: () => {
      cancelled++
    },
    ...over,
  })
  return { view, previews, saved, cancelled: () => cancelled }
}

describe("SettingsView rendering", () => {
  test("tabs, fields and footer are plain text: no [ ] buttons, no inverse chips, no debug size", () => {
    const { view } = makeView()
    const rows = view.render(118, ctx)
    expect(rows).toHaveLength(36)
    const text = rows.map(stripAnsi).join("\n")
    expect(text).toContain("Layout · Theme · Behavior · Alerts")
    expect(text).toContain("1-4 · tab switch")
    expect(text).not.toContain("[ ")
    expect(text).not.toContain("click tabs")
    expect(text).not.toMatch(/margin \d+, rows \d+/)
    expect(rows.join("")).not.toContain(INVERSE)
    // Every row fills the frame exactly.
    for (const row of rows) expect(visibleWidth(row)).toBe(118)
    // The top border carries only the title.
    expect(stripAnsi(rows[0]!)).toMatch(/^╭─ Settings ─+╮$/)
  })

  test("the active tab is accent bold underlined; the others are muted", () => {
    const { view } = makeView()
    view.handleInput(textKey("2"))
    const tabRow = view.render(118, ctx)[1]!
    expect(tabRow).toContain(`\x1b[4m${BOLD}${defaultTheme.accent("Theme")}`)
    expect(tabRow).toContain(defaultTheme.muted("Layout"))
  })

  test("choice and number fields show only the current value as ‹ value ›", () => {
    const { view } = makeView()
    view.handleInput(key("down"))
    view.handleInput(key("down"))
    const rows = view.render(118, ctx)
    const plain = rows.map(stripAnsi)
    expect(plain.find((r) => r.includes("Side margin  "))).toMatch(/ {3}Side margin {8}‹ 1 › {3}118 cols/)
    expect(plain.find((r) => r.includes("Live panels"))).toMatch(
      /› Live panels {8}‹ auto › {3}float on wide terminals, tabs under 120 cols/,
    )
    expect(plain.join("\n")).not.toContain("float · dock")
    // Focused row: pointer and label and value accent bold; unfocused rows plain.
    const focused = rowWith(rows, "Live panels")
    expect(focused).toContain(`${BOLD}${defaultTheme.accent("›")}`)
    expect(focused).toContain(`${BOLD}${defaultTheme.accent("Live panels")}`)
    expect(focused).toContain(`${BOLD}${defaultTheme.accent("auto")}`)
    expect(rowWith(rows, "Side margin")).not.toContain(BOLD)
  })

  test("toggles read ‹ on › / ‹ off › with the default spelled the same way", () => {
    const { view } = makeView()
    view.handleInput(textKey("3"))
    view.handleInput(key("down"))
    view.handleInput(key("down"))
    const text = view.render(118, ctx).map(stripAnsi).join("\n")
    expect(text).toContain("Token speed        ‹ on ›")
    expect(text).toContain("(Default: on)")
    expect(text).not.toContain("(Default: true)")
  })

  test("the layout preview pluralises cells and rows", () => {
    const { view } = makeView()
    let text = view.render(118, ctx).map(stripAnsi).join("\n")
    expect(text).toContain("Side margin: 1 cell · Top/bottom: 0 rows")
    view.handleInput(key("right"))
    view.handleInput(key("down"))
    view.handleInput(key("right"))
    text = view.render(118, ctx).map(stripAnsi).join("\n")
    expect(text).toContain("Side margin: 2 cells · Top/bottom: 1 row ·")
    expect(text).toContain("top padding: 1 row ")
  })

  test("footer hints are bold-key style and list the keys that replaced the buttons", () => {
    const { view } = makeView()
    const rows = view.render(118, ctx)
    const footer = rows.at(-2)!
    expect(stripAnsi(footer)).toContain(
      "↑↓ field · ←→ change · p preview on chat · r reset tab · d defaults · enter save · esc cancel",
    )
    expect(footer).toContain(`${BOLD}${defaultTheme.fg2("enter")}`)
    expect(footer).toContain(defaultTheme.muted(" save"))
    // Behavior has no preview, so no `p` hint there.
    view.handleInput(textKey("3"))
    expect(stripAnsi(view.render(118, ctx).at(-2)!)).not.toContain("preview on chat")
  })

  test("section titles share one plain style across tabs", () => {
    const { view } = makeView()
    const titleOf = (text: string) => rowWith(view.render(118, ctx), text)
    expect(titleOf("Layout Preview")).toContain(defaultTheme.text("Layout Preview"))
    view.handleInput(textKey("3"))
    expect(titleOf("Behavior & Input")).toContain(defaultTheme.text("Behavior & Input"))
    expect(titleOf("Behavior & Input")).not.toContain(BOLD)
  })

  test("the Theme preview frame stays aligned around the two-cell ⚠️ warning glyph", () => {
    const { view } = makeView({ initialSection: "appearance" })
    const rows = view.render(118, ctx)
    const warnRow = rows.find((r) => stripAnsi(r).includes("warn"))!
    expect(stripAnsi(warnRow)).toContain("⚠️ warn")
    for (const row of rows) expect(visibleWidth(row)).toBe(118)
    // The inner preview box's right edge sits in the same column on every preview row.
    const plain = rows.map(stripAnsi).slice(6, 11)
    const edges = new Set(plain.map((r) => visibleWidth(r.slice(0, r.lastIndexOf("│", r.length - 2)))))
    expect(edges.size).toBe(1)
  })

  test("the preview stage shrinks, then hides, when the terminal is small or narrow", () => {
    const { view } = makeView({}, { columns: 64, rows: 24 })
    let text = view
      .render(64, { ...ctx, rows: 24 })
      .map(stripAnsi)
      .join("\n")
    expect(text).toContain("Layout Preview")
    expect(text).toContain("Side margin: 1 cell")
    // Short: the help line and fields win over the preview's second row.
    text = view
      .render(64, { ...ctx, rows: 18 })
      .map(stripAnsi)
      .join("\n")
    expect(text).not.toContain("Side margin: 1 cell")
    expect(text).toContain("Shell preview")
    // Narrow: no preview at all.
    const narrow = view.render(50, { ...ctx, rows: 24 }).map(stripAnsi)
    expect(narrow.join("\n")).not.toContain("Layout Preview")
    expect(narrow.join("\n")).toContain("Shell preview")
    for (const row of narrow) expect(visibleWidth(row)).toBe(50)
  })

  test("the footer is rule, hints, border with no blank row between", () => {
    const { view } = makeView()
    const rows = view.render(118, ctx).map(stripAnsi)
    expect(rows.at(-3)).toMatch(/^├─+┤$/)
    expect(rows.at(-2)).toContain("enter save")
    expect(rows.at(-1)).toMatch(/^╰─+╯$/)
  })

  test("on a short terminal the title block goes first, so all Alerts fields and help fit", () => {
    const { view } = makeView({ initialSection: "alerts" }, { columns: 64, rows: 13 })
    view.handleInput(key("up"))
    const text = view
      .render(64, { ...ctx, rows: 13 })
      .map(stripAnsi)
      .join("\n")
    for (const label of ["Terminal bell", "Desktop notify", "Window title"]) expect(text).toContain(label)
    expect(text).toContain("› Taskbar progress")
    expect(text).toContain("(OSC 9;4)")
    expect(text).not.toContain("Alerts &")
  })

  test("when the fields alone overflow, the focused one scrolls into view and stays clickable", () => {
    const { view } = makeView({ initialSection: "alerts" }, { columns: 64, rows: 9 })
    const short = { ...ctx, rows: 9 }
    view.handleInput(key("up"))
    const rows = view.render(64, short)
    expect(rows).toHaveLength(9)
    const plain = rows.map(stripAnsi)
    expect(plain.find((r) => r.includes("Taskbar progress"))).toContain("› Taskbar progress")
    expect(plain.join("\n")).not.toContain("Terminal bell")
    expect(plain.at(-2)).toContain("enter save")
    // The visible arrow still toggles the field it sits on.
    click(view, rows, "‹", 0, "Taskbar progress")
    expect(view.draft.progress).toBe(!defaultEditableSettings().progress)
    // Back to the first field: the list scrolls back to the top.
    for (let i = 0; i < 3; i++) view.handleInput(key("up"))
    const top = view.render(64, short).map(stripAnsi)
    expect(top[3]).toContain("› Terminal bell")
    click(view, view.render(64, short), "‹", 0, "Terminal bell")
    expect(view.draft.bell).toBe(!defaultEditableSettings().bell)
  })

  test("help text cut for room ends with an ellipsis, not mid-sentence", () => {
    const { view } = makeView({}, { columns: 40, rows: 13 })
    const rows = view.render(40, { ...ctx, rows: 13 }).map(stripAnsi)
    const body = rows.slice(3, -3).map((r) => r.slice(1, -1).trimEnd())
    expect(body.filter((r) => r.trim())).toHaveLength(6)
    expect(body.at(-1)).toMatch(/…$/)
    expect(body.at(-1)).not.toContain("(Default: 1)")
  })

  test("a label * marks unsaved changes, not values that differ from the default", () => {
    const { view } = makeView({ initial: { theme: "amber", images: "on" } })
    view.handleInput(textKey("2"))
    let text = view.render(118, ctx).map(stripAnsi).join("\n")
    expect(text).not.toContain("Theme*")
    expect(text).not.toMatch(/Inline images\*/)
    expect(text).not.toContain("unsaved")
    view.handleInput(key("right"))
    text = view.render(118, ctx).map(stripAnsi).join("\n")
    expect(text).toContain("Theme*")
    expect(text).toMatch(/Theme\* +‹/)
    expect(text).toContain("unsaved")
  })

  test("the value column stays put when switching tabs", () => {
    const { view } = makeView()
    const valueCol = () => {
      const rows = view.render(118, ctx).map(stripAnsi)
      return new Set(rows.filter((r) => /^│ [› ] \S.* ‹ /.test(r)).map((r) => r.indexOf("‹")))
    }
    const cols = new Set<number>()
    for (const tab of ["1", "2", "3", "4"]) {
      view.handleInput(textKey(tab))
      for (const col of valueCol()) cols.add(col)
    }
    expect(cols.size).toBe(1)
  })
})

describe("renderSettingsFieldRows", () => {
  test("arrow and value targets follow a label longer than the label column", () => {
    const base = SETTINGS_FIELDS.find((f) => f.key === "bell")!
    const field = { ...base, label: "A much longer field label" }
    const draft = defaultEditableSettings()
    const targets: PreviewHit<unknown>[] = []
    const [line] = renderSettingsFieldRows({
      fields: [field],
      draft,
      saved: { ...draft, bell: !draft.bell },
      fieldFocus: 0,
      optionsOf: () => [],
      inner: 80,
      vp: { columns: 80, rows: 24 },
      ctx,
      ascii: false,
      startY: 0,
      addTarget: (hit) => targets.push(hit),
    })
    const plain = stripAnsi(line!)
    expect(plain).toContain("A much longer field label*")
    const prev = targets.find((t) => t.id === "ctrl:0:prev")!
    const next = targets.find((t) => t.id === "ctrl:0:next")!
    expect(plain[prev.x]).toBe("‹")
    expect(plain[next.x]).toBe("›")
  })
})

describe("SettingsView keys and pointer", () => {
  test("left/right cycle a choice with wrap-around and preview live", () => {
    const { view, previews } = makeView()
    view.handleInput(key("down"))
    view.handleInput(key("down"))
    view.handleInput(key("right"))
    expect(view.draft.panelLayout).toBe("float")
    expect(previews.at(-1)).toMatchObject({ panelLayout: "float", tab: "layout" })
    view.handleInput(key("left"))
    view.handleInput(key("left"))
    expect(view.draft.panelLayout).toBe("sidebar")
    const text = view.render(118, ctx).map(stripAnsi).join("\n")
    expect(text).toContain("‹ sidebar ›   right-hand column on wide terminals")
    expect(text).toContain("Live panels*")
  })

  test("left/right step numbers and clamp at the bounds", () => {
    const { view } = makeView()
    view.handleInput(key("left"))
    view.handleInput(key("left"))
    expect(view.draft.margin).toBe(0)
    for (let i = 0; i < 20; i++) view.handleInput(key("right"))
    expect(view.draft.margin).toBe(12)
  })

  test("r resets the tab, d restores all defaults, enter saves, esc cancels", () => {
    const { view, saved, cancelled } = makeView()
    view.handleInput(key("right"))
    view.handleInput(textKey("2"))
    view.handleInput(key("right"))
    expect(view.draft.theme).toBe("amber")
    view.handleInput(textKey("r"))
    expect(view.draft.theme).toBe("amira")
    expect(view.draft.margin).toBe(2)
    view.handleInput(textKey("d"))
    expect(view.draft.margin).toBe(1)
    expect(view.dirty).toBe(false)
    view.handleInput(key("right"))
    view.handleInput(key("enter"))
    expect(saved).toEqual([{ theme: "amber" }])
    expect(cancelled()).toBe(0)

    const other = makeView()
    other.view.handleInput(key("escape"))
    expect(other.cancelled()).toBe(1)
  })

  test("clicking a tab word, the arrows, the value and the footer hints act", () => {
    const { view, saved } = makeView()
    let rows = view.render(118, ctx)
    click(view, rows, "Theme", 1, "Behavior")
    expect(view.activeTab).toBe("appearance")
    rows = view.render(118, ctx)
    click(view, rows, "amira ›", 6)
    expect(view.draft.theme).toBe("amber")
    rows = view.render(118, ctx)
    click(view, rows, "‹", 0, "Appearance")
    expect(view.draft.themeVariant).toBe("light")
    rows = view.render(118, ctx)
    click(view, rows, "auto", 1, "Inline images")
    expect(view.draft.images).toBe("on")

    rows = view.render(118, ctx)
    click(view, rows, "Layout", 1, "Behavior")
    rows = view.render(118, ctx)
    click(view, rows, "1 ›", 2, "Side margin  ")
    expect(view.draft.margin).toBe(2)

    rows = view.render(118, ctx)
    click(view, rows, "r reset tab", 0)
    expect(view.draft.margin).toBe(1)
    rows = view.render(118, ctx)
    click(view, rows, "enter save", 0)
    expect(saved).toEqual([{ theme: "amber", themeVariant: "light", images: "on" }])
  })
})

describe("SettingsView floating preview", () => {
  test("p opens the live card; esc reverts, enter keeps; the card has key hints, not buttons", () => {
    const { view, saved } = makeView({ initial: { margin: 2, marginRows: 0 } })
    let rows = view.render(118, ctx)
    click(view, rows, "p live preview on chat", 0)
    expect(view.floatingPreview).toBe("layout")
    expect(view.overlayCardSpec(120, ctx)).toEqual({ width: 72, live: true })

    rows = view.render(120, ctx)
    expect(rows[0]).toBe("")
    expect(rows.at(-1)).toBe("")
    const cardText = rows.map(stripAnsi).join("\n")
    expect(cardText).toContain("Layout Preview")
    expect(cardText).toContain("enter ok · esc cancel")
    expect(cardText).not.toContain("[ ")
    expect(rows.join("")).not.toContain(INVERSE)

    for (let i = 0; i < 6; i++) view.handleInput(key("right"))
    expect(view.draft.margin).toBe(8)
    rows = view.render(120, ctx)
    click(view, rows, "esc cancel", 0)
    expect(view.floatingPreview).toBeUndefined()
    expect(view.draft.margin).toBe(2)

    view.handleInput(textKey("p"))
    expect(view.floatingPreview).toBe("layout")
    for (let i = 0; i < 4; i++) view.handleInput(key("right"))
    view.handleInput(key("down"))
    view.handleInput(key("right"))
    rows = view.render(120, ctx)
    click(view, rows, "enter ok", 0)
    expect(view.floatingPreview).toBeUndefined()
    expect(view.draft.margin).toBe(6)
    expect(view.draft.marginRows).toBe(1)

    view.handleInput(key("enter"))
    expect(saved).toEqual([{ margin: 6, marginRows: 1 }])
  })
})

test("/settings fullscreen tabs + translucent centered Layout preview updates real dimmed chat live", async () => {
  const savedSettings: Partial<TuiSettings>[] = []
  const savedThemes: { name: string; variant: string; shimmer?: ShimmerEffect }[] = []
  const app = await setup([], {
    commands: [],
    tuiCommands: true,
    cols: 110,
    rows: 34,
    settings: { margin: 1, marginRows: 0, theme: "dark", colorDepth: "truecolor" },
    saveTheme: (name, variant, shimmer) => {
      savedThemes.push({ name, variant, shimmer })
    },
    saveTuiSettings: (patch) => {
      savedSettings.push(patch)
    },
  })
  const RIGHT = "\x1b[C"
  const clickText = (text: string, rowMatch?: string, offset = 1) => {
    const y = app.screen.lines.findIndex(
      (line) => line.includes(text) && (!rowMatch || line.includes(rowMatch)),
    )
    expect(y).toBeGreaterThanOrEqual(0)
    const x = app.screen.lines[y]!.indexOf(text) + offset
    app.terminal.send(`\x1b[<0;${x + 1};${y + 1}M\x1b[<0;${x + 1};${y + 1}m`)
  }
  const chatHeaderIndent = () => {
    const headerRow = app.screen.lines[0]!
    // Header text starts 2 cells in from the content edge (CONTENT_INSET), so margin = firstNonSpace - 2.
    return headerRow.search(/\S/) - 2
  }
  try {
    // 1. Open fullscreen /settings: fills the screen with plain-text tabs and the inline preview.
    app.terminal.send("/settings\r")
    await waitFor(
      () => app.live().includes("Layout · Theme") && app.live().includes("Layout Preview"),
      "fullscreen settings opened",
    )

    // 2. Click the preview hint -> centered floating card over the real dimmed conversation.
    clickText("live preview on chat")
    await waitFor(
      () => app.live().includes("enter ok") && app.screen.lines[0]!.trim().length > 0,
      "translucent floating layout preview opened over real chat",
    )
    expect(chatHeaderIndent()).toBe(1)

    // 3. Step the margin to 6 -> the real background conversation shifts live.
    app.terminal.send(RIGHT.repeat(5))
    await waitFor(() => chatHeaderIndent() === 6, "live background conversation shifted to margin=6")

    // 4. Click "esc cancel" in the card -> margin reverts and the fullscreen menu returns.
    clickText("esc cancel")
    await waitFor(
      () => app.live().includes("Layout · Theme") && !app.live().includes("unsaved"),
      "returned to fullscreen settings after cancel",
    )

    // 5. Re-open via 'p', step to 4, confirm with "enter ok".
    app.terminal.send("p")
    await waitFor(() => app.live().includes("enter ok"), "re-opened floating layout preview")
    expect(chatHeaderIndent()).toBe(1)
    app.terminal.send(RIGHT.repeat(3))
    await waitFor(() => chatHeaderIndent() === 4, "live background shifted to margin=4")
    clickText("enter ok")
    await waitFor(() => app.live().includes("unsaved"), "returned to fullscreen settings after OK")

    // 6. Theme tab, cycle Appearance to light, save with "enter save".
    clickText("Theme", "Behavior")
    await waitFor(() => app.live().includes("Theme Preview"), "switched to Theme tab")
    clickText("dark ›", "Appearance", 5)
    clickText("enter save")
    await waitFor(() => savedThemes.length === 1 && savedSettings.length === 1, "saved theme and layout")
    expect(savedThemes[0]).toEqual({ name: "amira", variant: "light", shimmer: undefined })
    expect(savedSettings[0]).toEqual({ margin: 4 })
  } finally {
    app.terminal.send("\x03\x03\x03")
    await app.exited
  }
})

test("the panel style help names the fold key by its action, not a fixed key", () => {
  const field = SETTINGS_FIELDS.find((f) => f.key === "panelStyle")!
  expect(field.description).toContain("panels.toggle")
  expect(field.description).not.toMatch(/until Ctrl\+T/)
})
