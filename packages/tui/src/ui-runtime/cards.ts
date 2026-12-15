import type { UiCard, UiNode } from "@amira/api"
import { bold, type Theme, themeToken, truncateToWidth, visibleWidth } from "@amira/tui-kit"
import { terminalText } from "../diff-view.ts"
import { glyphs, viewEllipsis } from "../glyphs.ts"
import { type SegmentRenderContext, segmentText } from "../view-lines.ts"
import { cells, fit } from "./layout.ts"

export type CardsNode = Extract<UiNode, { type: "cards" }>

/** One content row of the wall: a group heading, or one line of a row of cards. */
export type CardLine = { heading: string } | { row: number; line: number }

/** Where every card sits; computed once per frame and shared by painting, keys and pointer. */
export interface CardLayout {
  columns: number
  cardWidth: number
  cardHeight: number
  lines: CardLine[]
  /** Item indices of each visual row. */
  rows: number[][]
  /** Per item: its visual row, column, and first content line. */
  at: { row: number; column: number; top: number }[]
}

const GAP = 1

/** Columns by width (one when narrow); a group change starts a new row under its heading. */
export function layoutCards(node: CardsNode, width: number): CardLayout {
  const min = Math.max(12, cells(node.minWidth ?? 30))
  const most = Math.max(1, cells(node.maxColumns ?? 4))
  const columns = Math.max(1, Math.min(most, Math.floor((width + GAP) / (min + GAP))))
  const cardWidth = Math.max(1, Math.floor((width - GAP * (columns - 1)) / columns))
  const cardHeight = Math.max(0, ...node.items.map((i) => i.lines.length)) + 2
  const lines: CardLine[] = []
  const rows: number[][] = []
  const at: CardLayout["at"] = []
  let i = 0
  while (i < node.items.length) {
    const group = node.items[i]!.group ?? ""
    let end = i
    while (end < node.items.length && (node.items[end]!.group ?? "") === group) end++
    if (group) lines.push({ heading: group })
    for (let start = i; start < end; start += columns) {
      const row = rows.length
      const members: number[] = []
      const top = lines.length
      for (let k = start; k < Math.min(end, start + columns); k++) {
        at[k] = { row, column: k - start, top }
        members.push(k)
      }
      rows.push(members)
      for (let line = 0; line < cardHeight; line++) lines.push({ row, line })
    }
    i = end
  }
  return { columns, cardWidth, cardHeight, lines, rows, at }
}

/** The item a key moves to from `index`: left/right walk the order, up/down keep the column. */
export function moveCard(layout: CardLayout, index: number, key: string): number | undefined {
  const here = layout.at[index]
  if (!here) return layout.at.length ? 0 : undefined
  if (key === "left") return Math.max(0, index - 1)
  if (key === "right") return Math.min(layout.at.length - 1, index + 1)
  if (key === "home") return 0
  if (key === "end") return layout.at.length - 1
  if (key !== "up" && key !== "down") return undefined
  const row = layout.rows[here.row + (key === "up" ? -1 : 1)]
  if (!row) return index
  return row[Math.min(here.column, row.length - 1)]
}

/** The first and last content lines a selected card needs on screen (with its group heading). */
export function cardSpan(layout: CardLayout, index: number): { top: number; bottom: number } | undefined {
  const here = layout.at[index]
  if (!here) return
  const above = layout.lines[here.top - 1]
  const top = above && "heading" in above ? here.top - 1 : here.top
  return { top, bottom: here.top + layout.cardHeight - 1 }
}

export interface CardPaint {
  theme: Theme
  segments?: SegmentRenderContext
  /** Whether the host and this widget have keyboard focus. */
  focused: boolean
}

/** One line of one card, `width` cells wide. */
export function cardLine(
  item: UiCard,
  line: number,
  width: number,
  height: number,
  selected: boolean,
  paint: CardPaint,
): string {
  const { theme, segments } = paint
  const dim = themeToken(theme, "dim") ?? theme.border
  const color = selected ? (paint.focused ? theme.accent : dim) : theme.border
  if (width < 4) return " ".repeat(width)
  const strong = selected && paint.focused
  const rule = strong && glyphs.rule === "─" ? "━" : glyphs.rule
  const side = strong && glyphs.output === "│" ? "┃" : glyphs.output
  const corner = (value: string, normal: string, heavy: string) =>
    strong && value === normal ? heavy : value
  if (line === 0) {
    const titleText =
      typeof item.title === "string"
        ? theme.text(terminalText(item.title))
        : segmentText(item.title, theme, segments)
    const pointer = selected ? `${glyphs.pointer} ` : ""
    const title = `${selected ? color(pointer) : ""}${selected && paint.focused ? bold(titleText) : titleText}`
    const aside = item.aside?.length
      ? truncateToWidth(` ${segmentText(item.aside, theme, segments)} `, width - 4, viewEllipsis("…"))
      : ""
    const label = truncateToWidth(
      ` ${title} `,
      Math.max(0, width - 3 - visibleWidth(aside)),
      viewEllipsis("…"),
    )
    const fill = Math.max(0, width - 2 - visibleWidth(label) - visibleWidth(aside))
    return (
      color(corner(glyphs.boxTopLeft, "╭", "┏")) +
      label +
      color(rule.repeat(fill)) +
      aside +
      color(corner(glyphs.boxTopRight, "╮", "┓"))
    )
  }
  if (line === height - 1)
    return color(
      corner(glyphs.boxBottomLeft, "╰", "┗") +
        rule.repeat(width - 2) +
        corner(glyphs.boxBottomRight, "╯", "┛"),
    )
  const body = item.lines[line - 1]
  const text = body ? segmentText(body, theme, segments) : ""
  return `${color(side)} ${fit(text, width - 4)} ${color(side)}`
}

/** Content line `index` of the wall, `width` cells wide. */
export function wallLine(
  node: CardsNode,
  layout: CardLayout,
  index: number,
  width: number,
  selectedKey: string | undefined,
  paint: CardPaint,
): string {
  const entry = layout.lines[index]
  if (!entry) return ""
  if ("heading" in entry) {
    const dim = themeToken(paint.theme, "dim") ?? paint.theme.border
    const label = terminalText(entry.heading)
    return (
      paint.theme.muted(`${label} `) + dim(glyphs.rule.repeat(Math.max(0, width - visibleWidth(label) - 1)))
    )
  }
  const parts = layout.rows[entry.row]!.map((i) => {
    const item = node.items[i]!
    return cardLine(item, entry.line, layout.cardWidth, layout.cardHeight, item.key === selectedKey, paint)
  })
  return parts.join(" ".repeat(GAP))
}

/** The card under column `x` of content line `index`, if any. */
export function cardAt(layout: CardLayout, index: number, x: number): number | undefined {
  const entry = layout.lines[index]
  if (!entry || "heading" in entry) return
  const column = Math.floor(x / (layout.cardWidth + GAP))
  if (x - column * (layout.cardWidth + GAP) >= layout.cardWidth) return
  return layout.rows[entry.row]![column]
}
