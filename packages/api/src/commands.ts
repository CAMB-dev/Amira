import type {
  AssistantMessage,
  ContextWindowSource,
  JSONSchema,
  Message,
  MessageDisplay,
  ModelRef,
  ReasoningEffort,
  Usage,
} from "@amira/ai"
import type { ConversationUsageSnapshot, OwnedConversation } from "./conversations.ts"
import type { CompactionUsage } from "./events.ts"
import type { ExtensionAdmin } from "./extensions-admin.ts"
import type { FileRewindPlan, RewindOptions } from "./file-rewind.ts"
import type { ProviderAdmin } from "./providers.ts"
import type { CommandRule, PermissionMode, ShellMode } from "./settings.ts"
import type { SkillInfo } from "./skills.ts"
import type { SpawnGroup, SpawnGroupInfo, SpawnGroupOptions, SubagentStatus } from "./subagents.ts"
import type { TasksHubOptions, TasksSource } from "./tasks.ts"
import { AGENT_STATUS_BADGES, type AgentStatusState, type ThemeGlyphs } from "./themes.ts"
import type { PendingNotice, SessionData, ToolExposure, ToolTraits } from "./tools.ts"
import type { TraceRecord } from "./trace.ts"
import type { UiApi } from "./ui.ts"
import type { UiState } from "./views-ui.ts"

/** A suggestion for a command's argument text. */
export interface CommandCandidate {
  /** Replaces the whole argument text when chosen. */
  value: string
  description?: string
  /** Shown in lists in place of `value`, e.g. a command name with its aliases. */
  label?: string
}

/** A slash command (D55). Built-in commands are registered the same way (D27). */
export interface CommandDefinition {
  /** Typed after the slash: letters, digits and `- _ : .`, starting with a letter or digit. */
  name: string
  /**
   * Other names that run this command, e.g. ["exit", "q"] for "quit". Same characters as
   * `name`; "?" is allowed too. A command's name always wins over another command's alias;
   * when two commands claim an alias, the one registered last has it (with a warning).
   * Aliases stay with the name, so an `override` of "quit" still answers to /exit and /q.
   */
  aliases?: string[]
  description: string
  args?: {
    /** Shown after the name in lists, e.g. "[provider/model]". */
    hint?: string
    /**
     * Candidates for the argument text typed so far. Frontends rank them against `prefix`
     * (prefix matches first, then fuzzy ones), so returning every candidate is fine.
     */
    complete?(prefix: string, ctx: CommandCompleteContext): CommandCandidate[] | Promise<CommandCandidate[]>
  }
  /**
   * Whether the frontend writes the typed line into the transcript (default true).
   * False hides only that echo: ctx.print, notices and views still show as usual,
   * and prompt history (↑) still records the line.
   */
  echo?: boolean
  /** Must be true to replace a command of the same name registered earlier. */
  override?: boolean
  /**
   * Runs when typed but stays out of completion lists, the /help list and `commands()` (unless
   * asked for), e.g. an old name kept working after its command moved. Default false.
   */
  hidden?: boolean
  /** `args` is the text after the name, trimmed. Throwing reports the message to the user. */
  run(args: string, ctx: CommandContext): void | Promise<void>
}

/**
 * Claims some of the lines the user sends before they reach the model, e.g. `@name text`
 * for a message to a swarm member while a swarm runs. Frontends ask the handlers (the one
 * registered last first) about each line that is not a slash command or a skill; the first
 * that claims it runs it, and the model never sees the line.
 */
export interface InputHandler {
  /** Names it in errors, e.g. "swarm". */
  name: string
  /**
   * Whether the line is for this handler. Asked about every line the user sends, so it must
   * answer at once; claim only what is clearly yours (a throw counts as no).
   */
  claims(text: string): boolean
  /** Handles a line it claimed, as a command runs. Throwing reports the message to the user. */
  run(text: string, ctx: CommandContext): void | Promise<void>
}

/** A registered command, as frontends list it. */
export interface CommandInfo {
  name: string
  /** The aliases that run it; ones another command's name shadows are left out. */
  aliases: string[]
  description: string
  hint?: string
  /** The extension that registered it. */
  source: string
  /** Left out of completion and lists; only `commands({ hidden: true })` returns it. */
  hidden?: boolean
}

/** A command alias from settings: typing `/<name> more` runs `/<expansion> more`. */
export interface CommandAlias {
  name: string
  /** The command line it stands for, without the slash, e.g. "model deepseek/deepseek-flash". */
  expansion: string
}

export type CommandFrontend = "tui" | "rpc" | "print"

export type CommandOutputLevel = "info" | "warning" | "error"

/** Display-only transcript content; never added to the model's conversation. */
export interface PrintOptions {
  /** Folded at summary detail, expanded at full detail (Ctrl+O). */
  details?: string
  /** Render details as Markdown rather than plain text. Default false. */
  markdown?: boolean
  /** Save a display entry so it is rendered again on resume. Default false. */
  persist?: boolean
}

export interface CommandCompleteContext {
  readonly cwd: string
  readonly session: SessionControl
}

/** A key of the frontend and what it does, as /help lists it: "Ctrl+R", "Search the prompt history". */
export interface KeyHelp {
  keys: string
  description: string
}

export interface CommandContext extends CommandCompleteContext {
  /** Where the command was typed. */
  readonly frontend: CommandFrontend
  readonly signal: AbortSignal
  /** Dialogs (select, confirm, input); print mode cancels them. */
  readonly ui: UiApi
  /**
   * Shows display-only text in the transcript, on stdout in print mode, or as command.output over RPC.
   * Retained printers stay bound to the command's originating session.
   */
  print(text: string, level?: CommandOutputLevel, options?: PrintOptions): void
  /** Every registered command, by name; hidden ones only with `{ hidden: true }`. */
  commands(options?: { hidden?: boolean }): CommandInfo[]
  /** Every registered skill (run as `$<name>`), by name. */
  skills(): SkillInfo[]
  /** The user's command aliases from settings (`commandAliases`) that are in effect, by name. */
  aliases(): CommandAlias[]
  /** Leaves the interactive UI; frontends with nothing to leave ignore it. */
  quit(): void
  /**
   * The frontend's most useful keys, as its keybindings have them now, for /help; unset where
   * the frontend has no keys of its own.
   */
  readonly keys?: () => readonly KeyHelp[]
  /** Current host decorations for dialog labels; absent on non-themed frontends. */
  readonly glyphs?: () => Readonly<Pick<ThemeGlyphs, "separator" | "more">>
  /**
   * Shows a view fullscreen (default) or docked above the input, on frontends that have them
   * (the TUI does); unset elsewhere. A dock leaves the conversation and input usable.
   * Returns once the view is shown (the user leaves it when done): true, or false when it
   * cannot be shown now, e.g. while a form holds the screen. Throws for a view kind no
   * extension registered (see ExtensionAPI.registerView).
   */
  readonly openView?: (view: FrontendView) => boolean
  /**
   * Opens the frontend's rewind picker, the one double Esc opens (the TUI has it); unset
   * elsewhere. Returns once it is shown: true, or false when it cannot be shown now, e.g. during
   * a turn or while it is already open.
   */
  readonly openRewind?: () => boolean
  /**
   * Opens the frontend's extension manager (the TUI has one: browse, install, update, enable,
   * disable and remove packages through `session.extensionAdmin`); unset elsewhere. Resolves
   * false when it cannot open now, e.g. while another dialog holds the screen; otherwise true
   * once the user has closed it and the work it started has finished. Aborting the command's
   * signal closes it and cancels that work.
   */
  readonly openExtensionManager?: () => Promise<boolean>
  /**
   * Opens the frontend's tasks hub over `source` (the TUI has one: tabs, a list, a details pane
   * and keys to open, print, stop and review); unset elsewhere. Resolves false when it cannot
   * open now, e.g. while another dialog holds the screen; otherwise true once the user has
   * closed it. Aborting the command's signal closes it. See TasksSource.
   */
  readonly openTasks?: (source: TasksSource, options?: TasksHubOptions) => Promise<boolean>
  /**
   * Shows an owned conversation in the native transcript and composer; unset on frontends
   * without this capability. Returns true when focused, false when it cannot be shown now
   * or the handle has been released. Does not switch, stop or release the main session.
   */
  focusConversation?(conversation: OwnedConversation): boolean
  /**
   * Returns to the main transcript and composer without stopping or releasing owned work.
   * Unset on unsupported frontends; returns false when the frontend cannot return now.
   */
  unfocusConversation?(): boolean
}

/**
 * A fullscreen or docked view an extension registered, over its data (see ViewDefinition).
 */
export type FrontendView = SubagentView | ExtensionView

export interface SubagentView {
  /** Legacy request shape; frontends normalize it to an extension view with { sessionId } data. */
  kind: "subagent"
  sessionId: string
  state?: Partial<UiState>
  /** Where to show it; defaults to fullscreen. A dock leaves the input focused. */
  placement?: "fullscreen" | "dock"
  /** Dock height in rows, including chrome. Defaults to 40% of the screen, at least 5, space permitting. */
  maxHeight?: number
}

export interface ExtensionView {
  /** A kind registered with ExtensionAPI.registerView. */
  kind: string
  /** What the view shows; it is read again at each redraw, so changes to it show up. */
  data?: unknown
  /** Initial declarative state, applied before onOpen and the first UI build. */
  state?: Partial<UiState>
  /** Where to show it; defaults to fullscreen. A dock leaves the input focused. */
  placement?: "fullscreen" | "dock"
  /** Dock height in rows, including chrome. Defaults to 40% of the screen, at least 5, space permitting. */
  maxHeight?: number
}

/** Whether `view` uses the legacy sub-agent request shape. */
export function isSubagentView(view: FrontendView): view is SubagentView {
  return view.kind === "subagent" && typeof (view as Partial<SubagentView>).sessionId === "string"
}

/**
 * Where a sub-agent is: waiting for a slot, working, paused, idle between turns (persistent
 * ones only), or how it ended.
 */
export type SubagentState = "queued" | "running" | "idle" | "paused" | SubagentStatus

/** Lifecycle information consumed by the shared display-state mapper. */
export type AgentStatusSource =
  | SubagentState
  | AgentStatusState
  | { status: SubagentState | AgentStatusState; note?: string; paused?: boolean }
  | {
      end?: { status: SubagentStatus; note?: string }
      startedAt?: number
      queued?: boolean
      idle?: boolean
      paused?: boolean
    }

/** Terminal results always map to terminal display outcomes. */
export function agentStatusState(source: {
  status: SubagentStatus
  note?: string
}): "done" | "failed" | "stopped"
export function agentStatusState(source: AgentStatusSource): AgentStatusState
/**
 * One display interpretation for info, results and transcript nodes. An early-end note
 * (even an empty one) means stopped, without changing a clean stop's lifecycle result.
 * User pauses hold admission slots but are never presented as working.
 */
export function agentStatusState(source: AgentStatusSource): AgentStatusState {
  const info: { status: SubagentState | AgentStatusState; note?: string; paused?: boolean } =
    typeof source === "string"
      ? { status: source }
      : "status" in source
        ? source
        : (source.end ?? {
            status: source.paused
              ? "paused"
              : source.idle
                ? "idle"
                : source.queued || source.startedAt === undefined
                  ? "queued"
                  : "working",
          })
  if (info.status === "done" && info.note !== undefined) return "stopped"
  if (info.status === "running" || info.status === "working")
    return "paused" in info && info.paused ? "paused" : "working"
  return info.status === "error" ? "failed" : info.status === "aborted" ? "stopped" : info.status
}

/** A sub-agent's state as every screen words it, with the same early-end and pause rules. */
export function subagentStateText(source: AgentStatusSource): string {
  return AGENT_STATUS_BADGES[agentStatusState(source)].label
}

/** A sub-agent of the session, running or finished, as commands list it. */
export interface SubagentInfo {
  id: string
  parentSessionId: string
  /** 1 for the session's own sub-agents, 2 for theirs. */
  depth: number
  /** "agent" when it was started without a role. */
  role: string
  /** A few words naming its task; the task's first words when it was given none. */
  title: string
  /** The parent's tool call that started it, when known. */
  toolCallId?: string
  /** The prompt it was given. */
  task: string
  status: SubagentState
  model?: ModelRef
  /** When it started working, in ms since the epoch; unset while queued. */
  startedAt?: number
  /** How long it ran, once it ended. */
  durationMs?: number
  /** Tokens and cost of its own replies so far, its sub-agents excluded. */
  usage: Usage
  error?: string
  /** Why it ended early without failing (stopped, turn limit). */
  note?: string
  /** A long-lived child (SpawnOptions.persistent). */
  persistent?: boolean
  /** Turns started so far, for persistent children. */
  turns?: number
  /** The spawn group it counts against. */
  groupId?: string
}

export interface SessionInfo {
  id: string
  title?: string
  cwd: string
  model: ModelRef
  /** Whether the current model supports thinking. */
  supportsThinking?: boolean
  /** The effective effort choice, retained even when the current model does not think. */
  thinkingLevel?: ReasoningEffort
  /** The reasoning effort sent to the current model; absent when unset or the model does not think. */
  thinking?: ReasoningEffort
  /** Requested preference, availability on this model/provider, and the last response's reported speed. */
  fastMode?: {
    requested: boolean
    applied: boolean
    used?: string
    pricingUnknown?: boolean
    unavailableReason?: string
  }
  contextWindow: number
  /** Where `contextWindow` came from; "default" means it is a guess. Unset without a model. */
  contextWindowSource?: ContextWindowSource
  /** Tokens the context held at the last reply; unknown before one and right after a compaction. */
  contextTokens?: number
  /** Where the session is stored, once written; its host trace is `${file}.trace.jsonl`. */
  file?: string
  /** A turn is running. */
  busy: boolean
  /** Which shell tools the model gets (D68). */
  shell: ShellMode
  /** The permission mode and how many command rules apply; unset where the host has no policy. */
  permissions?: { mode: PermissionMode; rules: number }
}

/** The effective permission settings, for /permissions to list with where each comes from. */
export interface PermissionsReport {
  mode: PermissionMode
  /** Where the mode came from: "default", a settings file or --permission-mode; "this session" after Shift+Tab. */
  modeSource: string
  rules: (CommandRule & { scope: "user" | "project"; file: string })[]
  /** Settings the policy left out (a project loosening, an untrusted project's allow rules). */
  warnings: string[]
}

export interface StoredSessionInfo {
  id: string
  title?: string
  searchText?: string
  /** Last write, in ms since the epoch. */
  updatedAt: number
  firstUserText: string
  messageCount: number
}

/** A stored session read without switching to it (SessionControl.readSession). */
export interface StoredSession {
  id: string
  cwd: string
  /** When it was created, in ms since the epoch. */
  createdAt: number
  /** Last write, in ms since the epoch. */
  updatedAt: number
  /**
   * Every message on its current branch, oldest first, including ones a compaction has since
   * replaced in what the model sees: the conversation as it happened, not the context.
   */
  messages: readonly Message[]
  /** Its sub-agents and theirs, each followed by its own (as SessionControl.subagents). */
  subagents: SubagentInfo[]
  /**
   * A sub-agent's conversation as it happened (compacted parts included, as `messages`);
   * undefined for an id not in `subagents`.
   */
  subagentMessages(id: string): readonly Message[] | undefined
}

export interface ToolInfo {
  name: string
  description: string
  source: string
  exposure: ToolExposure
  traits?: ToolTraits
  /** False when hidden from the model, by settings, --shell or this session. */
  enabled: boolean
}

export interface ProviderInfo {
  id: string
  dialect: string
  baseUrl: string
  apiKeyEnv?: string
  /** A key is available (or the provider needs none). */
  hasKey: boolean
}

/** What the next model call would send, after the system.build and context.build interceptors. */
export interface ContextPreview {
  systemPrompt: string
  tools: { name: string; description: string; parameters: JSONSchema }[]
  messages: Message[]
}

export interface SendOptions {
  /** Stored with the message and shown by frontends in its place; never sent to the model. */
  display?: MessageDisplay
}

/**
 * The session a command acts on, provided by the host. Methods that cannot run while a turn
 * is running (switching models or sessions, compacting) throw an Error saying so.
 */
export interface SessionControl {
  info(): SessionInfo
  /**
   * Completed host trace records for this session (the default) or a descendant listed by
   * `subagents()`. Returns [] for an unknown id or absent trace. This is a snapshot: events
   * still queued on the bus and unfinished intervals are not included. Malformed lines and
   * unsupported trace versions are skipped; a resumed session can contain multiple headers.
   */
  trace(sessionId?: string): Promise<TraceRecord[]>
  /** The conversation the model sees. */
  messages(): readonly Message[]
  /**
   * Deeply frozen, context-projected snapshot valid for side calls even mid-turn
   * (unanswered tool calls stripped; safe for btw/pair live-fork).
   */
  forkMessages?(): readonly Message[]
  /** Frozen cumulative usage snapshot across this session and its descendants. */
  usage?(): ConversationUsageSnapshot
  /** Whether this text is in the context the model sees now: not compacted or aged away. */
  contextHas?(text: string): boolean
  /** Every model reply of this session, including ones a compaction has since replaced. */
  replies(): readonly AssistantMessage[]
  /**
   * What this session's compactions cost, one entry each (server-side ones and summaries the
   * model wrote), earlier runs of a resumed session included. Not among `replies`.
   */
  compactions?(): readonly CompactionUsage[]
  sideRequests?(): readonly CompactionUsage[]
  /**
   * This session's sub-agents and theirs, each followed by its own: the ones running or
   * queued now and the finished ones, also from earlier runs of a resumed session.
   */
  subagents(): SubagentInfo[]
  /** A sub-agent's conversation so far (a snapshot while it runs); undefined for an unknown id. */
  subagentMessages(id: string): readonly Message[] | undefined
  /**
   * Stops a live sub-agent of this session, including paused ones (its own sub-agents end with it); its
   * result says it was stopped by the user. False when it is unknown or already ended.
   */
  stopSubagent(id: string): boolean
  /** Sends a user message before the next model call; wakes an idle persistent child. False if ended or unknown. */
  messageSubagent(id: string, text: string): boolean
  /** Holds a running child before the next model call without aborting current work; it keeps its admission slot. */
  pauseSubagent(id: string): boolean
  /** Releases a paused child. False if not paused; pause also returns false for queued/idle or ended children. */
  resumeSubagent(id: string): boolean
  /**
   * Creates a spawn group whose sub-agents are children of this session, e.g. for a command
   * that runs a workflow. Unset where the host has no agent tree.
   */
  readonly createGroup?: (opts: SpawnGroupOptions) => SpawnGroup
  /** The agent tree's spawn groups, active and ended, oldest first; unset without a tree. */
  readonly groups?: () => SpawnGroupInfo[]
  /**
   * Announces a message the session gets later, as ToolSession.expectNotice does: e.g. the
   * result of work a command started in the background. Unset where the host cannot wake the
   * session.
   */
  readonly expectNotice?: () => PendingNotice
  /**
   * Records extensions keep in the session (see SessionData), e.g. to show what the tools of
   * a resumed session recorded. Follows the session commands switch to. Unset where the host
   * has none.
   */
  readonly data?: SessionData
  /** "provider/model" refs to offer, from providers that have a key. */
  models(): string[]
  /** Switches the model for later turns; throws for an unknown one. */
  setModel(ref: string): void
  /**
   * Overrides reasoning effort until Amira exits, ahead of the flag and settings; writes no
   * settings, and carries over to the conversation /clear, /resume, a rewind or a fork switches to.
   * undefined sends no effort (the server default), even when a flag or setting specifies one.
   * Retained on non-thinking models for a later thinking model. Throws while the session is busy.
   */
  setThinking(level: ReasoningEffort | undefined): void
  /** Prefer fast mode on supported models for subsequent requests, including during a turn. */
  setFastMode(enabled: boolean): void
  /** Starts over with an empty conversation in a new session. */
  newSession(options?: { signal?: AbortSignal }): Promise<void>
  /** Stored sessions of this directory, most recent first. */
  sessions(): StoredSessionInfo[]
  /**
   * Reads a stored session of this directory without switching to it, e.g. to export it; the
   * current one is read from memory, so it is up to date even before its file is. Undefined for an unknown id. Unset where the host keeps
   * no session files.
   */
  readonly readSession?: (sessionId: string) => StoredSession | undefined
  /** Switches to a stored session of this directory. */
  resume(sessionId: string, options?: { signal?: AbortSignal }): Promise<void>
  readonly rename?: (title: string, options?: RenameOptions) => void
  readonly deleteSession?: (sessionId: string) => Promise<void>
  readonly fork?: (index?: number, options?: { signal?: AbortSignal }) => Promise<void>
  /**
   * Cuts the conversation back to just before `messages()[index]`, which must be a user
   * message: it and everything after it are gone from later turns, e.g. to go back to before a
   * turn that went wrong. The session stays the same (also when going back to before its first
   * message); the cut-off part stays in its file on a branch of its own.
   * Frontends show the shortened conversation as they show a resumed one. Throws while a turn
   * runs, for an index that is not a user message, and for a message a compaction has since
   * summarized. Unset where the host keeps no session file.
   * Captured file-tool changes are restored by default; any conflict leaves the conversation
   * unchanged. Disabled, unavailable or pruned file history rejects instead of rewinding only
   * the conversation. Pass restoreFiles: false for conversation only. An extension owner replaces
   * core file restoration. An interrupted restore must finish before changing modes.
   */
  readonly rewind?: (index: number, options?: RewindOptions) => Promise<void>
  /** Read-only preview; rewind rechecks it before touching files. */
  readonly planRewind?: (index: number) => FileRewindPlan
  /** Explicitly discards this session's captured file history, freeing its quota. */
  readonly pruneFileHistory?: () => { files: number; bytes: number }
  /** This session's saved tool outputs (artifacts) and /prune; unset where the host keeps none. */
  readonly artifacts?: ArtifactControl
  /** Summarizes older history now; `instructions` steer the summary. Resolves false when nothing was compacted. */
  compact(instructions?: string): Promise<boolean>
  /**
   * Sends a user message, or steers the running turn; resolves when the turn it joined ends.
   * `display` is what frontends show instead of `text` (the model still gets all of `text`),
   * e.g. the command as typed when a command sends a long prompt.
   */
  send(text: string, opts?: SendOptions): Promise<void>
  tools(): ToolInfo[]
  /** Enables or disables a tool for the rest of this session; throws for an unknown tool. */
  setToolEnabled(name: string, enabled: boolean): void
  setShell(mode: ShellMode): void
  /** The permission mode, rules and where they come from; unset where the host has no policy. */
  readonly permissions?: () => PermissionsReport
  /** The configured providers; Amira has none built in. */
  providers(): ProviderInfo[]
  /** Adding, editing and removing providers and their keys; unset where the host cannot. */
  readonly providerAdmin?: ProviderAdmin
  /** Installed extension packages and the official index; unset where the host cannot manage them. */
  readonly extensionAdmin?: ExtensionAdmin
  preview(): Promise<ContextPreview>
  /**
   * Unloads every extension and loads them again, with the packages as installed now. Says
   * what changed where the host can tell.
   */
  reloadExtensions(): Promise<ReloadReport | undefined>
}

export interface RenameOptions {
  source?: "manual" | "auto"
  sessionId?: string
}

/**
 * A session's artifacts: large tool outputs saved whole. "active" ones are mentioned by the
 * context the model sees, "inactive" ones only by history it no longer sees (compacted, rewound
 * away, a sub-agent's), "unused" ones by nothing.
 */
export interface ArtifactControl {
  usage(): {
    active: number
    inactive: number
    unused: number
    pruned: number
    bytes: number
    quotaBytes: number
    dir: string
    /** The same counts grouped by the owning session, including sub-agents. */
    groups?: ArtifactGroupUsage[]
  }
  /** Deletes the artifacts of a scope (and the narrower ones); resolves what was freed. */
  prune(scope: "unused" | "inactive" | "all"): Promise<{ removed: number; bytes: number }>
}

export interface ArtifactGroupUsage {
  id: string
  label: string
  active: number
  inactive: number
  unused: number
  pruned: number
  bytes: number
  quotaBytes: number
  dir: string
  /** A live sub-agent may still read from this store. */
  protected?: boolean
}

/** What /reload changed: extensions (by source) that came or went, and ones that failed. */
export interface ReloadReport {
  loaded: string[]
  unloaded: string[]
  failed: string[]
  /** Extensions loaded now. */
  extensions: number
  skillsAdded: number
  skillsRemoved: number
}
