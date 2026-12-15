// The options and page state of ExtensionViewer, apart so the viewer stays one concern.
import type {
  CommandOutputLevel,
  FrontendView,
  ToolDetailLevel,
  UiState,
  ViewDefinition,
  ViewInput,
} from "@amira/api"
import type { ScrollView } from "@amira/tui-kit"
import type { Keybindings } from "./keybindings.ts"
import type { PresenterSource } from "./tool-view.ts"
import type { UiRuntime } from "./ui-runtime/runtime.ts"

/** Where the TUI finds the view kinds extensions registered. */
export interface ViewSource {
  get(kind: string): ViewDefinition | undefined
  /** Host lifecycle support; simple standalone view sources may omit it. */
  owner?(view: FrontendView): object | undefined
  canOpen?(view: FrontendView): boolean
  watch?(view: FrontendView, close: () => void): () => void
}

export interface ViewPage {
  title?: string
  data?: unknown
  ui?: UiRuntime
  /** The main input's claim for this page (ViewControl.setInput), full screen only. */
  input?: ViewInput
  scrolls: Map<string | undefined, { scroll: ScrollView; placed: boolean }>
}

export interface ExtensionViewerOptions {
  /** OSC 8 policy for host-rendered replies; remote views allow only web targets. */
  hyperlinks?: boolean | "web"
  /** A dock initially leaves keyboard focus in the main composer. */
  placement?: "fullscreen" | "dock"
  /** The host supplies a shared focus hint below the composer. */
  hostFocus?: boolean
  /** Host navigation and scrolling; extension-defined shortcuts remain the extension's. */
  keys?: Keybindings
  /** Initial root-page widget state, applied before lifecycle hooks and the first render. */
  state?: Partial<UiState>
  /** Titles of main-session dialogs waiting for an answer; shown as a banner. */
  waiting?: () => string[]
  now?: () => number
  /** Called when the user (or the view) asks to leave it. */
  onClose?: () => void
  /**
   * Called after onClose when the user went back from the root page (view.back), e.g. to
   * return to the tasks hub the view was opened from; `backLabel` names where in the footer.
   */
  onBack?: () => void
  backLabel?: string
  /** Asks for a redraw, for key handlers that changed the data. */
  requestRender?: () => void
  /** Reports a view that threw, e.g. as an extension error; the view shows a line instead. */
  onError?: (error: string) => void
  /** The claim on the main input changed: set, released, or another page's shown. */
  onInputChange?: () => void
  /** Prints view output into the conversation. */
  onPrint?: (text: string, level?: CommandOutputLevel) => void
  /** Presents finished calls with the same registry as the main transcript. */
  presenters?: PresenterSource
  /** The transcript's current tool-output level, until changed within this view. */
  toolDetail?: () => ToolDetailLevel
}
