// The extension manager's state: tabs, rows, ticks, search and filters, without drawing.
// Data comes from ExtensionAdmin (installed packages, the index); the batch runner reports into
// `batch`. Everything here is plain data so the renderer and tests read the same thing.
import type {
  AvailableExtension,
  ExtensionContents,
  ExtensionScope,
  ExtensionSettingsTarget,
  ExtensionStatusMetadata,
  ManagedExtension,
} from "@amira/api"
import type { Batch } from "./batch.ts"

export type Tab = "installed" | "browse" | "updates"
export const TABS: readonly Tab[] = ["installed", "browse", "updates"]
export const TAB_LABELS: Record<Tab, string> = {
  installed: "Installed",
  browse: "Browse",
  updates: "Updates",
}
export type ScopeFilter = "all" | ExtensionScope

/** One navigable row: an index entry, an installed package, or both. */
export interface Row {
  /** Unique within its tab: the name on Browse, `scope/name` for installed packages. */
  key: string
  name: string
  entry?: AvailableExtension
  installed?: ManagedExtension
  /** A standalone extension file with settings (not a package): only its settings open. */
  standalone?: ExtensionSettingsTarget
}

const AWAY = "Ticked, not in results"

export type ListItem = { group: string } | { row: Row; ticked: boolean }

export interface ManagerData {
  apiVersion: string
  cwd: string
  installed: ManagedExtension[]
  /** The whole index; undefined while it loads or when it could not be loaded. */
  index?: AvailableExtension[]
  indexError?: string
  /** Standalone files with declared settings. */
  standalone?: ExtensionSettingsTarget[]
}

export const rowKey = (p: { name: string; scope: ExtensionScope }) => `${p.scope}/${p.name}`

/** Whether `version` (plain semver) satisfies the index or manifest `engine` range. */
export function compatible(engine: string | undefined, version: string): boolean {
  if (!engine) return true
  try {
    return Bun.semver.satisfies(version, engine)
  } catch {
    return false
  }
}

/** Whether a range asks for an Amira newer than `version` (rather than an older one). */
export function needsNewer(engine: string, version: string): boolean {
  const min = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(engine)
  if (!min) return true
  const floor = `${min[1]}.${min[2]}.${min[3] ?? "0"}`
  return Bun.semver.order(floor, version) > 0
}

/** The index version when it is higher than the installed one (both valid semver). */
export function updateOf(p: ManagedExtension, index: readonly AvailableExtension[] | undefined) {
  const e = index?.find((a) => a.name === p.name)
  if (!e || !Bun.semver.satisfies(e.version, "*") || !Bun.semver.satisfies(p.version, "*")) return undefined
  return Bun.semver.order(e.version, p.version) > 0 ? e : undefined
}

/** `[experimental]`, or `[exp]` where a column is narrow. */
export function statusBadge(value: ExtensionStatusMetadata | undefined, narrow: boolean): string {
  switch (value?.status) {
    case "experimental":
      return narrow ? "[exp]" : "[experimental]"
    case "wip":
      return "[wip]"
    case "deprecated":
      return narrow ? "[dep]" : "[deprecated]"
    default:
      return ""
  }
}

/** Entries whose name, description or tags contain every word of the query, as `/ext search`. */
export function matches(e: { name: string; description: string; tags?: string[] }, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const hay = [e.name, e.description, ...(e.tags ?? [])].join(" ").toLowerCase()
  return words.every((w) => hay.includes(w))
}

export interface Confirm {
  question: string
  yes: string
  run(): void
}

export class ManagerModel {
  data: ManagerData
  tab: Tab
  readonly cursor: Record<Tab, string | undefined> = {
    installed: undefined,
    browse: undefined,
    updates: undefined,
  }
  readonly ticks: Record<Tab, Set<string>> = { installed: new Set(), browse: new Set(), updates: new Set() }
  /** The list's first visible line, per tab. */
  readonly scroll: Record<Tab, number> = { installed: 0, browse: 0, updates: 0 }
  query: Record<"installed" | "browse", string> = { installed: "", browse: "" }
  /** Typing goes to the search of this tab. */
  searching: "installed" | "browse" | undefined
  tag: string | undefined
  installScope: ExtensionScope = "user"
  scopeFilter: ScopeFilter = "all"
  /** The details pane has the keys (two-pane layout). */
  focus: "list" | "details" = "list"
  /** A full page over the list (one-column layout). */
  page: "details" | "progress" | undefined
  confirm: Confirm | undefined
  message: { text: string; tone: "muted" | "warning" | "error" } | undefined
  batch: Batch | undefined
  /** The user has moved on from a finished batch: the pane shows details again. */
  batchSeen = false
  /** The details or progress pane's first line; undefined starts at the top (or follows a batch). */
  paneScroll: number | undefined
  /** Where the pane was last drawn from, so scrolling starts there. */
  paneTop = 0
  /** What the pane last showed (a row's details, or the batch): showing another starts at the top. */
  paneOf: string | undefined
  readonly #contents = new Map<string, ExtensionContents | undefined>()
  #contentsOf: ((p: ManagedExtension) => ExtensionContents | undefined) | undefined

  constructor(data: ManagerData, contentsOf?: (p: ManagedExtension) => ExtensionContents | undefined) {
    this.data = data
    this.#contentsOf = contentsOf
    this.tab = data.installed.length ? "installed" : "browse"
  }

  setInstalled(installed: ManagedExtension[]): void {
    this.data = { ...this.data, installed }
    this.#contents.clear()
    for (const tab of ["installed", "updates"] as const) {
      const keys = new Set(this.rows(tab).map((r) => r.key))
      for (const k of this.ticks[tab]) if (!keys.has(k)) this.ticks[tab].delete(k)
    }
  }

  setIndex(index: AvailableExtension[] | undefined, error?: string): void {
    this.data = { ...this.data, index, ...(error ? { indexError: error } : {}) }
    if (index) delete this.data.indexError
  }

  contents(p: ManagedExtension): ExtensionContents | undefined {
    const key = rowKey(p)
    if (!this.#contents.has(key)) {
      let value: ExtensionContents | undefined
      try {
        value = this.#contentsOf?.(p)
      } catch {
        value = undefined
      }
      this.#contents.set(key, value)
    }
    return this.#contents.get(key)
  }

  installedNamed(name: string): ManagedExtension | undefined {
    const all = this.data.installed.filter((p) => p.name === name)
    return all.find((p) => !p.shadowed) ?? all[0]
  }

  entryNamed(name: string): AvailableExtension | undefined {
    return this.data.index?.find((e) => e.name === name)
  }

  updates(): ManagedExtension[] {
    return this.data.installed.filter((p) => updateOf(p, this.data.index))
  }

  /** Every tag of the index, most used first. */
  tags(): string[] {
    const counts = new Map<string, number>()
    for (const e of this.data.index ?? [])
      for (const t of e.tags ?? []) if (t !== "experimental") counts.set(t, (counts.get(t) ?? 0) + 1)
    return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([t]) => t)
  }

  #inScope(p: ManagedExtension): boolean {
    return this.scopeFilter === "all" || p.scope === this.scopeFilter
  }

  #installedRow(p: ManagedExtension): Row {
    return { key: rowKey(p), name: p.name, installed: p, ...this.#entry(p.name) }
  }

  #entry(name: string): { entry?: AvailableExtension } {
    const entry = this.entryNamed(name)
    return entry ? { entry } : {}
  }

  /** Browse: the index rows the search and tag let through. */
  results(): Row[] {
    return (this.data.index ?? [])
      .filter((e) => matches(e, this.query.browse) && (!this.tag || (e.tags ?? []).includes(this.tag)))
      .map((e) => {
        const p = this.installedNamed(e.name)
        return { key: e.name, name: e.name, entry: e, ...(p ? { installed: p } : {}) }
      })
  }

  /** The list of a tab: groups and rows, in screen order. */
  items(tab: Tab = this.tab): ListItem[] {
    const ticks = this.ticks[tab]
    const item = (row: Row): ListItem => ({ row, ticked: ticks.has(row.key) })
    if (tab === "browse") {
      const results = this.results()
      const shown = new Set(results.map((r) => r.key))
      const away = [...ticks].filter((k) => !shown.has(k))
      const out: ListItem[] = results.map(item)
      if (away.length) {
        out.push({ group: AWAY })
        for (const name of away) {
          const entry = this.entryNamed(name)
          const p = this.installedNamed(name)
          if (entry) out.push(item({ key: name, name, entry, ...(p ? { installed: p } : {}) }))
        }
      }
      return out
    }
    if (tab === "updates") {
      const all = this.updates()
      const out = all.filter((p) => this.#inScope(p)).map((p) => item(this.#installedRow(p)))
      const away = all.filter((p) => !this.#inScope(p) && ticks.has(rowKey(p)))
      if (away.length) out.push({ group: AWAY }, ...away.map((p) => item(this.#installedRow(p))))
      return out
    }
    const out: ListItem[] = []
    const shown = new Set<string>()
    for (const scope of ["user", "project"] as const) {
      const all = this.data.installed.filter((p) => p.scope === scope)
      const listed = all.filter((p) => this.#inScope(p) && matches(p, this.query.installed))
      if (!listed.length) continue
      out.push({
        group: scope === "user" ? `User · ${all.length}` : `Project · ${this.data.cwd} · ${all.length}`,
      })
      for (const p of listed) {
        shown.add(rowKey(p))
        out.push(item(this.#installedRow(p)))
      }
    }
    const fileRow = (t: ExtensionSettingsTarget): Row => ({
      key: `standalone/${t.identity}`,
      name: t.name,
      standalone: t,
    })
    const files = (this.data.standalone ?? []).filter(
      (t) =>
        this.scopeFilter === "all" && matches({ name: t.name, description: t.source }, this.query.installed),
    )
    if (files.length) {
      out.push({ group: `Standalone · ${files.length}` })
      for (const t of files) {
        shown.add(fileRow(t).key)
        out.push(item(fileRow(t)))
      }
    }
    // Ticks the search or scope filter hides still count: list them, as Browse does.
    const away = [
      ...this.data.installed.map((p) => this.#installedRow(p)),
      ...(this.data.standalone ?? []).map(fileRow),
    ].filter((r) => ticks.has(r.key) && !shown.has(r.key))
    if (away.length) out.push({ group: AWAY }, ...away.map(item))
    return out
  }

  rows(tab: Tab = this.tab): Row[] {
    return this.items(tab).flatMap((i) => ("row" in i ? [i.row] : []))
  }

  /** The row under the cursor; the first when the remembered one is gone. */
  current(tab: Tab = this.tab): Row | undefined {
    const rows = this.rows(tab)
    return rows.find((r) => r.key === this.cursor[tab]) ?? rows[0]
  }

  move(delta: number): void {
    const rows = this.rows()
    if (!rows.length) return
    const at = Math.max(
      0,
      rows.findIndex((r) => r.key === this.current()?.key),
    )
    const next = Math.max(0, Math.min(rows.length - 1, at + delta))
    this.cursor[this.tab] = rows[next]!.key
    this.#movedOn()
  }

  /** Scrolls the details or progress pane; the renderer keeps it in range. */
  scrollPane(delta: number): void {
    this.paneScroll = Math.max(0, (this.paneScroll ?? this.paneTop) + delta)
  }

  moveTo(end: "first" | "last"): void {
    const rows = this.rows()
    if (rows.length) this.cursor[this.tab] = (end === "first" ? rows[0] : rows[rows.length - 1])!.key
    this.#movedOn()
  }

  #movedOn(): void {
    this.paneScroll = undefined
    if (this.batch && !this.batch.running) this.batchSeen = true
  }

  switchTab(step: number): void {
    const at = TABS.indexOf(this.tab)
    this.tab = TABS[(at + step + TABS.length) % TABS.length]!
    this.focus = "list"
    this.page = undefined
    this.searching = undefined
    this.#movedOn()
  }

  toggleTick(): void {
    const row = this.current()
    if (!row) return
    const ticks = this.ticks[this.tab]
    if (ticks.has(row.key)) ticks.delete(row.key)
    else ticks.add(row.key)
  }

  /** Ticks every row shown, or unticks them when all are ticked already. */
  tickAll(): void {
    const rows = this.rows()
    const ticks = this.ticks[this.tab]
    if (rows.every((r) => ticks.has(r.key))) for (const r of rows) ticks.delete(r.key)
    else for (const r of rows) ticks.add(r.key)
  }

  /** The rows an action works on: the ticked ones, or the cursor's when none is ticked. */
  targets(tab: Tab = this.tab): Row[] {
    const ticks = this.ticks[tab]
    if (!ticks.size) {
      const row = this.current(tab)
      return row ? [row] : []
    }
    // In screen order; ticked rows outside the search or filter are listed too.
    return this.rows(tab).filter((r) => ticks.has(r.key))
  }

  /** What "update all" takes: the Updates rows shown, less an untrusted project's packages. */
  updateAll(): Row[] {
    return this.rows("updates").filter(
      (r) => r.installed && (r.installed.scope !== "project" || r.installed.trusted),
    )
  }

  ticked(tab: Tab = this.tab): Row[] {
    return this.ticks[tab].size ? this.targets(tab) : []
  }

  cycleTag(): void {
    const tags = this.tags()
    const at = this.tag ? tags.indexOf(this.tag) : -1
    this.tag = at + 1 < tags.length ? tags[at + 1] : undefined
  }

  cycleScope(): void {
    if (this.tab === "browse") this.installScope = this.installScope === "user" ? "project" : "user"
    else
      this.scopeFilter = this.scopeFilter === "all" ? "user" : this.scopeFilter === "user" ? "project" : "all"
  }

  /** Whether the pane (or page) shows the batch rather than details. */
  showsProgress(): boolean {
    return !!this.batch && (this.batch.running || !this.batchSeen)
  }
}
