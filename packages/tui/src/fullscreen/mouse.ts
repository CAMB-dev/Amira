import { type MouseInput, MULTI_CLICK_MS, modes, osc, type Terminal } from "@amira/tui-kit"
import type { Block } from "../blocks/base.ts"
import { type FoldTarget, foldAt, foldTargetAt } from "../fold-marker.ts"
import { mouseLabels, mousePasteHint } from "../mouse-labels.ts"
import type { TranscriptPane } from "../transcript-pane.ts"

/** Rows one notch of the mouse wheel scrolls. */
const WHEEL_ROWS = 3
/** How often a drag held at the top or bottom edge scrolls the transcript. */
const EDGE_SCROLL_MS = 40
/** Held at an edge, the drag scrolls a row more per step every this many steps, up to EDGE_SCROLL_MAX rows. */
const EDGE_SCROLL_RAMP = 10
const EDGE_SCROLL_MAX = 6
/** Copies longer than this (in UTF-16 units) may be more than a terminal takes through OSC 52. */
const OSC52_SAFE = 100_000

export interface MouseDeps {
  pane: TranscriptPane
  paneRows: () => number
  paneTop?: () => number
  paneLeft?: () => number
  paneWidth?: () => number
  stickyPrompt?: () => Block | undefined
  stickyRows?: () => number
  requestRender: () => void
  showNote: (text: string) => void
  terminal: Terminal
}

export function createMouse(deps: MouseDeps) {
  const { pane, paneRows, requestRender, showNote, terminal } = deps

  /** The last press of the left button, for double and triple clicks. */
  let lastPress: { x: number; y: number; at: number; count: number } | undefined
  /** Scrolls while a drag is held above or below the transcript. */
  let edgeTimer: ReturnType<typeof setInterval> | undefined
  let edgeDirection = 0
  /** Whether the drag was ever below the top row. */
  let leftTop = false
  /** Whether the left button went down in the transcript: its release copies. */
  let armed = false
  /**
   * A single plain press on a block's fold head that has not moved off its cell: released
   * there, on the same head, it folds or unfolds the block.
   */
  let click: { x: number; y: number; target: FoldTarget } | undefined

  /**
   * Scrolls every EDGE_SCROLL_MS while the drag is held at the edge of the transcript: on its
   * top row (the top of the screen) up, under its last row down; a row at a time at first,
   * faster the longer it is held. `y` undefined stops.
   */
  function edgeScroll(y: number | undefined): void {
    // A drag along the top row, where it started, selects there: it scrolls once it came back.
    if (y !== undefined && y > 0) leftTop = true
    const direction = y === undefined ? 0 : y <= 0 && leftTop ? -1 : y >= paneRows() ? 1 : 0
    if (direction === edgeDirection) return
    edgeDirection = direction
    clearInterval(edgeTimer)
    edgeTimer = undefined
    if (!direction) return
    let ticks = 0
    const tick = () => {
      pane.scrollBy(direction * Math.min(EDGE_SCROLL_MAX, 1 + Math.floor(ticks++ / EDGE_SCROLL_RAMP)))
      requestRender()
    }
    tick()
    edgeTimer = setInterval(tick, EDGE_SCROLL_MS)
  }

  /** The drag is over: no more motion reports, no more scrolling at the edges. */
  function stopDrag(): void {
    pane.endDrag()
    edgeScroll(undefined)
    terminal.disableMode(modes.mouseDrag)
  }

  /** Copies the selected text, if any, and says so. */
  function copySelection(): void {
    const text = pane.selectedText()
    if (!text) return
    terminal.write(osc.clipboard(text))
    const n = [...text].length
    const big =
      text.length > OSC52_SAFE
        ? ` (a lot: some terminals drop that much; ${mouseLabels.drag} selects natively)`
        : ""
    showNote(`Copied ${n} character${n === 1 ? "" : "s"}${big}`)
  }

  function mouse(e: MouseInput): boolean {
    if (e.action === "wheel") {
      // The rows move under the mouse: a press before it is no click.
      click = undefined
      if (e.button === "up") pane.scrollBy(-WHEEL_ROWS)
      else if (e.button === "down") pane.scrollBy(WHEEL_ROWS)
      return true
    }
    const hint = mousePasteHint(e)
    if (hint) {
      // The terminal hands every click to the app while it reports the mouse; say how to paste.
      showNote(hint)
      return true
    }
    if (e.button !== "left") return true
    e = { ...e, x: e.x - (deps.paneLeft?.() ?? 0), y: e.y - (deps.paneTop?.() ?? 0) }
    /** Near the last press: a column off still makes a double click. */
    const near = (p: typeof lastPress) => p !== undefined && p.y === e.y && Math.abs(p.x - e.x) <= 1
    if (e.action === "press") {
      // A click clears the selection and does nothing else: the keyboard stays with the input.
      stopDrag()
      pane.clearText()
      click = undefined
      // Margin presses do not select text or jump to the pinned message. Drags may leave
      // the column: the pane clamps them to the first/last content cell.
      if (e.x < 0 || e.x >= (deps.paneWidth?.() ?? terminal.columns)) {
        armed = false
        lastPress = undefined
        return true
      }
      const stickyRows = deps.stickyRows?.() ?? 0
      const pinned = e.y >= 0 && e.y < stickyRows ? deps.stickyPrompt?.() : undefined
      if (pinned) {
        armed = false
        lastPress = undefined
        pane.toBlock(pinned)
        requestRender()
        return true
      }
      // Clicking the "↓ N rows below" bar under the transcript jumps straight to the latest output.
      if (!pane.following && e.y === paneRows()) {
        armed = false
        lastPress = undefined
        pane.follow()
        requestRender()
        return true
      }
      const now = Date.now()
      const again = near(lastPress) && now - lastPress!.at <= MULTI_CLICK_MS
      const count = again ? (lastPress!.count % 3) + 1 : 1
      lastPress = { x: e.x, y: e.y, at: now, count }
      armed = e.y >= 0 && e.y < paneRows()
      // With a modifier held, a press is no click (Shift is the terminal's own selection).
      const target =
        armed && count === 1 && !e.ctrl && !e.alt && !e.shift ? foldTargetAt(pane, e.y) : undefined
      click = target ? { x: e.x, y: e.y, target } : undefined
      if (!armed) return true
      pane.select(undefined)
      if (count === 2) pane.selectWord(e.y, e.x)
      else if (count === 3) pane.selectLine(e.y, e.x)
      else {
        pane.startDrag(e.y, e.x)
        leftTop = e.y > 0
        // Moves with the button held are reported from now on, until it is released.
        if (pane.dragging) terminal.enableMode(modes.mouseDrag)
      }
      return true
    }
    if (e.action === "drag") {
      // Moved off its cell, even back again, a press is no click.
      if (click && (click.x !== e.x || click.y !== e.y)) click = undefined
      if (!pane.dragging) return true
      // Moved off: the next press is no double click.
      if (!near(lastPress)) lastPress = undefined
      // Keep screen coordinates: the selection view clamps against each frame's current overlay.
      pane.dragTo(e.y, e.x)
      edgeScroll(e.y)
      return true
    }
    // Released: what this press selected goes to the clipboard.
    stopDrag()
    const clicked = click && click.x === e.x && click.y === e.y && !pane.hasText ? click : undefined
    click = undefined
    if (clicked && armed && foldAt(pane, clicked.y, clicked.target)) {
      // A click on a block's head folds or unfolds it. The press stays the last one, so a
      // quick second press selects a word there (a third, the line), as on any row.
      armed = false
      requestRender()
      return true
    }
    if (armed) copySelection()
    armed = false
    return true
  }

  return {
    copySelection,
    disarm: () => {
      armed = false
    },
    mouse,
    stopEdgeScroll: () => edgeScroll(undefined),
    stopDrag,
  }
}
