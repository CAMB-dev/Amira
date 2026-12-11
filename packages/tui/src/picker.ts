import { bold, type StyleFn, type Theme, truncateToWidth, visibleWidth } from "@amira/tui-kit"
import { glyphs, viewEllipsis } from "./glyphs.ts"

/** Rows of items shown at once; the list scrolls to keep the selection visible. */
export const PICKER_ROWS = 8

/** How an item reads in the list. */
export interface PickerRow {
  label: string
  description?: string
}

/**
 * How every list draws its selected row (cursor and label): accent and bold, as /settings does,
 * so it stands out on light themes too. Unstyled themes (plain text) get no bare bold escapes.
 */
export function selectedText(theme: Theme): StyleFn {
  return theme.accent("x") === "x" ? theme.accent : (s) => bold(theme.accent(s))
}

/** The most of the width the label column takes when rows have descriptions. */
const LABEL_SHARE = 0.4

/**
 * Draws the rows of a completion list (commands, skills, files): › before the selected one
 * (none while `selected` is -1), and descriptions in a column after the labels. The column is
 * as wide as the longest label of the whole list, so it stays put while the list scrolls, but
 * at most 40% of the width (and `labelMax` cells): a longer label is cut with "…" rather than
 * pushing every description out of view. The selected row is accent and bold, so it stands out
 * on light themes too. `onRow` reports each drawn item's original index and local row;
 * the position counter is not an item.
 */
export function pickerRows(
  rows: PickerRow[],
  selected: number,
  width: number,
  theme: Theme,
  maxRows = Number.POSITIVE_INFINITY,
  onRow?: (index: number, y: number) => void,
  labelMax = Number.POSITIVE_INFINITY,
): string[] {
  const n = rows.length
  const roomRows = Math.max(0, Math.floor(maxRows))
  if (!roomRows) return []
  const counter = n > Math.min(PICKER_ROWS, roomRows) && roomRows > 1 ? 1 : 0
  const count = Math.min(PICKER_ROWS, roomRows - counter)
  const at = Math.max(0, selected)
  const start = Math.min(Math.max(0, at - count + 1), Math.max(0, n - count))
  const shown = rows.slice(start, start + count)
  const described = rows.some((r) => r.description)
  const room = Math.max(8, Math.floor((width - 2) * LABEL_SHARE))
  const col = Math.min(room, labelMax, Math.max(...rows.map((r) => visibleWidth(r.label))))
  const strong = selectedText(theme)
  const lines = shown.map((r, i) => {
    onRow?.(start + i, i)
    const label =
      described && visibleWidth(r.label) > col ? truncateToWidth(r.label, col, viewEllipsis()) : r.label
    const pad = r.description ? " ".repeat(Math.max(0, col - visibleWidth(label))) : ""
    const desc = r.description ? `  ${theme.muted(r.description)}` : ""
    const line =
      start + i === selected
        ? `${strong(glyphs.choice)} ${strong(label)}${pad}${desc}`
        : `  ${label}${pad}${desc}`
    return truncateToWidth(line, width, viewEllipsis())
  })
  if (n > count && roomRows > lines.length) lines.push(theme.muted(`  ${at + 1}/${n}`))
  return lines
}
