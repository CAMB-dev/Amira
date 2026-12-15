import type { UiEvent, UiNode, UiState, ViewKeyName, ViewLine } from "@amira/api"
import { type InputEvent, isSubmitKey, LineInput, matchesKey, type Theme } from "@amira/tui-kit"
import { terminalText } from "../diff-view.ts"
import { defaultKeybindings, isTypingKey, type Keybindings, viewScrollAction } from "../keybindings.ts"
import type { SegmentRenderContext } from "../view-lines.ts"
import { cardSpan, moveCard } from "./cards.ts"
import { cells, inside } from "./layout.ts"
import { WidgetHits } from "./mouse.ts"
import { expandable, type TreeIndex, type TreeRow } from "./tree.ts"
import { inputRoom, type Plan, paint, prepare, scrollable, type WidgetHost, widgetId } from "./widgets.ts"

const map = <T>(): Record<string, T> => Object.create(null)
const initialState = (): UiState => ({
  selected: map(),
  expanded: map(),
  activeTabs: map(),
  scroll: map(),
  inputValues: map(),
})

/** Host-local experimental widget state. No timers, terminal ownership, extension imports or dashboard knowledge. */
export class UiRuntime {
  state = initialState()
  /** Whether preparation repaired state that the extension used to build this frame. */
  reconciled = false
  #inputs = new Map<string, LineInput>()
  #trees = new Map<string, TreeIndex>()
  #defaultExpanded = new Map<string, Set<string>>()
  #explicitExpanded = new Set<string>()
  #widgets: Plan[] = []
  #hits = new WidgetHits()
  #scrollables: Plan[] = []
  #anonymousScroll = new Map<string, { top: number; following: boolean }>()
  #frame: { node: UiNode; width: number; height: number; host: WidgetHost } | undefined
  #dirty = true
  #previousFocus: string | undefined

  constructor(
    private emit: (event: UiEvent) => void,
    private keys: Keybindings = defaultKeybindings(),
  ) {}

  setState(patch: Partial<UiState>): void {
    for (const key of ["selected", "expanded", "activeTabs", "scroll", "inputValues"] as const) {
      if (patch[key] !== undefined)
        Object.assign(this.state, { [key]: Object.assign(Object.create(null), patch[key]) })
    }
    if (patch.expanded) {
      this.#defaultExpanded.clear()
      this.#explicitExpanded = new Set(Object.keys(patch.expanded))
      for (const [id, keys] of Object.entries(patch.expanded)) this.state.expanded[id] = [...keys]
    }
    if (patch.scroll) {
      for (const [id, scroll] of Object.entries(patch.scroll)) this.state.scroll[id] = { ...scroll }
    }
    if (Object.hasOwn(patch, "focused")) {
      this.#rememberFocus()
      this.state.focused = patch.focused
    }
    this.#dirty = true
  }

  focus(id: string): void {
    this.#rememberFocus()
    this.state.focused = id
    this.#dirty = true
  }

  #rememberFocus(): void {
    if (this.#widgets.some((p) => p.node.type !== "input" && widgetId(p.node) === this.state.focused))
      this.#previousFocus = this.state.focused
  }

  /** A failed extension render must not leave invisible widgets accepting input. */
  clearFrame(): void {
    this.#widgets.length = 0
    this.#scrollables.length = 0
    this.#frame = undefined
    this.#hits.reset()
  }

  dispose(): void {
    this.state = initialState()
    this.#previousFocus = undefined
    this.#inputs.clear()
    this.#trees.clear()
    this.#defaultExpanded.clear()
    this.#explicitExpanded.clear()
    this.#anonymousScroll.clear()
    this.#scrollables.length = 0
    this.#widgets.length = 0
    this.#frame = undefined
    this.#hits.reset()
  }

  render(
    node: UiNode,
    width: number,
    height: number,
    theme: Theme,
    lines: (ls: ViewLine[], w: number) => string[],
    cursor = true,
    focused = true,
    segments?: SegmentRenderContext,
  ): string[] {
    this.reconciled = false
    const host: WidgetHost = {
      state: this.state,
      changed: () => {
        this.reconciled = true
      },
      theme,
      segments,
      lines,
      cursor: cursor && focused,
      focused,
      inputs: this.#inputs,
      trees: this.#trees,
      expand: (node) => this.#expand(node),
      scrollables: this.#scrollables,
      anonymousScroll: this.#anonymousScroll,
      input: (id) => this.#input(id),
    }
    this.#frame = { node, width: cells(width), height: cells(height), host }
    const plan = this.#prepare()!
    return paint(plan, host)
  }

  /** Defaults apply once per row; user collapses survive redraws and newly arriving siblings. */
  #expand(node: Extract<UiNode, { type: "tree" }>): void {
    if (node.expanded !== "all" || this.#explicitExpanded.has(node.id)) return
    const seen = this.#defaultExpanded.get(node.id) ?? new Set<string>()
    this.#defaultExpanded.set(node.id, seen)
    const expanded = new Set(this.state.expanded[node.id])
    const pending = [...node.items]
    let changed = false
    while (pending.length) {
      const item = pending.pop()!
      if (!seen.has(item.key) && expandable(item)) {
        seen.add(item.key)
        expanded.add(item.key)
        changed = true
      }
      for (const child of item.children ?? []) pending.push(child)
    }
    if (changed) {
      this.state.expanded[node.id] = [...expanded]
      this.reconciled = true
    }
  }

  #prepare(): Plan | undefined {
    if (!this.#frame) return
    const { node, width, height, host } = this.#frame
    this.#widgets.length = 0
    this.#scrollables.length = 0
    const plan = prepare(node, { x: 0, y: 0, width, height }, host, this.#widgets)
    if (!this.#widgets.some((p) => widgetId(p.node) === this.state.focused)) {
      const first = this.#widgets.find((p) => p.node.type !== "input" || p.node.activate === undefined)
      const focused = first && widgetId(first.node)
      if (focused !== this.state.focused) this.reconciled = true
      this.state.focused = focused
    }
    this.#hits.prepare(plan, host)
    this.#dirty = false
    return plan
  }

  #input(id: string): LineInput {
    let input = this.#inputs.get(id)
    if (!input) {
      input = new LineInput()
      this.#inputs.set(id, input)
    }
    const value = terminalText(this.state.inputValues[id] ?? "")
    // Replacing on every render would reset the caret and horizontal scroll.
    if (value !== input.value) input.value = value
    if (this.state.inputValues[id] !== input.value) this.reconciled = true
    this.state.inputValues[id] = input.value
    return input
  }

  /** Whether the visible frame contains selectable rows, tabs or buttons, not just reading/input widgets. */
  get selectable(): boolean {
    if (this.#dirty) this.#prepare()
    return this.#widgets.some((p) =>
      p.node.type === "tree"
        ? !!p.tree?.rows.length
        : p.node.type === "table"
          ? p.node.rows.length > 0
          : p.node.type === "cards"
            ? p.node.items.length > 0
            : p.node.type === "button" || (p.node.type === "tabs" && p.node.tabs.length > 0),
    )
  }

  /** Whether the focused widget is a text input, which owns printable keys such as q. */
  get typing(): boolean {
    if (this.#dirty) this.#prepare()
    return this.#widgets.some((p) => p.node.type === "input" && widgetId(p.node) === this.state.focused)
  }

  /** Escape releases an opt-in input before the viewer pops/closes the page. */
  releaseInput(): boolean {
    if (this.#dirty) this.#prepare()
    const current = this.#widgets.find((p) => widgetId(p.node) === this.state.focused)
    if (current?.node.type !== "input" || current.node.activate === undefined) return false
    const targets = this.#widgets.filter((p) => p.node.type !== "input")
    const target = targets.find((p) => widgetId(p.node) === this.#previousFocus) ?? targets[0]
    this.state.focused = target && widgetId(target.node)
    this.#previousFocus = undefined
    return true
  }

  /** The viewer matches declared shortcuts only after host/widget key handling. */
  key(key: ViewKeyName): void {
    this.#event({ type: "key", key, focused: this.state.focused })
  }

  /** The viewer defers scrolling until after extension-defined shortcuts. */
  handleInput(e: InputEvent, scroll = true): boolean {
    if (this.#dirty) this.#prepare()
    if (e.type === "mouse") {
      if (e.action === "wheel" && (e.button === "up" || e.button === "down")) {
        const target = this.#scrollables.findLast((p) => inside(p.rect, e.x, e.y))
        if (!target) return false
        this.#scroll(target, e.button === "up" ? -3 : 3)
        return true
      }
      const hit = this.#hits.handle(e)
      if (!hit) return e.button === "left" && e.action === "press" && this.#hits.contains(e)
      const { plan, kind, key, index } = hit.target
      const id = widgetId(plan.node)!
      this.focus(id)
      if (kind === "row" || kind === "disclosure") {
        this.#select(plan, index!)
        if (kind === "disclosure") this.#toggle(id, plan.tree!.rows[index!]!, !plan.tree!.rows[index!]!.open)
        else if (hit.double) this.#event({ type: "activate", id, key: key! })
      } else if (kind === "tab") {
        this.state.activeTabs[id] = key!
        this.#event({ type: "tab", id, key: key! })
      } else if (kind === "input" && plan.node.type === "input") {
        this.#input(id).placeCursor(
          Math.max(0, Math.min(hit.x - 2, inputRoom(plan.node, plan.rect.width) - 1)),
        )
      } else if (kind === "button" && plan.node.type === "button") {
        this.#event({ type: "activate", id, key: plan.node.key ?? id })
      }
      return true
    }
    if (e.type === "key" && e.name === "tab" && !e.ctrl && !e.alt) {
      const n = this.#widgets.length
      if (!n) return false
      const at = this.#widgets.findIndex((p) => widgetId(p.node) === this.state.focused)
      const next = at < 0 ? (e.shift ? n - 1 : 0) : (at + (e.shift ? n - 1 : 1)) % n
      this.focus(widgetId(this.#widgets[next]!.node)!)
      return true
    }
    if (this.keys.is(e, "view.back") && !(this.typing && isTypingKey(e)) && this.releaseInput()) return true
    if (!this.typing) {
      const target = this.#widgets.find(
        (p) => p.node.type === "input" && p.node.activate !== undefined && matchesKey(e, p.node.activate),
      )
      if (target) {
        this.focus(widgetId(target.node)!)
        return true
      }
    }
    const plan = this.#widgets.find((p) => widgetId(p.node) === this.state.focused)
    if (!plan) return false
    const node = plan.node
    const id = widgetId(node)!
    if (node.type === "input") {
      const input = this.#input(id)
      if (isSubmitKey(e)) {
        this.#event({ type: "submit", id, value: input.value })
        return true
      }
      const safe =
        e.type === "paste"
          ? { ...e, text: terminalText(e.text) }
          : e.type === "key" && e.text !== undefined
            ? { ...e, text: terminalText(e.text) }
            : e
      const handled = input.handleInput(safe)
      this.state.inputValues[id] = input.value
      return handled
    }
    if (e.type !== "key" || e.ctrl || e.alt || e.shift) return scroll && this.handleScroll(e)
    if (node.type === "button" && (e.name === "enter" || e.name === "space" || e.text === " ")) {
      this.#event({ type: "activate", id, key: node.key ?? id })
      return true
    }
    if (node.type === "tabs" && (e.name === "left" || e.name === "right")) {
      const n = node.tabs.length
      if (n) {
        const at = node.tabs.findIndex((t) => t.key === this.state.activeTabs[id])
        const key = node.tabs[(at + (e.name === "left" ? n - 1 : 1)) % n]!.key
        this.state.activeTabs[id] = key
        this.#event({ type: "tab", id, key })
      }
      return true
    }
    if (node.type === "cards") {
      const selected = this.state.selected[id]
      const index = node.items.findIndex((i) => i.key === selected)
      if (e.name === "enter") {
        if (selected !== undefined && index >= 0) this.#event({ type: "activate", id, key: selected })
        return true
      }
      const next = plan.cards && moveCard(plan.cards, index, e.name)
      if (next !== undefined) {
        if (next !== index) this.#select(plan, next)
        return true
      }
    }
    if (node.type === "tree" || node.type === "table") {
      const selected = this.state.selected[id]
      const index =
        node.type === "tree"
          ? (plan.tree!.byKey.get(selected ?? "") ?? 0)
          : Math.max(
              0,
              node.rows.findIndex((r) => r.key === selected),
            )
      if (e.name === "enter") {
        if (selected !== undefined) this.#event({ type: "activate", id, key: selected })
        return true
      }
      if (e.name === "up" || e.name === "down") {
        const total = node.type === "tree" ? plan.tree!.rows.length : node.rows.length
        const next = Math.max(0, Math.min(total - 1, index + (e.name === "up" ? -1 : 1)))
        this.#select(plan, next)
        return true
      }
      if (node.type === "tree" && (e.name === "left" || e.name === "right")) {
        const row = plan.tree!.rows[index]
        if (!row) return true
        if (e.name === "left" && !row.open) {
          if (row.parent >= 0) this.#select(plan, row.parent)
        } else if (expandable(row.item)) {
          const open = e.name === "right"
          if (open !== row.open) this.#toggle(id, row, open)
        }
        return true
      }
    }
    return scroll && this.handleScroll(e)
  }

  handleScroll(e: InputEvent): boolean {
    if (this.#dirty) this.#prepare()
    const focused = this.#widgets.find((p) => widgetId(p.node) === this.state.focused)
    // Anonymous content and non-scrolling widgets (e.g. tabs) still need a keyboard path.
    // Keep an identified scroll widget's navigation local; otherwise use visible reading order.
    const plan =
      focused && scrollable(focused.node)
        ? focused
        : (this.#scrollables.find((p) => p.total > p.viewport) ?? this.#scrollables[0])
    if (!plan) return false
    const action = viewScrollAction(this.keys, e)
    if (action === "page-up" || action === "page-down") {
      this.#scroll(plan, Math.max(1, plan.viewport) * (action === "page-up" ? -1 : 1))
    } else if (action === "top" || action === "bottom") {
      Object.assign(plan.scroll!, {
        top: action === "top" ? 0 : Math.max(0, plan.total - plan.viewport),
        following: action === "bottom",
      })
      this.#selectInView(plan)
    } else if (action === "up" || action === "down") {
      this.#scroll(plan, action === "up" ? -1 : 1)
    } else return false
    this.#dirty = true
    return true
  }

  #toggle(id: string, row: TreeRow, open: boolean): void {
    const seen = this.#defaultExpanded.get(id) ?? new Set<string>()
    seen.add(row.item.key)
    this.#defaultExpanded.set(id, seen)
    const expanded = new Set(this.state.expanded[id])
    if (open) expanded.add(row.item.key)
    else expanded.delete(row.item.key)
    this.state.expanded[id] = [...expanded]
    this.#event({ type: "toggle", id, key: row.item.key, expanded: open })
  }

  #select(plan: Plan, index: number): void {
    const node = plan.node
    if (node.type === "cards") {
      const key = node.items[index]?.key
      const span = plan.cards && cardSpan(plan.cards, index)
      if (key === undefined || !span) return
      this.state.selected[node.id] = key
      const scroll = this.state.scroll[node.id]!
      if (span.top < scroll.top) scroll.top = span.top
      else if (span.bottom >= scroll.top + plan.viewport)
        scroll.top = Math.max(0, Math.min(span.top, span.bottom - plan.viewport + 1))
      scroll.following = false
      this.#event({ type: "select", id: node.id, key })
      return
    }
    if (node.type !== "tree" && node.type !== "table") return
    const row = plan.tree?.rows[index]
    const key = node.type === "tree" ? row?.item.key : node.rows[index]?.key
    if (key === undefined) return
    this.state.selected[node.id!] = key
    const position = row?.start ?? index
    const scroll = this.state.scroll[node.id!]!
    if (position < scroll.top) scroll.top = position
    else if (position >= scroll.top + plan.viewport) scroll.top = Math.max(0, position - plan.viewport + 1)
    scroll.following = false
    this.#event({ type: "select", id: node.id!, key })
  }

  #scroll(plan: Plan, by: number): void {
    const scroll = plan.scroll!
    const max = Math.max(0, plan.total - plan.viewport)
    scroll.top = Math.max(0, Math.min(max, scroll.top + by))
    scroll.following = by > 0 && scroll.top === max
    this.#dirty = true
    this.#selectInView(plan)
  }

  /** After scrolling a wall, the selection moves to a card in view so the two agree. */
  #selectInView(plan: Plan): void {
    const node = plan.node
    if (node.type !== "cards" || !plan.cards || !plan.scroll) return
    const top = plan.scroll.top
    const bottom = top + Math.max(1, plan.viewport) - 1
    const index = node.items.findIndex((i) => i.key === this.state.selected[node.id])
    const span = cardSpan(plan.cards, index)
    if (span && span.top >= top && span.bottom <= bottom) return
    const spans = node.items.map((_, i) => cardSpan(plan.cards!, i)!)
    let next = spans.findIndex((s) => s.top >= top && s.bottom <= bottom)
    // Cards taller than the view: the one at its top.
    if (next < 0) next = spans.findIndex((s) => s.bottom >= top)
    const key = node.items[next]?.key
    if (next < 0 || key === undefined || next === index) return
    this.state.selected[node.id] = key
    this.#event({ type: "select", id: node.id, key })
  }

  #event(e: UiEvent): void {
    this.#dirty = true
    this.emit(e)
  }
}
