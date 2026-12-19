import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { createAi, createMockDialect, type ModelRequest } from "@amira/ai"
import type { Extension, Settings, SettingsLayers } from "@amira/api"
import { SessionStore } from "@amira/core"
import { ULTRA_OFF_MESSAGE, ultraOnMessage } from "@amira/host"
import commandsExtension from "../../../extensions/commands/src/index.ts"
import {
  SPAWN_TEST_TIMEOUT_MS,
  stopSpawn,
  waitForSpawnExit,
  waitForSpawnWork,
} from "../../../scripts/spawn-test.ts"
import { parseCliArgs, USAGE } from "../src/args.ts"
import { resolveConfig } from "../src/config.ts"
import { createCommandHost } from "../src/control.ts"
import { createSession } from "../src/session.ts"

const dir = mkdtempSync(path.join(os.tmpdir(), "amira-ultra-cli-"))
const home = path.join(dir, "home")
const savedHome = process.env.AMIRA_HOME
process.env.AMIRA_HOME = home
afterAll(() => {
  if (savedHome === undefined) delete process.env.AMIRA_HOME
  else process.env.AMIRA_HOME = savedHome
  rmSync(dir, { recursive: true, force: true })
})

const textOf = (req: ModelRequest) =>
  req.messages.map((m) => m.content.map((b) => (b.type === "text" ? b.text : "")).join("")).join("\n")

async function start(settings: Settings, settingsLayers?: SettingsLayers) {
  const mock = createMockDialect([{ text: "ok" }])
  const session = await createSession({
    cwd: dir,
    ai: createAi({ dialects: [mock], providers: [{ id: "mock", dialect: "mock", baseUrl: "" }] }),
    model: "mock/m",
    extensions: [],
    noBuiltins: true,
    settings,
    ...(settingsLayers ? { settingsLayers } : {}),
  })
  return { session, mock }
}

test("--ultra-subagents parses, is in the help, and becomes the flags layer", () => {
  expect(USAGE).toContain("--ultra-subagents")
  const args = parseCliArgs(["-p", "--ultra-subagents", "hi"], dir)
  expect(args.ultraSubagents).toBe(true)
  expect(parseCliArgs(["hi"], dir).ultraSubagents).toBeUndefined()
  const config = resolveConfig(args, home)
  expect(config.settings.subagents?.ultra?.enabled).toBe(true)
  expect(config.settingsLayers.subagents?.at(-1)?.scope).toBe("flags")
})

test("the flag starts the session with the mode on and the model is told with the first turn", async () => {
  const config = resolveConfig(parseCliArgs(["--ultra-subagents"], dir), home)
  const { session, mock } = await start(config.settings, config.settingsLayers)
  expect(session.ultra?.state()).toMatchObject({ on: true, by: { kind: "flag" } })
  expect(session.tree.maxDepth).toBe(3)
  const notice = session.startupEvents.find(
    (e) => e.type === "extension.notice" && e.data.source === "ultra-subagents",
  )
  expect(notice?.type === "extension.notice" && notice.data.text).toContain(
    "Ultra sub-agents mode is on (by --ultra-subagents)",
  )
  expect(session.startupEvents.some((e) => e.type === "subagents.ultra.changed")).toBe(true)
  await session.agent.prompt("go")
  expect(textOf(mock.requests[0]!)).toContain(
    ultraOnMessage({ maxDepth: 3, maxConcurrent: 16, maxAgents: 50 }),
  )
  await session.agent.dispose("exit")
})

test("settings subagents.ultra.enabled starts it on, attributed to settings; off by default", async () => {
  const on = await start({ subagents: { ultra: { enabled: true, maxDepth: 4 } } })
  expect(on.session.ultra?.state()).toMatchObject({ on: true, by: { kind: "settings" }, maxDepth: 4 })
  await on.session.agent.dispose("exit")
  const off = await start({})
  expect(off.session.ultra?.on).toBe(false)
  expect(off.session.host.commands.get("ultra-subagents")?.source).toBe("builtin:host")
  await off.session.agent.dispose("exit")
})

test(
  "amira -p --ultra-subagents reports the mode on stderr",
  async () => {
    const main = path.join(import.meta.dir, "..", "src", "main.ts")
    const runHome = mkdtempSync(path.join(dir, "print-home-"))
    const p = Bun.spawn(
      [process.execPath, main, "-p", "--ultra-subagents", "-m", "mock/m", "--no-builtins", "-C", dir, "hi"],
      {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, AMIRA_TEST_MOCK: JSON.stringify([{ text: "ok" }]), AMIRA_HOME: runHome },
      },
    )
    try {
      const [out, err, code] = await waitForSpawnWork(
        "CLI output",
        Promise.all([
          new Response(p.stdout).text(),
          new Response(p.stderr).text(),
          waitForSpawnExit(p, "CLI"),
        ]),
      )
      expect([code, out]).toEqual([0, "ok\n"])
      expect(err).toContain("Ultra sub-agents mode is on (by --ultra-subagents)")
    } finally {
      await stopSpawn(p, "CLI cleanup")
    }
  },
  SPAWN_TEST_TIMEOUT_MS,
)

test("a real /clear and /resume each tell the model the state its conversation lacks", async () => {
  const mock = createMockDialect([])
  for (let i = 0; i < 20; i++) mock.push({ text: "ok" })
  const session = await createSession({
    model: "mock/m",
    cwd: dir,
    extensions: [],
    noBuiltins: false,
    ai: createAi({ dialects: [mock], providers: [{ id: "mock", dialect: "mock", baseUrl: "" }] }),
    store: SessionStore.create({ cwd: dir }),
    builtins: async () => [{ source: "builtin:commands", extension: commandsExtension }],
  })
  const host = createCommandHost({ session, cwd: dir, home, platform: "win32", announce: () => {} })
  const run = async (line: string) => (await host.run(line, { frontend: "print" })).output.join("\n")
  const on = ultraOnMessage({ maxDepth: 3, maxConcurrent: 16, maxAgents: 50 })
  await run("/ultra-subagents on")
  const first = host.agent.sessionId
  await host.agent.prompt("a")
  expect(textOf(mock.requests.at(-1)!)).toContain(on)
  await run("/clear")
  expect(host.agent.sessionId).not.toBe(first)
  await host.agent.prompt("b")
  expect(textOf(mock.requests.at(-1)!)).toContain(on)
  await run("/ultra-subagents off")
  const second = host.agent.sessionId
  await run(`/resume ${first}`)
  expect(host.agent.sessionId).toBe(first)
  await host.agent.prompt("c")
  const last = mock.requests.at(-1)!
  expect(textOf(last)).toContain(ULTRA_OFF_MESSAGE)
  expect(textOf(last).split(on).length).toBe(2)
  expect(second).not.toBe(first)
  await host.agent.dispose("exit")
})

test("an extension asking while extensions load in print mode is refused at once", async () => {
  let asked: Promise<{ on: boolean; refused?: string }> | undefined
  const asker: Extension = (api) => {
    asked = api.ultraSubagents?.request(true, "at load")
  }
  const session = await createSession({
    model: "mock/m",
    cwd: dir,
    extensions: [],
    noBuiltins: false,
    nonInteractive: true,
    ai: createAi({
      dialects: [createMockDialect([])],
      providers: [{ id: "mock", dialect: "mock", baseUrl: "" }],
    }),
    builtins: async () => [{ source: "asker", extension: asker }],
  })
  expect(await asked).toEqual({
    on: false,
    refused: "nobody can confirm it here (nobody can answer in this session)",
  })
  expect(session.ultra?.on).toBe(false)
  await session.agent.dispose("exit")
})

test("an extension asking while extensions load is refused even where a user could answer later", async () => {
  let asked: Promise<{ on: boolean; refused?: string }> | undefined
  const asker: Extension = (api) => {
    asked = api.ultraSubagents?.request(true, "at load")
  }
  const session = await createSession({
    model: "mock/m",
    cwd: dir,
    extensions: [],
    noBuiltins: false,
    // Interactive or rpc: no frontend is attached while extensions load, so nobody can answer yet.
    nonInteractive: false,
    ai: createAi({
      dialects: [createMockDialect([])],
      providers: [{ id: "mock", dialect: "mock", baseUrl: "" }],
    }),
    builtins: async () => [{ source: "asker", extension: asker }],
  })
  expect(await asked).toEqual({
    on: false,
    refused: "nobody can confirm it here (extensions are still loading)",
  })
  expect(session.ultra?.on).toBe(false)
  await session.agent.dispose("exit")
})
