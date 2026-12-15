import type { CommandOutputLevel, FrontendView } from "./commands.ts"
import type { AgentStatusState } from "./themes.ts"
import type { ViewTextTone } from "./views.ts"

/**
 * The tasks hub (CommandContext.openTasks): one place for the work going on in the background
 * (sub-agents, background shell jobs and monitors) and the worktrees sub-agents kept with their
 * changes. Extensions describe the entries and carry out the actions; the frontend lays them
 * out in tabs, a list and a details pane, and asks before anything is stopped or discarded.
 */

/** The hub's tabs: All lists every entry; the others one tab's. */
export type TasksTab = "all" | "agents" | "jobs" | "worktrees"

/** A labelled value of an entry's details, e.g. `{ label: "Role", value: "explorer" }`. */
export interface TaskFact {
  label: string
  value: string
  /** Defaults to "text". */
  tone?: ViewTextTone
}

/** An entry's details pane beyond its row: labelled values, then latest lines under a heading. */
export interface TaskDetails {
  /** The details pane's labelled values, in order. */
  facts?: readonly TaskFact[]
  /** Shown after the facts under a heading, e.g. "Latest output" and a job's last lines. */
  tail?: { title: string; lines: readonly string[] }
}

/**
 * One row of the hub. It is read on every redraw, so it carries what the row shows; details
 * that take work to gather (a transcript's last lines, a log's tail) belong in
 * `TasksSource.details`, which the hub asks for the selected entry only.
 */
export interface TaskEntry extends TaskDetails {
  /** Unique within the hub: a sub-agent's id, a job's id or a kept worktree's directory name. */
  id: string
  /** The tab that lists it; All lists it too. */
  tab: Exclude<TasksTab, "all">
  /** What it is, shown in All and the details: a sub-agent's role, "job", "monitor", "worktree". */
  kind: string
  /** The status badge. A kept worktree has none: the hub shows it as waiting for review. */
  state?: AgentStatusState
  /** Still running, waiting to run or idle between turns: it can be stopped. */
  live: boolean
  title: string
  /** Its nesting under another entry (a sub-agent's sub-agent): 0 or absent at the top. */
  depth?: number
  /** The list's right-hand column: an elapsed time ("1m 12s") or a change size ("+40 -3"). */
  aside?: string
  /** For a kept worktree: it is about to be deleted, so the hub shows it as a warning. */
  warn?: boolean
}

/** What an action did, as the hub shows it and prints it into the conversation. */
export interface TaskOutcome {
  /** Printed into the conversation whole. */
  text: string
  level?: CommandOutputLevel
  /**
   * One line for the hub's action line when `text` is long or has several lines (e.g. "Merge
   * conflict: nothing merged; details printed above"); default the first line of `text`.
   */
  summary?: string
}

/**
 * What the hub lists and how it acts on an entry, by id. Everything but `entries` is optional:
 * the hub offers only the keys an entry has an action for. Kept worktrees are reviewed with
 * `review` (Enter: the frontend's own diff dialogs, the hub hidden meanwhile) or handled at once
 * with `merge`, `keep` and `discard` (the hub asks before merge and discard).
 */
export interface TasksSource {
  /**
   * Every entry now, each tab's in its order. Read again on every redraw (several times a
   * second while something works), so keep it cheap: no transcripts, logs or files.
   */
  entries(): readonly TaskEntry[]
  /**
   * The selected entry's details, merged over its own `facts` and `tail`. Asked on every redraw
   * for that one entry: cache what takes work and gather it again at most about once a second.
   */
  details?(id: string): TaskDetails | undefined
  /**
   * Reloads what `entries` cannot read synchronously (kept worktrees). Whoever reads the
   * entries calls it first: the hub when it opens, after each action and when a live entry
   * ends. A rejection is shown as a notice; the entries read before stay usable.
   */
  refresh?(): Promise<void>
  /** The live view Enter opens; undefined prints the entry instead. */
  view?(id: string): FrontendView | undefined
  /** The text `p` prints into the conversation (a transcript, a job's output). */
  print?(id: string): string | undefined
  /** Stops live entries; says what it did. */
  stop?(ids: readonly string[]): Promise<TaskOutcome>
  /**
   * Reviews a kept worktree's changes with the dialogs of the command that made the source,
   * acts on the answer and prints what it did; the hub is hidden meanwhile.
   */
  review?(id: string): Promise<void>
  merge?(id: string): Promise<TaskOutcome>
  keep?(id: string): Promise<TaskOutcome>
  discard?(id: string): Promise<TaskOutcome>
}

/** How CommandContext.openTasks opens the hub. */
export interface TasksHubOptions {
  /** The tab it opens on; default "all". */
  tab?: TasksTab
}
