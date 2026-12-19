import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { createAi, createMockDialect, type MockStep, userMessage } from "@amira/ai"
import {
  type AnyEvent,
  type BackgroundJobChange,
  type BackgroundJobInfo,
  defineExtension,
  defineTool,
  type Extension,
  textResult,
} from "@amira/api"
import { EventBus } from "@amira/core"
import { UiRequests } from "@amira/host"
import {
  SPAWN_TEST_TIMEOUT_MS,
  stopSpawn,
  waitForSpawnExit,
  waitForSpawnWork,
} from "../../../scripts/spawn-test.ts"
import { parseCliArgs, USAGE, UsageError } from "../src/args.ts"
import { type PrintIO, runPrint, safeJson } from "../src/print.ts"
import { createSession } from "../src/session.ts"

const here = import.meta.dir

test("usage prints lower-case key labels", () => {
  expect(USAGE).toContain("shift+tab")
  expect(USAGE).toContain("ctrl+c stops waiting")
  expect(USAGE).not.toMatch(/Shift\+Tab|Ctrl\+C/)
})

test("parses print mode, repeatable extensions and the positional prompt", () => {
  const a = parseCliArgs(
    ["-p", "--json", "-m", "deepseek/x", "-e", "a.ts", "-e", "b.ts", "fix", "it"],
    here,
    {},
  )
  expect(a).toMatchObject({
    print: true,
    json: true,
    model: "deepseek/x",
    extensions: [path.join(here, "a.ts"), path.join(here, "b.ts")],
    prompt: "fix it",
    cwd: here,
  })
})

test("parses --json-out as an ASCII-safe JSON print destination", () => {
  const a = parseCliArgs(["-p", "--json-out", "events.json", "fix it"], here, {})
  expect(a).toMatchObject({ print: true, json: true, jsonOut: path.join(here, "events.json") })
})

test("parses --json-coalesce only for JSON print mode", () => {
  expect(parseCliArgs(["-p", "--json", "--json-coalesce", "fix it"], here, {})).toMatchObject({
    json: true,
    jsonCoalesce: true,
  })
  expect(() => parseCliArgs(["-p", "--json-coalesce", "fix it"], here, {})).toThrow(UsageError)
})

test("rejects inconsistent flags", () => {
  expect(() => parseCliArgs(["--json", "hi"], here, {})).toThrow(UsageError)
  expect(() => parseCliArgs(["-p"], here, {})).toThrow(UsageError)
  expect(() => parseCliArgs(["-p", ""], here, {})).toThrow(UsageError)
  expect(() => parseCliArgs(["--nope"], here, {})).toThrow(UsageError)
})

test("legacy UI flags are accepted and preserve inline requests for the removal notice", () => {
  expect(parseCliArgs(["--inline"], here, {}).mode).toBe("inline")
  expect(parseCliArgs(["--fullscreen", "hi"], here, {}).mode).toBe("fullscreen")
  expect(parseCliArgs(["hi"], here, {}).mode).toBeUndefined()
  expect(parseCliArgs(["--inline", "--fullscreen"], here, {}).mode).toBe("inline")
  expect(USAGE).toContain("Deprecated: runs fullscreen with a notice; use -p for")
  expect(USAGE).not.toContain("Draw the UI inline")
})

test("supports -- before a dash-prefixed prompt", () => {
  expect(parseCliArgs(["-p", "--", "-weird"], here, {}).prompt).toBe("-weird")
})

test("--model beats $AMIRA_MODEL, which is the fallback", () => {
  expect(parseCliArgs(["-m", "a/b", "x"], here, { AMIRA_MODEL: "c/d" }).model).toBe("a/b")
  expect(parseCliArgs(["x"], here, { AMIRA_MODEL: "c/d" }).model).toBe("c/d")
  expect(parseCliArgs(["x"], here, {}).model).toBeUndefined()
})

test("prompt flags resolve the file from the launch directory, not --cwd", () => {
  const args = parseCliArgs(
    ["-C", "..", "--personality", "off", "--system-prompt-file", "voice.md", "--append-system-prompt", "Hi"],
    here,
    {},
  )
  expect(args).toMatchObject({
    personality: "off",
    systemPromptFile: path.join(here, "voice.md"),
    appendSystemPrompt: "Hi",
  })
  for (const flag of ["--personality", "--system-prompt-file", "--append-system-prompt"]) {
    expect(() => parseCliArgs([flag, ""], here, {})).toThrow(UsageError)
    expect(USAGE).toContain(flag)
  }
})

test("--max-steps parses nonnegative integers and leaves an omitted limit to settings", () => {
  expect(parseCliArgs([], here, {}).maxSteps).toBeUndefined()
  expect(parseCliArgs(["--max-steps", "12"], here, {}).maxSteps).toBe(12)
  expect(parseCliArgs(["--max-steps=0"], here, {}).maxSteps).toBe(0)
  expect(USAGE).toContain("--max-steps <n>")
  expect(USAGE).toContain("0 means unlimited")
  expect(USAGE).toContain('overrides "agent.maxSteps" in settings.json; default 500')
})

test("--max-steps rejects invalid and unsafe integers", () => {
  for (const value of [
    "",
    "-1",
    "1.5",
    "NaN",
    "Infinity",
    "abc",
    "1e3",
    "0x10",
    "+1",
    " 2 ",
    "9007199254740992",
  ]) {
    expect(() => parseCliArgs([`--max-steps=${value}`], here, {})).toThrow(UsageError)
    expect(() => parseCliArgs([`--max-steps=${value}`], here, {})).toThrow(/nonnegative integer/)
  }
})

test("--max-steps requires a value", () => {
  expect(() => parseCliArgs(["--max-steps"], here, {})).toThrow(UsageError)
  expect(() => parseCliArgs(["--max-steps", "--help"], here, {})).toThrow(UsageError)
})

test("--cwd is resolved to an absolute directory and validated", () => {
  expect(parseCliArgs(["-C", ".."], here, {}).cwd).toBe(path.dirname(here))
  expect(() => parseCliArgs(["-C", "definitely-not-here"], here, {})).toThrow(/not a directory/)
})

function capture(): PrintIO & { out: string; err: string } {
  const c = {
    out: "",
    err: "",
    stdout: (s: string) => {
      c.out += s
    },
    stderr: (s: string) => {
      c.err += s
    },
  }
  return c
}

async function mockSession(steps: MockStep[], extra: Partial<Parameters<typeof createSession>[0]> = {}) {
  const ai = createAi({
    dialects: [createMockDialect(steps)],
    providers: [{ id: "mock", dialect: "mock", baseUrl: "", defaultModel: { contextWindow: 128_000 } }],
  })
  const session = await createSession({
    model: "mock/m",
    cwd: here,
    extensions: [],
    noBuiltins: true,
    ai,
    ...extra,
  })
  session.agent.tools.register(
    defineTool<{ big?: boolean }>({
      name: "echo",
      description: "",
      parameters: {},
      execute: async (p) =>
        p.big ? { content: [{ type: "text", text: "big" }], details: { n: 10n } } : textResult("ok"),
    }),
    "test",
  )
  return session
}

test("plain print mode streams text to stdout and tool activity to stderr", async () => {
  const { agent } = await mockSession([
    { toolCalls: [{ name: "echo", args: { text: "x" } }] },
    { text: "all done" },
  ])
  const io = capture()
  expect(await runPrint(agent, "go", false, { io })).toBe(0)
  expect(io.out).toBe("all done\n")
  expect(io.err).toBe("● echo x\n")
})

test("plain print mode shows sub-agents' tool calls on stderr but only the commander's reply", async () => {
  const { agent } = await mockSession([
    { toolCalls: [{ name: "delegate", args: {} }] },
    { toolCalls: [{ name: "echo", args: { text: "y" } }] },
    { text: "child answer" },
    { text: "all done" },
  ])
  agent.tools.register(
    defineTool({
      name: "delegate",
      description: "",
      parameters: {},
      execute: async (_p, ctx) => {
        const r = await ctx.session!.spawn!({
          role: "explorer",
          title: "Look into it",
          prompt: "sub task",
        }).result()
        return textResult(r.text)
      },
    }),
    "test",
  )
  const io = capture()
  expect(await runPrint(agent, "go", false, { io })).toBe(0)
  expect(io.out).toBe("all done\n")
  expect(io.err).toMatch(
    /^● delegate \n◆ Look into it · explorer started: sub task\n {2}↳ explorer ● echo y\n◆ Look into it · explorer done \(\d+\.\ds\)\n$/,
  )
})

/** A tool standing in for a background sub-agent: its result comes as a notice `ms` later. */
function laterTool(ms: number) {
  return defineTool({
    name: "later",
    description: "",
    parameters: {},
    execute: async (_p, ctx) => {
      const notice = ctx.session!.expectNotice!()
      if (ms >= 0) {
        setTimeout(
          () => notice.deliver(userMessage("the late result", { text: "◆ bg finished", origin: "subagent" })),
          ms,
        )
      }
      return textResult("started")
    },
  })
}

test("print mode waits for background results and lets the commander react before exiting", async () => {
  const { agent } = await mockSession([
    { toolCalls: [{ name: "later", args: {} }] },
    { text: "started it" },
    (req) => {
      const last = req.messages.at(-1)
      const text = last?.content.map((b) => (b.type === "text" ? b.text : "")).join("")
      return { text: `reacted to ${text}` }
    },
  ])
  agent.tools.register(laterTool(60), "test")
  const io = capture()
  expect(await runPrint(agent, "go", false, { io })).toBe(0)
  expect(io.out).toBe("started it\nreacted to the late result\n")
  expect(agent.expectedNotices).toBe(0)
  expect(agent.busy).toBe(false)
})

test("print mode waits for a top-level job and delivers its end notice", async () => {
  let job: BackgroundJobInfo | undefined
  const listeners = new Set<(change: BackgroundJobChange) => void>()
  const registry = {
    list: () => (job ? [job] : []),
    subscribe: (listener: (change: BackgroundJobChange) => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  const { agent } = await mockSession([
    { toolCalls: [{ name: "start-root-job", args: {} }] },
    { text: "started" },
    (req) => ({ text: req.messages.at(-1)?.content[0]?.type === "text" ? "noticed" : "missed" }),
  ])
  agent.tools.register(
    defineTool({
      name: "start-root-job",
      description: "",
      parameters: {},
      execute: async (_args, ctx) => {
        const notice = ctx.session!.expectNotice!()
        job = {
          id: "job1",
          command: "bun run check",
          cwd: here,
          meta: {},
          startedAt: Date.now(),
          status: "running",
          contained: true,
          exitCode: null,
          signal: null,
          stopRequested: false,
          outputChars: 0,
        }
        for (const listener of listeners) listener({ type: "start", job })
        setTimeout(() => {
          job = { ...job!, status: "exited", exitCode: 0, endedAt: Date.now() }
          notice.deliver(userMessage("the root job ended", { text: "◆ root job ended", origin: "job" }), {
            wake: false,
          })
          for (const listener of listeners) listener({ type: "end", job: job! })
        }, 60)
        return textResult("started")
      },
    }),
    "test",
  )
  const io = capture()
  expect(
    await runPrint(agent, "go", false, {
      io,
      backgroundJobs: registry,
      backgroundJobTimeoutMs: 1000,
    }),
  ).toBe(0)
  expect(io.out).toBe("started\nnoticed\n")
})

test("print mode tells the model when a top-level job outlives its wait timeout", async () => {
  let job: BackgroundJobInfo | undefined
  const registry = {
    list: () => (job ? [job] : []),
    subscribe: () => () => {},
  }
  const { agent } = await mockSession([
    { toolCalls: [{ name: "start-root-job", args: {} }] },
    { text: "started" },
    (req) => ({
      text: req.messages.at(-1)?.content[0]?.type === "text" ? "told" : "missed",
    }),
  ])
  agent.tools.register(
    defineTool({
      name: "start-root-job",
      description: "",
      parameters: {},
      execute: async () => {
        // Like the job watcher, which announces a notice only when the job ends.
        job = {
          id: "job-timeout",
          command: "bun run check",
          cwd: here,
          meta: {},
          startedAt: Date.now(),
          status: "running",
          contained: true,
          exitCode: null,
          signal: null,
          stopRequested: false,
          outputChars: 0,
        }
        return textResult("started")
      },
    }),
    "test",
  )
  const io = capture()
  const began = performance.now()
  expect(
    await runPrint(agent, "go", false, {
      io,
      backgroundJobs: registry,
      backgroundJobTimeoutMs: 25,
    }),
  ).toBe(0)
  expect(performance.now() - began).toBeLessThan(1000)
  expect(io.out).toBe("started\ntold\n")
  expect(io.err).toContain("waiting for top-level background jobs")
  expect(io.err).toContain("top-level background jobs were still running")
})

/** A fake job registry and a tool that starts one root job, ending after `endAfterMs` if given. */
function rootJobs(endAfterMs?: number) {
  let job: BackgroundJobInfo | undefined
  const listeners = new Set<(change: BackgroundJobChange) => void>()
  const registry = {
    list: () => (job ? [job] : []),
    subscribe: (listener: (change: BackgroundJobChange) => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  const tool = defineTool({
    name: "start-root-job",
    description: "",
    parameters: {},
    execute: async (_args, ctx) => {
      const session = ctx.session!
      job = {
        id: "job1",
        command: "bun run check",
        cwd: here,
        meta: {},
        startedAt: Date.now(),
        status: "running",
        contained: true,
        exitCode: null,
        signal: null,
        stopRequested: false,
        outputChars: 0,
      }
      for (const listener of listeners) listener({ type: "start", job })
      if (endAfterMs !== undefined)
        setTimeout(() => {
          job = { ...job!, status: "exited", exitCode: 1, endedAt: Date.now() }
          session.expectNotice!().deliver(userMessage("the root job failed"), { wake: false })
          for (const listener of listeners) listener({ type: "end", job: job! })
        }, endAfterMs)
      return textResult("started")
    },
  })
  return { registry, tool }
}

test("print mode exits with the result of the turn a job's end started", async () => {
  const { agent } = await mockSession(
    [
      { toolCalls: [{ name: "start-root-job", args: {} }] },
      { text: "started" },
      { error: { message: "down" } },
    ],
    { noticeRetryMs: [] },
  )
  const jobs = rootJobs(30)
  agent.tools.register(jobs.tool, "test")
  const io = capture()
  expect(await runPrint(agent, "go", false, { io, backgroundJobs: jobs.registry })).toBe(1)
  expect(io.err).toContain("down")
})

test("print mode waits for a follow-up turn before telling the model a job outlived the wait", async () => {
  let release!: () => void
  const released = new Promise<void>((r) => {
    release = r
  })
  const jobs = rootJobs()
  const { agent } = await mockSession([
    { toolCalls: [{ name: "start-root-job", args: {} }] },
    { text: "started" },
    { toolCalls: [{ name: "slow", args: {} }] },
    { text: "slow done" },
    (req) => ({ text: JSON.stringify(req.messages.at(-1)).includes("still running") ? "told" : "missed" }),
  ])
  agent.tools.register(jobs.tool, "test")
  agent.tools.register(
    defineTool({
      name: "slow",
      description: "",
      parameters: {},
      execute: async () => {
        await released
        return textResult("slow")
      },
    }),
    "test",
  )
  const io = capture()
  // The first turn ends, a user message starts another one that outlasts the job wait.
  const done = runPrint(agent, "go", false, { io, backgroundJobs: jobs.registry, backgroundJobTimeoutMs: 50 })
  while (!io.out.includes("started")) await Bun.sleep(5)
  await Bun.sleep(10)
  agent.steer("one more thing")
  setTimeout(release, 150)
  expect(await done).toBe(0)
  expect(io.out).toBe("started\nslow done\ntold\n")
})

test("json print mode fails before any turn when the output file cannot be opened", async () => {
  const { agent } = await mockSession([{ text: "unused" }])
  const file = path.join(mkdtempSync(path.join(os.tmpdir(), "amira-json-out-")), "missing", "events.jsonl")
  await expect(runPrint(agent, "go", true, { io: capture(), jsonOut: file })).rejects.toThrow("ENOENT")
})

test("print mode waits through the resends of a failed woken turn, at most three", async () => {
  const down = { error: { message: "provider down" } }
  // Woken turn fails, the first two resends fail, the third one works.
  const ok = await mockSession(
    [
      { toolCalls: [{ name: "later", args: {} }] },
      { text: "started it" },
      down,
      down,
      down,
      { text: "reacted" },
    ],
    { noticeRetryMs: [30, 30, 30] },
  )
  ok.agent.tools.register(laterTool(20), "test")
  const io = capture()
  expect(await runPrint(ok.agent, "go", false, { io })).toBe(0)
  expect(io.out).toBe("started it\nreacted\n")
  expect(io.err.split("error: provider down").length).toBe(4)
  // All four fail: the wait ends after the third resend, with the error.
  const bad = await mockSession(
    [
      { toolCalls: [{ name: "later", args: {} }] },
      { text: "started it" },
      down,
      down,
      down,
      down,
      { text: "no" },
    ],
    { noticeRetryMs: [30, 30, 30] },
  )
  bad.agent.tools.register(laterTool(20), "test")
  const io2 = capture()
  expect(await runPrint(bad.agent, "go", false, { io: io2 })).toBe(1)
  expect(io2.err.split("error: provider down").length).toBe(5)
  expect(bad.agent.noticeRetry).toBeUndefined()
})

test("print mode stops waiting for background results on Ctrl+C", async () => {
  const { agent } = await mockSession([{ toolCalls: [{ name: "later", args: {} }] }, { text: "started it" }])
  agent.tools.register(laterTool(-1), "test")
  const io = capture()
  const p = runPrint(agent, "go", false, { io, forceExit: () => {} })
  // Ctrl+C once the turn is over and print mode is only waiting for the background result.
  const deadline = performance.now() + 3000
  while ((agent.busy || io.out !== "started it\n") && performance.now() < deadline) await Bun.sleep(5)
  expect(agent.expectedNotices).toBe(1)
  process.emit("SIGINT")
  expect(await p).toBe(130)
  expect(io.out).toBe("started it\n")
})

test("a compaction blocked by an extension is reported as skipped, not failed", async () => {
  const { agent } = await mockSession([
    { text: "r1" },
    { text: "r2", usage: { input: 100_000_000 } },
    { text: "r3" },
  ])
  agent.interceptors.add("compact.before", () => ({ action: "block", reason: "not now" }))
  await runPrint(agent, "q1", false, { io: capture() })
  await runPrint(agent, "q2", false, { io: capture() })
  const io = capture()
  expect(await runPrint(agent, "q3", false, { io })).toBe(0)
  expect(io.err).toBe("● compaction skipped: not now\n")
})

test("json print mode writes one parseable event per line, ending with turn.end", async () => {
  const { agent } = await mockSession([{ text: "hi" }])
  const io = capture()
  expect(await runPrint(agent, "go", true, { io })).toBe(0)
  const events = io.out
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l))
  expect(events.at(-2).type).toBe("turn.end")
  expect(events.every((e) => typeof e.seq === "number" && e.sessionId)).toBe(true)
})

test("json mode survives non-serializable tool details", async () => {
  const { agent } = await mockSession([{ toolCalls: [{ name: "echo", args: { big: true } }] }, { text: "" }])
  const io = capture()
  await runPrint(agent, "go", true, { io })
  const end = io.out
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l))
    .find((e) => e.type === "tool.execute.end")
  expect(end.data.result.details).toEqual({ n: "10" })
  const a: Record<string, unknown> = {}
  a.self = a
  expect(safeJson(a)).toBe('{"self":"[circular]"}')
  // The same object under two keys (compact.end names one model as `model` and `native`) is no cycle.
  const model = { provider: "p", model: "m" }
  expect(safeJson({ model, native: model, list: [model, { deep: model }] })).toBe(
    '{"model":{"provider":"p","model":"m"},"native":{"provider":"p","model":"m"},"list":[{"provider":"p","model":"m"},{"deep":{"provider":"p","model":"m"}}]}',
  )
  const b: Record<string, unknown> = { inner: { x: 1 } }
  ;(b.inner as Record<string, unknown>).back = b
  expect(safeJson(b)).toBe('{"inner":{"x":1,"back":"[circular]"}}')
})

test("json lines escape non-ASCII characters", () => {
  const line = safeJson({ text: "你好 héllo 😀" })
  expect(line).toBe('{"text":"\\u4f60\\u597d h\\u00e9llo \\ud83d\\ude00"}')
  expect(line.split("").every((character) => character.charCodeAt(0) <= 0x7f)).toBe(true)
  expect(JSON.parse(line)).toEqual({ text: "你好 héllo 😀" })
})

test("json print mode can write the event stream to a file", async () => {
  const { agent } = await mockSession([{ text: "你好" }])
  const dir = mkdtempSync(path.join(os.tmpdir(), "amira-json-out-"))
  const file = path.join(dir, "events.jsonl")
  const io = capture()
  expect(await runPrint(agent, "go", true, { io, jsonOut: file })).toBe(0)
  const lines = readFileSync(file, "utf8").trim().split("\n")
  expect(io.out).toBe("")
  expect(lines.every((line) => line.split("").every((character) => character.charCodeAt(0) <= 0x7f))).toBe(
    true,
  )
  expect(lines.map((line) => JSON.parse(line)).at(-2).type).toBe("turn.end")
})

test("json output drops empty renders, omits repeated tool names and can coalesce deltas", async () => {
  const { agent } = await mockSession([{ text: "done" }])
  const event = (seq: number, data: AnyEvent["data"]): AnyEvent =>
    ({
      seq,
      ts: seq,
      sessionId: agent.sessionId,
      turnId: "turn-test",
      type: "message.delta",
      data,
    }) as AnyEvent
  const pending: AnyEvent[] = [
    { seq: 1, ts: 1, sessionId: agent.sessionId, turnId: "turn-test", type: "ui.render", data: {} },
    event(2, { kind: "toolCall", toolCallId: "call-1", index: 0, name: "read", argsDelta: '{"p"' }),
    { seq: 3, ts: 3, sessionId: agent.sessionId, turnId: "turn-test", type: "ui.render", data: {} },
    event(4, { kind: "toolCall", toolCallId: "call-1", index: 0, name: "read", argsDelta: ':"x"}' }),
  ]
  const io = capture()
  expect(await runPrint(agent, "go", true, { io, pending, jsonCoalesce: true })).toBe(0)
  const events = io.out
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
  expect(events.some((e) => e.type === "ui.render")).toBe(false)
  const calls = events.filter((e) => e.type === "message.delta" && e.data.kind === "toolCall")
  expect(calls).toHaveLength(1)
  expect(calls[0].data).toEqual({
    kind: "toolCall",
    toolCallId: "call-1",
    index: 0,
    name: "read",
    argsDelta: '{"p":"x"}',
  })
})

test("json output keeps separate deltas when coalescing is not requested", async () => {
  const { agent } = await mockSession([{ text: "done" }])
  const event = (seq: number, name?: string): AnyEvent =>
    ({
      seq,
      ts: seq,
      sessionId: agent.sessionId,
      turnId: "turn-test",
      type: "message.delta",
      data: { kind: "toolCall", toolCallId: "call-1", index: 0, ...(name ? { name } : {}), argsDelta: "{}" },
    }) as AnyEvent
  const io = capture()
  await runPrint(agent, "go", true, {
    io,
    pending: [event(1, "read"), event(2, "read")],
  })
  const calls = io.out
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter((e) => e.type === "message.delta" && e.data.kind === "toolCall")
  expect(calls).toHaveLength(2)
  expect(calls[0].data.name).toBe("read")
  expect(calls[1].data.name).toBeUndefined()
})

test("json-out prints a failure summary to stderr when the turn fails", async () => {
  const { agent } = await mockSession([{ error: { message: "nope" } }])
  const dir = mkdtempSync(path.join(os.tmpdir(), "amira-json-failure-"))
  const file = path.join(dir, "events.jsonl")
  const io = capture()
  expect(await runPrint(agent, "go", true, { io, jsonOut: file })).toBe(1)
  expect(io.out).toBe("")
  expect(io.err).toContain("amira: run failed: nope")
  expect(readFileSync(file, "utf8")).toContain('"type":"turn.end"')
})

test("model errors exit with code 1", async () => {
  const { agent } = await mockSession([{ error: { message: "nope" } }])
  const io = capture()
  expect(await runPrint(agent, "go", false, { io })).toBe(1)
  expect(io.err).toContain("error: nope")
})

test("Ctrl+C aborts the turn with 130, a second one forces exit, and the listener is removed", async () => {
  const { agent } = await mockSession([{ text: "a long reply that streams slowly", delayMs: 30 }])
  const io = capture()
  let forced = 0
  const before = process.listenerCount("SIGINT")
  const p = runPrint(agent, "go", false, { io, forceExit: () => void forced++ })
  await Bun.sleep(40)
  process.emit("SIGINT")
  process.emit("SIGINT")
  expect(await p).toBe(130)
  expect(forced).toBe(1)
  expect(io.err).toContain("aborted")
  expect(process.listenerCount("SIGINT")).toBe(before)
})

test("a hung event handler does not keep print mode from finishing", async () => {
  const hang: Extension = (api) => {
    api.on("turn.end", () => new Promise(() => {}))
  }
  const { agent } = await mockSession([{ text: "hi" }], {
    noBuiltins: false,
    builtins: async () => [{ source: "hang", extension: hang }],
  })
  const io = capture()
  expect(await runPrint(agent, "go", false, { io, flushTimeoutMs: 50 })).toBe(0)
  expect(io.err).toContain("did not finish")
})

test("an extension's failing handler is its own failure: named once, then counted", async () => {
  const boom: Extension = (api) => {
    api.on("turn.start", () => {
      throw new Error("kaput")
    })
  }
  const seen: string[] = []
  const session = await mockSession(
    Array.from({ length: 11 }, () => ({ text: "hi" })),
    {
      noBuiltins: false,
      builtins: async () => [{ source: "boom", extension: boom }],
      onSubscriberError: (err, ev) => void seen.push(`${ev.type}: ${(err as Error).message}`),
    },
  )
  const { agent } = session
  const errors: string[] = []
  agent.bus.subscribe((e) => {
    if (e.type === "extension.error") errors.push(`${e.data.source}: ${e.data.error}`)
  })
  for (let i = 0; i < 10; i++) await agent.prompt("go")
  await agent.bus.flush()
  expect(seen).toEqual([])
  expect(errors).toEqual([
    "boom: its turn.start handler failed: kaput",
    "boom: its turn.start handler has failed 10 times now; the latest: kaput",
  ])
  // A reload starts the count afresh: the extension is reported again when it still fails.
  await session.reload()
  await agent.prompt("go")
  await agent.bus.flush()
  expect(errors).toHaveLength(3)
  expect(errors[2]).toBe("boom: its turn.start handler failed: kaput")
})

test("a package's extension is named after the package, and its failures say how to turn it off", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "amira-pkg-label-"))
  const file = path.join(dir, "index.ts")
  writeFileSync(file, `export default (api) => { api.on("turn.start", () => { throw new Error("nope") }) }\n`)
  const pkg = {
    name: "lint-hooks",
    scope: "user" as const,
    dir,
    entry: { version: "1.0.0", source: { type: "path" as const, path: dir }, pinned: {}, installedAt: "" },
    manifest: { name: "lint-hooks", version: "1.0.0", extensions: [file], skills: [], commands: {} },
  }
  const { agent, host } = await mockSession([{ text: "hi" }], {
    packages: { packages: [pkg as never], problems: [], skipped: [] },
  })
  expect(host.loaded).toContain("lint-hooks")
  const errors: string[] = []
  agent.bus.subscribe((e) => {
    if (e.type === "extension.error") errors.push(`${e.data.source}: ${e.data.error}`)
  })
  await agent.prompt("go")
  await agent.bus.flush()
  expect(errors).toEqual([
    "lint-hooks: its turn.start handler failed: nope (user package; amira ext disable lint-hooks turns it off)",
  ])
})

test("startup failures are reported: missing extension files and broken built-ins", async () => {
  const { agent, startupEvents } = await mockSession([{ text: "hi" }], {
    extensions: [path.join(here, "does-not-exist.ts")],
    noBuiltins: false,
    builtins: async () => {
      throw new Error("no default export")
    },
  })
  const io = capture()
  await runPrint(agent, "go", false, { io, pending: startupEvents })
  expect(io.err).toContain("does-not-exist.ts")
  expect(io.err).toContain("failed to load built-in extensions: no default export")
})

test("an unknown provider is a usage error", async () => {
  await expect(
    createSession({ model: "nope/x", cwd: here, extensions: [], noBuiltins: true, catalog: false }),
  ).rejects.toThrow(UsageError)
})

test(
  "the amira command: help, version and usage errors have the right exit codes and streams",
  async () => {
    const main = path.join(here, "..", "src", "main.ts")
    const run = async (...args: string[]) => {
      const p = Bun.spawn([process.execPath, main, ...args], {
        stdout: "pipe",
        stderr: "pipe",
        // An empty home, so the user's own settings cannot pick a model.
        env: { ...process.env, AMIRA_MODEL: "", AMIRA_HOME: path.join(here, "no-such-home") },
      })
      const [out, err, code] = await (async () => {
        try {
          return await waitForSpawnWork(
            "CLI output",
            Promise.all([
              new Response(p.stdout).text(),
              new Response(p.stderr).text(),
              waitForSpawnExit(p, "CLI"),
            ]),
          )
        } finally {
          await stopSpawn(p, "CLI cleanup")
        }
      })()
      return { out, err, code }
    }
    const help = await run("--help")
    expect([help.code, help.out.startsWith("Usage: amira"), help.err]).toEqual([0, true, ""])
    expect((await run("--version")).code).toBe(0)
    const noModel = await run("-p", "hi")
    expect([noModel.code, noModel.out]).toEqual([2, ""])
    expect(noModel.err).toContain('amira: no providers configured; add one with "amira provider add"')
    expect((await run("-m", "nope/x", "-p", "hi")).code).toBe(2)
    const badRef = await run("-m", "foo", "-p", "hi")
    expect(badRef.code).toBe(2)
    expect(badRef.err).toContain("Run amira --help for usage.")
  },
  SPAWN_TEST_TIMEOUT_MS,
)

test("json mode includes session.start when the session is announced on ready", async () => {
  const { agent } = await mockSession([{ text: "hi" }])
  const io = capture()
  await runPrint(agent, "go", true, { io, onReady: () => agent.start("startup") })
  const first = JSON.parse(io.out.split("\n")[0]!)
  expect(first.type).toBe("session.start")
  expect(first.data.cwd).toBe(here)
})

test("a tool call after unterminated reply text starts on a new line", async () => {
  const { agent } = await mockSession([
    { text: "Fixing:", toolCalls: [{ name: "echo", args: { text: "x" } }] },
    { text: "done" },
  ])
  const lines: string[] = []
  const io: PrintIO = {
    stdout: (s) => void lines.push(`out:${s}`),
    stderr: (s) => void lines.push(`err:${s}`),
  }
  await runPrint(agent, "go", false, { io })
  const i = lines.indexOf("err:● echo x\n")
  expect(lines[i - 1]).toBe("out:\n")
})

test("--shell and --disable-tools decide which tools are hidden", async () => {
  const a = parseCliArgs(
    ["--shell", "bash", "--disable-tools", "glob, grep", "--disable-tools", "write", "x"],
    here,
    {},
  )
  expect(a.shell).toBe("bash")
  expect(a.disabledTools).toEqual(["glob", "grep", "write"])
  expect(() => parseCliArgs(["--shell", "zsh", "x"], here, {})).toThrow(/--shell/)
  const { toolsToDisable } = await import("../src/session.ts")
  const shells = [
    { name: "bash", traits: { shell: "bash" as const } },
    { name: "powershell", traits: { shell: "powershell" as const } },
  ]
  expect(toolsToDisable("auto", [])).toEqual([])
  expect(toolsToDisable("bash", ["glob"], shells).sort()).toEqual(["glob", "powershell"])
  expect(toolsToDisable("powershell", [], shells)).toEqual(["bash"])
})

test("unknown names to disable are reported at startup, with where they came from", async () => {
  const builtins = async () => [
    {
      source: "builtin:test",
      extension: defineExtension((api) => {
        for (const name of ["bash", "glob"])
          api.registerTool(
            defineTool({ name, description: "", parameters: {}, execute: async () => textResult("") }),
          )
      }),
    },
  ]
  const { agent, startupEvents } = await createSession({
    model: "mock/m",
    cwd: here,
    extensions: [],
    noBuiltins: false,
    builtins,
    disabledTools: ["glob", "nope", "powershell"],
    requestedDisabled: { names: ["glob", "nope"], from: "settings tools.disabled" },
    ai: createAi({
      dialects: [createMockDialect([])],
      providers: [{ id: "mock", dialect: "mock", baseUrl: "", defaultModel: { contextWindow: 128_000 } }],
    }),
  })
  const errors = startupEvents.flatMap((e) => (e.type === "extension.error" ? [e.data.error] : []))
  expect(errors).toHaveLength(1)
  expect(errors[0]).toBe(`settings tools.disabled: no tool named "nope"`)
  expect(agent.tools.specs().map((s) => s.name)).toEqual(["bash"])
})

test("the top-level session asks the user to approve; dismissing denies and stops the turn", async () => {
  const { userApprover } = await import("../src/session.ts")
  const bus = new EventBus()
  const ui = new UiRequests(bus)
  const answers: (boolean | null)[] = [true, false, null]
  const asked: string[] = []
  bus.subscribe((e) => {
    if (e.type !== "ui.request" || !answers.length) return
    asked.push(`${e.data.title} | ${e.data.kind === "confirm" ? e.data.message : ""}`)
    ui.respond(e.data.requestId, answers.shift())
  })
  const approve = userApprover(ui)
  const request = {
    sessionId: "s",
    toolCallId: "t",
    name: "bash",
    args: { command: "rm x" },
    reason: "policy",
  }
  const signal = new AbortController().signal
  expect(await approve(request, signal)).toEqual({ approved: true, by: "user" })
  expect(await approve(request, signal)).toEqual({ approved: false, reason: "the user said no" })
  expect(await approve(request, signal)).toEqual({
    approved: false,
    reason: "the user dismissed the question and stopped the turn",
    interrupt: true,
  })
  // Without a presenter the arguments show as they are, with what "don't ask again" covers.
  expect(asked[0]).toBe(
    `Allow bash? | policy\n{"command":"rm x"}\n"Don't ask again" covers bash for this reason, this session.`,
  )
  // An interrupted turn cancels the question: that is no dismissal.
  const stop = new AbortController()
  const pending = approve({ ...request, reason: "other" }, stop.signal)
  stop.abort()
  expect(await pending).toEqual({ approved: false, reason: "the turn was interrupted" })
  ui.unavailable = "print mode"
  expect(await approve({ ...request, reason: "third" }, signal)).toEqual({
    approved: false,
    reason: "nobody can approve it (print mode)",
  })
})

test("an approval shows what the call would do as its tool presents it", async () => {
  const { userApprover, approvalPreview } = await import("../src/session.ts")
  const { builtinPresenters } = await import("../../../extensions/builtin-tools/src/index.ts")
  expect(approvalPreview({ command: "make build\necho done" }, builtinPresenters.bash)).toEqual([
    { kind: "code", text: "make build" },
    { kind: "code", text: "echo done" },
  ])
  const edit = approvalPreview({ path: "a.ts", old_string: "one", new_string: "two" }, builtinPresenters.edit)
  expect(edit?.[0]).toEqual({ kind: "muted", text: "a.ts" })
  expect(edit?.map((l) => l.kind)).toContain("diff-add")
  expect(approvalPreview({ x: 1 }, undefined)).toBeUndefined()
  const bus = new EventBus()
  const ui = new UiRequests(bus)
  const asked: unknown[] = []
  bus.subscribe((e) => {
    if (e.type !== "ui.request") return
    asked.push(e.data)
    ui.respond(e.data.requestId, true)
  })
  const approve = userApprover(ui, { presenters: { get: (n) => builtinPresenters[n] } })
  const request = { sessionId: "s", toolCallId: "t", name: "bash", args: { command: "make" }, reason: "p" }
  await approve(request, new AbortController().signal)
  expect(asked[0]).toMatchObject({
    message: `p\n"Don't ask again" covers bash for this reason, this session.`,
    preview: [{ kind: "code", text: "make" }],
    always: true,
  })
})

test("an approval may be given for the rest of the session, or refused with what to do instead", async () => {
  const { userApprover } = await import("../src/session.ts")
  const bus = new EventBus()
  const ui = new UiRequests(bus)
  const answers: unknown[] = [{ other: "use trash instead" }, "always"]
  const asked: unknown[] = []
  bus.subscribe((e) => {
    if (e.type !== "ui.request") return
    asked.push(e.data)
    ui.respond(e.data.requestId, answers.shift())
  })
  const approve = userApprover(ui)
  const request = {
    sessionId: "s",
    toolCallId: "t",
    name: "bash",
    args: { command: "rm x" },
    reason: "policy",
  }
  const signal = new AbortController().signal
  expect(await approve(request, signal)).toEqual({
    approved: false,
    reason: "the user said no: use trash instead",
  })
  expect(asked[0]).toMatchObject({
    kind: "confirm",
    always: true,
    other: true,
    source: "approval",
  })
  expect(await approve(request, signal)).toEqual({ approved: true, by: "user" })
  // Not asked again for the same tool and reason; asked for another reason.
  expect(await approve({ ...request, args: { command: "rm y" } }, signal)).toEqual({
    approved: true,
    by: "rule",
  })
  expect(asked).toHaveLength(2)
  answers.push(false)
  expect(await approve({ ...request, reason: "other policy" }, signal)).toEqual({
    approved: false,
    reason: "the user said no",
  })
  expect(asked).toHaveLength(3)
})

test("the top-level session's questions go to the user; print mode says nobody can answer", async () => {
  const { userAsker } = await import("../src/session.ts")
  const bus = new EventBus()
  const ui = new UiRequests(bus)
  const replies: unknown[] = [[{ selected: ["A"] }], null]
  bus.subscribe((e) => {
    if (e.type === "ui.request") ui.respond(e.data.requestId, replies.shift())
  })
  const ask = userAsker(ui)
  const questions = [{ question: "Which?", options: [{ label: "A" }, { label: "B" }] }]
  const request = { sessionId: "s", questions }
  const signal = new AbortController().signal
  expect(await ask(request, signal)).toEqual({ answers: [{ selected: ["A"] }] })
  expect(await ask(request, signal)).toEqual({ declined: true })
  ui.unavailable = "print mode"
  expect(await ask(request, signal)).toEqual({ unavailable: "print mode" })
})

test("plain print mode shows extensions' notices on stderr, problems with their level", async () => {
  const { agent } = await mockSession([{ toolCalls: [{ name: "note", args: {} }] }, { text: "all done" }])
  agent.tools.register(
    defineTool({
      name: "note",
      description: "",
      parameters: {},
      execute: async () => {
        agent.bus.emit(
          "extension.notice",
          { source: "x", text: "formatted a.ts", level: "success" },
          { sessionId: "host" },
        )
        agent.bus.emit(
          "extension.notice",
          { source: "x", text: "tests failed", level: "error" },
          { sessionId: "host" },
        )
        return textResult("ok")
      },
    }),
    "test",
  )
  const io = capture()
  expect(await runPrint(agent, "go", false, { io })).toBe(0)
  expect(io.out).toBe("all done\n")
  expect(io.err).toBe("● note \n● formatted a.ts\nerror: tests failed\n")
})

test("a permission question says which rule or mode asked, and which sub-agent", async () => {
  const { userApprover } = await import("../src/session.ts")
  const bus = new EventBus()
  const ui = new UiRequests(bus)
  const asked: string[] = []
  bus.subscribe((e) => {
    if (e.type !== "ui.request" || e.data.kind !== "confirm") return
    asked.push(e.data.message ?? "")
    ui.respond(e.data.requestId, true)
  })
  const tree = {
    subagent: (id: string) =>
      id === "child" ? ({ info: { id: "child", title: "Fix tests" } } as never) : undefined,
  }
  const approve = userApprover(ui, { tree })
  const signal = new AbortController().signal
  const base = { toolCallId: "t", name: "bash", args: { command: "git push" } }
  await approve(
    {
      ...base,
      sessionId: "child",
      reason: 'rule ["git","push"] (ask, user settings s.json)',
      permission: {
        mode: "auto",
        cause: "rule",
        rule: { command: ["git", "push"], decision: "ask", scope: "user", file: "s.json" },
      },
    },
    signal,
  )
  await approve(
    {
      ...base,
      sessionId: "root",
      reason: 'mode "edits": shell commands ask first',
      permission: { mode: "edits", cause: "mode" },
    },
    signal,
  )
  expect(asked[0]).toStartWith(
    'Asked by the sub-agent "Fix tests" (child).\nPermission rule ["git","push"] says ask (user settings, s.json).',
  )
  // The reason names the mode already: it is said once.
  expect(asked[1]).toStartWith('mode "edits": shell commands ask first\n')
})

test("print mode refuses what would ask, saying why; auto mode runs it as before", async () => {
  const { resolvePermissions } = await import("@amira/core")
  const steps = (): MockStep[] => [
    { toolCalls: [{ name: "shell", args: { command: "ls" } }] },
    { text: "done" },
  ]
  const run = async (mode: "auto" | "edits") => {
    const session = await mockSession(steps(), {
      permissions: resolvePermissions(
        [{ scope: "flags", file: "--permission-mode", permissions: { mode } }],
        {
          trusted: false,
        },
      ),
    })
    const ran: string[] = []
    session.agent.tools.register(
      defineTool<{ command: string }>({
        name: "shell",
        description: "",
        parameters: {},
        shellKind: () => "bash",
        execute: async (p) => {
          ran.push(p.command)
          return textResult("ok")
        },
      }),
      "test",
    )
    const io = capture()
    expect(await runPrint(session.agent, "go", false, { io, ui: session.host.ui })).toBe(0)
    const result = session.agent.messages.find((m) => m.role === "toolResult")
    return { ran, text: result?.content[0]?.type === "text" ? result.content[0].text : "" }
  }
  const edits = await run("edits")
  expect(edits.ran).toEqual([])
  expect(edits.text).toContain("Tool call not approved: nobody can approve it (print mode)")
  expect(edits.text).toContain('mode "edits": shell commands ask first')
  expect((await run("auto")).ran).toEqual(["ls"])
})

test("json coalescing writes a merged delta once it is large", async () => {
  const { agent } = await mockSession([{ text: "done" }])
  const text = (seq: number, t: string): AnyEvent =>
    ({
      seq,
      ts: seq,
      sessionId: agent.sessionId,
      turnId: "turn-test",
      type: "message.delta",
      data: { kind: "text", text: t },
    }) as AnyEvent
  const pending = [text(1, "a".repeat(3000)), text(2, "b".repeat(3000)), text(3, "c")]
  const io = capture()
  expect(await runPrint(agent, "go", true, { io, pending, jsonCoalesce: true })).toBe(0)
  const chunks = io.out
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter((e) => e.type === "message.delta" && e.data.kind === "text" && e.turnId === "turn-test")
    .map((e) => e.data.text.length)
  expect(chunks).toEqual([6000, 1])
})
