import {
  AGENT_STATUS_BADGES,
  type AgentStatusState,
  agentStatusState,
  type BackgroundJobInfo,
  type BackgroundJobRegistry,
  type CommandContext,
  type CommandDefinition,
  clip,
  type ExtensionAPI,
  formatElapsed,
  type PanelDefinition,
  type PanelLine,
  type PanelRenderOptions,
  padCells,
  plural,
  type SessionControl,
  type SubagentInfo,
  type TaskEntry,
  type TasksSource,
  type TasksTab,
  textCells,
  type ViewSegment,
} from "@amira/api"
import { jobTasks } from "./jobs-ui.ts"

interface Task {
  kind: "job" | "monitor" | "agent"
  id: string
  /** How the shared status badge shows it. */
  state: AgentStatusState
  startedAt?: number
  /** Set once it has ended, so its time stops there. */
  endedAt?: number
  label: string
  last: string
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim()
/** How often at most the output line a task shows moves on. */
const OUTPUT_REFRESH_MS = 1000

/** The last complete line of streamed text: the line still arriving is left out. */
function lastCompleteLine(text: string): string {
  const lines = text.split(/\r?\n/)
  lines.pop()
  for (let i = lines.length - 1; i >= 0; i--) {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: escape sequences would garble a summary
    const line = oneLine(lines[i]!.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, ""))
    if (line) return line
  }
  return ""
}
const liveAgent = (s: SubagentInfo) =>
  s.status === "running" || s.status === "queued" || s.status === "idle" || s.status === "paused"

function agentLast(session: SessionControl, id: string): string {
  const messages = session.subagentMessages(id) ?? []
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!
    if (message.role === "user") break
    const text = message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n")
    const last = text.split(/\r?\n/).findLast((l) => l.trim())
    if (last) return oneLine(last)
  }
  return ""
}

function jobKind(job: BackgroundJobInfo): "job" | "monitor" {
  return job.kind === "monitor" ? "monitor" : "job"
}

function tasks(
  registry: BackgroundJobRegistry,
  session?: SessionControl,
  streams?: Map<string, string>,
): Task[] {
  return [
    ...registry.running().map((job) => ({
      kind: jobKind(job),
      id: job.id,
      state: "working" as const,
      startedAt: job.startedAt,
      label: oneLine(typeof job.meta.description === "string" ? job.meta.description : job.command),
      last: lastCompleteLine(registry.tail(job.id, 2000)),
    })),
    ...(session
      ?.subagents()
      .filter(liveAgent)
      .map((agent) => ({
        kind: "agent" as const,
        id: agent.id,
        state: agentStatusState(agent),
        startedAt: agent.startedAt,
        label: oneLine(agent.title || agent.task),
        last: lastCompleteLine(streams?.get(agent.id) ?? "") || agentLast(session, agent.id),
      })) ?? []),
  ]
}

/** The task's name in lists: its id, and what it is when that is not a plain job. */
const taskName = (task: Task) => (task.kind === "monitor" ? `${task.id} monitor` : task.id)
const taskTime = (task: Task, now: number) =>
  task.startedAt === undefined ? "" : formatElapsed((task.endedAt ?? now) - task.startedAt)

/**
 * Row widths from which a field shows. The id needs about a 120-column terminal (the margins
 * and the panel frame take the rest); the label and the output need a few words each.
 */
const ID_MIN_ROW = 112
const LABEL_MIN = 12
const OUTPUT_MIN = 10
/**
 * Cells kept for the elapsed time when choosing the badge ("1m 20s"), so the choice does not
 * change as the clock ticks.
 */
const TIME_RESERVE = 6

interface RowLayout {
  word: boolean
  /** Cells of the badge and the gap after it. */
  head: number
  label: number
  time: number
  name: number
  output: boolean
}

/**
 * Columns shared by every row at this width, the fields by priority: badge, label, elapsed
 * time, latest output, id. A lower one gives way first; the label keeps its full length when
 * the row has room for it.
 */
function rowLayout(live: readonly Task[], opts: PanelRenderOptions): RowLayout {
  const { width, now } = opts
  // The host's badge is its symbol, a space and the label padded to 7; the fallback is the label.
  const wordHead = (opts.statusBadge ? 9 : 7) + 2
  const symbolHead = 2
  const labelMax = Math.max(1, ...live.map((task) => textCells(task.label)))
  const timeMax = Math.max(0, ...live.map((task) => textCells(taskTime(task, now))))
  const nameMax = Math.max(0, ...live.map((task) => textCells(taskName(task))))
  const anyOutput = live.some((task) => task.last)
  const fields = { time: timeMax ? timeMax + 2 : 0, name: width >= ID_MIN_ROW ? nameMax + 2 : 0 }
  const outputMin = anyOutput ? OUTPUT_MIN + 2 : 0
  // The word badge ("working") only while the whole label still fits beside it.
  const timeReserve = timeMax ? Math.max(timeMax, TIME_RESERVE) + 2 : 0
  const word = width - wordHead - timeReserve >= labelMax + outputMin
  const head = word ? wordHead : symbolHead
  if (head + Math.min(labelMax, LABEL_MIN) + fields.time + fields.name > width) fields.name = 0
  if (head + Math.min(labelMax, LABEL_MIN) + fields.time > width) fields.time = 0
  const labelRoom = () => Math.max(1, Math.min(labelMax, width - head - fields.time - fields.name))
  const outputRoom = () => width - head - labelRoom() - fields.time - fields.name
  // The id is the last to get room: it gives way to the output line.
  if (anyOutput && fields.name && outputRoom() < outputMin) fields.name = 0
  return {
    word,
    head,
    label: labelRoom(),
    time: fields.time ? timeMax : 0,
    name: fields.name ? nameMax : 0,
    output: anyOutput && outputRoom() >= outputMin,
  }
}

/** A panel row: the shared status badge, the label, elapsed time, the task id and its latest output line. */
function taskSegments(task: Task, opts: PanelRenderOptions, layout: RowLayout): ViewSegment[] {
  const more = opts.glyphs?.more ?? "…"
  const badge = AGENT_STATUS_BADGES[task.state]
  const head = layout.word
    ? (opts.statusBadge?.(task.state, { pad: true }) ?? [{ kind: badge.role, text: badge.label.padEnd(7) }])
    : (opts.statusBadge?.(task.state, { label: "" }) ?? [{ kind: badge.role, text: badge.symbol }])
  const gap = layout.word ? "  " : " "
  const label = clip(task.label, layout.label, more)
  const rawTime = taskTime(task, opts.now)
  const used =
    layout.head + layout.label + (layout.time ? layout.time + 2 : 0) + (layout.name ? layout.name + 2 : 0)
  const outputRoom = opts.width - used - 2
  const last = layout.output && task.last && outputRoom >= 4 ? clip(task.last, outputRoom, more) : ""
  return [
    ...head,
    {
      kind: "text",
      text: `${gap}${last || layout.time || layout.name ? padCells(label, layout.label) : label}`,
    },
    ...(layout.time ? [{ kind: "muted" as const, text: `  ${(rawTime || "-").padStart(layout.time)}` }] : []),
    ...(layout.name
      ? [{ kind: "muted" as const, text: `  ${padCells(taskName(task), last ? layout.name : 0)}` }]
      : []),
    ...(last ? [{ kind: "muted" as const, text: `  ${last}` }] : []),
  ]
}

/** Jobs, monitors and live sub-agents share one foldable live panel. */
export function tasksPanel(
  registry: BackgroundJobRegistry,
  session: () => SessionControl | undefined = () => undefined,
  streams?: Map<string, string>,
): PanelDefinition {
  /** The output line each task shows, and since when: it moves on at most once a second. */
  const shown = new Map<string, { text: string; at: number }>()
  const steady = (task: Task, now: number): Task => {
    const before = shown.get(task.id)
    if (before?.text && before.text !== task.last && now - before.at < OUTPUT_REFRESH_MS)
      return { ...task, last: before.text }
    if (!before || before.text !== task.last) shown.set(task.id, { text: task.last, at: now })
    return task
  }
  return {
    id: "background-jobs",
    order: 10,
    render(opts) {
      const live = tasks(registry, session(), streams).map((task) => steady(task, opts.now))
      for (const id of shown.keys()) if (!live.some((task) => task.id === id)) shown.delete(id)
      if (!live.length) return []
      const counts = (Object.keys(AGENT_STATUS_BADGES) as AgentStatusState[])
        .map((state) => {
          const count = live.filter((task) => task.state === state).length
          return count ? `${count} ${AGENT_STATUS_BADGES[state].label}` : ""
        })
        .filter(Boolean)
      const separator = ` ${opts.glyphs?.separator ?? "·"} `
      const lines: PanelLine[] = [
        {
          kind: "muted",
          text: ["Tasks", plural(live.length, "task"), ...counts, "/tasks to see or stop"].join(separator),
        },
      ]
      if (opts.collapsed) return lines
      const layout = rowLayout(live, opts)
      return [
        ...lines,
        ...live.map((task) => ({ kind: "segments" as const, parts: taskSegments(task, opts, layout) })),
      ]
    },
  }
}

/** The tab each command opens the hub on: /agents and /jobs are old names kept working. */
const HUB_COMMANDS = [
  { name: "tasks", tab: "all", hidden: false },
  { name: "agents", tab: "agents", hidden: true },
  { name: "jobs", tab: "jobs", hidden: true },
] as const

const HUB_TABS: { tab: Exclude<TasksTab, "all">; title: string }[] = [
  { tab: "agents", title: "Sub-agents" },
  { tab: "jobs", title: "Background jobs and monitors" },
  { tab: "worktrees", title: "Worktrees kept with their changes" },
]

/** What the hub lists, as plain text for frontends without it (print mode, RPC). */
export function tasksSummaryText(entries: readonly TaskEntry[], separator = "·"): string {
  if (!entries.length)
    return "Nothing in the background: no sub-agents, background jobs, monitors or kept worktrees."
  const groups = HUB_TABS.flatMap(({ tab, title }) => {
    const rows = entries.filter((e) => e.tab === tab)
    if (!rows.length) return []
    const width = Math.max(
      ...rows.map((e) => (e.state ? AGENT_STATUS_BADGES[e.state].label : "review").length),
    )
    return [
      `${title} (${rows.length})`,
      ...rows.map((e) => {
        const status = (e.state ? AGENT_STATUS_BADGES[e.state].label : "review").padEnd(width)
        const fields = [e.id, e.title, e.kind, e.aside].filter(Boolean).join(` ${separator} `)
        return `  ${"  ".repeat(e.depth ?? 0)}${status}  ${fields}`
      }),
    ]
  })
  return [
    ...groups,
    "Stopping, opening and reviewing these needs the interactive terminal UI: /tasks there.",
  ].join("\n")
}

/** The ids each source lists, so an action goes to the one that knows the entry. */
function owner(sources: readonly TasksSource[], id: string): TasksSource | undefined {
  return sources.find((s) => s.entries().some((e) => e.id === id))
}

/** One source over several: their entries one after another, each action to the entry's own. */
export function combineTasks(sources: readonly TasksSource[]): TasksSource {
  return {
    entries: () => sources.flatMap((s) => s.entries()),
    refresh: async () => {
      await Promise.all(sources.map((s) => s.refresh?.()))
    },
    view: (id) => owner(sources, id)?.view?.(id),
    print: (id) => owner(sources, id)?.print?.(id),
    async stop(ids) {
      const outcomes = []
      for (const source of sources) {
        const mine = ids.filter((id) => source.entries().some((e) => e.id === id))
        if (mine.length && source.stop) outcomes.push(await source.stop(mine))
      }
      if (!outcomes.length) return { text: "Nothing to stop." }
      return {
        text: outcomes.map((o) => o.text).join("\n"),
        ...(outcomes.some((o) => o.level === "warning") ? { level: "warning" as const } : {}),
      }
    },
    review: async (id, ctx) => owner(sources, id)?.review?.(id, ctx),
    merge: (id) => owner(sources, id)?.merge?.(id) ?? Promise.resolve({ text: `${id} is gone.` }),
    keep: (id) => owner(sources, id)?.keep?.(id) ?? Promise.resolve({ text: `${id} is gone.` }),
    discard: (id) => owner(sources, id)?.discard?.(id) ?? Promise.resolve({ text: `${id} is gone.` }),
  }
}

/**
 * /tasks: the tasks hub, one interactive place for sub-agents, background jobs, monitors and
 * the worktrees sub-agents kept. It takes no arguments: viewing, stopping, printing and
 * reviewing are keys inside it. /agents and /jobs open it on their tab and are left out of
 * completion and /help. Frontends without the hub get a plain-text summary.
 */
export function tasksCommands(
  registry: BackgroundJobRegistry,
  agents: (ctx: CommandContext) => TasksSource | undefined = () => undefined,
): CommandDefinition[] {
  return HUB_COMMANDS.map(({ name, tab, hidden }) => ({
    name,
    description: "Sub-agents, background jobs, monitors and kept worktrees: see, open, stop or review them",
    ...(hidden ? { hidden } : {}),
    async run(args, ctx) {
      if (args)
        ctx.print(
          `/${name} takes no arguments: the tasks hub is interactive, its keys open, print, stop and review.`,
        )
      const agentSource = agents(ctx)
      const separator = () => ctx.glyphs?.().separator ?? "·"
      const jobs = jobTasks(registry, Date.now, separator)
      const source = combineTasks([...(agentSource ? [agentSource] : []), jobs])
      await source.refresh?.()
      if (ctx.openTasks && (await ctx.openTasks(source, { tab }))) return
      ctx.print(tasksSummaryText(source.entries(), ctx.glyphs?.().separator))
    },
  }))
}

export function registerTasks(api: ExtensionAPI, registry: BackgroundJobRegistry): void {
  const streams = new Map<string, string>()
  let lastDeltaRender = 0
  api.registerPanel(tasksPanel(registry, () => api.session?.(), streams))
  for (const command of tasksCommands(registry, (ctx) => api.useService("agent.tasks")?.(ctx)))
    api.registerCommand(command)
  api.on("message.start", (e) => {
    if (e.parentSessionId !== undefined) streams.delete(e.sessionId)
  })
  api.on("message.delta", (e) => {
    if (e.parentSessionId === undefined || e.data.kind !== "text") return
    const text = `${streams.get(e.sessionId) ?? ""}${e.data.text}`
    streams.set(e.sessionId, text.slice(-2000))
    const now = Date.now()
    if (now - lastDeltaRender >= 250) {
      lastDeltaRender = now
      api.requestRender()
    }
  })
  api.on("message.end", (e) => {
    if (e.parentSessionId === undefined) return
    streams.delete(e.sessionId)
    api.requestRender()
  })
  api.on("subagent.start", () => api.requestRender())
  api.on("subagent.state", () => api.requestRender())
  api.on("subagent.end", (e) => {
    streams.delete(e.data.childSessionId)
    api.requestRender()
  })
  api.on("session.start", (e) => {
    if (e.parentSessionId === undefined) streams.clear()
  })
}
