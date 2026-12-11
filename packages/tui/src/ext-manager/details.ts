// The manager's right pane (or page): details of a row, or the progress of a batch.
import { formatDuration } from "@amira/api"
import { glyphs } from "../glyphs.ts"
import { type Batch, type BatchItem, counts, engineMismatch, OP_VERBS } from "./batch.ts"
import type { Paint } from "./list.ts"
import { compatible, type ManagerModel, needsNewer, type Row, statusBadge, updateOf } from "./model.ts"
import { cell, clean, keyValue, type Line, type Seg, wrap } from "./text.ts"

const sep: Seg = [` ${glyphs.separator} `, "dim"]

/** What the package registered, as "/btw · settings"; capped with "+N tools". */
function provides(model: ManagerModel, row: Row): Line {
  const p = row.installed
  if (!p) return [["install to see more", "muted"]]
  const c = model.contents(p)
  if (!c) return [["not known on this host", "muted"]]
  if (!c.loaded) return [[p.enabled ? "nothing loaded now" : "nothing while disabled", "muted"]]
  const parts: Seg[] = [
    ...c.commands.map((n): Seg => [`/${clean(n)}`, "command"]),
    ...c.tools.map((n): Seg => [clean(n), "fg2"]),
  ]
  const shown = parts.length > 6 ? parts.slice(0, 5) : parts
  const rest = c.tools.length - shown.filter(([, s]) => s === "fg2").length
  if (shown.length < parts.length && rest > 0) shown.push([`+${rest} tool${rest === 1 ? "" : "s"}`, "fg2"])
  if (c.settings) shown.push(["settings", "fg2"])
  if (!shown.length) return [["nothing registered", "muted"]]
  return shown.flatMap((s, i) => (i ? [sep, s] : [s]))
}

export function hasSettings(row: Row | undefined): boolean {
  return !!(row?.installed?.settings || row?.standalone)
}

export function detailLines(
  model: ManagerModel,
  row: Row,
  w: number,
  opts: { focusSettings?: boolean; title?: boolean; short?: boolean; settingsRow?: boolean } = {},
): Line[] {
  const api = model.data.apiVersion
  const p = row.installed
  const e = row.entry
  const up = p ? updateOf(p, model.data.index) : undefined
  const L: Line[] = []
  if (row.standalone) {
    const f = opts.focusSettings
    if (opts.title !== false) L.push([[row.name, "b fg"]], [])
    L.push(...keyValue("Status", [["standalone file, not a package", "fg"]], w))
    L.push(...keyValue("Source", [[clean(row.standalone.source), "fg2"]], w), [])
    if (opts.settingsRow !== false)
      L.push([
        [f ? `${glyphs.choice} ` : "  ", "accent b"],
        ["Settings", f ? "accent b" : "fg"],
        ["  ", ""],
        ["c", "b fg2"],
        [` open ${row.name}'s settings`, "muted"],
      ])
    return L
  }
  const description = clean(e?.description ?? p?.description ?? "")
  if (opts.title !== false) {
    const head: Line = [
      [row.name, "b fg"],
      [`  ${p ? p.version : (e?.version ?? "")}`, "fg2"],
    ]
    const badge = statusBadge(e ?? p, false)
    if (badge) head.push([`  ${badge}`, "muted"])
    L.push(head)
    if (description) L.push(...wrap([[description, "fg"]], w))
    L.push([])
  }
  const status: Line = !p
    ? [["not installed", "muted"]]
    : [
        [`${p.scope} scope`, "fg"],
        sep,
        p.enabled ? ["enabled", "success"] : ["disabled", "muted"],
        ...(p.scope === "project"
          ? [sep, p.trusted ? (["trusted", "muted"] as Seg) : (["not trusted", "warning"] as Seg)]
          : []),
        ...(p.shadowed ? [sep, ["shadowed by the project copy", "muted"] as Seg] : []),
      ]
  L.push(...keyValue("Status", status, w))
  if (p?.error) L.push(...keyValue("Problem", [[clean(p.error), "error"]], w))
  if (p && up)
    L.push(
      ...keyValue(
        "Version",
        [
          [p.version, "fg"],
          [" installed · ", "muted"],
          [up.version, "accent b"],
          [" in the index", "muted"],
        ],
        w,
      ),
    )
  else L.push(...keyValue("Version", [[p ? p.version : (e?.version ?? ""), "fg"]], w))
  const engine = p ? p.engine : e?.engine
  if (engine) {
    const ok = compatible(engine, api)
    L.push(
      ...keyValue(
        "Amira",
        [
          [clean(engine), "fg"],
          ok
            ? [`  works with this Amira (${api})`, "success"]
            : [
                `  ${needsNewer(engine, api) ? "needs a newer" : "made for an older"} Amira; this is ${api}`,
                "warning",
              ],
        ],
        w,
      ),
    )
  } else if (p || e) L.push(...keyValue("Amira", [["no engines field", "muted"]], w))
  const source = p?.source ?? e?.source
  if (source) L.push(...keyValue("Source", [[clean(source), "fg2"]], w))
  if (p && (p.pinned || p.installedAt)) {
    const at = p.installedAt ? p.installedAt.slice(0, 10) : ""
    L.push(
      ...keyValue(
        "Pinned",
        [
          ...(p.pinned ? ([[clean(p.pinned), "fg2"]] as Seg[]) : []),
          ...(at ? ([[`${p.pinned ? " · " : ""}installed ${at}`, "muted"]] as Seg[]) : []),
        ],
        w,
      ),
    )
  }
  const tags = (e?.tags ?? []).map(clean)
  if (tags.length) L.push(...keyValue("Tags", [[tags.join(" "), "muted"]], w))
  if (e?.homepage && !opts.short)
    L.push(...keyValue("Homepage", [[clean(e.homepage).replace(/^https?:\/\//, ""), "path"]], w))
  L.push([])
  L.push(...keyValue("Provides", provides(model, row), w))
  if (p?.settings && opts.settingsRow !== false) {
    const f = opts.focusSettings
    L.push([
      [f ? `${glyphs.choice} ` : "  ", "accent b"],
      ["Settings", f ? "accent b" : "fg"],
      ["  ", ""],
      ["c", "b fg2"],
      [` open ${row.name}'s settings`, "muted"],
    ])
  }
  const readme = p ? model.contents(p)?.readme : undefined
  if (readme && !opts.short) {
    L.push([])
    L.push([["README", "muted"]])
    L.push(...wrap([[clean(readme), "fg2"]], w))
  }
  return L
}

const PHASE: Record<string, string> = { dependencies: "installing dependencies" }

function failLines(item: BatchItem, w: number, indent: number): Line[] {
  const pad: Seg = [" ".repeat(indent), ""]
  const room = w - indent
  const hint: Line = []
  const nothing =
    item.op === "install" && !item.kept
      ? ` Nothing of ${item.name} was installed.`
      : item.kept && (item.op === "install" || item.op === "update")
        ? ` ${item.kept} stays installed.`
        : ""
  if (engineMismatch(item.error))
    hint.push(
      ["Update Amira with ", "muted"],
      ["/update", "command"],
      [", then ", "muted"],
      ["r", "b fg2"],
      [` retries it.${nothing}`, "muted"],
    )
  else hint.push(["r", "b fg2"], [` retries it.${nothing}`, "muted"])
  return [
    ...wrap([[clean(item.error ?? "unknown error"), "fg"]], room).map((r) => [pad, ...r]),
    ...wrap(hint, room).map((r) => [pad, ...r]),
  ]
}

/** The heading of a batch: "⠹ Installing 3 to user · 1 of 3 done · 1 failed". */
export function batchHeading(batch: Batch, p: Paint): Line {
  const c = counts(batch)
  const verb = OP_VERBS[batch.op]
  const n = batch.items.length
  const where = batch.scope ? (batch.op === "install" ? ` to ${batch.scope}` : ` in ${batch.scope}`) : ""
  if (batch.running)
    return [
      [`${p.spinner} `, "accent"],
      [`${verb.doing} ${n}`, "b fg"],
      [`${where} · ${c.done} of ${n} done${c.failed ? ` · ${c.failed} failed` : ""}`, "muted"],
    ]
  const bad = c.failed || c.cancelled
  return [
    [`${bad ? glyphs.error : glyphs.success} `, bad ? "error" : "success"],
    [`${verb.done} ${c.ok} of ${n}`, "b fg"],
    [
      `${where}${c.failed ? ` · ${c.failed} failed` : ""}${c.cancelled ? ` · ${c.cancelled} cancelled` : ""}`,
      "muted",
    ],
  ]
}

/** Per-package rows of a batch, with the error text and what to do under a failure. */
export function progressLines(
  batch: Batch,
  w: number,
  p: Paint,
  head = true,
  at: { follow?: number } = {},
): Line[] {
  const L: Line[] = []
  if (head) L.push(batchHeading(batch, p), [])
  // The line to keep in view while the batch runs: the package in progress (or next).
  const next =
    batch.items.find((i) => i.status === "running") ?? batch.items.find((i) => i.status === "pending")
  const nw = Math.min(24, Math.max(12, ...batch.items.map((i) => i.name.length + 2)))
  for (const item of batch.items) {
    if (item === next && batch.running) at.follow = L.length
    const name = cell(item.name, nw, "fg")
    const took = (since?: number, until?: number) =>
      since !== undefined ? ` · ${formatDuration((until ?? p.now) - since)}` : ""
    switch (item.status) {
      case "pending":
        L.push([["  ", ""], name, ["queued", "muted"]])
        break
      case "running": {
        const phase = PHASE[item.phase ?? ""] ?? item.phase ?? "working"
        const percent = item.percent !== undefined ? ` ${Math.round(item.percent)}%` : ""
        L.push([
          [`${p.spinner} `, "accent"],
          name,
          [`${phase}${percent}`, "accent"],
          [took(item.startedAt), "muted"],
        ])
        break
      }
      case "ok":
        L.push([
          [`${glyphs.success} `, "success"],
          name,
          [item.result ?? "done", item.changed ? "success" : "muted"],
          [took(item.startedAt, item.endedAt), "muted"],
        ])
        break
      case "failed":
        L.push([[`${glyphs.error} `, "error"], name, ["failed", "error"]])
        L.push(...failLines(item, w, 2 + nw))
        break
      case "cancelled":
        L.push([["  ", ""], name, ["cancelled", "warning"]])
        break
    }
  }
  return L
}
