// The manager's list column: the search/filter line, column headings, groups and rows.
import { formatDuration } from "@amira/api"
import { glyphs } from "../glyphs.ts"
import type { BatchItem } from "./batch.ts"
import {
  compatible,
  type ListItem,
  type ManagerModel,
  needsNewer,
  type Row,
  statusBadge,
  type Tab,
  updateOf,
} from "./model.ts"
import { cell, clean, type Line, type Seg, trunc, width } from "./text.ts"

export interface Paint {
  spinner: string
  now: number
}

export interface Columns {
  name: number
  badge: number
  ver: number
  scope: number
  st: number
  desc: number
}

export function columns(tab: Tab, w: number): Columns {
  const c = {
    name: w >= 70 ? 17 : 13,
    badge: w >= 120 ? 15 : w >= 54 ? 6 : 0,
    ver: tab === "updates" ? 15 : 8,
    scope: tab === "browse" ? 0 : w >= 56 ? 9 : 0,
    st: w >= 70 ? 16 : 12,
    desc: 0,
  }
  const used = 2 + 4 + c.name + c.badge + c.ver + c.scope + c.st
  c.desc = w - used >= 12 ? w - used : 0
  // A pane a little narrower than planned (side margins) takes the room from the name column.
  if (used > w) c.name = Math.max(8, c.name - (used - w))
  return c
}

/** Phases short enough for the status column with a spinner and a time ("⠹ deps 4.1s"). */
const SHORT_PHASE: Record<string, string> = {
  dependencies: "deps",
  resolving: "resolve",
  fetching: "fetch",
  installing: "install",
  removing: "remove",
}

/** The batch item a row shows, while the batch is on screen. */
export function itemFor(model: ManagerModel, row: Row, tab: Tab): BatchItem | undefined {
  if (!model.showsProgress()) return undefined
  return model.batch?.items.find((i) =>
    tab === "browse" ? i.name === row.name && i.op === "install" : i.key === row.key,
  )
}

function progressCell(item: BatchItem, p: Paint): Line {
  switch (item.status) {
    case "pending":
      return [["queued", "muted"]]
    case "running": {
      const phase = SHORT_PHASE[item.phase ?? ""] ?? item.phase ?? "working"
      const elapsed = item.startedAt !== undefined ? ` ${formatDuration(p.now - item.startedAt)}` : ""
      return [[`${p.spinner} ${phase}${elapsed}`, "accent"]]
    }
    case "ok":
      return [
        [`${glyphs.success} ${(item.result ?? "done").split(" ")[0]}`, item.changed ? "success" : "muted"],
      ]
    case "failed":
      return [[`${glyphs.error} failed`, "error"]]
    case "cancelled":
      return [["cancelled", "warning"]]
  }
}

function statusCell(model: ManagerModel, row: Row, tab: Tab, w: number, p: Paint): Line {
  const item = itemFor(model, row, tab)
  if (item) return progressCell(item, p)
  const api = model.data.apiVersion
  const e = row.entry
  const inst = row.installed
  if (tab === "browse") {
    if (inst) {
      const up = updateOf(inst, model.data.index)
      return up ? [[`${glyphs.arrowUp} ${up.version}`, "accent"]] : [["installed", "muted"]]
    }
    if (e?.engine && !compatible(e.engine, api)) {
      const newer = needsNewer(e.engine, api)
      return [[w >= 15 ? `needs ${e.engine}` : newer ? "needs newer" : "needs older", "warning"]]
    }
    return []
  }
  if (tab === "updates") {
    if (!e?.engine) return []
    return compatible(e.engine, api)
      ? [[`${glyphs.success} ${e.engine}`, "success"]]
      : [[`needs ${e.engine}`, "warning"]]
  }
  if (row.standalone) return [["standalone", "muted"]]
  if (!inst) return []
  if (inst.error) return [["error", "error"]]
  if (!inst.trusted) return [["not trusted", "warning"]]
  if (!inst.enabled) return [["disabled", "muted"]]
  if (inst.shadowed) return [["shadowed", "muted"]]
  if (inst.sourceType === "path") return [["local path", "muted"]]
  const up = updateOf(inst, model.data.index)
  return up ? [[`${glyphs.arrowUp} ${up.version}`, "accent"]] : []
}

function rowLine(
  model: ManagerModel,
  row: Row,
  ticked: boolean,
  cur: boolean,
  tab: Tab,
  c: Columns,
  p: Paint,
): Line {
  const inst = row.installed
  const off = tab !== "browse" && !!inst && !inst.enabled
  const s: Seg[] = []
  s.push(cur ? [`${glyphs.choice} `, "accent b"] : ["  ", ""])
  s.push(
    ...(ticked
      ? ([
          ["[", "muted"],
          ["x", "accent b"],
          ["] ", "muted"],
        ] as Seg[])
      : ([["[ ] ", "dim"]] as Seg[])),
  )
  s.push(cell(row.name, c.name, cur ? "accent b" : off ? "muted" : "fg"))
  if (c.badge) s.push(cell(statusBadge(row.entry ?? inst, c.badge < 15), c.badge, "muted"))
  if (tab === "updates" && inst) {
    const next = updateOf(inst, model.data.index)?.version ?? inst.version
    const text = `${inst.version} → ${next}`
    s.push(
      [inst.version, "fg2"],
      [" → ", "dim"],
      [next, "accent"],
      [" ".repeat(Math.max(0, c.ver - width([[text, ""]]))), ""],
    )
  } else
    s.push(
      cell(
        tab === "browse" ? (row.entry?.version ?? "") : (inst?.version ?? ""),
        c.ver,
        off ? "muted" : "fg2",
      ),
    )
  if (c.scope) s.push(cell(inst?.scope ?? "", c.scope, "muted"))
  const st = trunc(statusCell(model, row, tab, c.st, p), c.st - 1)
  s.push(...st, [" ".repeat(Math.max(0, c.st - width(st))), ""])
  const description = clean(
    row.entry?.description ?? inst?.description ?? row.standalone?.source ?? "",
  ).replace(/\s+/g, " ")
  if (c.desc) s.push(...trunc([[description, cur ? "fg2" : "muted"]], c.desc))
  return s
}

function headings(tab: Tab, c: Columns): Line {
  const s: Seg[] = [["      ", ""], cell("Name", c.name, "dim")]
  if (c.badge) s.push(cell("", c.badge))
  s.push(cell("Version", c.ver, "dim"))
  if (c.scope) s.push(cell("Scope", c.scope, "dim"))
  s.push(cell(tab === "browse" ? "Status" : tab === "updates" ? "Amira" : "State", c.st, "dim"))
  if (c.desc) s.push(["Description", "dim"])
  return s
}

/** The line above the headings: the search box and filters, or the updates summary. */
function controls(model: ManagerModel, tab: Tab, w: number): Line {
  const sep: Seg = ["  ·  ", "dim"]
  if (tab === "updates") {
    const n = model.rows("updates").length
    return n
      ? [
          [`${n} update${n === 1 ? "" : "s"} in the index`, "fg"],
          sep,
          ["u", "b fg2"],
          [" update all", "muted"],
        ]
      : [["Everything is up to date", "muted"]]
  }
  const query = model.query[tab]
  const typing = model.searching === tab
  const search: Seg[] =
    typing || query
      ? [["/ ", "accent b"], [query, "fg"], ...(typing ? ([[" ", "cursor"]] as Seg[]) : [])]
      : [
          ["/ ", "dim"],
          [tab === "browse" ? "search the index" : "search installed", "dim"],
        ]
  if (tab === "installed") return search
  const s: Seg[] = [
    ...search,
    ["   ", ""],
    ["tag ", "muted"],
    ["‹", "dim"],
    [` ${model.tag ?? "all"} `, "fg"],
    ["›", "dim"],
  ]
  const total = model.data.index?.length
  if (total === undefined) return s
  const n: Line = [[`${model.results().length} of ${total}`, "muted"]]
  return width(s) + width(n) + 2 <= w ? [...s, [" ".repeat(w - width(s) - width(n)), ""], ...n] : s
}

/** Lines of the list column, `w` wide and at most `h` tall, scrolled to keep the cursor in view. */
export function listLines(model: ManagerModel, w: number, h: number, p: Paint): Line[] {
  const tab = model.tab
  const c = columns(tab, w)
  const out: Line[] = [trunc(controls(model, tab, w), w), []]
  if (tab === "browse" && !model.data.index) {
    out.push(
      model.data.indexError
        ? trunc(
            [
              ["Index unavailable: ", "warning"],
              [clean(model.data.indexError), "muted"],
            ],
            w,
          )
        : [["Loading the index…", "muted"]],
    )
    return out
  }
  const items: ListItem[] = model.items(tab)
  if (!items.length) {
    const empty =
      tab === "installed"
        ? model.data.installed.length
          ? "Nothing installed matches."
          : "Nothing installed yet; tab to Browse to find extensions."
        : tab === "browse"
          ? "No extensions match."
          : ""
    if (empty) out.push([[empty, "muted"]])
    return out
  }
  out.push(trunc(headings(tab, c), w))
  const cur = model.current(tab)?.key
  const body: Line[] = []
  let cursorLine = 0
  const groups = new Set<number>()
  for (const [i, item] of items.entries()) {
    if ("group" in item) {
      if (i > 0) body.push([])
      groups.add(body.length)
      body.push(trunc([[item.group, "b fg2"]], w))
      continue
    }
    if (item.row.key === cur) cursorLine = body.length
    body.push(trunc(rowLine(model, item.row, item.ticked, item.row.key === cur, tab, c, p), w))
  }
  const room = Math.max(1, h - out.length)
  let top = Math.min(model.scroll[tab], Math.max(0, body.length - room))
  if (cursorLine < top) top = cursorLine
  if (cursorLine >= top + room) top = cursorLine - room + 1
  // Keep a group heading with its first row when scrolling up to it.
  if (top > 0 && top === cursorLine && groups.has(top - 1)) top -= 1
  model.scroll[tab] = top
  out.push(...body.slice(top, top + room))
  return out
}
