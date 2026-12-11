// Live preview stages (inline Layout mini-map, inline animated Theme stage, and centered translucent
// floating preview card over the live dimmed conversation) for the fullscreen /settings view.
import {
  bold,
  chromeGlyphs,
  type RenderContext,
  Spinner,
  themeToken,
  truncateToWidth,
  visibleWidth,
  wrapText,
} from "@amira/tui-kit"
import { paintShimmer } from "./app/shimmer.ts"
import { glyphs, viewEllipsis } from "./glyphs.ts"
import { fitHint, type HintItem, styleHint } from "./hint.ts"
import { contentGeometry } from "./margins.ts"
import type { EditableTuiKey, EditableTuiSettings, SettingsField } from "./settings-schema.ts"

export type FieldControlAction =
  | { kind: "focus"; index: number }
  | { kind: "set"; index: number; key: EditableTuiKey; value: EditableTuiSettings[EditableTuiKey] }
  | { kind: "step"; index: number; key: "margin" | "marginRows" | "shellOutputLines"; delta: -1 | 1 }

export interface PreviewHit<A> {
  id: string
  x: number
  y: number
  width: number
  action: A
}

/** Compact centered floating card width so the live dimmed conversation shows widely around all 4 sides. */
export function floatingPreviewCardWidth(terminalWidth: number): number {
  return Math.max(48, Math.min(terminalWidth - 8, 72))
}

function padCell(text: string, width: number): string {
  const cut = truncateToWidth(text, width, viewEllipsis())
  const rem = Math.max(0, width - visibleWidth(cut))
  return cut + " ".repeat(rem)
}

function boxBorder(
  left: string,
  fill: string,
  right: string,
  width: number,
  style: (s: string) => string,
  title?: string,
): string {
  if (!title) return style(left + fill.repeat(Math.max(0, width - 2)) + right)
  const room = Math.max(0, width - 5)
  const head = truncateToWidth(title, room, viewEllipsis())
  const tail = Math.max(0, width - 5 - visibleWidth(head))
  return style(`${left}${fill} `) + head + style(` ${fill.repeat(tail)}${right}`)
}

/** A key hint item that can also be clicked: `key` is the bold first word of `text`. */
export interface ClickableHint<A> extends HintItem {
  action?: A
  id?: string
}

/**
 * Fits `items` into `width` as a bold-key hint line ("enter save · esc cancel") and reports a
 * click target for every kept item that carries an action. Target x is relative to the line.
 */
export function renderKeyHints<A>(
  items: readonly ClickableHint<A>[],
  width: number,
  ctx: RenderContext,
  rowY: number,
  addTarget?: (hit: PreviewHit<A>) => void,
): { line: string; width: number } {
  const plain = fitHint([...items], Math.max(1, width))
  const separator = ` ${glyphs.separator} `
  let x = 0
  for (const part of plain.split(separator)) {
    const item = items.find((i) => i.text === part)
    if (item?.action !== undefined && addTarget) {
      addTarget({ id: item.id ?? `hint:${part}`, x, y: rowY, width: visibleWidth(part), action: item.action })
    }
    x += visibleWidth(part) + visibleWidth(separator)
  }
  return { line: styleHint(plain, ctx.theme), width: visibleWidth(plain) }
}

function renderStageHeader<A>(
  label: string,
  buttonAction: A,
  width: number,
  ctx: RenderContext,
  rowY: number,
  addTarget: (hit: PreviewHit<A>) => void,
): string {
  const { theme } = ctx
  const hint: ClickableHint<A> = {
    text: "p live preview on chat",
    priority: 1,
    action: buttonAction,
    id: "preview:open",
  }
  const hintWidth = visibleWidth(hint.text)
  if (visibleWidth(label) + hintWidth + 3 > width) {
    return theme.text(truncateToWidth(label, width, viewEllipsis()))
  }
  const gap = width - visibleWidth(label) - hintWidth
  const right = renderKeyHints([hint], hintWidth, ctx, rowY, (hit) =>
    addTarget({ ...hit, x: hit.x + visibleWidth(label) + gap }),
  )
  return theme.text(label) + " ".repeat(gap) + right.line
}

const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`

/** Inline visual layout mini-map showing outer margin cells and live conversation dimensions. */
export function renderLayoutPreviewStage<A>(opts: {
  draft: EditableTuiSettings
  viewport: { columns: number; rows: number }
  width: number
  compact: boolean
  ctx: RenderContext
  ascii: boolean
  startY: number
  openAction: A
  addTarget: (hit: PreviewHit<A>) => void
}): string[] {
  const { draft, viewport, width, compact, ctx, ascii, startY, openAction, addTarget } = opts
  const { theme } = ctx
  const geom = contentGeometry(viewport.columns, viewport.rows, {
    margin: draft.margin,
    marginRows: draft.marginRows,
  })
  const lines: string[] = []
  lines.push(renderStageHeader("Layout Preview", openAction, width, ctx, startY, addTarget))

  const boxWidth = Math.max(24, width)
  const inner = boxWidth - 2
  const tl = ascii ? "+" : "╭"
  const tr = ascii ? "+" : "╮"
  const bl = ascii ? "+" : "╰"
  const br = ascii ? "+" : "╯"
  const h = ascii ? "-" : "─"
  const v = ascii ? "|" : "│"
  const shadeChar = ascii ? "." : "░"

  lines.push(boxBorder(tl, h, tr, boxWidth, theme.border))

  // Visual horizontal margin scaling (1:1 up to half the inner box minus room for inner label).
  const maxVisualMargin = Math.max(0, Math.floor((inner - 26) / 2))
  const visualMargin = Math.min(draft.margin, maxVisualMargin)
  const contentBoxWidth = Math.max(16, inner - visualMargin * 2)
  const contentInner = Math.max(1, contentBoxWidth - 2)
  const marginPad = visualMargin > 0 ? theme.dim(shadeChar.repeat(visualMargin)) : ""
  const padRow = (content: string) => theme.border(v) + padCell(content, inner) + theme.border(v)

  if (!compact && draft.marginRows > 0) {
    const label = ` top padding: ${plural(draft.marginRows, "row")} `
    const fillLeft = Math.max(0, Math.floor((inner - label.length) / 2))
    const fillRight = Math.max(0, inner - fillLeft - label.length)
    lines.push(
      padRow(
        theme.dim(shadeChar.repeat(fillLeft)) + theme.muted(label) + theme.dim(shadeChar.repeat(fillRight)),
      ),
    )
  }

  const innerTop = marginPad + theme.accent(tl + h.repeat(contentInner) + tr) + marginPad
  const dimLine = `Conversation ${geom.width}×${geom.height} (terminal ${viewport.columns}×${viewport.rows})`
  const sep = ` ${glyphs.separator} `
  const infoLine = `Side margin: ${plural(draft.margin, "cell")}${sep}Top/bottom: ${plural(draft.marginRows, "row")}${sep}Shell tail: ${draft.shellOutputLines}`
  const innerMid1 =
    marginPad +
    theme.accent(v) +
    padCell(` ${bold(theme.text(dimLine))}`, contentInner) +
    theme.accent(v) +
    marginPad
  const innerMid2 =
    marginPad +
    theme.accent(v) +
    padCell(` ${theme.muted(infoLine)}`, contentInner) +
    theme.accent(v) +
    marginPad
  const innerBot = marginPad + theme.accent(bl + h.repeat(contentInner) + br) + marginPad

  if (compact) {
    lines.push(padRow(innerMid1))
  } else {
    lines.push(padRow(innerTop))
    lines.push(padRow(innerMid1))
    lines.push(padRow(innerMid2))
    lines.push(padRow(innerBot))
  }

  if (!compact && draft.marginRows > 0) {
    const label = ` bottom padding: ${plural(draft.marginRows, "row")} `
    const fillLeft = Math.max(0, Math.floor((inner - label.length) / 2))
    const fillRight = Math.max(0, inner - fillLeft - label.length)
    lines.push(
      padRow(
        theme.dim(shadeChar.repeat(fillLeft)) + theme.muted(label) + theme.dim(shadeChar.repeat(fillRight)),
      ),
    )
  }

  lines.push(boxBorder(bl, h, br, boxWidth, theme.border))
  return lines
}

/** Inline live Theme & Shimmer preview stage showing real theme tokens, diffs, badges, and shimmer. */
export function renderThemePreviewStage<A>(opts: {
  draft: EditableTuiSettings
  width: number
  compact: boolean
  ctx: RenderContext
  ascii: boolean
  nowMs: number
  startY: number
  openAction: A
  addTarget: (hit: PreviewHit<A>) => void
}): string[] {
  const { draft, width, compact, ctx, ascii, nowMs, openAction, addTarget } = opts
  const { theme } = ctx
  const lines: string[] = []
  lines.push(
    renderStageHeader(
      `Theme Preview ${glyphs.separator} ${draft.theme} (${draft.themeVariant})`,
      openAction,
      width,
      ctx,
      opts.startY,
      addTarget,
    ),
  )

  const boxWidth = Math.max(24, width)
  const inner = boxWidth - 2
  const tl = ascii ? "+" : "╭"
  const tr = ascii ? "+" : "╮"
  const bl = ascii ? "+" : "╰"
  const br = ascii ? "+" : "╯"
  const h = ascii ? "-" : "─"
  const v = ascii ? "|" : "│"
  const padRow = (content: string) => theme.border(v) + padCell(content, inner) + theme.border(v)

  const frames = chromeGlyphs(ctx.glyphs).spinnerFrames
  const spinChar = frames[Math.floor(nowMs / Spinner.INTERVAL_MS) % frames.length] ?? "*"
  const shimmerStyle = themeToken(theme, "shimmer") ?? theme.accent
  const diffAdd = themeToken(theme, "diffAdd") ?? theme.success
  const diffDel = themeToken(theme, "diffRemove") ?? theme.error

  const hdrLeft = ` ${theme.path("~/project")} ${theme.muted(glyphs.separator)} ${theme.accent("main*")}`
  const hdrRight = `${theme.muted("12.4k / 200k")} `
  const hdrGap = Math.max(1, inner - visibleWidth(hdrLeft) - visibleWidth(hdrRight))
  const headerSample = hdrLeft + " ".repeat(hdrGap) + hdrRight

  const userSample = ` ${bold(theme.accent(glyphs.user))} ${theme.text("Preview the active theme, badges, diffs, and shimmer")}`
  const replySample =
    ` ${theme.accent(glyphs.info)} ${theme.fg2("Tokens:")} ` +
    `${theme.success(`${glyphs.success} pass`)}  ` +
    `${theme.warning(`${glyphs.warning} warn`)}  ` +
    `${theme.error(`${glyphs.error} err`)}  ` +
    `${theme.command("`code`")}`
  const diffSample = ` ${diffAdd("+ live theme & shimmer preview")}   ${diffDel("- restart required")}`
  const shimmerSample = ` ${shimmerStyle(spinChar)} ${paintShimmer("Thinking · live theme & shimmer preview…", ctx, nowMs)}`

  lines.push(boxBorder(tl, h, tr, boxWidth, theme.border))
  if (compact) {
    lines.push(padRow(replySample))
    lines.push(padRow(shimmerSample))
  } else {
    lines.push(padRow(headerSample))
    lines.push(padRow(userSample))
    lines.push(padRow(replySample))
    lines.push(padRow(diffSample))
    lines.push(padRow(shimmerSample))
  }
  lines.push(boxBorder(bl, h, br, boxWidth, theme.border))
  return lines
}

/**
 * Renders the centered floating preview card positioned in terminal coordinates so `fullscreen-view.ts`
 * composites the live dimmed conversation on all 4 sides around it.
 */
export function renderFloatingPreviewCard<A>(opts: {
  title: string
  bodyLines: string[]
  bodyTargets: PreviewHit<A>[]
  width: number
  ctx: RenderContext
  ascii: boolean
  okAction: A
  cancelAction: A
}): { rows: string[]; targets: PreviewHit<A>[] } {
  const { title, bodyLines, bodyTargets, width, ctx, ascii, okAction, cancelAction } = opts
  const { theme } = ctx
  const floating = width >= 60 && ctx.rows >= 20
  const cardWidth = floating ? floatingPreviewCardWidth(width) : width
  const left = floating ? Math.floor((width - cardWidth) / 2) : 0
  const inner = Math.max(10, cardWidth - 4)

  const tl = ascii ? "+" : "╭"
  const tr = ascii ? "+" : "╮"
  const bl = ascii ? "+" : "╰"
  const br = ascii ? "+" : "╯"
  const h = ascii ? "-" : "─"
  const v = ascii ? "|" : "│"

  // Bold-key hint bar in place of buttons; "enter ok" and "esc cancel" stay clickable.
  const hintTargets: PreviewHit<A>[] = []
  const lr = ascii ? "left/right" : `${glyphs.arrowLeft}${glyphs.arrowRight}`
  const ud = ascii ? "up/down" : `${glyphs.arrowUp}${glyphs.arrowDown}`
  const hint = renderKeyHints<A>(
    [
      { text: `${ud} field`, priority: 1 },
      { text: `${lr} change`, priority: 2 },
      { text: "enter ok", priority: 4, action: okAction, id: "floating:ok" },
      { text: "esc cancel", priority: 3, action: cancelAction, id: "floating:cancel" },
    ],
    inner,
    ctx,
    0,
    (hit) => hintTargets.push(hit),
  )

  const contentLines: string[] = ["", ...bodyLines, "", theme.border(h.repeat(inner)), hint.line]
  const btnRowIdx = contentLines.length - 1

  const framed: string[] = []
  const topTitle = bold(theme.accent(title))
  framed.push(boxBorder(tl, h, tr, cardWidth, theme.borderFocused, topTitle))
  for (const line of contentLines) {
    framed.push(`${theme.borderFocused(v)} ${padCell(line, inner)} ${theme.borderFocused(v)}`)
  }
  framed.push(boxBorder(bl, h, br, cardWidth, theme.borderFocused))

  const top = Math.max(0, Math.floor((ctx.rows - framed.length) / 2))
  const output = Array<string>(ctx.rows).fill("")
  const indent = " ".repeat(left)
  for (let i = 0; i < framed.length && top + i < ctx.rows; i++) {
    output[top + i] = indent + framed[i]!
  }

  const targets: PreviewHit<A>[] = []
  // Body targets are relative to bodyLines (which starts at contentLines index 1, framed index 2).
  for (const hit of bodyTargets) {
    const y = top + 2 + hit.y
    if (y >= 0 && y < ctx.rows) {
      targets.push({ ...hit, x: left + 2 + hit.x, y })
    }
  }
  const btnY = top + 1 + btnRowIdx
  if (btnY >= 0 && btnY < ctx.rows) {
    for (const hit of hintTargets) targets.push({ ...hit, x: left + 2 + hit.x, y: btnY })
  }
  return { rows: output, targets }
}

/**
 * One-line descriptions of individual choice values, shown after the value on the focused row.
 * Kept beside the renderer (not in the schema) so schema entries stay plain data.
 */
const CHOICE_HINTS: Partial<Record<EditableTuiKey, Record<string, string>>> = {
  panelLayout: {
    auto: "float on wide terminals, tabs under 120 cols",
    float: "card over the transcript's top-right corner",
    dock: "one box above the input",
    tabbed: "one tab at a time above the input",
    sidebar: "right-hand column on wide terminals",
  },
}

/**
 * The focused field's description, wrapped under the field rows. At most `maxRows` rows (3 by
 * default); text past the last row is cut with an ellipsis rather than mid-sentence.
 */
export function renderFieldHelp(
  field: SettingsField | undefined,
  inner: number,
  ctx: RenderContext,
  maxRows = 3,
): string[] {
  if (!field || maxRows < 1) return []
  const fallback = field.kind === "toggle" ? (field.defaultValue ? "on" : "off") : String(field.defaultValue)
  const text = `${field.description} (Default: ${fallback})`
  const room = Math.max(8, inner - 2)
  const rows = wrapText(text, room)
  const limit = Math.min(3, maxRows)
  const shown = rows.slice(0, limit)
  if (rows.length > limit)
    shown[limit - 1] = truncateToWidth(
      `${shown[limit - 1]!} ${rows.slice(limit).join(" ")}`,
      room,
      viewEllipsis(),
    )
  return shown.map((row) => `  ${ctx.theme.muted(row)}`)
}

/**
 * Renders settings fields as `label  ‹ value ›`: only the current value shows; left/right (or a
 * click on an arrow) cycles it. The focused row carries the pointer and accent bold. A `*` after
 * the label marks a value that differs from `saved` (unsaved), matching the tab `*`.
 * `labelFields` sizes the label column (defaults to `fields`); pass every field to keep the value
 * column steady across tabs.
 */
export function renderSettingsFieldRows(opts: {
  fields: readonly SettingsField[]
  draft: EditableTuiSettings
  saved: EditableTuiSettings
  fieldFocus: number
  optionsOf: (
    field: Extract<SettingsField, { kind: "choice" }>,
  ) => readonly { value: EditableTuiSettings[EditableTuiKey]; label: string }[]
  inner: number
  vp: { columns: number; rows: number }
  ctx: RenderContext
  ascii: boolean
  startY: number
  addTarget: (target: PreviewHit<FieldControlAction>) => void
  labelFields?: readonly SettingsField[]
}): string[] {
  const { fields, draft, saved, fieldFocus, optionsOf, inner, vp, ctx, ascii, startY, addTarget } = opts
  const { theme } = ctx
  const lines: string[] = []
  // Room for the pointer, the label, a modified `*` and two spaces before the value.
  const labelCol = Math.min(
    21,
    Math.max(12, ...(opts.labelFields ?? fields).map((f) => visibleWidth(f.label) + 5)),
  )
  const prevGlyph = ascii ? "<" : "‹"
  const nextGlyph = ascii ? ">" : "›"

  for (let i = 0; i < fields.length; i++) {
    const field = fields[i]!
    const focused = i === fieldFocus
    const value = draft[field.key]
    const modified = value !== saved[field.key]
    const mark = focused ? bold(theme.accent(glyphs.pointer)) : " "
    const rawLabel = `${field.label}${modified ? "*" : ""}`
    const pad = " ".repeat(Math.max(1, labelCol - 2 - visibleWidth(rawLabel)))
    const labelPart = `${mark} ${focused ? bold(theme.accent(rawLabel)) : theme.text(rawLabel)}${pad}`
    const rowY = startY + lines.length

    let shown: string
    let prev: FieldControlAction
    let next: FieldControlAction
    let atMin = false
    let atMax = false
    let tail = ""
    let hint = ""
    if (field.kind === "number") {
      const current = value as number
      shown = String(current)
      atMin = current <= field.min
      atMax = current >= field.max
      prev = { kind: "step", index: i, key: field.key, delta: -1 }
      next = { kind: "step", index: i, key: field.key, delta: 1 }
      if (field.liveSuffix) tail = field.liveSuffix(draft, vp)
    } else if (field.kind === "toggle") {
      const on = value === true
      shown = on ? "on" : "off"
      prev = { kind: "set", index: i, key: field.key, value: !on }
      next = prev
    } else {
      const options = optionsOf(field)
      const idx = Math.max(
        0,
        options.findIndex((o) => String(o.value) === String(value)),
      )
      shown = options[idx]?.label ?? String(value)
      const before = options[(idx - 1 + options.length) % options.length]!
      const after = options[(idx + 1) % options.length]!
      prev = { kind: "set", index: i, key: field.key, value: before.value }
      next = { kind: "set", index: i, key: field.key, value: after.value }
      if (focused) hint = CHOICE_HINTS[field.key]?.[String(value)] ?? ""
    }

    const arrow = (glyph: string, disabled: boolean) =>
      disabled ? theme.dim(glyph) : focused ? theme.accent(glyph) : theme.dim(glyph)
    const valueText = focused ? bold(theme.accent(shown)) : theme.text(shown)
    const control = `${arrow(prevGlyph, atMin)} ${valueText} ${arrow(nextGlyph, atMax)}`
    const controlWidth = visibleWidth(prevGlyph) + visibleWidth(shown) + visibleWidth(nextGlyph) + 2
    // Equals labelCol unless a long label pushed past it; targets follow the rendered text.
    const labelWidth = visibleWidth(labelPart)
    const inline = labelWidth + controlWidth <= inner
    const baseX = inline ? labelWidth : 4
    const controlY = inline ? rowY : rowY + 1

    addTarget({
      id: `row:${i}`,
      x: 0,
      y: rowY,
      width: Math.min(inner, labelWidth),
      action: { kind: "focus", index: i },
    })
    const fits = (x: number, w: number) => x + w <= inner
    if (fits(baseX, 1)) addTarget({ id: `ctrl:${i}:prev`, x: baseX, y: controlY, width: 1, action: prev })
    const valueX = baseX + visibleWidth(prevGlyph) + 1
    if (fits(valueX, visibleWidth(shown))) {
      addTarget({
        id: `ctrl:${i}:value`,
        x: valueX,
        y: controlY,
        width: visibleWidth(shown),
        action: field.kind === "number" ? { kind: "focus", index: i } : next,
      })
    }
    const nextX = valueX + visibleWidth(shown) + 1
    if (fits(nextX, 1)) addTarget({ id: `ctrl:${i}:next`, x: nextX, y: controlY, width: 1, action: next })

    let line = control
    let used = baseX + controlWidth
    for (const [extra, style] of [
      [tail, theme.dim],
      [hint, theme.muted],
    ] as const) {
      if (!extra) continue
      const room = inner - used - 3
      if (room < Math.min(12, visibleWidth(extra))) break
      const cut = truncateToWidth(extra, room, viewEllipsis())
      line += `   ${style(cut)}`
      used += 3 + visibleWidth(cut)
    }

    if (inline) lines.push(labelPart + line)
    else {
      lines.push(labelPart.trimEnd())
      lines.push(`    ${line}`)
    }
  }
  return lines
}
