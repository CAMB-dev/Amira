import { expect, test } from "bun:test"
import type { UiCard, UiEvent, UiNode } from "@amira/api"
import { key, type MouseInput, monoTheme, stripAnsi, visibleWidth } from "@amira/tui-kit"
import ascii from "../../../cli/themes/ascii.json"
import { glyphs, setGlyphs } from "../../src/glyphs.ts"
import { layoutCards } from "../../src/ui-runtime/cards.ts"
import { UiRuntime } from "../../src/ui-runtime/runtime.ts"
import { renderViewLines } from "../../src/view-lines.ts"

const card = (key: string, group?: string): UiCard => ({
  key,
  title: key,
  lines: [[{ kind: "text", text: `${key} body` }]],
  ...(group !== undefined ? { group } : {}),
})
const wall = (items: UiCard[], extra: Partial<Extract<UiNode, { type: "cards" }>> = {}): UiNode => ({
  type: "cards",
  id: "wall",
  items,
  minWidth: 14,
  ...extra,
})
const mouse = (action: MouseInput["action"], x: number, y: number): MouseInput => ({
  type: "mouse",
  action,
  button: "left",
  x,
  y,
  shift: false,
  alt: false,
  ctrl: false,
})

function setup(node: UiNode, width = 46, height = 12) {
  const events: UiEvent[] = []
  const runtime = new UiRuntime((event) => events.push(event))
  const render = (next = node, w = width) =>
    runtime.render(next, w, height, monoTheme, (ls, size) => renderViewLines(ls, monoTheme, size))
  const plain = (next = node, w = width) => render(next, w).map((l) => stripAnsi(l).trimEnd())
  render()
  return {
    runtime,
    events,
    render,
    plain,
    press: (name: string) => {
      runtime.handleInput(key(name))
      render()
    },
  }
}

test("columns follow the width, one when narrow, and groups start rows under their heading", () => {
  const items = [card("a", "One"), card("b", "Two"), card("c", "Two"), card("d", "Two"), card("add")]
  const node = wall(items) as Extract<UiNode, { type: "cards" }>
  expect(layoutCards(node, 46).columns).toBe(3)
  expect(layoutCards(node, 30).columns).toBe(2)
  expect(layoutCards(node, 20).columns).toBe(1)
  expect(layoutCards({ ...node, maxColumns: 2 }, 200).columns).toBe(2)
  const layout = layoutCards(node, 46)
  expect(layout.rows).toEqual([[0], [1, 2, 3], [4]])
  expect(layout.lines.filter((l) => "heading" in l)).toEqual([{ heading: "One" }, { heading: "Two" }])
  const s = setup(wall(items), 46, 14)
  const rows = s.plain()
  expect(rows[0]).toMatch(/^One ─+$/)
  // 46 cells: three 14-cell cards with a cell between them.
  expect(rows[1]).toBe("┏ › a ━━━━━━━┓")
  expect(rows[2]).toBe("┃ a body     ┃")
  expect(rows[4]).toMatch(/^Two ─+$/)
  expect(rows[5]).toBe("╭ b ─────────╮ ╭ c ─────────╮ ╭ d ─────────╮")
  expect(rows.every((r) => visibleWidth(r) <= 46)).toBe(true)
})

test("arrows move between cards keeping the column, Enter activates, and the selection scrolls into view", () => {
  const items = [card("a", "One"), card("b", "Two"), card("c", "Two"), card("d", "Two"), card("e", "Two")]
  const s = setup(wall(items), 46, 8)
  expect(s.runtime.state.selected.wall).toBe("a")
  s.press("down")
  expect(s.runtime.state.selected.wall).toBe("b")
  s.press("right")
  s.press("right")
  expect(s.runtime.state.selected.wall).toBe("d")
  s.press("down")
  expect(s.runtime.state.selected.wall).toBe("e")
  // e sits below the 8-row viewport: the wall scrolled to it.
  expect(s.runtime.state.scroll.wall!.top).toBeGreaterThan(0)
  expect(s.plain().some((r) => r.includes("› e"))).toBe(true)
  s.press("up")
  expect(s.runtime.state.selected.wall).toBe("b")
  s.press("up")
  expect(s.runtime.state.selected.wall).toBe("a")
  expect(s.runtime.state.scroll.wall!.top).toBe(0)
  s.press("enter")
  expect(s.events.at(-1)).toEqual({ type: "activate", id: "wall", key: "a" })
  expect(s.events.filter((e) => e.type === "select").map((e) => (e as { key: string }).key)).toEqual([
    "b",
    "c",
    "d",
    "e",
    "b",
    "a",
  ])
})

test("a wall opened on a card further down starts scrolled to it", () => {
  const items = Array.from({ length: 9 }, (_, i) => card(`p${i}`))
  const events: UiEvent[] = []
  const runtime = new UiRuntime((event) => events.push(event))
  runtime.setState({ selected: { wall: "p8" } })
  const rows = runtime
    .render(wall(items), 46, 8, monoTheme, (ls, size) => renderViewLines(ls, monoTheme, size))
    .map(stripAnsi)
  expect(rows.some((r) => r.includes("› p8"))).toBe(true)
})

test("clicking a card selects it and a double click opens it", () => {
  const s = setup(wall([card("a"), card("b"), card("c")]), 46, 6)
  s.runtime.handleInput(mouse("press", 20, 1))
  s.runtime.handleInput(mouse("release", 20, 1))
  expect(s.runtime.state.selected.wall).toBe("b")
  s.render()
  s.runtime.handleInput(mouse("press", 20, 1))
  s.runtime.handleInput(mouse("release", 20, 1))
  expect(s.events.at(-1)).toEqual({ type: "activate", id: "wall", key: "b" })
})

test("ASCII glyphs draw the cards with ASCII only and still mark the selection", () => {
  const before = { ...glyphs }
  try {
    setGlyphs(ascii.glyphs)
    const s = setup(wall([card("a"), card("b")]), 30, 4)
    const rows = s.plain()
    expect(rows.join("\n")).not.toMatch(/[^\p{ASCII}]/u)
    expect(rows[0]).toBe("+ > a -------+ + b ---------+")
    expect(rows[1]).toBe("| a body     | | b body     |")
  } finally {
    setGlyphs(before)
  }
})

test("PageDown and the wheel move the selection with the view, and a resize scrolls back to it", () => {
  const items = Array.from({ length: 9 }, (_, i) => card(`p${i}`))
  // One column at 14 cells: each card is three rows high.
  const s = setup(wall(items), 14, 6)
  expect(s.runtime.state.selected.wall).toBe("p0")
  s.press("pagedown")
  const after = s.runtime.state.selected.wall
  expect(after).not.toBe("p0")
  expect(s.plain().some((r) => r.includes(`› ${after}`))).toBe(true)
  s.runtime.handleInput({ ...mouse("wheel", 2, 2), button: "down" })
  s.render()
  const wheeled = s.runtime.state.selected.wall!
  expect(s.plain().some((r) => r.includes(`› ${wheeled}`))).toBe(true)
  // Wide, the last card sits near the top; narrowed to one column, the wall scrolls back to it.
  s.render(wall(items), 46)
  s.runtime.handleInput(key("end"))
  expect(s.plain(wall(items), 46).some((r) => r.includes("› p8"))).toBe(true)
  expect(s.plain(wall(items), 14).some((r) => r.includes("› p8"))).toBe(true)
})
