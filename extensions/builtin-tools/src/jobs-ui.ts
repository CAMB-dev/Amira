import { homedir } from "node:os"
import { sep } from "node:path"
import type {
  AgentStatusState,
  BackgroundJobInfo as JobInfo,
  BackgroundJobRegistry as JobRegistry,
} from "@amira/api"
import {
  type BackgroundJobDetails,
  clip,
  clipMiddle,
  type ExtensionAPI,
  formatElapsed,
  hostBackgroundJobs,
  type JobListDetails,
  type PanelDefinition,
  plural,
  type TaskDetails,
  type TaskEntry,
  type TaskFact,
  type TasksSource,
  type ToolLine,
  type ToolPresenter,
  type ViewControl,
  type ViewDefinition,
  type ViewKey,
} from "@amira/api"
import {
  configureJobs,
  endReported,
  endText,
  type JobOutputParams,
  type JobStopParams,
  STOP_GRACE_MS,
  watchJobEnds,
} from "./jobs.ts"
import { NOT_CONTAINED_WARNING } from "./shell-notes.ts"
import { registerTasks, tasksPanel } from "./tasks-ui.ts"

/**
 * Background jobs for the user: the unified tasks panel, their entries in the tasks hub
 * (/tasks) with a live view on each, a notice when one ends on its own, and the clean-up: a
 * sub-agent's jobs stop when it ends, and every job when Amira exits.
 */

export const JOB_VIEW = "background-job"
/** Output lines the job view and a printed job show at most. */
const VIEW_LINES = 500
const PRINT_LINES = 40
/** Output alone redraws the screen at most this often (for the panel's last line and times). */
const OUTPUT_RENDER_MS = 1000

const isLive = (j: JobInfo) => j.status === "running" || j.status === "starting"

/** How it is doing: "running 3m 12s", "exited with code 1 after 4s". */
export function jobState(job: JobInfo, now: number): string {
  const time = formatElapsed((job.endedAt ?? now) - job.startedAt)
  return isLive(job) ? `running ${time}` : `${endText(job)} after ${time}`
}

/** The last line of output that is not blank, or "" (for one-line summaries). */
export function lastLine(registry: JobRegistry, id: string): string {
  const lines = registry.tail(id, 2000).split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i--) {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: escape sequences would garble a summary
    const text = lines[i]!.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").trim()
    if (text) return text
  }
  return ""
}

const jobStatusState = (job: JobInfo): AgentStatusState =>
  isLive(job)
    ? "working"
    : job.status === "exited"
      ? job.exitCode === 0
        ? "done"
        : "failed"
      : job.status === "failed"
        ? "failed"
        : "stopped"

/** "job1 · running 3m 12s · npm run dev", as lists show a job. */
export function jobRow(job: JobInfo, now: number, commandCells = 60, separator = "·", more = "…"): string {
  return `${job.id} ${separator} ${jobState(job, now)} ${separator} ${clip(job.command.replace(/\s+/g, " ").trim(), commandCells, more)}`
}

/** The jobs-only entry point for the unified tasks panel; folded, only its summary shows. */
export function jobsPanel(registry: JobRegistry): PanelDefinition {
  return tasksPanel(registry)
}

/** The output of one job as lines: its end, with how much came before. */
function outputLines(registry: JobRegistry, id: string, max: number, more = "…"): ToolLine[] {
  const out = registry.output(id)
  const lines = out.text.replace(/\r?\n$/, "").split(/\r?\n/)
  if (!out.text) return [{ kind: "muted", text: "(no output yet)" }]
  const shown = lines.slice(-max)
  const earlier = lines.length - shown.length
  return [
    ...(earlier || out.from > 0
      ? [
          {
            kind: "muted" as const,
            text: `${more} earlier output${earlier ? `: ${plural(earlier, "line")}` : ""} not shown`,
          },
        ]
      : []),
    ...shown.map((text) => ({ kind: "text" as const, text })),
  ]
}

/** A path for one row: the home directory as ~, the middle cut when it is still too long. */
function shortPath(path: string, cells: number, more: string): string {
  const home = homedir()
  const short =
    home && (path === home || path.startsWith(`${home}${sep}`)) ? `~${path.slice(home.length)}` : path
  return clipMiddle(short, Math.max(1, cells), more)
}

/** The job's facts under the view's title: its state, process, working directory and log. */
function headerLines(
  job: JobInfo,
  now: number,
  width = Number.POSITIVE_INFINITY,
  more = "…",
  separator = "·",
): ToolLine[] {
  const pid = job.pid !== undefined ? ` ${separator} pid ${job.pid}` : ""
  return [
    {
      kind: isLive(job) ? "accent" : job.status === "exited" && job.exitCode === 0 ? "success" : "warning",
      text: `${jobState(job, now)}${pid}`,
    },
    // One row: "in" stays with its directory instead of wrapping onto a row of its own.
    { kind: "muted", text: `in ${shortPath(job.cwd, width - 3, more)}` },
    ...(job.logPath
      ? [{ kind: "muted" as const, text: `log: ${shortPath(job.logPath, width - 5, more)}` }]
      : []),
  ]
}

/** The live view on one job: its output as it grows, x to stop it, p to print it. */
export function jobView(registry: JobRegistry): ViewDefinition<{ id: string }> {
  let shownId: string | undefined
  return {
    kind: JOB_VIEW,
    title: ({ id }, opts) => {
      shownId = id
      const job = registry.get(id)
      const separator = opts.glyphs?.separator ?? "·"
      return job ? `${job.id} ${separator} ${job.command.replace(/\s+/g, " ").trim()}` : id
    },
    header: ({ id }, opts) => {
      shownId = id
      const job = registry.get(id)
      if (job && isLive(job)) opts.requestRefresh?.(1000)
      return job
        ? headerLines(job, opts.now, opts.width, opts.glyphs?.more, opts.glyphs?.separator)
        : [{ kind: "muted", text: "This job is no longer kept." }]
    },
    render: ({ id }, opts) =>
      registry.get(id) ? outputLines(registry, id, VIEW_LINES, opts.glyphs?.more) : [],
    get keys() {
      const job = shownId ? registry.get(shownId) : undefined
      return [
        ...(job && isLive(job)
          ? [
              {
                key: "x",
                label: "stop",
                async run({ id }: { id: string }, view: ViewControl) {
                  const target = registry.get(id)
                  if (!target || !isLive(target)) return
                  if (
                    !(await view.confirm(
                      `Stop ${target.id}? (${clip(target.command.replace(/\s+/g, " ").trim(), 60)})`,
                      { yes: "stops it", no: "keeps it running" },
                    ))
                  )
                    return
                  await registry.stop(id, STOP_GRACE_MS)
                  view.requestRender()
                },
              } satisfies ViewKey<{ id: string }>,
            ]
          : []),
        ...(job
          ? [
              {
                key: "p",
                label: "print",
                run({ id }: { id: string }, view: ViewControl) {
                  const target = registry.get(id)
                  if (!target) return
                  view.close()
                  view.print(jobText(registry, target))
                },
              } satisfies ViewKey<{ id: string }>,
            ]
          : []),
      ]
    },
  }
}

/** A job as `p` prints it: its row, facts and the end of its output. */
export function jobText(registry: JobRegistry, job: JobInfo, now = Date.now()): string {
  return [
    jobRow(job, now, 200),
    ...headerLines(job, now)
      .slice(1)
      .map((l) => l.text),
    "",
    ...outputLines(registry, job.id, PRINT_LINES).map((l) => l.text),
  ].join("\n")
}

/** The last lines of output that are not blank, escape sequences left out. */
function lastLines(registry: JobRegistry, id: string, max: number): string[] {
  return (
    registry
      .tail(id, 4000)
      .split(/\r?\n/)
      // biome-ignore lint/suspicious/noControlCharactersInRegex: escape sequences would garble the pane
      .map((line) => line.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").trimEnd())
      .filter((line) => line.trim())
      .slice(-max)
  )
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim()

/** The glyphs the hub's job details use; the theme's, so ASCII themes stay ASCII. */
export interface JobGlyphs {
  separator: string
  more: string
}

/** A job or monitor as a row of the tasks hub: read on every redraw, so no output is read. */
function jobEntry(job: JobInfo, now: number): TaskEntry {
  const described = typeof job.meta.description === "string" ? oneLine(job.meta.description) : ""
  return {
    id: job.id,
    tab: "jobs",
    kind: job.kind === "monitor" ? "monitor" : "job",
    state: jobStatusState(job),
    live: isLive(job),
    title: described || oneLine(job.command),
    aside: formatElapsed((job.endedAt ?? now) - job.startedAt),
  }
}

/** A job's details pane: its command, state, directory and log, then the end of its output. */
function jobDetailsPane(registry: JobRegistry, job: JobInfo, now: number, g: JobGlyphs): TaskDetails {
  const described = typeof job.meta.description === "string" ? oneLine(job.meta.description) : ""
  const command = oneLine(job.command)
  const latest = lastLines(registry, job.id, 6)
  const facts: TaskFact[] = [
    ...(described && described !== command ? [{ label: "Command", value: command }] : []),
    {
      label: "State",
      value: `${jobState(job, now)}${job.pid !== undefined && isLive(job) ? ` ${g.separator} pid ${job.pid}` : ""}`,
      tone: isLive(job) ? "accent" : job.status === "exited" && job.exitCode === 0 ? "success" : "warning",
    },
    { label: "In", value: shortPath(job.cwd, 200, g.more) },
    ...(job.logPath ? [{ label: "Log", value: shortPath(job.logPath, 200, g.more) }] : []),
    { label: "Id", value: job.id },
  ]
  return { facts, tail: { title: "Latest output", lines: latest.length ? latest : ["(no output yet)"] } }
}

/** How long a running job's details (its output's tail) are reused before being read again. */
const DETAILS_MS = 1000

/**
 * The background jobs and monitors as entries of the tasks hub: Enter opens a job's live
 * output, p prints its end, x stops it.
 */
export function jobTasks(
  registry: JobRegistry,
  now: () => number = Date.now,
  glyphs: () => JobGlyphs = () => ({ separator: "·", more: "…" }),
): TasksSource {
  const cache = new Map<string, { key: string; at: number; details: TaskDetails }>()
  return {
    entries: () => {
      const t = now()
      return registry.list().map((job) => jobEntry(job, t))
    },
    details(id) {
      const job = registry.get(id)
      if (!job) return undefined
      const t = now()
      const key = `${job.status}|${job.exitCode}|${job.endedAt}`
      const hit = cache.get(id)
      if (hit && hit.key === key && (!isLive(job) || t - hit.at < DETAILS_MS)) return hit.details
      const details = jobDetailsPane(registry, job, t, glyphs())
      cache.set(id, { key, at: t, details })
      return details
    },
    view: (id) => (registry.get(id) ? { kind: JOB_VIEW, data: { id } } : undefined),
    print(id) {
      const job = registry.get(id)
      return job ? jobText(registry, job, now()) : undefined
    },
    async stop(ids) {
      const live = ids.flatMap((id) => {
        const job = registry.get(id)
        return job && isLive(job) ? [job] : []
      })
      if (!live.length) return { text: "No background job is running." }
      const ended = await Promise.all(live.map((job) => registry.stop(job.id, STOP_GRACE_MS)))
      const lingering = ended.filter(isLive)
      if (live.length === 1)
        return lingering.length
          ? { text: `${live[0]!.id} was told to stop but has not exited yet.`, level: "warning" }
          : { text: `Stopped ${live[0]!.id}.` }
      return {
        text: `Stopped ${plural(live.length, "background job")} (${live.map((j) => j.id).join(", ")}).${lingering.length ? ` ${lingering.map((j) => j.id).join(", ")} ${lingering.length === 1 ? "has" : "have"} not exited yet.` : ""}`,
        ...(lingering.length ? { level: "warning" as const } : {}),
      }
    },
  }
}

const str = (v: unknown) => (typeof v === "string" ? v : "")

function jobDetails<D>(result: { details?: unknown }, key: string): D | undefined {
  const d = result.details
  return d && typeof d === "object" && key in d ? (d as D) : undefined
}

/** "running", "exit 1", "stopped": a job's state in a tool call's result line. */
function shortState(d: BackgroundJobDetails): string {
  if (d.status === "running" || d.status === "starting") return "running"
  if (d.status === "exited") return d.exitCode === 0 ? "exited" : `exit ${d.exitCode}`
  return d.status
}

const DROPPED_NOTE = /^\[\d+ earlier characters are left out.*\]$/
const POLL_NOTE =
  "Nothing new again. Do not poll: pass wait_for (and a timeout) to wait for the line you expect, or continue with other work."
const JOB_STATUS_SENTENCE =
  /^Job \S+ (?:is running \(.*\)|exited with code -?\d+|was stopped|was killed.*|failed to start: .*|was lost: .*)\.$/
const JOB_WAIT_SENTENCE =
  /^(?:Matched: .*|No line matched \/.*\/ within \d+ ms\.|The job ended before a line matched\.|The wait was aborted\.)$/

const outputBody = (text: string, detail: string, max = 3): ToolLine[] => {
  const parts = text.split("\n\n")
  // Strip only the exact trailing paragraphs job_output adds after the output, preserving blank lines inside output.
  if (parts.at(-1) === NOT_CONTAINED_WARNING) parts.pop()
  if (parts.at(-1) === POLL_NOTE) parts.pop()
  if (parts.length > 1 && JOB_STATUS_SENTENCE.test(parts.at(-1)!)) parts.pop()
  if (parts.length > 1 && JOB_WAIT_SENTENCE.test(parts.at(-1)!)) parts.pop()
  const dropped = parts.length > 1 && DROPPED_NOTE.test(parts[0]!) ? parts.shift() : undefined
  const bodyText = parts.join("\n\n")
  const lines = bodyText ? bodyText.split("\n") : []
  if (detail === "full") {
    return [
      ...(dropped ? [{ kind: "muted" as const, text: dropped }] : []),
      ...lines.map((t) => ({ kind: "code" as const, text: t })),
    ]
  }
  if (detail !== "summary") return []
  const tail = lines.filter((l) => l.trim() && l !== "(no new output)").slice(-max)
  return tail.map((t) => ({ kind: "code", text: t }))
}

export const jobOutputPresenter: ToolPresenter<JobOutputParams, BackgroundJobDetails> = {
  // Not "Read": a job's output is checked, not a file read, and is never grouped with reads.
  verbs: { past: "Checked", running: "Checking" },
  summary: (args) => `${str(args.job_id)}${args.wait_for ? ` · wait for /${str(args.wait_for)}/` : ""}`,
  result(call) {
    const d = jobDetails<BackgroundJobDetails>(call.result, "jobId")
    if (!d) return undefined
    const matched = d.waited === "match" ? "matched · " : d.waited === "timeout" ? "no match · " : ""
    return `${matched}${d.outputLines ? plural(d.outputLines, "new line") : "nothing new"} · ${shortState(d)}`
  },
  body: (call, { detail }) => (call.result.isError ? [] : outputBody(call.text, detail)),
}

export const jobStopPresenter: ToolPresenter<JobStopParams, BackgroundJobDetails> = {
  verbs: { past: "Stopped", running: "Stopping" },
  summary: (args) => str(args.job_id),
  result(call) {
    const d = jobDetails<BackgroundJobDetails>(call.result, "jobId")
    return d ? shortState(d) : undefined
  },
  body: () => [],
}

export const jobListPresenter: ToolPresenter<Record<string, never>, JobListDetails> = {
  verbs: { past: "Listed", running: "Listing" },
  summary: () => "",
  result(call) {
    const d = jobDetails<JobListDetails>(call.result, "jobs")
    if (!d) return call.text.startsWith("No background") ? "none" : undefined
    const live = d.jobs.filter((j) => j.status === "running" || j.status === "starting").length
    return `${plural(d.jobs.length, "job")}${live ? ` · ${live} running` : ""}`
  },
  body: (call, { detail }) =>
    detail === "full" ? call.text.split("\n").map((text) => ({ kind: "text" as const, text })) : [],
}

/** Subscriptions of the extension loaded last; a reload replaces them. */
const unsubscribe: (() => void)[] = []

/** The registry registerJobs watches, for presenters drawing a background start as it goes on. */
let watched: JobRegistry | undefined

/** A job's live state; undefined for one this process does not run (a resumed session's). */
export function liveJobInfo(id: string): JobInfo | undefined {
  return watched?.get(id)
}

/**
 * Adds everything above to the extension's registrations and starts the clean-up, for the
 * jobs in `registry` (the host's view by default; tests pass another without changing the tools').
 */
export function registerJobs(api: ExtensionAPI, registry: JobRegistry = hostBackgroundJobs()): void {
  for (const off of unsubscribe.splice(0)) off()
  watched = registry
  configureJobs(api.settings.backgroundJobs, registry)
  let lastOutputRender = 0
  unsubscribe.push(
    watchJobEnds(registry),
    registry.subscribe(({ type, job }) => {
      if (type === "output") {
        const now = Date.now()
        if (now - lastOutputRender < OUTPUT_RENDER_MS) return
        lastOutputRender = now
      }
      // A job a session started reports its end in that session's notice: only once.
      if (type === "end" && !job.stopRequested && !endReported(job)) {
        const failed = job.status === "failed" || job.exitCode !== 0
        api.notify(`Background job ${job.id} ${endText(job)}: ${job.command}`, failed ? "warning" : "info")
      }
      api.requestRender()
    }),
  )
  registerTasks(api, registry)
  api.registerView(jobView(registry))
  // The session host stops a sub-agent's jobs when its owner ends.
  // Every job ends with Amira: asked to stop first, killed when the exit cannot wait longer.
  api.onExit(async (signal) => {
    if (!registry.running().length) return
    const onAbort = () => void registry.stopAll(() => true, 0)
    signal.addEventListener("abort", onAbort, { once: true })
    try {
      await registry.stopAll(() => true, STOP_GRACE_MS)
    } finally {
      signal.removeEventListener("abort", onAbort)
    }
  })
}
