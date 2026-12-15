import { expect, test } from "bun:test"
import { createTheme, defaultTheme, stripAnsi, visibleWidth, wrapText } from "@amira/tui-kit"
import { type BlockEnv, CommandBlock, renderCommandCard } from "../src/blocks.ts"
import { setGlyphs } from "../src/glyphs.ts"
import { sliceCells } from "../src/text-selection.ts"

const lightTheme = createTheme({ theme: "light", colorDepth: "truecolor", env: {}, platform: "linux" })

const makeEnv = (width = 120, theme = lightTheme): BlockEnv => ({
  theme,
  width,
  now: Date.now(),
  spinner: "⠋",
  detail: "collapsed",
  hyperlinks: false,
  presenters: undefined,
  nodes: new Map(),
})

const COST_TEXT = [
  "Session cost by model:",
  "dpsk-uf/deepseek/deepseek-v4.1-flash-ultrafast                   89 replies  in 2.9M (98% cached)  out 54k  price unknown",
  "dpsk-uf/deepseek/deepseek-v4.1-flash-ultrafast (session title)   1 request   in 1.2k               out 64   price unknown",
  "dpsk-uf/deepseek/deepseek-v4.1-flash-ultrafast (prompt-suggest)  1 request   in 54k                out 80   price unknown",
  "total                                                                        in 3.0M (96% cached)  out 54k  price unknown",
  "Models without known prices are not counted.",
].join("\n")

const STATUS_TEXT = [
  "Model        ui-walk/main",
  "Provider     ui-walk (openai-chat, http://127.0.0.1:59712/v1)",
  "Session      s_2e768f55",
  "Shell        bash",
].join("\n")

test("silent command without output renders as a plain muted echo", () => {
  const block = new CommandBlock("/dashboard")
  expect(block.hasOutput).toBe(false)
  const rows = block.lines(makeEnv(100))
  expect(rows.map(stripAnsi)).toEqual(["› /dashboard"])
  expect(block.copyText()).toBe("/dashboard")
})

test("/usage upgrades into a titled hairline card with column headers, total divider, and muted footnote", () => {
  const block = new CommandBlock("/usage")
  block.appendOutput("info", COST_TEXT)
  const rows = block.lines(makeEnv(130))
  const plain = rows.map(stripAnsi)

  // Every row has identical display width and stays within the viewport.
  const widths = new Set(rows.map(visibleWidth))
  expect(widths.size).toBe(1)
  expect([...widths][0]!).toBeLessThanOrEqual(130)

  // Promoted title sits inside the top border.
  expect(plain[0]).toStartWith("╭─ /usage · Session cost by model ")
  expect(plain[0]).toEndWith("╮")
  expect(plain.at(-1)).toStartWith("╰")
  expect(plain.at(-1)).toEndWith("╯")

  // Column headers, rules, total row, and trailing footnote all appear cleanly inside the frame.
  expect(
    plain.some(
      (l) => l.includes("Model") && l.includes("Calls") && l.includes("Input") && l.includes("Cost"),
    ),
  ).toBe(true)
  expect(plain.some((l) => l.includes("┄┄┄"))).toBe(true)
  expect(plain.some((l) => l.includes("total") && l.includes("in 3.0M (96% cached)"))).toBe(true)
  expect(plain.some((l) => l.includes("Models without known prices are not counted."))).toBe(true)

  // Provider prefix and "price unknown" use subdued tokens instead of full-contrast text.
  const modelRow = rows.find((r) => stripAnsi(r).includes("89 replies"))!
  expect(modelRow).toContain(lightTheme.muted("dpsk-uf/deepseek/"))
  expect(modelRow).toContain(lightTheme.dim("price unknown"))
})

test("copyRows strips outer frame borders and rules while keeping inner text clean", () => {
  const block = new CommandBlock("/usage")
  block.appendOutput("info", COST_TEXT)
  const rows = block.lines(makeEnv(130))
  const plain = rows.map(stripAnsi)
  const copy = block.copyRows(plain, rows)

  // Top border, header rule, total rule, and bottom border are skipped.
  expect(copy[0]?.skip).toBe(true)
  expect(copy.at(-1)?.skip).toBe(true)

  const copied = copy
    .map((c, i) => (c.skip ? undefined : sliceCells(plain[i]!, c.from, c.to ?? Number.POSITIVE_INFINITY)))
    .filter((s): s is string => s !== undefined)
  for (const line of copied) {
    expect(line).not.toContain("╭")
    expect(line).not.toContain("╰")
    expect(line).not.toContain("│")
    expect(line).not.toContain("┄")
  }
  expect(copied.some((l) => l.includes("deepseek-v4.1-flash-ultrafast"))).toBe(true)
  expect(copied.some((l) => l.includes("Models without known prices are not counted."))).toBe(true)
})

test("multi-section /help keeps section headings inside the card and highlights slash commands", () => {
  const helpText = [
    "Commands:",
    "/usage    Show token usage and cost breakdown by model",
    "/status   Show the model, session and context",
    "",
    "Keys:",
    "ctrl+o    Toggle tool detail",
    "esc       Stop the turn",
  ].join("\n")
  const rows = renderCommandCard("/help", [{ level: "info", text: helpText }], lightTheme, 100)
  const plain = rows.map(stripAnsi)

  expect(plain[0]).toStartWith("╭─ /help ─")
  // Section titles: heading colour, bold, no colon.
  expect(plain.some((l) => l.includes("│ Commands "))).toBe(true)
  expect(plain.some((l) => l.includes("│ Keys "))).toBe(true)
  expect(plain.some((l) => l.includes("Commands:"))).toBe(false)
  expect(rows.some((r) => r.includes(lightTheme.heading!("Keys")))).toBe(true)
  const costLine = rows.find((r) => stripAnsi(r).includes("/usage"))!
  expect(costLine).toContain(lightTheme.command("/usage"))
  // Key names are bold, not muted.
  const keyLine = rows.find((r) => stripAnsi(r).includes("ctrl+o"))!
  expect(keyLine).not.toContain(lightTheme.muted("ctrl+o"))
  expect(keyLine).toContain(lightTheme.fg2("ctrl+o"))
  expect(keyLine).toContain("\u001b[1m")
})

test("error and warning cards keep red on the mark, title and border; the body is normal text", () => {
  const errRows = renderCommandCard(
    "/help foo",
    [{ level: "error", text: 'Unknown command "/foo".\nRun /help to list all commands.\nOr ask for one.' }],
    lightTheme,
    90,
  )
  expect(stripAnsi(errRows[0]!)).toStartWith("╭─ ✗ /help foo ")
  expect(errRows[0]).toContain(lightTheme.error("╭─"))
  expect(errRows[1]).toContain(lightTheme.text('Unknown command "'))
  expect(errRows[1]).not.toContain(lightTheme.error("Unknown"))
  // Commands named in the recovery hint are in accent.
  expect(errRows[2]).toContain(lightTheme.accent("/help"))

  const warnRows = renderCommandCard(
    "/prune",
    [{ level: "warning", text: "Nothing to delete.\nThe session has no saved outputs.\nTry later." }],
    lightTheme,
    90,
  )
  expect(stripAnsi(warnRows[0]!)).toContain("/prune")
  expect(warnRows[0]).toContain(lightTheme.warning("╭─"))
  expect(warnRows[1]).toContain(lightTheme.text("Nothing to delete."))
})

test("narrow widths shrink the model column without overflowing and tiny widths degrade cleanly", () => {
  const narrow = renderCommandCard("/usage", [{ level: "info", text: COST_TEXT }], lightTheme, 80)
  for (const row of narrow) expect(visibleWidth(row)).toBeLessThanOrEqual(80)

  const tiny = renderCommandCard("/status", [{ level: "info", text: "one\ntwo\nthree" }], defaultTheme, 14)
  expect(tiny.map(stripAnsi)).toEqual(["› /status", "└ one", "  two", "  three"])
  // A short result stays one line, the command still whole.
  const short = renderCommandCard("/status", [{ level: "info", text: "ok" }], defaultTheme, 14)
  expect(short.map(stripAnsi)).toEqual(["  /status · ok"])
})

test("multi-line cards span the whole width so every right edge lines up", () => {
  for (const width of [158, 98, 62]) {
    const status = renderCommandCard("/status", [{ level: "info", text: STATUS_TEXT }], lightTheme, width)
    const cost = renderCommandCard("/usage", [{ level: "info", text: COST_TEXT }], lightTheme, width)
    for (const row of [...status, ...cost]) expect(visibleWidth(row)).toBe(width)
  }
})

test("one- and two-line results are one quiet line with the command in accent", () => {
  const rows = renderCommandCard(
    "/settings",
    [{ level: "info", text: "Settings saved — Live panels: float" }],
    lightTheme,
    100,
  )
  expect(rows.map(stripAnsi)).toEqual(["  /settings · Settings saved — Live panels: float"])
  expect(rows[0]).toContain(lightTheme.accent("/settings"))
  expect(rows[0]).toContain(lightTheme.muted("Settings saved — Live panels: float"))

  // Empty states are muted too.
  const empty = renderCommandCard("/agents", [{ level: "info", text: "No sub-agents yet." }], lightTheme, 100)
  expect(empty[0]).toContain(lightTheme.muted("No sub-agents yet."))

  const two = renderCommandCard(
    "/model",
    [{ level: "info", text: "Model: a/b\nThinking: high" }],
    lightTheme,
    100,
  )
  expect(two.map(stripAnsi)).toEqual(["  /model · Model: a/b", "           Thinking: high"])

  // Three lines get a card.
  const three = renderCommandCard("/model", [{ level: "info", text: "a\nb\nc" }], lightTheme, 100)
  expect(stripAnsi(three[0]!)).toStartWith("╭─ /model ")

  // Two aligned column lines are structure: a card.
  const table = renderCommandCard("/x", [{ level: "info", text: "Model  a/b\nShell  bash" }], lightTheme, 100)
  expect(stripAnsi(table[0]!)).toStartWith("╭─ /x ")
})

test("a one-line error is unboxed: red mark and command, the message in the normal foreground", () => {
  const rows = renderCommandCard(
    "/foo",
    [{ level: "error", text: "Unknown command /foo. Type /help to list the commands." }],
    lightTheme,
    100,
  )
  expect(rows.map(stripAnsi)).toEqual(["✗ /foo · Unknown command /foo. Type /help to list the commands."])
  expect(rows[0]).toContain(lightTheme.error("✗"))
  expect(rows[0]).toContain(lightTheme.text("Unknown command "))
  expect(rows[0]).toContain(lightTheme.accent("/help"))
  const block = new CommandBlock("/foo")
  block.appendOutput("error", "Unknown command /foo.")
  const lines = block.lines(makeEnv(100))
  const plain = lines.map(stripAnsi)
  const copy = block.copyRows(plain, lines)
  expect(sliceCells(plain[0]!, copy[0]!.from, Number.POSITIVE_INFINITY)).toBe("Unknown command /foo.")
  const search = block.searchRows(plain, lines)
  expect(sliceCells(plain[0]!, search[0]!.from, Number.POSITIVE_INFINITY)).toStartWith("/foo · ")
})

test("prose with two spaces is not a table and keeps its indent", () => {
  const text = [
    "Could not open the file.",
    "Error:  could not open x",
    "    indented  detail here",
    "Done.",
  ].join("\n")
  const rows = renderCommandCard("/open", [{ level: "info", text }], lightTheme, 80).map(stripAnsi)
  expect(rows).toContain(`│ ${"Error:  could not open x".padEnd(76)} │`)
  expect(rows).toContain(`│ ${"    indented  detail here".padEnd(76)} │`)
  // No table, so the last line is not a muted footnote set off by a blank row.
  expect(rows.at(-2)).toBe(`│ ${"Done.".padEnd(76)} │`)
})

test("a footnote is set off only after a real table", () => {
  const text = ["Model  a/b", "Shell  bash", "Run /status for more."].join("\n")
  const rows = renderCommandCard("/x", [{ level: "info", text }], lightTheme, 60)
  const plain = rows.map(stripAnsi)
  expect(plain.at(-3)).toBe(`│${" ".repeat(58)}│`)
  expect(rows.at(-2)).toContain(lightTheme.muted("Run /status for more."))
})

test("right-aligned number columns of different widths still make one table (/context)", () => {
  // As extensions/commands' contextReport prints it: table(rows, ["left", "right", "right"]).
  const text = [
    "Context window: 128k tokens; ~119k free.",
    "System prompt              ~261   0%",
    "Tool definitions (12)     ~4.2k   3%",
    "User messages (3)           ~48   0%",
    "Assistant messages (2)   ~1,830   1%",
    "Tool results (1)        ~2.950k   2%",
    "Total (estimated)        ~9.29k   7%",
    "Estimates count about four characters per token.",
  ].join("\n")
  const rows = renderCommandCard("/context", [{ level: "info", text }], lightTheme, 80)
  // Every label is a muted key cell: one table, no row left as prose.
  for (const label of ["System prompt", "Tool definitions (12)", "User messages (3)", "Total (estimated)"])
    expect(rows.some((r) => r.includes(lightTheme.muted(label)))).toBe(true)
  // The footnote follows a table: set off by a blank row and muted.
  const plain = rows.map(stripAnsi)
  expect(plain.at(-3)).toBe(`│${" ".repeat(78)}│`)
  expect(rows.at(-2)).toContain(lightTheme.muted("Estimates count about four characters per token."))
  // A two-row right-aligned table counts too.
  const two = renderCommandCard(
    "/x",
    [{ level: "info", text: "a    ~261   0%\nbb  ~4.2k  12%" }],
    lightTheme,
    80,
  )
  expect(stripAnsi(two[0]!)).toStartWith("╭─ /x ")
})

test("prose with two spaces before a table stays prose, the table stays a table", () => {
  const text = ["Error:  could not open x", "Model    a/b", "Shell    bash", "Done."].join("\n")
  const rows = renderCommandCard("/x", [{ level: "info", text }], lightTheme, 60)
  const plain = rows.map(stripAnsi)
  expect(plain).toContain(`│ ${"Error:  could not open x".padEnd(56)} │`)
  expect(rows.some((r) => r.includes(lightTheme.muted("Model")))).toBe(true)
  expect(rows.at(-2)).toContain(lightTheme.muted("Done."))
})

test("long unaligned two-space output renders in linear time", () => {
  // Rows of two and four columns: never a table, however the run is cut.
  const line = (n: number) => (n % 2 ? "a  b" : "a  b  c  d")
  const time = (count: number) => {
    const text = Array.from({ length: count }, (_, n) => line(n)).join("\n")
    const start = performance.now()
    const rows = renderCommandCard("/log", [{ level: "info", text }], lightTheme, 100)
    expect(rows.length).toBe(count + 2)
    return performance.now() - start
  }
  time(500) // warm up
  const small = time(1000)
  const large = time(4000)
  // Quadratic re-checking made four times the lines cost about sixteen times as much.
  expect(large).toBeLessThan(Math.max(small, 5) * 9)
})

test("an unboxed result on its own row copies without a blank first row", () => {
  const block = new CommandBlock("/settings tui.panelLayout float extra args long")
  block.appendOutput("info", "x".repeat(58))
  const lines = block.lines(makeEnv(64))
  const plain = lines.map(stripAnsi)
  expect(plain.length).toBe(2)
  const copy = block.copyRows(plain, lines)
  expect(copy[0]!.skip).toBe(true)
  expect(sliceCells(plain[1]!, copy[1]!.from, Number.POSITIVE_INFINITY)).toBe("x".repeat(58))
})

test("a long key in the stacked two-column fallback keeps every wrapped part", () => {
  const key = "a-very-long-key-name-that-cannot-fit-beside-its-value"
  const text = [`${key}  value one`, `${"short".padEnd(key.length)}  value two`].join("\n")
  const rows = renderCommandCard("/x", [{ level: "info", text }], lightTheme, 40)
  const plain = rows.map(stripAnsi).join("\n")
  expect(plain.replace(/[│\s]/g, "")).toContain(key)
  for (const row of rows) expect(visibleWidth(row)).toBe(40)
  // Each wrapped part of the key stays muted, the way a whole key would be.
  const parts = wrapText(key, 36)
  expect(parts.length).toBeGreaterThan(1)
  for (const part of parts) expect(rows.some((r) => r.includes(lightTheme.muted(part)))).toBe(true)
})

test("a promoted title that does not fit in the border leads the body instead of vanishing", () => {
  const text = ["Session cost by model:", "a  1", "b  2", "c  3"].join("\n")
  const rows = renderCommandCard("/a-rather-long-command-name", [{ level: "info", text }], lightTheme, 30)
  const plain = rows.map(stripAnsi)
  expect(plain.join("\n")).toContain("Session cost by model")
  for (const row of rows) expect(visibleWidth(row)).toBe(30)
})

test("mixed-level cards mark each entry on its own first row", () => {
  const rows = renderCommandCard(
    "/x",
    [
      { level: "info", text: "Loaded 3 things." },
      { level: "error", text: "Name  Status\nfoo   broken\nbar   broken" },
    ],
    lightTheme,
    60,
  )
  const plain = rows.map(stripAnsi)
  const at = plain.findIndex((l) => l.includes("Name"))
  expect(plain[at]).toStartWith("│ ✗ Name")
  expect(plain[at + 1]).toStartWith("│   foo")
  expect(plain.filter((l) => l.includes("✗"))).toHaveLength(2) // the title and the error entry
})

test("a multi-line command reads as one line in the border", () => {
  const rows = renderCommandCard("/model\nfoo", [{ level: "info", text: "a\nb\nc" }], lightTheme, 60)
  expect(stripAnsi(rows[0]!)).toStartWith("╭─ /model foo ─")
})

test("CRLF output adds no blank rows", () => {
  const rows = renderCommandCard("/x", [{ level: "info", text: "one\r\ntwo\r\nthree" }], lightTheme, 40)
  expect(rows.map(stripAnsi).slice(1, -1)).toEqual([
    `│ ${"one".padEnd(36)} │`,
    `│ ${"two".padEnd(36)} │`,
    `│ ${"three".padEnd(36)} │`,
  ])
})

test("CJK and emoji cells keep every row at the card width", () => {
  const text = ["名前    値の説明", "模型    深度求索 🚀 快速", "⚠️ 警告  emoji with VS16", "end  done"].join(
    "\n",
  )
  const rows = renderCommandCard("/状态", [{ level: "info", text }], lightTheme, 50)
  for (const row of rows) expect(visibleWidth(row)).toBe(50)
  const unboxed = renderCommandCard("/状态", [{ level: "info", text: "你好 🚀 世界" }], lightTheme, 50)
  expect(unboxed.map(stripAnsi)).toEqual(["  /状态 · 你好 🚀 世界"])
})

test("searchRows covers the header label and the inner text, not the frame", () => {
  const block = new CommandBlock("/status")
  block.appendOutput("info", STATUS_TEXT)
  const lines = block.lines(makeEnv(80))
  const plain = lines.map(stripAnsi)
  const rows = block.searchRows(plain, lines)
  expect(sliceCells(plain[0]!, rows[0]!.from, rows[0]!.to ?? Number.POSITIVE_INFINITY)).toBe("/status")
  expect(rows.at(-1)?.skip).toBe(true)
  const model = plain.findIndex((l) => l.includes("Model"))
  expect(sliceCells(plain[model]!, rows[model]!.from, rows[model]!.to ?? Number.POSITIVE_INFINITY)).toBe(
    "Model     ui-walk/main",
  )
})

test("/help puts each usage on a muted row under its command and wraps descriptions", () => {
  const text = [
    "Commands:",
    `/agents [<n>|<id>|view [<n>|<id>]|stop <n>|<id>]  ${"List and manage the sub-agents of this session. ".repeat(3).trim()}`,
    "/quit (/exit, /q)                                 Leave Amira",
    "",
    "Keys:",
    "esc  Cancel",
  ].join("\n")
  const rows = renderCommandCard("/help", [{ level: "info", text }], lightTheme, 80)
  const plain = rows.map(stripAnsi)
  const at = plain.findIndex((l) => l.includes("/agents"))
  expect(plain[at]).toMatch(/^│ \/agents {12}List and manage/)
  expect(plain[at]).not.toContain("[<n>")
  // The description wraps under itself, never truncated.
  expect(plain.join("\n")).not.toContain("…")
  expect(plain[at + 1]).toMatch(/^│ {20}\S/)
  const usage = plain.findIndex((l) => l.includes("[<n>|<id>|view"))
  expect(usage).toBeGreaterThan(at)
  expect(plain[usage]).toStartWith("│   [<n>|<id>|view")
  expect(rows[usage]).toContain(lightTheme.muted("[<n>|<id>|view [<n>|<id>]|stop <n>|<id>]"))
  expect(plain.some((l) => /^│ \/quit \(\/exit, \/q\) {2}Leave Amira/.test(l))).toBe(true)
  // An inline "Skills: …" paragraph gets the same title as the other sections.
  const skills = renderCommandCard(
    "/help",
    [{ level: "info", text: `${text}\n\nSkills: none found.` }],
    lightTheme,
    80,
  ).map(stripAnsi)
  expect(skills).toContain(`│ ${"Skills".padEnd(76)} │`)
  expect(skills).toContain(`│ ${"none found.".padEnd(76)} │`)
})

test("/tools lays out by the card's width: short sources, coloured state, hanging descriptions", () => {
  const desc =
    "Monitor a command. Batch ~1s; max one notice every 2s; pause after 200 events. Final notice on exit."
  const text = [
    "Tools (1 on, 1 off):",
    `on   monitor  builtin:tools  ${desc}`,
    "off  read     ext:ui-walk    Read a file.",
  ].join("\n")
  const rows = renderCommandCard("/tools", [{ level: "info", text }], lightTheme, 70)
  const plain = rows.map(stripAnsi)
  for (const row of rows) expect(visibleWidth(row)).toBe(70)
  expect(plain[0]).toStartWith("╭─ /tools · Tools (1 on, 1 off) ")
  expect(plain[1]).toStartWith("│ on   monitor  builtin:tools  Monitor a command.")
  // Continuation rows hang under the description column, and none is cut off.
  expect(plain[2]).toMatch(/^│ {30}\S/)
  expect(plain.join("")).not.toContain("…")
  expect(plain.join(" ").replace(/[│\s]+/g, " ")).toContain("Batch ~1s;")
  expect(rows[1]).toContain(lightTheme.success("on"))
  const off = rows.find((r) => stripAnsi(r).includes("off  read"))!
  expect(off).toContain(lightTheme.muted("off"))

  // Too narrow to keep the description beside the row: it goes under the tool's name.
  const narrow = renderCommandCard("/tools", [{ level: "info", text }], lightTheme, 50).map(stripAnsi)
  expect(narrow[1]).toBe(`│ ${"on   monitor  builtin:tools".padEnd(46)} │`)
  expect(narrow[2]).toStartWith("│      Monitor a command.")
  expect(narrow.join("")).not.toContain("…")
})

test("ASCII glyph profile renders pure ASCII borders and dividers", () => {
  try {
    setGlyphs({
      pointer: ">",
      rule: "-",
      separator: ".",
      boxTopLeft: "+",
      boxTopRight: "+",
      boxBottomLeft: "+",
      boxBottomRight: "+",
    })
    const rows = renderCommandCard("/usage", [{ level: "info", text: COST_TEXT }], defaultTheme, 130)
    const plain = rows.map(stripAnsi)
    expect(plain[0]).toStartWith("+- /usage . Session cost by model ")
    expect(plain[0]).toEndWith("+")
    expect(plain.at(-1)).toStartWith("+")
    expect(plain.at(-1)).toEndWith("+")
    for (const line of plain) expect(/^[\x20-\x7e]+$/.test(line)).toBe(true)
  } finally {
    setGlyphs()
  }
})
