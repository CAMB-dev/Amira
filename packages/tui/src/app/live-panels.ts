// Owns the live panels' state for the bottom area and the right edge: where they go each frame
// (float card, sidebar, dock or tabs), folding, the active tab, scrolling and their redraws.
import {
  DEFAULT_TUI_PANEL_LAYOUT,
  DEFAULT_TUI_PANEL_STYLE,
  type PanelLine,
  type TuiPanelLayout,
  type TuiPanelStyle,
} from "@amira/api"
import type { Agent } from "@amira/core"
import type { PanelRegistry } from "@amira/host"
import { type RenderContext, Spinner } from "@amira/tui-kit"
import { glyphs, viewEllipsis } from "../glyphs.ts"
import {
  bottomPanelMode,
  FLOAT_CARD_WIDTH,
  type PanelTabHit,
  preferredPanelMode,
  type RenderedPanel,
  renderCappedDock,
  renderCollapsedPanels,
  renderFloatCard,
  renderSidebarColumn,
  renderTabbedDock,
  renderUnifiedDock,
  SIDEBAR_INNER_WIDTH,
  SIDEBAR_MIN_ROWS,
  SIDEBAR_WIDTH,
  type SidePanels,
  sidebarBodyRows,
} from "../panel-layout.ts"
import { badgeSymbol, spinnerFrameAt, statusBadge } from "../status-badge.ts"
import { visibleAnimation } from "../view-animation.ts"
import { renderViewLines } from "../view-lines.ts"

/** The functions are read at draw time: the agent is replaced on a session switch. */
export interface LivePanelsDeps {
  panels?: PanelRegistry
  agent: () => Agent
  /** The running command's spinner frame, which a panel may show. */
  commandSpinner: () => string
  panelLayout?: () => TuiPanelLayout
  panelStyle?: () => TuiPanelStyle
  /**
   * The terminal's columns, margins included: the layout thresholds (120 columns) count them,
   * not the content width. Without it, the width drawn at.
   */
  columns?: () => number
  /** Key labels for the fold and cycle hints. */
  keyLabel: (action: "panels.toggle" | "panels.next-tab") => string | undefined
  /** Redraw again after `intervalMs` (default: the spinner's): what is shown animates. */
  spinNext: (intervalMs?: number) => void
  requestRender: () => void
}

export interface LivePanels {
  /** Panels at the right edge this frame, decided before the bottom area is laid out. */
  side(width: number, ctx: RenderContext): SidePanels | undefined
  /**
   * The float card would cover transcript text: this frame they dock above the input, in a
   * dock capped to about the card's height (its rows scroll like the card's).
   */
  dockSide(): void
  /** Scroll the float card, sidebar or the capped dock it fell back to; false with nothing to scroll. */
  scrollSide(delta: number): boolean
  nextTab(): boolean
  /** Click on a tab: true when `id` is one. */
  selectTab(id: string): boolean
  toggle(): void
  /** Folded by tui.panelStyle, turned over by the fold key. */
  folded(): boolean
  /**
   * The bottom area's panel rows and whether they show the command spinner: one summary line
   * when folded (`byRoom`: folded for want of rows, so without the expand key), else the dock or
   * the tabs. None while the panels are at the side.
   */
  lines(
    width: number,
    ctx: RenderContext,
    folded: boolean,
    byRoom?: boolean,
  ): { lines: string[]; command: boolean }
  /** Starts a new frame: panels render again. */
  newFrame(): void
  /** The panels are at the side this frame. */
  readonly atSide: boolean
  /** Panels at the side show the command spinner. */
  readonly sideCommandSpinner: boolean
  /** Tab hit areas of the last lines() call, on its first row. */
  readonly tabHits: readonly PanelTabHit[]
}

const rawPanelHeader = (line: PanelLine | undefined): string => {
  if (!line) return ""
  if (line.kind !== "segments") return line.text
  return line.parts.map((part) => ("text" in part && typeof part.text === "string" ? part.text : "")).join("")
}

/** Whether resolved panel lines show `glyph` (the spinner frame a badge or the command used). */
const showsGlyph = (lines: readonly PanelLine[], glyph: string) =>
  !!glyph &&
  lines.some((line) =>
    line.kind === "segments"
      ? line.parts.some(
          (part) => "text" in part && typeof part.text === "string" && part.text.includes(glyph),
        )
      : line.text.includes(glyph),
  )

export function createLivePanels(deps: LivePanelsDeps): LivePanels {
  /** The fold key turned the panels the other way from tui.panelStyle. */
  let toggled = false
  let shownStyle: TuiPanelStyle | undefined
  let tabHits: PanelTabHit[] = []
  /** The panels the tabbed dock had tabs for last, for the key that cycles them. */
  let tabIds: string[] = []
  let activeTab: string | undefined
  /** Panels seen in the last frame and their failure counts: a new or newly failing one comes to the front. */
  let seen = new Map<string, number>()
  let sideKind: SidePanels["kind"] | undefined
  /** The float card fell back to the dock this frame: the dock is capped and scrolls. */
  let floatFallback = false
  /**
   * The capped dock's own scroll: the float card, tried first each frame at its full height,
   * would clamp a shared one back to its top.
   */
  let dockScroll = 0
  let dockMaxScroll = 0
  /** The sidebar showed in the last frame: it stays down to fewer rows. */
  let sidebarShown = false
  let sideCommandSpinner = false
  let sideScroll = 0
  let sideMaxScroll = 0
  /** Snapshots of this frame by width and fold, so relayouts do not render the panels again. */
  let snapshots = new Map<string, RenderedPanel[]>()

  const layout = (): TuiPanelLayout => deps.panelLayout?.() ?? DEFAULT_TUI_PANEL_LAYOUT
  const folded = (): boolean => {
    const style = deps.panelStyle?.() ?? DEFAULT_TUI_PANEL_STYLE
    // A new style starts unturned.
    if (style !== shownStyle) {
      shownStyle = style
      toggled = false
    }
    return (style === "collapsed") !== toggled
  }

  const snapshot = (room: number, ctx: RenderContext, collapsed: boolean): RenderedPanel[] => {
    const key = `${room}:${collapsed}`
    const cached = snapshots.get(key)
    if (cached) return cached
    const agent = deps.agent()
    const now = Date.now()
    let badgeSpun = false
    let commandAsked = false
    const frame = spinnerFrameAt(now)
    const working = badgeSymbol("working", frame)
    const rawSpinner = deps.commandSpinner()
    const command = rawSpinner ? Spinner.forGlyphs(rawSpinner, ctx.glyphs ?? glyphs) : ""
    const list = (
      deps.panels?.size && agent
        ? deps.panels.snapshot({
            width: room,
            now,
            get spinner() {
              if (command) commandAsked = true
              return command
            },
            statusBadge: (state, options) => {
              if (state === "working") badgeSpun = true
              return statusBadge(state, frame, options)
            },
            glyphs: { separator: glyphs.separator, more: viewEllipsis() },
            sessionId: agent.sessionId,
            data: agent.data,
            collapsed,
          })
        : []
    )
      .map(
        (p): RenderedPanel => ({
          id: p.id,
          headerText: rawPanelHeader(p.lines[0]),
          rows: renderViewLines(p.lines, ctx.theme, room, { spinner: frame, now, render: ctx }),
          // Which panel turned which spinner: only the ones shown keep the screen redrawing.
          spinning: badgeSpun && showsGlyph(p.lines, working),
          commandSpinner: commandAsked && showsGlyph(p.lines, command),
        }),
      )
      .filter((p) => p.rows.length > 0)
    snapshots.set(key, list)
    return list
  }

  /** The tab to show: the one chosen, unless a panel appeared or started failing since the last frame. */
  const front = (panels: readonly RenderedPanel[]): string | undefined => {
    let first: string | undefined
    const next = new Map<string, number>()
    for (const p of panels) {
      const failures = /(\d+)\s+(?:failed|errors?)\b/i.exec(p.headerText ?? "")
      const count = failures ? Number(failures[1]) : 0
      next.set(p.id, count)
      const before = seen.get(p.id)
      // The first of several that changed at once, in panel order.
      if (!first && seen.size && (before === undefined || count > before)) first = p.id
    }
    seen = next
    return first ?? activeTab
  }

  /** Spinners of the panels shown turn; true when one shows the command spinner. */
  const shown = (panels: readonly RenderedPanel[]) => {
    if (panels.some((p) => p.spinning)) deps.spinNext()
    return panels.some((p) => p.commandSpinner)
  }

  return {
    side(width, ctx) {
      snapshots = new Map()
      sideKind = undefined
      floatFallback = false
      sideCommandSpinner = false
      sideMaxScroll = 0
      const wasSidebar = sidebarShown
      sidebarShown = false
      if (!deps.panels?.size || !deps.agent() || folded()) return undefined
      const mode = preferredPanelMode(deps.columns?.() ?? width, layout())
      if (mode !== "float" && mode !== "sidebar") return undefined
      const panels = snapshot(mode === "float" ? FLOAT_CARD_WIDTH - 4 : SIDEBAR_INNER_WIDTH, ctx, false)
      if (!panels.length) return undefined
      // A sidebar with a few rows wastes its column: those dock instead. Once shown it stays
      // down to half as many, so the transcript does not rewrap as each task starts and ends.
      if (mode === "sidebar") {
        const min = wasSidebar ? Math.ceil(SIDEBAR_MIN_ROWS / 2) : SIDEBAR_MIN_ROWS
        if (sidebarBodyRows(panels) < min) return undefined
        sidebarShown = true
      }
      const chosen = front(panels)
      if (chosen) activeTab = chosen
      sideKind = mode
      sideCommandSpinner = panels.some((p) => p.commandSpinner)
      const draw = (lines: string[], maxScroll: number) => {
        sideMaxScroll = maxScroll
        sideScroll = Math.max(0, Math.min(sideScroll, maxScroll))
        const visible = visibleAnimation(lines)
        if (visible.refreshIntervalMs !== undefined) deps.spinNext(visible.refreshIntervalMs)
        if (lines.length && panels.some((p) => p.spinning)) deps.spinNext()
        return visible.rows
      }
      if (mode === "sidebar") {
        return {
          kind: "sidebar",
          width: SIDEBAR_WIDTH,
          render: (height) => {
            const r = renderSidebarColumn(panels, SIDEBAR_WIDTH, height, sideScroll, ctx)
            return draw(r.lines, r.maxScroll)
          },
        }
      }
      return {
        kind: "float",
        width: FLOAT_CARD_WIDTH,
        signature: panels.map((p) => `${p.id}:${p.rows.length}`).join(","),
        render: (height) => {
          const r = renderFloatCard(panels, FLOAT_CARD_WIDTH, height, sideScroll, ctx)
          return draw(r.lines, r.maxScroll)
        },
      }
    },
    dockSide() {
      floatFallback = sideKind === "float"
      sideKind = undefined
      sideCommandSpinner = false
      sideMaxScroll = 0
    },
    scrollSide(delta) {
      if (floatFallback) {
        if (dockMaxScroll <= 0) return false
        const next = Math.max(0, Math.min(dockMaxScroll, dockScroll + delta))
        if (next !== dockScroll) {
          dockScroll = next
          deps.requestRender()
        }
        return true
      }
      if (!sideKind || sideMaxScroll <= 0) return false
      const next = Math.max(0, Math.min(sideMaxScroll, sideScroll + delta))
      if (next !== sideScroll) {
        sideScroll = next
        deps.requestRender()
      }
      return true
    },
    nextTab() {
      if (tabIds.length < 2) return false
      const at = tabIds.indexOf(activeTab ?? "")
      activeTab = tabIds[(at + 1) % tabIds.length]
      deps.requestRender()
      return true
    },
    selectTab(id) {
      if (!tabIds.includes(id)) return false
      if (activeTab !== id) {
        activeTab = id
        deps.requestRender()
      }
      return true
    },
    toggle() {
      toggled = !toggled
    },
    folded,
    lines(width, ctx, fold, byRoom = false) {
      tabHits = []
      tabIds = []
      // Only a capped dock drawn this frame scrolls: folded or left out, the wheel goes on.
      dockMaxScroll = 0
      if (sideKind) return { lines: [], command: false }
      // Folded for want of room, the panels rendered for the frame give their first lines.
      const panels = snapshot(Math.max(1, width - 4), ctx, fold && !byRoom)
      if (!panels.length) {
        seen = new Map()
        return { lines: [], command: false }
      }
      const chosen = front(panels)
      if (chosen) activeTab = chosen
      if (fold) {
        // The fold key cannot unfold what the screen has no room for: no hint then.
        const expandKey = byRoom ? undefined : deps.keyLabel("panels.toggle")
        const { line, spinning } = renderCollapsedPanels(panels, width, ctx, {
          spin: spinnerFrameAt(Date.now()),
          expandKey,
        })
        if (spinning) deps.spinNext()
        return { lines: line ? [line] : [], command: false }
      }
      if (bottomPanelMode(deps.columns?.() ?? width, layout()) === "tabbed") {
        const rendered = renderTabbedDock(panels, chosen, width, ctx, {
          cycleKey: deps.keyLabel("panels.next-tab"),
        })
        activeTab = rendered.activeId
        tabHits = rendered.hits
        tabIds = rendered.hits.length ? panels.map((p) => p.id) : []
        return { lines: rendered.lines, command: shown(panels.filter((p) => p.id === rendered.activeId)) }
      }
      if (floatFallback) {
        // In place of the float card: about its height, so floating again moves little.
        dockScroll = Math.max(0, dockScroll)
        const r = renderCappedDock(panels, width, dockScroll, ctx)
        dockMaxScroll = r.maxScroll
        dockScroll = Math.min(dockScroll, r.maxScroll)
        return { lines: r.lines, command: shown(panels) }
      }
      return { lines: renderUnifiedDock(panels, width, ctx), command: shown(panels) }
    },
    newFrame() {
      snapshots = new Map()
      dockMaxScroll = 0
    },
    get atSide() {
      return sideKind !== undefined
    },
    get sideCommandSpinner() {
      return sideKind !== undefined && sideCommandSpinner
    },
    get tabHits() {
      return tabHits
    },
  }
}
