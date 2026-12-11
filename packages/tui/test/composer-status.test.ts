// Composer and status area (prototype Q4 option A): the status rides in the composer's bottom
// border, the completion list opens against its top border, and an approval keeps the status
// in its own amber border.
import { expect, test } from "bun:test"
import { stripAnsi, visibleWidth } from "@amira/tui-kit"
import { plain } from "../../tui-kit/test/context.ts"
import { COMMAND_COLUMN, CommandPopup, type CompletionSource } from "../src/command-popup.ts"
import { Dialog } from "../src/dialog.ts"
import { statusBorder } from "../src/status-bar.ts"
import { closeImageApp, setup, testCommands, waitFor } from "./app-harness.ts"
import { focusFixture } from "./conversation-focus-fixture.ts"

for (const cols of [160, 100, 64]) {
  test(`at ${cols} columns model · mode end the composer's bottom border and no status row follows`, async () => {
    const app = await setup([], { cols, rows: 24, commands: testCommands([]) })
    try {
      await waitFor(() => app.live().includes("shift+tab mode"), "idle hint")
      const rows = app.screen.lines
      const bottom = rows.findIndex((r) => r.startsWith("╰"))
      expect(rows[bottom]).toBe(`╰${"─".repeat(cols - 14)} m1 · auto ─╯`)
      expect(visibleWidth(rows[bottom]!)).toBe(cols)
      // The key hint is the last row, right under the border.
      expect(bottom).toBe(rows.length - 2)
      expect(rows.at(-1)).toStartWith("  shift+tab mode")
      expect(rows.some((r) => /^ +m1 · auto$/.test(r))).toBe(false)
    } finally {
      await closeImageApp(app)
    }
  })

  test(`at ${cols} columns the command list opens on the composer's top border, first item selected`, async () => {
    const app = await setup([], { cols, rows: 24, commands: testCommands([]) })
    try {
      await waitFor(() => app.live().includes("shift+tab mode"), "idle hint")
      const before = app.screen.lines.findIndex((r) => r.startsWith("╭"))
      app.terminal.send("/")
      // The first item is marked; Enter waits for a letter, so the hint offers ↑↓ instead.
      await waitFor(() => app.live().includes("tab complete · esc close"), "the list")
      const rows = app.screen.lines
      const top = rows.findIndex((r) => r.startsWith("╭"))
      // The box does not move; the list's last item sits on its top border.
      expect(top).toBe(before)
      expect(rows[top - 1]).toMatch(/^ {4}\/\S/)
      const first = rows.findIndex((r) => r.startsWith("  › /"))
      expect(first).toBeGreaterThan(-1)
      expect(first).toBeLessThan(top)
      expect(rows.slice(first, top).every((r) => r.startsWith("  "))).toBe(true)
      // Under the box: its border with the status, then the list's keys.
      expect(rows[top + 2]).toBe(`╰${"─".repeat(cols - 14)} m1 · auto ─╯`)
      expect(rows[top + 3]).toStartWith("  ↑↓ select · tab complete · esc close")
    } finally {
      await closeImageApp(app)
    }
  })
}

test("the command column is capped so descriptions keep their room", async () => {
  const long = "[<n>|<id>|view [<n>|<id>]|stop <n>|<id>|all|worktrees]"
  const source: CompletionSource = {
    complete: () => ({
      candidates: [
        { value: "agents", description: "Show the sub-agents of this session" },
        { value: "clear", description: "Start a new session" },
      ],
    }),
    list: () => [
      { name: "agents", description: "Show the sub-agents of this session", hint: long },
      { name: "clear", description: "Start a new session" },
    ],
  }
  const popup = new CommandPopup(source, () => {})
  await popup.update("/")
  const rows = popup.render(156, plain).map(stripAnsi)
  // The name column is COMMAND_COLUMN cells after the two-cell marker gutter, then two spaces.
  const start = 2 + COMMAND_COLUMN + 2
  expect(rows[0]!.indexOf("Show the sub-agents")).toBe(start)
  expect(rows[1]!.indexOf("Start a new session")).toBe(start)
  expect(rows[0]).toStartWith("› /agents [<n>|")
  expect(rows[0]).toContain("…  Show the sub-agents of this session")
  // Argument values are not capped: a long model name stays whole.
  const args: CompletionSource = {
    complete: () => ({
      command: "model",
      candidates: [{ value: "provider/a-really-long-model-name-for-the-column", description: "big" }],
    }),
    list: () => [],
  }
  const values = new CommandPopup(args, () => {})
  await values.update("/model x")
  expect(stripAnsi(values.render(156, plain)[0]!)).toContain("a-really-long-model-name-for-the-column  big")
})

test("an approval draws the status in its own amber bottom border", () => {
  const dialog = new Dialog(
    { requestId: "a", kind: "select", title: "Allow bash?", options: ["Yes", "No"], source: "approval" },
    () => {},
  )
  const ctx = {
    ...plain,
    theme: {
      ...plain.theme,
      warning: (s: string) => `<w>${s}</w>`,
      accent: (s: string) => `<a>${s}</a>`,
    },
  }
  const items = [
    { id: "model", text: "main · edits", align: "right" as const, tone: "accent" as const, priority: 40 },
  ]
  dialog.bottomEdge = (w, c, border) => statusBorder(items, w, { ...c, theme: { ...c.theme, border } })
  for (const width of [160, 100, 64]) {
    const bottom = dialog.render(width, ctx).at(-1)!
    // Frame glyphs in the warning colour; the status keeps its own tone.
    expect(bottom).toStartWith("<w>╰─</w>")
    expect(bottom).toEndWith("<w>─╯</w>")
    expect(bottom).toContain(" <a>main</a> · edits ")
    expect(stripAnsi(bottom).replace(/<\/?[wa]>/g, "")).toBe(`╰${"─".repeat(width - 17)} main · edits ─╯`)
  }
})

const approval = (app: Awaited<ReturnType<typeof setup>>) =>
  app.bus.emit(
    "ui.request",
    { requestId: "allow", kind: "select", title: "Allow bash?", options: ["Yes", "No"], source: "approval" },
    { sessionId: app.agent.sessionId },
  )

for (const [cols, rows] of [
  [160, 24],
  [100, 24],
  [64, 24],
  [40, 24],
  [40, 14],
] as const) {
  test(`at ${cols}x${rows} a real approval carries the status in its amber border, a row clear of the screen's last cell`, async () => {
    const app = await setup([], { cols, rows, commands: testCommands([]) })
    try {
      await waitFor(() => app.live().includes("shift+tab mode"), "idle hint")
      approval(app)
      await waitFor(() => app.live().includes("Allow bash?"), "the approval")
      const lines = app.screen.lines
      const bottom = lines.findIndex((r) => r.startsWith("╰"))
      expect(lines[bottom]).toBe(`╰${"─".repeat(cols - 14)} m1 · auto ─╯`)
      // The corner is not the screen's last cell, which terminals leave undrawn.
      expect(bottom).toBe(lines.length - 2)
      expect(lines.at(-1)).toBe("")
      expect(app.live()).not.toContain("shift+tab mode")
      expect(app.terminal.output).toContain("\x1b[38;2;226;179;86m╰")
    } finally {
      await closeImageApp(app)
    }
  })
}

test("on a screen too short for a row under it, the approval keeps the last column free", async () => {
  const app = await setup([], { cols: 40, rows: 8, commands: testCommands([]) })
  try {
    await waitFor(() => app.live().includes("shift+tab mode"), "idle hint")
    approval(app)
    await waitFor(() => app.live().includes("Allow bash?"), "the approval")
    const lines = app.screen.lines
    const bottom = lines.findIndex((r) => r.startsWith("╰"))
    expect(bottom).toBe(lines.length - 1)
    expect(lines[bottom]).toBe(`╰${"─".repeat(39 - 14)} m1 · auto ─╯`)
    expect(visibleWidth(lines[bottom]!)).toBe(39)
  } finally {
    await closeImageApp(app)
  }
})

test("with the conversation bar shown, the command list sits between the bar and the composer's top border", async () => {
  const s = await focusFixture("fullscreen", [], "/work/design", { cols: 100, rows: 24 })
  try {
    s.terminal.send("/design\r")
    await waitFor(() => s.live().includes("Design · fixture"), "owned focus")
    s.terminal.send("\x1b[17~")
    await waitFor(
      () => s.live().includes("f6 switch") && s.live().includes("shift+tab mode"),
      "main with the bar",
    )
    s.terminal.send("/")
    await waitFor(() => s.live().includes("tab complete · esc close"), "the list")
    const lines = s.screen.lines
    const top = lines.findIndex((r) => r.startsWith("╭"))
    const bar = lines.findIndex((r) => r.includes("f6 switch"))
    const first = lines.findIndex((r) => r.startsWith("  › /"))
    // Bar, then the list, whose last item rests on the box's top border.
    expect(bar).toBeGreaterThan(-1)
    expect(bar).toBeLessThan(first)
    expect(lines[top - 1]).toMatch(/^ {4}\/\S/)
    expect(lines.slice(first, top).every((r) => r.startsWith("  "))).toBe(true)
    // A click on a list row still lands on that row.
    const second = lines[first + 1]!.trim()
    s.terminal.send(`\x1b[<0;6;${first + 2}M\x1b[<0;6;${first + 2}m`)
    await waitFor(() => s.screen.lines.some((r) => r.startsWith(`  › ${second}`)), "the clicked row selected")
  } finally {
    s.terminal.send("\x1b[27u")
    s.context()?.unfocusConversation?.()
    await s.conversation.release()
    await closeImageApp(s)
  }
})

for (const [cols, rows] of [
  [100, 24],
  [34, 24],
  [24, 24],
  [100, 6],
] as const) {
  test(`at ${cols}x${rows} the interrupt key shows exactly once while a turn streams`, async () => {
    const app = await setup([{ text: "x".repeat(400), delayMs: 20 }], {
      cols,
      rows,
      panels: [
        {
          id: "todo",
          render: () => [
            { kind: "muted", text: "Todos 0/3" },
            { kind: "text", text: "• one" },
            { kind: "text", text: "• two" },
            { kind: "text", text: "• three" },
          ],
        },
      ],
    })
    try {
      app.terminal.send("go\r")
      await waitFor(() => app.agent.status === "working" && app.live().includes("steer"), "streaming")
      await Bun.sleep(150)
      expect(app.live().match(/esc stop/g)).toHaveLength(1)
    } finally {
      app.agent.abort()
      await app.idle()
      await closeImageApp(app)
    }
  })
}

for (const margin of [0, 3]) {
  test(`with margin ${margin}, clicking mode or model in the composer's border cycles the mode or opens the model picker`, async () => {
    const app = await setup([], { cols: 100, rows: 24, commands: testCommands([]), settings: { margin } })
    try {
      await waitFor(() => app.live().includes("shift+tab mode"), "idle hint")
      const click = (text: string) => {
        const lines = app.screen.lines
        const y = lines.findIndex((r) => r.trimStart().startsWith("╰"))
        const x = lines[y]!.lastIndexOf(text)
        expect(x).toBeGreaterThan(0)
        app.terminal.send(`\x1b[<0;${x + 2};${y + 1}M\x1b[<0;${x + 2};${y + 1}m`)
      }
      click("auto")
      await waitFor(() => app.live().includes("m1 · edits"), "the mode cycled")
      expect(app.agent.permissions.mode).toBe("edits")
      click("m1")
      await waitFor(() => app.live().includes("deepseek/deepseek-flash"), "the model picker")
      app.terminal.send("\x1b[27u")
      await waitFor(() => !app.live().includes("deepseek/deepseek-flash"), "the picker closed")
    } finally {
      await closeImageApp(app)
    }
  })
}
