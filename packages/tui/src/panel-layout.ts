import { AGENT_STATUS_BADGES, type AgentStatusState, type TuiPanelLayout } from "@amira/api"
import {
  bold,
  compose,
  type RenderContext,
  type StyleFn,
  stripAnsi,
  type Theme,
  themeToken,
  truncateToWidth,
  visibleWidth,
} from "@amira/tui-kit"
import { asciiGlyphs, glyphs, viewEllipsis } from "./glyphs.ts"
import { badgeSymbol } from "./status-badge.ts"
import { cellsOf } from "./text-selection.ts"

/** Terminal columns (margins included) from which "auto" and "float" float the panels as a card. */
export const FLOAT_MIN_COLS = 120
/** Terminal columns (margins included) from which "sidebar" gives the panels a column of their own. */
export const SIDEBAR_MIN_COLS = 120
/** Columns of the float card, frame included. */
export const FLOAT_CARD_WIDTH = 44
/** Columns of the sidebar: a gap, the hairline, a gap, the panels and a right gap. */
export const SIDEBAR_WIDTH = 44
/** Columns the sidebar's panel rows get. */
export const SIDEBAR_INNER_WIDTH = SIDEBAR_WIDTH - 4
/** Panel rows (headers left out) a sidebar needs to be worth its column; fewer dock instead. */
export const SIDEBAR_MIN_ROWS = 6
/** Rows the float card needs at least: its two edges and one panel row. */
export const FLOAT_MIN_ROWS = 3
/** Maximum visible body rows inside the tabbed bottom dock. */
export const TABBED_MAX_BODY_ROWS = 5
/**
 * Body rows of the dock a float card falls back to when it would cover transcript text: about
 * the card's own height, so the layout moves by only a few rows when it floats again.
 */
export const FLOAT_FALLBACK_MAX_BODY_ROWS = 6
/** Minimum width required to draw rounded hairline frames around live panels. */
const MIN_PANEL_FRAME_WIDTH = 18

/**
 * Panels Amira and its first-party packages ship. Their first line is a summary in a known
 * shape ("Tasks · 2 tasks · 1 working · /tasks to see or stop"), which the frame splits into a
 * title, counts and the command hint. Any other panel keeps its first line as it styled it.
 */
export const BUILTIN_PANEL_IDS: ReadonlySet<string> = new Set([
  "background-jobs",
  "todo",
  "swarm",
  "workflow",
])

/** Short names of the built-in panels in tabs and the folded summary. */
const BUILTIN_NAMES: Record<string, string> = {
  "background-jobs": "Tasks",
  todo: "Todo",
  swarm: "Swarm",
  workflow: "Workflow",
}

export type PanelMode = "float" | "sidebar" | "dock" | "tabbed"

export interface RenderedPanel {
  id: string
  /** Untruncated raw header text (from PanelLine[0]) so title, counts, and /cmd hint never clip early. */
  headerText?: string
  /** Rendered ANSI rows produced by renderViewLines; row 0 is always the summary/header line. */
  rows: string[]
  /** A working badge in it turns with the shared spinner: while it is shown, it needs redraws. */
  spinning?: boolean
  /** It shows the command spinner: while it is shown, the command's clock keeps running. */
  commandSpinner?: boolean
}

export interface PanelTabHit {
  id: string
  x: number
  width: number
}

/**
 * Live panels at the right edge of a wide terminal, decided before the bottom area is laid
 * out: a card floating over blank transcript rows just above the input, or a full-height column.
 */
export interface SidePanels {
  kind: "float" | "sidebar"
  /** Columns taken at the right edge; a sidebar's are taken from the transcript and the bottom area. */
  width: number
  /**
   * The rows to draw, each `width` cells wide. A float card has at most `height` rows (fewer
   * when its panels are short); a sidebar column has exactly `height`.
   */
  render(height: number): string[]
  /**
   * Which panels it shows and how many rows each has: when it changes, a float card that fell
   * back to the dock is tried again.
   */
  signature?: string
}

/**
 * Where the panels would go on a terminal `columns` wide (margins included); float and sidebar
 * dock when they do not fit.
 */
export function preferredPanelMode(columns: number, setting: TuiPanelLayout): PanelMode {
  switch (setting) {
    case "dock":
      return "dock"
    case "tabbed":
      return "tabbed"
    case "float":
      return columns >= FLOAT_MIN_COLS ? "float" : "dock"
    case "sidebar":
      return columns >= SIDEBAR_MIN_COLS ? "sidebar" : "dock"
    default:
      return columns >= FLOAT_MIN_COLS ? "float" : "tabbed"
  }
}

/** The bottom layout the panels take when they are not at the side (or do not fit there). */
export function bottomPanelMode(columns: number, setting: TuiPanelLayout): "dock" | "tabbed" {
  return preferredPanelMode(columns, setting) === "tabbed" ? "tabbed" : "dock"
}

function isStyled(theme: Theme): boolean {
  return theme.accent("x") !== "x"
}

function maybeBold(theme: Theme, style: StyleFn): StyleFn {
  return isStyled(theme) ? compose(bold, style) : style
}

function padCells(styled: string, target: number): string {
  const w = visibleWidth(styled)
  if (w >= target) return truncateToWidth(styled, target, viewEllipsis())
  return styled + " ".repeat(target - w)
}

function fit(styled: string, width: number): string {
  return visibleWidth(styled) > width ? truncateToWidth(styled, Math.max(0, width), viewEllipsis()) : styled
}

function boxChars(ctx: RenderContext) {
  const g = ctx.glyphs ?? glyphs
  const ascii = asciiGlyphs()
  return {
    tl: g.boxTopLeft ?? glyphs.boxTopLeft,
    tr: g.boxTopRight ?? glyphs.boxTopRight,
    bl: g.boxBottomLeft ?? glyphs.boxBottomLeft,
    br: g.boxBottomRight ?? glyphs.boxBottomRight,
    teeL: ascii ? "+" : "├",
    teeR: ascii ? "+" : "┤",
    h: glyphs.rule,
    v: ascii ? "|" : "│",
    sep: glyphs.separator,
    ellipsis: viewEllipsis(),
    fold: ascii ? ">" : "▸",
    ascii,
  }
}

interface ParsedHeader {
  title: string
  counts: string[]
  hint: string
}

/**
 * Split a built-in panel's first summary row ("Tasks · 5 tasks · 3 working · /tasks to see or
 * stop") into its title, count badges, and trailing command hint.
 */
export function parsePanelHeader(id: string, rawRow: string): ParsedHeader {
  const plain = stripAnsi(rawRow).trim()
  if (!plain) return { title: id, counts: [], hint: "" }
  const parts = plain
    .split(/\s+(?:·|\.|│|\|)\s+/)
    .map((p) => p.trim())
    .filter(Boolean)
  if (parts.length <= 1) return { title: plain, counts: [], hint: "" }

  let hint = ""
  const last = parts[parts.length - 1]!
  if (last.startsWith("/") || last.startsWith("ctrl+") || /\bto see\b|\bto inspect\b/i.test(last)) {
    const cmdMatch = /^(\/\S+)/.exec(last)
    hint = cmdMatch ? cmdMatch[1]! : last
    parts.pop()
  }
  const title = parts[0] ?? id
  const counts = parts.slice(1)
  return { title, counts, hint }
}

function toneForCount(text: string, theme: Theme): StyleFn {
  if (/\b(?:working|running|active|in progress)\b/i.test(text)) return theme.accent
  if (/\b(?:done|passed|complete|completed)\b/i.test(text)) return theme.success
  if (/\b(?:failed|error|errors)\b/i.test(text)) return theme.error
  if (/\b(?:paused|warning|blocked|stopped)\b/i.test(text)) return theme.warning
  return theme.muted
}

/** Which counts stay when the title runs short of room: failures and live work first. */
function countPriority(text: string): number {
  if (/\b(?:failed|error|errors)\b/i.test(text)) return 4
  if (/\b(?:working|running|active|in progress)\b/i.test(text)) return 3
  if (/\b(?:done|passed|complete|completed|paused|blocked|stopped)\b/i.test(text)) return 2
  return 1
}

function styledPanelTitle(parsed: ParsedHeader, theme: Theme, maxWidth: number, sep: string): string {
  const titleStyle = maybeBold(theme, theme.fg2)
  const sepStyled = theme.dim(` ${sep} `)
  const sepW = visibleWidth(` ${sep} `)
  const title = parsed.title
  if (visibleWidth(title) >= maxWidth) return titleStyle(truncateToWidth(title, maxWidth, viewEllipsis()))
  // Keep the most telling counts that fit, in their own order.
  let used = visibleWidth(title)
  const kept = new Set<number>()
  const ranked = parsed.counts
    .map((c, i) => ({ c, i }))
    .sort((a, b) => countPriority(b.c) - countPriority(a.c))
  for (const { c, i } of ranked) {
    const w = sepW + visibleWidth(c)
    if (used + w > maxWidth) continue
    kept.add(i)
    used += w
  }
  let out = titleStyle(title)
  parsed.counts.forEach((c, i) => {
    if (kept.has(i)) out += sepStyled + toneForCount(c, theme)(c)
  })
  return out
}

/** The title row of a panel: built-in summaries split and styled, any other first line as styled. */
function panelHeader(
  panel: RenderedPanel,
  theme: Theme,
  width: number,
  sep: string,
  reserve = 0,
): { label: string; hint: string } {
  const raw = panel.headerText ?? stripAnsi(panel.rows[0] ?? "")
  if (!BUILTIN_PANEL_IDS.has(panel.id)) {
    return { label: fit(panel.rows[0] ?? "", Math.max(4, width - reserve)), hint: "" }
  }
  const parsed = parsePanelHeader(panel.id, raw)
  const hintRoom = parsed.hint ? visibleWidth(parsed.hint) + 3 : 0
  // The command hint gives way before the counts that tell what is happening.
  const withHint = Math.max(6, width - reserve - hintRoom)
  const needed = visibleWidth(
    [parsed.title, ...parsed.counts.filter((c) => countPriority(c) >= 3)].join(` ${sep} `),
  )
  const hint = parsed.hint && needed <= withHint ? parsed.hint : ""
  const budget = Math.max(6, width - reserve - (hint ? hintRoom : 0))
  return { label: styledPanelTitle(parsed, theme, budget, sep), hint }
}

const MARK_ORDER: readonly AgentStatusState[] = [
  "working",
  "failed",
  "paused",
  "stopped",
  "done",
  "idle",
  "queued",
]

function stateOf(word: string): AgentStatusState | undefined {
  const w = word.toLowerCase()
  if (w === "running" || w === "active") return "working"
  if (w === "error" || w === "errors") return "failed"
  if (w === "blocked") return "paused"
  return w in AGENT_STATUS_BADGES ? (w as AgentStatusState) : undefined
}

function roleStyle(theme: Theme, state: AgentStatusState): StyleFn {
  // A queued count is information, not punctuation: muted rather than the badge's dim.
  if (state === "queued") return theme.muted
  return themeToken(theme, AGENT_STATUS_BADGES[state].role) ?? theme.muted
}

/**
 * A panel's short form for tabs and the folded summary: `Todo 2/5`, `Tasks ⠋1 ✗1`. `spin` is
 * the working symbol (the spinner frame where it may turn, the still badge where it must not).
 * The name is accent bold on the active tab, muted on the others, bold in the summary. Another
 * extension's panel is named by the start of its first line (up to its first separator).
 */
export function panelToken(
  panel: RenderedPanel,
  theme: Theme,
  spin: string,
  opts: { tab?: boolean; active?: boolean; max?: number } = {},
): { text: string; spinning: boolean } {
  const max = opts.max ?? 28
  const nameStyle = opts.active
    ? maybeBold(theme, theme.accent)
    : opts.tab
      ? theme.muted
      : maybeBold(theme, theme.fg2)
  if (!BUILTIN_PANEL_IDS.has(panel.id)) {
    const plain = stripAnsi(panel.rows[0] ?? "").trim()
    const name = plain.split(/\s+(?:·|\||│)\s+/)[0]?.trim() || panel.id
    return { text: nameStyle(fit(name, Math.min(max, 20))), spinning: false }
  }
  const parsed = parsePanelHeader(panel.id, panel.headerText ?? stripAnsi(panel.rows[0] ?? ""))
  const name = BUILTIN_NAMES[panel.id] ?? parsed.title.split(/\s+/)[0] ?? panel.id
  let text = nameStyle(name)
  let spinning = false
  const fraction = /\b(\d+\/\d+)\b/.exec([parsed.title, ...parsed.counts].join(" "))
  if (fraction) text += ` ${theme.muted(fraction[1]!)}`
  const marks: { order: number; text: string }[] = []
  for (const c of parsed.counts) {
    const m = /^(\d+)\s+([a-z]+)/i.exec(c)
    const state = m && stateOf(m[2]!)
    if (!m || !state) continue
    const symbol = state === "working" ? badgeSymbol("working", spin) : badgeSymbol(state)
    if (state === "working" && symbol === spin) spinning = true
    marks.push({ order: MARK_ORDER.indexOf(state), text: roleStyle(theme, state)(`${symbol}${m[1]}`) })
  }
  // Live work first, then what needs a look, then the rest.
  marks.sort((a, b) => a.order - b.order)
  if (marks.length) text += ` ${marks.map((m) => m.text).join(" ")}`
  return { text: fit(text, max), spinning }
}

function borderRuleLine(
  leftCorner: string,
  rightCorner: string,
  leftLabel: string,
  rightLabel: string,
  width: number,
  ctx: RenderContext,
): string {
  const { theme } = ctx
  const b = boxChars(ctx)
  const border = theme.border
  const rightW = rightLabel ? visibleWidth(rightLabel) : 0
  const roomForBoth = width - 6 // corner + h + " " + left + " " + h + corner
  const showRight = rightW > 0 && rightW + 8 <= roomForBoth
  const leftBudget = showRight ? Math.max(4, roomForBoth - rightW - 3) : Math.max(4, roomForBoth)
  const leftFit = fit(leftLabel, leftBudget)
  const leftW = visibleWidth(leftFit)
  if (showRight) {
    const fill = Math.max(1, width - 8 - leftW - rightW)
    return `${border(`${leftCorner}${b.h}`)} ${leftFit} ${border(b.h.repeat(fill))} ${rightLabel} ${border(`${b.h}${rightCorner}`)}`
  }
  const fill = Math.max(1, width - 5 - leftW)
  return `${border(`${leftCorner}${b.h}`)} ${leftFit} ${border(`${b.h.repeat(fill)}${rightCorner}`)}`
}

function frameRow(row: string, innerW: number, ctx: RenderContext): string {
  const b = boxChars(ctx)
  return `${ctx.theme.border(b.v)} ${padCells(row, innerW)} ${ctx.theme.border(b.v)}`
}

function bottomEdge(width: number, ctx: RenderContext, cue = ""): string {
  const b = boxChars(ctx)
  const border = ctx.theme.border
  if (!cue) return border(`${b.bl}${b.h.repeat(Math.max(0, width - 2))}${b.br}`)
  return `${border(`${b.bl}${b.h.repeat(Math.max(1, width - 5 - visibleWidth(cue)))}`)} ${ctx.theme.dim(cue)} ${border(`${b.h}${b.br}`)}`
}

/**
 * The dock: every live panel in ONE rounded hairline frame above the composer, separated by
 * labeled internal rules (`├─ Todo · 2/4 ─┤`). The frame uses the border token, weaker than
 * the composer's focused border.
 */
export function renderUnifiedDock(
  panels: readonly RenderedPanel[],
  width: number,
  ctx: RenderContext,
): string[] {
  if (!panels.length) return []
  if (width < MIN_PANEL_FRAME_WIDTH) return panels.flatMap((p, i) => (i > 0 ? ["", ...p.rows] : p.rows))
  const { theme } = ctx
  const b = boxChars(ctx)
  const innerW = Math.max(1, width - 4)
  const out: string[] = []
  for (let i = 0; i < panels.length; i++) {
    const panel = panels[i]!
    const { label, hint } = panelHeader(panel, theme, width - 8, b.sep)
    out.push(
      borderRuleLine(
        i === 0 ? b.tl : b.teeL,
        i === 0 ? b.tr : b.teeR,
        label,
        hint && theme.dim(hint),
        width,
        ctx,
      ),
    )
    for (const row of panel.rows.slice(1)) out.push(frameRow(row, innerW, ctx))
  }
  out.push(bottomEdge(width, ctx))
  return out
}

/** Body rows cut to `max`, the last saying how many more there are. */
function capBody(body: readonly string[], max: number, theme: Theme, tail = ""): string[] {
  if (body.length <= max) return [...body]
  const keep = Math.max(1, max - 1)
  return [...body.slice(0, keep), theme.dim(`${viewEllipsis()} +${body.length - keep} more${tail}`)]
}

/**
 * The tabbed dock: one compact card with a tab per panel in its top border (status in each,
 * the active one accent bold), a key to cycle them, and a fixed body row cap. Tabs that do not
 * fit are counted in a "+N" marker; the active tab always shows.
 */
export function renderTabbedDock(
  panels: readonly RenderedPanel[],
  requestedActiveId: string | undefined,
  width: number,
  ctx: RenderContext,
  opts: { maxBodyRows?: number; cycleKey?: string } = {},
): { lines: string[]; hits: PanelTabHit[]; activeId: string } {
  const maxBodyRows = opts.maxBodyRows ?? TABBED_MAX_BODY_ROWS
  if (!panels.length) return { lines: [], hits: [], activeId: "" }
  const active = panels.find((p) => p.id === requestedActiveId) ?? panels[0]!
  if (width < MIN_PANEL_FRAME_WIDTH) {
    return { lines: active.rows.slice(0, maxBodyRows + 1), hits: [], activeId: active.id }
  }
  const { theme } = ctx
  if (panels.length === 1) {
    const body = capBody(active.rows.slice(1), maxBodyRows, theme)
    return {
      lines: renderUnifiedDock([{ ...active, rows: [active.rows[0] ?? "", ...body] }], width, ctx),
      hits: [],
      activeId: active.id,
    }
  }

  const b = boxChars(ctx)
  const innerW = Math.max(1, width - 4)
  const still = AGENT_STATUS_BADGES.working.symbol
  const sepText = ` ${b.sep} `
  const sepW = visibleWidth(sepText)

  // The right edge: the cycle key first, the active panel's command hint while there is room.
  const keyHint = opts.cycleKey ? `${maybeBold(theme, theme.fg2)(opts.cycleKey)}${theme.muted(" next")}` : ""
  const cmdHint = BUILTIN_PANEL_IDS.has(active.id)
    ? parsePanelHeader(active.id, active.headerText ?? stripAnsi(active.rows[0] ?? "")).hint
    : ""
  const tokens = panels.map((p) => {
    const isAct = p.id === active.id
    const token = panelToken(p, theme, still, { tab: true, active: isAct, max: 24 })
    const text = isAct && b.ascii ? `[${stripAnsi(token.text)}]` : token.text
    return { id: p.id, text, w: visibleWidth(text) }
  })
  const stripWidth = (list: typeof tokens) => list.reduce((n, t, i) => n + t.w + (i ? sepW : 0), 0)
  const rightFor = (withCmd: boolean, withKey: boolean) =>
    [withCmd && cmdHint ? theme.dim(cmdHint) : "", withKey ? keyHint : ""]
      .filter(Boolean)
      .join(theme.dim(sepText))
  const room = (right: string) => width - 6 - (right ? visibleWidth(right) + 3 : 0)

  // Fit as many tabs as possible, keeping the active one. The command hint gives way to tabs;
  // the cycle key stays (hidden tabs show as "+N") unless not even the active tab fits beside it.
  const activeIndex = panels.indexOf(active)
  const marker = (hidden: number) => (hidden ? sepW + visibleWidth(`+${hidden}`) : 0)
  const choose = (budget: number) => {
    for (let count = tokens.length; count >= 1; count--) {
      const start = Math.min(Math.max(0, activeIndex - count + 1), tokens.length - count)
      const shown = tokens.slice(start, start + count)
      if (stripWidth(shown) + marker(tokens.length - count) <= budget) return { start, shown }
    }
    return { start: activeIndex, shown: [tokens[activeIndex]!] }
  }
  let right = rightFor(true, true)
  let picked = choose(room(right))
  if (picked.shown.length < tokens.length && cmdHint) {
    right = rightFor(false, true)
    picked = choose(room(right))
  }
  if (keyHint && stripWidth(picked.shown) + marker(tokens.length - picked.shown.length) > room(right)) {
    right = ""
    picked = choose(room(""))
  }
  const hidden = tokens.length - picked.shown.length
  // "+N" keeps its room: a tab that does not fit is cut short before it.
  const markerWidth = marker(hidden)

  const hits: PanelTabHit[] = []
  let strip = ""
  let cursorX = 3 // corner + h + " "
  picked.shown.forEach((t, i) => {
    if (i > 0) {
      strip += theme.dim(sepText)
      cursorX += sepW
    }
    const fitted = fit(t.text, Math.max(4, room(right) - (cursorX - 3) - markerWidth))
    const w = visibleWidth(fitted)
    hits.push({ id: t.id, x: cursorX, width: w })
    strip += fitted
    cursorX += w
  })
  if (hidden) strip += theme.dim(`${sepText}+${hidden}`)
  const topLine = borderRuleLine(b.tl, b.tr, strip, right, width, ctx)

  const body = capBody(
    active.rows.slice(1),
    maxBodyRows,
    theme,
    cmdHint && !right.includes(cmdHint) ? ` ${b.sep} ${cmdHint}` : "",
  )
  const lines = [topLine, ...body.map((row) => frameRow(row, innerW, ctx)), bottomEdge(width, ctx)]
  return { lines, hits, activeId: active.id }
}

/**
 * The float card: a compact rounded frame in the border token (no fill), anchored at the
 * bottom right just above the input. Rows past `maxHeight` scroll with ↑/↓ cues.
 */
export function renderFloatCard(
  panels: readonly RenderedPanel[],
  width: number,
  maxHeight: number,
  scrollOffset: number,
  ctx: RenderContext,
): { lines: string[]; maxScroll: number } {
  if (!panels.length || maxHeight < FLOAT_MIN_ROWS || width < MIN_PANEL_FRAME_WIDTH) {
    return { lines: [], maxScroll: 0 }
  }
  const { theme } = ctx
  const b = boxChars(ctx)
  const innerW = Math.max(1, width - 4)

  const contentRows: string[] = []
  for (const row of panels[0]!.rows.slice(1)) contentRows.push(frameRow(row, innerW, ctx))
  for (const p of panels.slice(1)) {
    const { label, hint } = panelHeader(p, theme, width - 8, b.sep)
    contentRows.push(borderRuleLine(b.teeL, b.teeR, label, hint && theme.dim(hint), width, ctx))
    for (const row of p.rows.slice(1)) contentRows.push(frameRow(row, innerW, ctx))
  }

  const innerBudget = Math.max(1, maxHeight - 2)
  const maxScroll = Math.max(0, contentRows.length - innerBudget)
  const clamped = Math.max(0, Math.min(scrollOffset, maxScroll))
  const visible = contentRows.slice(clamped, clamped + innerBudget)
  const upCue = clamped > 0 ? `${glyphs.arrowUp}${clamped}` : ""
  const downRemaining = contentRows.length - (clamped + visible.length)
  const downCue = downRemaining > 0 ? `${glyphs.arrowDown}${downRemaining}` : ""

  const first = panelHeader(panels[0]!, theme, width - 8, b.sep, upCue ? visibleWidth(upCue) + 3 : 0)
  const topRight = upCue ? theme.dim(upCue) : first.hint && theme.dim(first.hint)
  const topLine = borderRuleLine(b.tl, b.tr, first.label, topRight, width, ctx)
  return { lines: [topLine, ...visible, bottomEdge(width, ctx, downCue)], maxScroll }
}

/**
 * The dock a float card falls back to: the unified dock's frame, its body (later panels'
 * header rules included) cut to `maxBodyRows` and scrolled like the float card, with the same
 * ↑N / ↓N cues in its edges.
 */
export function renderCappedDock(
  panels: readonly RenderedPanel[],
  width: number,
  scrollOffset: number,
  ctx: RenderContext,
  maxBodyRows = FLOAT_FALLBACK_MAX_BODY_ROWS,
): { lines: string[]; maxScroll: number } {
  if (width < MIN_PANEL_FRAME_WIDTH) return { lines: renderUnifiedDock(panels, width, ctx), maxScroll: 0 }
  return renderFloatCard(panels, width, Math.max(1, maxBodyRows) + 2, scrollOffset, ctx)
}

/** Panel rows a sidebar would show, headers left out: below SIDEBAR_MIN_ROWS it docks instead. */
export function sidebarBodyRows(panels: readonly RenderedPanel[]): number {
  return panels.reduce((n, p) => n + Math.max(0, p.rows.length - 1), 0)
}

/**
 * The sidebar: a full-height column behind a vertical hairline. Each panel has a title row
 * (its command hint at the right), a hairline rule and its rows; a blank row separates them.
 * Returns exactly `height` rows of `width` cells.
 */
export function renderSidebarColumn(
  panels: readonly RenderedPanel[],
  width: number,
  height: number,
  scrollOffset: number,
  ctx: RenderContext,
): { lines: string[]; maxScroll: number } {
  const { theme } = ctx
  const b = boxChars(ctx)
  const inner = Math.max(1, width - 4)
  const content: string[] = []
  panels.forEach((p, i) => {
    if (i > 0) content.push("")
    const { label, hint } = panelHeader(p, theme, inner, b.sep, 0)
    const hintW = hint ? visibleWidth(hint) : 0
    if (hint && visibleWidth(label) + 2 + hintW <= inner) {
      content.push(`${label}${" ".repeat(inner - visibleWidth(label) - hintW)}${theme.dim(hint)}`)
    } else content.push(fit(label, inner))
    content.push(theme.border(b.h.repeat(inner)))
    for (const row of p.rows.slice(1)) content.push(row)
  })
  // Row 0 lines up with the header; the panels start below it.
  const room = Math.max(0, height - 1)
  const maxScroll = Math.max(0, content.length - room)
  const clamped = Math.max(0, Math.min(scrollOffset, maxScroll))
  const shown = content.slice(clamped, clamped + room)
  const below = content.length - (clamped + shown.length)
  if (below > 0 && shown.length) shown[shown.length - 1] = theme.dim(`${glyphs.arrowDown} ${below} more`)
  if (clamped > 0 && shown.length) shown[0] = theme.dim(`${glyphs.arrowUp} ${clamped} more`)
  const rail = theme.border(b.v)
  const row = (text: string) => ` ${rail} ${padCells(text, inner)} `
  return {
    lines: [row(""), ...shown.map(row), ...Array.from({ length: room - shown.length }, () => row(""))],
    maxScroll,
  }
}

/**
 * Folded panels on one line in the dock's place: `▸ Todo 2/5 · Tasks ⠋1   ctrl+t expand`.
 * `spin` is the shared spinner frame; `spinning` says it is in the line and must keep turning.
 */
export function renderCollapsedPanels(
  panels: readonly RenderedPanel[],
  width: number,
  ctx: RenderContext,
  opts: { spin: string; expandKey?: string },
): { line: string; spinning: boolean } {
  if (!panels.length) return { line: "", spinning: false }
  const { theme } = ctx
  const b = boxChars(ctx)
  let spinning = false
  const tokens = panels.map((p) => {
    const token = panelToken(p, theme, opts.spin)
    spinning ||= token.spinning
    return token.text
  })
  const lead = `${theme.dim(b.fold)} `
  const leadW = visibleWidth(lead)
  const hint = opts.expandKey ? `${maybeBold(theme, theme.fg2)(opts.expandKey)}${theme.muted(" expand")}` : ""
  const hintW = hint ? visibleWidth(hint) : 0
  const sep = theme.dim(` ${b.sep} `)
  const all = tokens.join(sep)
  // The right column of the line lines up with the input box's right edge.
  const room = width - 1 - leadW
  const showHint = hint && visibleWidth(all) + 3 + hintW <= room
  const body = fit(all, showHint ? room - 3 - hintW : room)
  const pad = showHint ? Math.max(3, width - 1 - leadW - visibleWidth(body) - hintW) : 0
  return { line: `${lead}${body}${showHint ? `${" ".repeat(pad)}${hint}` : ""}`, spinning }
}

/**
 * Whether a rendered row is blank (no text and no painted background) from column `from` on,
 * so a floating card there would hide nothing. A wide character crossing `from` counts. Text in
 * the cells of `ignore` (a message's clock) does not; a background painted there still does.
 */
export function blankFrom(row: string, from: number, ignore?: { from: number; to: number }): boolean {
  let painted = false
  for (const cell of cellsOf(row)) {
    if (cell.escape) {
      // biome-ignore lint/suspicious/noControlCharactersInRegex: reading SGR parameters
      const sgr = /^\x1b\[([0-9;:]*)m$/.exec(cell.text)
      if (!sgr) continue
      const params = sgr[1]!.split(/[;:]/)
      for (let i = 0; i < params.length; i++) {
        const n = Number(params[i] || 0)
        if (n === 0 || n === 49) painted = false
        else if ((n >= 40 && n <= 47) || (n >= 100 && n <= 107)) painted = true
        else if (n === 48) {
          painted = true
          i += params[i + 1] === "5" ? 2 : 4
        } else if (n === 38 || n === 58) i += params[i + 1] === "5" ? 2 : 4
        else if (n === 7) painted = true
        else if (n === 27) painted = false
      }
      continue
    }
    if (cell.col + cell.width <= from) continue
    if (painted) return false
    if (ignore && cell.col >= ignore.from && cell.col + cell.width <= ignore.to) continue
    if (cell.text.trim() !== "") return false
  }
  return true
}
