// The tasks hub's state: the tab, the cursor and scroll of each tab, the search, the details
// pane's focus and scroll, a question waiting for y, and the last message. Entries come from
// the source on every frame; the cursor follows an entry by id as rows move.
import type { TaskEntry, TasksSource, TasksTab } from "@amira/api"

export const TABS: readonly TasksTab[] = ["all", "agents", "jobs", "worktrees"]
export const TAB_LABELS: Record<TasksTab, string> = {
  all: "All",
  agents: "Agents",
  jobs: "Jobs",
  worktrees: "Worktrees",
}

export interface Section {
  title: string
  items: TaskEntry[]
}

export interface Confirm {
  question: string
  /** What y does: "stops it". */
  yes: string
  run(): void
}

export type Tone = "text" | "muted" | "accent" | "success" | "warning" | "error"

/** A kept worktree waits for review; every other entry is listed as live or finished. */
export const isWorktree = (e: TaskEntry) => e.tab === "worktrees"

export class TasksModel {
  readonly source: TasksSource
  tab: TasksTab
  showFinished = true
  focus: "list" | "details" = "list"
  /** The one-column layout shows the details as a page over the list. */
  page: "details" | undefined
  paneScroll = 0
  cursor: Record<TasksTab, string | undefined> = {
    all: undefined,
    agents: undefined,
    jobs: undefined,
    worktrees: undefined,
  }
  scroll: Record<TasksTab, number> = { all: 0, agents: 0, jobs: 0, worktrees: 0 }
  query: Record<TasksTab, string> = { all: "", agents: "", jobs: "", worktrees: "" }
  searching: TasksTab | undefined
  confirm: Confirm | undefined
  message: { text: string; tone: Tone } | undefined
  /** An action is running: what it is doing. */
  busy: string | undefined
  #entries: readonly TaskEntry[] = []
  #error: string | undefined

  constructor(source: TasksSource, tab: TasksTab = "all") {
    this.source = source
    this.tab = tab
    this.refresh()
  }

  /** Reads the entries again; a source that throws (its session is gone) leaves an error. */
  refresh(): void {
    try {
      this.#entries = this.source.entries()
      this.#error = undefined
    } catch (error) {
      this.#entries = []
      this.#error = error instanceof Error ? error.message : String(error)
    }
  }

  get error(): string | undefined {
    return this.#error
  }

  get entries(): readonly TaskEntry[] {
    return this.#entries
  }

  /** Every entry of a tab, the search and the finished filter aside. */
  all(tab: TasksTab): TaskEntry[] {
    return this.#entries.filter((e) => tab === "all" || e.tab === tab)
  }

  #matches(e: TaskEntry, tab: TasksTab): boolean {
    const q = this.query[tab].trim().toLowerCase()
    if (!q) return true
    return [e.title, e.kind, e.id].some((t) => t.toLowerCase().includes(q))
  }

  /** The tab's groups as listed: live, worktrees to review, finished. */
  sections(tab: TasksTab = this.tab): Section[] {
    const shown = this.all(tab).filter((e) => this.#matches(e, tab))
    const live = shown.filter((e) => !isWorktree(e) && e.live)
    const ended = shown.filter((e) => !isWorktree(e) && !e.live)
    const kept = shown.filter(isWorktree)
    const out: Section[] =
      tab === "worktrees"
        ? [{ title: "Kept with their changes", items: kept }]
        : [
            { title: "Live", items: live },
            ...(tab === "all" ? [{ title: "Worktrees to review", items: kept }] : []),
            ...(this.showFinished ? [{ title: "Finished", items: ended }] : []),
          ]
    return out.filter((s) => s.items.length)
  }

  rows(tab: TasksTab = this.tab): TaskEntry[] {
    return this.sections(tab).flatMap((s) => s.items)
  }

  /** The entry under the cursor; a cursor whose entry left falls to the first row. */
  current(): TaskEntry | undefined {
    const rows = this.rows()
    const at = rows.findIndex((e) => e.id === this.cursor[this.tab])
    if (at >= 0) return rows[at]
    const first = rows[0]
    this.cursor[this.tab] = first?.id
    return first
  }

  /** Live entries of the tab as listed (the search applies): what X stops. */
  live(): TaskEntry[] {
    return this.rows().filter((e) => e.live)
  }

  move(delta: number): void {
    const rows = this.rows()
    if (!rows.length) return
    const at = Math.max(
      0,
      rows.findIndex((e) => e.id === this.current()?.id),
    )
    const next = rows[Math.max(0, Math.min(rows.length - 1, at + delta))]
    if (next && next.id !== this.cursor[this.tab]) this.paneScroll = 0
    this.cursor[this.tab] = next?.id
  }

  moveTo(end: "first" | "last"): void {
    const rows = this.rows()
    this.cursor[this.tab] = (end === "first" ? rows[0] : rows.at(-1))?.id
    this.paneScroll = 0
  }

  switchTab(delta: number): void {
    const at = TABS.indexOf(this.tab)
    this.tab = TABS[(at + delta + TABS.length) % TABS.length]!
    this.focus = "list"
    this.page = undefined
    this.paneScroll = 0
  }

  toggleFinished(): void {
    this.showFinished = !this.showFinished
  }

  scrollPane(delta: number): void {
    this.paneScroll = Math.max(0, this.paneScroll + delta)
  }
}
