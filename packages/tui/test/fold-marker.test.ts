import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test"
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
import { withSlot } from "../src/fold-marker.ts"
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

test("foldable heads get ▸ in a slot after the marker column; others stay as they were", () => {
  const env = makeEnv()
  const ran = tool("a", "bun test", lines(6))
  const quiet = tool("b", "true", "")
  const thought = new ReasoningBlock("I think", 3000)
  const empty = new ReasoningBlock("", 1000)
  const { pane, render } = show([thought, empty, ran, quiet], env)
  const rows = render()
  expect(rowOf(pane, rows, ran)).toStartWith("├─▸ Ran bun test")
  // Nothing more to show: no marker or slot, the head as before.
  expect(rowOf(pane, rows, quiet)).toStartWith("├─Ran true")
  expect(rowOf(pane, rows, thought)).toStartWith("∴ ▸ Thought for 3s")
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
  expect(rowOf(pane, rows, ran)).toStartWith("├─▾ Ran bun test")
  expect(rowOf(pane, rows, thought)).toStartWith("∴ ▾ Thought")
  // Ctrl+O to full: blocks not folded by hand follow it.
  const fresh = tool("c", "ls", lines(6))
  pane.add(fresh)
  rows = render(makeEnv({ detail: "full" }))
  expect(rowOf(pane, rows, fresh)).toStartWith("├─▾ Ran ls")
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
  expect(rowOf(pane, rows, running)).toStartWith("├─▸ Ran sleep 5")
})

test("a message with a folded paste marks its first text row, inside its band", () => {
  const env = makeEnv()
  const message = userBlock(pasted())
  const plainMessage = userBlock({ role: "user", content: [{ type: "text", text: "hi" }] })
  const { pane, render } = show([message, plainMessage], env)
  const rows = render()
  const head = message.foldHead(env, pane.lines(message, env))!
  expect(rowOf(pane, rows, message, head.row)).toStartWith("› ▸ see line1")
  expect(plainMessage.foldHead(env, pane.lines(plainMessage, env))).toBeUndefined()
  // The band's background goes on after the marker.
  const drawn = pane.render(env, 40)[pane.padding + pane.layout.findIndex((r) => r.line === head.row)]!
  const bg = "\x1b[48;2;"
  expect(drawn.slice(drawn.indexOf("▸"))).toContain(bg)
  message.toggleFold(env)
  expect(rowOf(pane, render(), message, head.row)).toStartWith("› ▾ see line1")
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
  expect(row).toStartWith("├─▸ Read 2 files")
  expect(row.match(/▸/g)?.length).toBe(1)
})

test("ASCII themes use + and -", () => {
  const before = { ...glyphs }
  try {
    setGlyphs(ascii.glyphs)
    const env = makeEnv()
    const ran = tool("a", "bun test", lines(6))
    const thought = new ReasoningBlock("I think", 3000)
    const { pane, render } = show([thought, ran], env)
    let rows = render()
    expect(rowOf(pane, rows, ran)).toStartWith("|-+ Ran bun test")
    expect(rowOf(pane, rows, thought)).toStartWith(": + Thought")
    ran.toggleFold(env)
    rows = render()
    expect(rowOf(pane, rows, ran)).toStartWith("|-- Ran bun test")
    expect(rows.join("\n")).not.toMatch(/[▸▾]/)
  } finally {
    setGlyphs(before)
  }
})

test("a marked head fits the width: the slot's two cells come out of the row, CJK too", () => {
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
    const row = drawn[pane.padding + i]!
    expect(visibleWidth(row)).toBeLessThanOrEqual(40)
    // Rows other than heads are drawn as they are.
    if (!stripAnsi(row).match(/^..[▸▾] /)) expect(row).toBe(kept)
  }
  const text = drawn.map((r) => stripAnsi(r))
  expect(text.some((r) => r.startsWith("├─▸ Ran echo 你好"))).toBe(true)
  expect(text.some((r) => r.startsWith("› ▸ 看"))).toBe(true)
})

test("the slot takes a row's trailing blanks first, then the gap before its clock, then text", () => {
  // A band's fill.
  expect(withSlot("› hi      ", "▸ ", 10)).toBe("› ▸ hi    ")
  // A right-hand clock (the text ends at cell 4) keeps its column: the gap before it gives the
  // cells, down to two blanks, whatever the blanks after it.
  expect(withSlot("› hi    12:00  ", "▸ ", 15, 4)).toBe("› ▸ hi  12:00  ")
  expect(withSlot("› hi    12:00", "▸ ", 20, 4)).toBe("› ▸ hi  12:00")
  // Then the text before the clock, which ends with an ellipsis.
  expect(withSlot("› hello  12:00 ", "▸ ", 15, 7)).toBe("› ▸ he…  12:00 ")
  // Without a clock, inner blanks are no gap to shrink: the row is cut at its end.
  expect(withSlot("├─a    b", "▸ ", 8)).toBe("├─▸ a  …")
  // Wide characters go whole; a blank makes up for the cell too many.
  expect(withSlot("├─Ran 中文中文", "▸ ", 14)).toBe("├─▸ Ran 中文… ")
  // Room to spare: nothing goes.
  expect(withSlot("├─Ran", "▸ ", 20)).toBe("├─▸ Ran")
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

test("a message marks its head only when unfolding shows more", () => {
  const env = makeEnv()
  // A paste its preview already shows whole (a long single line that fits two rows).
  const fits: UserMessage = {
    role: "user",
    content: [{ type: "text", text: "x".repeat(1000) }],
    display: { text: "[pasted 1000 chars #1]" },
  }
  const whole = new UserBlock(fits)
  expect(whole.foldable()).toBe(true)
  const wide = { ...env, width: 600 }
  expect(whole.foldHead(wide, whole.lines(wide))).toBeUndefined()
  // Narrower, the preview cuts it.
  expect(whole.foldHead(env, whole.lines(env))).toBeDefined()
  // An image: more only where the terminal draws images.
  const png = Buffer.alloc(24)
  png.writeUInt32BE(0x89504e47, 0)
  png.write("IHDR", 12, "ascii")
  png.writeUInt32BE(5, 16)
  png.writeUInt32BE(7, 20)
  const shot: UserMessage = {
    role: "user",
    content: [{ type: "image", name: "shot.png", mimeType: "image/png", data: png.toString("base64") }],
  }
  const image = new UserBlock(shot)
  expect(image.foldHead(env, image.lines(env))).toBeUndefined()
  const drawing = { ...env, images: { store: {} as never, changed: () => {} } }
  expect(image.foldHead(drawing, image.lines(env))).toBeDefined()
})

test("whether a call has more follows its result, not the width", () => {
  const ran = tool("a", "echo", `${"y".repeat(150)}`)
  for (const width of [40, 120]) {
    const env = makeEnv({ width })
    expect(ran.foldHead(env, ran.lines(env))).toBeUndefined()
  }
  ran.end = { result: textResult("one\ntwo") }
  ran.touch()
  const env = makeEnv()
  expect(ran.foldHead(env, ran.lines(env))).toEqual({ row: 0 })
  // A short result with a body the least level leaves out (an edit's diff).
  const edit = new ToolBlock("e", "edit", { path: "a.ts", old_string: "a", new_string: "b" }, "s")
  edit.startedAt = 0
  edit.end = { result: textResult("ok") }
  expect(edit.foldHead(env, edit.lines(env))).toEqual({ row: 0 })
})

test("a notice's clickable head is the last row of the notice above its details", async () => {
  const { DisplayBlock } = await import("../src/blocks/display.ts")
  const env = makeEnv({ width: 30 })
  const notice = new DisplayBlock("info", "a notice long enough to wrap over two rows", { details: "d1\nd2" })
  let lines = notice.lines(env)
  const folded = notice.foldHead(env, lines)!
  expect(folded.row).toBe(lines.length - 1)
  expect(folded.drawn).toBe(true)
  notice.toggleFold(env)
  lines = notice.lines(env)
  expect(notice.foldHead(env, lines)!.row).toBe(folded.row)
  expect(stripAnsi(lines[folded.row]!)).toEndWith("▾")
})

test("drawing many long finished calls stays fast, also after a resize", () => {
  const blocks = Array.from({ length: 30 }, (_, i) => tool(`t${i}`, `cat big${i}.log`, lines(2000)))
  const pane = new TranscriptPane()
  for (const b of blocks) pane.add(b)
  const started = performance.now()
  for (const width of [100, 90, 100, 80]) {
    pane.render(makeEnv({ width }), 40)
    pane.scrollBy(-10)
  }
  // Generous: drawing four frames of 2000-line calls once took seconds.
  expect(performance.now() - started).toBeLessThan(1500)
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

/** The clock the mouse reads, moved on between clicks so they are not double clicks. */
let clock = 1_000_000
beforeEach(() => {
  spyOn(Date, "now").mockImplementation(() => clock)
})
afterEach(() => {
  mock.restore()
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
  })
  const at = (block: Block, line = 0) =>
    pane.padding + pane.layout.findIndex((r) => r.block === block && r.line === line)
  const click = (y: number, x = 5, mods: Partial<MouseInput> = {}) => {
    clock += 1000
    mouse.mouse({ ...mouseEvent("press", y, x), ...mods })
    mouse.mouse({ ...mouseEvent("release", y, x), ...mods })
  }
  return { pane, mouse, terminal, at, click, rows: () => rows, render: () => (rows = render()), env }
}

test("a click on a head toggles that block, as Enter on a selected block does", () => {
  const ran = tool("a", "bun test", lines(6))
  const after = tool("b", "true", "")
  const s = clickable([ran, after])
  expect(ran.isFolded(s.env)).toBe(true)
  s.click(s.at(ran))
  expect(ran.folding).toBe("full")
  expect(s.rows()[s.at(ran)]).toStartWith("├─▾ Ran bun test")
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

test("clicks on body rows, heads without a marker, drags and modified clicks do not fold", () => {
  const ran = tool("a", "bun test", lines(6))
  const quiet = tool("b", "true", "")
  const s = clickable([ran, quiet])
  // An output row.
  s.click(s.at(ran, 2))
  expect(ran.folding).toBeUndefined()
  // A head with nothing to fold.
  s.click(s.at(quiet))
  expect(quiet.folding).toBeUndefined()
  // With Ctrl, Alt or Shift held.
  for (const mod of ["ctrl", "alt", "shift"] as const) s.click(s.at(ran), 5, { [mod]: true })
  expect(ran.folding).toBeUndefined()
  // A drag along the head selects its text and copies it.
  const y = s.at(ran)
  clock += 1000
  s.mouse.mouse(mouseEvent("press", y, 2))
  s.mouse.mouse(mouseEvent("drag", y, 8))
  s.mouse.mouse(mouseEvent("release", y, 8))
  expect(ran.folding).toBeUndefined()
  // Cells as drawn: the slot moved the head two cells right.
  expect(s.pane.selectedText()).toBe("Ran b")
  expect(s.terminal.output).toContain("\x1b]52;")
  // Moved off and back to the same cell: still a drag, not a click.
  clock += 1000
  s.mouse.mouse(mouseEvent("press", y, 2))
  s.mouse.mouse(mouseEvent("drag", y, 6))
  s.mouse.mouse(mouseEvent("drag", y, 2))
  s.mouse.mouse(mouseEvent("release", y, 2))
  expect(ran.folding).toBeUndefined()
})

test("a double click on a head folds once and selects the word; a triple click the line", () => {
  const filler = new ReplyBlock(Array.from({ length: 30 }, (_, i) => `para ${i}`).join("\n\n"), false, false)
  const ran = tool("a", "bun test", lines(6))
  const s = clickable([filler, ran, tool("b", "true", "")], makeEnv(), 12)
  const y = s.at(ran)
  s.click(y, 8)
  expect(ran.folding).toBe("full")
  // The second press, quickly: a double click, no second fold.
  s.mouse.mouse(mouseEvent("press", y, 8))
  s.mouse.mouse(mouseEvent("release", y, 8))
  expect(ran.folding).toBe("full")
  expect(s.pane.selectedText()).toBe("bun")
  s.mouse.mouse(mouseEvent("press", y, 8))
  s.mouse.mouse(mouseEvent("release", y, 8))
  expect(ran.folding).toBe("full")
  expect(s.pane.selectedText()).toBe("Ran bun test")
})

test("the wheel, or rows moving under the mouse, between press and release cancel the click", () => {
  const filler = () =>
    new ReplyBlock(Array.from({ length: 30 }, (_, i) => `para ${i}`).join("\n\n"), false, false)
  const ran = tool("a", "bun test", lines(6))
  // At the top already, the wheel up moves nothing: still the press is no click.
  const s = clickable([ran, filler()], makeEnv(), 12)
  s.pane.scrollBy(-1000)
  s.render()
  let y = s.at(ran)
  expect(y).toBeGreaterThanOrEqual(0)
  clock += 1000
  s.mouse.mouse(mouseEvent("press", y, 5))
  s.mouse.mouse({ ...mouseEvent("wheel", y, 5), button: "up" })
  s.render()
  expect(s.at(ran)).toBe(y)
  s.mouse.mouse(mouseEvent("release", y, 5))
  expect(ran.folding).toBeUndefined()
  // Without the wheel, the same press and release fold it.
  s.click(y)
  expect(ran.folding).toBe("full")
  const ranB = tool("b", "bun test", lines(6))
  // Output streams in below while the view follows the end, between press and release: the
  // rows move up, and the row under the mouse shows something else.
  const t = clickable([filler(), ranB, tool("c", "true", "")], makeEnv(), 12)
  y = t.at(ranB)
  clock += 1000
  t.mouse.mouse(mouseEvent("press", y, 5))
  t.pane.add(new ReplyBlock(lines(5), false, false))
  t.render()
  expect(t.pane.rowAt(y)?.block).not.toBe(ranB)
  t.mouse.mouse(mouseEvent("release", y, 5))
  expect(ranB.folding).toBeUndefined()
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

test("a click keeps the head on its screen row, following again once the rest fits", () => {
  const filler = () =>
    new ReplyBlock(Array.from({ length: 30 }, (_, i) => `para ${i}`).join("\n\n"), false, false)
  const ran = tool("a", "bun test", lines(30))
  const s = clickable([filler(), ran], makeEnv(), 12)
  const y = s.at(ran)
  expect(s.pane.following).toBe(true)
  s.click(y)
  expect(ran.folding).toBe("full")
  expect(s.rows()[y]).toStartWith("├─▾ Ran bun test")
  // To keep it there, the view stopped following the end.
  expect(s.pane.following).toBe(false)
  // Folded again to the least: the rest fits, so it follows again.
  s.click(y)
  expect(ran.folding).toBe("collapsed")
  expect(s.pane.following).toBe(true)
})

test("a scrolled view keeps its rows above the head where they are", () => {
  const ran = tool("a", "bun test", lines(6))
  const filler = new ReplyBlock(Array.from({ length: 30 }, (_, i) => `para ${i}`).join("\n\n"), false, false)
  const s = clickable([ran, filler], makeEnv(), 12)
  s.pane.scrollBy(-1000)
  const rows = s.render()
  const y = s.at(ran)
  expect(rows[y]).toStartWith("├─▸ Ran bun test")
  s.click(y)
  expect(s.rows()[y]).toStartWith("├─▾ Ran bun test")
})

test("under the pinned prompt band a click still folds the head it is on", () => {
  const message = userBlock({ role: "user", content: [{ type: "text", text: "question" }] })
  const filler = new ReplyBlock(Array.from({ length: 20 }, (_, i) => `para ${i}`).join("\n\n"), false, false)
  const ran = tool("a", "bun test", lines(6))
  const tail = new ReplyBlock(Array.from({ length: 20 }, (_, i) => `more ${i}`).join("\n\n"), false, false)
  const env = makeEnv()
  const pane = new TranscriptPane()
  for (const b of [message, filler, ran, tail]) pane.add(b)
  const overlay = () => ["› question"]
  const draw = () => pane.render(env, 12, overlay).map((r) => stripAnsi(r).trimEnd())
  pane.scrollBy(-1000)
  draw()
  pane.scrollBy(40)
  let rows = draw()
  let y = pane.padding + pane.layout.findIndex((r) => r.block === ran && r.line === 0)
  for (let i = 0; i < 40 && (y < 1 || y >= 12); i++) {
    pane.scrollBy(y < 1 ? -1 : 1)
    rows = draw()
    y = pane.padding + pane.layout.findIndex((r) => r.block === ran && r.line === 0)
  }
  expect(rows[0]).toBe("› question")
  expect(rows[y]).toStartWith("├─▸ Ran bun test")
  // The overlay's row is no head.
  expect(pane.rowAt(0)).toBeUndefined()
  const mouse = createMouse({
    pane,
    paneRows: () => 12,
    requestRender: () => {
      rows = draw()
    },
    showNote: () => {},
    terminal: new FakeTerminal(80, 12),
  })
  clock += 1000
  mouse.mouse(mouseEvent("press", y, 5))
  mouse.mouse(mouseEvent("release", y, 5))
  expect(ran.folding).toBe("full")
  expect(rows[y]).toStartWith("├─▾ Ran bun test")
  expect(rows[0]).toBe("› question")
})

test("the find bar's highlight lands on the text of a marked head", () => {
  const ran = tool("a", "bun test", lines(6))
  const env = makeEnv()
  const pane = new TranscriptPane()
  pane.add(ran)
  pane.render(env, 20)
  pane.find("bun")
  const drawn = pane.render(env, 20)
  const y = pane.padding + pane.layout.findIndex((r) => r.block === ran && r.line === 0)
  const row = drawn[y]!
  expect(stripAnsi(row)).toStartWith("├─▸ Ran bun test")
  // The highlight starts right before "bun", not a cell off.
  const marks = theme.findCurrent ?? theme.findMatch
  const on = marks?.("\0").split("\0")[0]
  expect(on).toBeTruthy()
  expect(row).toContain(`${on}bun`)
})
