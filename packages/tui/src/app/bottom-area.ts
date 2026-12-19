// Owns bottom-area layout: panels, activity, pending messages, input, status and hints.
import { AGENT_STATUS_BADGES, type TuiPanelLayout, type TuiPanelStyle } from "@amira/api"
import type { Agent } from "@amira/core"
import type { PanelRegistry, StatusRegistry } from "@amira/host"
import {
  bold,
  type Editor,
  type InputEvent,
  type MouseInput,
  type RenderContext,
  Spinner,
  stripAnsi,
  type Theme,
  translateMouse,
  truncateToWidth,
} from "@amira/tui-kit"
import type { CommandPopup } from "../command-popup.ts"
import type { Dialog } from "../dialog.ts"
import type { FilePicker } from "../file-picker.ts"
import { chromeText, glyphs, viewEllipsis } from "../glyphs.ts"
import { fitHint, styleHint } from "../hint.ts"
import type { HistorySearch } from "../history-search.ts"
import { InputBox } from "../input-box.ts"
import { type Keybindings, type KeySpec, keyLabel } from "../keybindings.ts"
import type { PanelTabHit, SidePanels } from "../panel-layout.ts"
import { badgeSymbol, spinnerFrameAt } from "../status-badge.ts"
import {
  permissionModeTone,
  type StatusEntry,
  type StatusItemHit,
  statusBorder,
  statusLineLayout,
} from "../status-bar.ts"
import { type TranscriptView, View } from "../view.ts"
import { visibleAnimation } from "../view-animation.ts"
import type { TurnActivity } from "./activity.ts"
import type { CommandRunner } from "./command-runner.ts"
import type { DockedView } from "./dock.ts"
import { fileHint, type HintItems, popupHint, searchHint } from "./list-hints.ts"
import { createLivePanels } from "./live-panels.ts"
import {
  type NoticeStrip,
  type Outgoing,
  otherWay,
  type PendingRowAction,
  type PendingRowHit,
  renderPendingRows,
  type WhileWorking,
} from "./outbox.ts"
import { ULTRA_STATUS_ID, type UltraIndicator } from "./ultra-indicator.ts"

/** The input box, its hint and list, the status, live panels and pending messages under the transcript. */
export interface BottomArea {
  layout(width: number, ctx: RenderContext, budget: number): string[]
  /**
   * Live panels at the right edge this frame (a float card or a sidebar column), decided before
   * layout(): while they are there, the bottom area leaves them out.
   */
  sidePanels(width: number, ctx: RenderContext): SidePanels | undefined
  /** The float card would cover transcript text: this frame the panels dock above the input. */
  dockSidePanels(): void
  /** Scroll the float card or sidebar by `delta` rows; false when it has nothing to scroll. */
  scrollSidePanels(delta: number): boolean
  /** Show the next tab of the tabbed dock; false when no tabs show. */
  nextPanelTab(): boolean
  /** Composer beneath an extension overlay, without transcript panels or a dock. */
  overlayInput(width: number, ctx: RenderContext, budget: number): string[]
  /** The main status (model, mode) as one right-aligned group cut to `width`, or "" when none fits. */
  overlayStatus(width: number, ctx: RenderContext): string
  searchHint(theme: Theme, width: number): string | undefined
  /** Content-relative pointer input, translated to the visible dialog or completion list. */
  handlePointer(event: MouseInput, completion: (event: InputEvent) => boolean): boolean
  /** Pointer input relative to the composer beneath a fullscreen extension view. */
  handleOverlayPointer(event: MouseInput, completion: (event: InputEvent) => boolean): boolean
  readonly panelsShown: boolean
  togglePanels(): void
}

/** The functions are read at draw time, never once: the agent is replaced on a session switch. */
export interface BottomAreaDeps {
  agent: () => Agent
  activity: () => TurnActivity
  /** The activity row survived the final bottom-aligned viewport budget. */
  activityVisible?: (visible: boolean, ctx: RenderContext) => void
  /** Command activity survived the same final viewport budget. */
  commandVisible?: (visible: boolean) => void
  themePreview?: () => boolean
  /** Its requestRender redraws soon: a working badge's spinner keeps turning with it. */
  view: () => Pick<TranscriptView, "runningTools" | "capturing" | "requestRender">
  noticeStrip: () => NoticeStrip
  dialogs: () => readonly Dialog[]
  /** Whether the turn waits on an open dialog (else: any dialog), and whether that one is foreground. */
  dialogWait?: () => { readonly turnWaiting: boolean; readonly waitingDialogVisible: boolean }
  steering: () => readonly string[]
  queued: () => readonly Outgoing[]
  hintNote: () => { text: string; until: number; key?: string } | undefined
  commandActivity: () => Pick<CommandRunner, "spinner" | "render" | "hasCancellable">
  canRewind: () => boolean
  status: StatusRegistry
  /** Ultra sub-agents mode: its item after the model label, and its shimmer along the border. */
  ultra?: () => Pick<UltraIndicator, "item" | "highlight">
  panels?: PanelRegistry
  panelLayout?: () => TuiPanelLayout
  /** "frame" draws the panels; "collapsed" folds them to one summary line until the fold key. */
  panelStyle?: () => TuiPanelStyle
  /** The terminal's columns, margins included, for the panels' layout thresholds. */
  columns?: () => number
  dock?: () => DockedView | undefined
  renderDock?: (width: number, ctx: RenderContext, available: number) => string[]
  focusHint?: (theme: Theme, width: number) => string | undefined
  conversationIndicator?: (width: number) => string | undefined
  conversationBar?: (
    width: number,
    ctx: RenderContext,
  ) => { line: string; hits: { x: number; width: number; target: unknown }[] } | undefined
  onConversationTab?: (target: unknown) => boolean
  onQueuedAction?: (action: PendingRowAction) => boolean
  onCycleMode?: () => void
  onOpenModel?: () => void
  conversationFocused?: () => boolean
  editor: Editor
  /**
   * A full-screen view's claim on the input: its placeholder, and the label its border carries
   * instead of the main status (or the error its last send gave).
   */
  inputClaim?: () => { placeholder: string; label: string; error?: string } | undefined
  suggestion?: () => string | undefined
  keys: Keybindings
  reaches: (spec: KeySpec) => boolean
  enterDoes: WhileWorking | (() => WhileWorking)
  spinner: Spinner
  search: HistorySearch
  popups: CommandPopup[]
  filePicker: FilePicker
}

export function createBottomArea(deps: BottomAreaDeps): BottomArea {
  const { editor, keys, reaches, spinner, search, popups, filePicker } = deps
  const currentEnterDoes = (): WhileWorking =>
    typeof deps.enterDoes === "function" ? deps.enterDoes() : deps.enterDoes
  /** The list shown below the input box, if any, with its key hint. */
  const inputList = ():
    | { lines: (width: number, ctx: RenderContext, maxRows: number) => string[]; hint: () => HintItems }
    | undefined => {
    if (!editor.focused) return undefined
    if (search.active)
      return {
        lines: (w, ctx, maxRows) => (maxRows > 0 ? search.render(w, ctx) : []),
        hint: () => searchHint(keys),
      }
    const popup = popups.find((p) => p.visible)
    if (popup)
      return { lines: (w, ctx, maxRows) => popup.render(w, ctx, maxRows), hint: () => popupHint(keys, popup) }
    if (filePicker.visible)
      return {
        lines: (w, ctx, maxRows) => filePicker.render(w, ctx, maxRows),
        hint: () => fileHint(keys, filePicker.open, filePicker.canAccept),
      }
    return undefined
  }
  /** A redraw a working badge or live panel segment asked for, so animations turn while idle. */
  let badgeTick: ReturnType<typeof setTimeout> | undefined
  let badgeTickInterval: number | undefined
  const spinNext = (intervalMs = Spinner.INTERVAL_MS) => {
    if (bottomBudget <= 0) return
    if (badgeTick !== undefined) {
      if ((badgeTickInterval ?? Infinity) <= intervalMs) return
      clearTimeout(badgeTick)
    }
    badgeTickInterval = intervalMs
    badgeTick = setTimeout(() => {
      badgeTick = undefined
      badgeTickInterval = undefined
      deps.view().requestRender()
    }, intervalMs)
  }
  /**
   * Extension status text in the host's glyphs: field separators follow the theme, and a
   * leading working badge symbol turns as the shared spinner.
   */
  const statusText = (item: StatusEntry): StatusEntry => {
    let text = item.text.replaceAll(" · ", ` ${glyphs.separator} `)
    const working = `${AGENT_STATUS_BADGES.working.symbol} `
    if (text.startsWith(working)) {
      spinNext()
      text = `${badgeSymbol("working", spinnerFrameAt(Date.now()))} ${text.slice(working.length)}`
    }
    return text === item.text ? item : { ...item, text }
  }
  const newlineKey = keys.label("newline", reaches)
  const queueKey = keys.label("queue")
  /**
   * Extension status items and the right-aligned model/effort/mode label, drawn into the
   * composer's (or the open dialog's) bottom border. Header facts and the running turn's rate
   * stay out of it, so each is shown only once.
   */
  const statusItems = (): StatusEntry[] => {
    // Text sent from a claimed input goes to the view, not to the main model: the border says where.
    const claim = deps.inputClaim?.()
    if (claim)
      return [
        claim.error
          ? { id: "view-input", align: "left", tone: "error", priority: 50, text: claim.error }
          : { id: "view-input", align: "left", tone: "accent", priority: 50, text: claim.label },
      ]
    // Root model and permission decorations must not masquerade as the owned runtime.
    if (deps.conversationFocused?.()) return []
    const agent = deps.agent()
    const items = deps.status
      .snapshot()
      .filter((i) => !["context", "cost", "place", "token-speed"].includes(i.id))
    const model = items.find((i) => i.id === "model")
    const thinking = agent.thinking.state(agent.model).thinking
    const activeModel = agent.model
    const fallback = activeModel.provider
      ? `${activeModel.id}${thinking ? ` (${thinking})` : ""}`
      : "(no model)"
    const mode = agent.permissions.mode
    const ultra = deps.ultra?.().item()
    const fastRequested = agent.fastMode
    const fastApplied = agent.fastModeApplied
    // What Enter does while working is in the key hint ("enter steer"), not the border too.
    return [
      ...items.filter((i) => i.id !== "model").map(statusText),
      {
        id: "model",
        align: "right",
        tone: model?.tone ?? "accent",
        priority: model?.priority ?? 40,
        text: model?.text ?? fallback,
      },
      ...(mode
        ? [
            {
              id: "mode",
              align: "right",
              tone: permissionModeTone(mode),
              priority: 41,
              text: mode,
            } as const,
          ]
        : []),
      // Requested but not supported by the current model: say so, instead of hiding the choice.
      ...(fastApplied
        ? [{ id: "fast", align: "right", tone: "accent", priority: 40, text: "fast" } as const]
        : fastRequested
          ? [{ id: "fast", align: "right", tone: "muted", priority: 40, text: "fast n/a" } as const]
          : []),
      // The whole session's mode, so it shows on the main composer only, as model and mode do.
      ...(ultra ? [ultra] : []),
    ]
  }
  const workingPlaceholder = () => {
    const claim = deps.inputClaim?.()
    if (claim) return search.active ? undefined : claim.placeholder
    if (!deps.activity().working || search.active) return undefined
    if (deps.conversationFocused?.()) return `Queue next message${viewEllipsis()}`
    return currentEnterDoes() === "steer"
      ? `Steer turn${viewEllipsis()}`
      : `Queue next message${viewEllipsis()}`
  }
  const inputBox = new InputBox(editor, statusItems, deps.suggestion, workingPlaceholder)
  // The shimmer passes along the border that carries the mode's item, never along a view's.
  inputBox.borderHighlight = (width, ctx) =>
    deps.ultra && statusItems().some((item) => item.id === ULTRA_STATUS_ID)
      ? deps.ultra().highlight(width, ctx)
      : undefined
  /** Lists supply their own two-cell gutter; the frame adds two more before the text. */
  const listLines = (
    list: NonNullable<ReturnType<typeof inputList>>,
    width: number,
    ctx: RenderContext,
    maxRows: number,
  ) => {
    const inset = inputBox.framed(width) ? "  " : ""
    return list.lines(width - inset.length, ctx, maxRows).map((row) => inset + row)
  }
  /** Rows the last frame's dialog took, to size it against the rest of the bottom area. */
  let dialogRows = 0
  let composerRows = 0
  /** Whether the last frame showed a panel: only then does the fold key act. */
  let panelsShown = false
  /** Rows the panels may take this frame, their blank line included; layoutBottom sets it. */
  let panelRoom = Number.POSITIVE_INFINITY
  /** Command activity gives way on short screens rather than pushing the caret offscreen. */
  let commandRoom = true
  let commandRows: string[] = []
  /** Rows the last frame's panels took. */
  let panelRows = 0
  /** Screen rows of the docked panels in the last frame (top inclusive, bottom exclusive), when shown whole. */
  let panelScreen: { top: number; bottom: number } | undefined
  let panelCommandRows: string[] = []
  /** The most rows the list below the input had since it opened (full screen keeps them). */
  let listRows = 0
  let listRoom = Number.POSITIVE_INFINITY
  let showHint = true
  /** Whether the activity or command row is on screen to say what the interrupt key does. */
  let stopRowShown = true
  let bottomBudget = Number.POSITIVE_INFINITY
  /** Whether a row stays under the dialog this frame; layoutBottom drops it when rows are short. */
  let dialogTail = true
  let interactiveStart = 0
  let pendingStart = 0
  let pendingNoticeCount = 0
  let pendingRawHits: PendingRowHit[] = []
  let pendingScreenHits: PendingRowHit[] = []
  let conversationBarHits: { x: number; width: number; target: unknown }[] = []
  let hasConversationBar = false
  let statusBarHits: (StatusItemHit & { y: number })[] = []
  let panelTabScreenHits: (PanelTabHit & { y: number })[] = []
  /** Screen rows of the conversation bar (when shown) and of the composer's or dialog's top. */
  let barTop = 0
  let boxTop = 0
  let pointerWidth = 0
  let pointerVisible = false
  let listInset = 0
  const headerRows = () => (hasConversationBar ? 1 : 0)
  /** Screen row of the list's first row (its blank padding included), above the composer. */
  let listTop = 0
  /** Blank rows the list keeps above its items, so it stays against the box. */
  let listPad = 0
  let overlayListTop = 0
  let overlayListHeight = 0
  let overlayListWidth = 0
  let overlayListInset = 0

  const live = createLivePanels({
    panels: deps.panels,
    agent: deps.agent,
    commandSpinner: () => deps.commandActivity().spinner ?? "",
    panelLayout: deps.panelLayout,
    panelStyle: deps.panelStyle,
    columns: deps.columns,
    keyLabel: (action) => keys.label(action),
    spinNext,
    requestRender: () => deps.view().requestRender(),
  })

  let activityRows: string[] = []
  let dockRoom = 0
  const dock = new View((width, ctx) => deps.renderDock?.(width, ctx, dockRoom) ?? [])
  // The conversation switcher bar (or indicator) heads the interactive region: above the open
  // list, so the list stays against the composer's top border, and above a dialog.
  const headerView = new View((width, ctx) => {
    const bar = deps.conversationBar?.(width, ctx)
    const fallbackIndicator = bar ? undefined : deps.conversationIndicator?.(width)
    const headerRow = bar ? bar.line : fallbackIndicator ? ctx.theme.accent(fallbackIndicator) : undefined
    hasConversationBar = headerRow !== undefined
    conversationBarHits = bar?.hits ?? []
    return headerRow !== undefined ? [headerRow] : []
  })
  const inputRegion = new View((width, ctx) => {
    const allDialogs = deps.dialogs()
    const dialog = allDialogs[0]
    if (!dialog) {
      inputBox.accentFocus = deps.focusHint?.(ctx.theme, width) !== undefined
      // While Ctrl+R search is active, keep the terminal cursor in HistorySearch instead of the preview box.
      const prevFocused = editor.focused
      if (search.active && prevFocused) editor.focused = false
      const boxRows = inputBox.render(width, ctx)
      if (search.active && prevFocused) editor.focused = true
      composerRows = boxRows.length
      return boxRows
    }
    dialog.queueRemaining = Math.max(0, allDialogs.length - 1)
    // The dialog has the composer's place, so the status rides in its bottom border, in the
    // dialog's own border colour (amber for an approval).
    dialog.bottomEdge = (w, c, border) =>
      statusBorder(statusItems(), w, { ...c, theme: { ...c.theme, border } })
    // The dialog's full-width bottom border must not end in the screen's last cell, which a
    // terminal leaves undrawn: a row stays under it (the pointer hint, or blank), and where the
    // rows are too short for that, the dialog keeps the last column free instead.
    const tail = dialogTail && bottomBudget > 3
    const lines = dialog.render(tail ? width : Math.max(1, width - 1), ctx)
    dialogRows = lines.length
    const note = deps.hintNote()
    const pointerHint = note && Date.now() < note.until && note.text.startsWith("Clicks go to Amira here:")
    return [
      ...lines,
      ...(tail ? [pointerHint ? ctx.theme.muted(truncateToWidth(note.text, width)) : ""] : []),
    ]
  })
  const pendingView = new View((width, ctx) => {
    const notices = deps
      .noticeStrip()
      .render(ctx.theme)
      .map((l) => truncateToWidth(l, width, viewEllipsis()))
    pendingNoticeCount = notices.length
    const rendered = renderPendingRows(
      [
        ...deps.steering().map((text) => ({ label: "steering" as const, text })),
        ...deps.queued().map((q, queueIndex) => ({
          label: "queued" as const,
          text: q.display ?? q.text,
          queueIndex,
        })),
      ],
      width,
      ctx.theme,
      { canPromote: !deps.conversationFocused?.() && deps.activity().working },
    )
    pendingRawHits = rendered.hits
    return [...notices, ...rendered.rows]
  })
  // The command or skill list, file list or history search opens against the input box's top
  // border, so the box stays where it is while the list changes with each key. Full screen, the
  // bottom area is drawn up from the screen's last row: the list keeps the most rows it had since
  // it opened (blank ones above it), so it stays attached to the box and the transcript above
  // does not jump as it gets shorter.
  const listView = new View((width, ctx) => {
    const list = deps.dialogs()[0] ? undefined : inputList()
    if (!list) {
      listRows = 0
      return []
    }
    const rows = listLines(list, width, ctx, listRoom)
    listRows = Math.min(listRoom, Math.max(listRows, rows.length))
    listPad = Math.max(0, listRows - rows.length)
    return [...Array<string>(listPad).fill(""), ...rows]
  })
  const bottom = [
    // Live panels (e.g. a todo list): extensions supply the lines, for the session shown now.
    // They give way to everything else under the transcript: folded, then cut, when rows are short.
    new View((width, ctx) => {
      const folded = live.folded()
      let drawn = panelRoom < 1 ? { lines: [], command: false } : live.lines(width, ctx, folded)
      if (!folded && drawn.lines.length + 1 > panelRoom) drawn = live.lines(width, ctx, true, true)
      let lines = drawn.lines
      if (lines.length > panelRoom) lines = lines.slice(0, Math.max(0, panelRoom))
      const visible = visibleAnimation(lines)
      lines = visible.rows
      if (visible.refreshIntervalMs !== undefined) spinNext(visible.refreshIntervalMs)
      panelsShown = live.atSide || lines.length > 0
      panelCommandRows = drawn.command ? lines : []
      // An intact composer already separates a one-row folded panel on a short screen.
      const gap = lines.length > 0 && lines.length < panelRoom ? [""] : []
      panelRows = lines.length > 0 ? lines.length + gap.length : 0
      return lines.length > 0 ? [...lines, ...gap] : []
    }),
    pendingView,
    // The activity line: a summary of the turn (what it does now, how long it has run, the
    // tokens and live rate), lit by a travelling highlight. It shows for
    // the whole turn; running tools are counted here and named on their own rows. How to
    // interrupt stays on the row as well as the existing hint line.
    new View((width, ctx) => {
      activityRows = deps.activity().render(width, ctx, {
        running: deps.view().runningTools,
        waiting: (deps.dialogWait?.().turnWaiting ?? deps.dialogs().length > 0) && !deps.themePreview?.(),
        dialogVisible: deps.dialogWait?.().waitingDialogVisible,
        preview: deps.themePreview?.(),
        spinner,
        // While a dialog has the keys, its own footer says what Esc does there.
        stop: deps.dialogs().length
          ? ""
          : deps.dock?.()
            ? `${keyLabel({ name: "escape" })} close dock`
            : `${keys.label("interrupt") ?? keyLabel({ name: "escape" })} stop`,
      })
      return activityRows
    }),
    // Commands have their own clock, including index loads and reloads outside a turn.
    new View((width, ctx) => {
      commandRows =
        deps.dialogs().length || !commandRoom
          ? []
          : deps
              .commandActivity()
              .render(width, ctx, deps.dock?.() ? `${keyLabel({ name: "escape" })} close dock` : undefined)
      return commandRows
    }),
    // A live dock is immediately above the input; selectable content can take keyboard focus.
    dock,
    headerView,
    listView,
    // Both composer and dialog keep their borders intact, with the status in the bottom border.
    inputRegion,
    // The open list's keys, below the input box in place of the key hint.
    new View((width, ctx) => {
      const list = deps.dialogs()[0] ? undefined : inputList()
      if (!list) return []
      const note = deps.hintNote()
      const pointerHint =
        note && Date.now() < note.until && note.text.startsWith("Clicks go to Amira here:")
          ? ctx.theme.muted(truncateToWidth(note.text, Math.max(1, width - 2)))
          : undefined
      return showHint
        ? [
            `  ${pointerHint ?? deps.focusHint?.(ctx.theme, Math.max(1, width - 2)) ?? styleHint(fitHint(list.hint(), Math.max(1, width - 2)), ctx.theme)}`,
          ]
        : []
    }),
    // The key hint, or a note in its place. A find bar or block selection (full screen) shows
    // its own keys above the transcript: the row stays, blank, so the layout does not jump.
    new View((width, ctx) => {
      if (!showHint || deps.dialogs()[0] || inputList()) return []
      const hintNote = deps.hintNote()
      if (hintNote && Date.now() < hintNote.until) {
        const text = truncateToWidth(chromeText(hintNote.text), Math.max(1, width - 2), viewEllipsis())
        // A key the note names is bold, as in the key hints it stands in for.
        const at = hintNote.key ? text.indexOf(hintNote.key) : -1
        return [
          at < 0
            ? `  ${ctx.theme.muted(text)}`
            : `  ${ctx.theme.muted(text.slice(0, at))}${bold(ctx.theme.fg2(hintNote.key!))}${ctx.theme.muted(text.slice(at + hintNote.key!.length))}`,
        ]
      }
      const focusHint = deps.focusHint?.(ctx.theme, Math.max(1, width - 2))
      if (focusHint) return [`  ${focusHint}`]
      if (deps.view().capturing) return [""]
      return [
        `  ${fitHint(inputHint(ctx.theme), Math.max(0, width - 2), ctx.theme.muted(`  ${glyphs.separator}  `))}`,
      ]
    }),
  ]

  /**
   * The bottom area fitted into `budget` rows: live panels give way first (to the
   * dialog at its full size too), then the dialog is fitted into what the rest leaves.
   */
  function layoutBottom(width: number, ctx: RenderContext, budget: number): string[] {
    const draw = () => {
      let afterDock = 0
      let passedDock = false
      let total = 0
      const rows = bottom.flatMap((c) => {
        const lines = c.render(width, ctx)
        if (c === pendingView) pendingStart = total
        if (c === headerView) interactiveStart = total
        total += lines.length
        if (passedDock) afterDock += lines.length
        if (c === dock) passedDock = true
        return lines
      })
      deps.dock?.()?.place(afterDock, ctx.rows)
      return rows
    }
    // First fit the ordinary bottom area, then give the dock only the rows it leaves.
    live.newFrame()
    dockRoom = 0
    listRoom = Number.POSITIVE_INFINITY
    bottomBudget = budget
    dialogTail = true
    showHint = budget >= (inputList() ? 3 : 2)
    stopRowShown = true
    inputBox.maxRows = Number.POSITIVE_INFINITY
    const dialog = deps.dialogs()[0]
    if (dialog) dialog.maxRows = Math.max(1, budget)
    panelRoom = Number.POSITIVE_INFINITY
    commandRoom = true
    let rest = draw()
    if (panelRows && rest.length > budget) {
      panelRoom = Math.max(0, budget - (rest.length - panelRows))
      rest = draw()
    }
    // The blank rows a list keeps (full screen) go before anything else: the terminal shrank,
    // or the rows above the box grew, since the list was that tall.
    if (listRows && rest.length > budget) {
      listRows = Math.max(0, listRows - (rest.length - budget))
      rest = draw()
    }
    if (rest.length > budget && commandRoom) {
      commandRoom = false
      rest = draw()
    }
    if (dialog && rest.length > budget) {
      // The row under the dialog gives way before the dialog's own rows.
      dialogTail = false
      rest = draw()
    }
    if (dialog && rest.length > budget) {
      // Title, selection and footer take precedence over optional rows above the dialog.
      dialog.maxRows = Math.max(1, Math.min(3, budget), budget - (rest.length - dialogRows))
      rest = draw()
    }
    if (!dialog && inputList() && rest.length > budget) {
      // Keep a framed editor, one selected option and its hint before optional chrome.
      const prefix = Math.min(interactiveStart, Math.max(0, budget - 6))
      inputBox.maxRows = Math.max(1, budget - prefix - headerRows() - (showHint ? 1 : 0) - 1)
      rest = draw()
      listRoom = Math.max(0, budget - prefix - headerRows() - composerRows - (showHint ? 1 : 0))
      listRows = Math.min(listRows, listRoom)
      rest = draw()
    }
    if (!dialog && !inputList() && rest.length > budget) {
      // Reserve the footer and all other bottom rows before sizing editor text.
      inputBox.maxRows = Math.max(1, budget - (rest.length - headerRows() - composerRows))
      rest = draw()
    }
    if (deps.dock?.()) {
      dockRoom = Math.max(0, budget - rest.length)
      rest = draw()
      if (deps.dock?.()?.finishLayout()) rest = draw()
    }
    // Only optional rows above the interactive region may be clipped. Never choose
    // editor/options/hints by tail slicing the whole bottom area; strictly obey budget.
    // An open list sits above the box: when even the essentials overflow, its top gives way
    // before the box and the hint under it.
    const listOpen = !dialog && listRows > 0
    const clip = (all: string[]) => {
      const essential = all.slice(interactiveStart)
      const prefixRoom = Math.max(0, budget - essential.length)
      const prefixSliceStart = Math.max(0, interactiveStart - prefixRoom)
      const visible =
        budget > 0
          ? essential.length > budget
            ? listOpen
              ? essential.slice(essential.length - budget)
              : essential.slice(0, budget)
            : [...all.slice(prefixSliceStart, interactiveStart), ...essential]
          : []
      return { essential, prefixSliceStart, visible }
    }
    let { essential, prefixSliceStart, visible } = clip(rest)
    // The key hint left the interrupt key to the activity or command row; when that row was
    // clipped above the box, or narrowed past its "esc stop", the hint names it after all.
    if ((activityRows.length > 0 || commandRows.length > 0) && !stopKeyShown(visible)) {
      stopRowShown = false
      rest = draw()
      ;({ essential, prefixSliceStart, visible } = clip(rest))
    }
    barTop = ctx.rows - (rest.length - interactiveStart)
    listTop = barTop + headerRows()
    boxTop = listTop + (listOpen ? listRows : 0)
    pointerWidth = width
    pointerVisible = budget > 0
    listInset = inputBox.framed(width) ? 2 : 0
    pendingScreenHits = []
    panelTabScreenHits = []
    panelScreen = undefined
    if (budget > 0 && essential.length <= budget) {
      const visibleTop = ctx.rows - visible.length
      if (panelRows > 0 && prefixSliceStart === 0)
        panelScreen = { top: visibleTop, bottom: visibleTop + panelRows }
      // The tabs are the panels' first row, the first of the bottom area: where it ended up on screen.
      // Cut from the top when rows are short, they take no clicks.
      if (live.tabHits.length && panelRows > 0 && prefixSliceStart === 0) {
        panelTabScreenHits = live.tabHits.map((h) => ({ ...h, y: visibleTop }))
      }
      for (const hit of pendingRawHits) {
        const restIdx = pendingStart + pendingNoticeCount + hit.y
        if (restIdx < prefixSliceStart || restIdx >= interactiveStart) continue
        pendingScreenHits.push({ ...hit, y: visibleTop + (restIdx - prefixSliceStart) })
      }
    }
    statusBarHits = []
    if (budget > 0 && !dialog && !deps.conversationFocused?.() && width >= 8 && inputBox.maxRows >= 2) {
      for (const hit of inputBox.statusHits) {
        if (hit.id === "mode" || hit.id === "model") statusBarHits.push({ ...hit, y: boxTop + hit.row })
      }
    }
    deps.activityVisible?.(budget > 0 && activityRows.some((row) => visible.includes(row)), ctx)
    deps.commandVisible?.(
      budget > 0 &&
        (live.sideCommandSpinner ||
          commandRows.some((row) => visible.includes(row)) ||
          panelCommandRows.some((row) => visible.includes(row))),
    )
    return visible
  }

  /** Whether a visible activity or command row still says what the interrupt key does. */
  function stopKeyShown(visible: string[]): boolean {
    const label = deps.dock?.()
      ? `${keyLabel({ name: "escape" })} close dock`
      : `${keys.label("interrupt") ?? keyLabel({ name: "escape" })} stop`
    return [...activityRows, ...commandRows].some(
      (row) => visible.includes(row) && stripAnsi(row).includes(label),
    )
  }

  /**
   * The few keys that matter now, the most useful first to stay as the line narrows; the key
   * reference (the help key) lists the rest.
   */
  function inputHint(theme: Theme): HintItems {
    const item = (key: string | undefined, label: string, priority: number) =>
      key && { text: `${bold(theme.fg2(key))}${theme.muted(` ${label}`)}`, priority }
    const interruptKey = keys.label("interrupt")
    const working = deps.activity().working
    if (deps.conversationFocused?.())
      return [
        item(keys.label("view.focus"), "main", 6),
        (working || editor.isEmpty) && item(interruptKey, working ? "stop" : "main", 6),
        item(keys.label("tool-output"), "detail", 5),
        item(keys.label("help"), "keys", 5),
        !editor.isEmpty && item(newlineKey, "newline", 1),
      ]
    const cancellable = deps.commandActivity().hasCancellable() && !deps.activity().compacting
    const waiting = deps.queued().length > 0 || deps.steering().length > 0
    // The activity (or command) row already says "esc stop" / "esc close dock": the hint names
    // the interrupt key only when it does something else (sends the queue) or no row says it.
    const rowSaysStop = stopRowShown && (activityRows.length > 0 || commandRows.length > 0)
    const stop = waiting && !cancellable ? "send queued" : cancellable ? "cancel command" : "stop"
    const interrupt = deps.dock?.()
      ? !rowSaysStop && item(keyLabel({ name: "escape" }), "close dock", 9)
      : (working || cancellable || deps.activity().compacting) &&
        (stop === "send queued" || !rowSaysStop) &&
        item(interruptKey, stop, 9)
    // Most important first, priorities falling left to right, so a narrow line drops its tail.
    return [
      interrupt,
      (working || cancellable) && item(keys.label("submit"), working ? currentEnterDoes() : "send", 8),
      working && item(queueKey, otherWay(currentEnterDoes()), 7),
      item(keys.label("permissions.mode"), "mode", 6),
      item(keys.label("tool-output"), "detail", 5),
      item(keys.label("help"), "keys", 3),
      working && deps.canRewind() && item(interruptKey && `${interruptKey} ${interruptKey}`, "rewind", 2),
      !editor.isEmpty && item(newlineKey, "newline", 1),
    ]
  }

  return {
    layout: layoutBottom,
    handlePointer(event, completion) {
      if (!pointerVisible) return false
      // The wheel over the docked panels scrolls them while they have rows to scroll (the dock a
      // float card fell back to); otherwise it goes on to the transcript.
      if (
        event.action === "wheel" &&
        panelScreen &&
        event.y >= panelScreen.top &&
        event.y < panelScreen.bottom &&
        live.scrollSide(event.button === "up" ? -3 : 3)
      )
        return true
      if (event.action === "press" && event.button === "left") {
        // 0. Clickable live panel tabs (in tabbed bottom dock mode).
        if (panelTabScreenHits.length) {
          const tabHit = panelTabScreenHits.find(
            (h) => event.y === h.y && event.x >= h.x && event.x < h.x + h.width,
          )
          if (tabHit && live.selectTab(tabHit.id)) return true
        }
        // 1. Clickable conversation switcher bar (above composer / dialog).
        if (hasConversationBar && event.y === barTop && deps.onConversationTab) {
          const hit = conversationBarHits.find((h) => event.x >= h.x && event.x < h.x + h.width)
          if (hit) return deps.onConversationTab(hit.target)
        }
        // 2. Clickable queued message controls ([ ↑ ], [ steer ], [ × ], or queued text).
        if (deps.onQueuedAction && pendingScreenHits.length) {
          const hit = pendingScreenHits.find(
            (h) => event.y === h.y && event.x >= h.x && event.x < h.x + h.width,
          )
          if (hit) return deps.onQueuedAction(hit.action)
        }
        // 3. Clickable status items in the composer's bottom border (permission mode, model picker).
        const statusHit = statusBarHits.find(
          (h) => event.y === h.y && event.x >= h.x && event.x < h.x + h.width,
        )
        if (statusHit) {
          if (statusHit.id === "mode" && deps.onCycleMode) {
            deps.onCycleMode()
            return true
          }
          if (statusHit.id === "model" && deps.onOpenModel) {
            deps.onOpenModel()
            return true
          }
        }
      }
      const dialog = deps.dialogs()[0]
      if (dialog) {
        const top = boxTop
        if (
          event.action === "wheel" &&
          (event.x < 0 || event.x >= pointerWidth || event.y < top || event.y >= top + dialogRows)
        )
          return false
        dialog.handleInput(translateMouse(event, 0, top))
        return true
      }
      if (!inputList() || search.active) {
        if (
          event.action === "press" &&
          event.button === "left" &&
          editor.focused &&
          !search.active &&
          // A sidebar's columns beside the composer belong to the side panels.
          event.x >= 0 &&
          event.x < pointerWidth &&
          event.y >= boxTop &&
          event.y < boxTop + composerRows
        ) {
          const framed = inputBox.framed(pointerWidth)
          const textTop = boxTop + (framed ? 1 : 0)
          const textLeft = framed ? 2 : 0
          const row = event.y - textTop
          const col = event.x - textLeft
          if (row >= 0 && col >= 0) {
            editor.focused = true
            editor.placeCursor(col, row)
            return true
          }
        }
        return false
      }
      const top = listTop + listPad
      const bottom = listTop + listRows
      const inside = event.x >= listInset && event.x < pointerWidth && event.y >= top && event.y < bottom
      if (event.action !== "wheel" || inside) completion(translateMouse(event, listInset, top))
      // An open picker owns clicks, including outside clicks; wheel elsewhere still scrolls the transcript.
      return event.action !== "wheel" || (event.y >= top && event.y < bottom)
    },
    sidePanels(width, ctx) {
      const side = live.side(width, ctx)
      if (side) panelsShown = true
      return side
    },
    dockSidePanels: () => live.dockSide(),
    scrollSidePanels: (delta) => live.scrollSide(delta),
    nextPanelTab: () => live.nextTab(),
    handleOverlayPointer(event, completion) {
      if (!overlayListHeight || !inputList() || search.active) return false
      const inside =
        event.x >= overlayListInset &&
        event.x < overlayListWidth &&
        event.y >= overlayListTop &&
        event.y < overlayListTop + overlayListHeight
      if (event.action !== "wheel" || inside)
        completion(translateMouse(event, overlayListInset, overlayListTop))
      return inside
    },
    searchHint: (theme, width) => (search.active ? theme.muted(fitHint(searchHint(keys), width)) : undefined),
    overlayInput(width, ctx, budget) {
      const list = inputList()
      inputBox.accentFocus = true
      inputBox.maxRows = Math.max(1, budget - (list ? 1 : 0))
      const rows = inputBox.render(width, ctx)
      overlayListWidth = width
      overlayListInset = inputBox.framed(width) ? 2 : 0
      // As under the transcript, the list opens against the box's top border.
      const choices = list ? listLines(list, width, ctx, Math.max(0, budget - rows.length)) : []
      overlayListTop = 0
      overlayListHeight = choices.length
      return [...choices, ...rows]
    },
    overlayStatus(width, ctx) {
      if (width < 4) return ""
      const right = statusItems().filter((item) =>
        ["model", "mode", "fast", ULTRA_STATUS_ID].includes(item.id),
      )
      // Only right items: the layout pads them against the right edge, after its 2-cell gutter.
      const line = statusLineLayout(right, width + 2, ctx).lines[0] ?? ""
      return line.replace(/^ +/, "")
    },
    get panelsShown() {
      return panelsShown
    },
    togglePanels() {
      live.toggle()
    },
  }
}
