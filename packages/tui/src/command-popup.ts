import type { CommandCandidate, CommandInfo } from "@amira/api"
import {
  type Component,
  HitRegions,
  type InputEvent,
  key,
  type MouseInput,
  type RenderContext,
  truncateToWidth,
} from "@amira/tui-kit"
import { viewEllipsis } from "./glyphs.ts"
import { defaultKeybindings, type Keybindings } from "./keybindings.ts"
import { pickerRows } from "./picker.ts"

type Completion = { command?: string; candidates: CommandCandidate[] }

/** A command or skill, for the usage line shown once its arguments are typed. */
type Usage = Pick<CommandInfo, "name" | "description" | "hint"> & { aliases?: string[] }

/** Where the popup gets its candidates; the CommandHost in the app (commands or skills). */
export interface CompletionSource {
  /** Answers at once when it can (command names always), so the list shows with the key. */
  complete(line: string): Completion | Promise<Completion>
  list(): Usage[]
}

/**
 * What the popup opens for: "/" commands, or "$" skills. Text after a "$" is often prose
 * ("$HOME is empty"), so Enter there runs a skill only when the typed name is the start of
 * the highlighted one, or it was picked; otherwise the editor sends the text as typed.
 */
export type PopupSigil = "/" | "$"

/** What a key did to the popup. */
export type PopupAction =
  | { type: "handled" }
  /** Put this text in the editor (Tab). */
  | { type: "replace"; text: string }
  /** Run this command (or skill) line (Enter). */
  | { type: "run"; line: string }

/** The widest the command name column gets, so a long signature does not crowd out descriptions. */
export const COMMAND_COLUMN = 28

/** One line of text that starts with the sigil: the only input the popup opens for. */
const isInputFor = (sigil: PopupSigil, text: string) =>
  text.startsWith(sigil) && /^.\S*(?:[ \t][^\n]*)?$/.test(text)

interface Result {
  /** The editor text these candidates are for. */
  text: string
  command?: string
  candidates: CommandCandidate[]
}

/**
 * The completion list shown below the editor while the input starts with "/" (D55): command
 * names first (with their aliases, and settings aliases with what they run), then the command's
 * argument candidates. ↑↓ select, Tab completes, Enter runs, Esc closes until the text changes.
 * Candidates the source has at once apply at once; late ones call `onUpdate`, and a stale
 * answer is dropped. With the sigil "$" it is the same list for skills.
 */
export class CommandPopup implements Component {
  #hits = new HitRegions()
  #mouseRows = new Map<string, number>()
  #mouseWidth = 0
  #mouseHeight = 0
  #text = ""
  #result: Result = { text: "", candidates: [] }
  #selected = 0
  /** The user moved the selection, so Enter takes it over what was typed. */
  #navigated = false
  #dismissed = false
  #generation = 0
  /** Settles when the candidates for `#text` arrive, while they are on their way. */
  #pending: Promise<void> | undefined

  constructor(
    private source: CompletionSource,
    private onUpdate: () => void,
    private keys: Keybindings = defaultKeybindings(),
    private sigil: PopupSigil = "/",
  ) {}

  /**
   * Call with the editor text whenever it changed; not while rendering, since a completer may
   * take a while. Returns a promise while the candidates are on their way, so the caller can
   * wait a moment for them before drawing.
   */
  update(text: string): Promise<void> | undefined {
    if (text === this.#text) return this.#pending
    this.#hits.reset()
    this.#mouseRows.clear()
    this.#text = text
    this.#dismissed = false
    this.#pending = undefined
    const generation = ++this.#generation
    if (!isInputFor(this.sigil, text)) {
      this.#result = { text: "", candidates: [] }
      return undefined
    }
    const apply = (r: Completion) => {
      this.#result = { text, ...r }
      this.#selected = 0
      this.#navigated = false
    }
    let answer: Completion | Promise<Completion>
    try {
      answer = this.source.complete(text)
    } catch {
      answer = { candidates: [] }
    }
    if (typeof (answer as { then?: unknown }).then !== "function") {
      apply(answer as Completion)
      return undefined
    }
    this.#pending = Promise.resolve(answer).then(
      (r) => {
        if (generation !== this.#generation) return
        this.#pending = undefined
        apply(r)
        this.onUpdate()
      },
      () => {
        if (generation === this.#generation) this.#pending = undefined
      },
    )
    return this.#pending
  }

  /** Whether the popup shows anything for the current text, so it answers keys. */
  get open(): boolean {
    return !this.#dismissed && this.#current !== undefined && this.#lines(this.#current).length > 0
  }

  /**
   * Whether the popup is drawn. While the candidates for newly typed text are on their way, the
   * last list stays up: dropping it for that frame made the popup and everything below flicker
   * on each key. Keys still wait for the fresh list (see `open`).
   */
  get visible(): boolean {
    const r = this.#shown
    return !this.#dismissed && r !== undefined && this.#lines(r).length > 0
  }

  /** Handles a key while open; undefined leaves it to the editor. */
  handleKey(e: InputEvent): PopupAction | undefined {
    const r = this.#current
    if (!this.open || !r) return undefined
    if (e.type === "mouse") return this.handleMouse(e)
    if (this.keys.is(e, "popup.close")) {
      this.#dismissed = true
      return { type: "handled" }
    }
    const n = r.candidates.length
    if (!n) {
      // A lone "$name" that is no skill: Enter would send it to the model as a message. The
      // list says nothing matches; Esc closes it, and then Enter sends it as typed.
      const lone = this.sigil === "$" && !r.command && /^\$\S+$/.test(r.text.trim())
      return lone && this.keys.is(e, "popup.accept") ? { type: "handled" } : undefined
    }
    if (this.keys.is(e, "popup.up") || this.keys.is(e, "popup.down")) {
      const up = this.keys.is(e, "popup.up")
      // Nothing marked yet (a bare "$"): ↓ marks the first row, ↑ the last.
      if (this.#pickedNothing(r)) this.#selected = up ? n - 1 : 0
      else this.#selected = (this.#selected + (up ? -1 : 1) + n) % n
      this.#navigated = true
      return { type: "handled" }
    }
    const chosen = r.candidates[this.#selected]!.value
    const sigil = this.sigil
    if (this.keys.is(e, "popup.complete")) {
      return { type: "replace", text: r.command ? `${sigil}${r.command} ${chosen}` : `${sigil}${chosen} ` }
    }
    if (!this.keys.is(e, "popup.accept")) return undefined
    if (!r.command) {
      // A bare sigil names nothing yet; Enter only runs a command or skill once one is picked or
      // a letter typed. A bare "/" still marks its first row, for ↓ and Tab to start from.
      if (this.#bare(r)) return { type: "handled" }
      // Text that is not the start of the skill's name, case included, is prose ("$HOME" next
      // to home-assistant): the editor sends it. The list still ranks without case.
      if (sigil === "$" && !this.#navigated && !chosen.startsWith(r.text.slice(1))) return undefined
      return { type: "run", line: `${sigil}${chosen}` }
    }
    const typed = r.text
      .replace(/^.\S+\s+/, "")
      .trim()
      .toLowerCase()
    // What was typed stands unless the user picked a candidate or typed a piece of the
    // highlighted one. A looser fuzzy match is only a suggestion (Tab): a model or id that is
    // not in the list, like "llama3.3" next to "llama3.1", must not be swapped for it.
    const exact = r.candidates.some((c) => c.value.toLowerCase() === typed)
    const partOf = typed && !exact && chosen.toLowerCase().includes(typed)
    if (this.#navigated || partOf) return { type: "run", line: `${sigil}${r.command} ${chosen}` }
    return { type: "run", line: r.text.trim() }
  }

  /** Mouse cells are relative to the popup's last render, not the terminal screen. */
  handleMouse(e: MouseInput): PopupAction | undefined {
    if (!this.open) return undefined
    if (e.action === "wheel") {
      if (
        (e.button !== "up" && e.button !== "down") ||
        e.x < 0 ||
        e.x >= this.#mouseWidth ||
        e.y < 0 ||
        e.y >= this.#mouseHeight
      )
        return undefined
      this.#selected = Math.max(
        0,
        Math.min(this.#shown!.candidates.length - 1, this.#selected + (e.button === "up" ? -3 : 3)),
      )
      this.#navigated = true
      return { type: "handled" }
    }
    const hit = this.#hits.handle(e)
    const at = hit && this.#mouseRows.get(hit.id)
    if (hit && at !== undefined) {
      this.#selected = at
      this.#navigated = true
      return hit.double ? this.handleKey(key("enter")) : { type: "handled" }
    }
    return e.x >= 0 && e.x < this.#mouseWidth && e.y >= 0 && e.y < this.#mouseHeight
      ? { type: "handled" }
      : undefined
  }

  /** Whether the list shows candidates to pick from, not how a command is used or that none match. */
  get hasCandidates(): boolean {
    return (this.#shown?.candidates.length ?? 0) > 0
  }

  /** Whether pressing accept now will actually run a command or skill (false on a bare "/" or "$"). */
  get canAccept(): boolean {
    return this.hasCandidates && !(this.#shown && this.#bare(this.#shown))
  }

  /** Nothing typed after the sigil and nothing picked: Enter does nothing. */
  #bare(r: Result): boolean {
    return !r.command && r.text === this.sigil && !this.#navigated
  }

  /**
   * A bare "$" with nothing picked yet: no candidate is chosen, since text after a "$" is often
   * prose. A bare "/" preselects its first command, as the list it opens is only commands.
   */
  #pickedNothing(r: Result): boolean {
    return this.sigil === "$" && !r.command && r.text === this.sigil && !this.#navigated
  }

  render(width: number, ctx: RenderContext, maxRows = Number.POSITIVE_INFINITY): string[] {
    this.#hits.clear()
    this.#mouseRows.clear()
    const r = this.#shown
    const rows = r && this.visible && maxRows > 0 ? this.#lines(r, ctx, width, maxRows) : []
    this.#mouseWidth = width
    this.#mouseHeight = rows.length
    return rows
  }

  /** The result for the text in the editor, if it has arrived. */
  get #current(): Result | undefined {
    return isInputFor(this.sigil, this.#text) && this.#result.text === this.#text ? this.#result : undefined
  }

  /** What to draw: the current result, or the last one while the next is pending. */
  get #shown(): Result | undefined {
    return isInputFor(this.sigil, this.#text) && this.#result.text ? this.#result : undefined
  }

  #lines(r: Result, ctx?: RenderContext, width = 80, maxRows = Number.POSITIVE_INFINITY): string[] {
    const theme = ctx?.theme
    const muted = (s: string) => (theme ? theme.muted(s) : s)
    if (!r.candidates.length) {
      // Nothing matches the name typed: say so, rather than the list closing as if gone. Not
      // for text that goes on after the name ("$100 is the price"): that is a message.
      if (!r.command && /^\S+$/.test(r.text.trim())) {
        const what = this.sigil === "$" ? "skill" : "command"
        return [muted(truncateToWidth(`  no ${what} matches ${r.text.trim()}`, width, viewEllipsis()))]
      }
      // No candidates for the arguments: show how the command is used instead.
      const info = this.source.list().find((c) => c.name === r.command)
      if (!info) return []
      const aliases = info.aliases?.length ? ` (${info.aliases.join(", ")})` : ""
      const usage = `${this.sigil}${info.name}${aliases}${info.hint ? ` ${info.hint}` : ""}  ${info.description}`
      return [muted(truncateToWidth(`  ${usage}`, width, viewEllipsis("…")))]
    }
    // A command row shows its aliases, a settings alias what it runs: "/quit (exit, q)"; and the
    // arguments it takes, muted: "/model [provider/model]".
    // Skills all take "[arguments]": no hint for them.
    const hints =
      r.command || this.sigil === "$" ? undefined : new Map(this.source.list().map((u) => [u.name, u.hint]))
    const label = (c: CommandCandidate) => {
      const hint = hints?.get(c.value)
      return `${r.command ? "" : this.sigil}${c.label ?? c.value}${hint ? ` ${muted(hint)}` : ""}`
    }
    const rows = r.candidates.map((c) => ({
      label: label(c),
      ...(c.description ? { description: c.description } : {}),
    }))
    // A bare "$" names nothing yet: no row is marked until one is picked, as Enter does nothing.
    const selected = this.#pickedNothing(r) ? -1 : this.#selected
    if (!theme) return rows.map((row) => row.label)
    // Command names are capped so their descriptions stay readable; argument values are not.
    const labelMax = r.command ? undefined : COMMAND_COLUMN
    return pickerRows(
      rows,
      selected,
      width,
      theme,
      maxRows,
      (index, y) => {
        if (r !== this.#current) return
        const id = `${r.command ?? ""}:${r.candidates[index]!.value}`
        this.#mouseRows.set(id, index)
        this.#hits.add(id, { x: 0, y, width, height: 1 })
      },
      labelMax,
    )
  }
}
