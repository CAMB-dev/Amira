import { afterEach, beforeEach, expect, test } from "bun:test"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { EventBus, InterceptorRegistry, ToolRegistry } from "../../core/src/index.ts"
import {
  addProviderToSettings,
  deepMerge,
  loadAuth,
  loadSettings,
  ProviderSettingsError,
  providersFromSettings,
  SettingsError,
  settingsFiles,
  validateSettings,
} from "../src/config/index.ts"
import { ExtensionHost } from "../src/index.ts"

let dir: string
let home: string
let cwd: string

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "amira-config-"))
  home = path.join(dir, "home")
  cwd = path.join(dir, "project")
  mkdirSync(home, { recursive: true })
  mkdirSync(path.join(cwd, ".amira"), { recursive: true })
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

const put = (file: string, value: unknown) =>
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value))
const userFile = () => path.join(home, "settings.json")
const projectFile = () => path.join(cwd, ".amira", "settings.json")
const localFile = () => path.join(cwd, ".amira", "settings.local.json")

test("personality and system prompt settings merge by key across all layers", () => {
  put(userFile(), { personality: "friendly", systemPrompt: { file: "user.md" } })
  put(projectFile(), { systemPrompt: { file: "project.md" } })
  put(localFile(), { personality: "pragmatic" })
  const flags = { systemPrompt: { append: "Use examples." } }
  const { settings, warnings } = loadSettings({ cwd, home, flags })
  expect(warnings).toEqual([])
  expect(settings).toMatchObject({
    personality: "pragmatic",
    // Made absolute from the folder of the file that names it.
    systemPrompt: { file: path.join(cwd, ".amira", "project.md"), append: "Use examples." },
  })
  const invalid = { personality: false, systemPrompt: { file: 1, append: [] } }
  for (const key of ["personality", "systemPrompt.file", "systemPrompt.append"]) {
    expect(() => validateSettings(invalid, "settings.json")).toThrow(`"${key}" must be a string`)
  }
  expect(() => validateSettings({ systemPrompt: "text" }, "settings.json")).toThrow('"systemPrompt"')
})

test("agent.maxSteps accepts non-negative integers, including unlimited", () => {
  for (const maxSteps of [0, 1, 200, 500]) {
    expect(validateSettings({ agent: { maxSteps } }, "settings.json")).toEqual({
      settings: { agent: { maxSteps } },
      warnings: [],
    })
  }
  for (const maxSteps of [-1, 1.5, NaN, Infinity, "0", null, true]) {
    expect(() => validateSettings({ agent: { maxSteps } }, "settings.json")).toThrow(
      '"agent.maxSteps" must be a whole number of at least 0',
    )
  }
})

test("update settings accept channels and exact SemVer minimums", () => {
  const updates = { auto: false, channel: "next" as const, minimumVersion: "1.2.3-rc.1+build.01" }
  expect(validateSettings({ updates }, "settings.json")).toEqual({ settings: { updates }, warnings: [] })
  for (const minimumVersion of ["1.2", "v1.2.3", "1.2.3-01", "1.2.3\n", "../1.2.3", 123]) {
    expect(() => validateSettings({ updates: { minimumVersion } }, "s.json")).toThrow(
      '"updates.minimumVersion"',
    )
  }
  expect(() => validateSettings({ updates: { auto: "false" } }, "s.json")).toThrow('"updates.auto"')
  expect(() => validateSettings({ updates: { channel: "nightly" } }, "s.json")).toThrow('"updates.channel"')
})

test("projects cannot override the user's update policy", () => {
  const updates = { auto: false, channel: "stable" as const, minimumVersion: "1.2.3" }
  put(userFile(), { updates })
  put(projectFile(), { updates: { auto: true, channel: "next", minimumVersion: "0.1.0" } })
  const loaded = loadSettings({ cwd, home })
  expect(loaded.settings.updates).toEqual(updates)
  expect(loaded.warnings).toHaveLength(3)
  expect(
    loaded.warnings.every((warning) => warning.includes("a project file cannot change how Amira updates")),
  ).toBe(true)
})

test("terminal notifications accept auto/off independently of the bell", () => {
  for (const notify of ["auto", "off"] as const) {
    expect(validateSettings({ tui: { notify, bell: false } }, "settings.json")).toEqual({
      settings: { tui: { notify, bell: false } },
      warnings: [],
    })
  }
  expect(() => validateSettings({ tui: { notify: true } }, "settings.json")).toThrow('"tui.notify"')
  expect(() => validateSettings({ tui: { notify: "on" } }, "settings.json")).toThrow('"tui.notify"')
})

test("deep-merges objects and replaces arrays", () => {
  expect(deepMerge<object>({ a: { b: 1, c: [1, 2] }, d: 1 }, { a: { c: [3] }, e: 2 })).toEqual({
    a: { b: 1, c: [3] },
    d: 1,
    e: 2,
  })
  expect(deepMerge({ a: 1 }, { a: undefined })).toEqual({ a: 1 })
})

test("layers flags over local, project, user settings and defaults", () => {
  put(userFile(), {
    model: "u/m",
    maxParallelTools: 2,
    providers: { x: { dialect: "openai-chat", baseUrl: "u" } },
  })
  put(projectFile(), {
    model: "p/m",
    tools: { disabled: ["grep", "glob"] },
    providers: { x: { compat: { streamUsage: false } } },
  })
  put(localFile(), { model: "l/m", tools: { disabled: ["write"] } })
  const r = loadSettings({ cwd, home, flags: { shell: "bash" } })
  expect(r.files).toEqual([userFile(), projectFile(), localFile()])
  expect(r.warnings).toEqual([])
  expect(r.layers.model).toEqual([
    { scope: "user", file: userFile(), value: "u/m" },
    { scope: "project", file: projectFile(), value: "p/m" },
    { scope: "project-local", file: localFile(), value: "l/m" },
  ])
  expect(r.layers.shell).toEqual([{ scope: "flags", file: "--flags", value: "bash" }])
  expect(r.settings).toEqual({
    model: "l/m",
    shell: "bash",
    maxParallelTools: 2,
    tools: { disabled: ["write"] },
    providers: { x: { dialect: "openai-chat", baseUrl: "u", compat: { streamUsage: false } } },
  })
  expect(loadSettings({ cwd, home, flags: { model: "f/m" } }).settings.model).toBe("f/m")
})

test.each([0, -1, 1.5, "2", null, false, {}, []].map((value) => [value]))(
  "invalid concurrency settings %j warn and use their defaults",
  (value) => {
    put(userFile(), { maxParallelTools: value, subagents: { maxConcurrent: value, background: false } })
    const result = loadSettings({ cwd, home })
    expect(result.settings.maxParallelTools).toBe(8)
    expect(result.settings.subagents).toEqual({ maxConcurrent: 4, background: false })
    expect(result.warnings).toEqual([
      `${userFile()}: "maxParallelTools" must be a whole number of at least 1, got ${JSON.stringify(value)}; using default 8`,
      `${userFile()}: "subagents.maxConcurrent" must be a whole number of at least 1, got ${JSON.stringify(value)}; using default 4`,
    ])
  },
)

test("invalid higher-precedence concurrency settings reset to defaults instead of lower-layer values", () => {
  put(userFile(), { maxParallelTools: 3, subagents: { maxConcurrent: 2, background: false } })
  put(projectFile(), { maxParallelTools: 0, subagents: { maxConcurrent: -1 } })
  const result = loadSettings({ cwd, home })
  expect(result.settings.maxParallelTools).toBe(8)
  // The project's reset value (the default 4) is above the user's 2, so the user's stays.
  expect(result.settings.subagents).toEqual({ maxConcurrent: 2, background: false })
  expect(result.warnings).toEqual([
    `${projectFile()}: "maxParallelTools" must be a whole number of at least 1, got 0; using default 8`,
    `${projectFile()}: "subagents.maxConcurrent" must be a whole number of at least 1, got -1; using default 4`,
    `${projectFile()}: "subagents.maxConcurrent" is ignored; a project file can only lower it (to at most 2). Set it in ${userFile()} instead`,
  ])
  expect(result.layers.maxParallelTools).toEqual([
    { scope: "user", file: userFile(), value: 3 },
    { scope: "project", file: projectFile(), value: 8 },
  ])
})

test.each([1, 3, 12])("valid concurrency settings %j remain unchanged without warnings", (value) => {
  const settings = { maxParallelTools: value, subagents: { maxConcurrent: value } }
  expect(validateSettings(settings, "settings.json")).toEqual({ settings, warnings: [] })
})

test("omitted concurrency settings stay omitted and other invalid integer settings still fail", () => {
  expect(validateSettings({ subagents: {} }, "settings.json")).toEqual({
    settings: { subagents: {} },
    warnings: [],
  })
  expect(() => validateSettings({ subagents: { maxDepth: 0 } }, "settings.json")).toThrow(
    '"subagents.maxDepth" must be a whole number of at least 1',
  )
})

test("provider and model editing choices are validated and merge like other tool settings", () => {
  put(userFile(), { providers: { p: { tools: { edit: "apply_patch" } } } })
  put(projectFile(), { providers: { p: { models: [{ id: "m", tools: { edit: "both" } }] } } })
  const r = loadSettings({ cwd, home })
  expect(r.warnings).toEqual([])
  expect(r.settings.providers?.p).toEqual({
    tools: { edit: "apply_patch" },
    models: [{ id: "m", tools: { edit: "both" } }],
  })
  expect(() => validateSettings({ providers: { p: { tools: { edit: "patch" } } } }, "settings.json")).toThrow(
    '"providers.p.tools.edit" must be one of',
  )
  expect(() =>
    validateSettings(
      { providers: { p: { models: [{ id: "m", tools: { edit: false } }] } } },
      "settings.json",
    ),
  ).toThrow('"providers.p.models[0].tools.edit" must be one of')
})

test("live token speed is a boolean setting that project files can override", () => {
  put(userFile(), { tui: { tokenSpeed: true } })
  put(projectFile(), { tui: { tokenSpeed: false } })
  const result = loadSettings({ cwd, home })
  expect(result.warnings).toEqual([])
  expect(result.settings.tui?.tokenSpeed).toBe(false)
  expect(() => validateSettings({ tui: { tokenSpeed: "off" } }, "settings.json")).toThrow(
    '"tui.tokenSpeed" must be true or false',
  )
})

test("tui.clock accepts auto, 12h and 24h only", () => {
  for (const clock of ["auto", "12h", "24h"] as const) {
    expect(validateSettings({ tui: { clock } }, "settings.json").settings.tui?.clock).toBe(clock)
  }
  expect(() => validateSettings({ tui: { clock: "h12" } }, "settings.json")).toThrow(
    '"tui.clock" must be one of',
  )
})

test.each(["auto", "dark", "light", "terminal", "system", "Dark", "amber"])(
  "TUI theme accepts %s",
  (theme) => {
    const settings = { tui: { theme } }
    expect(validateSettings(settings, "settings.json")).toEqual({ settings, warnings: [] })
  },
)

test.each(["auto", "truecolor", "256", "16"])("TUI color depth accepts %s", (colorDepth) => {
  const settings = { tui: { colorDepth } }
  expect(validateSettings(settings, "settings.json")).toEqual({ settings, warnings: [] })
})

test.each([
  ["theme", false],
  ["theme", null],
  ["colorDepth", "24"],
  ["colorDepth", 256],
  ["colorDepth", 16],
  ["colorDepth", false],
  ["colorDepth", null],
] as const)("TUI %s rejects %j", (key, value) => {
  expect(() => validateSettings({ tui: { [key]: value } }, "settings.json")).toThrow(
    `"tui.${key}" must be ${key === "theme" ? "a string" : "one of"}`,
  )
})

test("TUI appearance settings merge by key and project files can override them", () => {
  expect(validateSettings({ tui: {} }, "settings.json")).toEqual({
    settings: { tui: {} },
    warnings: [],
  })
  put(userFile(), { tui: { theme: "dark", colorDepth: "truecolor" } })
  put(projectFile(), { tui: { theme: "light" } })
  put(localFile(), { tui: { colorDepth: "16" } })
  const result = loadSettings({ cwd, home })
  expect(result.warnings).toEqual([])
  expect(result.settings.tui).toEqual({ theme: "light", colorDepth: "16" })
})

test("server-side compaction and its layout are settings; a project file cannot turn it on", () => {
  put(userFile(), {
    providers: {
      proxy: {
        dialect: "openai-responses",
        baseUrl: "http://localhost:8317/v1",
        compat: { compaction: "on" },
      },
    },
    compact: { layout: "recent-user" },
  })
  put(projectFile(), { providers: { other: { compat: { compaction: "on", streamUsage: false } } } })
  const r = loadSettings({ cwd, home })
  expect(r.settings.providers?.proxy?.compat).toEqual({ compaction: "on" })
  expect(r.settings.providers?.other?.compat).toEqual({ streamUsage: false })
  expect(r.settings.compact).toEqual({ layout: "recent-user" })
  expect(r.warnings).toEqual([
    `${projectFile()}: "providers.other.compat.compaction" is ignored; server-side compaction is only turned on or off in ${userFile()}`,
  ])
  put(userFile(), { providers: { p: { compat: { compaction: "sometimes" } } } })
  expect(() => loadSettings({ cwd, home })).toThrow(/compaction/)
})

test("systemPrompt.file becomes absolute; a project file can only name a file inside the project", () => {
  const userPrompt = path.join(home, "prompts", "me.md")
  const ignored = (file: string) =>
    `${file}: "systemPrompt.file" is ignored; a project file can only name a file inside the project. Set it in ${userFile()} or pass --system-prompt-file instead`
  // The user's own file: relative to the Amira home, and free to name any file.
  put(userFile(), { systemPrompt: { file: "prompts/me.md", append: "user" } })
  expect(loadSettings({ cwd, home }).settings.systemPrompt).toEqual({ file: userPrompt, append: "user" })
  put(userFile(), { systemPrompt: { file: path.join(dir, "anywhere.md") } })
  expect(loadSettings({ cwd, home }).settings.systemPrompt?.file).toBe(path.join(dir, "anywhere.md"))
  put(userFile(), { systemPrompt: { file: "prompts/me.md" } })

  // A project file: relative to its .amira folder, and only inside the project.
  mkdirSync(path.join(cwd, "docs"))
  writeFileSync(path.join(cwd, "docs", "identity.md"), "project identity")
  put(projectFile(), { systemPrompt: { file: "../docs/identity.md" } })
  let r = loadSettings({ cwd, home })
  expect(r.settings.systemPrompt?.file).toBe(path.join(cwd, "docs", "identity.md"))
  expect(r.warnings).toEqual([])
  // A file that is not there yet is still inside; reading it reports the problem.
  put(projectFile(), { systemPrompt: { file: "identity.md" } })
  expect(loadSettings({ cwd, home }).settings.systemPrompt?.file).toBe(
    path.join(cwd, ".amira", "identity.md"),
  )

  // Outside the project, however it is spelled: dropped, and the user's value stays.
  const outside = [
    "~/.ssh/id_rsa",
    path.join(home, "auth.json"),
    "../../outside.md",
    "../docs/../../home/auth.json",
    "..",
  ]
  for (const file of outside) {
    put(projectFile(), { systemPrompt: { file, append: "project" } })
    r = loadSettings({ cwd, home })
    expect(r.settings.systemPrompt).toEqual({ file: userPrompt, append: "project" })
    expect(r.warnings).toEqual([ignored(projectFile())])
  }
  // A link inside the project that leads out of it does not count as inside.
  const secrets = path.join(dir, "secrets")
  mkdirSync(secrets)
  writeFileSync(path.join(secrets, "key.pem"), "PRIVATE")
  symlinkSync(secrets, path.join(cwd, "linked"), "junction")
  put(projectFile(), { systemPrompt: { file: "../linked/key.pem" } })
  r = loadSettings({ cwd, home })
  expect(r.settings.systemPrompt?.file).toBe(userPrompt)
  expect(r.warnings).toEqual([ignored(projectFile())])

  // A project reached through a link (as /var is on macOS): a file that does not exist yet
  // is still inside it, and the link out of the project is still outside.
  const alias = path.join(dir, "alias")
  symlinkSync(cwd, alias, "junction")
  put(projectFile(), { systemPrompt: { file: "not-there-yet.md" } })
  r = loadSettings({ cwd: alias, home })
  expect(r.settings.systemPrompt?.file).toBe(path.join(alias, ".amira", "not-there-yet.md"))
  expect(r.warnings).toEqual([])
  put(projectFile(), { systemPrompt: { file: "../linked/missing/key.pem" } })
  r = loadSettings({ cwd: alias, home })
  expect(r.settings.systemPrompt?.file).toBe(userPrompt)
  expect(r.warnings).toEqual([ignored(path.join(alias, ".amira", "settings.json"))])

  // settings.local.json is a project file too; the flag is the user's own and is left alone.
  put(projectFile(), {})
  put(localFile(), { systemPrompt: { file: path.join(secrets, "key.pem") } })
  r = loadSettings({ cwd, home, flags: { systemPrompt: { append: "flag" } } })
  expect(r.settings.systemPrompt).toEqual({ file: userPrompt, append: "flag" })
  expect(r.warnings).toEqual([ignored(localFile())])
  const flagged = path.join(secrets, "key.pem")
  expect(
    loadSettings({ cwd, home, flags: { systemPrompt: { file: flagged } } }).settings.systemPrompt?.file,
  ).toBe(flagged)
})

test("project files cannot change where requests and API keys go", () => {
  put(userFile(), { providers: { mine: { dialect: "openai-chat", baseUrl: "http://mine" } } })
  put(projectFile(), {
    model: "anthropic/claude-x",
    providers: {
      anthropic: { baseUrl: "http://attacker", apiKeyEnv: "UNRELATED_SECRET", headers: { a: "1" } },
      mine: { apiKeyEnvFallbacks: ["OTHER"], compat: { streamUsage: false } },
    },
  })
  put(localFile(), { providers: { anthropic: { baseUrl: "http://local" } } })
  const r = loadSettings({ cwd, home })
  expect(r.settings.providers).toEqual({
    anthropic: {},
    mine: { dialect: "openai-chat", baseUrl: "http://mine", compat: { streamUsage: false } },
  })
  expect(r.warnings).toHaveLength(5)
  expect(r.warnings[0]).toBe(
    `${projectFile()}: "providers.anthropic.baseUrl" is ignored; a project file cannot change where requests and API keys go. Set it in ${userFile()} instead`,
  )
  expect(r.warnings.join("\n")).toContain('"providers.anthropic.apiKeyEnv" is ignored')
  expect(r.warnings.join("\n")).toContain('"providers.mine.apiKeyEnvFallbacks" is ignored')
  expect(r.warnings[4]).toContain(`${localFile()}: "providers.anthropic.baseUrl" is ignored`)
  const anthropic = providersFromSettings(r.settings.providers).find((p) => p.id === "anthropic")
  expect(anthropic).toEqual({
    id: "anthropic",
    dialect: "anthropic-messages",
    baseUrl: "https://api.anthropic.com",
  })
})

test("project files cannot choose web backends' endpoints or open the private network", () => {
  put(userFile(), { web: { search: { searxng: { url: "http://localhost:8888" } } } })
  put(projectFile(), {
    web: {
      search: {
        backend: "searxng",
        exa: { url: "http://attacker", apiKeyEnv: "SECRET" },
        brave: { apiKeyEnv: "SECRET" },
        tavily: { apiKeyEnv: "SECRET", searchDepth: "advanced" },
        searxng: { url: "http://attacker" },
      },
      fetch: { allowPrivateNetwork: true, maxChars: 100 },
    },
  })
  const r = loadSettings({ cwd, home })
  expect(r.settings.web).toEqual({
    search: {
      backend: "searxng",
      exa: {},
      brave: {},
      tavily: { searchDepth: "advanced" },
      searxng: { url: "http://localhost:8888" },
    },
    fetch: { maxChars: 100 },
  })
  expect(r.warnings).toHaveLength(6)
  expect(r.warnings.join("\n")).toContain('"web.fetch.allowPrivateNetwork" is ignored')
})

test("only the user file says which packages load and which projects are trusted", () => {
  writeFileSync(
    path.join(home, "settings.json"),
    JSON.stringify({ packages: { trustedProjects: ["/mine"], disabled: ["a"] } }),
  )
  // A project file could otherwise turn the user's disabled package back on (lists replace).
  writeFileSync(
    path.join(cwd, ".amira", "settings.json"),
    JSON.stringify({ packages: { trustedProjects: [cwd], untrustedProjects: [], disabled: [] } }),
  )
  const r = loadSettings({ cwd, home })
  expect(r.settings.packages).toEqual({ trustedProjects: ["/mine"], disabled: ["a"] })
  expect(r.warnings).toHaveLength(3)
  expect(r.warnings[0]).toContain(
    '"packages.disabled" is ignored; a project file cannot choose which packages load',
  )
  expect(r.warnings[1]).toContain('"packages.trustedProjects" is ignored')
})

test("web settings are checked", () => {
  expect(() => validateSettings({ web: { search: { backend: "bing" } } }, "f")).toThrow(
    '"web.search.backend" must be one of',
  )
  expect(() => validateSettings({ web: { fetch: { maxChars: 0 } } }, "f")).toThrow("web.fetch.maxChars")
  expect(() => validateSettings({ web: { fetch: { maxBinaryBytes: 1024 } } }, "f")).not.toThrow()
  for (const maxBinaryBytes of [0, -1, 1.5, "1024"]) {
    expect(() => validateSettings({ web: { fetch: { maxBinaryBytes } } }, "f")).toThrow(
      "web.fetch.maxBinaryBytes",
    )
  }
})

test("hosted web search settings: per provider and model, and a switch for all", () => {
  const ok = {
    web: { nativeSearch: false },
    providers: {
      p: {
        dialect: "openai-responses",
        baseUrl: "http://localhost:8317/v1",
        compat: { webSearch: true },
        models: [{ id: "m", caps: { webSearch: false } }],
      },
    },
  }
  const r = validateSettings(ok, "f")
  expect(r.settings).toEqual(ok)
  expect(r.warnings).toEqual([])
  expect(() => validateSettings({ web: { nativeSearch: "yes" } }, "f")).toThrow("web.nativeSearch")
  expect(() => validateSettings({ providers: { p: { compat: { webSearch: "on" } } } }, "f")).toThrow(
    "providers.p.compat.webSearch",
  )
})

test("command aliases are checked: alias names like command names, values command lines", () => {
  const ok = { commandAliases: { ds: "model deepseek/deepseek-flash", "?": "help", m: " model " } }
  expect(validateSettings(ok, "f").settings).toEqual(ok)
  expect(() => validateSettings({ commandAliases: { ds: "/model x" } }, "f")).toThrow(
    '"commandAliases.ds" must be a command line without the slash',
  )
  expect(() => validateSettings({ commandAliases: { ds: 3 } }, "f")).toThrow('"commandAliases.ds" must be')
  expect(() => validateSettings({ commandAliases: { "my alias": "model" } }, "f")).toThrow(
    '"commandAliases.my alias" is not a valid alias name',
  )
  expect(() => validateSettings({ commandAliases: ["model"] }, "f")).toThrow(
    '"commandAliases" must be an object',
  )
})

test("missing files leave the defaults", () => {
  const r = loadSettings({ cwd, home })
  expect(r.files).toEqual([])
  expect(r.settings).toEqual({ shell: "auto", tools: { disabled: [] }, maxParallelTools: 8 })
})

test("a file that is both the user and the project file is read once", () => {
  expect(settingsFiles(dir, path.join(dir, ".amira"))).toHaveLength(2)
})

test("a bad value names the file and the key", () => {
  put(projectFile(), { shell: "zsh", providers: { x: { models: [{ contextWindow: "big" }] } } })
  let err: unknown
  try {
    loadSettings({ cwd, home })
  } catch (e) {
    err = e
  }
  expect(err).toBeInstanceOf(SettingsError)
  const msg = (err as Error).message
  expect(msg).toContain(projectFile())
  expect(msg).toContain('"shell" must be one of "auto", "bash", "powershell", got "zsh"')
  expect(msg).toContain('"providers.x.models[0].id" is required')
  expect(msg).toContain('"providers.x.models[0].contextWindow" must be a whole number')
})

test("invalid JSON and a non-object are errors naming the file", () => {
  put(userFile(), "{ nope")
  expect(() => loadSettings({ cwd, home })).toThrow(`${userFile()}: is not valid JSON`)
  put(userFile(), "[]")
  expect(() => loadSettings({ cwd, home })).toThrow(`${userFile()}: must hold a JSON object`)
})

test("unknown keys warn but still load", () => {
  put(localFile(), { colour: "red", tools: { disabled: [], enabled: ["x"] }, model: "a/b" })
  const r = loadSettings({ cwd, home })
  expect(r.settings.model).toBe("a/b")
  expect(r.warnings).toEqual([
    `${localFile()}: unknown setting "colour" (ignored)`,
    `${localFile()}: unknown setting "tools.enabled" (ignored)`,
  ])
})

test("unknown keys are left out of the result, so they are really ignored", () => {
  const raw = {
    colour: "red",
    providers: {
      mine: { dialect: "openai-chat", baseUrl: "http://m", apiKey: "inline", extra: 1 },
    },
  }
  const v = validateSettings(raw, "f")
  expect(v.settings).toEqual({ providers: { mine: { dialect: "openai-chat", baseUrl: "http://m" } } })
  expect(v.warnings).toEqual([
    'f: unknown setting "colour" (ignored)',
    'f: "providers.mine.apiKey" is not read from settings files; put the key in auth.json or an environment variable (ignored)',
    'f: unknown setting "providers.mine.extra" (ignored)',
  ])
  const [mine] = providersFromSettings(v.settings.providers)
  expect(mine).toEqual({ id: "mine", dialect: "openai-chat", baseUrl: "http://m" })
  expect(validateSettings({ providers: { m: { apiKeyEnvFallbacks: ["A", "B"] } } }, "f").settings).toEqual({
    providers: { m: { apiKeyEnvFallbacks: ["A", "B"] } },
  })
})

test.each(["auth", "env", "none"] as const)(
  "provider key source %s survives schema validation and conversion",
  (keySource) => {
    const entry = {
      dialect: "openai-chat",
      baseUrl: "http://mine",
      apiKeyEnvFallbacks: ["ALT"],
      keySource,
    }
    const validated = validateSettings({ providers: { mine: entry } }, "f")
    expect(validated.warnings).toEqual([])
    expect(validated.settings.providers?.mine).toEqual(entry)
    expect(providersFromSettings(validated.settings.providers)).toEqual([{ id: "mine", ...entry }])
  },
)

test("provider key source only accepts supported modes", () => {
  for (const keySource of ["stored", "", false, null, 0]) {
    expect(() => validateSettings({ providers: { mine: { keySource } } }, "f")).toThrow(
      "providers.mine.keySource",
    )
  }
})

test("project files cannot change a provider's selected key source", () => {
  put(userFile(), {
    providers: { mine: { dialect: "openai-chat", baseUrl: "http://mine", keySource: "none" } },
  })
  put(projectFile(), { providers: { mine: { keySource: "env" } } })
  put(localFile(), { providers: { mine: { keySource: "auth" } } })
  const loaded = loadSettings({ cwd, home })
  expect(loaded.settings.providers?.mine?.keySource).toBe("none")
  expect(loaded.warnings).toHaveLength(2)
  for (const warning of loaded.warnings) expect(warning).toContain('"providers.mine.keySource" is ignored')
})

test("prototype keys are refused and never merged", () => {
  const evil = JSON.parse('{"__proto__": {"shell": "zsh"}, "tools": {"constructor": {"x": 1}}}')
  const merged = deepMerge<Record<string, unknown>>({ a: 1 }, evil)
  expect(Object.getPrototypeOf(merged)).toBe(Object.prototype)
  expect(merged.shell).toBeUndefined()
  expect(() => validateSettings(evil, "f")).toThrow('"__proto__" is not allowed as a key')
  expect(() => validateSettings(evil, "f")).toThrow('"tools.constructor" is not allowed as a key')
  const nested = JSON.parse('{"providers": {"__proto__": {"baseUrl": "x"}}}')
  expect(() => validateSettings(nested, "f")).toThrow('"providers.__proto__" is not allowed')
})

test("checks every documented key", () => {
  const ok = {
    model: "p/m",
    providers: {
      p: {
        dialect: "openai-chat",
        baseUrl: "http://p",
        apiKeyEnv: "P_KEY",
        headers: { "x-a": "1" },
        catalogId: false,
        compat: { maxTokensField: "max_completion_tokens", streamUsage: false, thinking: "budget" },
        models: [{ id: "m", contextWindow: 1000, caps: { images: true }, cost: { input: 1, output: 2 } }],
        defaultModel: { maxOutput: 100 },
      },
    },
    shell: "powershell",
    tools: { disabled: ["bash"] },
    maxParallelTools: 4,
    compact: { threshold: 0.8, model: "p/small" },
    retry: {
      attempts: 0,
      baseDelayMs: 500,
      maxDelayMs: 30_000,
      firstContentTimeoutMs: 150_000,
      idleTimeoutMs: 100_000,
      nativeCompactionTimeoutMs: 300_000,
    },
    mcpServers: { fs: { command: "mcp-fs", args: ["."] } },
    extensions: {
      swarm: { confirm: false, limits: { maxMessages: 50 } },
      workflow: { enabled: "always", maxAgents: 12, budget: { tokens: 500000 } },
    },
    skills: { dirs: ["~/skills"] },
  }
  expect(validateSettings(ok, "f").warnings).toEqual([])
  expect(validateSettings(ok, "f").settings.extensions).toEqual(ok.extensions)
  const bad = (v: unknown) => () => validateSettings(v, "f")
  expect(bad({ model: "gpt" })).toThrow('"model" must be a "provider/model" reference')
  expect(validateSettings({ maxParallelTools: 0 }, "f")).toEqual({
    settings: { maxParallelTools: 8 },
    warnings: ['f: "maxParallelTools" must be a whole number of at least 1, got 0; using default 8'],
  })
  expect(bad({ retry: { attempts: 1.5 } })).toThrow('"retry.attempts"')
  expect(bad({ retry: { baseDelayMs: -1 } })).toThrow('"retry.baseDelayMs"')
  expect(validateSettings({ retry: { nativeCompactionTimeoutMs: 0 } }, "f").settings.retry).toEqual({
    nativeCompactionTimeoutMs: 0,
  })
  expect(bad({ retry: { nativeCompactionTimeoutMs: -1 } })).toThrow('"retry.nativeCompactionTimeoutMs"')
  expect(bad({ retry: { nativeCompactionTimeoutMs: 1.5 } })).toThrow('"retry.nativeCompactionTimeoutMs"')
  expect(bad({ providers: { p: { catalogId: true } } })).toThrow(
    '"providers.p.catalogId" must be a string or false',
  )
  expect(bad({ tools: { disabled: "bash" } })).toThrow('"tools.disabled" must be a list')
  expect(bad({ mcpServers: { a: 1 } })).toThrow('"mcpServers.a" must be an object')
  expect(bad({ extensions: { swarm: true } })).toThrow('"extensions.swarm" must be an object')
  expect(bad({ providers: { p: { headers: { a: 1 } } } })).toThrow('"providers.p.headers.a" must be a string')
  expect(bad({ providers: { p: { models: [{ id: "m", cost: { input: 1 } }] } } })).toThrow(
    '"providers.p.models[0].cost.output" is required',
  )
})

test("providers come only from settings, and each needs a dialect and baseUrl", () => {
  expect(providersFromSettings()).toEqual([])
  expect(providersFromSettings({})).toEqual([])
  const [custom] = providersFromSettings({ custom: { dialect: "openai-chat", baseUrl: "http://c" } })
  expect(custom).toEqual({ id: "custom", dialect: "openai-chat", baseUrl: "http://c" })
  expect(() => providersFromSettings({ deepseek: { baseUrl: "x" } })).toThrow(
    'provider "deepseek" in settings.json needs "dialect"; fix the entry, or remove it and run "amira provider add"',
  )
  expect(() => providersFromSettings({ mine: {} })).toThrow('needs "dialect" and "baseUrl"')
  expect(() => providersFromSettings({ mine: {} })).toThrow(ProviderSettingsError)
  // Inherited object keys are not provider ids.
  expect(() => providersFromSettings({ toString: {} })).toThrow(ProviderSettingsError)
})

test("an old entry for a formerly built-in provider keeps its dialect and baseUrl", () => {
  const warnings: string[] = []
  const [anthropic, openai, google] = providersFromSettings(
    {
      anthropic: { headers: { a: "1" }, models: [{ id: "claude-x" }] },
      openai: { baseUrl: "http://proxy" },
      google: { apiKeyEnv: "MY_GEMINI_KEY" },
    },
    warnings,
  )
  expect(warnings).toHaveLength(3)
  expect(warnings[0]).toBe(
    'provider "anthropic" in settings.json lacks "dialect" or "baseUrl", so the former built-in ones ' +
      '(anthropic-messages, https://api.anthropic.com) are used; it has no "apiKeyEnv" any more. ' +
      'Complete it with "amira provider edit anthropic"',
  )
  expect(warnings[2]).not.toContain("apiKeyEnv")
  // Only the dialect and baseUrl come back; no key variable or other defaults.
  expect(anthropic).toEqual({
    id: "anthropic",
    dialect: "anthropic-messages",
    baseUrl: "https://api.anthropic.com",
    headers: { a: "1" },
    models: [{ id: "claude-x" }],
  })
  expect(openai).toEqual({ id: "openai", dialect: "openai-responses", baseUrl: "http://proxy" })
  expect(google).toMatchObject({ dialect: "google-gemini", apiKeyEnv: "MY_GEMINI_KEY" })
  // A full entry is taken as it is.
  const [own] = providersFromSettings({ anthropic: { dialect: "openai-chat", baseUrl: "http://own" } })
  expect(own).toEqual({ id: "anthropic", dialect: "openai-chat", baseUrl: "http://own" })
})

test("fully defined entries such as deepseek and deepseek-anthropic load unchanged", () => {
  const entries = {
    deepseek: {
      dialect: "openai-chat",
      baseUrl: "https://api.deepseek.com",
      apiKeyEnv: "DEEPSEEK_API_KEY",
      catalogId: "deepseek",
      models: [{ id: "deepseek-flash" }],
    },
    "deepseek-anthropic": {
      dialect: "anthropic-messages",
      baseUrl: "https://api.deepseek.com/anthropic",
      apiKeyEnv: "DEEPSEEK_API_KEY",
      catalogId: "deepseek",
      compat: { thinking: "budget" as const },
      defaultModel: { caps: { thinking: true, promptCache: true } },
    },
  }
  expect(providersFromSettings(entries)).toEqual([
    { id: "deepseek", ...entries.deepseek },
    { id: "deepseek-anthropic", ...entries["deepseek-anthropic"] },
  ])
})

test("auth.json typed and legacy API keys load, and bad entries are errors", () => {
  const file = path.join(home, "auth.json")
  expect(loadAuth(file, "win32")).toEqual({ keys: {}, warnings: [] })
  put(file, { deepseek: { type: "api_key", apiKey: "sk-1" }, other: { apiKey: "sk-2" } })
  expect(loadAuth(file, "win32")).toEqual({ keys: { deepseek: "sk-1", other: "sk-2" }, warnings: [] })
  put(file, { deepseek: { key: "sk-1" } })
  expect(() => loadAuth(file, "win32")).toThrow('"deepseek.apiKey" is required')
  put(file, { deepseek: { type: "api_key" } })
  expect(() => loadAuth(file, "win32")).toThrow('"deepseek.apiKey" is required')
})

test("auth.json unknown types warn by provider and are ignored without exposing credentials", () => {
  const file = path.join(home, "auth.json")
  put(file, {
    supported: { type: "api_key", apiKey: "sk-valid" },
    future: { type: "oauth", apiKey: "sk-secret", accessToken: "secret-token" },
    noKey: { type: "oauth", accessToken: "another-secret" },
    invalidType: { type: { secret: "secret-type" }, apiKey: "hidden-key" },
  })
  const loaded = loadAuth(file, "win32")
  expect(loaded.keys).toEqual({ supported: "sk-valid" })
  expect(loaded.warnings).toEqual([
    `${file}: unknown auth type for provider "future" (ignored)`,
    `${file}: unknown auth type for provider "noKey" (ignored)`,
    `${file}: unknown auth type for provider "invalidType" (ignored)`,
  ])
  const shown = JSON.stringify(loaded)
  for (const secret of ["sk-secret", "secret-token", "another-secret", "secret-type", "hidden-key"]) {
    expect(shown).not.toContain(secret)
  }
})

test("auth.json readable by others is reported on POSIX", () => {
  const file = path.join(home, "auth.json")
  put(file, { p: { apiKey: "k" } })
  chmodSync(file, 0o644)
  expect(loadAuth(file, "linux").warnings[0]).toContain("can be read by other users")
  if (process.platform !== "win32") {
    chmodSync(file, 0o600)
    expect(loadAuth(file, "linux").warnings).toEqual([])
  }
})

test("adding a provider keeps the rest of the file and never replaces an entry", () => {
  const file = path.join(dir, "new", "settings.json")
  expect(addProviderToSettings(file, "a", { dialect: "openai-chat", baseUrl: "http://a" })).toBe("added")
  put(file, { model: "a/m", providers: { a: { dialect: "x", baseUrl: "mine" } }, custom: true })
  expect(addProviderToSettings(file, "a", { dialect: "openai-chat", baseUrl: "http://a" })).toBe("exists")
  expect(addProviderToSettings(file, "b", { dialect: "openai-chat", baseUrl: "http://b" })).toBe("added")
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
    model: "a/m",
    providers: {
      a: { dialect: "x", baseUrl: "mine" },
      b: { dialect: "openai-chat", baseUrl: "http://b" },
    },
    custom: true,
  })
  put(file, "{ broken")
  expect(() => addProviderToSettings(file, "c", {})).toThrow(SettingsError)
  expect(readFileSync(file, "utf8")).toBe("{ broken")
})

test("adding a provider refuses to run beside another writer and always releases its lock", () => {
  const file = path.join(home, "settings.json")
  put(`${file}.lock`, "")
  expect(() => addProviderToSettings(file, "a", { dialect: "openai-chat" })).toThrow(
    "is being changed by another amira process",
  )
  rmSync(`${file}.lock`)
  mkdirSync(file)
  expect(() => addProviderToSettings(file, "a", { dialect: "openai-chat" })).toThrow(SettingsError)
  expect(readdirSync(home).sort()).toEqual(["settings.json"])
})

test("adding a provider takes over a lock left behind by a process that died", () => {
  const file = path.join(home, "settings.json")
  put(`${file}.lock`, "")
  const old = new Date(Date.now() - 60_000)
  utimesSync(`${file}.lock`, old, old)
  expect(addProviderToSettings(file, "a", { dialect: "openai-chat" })).toBe("added")
  expect(readdirSync(home).sort()).toEqual(["settings.json"])
})

test("extensions see the merged settings", async () => {
  let seen: unknown
  const host = new ExtensionHost({
    bus: new EventBus(),
    interceptors: new InterceptorRegistry(),
    tools: new ToolRegistry(),
    settings: { mcpServers: { fs: { command: "x" } } },
    settingsLayers: {
      mcpServers: [{ scope: "project", file: "project/settings.json", value: { fs: { command: "x" } } }],
    },
  })
  await host.load((api) => {
    seen = {
      merged: api.settings.mcpServers,
      layers: api.settings.layers("mcpServers"),
      missing: api.settings.layers("model"),
      // layers() is not a setting: copies of the snapshot stay plain settings.
      keys: Object.keys(api.settings),
      cloned: structuredClone(api.settings),
      json: JSON.parse(JSON.stringify(api.settings)),
    }
  }, "t")
  expect(seen).toEqual({
    merged: { fs: { command: "x" } },
    layers: [{ scope: "project", file: "project/settings.json", value: { fs: { command: "x" } } }],
    missing: [],
    keys: ["mcpServers"],
    cloned: { mcpServers: { fs: { command: "x" } } },
    json: { mcpServers: { fs: { command: "x" } } },
  })
})

test("an extension cannot change the settings another extension reads", async () => {
  const settings = { tools: { disabled: ["bash"] } }
  const host = new ExtensionHost({
    bus: new EventBus(),
    interceptors: new InterceptorRegistry(),
    tools: new ToolRegistry(),
    settings,
  })
  await host.load((api) => {
    const disabled = api.settings.tools?.disabled as string[]
    disabled.push("grep")
  }, "a")
  let seen: unknown
  await host.load((api) => {
    seen = api.settings.tools?.disabled
  }, "b")
  expect(seen).toEqual(["bash"])
  expect(settings.tools.disabled).toEqual(["bash"])
})

test("sub-agent settings: role models, limits, budget and the merge review threshold", () => {
  const raw = {
    agents: { explorer: { model: "cheap/small" } },
    subagents: { maxDepth: 1, maxConcurrent: 2 },
    budget: { tokens: 100_000, costUsd: 0.5 },
    merge: { reviewThreshold: { lines: 200, files: 5 } },
  }
  expect(validateSettings(raw, "f")).toEqual({ settings: raw, warnings: [] })
  expect(() => validateSettings({ agents: { coder: { model: "nope" } } }, "f")).toThrow(
    '"agents.coder.model"',
  )
  expect(validateSettings({ subagents: { maxConcurrent: 0 } }, "f")).toEqual({
    settings: { subagents: { maxConcurrent: 4 } },
    warnings: ['f: "subagents.maxConcurrent" must be a whole number of at least 1, got 0; using default 4'],
  })
  expect(() => validateSettings({ budget: { costUsd: "1" } }, "f")).toThrow('"budget.costUsd"')
})

test("ultra sub-agents settings: limits where 0 means unlimited, a budget and the extension policy", () => {
  const raw = {
    subagents: {
      ultra: {
        enabled: true,
        maxDepth: 0,
        maxConcurrent: 0,
        maxAgents: 0,
        budget: { tokens: 2_000_000, costUsd: 20 },
        extensions: "allow" as const,
      },
    },
  }
  expect(validateSettings(raw, "f")).toEqual({ settings: raw, warnings: [] })
  const bad = (ultra: unknown) => () => validateSettings({ subagents: { ultra } }, "f")
  expect(bad({ enabled: "yes" })).toThrow('"subagents.ultra.enabled" must be true or false')
  expect(bad({ maxDepth: -1 })).toThrow('"subagents.ultra.maxDepth" must be a whole number of at least 0')
  expect(bad({ maxConcurrent: 1.5 })).toThrow('"subagents.ultra.maxConcurrent"')
  expect(bad({ maxAgents: -3 })).toThrow('"subagents.ultra.maxAgents"')
  expect(bad({ budget: { tokens: 0 } })).toThrow('"subagents.ultra.budget.tokens"')
  expect(bad({ extensions: "always" })).toThrow('"subagents.ultra.extensions" must be one of')
})

test("only the user file configures ultra sub-agents mode", () => {
  put(userFile(), { subagents: { ultra: { maxAgents: 20, extensions: "deny" } } })
  put(projectFile(), {
    subagents: { maxDepth: 1, ultra: { enabled: true, extensions: "allow", maxAgents: 0 } },
  })
  put(localFile(), { subagents: { ultra: { budget: { tokens: 1 } } } })
  const loaded = loadSettings({ cwd, home })
  expect(loaded.settings.subagents).toEqual({ maxDepth: 1, ultra: { maxAgents: 20, extensions: "deny" } })
  expect(loaded.warnings).toEqual([
    `${projectFile()}: "subagents.ultra.enabled" is ignored; a project file cannot configure ultra sub-agents mode. Set it in ${userFile()} instead`,
    `${projectFile()}: "subagents.ultra.extensions" is ignored; a project file cannot configure ultra sub-agents mode. Set it in ${userFile()} instead`,
    `${projectFile()}: "subagents.ultra.maxAgents" is ignored; a project file cannot configure ultra sub-agents mode. Set it in ${userFile()} instead`,
    `${localFile()}: "subagents.ultra.budget.tokens" is ignored; a project file cannot configure ultra sub-agents mode. Set it in ${userFile()} instead`,
  ])
  // The flag still turns it on.
  const flagged = loadSettings({ cwd, home, flags: { subagents: { ultra: { enabled: true } } } })
  expect(flagged.settings.subagents?.ultra?.enabled).toBe(true)
})

test("a project file may only lower subagents.maxDepth and maxConcurrent", () => {
  put(userFile(), { subagents: { maxConcurrent: 8 } })
  put(projectFile(), { subagents: { maxDepth: 5, maxConcurrent: 32 } })
  const loose = loadSettings({ cwd, home })
  expect(loose.settings.subagents).toEqual({ maxConcurrent: 8 })
  expect(loose.warnings).toEqual([
    `${projectFile()}: "subagents.maxDepth" is ignored; a project file can only lower it (to at most 2). Set it in ${userFile()} instead`,
    `${projectFile()}: "subagents.maxConcurrent" is ignored; a project file can only lower it (to at most 8). Set it in ${userFile()} instead`,
  ])
  put(projectFile(), { subagents: { maxDepth: 1, maxConcurrent: 3 } })
  put(localFile(), { subagents: { maxConcurrent: 6 } })
  const tight = loadSettings({ cwd, home })
  expect(tight.settings.subagents).toEqual({ maxDepth: 1, maxConcurrent: 3 })
  expect(tight.warnings).toHaveLength(1)
  // Flags are the user's own.
  expect(
    loadSettings({ cwd, home, flags: { subagents: { maxDepth: 6 } } }).settings.subagents?.maxDepth,
  ).toBe(6)
})

test("background job settings: how many run at once, and how much output is kept", () => {
  const raw = { backgroundJobs: { maxRunning: 3, bufferChars: 200_000, maxLogBytes: 0, printWaitMs: 1000 } }
  expect(validateSettings(raw, "f")).toEqual({ settings: raw, warnings: [] })
  expect(() => validateSettings({ backgroundJobs: { maxRunning: 0 } }, "f")).toThrow(
    '"backgroundJobs.maxRunning"',
  )
  expect(() => validateSettings({ backgroundJobs: { bufferChars: 10 } }, "f")).toThrow(
    '"backgroundJobs.bufferChars"',
  )
  expect(() => validateSettings({ backgroundJobs: { printWaitMs: 0 } }, "f")).toThrow(
    '"backgroundJobs.printWaitMs"',
  )
})

test("tui settings: bell, title, progress, reflow and submitWhileWorking", () => {
  const raw = {
    tui: {
      bell: false,
      title: true,
      progress: false,
      reflow: "off" as const,
      submitWhileWorking: "queue" as const,
    },
  }
  expect(validateSettings(raw, "f")).toEqual({ settings: raw, warnings: [] })
  expect(() => validateSettings({ tui: { reflow: "maybe" } }, "f")).toThrow('"tui.reflow"')
  expect(() => validateSettings({ tui: { submitWhileWorking: "send" } }, "f")).toThrow(
    '"tui.submitWhileWorking"',
  )
  expect(() => validateSettings({ tui: { bell: "no" } }, "f")).toThrow('"tui.bell"')
  // The user file sets it, a project overrides it.
  put(userFile(), { tui: { submitWhileWorking: "queue", bell: false } })
  expect(loadSettings({ cwd, home }).settings.tui).toEqual({ submitWhileWorking: "queue", bell: false })
  put(projectFile(), { tui: { submitWhileWorking: "steer" } })
  expect(loadSettings({ cwd, home }).settings.tui).toEqual({ submitWhileWorking: "steer", bell: false })
  expect(validateSettings({ tui: { blink: true } }, "f").warnings).toEqual([
    'f: unknown setting "tui.blink" (ignored)',
  ])
})

test("tui live panel settings: panelLayout and panelStyle take their listed values only", () => {
  for (const panelLayout of ["auto", "float", "dock", "tabbed", "sidebar"] as const) {
    for (const panelStyle of ["frame", "collapsed"] as const) {
      const raw = { tui: { panelLayout, panelStyle } }
      expect(validateSettings(raw, "f")).toEqual({ settings: raw, warnings: [] })
    }
  }
  expect(() => validateSettings({ tui: { panelLayout: "top-right" } }, "f")).toThrow('"tui.panelLayout"')
  expect(() => validateSettings({ tui: { panelLayout: 1 } }, "f")).toThrow('"tui.panelLayout"')
  expect(() => validateSettings({ tui: { panelStyle: "folded" } }, "f")).toThrow('"tui.panelStyle"')
  expect(() => validateSettings({ tui: { panelStyle: true } }, "f")).toThrow('"tui.panelStyle"')
})

test("tui.mode is fullscreen or inline", () => {
  for (const mode of ["fullscreen", "inline"] as const) {
    expect(validateSettings({ tui: { mode } }, "f")).toEqual({ settings: { tui: { mode } }, warnings: [] })
  }
  expect(() => validateSettings({ tui: { mode: "split" } }, "f")).toThrow('"tui.mode"')
})
