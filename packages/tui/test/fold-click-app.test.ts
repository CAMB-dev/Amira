import { expect, test } from "bun:test"
import { setup } from "./app-harness.ts"

/** A left click (press and release) at a zero-based screen cell, as the terminal reports it. */
const click = (x: number, y: number) => `\x1b[<0;${x + 1};${y + 1}M\x1b[<0;${x + 1};${y + 1}m`

for (const margin of [0, 3]) {
  test(`a click on a tool call's head folds it in the app, margin ${margin}`, async () => {
    const { terminal, screen, shows, idle, exited } = await setup(
      [{ toolCalls: [{ name: "read", args: { path: "a.ts" } }] }, { text: "Read it." }],
      { cols: 90, rows: 30, settings: { mode: "fullscreen", margin, marginRows: 1 } },
    )
    terminal.send("go\r")
    await shows("Read it.")
    await idle()
    const head = () => screen.lines.findIndex((l) => /[├└]─[▸▾] read a\.ts/.test(l))
    const y = head()
    expect(y).toBeGreaterThan(0)
    // The marker sits in the margin's next cells: the pane's left edge and top are offsets.
    const x = screen.lines[y]!.search(/[├└]/)
    expect(x).toBe(margin)
    expect(screen.lines[y]).toContain("▸ read a.ts")
    // In the margin itself, nothing happens.
    if (margin) {
      terminal.send(click(0, y))
      await idle()
      expect(screen.lines[head()]).toContain("▸ read a.ts")
    }
    terminal.send(click(x + 4, y))
    await shows("▾ read a.ts")
    await idle()
    expect(screen.text).toContain("line 2")
    terminal.send("\x03\x03")
    await exited
  })
}
