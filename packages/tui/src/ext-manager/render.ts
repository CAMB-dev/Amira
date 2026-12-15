// Draws the extension manager: a full-screen rounded frame ("Extensions", the API version),
// plain-text tabs with the scope field, the list and the details or progress pane side by side
// (one column below SPLIT_WIDTH, with details and progress as full pages), an action bar and a
// bold-key hint footer that drops its least important items first.
import { type Theme, visibleWidth } from "@amira/tui-kit"
import { glyphs } from "../glyphs.ts"
import { fitHint, type HintItem, styleHint } from "../hint.ts"
import { counts } from "./batch.ts"
import { batchHeading, detailLines, hasSettings, progressLines } from "./details.ts"
import { listLines, type Paint } from "./list.ts"
import { compatible, type ManagerModel, TAB_LABELS, TABS, type Tab, updateOf } from "./model.ts"
import { clean, fit, type Line, paint, type Seg, trunc, width, wrap } from "./text.ts"

/** Below this width the manager is one column. */
export const SPLIT_WIDTH = 90

export interface FrameContext extends Paint {
  theme: Theme
  ascii: boolean
}

const sep: Seg = ["  ·  ", "dim"]

export function box(ascii: boolean) {
  return ascii
    ? { tl: "+", tr: "+", bl: "+", br: "+", h: "-", v: "|", ml: "+", mr: "+", down: "+", up: "+" }
    : { tl: "╭", tr: "╮", bl: "╰", br: "╯", h: "─", v: "│", ml: "├", mr: "┤", down: "┬", up: "┴" }
}

function top(model: ManagerModel, w: number, ascii: boolean): Line {
  const b = box(ascii)
  const ticked = model.ticks[model.tab].size
  const title: Line = [
    ["Extensions", "b fg"],
    ...(ticked && !model.batch?.running ? ([[` · ${ticked} ticked`, "accent"]] as Seg[]) : []),
  ]
  const right: Line = [[`Amira API ${model.data.apiVersion}`, "muted"]]
  const head = trunc(title, w - 6)
  const used = 3 + width(head) + 1
  const room = w - 1 - used
  if (width(right) + 3 <= room)
    return [
      [`${b.tl}${b.h} `, "border"],
      ...head,
      [` ${b.h.repeat(room - width(right) - 2)} `, "border"],
      ...right,
      [` ${b.tr}`, "border"],
    ]
  return [[`${b.tl}${b.h} `, "border"], ...head, [` ${b.h.repeat(Math.max(0, room))}${b.tr}`, "border"]]
}

function tabRow(model: ManagerModel, iw: number): Line {
  const segs: Line = []
  for (const [i, tab] of TABS.entries()) {
    if (i) segs.push([` ${glyphs.separator} `, "dim"])
    segs.push([`${TAB_LABELS[tab]} ${tabCount(model, tab)}`, tab === model.tab ? "accent b u" : "muted"])
  }
  const browse = model.tab === "browse"
  const right: Line = [
    [browse ? "install to " : "scope ", "muted"],
    ["‹", "dim"],
    [` ${browse ? model.installScope : model.scopeFilter} `, "fg"],
    ["›", "dim"],
  ]
  const hint: Line = [
    ["   ", ""],
    ["tab", "b fg2"],
    [" view", "muted"],
  ]
  const full =
    width(segs) + width(right) + width(hint) + 4 <= iw
      ? [...right, ...hint]
      : width(segs) + width(right) + 3 <= iw
        ? right
        : undefined
  return full ? [...segs, [" ".repeat(iw - width(segs) - width(full)), ""], ...full] : segs
}

function tabCount(model: ManagerModel, tab: Tab): string {
  if (tab === "installed") return String(model.data.installed.length)
  if (tab === "updates") return model.data.index ? String(model.updates().length) : "…"
  return model.data.index ? String(model.data.index.length) : "…"
}

/** The line over the footer: what the ticks or the cursor would do, or how a batch goes. */
export function actionLine(model: ManagerModel, p: Paint): Line {
  if (model.confirm)
    return [
      [model.confirm.question, "warning"],
      sep,
      ["y", "b fg2"],
      [` ${model.confirm.yes}`, "muted"],
      sep,
      ["any other key keeps it", "muted"],
    ]
  if (model.message) return [[model.message.text, model.message.tone]]
  const batch = model.batch
  if (batch && model.showsProgress()) {
    const c = counts(batch)
    if (batch.running)
      return [
        [`${p.spinner} `, "accent"],
        [`${c.done} of ${batch.items.length} done`, "fg"],
        ...(c.failed ? ([sep, [`${c.failed} failed`, "error"]] as Seg[]) : []),
        sep,
        ["/reload", "command"],
        [" loads the changes once it finishes", "muted"],
      ]
    const changed = batch.items.some((i) => i.status === "ok" && i.changed)
    return [
      ...batchHeading(batch, p),
      ...(c.failed ? ([sep, ["r", "b fg2"], [" retries the failed", "muted"]] as Seg[]) : []),
      ...(changed ? ([sep, ["/reload", "command"], [" loads the changes", "muted"]] as Seg[]) : []),
    ]
  }
  const api = model.data.apiVersion
  if (model.tab === "browse") {
    if (!model.data.index)
      return [[model.data.indexError ? "The index could not be loaded." : "Loading the index…", "muted"]]
    const ticked = model.ticked()
    const targets = model.targets()
    if (!targets.length) return [["Nothing to install here.", "muted"]]
    const warn = targets
      .filter((r) => r.entry?.engine && !compatible(r.entry.engine, api))
      .flatMap((r): Seg[] => [sep, [`${r.name} needs Amira API ${r.entry!.engine}`, "warning"]])
    const what: Line = ticked.length
      ? [
          [`${ticked.length} ticked`, "accent b"],
          [` ${ticked.map((r) => r.name).join(", ")}`, "fg2"],
        ]
      : [[targets[0]!.name, "fg"]]
    return [...what, sep, ["i", "b fg2"], [` install to ${model.installScope}`, "muted"], ...warn]
  }
  if (model.tab === "updates") {
    const n = model.rows("updates").length
    const ticked = model.ticked().length
    if (!n) return [["Everything is up to date", "muted"]]
    return ticked
      ? [[`${ticked} ticked`, "accent b"], sep, ["u", "b fg2"], [` update ${ticked}`, "muted"]]
      : [
          [`${n} update${n === 1 ? "" : "s"}`, "fg"],
          sep,
          ["u", "b fg2"],
          [" update all", "muted"],
          sep,
          ["space", "b fg2"],
          [" tick to update some", "muted"],
        ]
  }
  const all = model.data.installed
  const off = all.filter((p) => !p.enabled).length
  const ups = model.data.index ? model.updates().length : 0
  const ticked = model.ticked()
  return [
    ...(ticked.length ? ([[`${ticked.length} ticked`, "accent b"], sep] as Seg[]) : []),
    [`${all.length} installed`, "fg"],
    ...(off ? ([sep, [`${off} disabled`, "muted"]] as Seg[]) : []),
    ...(ups ? ([sep, [`${ups} update${ups === 1 ? "" : "s"}`, "accent"]] as Seg[]) : []),
    sep,
    ["changes load after ", "muted"],
    ["/reload", "command"],
  ]
}

/** Footer hints for the current state, each with a priority: lower ones go first when narrow. */
export function footerItems(model: ManagerModel, split: boolean, ascii: boolean): HintItem[] {
  const arrows = ascii ? "left/right" : `${glyphs.arrowLeft}${glyphs.arrowRight}`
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
  const batch = model.batch
  const failed = batch ? counts(batch).failed : 0
  if (batch?.running)
    return [
      { text: "ctrl+c cancel", priority: 5 },
      ...(failed ? [{ text: "r retry failed", priority: 4 }] : []),
      { text: "esc hide (keeps running)", priority: 3 },
    ]
  const row = model.current()
  const p = row?.installed
  const up = p ? updateOf(p, model.data.index) : undefined
  if (model.page === "details" || (split && model.focus === "details")) {
    return [
      { text: split ? `${arrows} pane` : "esc back", priority: split ? 4 : 5 },
      ...(hasSettings(row) ? [{ text: "enter open settings", priority: 5 }] : []),
      ...(p
        ? [{ text: p.enabled ? "e disable" : "e enable", priority: 3 }]
        : row?.standalone
          ? []
          : [{ text: "i install", priority: 5 }]),
      ...(up ? [{ text: `u update to ${up.version}`, priority: 3 }] : []),
      ...(p ? [{ text: "x remove", priority: 2 }] : []),
      ...(split ? [{ text: "esc close", priority: 3 }] : []),
    ]
  }
  const retry = failed && model.showsProgress() ? [{ text: "r retry failed", priority: 4 }] : []
  const enter = { text: "enter details", priority: 4 }
  if (row?.standalone)
    return [
      enter,
      { text: "c settings", priority: 5 },
      { text: "/ search", priority: 1 },
      { text: "esc close", priority: 3 },
    ]
  if (model.tab === "browse") {
    const n = model.targets().length
    return [
      { text: "space tick", priority: 5 },
      { text: "a all", priority: 2 },
      { text: "/ search", priority: 4 },
      { text: "t tag", priority: 1 },
      enter,
      ...retry,
      { text: n > 1 ? `i install ${n}` : "i install", priority: 5 },
      { text: "p scope", priority: 2 },
      { text: "esc close", priority: 3 },
    ]
  }
  if (model.tab === "updates") {
    const n = model.ticked().length || model.updateAll().length
    return [
      { text: "space tick", priority: 4 },
      ...(n ? [{ text: `u update ${model.ticked().length ? n : `all (${n})`}`, priority: 5 }] : []),
      enter,
      ...retry,
      { text: "p scope", priority: 1 },
      { text: "esc close", priority: 3 },
    ]
  }
  return [
    { text: "space tick", priority: 5 },
    enter,
    ...(p ? [{ text: p.enabled ? "e disable" : "e enable", priority: 4 }] : []),
    { text: "x remove", priority: 3 },
    ...(up || model.ticked().length ? [{ text: "u update", priority: 3 }] : []),
    ...retry,
    ...(hasSettings(row) ? [{ text: "c settings", priority: 2 }] : []),
    { text: "/ search", priority: 1 },
    { text: "p scope", priority: 1 },
    { text: "esc close", priority: 3 },
  ]
}

/** The narrow layout's details page: breadcrumb, title, actions, then the fields. */
function detailsPage(model: ManagerModel, iw: number, short: boolean): Line[] {
  const row = model.current()
  if (!row) return []
  const p = row.installed
  const up = p ? updateOf(p, model.data.index) : undefined
  const e = row.entry
  const head: Line = [
    [row.name, "b accent"],
    [`  ${p ? p.version : (e?.version ?? "")}`, "fg2"],
  ]
  const L: Line[] = [
    [
      ["‹ ", "accent"],
      [TAB_LABELS[model.tab], "muted"],
      [" / ", "dim"],
      [row.name, "fg"],
    ],
    [],
    head,
  ]
  const description = clean(e?.description ?? p?.description ?? "")
  if (description) L.push(...wrap([[description, "fg"]], Math.min(iw, 110)))
  L.push([])
  const button = (t: string, on: boolean): Seg[] => [
    ["[ ", on ? "accent b" : "dim"],
    [t, on ? "accent b" : "fg"],
    [" ]", on ? "accent b" : "dim"],
    ["  ", ""],
  ]
  const buttons = p
    ? [
        ...(p.settings ? button("Settings", true) : []),
        ...(up ? button(`Update to ${up.version}`, !p.settings) : []),
        ...button(p.enabled ? "Disable" : "Enable", !p.settings && !up),
        ...button("Remove", false),
      ]
    : row.standalone
      ? [...button("Settings", true)]
      : [...button("Install", true)]
  L.push(trunc(buttons, iw), [])
  L.push(...detailLines(model, row, Math.min(iw, 110), { title: false, short, settingsRow: false }))
  return L
}

/**
 * `h` lines of a pane from its scroll position (or following line `follow`), with a marker
 * over the first or last line when there is more above or below.
 */
export function paneWindow(
  model: ManagerModel,
  id: string,
  lines: Line[],
  h: number,
  follow?: number,
): Line[] {
  if (model.paneOf !== id) {
    model.paneOf = id
    model.paneScroll = undefined
  }
  if (h <= 0) return []
  const max = Math.max(0, lines.length - h)
  const want = model.paneScroll ?? (follow !== undefined ? follow - h + 3 : 0)
  const top = Math.max(0, Math.min(max, want))
  if (model.paneScroll !== undefined) model.paneScroll = top
  model.paneTop = top
  const out = lines.slice(top, top + h)
  if (h < 2) return out
  const marker = (arrow: string, n: number): Line => [[`${arrow} ${n} more line${n === 1 ? "" : "s"}`, "dim"]]
  if (top > 0) out[0] = marker(glyphs.arrowUp, top + 1)
  const below = lines.length - (top + h)
  if (below > 0) out[h - 1] = marker(glyphs.arrowDown, below + 1)
  return out
}

export function rule(w: number, ascii: boolean, join?: { at: number; ch: string }): Line {
  const b = box(ascii)
  if (!join) return [[`${b.ml}${b.h.repeat(w - 2)}${b.mr}`, "border"]]
  return [[`${b.ml}${b.h.repeat(join.at - 1)}${join.ch}${b.h.repeat(w - join.at - 2)}${b.mr}`, "border"]]
}

/** The whole screen, `w` by `h`. */
export function renderManager(model: ManagerModel, w: number, h: number, ctx: FrameContext): string[] {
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
  const lines: Line[] = [top(model, w, ctx.ascii), rowOf(tabRow(model, iw))]
  const hint = fitHint(footerItems(model, split, ctx.ascii), iw)
  const footer = styleHint(hint, ctx.theme)
  const action = trunc(actionLine(model, ctx), iw)
  if (split) {
    const L = Math.floor((iw - 3) * 0.5)
    const dx = 2 + L + 1
    const rw = w - 2 - (dx + 2)
    const yRule = h - 5
    const bodyH = Math.max(0, yRule - yTop)
    lines.push(rule(w, ctx.ascii, { at: dx, ch: b.down }))
    const left = listLines(model, L, bodyH, ctx)
    const right: Line[] = []
    const row = model.current()
    const focused = model.focus === "details"
    const heading = (title: string): Line => [
      [title, focused ? "b accent" : "b fg2"],
      ...(focused ? ([["  ← list", "muted"]] as Seg[]) : []),
    ]
    if (model.showsProgress() && model.batch) {
      const at: { follow?: number } = {}
      const body = progressLines(model.batch, rw, ctx, true, at)
      right.push(heading("Progress"), [], ...paneWindow(model, "progress", body, bodyH - 2, at.follow))
    } else if (row) {
      const body = detailLines(model, row, rw, { focusSettings: focused })
      right.push(heading("Details"), [], ...paneWindow(model, `details ${row.key}`, body, bodyH - 2))
    }
    const divider = model.focus === "details" ? "borderFocused" : "border"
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
    const page = narrowPage(model)
    let body: Line[]
    if (page === "progress" && model.batch) {
      const at: { follow?: number } = {}
      body = paneWindow(model, "progress", progressLines(model.batch, iw, ctx, true, at), room, at.follow)
    } else if (page === "details")
      body = paneWindow(model, `details ${model.current()?.key}`, detailsPage(model, iw, h < 30), room)
    else body = listLines(model, iw, room, ctx)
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

/** The page the one-column layout shows over the list, if any. */
export function narrowPage(model: ManagerModel): "details" | "progress" | undefined {
  return model.page ?? (model.showsProgress() ? "progress" : undefined)
}
