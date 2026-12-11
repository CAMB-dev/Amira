// Styled text for the extension manager: a line is a list of segments, each a text and a
// style of space-separated tokens ("b fg2", "accent b u"). Tokens are theme colors, `b` bold,
// `u` underline and `cursor` an inverse accent block. Measuring and cutting work on the plain
// text, so layouts stay exact before anything is painted.
import { bold, inverse, type Theme, themeToken, underline, visibleWidth } from "@amira/tui-kit"
import { viewEllipsis } from "../glyphs.ts"

export type Seg = readonly [text: string, style: string]
export type Line = Seg[]

/** Control characters from the index, manifests and READMEs never reach the terminal. */
export function clean(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: untrusted package text
  return text.replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
}

export const width = (line: readonly Seg[]): number => line.reduce((n, [t]) => n + visibleWidth(t), 0)

/** The leading part of `text` that fits `w` cells. */
function cut(text: string, w: number): string {
  let out = ""
  let used = 0
  for (const ch of text) {
    const cw = visibleWidth(ch)
    if (used + cw > w) break
    out += ch
    used += cw
  }
  return out
}

/** Cuts a line to `w` cells, ending a cut with the view's ellipsis in the cut segment's style. */
export function trunc(line: readonly Seg[], w: number): Line {
  if (w <= 0) return []
  if (width(line) <= w) return [...line]
  const more = viewEllipsis()
  const out: Line = []
  let left = w - visibleWidth(more)
  for (const [t, s] of line) {
    if (left <= 0) break
    const tw = visibleWidth(t)
    if (tw <= left) {
      out.push([t, s])
      left -= tw
    } else {
      out.push([cut(t, left), s])
      left = 0
    }
  }
  out.push([more, out.length ? out[out.length - 1]![1] : "muted"])
  return out
}

/** Cuts or pads a line to exactly `w` cells. */
export function fit(line: readonly Seg[], w: number): Line {
  const t = trunc(line, w)
  const room = w - width(t)
  return room > 0 ? [...t, [" ".repeat(room), ""]] : t
}

/** One table cell: `text` cut with an ellipsis or padded to `w`. */
export function cell(text: string, w: number, style = ""): Seg {
  if (w <= 0) return ["", style]
  const tw = visibleWidth(text)
  if (tw > w) return [`${cut(text, Math.max(0, w - 1))}${viewEllipsis()}`, style]
  return [text + " ".repeat(w - tw), style]
}

/** Word-wraps a line to `w` cells; a word longer than a row is split. */
export function wrap(line: readonly Seg[], w: number): Line[] {
  const room = Math.max(1, w)
  const words: Seg[] = []
  for (const [t, s] of line) for (const part of t.split(/(\s+)/)) if (part) words.push([part, s])
  const rows: Line[] = [[]]
  let used = 0
  const trimEnd = (row: Line) => {
    while (row.length && /^\s+$/.test(row[row.length - 1]![0])) row.pop()
  }
  for (const [p, s] of words) {
    const n = visibleWidth(p)
    if (/^\s+$/.test(p)) {
      if (used > 0 && used + n <= room) {
        rows[rows.length - 1]!.push([p, s])
        used += n
      }
      continue
    }
    if (used + n > room && used > 0) {
      trimEnd(rows[rows.length - 1]!)
      rows.push([])
      used = 0
    }
    let rest = p
    let split = false
    while (visibleWidth(rest) > room) {
      const head = cut(rest, room)
      rows[rows.length - 1]!.push([head, s])
      rows.push([])
      rest = rest.slice(head.length)
      split = true
    }
    rows[rows.length - 1]!.push([rest, s])
    used = split ? visibleWidth(rest) : used + n
  }
  return rows
}

/** A label column and a wrapped value, continuation rows under the value. */
export function keyValue(label: string, value: readonly Seg[], w: number, labelWidth = 11): Line[] {
  return wrap(value, Math.max(8, w - labelWidth)).map((row, i) => [
    i ? [" ".repeat(labelWidth), ""] : [label.padEnd(labelWidth), "muted"],
    ...row,
  ])
}

const ALIASES: Record<string, string> = { fg: "text" }

/** Paints a line with the theme; unknown tokens leave the text plain. */
export function paint(line: readonly Seg[], theme: Theme): string {
  let out = ""
  for (const [text, style] of line) {
    if (!text) continue
    let s = text
    let b = false
    let u = false
    for (const token of style.split(" ")) {
      if (!token) continue
      if (token === "b") b = true
      else if (token === "u") u = true
      else if (token === "cursor") s = inverse(theme.accent(s))
      else s = (themeToken(theme, ALIASES[token] ?? token) ?? ((x: string) => x))(s)
    }
    if (u) s = underline(s)
    if (b) s = bold(s)
    out += s
  }
  return out
}

/** The plain text of a line, for tests and hit checks. */
export const plain = (line: readonly Seg[]): string => line.map(([t]) => t).join("")
