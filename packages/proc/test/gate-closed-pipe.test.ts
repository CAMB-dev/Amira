import { expect, test } from "bun:test"
import { SPAWN_TEST_TIMEOUT_MS } from "../../../scripts/spawn-test.ts"
import { runCommandInline } from "../src/run-inline.ts"

// A gated command that exits without reading stdin, while the thread is busy (on Windows,
// containing the process can take seconds): the gate line then meets a closed pipe. That used to
// surface as an uncaught EPIPE, which ends the command worker thread.
test(
  "a gated command that exited before the gate line is written still reports its result",
  async () => {
    const run = await runCommandInline([process.execPath, "-e", "process.exit(3)"], {
      cwd: process.cwd(),
      timeoutMs: 30_000,
      signal: new AbortController().signal,
      gated: true,
      gateLine: "payload",
      trackTree: () => {
        const end = Date.now() + 2_000
        while (Date.now() < end) {}
        return { contained: false, kill() {}, terminate: () => false, dispose() {} }
      },
    })
    expect(run.exitCode).toBe(3)
  },
  SPAWN_TEST_TIMEOUT_MS,
)
