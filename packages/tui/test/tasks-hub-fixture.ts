import type { Extension, TaskEntry, TaskOutcome, TasksSource } from "@amira/api"
import { JobRegistry } from "@amira/proc"
import { agentTasks } from "../../../extensions/agent/src/agent-tasks.ts"
import { subagentView } from "../../../extensions/agent/src/subagent-view.ts"
import { registerJobs } from "../../../extensions/builtin-tools/src/jobs-ui.ts"

/** The sub-agent viewer and `/view-subagent <id>`, which opens it on that sub-agent. */
export const subagentViewer: Extension = (api) => {
  api.registerView(subagentView(api))
  api.registerCommand({
    name: "view-subagent",
    description: "Open a sub-agent's view (test)",
    run: (args, ctx) => {
      const id = args.trim() || ctx.session.subagents().at(-1)?.id
      if (!id || !ctx.openView?.({ kind: "subagent", data: { sessionId: id } })) ctx.print("No sub-agents.")
    },
  })
}

/** The tasks hub as the builtin tools and the agent extension provide it, over no real jobs. */
export const tasksHub: Extension = (api) => {
  registerJobs(api, new JobRegistry({ start: () => ({ stop: () => {} }) }))
  api.provideService("agent.tasks", (ctx) => agentTasks(ctx))
  api.registerView(subagentView(api))
}

/** A sub-agent, a nested one, a finished and a failed one, two jobs, a monitor and two kept worktrees. */
export function sampleEntries(): TaskEntry[] {
  return [
    {
      id: "s_7f3a21c4",
      tab: "agents",
      kind: "explorer",
      state: "working",
      live: true,
      title: "Trace the request handler",
      aside: "1m 12s",
      facts: [
        { label: "State", value: "working · 1m 12s", tone: "accent" },
        { label: "Role", value: "explorer · mock/big" },
        { label: "Usage", value: "18.2k tok · $0.0400" },
        { label: "Id", value: "s_7f3a21c4" },
        { label: "Task", value: "Trace how an HTTP request reaches its handler in src/server." },
      ],
      tail: { title: "Latest", lines: ["The request passes four middlewares before the router."] },
    },
    {
      id: "s_b19e0d55",
      tab: "agents",
      kind: "reviewer",
      state: "queued",
      live: true,
      title: "Check the retry tests",
      depth: 1,
    },
    {
      id: "s_0c44aa10",
      tab: "agents",
      kind: "coder",
      state: "done",
      live: false,
      title: "Fix parser edge cases",
      aside: "3m 05s",
    },
    {
      id: "s_9e2b7710",
      tab: "agents",
      kind: "agent",
      state: "failed",
      live: false,
      title: "Summarize the changelog",
      aside: "21s",
    },
    {
      id: "job1",
      tab: "jobs",
      kind: "job",
      state: "working",
      live: true,
      title: "bun run dev --watch",
      aside: "12m 40s",
      facts: [{ label: "State", value: "running 12m 40s · pid 18244", tone: "accent" }],
      tail: { title: "Latest output", lines: ["VITE ready in 412 ms", "page reload src/server/router.ts"] },
    },
    {
      id: "job2",
      tab: "jobs",
      kind: "monitor",
      state: "working",
      live: true,
      title: "Watch app errors",
      aside: "4m 02s",
    },
    {
      id: "job3",
      tab: "jobs",
      kind: "job",
      state: "failed",
      live: false,
      title: "bun test packages/core",
      aside: "22s",
    },
    {
      id: "sa_41d0c2e9",
      tab: "worktrees",
      kind: "worktree",
      live: false,
      title: "Fix parser edge cases",
      aside: "+40 -3",
      facts: [{ label: "Changes", value: "3 files, +40 -3" }],
    },
    {
      id: "sa_1e0f3390",
      tab: "worktrees",
      kind: "worktree",
      live: false,
      title: "sa_1e0f3390",
      aside: "?",
      warn: true,
    },
  ]
}

export interface FakeSource extends TasksSource {
  calls: string[]
  list: TaskEntry[]
}

/** A source over `list` that records what it is asked to do. */
export function fakeSource(list: TaskEntry[] = sampleEntries()): FakeSource {
  const calls: string[] = []
  const done = (text: string): Promise<TaskOutcome> => Promise.resolve({ text })
  const source: FakeSource = {
    calls,
    list,
    entries: () => source.list,
    view: (id) =>
      id.startsWith("s_")
        ? { kind: "subagent", data: { sessionId: id } }
        : id.startsWith("job")
          ? { kind: "background-job", data: { id } }
          : undefined,
    print: (id) => {
      calls.push(`print ${id}`)
      return `printed ${id}`
    },
    stop: (ids) => {
      calls.push(`stop ${ids.join(",")}`)
      for (const id of ids) {
        const e = source.list.find((x) => x.id === id)
        if (e) Object.assign(e, { live: false, state: "stopped" })
      }
      return done(`Stopped ${ids.join(", ")}.`)
    },
    review: async (id) => {
      calls.push(`review ${id}`)
    },
    merge: (id) => {
      calls.push(`merge ${id}`)
      source.list = source.list.filter((e) => e.id !== id)
      return done(`Merged ${id}.`)
    },
    keep: (id) => {
      calls.push(`keep ${id}`)
      return done(`Keeping ${id}.`)
    },
    discard: (id) => {
      calls.push(`discard ${id}`)
      source.list = source.list.filter((e) => e.id !== id)
      return done(`Discarded ${id}.`)
    },
  }
  return source
}
