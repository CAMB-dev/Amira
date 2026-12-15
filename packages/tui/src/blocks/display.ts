import type { PrintOptions, ToolDetailLevel } from "@amira/api"
import { chromeGlyphs, renderMarkdown, type Theme, visibleWidth, wrapText } from "@amira/tui-kit"
import { glyphs } from "../glyphs.ts"
import { type NoticeLevel, noticeLines } from "../transcript.ts"
import { Block, type BlockEnv, type FoldHead } from "./base.ts"

/** A transcript block that has no corresponding model message. */
export class DisplayBlock extends Block {
  readonly kind = "notice" as const
  #open: boolean | undefined

  constructor(
    readonly level: NoticeLevel,
    readonly text: string,
    readonly options: PrintOptions = {},
  ) {
    super()
  }

  lines(env: BlockEnv): string[] {
    const head = noticeLines(env.theme, this.level, this.text, env.width)
    if (!this.options.details) return head
    const folded = this.isFolded(env)
    const chrome = chromeGlyphs(env.glyphs ?? { pointer: glyphs.pointer })
    const cue = `  ${env.theme.muted(folded ? chrome.disclosureClosed : chrome.disclosureOpen)}`
    const last = head.length - 1
    if (last >= 0 && visibleWidth(head[last]!) + visibleWidth(cue) <= env.width) head[last] += cue
    if (folded) return head
    const width = Math.max(1, env.width - 4)
    const rows = this.options.markdown
      ? renderMarkdown(this.options.details, width, env.theme, { hyperlinks: env.hyperlinks })
      : wrapText(this.options.details, width)
    return [...head, ...rows.map((row) => `    ${row}`)]
  }

  copyText(): string {
    return this.options.details ? `${this.text}\n${this.options.details}` : this.text
  }

  override foldable(): boolean {
    return Boolean(this.options.details)
  }

  override isFolded(env: BlockEnv): boolean {
    return !(this.#open ?? env.detail === "full")
  }

  override toggleFold(env: BlockEnv): void {
    this.#open = this.isFolded(env)
    this.touch()
  }

  override get refolded(): boolean {
    return this.#open !== undefined
  }

  override foldHead(env: BlockEnv, lines: readonly string[]): FoldHead | undefined {
    if (!this.options.details) return undefined
    // Its cue ends the last row of its head, the notice above its details.
    const head = noticeLines(env.theme, this.level, this.text, env.width).length
    return { row: Math.max(0, Math.min(lines.length, head) - 1), drawn: true }
  }
}

/** A text-only environment for rendering display output outside the live transcript. */
export function displayEnv(
  theme: Theme,
  width: number,
  detail: ToolDetailLevel,
  hyperlinks: boolean | "web" = false,
): BlockEnv {
  return {
    theme,
    width,
    detail,
    hyperlinks,
    now: Date.now(),
    spinner: "",
    presenters: undefined,
    nodes: new Map(),
  }
}
