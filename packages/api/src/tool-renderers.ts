import type { ToolRejection } from "./events.ts"
import { plural } from "./format.ts"
import type { DiffHunk } from "./tool-details.ts"
import type { ToolResult } from "./tools.ts"

/**
 * Experimental (D1): how frontends present a tool's calls. Presenters describe lines by what
 * they mean, never by color, so the TUI maps them to its theme and other frontends can reuse
 * them. The shape may still change before it is declared stable.
 */

/** What a line is, which decides how a frontend styles it. */
export type ToolLineKind =
  | "text"
  | "muted"
  | "accent"
  | "success"
  | "warning"
  | "error"
  /** Program output or file content, shown as is. */
  | "code"
  /** Unified diff lines; `text` is the line without its +, - or space. */
  | "diff-add"
  | "diff-remove"
  | "diff-context"
  /** A hunk header or a gap between hunks. */
  | "diff-hunk"

export interface ToolLine {
  kind: ToolLineKind
  /** Plain text: no escape sequences, no line breaks. */
  text: string
  /** A line number to show in a gutter, for diffs and file content. */
  lineNo?: number
  /** Wrap this line to the available columns rather than truncate it. */
  wrap?: boolean
  /** A themed status/empty-choice glyph before the text; continuation rows align with the text. */
  marker?: "success" | "unchecked"
  /** Muted explanation after the text, wrapping under it when it does not fit. */
  description?: string
}

/**
 * How much of a finished call the frontend shows: `collapsed` is the head and a one-line
 * result, `summary` adds a short body (failures and diffs), `full` everything there is.
 */
export type ToolDetailLevel = "collapsed" | "summary" | "full"

/** A finished tool call, as a presenter sees it. */
export interface ToolCallView<A = Record<string, unknown>, D = unknown> {
  args: A
  result: ToolResult & { details?: D }
  /** The result's text blocks joined with newlines, trimmed. */
  text: string
  /** Unknown for calls from a resumed session. */
  durationMs?: number
  rejected?: ToolRejection
}

export interface ToolBodyOptions {
  detail: ToolDetailLevel
  /** Columns available for each line. */
  width: number
  /**
   * At `summary` detail, how many of its last output lines a call that succeeded shows (a
   * shell command's, as the user set it); 0 shows none. Undefined: the presenter's own choice.
   */
  outputLines?: number
}

/** What a call that only looks around did, for frontends that show several such calls as one row. */
export interface ToolExploration {
  /** What it did, the same word for calls that do the same: "Read", "Search", "List". */
  verb: string
  /** What it did that to: a path, a pattern. */
  target: string
}

/**
 * Presents one tool's calls. Every method is optional; frontends fall back to a generic
 * presentation for what a presenter leaves out, and for calls a method throws on.
 */
export interface ToolPresenter<A = Record<string, unknown>, D = unknown> {
  /**
   * Preview the first attached image below a successful result at summary and full detail.
   * Hosts without image support ignore this flag; keep the path or description in the text.
   */
  previewImage?: boolean
  /** Plain-text head labels for finished and running calls; omitted labels keep the tool's name. */
  verbs?: { past: string; running: string }
  /** The call's head after its label: the arguments that matter, e.g. a path or a command. */
  summary?(args: A): string
  /**
   * One line about the outcome, e.g. "12 lines" or "exit 1 · 5 lines". Undefined falls back to
   * the first line of the result.
   */
  result?(call: ToolCallView<A, D>): string | undefined
  /**
   * How a call that did not fail came out, for the mark before its result: "interrupted" for
   * one that ended without doing its work (a question declined), "failed" for one where some
   * of the work failed (one of several sub-agents), "working" for one whose work goes on after
   * it returned (a background job still running): frontends badge it as working and keep
   * asking until the outcome changes. Undefined, or "done", keeps the success mark. A call
   * that failed always shows as failed.
   */
  outcome?(call: ToolCallView<A, D>): "done" | "working" | "interrupted" | "failed" | undefined
  /**
   * Lines under the result: a diff, the output of a failed command. Return all of them; the
   * frontend cuts them to fit `detail`.
   */
  body?(call: ToolCallView<A, D>, opts: ToolBodyOptions): ToolLine[]
  /**
   * Lines shown while the call runs, from its latest tool.execute.update (undefined before the
   * first). Frontends show at most three. Defaults to the last lines of the partial result.
   */
  running?(args: A, partial: ToolResult | undefined): ToolLine[]
  /**
   * For a tool that only looks around (reads a file, searches, lists files): what a call did.
   * Frontends may show successful calls of such tools in a row as one row, e.g.
   * "Read 2 files (a.ts, b.ts) · Searched 1 pattern (foo)  ▸"; failed calls keep their own lines.
   */
  explore?(args: A): ToolExploration | undefined
}

/**
 * Diff hunks as presenter lines, numbered with the new file's line numbers (the old one's for
 * removed lines), with a `diff-hunk` line between hunks.
 */
export function diffToolLines(hunks: readonly DiffHunk[]): ToolLine[] {
  const out: ToolLine[] = []
  let prevNewEnd: number | undefined
  for (const [i, h] of hunks.entries()) {
    if (i > 0) {
      const skipped = prevNewEnd !== undefined ? h.newStart - prevNewEnd : 0
      out.push({
        kind: "diff-hunk",
        text: skipped > 0 ? `⋯ ${plural(skipped, "unchanged line")}` : "⋯",
      })
    }
    let oldNo = h.oldStart
    let newNo = h.newStart
    for (const line of h.lines) {
      const text = line.slice(1)
      if (line.startsWith("+")) out.push({ kind: "diff-add", text, lineNo: newNo++ })
      else if (line.startsWith("-")) out.push({ kind: "diff-remove", text, lineNo: oldNo++ })
      else {
        out.push({ kind: "diff-context", text, lineNo: newNo++ })
        oldNo++
      }
    }
    prevNewEnd = newNo
  }
  return out
}

/** The text blocks of a tool result joined with newlines and trimmed; images as placeholders. */
export function toolResultText(result: ToolResult): string {
  return result.content
    .map((b) => (b.type === "text" ? b.text : `[image ${b.mimeType}]`))
    .join("\n")
    .trim()
}
