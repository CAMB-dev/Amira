import type { UiNode, UiState, ViewLine } from "@amira/api"
import {
  bold,
  chromeGlyphs,
  inverse,
  type LineInput,
  Spinner,
  stripColors,
  type Theme,
  themeToken,
  truncateToWidth,
  visibleWidth,
} from "@amira/tui-kit"
import { terminalText } from "../diff-view.ts"
import { glyphs, viewEllipsis } from "../glyphs.ts"
import { markAnimated } from "../view-animation.ts"
import { type SegmentRenderContext, segmentText, viewTitle } from "../view-lines.ts"
import { type CardLayout, cardSpan, layoutCards, wallLine } from "./cards.ts"
import { detailContent } from "./detail.ts"
import { allocate, cells, fit, type Rect, sides } from "./layout.ts"
import { expandable, TreeIndex, treeIndent } from "./tree.ts"

export interface Plan {
  node: UiNode
  rect: Rect
  children: Plan[]
  total: number
  viewport: number
  lines?: string[]
  tree?: TreeIndex
  cards?: CardLayout
  columns?: number[]
  border?: boolean
  scroll?: { top: number; following: boolean }
}

export interface WidgetHost {
  state: UiState
  changed(): void
  theme: Theme
  segments?: SegmentRenderContext
  inputs: Map<string, LineInput>
  trees: Map<string, TreeIndex>
  expand(node: Extract<UiNode, { type: "tree" }>): void
  anonymousScroll: Map<string, { top: number; following: boolean }>
  scrollables: Plan[]
  lines(lines: ViewLine[], width: number): string[]
  input(id: string): LineInput
  cursor: boolean
  focused: boolean
}

export const widgetId = (node: UiNode): string | undefined => ("id" in node ? node.id : undefined)
export const scrollable = (node: UiNode): boolean =>
  node.type === "text" || node.type === "tree" || node.type === "table" || node.type === "cards"

/** Reconcile and lay out once. Only active tab bodies and nonempty rectangles are visited. */
export function prepare(
  node: UiNode,
  rect: Rect,
  host: WidgetHost,
  widgets: Plan[],
  path = "root",
  displayOnly = false,
): Plan {
  const plan: Plan = { node, rect, children: [], total: 0, viewport: rect.height }
  if (!rect.width || !rect.height) return plan
  const id = widgetId(node)
  if (id !== undefined) widgets.push(plan)
  const child = (n: UiNode, r: Rect, key = String(plan.children.length)) =>
    plan.children.push(prepare(n, r, host, widgets, `${path}/${key}`, displayOnly))
  switch (node.type) {
    case "column":
    case "row": {
      const horizontal = node.type === "row"
      const length = horizontal ? rect.width : rect.height
      const requests = node.children.map((c) => ({
        ...c,
        size: c.size ?? (c.node.type === "spacer" ? c.node.size : undefined),
      }))
      const sizes = allocate(length, requests, node.gap, node.divider)
      let at = 0
      node.children.forEach((c, i) => {
        const size = Math.min(sizes[i]!, Math.max(0, length - at))
        child(
          c.node,
          horizontal ? { ...rect, x: rect.x + at, width: size } : { ...rect, y: rect.y + at, height: size },
        )
        at += size + cells(node.gap ?? 0) + (node.divider ? 1 : 0)
      })
      break
    }
    case "box": {
      plan.border = node.border !== "none" && rect.width >= 8 && rect.height >= 3
      const inset = plan.border ? 1 : 0
      child(node.child, {
        x: rect.x + inset,
        y: rect.y + inset,
        width: rect.width - 2 * inset,
        height: rect.height - 2 * inset,
      })
      break
    }
    case "tabs": {
      const active = node.tabs.find((t) => t.key === host.state.activeTabs[node.id]) ?? node.tabs[0]
      if (active) {
        reconcile(host.state.activeTabs, node.id, active.key, host)
        child(active.body, { ...rect, y: rect.y + 1, height: rect.height - 1 }, active.key)
      } else reconcile(host.state.activeTabs, node.id, undefined, host)
      break
    }
    case "tree": {
      host.expand(node)
      let tree = host.trees.get(node.id)
      if (!tree) {
        tree = new TreeIndex()
        host.trees.set(node.id, tree)
      }
      tree.prepare(
        node.items,
        host.state.expanded[node.id],
        rect.width,
        host.lines,
        (node, width) => {
          const content = detailContent(node, width, host.lines)
          return {
            height: content.height,
            render: (top, height) => {
              const detail = prepare(
                content.node,
                { x: 0, y: 0, width, height: content.height },
                host,
                [],
                "detail",
                true,
              )
              return paint(detail, host, top, height)
            },
          }
        },
        (parts) => visibleWidth(segmentText(parts, host.theme, host.segments)),
      )
      plan.tree = tree
      plan.total = tree.total
      const selected = host.state.selected[node.id]
      if (selected === undefined || !tree.byKey.has(selected))
        reconcile(host.state.selected, node.id, tree.rows[0]?.item.key, host)
      break
    }
    case "table": {
      plan.columns = allocate(Math.max(0, rect.width - (id !== undefined ? 2 : 0)), node.columns, 1)
      plan.total = node.rows.length
      plan.viewport = Math.max(0, rect.height - 1)
      if (id !== undefined && !node.rows.some((r) => r.key === host.state.selected[id]))
        reconcile(host.state.selected, id, node.rows[0]?.key, host)
      break
    }
    case "cards": {
      plan.cards = layoutCards(node, rect.width)
      plan.total = plan.cards.lines.length
      const selected = host.state.selected[node.id]
      let index = node.items.findIndex((i) => i.key === selected)
      if (index < 0) {
        index = 0
        reconcile(host.state.selected, node.id, node.items[0]?.key, host)
      }
      // The selected card stays in view: a wall opened on a card further down starts scrolled
      // to it, and a resize scrolls back to it (scrolling itself moves the selection instead).
      const span = cardSpan(plan.cards, index)
      if (span) {
        const scroll = host.state.scroll[node.id]
        const top = scroll ? cells(scroll.top) : 0
        const view = Math.max(1, rect.height)
        let next = top
        if (span.bottom >= top + view) next = Math.max(0, Math.min(span.top, span.bottom - view + 1))
        if (span.top < next) next = span.top
        if (!scroll || next !== top) {
          host.state.scroll[node.id] = { top: next, following: false }
          if (scroll) host.changed()
        }
      }
      break
    }
    case "text":
      plan.lines = host.lines(node.lines, Math.max(1, rect.width - (id !== undefined ? 2 : 0)))
      plan.total = plan.lines.length
      break
    case "input":
      host.input(node.id)
      break
  }
  if (scrollable(node) && !displayOnly) {
    const max = Math.max(0, plan.total - plan.viewport)
    const scroll = (id !== undefined ? host.state.scroll[id] : host.anonymousScroll.get(path)) ?? {
      top: 0,
      following: node.type === "text" && !!node.follow,
    }
    const top = scroll.following ? max : Math.min(cells(scroll.top), max)
    if (id !== undefined && (!host.state.scroll[id] || scroll.top !== top)) host.changed()
    scroll.top = top
    if (id !== undefined) host.state.scroll[id] = scroll
    else host.anonymousScroll.set(path, scroll)
    plan.scroll = scroll
    host.scrollables.push(plan)
  }
  return plan
}

/** Shared tab-window geometry for painting and pointer targets. */
export function tabLabels(
  plan: Plan,
  host: WidgetHost,
): { labels: string[]; separator: string; start: number } {
  const node = plan.node
  if (node.type !== "tabs") return { labels: [], separator: "", start: 0 }
  const { theme, state } = host
  const dim = themeToken(theme, "dim") ?? theme.border
  const divided = node.style === "divided"
  const accent = divided ? theme.accent(" ") : ""
  const color = accent !== stripColors(accent)
  const labels = node.tabs.map((t) => {
    const label = terminalText(t.label)
    const selected = t.key === state.activeTabs[node.id]
    const text = selected
      ? !host.focused
        ? dim(divided && color ? label : `[${label}]`)
        : divided && color
          ? bold(inverse(theme.accent(label)))
          : theme.accent(`[${label}]`)
      : theme.muted(label)
    return text + (divided ? "  " : "")
  })
  const separator = divided ? `${dim(glyphs.output)}  ` : "  "
  const gap = divided ? 3 : 2
  const active = Math.max(
    0,
    node.tabs.findIndex((t) => t.key === state.activeTabs[node.id]),
  )
  let start = active
  let used = visibleWidth(labels[active] ?? "")
  while (start > 0 && used + visibleWidth(labels[start - 1]!) + gap <= plan.rect.width - 2) {
    used += visibleWidth(labels[--start]!) + gap
  }
  return { labels, separator, start }
}

export const inputRoom = (node: Extract<UiNode, { type: "input" }>, width: number): number =>
  Math.max(1, width - 2 - Math.min(visibleWidth(terminalText(node.hint ?? "")) + 1, Math.floor(width / 3)))

export const buttonLabel = (node: Extract<UiNode, { type: "button" }>): string =>
  `[${terminalText(node.label)}]`

function reconcile(
  map: Record<string, string>,
  id: string,
  value: string | undefined,
  host: WidgetHost,
): void {
  if (map[id] === value) return
  if (value === undefined) delete map[id]
  else map[id] = value
  host.changed()
}

/** Bold accent over a row; segments that set their own colour keep it, then the accent resumes. */
function selectedRow(line: string, theme: Theme): string {
  const [open = "", close = ""] = theme.accent("\0").split("\0")
  return bold(theme.accent(open && close ? line.replaceAll(close, close + open) : line))
}

/** Paint only viewport rows for trees/tables; layouts compose already-clipped child rectangles. */
export function paint(plan: Plan, host: WidgetHost, from = 0, height = plan.rect.height): string[] {
  const { node, rect } = plan
  const w = rect.width
  const h = Math.max(0, Math.min(height, rect.height - from))
  if (!w || !h) return []
  const { theme, state } = host
  const id = widgetId(node)
  const focused = id !== undefined && state.focused === id
  const top = plan.scroll?.top ?? 0
  const borderFocused = themeToken(theme, "borderFocused") ?? theme.accent
  const dim = themeToken(theme, "dim") ?? theme.border
  const focusColor = host.focused ? theme.accent : dim
  const marker = focused ? focusColor(`${glyphs.pointer} `) : "  "
  // The selected row reads like a host picker's: the accent cursor and bold accent text, its
  // own coloured segments (status badges) kept; when either the host or this widget lacks focus it dims.
  const selection = (line: string) =>
    host.focused && focused ? selectedRow(line, theme) : dim(stripColors(line))
  let out: string[] = []
  if (from > 0 && ["bar", "progress", "rule", "input", "button", "spacer"].includes(node.type))
    return Array<string>(h).fill(" ".repeat(w))
  switch (node.type) {
    case "column":
    case "row": {
      const horizontal = node.type === "row"
      out = Array<string>(h).fill("")
      for (const [i, c] of plan.children.entries()) {
        const start = horizontal ? c.rect.x - rect.x : c.rect.y - rect.y
        if (horizontal) {
          if (start >= w) break
          const lines = paint(c, host, from, h)
          for (let y = 0; y < h; y++) {
            let between = " ".repeat(Math.max(0, start - visibleWidth(out[y]!)))
            if (node.divider && i > 0 && between.length) between = dim(glyphs.output) + between.slice(1)
            out[y] += between + (lines[y] ?? " ".repeat(c.rect.width))
          }
        } else {
          const divider = start - cells(node.gap ?? 0) - 1 - from
          if (node.divider && i > 0 && divider >= 0 && divider < h) out[divider] = dim(glyphs.rule.repeat(w))
          const begin = Math.max(from, start)
          const end = Math.min(from + h, start + c.rect.height)
          if (end <= begin) continue
          const lines = paint(c, host, begin - start, end - begin)
          for (let y = 0; y < lines.length; y++) out[begin - from + y] = lines[y]!
        }
      }
      break
    }
    case "box": {
      const inset = plan.border ? 1 : 0
      const begin = Math.max(from, inset)
      const end = Math.min(from + h, rect.height - inset)
      out = plan.children[0] && end > begin ? paint(plan.children[0], host, begin - inset, end - begin) : []
      if (plan.border) {
        const color =
          node.tone === "focus"
            ? host.focused
              ? borderFocused
              : dim
            : node.tone === "accent"
              ? theme.accent
              : theme.border
        const title =
          node.title === undefined
            ? ""
            : typeof node.title === "string"
              ? terminalText(node.title)
              : viewTitle(node.title, theme, w - 2, host.segments)
        const strong = node.tone === "focus"
        const rule = strong && glyphs.rule === "─" ? "━" : glyphs.rule
        const aside = node.aside
          ? truncateToWidth(` ${terminalText(node.aside)} `, w - 2, viewEllipsis("…"))
          : ""
        const label = title
          ? truncateToWidth(` ${title} `, Math.max(0, w - 2 - visibleWidth(aside)), viewEllipsis("…"))
          : ""
        const head =
          label + color(rule.repeat(Math.max(0, w - 2 - visibleWidth(label) - visibleWidth(aside)))) + aside
        const side = strong && glyphs.output === "│" ? "┃" : glyphs.output
        const corner = (value: string, normal: string, heavy: string) =>
          strong && value === normal ? heavy : value
        out = out.map((s) => color(side) + s + color(side))
        if (from === 0)
          out.unshift(
            color(corner(glyphs.boxTopLeft, "╭", "┏")) + head + color(corner(glyphs.boxTopRight, "╮", "┓")),
          )
        if (from + h === rect.height)
          out.push(
            color(
              corner(glyphs.boxBottomLeft, "╰", "┗") +
                rule.repeat(w - 2) +
                corner(glyphs.boxBottomRight, "╯", "┛"),
            ),
          )
      }
      break
    }
    case "tree": {
      const tree = plan.tree!
      const chrome = chromeGlyphs(glyphs)
      const focusMarker = host.focused ? `${glyphs.pointer} ` : dim(`${glyphs.pointer} `)
      const offset = top + from
      for (let i = tree.atOffset(offset); i < tree.rows.length && out.length < h; i++) {
        const row = tree.rows[i]!
        const pad = treeIndent(tree, i, w)
        if (row.start >= offset) {
          const selected = state.selected[node.id] === row.item.key
          const marker = selected ? `${glyphs.pointer} ` : focused && out.length === 0 ? focusMarker : "  "
          const lead = fit(segmentText(row.item.lead ?? [], theme, host.segments), tree.leadWidth)
          const disclosure = row.item.node
            ? fit(segmentText(row.item.node, theme, host.segments), 2)
            : expandable(row.item)
              ? row.open
                ? `${chrome.disclosureOpen} `
                : `${chrome.disclosureClosed} `
              : row.item.rail
                ? `${glyphs.output} `
                : "  "
          const left = marker + lead + pad + disclosure + segmentText(row.item.row, theme, host.segments)
          const line = sides(left, segmentText(row.item.aside ?? [], theme, host.segments), w)
          out.push(selected ? selection(line) : line)
        }
        const prefix = () =>
          `${focused && out.length === 0 ? focusMarker : "  "}${" ".repeat(tree.leadWidth)}${treeIndent(tree, i, w, true)}${row.item.rail ? `${glyphs.output} ` : "  "}`
        const start = Math.max(0, offset - row.start - 1)
        const count = Math.min(h - out.length, (row.widget?.height ?? row.detail.length) - start)
        if (count > 0) {
          const lines = row.widget ? row.widget.render(start, count) : row.detail.slice(start, start + count)
          for (const line of lines) out.push(prefix() + line)
        }
        const underline = row.start + 1 + (row.widget?.height ?? row.detail.length)
        if (row.item.underline && underline >= offset && out.length < h) {
          const pad = prefix()
          out.push(pad + dim(glyphs.rule.repeat(Math.max(0, w - visibleWidth(pad)))))
        }
      }
      if (!out.length && focused) out.push(marker)
      break
    }
    case "cards": {
      const paintCtx = { theme, segments: host.segments, focused: host.focused && focused }
      for (let i = top + from; i < plan.cards!.lines.length && out.length < h; i++)
        out.push(wallLine(node, plan.cards!, i, w, state.selected[node.id], paintCtx))
      break
    }
    case "tabs": {
      const { labels, separator, start } = tabLabels(plan, host)
      out.push(marker + labels.slice(start).join(separator))
      if (plan.children[0]) out.push(...paint(plan.children[0], host))
      break
    }
    case "table": {
      const row = (values: string[]) =>
        values.map((v, i) => fit(v, plan.columns![i]!, node.columns[i]!.align === "right")).join(" ")
      if (from === 0)
        out.push(
          (id !== undefined ? marker : "") + theme.muted(row(node.columns.map((c) => terminalText(c.label)))),
        )
      for (let i = top + Math.max(0, from - 1); i < node.rows.length && out.length < h; i++) {
        const r = node.rows[i]!
        const selected = id !== undefined && state.selected[id] === r.key
        const lead = id === undefined ? "" : selected ? `${glyphs.pointer} ` : "  "
        const text =
          lead +
          row(
            node.columns.map((c) => {
              const value = Object.hasOwn(r.cells, c.key) ? (r.cells[c.key] ?? "") : ""
              return typeof value === "string"
                ? terminalText(value)
                : segmentText(value, theme, host.segments)
            }),
          )
        out.push(selected ? selection(text) : text)
      }
      break
    }
    case "text":
      out = plan
        .lines!.slice(top + from, top + from + h)
        .map((s, i) => (id !== undefined ? (i === 0 ? marker : "  ") : "") + s)
      if (!out.length && focused) out.push(marker)
      break
    case "bar":
      out.push(
        sides(
          segmentText(node.left, theme, host.segments),
          segmentText(node.right ?? [], theme, host.segments),
          w,
        ),
      )
      break
    case "progress": {
      if (node.value === undefined) {
        const label = terminalText(node.label ?? "")
        const size = Math.min(cells(node.width ?? 20), Math.max(0, w - (label ? visibleWidth(label) + 1 : 0)))
        if (size <= 0) {
          const fallback =
            label ||
            Spinner.forGlyphs(
              host.segments?.spinner ?? new Spinner().glyph,
              host.segments?.render?.glyphs ?? glyphs,
            )
          out.push(theme.accent(markAnimated(fallback, "spinner")))
        } else {
          const pulse = Math.max(1, Math.min(3, Math.ceil(size / 4)))
          const span = Math.max(1, size - pulse)
          const step = Math.floor((host.segments?.now ?? Date.now()) / Spinner.INTERVAL_MS)
          const cycle = span * 2
          const offset = step % cycle
          const pos = size <= pulse ? 0 : offset <= span ? offset : cycle - offset
          const fill = glyphs.rule === "─" ? "━" : glyphs.rule
          const track =
            theme.muted(glyphs.rule.repeat(pos)) +
            theme.accent(fill.repeat(pulse)) +
            theme.muted(glyphs.rule.repeat(Math.max(0, size - pos - pulse)))
          out.push(markAnimated(track, "spinner") + (label ? ` ${label}` : ""))
        }
        break
      }
      const value = Number.isFinite(node.value) ? Math.max(0, Math.min(1, node.value)) : 0
      const label = terminalText(node.label ?? `${Math.round(value * 100)}%`)
      const size = Math.min(cells(node.width ?? 20), Math.max(0, w - visibleWidth(label) - 1))
      const done = Math.round(value * size)
      out.push(
        theme.success((glyphs.rule === "─" ? "━" : glyphs.rule).repeat(done)) +
          theme.muted(glyphs.rule.repeat(size - done)) +
          (size ? " " : "") +
          label,
      )
      break
    }
    case "rule": {
      const label = node.label ? ` ${terminalText(node.label)} ` : ""
      out.push(dim(label + glyphs.rule.repeat(Math.max(0, w - visibleWidth(label)))))
      break
    }
    case "input": {
      const hint = terminalText(node.hint ?? "")
      const room = inputRoom(node, w)
      const input = host.input(node.id).render(room, theme, {
        focused: focused && host.cursor && w > 2,
        more: viewEllipsis("…"),
        placeholder: terminalText(
          [node.placeholder, !focused && node.activate !== undefined ? `(${node.activate} to type)` : ""]
            .filter(Boolean)
            .join(" "),
        ),
      })
      out.push(marker + fit(input, room) + (hint ? ` ${theme.muted(hint)}` : ""))
      break
    }
    case "button": {
      const label = buttonLabel(node)
      const text = !host.focused ? dim(label) : node.tone === "accent" ? theme.accent(label) : label
      out.push(marker + (focused && host.focused ? bold(text) : text))
      break
    }
    case "spacer":
      break
  }
  out = out.slice(0, h).map((s) => fit(s, w))
  while (out.length < h) out.push(" ".repeat(w))
  return out
}
