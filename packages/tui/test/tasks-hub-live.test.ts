import { expect, test } from "bun:test"
import { emptyUsage, type SubagentInfo } from "@amira/api"
import { setup, waitFor } from "./app-harness.ts"
import { tasksHub } from "./tasks-hub-fixture.ts"

for (const mode of ["fullscreen"] as const) {
  test(`${mode}: the open tasks hub follows status changes without reopening or losing the selection`, async () => {
    const agents: SubagentInfo[] = ["First child", "Selected child", "Failed child", "Stopped child"].map(
      (title, index) => ({
        id: `child-${index}`,
        parentSessionId: "main",
        depth: 1,
        role: "explorer",
        title,
        task: title,
        status: "running",
        usage: emptyUsage(),
      }),
    )
    const app = await setup([], {
      cols: 100,
      rows: 32,
      settings: { mode },
      control: { subagents: () => agents, subagentMessages: () => [] },
      extensions: [tasksHub],
    })
    app.host.setSessionControl(app.commands!.control, () => app.agent)
    try {
      app.terminal.send("/agents\r")
      await waitFor(() => app.live().includes("working Selected child"), "the hub on Agents")
      expect(app.live()).toContain("Agents 4")
      app.terminal.send("\x1b[B")
      await waitFor(() => /› \S+ working Selected child/.test(app.live()), "the second one selected")
      const selected = agents[1]!
      for (const state of ["paused", "idle", "queued", "working"] as const) {
        selected.status = state === "working" ? "running" : state
        app.bus.emit(
          "subagent.state",
          { childSessionId: selected.id, state, turns: 1 },
          { sessionId: app.agent.sessionId },
        )
        await waitFor(() => app.live().includes(`${state.padEnd(8)}Selected child`), `hub ${state}`)
      }
      for (const [index, status, word] of [
        [1, "done", "done"],
        [2, "error", "failed"],
        [3, "aborted", "stopped"],
      ] as const) {
        const child = agents[index]!
        child.status = status
        app.bus.emit(
          "subagent.end",
          { childSessionId: child.id, status, usage: emptyUsage(), durationMs: 1000 },
          { sessionId: app.agent.sessionId },
        )
        await waitFor(() => app.live().includes(`${word.padEnd(8)}${child.title}`), `hub ${word}`)
      }
      // Ended, it moved to Finished; the cursor stayed on it.
      expect(app.live()).toMatch(/Finished 3[\s\S]*› \S+ done +Selected child/)
      app.terminal.send("\r")
      await waitFor(
        () => app.screen.inAltScreen && app.screen.lines[0]!.includes("done Selected child"),
        "selected child details",
      )
      expect(app.live()).toContain("esc back to tasks")
      app.terminal.send("\x1b")
      await waitFor(() => app.live().includes("╭─ Tasks"), "back in the hub")
    } finally {
      app.terminal.send("\x1b\x1b[27u\x03\x03")
      await app.exited
    }
  })
}
