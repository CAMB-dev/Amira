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
      await waitFor(() => app.live().includes("enter run"), "the list")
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
      expect(rows[top + 3]).toStartWith("  tab complete · enter run · esc close")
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
