// Data for extension manager tests: real index entries (trimmed) and a fake ExtensionAdmin.
import type {
  AvailableExtension,
  ExtensionAdmin,
  ExtensionContents,
  ExtensionOperationOptions,
  ManagedExtension,
} from "@amira/api"

const src = (name: string) => `https://github.com/CAMB-dev/amira-extensions (extensions/${name})`

const entry = (
  name: string,
  description: string,
  version: string,
  engine: string,
  tags: string,
  experimental = false,
): AvailableExtension => ({
  name,
  description,
  version,
  engine,
  tags: tags.split(" "),
  homepage: `https://github.com/CAMB-dev/amira-extensions/tree/main/extensions/${name}`,
  source: src(name),
  ...(experimental ? { status: "experimental" as const } : {}),
})

export const INDEX: AvailableExtension[] = [
  entry(
    "lsp",
    "Language server diagnostics after edits: errors in the files the model changed go back to it with the tool result; also a diagnostics tool and /lsp",
    "0.1.0",
    "^0.1.2",
    "lsp diagnostics typescript python rust go csharp",
  ),
  entry(
    "notify",
    "Notifications when Amira needs you: a long turn ended, a question waits, background agents finished",
    "0.1.0",
    "^0.1.2",
    "notifications desktop webhook",
  ),
  entry(
    "connector",
    "Use Amira from chat platforms (Feishu/Lark first): a background hub holds the bot connection",
    "0.1.0",
    "^0.1.99",
    "experimental chat feishu",
    true,
  ),
  entry(
    "btw",
    "Interactive side-question panel with multi-thread tabs, instant /btw resume, Full/Dock toggle: /btw [question]",
    "0.6.2",
    "^0.1.49",
    "question side-call dock",
  ),
  entry(
    "swarm",
    "Swarm mode: long-lived sub-agents that work on one goal together: /swarm <goal>",
    "0.4.0",
    "^0.1.52",
    "agents swarm",
  ),
  entry("todo", "A todo list the model keeps for multi-step work", "0.1.0", "^0.1.2", "todo plan tasks"),
  entry(
    "review",
    "Experimental bounded independent static code review: /code-review",
    "0.2.0",
    "^0.1.56",
    "experimental review git",
    true,
  ),
]

export function installed(): ManagedExtension[] {
  const base = (name: string, version: string, more: Partial<ManagedExtension> = {}): ManagedExtension => ({
    name,
    version,
    scope: "user",
    enabled: true,
    trusted: true,
    source: src(name),
    sourceType: "git",
    description: INDEX.find((e) => e.name === name)?.description ?? "Local helpers for this machine",
    pinned: "commit 9c41e07",
    installedAt: "2026-11-02T10:00:00.000Z",
    engine: INDEX.find((e) => e.name === name)?.engine ?? "^0.1.2",
    ...more,
  })
  return [
    base("btw", "0.6.1", { settings: true }),
    base("swarm", "0.4.0", { enabled: false }),
    base("todo", "0.1.0"),
    base("my-tools", "0.0.1", { sourceType: "path", source: "D:\\dev\\my-tools", pinned: undefined }),
    base("review", "0.1.9", { scope: "project", status: "experimental" }),
  ]
}

export interface FakeAdmin extends ExtensionAdmin {
  calls: string[]
  /** Resolve the install currently waiting (when `hold` is set). */
  release(): void
  hold: boolean
}

/** A fake admin: installs of `connector` fail with the engine message, others succeed. */
export function fakeAdmin(list = installed()): FakeAdmin {
  let waiting: (() => void) | undefined
  const admin: FakeAdmin = {
    calls: [],
    hold: false,
    release: () => waiting?.(),
    list: () => list.map((p) => ({ ...p })),
    async search() {
      return { extensions: INDEX, warnings: [] }
    },
    async install(name, scope, opts: ExtensionOperationOptions) {
      admin.calls.push(`install ${name} ${scope}`)
      opts.onProgress({ name, phase: "dependencies" })
      if (admin.hold)
        await new Promise<void>((resolve, reject) => {
          waiting = resolve
          opts.signal.addEventListener("abort", () => reject(opts.signal.reason), { once: true })
        })
      if (name === "connector")
        throw new Error("connector 0.1.0 needs Amira extension API ^0.1.99; this Amira has 0.1.75")
      const e = INDEX.find((x) => x.name === name)!
      list.push({
        ...installed()[0]!,
        name,
        version: e.version,
        scope,
        settings: false,
        description: e.description,
      })
      return { name, version: e.version, warnings: [] }
    },
    async update(names, scope, _opts, each) {
      for (const name of names) {
        admin.calls.push(`update ${name} ${scope}`)
        const e = INDEX.find((x) => x.name === name)
        each({ name, version: e?.version ?? "0.0.0", changed: true })
      }
    },
    remove(name, scope) {
      admin.calls.push(`remove ${name} ${scope}`)
      const at = list.findIndex((p) => p.name === name && p.scope === scope)
      if (at >= 0) list.splice(at, 1)
    },
    setEnabled(name, enabled) {
      admin.calls.push(`${enabled ? "enable" : "disable"} ${name}`)
      for (const p of list) if (p.name === name) p.enabled = enabled
      return true
    },
    contents(name): ExtensionContents {
      return name === "btw"
        ? {
            loaded: true,
            commands: ["btw"],
            tools: [],
            settings: true,
            readme:
              "Ask a side question in Amira while the main agent keeps working. The side conversation never enters the main model's context.",
          }
        : {
            loaded: name !== "swarm",
            commands: [name],
            tools: name === "todo" ? ["todo_write", "todo_read"] : [],
            settings: false,
          }
    },
  }
  return admin
}
