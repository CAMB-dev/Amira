// Opens the tasks hub for a command (/tasks, and /agents and /jobs on their tabs) and carries
// out what it asks for. The command ends when the hub closes or hands the screen to a live
// view; Esc in that view brings the hub back as it was, with the source the command gave.
import type { CommandContext, FrontendView, TaskEntry, TasksHubOptions, TasksSource } from "@amira/api"
import type { LocalOverlay } from "../app/overlays.ts"
import { TasksModel } from "./model.ts"
import { TasksHubView } from "./view.ts"

export interface TasksHubDeps {
  overlays: {
    readonly hasFullscreen: boolean
    readonly dialogs: { readonly length: number }
    openLocalOverlay(overlay: LocalOverlay): () => void
  }
  /**
   * Shows a live view in the hub's place, with Esc there leading back; false when it cannot
   * now (e.g. another conversation is in the foreground).
   */
  openView(view: FrontendView, back: { onBack: () => void; label: string }): boolean
  requestRender(): void
  now?: () => number
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** Resolves false when it cannot open now; true once the hub is closed or has handed over. */
/**
 * The app's `openTasks`: the hub belongs to the main session, so its live views open only while
 * `foreground()` says the main session is in front (not quitting, no other conversation focused).
 */
export function tasksHubOpener(
  overlays: TasksHubDeps["overlays"] & {
    openView(view: FrontendView, back: { onBack: () => void; label: string }): boolean
  },
  screen: { requestRender(): void },
  foreground: () => boolean,
) {
  const openView: TasksHubDeps["openView"] = (view, back) => foreground() && overlays.openView(view, back)
  const requestRender = () => screen.requestRender()
  return (ctx: CommandContext, source: TasksSource, options: TasksHubOptions = {}) =>
    openTasksHub(ctx, source, options, { overlays, openView, requestRender })
}

export function openTasksHub(
  ctx: CommandContext,
  source: TasksSource,
  options: TasksHubOptions,
  deps: TasksHubDeps,
): Promise<boolean> {
  if (deps.overlays.hasFullscreen || deps.overlays.dialogs.length || ctx.signal.aborted)
    return Promise.resolve(false)
  const model = new TasksModel(source, options.tab ?? "all")
  return new Promise<boolean>((resolve) => {
    let shown = false
    /** A review's dialogs are up in place of the hub; it comes back after them. */
    let reviewing = false
    let ended = false
    let close: (() => void) | undefined
    const end = () => {
      if (ended) return
      ended = true
      ctx.signal.removeEventListener("abort", onAbort)
      resolve(true)
    }
    const hide = () => {
      if (!shown) return
      shown = false
      const c = close
      close = undefined
      c?.()
    }
    const show = () => {
      if (shown || ctx.signal.aborted) return
      // A context gone stale (another session now) has nothing to show any more.
      model.refresh()
      if (model.error && !model.entries.length && ended) return
      shown = true
      close = deps.overlays.openLocalOverlay(view)
    }
    const onAbort = () => {
      hide()
      end()
    }
    const print = (text: string, level?: "info" | "warning" | "error") => {
      try {
        ctx.print(text, level)
      } catch {
        // The command's printer may have been retired with its session.
      }
    }
    const printEntry = (entry: TaskEntry) => {
      const text = source.print?.(entry.id)
      hide()
      end()
      print(text ?? `${entry.id} is no longer listed.`)
    }
    const view = new TasksHubView(model, {
      close: () => {
        hide()
        end()
      },
      disposed: () => {
        // Taken down from outside, e.g. by a view opened over it.
        if (!shown) return
        shown = false
        close = undefined
        if (!reviewing) end()
      },
      ...(deps.now ? { now: deps.now } : {}),
      open(entry) {
        const target = source.view?.(entry.id)
        if (!target) return printEntry(entry)
        hide()
        const opened = deps.openView(target, { onBack: show, label: "back to tasks" })
        end()
        if (!opened) print(source.print?.(entry.id) ?? `${entry.id} is no longer listed.`)
      },
      print: printEntry,
      review(entry) {
        if (!source.review) return
        reviewing = true
        hide()
        deps.requestRender()
        void source
          .review(entry.id, ctx)
          .catch((error) => print(message(error), "error"))
          .finally(() => {
            reviewing = false
            model.refresh()
            if (ctx.signal.aborted) return end()
            show()
          })
      },
      run(doing, act) {
        model.busy = doing
        deps.requestRender()
        void act()
          .then(
            (outcome) => {
              model.message = {
                text: outcome.text,
                tone: outcome.level === "warning" ? "warning" : outcome.level === "error" ? "error" : "text",
              }
              print(outcome.text, outcome.level)
            },
            (error) => {
              model.message = { text: message(error), tone: "error" }
              print(message(error), "error")
            },
          )
          .finally(() => {
            model.busy = undefined
            model.refresh()
            deps.requestRender()
          })
      },
    })
    ctx.signal.addEventListener("abort", onAbort, { once: true })
    show()
  })
}
