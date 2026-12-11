// What the overlay manager needs from the app: kept apart so overlays.ts stays one concern.
import type { EventMap, ToolDetailLevel, ViewInput } from "@amira/api"
import type { UiRequests, UiResponseAck } from "@amira/host"
import type { Component, ImageStore, InputEvent, MouseInput, RenderContext, Theme } from "@amira/tui-kit"
import type {
  ExtensionSettingsRequest,
  ExtensionSettingsViewOptions,
  SettingsPageBackend,
} from "../extension-settings-view.ts"
import type { ViewSource } from "../extension-view.ts"
import type { FormBackend, FormRequest } from "../form-view.ts"
import type { Keybindings, KeySpec } from "../keybindings.ts"
import type { PresenterSource } from "../tool-view.ts"
import type { OverlayCardSpec, TranscriptView } from "../view.ts"
import type { CommandRunner } from "./command-runner.ts"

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
  /** The composer while a full-screen view claims it (ViewControl.setInput). */
  viewInput?: {
    /** A completion list or history search is open in the input: Esc is theirs. */
    listOpen(): boolean
    /** The open view claimed the input, changed its claim or released it. */
    changed(claim: ViewInput | undefined, previous: ViewInput | undefined): void
  }
  commandActivity?: () => Pick<CommandRunner, "animationActive" | "tickAnimation">
}
