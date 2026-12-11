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
import { CONTENT_INSET, MARKER_WIDTH } from "../grid.ts"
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
  /** Unboxed results: where each row's copyable text starts (after `/cmd · ` on the first). */
  copy?: readonly CopyRow[]
}

const cardMeta = new WeakMap<readonly string[], CardMeta>()

const MIN_CARD_WIDTH = 20
const MAX_PROMOTED_TITLE = 48
/** Results of at most this many lines are one quiet line under the transcript, not a card. */
const MAX_UNBOXED_LINES = 2
const COLUMN_GAP = "  "
/** "Skills: none found …": a short capitalised label leading a paragraph. */
const INLINE_HEADING = /^([A-Z][A-Za-z ]{1,30}): +(\S.*)$/
/** A wrapped last column or value hangs this far in when it cannot stay beside its key. */
const STACK_INDENT = "    "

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

function normalizeText(text: string): string {
  return text.replace(/\r\n?/g, "\n")
}

function leadingSpaces(line: string): number {
  return /^ */.exec(line)![0].length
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
 * Where a line's cells after the first start (past each run of two or more spaces) and where
 * they end (at their last non-space), in cells.
 */
function columnEdges(line: string): { starts: number[]; ends: number[] } {
  const starts: number[] = []
  const ends: number[] = []
  const re = /(\S) {2,}(?=\S)/g
  for (let m = re.exec(line); m; m = re.exec(line)) {
    if (starts.length) ends.push(visibleWidth(line.slice(0, m.index + 1)))
    starts.push(visibleWidth(line.slice(0, m.index + m[0].length)))
  }
  if (starts.length) ends.push(visibleWidth(line.trimEnd()))
  return { starts, ends }
}

/** How many rows have each position, counting a position once per row. */
function rowCounts(rows: readonly (readonly number[])[]): Map<number, number> {
  const counts = new Map<number, number>()
  for (const row of rows) for (const p of new Set(row)) counts.set(p, (counts.get(p) ?? 0) + 1)
  return counts
}

/**
 * Whether consecutive two-space lines really are a table: at least two of them with about the
 * same number of columns (a `total` row may lose an empty cell), whose cells line up: each cell
 * after the first starts or ends at the same cell as a cell of another row, so left- and
 * right-aligned columns (the numbers of /context) both count. A lone line such as
 * `Error:  could not open x` is prose; so are rows whose gaps do not line up. A single command
 * row right under a heading (an extension's one command in /help) still is a table. Linear in
 * the size of the run.
 */
function isTableRun(run: readonly string[], afterHeading: boolean): boolean {
  if (run.length === 1) return afterHeading && run[0]!.trim().startsWith("/")
  let fewest = Number.POSITIVE_INFINITY
  let most = 0
  for (const line of run) {
    const n = splitColumns(line).length
    fewest = Math.min(fewest, n)
    most = Math.max(most, n)
  }
  if (most - fewest > 1) return false
  const edges = run.map(columnEdges)
  const starts = rowCounts(edges.map((e) => e.starts))
  const ends = rowCounts(edges.map((e) => e.ends))
  return edges.every(({ starts: own, ends: ownEnds }) =>
    own.every((s, c) => starts.get(s)! > 1 || ends.get(ownEnds[c]!)! > 1),
  )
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

/** Prose with its slash-command tokens (`/help`, `/model`) in accent, the rest in `style`. */
function styleCommandTokens(text: string, style: StyleFn, theme: Theme): string {
  if (!isStyled(theme)) return style(text)
  const parts = text.split(/((?:^|(?<=[\s("'`]))\/[a-z][\w-]*)/)
  return parts.map((p, i) => (i % 2 === 1 ? theme.accent(p) : p ? style(p) : "")).join("")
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

/**
 * A /help command cell, `/name (/alias, …) <usage>`, split into the part that names the command
 * and its usage syntax, which goes on its own muted row under the name.
 */
function splitCommandCell(text: string): { name: string; usage: string } {
  const m = /^(\/\S+(?: \(\/[^()]*\))?)(?: +(.+))?$/.exec(text)
  if (!m) return { name: text, usage: "" }
  return { name: m[1]!, usage: m[2] ?? "" }
}

function styleCommandName(name: string, theme: Theme): string {
  const cmdStyle = themeToken(theme, "command") ?? theme.accent
  const space = name.indexOf(" ")
  if (space < 0) return cmdStyle(name)
  return cmdStyle(name.slice(0, space)) + theme.muted(name.slice(space))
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

/** A first column of only `on`/`off` (as /tools prints): an on/off state, coloured by meaning. */
function isStateColumn(rows: readonly string[][]): boolean {
  return rows.length > 0 && rows.every((r) => r[0] === "on" || r[0] === "off")
}

interface TableOptions {
  /** The rows are keys and what they do (the Keys section of /help): key names in bold. */
  boldKeys?: boolean
}

function formatTableRun(
  rawLines: readonly string[],
  level: CommandOutputLevel,
  theme: Theme,
  innerMax: number,
  options: TableOptions = {},
): CardRow[] {
  // A table keeps the indent its lines share; the cells are laid out within what is left.
  const indentW = Math.min(...rawLines.map(leadingSpaces))
  const indent = " ".repeat(indentW)
  innerMax = Math.max(1, innerMax - indentW)
  const parsed = rawLines.map(splitColumns)
  const dim = themeToken(theme, "dim") ?? theme.muted
  const fg2 = themeToken(theme, "fg2") ?? theme.text

  const cost = level === "info" && isCostTable(parsed)
  const rows = cost ? normalizeCostRows(parsed) : parsed
  const colCount = Math.max(...rows.map((r) => r.length))
  const paddedRows = rows.map((r) =>
    r.length < colCount ? [...r, ...Array<string>(colCount - r.length).fill("")] : r,
  )

  const out: CardRow[] = []
  const pushText = (text: string) => {
    const line = text ? indent + text : text
    out.push({ kind: "text", text: line, width: visibleWidth(line) })
  }
  const pushRule = (kind: "header-rule" | "total-rule", width: number) =>
    out.push({ kind, text: "", width: width + indentW })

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
      pushRule("header-rule", fitTotal)
      for (let rIdx = 0; rIdx < paddedRows.length; rIdx++) {
        const r = paddedRows[rIdx]!
        const total = rIdx > 0 && isTotalRow(r)
        if (total) pushRule("total-rule", fitTotal)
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
    const isCmdList = level === "info" && paddedRows.some((r) => r[0]!.startsWith("/"))
    const cells = paddedRows.map(([k, v]) =>
      isCmdList && k!.startsWith("/")
        ? { ...splitCommandCell(k!), value: v! }
        : { name: k!, usage: "", value: v! },
    )
    const col0W = Math.max(...cells.map((c) => visibleWidth(c.name)))
    const maxCol0 = Math.floor(innerMax * 0.55)
    const rightRoom = innerMax - col0W - COLUMN_GAP.length
    const sideBySide = col0W <= maxCol0 && rightRoom >= 12
    for (let rIdx = 0; rIdx < cells.length; rIdx++) {
      const { name: k, usage, value: v } = cells[rIdx]!
      const total = level === "info" && rIdx > 0 && isTotalRow([k, v])
      if (total) pushRule("total-rule", Math.min(innerMax, col0W + 2 + visibleWidth(v)))
      const kStyle = (s: string) =>
        total
          ? maybeBold(theme, theme.text)(s)
          : options.boldKeys
            ? maybeBold(theme, fg2)(s)
            : isCmdList && s.startsWith("/")
              ? styleCommandName(s, theme)
              : theme.muted(s)
      const vStyle = (s: string) =>
        total
          ? maybeBold(theme, theme.text)(s)
          : isCmdList
            ? fg2(s)
            : styleWithParen(s, theme.text, theme.muted)
      const usageIndent = "  "

      if (sideBySide) {
        const wrapped = v ? wrapText(v, rightRoom) : [""]
        const valueIndent = " ".repeat(col0W + COLUMN_GAP.length)
        pushText(`${padCells(kStyle(k), col0W)}${COLUMN_GAP}${vStyle(wrapped[0] ?? "")}`.trimEnd())
        // The usage shares the second row with the description when it fits under the name.
        const usageBeside = usage && wrapped.length > 1 && usageIndent.length + visibleWidth(usage) <= col0W
        for (const [i, extra] of wrapped.slice(1).entries()) {
          const lead =
            i === 0 && usageBeside
              ? `${padCells(`${usageIndent}${theme.muted(usage)}`, col0W)}${COLUMN_GAP}`
              : valueIndent
          pushText(`${lead}${vStyle(extra)}`)
        }
        if (usage && !usageBeside) {
          for (const u of wrapText(usage, Math.max(1, innerMax - usageIndent.length))) {
            pushText(`${usageIndent}${theme.muted(u)}`)
          }
        }
      } else {
        // Stacked: the key on its own rows, its usage under it, the value indented below.
        for (const line of wrapText(k, innerMax)) pushText(kStyle(line))
        if (usage) {
          for (const u of wrapText(usage, Math.max(1, innerMax - usageIndent.length))) {
            pushText(`${usageIndent}${theme.muted(u)}`)
          }
        }
        for (const extra of wrapText(v, Math.max(10, innerMax - STACK_INDENT.length))) {
          pushText(`${STACK_INDENT}${vStyle(extra)}`)
        }
      }
    }
    return out
  }

  // General 3+ column table (e.g. /prune groups, /context breakdown, /tools)
  const hasHeader = level === "info" && looksLikeHeaderRow(paddedRows)
  const states = isStateColumn(paddedRows)
  const widths = Array.from({ length: colCount }, (_, i) =>
    Math.max(...paddedRows.map((r) => visibleWidth(r[i] ?? ""))),
  )
  const gapTotal = (colCount - 1) * COLUMN_GAP.length
  const totalW = widths.reduce((a, b) => a + b, 0) + gapTotal
  const styleCell = (cell: string, i: number, rIdx: number, total: boolean) =>
    hasHeader && rIdx === 0
      ? dim(cell)
      : total
        ? maybeBold(theme, theme.text)(cell)
        : i === 0 && states
          ? cell === "on"
            ? theme.success(cell)
            : theme.muted(cell)
          : i === 0
            ? theme.muted(cell)
            : states && i === colCount - 1
              ? fg2(cell)
              : states
                ? i === 1
                  ? theme.text(cell)
                  : theme.muted(cell)
                : styleWithParen(cell, theme.text, theme.muted)
  const isNumeric = (cell: string, i: number) => i > 0 && /^[\d$<>~+-]/.test(cell)

  // The columns before the last stay aligned; the last one wraps under itself (hanging indent).
  const leadW = widths.slice(0, -1).reduce((a, b) => a + b, 0) + gapTotal
  const lastNumeric = paddedRows.some((r) => isNumeric(r[colCount - 1]!, colCount - 1))
  // A last column squeezed into a sliver reads badly: below that it goes under the row instead.
  const hangs = totalW > innerMax && !lastNumeric && innerMax - leadW >= Math.max(24, innerMax * 0.4)
  if (totalW <= innerMax || hangs) {
    const lastRoom = innerMax - leadW
    for (let rIdx = 0; rIdx < paddedRows.length; rIdx++) {
      const r = paddedRows[rIdx]!
      const total = level === "info" && rIdx > (hasHeader ? 1 : 0) && isTotalRow(r)
      if (total) pushRule("total-rule", Math.min(innerMax, totalW))
      const lead = r
        .slice(0, -1)
        .map((cell, i) => {
          const styled = styleCell(cell, i, rIdx, total)
          return isNumeric(cell, i) ? padLeft(styled, widths[i]!) : padCells(styled, widths[i]!)
        })
        .join(COLUMN_GAP)
      const last = r[colCount - 1]!
      const lastRows = hangs && last ? wrapText(last, lastRoom) : [last]
      const lastIsNumber = !hangs && isNumeric(last, colCount - 1)
      const lastStyled = (s: string) => {
        const styled = styleCell(s, colCount - 1, rIdx, total)
        return lastIsNumber ? padLeft(styled, widths[colCount - 1]!) : styled
      }
      pushText(`${lead}${COLUMN_GAP}${lastStyled(lastRows[0] ?? "")}`.trimEnd())
      for (const extra of lastRows.slice(1)) pushText(`${" ".repeat(leadW)}${lastStyled(extra)}`)
      if (hasHeader && rIdx === 0) pushRule("header-rule", Math.min(innerMax, totalW))
    }
    return out
  }

  // Too narrow beside them: the leading cells on a row (still aligned when they fit), the last
  // one below, under the second column when that is not far in.
  const leadFits = leadW - COLUMN_GAP.length <= innerMax
  const under = widths[0]! + COLUMN_GAP.length
  const belowIndent = " ".repeat(leadFits && under <= innerMax / 3 ? under : STACK_INDENT.length)
  for (let rIdx = 0; rIdx < paddedRows.length; rIdx++) {
    const r = paddedRows[rIdx]!
    const cells = r.slice(0, -1)
    if (leadFits) {
      pushText(
        cells
          .map((cell, i) => padCells(styleCell(cell, i, rIdx, false), widths[i]!))
          .join(COLUMN_GAP)
          .trimEnd(),
      )
    } else {
      const head = cells.map((cell, i) => styleCell(cell, i, rIdx, false)).join(" ")
      for (const line of wrapText(head, innerMax)) pushText(line)
    }
    const last = r[colCount - 1]!
    if (!last) continue
    for (const extra of wrapText(last, Math.max(10, innerMax - belowIndent.length))) {
      pushText(`${belowIndent}${styleCell(extra, colCount - 1, rIdx, false)}`)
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
  const levelStyle: StyleFn | undefined =
    entry.level === "error" ? theme.error : entry.level === "warning" ? theme.warning : undefined
  const levelMark =
    markLevel && entry.level === "error"
      ? glyphs.error
      : markLevel && entry.level === "warning"
        ? glyphs.warning
        : ""
  // A marked entry hangs under its mark, so the mark sits on its first row whatever that row is.
  // The mark keeps a space after it even when it is two cells wide (the ⚠️ emoji).
  const markW = levelMark ? Math.max(MARKER_WIDTH, visibleWidth(levelMark) + 1) : 0
  const room = Math.max(1, innerMax - markW)
  const lines = normalizeText(entry.text).split("\n")
  const out: CardRow[] = []
  const heading = maybeBold(theme, themeToken(theme, "heading") ?? theme.text)
  const lastNonEmpty = lines.findLastIndex((l) => l.trim().length > 0)
  const hasSections = entry.level === "info" && lines.filter(isSectionHeading).length >= 2

  let i = 0
  let afterHeading = false
  let afterTable = false
  let section = ""
  /** Lines before this index were judged not to be a table and are prose. */
  let proseUntil = 0
  while (i < lines.length) {
    const line = lines[i]!
    if (!line.trim()) {
      if (out.length > 0 && out[out.length - 1]!.kind !== "blank") {
        out.push({ kind: "blank", text: "", width: 0 })
      }
      i++
      continue
    }

    if (i >= proseUntil && isColumnLine(line)) {
      let end = i
      while (end < lines.length && isColumnLine(lines[end]!)) end++
      const run = lines.slice(i, end)
      if (isTableRun(run, afterHeading)) {
        out.push(...formatTableRun(run, entry.level, theme, room, { boldKeys: /^keys\b/i.test(section) }))
        i = end
        afterHeading = false
        afterTable = true
        continue
      }
      // A run is judged whole, and once more without its first line (prose such as
      // `Error:  could not open x` right before a table); failing both, it is all prose. Not
      // retrying each shorter tail keeps long unaligned output linear.
      proseUntil = end > i + 2 && isTableRun(run.slice(1), false) ? i + 1 : end
    }

    // In output of several sections, a paragraph led by "Skills: …" is a section like "Keys:".
    const inline = hasSections && (i === 0 || !lines[i - 1]!.trim()) ? INLINE_HEADING.exec(line) : null
    if (inline) {
      section = inline[1]!
      for (const wrapped of wrapText(section, room)) {
        out.push({ kind: "text", text: heading(wrapped), width: visibleWidth(wrapped) })
      }
      lines[i] = inline[2]!
      afterHeading = true
      afterTable = false
      continue
    }

    if (entry.level === "info" && isSectionHeading(line)) {
      // Section titles read like the key reference's: heading colour, bold, no colon.
      section = line.trim().slice(0, -1).trim()
      for (const wrapped of wrapText(section, room)) {
        out.push({ kind: "text", text: heading(wrapped), width: visibleWidth(wrapped) })
      }
      i++
      afterHeading = true
      afterTable = false
      continue
    }

    // Trailing note right after a table (e.g. "Models without known prices are not counted.")
    const isFootnote = entry.level === "info" && afterTable && i === lastNonEmpty
    if (isFootnote && out.length > 0 && out[out.length - 1]!.kind !== "blank") {
      out.push({ kind: "blank", text: "", width: 0 })
    }
    const style = isFootnote ? theme.muted : theme.text
    // Prose keeps its indent; its later rows hang under its first word.
    const indentW = Math.min(leadingSpaces(line), Math.floor(room / 2))
    const indent = " ".repeat(indentW)
    for (const wrapped of wrapText(line.trim(), Math.max(1, room - indentW))) {
      const text = indent + (levelStyle ? styleCommandTokens(wrapped, style, theme) : style(wrapped))
      out.push({ kind: "text", text, width: visibleWidth(text) })
    }
    i++
    afterHeading = false
    afterTable = false
  }
  if (!levelMark || !levelStyle) return out
  let marked = false
  return out.map((row) => {
    if (row.kind !== "text") return row
    const lead = marked
      ? " ".repeat(markW)
      : `${levelStyle(levelMark)}${" ".repeat(markW - visibleWidth(levelMark))}`
    marked = true
    return { ...row, text: lead + row.text, width: row.width + markW }
  })
}

function worstLevel(outputs: readonly CommandOutputEntry[]): CommandOutputLevel {
  if (outputs.some((o) => o.level === "error")) return "error"
  if (outputs.some((o) => o.level === "warning")) return "warning"
  return "info"
}

/**
 * The lines of a short result (at most two, of one level, not a table), or undefined when the
 * result needs a card.
 */
function unboxedLines(outputs: readonly CommandOutputEntry[]): string[] | undefined {
  const level = outputs[0]!.level
  if (outputs.some((o) => o.level !== level)) return undefined
  const lines = outputs.flatMap((o) =>
    normalizeText(o.text)
      .split("\n")
      .filter((l) => l.trim()),
  )
  if (lines.length === 0 || lines.length > MAX_UNBOXED_LINES) return undefined
  if (lines.length > 1 && lines.every(isColumnLine) && isTableRun(lines, false)) return undefined
  return lines.map((l) => l.trim())
}

/**
 * A short result as one quiet line: `/settings · Settings saved` with the command in accent and
 * the text muted. An error or warning puts its mark in the gutter and keeps its text in the
 * normal foreground (`✗ /foo · Unknown command`), red only on the mark and the command.
 */
function renderUnboxed(
  command: string,
  level: CommandOutputLevel,
  lines: readonly string[],
  theme: Theme,
  width: number,
): string[] {
  const dim = themeToken(theme, "dim") ?? theme.muted
  const levelStyle = level === "error" ? theme.error : level === "warning" ? theme.warning : undefined
  const mark = level === "error" ? glyphs.error : level === "warning" ? glyphs.warning : ""
  // The mark keeps a space after it even when it is two cells wide (the ⚠️ emoji).
  const gutterW = mark ? Math.max(MARKER_WIDTH, visibleWidth(mark) + 1) : MARKER_WIDTH
  const gutter = levelStyle ? `${levelStyle(mark)}${" ".repeat(gutterW - visibleWidth(mark))}` : CONTENT_INSET
  const room = Math.max(1, width - gutterW)
  const sepPlain = ` ${glyphs.separator} `
  const cmdLimit = Math.max(4, Math.floor(room / 2), Math.min(visibleWidth(command), room - 5))
  const cmdPlain = truncateToWidth(command, cmdLimit, viewEllipsis())
  const cmdStyle = maybeBold(theme, levelStyle ?? theme.accent)
  const prefixW = visibleWidth(cmdPlain) + visibleWidth(sepPlain)
  // Rows after the first hang under the text when the command is short, else a step in from it.
  const hang = prefixW <= Math.floor(room / 3) ? prefixW : MARKER_WIDTH
  const restRoom = Math.max(1, room - hang)
  const bodyStyle = (s: string) => (levelStyle ? styleCommandTokens(s, theme.text, theme) : theme.muted(s))
  const first = lines[0]!
  // A first line that would break beside a long command but fits a row of its own takes one.
  const ownRow = visibleWidth(first) > room - prefixW && visibleWidth(first) <= restRoom

  const rows: string[] = []
  const copy: CopyRow[] = []
  const pushRest = (text: string) => {
    for (const r of wrapText(text, restRoom)) {
      rows.push(`${" ".repeat(gutterW + hang)}${bodyStyle(r)}`)
      copy.push({ from: gutterW + hang })
    }
  }
  if (ownRow) {
    rows.push(`${gutter}${cmdStyle(cmdPlain)}`)
    copy.push({ from: 0, skip: true }) // The command alone: nothing of the result to copy.
    pushRest(first)
  } else {
    const head = wrapText(first, Math.max(1, room - prefixW))
    rows.push(`${gutter}${cmdStyle(cmdPlain)}${dim(sepPlain)}${bodyStyle(head[0] ?? "")}`)
    copy.push({ from: gutterW + prefixW })
    if (head.length > 1) pushRest(head.slice(1).join(" "))
  }
  for (const line of lines.slice(1)) pushRest(line)
  cardMeta.set(rows, { framed: false, frameWidth: width, headerEnd: 0, rows: [], copy })
  return rows
}

/**
 * Renders a slash command and its output(s). A short result (one or two lines) is one quiet
 * line, `/cmd · text`; anything longer or structured is a rounded hairline card spanning the
 * whole content width, with `/cmd · Title` embedded in the top border, structured columns,
 * dashed `total` rules, and muted footnotes.
 */
export function renderCommandCard(
  command: string,
  outputs: readonly CommandOutputEntry[],
  theme: Theme,
  width: number,
  customGlyphs?: Glyphs,
): string[] {
  if (outputs.length === 0) return commandEchoLines(theme, command, width)
  const cmdText = command.replace(/\s+/g, " ").trim()
  const short = unboxedLines(outputs)
  if (short) return renderUnboxed(cmdText, outputs[0]!.level, short, theme, width)
  if (width < MIN_CARD_WIDTH) {
    return [
      ...commandEchoLines(theme, cmdText, width),
      ...outputs.flatMap((o) => commandOutputLines(theme, o.level, normalizeText(o.text), width)),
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

  const promoted = extractPromotedTitle(outputs.map((o) => ({ ...o, text: normalizeText(o.text) })))
  // Every card spans the whole content width, so its right edge lines up with the composer's.
  const innerWidth = Math.max(1, width - 4) // "│ " + inner + " │"

  const bodyRows: CardRow[] = []
  const mixedLevels = new Set(promoted.outputs.map((o) => o.level)).size > 1
  for (let i = 0; i < promoted.outputs.length; i++) {
    if (i > 0 && bodyRows.length > 0 && bodyRows[bodyRows.length - 1]!.kind !== "blank") {
      bodyRows.push({ kind: "blank", text: "", width: 0 })
    }
    bodyRows.push(...formatEntryRows(promoted.outputs[i]!, theme, innerWidth, mixedLevels))
  }

  // Build top border header (`╭─ /cmd · Title ───╮`), fitting cleanly into width.
  const maxLabelW = Math.max(4, width - 6) // tl + hRule + " " + label + " " + hRule + tr
  const cmdPlain = `${cmdLead}${cmdText}`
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
    // No room for the title in the border: it leads the body instead of vanishing.
    if (titlePlain) {
      const titleStyle = maybeBold(theme, themeToken(theme, "heading") ?? theme.text)
      bodyRows.unshift(
        ...wrapText(titlePlain, innerWidth).map((t) => ({
          kind: "text" as const,
          text: titleStyle(t),
          width: visibleWidth(t),
        })),
      )
    }
  }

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
 * no output, becomes one quiet `/cmd · text` line for a short result, and a titled hairline
 * card (`╭─ /cost · … ─╮`) for a longer or structured one.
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
    return this.outputs.map((o) => normalizeText(o.text)).join("\n\n")
  }

  override copyRows(plain: readonly string[], lines: readonly string[] = this.lastLines): CopyRow[] {
    if (!this.outputs.length) return gutterRows(plain, MARKER_WIDTH)
    const meta = cardMeta.get(lines)
    if (meta?.copy) return plain.map((_, i) => meta.copy![i] ?? { from: MARKER_WIDTH })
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
    // An unboxed result is searched from the command on, so `/settings` itself can be found.
    if (meta?.copy) return gutterRows(plain, MARKER_WIDTH)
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
