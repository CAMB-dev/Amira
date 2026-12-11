import type { StatusTone } from "@amira/api"
import type { ResolvedStatusItem } from "@amira/host"
import {
  type RenderContext,
  type StyleFn,
  type Theme,
  themeToken,
  truncateToWidth,
  visibleWidth,
} from "@amira/tui-kit"
import { glyphs, viewEllipsis } from "./glyphs.ts"

/**
 * One item of the status: what extensions registered, or the UI's own (the input's hidden
 * rows). Higher `priority` stays longer when the line is too narrow; of equals, the later one
 * goes first.
 */
export type StatusEntry = ResolvedStatusItem

const separator = () => ` ${glyphs.separator} `

/** Fewest cells a lone item is cut to (its start and "…"); with less room it is left out. */
const MIN_CUT = 4

function toneStyle(tone: StatusTone, theme: Theme): StyleFn {
  switch (tone) {
    case "muted":
      return theme.muted
    case "accent":
      return theme.accent
    case "success":
      return theme.success
    case "warning":
      return theme.warning
    case "error":
      return theme.error
    default:
      return theme.text
  }
}

/** Cells a side takes: its texts and the separators between them; 0 when it is empty. */
const sideWidth = (xs: readonly StatusEntry[]) =>
  xs.reduce((n, x, i) => n + visibleWidth(x.text) + (i ? visibleWidth(separator()) : 0), 0)

/**
 * The items that fit, in their order: while `fits` says no, the item with the lowest priority
 * goes (of equals, the later one). A lone item still too wide is cut to `room(item)` cells.
 */
function fitItems(
  items: readonly StatusEntry[],
  fits: (left: number, right: number) => boolean,
  room: (item: StatusEntry) => number,
): { left: StatusEntry[]; right: StatusEntry[] } {
  const kept = [...items]
  const measure = () =>
    fits(
      sideWidth(kept.filter((i) => i.align === "left")),
      sideWidth(kept.filter((i) => i.align === "right")),
    )
  while (kept.length > 1 && !measure()) {
    let drop = 0
    for (let i = 1; i < kept.length; i++) if (kept[i]!.priority <= kept[drop]!.priority) drop = i
    kept.splice(drop, 1)
  }
  if (kept.length === 1 && !measure()) {
    // Cut, when a few characters are left to read; else left out.
    const cells = room(kept[0]!)
    if (cells >= MIN_CUT)
      kept[0] = { ...kept[0]!, text: truncateToWidth(kept[0]!.text, cells, viewEllipsis()) }
    else kept.length = 0
  }
  return { left: kept.filter((i) => i.align === "left"), right: kept.filter((i) => i.align === "right") }
}

/** Safety tone for permission modes: calm for ask, accent for plan, loud for auto/bypass. */
export function permissionModeTone(mode: string): StatusTone {
  switch (mode) {
    case "plan":
      return "accent"
    case "auto-edit":
    case "auto":
      return "warning"
    case "full-auto":
    case "bypass":
      return "error"
    default:
      return "muted"
  }
}

function join(xs: readonly StatusEntry[], theme: Theme): string {
  const dim = themeToken(theme, "dim") ?? theme.muted
  return xs
    .map((x) => {
      const style = toneStyle(x.tone, theme)
      const split = x.id === "model" ? x.text.lastIndexOf(separator()) : -1
      if (split < 0) return style(x.text)
      const model = x.text.slice(0, split)
      const mode = x.text.slice(split + separator().length)
      const thinking = / (\([^()]+\))$/.exec(model)
      const name = thinking ? model.slice(0, thinking.index) : model
      return (
        style(name) +
        (thinking ? theme.muted(` ${thinking[1]}`) : "") +
        dim(separator()) +
        toneStyle(permissionModeTone(mode), theme)(mode)
      )
    })
    .join(dim(separator()))
}

export interface StatusItemHit {
  id: string
  x: number
  width: number
}

/** Hit spans for each item of a side that starts at column `x`. */
function sideHits(xs: readonly StatusEntry[], x: number): StatusItemHit[] {
  const sepW = visibleWidth(separator())
  const hits: StatusItemHit[] = []
  let cursor = x
  for (let i = 0; i < xs.length; i++) {
    if (i > 0) cursor += sepW
    const w = visibleWidth(xs[i]!.text)
    hits.push({ id: xs[i]!.id, x: cursor, width: w })
    cursor += w
  }
  return hits
}

/**
 * The bottom border of the input box with the status in it: `╰ left ────── right ─╯`, left
 * items after the corner, right ones against the other, the border filled in between. Items
 * that do not fit go, lowest priority first; the border keeps its corners and is always
 * exactly `width` cells (at least 6). Returns the exact hit span of each item shown.
 */
export function statusBorderLayout(
  items: readonly StatusEntry[],
  width: number,
  ctx: RenderContext,
): { line: string; hits: StatusItemHit[] } {
  const { theme } = ctx
  const line = theme.border
  // The left label starts at content column2; "─╯" closes the right edge. At least three rules between
  // two groups, so they read apart.
  const fits = (l: number, r: number) =>
    2 - (l ? 1 : 0) + (l ? l + 2 : 0) + (l && r ? 3 : 1) + (r ? r + 2 : 0) + 2 <= width
  const { left, right } = fitItems(items, fits, (item) => width - (item.align === "left" ? 6 : 7))
  const l = sideWidth(left)
  const r = sideWidth(right)
  const fill = width - 4 + (l ? 1 : 0) - (l ? l + 2 : 0) - (r ? r + 2 : 0)
  const bottomLeft = ctx.glyphs?.boxBottomLeft ?? "╰"
  const bottomRight = ctx.glyphs?.boxBottomRight ?? "╯"
  const rule = ctx.glyphs?.rule ?? glyphs.rule
  if (fill < 1 || (!l && !r))
    return {
      line: line(`${bottomLeft}${rule.repeat(Math.max(0, width - 2))}${bottomRight}`),
      hits: [],
    }
  return {
    line:
      line(`${bottomLeft}${l ? "" : rule}`) +
      (l ? ` ${join(left, theme)} ` : "") +
      line(rule.repeat(fill)) +
      (r ? ` ${join(right, theme)} ` : "") +
      line(`${rule}${bottomRight}`),
    hits: [...sideHits(left, 2), ...sideHits(right, width - 3 - r)],
  }
}

/** The bottom border of the input box with the status in it; see statusBorderLayout. */
export function statusBorder(items: readonly StatusEntry[], width: number, ctx: RenderContext): string {
  return statusBorderLayout(items, width, ctx).line
}

/**
 * The status as a line of its own plus exact hit spans for each fitted item, where no input box
 * is there to carry it (or under the framed input box). Empty without items.
 */
export function statusLineLayout(
  items: readonly StatusEntry[],
  width: number,
  ctx: RenderContext,
): { lines: string[]; hits: StatusItemHit[] } {
  const fits = (l: number, r: number) => l + r + (l && r ? 2 : 0) <= width - 2
  const { left, right } = fitItems(items, fits, () => width - 2)
  if (!left.length && !right.length) return { lines: [], hits: [] }
  const hits = sideHits(left, 2)
  if (!right.length) return { lines: [`  ${join(left, ctx.theme)}`], hits }
  const gap = width - 2 - sideWidth(left) - sideWidth(right)
  hits.push(...sideHits(right, 2 + sideWidth(left) + Math.max(0, gap)))
  return {
    lines: [`  ${join(left, ctx.theme)}${" ".repeat(Math.max(0, gap))}${join(right, ctx.theme)}`],
    hits,
  }
}

/**
 * The status as a line of its own, where no input box is there to carry it (a dialog has the
 * input's place): left items from the left edge, right items against the right edge. Empty
 * without items.
 */
export function statusLine(items: readonly StatusEntry[], width: number, ctx: RenderContext): string[] {
  return statusLineLayout(items, width, ctx).lines
}
