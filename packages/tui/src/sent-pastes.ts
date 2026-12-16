// What a sent message's folded pastes and images were: found again from its display text (the
// placeholders the editor showed) and its content (what the model got), so a resumed session
// shows them as the live one did.
import { plural, type UserMessage } from "@amira/api"
import { type StyleFn, stripAnsi, truncateToWidth, visibleWidth, wrapText } from "@amira/tui-kit"
import { expandTabs } from "./diff-view.ts"
import { asciiGlyphs, chromeText } from "./glyphs.ts"

export type SentImage = Extract<UserMessage["content"][number], { type: "image" }>

/** A piece of a sent message as the transcript shows it. */
export type SentPiece = { text: string } | { paste: string } | { image: SentImage }

/** "[pasted 2000 lines #1]", "[pasted 1500 chars #1]", "[image 1: shot.png 240 KB]". */
const PLACEHOLDER = /\[pasted (\d+) (lines|chars) #\d+\]|\[image \d+: [^\]\n]* \d+ K?B\]/g

/** Stands for an image in the content's text, which the editor cannot produce. */
const IMAGE = "\u{10FFFF}"

/** Backtracking steps an alignment may take before it is given up on. */
const STEPS = 20_000

const cache = new WeakMap<UserMessage, SentPiece[] | null>()

/**
 * The message as text, pastes and images, in order; undefined when it has none of these to
 * show (no placeholders, or a display that cannot be matched against the content).
 */
export function sentPieces(message: UserMessage): SentPiece[] | undefined {
  let hit = cache.get(message)
  if (hit === undefined) {
    hit = findPieces(message) ?? null
    cache.set(message, hit)
  }
  return hit ?? undefined
}

function findPieces(message: UserMessage): SentPiece[] | undefined {
  if (message.display?.origin) return undefined
  const images = message.content.filter((b): b is SentImage => b.type === "image")
  const display = message.display?.text.trim()
  if (!display) {
    // No display: the content as it is, images where they were.
    if (!images.length) return undefined
    const pieces: SentPiece[] = []
    for (const b of message.content) {
      if (pieces.length) pieces.push({ text: "\n\n" })
      pieces.push(b.type === "text" ? { text: b.text } : { image: b })
    }
    return pieces
  }
  const tokens = tokenize(display)
  if (!tokens.some((t) => typeof t !== "string")) return undefined
  const stream = message.content
    .map((b) => (b.type === "text" ? b.text.replace(/\r\n?/g, "\n") : IMAGE))
    .join("")
  const out = align(tokens, stream)
  if (!out) return undefined
  let image = 0
  return out.map((p) => ("image" in p ? { image: images[image++]! } : p))
}

type Token = string | { image: true } | { paste: number; unit: "lines" | "chars" }

function tokenize(display: string): Token[] {
  const tokens: Token[] = []
  let last = 0
  for (const m of display.matchAll(PLACEHOLDER)) {
    tokens.push(display.slice(last, m.index))
    tokens.push(m[1] ? { paste: Number(m[1]), unit: m[2] as "lines" | "chars" } : { image: true })
    last = m.index + m[0].length
  }
  tokens.push(display.slice(last))
  return tokens
}

type Aligned = { text: string } | { paste: string } | { image: true }

/** The pieces of `stream` the tokens stand for, or undefined when they do not match it. */
function align(tokens: Token[], stream: string): Aligned[] | undefined {
  let steps = 0
  const out: Aligned[] = []
  const lead = stream.length - stream.trimStart().length
  const last = tokens.length - 1
  const go = (ti: number, pos: number): boolean => {
    if (++steps > STEPS) return false
    if (ti === tokens.length) return true
    const t = tokens[ti]!
    if (typeof t === "string") {
      // The display was trimmed; the text may not have been.
      for (const at of ti === 0 && lead ? [0, lead] : [pos]) {
        const end = ti === last ? stream.length : at + t.length
        if (ti === last ? stream.slice(at).trimEnd() !== t : !stream.startsWith(t, at)) continue
        out.push({ text: ti === last ? stream.slice(at).trimEnd() : t })
        if (go(ti + 1, end)) return true
        out.pop()
      }
      return false
    }
    if ("image" in t) {
      if (!stream.startsWith(IMAGE, pos)) return false
      out.push({ image: true })
      if (go(ti + 1, pos + IMAGE.length)) return true
      out.pop()
      return false
    }
    // A paste at either end of a trimmed message may have lost blank lines or spaces there.
    const edge = (ti === 1 && tokens[0] === "") || (ti === last - 1 && tokens[last] === "")
    const slack = !edge ? 0 : t.unit === "lines" ? Math.min(2, t.paste - 1) : Math.min(64, t.paste - 1)
    const next = tokens[ti + 1]
    for (let n = t.paste; n >= t.paste - slack; n--)
      for (const end of pasteEnds(stream, pos, n, t.unit)) {
        if (typeof next === "string" && next && ti + 1 < last && !stream.startsWith(next, end)) continue
        const text = stream.slice(pos, end)
        if (text.includes(IMAGE)) continue
        out.push({ paste: text })
        if (go(ti + 1, end)) return true
        out.pop()
        if (steps > STEPS) return false
      }
    return false
  }
  return go(0, 0) ? out.filter((p) => !("text" in p) || p.text !== "") : undefined
}

/** Where a paste of `n` lines (or chars) from `pos` may end. */
function* pasteEnds(stream: string, pos: number, n: number, unit: "lines" | "chars"): Generator<number> {
  if (unit === "chars") {
    if (pos + n <= stream.length) yield pos + n
    return
  }
  // n lines: n - 1 breaks and more after the last, or n breaks with the last at the end.
  let at = pos
  for (let k = 0; k < n - 1; k++) {
    const i = stream.indexOf("\n", at)
    if (i < 0) return
    at = i + 1
  }
  const nth = stream.indexOf("\n", at)
  // Longest first: two pastes in a row split as late as the counts allow.
  if (nth >= 0) yield nth + 1
  for (let e = nth < 0 ? stream.length : nth; e > at; e--) yield e
}

/** Lines of `text`; a trailing line break does not start another (as the editor counts them). */
export function pasteLines(text: string): string[] {
  const lines = text.split("\n")
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop()
  return lines
}

/** A pasted line as the terminal can show it: escape sequences and controls out, tabs to stops. */
export function shownLine(line: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: controls are what is removed
  return expandTabs(stripAnsi(line).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ""))
}

/** The image's bytes. */
export function imageBytes(image: SentImage): Uint8Array {
  return Uint8Array.from(Buffer.from(image.data, "base64"))
}

/** "240 KB", as the editor's placeholder says it. */
export function imageSize(image: SentImage): string {
  const data = image.data
  const bytes = Math.floor((data.length * 3) / 4) - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0)
  return bytes < 1024 ? `${bytes} B` : `${Math.ceil(bytes / 1024)} KB`
}

const dimensions = new WeakMap<SentImage, { width: number; height: number } | null>()

/** The image's size in pixels, read from its header (PNG, GIF, JPEG, WebP); undefined otherwise. */
export function imageDimensions(image: SentImage): { width: number; height: number } | undefined {
  let hit = dimensions.get(image)
  if (hit === undefined) {
    hit = readDimensions(Buffer.from(image.data.slice(0, 1 << 18), "base64")) ?? null
    dimensions.set(image, hit)
  }
  return hit ?? undefined
}

function readDimensions(b: Buffer): { width: number; height: number } | undefined {
  const ok = (width: number, height: number) => (width > 0 && height > 0 ? { width, height } : undefined)
  if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47 && b.toString("ascii", 12, 16) === "IHDR")
    return ok(b.readUInt32BE(16), b.readUInt32BE(20))
  if (b.length >= 10 && b.toString("ascii", 0, 3) === "GIF") return ok(b.readUInt16LE(6), b.readUInt16LE(8))
  if (b.length >= 30 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") {
    const kind = b.toString("ascii", 12, 16)
    if (kind === "VP8X") return ok(b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1)
    if (kind === "VP8 ") return ok(b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff)
    if (kind === "VP8L") {
      const bits = b.readUInt32LE(21)
      return ok((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1)
    }
    return undefined
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) return undefined
      const marker = b[i + 1]!
      if (marker === 0xff) {
        i++
        continue
      }
      const length = b.readUInt16BE(i + 2)
      // Start of frame (not DHT, JPG or DAC): height then width.
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc)
        return ok(b.readUInt16BE(i + 7), b.readUInt16BE(i + 5))
      i += 2 + length
    }
  }
  return undefined
}

/** Lines a folded paste shows before it is expanded. */
export const PREVIEW_LINES = 4
/** Rows each previewed line may wrap to. */
const PREVIEW_ROWS = 2
/** Cells a previewed line keeps where the width is not known (the printed history). */
const PREVIEW_CELLS = 160

/** How a sent message's pastes and images show. */
export interface SentShow {
  /** Whether they show whole: pastes as all their text, images drawn. */
  expanded?: boolean
  /** The key that expands them, said under each preview. */
  expandKey?: string
  /**
   * Where expanded images can be drawn: the rows this one takes at most `cols` wide (kept blank
   * for it), or undefined while it cannot be (its label shows). Without it, the terminal draws
   * no images.
   */
  image?: (image: SentImage, index: number, cols: number) => number | undefined
  /** Where the images went in the lines returned, by `index`. */
  placed?: (images: { index: number; line: number; col: number; rows: number }[]) => void
}

/** "[image shot.png 1280×720 · 240 KB]". */
export function imageLabel(image: SentImage): string {
  const name = (image.name ?? `image.${image.mimeType.split("/")[1] ?? "png"}`).replace(/[\p{Cc}\]]/gu, " ")
  const size = imageDimensions(image)
  const times = asciiGlyphs() ? "x" : "×"
  return chromeText(
    `[image ${name}${size ? ` ${size.width}${times}${size.height}` : ""} · ${imageSize(image)}]`,
  )
}

/** A paste's lines as previewed `cells` wide, and what the preview leaves out ("12 more lines"). */
function preview(lines: string[], cells: number): { shown: string[]; more: string | undefined } {
  const shown = lines
    .slice(0, PREVIEW_LINES)
    .map((l) => (visibleWidth(l) > cells ? truncateToWidth(l, cells) : l))
  const hiddenLines = lines.length - shown.length
  const hiddenChars = lines.reduce((n, l) => n + l.length, 0) - shown.reduce((n, l) => n + l.length, 0)
  const more = hiddenLines
    ? plural(hiddenLines, "more line")
    : hiddenChars > 0
      ? plural(hiddenChars, "more char")
      : undefined
  return { shown, more }
}

/**
 * Whether expanding a sent message shows more than its previews, `room` cells wide: a paste
 * its preview cuts, or an image the terminal can draw (`images`); elsewhere an image only says
 * it can't be shown, which is not more.
 */
export function sentHides(message: UserMessage, room: number, images: boolean): boolean {
  return !!sentPieces(message)?.some((p) =>
    "paste" in p
      ? preview(pasteLines(p.paste).map(shownLine), room * PREVIEW_ROWS).more !== undefined
      : "image" in p && images,
  )
}

/**
 * The rows a sent message's text takes under its prompt, `room` cells wide (`firstRoom` on its
 * first row), its pastes previewed or whole and its images labelled or drawn; undefined when
 * it has none (its display text shows as it is).
 */
export function sentRows(
  message: UserMessage,
  styles: { muted: StyleFn; accent: StyleFn },
  room: number,
  firstRoom: number,
  show: SentShow,
): { rows: string[]; images: { index: number; line: number; rows: number }[] } | undefined {
  const pieces = sentPieces(message)
  if (!pieces) return undefined
  const finite = Number.isFinite(room)
  const rows: string[] = []
  const images: { index: number; line: number; rows: number }[] = []
  let buf = ""
  const flush = () => {
    if (!buf) return
    rows.push(...(finite ? wrapText(buf, room, rows.length ? room : firstRoom) : buf.split("\n")))
    buf = ""
  }
  /** After a row of its own (a note under a preview, an image): text starts below it. */
  let fresh = false
  const row = (text: string) => {
    if (buf && !buf.endsWith("\n")) buf += "\n"
    buf += `${text}\n`
    fresh = true
  }
  let index = 0
  for (const p of pieces) {
    const after = fresh
    fresh = false
    if ("text" in p) {
      buf += after ? p.text.replace(/^[ \t]*\n?/, "") : p.text
    } else if ("paste" in p) {
      const lines = pasteLines(p.paste).map(shownLine)
      if (show.expanded) {
        buf += lines.join("\n")
        if (p.paste.endsWith("\n")) buf += "\n"
        continue
      }
      const { shown, more } = preview(lines, finite ? room * PREVIEW_ROWS : PREVIEW_CELLS)
      buf += shown.join("\n")
      if (more)
        row(styles.muted(chromeText(`… ${more}${show.expandKey ? ` · ${show.expandKey} to expand` : ""}`)))
    } else {
      const label = imageLabel(p.image)
      const i = index++
      if (!show.expanded) {
        buf += label
        continue
      }
      // The image's rows are a line of their own.
      buf = buf.replace(/\n$/, "")
      flush()
      const taken = show.image?.(p.image, i, rows.length ? room : firstRoom)
      if (taken) {
        images.push({ index: i, line: rows.length, rows: taken })
        for (let k = 0; k < taken; k++) rows.push("")
        fresh = true
        continue
      }
      row(show.image ? label : `${label} ${styles.muted(chromeText("(this terminal can't show images)"))}`)
    }
  }
  flush()
  // Text after the last row of its own: no blank row for its line break.
  while (
    rows.length > 1 &&
    rows[rows.length - 1] === "" &&
    !images.some((im) => im.line + im.rows === rows.length)
  )
    rows.pop()
  return { rows, images }
}
