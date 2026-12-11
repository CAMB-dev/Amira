import type { CommandOutputLevel } from "./commands.ts"
import type { AgentStatusState, ThemeGlyphs } from "./themes.ts"
import type { ToolCallView, ToolDetailLevel, ToolLine } from "./tool-renderers.ts"
import type { ToolResult } from "./tools.ts"
import type { UiContext, UiControl, UiEvent, UiNode, UiState } from "./views-ui.ts"

/**
 * Experimental: views extensions add to frontends, such as a workflow's progress tree or a
 * swarm's timeline. An extension registers a view kind (ExtensionAPI.registerView) and a
 * command opens it with data of its own (CommandContext.openView). Fullscreen is the default;
 * placement "dock" shows a bounded live viewport directly above the input in either TUI mode.
 * The frontend owns scrolling and leaving; the view turns data into semantic lines or widgets.
 * Docks reuse follow, renderReply and lifecycle hooks and initially focus the main input.
 * Tab can focus selectable dock widgets; read-only docks leave typing and arrows in the input.
 * PgUp/PgDn scroll the dock, wheel events scroll only over it, and End resumes following.
 * Empty-input Esc focuses a selectable dock; otherwise Esc closes it before the usual input
 * action. History search cancels first. A visible dialog permits only dock wheel scrolling.
 * Fullscreen forms and views retain priority while covering a dock.
 */

/** Semantic text roles styled by the frontend without exposing terminal colors. */
export type ViewTextTone = "text" | "dim" | "muted" | "accent" | "success" | "warning" | "error"

/** A plain text segment styled by semantic role. */
export type ViewTextSegment = { text: string; kind: ViewTextTone }

/**
 * A piece of a line, styled by meaning rather than by a frontend-specific color.
 * Live segments (`spinner`, `shimmer`, working `badge`, `elapsed`) are host-owned, glyph- and
 * theme-adapted, and visibility-gated: they schedule redraws only while visible on screen and
 * sleep automatically when clipped, scrolled offscreen, or covered.
 */
export type ViewSegment =
  | ViewTextSegment
  /** A pill with half-block ends in color, or ▏text▕ without colors. Defaults to neutral. */
  | {
      kind: "chip"
      text: string
      tone?: "neutral" | "info" | "success" | "warning" | "danger" | "accent"
    }
  /** Live host spinner glyph (Unicode/ASCII-adapted). Defaults to tone "accent". */
  | {
      kind: "spinner"
      tone?: ViewTextTone
    }
  /**
   * Text lit by the active theme's shimmer effect, matching the main activity row. Falls back
   * to static text (`tone`, default "muted") when shimmer is disabled or monochrome.
   */
  | {
      kind: "shimmer"
      text: string
      /** Epoch ms when the activity started, for phase continuity across redraws. */
      startedAt?: number
      /** Static fallback tone when shimmer is disabled or monochrome; defaults to "muted". */
      tone?: ViewTextTone
    }
  /**
   * Declarative status badge (host symbol + semantic role + optional custom label).
   * Working badges spin automatically while visible without threading render helpers.
   */
  | {
      kind: "badge"
      state: AgentStatusState
      /** Custom label after the symbol; pass "" for the symbol or spinner alone. */
      label?: string
      /** Right-pad the label to a common width; defaults to unpadded. */
      pad?: boolean
    }
  /** Live elapsed duration formatted with host rules (e.g. "4s", "1m 05s"), ticking once a second while visible. */
  | {
      kind: "elapsed"
      /** Epoch ms when the timed work started. */
      since: number
      /** Text tone; defaults to "muted". */
      tone?: ViewTextTone
    }

/** Lines styled by the frontend; text and parts contain no raw styling. */
export type ViewLine =
  | ToolLine
  /** A single row with independently styled parts, cut to the available width. */
  | { kind: "segments"; parts: ViewSegment[] }
  /** A user message, with the transcript's marker, wrapping and background band. */
  | { kind: "user-message"; text: string; note?: string }

export interface StatusBadgeOptions {
  /** Right-pad the label to a common width; defaults to unpadded. */
  pad?: boolean
  /** Custom label after the symbol; pass "" for the symbol or spinner alone. */
  label?: string
}

export interface ViewRenderOptions {
  /**
   * Columns available for each line. Longer text lines (text, muted, accent, success, warning,
   * error) wrap, their later rows hanging under the text after any leading marker; code and
   * diff and segments lines are cut. User-message lines wrap like transcript user messages.
   */
  width: number
  /** The current time, in ms since the epoch, for elapsed times; reading it does not schedule redraws. */
  now: number
  /** Host chrome symbols for decorations; user and model content must remain unchanged. */
  glyphs?: Readonly<
    Pick<ThemeGlyphs, "rule" | "separator" | "more" | "treePipe" | "error" | "interrupted" | "statusStopped">
  >
  /**
   * Requests timed redraws for time-dependent content in this frame, e.g. an elapsed time.
   * Pass a positive finite interval in ms; invalid intervals are ignored and the shortest
   * request wins. Demand resets each frame, so omit it when content becomes static. Working
   * status badges and running-tool helpers request their own spinner cadence. Without
   * demand, views redraw only for data, input and lifecycle events (or ViewControl.requestRender).
   */
  requestRefresh?: (intervalMs: number) => void
  /** Whether the view owns host keyboard focus; false while the main input is focused. */
  focused?: boolean
  /** Present only on a pushed page; depth starts at 1. View data remains unchanged. */
  page?: { depth: number; data?: unknown }
  /** Presents a finished call with the host's current transcript renderer and theme. */
  renderTool?: (
    toolName: string,
    call: ToolCallView,
    detail: ToolDetailLevel,
    options?: { last?: boolean },
  ) => ViewLine[]
  /** The host's current tool-output level; defaults to summary when absent. */
  toolDetail?: ToolDetailLevel
  /** Presents consecutive finished calls, grouping successful exploration at folded detail. */
  renderTools?: (
    calls: readonly { name: string; call: ToolCallView }[],
    detail: ToolDetailLevel,
    options?: { last?: boolean },
  ) => ViewLine[]
  /** Running calls use the same tree, spinner and output renderer as the main transcript. */
  renderRunningTool?: (
    toolName: string,
    call: { args: Record<string, unknown>; startedAt?: number; partial?: ToolResult },
    options?: { last?: boolean },
  ) => ViewLine[]
  /**
   * Shared symbol + label, with host glyphs, semantic color and spinner cadence.
   * Set pad to true to right-pad labels to a common width; pass label to customize the text
   * (or "" for the symbol/spinner alone).
   */
  statusBadge?: (state: AgentStatusState, options?: StatusBadgeOptions) => ViewTextSegment[]
  /** Transcript Markdown with its standard content inset, without view chrome. */
  renderReply?: (text: string) => ViewLine[]
}

/** What a view's key handler can do to the open view. */
export interface ViewControl {
  /** Closes the view, back to where the user was. */
  close(): void
  /** Pushes a fresh page with its own widget and scroll state; only an explicit title adds UI chrome. */
  pushPage(page: { title?: string; state?: Partial<UiState>; data?: unknown }): void
  /** Restores the preceding page and its state. Does nothing at the root. */
  popPage(): void
  /** Redraws it, e.g. after the handler changed the data. */
  requestRender(): void
  /** Prints into the conversation, at the same levels as CommandContext.print. */
  print(text: string, level?: CommandOutputLevel): void
  /**
   * Asks the user for one line of text at the bottom of the view, e.g. a message for an agent
   * the view shows: Enter answers, Esc cancels. Resolves with the text as typed (trimmed), or
   * undefined when cancelled or left empty. Asking again while one is open cancels that one.
   */
  prompt(title: string, opts?: { initial?: string }): Promise<string | undefined>
  /**
   * Asks the user to confirm something at the bottom of the view, the way the frontend's own
   * views do before they stop something: "Stop the run? y stops it · any other key keeps it
   * running". Resolves true only for y; any other key (or the view closing) is no. `yes` and
   * `no` say what each answer does (default "yes" and "cancels"). Asking again while one is
   * open answers that one no.
   */
  confirm(question: string, opts?: { yes?: string; no?: string }): Promise<boolean>
  /**
   * Claims the main input below a full-screen view for the current page, or releases it with
   * undefined. A full-screen view without a claim hides the input: typing never reaches the
   * main conversation from it. With a claim the input shows `placeholder`, its border names
   * `hint`, the input takes the keyboard (Esc gives it back to the view's keys), and the send
   * keys call `submit` instead of messaging the main conversation; the
   * main draft is set aside meanwhile and comes back when the claim ends. Calling it again
   * updates the claim in place and keeps the draft. A pushed page starts without a claim and
   * popping it restores the previous page's. Docks always keep the main input: there it does
   * nothing. Optional: hosts before API 0.1.74 lack it, so call it as `view.setInput?.(…)`.
   */
  setInput?(input: ViewInput | undefined): void
}

/** What the main input does while a full-screen view claims it (ViewControl.setInput). */
export interface ViewInput {
  /** Shown in the empty input, e.g. "Message the thread". */
  placeholder: string
  /** Says where text goes, in the input's border after an arrow, e.g. "thread oc_12ab". */
  hint?: string
  /**
   * Gets the text, trimmed, when the user sends it; the input clears first. A throw or a
   * rejection is reported and puts the text back into the input when it is still empty.
   * Image attachments are not sent: the input keeps them and says so.
   */
  submit(text: string): void | Promise<void>
  /** Up/Down and history search walk the prompt history, which records sent text. Default false. */
  history?: boolean
  /** The /command, $skill and @file completion lists; a picked command is sent as text. Default false. */
  completions?: boolean
}

/**
 * A key the view handles, shown in its footer, e.g. `{ key: "x", label: "stop" }`. Keys with
 * the same label share one footer item ("←→ switch"); an empty label keeps a key out of the
 * footer, e.g. an alias of another key. While a prompt (ViewControl.prompt) is open, keys go
 * to it instead.
 */
export interface ViewKey<D = unknown> {
  /** One printable character or a named navigation key. Esc, q and scrolling remain host-owned. */
  key: ViewKeyName
  label: string
  /** Legacy line-view handler. Experimental ui views declare keys here and use onEvent instead. */
  run?(data: D, view: ViewControl): void
}

export type ViewKeyName = "left" | "right" | "tab" | "shift-tab" | (string & {})

export interface ViewDefinition<D = any> {
  /** The name commands open it by. */
  kind: string
  /** Called once after the host mounts the view. May set state, request a render or close it. */
  onOpen?(data: D, view: UiControl): void
  /** Called once when the mounted view closes, not when changing pages or replacing its data. */
  onClose?(data: D): void
  /**
   * The first line of the screen; `opts` gives the time for an elapsed time shown there.
   * A string gets the frontend's default marker. A semantic line supplies the whole title,
   * without an added marker; it is cut to the available title space rather than wrapped.
   */
  title(data: D, opts: ViewRenderOptions): string | ViewLine
  /**
   * Short text at the right end of the title line, such as "2 of 5". It stays whole while
   * the title is cut on a narrow screen.
   */
  titleAside?(data: D): string
  /** Lines under the title that stay in place while the body scrolls, e.g. totals. */
  header?(data: D, opts: ViewRenderOptions): ViewLine[]
  /** The body, scrolled by the frontend. Called again whenever the view is redrawn. */
  render?(data: D, opts: ViewRenderOptions): ViewLine[]
  /**
   * Experimental D104 L3: replaces title/header/render screen content with semantic widgets.
   * Title remains required for window/fallback presentation. Supply ui or render. Existing
   * line-only views are unchanged. Esc leaves an activate-gated input first, otherwise goes back
   * a page or closes the root; Ctrl+C always closes.
   * q closes unless a UI input has focus (it types q). Prompts take keys except Ctrl+C; Esc cancels
   * the prompt. Tab toggles main-input focus unless needsTab is true (then it moves widget focus).
   * Configurable view.focus (F6, with Ctrl+Tab as an alias) switches host focus in either case.
   * Arrows operate the focused widget, Enter activates/submits,
   * and the wheel scrolls under the pointer.
   * Keep ui free of side effects: state reconciliation can rebuild it within the same frame.
   */
  ui?(data: D, ctx: UiContext): UiNode
  /** Experimental semantic events; host state changes first, then this handler may override it. */
  onEvent?(event: UiEvent, data: D, view: UiControl): void
  keys?: ViewKey<D>[]
  /** Keep Tab/Shift+Tab inside the view; the TUI hints view.focus (F6) to reach the main input. */
  needsTab?: boolean
  /** Experimental host key bar: full (default), only Esc back/close, or hidden. Questions still show. */
  hostKeys?: "full" | "minimal" | "none"
  /**
   * Whether the body keeps to its end as it grows, like a log (the default), or starts at
   * its top, like a tree whose rows change in place.
   */
  follow?: boolean
  /**
   * Identifies the body's scroll state, e.g. the selected child or tab. Each key keeps its
   * position and following state until the view closes; omitting this uses one shared state.
   */
  scrollKey?(data: D): string
}
