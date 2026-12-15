import os from "node:os"
import path from "node:path"
import {
  AGENT_STATUS_BADGES,
  agentStatusState,
  type CommandContext,
  type SubagentInfo,
  subagentTranscriptText,
  type TaskDetails,
  type TaskEntry,
  type TaskFact,
  type TaskOutcome,
  type TasksSource,
} from "@amira/api"
import { elapsed, usageText } from "@amira/api/internal/subagent-transcript"
import {
  type ChangeStat,
  formatStat,
  type KeptMerge,
  type KeptWorktree,
  STALE_NOTICE_MS,
  STALE_WORKTREE_MS,
} from "./worktree.ts"

// Preserve the agent extension's pre-existing exports, not a cross-extension API.
export { formatTokens, subagentTranscriptText as transcriptText } from "@amira/api"
export { callKids, elapsed, subagentSummary, usageText } from "@amira/api/internal/subagent-transcript"

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim()

/** Not ended: running, waiting for a place to run, or (a persistent one) idle between turns. */
function live(s: SubagentInfo): boolean {
  return s.status === "running" || s.status === "queued" || s.status === "idle" || s.status === "paused"
}

/** A sub-agent's worktree left behind, with the size of its changes when it could be told. */
export type KeptWorktreeInfo = KeptWorktree & { stat?: ChangeStat }

/** The worktrees sub-agents left behind in this repository, and what the tasks hub does with them. */
export interface KeptWorktrees {
  /** Newest first; the ones sub-agents work in now are left out. */
  list(): Promise<KeptWorktreeInfo[]>
  /** Its changes collected now, as a patch to review; merge applies this patch. */
  changes(w: KeptWorktreeInfo): Promise<{ patch: string; stat: ChangeStat }>
  /** Applies its changes to the working tree and removes it; nothing is applied on a conflict. */
  merge(w: KeptWorktreeInfo): Promise<KeptMerge>
  /** Removes it with its changes; says why it stayed, if it did. */
  discard(w: KeptWorktreeInfo): Promise<string | undefined>
  /** Keeps it as if it had just changed: the cleanup starts over. */
  keep(w: KeptWorktreeInfo): Promise<KeptWorktreeInfo>
}

export interface AgentTasksOptions {
  worktrees?: KeptWorktrees
  /** For tests: the home directory paths are shown under as `~`. */
  homeDir?: string
  /** For tests: the clock. */
  now?: () => number
}

export const MERGE_KEPT = "Merge into the working tree"
export const KEEP_KEPT = `Keep it (not deleted for ${days(STALE_WORKTREE_MS + STALE_NOTICE_MS)} at least)`
export const DISCARD_KEPT = "Discard"

function days(ms: number): string {
  const n = Math.round(ms / 86_400_000)
  return `${n} day${n === 1 ? "" : "s"}`
}

/** "5 days", "3h", "under an hour". */
function span(ms: number): string {
  if (ms < 3_600_000) return "under an hour"
  const hours = Math.round(ms / 3_600_000)
  return hours < 24 ? `${hours}h` : days(ms)
}

/**
 * When the cleanup deletes a kept worktree. It is always announced first and deleted a day
 * later at the earliest; the cleanup runs when a sub-agent next gets a worktree here.
 */
function whenDeleted(w: KeptWorktreeInfo, now: number): string {
  const left = w.deleteAfter - now
  if (w.expiring)
    return left > 0 ? `deleted in ${span(left)} (announced)` : "deleted at the next cleanup (announced)"
  const announce = left - STALE_NOTICE_MS
  return announce > 0 ? `deleted in ${span(left)} at the earliest` : "the next cleanup announces its deletion"
}

/** Whose worktree it is: `"Fix the parser" (coder)`, or its directory's name when not known. */
export function keptWho(w: KeptWorktreeInfo): string {
  return w.title ? `"${w.title}" (${w.role ?? "sub-agent"})` : w.name
}

/** Whose a kept worktree is and how much it changed: "Fix the parser · coder · 3 files, +40 -3". */
function keptHead(w: KeptWorktreeInfo): string {
  const whose = w.title ? `${w.title} · ${w.role ?? "sub-agent"}` : w.name
  return `${whose} · ${w.stat ? formatStat(w.stat) : "changes not collected"}`
}

/** How old a kept worktree is and when the cleanup deletes it. */
function keptWhen(w: KeptWorktreeInfo, now: number, sep = "·"): string {
  const age = Math.floor((now - w.modifiedAt) / 86_400_000)
  const changed = age < 1 ? "changed today" : `changed ${days(age * 86_400_000)} ago`
  return `${changed} ${sep} ${whenDeleted(w, now)}`
}

/** One line about a kept worktree: whose, how much it changed, how old it is and when it goes. */
export function keptSummary(w: KeptWorktreeInfo, now: number): string {
  return `${keptHead(w)} · ${keptWhen(w, now)}`
}

/**
 * A path under the home directory as `~/…` (`~\…` on Windows, which PowerShell takes), short
 * enough for a narrow pane; messages about a worktree give its full path.
 */
function shortPath(p: string, home: string): string {
  const rel = path.relative(home, p)
  return home && rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? `~${path.sep}${rel}` : p
}

/** The kept worktrees as text: what `p` prints, one with its paths. */
export function keptWorktreesText(list: KeptWorktreeInfo[], now = Date.now(), home = os.homedir()): string {
  if (!list.length) return "No sub-agent worktrees are left behind in this repository."
  const rows = list.map(
    (w) =>
      `${keptSummary(w, now)}\n  ${shortPath(w.dir, home)}${w.patch ? `\n  patch: ${shortPath(w.patch, home)}` : ""}`,
  )
  return `Sub-agent worktrees kept with their changes (/tasks merges, keeps or discards them; git apply <patch> takes them over):\n${rows.join("\n")}`
}

/** What merging a kept worktree did. */
async function mergeKept(worktrees: KeptWorktrees, w: KeptWorktreeInfo): Promise<TaskOutcome> {
  const who = keptWho(w)
  const r = await worktrees.merge(w)
  if (r.outcome === "conflict")
    return {
      text: `The changes of ${who} do not apply cleanly to the working tree, so nothing was merged; they stay in ${w.dir}.\n${r.conflict}`,
      level: "warning",
      summary: `Merge conflict: nothing of ${who} was merged; details printed above.`,
    }
  const done =
    r.outcome === "empty"
      ? `${who} left no changes; its worktree is removed.`
      : `Merged the changes of ${who} into the working tree: ${formatStat(r.stat)}.`
  return { text: r.cleanup ? `${done} The worktree could not be removed: ${r.cleanup}` : done }
}

async function discardKept(worktrees: KeptWorktrees, w: KeptWorktreeInfo): Promise<TaskOutcome> {
  const who = keptWho(w)
  const problem = await worktrees.discard(w)
  return problem
    ? {
        text: `Discarded the changes of ${who}, but the worktree could not be removed: ${problem}`,
        level: "warning",
      }
    : { text: `Discarded the worktree of ${who}.` }
}

async function keepKept(worktrees: KeptWorktrees, w: KeptWorktreeInfo, now: number): Promise<TaskOutcome> {
  const kept = await worktrees.keep(w)
  return { text: `Keeping the worktree of ${keptWho(w)}; ${whenDeleted(kept, now)}.` }
}

/** Asks what to do with a kept worktree, over its diff, and does it; says what it did. */
async function reviewKept(ctx: CommandContext, worktrees: KeptWorktrees, w: KeptWorktreeInfo) {
  const who = keptWho(w)
  let choice: string | undefined
  try {
    const { patch, stat } = await worktrees.changes(w)
    choice = await ctx.ui.reviewDiff(
      `The changes ${who} left in its worktree (${formatStat(stat)})`,
      patch,
      [MERGE_KEPT, KEEP_KEPT, DISCARD_KEPT],
      { signal: ctx.signal },
    )
  } catch (err) {
    // Its changes cannot be read: it can still be kept or deleted.
    const why = err instanceof Error ? err.message : String(err)
    choice = await ctx.ui.select(
      `The changes ${who} left cannot be read (${why}). What now?`,
      [KEEP_KEPT, DISCARD_KEPT],
      { signal: ctx.signal },
    )
  }
  let outcome: TaskOutcome | undefined
  if (choice === MERGE_KEPT) outcome = await mergeKept(worktrees, w)
  else if (choice === DISCARD_KEPT) {
    const ok = await ctx.ui.confirm(
      `Discard worktree and changes of ${who}?`,
      `This permanently removes ${w.dir}.`,
      { signal: ctx.signal, tone: "warning" },
    )
    outcome = ok ? await discardKept(worktrees, w) : { text: `Kept the worktree of ${who}.` }
  } else if (choice === KEEP_KEPT) outcome = await keepKept(worktrees, w, Date.now())
  if (outcome) ctx.print(outcome.text, outcome.level)
}

/** The last lines of a sub-agent's latest reply text, for the details pane. */
function latestLines(ctx: CommandContext, id: string, max = 6): string[] {
  const messages = ctx.session.subagentMessages(id) ?? []
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!
    if (message.role === "user") break
    if (message.role !== "assistant") continue
    const text = message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n")
    const lines = text.split(/\r?\n/).filter((l) => l.trim())
    if (lines.length) return lines.slice(-max)
  }
  return []
}

/** A sub-agent's row: what the list shows, read on every redraw, so nothing that takes work. */
function subagentEntry(s: SubagentInfo, now: number): TaskEntry {
  const state = agentStatusState(s)
  const time = timeOf(s, now)
  return {
    id: s.id,
    tab: "agents",
    kind: s.role,
    state,
    live: live(s),
    title: oneLine(s.title || s.task),
    depth: Math.max(0, s.depth - 1),
    ...(time ? { aside: time } : {}),
  }
}

function timeOf(s: SubagentInfo, now: number): string {
  const known = s.durationMs !== undefined || s.startedAt !== undefined
  return s.status !== "queued" && known ? elapsed(s, now) : ""
}

/** A sub-agent's details pane: its facts and the last lines of its reply (which reads its transcript). */
function subagentDetails(ctx: CommandContext, s: SubagentInfo, now: number, sep: string): TaskDetails {
  const state = agentStatusState(s)
  const why = s.error ?? s.note
  const facts: TaskFact[] = [
    {
      label: "State",
      value: [AGENT_STATUS_BADGES[state].label, timeOf(s, now), why].filter(Boolean).join(` ${sep} `),
      tone: s.error ? "error" : AGENT_STATUS_BADGES[state].role,
    },
    { label: "Role", value: s.model ? `${s.role} ${sep} ${s.model.provider}/${s.model.model}` : s.role },
    { label: "Usage", value: usageText(s, sep) },
    ...(s.persistent && s.turns !== undefined ? [{ label: "Turns", value: String(s.turns) }] : []),
    { label: "Id", value: s.id },
    { label: "Task", value: oneLine(s.task) },
  ]
  const latest = latestLines(ctx, s.id)
  return { facts, ...(latest.length ? { tail: { title: "Latest", lines: latest } } : {}) }
}

/** How long cached details stay while their sub-agent works; an ended one's stay until it changes. */
const DETAILS_MS = 1000

function keptEntry(w: KeptWorktreeInfo, now: number, home: string, sep: string): TaskEntry {
  const files = w.stat?.files ?? []
  const facts: TaskFact[] = [
    ...(w.title ? [{ label: "Sub-agent", value: w.role ?? "sub-agent" }] : []),
    {
      label: "Changes",
      value: w.stat ? formatStat(w.stat) : "not collected",
      tone: w.stat ? "text" : "muted",
    },
    ...files.slice(0, 6).map((f) => ({ label: "", value: f, tone: "muted" as const })),
    ...(files.length > 6 ? [{ label: "", value: `${files.length - 6} more`, tone: "dim" as const }] : []),
    { label: "Cleanup", value: keptWhen(w, now, sep), tone: w.expiring ? "warning" : "text" },
    { label: "Path", value: shortPath(w.dir, home) },
    ...(w.patch ? [{ label: "Patch", value: shortPath(w.patch, home) }] : []),
    { label: "Id", value: w.name },
  ]
  return {
    id: w.name,
    tab: "worktrees",
    kind: "worktree",
    live: false,
    title: w.title ?? w.name,
    aside: w.stat ? `+${w.stat.insertions} -${w.stat.deletions}` : "?",
    ...(w.expiring ? { warn: true } : {}),
    facts,
  }
}

/**
 * This session's sub-agents and the worktrees sub-agents kept in this repository, as entries
 * of the tasks hub: Enter opens a sub-agent's live view, p prints its transcript, x stops it;
 * a kept worktree is reviewed over its diff, or merged, kept or discarded at once.
 */
export function agentTasks(ctx: CommandContext, opts: AgentTasksOptions = {}): TasksSource {
  const home = opts.homeDir ?? os.homedir()
  const clock = opts.now ?? Date.now
  const worktrees = opts.worktrees
  let kept: KeptWorktreeInfo[] = []
  /** Details by sub-agent: gathered again when it changes, or each second while it works. */
  const cache = new Map<string, { key: string; at: number; details: TaskDetails }>()
  const find = (id: string) => kept.find((w) => w.name === id)
  const subagent = (id: string) => ctx.session.subagents().find((s) => s.id === id)
  const refresh = async () => {
    kept = (await worktrees?.list()) ?? []
  }
  /** Runs an action on a kept worktree, then reloads the list so the hub shows what is left. */
  const onKept = async (id: string, act: (w: KeptWorktreeInfo) => Promise<TaskOutcome>) => {
    const w = find(id)
    if (!w || !worktrees) return { text: `The worktree ${id} is no longer kept.`, level: "warning" as const }
    try {
      return await act(w)
    } finally {
      await refresh().catch(() => {})
    }
  }
  return {
    entries() {
      const now = clock()
      const sep = ctx.glyphs?.().separator ?? "·"
      return [
        ...ctx.session.subagents().map((s) => subagentEntry(s, now)),
        ...kept.map((w) => keptEntry(w, now, home, sep)),
      ]
    },
    details(id) {
      const s = subagent(id)
      if (!s) return undefined
      const now = clock()
      const key = [s.status, s.turns, s.usage.input, s.usage.output, s.note, s.error, s.durationMs].join("|")
      const hit = cache.get(id)
      if (hit && hit.key === key && (!live(s) || now - hit.at < DETAILS_MS)) return hit.details
      const details = subagentDetails(ctx, s, now, ctx.glyphs?.().separator ?? "·")
      cache.set(id, { key, at: now, details })
      return details
    },
    refresh,
    view: (id) => (subagent(id) ? { kind: "subagent", data: { sessionId: id } } : undefined),
    print(id) {
      const list = ctx.session.subagents()
      const s = list.find((x) => x.id === id)
      if (s) return subagentTranscriptText(s, ctx.session.subagentMessages(s.id) ?? [], list)
      const w = find(id)
      return w ? keptWorktreesText([w], clock(), home) : undefined
    },
    async stop(ids) {
      const list = ctx.session.subagents()
      const targets = ids.flatMap((id) => list.filter((s) => s.id === id && live(s)))
      const stopped = targets.filter((s) => ctx.session.stopSubagent(s.id))
      if (!stopped.length) return { text: "No sub-agent is running." }
      const names = stopped.map((s) => `${s.title} (${s.role} ${s.id})`)
      return stopped.length === 1
        ? { text: `Stopped ${names[0]}.` }
        : { text: `Stopped ${stopped.length} sub-agents: ${names.join(", ")}.` }
    },
    async review(id) {
      const w = find(id)
      if (!w || !worktrees) return
      try {
        await reviewKept(ctx, worktrees, w)
      } finally {
        await refresh().catch(() => {})
      }
    },
    merge: (id) => onKept(id, (w) => mergeKept(worktrees!, w)),
    keep: (id) => onKept(id, (w) => keepKept(worktrees!, w, clock())),
    discard: (id) => onKept(id, (w) => discardKept(worktrees!, w)),
  }
}
