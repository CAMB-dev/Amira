import {
  Box,
  bold,
  type Component,
  CURSOR_MARKER,
  chromeGlyphs,
  compose,
  type Editor,
  type RenderContext,
  type StyleFn,
  type Theme,
  themeToken,
  truncateToWidth,
  visibleWidth,
} from "@amira/tui-kit"
import { type StatusEntry, type StatusItemHit, statusBorderLayout, statusLineLayout } from "./status-bar.ts"

const focusedThemes = new WeakMap<Theme, Theme>()
const inputThemes = new WeakMap<Theme, Theme>()

/** Most rows of text the input box shows before it scrolls. */
export const MAX_INPUT_ROWS = 10

/**
 * Rows of text the input box shows on a terminal `rows` high: a third of it, up to
 * MAX_INPUT_ROWS, and at least one, so the box stays at the bottom and leaves room above.
 */
export function inputRows(rows: number): number {
  return Math.max(1, Math.min(MAX_INPUT_ROWS, Math.floor(rows / 3)))
}

/**
 * The editor in a rounded frame with the status in its bottom border (`╰──── main · auto ─╯`).
 * Longer text scrolls inside it; hidden rows above label the top edge and hidden rows below
 * stay at the right of the status, outlasting lower-priority items. Too small for a frame, the
 * status takes a row of its own below the bare editor.
 */
export class InputBox implements Component {
  /** Total composer rows, including its edges (or, unframed, its status row). */
  maxRows = Number.POSITIVE_INFINITY
  /**
   * Where the last frame drew each status item: `row` counts from the box's first row, `x`
   * from its left edge. Empty when no status was drawn.
   */
  statusHits: (StatusItemHit & { row: number })[] = []
  /** Distinguish the composer from an adjacent extension view using the accent role. */
  accentFocus = false
  /** Restyles cells of the bottom border by column while it is drawn (a passing shimmer). */
  borderHighlight: (width: number, ctx: RenderContext) => ((x: number) => StyleFn | undefined) | undefined =
    () => undefined
  private input: Component
  private box: Box
  private arrowUp = chromeGlyphs().arrowUp
  #borderHits: StatusItemHit[] = []
  /** This frame's borderHighlight, from the context the box was given (its own theme carries the shimmer). */
  #highlight: ((x: number) => StyleFn | undefined) | undefined

  constructor(
    private editor: Editor,
    private status: () => readonly StatusEntry[] = () => [],
    private suggestion: () => string | undefined = () => undefined,
    private placeholder: () => string | undefined = () => undefined,
  ) {
    this.input = {
      render: (width, ctx) => {
        let theme = ctx.theme
        if (ctx.color && editor.focused) {
          theme = inputThemes.get(ctx.theme) ?? { ...ctx.theme, accent: compose(bold, ctx.theme.accent) }
          inputThemes.set(ctx.theme, theme)
        }
        const rows = editor.render(width, { ...ctx, theme })
        const suggestion = editor.focused && editor.isEmpty ? this.suggestion() : undefined
        const dynamicPlaceholder = !suggestion && editor.isEmpty ? this.placeholder() : undefined
        if (suggestion || dynamicPlaceholder) {
          // Preserve the editor's prompt and cursor, replacing only its empty-input placeholder.
          const row = rows[0]!
          const marker = row.indexOf(CURSOR_MARKER)
          const prefix =
            marker >= 0 ? row.slice(0, marker + CURSOR_MARKER.length) : truncateToWidth(row, 2, "")
          const room = Math.max(0, width - visibleWidth(prefix))
          if (suggestion) {
            const tabHint = "  tab"
            const textRoom = room > tabHint.length + 8 ? room - tabHint.length : room
            const clipped = truncateToWidth(suggestion, textRoom, chromeGlyphs(ctx.glyphs).more)
            const suffix = room > tabHint.length + 8 ? ctx.theme.dim(tabHint) : ""
            rows[0] = prefix + ctx.theme.muted(clipped) + suffix
          } else if (dynamicPlaceholder) {
            const clipped = truncateToWidth(dynamicPlaceholder, room, chromeGlyphs(ctx.glyphs).more)
            rows[0] = prefix + ctx.theme.muted(clipped)
          }
        }
        return rows
      },
    }
    this.box = new Box(this.input, {
      labels: () => {
        const { above } = this.editor.hidden
        return above > 0 ? { top: `${this.arrowUp} ${above} ${above === 1 ? "row" : "rows"}` } : {}
      },
      bottom: (width, ctx) => {
        const { line, hits } = statusBorderLayout(this.#statusItems(ctx), width, ctx, this.#highlight)
        this.#borderHits = hits
        return line
      },
    })
  }

  /** Whether the composer has room for its frame and side padding. */
  framed(width: number): boolean {
    return width >= 8 && this.maxRows >= 4
  }

  /** The status items, with the count of hidden rows below the caret last and kept longest. */
  #statusItems(ctx: RenderContext): StatusEntry[] {
    const { below } = this.editor.hidden
    const more: StatusEntry[] = below
      ? [
          {
            id: "input.below",
            align: "right",
            tone: "muted",
            priority: Number.POSITIVE_INFINITY,
            text: `${chromeGlyphs(ctx.glyphs).arrowDown} ${below} ${below === 1 ? "row" : "rows"}`,
          },
        ]
      : []
    return [...this.status(), ...more]
  }

  render(width: number, ctx: RenderContext): string[] {
    this.arrowUp = chromeGlyphs(ctx.glyphs).arrowUp
    this.statusHits = []
    const framed = this.framed(width)
    // Framed, the status rides in the bottom edge; bare, it needs a row of its own.
    const chrome = width < 8 ? 0 : framed ? 2 : this.maxRows >= 2 ? 1 : 0
    this.editor.maxRows = Math.min(inputRows(ctx.rows), Math.max(1, this.maxRows - chrome))
    const border = themeToken(ctx.theme, "borderFocused") ?? ctx.theme.accent
    let theme: Theme
    if (this.editor.focused) {
      if (this.accentFocus) theme = { ...ctx.theme, border: ctx.theme.accent }
      else {
        theme = focusedThemes.get(ctx.theme) ?? { ...ctx.theme, border }
        focusedThemes.set(ctx.theme, theme)
      }
    } else theme = ctx.theme
    if (framed) {
      this.#borderHits = []
      this.#highlight = this.borderHighlight(width, ctx)
      const rows = this.box.render(width, { ...ctx, theme })
      this.statusHits = this.#borderHits.map((hit) => ({ ...hit, row: rows.length - 1 }))
      return rows
    }
    const rows = this.input.render(width, { ...ctx, theme })
    if (width < 8 || this.maxRows < 2) return rows
    const status = statusLineLayout(this.#statusItems(ctx), width, ctx)
    this.statusHits = status.hits.map((hit) => ({ ...hit, row: rows.length }))
    return [...rows, ...status.lines]
  }
}
