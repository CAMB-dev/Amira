// The ▸/▾ in front of a foldable block's head, and the click on that head that folds it.
import { chromeGlyphs } from "@amira/tui-kit"
import type { Block, BlockEnv, FoldHead } from "./blocks/base.ts"
import { glyphs } from "./glyphs.ts"
import { cellsOf } from "./text-selection.ts"
import type { TranscriptPane } from "./transcript-pane.ts"

/** The column of the marker: the second cell of the marker column, after the block's own glyph. */
const MARKER_COL = 1

/** The fold head last found for a block: one look per drawing of its lines in a frame. */
const heads = new WeakMap<Block, { lines: readonly string[]; env: BlockEnv; head: FoldHead | undefined }>()

/** Its fold head, when `line` of its `lines` is that head. */
export function headAt(
  block: Block,
  lines: readonly string[],
  line: number,
  env: BlockEnv,
): FoldHead | undefined {
  if (line < 0 || line >= lines.length) return undefined
  let hit = heads.get(block)
  if (hit?.lines !== lines || hit.env !== env) {
    hit = { lines, env, head: block.foldHead(env, lines) }
    heads.set(block, hit)
  }
  return hit.head?.row === line ? hit.head : undefined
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

/** A row of the transcript, for a click: the block and its line under the press. */
export interface FoldTarget {
  block: Block
  line: number
}

/** The fold head at a row of the viewport in the last frame, if one is there. */
export function foldTargetAt(pane: TranscriptPane, row: number): FoldTarget | undefined {
  const r = pane.rowAt(row)
  const env = pane.env
  if (!r || !env) return undefined
  if (!headAt(r.block, pane.lines(r.block, env), r.line, env) || !r.block.foldable(env)) return undefined
  return { block: r.block, line: r.line }
}

/**
 * A click released on `row`, pressed on `target`: when the row still shows that head (output
 * streaming in can move rows), folds or unfolds its block with the env of the last frame.
 * The rows above the head stay where they are, so it keeps its screen row: a view that
 * followed the end stops following when it must to keep it there, and follows again when the
 * rest fits, as scrolling does. False when the row shows something else.
 */
export function foldAt(pane: TranscriptPane, row: number, target: FoldTarget): boolean {
  const now = foldTargetAt(pane, row)
  const env = pane.env
  if (!env || now?.block !== target.block || now.line !== target.line) return false
  const view = pane.viewState()
  if (view.top) pane.restoreView({ ...view, following: false, anchor: view.top })
  target.block.toggleFold(env)
  return true
}
