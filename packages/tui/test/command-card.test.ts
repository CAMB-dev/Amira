import { expect, test } from "bun:test"
import { createTheme, defaultTheme, stripAnsi, visibleWidth } from "@amira/tui-kit"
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

test("silent command without output renders as a plain muted echo", () => {
  const block = new CommandBlock("/dashboard")
  expect(block.hasOutput).toBe(false)
  const rows = block.lines(makeEnv(100))
  expect(rows.map(stripAnsi)).toEqual(["› /dashboard"])
  expect(block.copyText()).toBe("/dashboard")
})

test("/cost upgrades into a titled hairline card with column headers, total divider, and muted footnote", () => {
  const block = new CommandBlock("/cost")
  block.appendOutput("info", COST_TEXT)
  const rows = block.lines(makeEnv(130))
  const plain = rows.map(stripAnsi)

  // Every row has identical display width and stays within the viewport.
  const widths = new Set(rows.map(visibleWidth))
  expect(widths.size).toBe(1)
  expect([...widths][0]!).toBeLessThanOrEqual(130)

  // Promoted title sits inside the top border.
  expect(plain[0]).toStartWith("╭─ /cost · Session cost by model ")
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
  const block = new CommandBlock("/cost")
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
    "/cost     Show token usage and cost breakdown by model",
    "/status   Show the model, session and context",
    "",
    "Keys:",
    "ctrl+o    Toggle tool detail",
  ].join("\n")
  const rows = renderCommandCard("/help", [{ level: "info", text: helpText }], lightTheme, 100)
  const plain = rows.map(stripAnsi)

  expect(plain[0]).toStartWith("╭─ /help ─")
  expect(plain.some((l) => l.includes("Commands:"))).toBe(true)
  expect(plain.some((l) => l.includes("Keys:"))).toBe(true)
  const costLine = rows.find((r) => stripAnsi(r).includes("/cost"))!
  expect(costLine).toContain(lightTheme.command("/cost"))
})

test("error and warning cards use semantic border color and explicit header marker", () => {
  const errRows = renderCommandCard(
    "/help foo",
    [{ level: "error", text: 'Unknown command "/foo". Run /help to list all commands.' }],
    lightTheme,
    90,
  )
  expect(stripAnsi(errRows[0]!)).toStartWith("╭─ ✗ /help foo ")
  expect(errRows[0]).toContain(lightTheme.error("╭─"))
  expect(errRows[1]).toContain(lightTheme.error('Unknown command "/foo". Run /help to list all commands.'))

  const warnRows = renderCommandCard(
    "/prune",
    [{ level: "warning", text: "Nothing to delete." }],
    lightTheme,
    90,
  )
  expect(stripAnsi(warnRows[0]!)).toContain("/prune")
  expect(warnRows[0]).toContain(lightTheme.warning("╭─"))
})

test("narrow widths shrink the model column without overflowing and tiny widths degrade cleanly", () => {
  const narrow = renderCommandCard("/cost", [{ level: "info", text: COST_TEXT }], lightTheme, 80)
  for (const row of narrow) expect(visibleWidth(row)).toBeLessThanOrEqual(80)

  const tiny = renderCommandCard("/status", [{ level: "info", text: "ok" }], defaultTheme, 14)
  expect(tiny.map(stripAnsi)).toEqual(["› /status", "└ ok"])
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
    const rows = renderCommandCard("/cost", [{ level: "info", text: COST_TEXT }], defaultTheme, 130)
    const plain = rows.map(stripAnsi)
    expect(plain[0]).toStartWith("+- /cost . Session cost by model ")
    expect(plain[0]).toEndWith("+")
    expect(plain.at(-1)).toStartWith("+")
    expect(plain.at(-1)).toEndWith("+")
    for (const line of plain) expect(/^[\x20-\x7e]+$/.test(line)).toBe(true)
  } finally {
    setGlyphs()
  }
})
