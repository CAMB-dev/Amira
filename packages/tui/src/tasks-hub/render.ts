// Draws the tasks hub the way the extension manager is drawn: a full-screen rounded frame
// ("Tasks" and the live counts), plain-text tabs with the finished toggle, the list and the
// details pane side by side (one column below SPLIT_WIDTH, the details then a page of their
// own), an action line and a bold-key hint footer that drops its least important items first.
import { AGENT_STATUS_BADGES, type TaskEntry } from "@amira/api"
import { type Theme, visibleWidth } from "@amira/tui-kit"
import { box, rule } from "../ext-manager/render.ts"
import {
  cell,
  clean,
  fit,
  keyValue,
  type Line,
  paint,
  type Seg,
  trunc,
  width,
  wrap,
} from "../ext-manager/text.ts"
import { glyphs } from "../glyphs.ts"
import { fitHint, type HintItem, styleHint } from "../hint.ts"
import { badgeSymbol } from "../status-badge.ts"
import { isWorktree, TAB_LABELS, TABS, type TasksModel } from "./model.ts"

/** Below this width the hub is one column. */
export const SPLIT_WIDTH = 90

export interface HubContext {
  theme: Theme
  ascii: boolean
  spinner: string
  now: number
}

const sep = (): Seg => [`  ${glyphs.separator}  `, "dim"]
const REVIEW = "review"

/** The symbol a kept worktree shows in place of a status badge. */
const reviewSymbol = (ascii: boolean) => (ascii ? "#" : "◆")

function badge(e: TaskEntry, word: boolean, p: HubContext): Seg[] {
  if (!e.state)
    return [[`${reviewSymbol(p.ascii)} `, "warning"], ...(word ? [[REVIEW.padEnd(8), "warning"] as Seg] : [])]
  const b = AGENT_STATUS_BADGES[e.state]
  return [
    [`${badgeSymbol(e.state, p.spinner)} `, b.role],
    ...(word ? [[b.label.padEnd(8), b.role] as Seg] : []),
  ]
}

/** The widest the aside column gets; longer asides are cut with an ellipsis, numbers first shortened. */
const ASIDE_MAX = 12

/** 1234 → "1.2k", 45678 → "46k", 1234567 → "1.2M". */
function shortNumber(n: number): string {
  if (n < 1000) return String(n)
  const [d, unit] = n < 1_000_000 ? [n / 1000, "k"] : [n / 1_000_000, "M"]
  return `${d < 10 ? Math.round(d * 10) / 10 : Math.round(d)}${unit}`
}

/** An aside with its large counts shortened ("+1200 -350" → "+1.2k -350"), so digits are never cut. */
export function shortAside(aside: string): string {
  return aside.replace(/\d{4,}/g, (digits) => shortNumber(Number(digits)))
}

/** The aside column's width for these rows: the widest aside, capped; 0 when none has one. */
function asideWidth(rows: readonly TaskEntry[]): number {
  return Math.min(ASIDE_MAX, Math.max(0, ...rows.map((e) => visibleWidth(shortAside(e.aside ?? "")))))
}

function count(n: number, what: string): string {
  return `${n} ${what}${n === 1 ? "" : "s"}`
}

function top(model: TasksModel, w: number, ascii: boolean): Line {
  const b = box(ascii)
  const states = new Map<string, number>()
  for (const e of model.entries) if (e.live && e.state) states.set(e.state, (states.get(e.state) ?? 0) + 1)
  const kept = model.all("worktrees").length
  const title: Line = [
    ["Tasks", "b fg"],
    ...[...states].map(([state, n]): Seg => [` ${glyphs.separator} ${n} ${state}`, "muted"]),
    ...(kept ? ([[` ${glyphs.separator} ${count(kept, "worktree")} to review`, "warning"]] as Seg[]) : []),
  ]
  const head = trunc(title, w - 6)
  const used = 3 + width(head) + 1
  const room = w - 1 - used
  return [[`${b.tl}${b.h} `, "border"], ...head, [` ${b.h.repeat(Math.max(0, room))}${b.tr}`, "border"]]
}

function tabRow(model: TasksModel, iw: number, ascii: boolean): Line {
  const segs: Line = []
  for (const [i, tab] of TABS.entries()) {
    if (i) segs.push([` ${glyphs.separator} `, "dim"])
    segs.push([`${TAB_LABELS[tab]} ${model.all(tab).length}`, tab === model.tab ? "accent b u" : "muted"])
  }
  if (model.tab === "worktrees" || !model.entries.length) return segs
  const right: Line = [
    ["finished ", "muted"],
    [ascii ? "<" : "‹", "dim"],
    [` ${model.showFinished ? "shown" : "hidden"} `, "fg"],
    [ascii ? ">" : "›", "dim"],
    ["   ", ""],
    ["f", "b fg2"],
    [" toggle", "muted"],
  ]
  return width(segs) + width(right) + 3 <= iw
    ? [...segs, [" ".repeat(iw - width(segs) - width(right)), ""], ...right]
    : segs
}

/** One list row: cursor, badge, the kind in All, the title (indented when nested) and the aside. */
function rowLine(
  model: TasksModel,
  e: TaskEntry,
  cur: boolean,
  w: number,
  asideW: number,
  p: HubContext,
): Line {
  // The aside column and a gap before it.
  const gap = asideW ? 1 : 0
  const kindW = model.tab === "all" && w >= 46 ? 10 : 0
  // The badge's word only while the title keeps room for a few words beside it.
  const head = badge(e, w - 2 - 10 - kindW - gap - asideW >= 20, p)
  const indent = "  ".repeat(e.depth ?? 0)
  const titleW = Math.max(6, w - 2 - width(head) - kindW - gap - asideW)
  const aside = shortAside(clean(e.aside ?? ""))
  const asideTone = isWorktree(e) && aside.startsWith("+") ? "success" : "muted"
  return [
    cur ? [`${glyphs.pointer} `, "accent b"] : ["  ", ""],
    ...head,
    ...(kindW ? [cell(clean(e.kind), kindW, "muted")] : []),
    cell(`${indent}${clean(e.title)}`, titleW, cur ? "accent b" : e.warn ? "warning" : "fg"),
    ...(asideW
      ? ([
          [" ".repeat(gap), ""],
          visibleWidth(aside) > asideW
            ? cell(aside, asideW, asideTone)
            : [" ".repeat(asideW - visibleWidth(aside)) + aside, asideTone],
        ] as Seg[])
      : []),
  ]
}

function searchLine(model: TasksModel): Line | undefined {
  const tab = model.tab
  const query = model.query[tab]
  const typing = model.searching === tab
  if (!typing && !query) return undefined
  return [["/ ", "accent b"], [query, "fg"], ...(typing ? ([[" ", "cursor"]] as Seg[]) : [])]
}

/** What an empty tab says. */
function emptyTab(model: TasksModel): string {
  const all = model.all(model.tab)
  if (model.query[model.tab]) return "Nothing matches."
  if (all.length) return "Nothing live; f shows the finished ones."
  switch (model.tab) {
    case "agents":
      return "No sub-agents in this session."
    case "jobs":
      return "No background jobs or monitors in this Amira (they carry over session switches)."
    case "worktrees":
      return "No worktrees kept in this repository."
    default:
      return "Nothing in the background."
  }
}

/** Lines of the list column, `w` wide and at most `h` tall, scrolled to keep the cursor in view. */
export function listLines(model: TasksModel, w: number, h: number, p: HubContext): Line[] {
  const out: Line[] = []
  const search = searchLine(model)
  if (search) out.push(trunc(search, w), [])
  const sections = model.sections()
  if (!sections.length) {
    out.push([[emptyTab(model), "muted"]])
    return out
  }
  const cur = model.current()?.id
  const asideW = asideWidth(sections.flatMap((s) => s.items))
  const body: Line[] = []
  const headings = new Set<number>()
  let cursorLine = 0
  for (const [i, section] of sections.entries()) {
    if (i > 0) body.push([])
    headings.add(body.length)
    body.push(
      trunc(
        [
          [section.title, "b fg2"],
          [` ${section.items.length}`, "muted"],
        ],
        w,
      ),
    )
    for (const e of section.items) {
      if (e.id === cur) cursorLine = body.length
      body.push(trunc(rowLine(model, e, e.id === cur, w, asideW, p), w))
    }
  }
  const room = Math.max(1, h - out.length)
  let topLine = Math.min(model.scroll[model.tab], Math.max(0, body.length - room))
  if (cursorLine < topLine) topLine = cursorLine
  if (cursorLine >= topLine + room) topLine = cursorLine - room + 1
  // Keep a section heading with its first row when scrolling up to it.
  if (topLine > 0 && topLine === cursorLine && headings.has(topLine - 1)) topLine -= 1
  model.scroll[model.tab] = topLine
  out.push(...body.slice(topLine, topLine + room))
  return out
}

const TONES = new Set(["text", "dim", "muted", "accent", "success", "warning", "error"])

/** The details of an entry: its title, facts, latest lines and, for a worktree, its keys. */
export function detailLines(e: TaskEntry, w: number, p: HubContext): Line[] {
  const L: Line[] = []
  const head = badge(e, false, p)
  for (const [i, row] of wrap([[clean(e.title), "b fg"]], Math.max(8, w - width(head))).entries())
    L.push(i ? [[" ".repeat(width(head)), ""], ...row] : [...head, ...row])
  L.push([])
  for (const f of e.facts ?? []) {
    const tone = f.tone && TONES.has(f.tone) ? f.tone : "fg2"
    L.push(...keyValue(clean(f.label), [[clean(f.value), tone]], w, 11))
  }
  if (e.tail) {
    L.push([], [[clean(e.tail.title), "muted"]])
    for (const line of e.tail.lines) L.push(trunc([[clean(line), "fg2"]], w))
  }
  if (isWorktree(e)) {
    L.push(
      [],
      trunc(
        [
          ["enter", "b fg2"],
          [` diff ${glyphs.separator} `, "muted"],
          ["m", "b fg2"],
          [` merge ${glyphs.separator} `, "muted"],
          ["k", "b fg2"],
          [` keep ${glyphs.separator} `, "muted"],
          ["d", "b fg2"],
          [" discard", "muted"],
        ],
        w,
      ),
    )
  }
  return L
}

/** `h` lines of the details from its scroll position, with markers when there is more. */
function paneWindow(model: TasksModel, lines: Line[], h: number): Line[] {
  if (h <= 0) return []
  const max = Math.max(0, lines.length - h)
  const at = Math.max(0, Math.min(max, model.paneScroll))
  model.paneScroll = at
  const out = lines.slice(at, at + h)
  if (h < 2) return out
  const marker = (arrow: string, n: number): Line => [[`${arrow} ${n} more line${n === 1 ? "" : "s"}`, "dim"]]
  if (at > 0) out[0] = marker(glyphs.arrowUp, at + 1)
  const below = lines.length - (at + h)
  if (below > 0) out[h - 1] = marker(glyphs.arrowDown, below + 1)
  return out
}

/** The line over the footer: a question, an action under way, its outcome, or the tab's counts. */
export function actionLine(model: TasksModel, p: HubContext): Line {
  if (model.confirm)
    return [
      [model.confirm.question, "warning"],
      sep(),
      ["y", "b fg2"],
      [` ${model.confirm.yes}`, "muted"],
      sep(),
      ["any other key keeps it", "muted"],
    ]
  if (model.busy)
    return [
      [`${p.spinner} `, "accent"],
      [model.busy, "fg"],
    ]
  if (model.message)
    return [[model.message.text.split("\n")[0]!, model.message.tone === "text" ? "fg" : model.message.tone]]
  if (model.error) return [[`The tasks cannot be read: ${model.error}`, "warning"]]
  if (model.notice) return [[model.notice, "warning"]]
  const all = model.all(model.tab)
  const live = all.filter((e) => e.live).length
  const failed = all.filter((e) => e.state === "failed").length
  const kept = all.filter(isWorktree).length
  const listed = all.length - kept
  const out: Line = []
  const add = (segs: Seg[]) => {
    if (out.length) out.push(sep())
    out.push(...segs)
  }
  if (model.tab !== "worktrees") add([[count(listed, "task"), "fg"]])
  if (live) add([[`${live} live`, "accent"]])
  if (failed) add([[`${failed} failed`, "error"]])
  if (kept) add([[`${count(kept, "worktree")} to review`, "warning"]])
  if (live)
    add([
      ["x", "b fg2"],
      [" stops the selected one, ", "muted"],
      ["X", "b fg2"],
      [` every live one in ${TAB_LABELS[model.tab]}`, "muted"],
    ])
  else if (kept && model.tab === "worktrees")
    add([
      ["enter", "b fg2"],
      [" reviews the changes before merging", "muted"],
    ])
  return out
}

/** Footer hints for the current state, each with a priority: lower ones go first when narrow. */
export function footerItems(model: TasksModel, split: boolean, ascii: boolean): HintItem[] {
  const arrows = ascii ? "up/down" : `${glyphs.arrowUp}${glyphs.arrowDown}`
  const lr = ascii ? "left/right" : `${glyphs.arrowLeft}${glyphs.arrowRight}`
  if (model.confirm)
    return [
      { text: `y ${model.confirm.yes}`, priority: 5 },
      { text: "esc keep", priority: 4 },
    ]
  if (model.searching)
    return [
      { text: "enter done", priority: 5 },
      { text: "esc clear", priority: 4 },
    ]
  const e = model.current()
  const inDetails = split ? model.focus === "details" : model.page === "details"
  const any = !!model.live().length
  const common = [
    { text: `${arrows} ${inDetails ? "scroll" : "move"}`, priority: 2 },
    { text: "tab switch tab", priority: 4 },
  ]
  const close = { text: inDetails && !split ? "esc back" : "esc close", priority: 5 }
  if (e && isWorktree(e))
    return [
      ...common,
      { text: "enter diff", priority: 5 },
      { text: "m merge", priority: 4 },
      { text: "k keep", priority: 3 },
      { text: "d discard", priority: 3 },
      ...(inDetails && split ? [{ text: `${lr} pane`, priority: 2 }] : []),
      close,
    ]
  return [
    ...common,
    ...(e ? [{ text: "enter open", priority: 5 }] : []),
    ...(e && !inDetails ? [{ text: `${glyphs.arrowRight} details`, priority: 2 }] : []),
    ...(inDetails && split ? [{ text: `${glyphs.arrowLeft} list`, priority: 2 }] : []),
    ...(e ? [{ text: "p print", priority: 3 }] : []),
    ...(e?.live ? [{ text: "x stop", priority: 4 }] : []),
    ...(any ? [{ text: "X stop all", priority: 3 }] : []),
    ...(model.tab !== "worktrees" ? [{ text: "f finished", priority: 1 }] : []),
    { text: "/ search", priority: 1 },
    close,
  ]
}

/** What the hub shows with nothing at all to list, wrapped to `w`. */
function emptyLines(w: number): Line[] {
  return [
    [["Nothing in the background.", "fg"]],
    [],
    ...wrap(
      [
        [
          "This session's sub-agents show here as they start, and stay after they end until the session closes. Background shell jobs and monitors are this Amira's: they carry over session switches. Worktrees sub-agents kept with their changes show under Worktrees, from any session in this repository.",
          "muted",
        ],
      ],
      w,
    ),
    [],
    ...wrap(
      [
        ["Ask for one in a message, or start a shell command with ", "muted"],
        ["background: true", "fg2"],
        [".", "muted"],
      ],
      w,
    ),
  ]
}

/** The whole screen, `w` by `h`. */
export function renderHub(model: TasksModel, w: number, h: number, ctx: HubContext): string[] {
  const b = box(ctx.ascii)
  const iw = w - 4
  const split = w >= SPLIT_WIDTH
  const yTop = 3
  const rowOf = (content: Line, inner = iw): Line => [
    [b.v, "border"],
    [" ", ""],
    ...fit(content, inner),
    [" ", ""],
    [b.v, "border"],
  ]
  const lines: Line[] = [top(model, w, ctx.ascii), rowOf(tabRow(model, iw, ctx.ascii))]
  const empty = !model.entries.length && !model.error
  const hint = fitHint(
    empty
      ? [
          { text: "tab switch tab", priority: 2 },
          { text: "esc close", priority: 3 },
        ]
      : footerItems(model, split, ctx.ascii),
    iw,
  )
  const footer = styleHint(hint, ctx.theme)
  const action = empty ? [] : trunc(actionLine(model, ctx), iw)
  const current = model.current()
  if (empty) {
    lines.push(rule(w, ctx.ascii))
    const bodyH = Math.max(0, h - 4 - yTop)
    const body = [[], ...emptyLines(Math.min(iw - 2, 90)).map((l) => [["  ", ""] as Seg, ...l])]
    for (let y = 0; y < bodyH; y++) lines.push(rowOf(trunc(body[y] ?? [], iw)))
  } else if (split) {
    const L = Math.floor((iw - 3) * 0.52)
    const dx = 2 + L + 1
    const rw = w - 2 - (dx + 2)
    const yRule = h - 5
    const bodyH = Math.max(0, yRule - yTop)
    lines.push(rule(w, ctx.ascii, { at: dx, ch: b.down }))
    const left = listLines(model, L, bodyH, ctx)
    const focused = model.focus === "details"
    const right: Line[] = []
    if (current) {
      const heading: Line = [
        ["Details", focused ? "b accent" : "b fg2"],
        ...(focused ? ([[`  ${glyphs.arrowLeft} list`, "muted"]] as Seg[]) : []),
      ]
      right.push(heading, [], ...paneWindow(model, detailLines(model.details(current), rw, ctx), bodyH - 2))
    }
    const divider = focused ? "borderFocused" : "border"
    for (let y = 0; y < bodyH; y++)
      lines.push([
        [b.v, "border"],
        [" ", ""],
        ...fit(left[y] ?? [], L),
        [" ", ""],
        [b.v, divider],
        [" ", ""],
        ...fit(trunc(right[y] ?? [], rw), rw),
        [" ", ""],
        [b.v, "border"],
      ])
    lines.push(rule(w, ctx.ascii, { at: dx, ch: b.up }))
  } else {
    lines.push(rule(w, ctx.ascii))
    const bodyH = Math.max(0, h - 4 - yTop)
    const room = Math.max(1, bodyH - 1)
    let body: Line[]
    if (model.page === "details" && current) {
      const crumb: Line = [
        [`${glyphs.arrowLeft} `, "accent"],
        [TAB_LABELS[model.tab], "muted"],
        [" / ", "dim"],
        [clean(current.title), "fg"],
      ]
      body = [
        trunc(crumb, iw),
        [],
        ...paneWindow(model, detailLines(model.details(current), iw, ctx), room - 2),
      ]
    } else body = listLines(model, iw, room, ctx)
    for (let y = 0; y < bodyH; y++) lines.push(rowOf(y < room ? trunc(body[y] ?? [], iw) : []))
  }
  lines.push(rowOf(action), rule(w, ctx.ascii))
  const painted = lines.map((l) => paint(l, ctx.theme))
  painted.push(
    `${paint([[b.v, "border"]], ctx.theme)} ${footer}${" ".repeat(Math.max(0, iw - visibleWidth(hint)))} ${paint([[b.v, "border"]], ctx.theme)}`,
  )
  painted.push(paint([[`${b.bl}${b.h.repeat(w - 2)}${b.br}`, "border"]], ctx.theme))
  return painted.slice(0, h)
}
