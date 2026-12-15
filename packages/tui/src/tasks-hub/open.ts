// Opens the tasks hub for a command (/tasks, and /agents and /jobs on their tabs) and carries
// out what it asks for. The command ends when the hub closes or hands the screen to a live
// view; Esc in that view brings the hub back as it was, with the source the command gave.
import type {
  CommandContext,
  FrontendView,
  TaskEntry,
  TaskOutcome,
  TasksHubOptions,
  TasksSource,
} from "@amira/api"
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
  /** Whether the hub's session is in front; the hub comes back (after a view or review) only then. */
  foreground?: () => boolean
  requestRender(): void
  now?: () => number
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** The action line's text for an outcome: its summary, or its first line. */
function shortOutcome(o: TaskOutcome): string {
  if (o.summary) return o.summary
  const [first = "", ...rest] = o.text.split("\n")
  return rest.some((l) => l.trim()) ? `${first} (details printed above)` : first
}

/**
 * The app's `openTasks`: the hub belongs to the main session, so it and its live views show
 * only while `foreground()` says the main session is in front (not quitting, no other
 * conversation focused).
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
    openTasksHub(ctx, source, options, { overlays, openView, foreground, requestRender })
}

/** Resolves false when it cannot open now; true once the hub is closed or has handed over. */
export function openTasksHub(
  ctx: CommandContext,
  source: TasksSource,
  options: TasksHubOptions,
  deps: TasksHubDeps,
): Promise<boolean> {
  if (
    deps.overlays.hasFullscreen ||
    deps.overlays.dialogs.length ||
    ctx.signal.aborted ||
    (deps.foreground && !deps.foreground())
  )
    return Promise.resolve(false)
  const model = new TasksModel(source, options.tab ?? "all")
  return new Promise<boolean>((resolve) => {
    let shown = false
    /** A review's dialogs are up in place of the hub; it comes back after them. */
    let reviewing = false
    let ended = false
    let close: (() => void) | undefined
    /** A reload under way, so ended entries do not start one each frame. */
    let reloading: Promise<void> | undefined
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
      // Another conversation in front (or quitting): the hub stays away, its command done.
      if (deps.foreground && !deps.foreground()) return end()
      // A context gone stale (another session now) has nothing to show any more.
      model.refresh()
      if (model.error && !model.entries.length && ended) return
      shown = true
      close = deps.overlays.openLocalOverlay(view)
    }
    /** Reloads the source; a failure is a notice, and what was read before stays usable. */
    const reload = () => {
      if (!source.refresh || reloading) return reloading
      reloading = source
        .refresh()
        .then(
          () => {
            model.notice = undefined
          },
          (error) => {
            model.notice = `Some tasks cannot be listed: ${message(error)}`
          },
        )
        .finally(() => {
          reloading = undefined
          model.refresh()
          deps.requestRender()
        })
      return reloading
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
    const fail = (error: unknown) => {
      model.message = { text: message(error), tone: "error" }
      deps.requestRender()
    }
    /** What `p` prints, read before the hub goes so a failure stays on its action line. */
    const printEntry = (entry: TaskEntry) => {
      let text: string | undefined
      try {
        text = source.print?.(entry.id)
      } catch (error) {
        return fail(error)
      }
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
      reload: () => void reload(),
      ...(deps.now ? { now: deps.now } : {}),
      open(entry) {
        let target: FrontendView | undefined
        try {
          target = source.view?.(entry.id)
        } catch (error) {
          return fail(error)
        }
        if (!target) return printEntry(entry)
        hide()
        let opened: boolean
        try {
          opened = deps.openView(target, { onBack: show, label: "back to tasks" })
        } catch (error) {
          // Nothing took the screen: the hub comes back with what went wrong.
          show()
          return fail(error)
        }
        end()
        if (opened) return
        try {
          print(source.print?.(entry.id) ?? `${entry.id} is no longer listed.`)
        } catch (error) {
          print(message(error), "error")
        }
      },
      print: printEntry,
      review(entry) {
        if (!source.review) return
        reviewing = true
        hide()
        deps.requestRender()
        void source
          .review(entry.id)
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
                text: shortOutcome(outcome),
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
    // Read what the source cannot list synchronously (kept worktrees) once the hub is up.
    void reload()
  })
}
