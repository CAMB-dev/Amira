// Owns dialogs, full-screen viewers, waiting forms and their input and lifecycle.
import {
  type AnyEvent,
  type EventMap,
  type FrontendView,
  isSubagentView,
  type ToolDetailLevel,
  type ViewInput,
} from "@amira/api"
import { createUiFormBackend, type UiRequests, type UiResponseAck } from "@amira/host"
import {
  type Component,
  formCardWidth,
  type ImageStore,
  type InputEvent,
  type MouseInput,
  matchesKey,
  type RenderContext,
  Spinner,
  type Theme,
  translateMouse,
  truncateToWidth,
  visibleWidth,
} from "@amira/tui-kit"
import { Dialog, type DialogAnswer, dialogEchoLines } from "../dialog.ts"
import {
  type ExtensionSettingsRequest,
  ExtensionSettingsView,
  type ExtensionSettingsViewOptions,
  type SettingsPageBackend,
  uiExtensionSettingsBackend,
} from "../extension-settings-view.ts"
import { ExtensionViewer, type ViewSource } from "../extension-view.ts"
import { operationFormBackend } from "../form-operation-backend.ts"
import { type FormBackend, type FormRequest, FormView } from "../form-view.ts"
import { KeyReference } from "../key-reference.ts"
import type { Keybindings, KeySpec } from "../keybindings.ts"
import type { PresenterSource } from "../tool-view.ts"
import type { OverlayCardSpec, TranscriptView } from "../view.ts"
import type { CommandRunner } from "./command-runner.ts"
import { DockedView } from "./dock.ts"
import { overlayKeys } from "./startup.ts"

/** A TUI-owned full-screen overlay (e.g. /settings) hosted in the viewer slot. */
export interface LocalOverlay extends Component {
  handleInput(e: InputEvent): boolean
  readonly pointer?: boolean
  readonly refreshIntervalMs?: number
  overlayCardSpec?(width: number, ctx: Pick<RenderContext, "rows">): OverlayCardSpec | undefined
  dispose?(): void
}

/** Cached request lifecycle plus acknowledged mutations; no host callbacks reach remote editors. */
export interface OverlayRequestBackend {
  requestState(requestId: string): "pending" | "settled" | "unknown"
  respond(requestId: string, value: unknown): UiResponseAck | Promise<UiResponseAck>
  form(request: FormRequest): FormBackend
  settings(request: ExtensionSettingsRequest): SettingsPageBackend
}

export interface OverlayManagerDeps {
  ui?: UiRequests
  requests?: OverlayRequestBackend
  views?: ViewSource
  keys: Keybindings
  theme: Theme
  presenters?: PresenterSource
  hyperlinks?: boolean | "web"
  images?: () => ImageStore | undefined
  previewTheme?: ExtensionSettingsViewOptions["previewTheme"]
  toolDetail?: () => ToolDetailLevel
  env: Record<string, string | undefined>
  reaches: (spec: KeySpec) => boolean
  view: () => TranscriptView
  /** Emits on the active session's bus, which can change while the UI is open. */
  emitWaiting: (data: EventMap["ui.waiting"]) => void
  working: () => boolean
  interrupt: () => void
  approvalCancelled?: (request: EventMap["ui.request"]) => void
  /** Captures the owning turn when a dialog is first announced, not when it is answered. */
  approvalCancellation?: (request: EventMap["ui.request"]) => () => void
  conversationChrome?: (width: number, ctx: RenderContext) => string[]
  pointerHint?: () => string | undefined
  quitting: () => boolean
  editorEmpty: () => boolean
  searchActive: () => boolean
  searchHint: (theme: Theme, width: number) => string | undefined
  inputFocused: (focused: boolean) => void
  renderInput: (width: number, ctx: RenderContext, budget: number) => string[]
  handleInputPointer?: (event: MouseInput) => boolean
  /**
   * The main status (model, mode) fitted to `width`, for the footer of a full-screen view that
   * hides the input; empty when there is none.
   */
  footerStatus?: (width: number, ctx: RenderContext) => string
  /** A completion list or history search is open in the input: Esc is theirs. */
  inputListOpen?: () => boolean
  /** A full-screen view claimed the input (ViewControl.setInput), changed its claim or released it. */
  inputClaimChanged?: (claim: ViewInput | undefined, previous: ViewInput | undefined) => void
  commandActivity?: () => Pick<CommandRunner, "animationActive" | "tickAnimation">
}

/** Dialogs and full-screen views over the conversation, including forms waiting for their turn. */
export class OverlayManager {
  /** Open extension dialogs; the first one has the keyboard. */
  readonly dialogs: Dialog[] = []
  /** An extension's full-screen view, key reference, or TUI-owned full-screen overlay. */
  private viewer: ExtensionViewer | KeyReference | LocalOverlay | undefined
  dock: DockedView | undefined
  private inputTop = 0
  private inputBottom = 0
  private chromeStart: number | undefined
  private readonly lifetimes = new WeakMap<ExtensionViewer, { owner?: object; off?: () => void }>()
  private animationTimer: ReturnType<typeof setInterval> | undefined
  private animationInterval: number | undefined
  private disposed = false
  private detaching = false
  /** External requests have no core pending entry; their closed IDs live until disposal. */
  private readonly settledRequests = new Set<string>()
  private bottomVisible = true
  private commandRowVisible = true
  /** The claim last reported through inputClaimChanged. */
  private claim: ViewInput | undefined
  /**
   * Forms (ui.form) waiting to be shown full screen, oldest first; the first one is open while
   * `form` is set. A form waits while an inline dialog or the viewer is up, and inline dialogs
   * that arrive while a form is open wait behind it.
   */
  private readonly forms: (FormRequest | ExtensionSettingsRequest)[] = []
  private form: FormView | ExtensionSettingsView | undefined
  /** Pending requests retain their actual editors while their conversation is hidden. */
  private readonly requestDialogs = new Map<string, Dialog>()
  /** Request dialogs that arrived while a slash command was running, so most likely its own. */
  private readonly commandDialogs = new WeakSet<Dialog>()
  /** Responses outlive resolved presentation, but never a session change or disposal. */
  private readonly dialogResponses = new Map<Dialog, { visible: boolean }>()
  private readonly requestForms = new Map<
    string,
    {
      request: FormRequest | ExtensionSettingsRequest
      view?: FormView | ExtensionSettingsView
      replay?: boolean
    }
  >()

  constructor(private readonly deps: OverlayManagerDeps) {}

  private get requests(): OverlayRequestBackend | undefined {
    if (this.deps.requests) return this.deps.requests
    const ui = this.deps.ui
    if (!ui) return undefined
    return {
      requestState: (id) => ui.requestState(id),
      respond: (id, value) =>
        ui.requestState(id) === "unknown"
          ? { status: value === undefined ? "cancelled" : "accepted" }
          : ui.respondAcknowledged(id, value),
      form: (request) => operationFormBackend(createUiFormBackend(ui, request)),
      settings: (request) => uiExtensionSettingsBackend(ui, request),
    }
  }

  /** Echoes of existing dialogs use the theme active when they are answered or redrawn. */
  setTheme(theme: Theme): void {
    this.deps.theme = theme
  }

  get hasFullscreen(): boolean {
    return !!(this.form || this.viewer)
  }

  /**
   * What the main input does under the open full-screen view: undefined while no extension view
   * claims it, the input then hidden (and while no view is open, the conversation's own).
   */
  get inputClaim(): ViewInput | undefined {
    return !this.form && this.viewer instanceof ExtensionViewer ? this.viewer.input : undefined
  }

  /** Gives the keyboard back to the view that claimed the input. */
  focusInputView(): void {
    if (!this.form && this.viewer instanceof ExtensionViewer && this.viewer.input)
      this.focusView(this.viewer, true)
  }

  /** Reports a changed claim once; a released one gives the keyboard back to its view. */
  syncInputClaim(): void {
    const claim = this.inputClaim
    if (claim === this.claim) return
    const previous = this.claim
    this.claim = claim
    this.deps.inputClaimChanged?.(claim, previous)
    if (!claim && !this.form && this.viewer instanceof ExtensionViewer && !this.viewer.focused)
      this.focusView(this.viewer, true)
  }

  /** Waiting forms and in-flight responses count even when no overlay currently owns the screen. */
  get suggestionBlocked(): boolean {
    return !!(
      this.hasFullscreen ||
      this.dock ||
      this.dialogs.length ||
      this.forms.length ||
      this.dialogResponses.size
    )
  }

  /** The foreground question or tool approval; ask_user hides its own tool row behind it. */
  get askDialogVisible(): boolean {
    const request = this.dialogs[0]?.request
    return !this.hasFullscreen && (request?.kind === "ask" || request?.source === "approval")
  }

  /**
   * Whether the turn waits on this dialog: a question, an approval or another request (an
   * extension's confirm or select from a tool). Local pickers (/theme) and the requests a running
   * slash command opened (/model) do not stop the turn, which keeps its own activity row.
   */
  private waitsForUser(dialog: Dialog): boolean {
    const request = dialog.request
    if (this.requestDialogs.get(request.requestId) !== dialog) return false
    return request.kind === "ask" || request.source === "approval" || !this.commandDialogs.has(dialog)
  }

  /** Any dialog the turn waits on: the activity row then reads "waiting for you". */
  get turnWaiting(): boolean {
    return this.dialogs.some((dialog) => this.waitsForUser(dialog))
  }

  /** A foreground dialog the turn waits on is itself the waiting state, replacing that row. */
  get waitingDialogVisible(): boolean {
    const dialog = this.dialogs[0]
    return !this.hasFullscreen && !!dialog && this.waitsForUser(dialog)
  }

  /** Without focus reports, only permission and question dialogs warrant an alert. */
  get needsAttention(): boolean {
    return this.dialogs.some(
      (d) => d.request.source === "approval" || d.request.kind === "ask" || d.request.kind === "confirm",
    )
  }

  /** Card geometry when the active overlay floats centered over the dimmed conversation. */
  overlayCardSpec(width: number, ctx: Pick<RenderContext, "rows">): OverlayCardSpec | undefined {
    if (width < 60 || ctx.rows < 20) return undefined
    if (this.form instanceof FormView && this.form.form.cardLayout) {
      return { width: formCardWidth(width), live: false }
    }
    if (this.viewer && "overlayCardSpec" in this.viewer) {
      return this.viewer.overlayCardSpec?.(width, ctx)
    }
    return undefined
  }

  /** Uses terminal geometry, matching Form's fallback without transcript margins or chrome. */
  overlayCard(width: number, ctx: Pick<RenderContext, "rows">): boolean {
    return this.overlayCardSpec(width, ctx) !== undefined
  }

  render(width: number, ctx: RenderContext): string[] {
    if (this.overlayCard(width, ctx)) {
      this.chromeStart = undefined
      return this.renderContent(width, ctx)
    }
    const chrome = this.deps.conversationChrome?.(width, ctx) ?? []
    const hint = this.deps.pointerHint?.()
    if (hint) chrome.push(ctx.theme.muted(truncateToWidth(hint, width)))
    if (!chrome.length) {
      this.chromeStart = undefined
      return this.renderContent(width, ctx)
    }
    const room = Math.max(0, ctx.rows - chrome.length)
    this.chromeStart = room
    const rows = this.renderContent(width, { ...ctx, rows: Math.max(1, room) }).slice(0, room)
    while (rows.length < room) rows.push("")
    return [...rows, ...chrome].slice(0, ctx.rows)
  }

  private renderContent(width: number, ctx: RenderContext): string[] {
    if (this.form) {
      const rows = this.form.render(width, ctx)
      this.syncAnimation()
      return rows
    }
    if (this.viewer instanceof ExtensionViewer && !this.viewer.input) {
      // No claim: the page has the screen, its keys and the main status in the last row.
      this.inputTop = Math.max(0, ctx.rows - 1)
      this.inputBottom = this.inputTop
      const rows = this.viewer.render(width, { ...ctx, rows: this.inputTop })
      while (rows.length < this.inputTop) rows.push("")
      this.syncAnimation()
      return [...rows, this.viewFooter(this.viewer, width, ctx)]
    }
    if (this.viewer instanceof ExtensionViewer) {
      const budget = Math.max(1, Math.min(Math.floor(ctx.rows / 3), ctx.rows - 2))
      const input = this.deps.renderInput(width, ctx, budget)
      this.inputTop = Math.max(0, ctx.rows - input.length - 1)
      this.inputBottom = this.inputTop + input.length
      const rows = this.viewer.render(width, { ...ctx, rows: this.inputTop })
      while (rows.length < this.inputTop) rows.push("")
      this.syncAnimation()
      return [
        ...rows,
        ...input,
        `  ${(!this.viewer.focused && this.deps.searchHint(ctx.theme, Math.max(1, width - 2))) || this.viewer.focusHint(ctx.theme, Math.max(1, width - 2), this.deps.editorEmpty())}`,
      ]
    }
    const rows = this.viewer?.render(width, ctx) ?? []
    this.syncAnimation()
    return rows
  }

  /** `  keys ··· model · mode`: the view's hint, with the main status at the right when it fits. */
  private viewFooter(viewer: ExtensionViewer, width: number, ctx: RenderContext): string {
    const room = Math.max(1, width - 3)
    const status = this.deps.footerStatus?.(Math.max(0, Math.min(48, Math.floor(room / 2))), ctx) ?? ""
    const statusWidth = visibleWidth(status)
    const hint = viewer.focusHint(ctx.theme, Math.max(1, room - (statusWidth ? statusWidth + 2 : 0)))
    if (!statusWidth) return `  ${hint}`
    const gap = Math.max(2, room - visibleWidth(hint) - statusWidth)
    return `  ${hint}${" ".repeat(gap)}${status}`
  }

  waitingChanged(change: EventMap["ui.waiting"]["change"]) {
    if (this.dialogs.length && !this.hasFullscreen) this.deps.view().cancelPointer?.()
    if (this.dialogs.length && !this.hasFullscreen && this.dock?.viewer.focused)
      this.focusView(this.dock.viewer, false)
    const pending = this.dialogs.length + this.forms.length
    const hidden = pending > 0 && (this.viewer !== undefined || (this.form !== undefined && pending > 1))
    this.syncAnimation()
    this.deps.emitWaiting({ pending, hidden, change })
  }

  /** Titles of everything waiting for an answer, for the banners of full-screen views. */
  private waitingTitles = () => [
    ...this.dialogs.map((d) => d.request.title),
    ...this.forms.slice(this.form ? 1 : 0).map((f) => f.title),
  ]

  /** Shows a full-screen view; false when it cannot be shown now (see CommandContext.openView). */
  openView(v: FrontendView): boolean {
    if (this.detaching || this.disposed) return false
    const { keys, presenters, env } = this.deps
    const source = this.deps.views
    if (source?.canOpen?.(v) === false) return false
    const owner = source?.owner?.(v)
    const request = v
    // Keep old command requests working through the same extension lookup.
    if (isSubagentView(v)) v = { ...v, data: { sessionId: v.sessionId } }
    const definition = source?.get(v.kind)
    if (!definition) throw new Error(`there is no "${v.kind}" view`)
    if (this.deps.quitting() || this.form || env.TERM === "dumb") return false
    if (v.placement === "dock") {
      if (this.dock?.viewer.uses(definition) && this.lifetimes.get(this.dock.viewer)?.owner === owner) {
        this.dock.viewer.show(v.data, v.state)
        this.dock.maxHeight = v.maxHeight
      } else {
        const next = new ExtensionViewer(definition, v.data, {
          placement: "dock",
          hostFocus: true,
          keys,
          toolDetail: this.deps.toolDetail,
          hyperlinks: this.deps.hyperlinks,
          state: v.state,
          onClose: () => this.dock?.viewer === next && this.closeDock(),
          requestRender: () => next.ready && this.deps.view().requestRender(),
          onError: (error) => this.deps.view().notice("warning", `View ${v.kind}: ${error}`),
          onPrint: (text, level) => {
            this.deps.view().commandOutput(level ?? "info", text)
            this.deps.view().requestRender()
          },
          ...(presenters ? { presenters } : {}),
        })
        const previous = this.dock
        this.dock = new DockedView(next, keys, v.maxHeight, () => this.focusView(next, false))
        if (!this.hasFullscreen) this.deps.inputFocused(true)
        this.lifetimes.set(next, {
          owner,
          off: source?.watch?.(request, () => this.dock?.viewer === next && this.closeDock()),
        })
        if (previous) this.disposeViewer(previous.viewer)
        if (this.dock?.viewer === next) next.mount()
      }
      this.syncAnimation()
      this.deps.view().requestRender()
      return true
    }
    if (
      this.viewer instanceof ExtensionViewer &&
      this.viewer.uses(definition) &&
      this.lifetimes.get(this.viewer)?.owner === owner
    )
      this.viewer.show(v.data, v.state)
    else {
      const next = new ExtensionViewer(definition, v.data, {
        keys,
        hostFocus: true,
        toolDetail: this.deps.toolDetail,
        hyperlinks: this.deps.hyperlinks,
        state: v.state,
        waiting: this.waitingTitles,
        onInputChange: () => this.syncInputClaim(),
        onClose: () => this.viewer === next && this.closeView(),
        requestRender: () => next.ready && this.deps.view().requestOverlayRender(),
        onError: (error) => this.deps.view().notice("warning", `View ${v.kind}: ${error}`),
        onPrint: (text, level) => {
          this.deps.view().commandOutput(level ?? "info", text)
          this.deps.view().requestRender()
        },
        ...(presenters ? { presenters } : {}),
      })
      this.lifetimes.set(next, {
        owner,
        off: source?.watch?.(request, () => this.viewer === next && this.closeView()),
      })
      this.showOverlay(next)
    }
    if (!(this.viewer instanceof ExtensionViewer) || this.viewer.ready) this.deps.view().renderOverlay()
    return true
  }

  renderDock(width: number, ctx: RenderContext, available: number): string[] {
    if (this.hasFullscreen) {
      this.dock?.hide()
      this.syncAnimation()
      return []
    }
    const rows = this.dock?.render(width, ctx, available) ?? []
    this.syncAnimation()
    return rows
  }

  focusHint(theme: Theme, width: number): string | undefined {
    return !this.hasFullscreen && !this.dialogs.length && !this.deps.searchActive() && this.dock?.focusable
      ? this.dock.viewer.focusHint(theme, width, this.deps.editorEmpty())
      : undefined
  }

  private focusView(viewer: ExtensionViewer, focused: boolean) {
    viewer.focused = focused
    this.deps.inputFocused(!focused)
    if (this.hasFullscreen) this.deps.view().requestOverlayRender()
    else this.deps.view().requestRender()
  }

  /** Returns false only when the original event should continue to the composer. */
  private handleViewInput(viewer: ExtensionViewer, e: InputEvent): boolean {
    // A full-screen view that leaves the input hidden keeps every key: none reaches main.
    if (viewer === this.viewer && !viewer.input) {
      if (!viewer.focused) this.focusView(viewer, true)
      viewer.handleInput(e)
      return true
    }
    if (
      !matchesKey(e, "tab", { shift: true }) &&
      (this.deps.keys.is(e, "view.focus") || (!viewer.needsTab && matchesKey(e, "tab", { shift: false })))
    ) {
      this.focusView(viewer, !viewer.focused)
      return true
    }
    if (!viewer.focused) {
      // A claimed input belongs to its page: Esc always goes back to it, keeping the draft.
      const claimed = viewer === this.viewer && !this.deps.inputListOpen?.()
      if (!this.deps.searchActive() && matchesKey(e, "escape") && (claimed || this.deps.editorEmpty())) {
        this.focusView(viewer, true)
        return true
      }
      return false
    }
    if (!viewer.typing && (matchesKey(e, "/") || matchesKey(e, "i"))) {
      this.focusView(viewer, false)
      return matchesKey(e, "i")
    }
    if (viewer.handleInput(e)) return true
    if (e.type === "paste" || (e.type === "key" && !e.ctrl && !e.alt && e.text)) {
      this.focusView(viewer, false)
      return false
    }
    return true
  }

  /** Fullscreen overlays win; a read-only dock retains its original scrolling controls. */
  handleDockInput(e: InputEvent): boolean {
    if (!this.dock || this.hasFullscreen) return false
    // Visible dialogs own keyboard and pointer activation; only wheel scrolling reaches the dock.
    if (this.dialogs.length) {
      // Cancel a covered dock's pending gesture without letting the dialog click reach its controls.
      if (e.type === "mouse" && e.button === "left") this.dock.handleInput({ ...e, x: -1, y: -1 })
      return e.type === "mouse" && e.action === "wheel" && this.dock.handleInput(e)
    }
    if (e.type === "mouse" && e.action === "press" && e.button === "left") {
      if (this.dock.focusable && this.dock.contains(e)) this.focusView(this.dock.viewer, true)
    }
    if (this.dock.focusable && e.type !== "mouse" && this.handleViewInput(this.dock.viewer, e)) return true
    // Cancel a search before applying the input's ordinary dock-close action.
    if (this.deps.searchActive() && e.type !== "mouse") return false
    if (matchesKey(e, "escape") && !this.dock.viewer.focused) {
      this.closeDock()
      return true
    }
    const dock = this.dock
    const focused = dock.viewer.focused
    const handled = dock.handleInput(e)
    if (this.dock === dock && dock.viewer.focused !== focused)
      this.focusView(dock.viewer, dock.viewer.focused)
    return handled
  }

  /** One clock for visible view, dialog and command demand; hidden content never wakes it. */
  syncAnimation(bottomVisible?: boolean, commandRowVisible?: boolean): void {
    if (bottomVisible !== undefined) this.bottomVisible = bottomVisible
    if (commandRowVisible !== undefined) this.commandRowVisible = commandRowVisible
    const commands = this.deps.commandActivity?.()
    const commandVisible =
      this.bottomVisible &&
      this.commandRowVisible &&
      !this.hasFullscreen &&
      !this.dialogs.length &&
      commands?.animationActive
    const demands = this.disposed
      ? []
      : this.hasFullscreen
        ? [
            this.form
              ? this.form.refreshIntervalMs
              : this.viewer instanceof ExtensionViewer
                ? this.viewer.refreshIntervalMs
                : this.viewer && "refreshIntervalMs" in this.viewer
                  ? this.viewer.refreshIntervalMs
                  : undefined,
          ]
        : [
            this.dock?.visible ? this.dock.viewer.refreshIntervalMs : undefined,
            this.bottomVisible ? this.dialogs[0]?.refreshIntervalMs : undefined,
            commandVisible ? Spinner.INTERVAL_MS : undefined,
          ]
    const intervals = demands.filter((ms): ms is number => ms !== undefined)
    const interval = intervals.length ? Math.min(...intervals) : undefined
    if (this.animationTimer !== undefined && this.animationInterval === interval) return
    clearInterval(this.animationTimer)
    this.animationTimer = undefined
    this.animationInterval = interval
    if (interval === undefined) return
    this.animationTimer = setInterval(() => {
      this.syncAnimation()
      if (this.animationTimer === undefined) return
      const commands = this.deps.commandActivity?.()
      if (
        this.bottomVisible &&
        this.commandRowVisible &&
        !this.hasFullscreen &&
        !this.dialogs.length &&
        commands?.animationActive
      )
        commands.tickAnimation()
      if (this.hasFullscreen) this.deps.view().requestOverlayRender()
      else this.deps.view().requestRender()
    }, interval)
  }

  private disposeViewer(viewer: ExtensionViewer) {
    this.lifetimes.get(viewer)?.off?.()
    this.lifetimes.delete(viewer)
    viewer.dispose()
  }

  private closeDock() {
    const previous = this.dock
    if (!previous) return
    this.dock = undefined
    if (!this.hasFullscreen) this.deps.inputFocused(true)
    this.syncAnimation()
    this.disposeViewer(previous.viewer)
    this.deps.view().requestRender()
  }

  /** A side view belongs to the session that opened it. */
  sessionChanged(): void {
    this.dialogResponses.clear()
    this.closeDock()
  }

  /**
   * Suspends request editors before the current transcript is hidden or replaced.
   * The focus controller replays pending requests through onUiRequest to restore these instances.
   */
  detachConversation(): void {
    if (this.detaching) return
    this.detaching = true
    try {
      const form = this.form
      const viewer = this.viewer
      this.dialogs.splice(0)
      for (const response of this.dialogResponses.values()) response.visible = false
      this.forms.splice(0)
      this.form = undefined
      this.viewer = undefined
      this.syncInputClaim()
      // Remove only visible ownership. Closing a request would discard its editing state.
      if (form || viewer) this.deps.view().closeOverlay()
      if (viewer instanceof ExtensionViewer) this.disposeViewer(viewer)
      else if (viewer && "dispose" in viewer) viewer.dispose?.()
      this.closeDock()
      this.deps.inputFocused(true)
      this.waitingChanged("visibility")
    } finally {
      this.detaching = false
    }
  }

  /** Opens the key reference over the conversation (the help key); a form keeps the screen. */
  openKeyReference() {
    if (this.form) return
    const { keys, reaches } = this.deps
    const next = new KeyReference(keys, {
      onClose: () => this.viewer === next && this.closeView(),
      usable: (_action, s) => reaches(s),
    })
    this.showOverlay(next)
    this.deps.view().renderOverlay()
  }

  /** Opens a TUI-owned full-screen overlay (e.g. /settings); returns an idempotent closer. */
  openLocalOverlay(overlay: LocalOverlay): () => void {
    this.showOverlay(overlay)
    this.deps.view().renderOverlay()
    return () => {
      if (this.viewer === overlay) this.closeView()
    }
  }

  /** Puts `next` over the conversation, in place of the viewer open there if any. */
  private showOverlay(next: ExtensionViewer | KeyReference | LocalOverlay) {
    const previous = this.viewer
    this.viewer = next
    this.deps.inputFocused(false)
    if (previous instanceof ExtensionViewer) this.disposeViewer(previous)
    else if (previous && "dispose" in previous) previous.dispose?.()
    if (this.viewer !== next) return
    if (next instanceof ExtensionViewer) next.mount()
    if (this.viewer !== next) return
    this.syncInputClaim()
    this.dock?.hide()
    const pointer = next instanceof ExtensionViewer || ("pointer" in next && next.pointer === true)
    this.deps.view().openOverlay(pointer)
    this.syncAnimation()
    this.waitingChanged("visibility")
  }

  private closeView() {
    const previous = this.viewer
    if (!previous) return
    this.viewer = undefined
    this.syncInputClaim()
    this.deps.inputFocused(!this.dock?.viewer.focused)
    this.syncAnimation()
    this.deps.view().closeOverlay()
    if (previous instanceof ExtensionViewer) this.disposeViewer(previous)
    else if ("dispose" in previous) previous.dispose?.()
    this.openNextForm()
    this.waitingChanged("visibility")
  }

  /** Shows the first waiting form, unless a dialog, the viewer or another form is up. */
  private openNextForm() {
    const requests = this.requests
    const next = this.forms[0]
    if (
      !requests ||
      !next ||
      this.detaching ||
      this.disposed ||
      this.form ||
      this.viewer ||
      this.dialogs.length
    )
      return
    const entry = this.requestForms.get(next.requestId)
    if (!entry) return
    const options = {
      requestRender: () => {
        if (this.form === form) this.deps.view().requestOverlayRender()
      },
      waiting: this.waitingTitles,
      replay: entry.replay,
      onClose: () => this.closeForm(next.requestId, form),
    }
    const form =
      entry.view ??
      (next.kind === "extension-settings"
        ? new ExtensionSettingsView(requests.settings(next), {
            ...options,
            images: this.deps.images,
            previewTheme: this.deps.previewTheme,
          })
        : new FormView(requests.form(next), options))
    entry.view = form
    this.form = form
    this.syncInputClaim()
    this.dock?.hide()
    this.syncAnimation()
    this.deps.view().openOverlay()
    this.deps.view().renderOverlay()
  }

  /** The open form was answered, cancelled, or resolved elsewhere: back to the conversation. */
  private closeForm(requestId: string, form: FormView | ExtensionSettingsView) {
    // A stale/reentrant close must never remove another editor or open its waiting requests.
    if (this.requestForms.get(requestId)?.view !== form) return
    this.requestForms.delete(requestId)
    if (!this.disposed) this.settledRequests.add(requestId)
    const i = this.forms.findIndex((request) => request.requestId === requestId)
    if (i !== -1) this.forms.splice(i, 1)
    if (this.form !== form) return
    this.form = undefined
    this.syncInputClaim()
    this.deps.view().closeOverlay()
    this.openNextForm()
    this.waitingChanged("resolved")
  }

  onEvent(e: AnyEvent) {
    if (this.dock && !this.hasFullscreen) this.deps.view().requestRender()
    // An extension's view may show anything: it is drawn again at each event (at most once a frame).
    if (
      this.viewer instanceof ExtensionViewer ||
      (this.viewer instanceof KeyReference && this.viewer.handleEvent())
    )
      this.deps.view().requestOverlayRender()
    if (this.form && (e.type === "ui.request" || e.type === "ui.resolved"))
      this.deps.view().requestOverlayRender()
  }

  /** A picker owned by the TUI, sharing focus and the waiting-form lifecycle with extension dialogs. */
  /** The echo a local picker leaves, as answered ui dialogs do: "Choose a theme › amira". */
  echoLocalDialog(dialog: Dialog, answer: DialogAnswer): void {
    this.deps.view().dialogEcho((width) => dialogEchoLines(dialog.request, answer, this.deps.theme, width))
  }

  openLocalDialog(dialog: Dialog): () => void {
    this.dialogs.push(dialog)
    this.waitingChanged("opened")
    this.deps.view().requestRender()
    return () => {
      const at = this.dialogs.indexOf(dialog)
      if (at === -1) return
      this.dialogs.splice(at, 1)
      this.openNextForm()
      this.waitingChanged("resolved")
      this.deps.view().requestRender()
    }
  }

  onUiRequest(data: EventMap["ui.request"], options: { replay?: boolean } = {}) {
    const requests = this.requests
    // Unknown IDs can be first external announcements. Settled IDs are stale, even if cloned
    // or delivered before their initial request/resolved events have reached this frontend.
    if (
      !requests ||
      this.disposed ||
      this.settledRequests.has(data.requestId) ||
      requests.requestState(data.requestId) === "settled"
    )
      return
    if (data.kind === "form" || data.kind === "extension-settings") {
      if (this.forms.some((request) => request.requestId === data.requestId)) return
      if (!this.requestForms.has(data.requestId))
        this.requestForms.set(data.requestId, { request: data, replay: options.replay })
      this.forms.push(data)
      this.openNextForm()
      this.waitingChanged(options.replay ? "visibility" : "opened")
      return
    }
    const existing = this.requestDialogs.get(data.requestId)
    if (existing && this.dialogs.includes(existing)) {
      if (existing.update(data)) this.deps.view().requestRender()
      return
    }
    const cancelApproval =
      !existing && data.source === "approval" ? this.deps.approvalCancellation?.(data) : undefined
    const dialog =
      existing ??
      new Dialog(
        data,
        (answer) => this.answerDialog(requests, dialog, answer, cancelApproval),
        this.deps.keys,
      )
    if (existing) existing.update(data)
    else if (this.deps.commandActivity?.().animationActive) this.commandDialogs.add(dialog)
    this.requestDialogs.set(data.requestId, dialog)
    this.dialogs.push(dialog)
    const response = this.dialogResponses.get(dialog)
    if (response) response.visible = true
    // Replayed requests restore display only, without another opened notification.
    this.waitingChanged(options.replay ? "visibility" : "opened")
  }

  onUiResolved(data: EventMap["ui.resolved"]) {
    this.forgetResolvedRequest(data.requestId)
  }

  private forgetResolvedRequest(requestId: string): void {
    if (!this.disposed) this.settledRequests.add(requestId)
    const dialog = this.requestDialogs.get(requestId)
    this.requestDialogs.delete(requestId)
    dialog?.close()
    const i = this.dialogs.findIndex((d) => d.request.requestId === requestId)
    if (i !== -1) this.dialogs.splice(i, 1)
    const entry = this.requestForms.get(requestId)
    // Closing a suspended editor clears it without touching the active conversation.
    if (entry?.view) {
      entry.view.close()
      return
    }
    this.requestForms.delete(requestId)
    const f = this.forms.findIndex((r) => r.requestId === requestId)
    if (f !== -1) this.forms.splice(f, 1)
    if (i === -1 && f === -1) return // Hidden resolution or an already removed local answer.
    this.openNextForm()
    this.waitingChanged("resolved")
  }

  /** A settled host request must stop owning input even before its queued event is drained. */
  reconcileResolvedRequests(): void {
    const backend = this.requests
    if (!backend) return
    const requests = [
      ...[...this.requestDialogs.values()].map((dialog) => dialog.request),
      ...[...this.requestForms.values()].map((entry) => entry.request),
    ]
    for (const request of requests) {
      if (backend.requestState(request.requestId) === "settled") this.forgetResolvedRequest(request.requestId)
    }
  }

  handleInput(e: InputEvent): boolean {
    // A form or the viewer owns the keyboard while open: the rest is hidden. Ctrl+L repaints it.
    // Interactive forms and extension views receive pointer coordinates; the key reference uses wheel arrows.
    if (!this.hasFullscreen) return false
    // Chrome is reserved after the overlay; content and caret origins never shift.
    if (e.type === "mouse" && this.chromeStart !== undefined && e.y >= this.chromeStart) {
      ;(this.form ?? this.viewer)?.handleInput(e)
      return true
    }
    if (this.deps.keys.is(e, "redraw")) {
      this.deps.view().redrawOverlay()
      return true
    }
    if (!this.form && this.viewer instanceof ExtensionViewer) {
      const viewer = this.viewer
      if (e.type === "mouse") {
        if (viewer.input && this.deps.handleInputPointer?.(translateMouse(e, 0, this.inputTop)))
          this.deps.view().requestOverlayRender()
        if (e.y >= this.inputTop) {
          viewer.handleInput(e) // Outside reports cancel a pending widget press before the composer consumes them.
          if (viewer.input && e.y < this.inputBottom && e.action === "press" && e.button === "left")
            this.focusView(viewer, false)
          return true
        }
        if (e.action === "press" && e.button === "left") this.focusView(viewer, true)
        // Wheel scrolling over the view need not steal focus from a draft.
        viewer.handleInput(e)
        if (this.hasFullscreen) this.deps.view().requestOverlayRender()
        return true
      }
      const handled = this.handleViewInput(viewer, e)
      if (this.hasFullscreen) this.deps.view().requestOverlayRender()
      return handled
    }
    if (this.form) this.form.handleInput(e)
    else if (this.viewer && "pointer" in this.viewer && this.viewer.pointer) this.viewer.handleInput(e)
    else for (const k of overlayKeys(e, false)) this.viewer?.handleInput(k)
    if (this.hasFullscreen) this.deps.view().requestOverlayRender()
    return true
  }

  private answerDialog(
    backend: OverlayRequestBackend,
    dialog: Dialog,
    answer: DialogAnswer,
    cancelApproval?: () => void,
  ) {
    if (!this.dialogs.includes(dialog) || this.disposed || this.dialogResponses.has(dialog)) return
    const { requestId } = dialog.request
    const response = { visible: true }
    this.dialogResponses.set(dialog, response)
    const finish = (ack: UiResponseAck) => {
      if (this.dialogResponses.get(dialog) !== response || this.disposed) return
      this.dialogResponses.delete(dialog)
      if (ack.status === "invalid" || ack.status === "disconnected") {
        if (this.settledRequests.has(requestId) || backend.requestState(requestId) === "settled") {
          this.forgetResolvedRequest(requestId)
        } else if (this.requestDialogs.get(requestId) === dialog) {
          // Retained hidden dialogs need re-arming too; keep their draft and selected question.
          dialog.retryAnswer()
        }
        this.deps.view().requestRender()
        return
      }
      const i = this.dialogs.indexOf(dialog)
      if (i !== -1) this.dialogs.splice(i, 1)
      if (this.requestDialogs.get(requestId) === dialog) this.requestDialogs.delete(requestId)
      dialog.close()
      this.settledRequests.add(requestId)
      // Esc on an approval denies the call and stops the whole turn, as the dialog's keys say.
      if (answer === undefined && dialog.request.source === "approval" && ack.status !== "settled") {
        if (cancelApproval) cancelApproval()
        else if (this.deps.approvalCancelled) this.deps.approvalCancelled(dialog.request)
        else if (this.deps.working()) this.deps.interrupt()
      }
      const echoed = ack.status === "settled" ? undefined : answer
      // Confirms and questions leave no echo: the tool call that asked shows how it went (allowed,
      // declined, the answer). A command's picker or input keeps one, since nothing else shows it.
      const kind = dialog.request.kind
      if (response.visible && kind !== "confirm" && kind !== "ask" && (ack.status !== "settled" || i !== -1))
        this.deps
          .view()
          .dialogEcho((width) => dialogEchoLines(dialog.request, echoed, this.deps.theme, width))
      this.deps.view().requestRender()
      if (i !== -1) {
        this.openNextForm()
        this.waitingChanged("resolved")
      }
    }
    try {
      const ack = backend.respond(requestId, answer)
      if (ack instanceof Promise)
        void ack.then(finish, (error) => finish({ status: "disconnected", message: String(error) }))
      else finish(ack)
    } catch (error) {
      finish({ status: "disconnected", message: String(error) })
    }
  }

  /** Releases visible and suspended request editors and closes terminal overlays. */
  dispose(detach = false) {
    if (this.disposed) return
    this.disposed = true
    this.dialogResponses.clear()
    this.syncAnimation()
    this.closeDock()
    for (const [requestId, entry] of this.requestForms) {
      if (!detach && !this.deps.requests) this.deps.ui?.cancel(requestId)
      if (entry.view instanceof FormView) entry.view.close(detach)
      else entry.view?.close()
    }
    this.requestForms.clear()
    this.forms.splice(0)
    for (const [requestId, dialog] of this.requestDialogs) {
      if (!detach && !this.deps.requests) this.deps.ui?.cancel(requestId)
      dialog.close()
    }
    this.requestDialogs.clear()
    this.dialogs.splice(0)
    this.closeView()
    this.settledRequests.clear()
  }
}
