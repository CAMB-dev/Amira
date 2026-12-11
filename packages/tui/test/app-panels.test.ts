import { expect, test } from "bun:test"
import { type JobEvent, JobRegistry } from "@amira/proc"
import { registerJobs } from "../../../extensions/builtin-tools/src/index.ts"
import { setup, waitFor } from "./app-harness.ts"

const PAGE_UP = "\x1b[5~"
const WHEEL_UP = "\x1b[<64;10;5M"

/** One background job over a fake process, which keeps the tasks panel up. */
function oneJob() {
  const registry = new JobRegistry({
    start: (_spec, onEvent: (e: JobEvent) => void) => {
      setTimeout(() => onEvent({ type: "spawned", pid: 4001, contained: true }), 0)
      return { stop: () => setTimeout(() => onEvent({ type: "exit", code: null, signal: null }), 0) }
    },
  })
  registry.start({ command: "npm run dev", argv: ["npm"], cwd: "/work/proj" })
  return registry
}

/** Rows that reach the float card's columns (from column 116 at 160), so it cannot float over them. */
const longRows = (prefix: string, n: number) =>
  Array.from({ length: n }, (_, i) => `${prefix} ${String(i + 1).padStart(2, "0")} ${"x".repeat(130)}`)

async function panelApp(steps: { text: string }[]) {
  const jobs = oneJob()
  const s = await setup(steps, {
    cols: 160,
    rows: 30,
    extensions: [(api) => registerJobs(api, jobs)],
  })
  return { ...s, jobs }
}

test("the transcript scrolls while the float card has fallen back to the dock", async () => {
  const { terminal, live, shows, idle, jobs, exited } = await panelApp([
    { text: longRows("long", 40).join("\n") },
  ])
  terminal.send("go\r")
  await shows("long 40")
  await idle()
  // The last rows reach the card's columns: the panel docks above the input.
  await waitFor(() => /^╭─ Tasks/m.test(live()), "the docked panel")
  const before = live()
  // A wheel step (3 rows) is smaller than the docked panel's height; it still scrolls.
  terminal.send(WHEEL_UP)
  await waitFor(() => live().includes("rows below"), "the wheel to scroll")
  expect(live()).not.toBe(before)
  expect(live()).not.toContain("long 40")
  const afterWheel = live()
  terminal.send(PAGE_UP)
  await waitFor(() => live() !== afterWheel && live().includes("rows below"), "page up to scroll")
  await jobs.stopAll()
  terminal.send("\x03")
  await exited
})

test("scrolled up, the docked panel stays docked over blank rows until the view follows again", async () => {
  const short = Array.from({ length: 40 }, (_, i) => `short ${String(i + 1).padStart(2, "0")}`)
  const { terminal, live, shows, idle, jobs, exited } = await panelApp([
    { text: short.join("\n") },
    { text: longRows("long", 6).join("\n") },
  ])
  terminal.send("first\r")
  await shows("short 40")
  await idle()
  terminal.send("second\r")
  await shows("long 06")
  await idle()
  await waitFor(() => /^╭─ Tasks/m.test(live()), "the docked panel")
  // Up among the short rows, the card would fit again; it stays docked while scrolled.
  for (let i = 0; i < 3; i++) terminal.send(PAGE_UP)
  await waitFor(() => /short \d\d/.test(live()) && !live().includes("long 0"), "the short rows")
  expect(live()).toMatch(/^╭─ Tasks/m)
  expect(live()).toContain("rows below")
  await jobs.stopAll()
  terminal.send("\x03")
  await exited
})

test("the 120-column threshold counts the terminal's columns, margins included", async () => {
  const jobs = oneJob()
  const { terminal, live, shows, idle, exited } = await setup([{ text: "short reply" }], {
    cols: 120,
    rows: 30,
    settings: { margin: 1 },
    extensions: [(api) => registerJobs(api, jobs)],
  })
  terminal.send("go\r")
  await shows("short reply")
  await idle()
  // 118 content columns: the card still floats at the right edge, over the blank rows.
  await waitFor(() => /^.{40,}╭─ Tasks/m.test(live()), "the float card")
  expect(live()).not.toMatch(/^\s?╭─ Tasks/m)
  await jobs.stopAll()
  terminal.send("\x03")
  await exited
})
