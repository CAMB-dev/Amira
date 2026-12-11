import { type AskAnswer, type AskOutcome, type AskQuestion, plural } from "@amira/api"
import { type Glyphs, type Theme, themeToken, truncateToWidth, visibleWidth, wrapText } from "@amira/tui-kit"
import {
  type CardRow,
  cardInnerWidth,
  MIN_CARD_WIDTH,
  maybeBold,
  padCells,
  renderCardFrame,
} from "./blocks/card.ts"
import { clockText, formatDuration, stampRows } from "./format.ts"
import { glyphs, viewEllipsis } from "./glyphs.ts"
import { CONTENT_INSET } from "./grid.ts"

/** The tool whose answered questions show as a card. */
export const ASK_TOOL = "ask_user"

/** Between a question's short name and its text, and between answers on one row. */
const GAP = "  "
/** Answers sit this far in from the question's short name. */
const ANSWER_INDENT = "  "
/** Most rows one answer (a long free-text one) takes in the card; ctrl+o shows all of it. */
const MAX_ANSWER_ROWS = 4
/** A question's text keeps at least this much room beside the short names, else goes below. */
const MIN_QUESTION_ROOM = 12

interface AskDetails {
  questions: AskQuestion[]
  outcome: AskOutcome
}

/** The questions and how they were answered, as the ask_user tool keeps them; else undefined. */
function askDetails(details: unknown): AskDetails | undefined {
  if (!details || typeof details !== "object") return undefined
  const { questions, outcome } = details as Partial<AskDetails>
  if (!Array.isArray(questions) || !outcome || typeof outcome !== "object") return undefined
  if (!questions.every((q) => q && typeof q.question === "string")) return undefined
  if ("answers" in outcome && !Array.isArray(outcome.answers)) return undefined
  return { questions, outcome }
}

export interface AskCardOptions {
  durationMs?: number
  timestamp?: number
  turnDurationMs?: number
  glyphs?: Glyphs
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim()

/** `Asked · 2 answers · 11.9s`, as wide as `room` allows (later parts go first). */
function title(theme: Theme, parts: string[], room: number): { text: string; width: number } {
  const dim = themeToken(theme, "dim") ?? theme.muted
  const sep = ` ${glyphs.separator} `
  const verb = "Asked"
  for (let n = parts.length; n >= 0; n--) {
    const shown = parts.slice(0, n)
    const width = visibleWidth([verb, ...shown].join(sep))
    if (width <= room || n === 0) {
      const text = maybeBold(theme, theme.text)(verb) + shown.map((p) => dim(sep) + theme.muted(p)).join("")
      return width <= room
        ? { text, width }
        : { text: truncateToWidth(text, room, viewEllipsis()), width: Math.min(width, room) }
    }
  }
  return { text: "", width: 0 }
}

/** One answer as `✓ label` pieces: the mark in success colour, the label in the normal foreground. */
function answerRows(theme: Theme, label: string, room: number): string[] {
  const mark = glyphs.success
  const markW = visibleWidth(mark) + 1
  const textRoom = Math.max(1, room - markW)
  // Far more than the rows can show is cut before wrapping, so a huge free text stays cheap.
  const cap = textRoom * (MAX_ANSWER_ROWS + 1)
  const text = visibleWidth(label) > cap ? truncateToWidth(label, cap, "") : label
  let rows = wrapText(text, textRoom)
  if (rows.length > MAX_ANSWER_ROWS || text !== label) {
    rows = rows.slice(0, MAX_ANSWER_ROWS)
    const ellipsis = viewEllipsis()
    const last = rows.length - 1
    rows[last] =
      `${truncateToWidth(rows[last]!, Math.max(1, textRoom - visibleWidth(ellipsis)), "")}${ellipsis}`
  }
  return rows.map((r, i) =>
    i === 0 ? `${theme.success(mark)} ${theme.text(r)}` : `${" ".repeat(markW)}${theme.text(r)}`,
  )
}

/** A question's answers: on one row two cells apart while they fit, each wrapping on its own. */
function answersRows(theme: Theme, answer: AskAnswer | undefined, room: number): string[] {
  const labels = [
    ...(answer?.selected ?? []).map(oneLine),
    ...(answer?.other !== undefined ? [JSON.stringify(answer.other)] : []),
  ].filter((l) => l)
  if (!labels.length) return [theme.muted("no answer")]
  const out: string[] = []
  let row = ""
  for (const label of labels) {
    const pieces = answerRows(theme, label, room)
    const w = visibleWidth(pieces[0]!)
    if (pieces.length === 1 && row && visibleWidth(row) + GAP.length + w <= room) {
      row += GAP + pieces[0]!
      continue
    }
    if (row) out.push(row)
    if (pieces.length === 1) row = pieces[0]!
    else {
      out.push(...pieces)
      row = ""
    }
  }
  if (row) out.push(row)
  return out
}

/** The card's rows: per question its short name and text, then its answers. */
function bodyRows(theme: Theme, d: AskDetails, answers: readonly AskAnswer[], inner: number): CardRow[] {
  const fg2 = themeToken(theme, "fg2") ?? theme.text
  const keyStyle = maybeBold(theme, fg2)
  const headers = d.questions.map((q) => (typeof q.header === "string" ? oneLine(q.header) : ""))
  const keyW = Math.min(Math.floor(inner / 3), Math.max(0, ...headers.map(visibleWidth)))
  const beside = inner - keyW - GAP.length >= MIN_QUESTION_ROOM
  const rows: CardRow[] = []
  const push = (text: string) => rows.push({ kind: "text", text, width: visibleWidth(text) })
  const cut = (s: string, room: number) => truncateToWidth(s, Math.max(1, room), viewEllipsis())
  for (const [i, q] of d.questions.entries()) {
    const header = headers[i]!
    const question = oneLine(q.question)
    if (!header) push(theme.muted(cut(question, inner)))
    else if (beside) {
      push(
        `${padCells(keyStyle(header), keyW)}${GAP}${theme.muted(cut(question, inner - keyW - GAP.length))}`,
      )
    } else {
      push(keyStyle(cut(header, inner)))
      push(`${ANSWER_INDENT}${theme.muted(cut(question, inner - ANSWER_INDENT.length))}`)
    }
    for (const r of answersRows(theme, answers[i], inner - ANSWER_INDENT.length)) push(`${ANSWER_INDENT}${r}`)
  }
  return rows
}

/**
 * An answered ask_user call at summary detail: a rounded hairline card titled
 * `Asked · 2 answers · 11.9s`, a row per question (its short name, its text cut to the card)
 * and its answers as `✓ label`. A declined or unanswerable dialog is one muted line,
 * `Asked · declined`, since it has nothing to put in a card. Undefined when the call is not
 * such a call (no details kept, or too narrow for a card): it shows as other tool calls do.
 */
export function askCardLines(
  theme: Theme,
  details: unknown,
  width: number,
  opts: AskCardOptions = {},
): string[] | undefined {
  const d = askDetails(details)
  if (!d || width < MIN_CARD_WIDTH) return undefined
  const o = d.outcome
  const by = "by" in o && typeof o.by === "string" && o.by ? ` by ${o.by}` : ""
  const time =
    opts.durationMs !== undefined && opts.durationMs >= 1000 ? [formatDuration(opts.durationMs)] : []
  if (!("answers" in o)) {
    const said = "declined" in o ? `declined${by}` : `nobody could answer (${oneLine(String(o.unavailable))})`
    const sep = ` ${glyphs.separator} `
    const line = `${CONTENT_INSET}${theme.muted(["Asked", said, ...time].join(sep))}`
    return stampRows(
      [truncateToWidth(line, width, viewEllipsis())],
      theme,
      width,
      opts.timestamp,
      opts.turnDurationMs,
    )
  }
  const inner = cardInnerWidth(width)
  const parts = [`${plural(o.answers.length, "answer")}${by}`, ...time]
  const room = Math.max(4, width - 6)
  // The title comes first: the turn's clock shows only where the whole title still fits.
  const head = title(theme, parts, room)
  const titleW = visibleWidth(["Asked", ...parts].join(` ${glyphs.separator} `))
  const shownClock = clockText(width, opts.timestamp, opts.turnDurationMs)
  const clock = shownClock && titleW + visibleWidth(shownClock) + 3 <= room ? shownClock : undefined
  return renderCardFrame({
    header: head.text,
    headerWidth: head.width,
    rows: bodyRows(theme, d, o.answers, inner),
    borderStyle: theme.border,
    width,
    ...(opts.glyphs ? { glyphs: opts.glyphs } : {}),
    ...(clock ? { right: { text: theme.muted(clock), width: visibleWidth(clock) } } : {}),
  })
}
