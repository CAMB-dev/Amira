import type {
  AssistantMessage,
  CompactionLayout,
  Message,
  ModelErrorInfo,
  ModelErrorKind,
  ModelRef,
  ReasoningEffort,
  ServerToolBlock,
  ToolRejection,
  Usage,
  UserMessage,
} from "@amira/ai"
import type { CommandOutputLevel, PrintOptions } from "./commands.ts"
import type { FormActionResult } from "./form.ts"
import type {
  Budget,
  ChildState,
  SpawnContext,
  SpawnGroupInfo,
  SubagentStatus,
  UltraSubagentsLimits,
} from "./subagents.ts"
import type { ToolResult, ToolTraits } from "./tools.ts"
import type { UiRequest } from "./ui.ts"

/**
 * Why history was compacted: `threshold` when the context passed the automatic threshold,
 * `manual` when the user asked (/compact), `overflow` when the model rejected the request as
 * longer than its context window.
 */
export type CompactionReason = "threshold" | "manual" | "overflow"

/** Why and how a compaction happened; the session keeps it with the summary. */
export interface CompactionInfo {
  reason: CompactionReason
  /**
   * Tokens the context held before, as the last reply reported; unknown before any reply. For
   * `overflow` the rejected request was larger (it held what came after that reply).
   */
  tokensBefore?: number
  /**
   * Tokens the context holds after, estimated: `tokensBefore` scaled by how much of the
   * history's size the summary and the kept messages keep. The next reply reports the real size.
   */
  tokensAfter?: number
  /** The session model's context window at the time. */
  contextWindow?: number
  /**
   * The model that wrote the summary (for a server-side compaction, the model it was done
   * for); unset when a compact.before interceptor supplied it.
   */
  model?: ModelRef
  /**
   * Set when the provider's server compacted the history (native compaction) instead of the
   * model writing a summary: the provider and model it was done for. The summary is then the
   * server's readable one (Anthropic), or empty where the server gives none (OpenAI: its
   * checkpoint is opaque) until a model that cannot use the checkpoint needs a text summary
   * (then `model` is the one that wrote it).
   */
  native?: ModelRef
  /** Where the summary went (CompactionLayout): "tail" (the default) or "recent-user". */
  layout?: CompactionLayout
  /**
   * Why server-side compaction was not used although the provider has it on: each way that
   * failed, in the order tried. The summary was written by the model instead.
   */
  fallback?: string
}

/** Tokens and cost of one compaction's requests (the server's, or the summary the model wrote). */
export interface CompactionUsage {
  /** The model the requests went to. */
  model: ModelRef
  usage: Usage
  /** Done by the provider's server (native compaction). */
  native?: boolean
  /** A side request's purpose, as its extension named it; unset for session titles. */
  label?: string
}

/** Envelope shared by every event, whether seen by the TUI, headless clients or extensions. */
export interface EventEnvelope<K extends keyof EventMap = keyof EventMap> {
  /** Monotonic within the process. */
  seq: number
  ts: number
  sessionId: string
  parentSessionId?: string
  turnId?: string
  type: K
  data: EventMap[K]
}

export type AnyEvent = { [K in keyof EventMap]: EventEnvelope<K> }[keyof EventMap]

/** How a notice reads: information, something that went well, or a problem. */
export type NoticeLevel = "info" | "success" | "warning" | "error"

export type SessionStatus = "idle" | "working" | "blocked" | "error"

export type TurnEndReason = "done" | "error" | "aborted"

/** Who let a call that needed approval run: the user, or a rule the user chose. */
export type ToolApproval = "user" | "rule"

// ToolRejection lives with ToolResultMessage in @amira/ai, which keeps it with the stored message.
export type { ToolRejection }

/** Read-only events. Emitting never waits for subscribers. New events are only ever added. */
export interface EventMap {
  /**
   * Announces a session. `startup` is a new session, `resume` continues a stored one,
   * `fork` branches from another, and `clear` starts over with an empty history.
   */
  "session.start": {
    reason: "startup" | "resume" | "fork" | "clear"
    cwd: string
    /** The session's initial title, if named. */
    title?: string
    model: ModelRef
    /** Where the session is stored, once sessions are persisted. */
    sessionFile?: string
    /** Command line that resumes this session, e.g. ["amira", "--resume", "s_01"]. */
    resume?: string[]
    /**
     * Tokens the context held at the last reply of a resumed conversation, and its model's
     * window; unset before any reply (and right after a compaction).
     */
    contextTokens?: number
    contextWindow?: number
  }
  /** Facts about the working directory. Sent after session.start and again whenever they change. */
  "workspace.changed": {
    cwd: string
    repoRoot?: string
    branch?: string
    /** Short commit hash, useful when HEAD is detached. */
    head?: string
    isWorktree?: boolean
    /**
     * The working tree has changes not committed yet (staged, unstaged or untracked files). It
     * is checked at the end of turns that ran tools which may write files, and of any turn once
     * the last check is a minute old, so edits made outside Amira show after a while.
     */
    dirty?: boolean
  }
  "session.title": { title: string }
  "session.end": { reason: "exit" | "error" | "switch" }
  "status.changed": { status: SessionStatus; reason?: string; pending?: number }
  "turn.start": {
    prompt: UserMessage /** When the prompt was sent, including a wait for compaction. */
    sentAt?: number
  }
  /**
   * Always emitted once per turn, including after errors and aborts. `failure` reads a failed
   * model request for the user: one line, the next step, and the provider's text as detail
   * (`error` keeps the raw message).
   */
  "turn.end": {
    reason: TurnEndReason
    abortCause?: "user" | "budget" | "disposed" | "other"
    error?: string
    steps: number
    failure?: ModelErrorInfo
  }
  /**
   * A model request failed and is sent again in `delayMs` (D52): retry `attempt` of at most
   * `maxRetries`. `status` is the HTTP status, when there was one. The next model event (or
   * the turn's end) means the wait is over.
   */
  "model.retry": {
    attempt: number
    maxRetries: number
    delayMs: number
    error: string
    kind: ModelErrorKind
    status?: number
  }
  /** `contextWindow` is the model's context size in tokens, when known. */
  "message.start": { model: ModelRef; contextWindow?: number }
  /** Structural provider-stream events for timing, not visible text. Each request (including
   * retries) starts at `request`; block boundaries include blocks with no readable content.
   * `end` is the last provider event, before message.end processing. Times are envelope `ts`.
   */
  "message.stream":
    | { kind: "request"; thinkingDisplay?: "summarized" | "omitted" | "raw" }
    | { kind: "contentStart" | "thinkingStart" | "thinkingEnd"; index?: number }
    | {
        kind: "end" /** Reported output for this attempt; absent when no usage was reported. */
        outputTokens?: number
      }
  "message.delta":
    | { kind: "text"; text: string }
    | { kind: "thinking"; text: string }
    | {
        kind: "toolCall"
        /** May change once while streaming; prefer `index` when present. */
        toolCallId: string
        /** Stable position of the call within the message. */
        index?: number
        name?: string
        argsDelta: string
      }
    /**
     * A tool the provider runs itself (its hosted web search) started or changed state: the
     * block as it is now, sent again on each change. Never executed locally; no tool events.
     */
    | { kind: "serverTool"; block: ServerToolBlock }
  "message.end": { message: AssistantMessage }
  "tool.execute.start": {
    toolCallId: string
    name: string
    args: Record<string, unknown>
    traits?: ToolTraits
    writtenPaths?: string[]
  }
  "tool.execute.update": { toolCallId: string; name: string; partial: ToolResult }
  /**
   * Emitted for every tool call, including ones that never ran; `rejected` says why.
   * Always paired with a preceding tool.execute.start.
   */
  "tool.execute.end": {
    toolCallId: string
    name: string
    result: ToolResult
    /** Execution milliseconds, excluding approval and pre/post-call interceptors; zero if not run. */
    durationMs: number
    /** Milliseconds waiting for an approver; absent if no approval wait was entered. */
    waitedMs?: number
    traits?: ToolTraits
    writtenPaths?: string[]
    rejected?: ToolRejection
    /**
     * The call ran after an approval (D13): `user` when the user allowed it, `rule` when a
     * rule they chose did ("don't ask again"). Unset for calls nobody was asked about.
     */
    approval?: ToolApproval
  }
  "extension.loaded": { source: string }
  /** Something visible changed outside the event stream (e.g. status bar state); frontends should redraw. */
  "ui.render": Record<string, never>
  "extension.error": { source: string; error: string }
  /**
   * Something an extension tells the user (ExtensionAPI.notify), e.g. how a hook it ran went.
   * Frontends show it as a notice in the transcript; `source` is the extension.
   */
  "extension.notice": { source: string; text: string; level: NoticeLevel } & PrintOptions
  /** A slow subscriber's queue overflowed and events were dropped for it. */
  "events.lost": { dropped: number }
  /** The session switched models; later turns use `to`. */
  "model.changed": { from: ModelRef; to: ModelRef }
  /** The session's effort override changed; thinking is absent when none is sent to its model. */
  "thinking.changed": { thinking?: ReasoningEffort }
  /**
   * Older history is being summarized. `replacing` counts the messages that will be replaced,
   * `kept` those that stay verbatim; `tokens` is the context size that triggered it, when known.
   */
  "compact.start": {
    /** `overflow`: the model said the request did not fit its context window; the call is retried once after. */
    reason: CompactionReason
    replacing: number
    kept: number
    tokens?: number
    /** The provider's server is asked to compact (it may still fall back to a summary). */
    native?: boolean
  }
  /**
   * Older history was replaced by `summary`; the rest tells why and how (also stored with it).
   * `usage` is what the compaction's requests cost, failed server attempts included.
   */
  "compact.end": {
    summary: string
    replaced: number
    kept: number
    usage?: Usage
    usageIncomplete?: boolean
  } & CompactionInfo
  /**
   * Compaction did not happen; the conversation continues uncompacted. `blocked` means a
   * compact.before interceptor cancelled it on purpose (`error` is its reason); no
   * compact.start precedes it then. `empty` means there was nothing old enough to summarize yet.
   */
  "compact.failed": {
    error: string
    blocked?: boolean
    empty?: boolean
    usage?: Usage
    requested?: boolean
    usageIncomplete?: boolean
  }
  /**
   * A message sent while a turn runs (D29): `queued` when accepted, `injected` when added to
   * the history before the next model call, `dropped` when the turn failed or was aborted
   * first, `promoted` when the turn finished before reaching it. Promoted messages start the
   * turn `nextTurnId` together, as one prompt holding their content in order.
   * Notices (ToolSession.expectNotice, e.g. background sub-agents' results; their display has
   * an `origin`) go through the same states but are never dropped: an interrupted or failed
   * turn leaves them for the next one. Notices waiting together are injected as one message.
   */
  "turn.steer":
    | { message: UserMessage; state: "queued" | "injected" | "dropped" }
    | { message: UserMessage; state: "promoted"; nextTurnId: string }
  /** A dialog waiting for an answer (D42); `source` identifies the asker, `sourceLabel` names it for display. */
  "ui.request": UiRequest & { requestId: string; source?: string; sourceLabel?: string }
  /**
   * A dialog was answered or cancelled; frontends showing it should close it. `value` is left
   * out for forms, secret inputs and answers that are objects (ask answers, a confirm's free text).
   */
  "ui.resolved": { requestId: string; cancelled: boolean; value?: string | boolean }
  /**
   * Whether the user's frontend has focus, as far as it can tell: the TUI passes on what the
   * terminal reports (focus reporting), rpc clients send ui.focus. Sent with session id "host"
   * when it changes. A frontend that cannot tell never sends it, so until the first one
   * whether the user is looking is unknown. E.g. for notifying only a user who is away.
   */
  "ui.focus": { focused: boolean }
  /** Frontend questions, including local dialogs; hidden means an overlay covers an answer. */
  "ui.waiting": { pending: number; hidden: boolean; change: "opened" | "resolved" | "visibility" }
  /** Progress of a form action (a button such as "Fetch models") running on the host. */
  "ui.progress": {
    requestId: string
    action: string
    text: string
    /** Filtered recovery updates for a failed asynchronous form submission. */
    form?: { result: FormActionResult; errors: Record<string, string> }
  }
  /** Text a slash command shows the user; `command` is its name, without the slash. */
  "command.output": { command: string; text: string; level: CommandOutputLevel } & PrintOptions
  /**
   * A session started a sub-agent (D12). Sent with the parent's session id; the child's own
   * events carry `parentSessionId`. A `queued` child waits for a free slot (D63). `toolCallId`
   * is the parent's tool call that started it, when a tool did.
   */
  "subagent.start": {
    childSessionId: string
    role?: string
    title?: string
    toolCallId?: string
    prompt: string
    model: ModelRef
    depth: number
    cwd: string
    context: SpawnContext
    queued: boolean
    /** A long-lived child (SpawnOptions.persistent): it goes idle between turns. */
    persistent?: boolean
    /** The spawn group it counts against. */
    groupId?: string
  }
  /**
   * A sub-agent finished; sent with the parent's session id. `usage` is the child's alone.
   * `note` says why one that did not fail ended early (stopped, turn limit); `turns` is set
   * for children that ran more than one. `undelivered` counts messages sent to it that never
   * reached its model (SubagentResult.undelivered has them).
   */
  "subagent.end": {
    childSessionId: string
    toolCallId?: string
    status: SubagentStatus
    error?: string
    note?: string
    turns?: number
    undelivered?: number
    usage: Usage
    durationMs: number
  }
  /**
   * A sub-agent changed state: persistent children report `working` when a turn starts,
   * `queued` when waiting for a place, and `idle` when waiting for a message. Any running
   * child may report `paused`: the current call finishes, but further calls wait for resume.
   * A pause retains its admission slot. Its end is subagent.end. Sent with the parent's
   * session id; `turns` counts the turns started.
   */
  "subagent.state": {
    childSessionId: string
    state: Exclude<ChildState, "ended"> | "paused"
    turns: number
  }
  /** An extension created a spawn group (SpawnGroup); sent with the creating session's id. */
  "group.start": { group: SpawnGroupInfo }
  /** A spawn group's usage or its children's states changed. */
  "group.update": { group: SpawnGroupInfo }
  /** A spawn group ended: its owner ended it, or it went over its budget (`group.exceeded`). */
  "group.end": { group: SpawnGroupInfo }
  /** What the whole agent tree has used so far, sent after each model reply. */
  "budget.update": {
    tokens: number
    costUsd?: number
    /** The total includes usage whose price is only a standard-rate estimate. */
    pricingUnknown?: boolean
    limit?: Budget
  }
  /** The tree went over its budget: running sub-agents are aborted and no new ones start. */
  "budget.exceeded": { tokens: number; costUsd?: number; limit: Budget }
  /**
   * Ultra sub-agents mode was turned on or off (UltraSubagentsState), or its limits changed
   * while on. `by`: "you", "--ultra-subagents", "settings" or an extension's name.
   */
  "subagents.ultra.changed": UltraSubagentsLimits & { on: boolean; by: string }
  /**
   * A turn carrying notices (background sub-agents' results) failed: in `delayMs` they are
   * sent again, starting turn number `attempt` of at most `attempts` retries (after the last
   * failing one they wait for the user's next message). A turn starting first (the user sent a
   * message) takes them along and cancels the retry. No retry follows an interrupt.
   */
  "notice.retry": { attempt: number; attempts: number; delayMs: number; error?: string }
}

/** A named part of the system prompt (D43). */
export interface SystemSection {
  name: string
  text: string
}

/**
 * For system.build handlers: replaces the named section's text, or adds the section before
 * "role" (or last) when the prompt has none of that name. Returns a new list.
 */
export function withSection(sections: SystemSection[], name: string, text: string): SystemSection[] {
  if (sections.some((s) => s.name === name))
    return sections.map((s) => (s.name === name ? { name, text } : s))
  const role = sections.findIndex((s) => s.name === "role")
  const out = [...sections]
  out.splice(role === -1 ? out.length : role, 0, { name, text })
  return out
}

/**
 * `ask` (tool.call.before only; elsewhere it counts as pass) wants the call approved first:
 * by the user for a top-level session, by the parent's model for a sub-agent (D14). Later
 * handlers still run, and a block from one of them wins.
 */
export type Intercept<T> =
  | { action: "pass" }
  | { action: "modify"; value: T }
  | { action: "block"; reason: string }
  | { action: "ask"; reason: string }

/** Decision points where the core awaits an ordered pipeline of handlers. */
export interface InterceptorMap {
  /** Runs before every model call. block ends the turn with an error. */
  "context.build": { systemPrompt: string; messages: Message[] }
  /** Runs before a tool executes. Only `args` may be modified; block returns an error result to the model. */
  "tool.call.before": { readonly toolCallId: string; readonly name: string; args: Record<string, unknown> }
  /**
   * Runs once a tool call has its result, before the result reaches the model or the history
   * and before tool.execute.end: for calls that ran, and for rejected ones (`rejected` says
   * why: "blocked", also for a call not approved or one that failed before running,
   * "unknownTool" or "invalidArgs"). Not once the turn was interrupted ("aborted" never gets
   * here): results from then on reach the model as they are. Only `result` may be modified,
   * e.g. to add a formatter's complaints or a language server's diagnostics for the file an
   * edit touched. block counts as pass. Failures pass, and the result stays as it was, as it
   * does when the modified result has no `content`.
   * `pending` lists the other calls of the same model reply that have no result yet (running
   * or still to start), so a handler can leave the work to the last of several edits: act on
   * the call whose `pending` has none of them. Do not wait inside a handler for pending calls:
   * they may not start before it returns.
   * Handlers that change files (formatters) should use a lower `priority` than ones that
   * read them (diagnostics), so the readers see the final contents.
   */
  "tool.call.after": {
    readonly toolCallId: string
    readonly name: string
    /** The arguments the tool ran with (after tool.call.before), or was called with if rejected first. */
    readonly args: Readonly<Record<string, unknown>>
    /** The calling session's working directory, which relative paths in `args` are relative to. */
    readonly cwd: string
    readonly rejected?: ToolRejection
    readonly pending: readonly { readonly toolCallId: string; readonly name: string }[]
    result: ToolResult
  }
  /**
   * Runs before every model call, ahead of context.build, with the system prompt's sections
   * in order ("identity", "personality", "environment", "project", "skills", "deferred-tools",
   * "role", "append"). modify may edit, add or remove sections. Failures pass.
   */
  "system.build": { sections: SystemSection[] }
  /**
   * Runs before compaction summarizes `messages` (the older history; `kept` stays verbatim).
   * modify may supply `summary` to skip the default model summary; block cancels this
   * compaction. Failures pass, and the default summary is used.
   */
  "compact.before": { readonly messages: Message[]; readonly kept: Message[]; summary?: string }
  /**
   * Runs when the model finishes a reply with no tool calls, before the turn ends and while
   * the session is still busy (so Esc aborts verification and print mode waits).
   * `block` injects `reason` as a continuation message and keeps the turn running, up to a
   * host-enforced cap on consecutive blocks. Failures pass so a broken hook never traps a turn.
   */
  "turn.beforeEnd": {
    readonly lastMessage: AssistantMessage
    readonly steps: number
    /** True once a prior turn.beforeEnd block already continued this turn. */
    readonly stopHookActive: boolean
    /** Number of turn.beforeEnd blocks already applied in this turn. */
    readonly stopBlockCount: number
    /** Optional user-facing label shown in the transcript when blocking to continue. */
    displayText?: string
    /** Optional origin badge for the injected continuation message (defaults to "goal"). */
    displayOrigin?: string
  }
}

export interface InterceptorOptions {
  /** Lower runs first; ties run in registration order. */
  priority?: number
  /** Defaults to the configured interceptor timeout (5000 ms). */
  timeoutMs?: number
}
