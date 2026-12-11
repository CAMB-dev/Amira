import {
  bold,
  compose,
  type Glyphs,
  type StyleFn,
  type Theme,
  truncateToWidth,
  visibleWidth,
} from "@amira/tui-kit"
import { asciiGlyphs, glyphs, viewEllipsis } from "../glyphs.ts"
import { type CopyRow, sliceCells } from "../text-selection.ts"

/**
 * The rounded hairline card slash commands and answered questions share: a title in the top
 * border, `│ … │` content rows spanning the whole content width (so the right edge lines up
 * with the composer's), and plain-text copy and search that skip the frame.
 */

export interface CardRow {
  kind: "text" | "header-rule" | "total-rule" | "blank"
  /** Styled text of a `text` row. */
  text: string
  width: number
}

export interface CardMeta {
  framed: boolean
  frameWidth: number
  headerEnd: number
  rows: readonly ("border" | "rule" | "content")[]
  /** Unboxed results: where each row's copyable text starts (after `/cmd · ` on the first). */
  copy?: readonly CopyRow[]
}

const cardMeta = new WeakMap<readonly string[], CardMeta>()

/** How rendered rows were laid out, for copy and search; undefined for rows not drawn as a card. */
export function cardMetaOf(lines: readonly string[]): CardMeta | undefined {
  return cardMeta.get(lines)
}

export function setCardMeta(lines: readonly string[], meta: CardMeta): void {
  cardMeta.set(lines, meta)
}

/** Narrower than this, a card's frame takes more room than its content: callers draw plain rows. */
export const MIN_CARD_WIDTH = 20

export function isStyled(theme: Theme): boolean {
  return theme.accent("x") !== "x"
}

/** Bold only where the theme has styles at all, so no-colour themes stay plain. */
export function maybeBold(theme: Theme, style: StyleFn): StyleFn {
  return isStyled(theme) ? compose(bold, style) : style
}

/** `styled` padded with spaces to `target` cells, or cut to it with an ellipsis. */
export function padCells(styled: string, target: number): string {
  const w = visibleWidth(styled)
  if (w >= target) return truncateToWidth(styled, target, viewEllipsis())
  return styled + " ".repeat(target - w)
}

export interface CardFrame {
  /** The styled title embedded in the top border, `headerWidth` cells wide. */
  header: string
  headerWidth: number
  rows: readonly CardRow[]
  borderStyle: StyleFn
  /** The whole content width; the card spans all of it. */
  width: number
  /** The theme's glyphs, for its own box corners. */
  glyphs?: Glyphs
  /** Styled text near the right end of the top border (a turn's clock), `width` cells wide. */
  right?: { text: string; width: number }
}

/** Columns a card leaves for its content rows: `│ ` + inner + ` │`. */
export function cardInnerWidth(width: number): number {
  return Math.max(1, width - 4)
}

/**
 * The card's rows: `╭─ title ───╮`, then each row inside `│ … │`, then `╰───╯`. A header too wide
 * for the border must be fitted by the caller (at most `width - 6` cells).
 */
export function renderCardFrame(frame: CardFrame): string[] {
  const g = frame.glyphs ?? glyphs
  const tl = g.boxTopLeft ?? glyphs.boxTopLeft
  const tr = g.boxTopRight ?? glyphs.boxTopRight
  const bl = g.boxBottomLeft ?? glyphs.boxBottomLeft
  const br = g.boxBottomRight ?? glyphs.boxBottomRight
  const hRule = glyphs.rule
  const ascii = asciiGlyphs()
  const vBar = ascii ? "|" : "│"
  const dashRule = ascii ? "-" : "┄"
  const { borderStyle, header, headerWidth } = frame
  const innerWidth = cardInnerWidth(frame.width)
  const frameWidth = innerWidth + 4

  // tl + hRule + " " + header + " " + fill + tr; a right-hand label sits two cells in from the corner.
  const right =
    frame.right && frameWidth - 5 - headerWidth - frame.right.width - 3 >= 1 ? frame.right : undefined
  const rightPart = right ? ` ${right.text} ${borderStyle(hRule)}` : ""
  const rightW = right ? right.width + 3 : 0
  const topFill = Math.max(1, frameWidth - 5 - headerWidth - rightW)

  const tail = right
    ? `${borderStyle(hRule.repeat(topFill))}${rightPart}${borderStyle(tr)}`
    : borderStyle(`${hRule.repeat(topFill)}${tr}`)
  const lines: string[] = [`${borderStyle(`${tl}${hRule}`)} ${header} ${tail}`]
  const rowKinds: ("border" | "rule" | "content")[] = ["border"]
  for (const row of frame.rows) {
    if (row.kind === "header-rule") {
      lines.push(`${borderStyle(vBar)} ${borderStyle(hRule.repeat(innerWidth))} ${borderStyle(vBar)}`)
      rowKinds.push("rule")
    } else if (row.kind === "total-rule") {
      lines.push(`${borderStyle(vBar)} ${borderStyle(dashRule.repeat(innerWidth))} ${borderStyle(vBar)}`)
      rowKinds.push("rule")
    } else if (row.kind === "blank") {
      lines.push(`${borderStyle(vBar)}${" ".repeat(innerWidth + 2)}${borderStyle(vBar)}`)
      rowKinds.push("content")
    } else {
      lines.push(`${borderStyle(vBar)} ${padCells(row.text, innerWidth)} ${borderStyle(vBar)}`)
      rowKinds.push("content")
    }
  }
  lines.push(borderStyle(`${bl}${hRule.repeat(frameWidth - 2)}${br}`))
  rowKinds.push("border")
  cardMeta.set(lines, { framed: true, frameWidth, headerEnd: 3 + headerWidth, rows: rowKinds })
  return lines
}

/** A framed card's content row, without its `│ ` and ` │`. */
function innerRow(row: string, meta: CardMeta): CopyRow {
  const innerRight = Math.max(2, meta.frameWidth - 2)
  const inner = sliceCells(row, 2, innerRight).trimEnd()
  return { from: 2, to: 2 + visibleWidth(inner) }
}

/** What of a framed card's rows is copied: the text inside the frame, no borders or rules. */
export function cardCopyRows(plain: readonly string[], lines: readonly string[]): CopyRow[] | undefined {
  const meta = cardMeta.get(lines)
  if (!meta?.framed) return undefined
  return plain.map((row, i) => (meta.rows[i] === "content" ? innerRow(row, meta) : { from: 0, skip: true }))
}

/** What of a framed card's rows is searched: its title and the text inside the frame. */
export function cardSearchRows(plain: readonly string[], lines: readonly string[]): CopyRow[] | undefined {
  const meta = cardMeta.get(lines)
  if (!meta?.framed) return undefined
  return plain.map((row, i) => {
    if (i === 0) return { from: 3, to: meta.headerEnd }
    return meta.rows[i] === "content" ? innerRow(row, meta) : { from: 0, skip: true }
  })
}
