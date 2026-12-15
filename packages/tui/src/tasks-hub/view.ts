// The tasks hub as a full-screen overlay: keys move, switch tabs, search and filter; actions
// on an entry go to the controller (open.ts), which opens views, prints and runs the source's
// actions. Stopping, merging and discarding ask first, on the action line, as the extension
// manager does.
import type { TaskEntry, TaskOutcome } from "@amira/api"
import { chromeGlyphs, type InputEvent, matchesKey, type RenderContext, Spinner } from "@amira/tui-kit"
import type { LocalOverlay } from "../app/overlays.ts"
import { clean } from "../ext-manager/text.ts"
import { asciiGlyphs, viewEllipsis } from "../glyphs.ts"
import { isWorktree, TAB_LABELS, type TasksModel } from "./model.ts"
import { renderHub, SPLIT_WIDTH } from "./render.ts"

export interface HubActions {
  /** Hides the hub; the command ends. */
  close(): void
  /** Opens the entry's live view (or prints it where it has none). */
  open(entry: TaskEntry): void
  /** Prints the entry into the conversation and closes the hub. */
  print(entry: TaskEntry): void
  /** Reviews a kept worktree over its diff in the frontend's dialogs, then comes back. */
  review(entry: TaskEntry): void
  /** Runs an action of the source; the hub shows `doing` until it has the outcome. */
  run(doing: string, act: () => Promise<TaskOutcome>): void
  /** The overlay was taken down from outside. */
  disposed(): void
  /** A live entry ended: reload the source, which may now list what it left (a kept worktree). */
  reload?(): void
  now?: () => number
}

const plural = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`

/** How many items a stop-all question names before "+N more". */
const NAMED = 3

/** `"Fix the parser" (coder), job1, job2 monitor, +2 more`: what stopping every live one takes down. */
function scope(entries: TaskEntry[]): string {
  const names = entries.map((e) =>
    e.tab === "agents" ? `"${e.title}" (${e.kind})` : e.kind === "monitor" ? `${e.id} monitor` : e.id,
  )
  const shown = names.length > NAMED + 1 ? names.slice(0, NAMED) : names
  return [...shown, ...(shown.length < names.length ? [`+${names.length - shown.length} more`] : [])].join(
    ", ",
  )
}

export class TasksHubView implements LocalOverlay {
  readonly model: TasksModel
  readonly #actions: HubActions
  #split = true

  constructor(model: TasksModel, actions: HubActions) {
    this.model = model
    this.#actions = actions
  }

  /** Redraws only while something animates: a working spinner or a running action. */
  get refreshIntervalMs(): number | undefined {
    const m = this.model
    return m.busy || m.entries.some((e) => e.state === "working") ? Spinner.INTERVAL_MS : undefined
  }

  dispose(): void {
    this.#actions.disposed()
  }

  render(width: number, ctx: RenderContext): string[] {
    this.#split = width >= SPLIT_WIDTH
    if (this.model.refresh()) this.#actions.reload?.()
    const frames = chromeGlyphs(ctx.glyphs).spinnerFrames
    const now = this.#actions.now?.() ?? Date.now()
    const spinner = frames[Math.floor(now / Spinner.INTERVAL_MS) % frames.length] ?? "*"
    return renderHub(this.model, width, ctx.rows, { theme: ctx.theme, ascii: asciiGlyphs(), spinner, now })
  }

  handleInput(e: InputEvent): boolean {
    const m = this.model
    if (e.type === "mouse") {
      if (e.action === "wheel" && (e.button === "up" || e.button === "down"))
        this.#move(e.button === "down" ? 3 : -3)
      return true
    }
    if (e.type === "paste") {
      if (m.searching) {
        m.query[m.searching] += clean(e.text).replace(/\s+/g, " ")
        m.resetCursor(m.searching)
      }
      return true
    }
    if (e.type !== "key") return true
    if (matchesKey(e, "c", { ctrl: true })) {
      this.#actions.close()
      return true
    }
    if (m.confirm) {
      const confirm = m.confirm
      m.confirm = undefined
      if (matchesKey(e, "y")) confirm.run()
      return true
    }
    if (m.busy) return true
    m.message = undefined
    if (m.searching) return this.#search(e)
    if (matchesKey(e, "escape")) {
      if (!this.#split && m.page) {
        m.page = undefined
        m.paneScroll = 0
      } else if (this.#split && m.focus === "details") m.focus = "list"
      else this.#actions.close()
      return true
    }
    const cur = m.current()
    if (matchesKey(e, "tab", { shift: true })) m.switchTab(-1)
    else if (matchesKey(e, "tab")) m.switchTab(1)
    else if (matchesKey(e, "up")) this.#move(-1)
    else if (matchesKey(e, "down")) this.#move(1)
    // k keeps a kept worktree, as on its review; it does nothing elsewhere.
    else if (matchesKey(e, "k")) {
      if (cur && isWorktree(cur)) this.#keep(cur)
    } else if (matchesKey(e, "pageup")) this.#move(-10)
    else if (matchesKey(e, "pagedown")) this.#move(10)
    else if (matchesKey(e, "home")) this.#moveTo("first")
    else if (matchesKey(e, "end")) this.#moveTo("last")
    else if (matchesKey(e, "right")) this.#details(true)
    else if (matchesKey(e, "left")) this.#details(false)
    else if (matchesKey(e, "enter")) this.#enter()
    else if (matchesKey(e, "f") && m.tab !== "worktrees") m.toggleFinished()
    else if (matchesKey(e, "/")) {
      m.searching = m.tab
      m.focus = "list"
      m.page = undefined
    } else if (matchesKey(e, "p")) this.#print()
    // Typed X arrives as x with the text "X" (or shift): it stops every live one in the tab.
    else if (matchesKey(e, "x") && (e.text === "X" || e.shift)) this.#stopAll()
    else if (matchesKey(e, "x")) this.#stop()
    else if (matchesKey(e, "m")) this.#merge()
    else if (matchesKey(e, "d")) this.#discard()
    return true
  }

  #search(e: Extract<InputEvent, { type: "key" }>): boolean {
    const m = this.model
    const tab = m.searching!
    if (matchesKey(e, "escape")) {
      m.query[tab] = ""
      m.searching = undefined
    } else if (matchesKey(e, "enter") || matchesKey(e, "down") || matchesKey(e, "tab"))
      m.searching = undefined
    else if (matchesKey(e, "backspace")) m.query[tab] = m.query[tab].slice(0, -1)
    else if (e.text && !e.ctrl && !e.alt) m.query[tab] += clean(e.text)
    m.resetCursor(tab)
    m.scroll[tab] = 0
    return true
  }

  #inDetails(): boolean {
    return this.#split ? this.model.focus === "details" : this.model.page === "details"
  }

  #move(delta: number): void {
    if (this.#inDetails()) this.model.scrollPane(delta)
    else this.model.move(delta)
  }

  #moveTo(end: "first" | "last"): void {
    if (this.#inDetails()) this.model.paneScroll = end === "first" ? 0 : Number.MAX_SAFE_INTEGER
    else this.model.moveTo(end)
  }

  #details(into: boolean): void {
    const m = this.model
    if (into && !m.current()) return
    m.paneScroll = 0
    if (this.#split) m.focus = into ? "details" : "list"
    else m.page = into ? "details" : undefined
  }

  #enter(): void {
    const cur = this.model.current()
    if (!cur) return
    if (isWorktree(cur)) this.#actions.review(cur)
    else this.#actions.open(cur)
  }

  #print(): void {
    const cur = this.model.current()
    if (cur) this.#actions.print(cur)
  }

  #stop(): void {
    const m = this.model
    const cur = m.current()
    if (!cur?.live || !m.source.stop) return
    const what = cur.tab === "agents" ? `${cur.title} (${cur.kind} ${cur.id})` : `${cur.id} (${cur.title})`
    m.confirm = {
      question: `Stop ${what}?`,
      yes: "stops it",
      run: () => this.#actions.run(`Stopping ${cur.id}${viewEllipsis()}`, () => m.source.stop!([cur.id])),
    }
  }

  #stopAll(): void {
    const m = this.model
    const live = m.live()
    if (!live.length || !m.source.stop) return
    const ids = live.map((e) => e.id)
    m.confirm = {
      question: `Stop the ${plural(live.length, "live task")} in ${TAB_LABELS[m.tab]} (${scope(live)})?${m.tab === "all" ? " Worktrees are not touched." : ""}`,
      yes: "stops them",
      run: () =>
        this.#actions.run(`Stopping ${plural(ids.length, "task")}${viewEllipsis()}`, () =>
          m.source.stop!(ids),
        ),
    }
  }

  #merge(): void {
    const m = this.model
    const cur = m.current()
    if (!cur || !isWorktree(cur) || !m.source.merge) return
    m.confirm = {
      question: `Merge the changes of ${cur.title} into the working tree?`,
      yes: "merges them",
      run: () => this.#actions.run(`Merging ${cur.id}${viewEllipsis()}`, () => m.source.merge!(cur.id)),
    }
  }

  #keep(cur: TaskEntry): void {
    const m = this.model
    if (!m.source.keep) return
    this.#actions.run(`Keeping ${cur.id}${viewEllipsis()}`, () => m.source.keep!(cur.id))
  }

  #discard(): void {
    const m = this.model
    const cur = m.current()
    if (!cur || !isWorktree(cur) || !m.source.discard) return
    m.confirm = {
      question: `Discard the worktree of ${cur.title} with its changes? This cannot be undone.`,
      yes: "discards it",
      run: () => this.#actions.run(`Discarding ${cur.id}${viewEllipsis()}`, () => m.source.discard!(cur.id)),
    }
  }
}
