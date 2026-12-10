import {
  bold,
  compose,
  type Glyphs,
  type StyleFn,
  type Theme,
  themeToken,
  truncateToWidth,
  visibleWidth,
  wrapText,
} from "@amira/tui-kit"
import { commandEchoLines } from "../format.ts"
import { asciiGlyphs, glyphs, viewEllipsis } from "../glyphs.ts"
import { MARKER_WIDTH } from "../grid.ts"
import { type CopyRow, chromeRows, gutterRows, sliceCells } from "../text-selection.ts"
import { commandOutputLines } from "../transcript.ts"
import { Block, type BlockEnv } from "./base.ts"

export type CommandOutputLevel = "info" | "warning" | "error"

export interface CommandOutputEntry {
  level: CommandOutputLevel
  text: string
}

interface CardRow {
  kind: "text" | "header-rule" | "total-rule" | "blank"
  text: string
  width: number
}

interface CardMeta {
  framed: boolean
  frameWidth: number
  headerEnd: number
  rows: readonly ("border" | "rule" | "content")[]
}

const cardMeta = new WeakMap<readonly string[], CardMeta>()

const MIN_CARD_WIDTH = 20
const MIN_INNER_WIDTH = 36
const MAX_PROMOTED_TITLE = 48
const COLUMN_GAP = "  "

function isStyled(theme: Theme): boolean {
  return theme.accent("x") !== "x"
}

function maybeBold(theme: Theme, style: StyleFn): StyleFn {
  return isStyled(theme) ? compose(bold, style) : style
}

function padCells(styled: string, target: number): string {
  const w = visibleWidth(styled)
  if (w >= target) return truncateToWidth(styled, target, viewEllipsis())
  return styled + " ".repeat(target - w)
}

function padLeft(styled: string, target: number): string {
  const w = visibleWidth(styled)
  if (w >= target) return truncateToWidth(styled, target, viewEllipsis())
  return " ".repeat(target - w) + styled
}

function isSectionHeading(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed.endsWith(":") || trimmed.length < 2) return false
  if (/^\s/.test(line)) return false
  return !/ {2,}/.test(trimmed)
}

function isColumnLine(line: string): boolean {
  return /\S {2,}\S/.test(line.trim())
}

function splitColumns(line: string): string[] {
  return line.trim().split(/ {2,}/)
}

/**
 * Promote a lone lead heading ("Session cost by model:") into the card's top border when the
 * output has only that single section, avoiding a redundant double header.
 */
function extractPromotedTitle(outputs: readonly CommandOutputEntry[]): {
  title?: string
  outputs: CommandOutputEntry[]
} {
  if (outputs.length !== 1 || outputs[0]!.level !== "info") return { outputs: [...outputs] }
  const lines = outputs[0]!.text.split("\n")
  if (lines.length < 2) return { outputs: [...outputs] }
  const first = lines[0]!
  if (!isSectionHeading(first) || visibleWidth(first) > MAX_PROMOTED_TITLE) {
    return { outputs: [...outputs] }
  }
  const rest = lines.slice(1)
  if (!rest.some((l) => l.trim().length > 0)) return { outputs: [...outputs] }
  // Multi-section outputs (such as /help with Commands:, Keys:, Aliases:) keep symmetric inner headings.
  if (rest.some((l) => isSectionHeading(l))) return { outputs: [...outputs] }
  return {
    title: first.trim().slice(0, -1).trim(),
    outputs: [{ level: "info", text: rest.join("\n") }],
  }
}

/** Style a trailing parenthetical qualifier like "(98% cached)" or "(session title)" in muted tone. */
function styleWithParen(text: string, primary: StyleFn, secondary: StyleFn): string {
  const m = /^(.*?)(\s+\([^()]+\))$/.exec(text)
  if (!m?.[1]) return primary(text)
  return primary(m[1]) + secondary(m[2]!)
}

/** Dim a `provider/model` prefix before the final slash while keeping paths (`/foo`, `C:\foo`, `~/foo`) intact. */
function styleModelCell(text: string, theme: Theme, isTotal: boolean): string {
  if (isTotal) return maybeBold(theme, theme.text)(text)
  const paren = /^(.*?)(\s+\([^()]+\))$/.exec(text)
  const base = paren?.[1] ? paren[1] : text
  const suffix = paren?.[2] ?? ""
  const slash = base.lastIndexOf("/")
  const looksLikeProviderModel =
    slash > 0 &&
    !base.startsWith("/") &&
    !base.startsWith("~") &&
    !base.startsWith(".") &&
    !/^[a-zA-Z]:/.test(base) &&
    !base.includes("\\") &&
    !base.includes(" ")
  const head = looksLikeProviderModel
    ? theme.muted(base.slice(0, slash + 1)) + theme.text(base.slice(slash + 1))
    : theme.text(base)
  return head + (suffix ? theme.muted(suffix) : "")
}

/** Style a token usage cell (`in 2.9M (98% cached)`, `out 54k`) with quiet unit prefixes and bold totals. */
function styleTokenCell(text: string, theme: Theme, isTotal: boolean): string {
  const m = /^(in|out)\s+(\S+)(.*)$/.exec(text)
  if (!m) return isTotal ? maybeBold(theme, theme.text)(text) : theme.text(text)
  const valueStyle = isTotal ? maybeBold(theme, theme.text) : theme.text
  return theme.muted(`${m[1]} `) + valueStyle(m[2]!) + (m[3] ? theme.muted(m[3]) : "")
}

function stylePriceCell(text: string, theme: Theme, isTotal: boolean): string {
  const dim = themeToken(theme, "dim") ?? theme.muted
  if (text === "price unknown") return dim(text)
  const primary = isTotal ? maybeBold(theme, theme.text) : theme.text
  return styleWithParen(text, primary, theme.muted)
}

function styleSlashCmdCell(text: string, theme: Theme): string {
  const cmdStyle = themeToken(theme, "command") ?? theme.accent
  const space = text.indexOf(" ")
  if (space < 0) return cmdStyle(text)
  return cmdStyle(text.slice(0, space)) + theme.muted(text.slice(space))
}

function isCostTable(rows: readonly string[][]): boolean {
  if (rows.length === 0) return false
  const data = rows.filter((r) => r.length >= 4)
  if (!data.length) return false
  return data.every((r) => {
    const inCol = r.length === 5 ? r[2] : r[1]
    const outCol = r.length === 5 ? r[3] : r[2]
    return !!inCol?.startsWith("in ") && !!outCol?.startsWith("out ")
  })
}

function normalizeCostRows(rows: readonly string[][]): string[][] {
  // Cost rows have 5 columns; "total" has an empty Calls cell which split(/ {2,}/) collapses to 4 cells.
  return rows.map((r) => {
    if (r.length === 4 && r[0]?.toLowerCase() === "total") {
      return [r[0]!, "", r[1]!, r[2]!, r[3]!]
    }
    if (r.length < 5) return [...r, ...Array<string>(5 - r.length).fill("")]
    return r.slice(0, 5)
  })
}

function isTotalRow(row: readonly string[]): boolean {
  const first = row[0]?.trim().toLowerCase()
  return first === "total"
}

function looksLikeHeaderRow(rows: readonly string[][]): boolean {
  if (rows.length < 2) return false
  const head = rows[0]!
  if (head.length < 3) return false
  const headIsWords = head.every((c) => /^[A-Za-z][A-Za-z0-9 _-]*$/.test(c))
  const bodyHasDigits = rows.slice(1).some((r) => r.some((c) => /\d/.test(c)))
  return headIsWords && bodyHasDigits
}

function formatTableRun(
  rawLines: readonly string[],
  level: CommandOutputLevel,
  theme: Theme,
  innerMax: number,
): CardRow[] {
  const parsed = rawLines.map(splitColumns)
  const dim = themeToken(theme, "dim") ?? theme.muted
  const fg2 = themeToken(theme, "fg2") ?? theme.text
  const levelStyle: StyleFn | undefined =
    level === "error" ? theme.error : level === "warning" ? theme.warning : undefined

  const cost = level === "info" && isCostTable(parsed)
  const rows = cost ? normalizeCostRows(parsed) : parsed
  const colCount = Math.max(...rows.map((r) => r.length))
  const paddedRows = rows.map((r) =>
    r.length < colCount ? [...r, ...Array<string>(colCount - r.length).fill("")] : r,
  )

  const out: CardRow[] = []
  const pushText = (text: string) => out.push({ kind: "text", text, width: visibleWidth(text) })

  if (cost) {
    const headers = ["Model", "Calls", "Input", "Output", "Cost"]
    const widths = headers.map((h, i) =>
      Math.max(visibleWidth(h), ...paddedRows.map((r) => visibleWidth(r[i] ?? ""))),
    )
    const gapTotal = (colCount - 1) * COLUMN_GAP.length
    const totalW = widths.reduce((a, b) => a + b, 0) + gapTotal
    // If the model column overflows on narrow screens, shrink col 0 first to preserve aligned numbers.
    if (totalW > innerMax) {
      const fixedOther = widths.slice(1).reduce((a, b) => a + b, 0) + gapTotal
      const availModel = innerMax - fixedOther
      if (availModel >= 16) widths[0] = availModel
    }
    const fitTotal = widths.reduce((a, b) => a + b, 0) + gapTotal
    if (fitTotal <= innerMax) {
      const headLine = headers
        .map((h, i) => (i === 1 ? padLeft(dim(h), widths[i]!) : padCells(dim(h), widths[i]!)))
        .join(COLUMN_GAP)
        .trimEnd()
      pushText(headLine)
      out.push({ kind: "header-rule", text: "", width: fitTotal })
      for (let rIdx = 0; rIdx < paddedRows.length; rIdx++) {
        const r = paddedRows[rIdx]!
        const total = rIdx > 0 && isTotalRow(r)
        if (total) out.push({ kind: "total-rule", text: "", width: fitTotal })
        const modelRaw =
          visibleWidth(r[0]!) > widths[0]! ? truncateToWidth(r[0]!, widths[0]!, viewEllipsis()) : r[0]!
        const c0 = padCells(styleModelCell(modelRaw, theme, total), widths[0]!)
        const c1 = padLeft(theme.muted(r[1]!), widths[1]!)
        const c2 = padCells(styleTokenCell(r[2]!, theme, total), widths[2]!)
        const c3 = padCells(styleTokenCell(r[3]!, theme, total), widths[3]!)
        const c4 = stylePriceCell(r[4]!, theme, total)
        pushText([c0, c1, c2, c3, c4].join(COLUMN_GAP).trimEnd())
      }
      return out
    }
    // Ultra-narrow fallback: wrap each row gracefully.
    for (const raw of rawLines) {
      for (const wrapped of wrapText(raw.trim(), innerMax)) pushText(theme.text(wrapped))
    }
    return out
  }

  // 2-column table (/status, /help, /context, aliases)
  if (colCount === 2) {
    const col0W = Math.max(...paddedRows.map((r) => visibleWidth(r[0]!)))
    const isCmdList = level === "info" && paddedRows.some((r) => r[0]!.startsWith("/"))
    const maxCol0 = Math.floor(innerMax * 0.55)
    for (let rIdx = 0; rIdx < paddedRows.length; rIdx++) {
      const [k, v] = paddedRows[rIdx]! as [string, string]
      const total = level === "info" && rIdx > 0 && isTotalRow([k, v])
      if (total)
        out.push({ kind: "total-rule", text: "", width: Math.min(innerMax, col0W + 2 + visibleWidth(v)) })
      const kStyled = levelStyle
        ? levelStyle(k)
        : total
          ? maybeBold(theme, theme.text)(k)
          : isCmdList && k.startsWith("/")
            ? styleSlashCmdCell(k, theme)
            : theme.muted(k)
      const vStyle = (s: string) =>
        levelStyle
          ? levelStyle(s)
          : total
            ? maybeBold(theme, theme.text)(s)
            : isCmdList
              ? fg2(s)
              : styleWithParen(s, theme.text, theme.muted)

      const rightRoom = innerMax - col0W - COLUMN_GAP.length
      if (col0W <= maxCol0 && rightRoom >= 12) {
        const wrapped = wrapText(v, rightRoom)
        const firstVal = wrapped[0] ?? ""
        pushText(`${padCells(kStyled, col0W)}${COLUMN_GAP}${vStyle(firstVal)}`.trimEnd())
        const indent = " ".repeat(col0W + COLUMN_GAP.length)
        for (const extra of wrapped.slice(1)) pushText(`${indent}${vStyle(extra)}`)
      } else {
        for (const line of wrapText(k, innerMax)) pushText(levelStyle ? levelStyle(line) : kStyled)
        const indent = "    "
        for (const extra of wrapText(v, Math.max(10, innerMax - indent.length))) {
          pushText(`${indent}${vStyle(extra)}`)
        }
      }
    }
    return out
  }

  // General 3+ column table (e.g. /prune groups, /context breakdown)
  const hasHeader = level === "info" && looksLikeHeaderRow(paddedRows)
  const widths = Array.from({ length: colCount }, (_, i) =>
    Math.max(...paddedRows.map((r) => visibleWidth(r[i] ?? ""))),
  )
  const gapTotal = (colCount - 1) * COLUMN_GAP.length
  const totalW = widths.reduce((a, b) => a + b, 0) + gapTotal
  if (totalW <= innerMax) {
    for (let rIdx = 0; rIdx < paddedRows.length; rIdx++) {
      const r = paddedRows[rIdx]!
      const total = level === "info" && rIdx > (hasHeader ? 1 : 0) && isTotalRow(r)
      if (total) out.push({ kind: "total-rule", text: "", width: totalW })
      const line = r
        .map((cell, i) => {
          const styled = levelStyle
            ? levelStyle(cell)
            : hasHeader && rIdx === 0
              ? dim(cell)
              : total
                ? maybeBold(theme, theme.text)(cell)
                : i === 0
                  ? theme.muted(cell)
                  : styleWithParen(cell, theme.text, theme.muted)
          const numeric = i > 0 && /^[\d$<>~+-]/.test(cell)
          return i === colCount - 1 && !numeric
            ? styled
            : numeric
              ? padLeft(styled, widths[i]!)
              : padCells(styled, widths[i]!)
        })
        .join(COLUMN_GAP)
        .trimEnd()
      pushText(line)
      if (hasHeader && rIdx === 0) out.push({ kind: "header-rule", text: "", width: totalW })
    }
    return out
  }

  for (const raw of rawLines) {
    for (const wrapped of wrapText(raw.trim(), innerMax)) {
      pushText((levelStyle ?? theme.text)(wrapped))
    }
  }
  return out
}

function formatEntryRows(
  entry: CommandOutputEntry,
  theme: Theme,
  innerMax: number,
  markLevel = false,
): CardRow[] {
  const lines = entry.text.split("\n")
  const out: CardRow[] = []
  const fg2 = themeToken(theme, "fg2") ?? theme.text
  const levelStyle: StyleFn | undefined =
    entry.level === "error" ? theme.error : entry.level === "warning" ? theme.warning : undefined
  const levelMark =
    markLevel && entry.level === "error"
      ? `${glyphs.error} `
      : markLevel && entry.level === "warning"
        ? `${glyphs.warning} `
        : ""
  let markPending = levelMark.length > 0

  let i = 0
  let sawTable = false
  while (i < lines.length) {
    const line = lines[i]!
    if (!line.trim()) {
      if (out.length > 0 && out[out.length - 1]!.kind !== "blank") {
        out.push({ kind: "blank", text: "", width: 0 })
      }
      i++
      continue
    }

    if (isColumnLine(line)) {
      const run: string[] = []
      while (i < lines.length && isColumnLine(lines[i]!)) {
        run.push(lines[i]!)
        i++
      }
      out.push(...formatTableRun(run, entry.level, theme, innerMax))
      sawTable = true
      continue
    }

    if (entry.level === "info" && isSectionHeading(line)) {
      const titleStyle = maybeBold(theme, fg2)
      for (const wrapped of wrapText(line.trim(), innerMax)) {
        out.push({ kind: "text", text: titleStyle(wrapped), width: visibleWidth(wrapped) })
      }
      i++
      continue
    }

    // Trailing note right after a table (e.g. "Models without known prices are not counted.")
    const isFootnote = entry.level === "info" && sawTable && i === lines.length - 1
    if (isFootnote && out.length > 0 && out[out.length - 1]!.kind !== "blank") {
      out.push({ kind: "blank", text: "", width: 0 })
    }
    const style = levelStyle ?? (isFootnote ? theme.muted : theme.text)
    const text = markPending ? `${levelMark}${line}` : line
    markPending = false
    for (const wrapped of wrapText(text, innerMax)) {
      out.push({ kind: "text", text: style(wrapped), width: visibleWidth(wrapped) })
    }
    i++
  }
  return out
}

function worstLevel(outputs: readonly CommandOutputEntry[]): CommandOutputLevel {
  if (outputs.some((o) => o.level === "error")) return "error"
  if (outputs.some((o) => o.level === "warning")) return "warning"
  return "info"
}

/**
 * Renders a slash command and its output(s) as Variant C: a quiet rounded hairline card
 * with `/cmd · Title` embedded in the top border, structured columns, dashed `total` rules,
 * and muted footnotes.
 */
export function renderCommandCard(
  command: string,
  outputs: readonly CommandOutputEntry[],
  theme: Theme,
  width: number,
  customGlyphs?: Glyphs,
): string[] {
  if (outputs.length === 0) return commandEchoLines(theme, command, width)
  if (width < MIN_CARD_WIDTH) {
    return [
      ...commandEchoLines(theme, command, width),
      ...outputs.flatMap((o) => commandOutputLines(theme, o.level, o.text, width)),
    ]
  }

  const g = customGlyphs ?? glyphs
  const tl = g.boxTopLeft ?? glyphs.boxTopLeft
  const tr = g.boxTopRight ?? glyphs.boxTopRight
  const bl = g.boxBottomLeft ?? glyphs.boxBottomLeft
  const br = g.boxBottomRight ?? glyphs.boxBottomRight
  const hRule = glyphs.rule
  const ascii = asciiGlyphs()
  const vBar = ascii ? "|" : "│"
  const dashRule = ascii ? "-" : "┄"
  const sep = glyphs.separator
  const ellipsis = viewEllipsis()

  const level = worstLevel(outputs)
  const borderStyle = level === "error" ? theme.error : level === "warning" ? theme.warning : theme.border
  const dim = themeToken(theme, "dim") ?? theme.muted
  const cmdLead = level === "error" ? `${glyphs.error} ` : level === "warning" ? `${glyphs.warning} ` : ""
  const cmdStyle =
    level === "error"
      ? maybeBold(theme, theme.error)
      : level === "warning"
        ? maybeBold(theme, theme.warning)
        : maybeBold(theme, theme.accent)

  const promoted = extractPromotedTitle(outputs)
  const innerMax = Math.max(1, width - 4) // "│ " + inner + " │"

  const bodyRows: CardRow[] = []
  const mixedLevels = new Set(promoted.outputs.map((o) => o.level)).size > 1
  for (let i = 0; i < promoted.outputs.length; i++) {
    if (i > 0 && bodyRows.length > 0 && bodyRows[bodyRows.length - 1]!.kind !== "blank") {
      bodyRows.push({ kind: "blank", text: "", width: 0 })
    }
    bodyRows.push(...formatEntryRows(promoted.outputs[i]!, theme, innerMax, mixedLevels))
  }

  // Build top border header (`╭─ /cmd · Title ───╮`), fitting cleanly into width.
  const maxLabelW = Math.max(4, width - 6) // tl + hRule + " " + label + " " + hRule + tr
  const cmdPlain = `${cmdLead}${command.trim()}`
  const titlePlain = promoted.title
  const sepPlain = ` ${sep} `

  let headerStyled: string
  let headerW: number
  if (titlePlain && visibleWidth(cmdPlain) + visibleWidth(sepPlain) + visibleWidth(titlePlain) <= maxLabelW) {
    headerStyled = cmdStyle(cmdPlain) + dim(sepPlain) + theme.muted(titlePlain)
    headerW = visibleWidth(cmdPlain) + visibleWidth(sepPlain) + visibleWidth(titlePlain)
  } else if (titlePlain && visibleWidth(cmdPlain) + visibleWidth(sepPlain) + 6 <= maxLabelW) {
    const titleRoom = maxLabelW - visibleWidth(cmdPlain) - visibleWidth(sepPlain)
    const clipped = truncateToWidth(titlePlain, titleRoom, ellipsis)
    headerStyled = cmdStyle(cmdPlain) + dim(sepPlain) + theme.muted(clipped)
    headerW = visibleWidth(cmdPlain) + visibleWidth(sepPlain) + visibleWidth(clipped)
  } else {
    const clippedCmd = truncateToWidth(cmdPlain, maxLabelW, ellipsis)
    headerStyled = cmdStyle(clippedCmd)
    headerW = visibleWidth(clippedCmd)
  }

  const contentMax = bodyRows.reduce((m, r) => Math.max(m, r.width), 0)
  const innerWidth = Math.min(
    innerMax,
    Math.max(contentMax, headerW + 2, Math.min(innerMax, MIN_INNER_WIDTH)),
  )
  const frameWidth = innerWidth + 4
  const topFill = Math.max(1, frameWidth - 5 - headerW) // tl + hRule + " " + header + " " + fill + tr

  const lines: string[] = []
  const rowKinds: ("border" | "rule" | "content")[] = []

  lines.push(
    `${borderStyle(`${tl}${hRule}`)} ${headerStyled} ${borderStyle(`${hRule.repeat(topFill)}${tr}`)}`,
  )
  rowKinds.push("border")

  for (const row of bodyRows) {
    if (row.kind === "header-rule") {
      lines.push(`${borderStyle(vBar)} ${borderStyle(hRule.repeat(innerWidth))} ${borderStyle(vBar)}`)
      rowKinds.push("rule")
    } else if (row.kind === "total-rule") {
      lines.push(`${borderStyle(vBar)} ${borderStyle(dashRule.repeat(innerWidth))} ${borderStyle(vBar)}`)
      rowKinds.push("rule")
    } else if (row.kind === "blank") {
      lines.push(`${borderStyle(vBar)}${" ".repeat(innerWidth + 2)}${borderStyle(vBar)}`)
      rowKinds.push("content")
    } else {
      const padded = padCells(row.text, innerWidth)
      lines.push(`${borderStyle(vBar)} ${padded} ${borderStyle(vBar)}`)
      rowKinds.push("content")
    }
  }

  lines.push(borderStyle(`${bl}${hRule.repeat(frameWidth - 2)}${br}`))
  rowKinds.push("border")

  cardMeta.set(lines, {
    framed: true,
    frameWidth,
    headerEnd: 3 + headerW,
    rows: rowKinds,
  })
  return lines
}

/**
 * A slash command in the transcript: stays as a quiet muted echo (`› /dashboard`) when it has
 * no output, and upgrades in place into a titled hairline card (`╭─ /cost · … ─╮`) as soon as
 * command output arrives.
 */
export class CommandBlock extends Block {
  readonly kind = "command" as const
  private readonly outputs: CommandOutputEntry[] = []
  private lastLines: readonly string[] = []

  constructor(readonly line: string) {
    super()
  }

  get hasOutput(): boolean {
    return this.outputs.length > 0
  }

  appendOutput(level: CommandOutputLevel, text: string): void {
    this.outputs.push({ level, text })
    this.touch()
  }

  lines(env: BlockEnv): string[] {
    const rendered = renderCommandCard(this.line, this.outputs, env.theme, env.width, env.glyphs)
    this.lastLines = rendered
    return rendered
  }

  copyText(): string {
    if (!this.outputs.length) return this.line
    return this.outputs.map((o) => o.text).join("\n\n")
  }

  override copyRows(plain: readonly string[], lines: readonly string[] = this.lastLines): CopyRow[] {
    if (!this.outputs.length) return gutterRows(plain, MARKER_WIDTH)
    const meta = cardMeta.get(lines)
    if (!meta?.framed) return chromeRows(plain)
    return plain.map((row, i) => {
      const kind = meta.rows[i]
      if (kind !== "content") return { from: 0, skip: true }
      const innerRight = Math.max(2, meta.frameWidth - 2)
      const inner = sliceCells(row, 2, innerRight).trimEnd()
      return { from: 2, to: 2 + visibleWidth(inner) }
    })
  }

  override searchRows(plain: readonly string[], lines: readonly string[] = this.lastLines): CopyRow[] {
    if (!this.outputs.length) return gutterRows(plain, MARKER_WIDTH)
    const meta = cardMeta.get(lines)
    if (!meta?.framed) return chromeRows(plain)
    return plain.map((row, i) => {
      const kind = meta.rows[i]
      if (i === 0) return { from: 3, to: meta.headerEnd }
      if (kind !== "content") return { from: 0, skip: true }
      const innerRight = Math.max(2, meta.frameWidth - 2)
      const inner = sliceCells(row, 2, innerRight).trimEnd()
      return { from: 2, to: 2 + visibleWidth(inner) }
    })
  }
}
