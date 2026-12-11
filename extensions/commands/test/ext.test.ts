import { afterEach, beforeEach, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import {
  type ExtensionAdmin,
  type ExtensionProgress,
  type ExtensionStatusMetadata,
  extensionStatusNotice,
  type ManagedExtension,
  type SessionControl,
  type UiRequest,
} from "@amira/api"
import { createAi, createMockDialect } from "../../../packages/ai/src/index.ts"
import { Agent, EventBus, InterceptorRegistry, ToolRegistry } from "../../../packages/core/src/index.ts"
import {
  createExtensionAdmin,
  DEFAULT_INDEX_URL,
  packageScope,
  readLock,
} from "../../../packages/extensions/src/index.ts"
import { CommandHost, ExtensionHost, loadSettings } from "../../../packages/host/src/index.ts"
import { SPAWN_TEST_TIMEOUT_MS, stopSpawn, waitForSpawnExit } from "../../../scripts/spawn-test.ts"
import { spawnWorkScope, waitForSpawnWork } from "../../builtin-tools/test/util.ts"
import { extensionProgressLines, extensionRows, parseExtArgs } from "../src/ext-command.ts"
import commandsExtension from "../src/index.ts"

const work = spawnWorkScope("extension package operations cleanup")
let dir: string
let home: string
let cwd: string
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "amira-tui-ext-"))
  home = path.join(dir, "home")
  cwd = path.join(dir, "project")
  mkdirSync(home)
  mkdirSync(cwd)
})
afterEach(async () => {
  await work.cleanup()
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
}, SPAWN_TEST_TIMEOUT_MS)

async function git(repo: string, ...args: string[]) {
  const child = work.own(
    Bun.spawn(
      [
        "git",
        "-c",
        "user.name=fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd: repo, stdout: "ignore", stderr: "pipe" },
    ),
  )
  try {
    const [output, code] = await waitForSpawnWork(
      "git fixture stderr",
      Promise.all([new Response(child.stderr).text(), waitForSpawnExit(child, `git ${args.join(" ")}`)]),
    )
    if (code) throw new Error(output)
  } finally {
    await stopSpawn(child, "extension git fixture cleanup")
  }
}

async function fixture() {
  const repo = path.join(dir, "repo")
  mkdirSync(repo)
  const manifest = (version: string) =>
    writeFileSync(
      path.join(repo, "package.json"),
      JSON.stringify({ name: "fixture", version, type: "module", description: "Local fixture", amira: {} }),
    )
  manifest("1.0.0")
  writeFileSync(path.join(repo, "index.ts"), "export default () => {}\n")
  await git(repo, "init", "-q", "-b", "main")
  await git(repo, "add", "-A")
  await git(repo, "commit", "-q", "-m", "fixture one")
  const indexFile = path.join(dir, "index.json")
  const index = (version = "1.0.0") =>
    writeFileSync(
      indexFile,
      JSON.stringify({
        schemaVersion: 1,
        extensions: [
          {
            name: "fixture",
            version,
            description: "Local fixture",
            source: { git: pathToFileURL(repo).href },
          },
          {
            name: "available",
            version: "1.0.0",
            description: "Other fixture",
            source: { git: pathToFileURL(repo).href },
          },
        ],
      }),
    )
  index()
  const admin = createExtensionAdmin(
    { home, cwd },
    {
      index: { url: pathToFileURL(indexFile).href },
      fetch: (() => {
        throw new Error("network forbidden")
      }) as unknown as typeof fetch,
    },
  )
  return { admin, repo, manifest, index }
}

async function setup(
  admin: ExtensionAdmin,
  answer: (r: UiRequest) => unknown = () => undefined,
  busy = false,
) {
  const bus = new EventBus()
  const host = new ExtensionHost({
    bus,
    interceptors: new InterceptorRegistry(),
    tools: new ToolRegistry(),
    cwd,
    settingsSources: { home, cwd },
  })
  await host.load(commandsExtension, "builtin:commands")
  const ai = createAi({
    dialects: [createMockDialect([])],
    providers: [{ id: "mock", dialect: "mock", baseUrl: "" }],
  })
  const agent = new Agent({ ai, model: ai.model("mock/m"), cwd, bus })
  let reloads = 0
  const control = {
    extensionAdmin: admin,
    setThinking: () => {},
    info: () => ({ id: agent.sessionId, cwd, busy }),
    reloadExtensions: async () => {
      if (busy) throw new Error("a turn is running; reload after it ends")
      reloads++
      return undefined
    },
  } as unknown as SessionControl
  const commands = new CommandHost({ registry: host.commands, bus, ui: host.ui, control, agent })
  const asked: UiRequest[] = []
  bus.subscribe((e) => {
    if (e.type !== "ui.request") return
    asked.push(e.data)
    const value = answer(e.data)
    if (value === undefined) host.ui.cancel(e.data.requestId)
    else expect(host.ui.respond(e.data.requestId, value)).toBeUndefined()
  })
  const run = (line: string, signal?: AbortSignal) =>
    work.run((owned) => commands.run(line, { frontend: "tui", signal: owned }), signal)
  return { run, commands, host, bus, asked, reloads: () => reloads }
}

test("/ext parsing validates arity and flags, preserving explicit scope", () => {
  expect(parseExtArgs("")).toEqual({ names: [], scope: "user" })
  expect(parseExtArgs("install fixture --project")).toEqual({
    sub: "install",
    names: ["fixture"],
    scope: "project",
  })
  expect(parseExtArgs("config latex")).toEqual({ sub: "config", names: ["latex"], scope: "user" })
  expect(parseExtArgs("update one two").names).toEqual(["one", "two"])
  expect(parseExtArgs("search local fixture").names.join(" ")).toBe("local fixture")
  for (const args of [
    "nope",
    "constructor",
    "toString",
    "__proto__",
    "install",
    "config",
    "config one two",
    "config one --project",
    "remove one two",
    "install a --quiet",
    "--project",
    "update --project --project",
    "disable a --project",
    "enable a --project",
    "search a --project",
  ])
    expect(() => parseExtArgs(args)).toThrow()
})

test("/ext config accepts quoted absolute paths without interpreting Windows separators as escapes", () => {
  expect(parseExtArgs('config "C:\\extensions\\my extension.ts"')).toEqual({
    sub: "config",
    names: ["C:\\extensions\\my extension.ts"],
    scope: "user",
  })
  expect(parseExtArgs("config '/tmp/my extension.ts'").names).toEqual(["/tmp/my extension.ts"])
  expect(() => parseExtArgs('config "unfinished')).toThrow("usage:")
  expect(() => parseExtArgs('config ""')).toThrow("usage:")
})

test("installed and available rows have unique scoped labels and details keys", () => {
  const p: ManagedExtension = {
    name: "fixture",
    version: "1.0.0",
    scope: "user",
    enabled: false,
    trusted: true,
    source: "local",
    description: "first\nline",
  }
  const rows = extensionRows(
    [p, { ...p, scope: "project", trusted: false }],
    [
      { name: "fixture", version: "2.0.0", description: "" },
      { name: "available", version: "1.0.0", description: "new\npackage" },
    ],
  )
  expect(new Set(rows.options).size).toBe(3)
  expect(rows.options[0]).toContain("disabled")
  expect(rows.options[1]).toContain("not trusted")
  expect(rows.options[0]).toContain("update available")
  expect(rows.descriptions).toEqual(["first line", "first line", "new package"])
  expect(rows.sections).toEqual([
    { at: 0, title: "Installed", choose: "manage", keys: [{ key: "d", label: "details" }] },
    { at: 2, title: "Available from the index", choose: "install", keys: [{ key: "d", label: "details" }] },
  ])
})

test(
  "/ext local file git install, reinstall, update, disable, enable and remove use the core",
  async () => {
    const { admin, repo, manifest, index } = await fixture()
    const { run, reloads } = await setup(admin, (r) => (r.kind === "confirm" ? true : undefined))
    expect((await run("/ext install fixture")).output.join("\n")).toContain(
      "Installed fixture 1.0.0 into user scope. Reload now? (/reload)",
    )
    const lock = () => readLock(packageScope("user", { home, cwd }).lockFile).packages.fixture!
    const first = lock().pinned.commit
    expect(first).toBeTruthy()
    expect((await run("/ext install fixture")).ok).toBe(true)
    expect(lock().pinned.commit).toBe(first)
    expect((await run("/ext disable fixture")).ok).toBe(true)
    expect(loadSettings({ home, cwd }).settings.packages?.disabled).toEqual(["fixture"])
    expect((await run("/ext disable fixture")).output.join("\n")).toContain("already disabled")
    expect((await run("/ext enable fixture")).ok).toBe(true)
    expect(loadSettings({ home, cwd }).settings.packages?.disabled).toBeUndefined()
    manifest("2.0.0")
    index("2.0.0")
    await git(repo, "add", "-A")
    await git(repo, "commit", "-q", "-m", "fixture two")
    expect((await run("/ext update fixture")).output.join("\n")).toContain("Updated fixture to 2.0.0")
    expect(lock().version).toBe("2.0.0")
    expect(lock().pinned.commit).not.toBe(first)
    expect((await run("/ext update")).output.join("\n")).toContain("up to date")
    expect((await run("/ext remove fixture")).ok).toBe(true)
    expect(admin.list()).toEqual([])
    expect(reloads()).toBe(0)
  },
  SPAWN_TEST_TIMEOUT_MS,
)

test(
  "project installation preserves trust; picker operations retain the highlighted scope",
  async () => {
    const { admin } = await fixture()
    const direct = await setup(admin, () => undefined, true)
    const project = await direct.run("/ext install fixture --project")
    expect(project.output.join("\n")).toContain("Run /reload after the turn ends")
    expect(project.output.join("\n")).toContain("Amira asks at the next start")
    expect(admin.list()[0]?.trusted).toBe(false)
    expect(loadSettings({ home, cwd }).settings.packages?.trustedProjects).toBeUndefined()
    expect((await direct.run("/reload")).ok).toBe(false)
    expect(direct.reloads()).toBe(0)
    await direct.run("/ext install fixture")
    const picker = await setup(admin, (r) =>
      r.kind === "select"
        ? r.title === "Extensions"
          ? r.options.find((o) => o.includes("· project"))
          : "Remove"
        : r.kind === "confirm"
          ? true
          : undefined,
    )
    expect((await picker.run("/ext")).ok).toBe(true)
    expect(admin.list().map((p) => p.scope)).toEqual(["user"])
    expect(picker.asked.filter((r) => r.kind === "select")[0]).toMatchObject({
      sections: [
        { at: 0, title: "Installed" },
        { at: 2, title: "Available from the index" },
      ],
    })
  },
  SPAWN_TEST_TIMEOUT_MS,
)

test(
  "available picker chooses user by default or project explicitly, supports details and cancellation",
  async () => {
    const { admin } = await fixture()
    const picker = await setup(admin, (r) =>
      r.kind === "select" ? (r.title === "Extensions" ? "fixture" : r.options[0]) : undefined,
    )
    expect((await picker.run("/ext")).ok).toBe(true)
    expect(admin.list()[0]?.scope).toBe("user")
    const details = await setup(admin, (r) =>
      r.kind === "select" ? { option: r.options[0], key: "d" } : undefined,
    )
    expect((await details.run("/ext")).output.join("\n")).toContain("Source:")
    const cancelled = await setup(admin)
    expect((await cancelled.run("/ext")).ok).toBe(true)
    expect(admin.list()).toHaveLength(1)
    const completing = await picker.commands.complete("/ext install ")
    expect(completing.candidates.map((c) => c.value)).toEqual(["install fixture", "install available"])
    expect((await picker.commands.complete("/ext remove ")).candidates[0]?.value).toBe("remove fixture")
    expect((await picker.commands.complete("/ext update --project ")).candidates).toEqual([])
    expect((await picker.run("/ext search local fixture")).output.join("\n")).toContain("Local fixture")
  },
  SPAWN_TEST_TIMEOUT_MS,
)

test(
  "unknown names, wrong scope, offline errors, and failed update keep packages",
  async () => {
    const f = await fixture()
    const { run } = await setup(f.admin)
    expect((await run("/ext install unknown")).error).toContain("not in the extensions index")
    expect((await run("/ext remove unknown")).error).toContain("not installed")
    expect((await run("/ext disable unknown")).error).toContain("not installed")
    await run("/ext install fixture --project")
    expect((await run("/ext update fixture")).error).toContain("use --project")
    expect((await run("/ext remove fixture")).error).toContain("use --project")
    const version = f.admin.list()[0]!.version
    rmSync(f.repo, { recursive: true, force: true })
    const failed = await run("/ext update fixture --project")
    expect(failed.output.join("\n")).toContain("update failed, kept")
    expect(f.admin.list()[0]?.version).toBe(version)
    const offline = createExtensionAdmin(
      { home, cwd },
      {
        index: {
          url: "https://fixture.invalid/index.json",
          fetch: (async () => {
            throw new Error("offline fixture")
          }) as unknown as typeof fetch,
        },
      },
    )
    const listing = await setup(offline, (r) =>
      r.kind === "select" ? { option: r.options[0], key: "d" } : undefined,
    )
    expect((await listing.run("/ext search x")).error).toContain("offline fixture")
    expect((await listing.run("/ext")).output.join("\n")).toContain("Index unavailable")
    expect(listing.asked).toHaveLength(1)
  },
  SPAWN_TEST_TIMEOUT_MS,
)

test(
  "cancelling a core install leaves no files or lock entry, clears panel and permits another operation",
  async () => {
    const { admin } = await fixture()
    const abort = new AbortController()
    const phases: string[] = []
    const wrapped: ExtensionAdmin = {
      ...admin,
      install: (name, scope, opts) =>
        admin.install(name, scope, {
          ...opts,
          onProgress: (p) => {
            phases.push(p.phase)
            opts.onProgress(p)
            if (p.phase === "extracting") abort.abort()
          },
        }),
    }
    const { run, host } = await setup(wrapped)
    const cancelled = await run("/ext install fixture", abort.signal)
    expect(cancelled.output.join("\n")).toContain("cancelled")
    expect(phases).toContain("extracting")
    expect(admin.list()).toEqual([])
    expect(existsSync(path.join(home, "packages", "fixture"))).toBe(false)
    expect(host.panels.snapshot({ width: 60, now: 0, sessionId: "s1", collapsed: false })).toEqual([])
    expect((await run("/ext search fixture")).ok).toBe(true)
  },
  SPAWN_TEST_TIMEOUT_MS,
)

test("index fetch cancellation stops mirrors and never falls back to a stale cache", async () => {
  const abort = new AbortController()
  const cacheFile = path.join(home, "cache", "extensions-index.json")
  mkdirSync(path.dirname(cacheFile), { recursive: true })
  writeFileSync(
    cacheFile,
    JSON.stringify({ fetchedAt: 1, url: DEFAULT_INDEX_URL, data: { schemaVersion: 1, extensions: [] } }),
  )
  let fetches = 0
  const fetching = Promise.withResolvers<void>()
  const admin = createExtensionAdmin(
    { home, cwd },
    {
      index: {
        url: DEFAULT_INDEX_URL,
        fetch: ((_url, opts) =>
          new Promise((_resolve, reject) => {
            fetches++
            opts?.signal?.addEventListener("abort", () => reject(opts.signal?.reason), { once: true })
            fetching.resolve()
          })) as typeof fetch,
      },
    },
  )
  const { run } = await setup(admin)
  const pending = run("/ext search fixture", abort.signal)
  await fetching.promise
  abort.abort(new Error("cancelled"))
  expect((await pending).output.join("\n")).toContain("cancelled")
  expect(fetches).toBe(1)
  expect(existsSync(cacheFile)).toBe(true)
})

function settingsAdmin(configurable: boolean): ExtensionAdmin {
  const unused = () => {
    throw new Error("unexpected package operation")
  }
  return {
    list: () => [
      {
        name: "sample",
        version: "1.0.0",
        scope: "user",
        enabled: true,
        trusted: true,
        source: "fixture",
        description: "Settings fixture",
        settings: configurable,
      },
    ],
    search: async () => ({ extensions: [], warnings: [] }),
    install: unused,
    update: unused,
    remove: unused,
    setEnabled: unused,
  }
}

async function declareSample(host: ExtensionHost) {
  expect(
    await host.load(
      (api) => {
        api.settings.declare({
          fields: [{ key: "size", type: "number", label: "Size", default: 16, min: 8, max: 64, step: 1 }],
        })
      },
      "fixture:sample",
      "sample",
    ),
  ).toBe(true)
}

test("/ext config opens declared settings directly without an index lookup", async () => {
  const admin = settingsAdmin(true)
  admin.search = async () => {
    throw new Error("index must not be requested")
  }
  const { host, run, asked, commands } = await setup(admin)
  await declareSample(host)
  expect((await run("/ext config sample")).ok).toBe(true)
  expect(asked).toHaveLength(1)
  expect(asked[0]).toMatchObject({ kind: "extension-settings", name: "sample" })
  expect((await commands.complete("/ext config ")).candidates.map((c) => c.value)).toEqual(["config sample"])
  expect((await run("/ext config missing")).ok).toBe(false)
})

test("/ext lists standalone declarations with settings-only actions and config completion", async () => {
  const admin = settingsAdmin(false)
  admin.list = () => []
  const { host, run, asked, commands } = await setup(admin, (r) =>
    r.kind === "select" ? (r.title === "Extensions" ? r.options[0] : "Settings") : undefined,
  )
  const file = path.join(cwd, "my extension.ts")
  writeFileSync(
    file,
    `export default (api) => api.settings.declare({ fields: [{ key: "size", type: "number", label: "Size", default: 2 }] })`,
  )
  expect(await host.loadFile(file)).toBe(true)
  admin.settings = () => host.extensionSettingsTargets()
  expect((await run("/ext")).ok).toBe(true)
  const menu = asked.find((r) => r.kind === "select" && r.title !== "Extensions")
  expect(menu).toMatchObject({ kind: "select", options: ["Settings", "Show details"] })
  expect(asked.filter((r) => r.kind === "extension-settings")).toHaveLength(1)
  expect((await commands.complete("/ext config ")).candidates.map((c) => c.value)).toEqual([
    "config my-extension",
  ])
  expect((await commands.complete("/ext remove ")).candidates).toEqual([])
  expect((await run(`/ext config "${file}"`)).ok).toBe(true)
  host.unloadAll()
})

test("/ext keeps the selected standalone identity when aliases change during its menu", async () => {
  const admin = settingsAdmin(false)
  admin.list = () => []
  let reserved = ["foo"]
  const { host, run, asked } = await setup(admin, (r) => {
    if (r.kind !== "select") return undefined
    if (r.title === "Extensions") return r.options.find((option) => option.startsWith("foo-2"))
    reserved = []
    return "Settings"
  })
  host.setExtensionSettingsPackageNames(() => reserved)
  const files = ["a", "b"].map((folder) => path.join(cwd, folder, "foo.ts"))
  for (const file of files) {
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(
      file,
      `export default (api) => api.settings.declare({ fields: [{ key: "size", type: "number", label: "Size", default: 2 }] })`,
    )
    expect(await host.loadFile(file)).toBe(true)
  }
  admin.settings = () => host.extensionSettingsTargets()
  expect(host.extensionSettingsTargets().map((target) => target.name)).toEqual(["foo-2", "foo-3"])
  expect((await run("/ext")).ok).toBe(true)
  expect(asked.find((r) => r.kind === "extension-settings")).toMatchObject({
    name: process.platform === "win32" ? files[0]!.toLowerCase() : files[0],
  })
  host.unloadAll()
})

test("/ext manage shows settings only for packages with a declaration", async () => {
  for (const configurable of [true, false]) {
    const { host, run, asked } = await setup(settingsAdmin(configurable), (r) =>
      r.kind === "select"
        ? r.title === "Extensions"
          ? r.options[0]
          : configurable
            ? "Settings"
            : undefined
        : undefined,
    )
    if (configurable) await declareSample(host)
    expect((await run("/ext")).ok).toBe(true)
    const menu = asked.find((r) => r.kind === "select" && r.title.startsWith("Manage"))
    expect(menu?.kind).toBe("select")
    if (menu?.kind === "select") expect(menu.options.includes("Settings")).toBe(configurable)
    expect(asked.filter((r) => r.kind === "extension-settings")).toHaveLength(configurable ? 1 : 0)
  }
})

test("/ext with no arguments opens the frontend's manager; subcommands and other frontends keep their paths", async () => {
  const admin = settingsAdmin(false)
  const { commands, asked } = await setup(admin)
  const opened: unknown[] = []
  let answer = true
  const tui = (line: string) =>
    commands.run(line, {
      frontend: "tui",
      openExtensionManager: async (ctx) => {
        opened.push(ctx.session.extensionAdmin)
        return answer
      },
    })
  expect((await tui("/ext")).ok).toBe(true)
  expect(opened).toHaveLength(1)
  expect(opened[0]).toBeDefined()
  expect(asked.some((r) => r.kind === "select")).toBe(false)
  answer = false
  const refused = await tui("/extensions")
  expect(refused.ok).toBe(false)
  expect(refused.error).toContain("Close the current dialog")
  await tui("/ext search sample")
  expect(opened).toHaveLength(2)
  // Without the capability (print, RPC) the picker stays.
  expect((await commands.run("/ext", { frontend: "rpc" })).ok).toBe(true)
  expect(opened).toHaveLength(2)
  expect(asked.some((r) => r.kind === "select" && r.title === "Extensions")).toBe(true)
})

test("progress animates active rows and folded summaries but keeps outcomes static", () => {
  const progress = [
    { name: "active", phase: "dependencies", startedAt: 0 },
    { name: "done", phase: "done", startedAt: 0 },
    { name: "failed", phase: "failed", startedAt: 0 },
    { name: "cancelled", phase: "cancelled", startedAt: 0 },
  ]
  const first = extensionProgressLines(progress, 120, "first", 0)
  const next = extensionProgressLines(progress, 120, "next", 2000)
  expect(first[0]!.text).toStartWith("first")
  expect(next[0]!.text).toStartWith("next")
  expect(next[1]!.text).toBe("next active · installing dependencies · 2s")
  expect(next.slice(2)).toEqual(first.slice(2))
})

test("progress uses themed lines and clips 120/60 columns including fetching percentages", () => {
  const progress: ExtensionProgress[] = [
    { name: "fixture", phase: "resolving" },
    { name: "other", phase: "fetching", percent: 42, detail: "a".repeat(150) },
    { name: "third", phase: "extracting" },
    { name: "done", phase: "done" },
    { name: "failed", phase: "failed" },
  ]
  for (const width of [120, 60]) {
    const rows = extensionProgressLines(progress, width)
    expect(rows.every((r) => r.text.length <= width)).toBe(true)
    expect(rows[2]!.text).toContain("fetching 42%")
    expect(rows[4]!.kind).toBe("success")
    expect(rows[5]!.kind).toBe("error")
  }
})

test("extension picker badges are ASCII and keep package identities and scope distinct", () => {
  const installed = settingsAdmin(false).list()[0]!
  const rows = extensionRows(
    [
      { ...installed, status: "wip" },
      { ...installed, scope: "project", status: "deprecated" },
    ],
    [{ name: "preview", version: "1.0.0", description: "", status: "experimental" }],
  )
  expect(rows.options[0]).toStartWith("sample [wip] 1.0.0")
  expect(rows.options[1]).toStartWith("sample [deprecated] 1.0.0")
  expect(rows.options[2]).toBe("preview [experimental]")
  expect(rows.rows.map((row) => row.installed.name)).toEqual(["sample", "sample"])
  expect(rows.optionExtensionStatuses.map((value) => value?.status)).toEqual([
    "wip",
    "deprecated",
    "experimental",
  ])
  for (const label of rows.options) expect(label.match(/\[[^\]]+\]/)?.[0]).toMatch(/^[\x20-\x7e]+$/)
})

test.each(["experimental", "wip", "deprecated"] as const)(
  "/ext prints one %s status notice after each successful install/update only",
  async (status) => {
    const metadata: ExtensionStatusMetadata = {
      status,
      statusMessage: "Package maturity",
      replacedBy: "replacement",
    }
    let failed = false
    let changed = true
    const admin: ExtensionAdmin = {
      ...settingsAdmin(false),
      install: async () => ({ name: "sample", version: "1.0.0", warnings: [], ...metadata }),
      update: async (_names, _scope, _opts, each) => {
        each({
          name: "sample",
          version: "1.0.0",
          changed,
          ...metadata,
          ...(failed ? { error: "kept old version" } : { warnings: ["fixture warning"] }),
        })
      },
    }
    const { run, bus } = await setup(admin)
    const output: { text: string; level: string }[] = []
    bus.subscribe((event) => {
      if (event.type === "command.output") output.push(event.data)
    })
    const notice = extensionStatusNotice("sample", metadata)!
    for (const command of ["/ext install sample", "/ext update sample", "/ext update sample"]) {
      output.length = 0
      const result = await run(command)
      await bus.flush()
      expect(result.ok).toBe(true)
      expect(result.output.filter((line) => line === notice.message)).toHaveLength(1)
      expect(result.output.indexOf(notice.message)).toBeGreaterThan(0)
      expect(output.find((line) => line.text === notice.message)?.level).toBe(
        status === "experimental" ? "info" : "warning",
      )
      changed = false
    }
    failed = true
    const result = await run("/ext update sample")
    expect(result.output.join("\n")).toContain("update failed")
    expect(result.output).not.toContain(notice.message)
    expect((await run("/ext disable sample")).output).not.toContain(notice.message)
  },
)

test("/extensions aliases the management picker without printing lifecycle notices", async () => {
  const base = settingsAdmin(false)
  const { run, asked } = await setup({
    ...base,
    list: () => base.list().map((item) => ({ ...item, status: "wip" })),
  })
  expect((await run("/extensions")).ok).toBe(true)
  expect(asked[0]).toMatchObject({ kind: "select", optionExtensionStatuses: [{ status: "wip" }] })
})

test("early TUI status callbacks are deduplicated against install/update results", async () => {
  const metadata: ExtensionStatusMetadata = { status: "deprecated", replacedBy: "next" }
  const notice = extensionStatusNotice("sample", metadata)!
  const admin: ExtensionAdmin = {
    ...settingsAdmin(false),
    install: async (_name, _scope, opts) => {
      opts.onStatus?.("sample", metadata)
      return { name: "sample", version: "1.0.0", warnings: [], ...metadata }
    },
    update: async (_names, _scope, opts, each) => {
      opts.onStatus?.("sample", metadata)
      each({ name: "sample", version: "1.0.0", changed: false, ...metadata })
    },
  }
  const { run } = await setup(admin)
  for (const command of ["/ext install sample", "/ext update sample"]) {
    const result = await run(command)
    expect(result.output.filter((line) => line === notice.message)).toHaveLength(1)
    expect(result.output[0]).toBe(notice.message)
  }
})

test("legacy, failed and cancelled installs do not print status notices; the picker carries metadata without notices", async () => {
  const base = settingsAdmin(false)
  const admin: ExtensionAdmin = {
    ...base,
    list: () => base.list().map((item) => ({ ...item, status: "wip" })),
    install: async () => ({ name: "sample", version: "1.0.0", warnings: [] }),
  }
  const { run, asked } = await setup(admin)
  expect((await run("/ext install sample")).output).toHaveLength(1)
  expect((await run("/ext")).output).toEqual([])
  expect(asked[0]).toMatchObject({ kind: "select", optionExtensionStatuses: [{ status: "wip" }] })
  expect(asked[0]).not.toHaveProperty("optionExtensionStatuses.0.source")
  admin.install = async () => {
    throw new Error("fixture install failed")
  }
  const failed = await run("/ext install sample")
  expect(failed.ok).toBe(false)
  expect(failed.output).toEqual(["fixture install failed"])
  const controller = new AbortController()
  admin.install = async () => {
    controller.abort()
    return { name: "sample", version: "1.0.0", warnings: [], status: "deprecated" }
  }
  const cancelled = await run("/ext install sample", controller.signal)
  expect(cancelled.output).toHaveLength(1)
  expect(cancelled.output[0]).toContain("cancelled")
})
