import { expect, test } from "bun:test"
import type { Message, UserMessage } from "@amira/api"
import { defaultTheme, ImageStore, stripAnsi, visibleWidth } from "@amira/tui-kit"
import ascii from "../../cli/themes/ascii.json"
import { fakeProvider } from "../../tui-kit/test/fake-images.ts"
import { type BlockEnv, imagesIn, type UserBlock, userBlock } from "../src/blocks/base.ts"
import { userLines } from "../src/format.ts"
import { historyBlocks } from "../src/fullscreen/history-blocks.ts"
import { glyphs, setGlyphs } from "../src/glyphs.ts"
import { historyLines } from "../src/history.ts"
import { sentPieces } from "../src/sent-pastes.ts"

const plain = (lines: string[]) => lines.map((l) => stripAnsi(l).trimEnd())
const numbered = (n: number, from = 1) => Array.from({ length: n }, (_, i) => `line ${i + from}`).join("\n")

function sent(text: string, display: string): UserMessage {
  return { role: "user", content: [{ type: "text", text }], display: { text: display } }
}

function env(over: Partial<BlockEnv> = {}): BlockEnv {
  return {
    theme: defaultTheme,
    width: 40,
    now: 0,
    spinner: "*",
    detail: "summary",
    reasoningExpandKey: "ctrl+o",
    presenters: undefined,
    hyperlinks: false,
    nodes: new Map(),
    ...over,
  }
}

/** A PNG's header for a `width`×`height` image, and text the fake provider reads its size from. */
function png(width: number, height: number, name = "shot.png") {
  const head = Buffer.alloc(24)
  head.writeUInt32BE(0x89504e47, 0)
  head.writeUInt32BE(0x0d0a1a0a, 4)
  head.writeUInt32BE(13, 8)
  head.write("IHDR", 12, "ascii")
  head.writeUInt32BE(width, 16)
  head.writeUInt32BE(height, 20)
  const data = Buffer.concat([head, Buffer.from(` ${width}x${height} `)]).toString("base64")
  return { type: "image" as const, name, mimeType: "image/png", data }
}

test("a folded paste shows its first lines and how many more", () => {
  const m = sent(
    `look at this ${numbered(2000)}\nand fix it`,
    "look at this [pasted 2000 lines #1]\nand fix it",
  )
  expect(
    plain(userLines(defaultTheme, m, 40, undefined, Number.POSITIVE_INFINITY, { expandKey: "ctrl+o" })),
  ).toEqual([
    "› look at this line 1",
    "  line 2",
    "  line 3",
    "  line 4",
    "  … 1996 more lines · ctrl+o to expand",
    "  and fix it",
  ])
})

test("a single long line previews two rows and counts the characters left", () => {
  const long = "x".repeat(1500)
  const rows = plain(userLines(defaultTheme, sent(long, "[pasted 1500 chars #1]"), 22))
  expect(rows).toEqual(["› xxxxxxxxxxxxxxxxxxxx", "  xxxxxxxxxxxxxxxxxxxx", "  … 1460 more chars"])
})

test("a sent message unfolds to the whole paste and folds back", () => {
  const block = userBlock(sent(numbered(10), "[pasted 10 lines #1]")) as UserBlock
  const e = env()
  expect(block.foldable()).toBe(true)
  expect(block.isFolded(e)).toBe(true)
  expect(plain(block.lines(e))).toContain("  … 6 more lines · ctrl+o to expand")
  block.toggleFold(e)
  expect(block.isFolded(e)).toBe(false)
  expect(plain(block.lines(e))).toEqual([
    "› line 1",
    ...Array.from({ length: 9 }, (_, i) => `  line ${i + 2}`),
  ])
  block.toggleFold(e)
  expect(plain(block.lines(e))).toHaveLength(5)
  // The full tool output level shows it whole too, and a block folded by hand keeps its fold.
  const full = env({ detail: "full" })
  expect(plain(block.lines(full))).toHaveLength(10)
  block.toggleFold(full)
  expect(plain(block.lines(full))).toHaveLength(5)
  expect(plain(block.lines(full)).at(-1)).toBe("  … 6 more lines")
  // Printed on exit: the preview.
  block.toggleFold(full)
  expect(plain(block.printLines(full))).toHaveLength(5)
})

test("each of several pastes in one message gets its own preview", () => {
  const a = numbered(9)
  const b = numbered(12, 100)
  const m = sent(
    `first:\n${a}\nthen ${b}\ndone`,
    "first:\n[pasted 9 lines #1]\nthen [pasted 12 lines #2]\ndone",
  )
  expect(sentPieces(m)).toEqual([
    { text: "first:\n" },
    { paste: a },
    { text: "\nthen " },
    { paste: b },
    { text: "\ndone" },
  ])
  expect(plain(userLines(defaultTheme, m, 40))).toEqual([
    "› first:",
    "  line 1",
    "  line 2",
    "  line 3",
    "  line 4",
    "  … 5 more lines",
    "  then line 100",
    "  line 101",
    "  line 102",
    "  line 103",
    "  … 8 more lines",
    "  done",
  ])
})

test("text that only looks like a placeholder shows as typed", () => {
  const m = sent("[pasted 9 lines #1]", "[pasted 9 lines #1]")
  expect(sentPieces(m)).toBeUndefined()
  const fake = sent("[pasted 3 lines #1] a", "[pasted 9 lines #1] a")
  expect(sentPieces(fake)).toBeUndefined()
  expect(plain(userLines(defaultTheme, fake, 40))).toEqual(["› [pasted 9 lines #1] a"])
})

test("pasted escape sequences and wide text stay inside the width", () => {
  const line = `\x1b[31m${"漢字".repeat(30)}\x1b[0m\tend`
  const m = sent(Array.from({ length: 9 }, () => line).join("\n"), "[pasted 9 lines #1]")
  for (const expanded of [false, true]) {
    const rows = userLines(defaultTheme, m, 30, undefined, Number.POSITIVE_INFINITY, { expanded })
    for (const r of rows) {
      expect(visibleWidth(r)).toBeLessThanOrEqual(30)
      expect(stripAnsi(r)).not.toContain("\x1b")
    }
  }
})

test("a resumed session shows the preview", () => {
  const saved: Message[] = JSON.parse(
    JSON.stringify([sent(`see ${numbered(30)}`, "see [pasted 30 lines #1]")]),
  )
  const blocks = historyBlocks(saved, (width) => env({ width }), {
    hyperlinks: false,
    noticeBlock: () => {
      throw new Error("no notice")
    },
    sessionId: () => "s",
    terminal: { columns: 40 },
  })
  expect(plain(blocks[0]!.lines(env()))).toContain("  … 26 more lines · ctrl+o to expand")
  // The printed history (inline mode) shows it too.
  const printed = plain(
    historyLines(defaultTheme, saved, { width: 40 } as Parameters<typeof historyLines>[2]),
  )
  expect(printed).toContain("  … 26 more lines")
})

test("an image shows its name, size and file size, and is drawn when unfolded", () => {
  const image = png(1280, 720)
  const m: UserMessage = {
    role: "user",
    content: [{ type: "text", text: "what is this " }, image],
    display: { text: "what is this [image 1: shot.png 1 KB]" },
  }
  const size = `${Math.ceil(Buffer.from(image.data, "base64").length)} B`
  expect(plain(userLines(defaultTheme, m, 60))).toEqual([
    `› what is this [image shot.png 1280×720 · ${size}]`,
  ])
  const store = new ImageStore({
    support: { protocol: "kitty", cell: { width: 10, height: 20 } },
    cwd: "/work",
    maxRows: () => 6,
    open: fakeProvider().open,
  })
  let changed = 0
  const block = userBlock(m) as UserBlock
  const e = env({ width: 60, images: { store, changed: () => changed++ } })
  block.toggleFold(e)
  // Loading: its label until it is opened.
  expect(plain(block.lines(e))).toEqual(["› what is this", `  [image shot.png 1280×720 · ${size}]`])
  return Bun.sleep(5).then(() => {
    expect(changed).toBeGreaterThan(0)
    const lines = block.lines(e)
    const placed = imagesIn(lines)
    expect(placed).toHaveLength(1)
    expect(placed![0]!.line).toBe(1)
    expect(placed![0]!.col).toBe(2)
    expect(placed![0]!.image.rows).toBeGreaterThan(0)
    expect(lines).toHaveLength(1 + placed![0]!.image.rows)
  })
})

test("an unfolded image says when the terminal cannot show it", () => {
  const image = png(40, 60)
  const m: UserMessage = { role: "user", content: [image], display: { text: "[image 1: shot.png 1 KB]" } }
  const block = userBlock(m) as UserBlock
  const e = env({ width: 80 })
  block.toggleFold(e)
  expect(plain(block.lines(e))[0]).toMatch(
    /^› \[image shot\.png 40×60 · \d+ B\] \(this terminal can't show images\)$/,
  )
})

test("images without a display text and image placeholders in the input are labelled", () => {
  const m: UserMessage = { role: "user", content: [{ type: "text", text: "hi" }, png(2, 3, "a.png")] }
  expect(plain(userLines(defaultTheme, m, 60))[1]).toBe("")
  expect(plain(userLines(defaultTheme, m, 60))[2]).toMatch(/^ {2}\[image a\.png 2×3 · \d+ B\]$/)
  // A text paste beside an image keeps both.
  const paste = numbered(9)
  const both: UserMessage = {
    role: "user",
    content: [{ type: "text", text: paste }, png(2, 3, "a.png")],
    display: { text: "[pasted 9 lines #1][image 1: a.png 1 KB]" },
  }
  expect(sentPieces(both)?.map((p) => Object.keys(p)[0])).toEqual(["paste", "image"])
})

test("ASCII glyphs keep the preview and image labels ASCII", () => {
  const before = { ...glyphs }
  try {
    setGlyphs(ascii.glyphs)
    const m: UserMessage = {
      role: "user",
      content: [{ type: "text", text: numbered(12) }, png(5, 7)],
      display: { text: "[pasted 12 lines #1][image 1: shot.png 1 KB]" },
    }
    const rows = plain(
      userLines(defaultTheme, m, 50, undefined, Number.POSITIVE_INFINITY, { expandKey: "ctrl+o" }),
    )
    expect(rows.join("\n")).not.toMatch(/[^\p{ASCII}]/u)
    expect(rows).toContain(`  ... 8 more lines ${glyphs.separator} ctrl+o to expand`)
    expect(rows.at(-1)).toMatch(/\[image shot\.png 5x7 /)
  } finally {
    setGlyphs(before)
  }
})
