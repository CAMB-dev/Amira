import type {
  CommandOutputLevel,
  FrontendView,
  ToolDetailLevel,
  UiControl,
  UiState,
  ViewControl,
  ViewDefinition,
  ViewInput,
  ViewLine,
  ViewRenderOptions,
} from "@amira/api"
import {
  type Component,
  type InputEvent,
  isSubmitKey,
  LineInput,
  matchesKey,
  type RenderContext,
  ScrollView,
  Spinner,
  stripAnsi,
  type Theme,
  truncateToWidth,
  visibleWidth,
} from "@amira/tui-kit"
import { terminalText } from "./diff-view.ts"
import { oneLine, viewReplyRows, wrapViewLines } from "./extension-view-rendering.ts"
import { glyphs, viewEllipsis } from "./glyphs.ts"
import { fitViewHint, styleHint } from "./hint.ts"
import {
  keyLabel as bindingLabel,
  defaultKeybindings,
  isTypingKey,
  type Keybindings,
  viewScrollAction,
} from "./keybindings.ts"
import { statusBadge } from "./status-badge.ts"
import {
  explorationOf,
  exploredLines,
  type FinishedCall,
  finishedToolLines,
  type PresenterSource,
  runningOutputLimit,
  runningToolLines,
} from "./tool-view.ts"
import { UiRuntime } from "./ui-runtime/runtime.ts"
import { toggleDetail } from "./verbose.ts"
import { animatedSegments, visibleAnimation } from "./view-animation.ts"
import { scrollPosition, waitingLine } from "./view-helpers.ts"
import {
  viewKeyHints as keyHints,
  namedViewKeys as NAMED,
  renderViewPrompt,
  usableViewKey as usable,
  viewInputHint,
} from "./view-keys.ts"
import { renderViewLines, type SegmentRenderContext, viewTitle, viewToolChrome } from "./view-lines.ts"
import { confirmationText, ViewPromptHits } from "./view-pointer.ts"

export { wrapViewLines } from "./extension-view-rendering.ts"

/** Where the TUI finds the view kinds extensions registered. */
export interface ViewSource {
  get(kind: string): ViewDefinition | undefined
  /** Host lifecycle support; simple standalone view sources may omit it. */
  owner?(view: FrontendView): object | undefined
  canOpen?(view: FrontendView): boolean
  watch?(view: FrontendView, close: () => void): () => void
}

interface ViewPage {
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

/**
 * A full-screen view an extension registered (ViewDefinition), over the data a command
 * opened it with: the title and header stay at the top, the body scrolls (ScrollView), and the
 * footer lists the view's own keys. By default, Esc goes back or closes the root; q and Ctrl+C close.
 * The frontend mounts it on a FullScreenRenderer and redraws it as events come.
 */
export class ExtensionViewer implements Component {
  readonly kind: string
  /** Host focus does not reset widget selection or page state. */
  focused: boolean
  #view: ViewDefinition
  #data: unknown
  #opts: ExtensionViewerOptions
  #keys: Keybindings
  #toolDetail: ToolDetailLevel | undefined
  #pages: ViewPage[]
  #mounted = false
  #opening = false
  #disposed = false
  /** Host-rendered transcript lines keep their styles without exposing escapes to views. */
  #hostLines = new WeakMap<ViewLine, string>()
  #liveRows = new WeakMap<ViewLine, { group: object; row: number }>()
  #animating = false
  #refreshIntervalMs: number | undefined
  /** Running transcript rows need the same redraw cadence as the main spinner. */
  get animating(): boolean {
    return this.#animating
  }
  /** The last frame's explicit timed-content demand, combined with host spinner demand. */
  get refreshIntervalMs(): number | undefined {
    return this.#animating
      ? Math.min(this.#refreshIntervalMs ?? Infinity, Spinner.INTERVAL_MS)
      : this.#refreshIntervalMs
  }
  #spinner = new Spinner()
  #spinnerFrame: number | undefined
  #frameCtx: SegmentRenderContext | undefined
  #now: () => number
  #uiOffset = 0
  #uiFrame: { width: number; ctx: RenderContext } | undefined
  #uiDirty = true
  /** The last error of each part of the view, so one that keeps throwing is reported once. */
  #failed = new Map<string, string>()
  /** A line of text a key handler asked for (ViewControl.prompt), while it is open. */
  #prompt: { title: string; input: LineInput; resolve: (text: string | undefined) => void } | undefined
  /** A question a key handler asked to confirm (ViewControl.confirm), until the next key answers. */
  #confirm: { text: string; yes: number; no: number; resolve: (yes: boolean) => void } | undefined
  #promptHits = new ViewPromptHits()
  #footerText = ""

  constructor(view: ViewDefinition, data: unknown, opts: ExtensionViewerOptions = {}) {
    this.kind = view.kind
    this.focused = opts.placement !== "dock"
    this.#view = view
    this.#data = data
    this.#opts = opts
    this.#keys = opts.keys ?? defaultKeybindings()
    this.#now = opts.now ?? Date.now
    this.#pages = [this.#newPage({ state: opts.state })]
  }

  /** Reuse is valid only while the same registration still supplies this view. */
  uses(view: ViewDefinition): boolean {
    return this.#view === view
  }

  /** Called after the frontend installs this overlay, before rendering, so onOpen can close it. */
  mount(): void {
    if (this.#mounted || this.#disposed) return
    this.#mounted = true
    this.#opening = true
    try {
      this.#call("onOpen", () => this.#view.onOpen?.(this.#data, this.#uiControl()))
    } finally {
      this.#opening = false
    }
  }

  /** Reentrant opens must not render before initialization finishes. */
  get ready(): boolean {
    return this.#mounted && !this.#opening && !this.#disposed
  }

  get #page(): ViewPage {
    return this.#pages[this.#pages.length - 1]!
  }

  get #ui(): UiRuntime | undefined {
    return this.#page.ui
  }

  #newPage(page: Parameters<ViewControl["pushPage"]>[0]): ViewPage {
    const ui = this.#view.ui
      ? new UiRuntime((event) => {
          this.#call("onEvent", () => this.#view.onEvent?.(event, this.#data, this.#uiControl()))
        }, this.#keys)
      : undefined
    if (page.state) ui?.setState(page.state)
    return { title: page.title, data: page.data, ui, scrolls: new Map() }
  }

  #pushPage(page: Parameters<ViewControl["pushPage"]>[0]): void {
    if (this.#disposed) return
    this.#answer(undefined)
    this.#confirmed(false)
    const claimed = !!this.input
    this.#pages.push(this.#newPage(page))
    this.#uiDirty = true
    if (claimed) this.#opts.onInputChange?.()
    this.#opts.requestRender?.()
  }

  #popPage(): void {
    if (this.#disposed || this.#pages.length === 1) return
    this.#answer(undefined)
    this.#confirmed(false)
    const before = this.input
    this.#pages.pop()!.ui?.dispose()
    this.#uiDirty = true
    if (this.input !== before) this.#opts.onInputChange?.()
    this.#opts.requestRender?.()
  }

  #close(): void {
    if (this.#disposed) return
    try {
      this.#opts.onClose?.()
    } finally {
      this.dispose()
    }
  }

  /** Whether this view uses declarative widgets. */
  get declarative(): boolean {
    return !!this.#ui
  }

  /** Active view-local editors retain printable keys, including / and i. */
  get typing(): boolean {
    return !!(this.#prompt || this.#confirm || this.#ui?.typing)
  }

  get needsTab(): boolean {
    return this.#view.needsTab === true
  }

  get selectable(): boolean {
    return !!this.#ui?.selectable
  }

  /** What the main input does for this page, when the view claims it; never for a dock. */
  get input(): ViewInput | undefined {
    return this.#disposed || this.#opts.placement === "dock" ? undefined : this.#page.input
  }

  /**
   * Shared bottom hint, including a host-owned route out even with hidden view chrome. A view
   * that draws its own footer (hostKeys "none") gets only the route out, not the host keys again.
   */
  focusHint(theme: Theme, width: number, inputEmpty = true): string {
    // A full-screen view without a claim on the input hides it: there is nothing to switch to.
    const toggle =
      this.#opts.placement !== "dock" && !this.input
        ? ""
        : this.needsTab
          ? (this.#keys.label("view.focus") ?? "")
          : "tab"
    // A claimed input belongs to the page: Esc returns there even with a draft.
    if (!this.focused)
      return viewInputHint(theme, width, toggle, inputEmpty || !!this.input, this.#opts.placement === "dock")
    return fitViewHint(
      [
        !this.#prompt &&
          !this.#confirm &&
          this.#view.hostKeys !== "none" && {
            text: this.#keyBar(theme, Math.max(1, width - (toggle ? toggle.length + 11 : 0))),
            priority: 1,
          },
        toggle && { text: styleHint(`${toggle} ${glyphs.goesTo} input`, theme), priority: 10 },
      ],
      width,
      theme.muted(` ${glyphs.separator} `),
    )
  }

  /** Shows other data, e.g. when a command opens the same kind again. */
  show(data: unknown, state?: Partial<UiState>): void {
    if (this.#disposed) return
    // A prompt asked about the data shown before is cancelled, not answered for the new one.
    if (data !== this.#data || state !== undefined) {
      this.#answer(undefined)
      this.#confirmed(false)
    }
    this.#data = data
    if (state !== undefined) {
      const claimed = !!this.input
      for (const page of this.#pages) page.ui?.dispose()
      this.#pages = [this.#newPage({ state })]
      if (claimed) this.#opts.onInputChange?.()
    }
    this.#uiDirty = true
  }

  get scroll(): ScrollView {
    return this.#scrollState().scroll
  }

  #scrollState() {
    const key = this.#call("scrollKey", () => this.#view.scrollKey?.(this.#data))
    let state = this.#page.scrolls.get(key)
    if (!state) {
      state = {
        scroll: new ScrollView((width, ctx) => this.#body(width, ctx)),
        placed: this.#view.follow !== false,
      }
      this.#page.scrolls.set(key, state)
    }
    return state
  }

  /** Dock navigation bypasses widgets, prompts and extension shortcuts entirely. */
  handleDockInput(e: InputEvent): boolean {
    if (this.#disposed) return false
    if (this.#ui) {
      this.#uiDirty = true
      const handled =
        e.type === "mouse"
          ? !!this.#call("ui scroll", () => this.#ui!.handleInput({ ...e, y: e.y - this.#uiOffset }, false))
          : !!this.#call("ui scroll", () => this.#ui!.handleScroll(e))
      if (handled) this.#opts.requestRender?.()
      return handled
    }
    const scroll = this.scroll
    if (e.type === "mouse") {
      if (e.action !== "wheel" || (e.button !== "up" && e.button !== "down")) return false
      scroll.scrollBy(e.button === "up" ? -3 : 3)
    } else {
      const action = viewScrollAction(this.#keys, e)
      const page = Math.max(1, scroll.height - 1)
      if (action === "page-up") scroll.scrollBy(-page)
      else if (action === "page-down") scroll.scrollBy(page)
      else if (action === "bottom") scroll.scrollToEnd()
      else return false
    }
    this.#opts.requestRender?.()
    return true
  }

  handleInput(e: InputEvent): boolean {
    if (this.#disposed) return false
    if (this.#keys.is(e, "view.close") && !isTypingKey(e)) {
      this.#close()
      return true
    }
    if (this.#uiDirty && this.#uiFrame) this.render(this.#uiFrame.width, this.#uiFrame.ctx)
    if (e.type === "mouse" && (this.#confirm || this.#prompt)) {
      const hit = this.#promptHits.handle(e)
      if (hit?.id === "yes" || hit?.id === "no") this.#confirmed(hit.id === "yes")
      else if (hit?.id === "input") this.#prompt?.input.placeCursor(hit.x)
      this.#opts.requestRender?.()
      return true
    }
    if (this.#confirm) {
      // y confirms; any other key says no.
      this.#confirmed(matchesKey(e, "y"))
      this.#opts.requestRender?.()
      return true
    }
    const asking = this.#prompt
    if (asking) {
      if (this.#keys.is(e, "view.back") && !isTypingKey(e)) this.#answer(undefined)
      else if (isSubmitKey(e)) this.#answer(asking.input.value)
      else asking.input.handleInput(e)
      this.#opts.requestRender?.()
      return true
    }
    const typing = this.#ui?.typing && isTypingKey(e)
    if (this.#keys.is(e, "tool-output") && !typing) {
      this.#toolDetail = toggleDetail(this.#toolDetail ?? this.#opts.toolDetail?.() ?? "summary")
      this.#uiDirty = true
      this.#opts.requestRender?.()
      return true
    }
    if (this.#keys.is(e, "view.back") && !typing) {
      if (this.#ui?.releaseInput()) {
        this.#uiDirty = true
        this.#opts.requestRender?.()
      } else if (this.#pages.length > 1) this.#popPage()
      else this.#close()
      return true
    }
    if (this.#keys.is(e, "view.close") && !typing) {
      this.#close()
      return true
    }
    if (this.#ui) {
      this.#uiDirty = true
      const input = e.type === "mouse" ? { ...e, y: e.y - this.#uiOffset } : e
      if (this.#call("ui input", () => this.#ui!.handleInput(input, false))) {
        this.#opts.requestRender?.()
        return true
      }
    }
    for (const k of this.#view.keys ?? []) {
      if (!usable(k.key)) continue
      const named = NAMED.has(k.key)
      const match =
        k.key === "shift-tab"
          ? matchesKey(e, "tab", { shift: true })
          : matchesKey(e, k.key, named ? { shift: false } : {})
      if (!match) continue
      if (this.#ui) this.#call(`key ${k.key}`, () => this.#ui!.key(k.key))
      else this.#call(`key ${k.key}`, () => k.run?.(this.#data, this.#control()))
      this.#opts.requestRender?.()
      return true
    }
    if (this.#ui) {
      const handled = !!this.#call("ui scroll", () => this.#ui!.handleScroll(e))
      if (handled) this.#opts.requestRender?.()
      return handled
    }
    if (e.type === "mouse") {
      if (e.action !== "wheel" || (e.button !== "up" && e.button !== "down")) return false
      this.scroll.scrollBy(e.button === "up" ? -3 : 3)
      return true
    }
    const action = viewScrollAction(this.#keys, e)
    const scroll = this.scroll
    const page = Math.max(1, scroll.height - 1)
    if (action === "up") scroll.scrollBy(-1)
    else if (action === "down") scroll.scrollBy(1)
    else if (action === "page-up") scroll.scrollBy(-page)
    else if (action === "page-down") scroll.scrollBy(page)
    else if (action === "top") scroll.scrollToTop()
    else if (action === "bottom") scroll.scrollToEnd()
    else return false
    return true
  }

  #uiControl(): UiControl {
    return {
      ...this.#control(),
      setState: (patch) => {
        this.#ui?.setState(patch)
        this.#uiDirty = true
        this.#opts.requestRender?.()
      },
      focus: (id) => {
        this.#ui?.focus(id)
        this.#uiDirty = true
        this.#opts.requestRender?.()
      },
    }
  }

  /** What a key handler gets to act on the view with. */
  #control(): ViewControl {
    return {
      close: () => this.#close(),
      pushPage: (page) => this.#pushPage(page),
      popPage: () => this.#popPage(),
      requestRender: () => {
        this.#uiDirty = true
        this.#opts.requestRender?.()
      },
      print: (text, level) => this.#opts.onPrint?.(text, level),
      prompt: (title, opts) => {
        if (this.#opts.placement === "dock") return Promise.resolve(undefined)
        this.#answer(undefined)
        this.#confirmed(false)
        const input = new LineInput()
        if (opts?.initial) input.value = terminalText(opts.initial)
        return new Promise<string | undefined>((resolve) => {
          this.#prompt = { title: oneLine(title), input, resolve }
          this.#opts.requestRender?.()
        })
      },
      setInput: (input) => {
        if (this.#disposed || this.#opts.placement === "dock") return
        const page = this.#page
        if (page.input === input) return
        page.input = input
        this.#opts.onInputChange?.()
        this.#opts.requestRender?.()
      },
      confirm: (question, opts) => {
        if (this.#opts.placement === "dock") return Promise.resolve(false)
        this.#answer(undefined)
        this.#confirmed(false)
        const content = confirmationText(question, opts?.yes, opts?.no)
        return new Promise<boolean>((resolve) => {
          this.#confirm = { ...content, resolve }
          this.#opts.requestRender?.()
        })
      },
    }
  }

  /** Closes the open prompt, if any, with `text` (empty text counts as cancelled). */
  #answer(text: string | undefined) {
    const asking = this.#prompt
    if (!asking) return
    this.#prompt = undefined
    this.#promptHits.reset()
    const value = text?.trim()
    asking.resolve(value ? value : undefined)
  }

  /** Answers the open confirmation, if any. */
  #confirmed(yes: boolean) {
    const asking = this.#confirm
    if (!asking) return
    this.#confirm = undefined
    this.#promptHits.reset()
    asking.resolve(yes)
  }

  /** The view is being closed by the frontend: an open prompt is cancelled, a question answered no. */
  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    this.#answer(undefined)
    this.#confirmed(false)
    for (const page of this.#pages) {
      page.scrolls.clear()
      page.ui?.dispose()
    }
    this.#uiFrame = undefined
    const claimed = this.#opts.placement !== "dock" && !!this.#page.input
    if (this.#mounted) this.#call("onClose", () => this.#view.onClose?.(this.#data))
    if (claimed) this.#opts.onInputChange?.()
  }

  render(width: number, ctx: RenderContext): string[] {
    this.#animating = false
    this.#refreshIntervalMs = undefined
    this.#footerText = ""
    const now = this.#now()
    const frame = Math.floor(now / Spinner.INTERVAL_MS)
    if (this.#spinnerFrame !== undefined && frame !== this.#spinnerFrame) this.#spinner.tick()
    this.#spinnerFrame = frame
    this.#frameCtx = { spinner: this.#spinner.glyph, now, render: ctx }
    const rows = this.#finishFrame(this.#ui ? this.#renderUi(width, ctx) : this.#renderBody(width, ctx))
    this.#frameCtx = undefined
    this.#promptHits.prepare(rows, width, this.#footerText, this.#confirm, this.#prompt?.title)
    return rows
  }

  #finishFrame(rows: string[]): string[] {
    const visible = visibleAnimation(rows)
    this.#animating ||= visible.animating
    if (visible.refreshIntervalMs !== undefined)
      this.#refreshIntervalMs = Math.min(this.#refreshIntervalMs ?? Infinity, visible.refreshIntervalMs)
    return visible.rows
  }

  #renderBody(width: number, ctx: RenderContext): string[] {
    const { theme } = ctx
    const opts = this.#renderOptions(width, theme, ctx.glyphs)
    const head: string[] = []
    const title =
      this.#page.title ?? this.#call("title", () => this.#view.title(this.#data, opts)) ?? this.kind
    const asideText = this.#view.titleAside
      ? oneLine(this.#call("titleAside", () => this.#view.titleAside?.(this.#data)) ?? "")
      : ""
    const aside = asideText ? theme.muted(truncateToWidth(` ${asideText}`, width, viewEllipsis())) : ""
    // The aside stays at the right end; the title is cut first on a narrow screen.
    const room = width - visibleWidth(aside)
    const fitted =
      typeof title === "string"
        ? truncateToWidth(
            `${theme.accent(glyphs.subagent)} ${theme.text(oneLine(title))}`,
            Math.max(1, room),
            viewEllipsis(),
          )
        : viewTitle(title, theme, Math.max(1, room), this.#frameCtx)
    head.push(aside ? fitted + " ".repeat(Math.max(0, room - visibleWidth(fitted))) + aside : fitted)
    const extra = this.#view.header
      ? (this.#call("header", () => this.#view.header?.(this.#data, opts)) ?? [])
      : []
    head.push(...this.#renderLines(extra, width, theme))
    for (const t of this.#opts.waiting?.() ?? []) head.push(waitingLine(theme, t, width))
    const ruleStyle = this.#opts.placement === "dock" && this.focused ? theme.accent : theme.dim
    head.push(ruleStyle(glyphs.rule.repeat(width)))
    // A bounded dock keeps a body row and its host controls even with a tall header.
    if (this.#opts.placement === "dock") head.splice(Math.max(0, ctx.rows - 2))
    const state = this.#scrollState()
    const scroll = state.scroll
    scroll.height = Math.max(1, ctx.rows - head.length - this.#footerHeight)
    let body = scroll.render(width, ctx)
    if (!state.placed) {
      // Content is known only after a render: then it can start at the top.
      state.placed = true
      scroll.scrollToTop()
      body = scroll.render(width, ctx)
    }
    return [...head, ...body, ...this.#footer(theme, width)].slice(0, ctx.rows)
  }

  #renderUi(width: number, ctx: RenderContext): string[] {
    const runtime = this.#ui!
    this.#uiFrame = { width, ctx }
    this.#uiDirty = false
    const head =
      this.#page.title !== undefined && ctx.rows > 1
        ? [viewTitle({ kind: "accent", text: oneLine(this.#page.title) }, ctx.theme, width)]
        : []
    this.#uiOffset = head.length
    const waiting = (this.#opts.waiting?.() ?? [])
      .slice(0, Math.max(0, ctx.rows - head.length - this.#footerHeight))
      .map((t) => waitingLine(ctx.theme, terminalText(t), width))
    const height = Math.max(0, ctx.rows - head.length - waiting.length - this.#footerHeight)
    let body = this.#call("ui", () => {
      // A repaired selection/tab/focus may change extension-built details in this same frame.
      // Bound stabilization so a view whose content oscillates with state cannot spin forever.
      for (let attempt = 0; attempt < 8; attempt++) {
        const node = this.#view.ui!(this.#data, {
          ...this.#renderOptions(width, ctx.theme, ctx.glyphs),
          height,
          state: runtime.state,
        })
        const frame = runtime.render(
          node,
          width,
          height,
          ctx.theme,
          (lines, w) => this.#renderLines(lines, w, ctx.theme),
          this.focused && !this.#prompt && !this.#confirm,
          this.focused,
          this.#frameCtx,
        )
        if (!runtime.reconciled) return frame
      }
      throw new Error("UI state did not stabilize")
    })
    if (!body) {
      runtime.clearFrame()
      const title =
        this.#call("title", () =>
          this.#view.title(this.#data, this.#renderOptions(width, ctx.theme, ctx.glyphs)),
        ) ?? this.kind
      body = this.#renderLines(
        [
          typeof title === "string" ? { kind: "accent", text: title } : title,
          {
            kind: "error",
            text: `The ${this.kind} view failed: ${this.#failed.get("ui") ?? "unknown error"}`,
          },
        ],
        width,
        ctx.theme,
      )
    }
    while (body.length < height) body.push("")
    return [...head, ...body.slice(0, height), ...waiting, ...this.#footer(ctx.theme, width)].slice(
      0,
      ctx.rows,
    )
  }

  #body(width: number, ctx: RenderContext): string[] {
    const { theme } = ctx
    const lines: ViewLine[] = this.#call("render", () =>
      this.#view.render?.(this.#data, this.#renderOptions(width, theme, ctx.glyphs)),
    ) ?? [
      {
        kind: "error",
        text: `The ${this.kind} view failed: ${this.#failed.get("render") ?? "unknown error"}`,
      },
    ]
    return this.#renderLines(lines, width, theme)
  }

  #hostRows(rows: string[], live = false): ViewLine[] {
    const group = {}
    return rows.map((text, row) => {
      const line: ViewLine = { kind: "code", text: stripAnsi(text) }
      this.#hostLines.set(line, text)
      if (live && row > 0) this.#liveRows.set(line, { group, row: rows.length - row })
      return line
    })
  }

  #renderOptions(width: number, theme: Theme, markdownGlyphs?: RenderContext["glyphs"]): ViewRenderOptions {
    const now = this.#frameCtx?.now ?? this.#now()
    let finished = false
    let separated = false
    return {
      width,
      now,
      glyphs,
      requestRefresh: (intervalMs) => {
        if (Number.isFinite(intervalMs) && intervalMs > 0)
          this.#refreshIntervalMs = Math.min(this.#refreshIntervalMs ?? Infinity, intervalMs)
      },
      focused: this.focused,
      ...(this.#pages.length > 1 ? { page: { depth: this.#pages.length - 1, data: this.#page.data } } : {}),
      renderTool: (name, call, detail, options) => {
        finished = true
        return this.#hostRows(
          finishedToolLines(theme, this.#opts.presenters?.get(name), { ...call, name }, detail, width, {
            ...options,
            ...viewToolChrome(),
          }),
        )
      },
      toolDetail: this.#toolDetail ?? this.#opts.toolDetail?.() ?? "summary",
      renderTools: (calls, detail, options) => {
        finished ||= calls.length > 0
        const rows: string[] = []
        let run: { call: FinishedCall; presenter: ReturnType<PresenterSource["get"]> }[] = []
        const flush = (last: boolean) => {
          if (run.length > 1)
            rows.push(
              ...exploredLines(theme, run, detail === "full", detail, width, { last, ...viewToolChrome() }),
            )
          else if (run[0])
            rows.push(
              ...finishedToolLines(theme, run[0].presenter, run[0].call, detail, width, {
                last,
                ...viewToolChrome(),
              }),
            )
          run = []
        }
        for (const [index, entry] of calls.entries()) {
          const call = { ...entry.call, name: entry.name }
          const presenter = this.#opts.presenters?.get(entry.name)
          const last = index === calls.length - 1 && (options?.last ?? false)
          if (explorationOf(presenter, call)) run.push({ call, presenter })
          else {
            flush(false)
            rows.push(
              ...finishedToolLines(theme, presenter, call, detail, width, { last, ...viewToolChrome() }),
            )
          }
        }
        flush(options?.last ?? false)
        return this.#hostRows(rows)
      },
      renderRunningTool: (name, call, options) => {
        this.#animating = true
        const boundary = finished && !separated ? ["", theme.muted(`  ${glyphs.rule.repeat(3)}`), ""] : []
        separated ||= finished
        return [
          ...this.#hostRows(boundary),
          ...this.#hostRows(
            runningToolLines(
              theme,
              this.#opts.presenters?.get(name),
              { ...call, name, startedAt: call.startedAt ?? now },
              now,
              Spinner.forGlyphs(this.#spinner.glyph, glyphs),
              width,
              { ...options, ...viewToolChrome() },
            ),
            true,
          ),
        ]
      },
      statusBadge: (state, options) => {
        const parts = statusBadge(state, this.#spinner.glyph, options)
        return state === "working" ? animatedSegments(parts) : parts
      },
      renderReply: (text) => {
        finished ||= !!text.trim()
        return this.#hostRows(viewReplyRows(text, width, theme, markdownGlyphs, this.#opts.hyperlinks))
      },
    }
  }

  #renderLines(lines: ViewLine[], width: number, theme: Theme): string[] {
    const groups = [...new Set(lines.flatMap((line) => this.#liveRows.get(line)?.group ?? []))]
    const out: string[] = []
    let plain: ViewLine[] = []
    const flush = () => {
      out.push(...renderViewLines(plain, theme, width, this.#frameCtx))
      plain = []
    }
    for (const line of wrapViewLines(lines, width)) {
      const live = this.#liveRows.get(line)
      if (live && live.row > runningOutputLimit(groups.indexOf(live.group), groups.length)) continue
      const tool = this.#hostLines.get(line)
      if (tool !== undefined) {
        flush()
        if (stripAnsi(tool) === `  ${glyphs.rule.repeat(3)}`) {
          if (stripAnsi(out.at(-1) ?? "x") === "" && stripAnsi(out.at(-2) ?? "x") === "") out.pop()
        }
        out.push(tool)
      } else plain.push(line)
    }
    flush()
    return out
  }

  get #footerHeight(): number {
    const hostManaged = this.#opts.hostFocus && (this.#opts.placement !== "dock" || this.selectable)
    if (hostManaged && !this.#prompt && !this.#confirm) return 0
    return this.#opts.placement === "dock" || this.#prompt || this.#confirm || this.#view.hostKeys !== "none"
      ? 1
      : 0
  }

  #footer(theme: Theme, width: number): string[] {
    const rows = this.#footerHeight ? [`  ${this.#keyBar(theme, Math.max(1, width - 2))}`] : []
    this.#footerText = stripAnsi(rows[0] ?? "")
    return rows
  }

  #navigationLabel(action: "view.back" | "view.close", typing = !!this.#ui?.typing): string | undefined {
    const spec = this.#keys
      .keys(action)
      .find((s) => !typing || s.ctrl || s.alt || (s.name.length > 1 && s.name !== "space"))
    return spec && bindingLabel(spec)
  }

  #backHint(): string {
    const back = this.#navigationLabel("view.back")
    const close = this.#navigationLabel("view.close")
    return back ? `${back} ${this.#pages.length > 1 ? "back" : "close"}` : close ? `${close} close` : ""
  }

  #scrollHint(): string {
    const keys = this.#keys
    const labels = [keys.label("scroll.page-up"), keys.label("scroll.page-down")]
    if (!this.#ui) {
      labels.unshift(
        keys.pairLabel("view.scroll-up", "view.scroll-down") ?? keys.pairLabel("scroll.up", "scroll.down"),
      )
      // Prefer the familiar Home/End hints when those keys are still bound.
      const plain = (s: { ctrl: boolean; alt: boolean; shift?: boolean }) => !s.ctrl && !s.alt && !s.shift
      labels.push(keys.label("scroll.top", plain), keys.label("scroll.bottom", plain))
    }
    const label = labels.filter(Boolean).join(" ")
    return label ? `${label} scroll` : ""
  }

  #keyBar(theme: Theme, width: number): string {
    if (this.#opts.placement === "dock" && !this.focused) {
      const follow = this.#keys.label("scroll.bottom")
      return styleHint(
        fitViewHint(
          [
            !this.#ui && { text: scrollPosition(this.scroll), priority: 2 },
            {
              text: `${[this.#keys.label("scroll.page-up"), this.#keys.label("scroll.page-down")].filter(Boolean).join("/")} scroll dock`,
              priority: 3,
            },
            follow && { text: `${follow} follow`, priority: 3 },
            { text: `${bindingLabel({ name: "escape" })} close dock`, priority: 5 },
          ],
          width,
        ),
        theme,
      )
    }
    if (this.#confirm) return theme.warning(truncateToWidth(this.#confirm.text, width, viewEllipsis()))
    if (this.#prompt) {
      const p = this.#prompt
      return renderViewPrompt(
        p.title,
        p.input,
        width,
        theme,
        this.focused,
        this.#navigationLabel("view.back", true),
      )
    }
    if (this.#view.hostKeys === "minimal")
      return theme.muted(truncateToWidth(this.#backHint(), width, viewEllipsis()))
    if (this.#ui) {
      const arrows = `${glyphs.arrowUp}${glyphs.arrowUp.length === 1 && glyphs.arrowDown.length === 1 ? "" : "/"}${glyphs.arrowDown}`
      const nav = this.#opts.hostFocus
        ? [
            this.needsTab && { text: "tab focus", priority: 2 },
            { text: `${arrows} navigate`, priority: 2 },
            { text: "enter open/send", priority: 2 },
          ]
        : [
            {
              text: `tab focus ${glyphs.separator} arrows navigate ${glyphs.separator} enter open/send`,
              priority: 2,
            },
          ]
      const items = [
        ...keyHints(this.#view.keys ?? []),
        ...nav,
        { text: this.#scrollHint(), priority: 1 },
        { text: this.#backHint(), priority: 5 },
      ]
      return styleHint(fitViewHint(items, width), theme)
    }
    const scroll = this.scroll
    const p = scroll.position
    // The way back stays longest, then the view's own keys; the scroll keys go first.
    const hint = fitViewHint(
      [
        (p.total > p.height || !!this.#view.scrollKey) && { text: scrollPosition(scroll), priority: 3 },
        ...keyHints(this.#view.keys ?? []),
        { text: this.#scrollHint(), priority: 1 },
        { text: this.#backHint(), priority: 5 },
      ],
      width,
    )
    return styleHint(hint, theme)
  }

  /** Runs a part of the view's code; a throw is reported (once in a row) and gives undefined. */
  #call<T>(part: string, fn: () => T): T | undefined {
    try {
      const out = fn()
      this.#failed.delete(part)
      return out
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (this.#failed.get(part) !== message) this.#opts.onError?.(`${part} failed: ${message}`)
      this.#failed.set(part, message)
      return undefined
    }
  }
}
