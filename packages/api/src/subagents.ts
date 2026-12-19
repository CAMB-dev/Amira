import type { JSONSchema, ModelRef, ReasoningEffort, Usage, UserMessage } from "@amira/ai"
import type { AnyEvent } from "./events.ts"
import type { CommandRule, PermissionMode } from "./settings.ts"
import type { PendingNotice, ToolDefinition } from "./tools.ts"
import type { AskQuestion } from "./ui.ts"

/** What a sub-agent starts with (D12): only its task, or the parent's conversation so far. */
export type SpawnContext = "fresh" | "fork"

export interface SpawnOptions {
  /** Role name, recorded with the child and shown by frontends. */
  role?: string
  /** A few words naming the task ("US market trend"), shown by frontends. Default: the task's first words. */
  title?: string
  /**
   * The tool call that starts the child, so frontends show it under that call. Set by the host
   * from the calling tool's context; a tool does not need to pass it.
   */
  toolCallId?: string
  /** The task. With `fork` it follows the parent's history as a new user message. */
  prompt: string
  /** "provider/model". Default: the parent's current model. */
  model?: string
  /**
   * Reasoning effort for a thinking model; "default" sends none and leaves it to the server.
   * Default: the setting of the child's own model, then the top-level `thinking` setting. The
   * parent's effort is not inherited, except by a `fork` left on the parent's model, which
   * keeps it so its requests still hit the parent's prompt cache.
   */
  thinking?: ReasoningEffort | "default"
  /** Default "fresh". */
  context?: SpawnContext
  /** Working directory, e.g. a worktree. Default: the parent's. */
  cwd?: string
  /** Names of the tools the child may use. Default: every tool the parent has. */
  tools?: string[]
  /** Tools the child may not use, e.g. the one that spawns sub-agents once it is deep enough. */
  excludeTools?: string[]
  /**
   * Names the child may call. Local declarations stay in their original order; excluded
   * local calls return a short error. Hosted tools must be omitted instead: built-in
   * provider search is named web_search (including Gemini's Google Search). Omitting it
   * changes the hosted-tool request prefix, not local declarations. Default: unrestricted.
   * This cannot make a mainOnly tool callable by a child.
   */
  callableTools?: string[]
  /** Absolute file-tool write roots, intersected with the inherited ceiling; [] denies writes. */
  writeRoots?: string[]
  /**
   * A private, in-memory child: no session file, parent sub-agent entry, public listing or
   * main-bus transcript events. Its ChildSession.events still stream. Implies persistent,
   * so send starts follow-up turns; stop or abort ends it. The parent's session lifecycle
   * also aborts it, and its usage is charged to the parent and the tree. Descendants stay
   * private too. Main-only tools remain declared but cannot be called. Tree concurrency,
   * depth and budget limits still apply. At maxConcurrent >= 2, one place inside the cap
   * is reserved for ephemeral turns; at 1 they queue normally (see state/events).
   * Not available with schema.
   */
  ephemeral?: boolean
  /**
   * Tools only this child has, on top of the ones `tools` and `excludeTools` leave it: e.g. a
   * swarm member's messaging tools, whose code knows which member calls them. They win over
   * the parent's tools of the same name, and are hidden from the child's own sub-agents (a
   * parent's tool of the same name too). None may be named return_result.
   */
  extraTools?: ToolDefinition[]
  /** Instructions for the child, placed in its system prompt's "role" section. */
  systemPrompt?: string
  /**
   * Structured output: the JSON Schema of the value the child must hand back. It gets a
   * `return_result` tool taking that value (an object schema is the tool's parameters; any
   * other schema is wrapped as `{ value }`), and its turn ends once it called that tool with a
   * value that fits. A turn that ends without one is asked again, a few times (the tree's
   * `resultRetries`, default 2), and then the child ends with an error. The value comes back
   * as `SubagentResult.value`. Not available with `persistent`.
   */
  schema?: JSONSchema
  /**
   * A long-lived child: after a turn it goes idle instead of ending, and a message sent to it
   * (ChildSession.send or expectNotice) starts its next turn. It ends when stopped
   * (ChildSession.stop or abort), when a turn fails, or after `maxTurns` turns. While idle it
   * does not hold one of the places the tree (or its group) lets run at once.
   */
  persistent?: boolean
  /** Most turns a persistent child runs; it ends after the last one. Default: no limit. */
  maxTurns?: number
}

/** Longest a sub-agent's title may be. */
export const MAX_TITLE_CHARS = 60

/** The error of a sub-agent the user stopped by hand (SessionControl.stopSubagent). */
export const USER_STOP_REASON = "stopped by the user"

/** The tool a child spawned with a `schema` hands its result back with. */
export const RETURN_RESULT_TOOL = "return_result"

/**
 * What a sub-agent is called when it was given no title (as in sessions from before titles):
 * the first few words of its task.
 */
export function fallbackTitle(task: string, words = 5, max = 40): string {
  const all = task.replace(/\s+/g, " ").trim().split(" ")
  const head = all.slice(0, words).join(" ")
  if (!head) return "sub-agent"
  if (head.length > max) return `${head.slice(0, max - 1)}…`
  return all.length > words ? `${head}…` : head
}

export type SubagentStatus = "done" | "error" | "aborted"

export interface SubagentResult {
  sessionId: string
  status: SubagentStatus
  /**
   * The child's final answer: the text of its last reply. With a `schema`, the value it
   * returned, as JSON.
   */
  text: string
  /** With a `schema`: the value the child returned, checked against the schema. */
  value?: unknown
  error?: string
  /** Why a child ended that did not fail, when it was not by finishing its task: stopped, turn limit. */
  note?: string
  /** Turns it ran: 1, unless it is persistent or was asked again for its result. */
  turns?: number
  /**
   * Messages sent to a persistent child (ChildSession.send, or a delivered expectNotice) that
   * never reached its model because it ended first: a turn failed, it was stopped or aborted,
   * or it hit its turn limit. Unset when there are none.
   */
  undelivered?: UserMessage[]
  /** Tokens and cost of this child alone, its own children excluded. */
  usage: Usage
  steps: number
  durationMs: number
}

/**
 * Where a child is: waiting for a place to run, running a turn, idle between turns (only
 * persistent children), or ended. A user pause holds execution within a working turn,
 * retaining its admission slot; subagent.state and SubagentInfo report that hold as paused.
 */
export type ChildState = "queued" | "working" | "idle" | "ended"

/** A running (or queued) sub-agent. */
export interface ChildSession {
  readonly id: string
  readonly parentSessionId: string
  /** 1 for a child of a top-level session, 2 for a grandchild. */
  readonly depth: number
  readonly model: ModelRef
  readonly cwd: string
  readonly title: string
  readonly persistent: boolean
  readonly state: ChildState
  /** True while execution of this child's working turn is held via `pause()`. */
  readonly paused: boolean
  /** Turns it has started so far. */
  readonly turns: number
  /**
   * Messages on their way to a persistent child: notices announced for it (expectNotice, e.g.
   * a background job of its own) and not delivered yet, and messages sent (send, or a
   * delivered notice) that its model has not seen yet. 0 when nothing is on its way, so an
   * idle child with 0 will stay idle until someone sends it something.
   */
  readonly pendingNotices: number
  /** The spawn group it counts against, if any (see SpawnGroup). */
  readonly groupId?: string
  /**
   * The events of this child and its descendants, ending with its subagent.end. Each
   * iteration subscribes when it starts. The initial subagent.start is not replayed;
   * read child.state immediately after spawn for initial waiting, then subscribe for later
   * events. Iterating a child that already ended yields nothing.
   */
  readonly events: AsyncIterable<AnyEvent>
  /**
   * Settles once the child ended, however it ended. Never rejects. When a child ends, the
   * sub-agents it started that are still live are aborted ("its parent ended").
   */
  result(): Promise<SubagentResult>
  /** Stops the child (or takes it out of the queue); its result says aborted. */
  abort(reason?: string): void
  /**
   * Ends a persistent child cleanly: at once when it is idle or waiting for a place to run,
   * after its running turn otherwise. Its result says done, with `reason` as its note, so
   * screens show it as stopped. With `finished`, the caller ends a child whose work is done
   * (e.g. a team wound down after its task): the result says done with no note, and screens
   * show it as done. Does nothing to other children, which end after their one turn anyway.
   */
  stop(reason?: string, opts?: { finished?: boolean }): void
  /**
   * Holds execution of a working child between steps while keeping its admission slot.
   * Returns true if the child transitioned into the paused state; false if idle, ended, or already paused.
   */
  pause(): boolean
  /** Resumes a paused child's turn. Returns true if it was paused and resumed. */
  resume(): boolean
  /**
   * Sends a message to a persistent child: it joins the running turn before its next model
   * call, or starts the next turn of an idle child (once there is a place for it to run).
   * Messages waiting together reach it as one. Give it a `display` with an origin so frontends
   * show it as a notice. False, and nothing is sent, when the child is not persistent or has
   * ended. True only means it was queued: if the child ends before its model saw it (a failed
   * turn, a stop, its turn limit), it comes back in SubagentResult.undelivered.
   */
  send(message: string | UserMessage): boolean
  /**
   * Announces a message for a persistent child that comes later (see PendingNotice); `send`
   * is the same without the announcement. Delivering after the child ended does nothing.
   * Throws for a child that is not persistent.
   */
  expectNotice(): PendingNotice
}

/** A limit shared by a whole agent tree (D15, D37). Unset fields are unlimited. */
export interface Budget {
  /** All tokens: input, output and cache reads and writes. */
  tokens?: number
  costUsd?: number
}

/**
 * Limits of ultra sub-agents mode, always the user's settings (`subagents.ultra`); for the
 * numbers 0 means unlimited.
 */
export interface UltraSubagentsLimits {
  maxDepth: number
  maxConcurrent: number
  /** Sub-agents that may be started while the mode is on. */
  maxAgents: number
  /** What may be spent while the mode is on; unset: no cap. */
  budget?: Budget
}

/**
 * Who switched ultra sub-agents mode: the user's /ultra-subagents command ("user"), the
 * --ultra-subagents flag, settings `subagents.ultra.enabled`, or an extension (`name`).
 */
export interface UltraSubagentsBy {
  kind: "user" | "flag" | "settings" | "extension"
  /** The extension's name; only for kind "extension". */
  name?: string
}

/** Ultra sub-agents mode as it is now (ExtensionAPI.ultraSubagents). */
export interface UltraSubagentsState extends UltraSubagentsLimits {
  on: boolean
  /** Who last turned it on or off; unset while it was never on. */
  by?: UltraSubagentsBy
  /**
   * Since the user last turned it on (an extension switching it continues the same count), the
   * totals staying once it is off: sub-agents started and what the tree spent.
   */
  started: number
  tokens: number
  costUsd?: number
}

/**
 * Ultra sub-agents mode for extensions: read it, and ask for it on or off. Turning it on is
 * up to the user (settings `subagents.ultra.extensions`: asked by default); its limits are
 * always the user's settings.
 */
export interface UltraSubagentsApi {
  state(): UltraSubagentsState
  /**
   * Asks for the mode on or off; `reason` is shown to the user. Settles with whether it is on
   * now, and why a request was refused.
   */
  request(on: boolean, reason: string): Promise<{ on: boolean; refused?: string }>
}

/** Limits of a spawn group; unset fields are unlimited (within the tree's own limits). */
export interface SpawnGroupOptions {
  /** A few words naming it, shown by frontends, e.g. a workflow's name. */
  name: string
  /** The group's children working at once (the tree's maxConcurrent still applies). */
  maxConcurrent?: number
  /** Children the group may start in all, its members' own sub-agents included. */
  maxAgents?: number
  /**
   * Tokens and cost the group's children (and theirs) may spend, carved out of the tree's
   * budget: a limit over what the tree has left is cut down to that. Going over stops every
   * live child of the group, and the group ends.
   */
  budget?: Budget
  /** Most turns each persistent child of the group runs (SpawnOptions.maxTurns can lower it). */
  maxTurnsPerAgent?: number
  /**
   * Frontends show the group's members as one line (its name, status and counts) rather than
   * a row each, e.g. for a workflow that runs dozens of agents. Default false.
   */
  compact?: boolean
}

/**
 * A group is `active` until it is ended (or goes over its budget); it is `ending` while the
 * children it stopped are still finishing, and `ended` once none is left.
 */
export type SpawnGroupState = "active" | "ending" | "ended"

/** A spawn group as it stands, as events and listings report it. */
export interface SpawnGroupInfo {
  id: string
  name: string
  /** The session that created it, whose children its members are. */
  parentSessionId: string
  state: SpawnGroupState
  /** The limits in effect (the budget after cutting it to what the tree had left). */
  limits: Omit<SpawnGroupOptions, "name" | "compact">
  /** Shown as one line by frontends (SpawnGroupOptions.compact). */
  compact?: boolean
  /** A short line about what the group is doing, from its owner (SpawnGroup.setStatus). */
  status?: string
  /** Tokens and cost of its children and theirs so far. */
  usage: Usage
  /** All tokens of `usage`, as a token budget counts them. */
  tokens: number
  /**
   * Presentation counts; `total` counts every child started. Paused children retain their
   * working admission slot, but are counted in `paused` instead of `working` here.
   * Older sources may omit `paused` (equivalent to zero).
   */
  agents: { total: number; paused?: number } & Record<ChildState, number>
  /** Terminal outcomes retained after members end; stopped includes aborts and clean early ends. Older sources may omit this. */
  outcomes?: { done: number; failed: number; stopped: number }
  /** Why it ended, once it did. */
  endReason?: string
  /** It ended because it went over its budget. */
  exceeded?: boolean
}

/**
 * A named set of sub-agents with limits of its own (how many work at once, how many start in
 * all, a budget), for extensions that run many agents, such as workflows or swarms. Children
 * its members start count against it too.
 */
export interface SpawnGroup {
  readonly id: string
  readonly name: string
  /**
   * Starts a child of the group's session. Throws like ToolSession.spawn, and when the group
   * ended or has started maxAgents children.
   */
  spawn(opts: SpawnOptions): ChildSession
  info(): SpawnGroupInfo
  /**
   * Sets a short line about what the group is doing ("Verify · 3/7 agents"), which frontends
   * show with it; sent as group.update. An empty text clears it.
   */
  setStatus(text: string): void
  /** Live children of the group (its members' own included), oldest first. */
  children(): ChildSession[]
  /**
   * Ends the group: idle persistent children are stopped, the others aborted with `reason`,
   * and later spawns are refused. Ending an ended group does nothing.
   */
  end(reason?: string): void
  /** Settles once the group ended and its last child finished, however it ended. */
  ended(): Promise<SpawnGroupInfo>
}

/** A tool call a tool.call.before interceptor wants approved before it runs (D13, D14). */
export interface ApprovalRequest {
  sessionId: string
  toolCallId: string
  name: string
  args: Record<string, unknown>
  /** Why the interceptor asked (or the permission policy; then `permission` is set). */
  reason: string
  /**
   * Set when the core permission policy asked: the question goes to the user, also for a
   * sub-agent's call, and says which mode or rule caused it.
   */
  permission?: ApprovalPermission
}

/** What made the core permission policy ask about a call. */
export interface ApprovalPermission {
  mode: PermissionMode
  /** The mode, a rule, a command the rules cannot read, a protected path, or a tool plan mode does not know. */
  cause: "mode" | "rule" | "complex" | "protected" | "tool"
  rule?: CommandRule & { scope: "user" | "project"; file: string }
}

/** Questions a session puts to whoever answers for it (ToolSession.askUser). */
export interface AskRequest {
  sessionId: string
  /** The tool call asking, when a tool asks. */
  toolCallId?: string
  questions: AskQuestion[]
}
