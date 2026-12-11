// Opens the extension manager for a command (/ext with no arguments) and runs what it starts.
// The command waits until the manager is closed and its batch has finished; Esc hides the
// manager while a batch runs, which then reports in the conversation.
import { API_VERSION, type CommandContext, extensionStatusNotice } from "@amira/api"
import type { LocalOverlay } from "../app/overlays.ts"
import { type Batch, batchSummary, createBatch, type Op, runBatch } from "./batch.ts"
import { ManagerModel } from "./model.ts"
import { ManagerView } from "./view.ts"

export interface ManagerDeps {
  overlays: {
    readonly hasFullscreen: boolean
    readonly dialogs: { readonly length: number }
    openLocalOverlay(overlay: LocalOverlay): () => void
  }
  requestRender(): void
  now?: () => number
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** Resolves false when it cannot open now; true once closed with no batch still running. */
export function openExtensionManager(ctx: CommandContext, deps: ManagerDeps): Promise<boolean> {
  const admin = ctx.session.extensionAdmin
  if (!admin || deps.overlays.hasFullscreen || deps.overlays.dialogs.length || ctx.signal.aborted)
    return Promise.resolve(false)
  const model = new ManagerModel(
    {
      apiVersion: API_VERSION,
      cwd: ctx.cwd,
      installed: admin.list(),
      standalone: admin.settings?.().filter((t) => t.standalone) ?? [],
    },
    admin.contents ? (p) => admin.contents?.(p.name, p.scope) : undefined,
  )
  return new Promise<boolean>((resolve) => {
    let shown = false
    /** The settings dialog opened from the manager is up; the manager comes back after it. */
    let dialog = false
    let finished = false
    let close: (() => void) | undefined
    const index = new AbortController()
    const statusNotices = new Set<string>()
    // The admin is fenced to the command: once it is cancelled or the session switched, every
    // read throws. What runs after a batch must not depend on it, or the command never ends.
    const listed = () => {
      if (ctx.signal.aborted) return undefined
      try {
        return admin.list()
      } catch {
        return undefined
      }
    }
    const finish = (batch: Batch, op: Op) => {
      const installed = listed()
      if (installed) model.setInstalled(installed)
      // What worked is done with; failed ticks stay for a retry.
      for (const item of batch.items) {
        if (item.status !== "ok") continue
        for (const tab of ["browse", "installed", "updates"] as const) {
          model.ticks[tab].delete(item.name)
          model.ticks[tab].delete(item.key)
        }
      }
      const summary = batchSummary(batch)
      ctx.print(summary.text, summary.level)
      const untrusted = (name: string) =>
        installed?.some((p) => p.scope === "project" && p.name === name && !p.trusted)
      if (
        op === "install" &&
        batch.items.some((i) => i.status === "ok" && i.scope === "project" && untrusted(i.name))
      )
        ctx.print(
          "Project packages load once you trust the project: Amira asks at the next start (or run amira ext trust, then restart).",
          "warning",
        )
    }
    const settle = () => {
      if (shown || dialog || finished || model.batch?.running) return
      finished = true
      index.abort()
      ctx.signal.removeEventListener("abort", onAbort)
      resolve(true)
    }
    const hide = () => {
      if (!shown) return settle()
      shown = false
      const c = close
      close = undefined
      c?.()
      settle()
    }
    const show = () => {
      shown = true
      close = deps.overlays.openLocalOverlay(view)
    }
    const onAbort = () => {
      model.batch?.controller.abort(ctx.signal.reason)
      hide()
    }
    const view = new ManagerView(model, {
      close: hide,
      cancel: () => model.batch?.controller.abort(new Error("cancelled")),
      disposed: () => {
        if (!shown) return
        shown = false
        close = undefined
        settle()
      },
      ...(deps.now ? { now: deps.now } : {}),
      start(op, targets) {
        const batch = createBatch(op, targets, ctx.signal)
        model.batch = batch
        model.batchSeen = false
        model.page = undefined
        model.focus = "list"
        model.paneScroll = undefined
        deps.requestRender()
        void runBatch(batch, admin, {
          changed: () => deps.requestRender(),
          warn: (text) => ctx.print(text, "warning"),
          status: (name, value) => {
            const notice = extensionStatusNotice(name, value)
            if (!notice || statusNotices.has(name)) return
            statusNotices.add(name)
            ctx.print(notice.message, notice.level === "warning" ? "warning" : "info")
          },
          ...(deps.now ? { now: deps.now } : {}),
        })
          .catch(() => {})
          .then(() => {
            try {
              finish(batch, op)
            } catch (error) {
              ctx.print(message(error), "error")
            } finally {
              deps.requestRender()
              settle()
            }
          })
      },
      openSettings(name) {
        if (!shown || model.batch?.running) return
        shown = false
        dialog = true
        const c = close
        close = undefined
        c?.()
        void ctx.ui
          .extensionSettings(name, { signal: ctx.signal })
          .catch((error) => ctx.print(message(error), "error"))
          .finally(() => {
            dialog = false
            if (ctx.signal.aborted || finished) return settle()
            const installed = listed()
            if (installed) model.setInstalled(installed)
            show()
          })
      },
    })
    ctx.signal.addEventListener("abort", onAbort, { once: true })
    show()
    admin.search("", index.signal).then(
      (result) => {
        model.setIndex(result.extensions)
        for (const w of result.warnings) ctx.print(w, "warning")
        deps.requestRender()
      },
      (error) => {
        if (index.signal.aborted) return
        model.setIndex(undefined, message(error))
        deps.requestRender()
      },
    )
  })
}
