import { afterEach, beforeEach, expect, mock, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { createAi, createMockDialect, isNoModel, type MockStep, type ProviderConfig } from "@amira/ai"
import type { ExtensionAPI } from "@amira/api"
import { Agent } from "@amira/core"
import { loadSettings, resolveShimmer } from "@amira/host"
import commandsExtension from "../../../extensions/commands/src/index.ts"
import { SPAWN_TEST_TIMEOUT_MS, SPAWN_WAIT_TIMEOUT_MS } from "../../../scripts/spawn-test.ts"
import { parseCliArgs } from "../src/args.ts"
import { resolveConfig } from "../src/config.ts"
import { createCommandHost } from "../src/control.ts"
import { rememberingControl } from "../src/remember-choice.ts"
import { createSession, type Session } from "../src/session.ts"

let root: string
let home: string
let cwd: string
let savedHome: string | undefined
const sessions: Session[] = []
const hosts: ReturnType<typeof createCommandHost>[] = []
const globalFile = () => path.join(home, "settings.json")
const localFile = () => path.join(cwd, ".amira", "settings.local.json")
const json = (file: string) => JSON.parse(readFileSync(file, "utf8"))

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "amira-remember-"))
  home = path.join(root, "home")
  cwd = path.join(root, "project")
  mkdirSync(home)
  mkdirSync(path.join(cwd, ".amira"), { recursive: true })
  savedHome = process.env.AMIRA_HOME
  process.env.AMIRA_HOME = home
})

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.flushChoices()
  for (const session of sessions.splice(0)) {
    await session.agent.dispose()
    session.host.unloadAll()
  }
  if (savedHome === undefined) delete process.env.AMIRA_HOME
  else process.env.AMIRA_HOME = savedHome
  rmSync(root, { recursive: true, force: true })
}, SPAWN_TEST_TIMEOUT_MS)

async function start(
  flags: string[] = [],
  directory = cwd,
  provider?: ProviderConfig,
  steps: MockStep[] = [],
) {
  const args = parseCliArgs(flags, directory, {})
  const config = resolveConfig(args, home)
  const mock = createMockDialect(steps)
  mock.id = provider?.dialect ?? "mock"
  const ai = createAi({
    dialects: [mock],
    providers: provider
      ? [provider]
      : [
          {
            id: "mock",
            dialect: "mock",
            baseUrl: "",
            models: [
              { id: "first", caps: { thinking: true } },
              { id: "second", caps: { thinking: true } },
            ],
          },
        ],
  })
  const session = await createSession({
    ai,
    model: config.settings.model,
    cwd: directory,
    settings: config.settings,
    settingsLayers: config.settingsLayers,
    extensions: [],
    noBuiltins: false,
    nonInteractive: args.print,
    builtins: async () => [{ source: "builtin:commands", extension: commandsExtension }],
  })
  sessions.push(session)
  const commands = createCommandHost({
    session,
    cwd: directory,
    home,
    interactive: !args.print && !args.rpc,
    aliases: { second: "model mock/second" },
  })
  hosts.push(commands)
  return { session, commands, config, mock }
}

test(
  "interactive commands save both choices on each change, and the last change wins",
  async () => {
    const { commands } = await start()
    expect((await commands.run("/second", { frontend: "tui" })).ok).toBe(true)
    await commands.flushChoices()
    for (const file of [globalFile(), localFile()]) {
      expect(json(file)).toEqual({ model: "mock/second", thinking: "default" })
    }
    expect((await commands.run("/thinking high", { frontend: "tui" })).ok).toBe(true)
    await commands.flushChoices()
    expect(json(localFile()).thinking).toBe("high")
    commands.control.setThinking("max")
    commands.control.setModel("mock/first")
    await commands.flushChoices()
    for (const file of [globalFile(), localFile()]) {
      expect(json(file)).toEqual({ model: "mock/first", thinking: "max" })
    }
  },
  SPAWN_TEST_TIMEOUT_MS,
)

test(
  "fast commands remember the preference even when unavailable, and reload it",
  async () => {
    const { commands, session } = await start()
    expect(commands.control.info().fastMode).toEqual({ requested: false, applied: false })
    expect((await commands.run("/fast on", { frontend: "tui" })).ok).toBe(true)
    expect(session.agent.fastMode).toBe(true)
    expect(commands.control.info().fastMode).toEqual({ requested: true, applied: false })
    await commands.flushChoices()
    for (const file of [globalFile(), localFile()]) expect(json(file).fastMode).toBe(true)
    expect((await commands.run("/fast status", { frontend: "tui" })).ok).toBe(true)
    const reloaded = await start()
    expect(reloaded.session.agent.fastMode).toBe(true)
    await commands.control.newSession()
    expect(commands.control.info().fastMode?.requested).toBe(true)
    expect((await commands.run("/fast", { frontend: "tui" })).ok).toBe(true)
    await commands.flushChoices()
    for (const file of [globalFile(), localFile()]) expect(json(file).fastMode).toBe(false)
    expect((await commands.run("/fast off", { frontend: "tui" })).ok).toBe(true)
    await commands.flushChoices()
    expect((await start()).session.agent.fastMode).toBe(false)
  },
  SPAWN_TEST_TIMEOUT_MS,
)

test(
  "fast applies immediately on supported models and status reports the last response",
  async () => {
    const mock = createMockDialect([
      { text: "fast reply", usage: { speed: "fast" } },
      { text: "plain reply", usage: { speed: "standard" } },
      { text: "fast again" },
    ])
    mock.id = "anthropic-messages"
    const ai = createAi({
      dialects: [mock],
      providers: [
        {
          id: "claude",
          dialect: mock.id,
          baseUrl: "https://api.anthropic.com",
          models: [
            {
              id: "claude-opus-5",
              fast: { kind: "anthropic-speed" },
              cost: { input: 5, output: 25, fast: { input: 10, output: 50 } },
            },
            { id: "claude-opus-4-7" },
          ],
        },
      ],
    })
    const session = await createSession({
      ai,
      model: "claude/claude-opus-5",
      cwd,
      settings: { fastMode: true },
      extensions: [],
      noBuiltins: false,
      builtins: async () => [{ source: "builtin:commands", extension: commandsExtension }],
    })
    sessions.push(session)
    const commands = createCommandHost({ session, cwd, home, interactive: true })
    hosts.push(commands)
    await session.agent.prompt("one")
    expect(mock.requests[0]?.fastMode).toBe(true)
    expect(commands.control.info().fastMode).toEqual({ requested: true, applied: true, used: "fast" })
    commands.control.setModel("claude/claude-opus-4-7")
    await session.agent.prompt("two")
    expect(mock.requests[1]).not.toHaveProperty("fastMode")
    expect(commands.control.info().fastMode).toEqual({ requested: true, applied: false, used: "standard" })
    commands.control.setModel("claude/claude-opus-5")
    await session.agent.prompt("three")
    expect(mock.requests[2]?.fastMode).toBe(true)
    expect(commands.control.info().fastMode).toEqual({
      requested: true,
      applied: true,
      pricingUnknown: true,
    })
  },
  SPAWN_TEST_TIMEOUT_MS,
)

test.each(["openai-chat", "openai-responses"])(
  "%s fast commands persist a provider-neutral preference and report actual service tiers",
  async (dialect) => {
    const provider: ProviderConfig = {
      id: "gateway",
      dialect,
      baseUrl: "https://provider.invalid",
      catalogId: false,
      models: [
        {
          id: "priority",
          fast: { kind: "service-tier", value: "priority" },
          cost: { input: 2, output: 20 },
        },
        { id: "plain", fast: false },
      ],
    }
    const { session, commands, mock } = await start(["-m", "gateway/priority"], cwd, provider, [
      { text: "priority reply", usage: { input: 1000, output: 100, serviceTier: "priority" } },
      { text: "downgraded reply", usage: { serviceTier: "default" } },
      { text: "unknown reply" },
    ])
    expect(commands.control.info().fastMode).toEqual({ requested: false, applied: false })
    const enabled = await commands.run("/fast on", { frontend: "tui" })
    expect(enabled.ok).toBe(true)
    expect(enabled.output.join("\n")).toContain("Last response: not reported")
    await commands.flushChoices()
    for (const file of [globalFile(), localFile()]) {
      expect(json(file)).toMatchObject({ model: "gateway/priority", fastMode: true })
      expect(json(file)).not.toHaveProperty("serviceTier")
    }
    expect((await start([], cwd, provider)).session.agent.fastModeApplied).toBe(true)

    await session.agent.prompt("one")
    expect(mock.requests[0]?.fastMode).toBe(true)
    expect(commands.control.info().fastMode).toEqual({
      requested: true,
      applied: true,
      used: "priority",
      pricingUnknown: true,
    })
    expect(commands.control.replies().at(-1)?.usage).toMatchObject({
      serviceTier: "priority",
      speed: "fast",
      cost: 0.004,
      pricingUnknown: true,
    })
    const status = await commands.run("/fast status", { frontend: "tui" })
    expect(status.ok).toBe(true)
    expect(status.output.join("\n")).toContain("Last response: priority")
    expect(status.output.join("\n")).toContain("Premium pricing unknown; costs use a standard-rate estimate.")
    const cost = await commands.run("/usage", { frontend: "tui" })
    expect(cost.ok).toBe(true)
    expect(cost.output.join("\n")).toContain("standard-rate estimate")

    await session.agent.prompt("two")
    expect(commands.control.info().fastMode).toEqual({ requested: true, applied: true, used: "default" })
    const downgraded = await commands.run("/fast status", { frontend: "tui" })
    expect(downgraded.output.join("\n")).toContain("Last response: default")
    expect(downgraded.output.join("\n")).not.toContain("Premium pricing unknown")
    await session.agent.prompt("three")
    expect(commands.control.info().fastMode).toEqual({ requested: true, applied: true, pricingUnknown: true })
    expect(mock.requests.map((request) => request.fastMode)).toEqual([true, true, true])

    commands.control.setModel("gateway/plain")
    expect(commands.control.info().fastMode).toMatchObject({ requested: true, applied: false })
    commands.control.setModel("gateway/priority")
    expect(commands.control.info().fastMode).toMatchObject({ requested: true, applied: true })
    expect((await commands.run("/fast off", { frontend: "tui" })).ok).toBe(true)
    await commands.flushChoices()
    for (const file of [globalFile(), localFile()]) expect(json(file).fastMode).toBe(false)
    expect((await start([], cwd, provider)).session.agent.fastMode).toBe(false)
  },
  SPAWN_TEST_TIMEOUT_MS,
)

test.each(["https://api.moonshot.ai/v1", "https://api.moonshot.cn/v1", "https://api.kimi.com/coding/v1"])(
  "first-party Kimi fast status directs users to the highspeed model at %s",
  async (baseUrl) => {
    const { session, commands, mock } = await start(
      ["-m", "kimi/kimi-k2.5"],
      cwd,
      {
        id: "kimi",
        dialect: "openai-chat",
        baseUrl,
        catalogId: false,
        models: [{ id: "kimi-k2.5" }],
      },
      [{ text: "standard reply" }],
    )
    expect((await commands.run("/fast on", { frontend: "tui" })).ok).toBe(true)
    expect(commands.control.info().fastMode).toEqual({
      requested: true,
      applied: false,
      unavailableReason: "not available; use the highspeed model",
    })
    const status = await commands.run("/fast status", { frontend: "tui" })
    expect(status.ok).toBe(true)
    expect(status.output.join("\n")).toContain("not available; use the highspeed model")
    await session.agent.prompt("go")
    expect(mock.requests[0]).not.toHaveProperty("fastMode")
    expect(session.agent.fastMode).toBe(true)
    await commands.flushChoices()
    for (const file of [globalFile(), localFile()]) expect(json(file).fastMode).toBe(true)
  },
  SPAWN_TEST_TIMEOUT_MS,
)

test("non-interactive fast commands do not write settings", async () => {
  const { commands, session } = await start(["--rpc"])
  expect((await commands.run("/fast on", { frontend: "rpc" })).ok).toBe(true)
  expect(session.agent.fastMode).toBe(true)
  await commands.flushChoices()
  expect(existsSync(globalFile())).toBe(false)
  expect(existsSync(localFile())).toBe(false)
})

test(
  "theme choices preserve nested settings and share the ordered choice writer",
  async () => {
    const original =
      '{\n  "tui": { "theme": "amira", "colorDepth": "256", "themeVariant": "light" },\n  "model": "mock/first"\n}\n'
    for (const file of [globalFile(), localFile()]) writeFileSync(file, original)
    const { commands } = await start()
    commands.rememberTheme("amber", "dark")
    commands.rememberTheme("lavender", "auto")
    await commands.flushChoices()
    for (const file of [globalFile(), localFile()]) {
      expect(readFileSync(file, "utf8")).toBe(
        original.replace('"amira"', '"lavender"').replace('"light"', '"auto"'),
      )
    }
  },
  SPAWN_TEST_TIMEOUT_MS,
)

test(
  "shimmer writeback preserves unrelated nested settings and omitted overrides",
  async () => {
    const tui = { theme: "amira", themeVariant: "light", colorDepth: "256", bell: true, shimmer: "wave" }
    for (const file of [globalFile(), localFile()])
      writeFileSync(file, `${JSON.stringify({ tui, model: "mock/first", thinking: "high" }, null, 2)}\n`)
    const { commands } = await start()
    commands.rememberTheme("amber", "dark")
    await commands.flushChoices()
    for (const file of [globalFile(), localFile()])
      expect(json(file)).toEqual({
        tui: { ...tui, theme: "amber", themeVariant: "dark" },
        model: "mock/first",
        thinking: "high",
      })

    const shimmer = {
      style: "bounce",
      width: 9,
      period: 2200,
      edge: "linear",
      direction: "rtl",
      colors: { dark: ["#110000", "#220000"], light: ["#001100", "#002200"] },
    } as const
    commands.rememberTheme("lavender", "auto", shimmer)
    await commands.flushChoices()
    for (const file of [globalFile(), localFile()])
      expect(json(file)).toEqual({
        tui: { ...tui, theme: "lavender", themeVariant: "auto", shimmer },
        model: "mock/first",
        thinking: "high",
      })
    commands.rememberTheme("burnt", "light")
    await commands.flushChoices()
    for (const file of [globalFile(), localFile()]) expect(json(file).tui.shimmer).toEqual(shimmer)
  },
  SPAWN_TEST_TIMEOUT_MS,
)

test.each([undefined, {}] as const)(
  "explicit %s removes shimmer without changing other tui fields",
  async (shimmer) => {
    const original = {
      tui: { theme: "amira", themeVariant: "dark", colorDepth: "256", shimmer: { style: "wave", width: 9 } },
      keep: true,
    }
    for (const file of [globalFile(), localFile()]) writeFileSync(file, JSON.stringify(original))
    const { commands } = await start()
    commands.rememberTheme("amber", "light", shimmer)
    await commands.flushChoices()
    for (const file of [globalFile(), localFile()])
      expect(json(file)).toEqual({
        tui: { theme: "amber", themeVariant: "light", colorDepth: "256" },
        keep: true,
      })
  },
  SPAWN_TEST_TIMEOUT_MS,
)

test.each(["soft", { preset: "soft" }, { preset: "sweep" }] as const)(
  "explicit soft preset %s is persisted on a pulse theme",
  async (shimmer) => {
    const { commands, session } = await start()
    session.host.themes.register({ name: "custom", shimmerEffect: "pulse" }, "user")
    commands.rememberTheme("custom", "dark", shimmer)
    await commands.flushChoices()
    for (const file of [globalFile(), localFile()])
      expect(json(file).tui).toEqual({
        theme: "custom",
        themeVariant: "dark",
        shimmer:
          typeof shimmer === "string"
            ? "soft"
            : { preset: "soft", style: "sweep", width: 6, period: 1800, edge: "soft", direction: "ltr" },
      })
  },
  SPAWN_TEST_TIMEOUT_MS,
)

test(
  "customized shimmer preset survives an actual three-layer settings reload",
  async () => {
    const projectFile = path.join(cwd, ".amira", "settings.json")
    const project = {
      tui: { shimmer: { style: "pulse", period: 4000, width: 12, edge: "hard", direction: "rtl" } },
    }
    writeFileSync(projectFile, JSON.stringify(project))
    const { commands } = await start()
    commands.rememberTheme("amira", "dark", { preset: "off", width: 7 })
    await commands.flushChoices()

    const reloaded = loadSettings({ cwd, home })
    expect(reloaded.files).toEqual([globalFile(), projectFile, localFile()])
    const knobs = {
      style: "off",
      width: 7,
      period: 1800,
      edge: "soft",
      direction: "ltr",
    } satisfies ReturnType<typeof resolveShimmer>
    expect(resolveShimmer("wave", reloaded.settings.tui?.shimmer)).toEqual(knobs)
    for (const file of [globalFile(), localFile()])
      expect(json(file).tui).toEqual({
        theme: "amira",
        themeVariant: "dark",
        shimmer: { preset: "off", ...knobs },
      })
    expect(json(projectFile)).toEqual(project)
  },
  SPAWN_TEST_TIMEOUT_MS,
)

test("shimmer choices remain ordered across a delayed project eligibility probe", async () => {
  const { commands } = await start(["--rpc"])
  const gate = Promise.withResolvers<string | undefined>()
  const probe = mock(async (_cwd: string, args: string[]) => (args[0] === "rev-parse" ? gate.promise : ""))
  const choices = rememberingControl(commands.control, () => commands.agent, cwd, home, probe)
  try {
    choices.rememberTheme("amber", "dark", "wave")
    choices.rememberTheme("burnt", "light", undefined)
    choices.rememberTheme("lavender", "auto", { period: 2000 })
    expect(json(globalFile()).tui).toEqual({
      theme: "lavender",
      themeVariant: "auto",
      shimmer: { period: 2000 },
    })
    expect(existsSync(localFile())).toBe(false)
    gate.resolve("true")
    await choices.flush()
    expect(json(localFile())).toEqual(json(globalFile()))
    choices.rememberTheme("amira", "auto", undefined)
    await choices.flush()
    for (const file of [globalFile(), localFile()])
      expect(json(file).tui).toEqual({ theme: "amira", themeVariant: "auto" })
  } finally {
    gate.resolve("true")
    await choices.flush()
  }
})

test.each(["-p", "--rpc"])("%s never saves a theme choice", async (mode) => {
  const flags = mode === "-p" ? [mode, "hello"] : [mode]
  const { commands } = await start(flags)
  commands.rememberTheme("amber", "dark")
  await commands.flushChoices()
  expect(existsSync(globalFile())).toBe(false)
  expect(existsSync(localFile())).toBe(false)
})

test.each([false, true])(
  "theme project write requires git ignore (ignored=%s)",
  async (ignored) => {
    execFileSync("git", ["init", "--quiet", cwd], { timeout: SPAWN_WAIT_TIMEOUT_MS })
    if (ignored) writeFileSync(path.join(cwd, ".gitignore"), ".amira/settings.local.json\n")
    const { commands } = await start()
    commands.rememberTheme("burnt", "light")
    await commands.flushChoices()
    expect(json(globalFile())).toEqual({ tui: { theme: "burnt", themeVariant: "light" } })
    expect(existsSync(localFile())).toBe(ignored)
    if (ignored) expect(json(localFile())).toEqual({ tui: { theme: "burnt", themeVariant: "light" } })
  },
  SPAWN_TEST_TIMEOUT_MS,
)

test(
  "picker selections use the same remembered interactive controls",
  async () => {
    const { session, commands } = await start()
    const picks = ["mock/second", "high"]
    session.agent.bus.subscribe((event) => {
      if (event.type === "ui.request" && event.data.kind === "select") {
        const pick = picks.shift()!
        const option = event.data.options.find((option) => option.startsWith(pick))!
        session.host.ui.respond(event.data.requestId, option)
      }
    })
    expect((await commands.run("/model", { frontend: "tui" })).ok).toBe(true)
    await commands.flushChoices()
    expect(json(localFile())).toEqual({ model: "mock/second", thinking: "high" })
    expect(json(globalFile())).toEqual(json(localFile()))
  },
  SPAWN_TEST_TIMEOUT_MS,
)

test(
  "project choices survive global changes; a new project falls back to the global choice",
  async () => {
    const first = await start()
    first.commands.control.setModel("mock/second")
    first.commands.control.setThinking("high")
    await first.commands.flushChoices()
    const other = path.join(root, "other")
    mkdirSync(path.join(other, ".amira"), { recursive: true })
    const second = await start([], other)
    expect(second.commands.control.info()).toMatchObject({
      model: { provider: "mock", model: "second" },
      thinkingLevel: "high",
    })
    second.commands.control.setModel("mock/first")
    second.commands.control.setThinking("low")
    await second.commands.flushChoices()
    const restarted = await start()
    expect(restarted.commands.control.info()).toMatchObject({
      model: { provider: "mock", model: "second" },
      thinkingLevel: "high",
    })
    expect((await start([], other)).commands.control.info().thinkingLevel).toBe("low")
  },
  SPAWN_TEST_TIMEOUT_MS,
)

test(
  "flags and env are one-off until an actual interactive change",
  async () => {
    writeFileSync(globalFile(), '{"model":"mock/first","thinking":"low"}')
    const original = readFileSync(globalFile(), "utf8")
    const { commands } = await start(["-m", "mock/second", "--thinking", "max"])
    expect(commands.control.info().thinkingLevel).toBe("max")
    expect(commands.control.info().model.model).toBe("second")
    expect(readFileSync(globalFile(), "utf8")).toBe(original)
    expect(existsSync(localFile())).toBe(false)
    commands.control.setModel("mock/second")
    commands.control.setThinking("max")
    expect(existsSync(localFile())).toBe(false)
    commands.control.setThinking("high")
    await commands.flushChoices()
    expect(json(localFile())).toEqual({ model: "mock/second", thinking: "high" })
    const envArgs = parseCliArgs([], cwd, { AMIRA_MODEL: "mock/first" })
    expect(resolveConfig(envArgs, home).settings.model).toBe("mock/first")
    expect(
      resolveConfig(parseCliArgs(["-m", "mock/second"], cwd, { AMIRA_MODEL: "mock/first" }), home).settings
        .model,
    ).toBe("mock/second")
  },
  SPAWN_TEST_TIMEOUT_MS,
)

test.each(["-p", "--rpc"])("%s controls never save model or effort", async (mode) => {
  const flags = [mode, "-m", "mock/first", "--thinking", "low"]
  if (mode === "-p") flags.push("hello")
  const { commands } = await start(flags)
  commands.control.setModel("mock/second")
  commands.control.setThinking("max")
  await commands.flushChoices()
  expect(existsSync(globalFile())).toBe(false)
  expect(existsSync(localFile())).toBe(false)
})

test("extensions and child agents never save, even in an interactive host", async () => {
  const { session, commands } = await start()
  let api: ExtensionAPI | undefined
  await session.host.load((extensionApi) => {
    api = extensionApi
  }, "test:programmatic")
  api!.session()!.setModel("mock/second")
  api!.session()!.setThinking("high")
  session.agent.setModel(session.ai.model("mock/first"))
  expect(existsSync(globalFile())).toBe(false)
  const child = new Agent({
    ai: session.ai,
    model: session.ai.model("mock/first"),
    cwd,
    tree: session.tree,
    parentSessionId: session.agent.sessionId,
  })
  commands.switchTo(child)
  try {
    commands.control.setModel("mock/second")
    commands.control.setThinking("max")
    commands.rememberTheme("amber", "dark")
    await commands.flushChoices()
    expect(existsSync(globalFile())).toBe(false)
    expect(existsSync(localFile())).toBe(false)
  } finally {
    await child.dispose()
  }
})

test.each([false, true])(
  "extension slash commands do not save (override=%s)",
  async (override) => {
    const { session, commands } = await start()
    await session.host.load((api) => {
      api.registerCommand({
        name: override ? "model" : "auto-model",
        description: "Choose a model programmatically",
        aliases: ["automatic"],
        override,
        args: {
          complete: (_prefix, ctx) => {
            ctx.session.setThinking("low")
            return []
          },
        },
        run: (_args, ctx) => {
          ctx.session.setModel("mock/second")
          ctx.session.setThinking("high")
        },
      })
    }, "test:commands")
    await commands.complete("/automatic ")
    expect((await commands.run("/automatic", { frontend: "tui", onSend: () => undefined })).ok).toBe(true)
    await commands.flushChoices()
    expect(commands.control.info()).toMatchObject({ model: { model: "second" }, thinkingLevel: "high" })
    expect(existsSync(globalFile())).toBe(false)
    expect(existsSync(localFile())).toBe(false)
    session.host.unload("test:commands")
    expect((await commands.run("/model mock/first", { frontend: "tui" })).ok).toBe(true)
    await commands.flushChoices()
    expect(json(localFile())).toEqual({ model: "mock/first", thinking: "high" })
  },
  SPAWN_TEST_TIMEOUT_MS,
)

test("extension skills and input handlers also receive non-saving controls", async () => {
  const { session, commands } = await start()
  await session.host.load((api) => {
    api.registerSkill({
      name: "auto-model",
      description: "Choose a model",
      run: (_args, ctx) => ctx.session.setModel("mock/second"),
    })
    api.registerInputHandler({
      name: "auto-thinking",
      claims: (line) => line === "auto-thinking",
      run: (_line, ctx) => ctx.session.setThinking("high"),
    })
  }, "test:inputs")
  expect((await commands.runSkill("$auto-model", { frontend: "tui" })).ok).toBe(true)
  expect((await commands.runInput("auto-thinking", { frontend: "tui" })).ok).toBe(true)
  await commands.flushChoices()
  expect(existsSync(globalFile())).toBe(false)
  expect(existsSync(localFile())).toBe(false)
})

test("a slow eligibility probe is lazy, nonblocking, cached, and cannot reorder choices", async () => {
  const { commands } = await start(["--rpc"])
  const gate = Promise.withResolvers<string | undefined>()
  const probe = mock(async (_cwd: string, args: string[]) => (args[0] === "rev-parse" ? gate.promise : ""))
  const choices = rememberingControl(commands.control, () => commands.agent, cwd, home, probe)
  expect(probe).not.toHaveBeenCalled()
  try {
    choices.control.setModel("mock/second")
    choices.control.setThinking("high")
    choices.control.setModel("mock/first")
    choices.control.setThinking("max")
    expect(json(globalFile())).toEqual({ model: "mock/first", thinking: "max" })
    let settled = false
    const flushing = choices.flush().then(() => {
      settled = true
    })
    await Bun.sleep(0)
    expect(settled).toBe(false)
    expect(existsSync(localFile())).toBe(false)
    expect(probe).toHaveBeenCalledTimes(1)
    gate.resolve("true")
    await flushing
    expect(json(localFile())).toEqual({ model: "mock/first", thinking: "max" })
    choices.control.setThinking("low")
    await choices.flush()
    expect(json(localFile()).thinking).toBe("low")
    expect(probe.mock.calls.map(([, args]) => args[0])).toEqual(["rev-parse", "check-ignore"])
  } finally {
    gate.resolve("true")
    await choices.flush()
  }
})

test("unsafe-project warning and eligibility probes occur once per session", async () => {
  const { session, commands } = await start(["--rpc"])
  const warnings: string[] = []
  session.agent.bus.subscribe((event) => {
    if (event.type === "extension.error") warnings.push(event.data.error)
  })
  const probe = mock(async (_cwd: string, args: string[]) => (args[0] === "rev-parse" ? "true" : undefined))
  const choices = rememberingControl(commands.control, () => commands.agent, cwd, home, probe)
  choices.control.setThinking("high")
  choices.control.setThinking("max")
  await choices.flush()
  choices.control.setThinking("low")
  await choices.flush()
  await session.agent.bus.flush()
  expect(probe).toHaveBeenCalledTimes(2)
  expect(warnings).toHaveLength(1)
  expect(existsSync(localFile())).toBe(false)
  const next = new Agent({
    ai: session.ai,
    model: session.ai.model("mock/first"),
    cwd,
    tree: session.tree,
    bus: session.agent.bus,
  })
  commands.switchTo(next)
  try {
    choices.control.setThinking("high")
    await choices.flush()
    await session.agent.bus.flush()
    expect(probe).toHaveBeenCalledTimes(4)
    expect(warnings).toHaveLength(2)
  } finally {
    await next.dispose()
  }
})

test(
  "default effort is remembered instead of exposing a lower project setting",
  async () => {
    writeFileSync(path.join(cwd, ".amira", "settings.json"), '{"thinking":"high"}')
    const { commands } = await start()
    commands.control.setThinking(undefined)
    await commands.flushChoices()
    expect(json(localFile()).thinking).toBe("default")
    expect(json(globalFile()).thinking).toBe("default")
    expect((await start()).commands.control.info()).not.toHaveProperty("thinkingLevel")
  },
  SPAWN_TEST_TIMEOUT_MS,
)

test(
  "existing keys, nested formatting, order, BOM and CRLF are preserved",
  async () => {
    const original =
      '\uFEFF{\r\n\t"custom": { "nested" : [1, {"model":"not-a-setting"}] },\r\n\t"model" : "mock/first",\r\n\t"thinking": "low",\r\n\t"shell": "auto"\r\n}\r\n'
    for (const file of [globalFile(), localFile()]) writeFileSync(file, original)
    const { commands } = await start()
    commands.control.setModel("mock/second")
    commands.control.setThinking("max")
    await commands.flushChoices()
    for (const file of [globalFile(), localFile()]) {
      expect(readFileSync(file, "utf8")).toBe(
        original.replace('"mock/first"', '"mock/second"').replace('"low"', '"max"'),
      )
    }
  },
  SPAWN_TEST_TIMEOUT_MS,
)

test.each(["{invalid", "null", "[]"])(
  "invalid settings %s stay untouched; the other file still saves",
  async (invalid) => {
    const { session, commands } = await start()
    const warnings: string[] = []
    session.agent.bus.subscribe((event) => {
      if (event.type === "extension.error" && event.data.source === "settings")
        warnings.push(event.data.error)
    })
    writeFileSync(localFile(), invalid)
    commands.control.setThinking("high")
    await commands.flushChoices()
    await session.agent.bus.flush()
    expect(readFileSync(localFile(), "utf8")).toBe(invalid)
    expect(json(globalFile()).thinking).toBe("high")
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain("Choice not saved:")
    expect(warnings[0]).not.toContain("\n")
    writeFileSync(globalFile(), invalid)
    rmSync(localFile())
    commands.control.setThinking("low")
    await commands.flushChoices()
    expect(readFileSync(globalFile(), "utf8")).toBe(invalid)
    expect(json(localFile()).thinking).toBe("low")
  },
  SPAWN_TEST_TIMEOUT_MS,
)

test.each(["bare", "user"])(
  "no project (%s) only saves globally",
  async (scope) => {
    const directory = path.join(root, scope)
    mkdirSync(directory)
    if (scope === "user") {
      home = path.join(directory, ".amira")
      mkdirSync(home)
      process.env.AMIRA_HOME = home
    }
    const { commands } = await start([], directory)
    commands.control.setThinking("max")
    await commands.flushChoices()
    expect(json(globalFile()).thinking).toBe("max")
    expect(existsSync(path.join(directory, ".amira", "settings.local.json"))).toBe(false)
    if (scope === "bare") expect(existsSync(path.join(directory, ".amira"))).toBe(false)
  },
  SPAWN_TEST_TIMEOUT_MS,
)

test(
  "repository project choices must be ignored and untracked; scope stays at cwd",
  async () => {
    execFileSync("git", ["init", "--quiet", cwd], { timeout: SPAWN_WAIT_TIMEOUT_MS })
    const { session, commands } = await start()
    const warnings: string[] = []
    session.agent.bus.subscribe((event) => {
      if (event.type === "extension.error") warnings.push(event.data.error)
    })
    commands.control.setThinking("high")
    await commands.flushChoices()
    await session.agent.bus.flush()
    expect(existsSync(localFile())).toBe(false)
    expect(json(globalFile()).thinking).toBe("high")
    expect(warnings.some((warning) => warning.includes("keep it untracked"))).toBe(true)
    writeFileSync(path.join(cwd, ".gitignore"), "**/.amira/settings.local.json\n")
    commands.control.setThinking("max")
    await commands.flushChoices()
    await session.agent.bus.flush()
    expect(existsSync(localFile())).toBe(false)
    expect(warnings).toHaveLength(1)
    const ignored = await start()
    ignored.commands.control.setThinking("high")
    await ignored.commands.flushChoices()
    expect(json(localFile()).thinking).toBe("high")
    execFileSync("git", ["-C", cwd, "add", "--force", ".amira/settings.local.json"], {
      timeout: SPAWN_WAIT_TIMEOUT_MS,
    })
    const tracked = await start()
    tracked.commands.control.setThinking("low")
    await tracked.commands.flushChoices()
    expect(json(localFile()).thinking).toBe("high")
    const nested = path.join(cwd, "nested")
    mkdirSync(nested)
    const inner = await start([], nested)
    inner.commands.control.setThinking("max")
    await inner.commands.flushChoices()
    expect(json(path.join(nested, ".amira", "settings.local.json")).thinking).toBe("max")
    expect(json(localFile()).thinking).toBe("high")
  },
  SPAWN_TEST_TIMEOUT_MS,
)

test("a remembered missing provider uses the stored-session fallback without deleting the key", async () => {
  writeFileSync(localFile(), '{"model":"removed/model","thinking":"high"}')
  const original = readFileSync(localFile(), "utf8")
  const { session } = await start()
  expect(session.agent.model.id).toBe("first")
  expect(session.startupEvents).toContainEqual(
    expect.objectContaining({
      type: "extension.notice",
      data: {
        source: "settings",
        level: "warning",
        text: 'settings model "removed/model" ignored: provider "removed" is not configured; using mock/first.',
      },
    }),
  )
  expect(readFileSync(localFile(), "utf8")).toBe(original)
  const empty = await createSession({
    ai: createAi({ providers: [] }),
    model: "removed/model",
    settings: { model: "removed/model" },
    cwd,
    extensions: [],
    noBuiltins: true,
  })
  sessions.push(empty)
  expect(isNoModel(empty.agent.model)).toBe(true)
  expect(empty.startupEvents).toContainEqual(
    expect.objectContaining({
      type: "extension.notice",
      data: {
        source: "settings",
        level: "warning",
        text: 'settings model "removed/model" ignored: provider "removed" is not configured; no model selected.',
      },
    }),
  )
  expect(empty.modelNotice).toBe(
    "No providers configured — add one with /provider add, then pick a model with /model.",
  )
  expect(readFileSync(localFile(), "utf8")).toBe(original)
  await expect(start(["-m", "removed/model"])).rejects.toThrow(/removed/)
})
