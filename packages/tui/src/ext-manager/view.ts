// The extension manager as a full-screen overlay: keys move, tick, search and filter; actions
// hand their targets to the controller (open.ts), which runs them as a batch.
import type { ExtensionScope } from "@amira/api"
import { chromeGlyphs, type InputEvent, matchesKey, type RenderContext, Spinner } from "@amira/tui-kit"
import type { LocalOverlay } from "../app/overlays.ts"
import { asciiGlyphs } from "../glyphs.ts"
import { counts, type Op } from "./batch.ts"
import { hasSettings } from "./details.ts"
import { type ManagerModel, type Row, rowKey } from "./model.ts"
import { narrowPage, renderManager, SPLIT_WIDTH } from "./render.ts"
import { clean } from "./text.ts"

export interface BatchTarget {
  key: string
  name: string
  scope: ExtensionScope
}

export interface ManagerActions {
  /** Hides the manager; a running batch goes on. */
  close(): void
  /** Starts a batch over the targets. */
  start(op: Op, targets: BatchTarget[]): void
  /** Cancels the running batch. */
  cancel(): void
  /** Opens a package's settings dialog in place of the manager, then comes back. */
  openSettings(name: string): void
  /** The overlay was taken down from outside. */
  disposed(): void
  now?: () => number
}

const BUSY = "A batch is running; ctrl+c cancels it."

export class ManagerView implements LocalOverlay {
  readonly model: ManagerModel
  readonly #actions: ManagerActions
  #split = true

  constructor(model: ManagerModel, actions: ManagerActions) {
    this.model = model
    this.#actions = actions
  }

  get refreshIntervalMs(): number | undefined {
    return this.model.batch?.running ? Spinner.INTERVAL_MS : undefined
  }

  dispose(): void {
    this.#actions.disposed()
  }

  render(width: number, ctx: RenderContext): string[] {
    this.#split = width >= SPLIT_WIDTH
    const frames = chromeGlyphs(ctx.glyphs).spinnerFrames
    const now = this.#actions.now?.() ?? Date.now()
    const spinner = frames[Math.floor(now / Spinner.INTERVAL_MS) % frames.length] ?? "*"
    return renderManager(this.model, width, ctx.rows, {
      theme: ctx.theme,
      ascii: asciiGlyphs(),
      spinner,
      now,
    })
  }

  handleInput(e: InputEvent): boolean {
    const m = this.model
    if (e.type === "mouse") {
      // The wheel goes where the keys go: the focused pane scrolls, else the list moves.
      if (e.action === "wheel" && (e.button === "up" || e.button === "down")) {
        const down = e.button === "down"
        if (this.#paneFocused()) m.scrollPane(down ? 3 : -3)
        else m.move(down ? 1 : -1)
      }
      return true
    }
    if (e.type === "paste") {
      if (m.searching) {
        m.query[m.searching] += clean(e.text).replace(/\s+/g, " ")
        m.cursor[m.searching] = m.rows(m.searching)[0]?.key
      }
      return true
    }
    if (e.type !== "key") return true
    if (matchesKey(e, "c", { ctrl: true })) {
      if (m.batch?.running) this.#actions.cancel()
      else this.#actions.close()
      return true
    }
    if (m.confirm) {
      const confirm = m.confirm
      m.confirm = undefined
      if (matchesKey(e, "y")) confirm.run()
      return true
    }
    m.message = undefined
    if (m.searching) return this.#search(e)
    if (matchesKey(e, "escape")) {
      const page = this.#split ? undefined : narrowPage(m)
      if (page === "progress" && !m.batch?.running) {
        m.batchSeen = true
        m.page = undefined
        m.paneScroll = undefined
      } else if (page === "details") {
        m.page = undefined
        m.paneScroll = undefined
      } else this.#actions.close()
      return true
    }
    if (matchesKey(e, "tab", { shift: true })) m.switchTab(-1)
    else if (matchesKey(e, "tab")) m.switchTab(1)
    else if (matchesKey(e, "up") || matchesKey(e, "k")) this.#move(-1)
    else if (matchesKey(e, "down") || matchesKey(e, "j")) this.#move(1)
    else if (matchesKey(e, "pageup")) this.#move(-10)
    else if (matchesKey(e, "pagedown")) this.#move(10)
    else if (matchesKey(e, "home")) this.#moveTo("first")
    else if (matchesKey(e, "end")) this.#moveTo("last")
    else if (matchesKey(e, "right") && this.#split && (m.current() || m.showsProgress())) {
      // Focus goes to the pane as it is: details, or the batch's progress to scroll through.
      if (m.focus !== "details") m.paneScroll = undefined
      m.focus = "details"
    } else if (matchesKey(e, "left") && this.#split) {
      m.focus = "list"
      m.paneScroll = undefined
    } else if (matchesKey(e, "enter")) this.#enter()
    else if (matchesKey(e, "space")) m.toggleTick()
    else if (matchesKey(e, "a")) m.tickAll()
    else if (matchesKey(e, "/") && m.tab !== "updates") {
      m.searching = m.tab
      m.focus = "list"
      m.page = undefined
    } else if (matchesKey(e, "t") && m.tab === "browse") m.cycleTag()
    else if (matchesKey(e, "p")) m.cycleScope()
    else if (matchesKey(e, "r")) this.#retry()
    else if (matchesKey(e, "i")) this.#install()
    else if (matchesKey(e, "u")) this.#update()
    else if (matchesKey(e, "e")) this.#enable()
    else if (matchesKey(e, "x")) this.#remove()
    else if (matchesKey(e, "c")) this.#settings()
    return true
  }

  #search(e: Extract<InputEvent, { type: "key" }>): boolean {
    const m = this.model
    const tab = m.searching!
    const before = m.query[tab]
    if (matchesKey(e, "escape")) {
      m.query[tab] = ""
      m.searching = undefined
    } else if (matchesKey(e, "enter") || matchesKey(e, "down") || matchesKey(e, "tab"))
      m.searching = undefined
    else if (matchesKey(e, "backspace")) m.query[tab] = m.query[tab].slice(0, -1)
    else if (e.text && !e.ctrl && !e.alt) m.query[tab] += clean(e.text)
    if (m.query[tab] !== before) {
      // A new search starts at its first result, not at a ticked row it left behind.
      m.cursor[tab] = m.rows(tab)[0]?.key
      m.scroll[tab] = 0
    }
    return true
  }

  /** Whether up/down scroll the details or progress pane rather than move the list. */
  #paneFocused(): boolean {
    return this.#split ? this.model.focus === "details" : narrowPage(this.model) !== undefined
  }

  #move(delta: number): void {
    if (this.#paneFocused()) this.model.scrollPane(delta)
    else this.model.move(delta)
  }

  #moveTo(end: "first" | "last"): void {
    if (!this.#paneFocused()) this.model.moveTo(end)
    else this.model.paneScroll = end === "first" ? 0 : Number.MAX_SAFE_INTEGER
  }

  #enter(): void {
    const m = this.model
    const row = m.current()
    if (!row) return
    const inDetails = this.#split ? m.focus === "details" : m.page === "details"
    if (inDetails) {
      if (hasSettings(row)) this.#settings()
      return
    }
    m.batchSeen = true
    m.paneScroll = undefined
    if (this.#split) m.focus = "details"
    else m.page = "details"
  }

  #idle(): boolean {
    if (!this.model.batch?.running) return true
    this.model.message = { text: BUSY, tone: "warning" }
    return false
  }

  #retry(): void {
    const batch = this.model.batch
    if (!batch || !this.#idle()) return
    const failed = batch.items.filter((i) => i.status === "failed")
    if (!failed.length) return
    this.#actions.start(
      batch.op,
      failed.map(({ key, name, scope }) => ({ key, name, scope })),
    )
  }

  #install(): void {
    const m = this.model
    if (!this.#idle()) return
    if (m.tab !== "browse") {
      const row = m.current()
      if (row && !row.installed && row.entry) this.#actions.start("install", [this.#installTarget(row)])
      return
    }
    if (!m.data.index) return
    const targets = m.targets().filter((r) => r.entry)
    if (targets.length)
      this.#actions.start(
        "install",
        targets.map((r) => this.#installTarget(r)),
      )
  }

  #installTarget(row: Row) {
    const scope = this.model.installScope
    return { key: rowKey({ name: row.name, scope }), name: row.name, scope }
  }

  #installedTargets(): BatchTarget[] {
    return this.model
      .targets()
      .flatMap((r) =>
        r.installed ? [{ key: rowKey(r.installed), name: r.name, scope: r.installed.scope }] : [],
      )
  }

  #update(): void {
    const m = this.model
    if (!this.#idle()) return
    if (m.tab !== "updates" || m.ticks.updates.size) {
      const targets = this.#installedTargets()
      if (targets.length) this.#actions.start("update", targets)
      return
    }
    // Update all leaves out an untrusted project's packages: updating fetches the source its
    // lock file names and installs its dependencies. Ticking one updates it on purpose.
    const rows = m.rows("updates")
    const trusted = m.updateAll()
    const skipped = rows.length - trusted.length
    if (skipped)
      m.message = {
        text: `Left out ${skipped} package${skipped === 1 ? "" : "s"} of the untrusted project; tick to update.`,
        tone: "warning",
      }
    if (trusted.length)
      this.#actions.start(
        "update",
        trusted.map((r) => ({ key: r.key, name: r.name, scope: r.installed!.scope })),
      )
  }

  #enable(): void {
    const m = this.model
    if (!this.#idle()) return
    const cur = m.current()?.installed
    if (!cur) return
    const op: Op = cur.enabled ? "disable" : "enable"
    const seen = new Set<string>()
    const targets = this.#installedTargets().filter((t) => !seen.has(t.name) && seen.add(t.name))
    if (targets.length) this.#actions.start(op, targets)
  }

  #remove(): void {
    const m = this.model
    if (!this.#idle()) return
    const targets = this.#installedTargets()
    if (!targets.length) return
    const scopes = new Set(targets.map((t) => t.scope))
    const what = targets.length === 1 ? targets[0]!.name : `${targets.length} packages`
    m.confirm = {
      question: `Remove ${what}${scopes.size === 1 ? ` from ${[...scopes][0]} scope` : ""}?`,
      yes: "removes",
      run: () => this.#actions.start("remove", targets),
    }
  }

  #settings(): void {
    const row = this.model.current()
    const name = row?.standalone ? row.standalone.identity : row?.installed?.settings ? row.name : undefined
    // Settings take the manager's place; a batch that ended meanwhile would end the command under them.
    if (name && this.#idle()) this.#actions.openSettings(name)
  }

  /** How many failed in the last batch, for tests. */
  get failed(): number {
    return this.model.batch ? counts(this.model.batch).failed : 0
  }
}
