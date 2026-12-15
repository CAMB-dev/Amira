import { expect, jest, test } from "bun:test"
import { emptyUsage, type SubagentInfo } from "@amira/api"
import { setup, waitFor } from "./app-harness.ts"
import { tasksHub } from "./tasks-hub-fixture.ts"

for (const mode of ["fullscreen"] as const) {
  test(`${mode}: the tasks hub sleeps on static states and animates only while one is working`, async () => {
    const active = new Set<ReturnType<typeof setInterval>>()
    const schedule = globalThis.setInterval
    const start = jest
      .spyOn(globalThis, "setInterval")
      .mockImplementation((...args: Parameters<typeof setInterval>) => {
        const timer = schedule(...args)
        active.add(timer)
        return timer
      })
    const stop = jest.spyOn(globalThis, "clearInterval")
    const activeCount = () =>
      [...active].filter((timer) => !stop.mock.calls.some(([id]) => id === timer)).length
    const child: SubagentInfo = {
      id: "child",
      parentSessionId: "main",
      depth: 1,
      role: "explorer",
      title: "Selected child",
      task: "task",
      status: "idle",
      usage: emptyUsage(),
    }
    const app = await setup([], {
      cols: 80,
      rows: 32,
      settings: { mode },
      control: { subagents: () => [child], subagentMessages: () => [] },
      extensions: [tasksHub],
    })
    app.host.setSessionControl(app.commands!.control, () => app.agent)
    try {
      app.terminal.send("/agents\r")
      await waitFor(() => app.live().includes("idle    Selected child"), "static hub")
      expect(activeCount()).toBe(0)
      for (const state of ["working", "paused", "working", "queued", "idle"] as const) {
        child.status = state === "working" ? "running" : state
        app.bus.emit(
          "subagent.state",
          { childSessionId: child.id, state, turns: 1 },
          { sessionId: app.agent.sessionId },
        )
        await waitFor(() => app.live().includes(`${state.padEnd(8)}Selected child`), state)
        // Working: the spinner's cadence redraws the hub; static states schedule nothing.
        if (state === "working") {
          expect(activeCount()).toBeGreaterThan(0)
          const first = app.live()
          await waitFor(() => app.live() !== first, "animated hub frame")
        } else await waitFor(() => activeCount() === 0, `no timer while ${state}`)
      }
    } finally {
      app.terminal.send("\x03")
      await waitFor(() => !app.live().includes("this session"), "closed hub")
      app.terminal.send("\x03\x03")
      await app.exited
      start.mockRestore()
      stop.mockRestore()
    }
  })
}
