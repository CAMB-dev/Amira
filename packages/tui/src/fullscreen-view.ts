import type { Message, ToolDetailLevel, ToolResult } from "@amira/api"
import {
  bold,
  CURSOR_MARKER,
  closeStyles,
  FullScreenRenderer,
  formCardWidth,
  isColorEnabled,
  type MouseInput,
  modes,
  ProcessTerminal,
  presentEmoji,
  stripAnsi,
  stripColors,
  truncateToWidth,
  visibleWidth,
  wrapText,
} from "@amira/tui-kit"
import { pauseFullScreen } from "../../tui-kit/src/renderer-controls.ts"
import { DisplayBlock } from "./blocks/display.ts"
import {
  type Block,
  type BlockEnv,
  type BlockImages,
  type BlockRenders,
  CommandBlock,
  DetailNoticeBlock,
  ExploredBlock,
  exploredRun,
  LinesBlock,
  ReasoningBlock,
  ReplyBlock,
  SubagentGroupBlock,
  ToolBlock,
  userBlock,
} from "./blocks.ts"
import { clockCells, messageTimestamp } from "./format.ts"
import { createFindSelect } from "./fullscreen/find-select.ts"
import { historyBlocks } from "./fullscreen/history-blocks.ts"
import { createMouse } from "./fullscreen/mouse.ts"
import { runningBoundary } from "./fullscreen/running-boundary.ts"
import { createSubagentBlocks } from "./fullscreen/subagent-blocks.ts"
import { glyphs, viewEllipsis } from "./glyphs.ts"
import { CONTENT_INSET, contentRoom } from "./grid.ts"
import { sessionBoundary } from "./history.ts"
import { contentGeometry, insetLines, marginView } from "./margins.ts"
import { stickyPromptOverlay } from "./pane/sticky-prompt.ts"
import { blankFrom, FLOAT_MIN_ROWS } from "./panel-layout.ts"
import { cellsOf } from "./text-selection.ts"
import { OUTPUT_LINES } from "./tool-view.ts"
import { type NoticeLevel, noticeLines } from "./transcript.ts"
import { TranscriptPane } from "./transcript-pane.ts"
import { activationBoundary, type TranscriptView, View, type ViewHost } from "./view.ts"

/** The renderer's shortest time between frames. */
const FRAME_MS = 16
/** How long the docked card's rows stay blank, the view at the end, before the card floats again. */
const FLOAT_RETRY_MS = 1000
/** Rows the transcript keeps when a dialog wants the screen. */
const MIN_TRANSCRIPT_ROWS = 3

/** A backdrop slice in terminal cells; a wide grapheme cut by the card becomes blank cells. */
function backdropSlice(line: string, from: number, to: number): string {
  let out = ""
  let used = 0
  for (const cell of cellsOf(stripAnsi(line))) {
    const overlap = Math.min(to, cell.col + cell.width) - Math.max(from, cell.col)
    if (cell.escape || overlap <= 0) continue
    out += overlap === cell.width && cell.text !== "\t" ? cell.text : " ".repeat(overlap)
    used += overlap
  }
  return out + " ".repeat(Math.max(0, to - from - used))
}

/**
 * The full-screen view (D84): the conversation is kept as blocks on the alternate screen and
 * drawn into a scrollable viewport above the input and status area. Blocks
 * change in place (a call finishing, its sub-agents moving on, also in the background after
 * the turn), fold and unfold, and are drawn again at any width. The wheel, PgUp/PgDn and
 * Home/End scroll; Ctrl+F finds; Ctrl+↑ selects blocks to fold or copy (OSC 52); dragging the
 * mouse selects text (D86), copied when it is released. On exit the whole conversation is
 * printed to the normal screen.
 */
export function createFullscreenView(host: ViewHost): TranscriptView {
  const { terminal, keys } = host
  let theme = host.theme
  const geometry = () => contentGeometry(terminal.columns, terminal.rows, host.settings)
  const pane = new TranscriptPane()
  const boundary = runningBoundary(pane)
  /** Tool calls by id, for their sub-agents; kept after their turn. */
  const callBlocks = new Map<string, ToolBlock>()
  const subagents = createSubagentBlocks({
    sessionId: () => host.sessionId(),
    callBlock: (id) => callBlocks.get(id),
    add,
    requestRender: () => renderer.requestRender(),
    notice,
    spinner: host.spinner,
    visible: () => visible && !overlay,
    get presenters() {
      return host.presenters
    },
  })
  const { nodes, groups } = subagents
  /** Calls of the running step, in call order. */
  let stepCalls: ToolBlock[] = []
  let reply: ReplyBlock | undefined
  let pendingReplyWhitespace = ""
  /** The first visible assistant row owns the turn's clock, even when it is not text. */
  let assistantSeen = false
  let turnHead: ReasoningBlock | ReplyBlock | ToolBlock | undefined
  const firstAssistantTime = () => {
    if (assistantSeen) return undefined
    assistantSeen = true
    return Date.now()
  }
  /** The reasoning of the reply streaming now, while it thinks. */
  let reasoning: ReasoningBlock | undefined
  let overlay = false
  let visible = true
  let activeBoundary: string | undefined

  /** The thinking is over: its line says for how long. True when it was shown. */
  const endReasoning = (): boolean => {
    if (!reasoning) return false
    reasoning.finish()
    reasoning = undefined
    return true
  }
  /** Rows of the transcript in the last frame, for mouse clicks. */
  let paneRows = 0
  let paneTop = 0
  /** The transcript's width this frame: narrower while a sidebar takes the right columns. */
  let activeLeftWidth: number | undefined
  /** The float card's rows (top inclusive, bottom exclusive) and first column, content-relative. */
  let floatRect: { top: number; bottom: number; left: number } | undefined
  /** The sidebar's first column; it runs the full height. */
  let sidebarLeft = Number.POSITIVE_INFINITY
  /**
   * The float card fell back to the dock. It stays docked, laid out once a frame, so streaming
   * text and scrolling do not flip the layout back and forth; the float is tried again after a
   * resize, a change of panels, or once the card's rows have stayed blank for FLOAT_RETRY_MS
   * while the transcript follows the end.
   */
  let floatDocked = false
  /** What the dock was decided for: the screen size, the card's width and its panels. */
  let dockedFor = ""
  /** Rows the card had when it docked: the rows that must be blank before it floats again. */
  let dockedCardRows = FLOAT_MIN_ROWS
  /** Since when the docked card's rows have been blank, while following. */
  let blankSince: number | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  const stopRetry = () => {
    blankSince = undefined
    if (retryTimer) clearTimeout(retryTimer)
    retryTimer = undefined
  }
  const retryFloat = () => {
    stopRetry()
    floatDocked = false
    renderer.requestRender()
  }
  /** A press inside the float card or sidebar: its drags stay there. */
  let pressOnSide = false
  let pinned: LinesBlock | undefined
  let pinnedRows = 0

  /**
   * Images of replies, drawn in the transcript where the terminal can (D83) while an image
   * provider is installed (D88): the same object from frame to frame.
   */
  let drawn: BlockImages | undefined
  const imagesNow = (): BlockImages | undefined => {
    const store = host.images?.()
    if (!store) return undefined
    if (drawn?.store !== store) drawn = { store, changed: () => renderer.requestRender() }
    return drawn
  }
  /** Nodes of replies extensions render (D88). */
  const renders: BlockRenders = { renders: host.renders, changed: () => renderer.requestRender() }

  const env = (width: number): BlockEnv => {
    const images = imagesNow()
    return {
      theme,
      glyphs: host.glyphs,
      width,
      now: Date.now(),
      spinner: host.spinner.glyph,
      detail: host.detail(),
      askDialogVisible: host.askDialogVisible?.(),
      reasoningExpandKey: keys.label("tool-output"),
      presenters: host.presenters,
      hyperlinks: host.hyperlinks,
      nodes,
      groups,
      renders,
      outputLines: host.settings.shellOutputLines ?? OUTPUT_LINES,
      ...(images ? { images } : {}),
    }
  }

  const findSelect = createFindSelect({
    editorEmpty: () => host.editorEmpty(),
    contentWidth: () => activeLeftWidth ?? geometry().width,
    env,
    keys,
    openSubagent: host.openSubagent ? (id) => host.openSubagent?.(id) : undefined,
    pane,
    render: () => renderer.render(),
    showNote: (text) => host.showNote(text),
    terminal,
    get theme() {
      return theme
    },
  })

  /** Makes the exploring calls in a row around `block` one "Explored" row. */
  function regroup(block: Block): void {
    const run = exploredRun(pane.blocks, block, env(activeLeftWidth ?? geometry().width))
    if (!run) return
    pane.insertAfter(run.replaces.at(-1)!, run.group)
    const selected = pane.selected
    for (const b of run.replaces) pane.remove(b)
    if (selected && run.replaces.includes(selected)) pane.selected = run.group
    markToolTrees()
  }

  const content = new View((width, ctx) => {
    // Covered by an overlay, the transcript is not rendered and its images are not placed.
    if (overlay) return host.overlay.render(width, ctx)
    // Live panels at the right edge: a sidebar takes its columns from everything else, a float
    // card only covers blank transcript rows (else they dock above the input this frame).
    let side = host.sidePanels?.(width, ctx)
    const floatFor =
      side?.kind === "float" ? `${width}x${ctx.rows}:${side.width}:${side.signature ?? ""}` : ""
    if (floatFor !== dockedFor) {
      floatDocked = false
      stopRetry()
    }
    // Docked before: the dock again, without trying the float first.
    const docked = floatDocked && side?.kind === "float" ? side : undefined
    if (docked) {
      host.dockSidePanels?.()
      side = undefined
    }
    const sidebar = side?.kind === "sidebar" ? side : undefined
    const leftWidth = sidebar ? Math.max(40, width - sidebar.width) : width
    activeLeftWidth = leftWidth
    floatRect = undefined
    sidebarLeft = sidebar ? leftWidth : Number.POSITIVE_INFINITY
    const header = host.header?.(leftWidth, ctx) ?? []
    // The header gap stays fixed; sticky bands overlay the constant-height transcript.
    if (header.length) header.push("")
    if (activeBoundary) header.push(...activationBoundary(activeBoundary, leftWidth, theme))
    paneTop = header.length
    const barRows = findSelect.finding || pane.selected ? 1 : 0
    // One editor row, two edges, status and footer take precedence on short screens.
    // Still leave at least one transcript row and its scroll note.
    const bottomRoom = Math.max(1, ctx.rows - paneTop - barRows - 2)
    const budget = Math.min(bottomRoom, Math.max(5, ctx.rows - MIN_TRANSCRIPT_ROWS - 1 - barRows - paneTop))
    const frameEnv = env(leftWidth)
    const layout = () => {
      const bottom = host.bottom(leftWidth, ctx, budget)
      const available = Math.max(1, ctx.rows - bottom.length - barRows - 1 - paneTop)
      pinned = undefined
      pinnedRows = 0
      const rows = pane.render(frameEnv, available, (layout) => {
        const sticky = header.length
          ? stickyPromptOverlay(pane.blocks, layout, frameEnv, available)
          : undefined
        pinned = sticky?.block
        pinnedRows = sticky?.lines.length ?? 0
        return sticky?.lines ?? []
      })
      return { bottom, rows }
    }
    // The float is tried at the taller height without the dock; rendering moves the scroll
    // position (a scrolled view too short for that height follows the end), so a fallback to
    // the dock lays out again from where the view was.
    const viewBefore = side?.kind === "float" ? pane.viewState() : undefined
    let { bottom, rows } = layout()
    const belowRow = () => {
      // The row under the transcript says how much is below.
      if (pane.following) return ""
      const { rows: n, exact } = pane.rowsBelowSummary()
      const rowsBelow = `${n}${exact ? "" : "+"} row${n === 1 && exact ? "" : "s"} below`
      return truncateToWidth(
        pane.unseen
          ? (ctx.color
              ? bold(theme.accent(`  ${glyphs.arrowDown} new output`))
              : theme.accent(`  ${glyphs.arrowDown} new output`)) +
              theme.dim(` ${glyphs.separator} `) +
              theme.fg2(rowsBelow) +
              theme.muted(endHint())
          : theme.accent(`  ${glyphs.arrowDown} `) + theme.fg2(rowsBelow) + theme.muted(endHint()),
        leftWidth,
        viewEllipsis(),
      )
    }
    let below = belowRow()
    /** Whether a card of `height` rows at `cardLeft` would cover nothing in the bottom of `region`. */
    const blankUnder = (region: string[], height: number, cardLeft: number) => {
      const top = region.length - height
      if (height < FLOAT_MIN_ROWS || top < 0) return false
      const covered = (p: { row: number; from: number; to: number }) =>
        p.row < region.length && p.row + Math.max(1, p.to - p.from) > top
      return (
        // A message's right-aligned clock may go under the card; its text may not.
        region.slice(top).every((row, i) => {
          const r = pane.rowAt(top + i)
          const clock = r && r.line >= 0 ? clockCells(pane.lines(r.block, frameEnv), r.line, row) : undefined
          return blankFrom(row, Math.max(0, cardLeft - 1), clock)
        }) && !pane.placements.some(covered)
      )
    }
    if (docked) {
      // The card's rows at the end of the transcript: blank long enough, the float is tried again.
      if (!pane.following || !blankUnder([...rows, below], dockedCardRows, width - docked.width)) stopRetry()
      else {
        const now = Date.now()
        blankSince ??= now
        if (now - blankSince >= FLOAT_RETRY_MS) retryFloat()
        else retryTimer ??= setTimeout(retryFloat, FLOAT_RETRY_MS - (now - blankSince))
      }
    }
    let card: string[] = []
    if (side?.kind === "float") {
      // Bottom-anchored on the transcript's last rows and the row under them, never on the
      // input, status rows or a dialog; it shows only where those rows are blank.
      const region = [...rows, below]
      card = side.render(region.length)
      const cardLeft = width - side.width
      const top = region.length - card.length
      const fits = blankUnder(region, card.length, cardLeft)
      if (fits) floatRect = { top: paneTop + top, bottom: paneTop + region.length, left: cardLeft }
      else {
        floatDocked = true
        dockedFor = floatFor
        dockedCardRows = Math.max(FLOAT_MIN_ROWS, card.length)
        stopRetry()
        host.dockSidePanels?.()
        side = undefined
        card = []
        if (viewBefore) pane.restoreView(viewBefore)
        ;({ bottom, rows } = layout())
        below = belowRow()
      }
    }
    paneRows = rows.length
    // Rendering refreshes matches as text streams in; the bar uses this frame's counts.
    const bar = findSelect.finding
      ? [findSelect.findBar(leftWidth)]
      : pane.selected
        ? [findSelect.selectBar(leftWidth)]
        : []
    // Image coordinates are transcript-relative; the fixed header stays above them.
    for (const p of pane.placements) ctx.place?.({ ...p, row: p.row + paneTop })
    const body = [...rows, below, ...bar, ...bottom]
    if (card.length && side) {
      const cardLeft = width - side.width
      const first = rows.length + 1 - card.length
      card.forEach((line, i) => {
        const left = truncateToWidth(body[first + i] ?? "", cardLeft, "")
        body[first + i] = `${left}${" ".repeat(Math.max(0, cardLeft - visibleWidth(left)))}${line}`
      })
    }
    if (!sidebar) return [...header, ...body]
    // The sidebar runs the full height, header rows included.
    const column = sidebar.render(ctx.rows)
    return [...header, ...body].map((left, i) => {
      const fit = visibleWidth(left) > leftWidth ? truncateToWidth(left, leftWidth, "") : left
      return `${fit}${" ".repeat(Math.max(0, leftWidth - visibleWidth(fit)))}${column[i] ?? ""}`
    })
  })

  const margined = marginView(content, host.settings)
  // Cache the terminal frame after transcript margins; only cards bypass those margins.
  // Streaming and overlay redraws cannot move the frozen backdrop; a resize draws it again at
  // the new size, so it never shows the old layout cut by the card.
  let backdropRaw: string[] = []
  let backdrop: string[] | undefined
  let backdropSize = ""
  const freeze = (frame: string[], width: number, rows: number) => {
    backdropRaw = frame
    backdrop = undefined
    backdropSize = `${width}x${rows}`
  }
  const frozenBackdrop = () => (backdrop ??= backdropRaw.map((line) => line.replaceAll(CURSOR_MARKER, "")))
  const root = new View((width, ctx) => {
    if (!overlay) {
      const frame = margined.render(width, ctx)
      freeze(frame, width, ctx.rows)
      return frame
    }
    const spec =
      host.overlayCardSpec?.(width, ctx) ??
      (host.overlayCard?.(width, ctx) ? { width: formCardWidth(width), live: false } : undefined)
    if (!spec || width < 60 || ctx.rows < 20) return margined.render(width, ctx)
    if (spec.live || backdropSize !== `${width}x${ctx.rows}`) {
      // The transcript as it would be drawn uncovered, at this size.
      overlay = false
      try {
        freeze(margined.render(width, ctx), width, ctx.rows)
      } finally {
        overlay = true
      }
    }
    const rows = host.overlay.render(width, ctx)
    const cardWidth = Math.max(20, Math.min(width - 4, spec.width))
    const left = Math.floor((width - cardWidth) / 2)
    const right = left + cardWidth
    const behindRows = frozenBackdrop()
    return Array.from({ length: ctx.rows }, (_, i) => {
      const behind = behindRows[i] ?? ""
      const row = rows[i]
      if (!row) return theme.dim(backdropSlice(behind, 0, width))
      // Card indents nonempty rows with `left` spaces; its interior is already padded to cardWidth.
      return (
        theme.dim(backdropSlice(behind, 0, left)) +
        row.slice(left) +
        theme.dim(backdropSlice(behind, right, width))
      )
    })
  })
  const renderer = new FullScreenRenderer(terminal, root, {
    synchronizedOutput: host.capabilities.synchronizedOutput,
    theme,
    glyphs: host.glyphs,
    frameIntervalMs: FRAME_MS,
  })

  const mouseHandlers = createMouse({
    pane,
    paneRows: () => paneRows,
    paneTop: () => paneTop + geometry().rows,
    paneLeft: () => geometry().left,
    paneWidth: () => activeLeftWidth ?? geometry().width,
    stickyPrompt: () => pinned,
    stickyRows: () => pinnedRows,
    requestRender: () => renderer.requestRender(),
    showNote: (text) => host.showNote(text),
    terminal,
    env: () => env(activeLeftWidth ?? geometry().width),
  })

  /**
   * The float card and the sidebar own the pointer over them: the wheel scrolls them (or the
   * transcript when they have nothing to scroll); presses on them and drags from those presses
   * never reach the transcript rows they cover, so nothing hidden is clicked. A drag that began
   * in the transcript goes on there, held at their left edge. Releases go on, to end a drag.
   */
  function sidePanelMouse(e: MouseInput): boolean {
    const x = e.x - geometry().left
    const y = e.y - geometry().rows
    const over = floatRect
      ? y >= floatRect.top && y < floatRect.bottom && x >= floatRect.left
      : x >= sidebarLeft && y >= 0
    if (e.action === "press") pressOnSide = over
    if (e.action === "release") {
      pressOnSide = false
      return false
    }
    if (e.action === "drag" && !pressOnSide) {
      // A drag that began in the transcript goes on there, held at the panel's left edge.
      if (!over) return false
      const edge = (floatRect ? floatRect.left : sidebarLeft) - 1
      return mouseHandlers.mouse({ ...e, x: geometry().left + Math.max(0, edge) })
    }
    if (!over) return false
    if (e.action === "wheel") return host.scrollSidePanels?.(e.button === "up" ? -3 : 3) ?? false
    return true
  }

  const endHint = () => {
    const end = keys.label("scroll.bottom")
    return end ? ` ${glyphs.separator} ${end} follows` : ""
  }

  function markToolTrees(): void {
    boundary.update(stepCalls)
    const visible = pane.blocks.filter((b) => !(b instanceof ToolBlock) || b.started)
    for (const [i, b] of visible.entries()) {
      if (b instanceof ToolBlock || b instanceof ExploredBlock || b instanceof SubagentGroupBlock)
        b.last = visible[i + 1]?.kind !== "tool"
    }
  }

  function add(block: Block): void {
    pane.add(block)
    markToolTrees()
    renderer.requestRender()
  }

  function noticeBlock(level: NoticeLevel, text: string): LinesBlock {
    return new LinesBlock("notice", (width, t) => noticeLines(t, level, text, width), text)
  }

  function notice(level: NoticeLevel, text: string, detail?: string): void {
    add(detail ? new DetailNoticeBlock(level, text, detail) : noticeBlock(level, text))
  }

  /** Ends the calls of the step that never finished: unstarted ones go, running ones read as cut short. */
  function settleStep(): void {
    boundary.clear()
    for (const b of stepCalls) {
      if (!b.started) pane.remove(b)
      else if (!b.end) {
        const result: ToolResult = { content: [], isError: true }
        b.end = { result, durationMs: Date.now() - (b.startedAt ?? Date.now()), rejected: "aborted" }
        b.touch()
      }
    }
    stepCalls = []
  }

  /**
   * The text of the rows as they stay on the normal screen: styles closed, colors as allowed,
   * and emoji asked for as they were measured, as the renderers write them. A blank line
   * sets it apart from the command that started Amira above it and the shell's prompt below.
   */
  function printout(): string {
    boundary.clear()
    const color = isColorEnabled()
    const width = geometry().width
    const lines = insetLines(
      [
        ...(activeBoundary ? activationBoundary(activeBoundary, width, theme) : []),
        ...pane.printout(env(width)),
      ],
      geometry().left,
    )
    const rows = lines.map((l) => `${presentEmoji(closeStyles(color ? l : stripColors(l)))}\r\n`).join("")
    return `\r\n${rows}\r\n`
  }

  /** The transcript starts afresh for another session: only the banner stays. */
  function clearTranscript(): void {
    settleStep()
    reply = undefined
    pendingReplyWhitespace = ""
    assistantSeen = false
    findSelect.closeFind()
    pane.clear((b) => b.kind === "banner")
    // The old session's calls and sub-agents are not shown under the new one.
    callBlocks.clear()
    subagents.reset()
  }

  let offEmergency: (() => void) | undefined
  let started = false

  const view: TranscriptView = {
    get runningTools() {
      return stepCalls.flatMap((b) => (b.startedAt !== undefined && !b.end ? [b.name] : []))
    },
    get capturing() {
      return !overlay && (findSelect.finding || pane.selected !== undefined)
    },
    start() {
      started = true
      renderer.open()
      if (visible) terminal.enableMode(modes.mouse)
      // Only the visible conversation is printed on a crash or a signal.
      if (terminal instanceof ProcessTerminal)
        offEmergency = terminal.onEmergencyExit(() => (visible ? printout() : ""))
      renderer.render()
    },
    activate(label) {
      // Named focus chrome replaces raw session-boundary rows; it is not conversation content.
      activeBoundary = label
      pane.invalidate()
    },
    setVisible(next) {
      if (visible === next) return
      if (!next && started) {
        mouseHandlers.stopDrag()
        mouseHandlers.disarm()
        terminal.disableMode(modes.mouse)
      }
      visible = next
      pauseFullScreen(renderer, !visible)
      if (visible && started) terminal.enableMode(modes.mouse)
      subagents.tick()
    },
    requestRender: () => renderer.requestRender(),
    render: () => renderer.render(),
    replaceReply(content) {
      if (!reply || content.some((block) => block.type === "thinking" || block.type === "serverTool"))
        return false
      reply.source = content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("")
      reply.finish()
      pane.invalidate()
      return true
    },
    setTheme(next, nextGlyphs) {
      theme = next
      host.theme = next
      host.glyphs = nextGlyphs
      renderer.context = { ...renderer.context, theme: next, glyphs: nextGlyphs }
      pane.invalidate()
      renderer.redraw()
    },
    redraw: () => renderer.redraw(),
    openOverlay() {
      overlay = true
      subagents.tick()
      // The overlay takes the mouse: a drag under way would never see its release.
      if (visible) mouseHandlers.stopDrag()
      mouseHandlers.disarm()
    },
    closeOverlay() {
      overlay = false
      subagents.tick()
      renderer.redraw()
    },
    requestOverlayRender: () => renderer.requestRender(),
    redrawOverlay: () => renderer.redraw(),
    renderOverlay: () => renderer.render(),
    stop() {
      subagents.stop()
      stopRetry()
      mouseHandlers.stopEdgeScroll()
      offEmergency?.()
      if (!started) return
      started = false
      if (visible) {
        terminal.disableMode(modes.mouseDrag)
        terminal.disableMode(modes.mouse)
      }
      renderer.close()
      if (visible) terminal.write(printout())
    },

    banner: (line) =>
      add(
        new LinesBlock("banner", (width, t) =>
          wrapText(typeof line === "function" ? line(t, contentRoom(width)) : line, contentRoom(width)).map(
            (row) => CONTENT_INSET + row,
          ),
        ),
      ),
    user(m) {
      // A message sent: the selection has done its work (and Esc goes back to stopping turns).
      pane.clearText()
      add(userBlock(m, messageTimestamp(m) ?? Date.now()))
    },
    reasoningDelta(text) {
      if (!text) return
      if (!reasoning) {
        // Thinking after some text: that text is a reply of its own, before it.
        if (reply?.source.trim()) {
          reply.finish()
          reply = undefined
        }
        reasoning = new ReasoningBlock("", undefined, Date.now(), true, firstAssistantTime())
        if (reasoning.timestamp !== undefined) turnHead = reasoning
        pane.add(reasoning)
      }
      reasoning.append(text)
      pane.changed()
    },
    replyDelta(text) {
      // Leading whitespace is source, but cannot claim a clock or end thinking yet.
      if (!reply && !text.trim()) {
        pendingReplyWhitespace += text
        return
      }
      text = pendingReplyWhitespace + text
      pendingReplyWhitespace = ""
      endReasoning()
      if (!reply) {
        reply = new ReplyBlock("", true, host.hyperlinks, firstAssistantTime())
        if (reply.timestamp !== undefined) turnHead = reply
        pane.add(reply)
        markToolTrees()
      }
      reply.append(text)
      pane.changed()
    },
    replyEnd(calls) {
      pendingReplyWhitespace = ""
      let shown = endReasoning()
      if (reply) {
        reply.finish()
        if (reply.source.trim()) shown = true
        else pane.remove(reply)
        reply = undefined
      }
      // The calls take their places now, in call order, and show once they start.
      for (const c of calls) {
        if (callBlocks.has(c.id)) continue
        const b = new ToolBlock(c.id, c.name, c.args, host.sessionId())
        callBlocks.set(c.id, b)
        stepCalls.push(b)
        pane.add(b)
      }
      markToolTrees()
      return shown
    },
    toolStart(id, name, args, at) {
      let b = callBlocks.get(id)
      if (!b) {
        b = new ToolBlock(id, name, args, host.sessionId())
        callBlocks.set(id, b)
        stepCalls.push(b)
        pane.add(b)
      }
      b.name = name
      b.args = args
      if (!b.started) {
        b.timestamp = firstAssistantTime()
        if (b.timestamp !== undefined) turnHead = b
      }
      b.startedAt = at
      b.touch()
      markToolTrees()
      pane.changed()
    },
    toolUpdate(id, partial) {
      const b = callBlocks.get(id)
      if (!b || b.end) return
      b.partial = partial
      b.touch()
    },
    toolEnd(id, end) {
      const b = callBlocks.get(id)
      if (!b) return false
      // A rejected call can become visible without ever starting.
      if (!b.started) {
        b.timestamp = firstAssistantTime()
        if (b.timestamp !== undefined) turnHead = b
      }
      b.end = end
      b.touch()
      pane.changed()
      boundary.clear()
      regroup(b)
      markToolTrees()
      return true
    },
    turnEnd(summary) {
      pendingReplyWhitespace = ""
      assistantSeen = false
      settleStep()
      if (summary && turnHead) {
        turnHead.timestamp = summary.finishedAt
        turnHead.turnDurationMs = summary.durationMs
        turnHead.touch()
        for (const block of pane.blocks) {
          if (block instanceof ExploredBlock && block.calls.includes(turnHead as ToolBlock)) block.touch()
        }
        pane.changed()
      }
      turnHead = undefined
      subagents.tick()
      return false
    },
    subagentEvent: subagents.event,
    notice,
    display: (level, text, options) => add(new DisplayBlock(level, text, options)),
    commandEcho(line) {
      add(new CommandBlock(line))
    },
    commandOutput(level, text) {
      const last = pane.last
      // Right after its command it renders inside the command's card; on its own it is a notice.
      if (!(last instanceof CommandBlock)) return notice(level, text)
      last.appendOutput(level, text)
      pane.changed()
      renderer.requestRender()
    },
    dialogEcho: (draw) =>
      add(
        new LinesBlock(
          "dialog",
          (width) => draw(width),
          stripAnsi(draw(Number.POSITIVE_INFINITY).join("\n")),
        ),
      ),
    openSession(boundary, messages: Message[], switched, compactionInfo, displays) {
      if (switched) clearTranscript()
      add(new LinesBlock("history", (w, t) => (activeBoundary ? [] : [sessionBoundary(t, boundary, w)]), ""))
      for (const b of historyBlocks(messages, env, {
        compactionInfo,
        displays,
        hyperlinks: host.hyperlinks,
        noticeBlock,
        sessionId: () => host.sessionId(),
        terminal: { columns: geometry().width },
      }))
        pane.add(b)
      markToolTrees()
      renderer.requestRender()
    },
    leaveSession() {
      pendingReplyWhitespace = ""
      assistantSeen = false
      turnHead = undefined
      settleStep()
      endReasoning()
      reply?.finish()
      reply = undefined
    },
    detailNote(level: ToolDetailLevel) {
      const cycle = keys.label("tool-output")
      return `Tool output: ${level} (every tool call; folded ones keep theirs${cycle ? `; ${cycle} toggles summary/full` : ""})`
    },
    handleInput(e) {
      if (overlay) return false
      if (e.type === "mouse") return sidePanelMouse(e) || mouseHandlers.mouse(e)
      if (e.type === "focus") return false
      if (findSelect.finding) return findSelect.findKey(e)
      if (pane.selected && findSelect.selectKey(e)) return true
      return findSelect.transcriptKey(e)
    },
    cancelPointer() {
      mouseHandlers.stopDrag()
      mouseHandlers.disarm()
    },
    takeFirst(e) {
      // Esc clears selected text before it does anything else (closing the find bar or a list,
      // leaving the search, stopping a turn).
      if (overlay || !pane.hasText || !keys.is(e, "text.clear")) return false
      pane.clearText()
      return true
    },
  }
  return view
}
