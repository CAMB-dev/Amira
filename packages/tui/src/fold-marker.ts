// The ▸/▾ in front of a foldable block's head, and the click on that head that folds it.
import { chromeGlyphs, visibleWidth } from "@amira/tui-kit"
import type { Block, BlockEnv, FoldHead } from "./blocks/base.ts"
import { timestampIn } from "./format.ts"
import { asciiGlyphs, glyphs, viewEllipsis } from "./glyphs.ts"
import { MARKER_WIDTH } from "./grid.ts"
import { cellsOf } from "./text-selection.ts"
import type { TranscriptPane } from "./transcript-pane.ts"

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

/** ▸ while it shows less than it can, ▾ once it shows all; ASCII themes use + and -. */
export function foldMarker(block: Block, env: BlockEnv): string {
  const pointer = env.glyphs?.pointer
  const ascii = pointer ? /^[\x20-\x7e]+$/.test(pointer) : asciiGlyphs()
  const folded = block.isFolded(env)
  if (ascii) return folded ? "+" : "-"
  const chrome = chromeGlyphs(env.glyphs ?? { pointer: glyphs.pointer })
  return folded ? chrome.disclosureClosed : chrome.disclosureOpen
}

/** Whether `line` of a block's lines is a head the transcript marks (not one with its own disclosure). */
function marked(block: Block, lines: readonly string[], line: number, env: BlockEnv): boolean {
  const head = headAt(block, lines, line, env)
  return !!head && !head.drawn
}

/**
 * `text`, line `line` of a block's lines as the transcript shows it (selection and find marks
 * already on it): on a marked head, the marker and a space in a slot of their own after the
 * marker column, so the head's text starts two cells further in; the rest of the row gives
 * those cells back (see `withSlot`). Only frames get it: the lines kept for copying,
 * searching and the exit printout are left as they are.
 */
export function foldMarked(
  block: Block,
  lines: readonly string[],
  line: number,
  env: BlockEnv,
  text = lines[line] ?? "",
): string {
  if (!marked(block, lines, line, env)) return text
  const stamp = timestampIn(lines)
  const slot = `${env.theme.muted(foldMarker(block, env))} `
  return withSlot(text, slot, env.width, stamp?.line === line ? stamp.to : undefined)
}

/**
 * The column of the cached line under column `col` of a row as drawn: on a marked head the
 * slot's cells are the head's first text cell, and what follows is two cells to the left.
 */
export function foldCol(
  block: Block,
  lines: readonly string[],
  line: number,
  env: BlockEnv,
  col: number,
): number {
  if (col < MARKER_WIDTH || !marked(block, lines, line, env)) return col
  return Math.max(MARKER_WIDTH, col - SLOT_WIDTH)
}

/** Cells the marker's slot takes: the marker and a space. */
const SLOT_WIDTH = 2

/**
 * `line` with `slot` (two cells) put in after the marker column. With a right-hand clock after
 * the text (`textEnd`: where the text ends, in cells) the clock keeps its column: the gap
 * before it gives the two cells, down to two blanks, else the end of the text. Without one the
 * row is cut back to `width`: the blank cells at its end first (a band's fill), then the end
 * of its text. Cut text ends with an ellipsis; wide characters go whole, a blank making up for
 * a cell too many.
 */
export function withSlot(line: string, slot: string, width: number, textEnd?: number): string {
  const cells = cellsOf(line)
  let at = cells.findIndex((c) => !c.escape && c.col >= MARKER_WIDTH)
  if (at < 0) at = cells.length
  // The styles open before it are opened again after it: the marker's own style ends with it.
  const before = cells
    .slice(0, at)
    .filter((c) => c.escape && c.text.endsWith("m"))
    .map((c) => c.text)
    .join("")
  const rest = cells.slice(at)
  let excess = textEnd === undefined ? visibleWidth(line) + SLOT_WIDTH - width : SLOT_WIDTH
  const drop = new Set<number>()
  const blank = (i: number) => !rest[i]!.escape && rest[i]!.text === " " && !drop.has(i)
  if (textEnd !== undefined) {
    // The gap before the clock, down to two blanks.
    let kept = 0
    for (let i = 0; i < rest.length && excess > 0; i++) {
      const c = rest[i]!
      if (c.escape || c.col < textEnd) continue
      if (!blank(i)) break
      if (++kept > 2) {
        drop.add(i)
        excess--
      }
    }
  }
  // Blank cells at the end, of a row without a clock.
  for (let i = rest.length - 1; textEnd === undefined && i >= 0 && excess > 0; i--) {
    if (rest[i]!.escape) continue
    if (!blank(i)) break
    drop.add(i)
    excess--
  }
  if (excess > 0) {
    // The end of the text gives up the rest.
    let end = rest.length - 1
    if (textEnd !== undefined) while (end >= 0 && (rest[end]!.escape || rest[end]!.col >= textEnd)) end--
    const mark = viewEllipsis()
    let need = excess + visibleWidth(mark)
    for (; end >= 0 && need > 0; end--) {
      const c = rest[end]!
      if (c.escape || drop.has(end)) continue
      drop.add(end)
      need -= c.width
    }
    // The ellipsis goes in where the first cell dropped was; the indexes after it move by one.
    rest.splice(end + 1, 0, { text: mark + " ".repeat(Math.max(0, -need)), col: 0, width: 0, escape: true })
    const moved = [...drop].map((i) => (i > end ? i + 1 : i))
    drop.clear()
    for (const i of moved) drop.add(i)
  }
  const kept = rest.filter((_, i) => !drop.has(i)).map((c) => c.text)
  const head = cells
    .slice(0, at)
    .map((c) => c.text)
    .join("")
  return `${head}${slot}${before}${kept.join("")}`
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
