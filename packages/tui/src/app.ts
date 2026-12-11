import { isNoModel } from "@amira/ai"
import {
  type AnyEvent,
  DEFAULT_TUI_IMAGES,
  DEFAULT_TUI_PANEL_LAYOUT,
  DEFAULT_TUI_PANEL_STYLE,
  DEFAULT_TUI_SUBMIT_WHILE_WORKING,
  type EventMap,
  type ToolDetailLevel,
  type ViewInput,
} from "@amira/api"
import { type Agent, MODE_SUMMARY } from "@amira/core"
import {
  chooseImageSupport,
  detectEnv,
  type EditorPart,
  type InputEvent,
  InputReader,
  ProcessTerminal,
  Spinner,
  setupTerminalInput,
  supportsHyperlinks,
  type Terminal,
} from "@amira/tui-kit"
import { swapEditorDraft } from "../../tui-kit/src/internal/editor-state.ts"
import { createTurnActivity, statusRetryLabel } from "./app/activity.ts"
import { createBottomArea } from "./app/bottom-area.ts"
import { createCommandRunner } from "./app/command-runner.ts"
import { createComposer } from "./app/composer.ts"
import { conversationFiles } from "./app/conversation-files.ts"
import { createHintNote } from "./app/hint-note.ts"
import { interactiveImages } from "./app/image-store.ts"
import { createPromptInput, suggestionAgentBlocked } from "./app/input-suggestion.ts"
import { createMainRewind } from "./app/main-rewind.ts"
import { createNativeFocus, focusHistory } from "./app/native-focus.ts"
import { createNoticeStrip, createOutbox, otherWay, type WhileWorking } from "./app/outbox.ts"
import { OverlayManager } from "./app/overlays.ts"
import { activePointerHint, pointerGeometry, routePointer } from "./app/pointer.ts"
import { interruptedText, quitWarning, runningJobCount } from "./app/quit.ts"
import { createServerRows, turnFailureNotice } from "./app/server-rows.ts"
import { showAgentSession } from "./app/session-display.ts"
import { settingsCommand } from "./app/settings.ts"
import { createActivityShimmer } from "./app/shimmer-clock.ts"
import type { InteractiveOptions } from "./app/startup.ts"
import {
  FRAME_MS,
  HINT_NOTE_MS,
  HOST_EVENTS,
  resumeAtStartup,
  startupDirections,
  startupNotices,
  tildePath,
  welcomeCard,
  withClock,
} from "./app/startup.ts"
import { createSubmission } from "./app/submission.ts"
import { createTerminalStatus, interactiveBanner, withFullscreenTerminal } from "./app/terminal.ts"
import { RuntimeThemes } from "./app/themes.ts"
import { copyLastReply } from "./clipboard.ts"
import { displayHistory, displayOutput } from "./display-history.ts"
import { oneLine } from "./extension-view-rendering.ts"
import { compactionNotice } from "./format.ts"
import { createFullscreenView } from "./fullscreen-view.ts"
import { glyphs } from "./glyphs.ts"
import { headerContextTokens, headerLimit, headerLine } from "./header.ts"
import { defaultKeys, Keybindings, type KeySpec, keyLabel } from "./keybindings.ts"
import { ReplyRenderers } from "./markdown-nodes.ts"
import { PromptHistory } from "./prompt-history.ts"
import { replyCitations } from "./server-tools.ts"
import { detailCommand, toggleDetail } from "./verbose.ts"
import { type TranscriptView, View, type ViewHost } from "./view.ts"

export type { RetryState } from "./app/activity.ts"
export { activityLabel, lastReasoningLine, retryLabel, statusRetryLabel } from "./app/activity.ts"
export { pendingMessageRows } from "./app/outbox.ts"
export { type InteractiveOptions, tildePath } from "./app/startup.ts"
/**
 * The interactive terminal UI. This is its controller: it follows the bus and the keys, keeps
 * the input, dialogs, forms and the message queue, and hands the conversation to the full-screen
 * view, kept and scrolled by Amira. Resolves with the process exit code when the user quits.
 */
export async function runInteractive(opts: InteractiveOptions): Promise<number> {
  const env = opts.env ?? process.env
  const terminal = opts.terminal ?? new ProcessTerminal()
  return withClock(opts, () =>
    withFullscreenTerminal(terminal, env, () => runFullscreen(opts, terminal, env)),
  )
}
async function runFullscreen(
  opts: InteractiveOptions,
  terminal: Terminal,
  env: Record<string, string | undefined>,
): Promise<number> {
  // Wiring and collaborators: terminal setup and the UI's shared services.
  let { agent } = opts
  const presenters = opts.toolRenderers
  const settings = { ...(opts.settings ?? {}) }
  const imageSetting = settings.images ?? DEFAULT_TUI_IMAGES
  const { capabilities, leftoverInput } = await (opts.setup ?? setupTerminalInput)(terminal, env, {
    images: imageSetting !== "off",
    background: true,
  })
  const themes = new RuntimeThemes(opts, env, capabilities)
  let theme = themes.current.theme
  // Links are clickable (OSC 8) where the terminal is known to support them.
  const hyperlinks = supportsHyperlinks(env)
  // Images on a line of their own are drawn where the terminal can: at most 20
  // rows, and 40% of the screen. Full-screen overlays (the sub-agent viewer, forms) show their
  // alt text (D83, D84). What images are made of comes from image providers (the images
  // extension, D88): without one, they are their alt text.
  const imageSupport = chooseImageSupport(imageSetting, capabilities.graphics, env)
  const images = interactiveImages(
    opts.imageProviders,
    imageSupport,
    () => focus.conversation?.cwd ?? agent.cwd,
    () => terminal.rows,
  )
  // Nodes of replies extensions render, e.g. ```mermaid diagrams (D88).
  const renders = new ReplyRenderers(opts.markdownRenderers, themes.current.variant)
  const spinner = new Spinner()
  const activity = createTurnActivity()
  // Turn display state: provider tool rows and transient hint notes.
  const hint = createHintNote(() => view.requestRender())
  /** The main draft, set aside while a full-screen view claims the input (ViewControl.setInput). */
  let mainDraft: EditorPart[] | undefined
  /** What the claimed input's last send failed with, shown in its border until the next. */
  let claimError: { claim: ViewInput; text: string } | undefined
  const showNote = hint.show
  const keys = opts.keybindings ?? new Keybindings(defaultKeys(detectEnv(env)))
  /** What Enter does with a message while a turn runs; the queue key does the other. */
  const enterDoes = (): WhileWorking =>
    (settings.submitWhileWorking ?? DEFAULT_TUI_SUBMIT_WHILE_WORKING) === "queue" ? "queue" : "steer"
  const termStatus = createTerminalStatus(terminal, settings, env)
  const suggestion = createPromptInput({
    ui: opts.ui,
    keys,
    blocked: () =>
      suggestionAgentBlocked(agent, activity, quitting) ||
      !!focus.conversation ||
      overlays.suggestionBlocked ||
      !!opts.ui?.pending.length ||
      view.capturing ||
      composer.suggestionBlocked ||
      outbox.suggestionBlocked ||
      commandRunner.animationActive,
    onSubmit: (text, info) => submission.submit(text, info.parts, info.display),
    onFocus: (focused) => {
      shimmerClock.focus(focused)
      termStatus.setFocused(focused)
      agent.bus.emit("ui.focus", { focused }, { sessionId: "host" })
    },
  })
  const { editor } = suggestion
  const commands = opts.commands
  const mainHistory = opts.history ?? new PromptHistory()
  const files = conversationFiles(
    opts.files,
    () => focus.conversation?.cwd ?? agent.cwd,
    () => !!focus.conversation,
  )
  const composer = createComposer({
    editor,
    keys,
    history: focusHistory(mainHistory, () => focus),
    commands,
    files,
    commandsEnabled: () => !focus.conversation,
    claim: () => overlays.inputClaim,
    agent: () => focus.conversation ?? agent,
    env,
    terminal,
    clipboard: opts.clipboard,
    showNote,
    clearNote: hint.clear,
    requestRender: () => view.requestRender(),
    redraw,
    redrawTerminal: () => view.redraw(),
    changed: suggestion.changed,
    runPopup: (line) => {
      suggestion.clear()
      // A claimed input sends a picked command to its view as text, like any other line.
      if (overlays.inputClaim) return submission.submit(line)
      if (focus.guardCommand(line)) return
      if (line.startsWith("$")) submission.runSkill(line)
      else commandRunner.run(line)
    },
  })
  // Shift+Enter is no use where the terminal sends it as plain Enter.
  const reaches = (s: KeySpec) => {
    if (capabilities.shiftEnter) return true
    if (s.shift && s.name === "enter") return false
    if (s.ctrl && s.shift) return false
    if (s.ctrl && s.name === "tab") return false
    return true
  }
  let workspace: EventMap["workspace.changed"] | undefined
  const header: NonNullable<ViewHost["header"]> = (width, ctx) => [
    headerLine(
      focus.conversation
        ? { cwd: tildePath(focus.conversation.cwd, env), title: focus.conversation.name }
        : {
            cwd: tildePath(agent.cwd, env),
            ...(workspace?.cwd === agent.cwd
              ? { branch: workspace.branch ?? workspace.head, dirty: workspace.dirty }
              : {}),
            title: agent.session?.title,
            cost: opts.status.snapshot().find((i) => i.id === "cost")?.text,
            used: headerContextTokens(agent.contextTokens, agent),
            ...headerLimit(agent.model.contextWindow, agent.model),
          },
      width,
      ctx,
    ),
  ]
  const bottomArea = createBottomArea({
    agent: () => agent,
    activity: () => focus.activity ?? activity,
    conversationIndicator: (width) => focus.indicator(width),
    conversationBar: (width, ctx) => focus.renderBar(width, ctx),
    onConversationTab: (target) => focus.selectTab(target as Parameters<typeof focus.selectTab>[0]),
    onQueuedAction: (action) => {
      if (focus.conversation) {
        return action.kind === "remove"
          ? focus.removeQueued(action.index)
          : focus.popQueuedToEditor(action.index)
      }
      if (action.kind === "edit") return outbox.popQueuedToEditor(action.index)
      if (action.kind === "promote") return outbox.promoteQueuedToSteer(action.index)
      return outbox.removeQueued(action.index)
    },
    onCycleMode: () => {
      if (focus.conversation) return
      const mode = agent.permissions.cycleMode()
      agent.bus.emit("ui.render", {}, { sessionId: agent.sessionId })
      showNote(`Permission mode: ${mode} — ${MODE_SUMMARY[mode]}`)
    },
    onOpenModel: () => {
      if (focus.conversation || !commands) return
      void commandRunner.run("/model")
    },
    conversationFocused: () => !!focus.conversation,
    themePreview: () => themes.previewing,
    inputClaim: () => {
      const claim = overlays.inputClaim
      if (!claim) return undefined
      const hint = oneLine(claim.hint ?? "") || "this view"
      return {
        placeholder: oneLine(claim.placeholder),
        label: `${glyphs.goesTo} ${hint}`,
        error: claimError?.claim === claim ? claimError.text : undefined,
      }
    },
    activityVisible: (visible, ctx) => shimmerClock.visibility(visible, ctx),
    commandVisible: (visible) => overlays.syncAnimation(undefined, visible),
    view: () => view,
    columns: () => terminal.columns,
    noticeStrip: () => noticeStrip,
    dialogs: () => overlays.dialogs,
    dialogWait: () => overlays,
    dock: () => overlays.dock,
    renderDock: (width, ctx, available) => overlays.renderDock(width, ctx, available),
    focusHint: (theme, width) => overlays.focusHint(theme, width),
    steering: () => (focus.conversation ? [] : outbox.steering),
    queued: () => (focus.conversation ? focus.queued : outbox.queued),
    hintNote: hint.current,
    commandActivity: () => commandRunner,
    canRewind: () => rewind.canRewind(),
    status: opts.status,
    panels: opts.panels,
    panelLayout: () => settings.panelLayout ?? DEFAULT_TUI_PANEL_LAYOUT,
    panelStyle: () => settings.panelStyle ?? DEFAULT_TUI_PANEL_STYLE,
    editor,
    keys,
    reaches,
    enterDoes,
    spinner,
    search: composer.search,
    popups: composer.popups,
    filePicker: composer.filePicker,
    suggestion: suggestion.visible,
  })
  const overlays = new OverlayManager({
    ui: opts.ui,
    requests: opts.requests,
    views: opts.views,
    hyperlinks,
    keys,
    theme,
    presenters,
    images,
    previewTheme: () => renders.theme,
    env,
    reaches,
    view: () => view,
    toolDetail: () => detail,
    emitWaiting: (data) => {
      suggestion.changed()
      termStatus.setWaiting(data.pending, overlays.needsAttention)
      agent?.bus.emit("ui.waiting", data, { sessionId: "host" })
    },
    working: () => activity.working,
    interrupt: () => outbox.interrupt(),
    approvalCancellation: (request) => focus.approvalCancellation(request),
    conversationChrome: (width, ctx) => {
      const indicator = focus.indicator(width)
      return indicator ? [ctx.theme.accent(indicator)] : []
    },
    quitting: () => quitting,
    commandActivity: () => commandRunner,
    editorEmpty: () => editor.isEmpty,
    searchActive: () => composer.search.active,
    searchHint: bottomArea.searchHint,
    pointerHint: () => activePointerHint(hint.current()),
    inputFocused: (focused) => {
      if (!focused) composer.search.cancel()
      editor.focused = focused
      suggestion.changed()
    },
    renderInput: bottomArea.overlayInput,
    footerStatus: (width, ctx) => bottomArea.overlayStatus(width, ctx),
    inputListOpen: () =>
      composer.search.active || composer.popups.some((popup) => popup.visible) || composer.filePicker.visible,
    inputClaimChanged: (claim, previous) => {
      claimError = undefined
      // The main draft waits while a view owns the input, and the view's draft goes with it.
      if (claim && !previous) {
        composer.search.cancel()
        mainDraft = editor.getParts()
        swapEditorDraft(editor, [])
      } else if (!claim && previous) {
        composer.search.cancel()
        swapEditorDraft(editor, mainDraft ?? [])
        mainDraft = undefined
      } else return
      composer.cancelClipboard()
      composer.resetHistory()
      for (const popup of composer.popups) popup.update("")
      composer.filePicker.update("")
      suggestion.changed()
    },
    handleInputPointer: (event) => bottomArea.handleOverlayPointer(event, composer.handleCompletionKey),
  })
  // Turn display state: the detail level read by the transcript view.
  let detail: ToolDetailLevel = "summary"
  const host: ViewHost = {
    terminal,
    theme,
    glyphs: themes.current.markdownGlyphs,
    capabilities,
    settings,
    presenters,
    hyperlinks,
    ...(images ? { images } : {}),
    renders,
    keys,
    spinner,
    sessionId: () => agent.sessionId,
    detail: () => detail,
    bottom: (...args) => {
      const rows = bottomArea.layout(...args)
      overlays.syncAnimation(args[2] > 0)
      return rows
    },
    header,
    sidePanels: (width, ctx) => bottomArea.sidePanels(width, ctx),
    dockSidePanels: () => bottomArea.dockSidePanels(),
    scrollSidePanels: (delta) => bottomArea.scrollSidePanels(delta),
    overlay: new View((width, ctx) => overlays.render(width, ctx)),
    overlayCard: (width, ctx) => overlays.overlayCard(width, ctx),
    overlayCardSpec: (width, ctx) => overlays.overlayCardSpec(width, ctx),
    askDialogVisible: () => overlays.askDialogVisible,
    editorEmpty: () => editor.isEmpty,
    showNote,
    openSubagent: (sessionId: string) => {
      if (!opts.views?.get("subagent")) {
        view.commandOutput("info", "The live sub-agent view is unavailable.")
        view.requestRender()
        return
      }
      overlays.openView({ kind: "subagent", data: { sessionId } })
    },
  }
  const mainView = createFullscreenView(host)
  let view: TranscriptView = mainView
  const focus = createNativeFocus({
    // A switch saves the editor as the outgoing draft: the main one, not a view's.
    releaseInput: () => {
      if (mainDraft === undefined) return
      swapEditorDraft(editor, mainDraft)
      mainDraft = undefined
    },
    ui: opts.ui,
    editor,
    mainView,
    mainHistory,
    host,
    makeView: createFullscreenView,
    composer,
    overlays,
    keys,
    showNote,
    agent: () => agent,
    activity,
    interruptMain: (turnId) => outbox.interrupt(turnId),
    mainAttention: () => rewind.attention,
    onMainFocused: () => rewind.flush(),
    activate: (next) => {
      view = next
    },
    quitting: () => quitting,
  })
  const shimmerClock = createActivityShimmer(
    terminal,
    () => focus.activity ?? activity,
    themes,
    overlays,
    () => view.requestRender(),
  )
  const noticeStrip = createNoticeStrip({ theme, requestRender: () => view.requestRender() })
  const outbox = createOutbox({
    agent: () => agent,
    editor: focus.mainEditor,
    activity,
    spinner,
    view,
    takeEcho: (message) => commandRunner.takeEcho(message),
    echoedNote: (message) => commandRunner.echoedNote(message),
    noModelYet: (parts) => submission.noModelYet(parts),
    canRewind: () => rewind.canInterruptRewind(),
    openRewind: () => rewind.openInterruptRewind(),
    onInterrupt: () => {
      interrupted = true
    },
    changed: suggestion.refresh,
  })
  const rewind = createMainRewind({
    agent: () => agent,
    commands,
    dialogs: overlays.dialogs,
    keys,
    editor: focus.mainEditor,
    conversationFocused: () => !!focus.conversation,
    canOpen: () => !overlays.hasFullscreen && !overlays.dock,
    quitting: () => quitting,
    sentParts: outbox.sentParts,
    working: () => activity.working,
    compacting: () => activity.compacting,
    showNote,
    view,
    redraw,
    waitingChanged: (change) => overlays.waitingChanged(change),
  })
  const commandRunner = createCommandRunner({
    captureFrontend: focus.commandContext,
    commands,
    keys,
    reaches,
    commandEcho: (line) => mainView.commandEcho(line),
    onSend: (text, options, sequence) => outbox.commandSend(text, options, sequence),
    commandOutput: (level, text) => mainView.commandOutput(level, text),
    requestRender: () => view.requestRender(),
    animationChanged: suggestion.after(() => overlays.syncAnimation()),
    sessionId: () => agent.sessionId,
    quit: () => quit(),
    openView: focus.openView,
    openRewind: () => rewind.openRewind(),
    focusConversation: focus.focus,
    unfocusConversation: focus.unfocus,
    guardCommand: (line) => focus.guardCommand(line),
    isCompacting: () => activity.compacting,
    interrupt: () => outbox.interrupt(),
  })
  const submission = createSubmission({
    captureFrontend: focus.commandContext,
    agent: () => agent,
    editor,
    history: focus.history,
    focusedSubmit: (text, parts, display) => focus.submit(text, parts, display),
    viewInput: () => overlays.inputClaim,
    viewInputSent: () => {
      claimError = undefined
    },
    viewInputFailed: (claim, text, error) => {
      const message = error instanceof Error ? error.message : String(error)
      if (text !== undefined) view.notice("warning", `View input: ${message}`)
      if (overlays.inputClaim !== claim) return
      claimError = { claim, text: `${glyphs.error} ${oneLine(message)}` }
      if (text !== undefined && editor.isEmpty) editor.setText(text)
      view.requestOverlayRender()
    },
    commands,
    composer,
    commandRunner,
    outbox,
    view,
    composerView: () => view,
    enterDoes,
    notice: opts.notice,
    context: {
      frontend: "tui",
      quit: () => quit(),
      openRewind: () => rewind.openRewind(),
      openView: focus.openView,
      focusConversation: focus.focus,
      unfocusConversation: focus.unfocus,
    },
  })
  themes.connect((selection) => {
    if (!activity.working && !activity.compacting) {
      if (themes.previewing) spinner.start(() => view.requestRender())
      else spinner.stop()
    }
    theme = selection.theme
    editor.setPrompt(`${glyphs.user} `)
    renders.setTheme(selection.variant)
    overlays.setTheme(theme)
    focus.setTheme(theme, selection.markdownGlyphs)
  })
  // Lifecycle: the exit result resolved by shutdown.
  let resolveExit!: (code: number) => void
  const exited = new Promise<number>((r) => {
    resolveExit = r
  })
  // Turn display state: output and interruptions in the current turn.
  /** Whether the current turn showed anything besides the user's message. */
  let turnShowedOutput = false
  /** Reply text streamed since the last such row started. */
  let textSinceRow = true
  /** The user interrupted this turn: the failures of calls it cut short are not the tools'. */
  let interrupted = false
  const serverRows = createServerRows(mainView, {
    interrupted: () => interrupted,
    output: () => {
      turnShowedOutput = true
    },
    started: () => {
      textSinceRow = false
    },
  })
  const onEvent = suggestion.after((e: AnyEvent) => {
    if (focus.onUiEvent(e)) return mainView.requestRender()
    const view = mainView
    focus.refresh()
    if (view.subagentEvent(e)) view.requestRender()
    overlays.onEvent(e)
    // Sub-agents share the bus; only this session's turn events drive the transcript.
    if (e.sessionId !== agent.sessionId && !HOST_EVENTS.has(e.type)) return
    switch (e.type) {
      case "workspace.changed":
        workspace = e.data
        break
      case "session.title":
        break
      case "turn.start": {
        suggestion.clear()
        termStatus.setRunning(true)
        const prompt = e.data.prompt
        // A turn woken by notices carries every one that was waiting, and takes held ones along.
        noticeStrip.turnStarted(prompt)
        const shown = outbox.turnStarted(prompt, e.turnId)
        if (commandRunner.takeEcho(prompt)) commandRunner.echoedNote(prompt)
        else for (const m of shown) view.user(m)
        activity.turnStarted(() => {
          interrupted = false
          turnShowedOutput = false
        })
        spinner.start(() => view.requestRender())
        break
      }
      case "model.retry":
        activity.setRetry({ ...e.data, at: e.ts + e.data.delayMs })
        break
      case "message.start":
        activity.messageStarted()
        break
      case "message.delta":
        if (e.data.kind === "text") {
          const text = e.data.text
          activity.textDelta(text, () => {
            view.replyDelta(text)
            textSinceRow = true
          })
        } else if (e.data.kind === "thinking") {
          const text = e.data.text
          activity.thinkingDelta(text, () => view.reasoningDelta(text))
        } else if (e.data.kind === "serverTool") {
          const block = e.data.block
          activity.serverToolDelta(() => serverRows.show(block))
        } else {
          activity.toolCallDelta(e.data.argsDelta.length, e.data.name)
        }
        break
      case "message.end": {
        const { message } = e.data
        // Searches the provider left unfinished end with the reply; the sources it cited follow it.
        for (const b of message.content) if (b.type === "serverTool") serverRows.show(b, true)
        const sources = replyCitations(message.content)
        // Right after a search row the list starts a block of its own: no blank rows first.
        if (sources) view.replyDelta(textSinceRow ? sources : sources.trimStart())
        textSinceRow = true
        const calls = message.content.flatMap((b) => (b.type === "toolCall" ? [b] : []))
        if (view.replyEnd(calls)) turnShowedOutput = true
        activity.messageEnded(message.usage?.output)
        break
      }
      case "tool.execute.start":
        activity.toolStarted()
        view.toolStart(e.data.toolCallId, e.data.name, e.data.args, Date.now())
        // Draw now: the tool may block the event loop before a scheduled frame would run.
        view.render()
        return
      case "tool.execute.update":
        view.toolUpdate(e.data.toolCallId, e.data.partial)
        break
      case "tool.execute.end": {
        const { result, durationMs, rejected, approval } = e.data
        // Whether the user had interrupted is fixed when the call ends, not when it is shown.
        const end = {
          result,
          durationMs,
          interrupted,
          ...(rejected ? { rejected } : {}),
          ...(approval ? { approval } : {}),
        }
        if (view.toolEnd(e.data.toolCallId, end)) turnShowedOutput = true
        break
      }
      case "turn.end":
        termStatus.setRunning(false, e.data.reason === "aborted")
        serverRows.clear()
        if (view.turnEnd(activity.turnEnded(e.data.reason === "done"))) turnShowedOutput = true
        if (!themes.previewing) spinner.stop()
        outbox.clearSteering()
        activity.setRetry(undefined)
        if (e.data.reason === "error") turnFailureNotice(mainView, e.data)
        else if (e.data.reason === "aborted")
          view.notice("interrupted", interruptedText(agent.tree?.children.length ?? 0))
        else if (!turnShowedOutput) view.notice("info", "No reply")
        outbox.turnEnded()
        break
      case "notice.retry":
        noticeStrip.setRetry(e.ts + e.data.delayMs)
        break
      case "status.changed":
        // A failed model request tried again says so until the stream goes on (or the turn ends).
        activity.setRetrying(statusRetryLabel(e.data as Parameters<typeof statusRetryLabel>[0]))
        break
      case "compact.start":
        activity.startCompaction(e.data.native === true)
        spinner.start(() => view.requestRender())
        break
      case "compact.end":
        activity.endCompaction()
        if (!activity.working && !themes.previewing) spinner.stop()
        view.notice("success", compactionNotice(e.data.replaced, e.data))
        break
      case "compact.failed":
        activity.endCompaction()
        if (!activity.working && !themes.previewing) spinner.stop()
        if (e.data.empty) view.notice("info", "Nothing to compact yet.")
        else if (e.data.blocked) view.notice("info", `Compaction skipped: ${e.data.error}`)
        else view.notice("warning", `Compaction failed: ${e.data.error}`)
        break
      case "extension.error":
        // Settings warnings travel as extension.error from "settings" but are not extension failures.
        view.notice(
          "warning",
          // The glyph says it is a warning; the text says where from.
          e.data.source === "settings"
            ? `Settings: ${e.data.error}`
            : `Extension ${e.data.source}: ${e.data.error}`,
        )
        break
      case "extension.notice":
        displayOutput(view, e.data)
        break
      case "turn.steer": {
        // A notice (background sub-agents' results) is not the user's steering. It waits in the
        // bottom area until it joins the conversation (all waiting ones join together), also
        // through an interrupt, after which it goes with the next message.
        if (noticeStrip.steer(e.data.message, e.data.state)) {
          if (e.data.state === "injected") view.user(e.data.message)
          break
        }
        if (outbox.steer(e.data.message, e.data.state, !!e.turnId)) return redraw()
        break
      }
      case "ui.request":
        overlays.onUiRequest(e.data)
        break
      case "ui.resolved":
        overlays.onUiResolved(e.data)
        break
      case "command.output":
        displayOutput(view, e.data)
        break
    }
    shimmerClock.sync()
    rewind.flush()
    view.requestRender()
  })
  // Lifecycle: confirmation before quitting with background work still running.
  /** Until when a second Ctrl+C or Ctrl+D quits although sub-agents or background jobs run. */
  let quitArmedUntil = 0
  /**
   * Ctrl+C or Ctrl+D on an empty, idle input: quits, unless sub-agents or background jobs still
   * run; then the first press says so and a second one (while the note shows) quits.
   */
  function quitOrWarn(action: "cancel" | "exit") {
    const n = agent.tree?.children.length ?? 0
    const jobs = runningJobCount(opts.runningJobs)
    if ((!n && !jobs) || Date.now() < quitArmedUntil) return quit()
    quitArmedUntil = Date.now() + HINT_NOTE_MS
    const key = keys.label(action) ?? keyLabel({ name: "c", ctrl: true })
    showNote(quitWarning(n, jobs, key), key)
  }
  /** Follows the session a command switched to (/clear, /resume), from a boundary naming it. */
  function followAgent(next: Agent) {
    suggestion.clear()
    rewind.reset(next)
    focus.unfocus()
    termStatus.setRunning(false, true)
    composer.cancelClipboard()
    outbox.reset()
    overlays.sessionChanged()
    view.leaveSession()
    agent = next
    commandRunner.clearEchoes()
    noticeStrip.reset()
    showAgentSession(mainView, next, true)
    view.requestRender()
  }
  /** Sets how much of tool results is shown; returns the note that says so. */
  function setDetail(level: ToolDetailLevel): string {
    detail = level
    view.requestRender()
    return view.detailNote(level)
  }
  // Lifecycle: shutdown is idempotent and resolves the exit result.
  let quitting = false
  function quit(code = 0) {
    composer.abortClipboard()
    if (quitting) return
    quitting = true
    suggestion.dispose()
    focus.dispose()
    files.dispose()
    commandRunner.abortAll(new Error("quitting"))
    overlays.dispose()
    off()
    offSwitch?.()
    offCommand?.()
    offThemeCommand?.()
    offSettingsCommand?.()
    hint.dispose()
    outbox.dispose()
    composer.dispose()
    for (const d of overlays.dialogs.splice(0)) opts.ui?.cancel(d.request.requestId)
    overlays.waitingChanged("resolved")
    spinner.stop()
    shimmerClock.dispose()
    noticeStrip.dispose()
    reader.stop()
    try {
      view.stop()
    } finally {
      themes.dispose()
      unbindTerminal?.()
      unbindOpenView?.()
      termStatus.stop()
      resolveExit(code)
    }
  }
  const onInput = suggestion.after((e: InputEvent) => {
    // Focus reaches extensions even over the viewer.
    if (suggestion.handleFocus(e)) return
    overlays.reconcileResolvedRequests()
    if (focus.conversation && keys.is(e, "view.focus")) {
      focus.unfocus()
      return redraw()
    }
    if (e.type === "mouse") {
      const geometry = pointerGeometry(terminal, settings, overlays)
      if (routePointer(e, geometry, overlays, bottomArea, composer, showNote)) return redraw()
    }
    if (overlays.handleInput(e)) return shimmerClock.sync()
    if (e.type !== "mouse" && overlays.handleDockInput(e)) return redraw()
    if (
      !focus.conversation &&
      !overlays.hasFullscreen &&
      !overlays.dock &&
      !overlays.dialogs.length &&
      keys.is(e, "view.focus") &&
      focus.refocusLast()
    ) {
      return redraw()
    }
    // Fullscreen extension views keep pending dialogs behind their visible composer.
    const dialog = overlays.hasFullscreen ? undefined : overlays.dialogs[0]
    if (!dialog && e.type !== "mouse") composer.prepareInput(e)
    if (keys.is(e, "redraw")) {
      // Also over a dialog or the search: they are part of the screen.
      return view.redraw()
    }
    // Text dragging does not capture the keyboard. Visible dialogs own pointer activation;
    // history search leaves transcript selection available. Pane hit-testing excludes the bottom area.
    // The mouse is the transcript's; keys go to the view first while it holds the keyboard.
    // Keys it leaves (Ctrl+C, typing, a paste) go on through the chain below as usual.
    // Esc with text selected clears it before closing a list or the search, or interrupting.
    if (!dialog && view.takeFirst?.(e)) return redraw()
    const viewFirst = e.type === "mouse" || (!dialog && view.capturing)
    if (viewFirst && (view.handleInput(e) || e.type === "mouse")) return redraw()
    if (dialog) {
      // Ctrl+C closes the dialog like Esc (dialog.cancel).
      dialog.handleInput(e)
    } else if (composer.search.active) {
      // Discard hidden predictions before search can forward a key such as Tab.
      suggestion.clear()
      // Keys like the arrows end the search and then do what they do.
      if (composer.handleSearchKey(e) === "accepted-pass") return onInput(e)
    } else if (composer.handleCompletionKey(e) || suggestion.handleInput(e)) {
      // The popup or file picker took one of its keys (popup.*).
    } else if (!viewFirst && view.handleInput(e)) {
      // The view took one of its keys (scrolling, find, selecting, copying).
    } else if (
      keys.is(e, "history.prev") &&
      editor.isEmpty &&
      !overlays.inputClaim &&
      (focus.conversation ? focus.popQueuedToEditor() : outbox.popQueuedToEditor())
    ) {
      // Empty-editor Up recalls the latest queued message back into the input for editing.
    } else if (composer.handleInput(e)) {
      // Paste or prompt history handled the input.
    } else if (keys.is(e, "queue")) {
      // Alt+Enter or Ctrl+Q: the other of what Enter does while a turn runs.
      submission.submitDraft(otherWay(enterDoes()))
    } else if (keys.is(e, "submit.steer")) {
      submission.submitDraft("steer")
    } else if (keys.is(e, "submit.queue")) {
      submission.submitDraft("queue")
    } else if (keys.is(e, "cancel")) {
      composer.cancelClipboard()
      if (overlays.inputClaim) {
        // Never the main turn from a view's input: clear its draft, then give the view the keys.
        if (!editor.isEmpty) suggestion.clearDraft()
        else overlays.focusInputView()
      } else if (focus.conversation) {
        if (focus.busy) focus.interrupt()
        else if (focus.conversation && !editor.isEmpty) suggestion.clearDraft()
        else if (focus.conversation) showNote(`Press ${keys.label("view.focus") ?? "F6"} to return to main.`)
      } else if (commandRunner.cancel()) {
        // A slash command runs alongside the turn; cancellation leaves the input intact.
      } else if (activity.working) outbox.interrupt()
      else if (!editor.isEmpty) suggestion.clearDraft()
      else return quitOrWarn("cancel")
    } else if (keys.is(e, "exit") && !activity.working && editor.isEmpty) {
      if (focus.unfocus()) return redraw()
      return quitOrWarn("exit")
    } else if (keys.is(e, "copy.reply")) {
      // From the session's messages, so a new session (/clear) has none yet.
      copyLastReply(terminal, focus.historySnapshot() ?? agent.messages, showNote)
    } else if (keys.is(e, "tool-output")) {
      showNote(setDetail(toggleDetail(detail)))
    } else if (keys.is(e, "panels.toggle") && bottomArea.panelsShown) {
      bottomArea.togglePanels()
    } else if (keys.is(e, "panels.next-tab") && bottomArea.nextPanelTab()) {
      // Shows the next live panel of the tabbed dock.
    } else if (keys.is(e, "permissions.mode")) {
      // The user's choice for the whole session tree, sub-agents included; the border shows it.
      if (focus.conversation)
        return showNote(`Return to main with ${keys.label("view.focus") ?? "F6"} to change permission mode.`)
      const mode = agent.permissions.cycleMode()
      agent.bus.emit("ui.render", {}, { sessionId: agent.sessionId })
      showNote(`Permission mode: ${mode} — ${MODE_SUMMARY[mode]}`)
    } else if (keys.is(e, "help") && editor.isEmpty) {
      // Lists open only on text, so an empty input has none; a dialog took the key above.
      return overlays.openKeyReference()
    } else if (composer.editKey(e)) {
      // An editing key of the input (cut, paste back, undo, the external editor).
    } else if (keys.is(e, "interrupt")) {
      // A /compact runs without a turn; interrupt stops it too. Twice in a row: rewind.
      if (focus.conversation) {
        if (focus.busy) focus.interrupt()
        else if (editor.isEmpty) focus.unfocus()
      } else if (!commandRunner.cancel()) outbox.pressInterrupt()
    } else {
      composer.handleEditorInput(e)
    }
    redraw()
  })
  /**
   * Brings the popup up to the editor text, then asks for a frame. Candidates the host has at
   * once (command names, sync completers) show in the same frame as the key; async ones get
   * up to a frame to arrive (the popup redraws when they do), so a key paints once, not twice.
   * Completion runs here, on input, never while rendering.
   */
  function redraw() {
    rewind.flush()
    const pending = composer.syncCompletions()
    if (pending) setTimeout(() => view.requestRender(), FRAME_MS)
    else view.requestRender()
  }
  // Lifecycle: subscriptions and terminal startup, in registration order.
  const off = agent.bus.subscribe(onEvent)
  const offSwitch = commands?.onSwitch(followAgent)
  const offCommand = opts.registerCommand?.(detailCommand(() => detail, setDetail))
  const offThemeCommand = opts.registerCommand?.(
    themes.command({ overlays, keys, requestRender: () => view.requestRender() }),
  )
  const offSettingsCommand = opts.registerCommand?.(
    settingsCommand({
      settings,
      overlays,
      themes,
      termStatus,
      viewport: () => ({ columns: terminal.columns, rows: terminal.rows }),
      saveTheme: opts.saveTheme,
      saveTuiSettings: opts.saveTuiSettings,
      requestRender: () => view.requestRender(),
      redraw: () => view.redraw(),
    }),
  )
  let unbindTerminal: (() => void) | undefined
  let unbindOpenView: (() => void) | undefined
  const reader = new InputReader(terminal, onInput, suggestion.readerOptions)
  try {
    termStatus.start()
    unbindTerminal = opts.bindTerminal?.(termStatus)
    unbindOpenView = opts.bindOpenView?.((v) => !quitting && overlays.openView(v))
    suggestion.attachLocal(opts.agent)
    opts.onReady?.()
    reader.start()
    view.banner((theme, width) => interactiveBanner(theme, agent.model, tildePath(agent.cwd, env), width))
    startupDirections(view, keys, !!commands)
    if (agent.messages.length || displayHistory(agent).length) showAgentSession(mainView, agent, false)
    for (const e of opts.startupEvents ?? []) onEvent(e)
    // With no provider yet, a welcome card with the steps to a first message replaces the notice.
    const welcome = isNoModel(agent.model) && submission.noProviders()
    if (welcome) view.notice("info", welcomeCard())
    for (const notice of startupNotices(opts, welcome)) view.notice("warning", notice)
    // The first frame carries the banner, history and startup messages.
    view.start()
    if (opts.resumePicker) resumeAtStartup({ run: commandRunner.run, agent: () => agent, quit })
    else if (opts.initialPrompt?.trim()) submission.submit(opts.initialPrompt)
    if (leftoverInput) reader.feed(leftoverInput)
  } catch (error) {
    try {
      quit(1)
    } catch {}
    throw error
  }
  return exited
}
