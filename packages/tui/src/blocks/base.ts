import type { ToolDetailLevel, UserMessage } from "@amira/api"
import {
  chromeGlyphs,
  type Glyphs,
  type ImageStore,
  type ScreenImage,
  stripAnsi,
  type Theme,
  truncateToWidth,
  visibleWidth,
  wrapText,
} from "@amira/tui-kit"
import { messageTimestamp, timestampIn, userBandPaddingIn, userLines, userText } from "../format.ts"
import { glyphs, viewEllipsis } from "../glyphs.ts"
import { contentRoom, MARKER_WIDTH } from "../grid.ts"
import type { ReplyRenderers } from "../markdown-nodes.ts"
import {
  imageLabel,
  type SentImage,
  sentHides,
  imageBytes as sentImageBytes,
  sentPieces,
} from "../sent-pastes.ts"
import type { SpawnGroups, SubagentNode } from "../subagents.ts"
import { type CopyRow, chromeRows, gutterRows, sliceCells } from "../text-selection.ts"
import type { PresenterSource } from "../tool-view.ts"
import { type BlockKind, type NoticeLevel, noticeDetailLines, noticeLines } from "../transcript.ts"

/** What blocks need to draw themselves, the same for every block of a frame. */
export interface BlockEnv {
  theme: Theme
  glyphs?: Glyphs
  width: number
  now: number
  /** The glyph running tools show. */
  spinner: string
  /** How much of finished tool calls is shown, unless a block was folded or unfolded. */
  detail: ToolDetailLevel
  /** Bound key that switches summary detail to full, expanding retained thinking. */
  reasoningExpandKey?: string
  presenters: PresenterSource | undefined
  hyperlinks: boolean | "web"
  /** Every sub-agent seen, by id; tool calls draw theirs from here. */
  nodes: Map<string, SubagentNode>
  /** Spawn groups by id; a compact one's members show as one line. */
  groups?: SpawnGroups
  /** Where replies get their images, when the terminal draws them; without it, alt text. */
  images?: BlockImages
  /** Nodes of replies extensions render (D88); without it, replies are Markdown as it renders. */
  renders?: BlockRenders
  /** Output lines a successful shell command shows at `summary` detail (tui.shellOutputLines). */
  outputLines?: number
  /** A foreground ask dialog already presents the running ask_user call. */
  askDialogVisible?: boolean
  /** Rows available to a running call from the shared transient-output budget. */
  liveOutputLines?: number
}

/** What replies need to show their images (D83): the same object for every frame. */
export interface BlockImages {
  store: ImageStore
  /** Something a block shows changed by itself (an image came in): a frame is wanted. */
  changed: () => void
}

/** What replies need for the nodes extensions render (D88): the same object for every frame. */
export interface BlockRenders {
  renders: ReplyRenderers
  /** A rendering came in: a frame is wanted. */
  changed: () => void
}

/** An image in a block's lines: from `line`, its rows blank, drawn at `col` over them. */
export interface ImageRow {
  line: number
  col: number
  image: ScreenImage
  /** What shows in its place when it cannot be drawn: its alt text, as a row. */
  alt: string
  /** Text retained for copying an extension-rendered image. */
  fallback?: string[]
  /** Invalidate its layout if encoding fails and the fallback needs a different row count. */
  changed?: () => void
}

/** Accessible text for an image that is loading, broken, or cannot be drawn at this crop. */
export function setImageFallback(
  rows: Map<number, string>,
  at: number,
  image: Pick<ImageRow, "col" | "alt" | "fallback">,
  height: number,
  width: number,
  note = "",
): void {
  if (!image.fallback) {
    rows.set(at, `${" ".repeat(image.col)}${image.alt}${note}`)
    return
  }
  const text = image.fallback
  for (let i = 0; i < Math.min(height, text.length); i++)
    rows.set(
      at + i,
      " ".repeat(image.col) +
        truncateToWidth(text[i]! + (i ? "" : note), Math.max(1, width - image.col), viewEllipsis()),
    )
}

/** The images in lines a block returned, by those lines. */
const lineImages = new WeakMap<readonly string[], ImageRow[]>()

/** The images in lines a block returned, if any. */
export function imagesIn(lines: readonly string[]): ImageRow[] | undefined {
  return lineImages.get(lines)
}

/**
 * Rows that stand for rows of an image while a reply is laid out (content cannot make one: the
 * nonce is not known, and escape sequences are taken out of replies); blank once laid out.
 */
const NONCE = Math.random().toString(36).slice(2, 10)
export const MARK = new RegExp(`^( *)\\x1b_amira:img:${NONCE}:(\\d+):(\\d+)\\x07$`)
export const mark = (id: number, row: number) => `\x1b_amira:img:${NONCE}:${id}:${row}\x07`

export function setImagesIn(lines: readonly string[], images: ImageRow[]): void {
  lineImages.set(lines, images)
}

let nextId = 1

/** A block's head row that folds it (see `Block.foldHead`). */
export interface FoldHead {
  row: number
  /** The block shows whether it is folded itself (e.g. a trailing ▸); no marker is added. */
  drawn?: boolean
}

/**
 * A block of the full-screen transcript: a user message, a reply, a tool call, a notice, and
 * so on. It keeps what it shows rather than lines, so it can be drawn again at any width and
 * change in place (a call finishing, its sub-agents moving on). The transcript caches its
 * lines by width and `version`, and draws blocks that are `live` afresh on every frame.
 */
export abstract class Block {
  readonly id = nextId++
  abstract readonly kind: BlockKind
  /** Bumped whenever what the block shows changes, so its cached lines are drawn again. */
  version = 0
  /** Visible revision for this rendering; hidden content need not invalidate collapsed rows. */
  cacheVersion(_env: BlockEnv): number | string {
    return this.version
  }
  /** Its position in the transcript, kept by the transcript. */
  index = -1

  /** Whether its lines change by themselves (a spinner, an elapsed time): drawn every frame. */
  get live(): boolean {
    return false
  }

  abstract lines(env: BlockEnv): string[]

  /** The text "copy selected block" puts on the clipboard. */
  abstract copyText(env?: BlockEnv): string

  /**
   * How each of its lines copies when text is selected with the mouse: `lines` as `lines`
   * returned them, `plain` the same without styles. By default the symbols in front of rows
   * (bullets, trees, result marks) are chrome.
   */
  copyRows(plain: readonly string[], _lines: readonly string[]): CopyRow[] {
    return chromeRows(plain)
  }

  /** Search removes only renderer-owned chrome, never glyph-shaped content. */
  searchRows(_plain: readonly string[], _lines: readonly string[]): CopyRow[] {
    return []
  }

  /** Whether folding it shows less; folding does nothing to other blocks. */
  foldable(_env: BlockEnv): boolean {
    return false
  }

  /** Folds or unfolds it; only called when `foldable`. */
  toggleFold(_env: BlockEnv): void {}

  /** Whether folding it now would unfold it: it shows less than it can. */
  isFolded(_env: BlockEnv): boolean {
    return false
  }

  /**
   * The row of `lines` (its lines as drawn) that a click folds or unfolds, when folding shows
   * or hides something; the transcript draws ▸/▾ in a slot after its marker column unless the
   * block draws its own disclosure (`drawn`).
   */
  foldHead(_env: BlockEnv, _lines: readonly string[]): FoldHead | undefined {
    return undefined
  }

  /** What a block selection calls it: "reply", "tool call", ... */
  get label(): string {
    return BLOCK_LABELS[this.kind]
  }

  /** The sub-agents it shows, with theirs, depth first: what the sub-agent viewer opens on. */
  subagents(_env: BlockEnv): SubagentNode[] {
    return []
  }

  /** Whether its default fold state was changed by hand. */
  get refolded(): boolean {
    return false
  }

  /** Its default-detail lines for the conversation printed on exit. */
  printLines(env: BlockEnv): string[] {
    return this.lines(env)
  }

  touch(): void {
    this.version++
  }
}

/** What a block selection calls blocks, by kind. */
const BLOCK_LABELS: Record<BlockKind, string> = {
  banner: "banner",
  user: "message",
  assistant: "reply",
  tool: "tool call",
  notice: "notice",
  command: "command",
  "command-output": "command output",
  dialog: "answer",
  history: "session",
  summary: "summary",
  reasoning: "thinking",
}

/** A block drawn by a function of the width: the banner, notices, echoes, separators. */
export class LinesBlock extends Block {
  protected lastLines: readonly string[] = []

  constructor(
    readonly kind: BlockKind,
    private draw: (width: number, theme: Theme) => string[],
    private copy?: string,
    readonly timestamp?: number,
    /** A real user prompt, not an origin notice or slash-command echo. */
    readonly prompt?: string,
  ) {
    super()
  }

  lines(env: BlockEnv): string[] {
    const lines = this.draw(env.width, env.theme)
    this.lastLines = lines
    return lines
  }

  copyText(): string {
    return this.copy ?? ""
  }

  /** The first text row of the real band; its painted padding is not a second prompt. */
  get promptRow(): number {
    return userBandPaddingIn(this.lastLines)
  }

  override copyRows(plain: readonly string[], lines: readonly string[] = this.lastLines): CopyRow[] {
    if (this.kind === "banner") return plain.map((row) => ({ from: row.startsWith("  ") ? MARKER_WIDTH : 0 }))
    if (this.kind !== "user" && this.kind !== "command") return chromeRows(plain)
    // A message or a command echo sits behind "› ", its rows lined up after it.
    const gutter = MARKER_WIDTH
    const rows: CopyRow[] = gutterRows(plain, gutter)
    const padding = userBandPaddingIn(lines)
    for (let i = 0; i < padding; i++) {
      rows[i] = { from: 0, skip: true }
      rows[rows.length - 1 - i] = { from: 0, skip: true }
    }
    const stamp = timestampIn(lines)
    if (stamp && plain[stamp.line] !== undefined)
      rows[stamp.line] = {
        from: gutter,
        to: stamp.to,
        exact: sliceCells(plain[stamp.line]!, gutter, stamp.to),
      }
    return rows
  }
}

/**
 * A notice with details that stay folded (e.g. the provider's raw answer to a failed request):
 * they show once unfolded, or at the full tool output level.
 */
export class DetailNoticeBlock extends Block {
  readonly kind = "notice" as const
  #open: boolean | undefined

  constructor(
    readonly level: NoticeLevel,
    readonly text: string,
    readonly detail: string,
  ) {
    super()
  }

  #shown(env: BlockEnv): boolean {
    return this.#open ?? env.detail === "full"
  }

  lines(env: BlockEnv): string[] {
    const head = noticeLines(env.theme, this.level, this.text, env.width)
    const shown = this.#shown(env)
    const chrome = chromeGlyphs(env.glyphs ?? { pointer: glyphs.pointer })
    const cue = `  ${env.theme.muted(shown ? chrome.disclosureOpen : chrome.disclosureClosed)}`
    const last = head.length - 1
    if (last >= 0 && visibleWidth(head[last]!) + visibleWidth(cue) <= env.width) head[last] += cue
    return shown ? [...head, ...noticeDetailLines(env.theme, this.level, this.detail, env.width)] : head
  }

  copyText(): string {
    return `${this.text}\n${this.detail}`
  }

  override foldable(): boolean {
    return true
  }

  override isFolded(env: BlockEnv): boolean {
    return !this.#shown(env)
  }

  override toggleFold(env: BlockEnv): void {
    this.#open = !this.#shown(env)
    this.touch()
  }

  override get refolded(): boolean {
    return this.#open !== undefined
  }

  override foldHead(env: BlockEnv, lines: readonly string[]): FoldHead {
    // Its cue ends the last row of its head, the notice above its details.
    const head = noticeLines(env.theme, this.level, this.text, env.width).length
    return { row: Math.max(0, Math.min(lines.length, head) - 1), drawn: true }
  }
}

/** A line drawn as it is, wrapped when the screen is narrower. */
export function fixedLine(kind: BlockKind, line: string): LinesBlock {
  return new LinesBlock(kind, (width) => wrapText(line, Math.max(1, width)), stripAnsi(line))
}

export function userBlock(message: UserMessage, at = messageTimestamp(message), sticky = true): LinesBlock {
  return new UserBlock(message, at, sticky)
}

/**
 * A message the user sent. Its folded pastes show their first lines and its images their
 * labels; unfolded (or at the full tool output level), the pastes show whole and the images
 * are drawn where the terminal can.
 */
export class UserBlock extends LinesBlock {
  /** Set by folding it: whether its pastes and images show whole, whatever the level. */
  expanded: boolean | undefined

  constructor(
    readonly message: UserMessage,
    at = messageTimestamp(message),
    sticky = true,
  ) {
    const text = message.display?.text.trim() || userText(message)
    super(
      "user",
      (width, theme) => userLines(theme, message, width, at),
      text,
      at,
      message.display?.origin || !sticky ? undefined : text,
    )
  }

  #shows(env: BlockEnv): boolean {
    return this.expanded ?? env.detail === "full"
  }

  override lines(env: BlockEnv): string[] {
    if (!sentPieces(this.message)) return super.lines(env)
    const expanded = this.#shows(env)
    const images = env.images
    const drawn = new Map<number, ScreenImage>()
    const found: ImageRow[] = []
    const lines = userLines(env.theme, this.message, env.width, this.timestamp, Number.POSITIVE_INFINITY, {
      expanded,
      ...(this.expanded === undefined && env.reasoningExpandKey ? { expandKey: env.reasoningExpandKey } : {}),
      ...(images
        ? {
            image: (image, index, cols) => {
              const source = images.store.screen({ data: sentImageBytes(image), mimeType: image.mimeType })
              if (source.state === "loading")
                source.onSettled(() => {
                  this.touch()
                  images.changed()
                })
              const screen = source.image(Math.max(1, cols), images.store.maxRows())
              if (!screen || screen.broken) return undefined
              drawn.set(index, screen)
              return screen.rows
            },
            placed: (at) => {
              for (const im of at) {
                const image = drawn.get(im.index)
                if (image)
                  found.push({ line: im.line, col: im.col, image, alt: imageLabel(this.imageAt(im.index)) })
              }
            },
          }
        : {}),
    })
    this.lastLines = lines
    if (found.length) setImagesIn(lines, found)
    return lines
  }

  private imageAt(index: number) {
    return this.message.content.filter((b) => b.type === "image")[index] as SentImage
  }

  override cacheVersion(env: BlockEnv): number | string {
    return `${this.version}/${this.#shows(env)}`
  }

  override foldable(): boolean {
    const pieces = sentPieces(this.message)
    return !!pieces?.some((p) => !("text" in p))
  }

  override toggleFold(env: BlockEnv): void {
    const next = !this.#shows(env)
    this.expanded = next === (env.detail === "full") ? undefined : next
    this.touch()
  }

  override isFolded(env: BlockEnv): boolean {
    return !this.#shows(env)
  }

  override foldHead(env: BlockEnv, lines: readonly string[]): FoldHead | undefined {
    // The first row of its text, under the band's padding; only when unfolding shows more.
    return this.#hides(env) ? { row: userBandPaddingIn(lines) } : undefined
  }

  /** Whether its previews leave something out, by version, width and whether images draw. */
  #hidden: { key: string; value: boolean } | undefined

  #hides(env: BlockEnv): boolean {
    const key = `${this.version}/${env.width}/${env.images ? 1 : 0}`
    if (this.#hidden?.key !== key)
      this.#hidden = { key, value: sentHides(this.message, contentRoom(env.width), !!env.images) }
    return this.#hidden.value
  }

  override get refolded(): boolean {
    return this.expanded !== undefined
  }

  override printLines(env: BlockEnv): string[] {
    // Printed on exit: previews, as text.
    const { images: _, ...text } = env
    const expanded = this.expanded
    this.expanded = false
    try {
      return this.lines({ ...text, reasoningExpandKey: undefined })
    } finally {
      this.expanded = expanded
    }
  }
}
