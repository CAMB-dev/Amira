import { expect, test } from "bun:test"
import type { Agent } from "@amira/core"
import { PanelRegistry } from "@amira/host"
import { defaultTheme, type RenderContext } from "@amira/tui-kit"
import { createLivePanels } from "../src/app/live-panels.ts"

const ctx: RenderContext = { theme: defaultTheme, color: true, rows: 40 }

test("the capped dock folded for want of rows leaves the wheel to the transcript", () => {
  const panels = new PanelRegistry()
  panels.register({
    id: "todo",
    render: () => [
      { kind: "muted", text: "Todos 1/12" },
      ...Array.from({ length: 12 }, (_, i) => ({ kind: "text" as const, text: `todo item ${i + 1}` })),
    ],
  })
  const live = createLivePanels({
    panels,
    agent: () => ({ sessionId: "s", data: {} }) as unknown as Agent,
    commandSpinner: () => "",
    panelLayout: () => "float",
    keyLabel: () => undefined,
    spinNext: () => {},
    requestRender: () => {},
  })
  // The float card would cover text: the capped dock, taller than its rows, scrolls.
  expect(live.side(150, ctx)?.kind).toBe("float")
  live.dockSide()
  live.newFrame()
  expect(live.lines(150, ctx, false).lines.length).toBeGreaterThan(1)
  expect(live.scrollSide(3)).toBe(true)
  // The next frame has no rows for it: folded to its summary, it has nothing to scroll.
  live.side(150, ctx)
  live.dockSide()
  live.newFrame()
  expect(live.lines(150, ctx, true, true).lines).toHaveLength(1)
  expect(live.scrollSide(3)).toBe(false)
  // Left out altogether (no panel rows at all), the same.
  live.side(150, ctx)
  live.dockSide()
  live.newFrame()
  expect(live.scrollSide(-3)).toBe(false)
})
