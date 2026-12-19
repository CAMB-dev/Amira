import type { AnyEvent, TuiSettings } from "@amira/api"
import { DEFAULT_TUI_MODE } from "@amira/api"
import { type Agent, amiraPath, SessionStore } from "@amira/core"
import { listSessions } from "@amira/host"
import { contentGeometry, loadKeybindings, PromptHistory, runInteractive } from "@amira/tui"
import { ProcessTerminal } from "@amira/tui-kit"
import { consoleCodePage } from "@amira/tui-kit/console-code-page"
import { parseCliArgs, USAGE, UsageError } from "./args.ts"
import { resolveConfig } from "./config.ts"
import { createCommandHost } from "./control.ts"
import { runExtCommand } from "./ext-command.ts"
import { runPackageCommand } from "./package-command.ts"
import { runPrint } from "./print.ts"
import { runProviderAdminCommand } from "./provider-cli.ts"
import { runProviderCommand } from "./provider-command.ts"
import { chooseStore, exitNote, formatSessionList, pickSession } from "./resume.ts"
import { runRpc } from "./rpc.ts"
import { rpcSchema } from "./rpc-schema.ts"
import { selfCheck } from "./self-check.ts"
import { closeTrace } from "./session/trace-shutdown.ts"
import { createSession } from "./session.ts"
import { runSessionsCommand } from "./sessions-command.ts"
import { createSignalLifecycle } from "./signal-lifecycle.ts"
import { askProjectTrust, planPackages } from "./trust.ts"
import { createTuiUpdateCommand } from "./tui-update-command.ts"
import { printUpdateNotice, startBackgroundUpdate } from "./update-background.ts"
import { runUpdateCommand } from "./update-command.ts"
import { versionLine } from "./version.ts"

let stopUpdates = async () => {}
let signalLifecycle: ReturnType<typeof createSignalLifecycle> | undefined

async function exitProcess(code: number): Promise<void> {
  if (signalLifecycle) await signalLifecycle.exit(code)
  else {
    await stopUpdates()
    process.exit(code)
  }
}

async function main(argv: string[]): Promise<number> {
  try {
    return await run(argv)
  } catch (err) {
    if (!(err instanceof UsageError)) throw err
    process.stderr.write(`amira: ${err.message}\n\nRun amira --help for usage.\n`)
    return 2
  }
}

async function run(argv: string[]): Promise<number> {
  // Diagnostics never load user settings, extensions, credentials or session stores.
  if (argv.length === 1 && argv[0] === "--self-check") {
    const result = await selfCheck()
    process.stdout.write(`${JSON.stringify(result)}\n`)
    return result.ok ? 0 : 1
  }
  const io = {
    stdout: (s: string) => void process.stdout.write(s),
    stderr: (s: string) => void process.stderr.write(s),
  }
  if (argv[0] === "sessions") {
    process.stdout.write(runSessionsCommand(argv.slice(1)))
    return 0
  }
  if (argv[0] === "provider") {
    const managed = await runProviderAdminCommand(argv.slice(1), { io })
    return managed ?? runProviderCommand(argv.slice(1), io)
  }
  if (argv[0] === "ext") {
    return runExtCommand(argv.slice(1), io, {
      tty: !!process.stdout.isTTY,
      columns: () => process.stdout.columns,
      rows: () => process.stdout.rows,
      handleSigint: true,
    })
  }
  const fromUpdate = await runUpdateCommand(argv, io)
  if (fromUpdate !== undefined) return fromUpdate
  const fromPackage = await runPackageCommand(argv, io)
  if (fromPackage !== undefined) return fromPackage
  const args = parseCliArgs(argv)
  if (args.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  if (args.version) {
    process.stdout.write(`${versionLine}\n`)
    return 0
  }
  if (args.rpcSchema) {
    process.stdout.write(`${JSON.stringify(rpcSchema(), null, 2)}\n`)
    return 0
  }
  if (args.shell === "powershell" && process.platform !== "win32") {
    throw new UsageError("--shell powershell is only available on Windows")
  }
  const config = resolveConfig(args)
  let terminal: ProcessTerminal | undefined
  // Own terminating signals before background work or terminal setup can install exit fallbacks.
  if (!args.rpc) {
    signalLifecycle = createSignalLifecycle({
      stopUpdates: () => stopUpdates(),
      restoreTerminal: async () => {
        if (!terminal) return
        terminal.emergencyStop()
        await new Promise<void>((resolve) => process.stdout.write("", () => resolve()))
      },
    })
  }
  // Every session holds its loaded version. RPC has no checks or human notice surface.
  // Update networking is never awaited by startup or shutdown.
  const updates = await startBackgroundUpdate(config.settings, {
    checks: !args.rpc,
    onStop: (stop) => {
      stopUpdates = stop
    },
  })
  if (updates) stopUpdates = updates.stop
  if (updates?.notice && printUpdateNotice({ ...args, stderrTTY: !!process.stderr.isTTY })) {
    process.stderr.write(`amira: ${updates.notice}\n`)
  }
  // The interactive UI covers stderr, so there the warnings are shown as startup events.
  if (args.print) for (const w of config.warnings) process.stderr.write(`amira: warning: ${w}\n`)
  // Unset, the session picks the only provider's first model, or starts without one.
  const model = config.settings.model
  const interactive = !args.print && !args.rpc
  let choice: { store: SessionStore; resumed: boolean } | undefined
  /** amira -r without an id: the UI starts with its session picker. */
  let pickInUi = false
  const sessions = args.resume === "" ? listSessions(args.cwd) : undefined
  if (sessions) {
    if (!sessions.length) {
      process.stderr.write(`amira: no sessions in ${args.cwd}\n`)
      return 1
    }
    if (!interactive || !(process.stdin.isTTY && process.stdout.isTTY)) {
      process.stdout.write(`${formatSessionList(sessions)}\n`)
      return 0
    }
  }
  if (interactive && !(process.stdin.isTTY && process.stdout.isTTY)) {
    throw new UsageError("the interactive UI needs a terminal; use --print for pipes and scripts")
  }
  if (interactive && process.env.TERM === "dumb") {
    throw new UsageError('TERM=dumb cannot run the fullscreen UI; use amira -p "<prompt>" for plain output.')
  }
  if (sessions) {
    // The UI's own picker (/resume) chooses, filterable like in a running session; with a
    // prompt to send the terminal's numbered list does, before the UI starts.
    if (args.prompt) {
      const picked = await pickSession(sessions)
      if (!picked) return 0
      choice = { store: SessionStore.open(picked.file), resumed: true }
    } else pickInUi = true
  }
  // Problems with keybindings.json show with the settings warnings.
  const keybindings = interactive ? loadKeybindings(amiraPath("keybindings.json")) : undefined
  if (keybindings) config.warnings.push(...keybindings.warnings)

  // Where failures of event subscribers go: stderr in print mode, the UI in interactive mode.
  let agentRef: Agent | undefined
  const onSubscriberError = (err: unknown, ev: AnyEvent) => {
    const error = `handler for ${ev.type} failed: ${err instanceof Error ? err.message : String(err)}`
    if (interactive && agentRef && ev.type !== "extension.error") {
      agentRef.bus.emit("extension.error", { source: "event subscriber", error }, { sessionId: "host" })
    } else if (!interactive) {
      process.stderr.write(`amira: ${error}\n`)
    }
  }

  // The project's own packages load once the user trusts the project: asked here, once.
  const plan = await planPackages({
    cwd: args.cwd,
    settings: config.settings,
    noPackages: args.noPackages,
    ...(interactive && process.stdin.isTTY && process.stdout.isTTY ? { ask: askProjectTrust } : {}),
  })
  if (plan.warning) config.warnings.push(plan.warning)

  // The startup picker needs a UI host, not a new stored conversation. Only attach a
  // store after /resume has chosen one; cancelling must leave no session behind.
  if (!pickInUi) {
    choice ??= chooseStore({
      cwd: args.cwd,
      continue: args.continue,
      ...(args.resume ? { resume: args.resume } : {}),
    })
  }
  const store = choice?.store
  const resumed = choice?.resumed ?? false
  let applyThemeSettings: ((settings: TuiSettings | undefined) => void) | undefined
  const session = await createSession({
    ...(model ? { model } : {}),
    // Print mode cannot pick a model; the UI and rpc clients can (/model, model.set).
    requireModel: args.print,
    autoTitle: !args.print,
    cwd: args.cwd,
    extensions: args.extensions,
    packages: plan.packages,
    noBuiltins: args.noBuiltins,
    nonInteractive: args.print,
    frontend: args.print ? "print" : args.rpc ? "rpc" : "tui",
    ...(store ? { store } : {}),
    disabledTools: config.disabledTools,
    shell: config.shell,
    requestedDisabled: config.requestedDisabled,
    settings: config.settings,
    settingsLayers: config.settingsLayers,
    reloadSettings: () => {
      const reloaded = resolveConfig(args)
      return { settings: reloaded.settings, layers: reloaded.settingsLayers, warnings: reloaded.warnings }
    },
    onSettingsReload: (settings) => applyThemeSettings?.(settings.tui),
    permissions: config.permissions,
    providers: config.providers,
    apiKeys: config.apiKeys,
    ...(args.print ? {} : { warnings: config.warnings }),
    onSubscriberError,
  })
  const { agent, host, startupEvents, catalogRefresh, ai, modelNotice } = session
  host.commands.register(createTuiUpdateCommand({ settings: () => config.settings }), "builtin:cli")
  const notice = [updates?.notice, modelNotice].filter(Boolean).join(" ")
  agentRef = agent
  const stopConsoleTrace = consoleCodePage.onChange(({ kind, codePage }) => {
    const current = agentRef ?? agent
    session.traceRecorder?.diagnostic(
      current.sessionId,
      `Windows console ${kind} code page changed from 65001 to ${codePage}; reasserting UTF-8`,
    )
  })

  // Announce the session once the frontend listens, the host probes workspace facts in the background.
  const announce = (a: Agent, reason: "startup" | "resume" | "clear" | "fork") => {
    const s = a.session
    a.start(reason, s ? { sessionFile: s.file, resume: ["amira", "--resume", s.id] } : {})
  }
  // Slash commands own which agent is active: /clear and /resume (and rpc session.resume) switch it.
  const commands = createCommandHost({
    session,
    cwd: args.cwd,
    interactive,
    shell: config.shell,
    disabled: config.requestedDisabled.names,
    ...(config.settings.commandAliases ? { aliases: config.settings.commandAliases } : {}),
    announce: (next, reason) => {
      agentRef = next
      announce(next, reason)
    },
  })
  const onReady = () => {
    if (!pickInUi) announce(agent, resumed ? "resume" : "startup")
  }
  let forceExiting = false
  const forceExit = (code: number) => {
    if (forceExiting) return
    forceExiting = true
    const stoppedUpdates = stopUpdates().catch(() => {})
    const last = agentRef ?? agent
    // Give aborted tools a moment to finish after session.end, then drain their queued events.
    const disposing = last.dispose("exit").catch(() => {})
    void Promise.race([disposing, Bun.sleep(250)])
      .then(async () => {
        await commands.flushChoices()
        await closeTrace(last.bus, session.traceRecorder, 125)
      })
      .finally(async () => {
        await stoppedUpdates
        host.unloadAll()
        await exitProcess(code)
      })
  }
  try {
    if (args.rpc) {
      return await runRpc(
        {
          agent,
          ai,
          ui: host.ui,
          commands,
          ...(session.ultra ? { ultraState: () => session.ultra!.state() } : {}),
        },
        { pending: startupEvents, onReady, forceExit },
      )
    }
    if (!interactive) {
      const print = () =>
        runPrint(agent, args.prompt ?? "", args.json, {
          pending: startupEvents,
          onReady,
          forceExit: () => forceExit(130),
          ui: host.ui,
          commands,
          markdownRenderers: host.markdown,
          backgroundJobs: host.backgroundJobs,
          ...(config.settings.backgroundJobs?.printWaitMs !== undefined
            ? { backgroundJobTimeoutMs: config.settings.backgroundJobs.printWaitMs }
            : {}),
          ...(args.jsonOut ? { jsonOut: args.jsonOut } : {}),
          ...(args.jsonCoalesce ? { jsonCoalesce: true } : {}),
        })
      return await (signalLifecycle ? signalLifecycle.delegateSigint(print) : print())
    }
    terminal = new ProcessTerminal()
    const running = () => session.tree.children.length
    const code = await runInteractive({
      terminal,
      bindTerminal: (terminal) => host.bindTerminal(terminal),
      bindOpenView: (openView) => host.bindOpenView(openView),
      agent,
      status: host.status,
      ultraSubagents: () => session.ultra.state(),
      panels: host.panels,
      ui: host.ui,
      commands,
      registerCommand: (c) => host.commands.register(c, "builtin:tui"),
      themes: host.themes,
      subscribeThemeSettings: (listener) => {
        applyThemeSettings = listener
        return () => {
          applyThemeSettings = undefined
        }
      },
      saveTheme: (name, variant, ...shimmer) => commands.rememberTheme(name, variant, ...shimmer),
      saveTuiSettings: (patch) => {
        commands.rememberTuiSettings(patch)
        const next: TuiSettings = { ...config.settings.tui }
        for (const [key, value] of Object.entries(patch)) {
          if (value === undefined) delete next[key as keyof TuiSettings]
          else Object.assign(next, { [key]: value })
        }
        config.settings.tui = next
      },
      toolRenderers: host.renderers,
      views: host.views,
      imageProviders: host.images,
      markdownRenderers: host.markdown,
      startupEvents,
      onReady,
      ...(notice ? { notice } : {}),
      history: PromptHistory.forProject(args.cwd),
      ...(args.prompt ? { initialPrompt: args.prompt } : {}),
      ...(pickInUi ? { resumePicker: true } : {}),
      ...(keybindings ? { keybindings: keybindings.keys } : {}),
      ...(config.settings.tui ? { settings: config.settings.tui } : {}),
      // Preserve legacy inline requests so the fullscreen UI can show its removal notice.
      mode: args.mode ?? config.settings.tui?.mode ?? DEFAULT_TUI_MODE,
      runningJobs: () => host.backgroundJobs.running().length,
    })
    const columns = process.stdout.columns || 80
    process.stdout.write(
      exitNote(agentRef ?? agent, running(), args.cwd, host.backgroundJobs.running().length, {
        columns,
        margin: contentGeometry(columns, 0, config.settings.tui ?? {}).left,
      }),
    )
    return code
  } finally {
    await commands.flushChoices()
    const last = agentRef ?? agent
    const disposing = last.dispose("exit")
    // Extensions' exit handlers (e.g. a hook for the session's end) get the same few seconds,
    // less a moment for what they started to be killed once they are told to stop.
    const exiting = host.runExitHandlers(3500, 1000)
    // Give the agent tree and a catalog download a moment to stop cleanly or reach the cache.
    try {
      await Promise.race([Promise.all([disposing, catalogRefresh, exiting]), Bun.sleep(5000)])
    } finally {
      stopConsoleTrace()
      await closeTrace(last.bus, session.traceRecorder)
    }
  }
}

main(process.argv.slice(2)).then(exitProcess, async (err) => {
  await stopUpdates()
  process.stderr.write(`amira: ${err instanceof Error ? err.message : String(err)}\n`)
  await exitProcess(1)
})
