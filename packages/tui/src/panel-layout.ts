import type { TuiPanelLayout } from "@amira/api"
import {
  bold,
  compose,
  RESET,
  type RenderContext,
  type StyleFn,
  stripAnsi,
  type Theme,
  themeToken,
  truncateToWidth,
  underline,
  visibleWidth,
} from "@amira/tui-kit"
import { asciiGlyphs, glyphs, viewEllipsis } from "./glyphs.ts"

/** Minimum content width in cells to float live panels in the top-right corner without squeezing. */
export const FLOAT_MIN_COLS = 120
/** Minimum content width in cells to place live panels in a dedicated right sidebar split. */
export const SIDEBAR_MIN_COLS = 120
/** Horizontal gap between the conversation column and the right sidebar or floating card. */
export const SIDEBAR_GAP = 2
/** Maximum visible body rows inside the compact tabbed bottom dock. */
export const TABBED_MAX_BODY_ROWS = 5
/** Minimum width required to draw rounded hairline frames around live panels. */
const MIN_PANEL_FRAME_WIDTH = 18

export interface RenderedPanel {
  id: string
  /** Untruncated raw header text (from PanelLine[0]) so title, counts, and /cmd hint never clip early. */
  headerText?: string
  /** Rendered ANSI rows produced by renderViewLines; row 0 is always the summary/header line. */
  rows: string[]
}

export interface PanelTabHit {
  id: string
  x: number
  width: number
}

export interface PanelPlacement {
  /** Active placement mode for this frame. */
  mode: "float" | "sidebar" | "dock" | "tabbed"
  /** Whether panels render as a dedicated side split (shrinking leftWidth). */
  sidebar: boolean
  /** Whether panels float overlaid at the top-right without shrinking leftWidth. */
  floating: boolean
  leftWidth: number
  /** Width of the floating card or right sidebar (0 when rendered at bottom). */
  sidebarWidth: number
  gap: number
  /** Active bottom layout when not rendered on the side/floating. */
  bottomMode: "dock" | "tabbed"
}

/** Decide whether panels float overlaid at top-right, split into a sidebar, or dock at the bottom. */
export function resolvePanelLayout(
  totalWidth: number,
  setting: TuiPanelLayout,
  hasPanels: boolean,
  collapsed: boolean,
): PanelPlacement {
  const bottomMode: "dock" | "tabbed" =
    setting === "tabbed" || setting === "auto" || setting === "float" ? "tabbed" : "dock"
  if (!hasPanels || collapsed) {
    return {
      mode: bottomMode,
      sidebar: false,
      floating: false,
      leftWidth: totalWidth,
      sidebarWidth: 0,
      gap: 0,
      bottomMode,
    }
  }
  if ((setting === "float" || setting === "auto") && totalWidth >= FLOAT_MIN_COLS) {
    const cardWidth = Math.min(46, Math.max(36, Math.floor(totalWidth * 0.28)))
    return {
      mode: "float",
      sidebar: false,
      floating: true,
      leftWidth: totalWidth,
      sidebarWidth: cardWidth,
      gap: SIDEBAR_GAP,
      bottomMode,
    }
  }
  if (setting === "sidebar" && totalWidth >= SIDEBAR_MIN_COLS) {
    const sidebarWidth = Math.min(44, Math.max(34, Math.floor(totalWidth * 0.28)))
    const leftWidth = Math.max(60, totalWidth - sidebarWidth - SIDEBAR_GAP)
    return {
      mode: "sidebar",
      sidebar: true,
      floating: false,
      leftWidth,
      sidebarWidth,
      gap: SIDEBAR_GAP,
      bottomMode,
    }
  }
  return {
    mode: bottomMode,
    sidebar: false,
    floating: false,
    leftWidth: totalWidth,
    sidebarWidth: 0,
    gap: 0,
    bottomMode,
  }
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
    ascii,
  }
}

interface ParsedHeader {
  title: string
  counts: string[]
  hint: string
}

/**
 * Split a panel's first summary row ("5 background tasks · 2 queued · 3 working · /tasks to see or stop")
 * into its title, semantic count badges, and trailing command hint.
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
  if (/\b(?:paused|warning|blocked)\b/i.test(text)) return theme.warning
  return theme.muted
}

function compactTitle(title: string, compact: boolean): string {
  if (!compact) return title
  const bg = /^(\d+)\s+background tasks?$/i.exec(title)
  return bg ? `${bg[1]} tasks` : title
}

function styledPanelTitle(
  parsed: ParsedHeader,
  theme: Theme,
  maxWidth: number,
  sep: string,
  compact = false,
): string {
  const dim = themeToken(theme, "dim") ?? theme.muted
  const fg2 = themeToken(theme, "fg2") ?? theme.text
  const titleStyle = maybeBold(theme, fg2)
  const sepStyled = dim(` ${sep} `)
  const sepW = visibleWidth(` ${sep} `)
  const title = compactTitle(parsed.title, compact)

  if (visibleWidth(title) >= maxWidth) {
    return titleStyle(truncateToWidth(title, maxWidth, viewEllipsis()))
  }
  let out = titleStyle(title)
  let used = visibleWidth(title)
  for (const c of parsed.counts) {
    const w = visibleWidth(c)
    if (used + sepW + w > maxWidth) break
    out += sepStyled + toneForCount(c, theme)(c)
    used += sepW + w
  }
  return out
}

function paintSurface(text: string, bgStyle: StyleFn | undefined): string {
  if (!bgStyle) return text
  const open = bgStyle("\0").split("\0")[0]!
  return bgStyle(text.replaceAll(RESET, RESET + open).replaceAll("\x1b[49m", `\x1b[49m${open}`))
}

function borderRuleLine(
  leftCorner: string,
  rightCorner: string,
  leftLabel: string,
  rightLabel: string,
  width: number,
  ctx: RenderContext,
  opts?: { borderStyle?: StyleFn; bgStyle?: StyleFn },
): string {
  const { theme } = ctx
  const b = boxChars(ctx)
  const border = opts?.borderStyle ?? theme.border
  const dim = themeToken(theme, "dim") ?? theme.muted
  const rightW = rightLabel ? visibleWidth(rightLabel) : 0
  const roomForBoth = width - 6 // corner + h + " " + left + " " + h + corner
  const showRight = rightW > 0 && rightW + 8 <= roomForBoth
  const leftBudget = showRight ? Math.max(4, roomForBoth - rightW - 3) : Math.max(4, roomForBoth)
  const leftFit =
    visibleWidth(leftLabel) > leftBudget ? truncateToWidth(leftLabel, leftBudget, b.ellipsis) : leftLabel
  const leftW = visibleWidth(leftFit)

  let line: string
  if (showRight) {
    const fill = Math.max(1, width - 8 - leftW - rightW)
    line = `${border(`${leftCorner}${b.h}`)} ${leftFit} ${border(b.h.repeat(fill))} ${dim(rightLabel)} ${border(`${b.h}${rightCorner}`)}`
  } else {
    const fill = Math.max(1, width - 5 - leftW)
    line = `${border(`${leftCorner}${b.h}`)} ${leftFit} ${border(`${b.h.repeat(fill)}${rightCorner}`)}`
  }
  return paintSurface(line, opts?.bgStyle)
}

/**
 * Variant B — Unified Bottom Dock Card: all active live panels share ONE rounded hairline frame
 * above the composer, separated by labeled internal horizontal rules (`├─ Todo · 2/4 ─┤`).
 */
export function renderUnifiedDock(
  panels: readonly RenderedPanel[],
  width: number,
  ctx: RenderContext,
): string[] {
  if (!panels.length) return []
  if (width < MIN_PANEL_FRAME_WIDTH) {
    return panels.flatMap((p, i) => (i > 0 ? ["", ...p.rows] : p.rows))
  }
  const { theme } = ctx
  const b = boxChars(ctx)
  const border = theme.border
  const innerW = Math.max(1, width - 4)
  const out: string[] = []

  for (let i = 0; i < panels.length; i++) {
    const panel = panels[i]!
    const parsed = parsePanelHeader(panel.id, panel.headerText ?? panel.rows[0] ?? "")
    const titleBudget = Math.max(6, width - 8 - (parsed.hint ? visibleWidth(parsed.hint) + 3 : 0))
    const label = styledPanelTitle(parsed, theme, titleBudget, b.sep, width <= 48)
    out.push(borderRuleLine(i === 0 ? b.tl : b.teeL, i === 0 ? b.tr : b.teeR, label, parsed.hint, width, ctx))
    const body = panel.rows.slice(1)
    for (const row of body) {
      out.push(`${border(b.v)} ${padCells(row, innerW)} ${border(b.v)}`)
    }
  }
  out.push(border(`${b.bl}${b.h.repeat(Math.max(0, width - 2))}${b.br}`))
  return out
}

/** Short tab label for a panel inside the Variant B2 tabbed dock top border. */
function shortTabLabel(panel: RenderedPanel): string {
  const parsed = parsePanelHeader(panel.id, panel.headerText ?? panel.rows[0] ?? "")
  const bg = /^(\d+)\s+background tasks?$/i.exec(parsed.title)
  if (bg) return `Tasks ${bg[1]}`
  return parsed.title
}

/**
 * Variant B2 — Tabbed Bottom Dock: a single compact rounded hairline card with clickable tab
 * labels in the top border and a fixed body row cap so even many active panels never flood.
 */
export function renderTabbedDock(
  panels: readonly RenderedPanel[],
  requestedActiveId: string | undefined,
  width: number,
  ctx: RenderContext,
  maxBodyRows = TABBED_MAX_BODY_ROWS,
): { lines: string[]; hits: PanelTabHit[]; activeId: string } {
  if (!panels.length) return { lines: [], hits: [], activeId: "" }
  const active = panels.find((p) => p.id === requestedActiveId) ?? panels[0]!
  if (width < MIN_PANEL_FRAME_WIDTH) {
    return { lines: active.rows.slice(0, maxBodyRows + 1), hits: [], activeId: active.id }
  }
  if (panels.length === 1) {
    const single = active
    const body = single.rows.slice(1)
    const clipped =
      body.length > maxBodyRows
        ? [
            ...body.slice(0, Math.max(1, maxBodyRows - 1)),
            (themeToken(ctx.theme, "dim") ?? ctx.theme.muted)(
              `${viewEllipsis()} +${body.length - (maxBodyRows - 1)} more`,
            ),
          ]
        : body
    return {
      lines: renderUnifiedDock(
        [{ id: single.id, headerText: single.headerText, rows: [single.rows[0] ?? "", ...clipped] }],
        width,
        ctx,
      ),
      hits: [],
      activeId: single.id,
    }
  }

  const { theme } = ctx
  const b = boxChars(ctx)
  const border = theme.border
  const dim = themeToken(theme, "dim") ?? theme.muted
  const innerW = Math.max(1, width - 4)

  const parsedActive = parsePanelHeader(active.id, active.headerText ?? active.rows[0] ?? "")
  const rightHint = parsedActive.hint
  const rightW = rightHint ? visibleWidth(rightHint) : 0
  const showRight = rightW > 0 && rightW + 14 <= width - 6
  const tabBudget = Math.max(8, width - 6 - (showRight ? rightW + 3 : 0))

  const sepText = ` ${b.sep} `
  const sepW = visibleWidth(sepText)
  const hits: PanelTabHit[] = []
  let tabStrip = ""
  let used = 0
  let cursorX = 3 // tl + h + " "

  for (let i = 0; i < panels.length; i++) {
    const p = panels[i]!
    const isAct = p.id === active.id
    const raw = shortTabLabel(p)
    const labelText = isAct && b.ascii ? `[${raw}]` : raw
    const prefixW = i > 0 ? sepW : 0
    const avail = tabBudget - used - prefixW
    if (avail < 4) break
    const fitted = visibleWidth(labelText) > avail ? truncateToWidth(labelText, avail, b.ellipsis) : labelText
    const w = visibleWidth(fitted)
    if (i > 0) {
      tabStrip += dim(sepText)
      used += sepW
      cursorX += sepW
    }
    const styled = isAct
      ? isStyled(theme)
        ? compose(bold, underline, theme.accent)(fitted)
        : fitted
      : theme.muted(fitted)
    hits.push({ id: p.id, x: cursorX, width: w })
    tabStrip += styled
    used += w
    cursorX += w
  }

  const topLine = showRight
    ? `${border(`${b.tl}${b.h}`)} ${tabStrip} ${border(b.h.repeat(Math.max(1, width - 8 - used - rightW)))} ${dim(rightHint)} ${border(`${b.h}${b.tr}`)}`
    : `${border(`${b.tl}${b.h}`)} ${tabStrip} ${border(`${b.h.repeat(Math.max(1, width - 5 - used))}${b.tr}`)}`

  const body = active.rows.slice(1)
  const visibleBody =
    body.length > maxBodyRows
      ? [
          ...body.slice(0, Math.max(1, maxBodyRows - 1)),
          dim(
            `${b.ellipsis} +${body.length - Math.max(1, maxBodyRows - 1)} more${rightHint ? ` ${b.sep} ${rightHint}` : ""}`,
          ),
        ]
      : body

  const lines = [
    topLine,
    ...visibleBody.map((row) => `${border(b.v)} ${padCells(row, innerW)} ${border(b.v)}`),
    border(`${b.bl}${b.h.repeat(Math.max(0, width - 2))}${b.br}`),
  ]
  return { lines, hits, activeId: active.id }
}

/**
 * Variant B1 / Float — Compact rounded hairline card for a right sidebar split or a top-right
 * floating overlay card (`elevated: true` paints an opaque recessed surface so underlying
 * transcript text never bleeds through).
 */
export function renderSidebarDock(
  panels: readonly RenderedPanel[],
  width: number,
  height: number,
  scrollOffset: number,
  ctx: RenderContext,
  opts?: { elevated?: boolean },
): { lines: string[]; maxScroll: number } {
  if (!panels.length || height < 3 || width < MIN_PANEL_FRAME_WIDTH) {
    return { lines: [], maxScroll: 0 }
  }
  const { theme } = ctx
  const b = boxChars(ctx)
  const elevated = opts?.elevated === true
  const border = elevated ? (themeToken(theme, "borderFocused") ?? theme.border) : theme.border
  const bgStyle = elevated && ctx.color ? themeToken(theme, "codeBg") : undefined
  const dim = themeToken(theme, "dim") ?? theme.muted
  const innerW = Math.max(1, width - 4)

  const first = panels[0]!
  const firstParsed = parsePanelHeader(first.id, first.headerText ?? first.rows[0] ?? "")

  const contentRows: string[] = []
  for (const row of first.rows.slice(1)) {
    contentRows.push(paintSurface(`${border(b.v)} ${padCells(row, innerW)} ${border(b.v)}`, bgStyle))
  }
  for (let i = 1; i < panels.length; i++) {
    const p = panels[i]!
    const parsed = parsePanelHeader(p.id, p.headerText ?? p.rows[0] ?? "")
    const titleBudget = Math.max(6, width - 8 - (parsed.hint ? visibleWidth(parsed.hint) + 3 : 0))
    const label = styledPanelTitle(parsed, theme, titleBudget, b.sep, true)
    contentRows.push(
      borderRuleLine(b.teeL, b.teeR, label, parsed.hint, width, ctx, { borderStyle: border, bgStyle }),
    )
    for (const row of p.rows.slice(1)) {
      contentRows.push(paintSurface(`${border(b.v)} ${padCells(row, innerW)} ${border(b.v)}`, bgStyle))
    }
  }

  const innerBudget = Math.max(1, height - 2)
  const maxScroll = Math.max(0, contentRows.length - innerBudget)
  const clamped = Math.max(0, Math.min(scrollOffset, maxScroll))
  const visible = contentRows.slice(clamped, clamped + innerBudget)

  const upCue = clamped > 0 ? `${glyphs.arrowUp}${clamped}` : ""
  const downRemaining = contentRows.length - (clamped + visible.length)
  const downCue = downRemaining > 0 ? `${glyphs.arrowDown}${downRemaining}` : ""

  const topRight = upCue || firstParsed.hint
  const topTitleBudget = Math.max(6, width - 8 - (topRight ? visibleWidth(topRight) + 3 : 0))
  const topLabel = styledPanelTitle(firstParsed, theme, topTitleBudget, b.sep, true)
  const topLine = borderRuleLine(b.tl, b.tr, topLabel, topRight, width, ctx, {
    borderStyle: border,
    bgStyle,
  })

  const rawBottom = downCue
    ? `${border(`${b.bl}${b.h.repeat(Math.max(1, width - 5 - visibleWidth(downCue)))}`)} ${dim(downCue)} ${border(`${b.h}${b.br}`)}`
    : border(`${b.bl}${b.h.repeat(Math.max(0, width - 2))}${b.br}`)
  const bottomLine = paintSurface(rawBottom, bgStyle)

  return { lines: [topLine, ...visible, bottomLine], maxScroll }
}

/** Compact single-line summary per panel when folded with Ctrl+T. */
export function renderCollapsedPanels(
  panels: readonly RenderedPanel[],
  width: number,
  inset: string,
): string[] {
  const room = Math.max(1, width - inset.length)
  return panels
    .map((p) => p.rows[0] ?? "")
    .filter(Boolean)
    .map((row) => inset + truncateToWidth(row, room, viewEllipsis()))
}
