// Runs one action over several packages, one after another, with a status per package. A
// failure is recorded with the host's own error text and the rest still run; cancelling stops
// the package in progress (an install keeps the old copy, or none) and skips the others.
import type {
  ExtensionAdmin,
  ExtensionOperationOptions,
  ExtensionProgress,
  ExtensionScope,
  ExtensionStatusMetadata,
} from "@amira/api"

export type Op = "install" | "update" | "remove" | "enable" | "disable"
export type ItemStatus = "pending" | "running" | "ok" | "failed" | "cancelled"

export interface BatchItem {
  key: string
  name: string
  scope: ExtensionScope
  op: Op
  status: ItemStatus
  /** The host's install phase while running, e.g. "fetching" or "dependencies". */
  phase?: string
  percent?: number
  /** What it ended as, e.g. "installed 0.1.0" or "up to date 0.6.2". */
  result?: string
  /** Whether the result changed anything (an update to the same version did not). */
  changed?: boolean
  error?: string
  /** For a failed install or update: whether a copy was installed before (and is kept). */
  kept?: string
  startedAt?: number
  endedAt?: number
}

export interface Batch {
  op: Op
  /** The scope every item shares, for the heading; mixed batches have none. */
  scope?: ExtensionScope
  items: BatchItem[]
  running: boolean
  cancelled: boolean
  startedAt: number
  controller: AbortController
}

export const OP_VERBS: Record<Op, { doing: string; done: string }> = {
  install: { doing: "Installing", done: "Installed" },
  update: { doing: "Updating", done: "Updated" },
  remove: { doing: "Removing", done: "Removed" },
  enable: { doing: "Enabling", done: "Enabled" },
  disable: { doing: "Disabling", done: "Disabled" },
}

export function createBatch(
  op: Op,
  targets: { key: string; name: string; scope: ExtensionScope }[],
  parent?: AbortSignal,
): Batch {
  const controller = new AbortController()
  if (parent) parent.addEventListener("abort", () => controller.abort(parent.reason), { once: true })
  const scopes = new Set(targets.map((t) => t.scope))
  return {
    op,
    ...(scopes.size === 1 ? { scope: [...scopes][0]! } : {}),
    items: targets.map((t) => ({ ...t, op, status: "pending" })),
    running: true,
    cancelled: false,
    startedAt: Date.now(),
    controller,
  }
}

export interface BatchHooks {
  /** Something changed: redraw. */
  changed(): void
  /** Host warnings, e.g. that a cached index was used. */
  warn(message: string): void
  /** Lifecycle metadata of what was installed (experimental, deprecated). */
  status?(name: string, value: ExtensionStatusMetadata): void
  now?: () => number
}

export const engineMismatch = (error: string | undefined) =>
  !!error && /needs Amira extension API/.test(error)

export const counts = (batch: Batch) => ({
  done: batch.items.filter((i) => i.status === "ok" || i.status === "failed").length,
  ok: batch.items.filter((i) => i.status === "ok").length,
  failed: batch.items.filter((i) => i.status === "failed").length,
  cancelled: batch.items.filter((i) => i.status === "cancelled").length,
})

export async function runBatch(batch: Batch, admin: ExtensionAdmin, hooks: BatchHooks): Promise<void> {
  const now = hooks.now ?? Date.now
  const signal = batch.controller.signal
  try {
    for (const item of batch.items) {
      if (signal.aborted) break
      item.status = "running"
      item.startedAt = now()
      hooks.changed()
      try {
        await perform(item, admin, signal, hooks)
        if (item.status === "running") item.status = "ok"
      } catch (error) {
        if (signal.aborted) {
          item.status = "cancelled"
          break
        }
        item.status = "failed"
        item.error = error instanceof Error ? error.message : String(error)
      } finally {
        item.endedAt = now()
        delete item.phase
        delete item.percent
        hooks.changed()
      }
    }
  } finally {
    for (const item of batch.items)
      if (item.status === "pending" || item.status === "running") item.status = "cancelled"
    batch.cancelled = signal.aborted
    batch.running = false
    hooks.changed()
  }
}

async function perform(item: BatchItem, admin: ExtensionAdmin, signal: AbortSignal, hooks: BatchHooks) {
  const before = admin.list().find((p) => p.name === item.name && p.scope === item.scope)
  if (before) item.kept = before.version
  const opts: ExtensionOperationOptions = {
    signal,
    onProgress: (p: ExtensionProgress) => {
      if (signal.aborted || p.name !== item.name) return
      item.phase = p.phase
      if (p.percent !== undefined) item.percent = p.percent
      else delete item.percent
      hooks.changed()
    },
    log: (message) => hooks.warn(message),
    onStatus: (name, value) => hooks.status?.(name, value),
  }
  switch (item.op) {
    case "install": {
      item.phase = "resolving"
      // Once the host has returned, the package is in place: a cancel that lands now is too late
      // to undo it, so the item reports what happened rather than "cancelled".
      const result = await admin.install(item.name, item.scope, opts)
      for (const w of result.warnings) hooks.warn(w)
      item.result = `installed ${result.version}`
      item.changed = true
      hooks.status?.(result.name, result)
      return
    }
    case "update": {
      item.phase = "queued"
      let outcome: { version: string; changed: boolean; error?: string } | undefined
      await admin.update([item.name], item.scope, opts, (r) => {
        if (r.name !== item.name) return
        outcome = r
        for (const w of r.warnings ?? []) hooks.warn(w)
        if (!r.error) hooks.status?.(r.name, r)
      })
      if (!outcome) throw new Error(`${item.name} was not updated`)
      if (outcome.error) throw new Error(outcome.error)
      item.changed = outcome.changed
      item.result = outcome.changed
        ? `updated ${before?.version ? `${before.version} → ` : ""}${outcome.version}`
        : `up to date ${outcome.version}`
      return
    }
    case "remove":
      item.phase = "removing"
      admin.remove(item.name, item.scope)
      item.result = "removed"
      item.changed = true
      return
    case "enable":
    case "disable": {
      const changed = admin.setEnabled(item.name, item.op === "enable")
      item.changed = changed
      item.result = changed ? `${item.op}d` : `already ${item.op}d`
      return
    }
  }
}

/** One line per package and a heading, for the conversation once a batch ends. */
export function batchSummary(batch: Batch): { text: string; level: "info" | "warning" } {
  const c = counts(batch)
  const verb = OP_VERBS[batch.op]
  const head = `${verb.done} ${c.ok} of ${batch.items.length}${batch.scope ? ` (${batch.scope} scope)` : ""}${c.failed ? `, ${c.failed} failed` : ""}${c.cancelled ? `, ${c.cancelled} cancelled` : ""}.`
  const lines = batch.items.map((i) =>
    i.status === "ok"
      ? `${i.name}: ${i.result ?? "done"}`
      : i.status === "failed"
        ? `${i.name}: failed: ${i.error ?? "unknown error"}`
        : `${i.name}: cancelled`,
  )
  const changed = batch.items.some((i) => i.status === "ok" && i.changed)
  return {
    text: [head, ...lines, ...(changed ? ["/reload loads the changes."] : [])].join("\n"),
    level: c.failed || c.cancelled ? "warning" : "info",
  }
}
