import { expect, test } from "bun:test"
import { textResult, type UserMessage } from "@amira/api"
import { createTheme, FakeTerminal, type MouseInput, stripAnsi, visibleWidth } from "@amira/tui-kit"
import { builtinPresenters } from "../../../extensions/builtin-tools/src/index.ts"
import ascii from "../../cli/themes/ascii.json"
import { UserBlock } from "../src/blocks/base.ts"
import {
  type Block,
  type BlockEnv,
  ExploredBlock,
  ReasoningBlock,
  ReplyBlock,
  SummaryBlock,
  ToolBlock,
  userBlock,
} from "../src/blocks.ts"
import { withCell } from "../src/fold-marker.ts"
import { createMouse } from "../src/fullscreen/mouse.ts"
import { glyphs, setGlyphs } from "../src/glyphs.ts"
import { TranscriptPane } from "../src/transcript-pane.ts"

const theme = createTheme({ theme: "dark", colorDepth: "truecolor", env: {}, platform: "linux" })

function makeEnv(over: Partial<BlockEnv> = {}): BlockEnv {
  return {
    theme,
    width: 80,
    now: 5000,
    spinner: "⠋",
    detail: "summary",
    hyperlinks: false,
    presenters: { get: (name) => builtinPresenters[name] },
    nodes: new Map(),
    ...over,
  }
}

function tool(id: string, command: string, output?: string): ToolBlock {
  const b = new ToolBlock(id, "bash", { command }, "s")
  b.startedAt = 0
  if (output !== undefined) b.end = { result: textResult(output) }
  return b
}

const lines = (n: number) => Array.from({ length: n }, (_, i) => `line${i + 1}`).join("\n")

function pasted(): UserMessage {
  return {
    role: "user",
    content: [{ type: "text", text: `see ${lines(20)}` }],
    display: { text: "see [pasted 20 lines #1]" },
  }
}

/** A pane of `blocks` and its rendered rows as text, at `height` rows. */
function show(blocks: Block[], env: BlockEnv, height = 40) {
  const pane = new TranscriptPane()
  for (const b of blocks) pane.add(b)
  const render = (e = env) => pane.render(e, height).map((row) => stripAnsi(row).trimEnd())
  return { pane, render }
}

/** The rendered row of `block`'s line `line` (its first row by default). */
function rowOf(pane: TranscriptPane, rows: string[], block: Block, line = 0): string {
  const i = pane.layout.findIndex((r) => r.block === block && r.line === line)
  return rows[pane.padding + i]!
}

test("foldable heads get ▸ in the marker column's second cell; others stay as they were", () => {
  const env = makeEnv()
  const ran = tool("a", "bun test", lines(6))
  const quiet = tool("b", "true", "")
  const thought = new ReasoningBlock("I think", 3000)
  const empty = new ReasoningBlock("", 1000)
  const { pane, render } = show([thought, empty, ran, quiet], env)
  const rows = render()
  expect(rowOf(pane, rows, ran)).toStartWith("├▸Ran bun test")
  // Nothing more to show: no marker, the arm as before, the label in the same column.
  expect(rowOf(pane, rows, quiet)).toStartWith("├─Ran true")
  expect(rowOf(pane, rows, thought)).toStartWith("∴▸Thought for 3s")
  expect(rowOf(pane, rows, empty)).toStartWith("∴ Thought")
  // Only the head row carries it.
  expect(rows.filter((r) => r.includes("▸")).length).toBe(2)
})

test("▾ once a block shows everything, by hand or at full detail", () => {
  const env = makeEnv()
  const ran = tool("a", "bun test", lines(6))
  const thought = new ReasoningBlock("I think", 3000)
  const { pane, render } = show([thought, ran], env)
  ran.toggleFold(env)
  thought.toggleFold(env)
  let rows = render()
  expect(rowOf(pane, rows, ran)).toStartWith("├▾Ran bun test")
  expect(rowOf(pane, rows, thought)).toStartWith("∴▾Thought")
  // Ctrl+O to full: blocks not folded by hand follow it.
  const fresh = tool("c", "ls", lines(6))
  pane.add(fresh)
  rows = render(makeEnv({ detail: "full" }))
  expect(rowOf(pane, rows, fresh)).toStartWith("├▾Ran ls")
})

test("a running call keeps its spinner head; the marker comes once it finished", () => {
  const env = makeEnv()
  const running = tool("r", "sleep 5")
  const { pane, render } = show([running], env)
  let rows = render()
  expect(rowOf(pane, rows, running)).toStartWith("⠋ Running sleep 5")
  rows = render(makeEnv({ spinner: "⠙" }))
  expect(rowOf(pane, rows, running)).toStartWith("⠙ Running sleep 5")
  expect(running.foldHead(env, pane.lines(running, env))).toBeUndefined()
  running.end = { result: textResult(lines(6)) }
  running.touch()
  rows = render()
  expect(rowOf(pane, rows, running)).toStartWith("├▸Ran sleep 5")
})

test("a message with a folded paste marks its first text row, inside its band", () => {
  const env = makeEnv()
  const message = userBlock(pasted())
  const plainMessage = userBlock({ role: "user", content: [{ type: "text", text: "hi" }] })
  const { pane, render } = show([message, plainMessage], env)
  const rows = render()
  const head = message.foldHead(env, pane.lines(message, env))!
  expect(rowOf(pane, rows, message, head.row)).toStartWith("›▸see line1")
  expect(plainMessage.foldHead(env, pane.lines(plainMessage, env))).toBeUndefined()
  // The band's background goes on after the marker.
  const drawn = pane.render(env, 40)[pane.padding + pane.layout.findIndex((r) => r.line === head.row)]!
  const bg = "\x1b[48;2;"
  expect(drawn.slice(drawn.indexOf("▸"))).toContain(bg)
  message.toggleFold(env)
  expect(rowOf(pane, render(), message, head.row)).toStartWith("›▾see line1")
})

test("an Explored row marks its head in front, without its trailing ▸", () => {
  const env = makeEnv()
  const read = (id: string, path: string) => {
    const b = new ToolBlock(id, "read", { path }, "s")
    b.startedAt = 0
    b.end = { result: textResult("x") }
    return b
  }
  const group = new ExploredBlock([read("1", "a.ts"), read("2", "b.ts")])
  const { pane, render } = show([group], env)
  const row = rowOf(pane, render(), group)
  expect(row).toStartWith("├▸Read 2 files")
  expect(row.match(/▸/g)?.length).toBe(1)
})

test("ASCII themes use > and v", () => {
  const before = { ...glyphs }
  try {
    setGlyphs(ascii.glyphs)
    const env = makeEnv()
    const ran = tool("a", "bun test", lines(6))
    const thought = new ReasoningBlock("I think", 3000)
    const { pane, render } = show([thought, ran], env)
    let rows = render()
    expect(rowOf(pane, rows, ran)).toStartWith("|>Ran bun test")
    expect(rowOf(pane, rows, thought)).toStartWith(":>Thought")
    ran.toggleFold(env)
    rows = render()
    expect(rowOf(pane, rows, ran)).toStartWith("|vRan bun test")
    expect(rows.join("\n")).not.toMatch(/[▸▾]/)
  } finally {
    setGlyphs(before)
  }
})

test("the marker replaces one cell: rows keep their width, with CJK text too", () => {
  const env = makeEnv({ width: 40 })
  const ran = tool("a", "echo 你好世界你好世界你好世界你好世界你好世界", "中文输出\n".repeat(6))
  const message = userBlock({
    role: "user",
    content: [{ type: "text", text: `看 ${"中文\n".repeat(20)}` }],
    display: { text: "看 [pasted 20 lines #1]" },
  })
  const pane = new TranscriptPane()
  pane.add(message)
  pane.add(ran)
  const drawn = pane.render(env, 40)
  for (const [i, r] of pane.layout.entries()) {
    const kept = pane.lines(r.block, env)[r.line] ?? ""
    expect(visibleWidth(drawn[pane.padding + i]!)).toBe(visibleWidth(kept))
  }
  const text = drawn.map((r) => stripAnsi(r))
  expect(text.some((r) => r.startsWith("├▸Ran echo 你好"))).toBe(true)
  expect(text.some((r) => r.startsWith("›▸看"))).toBe(true)
  // A wide character where the marker would go is left alone.
  expect(withCell("你好", 1, "▸")).toBe("你好")
})

test("the exit printout and copied text have no markers", () => {
  const env = makeEnv()
  const ran = tool("a", "bun test", lines(6))
  const thought = new ReasoningBlock("I think", 3000)
  const { pane, render } = show([userBlock(pasted()), thought, ran], env)
  render()
  const printed = pane.printout(env).map(stripAnsi)
  expect(printed.join("\n")).not.toMatch(/[▸▾]/)
  expect(printed.some((r) => r.startsWith("├─Ran bun test"))).toBe(true)
  expect(pane.lines(ran, env).map(stripAnsi)[0]).toStartWith("├─Ran")
})

test("summaries and notices keep their own disclosure: no second marker", () => {
  const env = makeEnv()
  const summary = new SummaryBlock("one\ntwo")
  const { pane, render } = show([summary], env)
  const row = rowOf(pane, render(), summary)
  expect(row).toStartWith("▸ Compacted")
  expect(row.match(/▸/g)?.length).toBe(1)
  expect(summary.foldHead()).toEqual({ row: 0, drawn: true })
})

// --- clicks

const mouseEvent = (action: MouseInput["action"], y: number, x = 5): MouseInput => ({
  type: "mouse",
  action,
  button: "left",
  x,
  y,
  ctrl: false,
  alt: false,
  shift: false,
})

function clickable(blocks: Block[], env = makeEnv(), height = 30) {
  const { pane, render } = show(blocks, env, height)
  let rows = render()
  const terminal = new FakeTerminal(80, height)
  const mouse = createMouse({
    pane,
    paneRows: () => height,
    requestRender: () => {
      rows = render()
    },
    showNote: () => {},
    terminal,
    env: () => env,
  })
  const at = (block: Block, line = 0) =>
    pane.padding + pane.layout.findIndex((r) => r.block === block && r.line === line)
  const click = (y: number, x = 5) => {
    mouse.mouse(mouseEvent("press", y, x))
    mouse.mouse(mouseEvent("release", y, x))
  }
  return { pane, mouse, terminal, at, click, rows: () => rows, env }
}

test("a click on a head toggles that block, as Enter on a selected block does", () => {
  const ran = tool("a", "bun test", lines(6))
  const after = tool("b", "true", "")
  const s = clickable([ran, after])
  expect(ran.isFolded(s.env)).toBe(true)
  s.click(s.at(ran))
  expect(ran.folding).toBe("full")
  expect(s.rows()[s.at(ran)]).toStartWith("├▾Ran bun test")
  expect(s.rows().join("\n")).toContain("line1\n│   line2")
  // The same cycle as the select.toggle key: full, then collapsed, then back to following the level.
  s.click(s.at(ran))
  expect(ran.folding).toBe("collapsed")
  s.click(s.at(ran))
  expect(ran.folding).toBeUndefined()
  // No clipboard write for a click.
  expect(s.terminal.output).not.toContain("\x1b]52;")
})

test("the per-block state from a click overrides Ctrl+O's level", () => {
  const ran = tool("a", "bun test", lines(6))
  const s = clickable([ran])
  s.click(s.at(ran))
  s.click(s.at(ran))
  expect(ran.folding).toBe("collapsed")
  expect(ran.isFolded({ ...s.env, detail: "full" })).toBe(true)
  const full = s.pane.render({ ...s.env, detail: "full" }, 30).map((r) => stripAnsi(r))
  expect(full.join("\n")).not.toContain("line6")
})

test("clicks on body rows, heads without a marker, and drags do not fold", () => {
  const ran = tool("a", "bun test", lines(6))
  const quiet = tool("b", "true", "")
  const s = clickable([ran, quiet])
  // An output row.
  s.click(s.at(ran, 2))
  expect(ran.folding).toBeUndefined()
  // A head with nothing to fold.
  s.click(s.at(quiet))
  expect(quiet.folding).toBeUndefined()
  // A drag along the head selects its text and copies it.
  const y = s.at(ran)
  s.mouse.mouse(mouseEvent("press", y, 2))
  s.mouse.mouse(mouseEvent("drag", y, 8))
  s.mouse.mouse(mouseEvent("release", y, 8))
  expect(ran.folding).toBeUndefined()
  expect(s.pane.selectedText()).toBe("Ran bun")
  expect(s.terminal.output).toContain("\x1b]52;")
  // Moved off and back to the same cell: still a drag, not a click.
  s.mouse.mouse(mouseEvent("press", y, 2))
  s.mouse.mouse(mouseEvent("drag", y, 6))
  s.mouse.mouse(mouseEvent("drag", y, 2))
  s.mouse.mouse(mouseEvent("release", y, 2))
  expect(ran.folding).toBeUndefined()
})

test("clicks fold thinking and pasted messages too", () => {
  const thought = new ReasoningBlock("deep thoughts", 3000)
  const message = new UserBlock(pasted())
  const s = clickable([message, thought])
  s.click(s.at(thought))
  expect(thought.expanded).toBe(true)
  expect(s.rows().join("\n")).toContain("deep thoughts")
  const head = message.foldHead(s.env, s.pane.lines(message, s.env))!.row
  s.click(s.at(message, head))
  expect(message.expanded).toBe(true)
  expect(s.rows().join("\n")).toContain("line20")
  // Its band's padding row is not its head.
  if (head > 0) {
    s.click(s.at(message, 0))
    expect(message.expanded).toBe(true)
  }
})

test("a following view goes on following, unless the unfolded head would leave it", () => {
  const filler = () =>
    new ReplyBlock(Array.from({ length: 30 }, (_, i) => `para ${i}`).join("\n\n"), false, false)
  // Room for it all: the end is still followed.
  const short = tool("a", "bun test", lines(6))
  const s = clickable([filler(), short], makeEnv(), 20)
  s.click(s.at(short))
  expect(short.folding).toBe("full")
  expect(s.pane.following).toBe(true)
  expect(s.rows().some((r) => r.startsWith("├▾Ran bun test"))).toBe(true)
  // Taller than the view: its start becomes the top row, its head in view.
  const long = tool("b", "bun test", lines(30))
  const t = clickable([filler(), long], makeEnv(), 12)
  t.click(t.at(long))
  expect(long.folding).toBe("full")
  expect(t.pane.following).toBe(false)
  expect(
    t
      .rows()
      .slice(0, 2)
      .some((r) => r.startsWith("├▾Ran bun test")),
  ).toBe(true)
})

test("a scrolled view keeps its rows above the head where they are", () => {
  const ran = tool("a", "bun test", lines(6))
  const filler = new ReplyBlock(Array.from({ length: 30 }, (_, i) => `para ${i}`).join("\n\n"), false, false)
  const s = clickable([ran, filler], makeEnv(), 12)
  s.pane.scrollBy(-1000)
  s.mouse.mouse({ ...mouseEvent("wheel", 0), button: "up" })
  const rows = s.pane.render(s.env, 12).map((r) => stripAnsi(r).trimEnd())
  const y = s.pane.padding + s.pane.layout.findIndex((r) => r.block === ran && r.line === 0)
  expect(rows[y]).toStartWith("├▸Ran bun test")
  s.click(y)
  expect(s.rows()[y]).toStartWith("├▾Ran bun test")
})
