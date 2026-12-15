// The ▸/▾ in front of a foldable block's head, and the click on that head that folds it.
import { chromeGlyphs } from "@amira/tui-kit"
import type { Block, BlockEnv, FoldHead } from "./blocks/base.ts"
import { glyphs } from "./glyphs.ts"
import { cellsOf } from "./text-selection.ts"
import type { TranscriptPane } from "./transcript-pane.ts"

/** The column of the marker: the second cell of the marker column, after the block's own glyph. */
const MARKER_COL = 1

/** Its fold head, when `line` of its `lines` is that head. */
function headAt(block: Block, lines: readonly string[], line: number, env: BlockEnv): FoldHead | undefined {
  if (line < 0 || line >= lines.length) return undefined
  const head = block.foldHead(env, lines)
  return head?.row === line ? head : undefined
}

/** ▸ while it shows less than it can, ▾ once it shows all; ASCII themes use > and v. */
export function foldMarker(block: Block, env: BlockEnv): string {
  const chrome = chromeGlyphs(env.glyphs ?? { pointer: glyphs.pointer })
  return block.isFolded(env) ? chrome.disclosureClosed : chrome.disclosureOpen
}

/**
 * `line` of a block's lines as the transcript shows it: on its fold head, the marker in the
 * second cell, where the tree's arm or the gap after the block's glyph is. Nothing moves, so
 * heads with and without a marker keep their text in one column. Only frames get it: the
 * lines kept for copying, searching and the exit printout are left as they are.
 */
export function foldMarked(block: Block, lines: readonly string[], line: number, env: BlockEnv): string {
  const text = lines[line] ?? ""
  const head = headAt(block, lines, line, env)
  if (!head || head.drawn) return text
  return withCell(text, MARKER_COL, env.theme.muted(foldMarker(block, env)))
}

/** `line` with the one-cell character at `col` replaced by `cell`; unchanged when no such character is there. */
export function withCell(line: string, col: number, cell: string): string {
  const cells = cellsOf(line)
  const at = cells.findIndex((c) => !c.escape && c.col === col)
  if (at < 0 || cells[at]!.width !== 1) return line
  // The styles open before it are opened again after it: the cell's own style ends with it.
  const before = cells
    .slice(0, at)
    .filter((c) => c.escape && c.text.endsWith("m"))
    .map((c) => c.text)
    .join("")
  const text = (from: number, to?: number) =>
    cells
      .slice(from, to)
      .map((c) => c.text)
      .join("")
  return `${text(0, at)}${cell}${before}${text(at + 1)}`
}

/**
 * A click at a row of the viewport: when it is the head of a foldable block, folds or unfolds
 * it. A view that follows the end goes on following, unless the head would leave it: then the
 * block's start becomes the top row. A scrolled view keeps its top, so the head stays put.
 * False when the row is no such head.
 */
export function foldAt(pane: TranscriptPane, row: number, env: BlockEnv): boolean {
  const r = pane.rowAt(row)
  if (!r) return false
  const { block, line } = r
  if (!headAt(block, pane.lines(block, env), line, env) || !block.foldable(env)) return false
  const view = pane.viewState()
  const height = pane.padding + pane.layout.length
  block.toggleFold(env)
  if (view.following) {
    // A trial frame; the real one follows.
    pane.render(env, height)
    if (!pane.layout.some((x) => x.block === block && x.line === line))
      pane.restoreView({ following: false, unseen: view.unseen, anchor: { block, offset: 0 } })
  }
  return true
}
