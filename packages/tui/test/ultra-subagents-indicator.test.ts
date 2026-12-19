// Ultra sub-agents mode at the composer: its item after model · mode in the bottom border while
// it is on, shortened where narrow, and one shimmer pass along the border when it turns on.
import { expect, test } from "bun:test"
import { defineTool, textResult } from "@amira/api"
import { Agent } from "@amira/core"
import { resolveShimmer } from "@amira/host"
import { createTheme, stripAnsi, visibleWidth } from "@amira/tui-kit"
import ascii from "../../cli/themes/ascii.json"
import { plain } from "../../tui-kit/test/context.ts"
import { configureShimmer, SHIMMER_INTERVAL_MS, shimmerPass } from "../src/app/shimmer.ts"
import { ULTRA_SWEEP_MS, ultraStatusItem } from "../src/app/ultra-indicator.ts"
import { glyphs, setGlyphs } from "../src/glyphs.ts"
import { type StatusEntry, statusBorder, statusBorderLayout, statusLine } from "../src/status-bar.ts"
import { animationProbe } from "./animation-visibility-harness.ts"
import { closeImageApp, setup, testCommands, waitFor } from "./app-harness.ts"
import { focusFixture } from "./conversation-focus-fixture.ts"

const F6 = "\x1b[17~"
/** The start of a control sequence, escaped for a RegExp. */
const CSI = "\x1b\\["

const model: StatusEntry = { id: "model", align: "right", tone: "accent", priority: 40, text: "m1" }
const mode: StatusEntry = { id: "mode", align: "right", tone: "warning", priority: 41, text: "auto" }
/** A border whose only items are `label`, at the right. */
const right = (width: number, label: string) => `╰${"─".repeat(width - 5 - label.length)} ${label} ─╯`
const item = (started = 12, maxAgents = 50) => ultraStatusItem({ on: true, started, maxAgents })!
const tagged = {
  ...plain,
  theme: {
    ...plain.theme,
    accent: (s: string) => `<a>${s}</a>`,
    warning: (s: string) => `<w>${s}</w>`,
    border: (s: string) => `<b>${s}</b>`,
  },
}

test("the item: off is none; the count against the cap, or alone when there is no cap; none known, the label", () => {
  expect(ultraStatusItem({ on: false, started: 3, maxAgents: 50 })).toBeUndefined()
  expect(item(12, 50)).toMatchObject({ text: "ultra sub-agents 12/50", tone: "accent", align: "right" })
  expect(item(12, 50).shorter).toEqual(["ultra sub-agents", "ultra"])
  expect(item(7, 0).text).toBe("ultra sub-agents 7")
  expect(ultraStatusItem({ on: true, maxAgents: 50 })).toMatchObject({
    text: "ultra sub-agents",
    shorter: ["ultra"],
  })
})

test("in the border after model · mode, in the accent colour, the rules and other tones as before", () => {
  const line = statusBorder([model, mode, item()], 60, tagged)
  expect(line).toBe(
    `<b>╰─</b><b>${"─".repeat(20)}</b> <a>m1</a> · <w>auto</w> · <a>ultra sub-agents 12/50</a> <b>─╯</b>`,
  )
  expect(visibleWidth(stripAnsi(line).replace(/<\/?[abw]>/g, ""))).toBe(60)
})

test("narrowing, it drops the count, then becomes `ultra`, then goes; model · mode never give way", () => {
  const items = [model, mode, item()]
  const at = (width: number) => statusBorder(items, width, plain)
  const without = (width: number) => statusBorder([model, mode], width, plain)
  expect(at(41)).toBe(right(41, "m1 · auto · ultra sub-agents 12/50"))
  expect(at(40)).toBe(right(40, "m1 · auto · ultra sub-agents"))
  expect(at(35)).toBe(right(35, "m1 · auto · ultra sub-agents"))
  expect(at(34)).toBe(right(34, "m1 · auto · ultra"))
  expect(at(24)).toBe(right(24, "m1 · auto · ultra"))
  expect(at(23)).toBe(without(23))
  expect(at(23)).toBe(right(23, "m1 · auto"))
  // At every width model · mode show exactly as they would without it.
  for (let width = 6; width <= 80; width++) {
    const line = at(width)
    expect([width, visibleWidth(line)]).toEqual([width, width])
    const base = statusBorderLayout([model, mode], width, plain).hits
    const hits = statusBorderLayout(items, width, plain).hits
    for (const hit of base) expect(hits.find((h) => h.id === hit.id)?.width).toBe(hit.width)
    // Shown, it is never cut: one of its three texts whole.
    const shown = hits.find((h) => h.id === "ultra-subagents")
    if (shown) expect([22, 16, 5]).toContain(shown.width)
  }
  // On a status row of its own (an unframed composer) the same steps apply.
  expect(statusLine(items, 40, plain)).toEqual([`${" ".repeat(6)}m1 · auto · ultra sub-agents 12/50`])
  expect(statusLine(items, 30, plain)).toEqual([`${" ".repeat(2)}m1 · auto · ultra sub-agents`])
  expect(statusLine(items, 25, plain)).toEqual([`${" ".repeat(8)}m1 · auto · ultra`])
})

test("it outranks other extensions' items, not the ones level with or above it", () => {
  const ext: StatusEntry = { id: "ext", align: "left", tone: "muted", priority: 0, text: "branch-name" }
  const pinned: StatusEntry = { id: "pinned", align: "left", tone: "muted", priority: 50, text: "pinned" }
  expect(statusBorder([ext, model, mode, item()], 41, plain)).toBe(
    right(41, "m1 · auto · ultra sub-agents 12/50"),
  )
  const kept = statusBorder([pinned, model, mode], 44, plain)
  expect(kept).toStartWith("╰ pinned ─")
  expect(statusBorder([pinned, model, mode, item()], 44, plain)).toBe(
    `╰ pinned ${"─".repeat(3)} m1 · auto · ultra sub-agents ─╯`,
  )
})

test("ASCII glyphs: the separators and frame follow the theme's glyphs", () => {
  const before = { ...glyphs }
  try {
    setGlyphs(ascii.glyphs)
    const line = statusBorder([model, mode, item()], 50, { ...plain, glyphs: ascii.glyphs })
    expect(line).not.toMatch(/[^\p{ASCII}]/u)
    expect(line).toContain(` m1 ${glyphs.separator} auto ${glyphs.separator} ultra sub-agents 12/50 `)
  } finally {
    setGlyphs(before)
  }
})

for (const themeVariant of ["dark", "light"] as const) {
  test(`${themeVariant}: the item takes the theme's accent; a shimmer pass restyles only the cells it lights`, () => {
    const theme = createTheme({ env: {}, colorDepth: "truecolor", themeVariant })
    configureShimmer(theme, resolveShimmer({ preset: "soft" }))
    const ctx = { ...plain, color: true, theme }
    const items = [model, mode, item()]
    const still = statusBorder(items, 60, ctx)
    expect(still).toContain(theme.accent("ultra sub-agents 12/50"))
    // Without a pass, the border is as it was; mid-pass some cells change, the text stays.
    expect(statusBorderLayout(items, 60, ctx, undefined).line).toBe(still)
    const mid = statusBorderLayout(items, 60, ctx, shimmerPass(ctx, 60, 0.5)).line
    expect(mid).not.toBe(still)
    expect(stripAnsi(mid)).toBe(stripAnsi(still))
    // Before it starts and after it ends, no cell is lit.
    expect(statusBorderLayout(items, 60, ctx, shimmerPass(ctx, 60, 0)).line).toBe(still)
    expect(statusBorderLayout(items, 60, ctx, shimmerPass(ctx, 60, 1)).line).toBe(still)
    // With the shimmer off, or no colour, there is no pass.
    const off = createTheme({ env: {}, colorDepth: "truecolor", themeVariant })
    configureShimmer(off, resolveShimmer("off"))
    expect(shimmerPass({ ...ctx, theme: off }, 60, 0.5)).toBeUndefined()
    expect(shimmerPass({ ...ctx, color: false }, 60, 0.5)).toBeUndefined()
  })
}

const border = (lines: string[]) => lines.find((r) => r.startsWith("╰"))
/** Shimmer intervals live now. */
const shimmerTimers = (probe: ReturnType<typeof animationProbe>) => probe.sample().intervals

test("off, the border is as before", async () => {
  const app = await setup([], { cols: 80, rows: 20, commands: testCommands([]), ultra: {} })
  try {
    await waitFor(() => app.live().includes("shift+tab mode"), "idle hint")
    expect(border(app.screen.lines)).toBe(right(80, "m1 · auto"))
    expect(app.terminal.output).not.toContain("ultra")
  } finally {
    await closeImageApp(app)
  }
})

test("on from the start (the flag), the item is there with no animation", async () => {
  const probe = animationProbe()
  try {
    const app = await setup([], {
      cols: 80,
      rows: 20,
      commands: testCommands([]),
      ultra: { on: true },
      // As the CLI hands it over: the event from before the UI subscribed.
      startupEvents: [
        {
          type: "subagents.ultra.changed",
          data: { on: true, by: { kind: "flag" } as const, maxDepth: 3, maxConcurrent: 16, maxAgents: 50 },
          sessionId: "s",
          ts: Date.now(),
        } as never,
      ],
    })
    try {
      await waitFor(() => app.live().includes("shift+tab mode"), "idle hint")
      expect(border(app.screen.lines)).toBe(right(80, "m1 · auto · ultra sub-agents 0/50"))
      // In the accent colour the model name has, not the muted label's.
      expect(app.terminal.output).toMatch(
        new RegExp(`(${CSI}[\\d;]+m)m1${CSI}39m.*\\1ultra sub-agents 0/50${CSI}39m`),
      )
      await Bun.sleep(SHIMMER_INTERVAL_MS * 4)
      expect(shimmerTimers(probe)).toBe(0)
    } finally {
      await closeImageApp(app)
    }
  } finally {
    probe.restore()
  }
})

test("turned on mid-session: one pass along the border, about a second, then the item alone and no timer", async () => {
  const probe = animationProbe()
  try {
    const app = await setup([], { cols: 80, rows: 20, commands: testCommands([]), ultra: {} })
    try {
      await waitFor(() => app.live().includes("shift+tab mode"), "idle hint")
      const before = app.terminal.output.length
      const wakes = probe.sample().wakes
      const started = Date.now()
      app.ultra!.set(true, { kind: "user" })
      await waitFor(() => shimmerTimers(probe) === 1, "the pass starts")
      await waitFor(() => border(app.screen.lines)?.includes("ultra sub-agents 0/50") === true, "the item")
      await waitFor(() => shimmerTimers(probe) === 0, "the pass ends", ULTRA_SWEEP_MS + 1000)
      const took = Date.now() - started
      expect(took).toBeGreaterThanOrEqual(ULTRA_SWEEP_MS)
      expect(took).toBeLessThan(ULTRA_SWEEP_MS + 800)
      // It drew frames while it passed, each with the same text.
      expect(probe.sample().wakes - wakes).toBeGreaterThan(10)
      const frames = app.terminal.output.slice(before)
      const borders = new Set(
        frames.split(new RegExp(`\\r?\\n|${CSI}\\d+;\\d+H`)).filter((s) => stripAnsi(s).startsWith("╰")),
      )
      expect(borders.size).toBeGreaterThan(3)
      // Then nothing more is drawn: no timer, and the screen keeps the plain item.
      const after = app.terminal.output.length
      await Bun.sleep(SHIMMER_INTERVAL_MS * 4)
      expect(app.terminal.output.length).toBe(after)
      expect(border(app.screen.lines)).toBe(right(80, "m1 · auto · ultra sub-agents 0/50"))
      // Typing went on throughout: the composer keeps focus.
      app.terminal.send("hi")
      await waitFor(() => app.live().includes("│ › hi"), "typed text")
      // Off: the item goes at once.
      app.ultra!.set(false, { kind: "user" })
      await waitFor(() => border(app.screen.lines) === right(80, "m1 · auto"), "the item goes")
    } finally {
      await closeImageApp(app)
    }
  } finally {
    probe.restore()
  }
})

test("with the shimmer off, turning it on shows the item and nothing moves", async () => {
  const probe = animationProbe()
  try {
    const app = await setup([], {
      cols: 80,
      rows: 20,
      commands: testCommands([]),
      ultra: {},
      settings: { shimmer: "off" },
    })
    try {
      await waitFor(() => app.live().includes("shift+tab mode"), "idle hint")
      app.ultra!.set(true, { kind: "user" })
      await waitFor(() => border(app.screen.lines)?.includes("ultra sub-agents 0/50") === true, "the item")
      await Bun.sleep(SHIMMER_INTERVAL_MS * 4)
      expect(shimmerTimers(probe)).toBe(0)
    } finally {
      await closeImageApp(app)
    }
  } finally {
    probe.restore()
  }
})

test("stop turns it off at once; quitting mid-pass leaves no timer", async () => {
  const probe = animationProbe()
  try {
    const app = await setup([], { cols: 80, rows: 20, commands: testCommands([]), ultra: {} })
    await waitFor(() => app.live().includes("shift+tab mode"), "idle hint")
    app.ultra!.set(true, { kind: "user" })
    await waitFor(() => shimmerTimers(probe) === 1, "the pass starts")
    app.ultra!.stop({ kind: "user" })
    await waitFor(() => !border(app.screen.lines)?.includes("ultra"), "the item goes")
    await waitFor(() => shimmerTimers(probe) === 0, "the pass ends with it")
    app.ultra!.set(true, { kind: "user" })
    await waitFor(() => shimmerTimers(probe) === 1, "a second pass")
    await closeImageApp(app)
    expect(shimmerTimers(probe)).toBe(0)
  } finally {
    probe.restore()
  }
})

test("the count follows sub-agents started since it was turned on", async () => {
  const app = await setup(
    [{ toolCalls: [{ name: "delegate", args: {} }] }, { text: "one" }, { text: "two" }, { text: "done" }],
    { cols: 80, rows: 20, commands: testCommands([]), ultra: { settings: { maxAgents: 0 } } },
  )
  try {
    app.agent.tools.register(
      defineTool({
        name: "delegate",
        description: "",
        parameters: {},
        execute: async (_p, ctx) => {
          const kids = ["a", "b"].map((title) =>
            ctx.session!.spawn!({ role: "explorer", title, prompt: title }),
          )
          await Promise.all(kids.map((k) => k.result()))
          return textResult("ok")
        },
      }),
      "test",
    )
    await waitFor(() => app.live().includes("shift+tab mode"), "idle hint")
    app.ultra!.set(true, { kind: "user" })
    await waitFor(
      () => border(app.screen.lines)?.includes("ultra sub-agents 0 ─╯") === true,
      "no cap: count only",
    )
    app.terminal.send("go\r")
    await app.shows("done")
    await app.idle()
    await waitFor(() => border(app.screen.lines)?.includes("ultra sub-agents 2 ─╯") === true, "two started")
  } finally {
    await closeImageApp(app)
  }
})

test("main session only: a focused conversation's border has none; back on main, and after a switch (/clear, /resume), it is there", async () => {
  const s = await focusFixture("fullscreen", [], "/work/design", { cols: 80, ultra: { on: true } })
  try {
    await waitFor(() => border(s.screen.lines)?.includes("ultra sub-agents 0/50") === true, "on at start")
    s.terminal.send("/design\r")
    await waitFor(() => s.live().includes("Design · fixture"), "owned focus")
    await waitFor(() => !border(s.screen.lines)?.includes("ultra"), "not on the conversation's border")
    s.terminal.send(F6)
    await waitFor(() => border(s.screen.lines)?.includes("ultra sub-agents 0/50") === true, "back on main")
    // A new conversation (/clear, /resume): the mode is the session's, so the item stays.
    const next = new Agent({
      ai: s.ai,
      model: s.ai.model("mock/m1"),
      cwd: "/work/proj",
      systemPrompt: "",
      bus: s.bus,
    })
    s.commands!.switchTo(next)
    await s.bus.flush()
    await Bun.sleep(SHIMMER_INTERVAL_MS * 2)
    expect(border(s.screen.lines)).toBe(right(80, "m1 · auto · ultra sub-agents 0/50"))
    // Turned off in the new one, it goes.
    s.ultra!.set(false, { kind: "user" })
    await waitFor(() => border(s.screen.lines) === right(80, "m1 · auto"), "off after the switch")
  } finally {
    s.context()?.unfocusConversation?.()
    await s.conversation.release()
    await closeImageApp(s)
  }
})

test("without the controller's state, the item follows the events and has no count", async () => {
  const changed = (on: boolean) => ({
    on,
    by: { kind: "user" } as const,
    maxDepth: 3,
    maxConcurrent: 16,
    maxAgents: 50,
  })
  const app = await setup([], {
    cols: 80,
    rows: 20,
    commands: testCommands([]),
    startupEvents: [
      { type: "subagents.ultra.changed", data: changed(true), sessionId: "s", ts: Date.now() } as never,
    ],
  })
  try {
    await waitFor(() => border(app.screen.lines) === right(80, "m1 · auto · ultra sub-agents"), "on at start")
    app.bus.emit("subagents.ultra.changed", changed(false), { sessionId: app.agent.sessionId })
    await waitFor(() => border(app.screen.lines) === right(80, "m1 · auto"), "off")
  } finally {
    await closeImageApp(app)
  }
})
