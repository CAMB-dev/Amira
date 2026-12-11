import {
  type AvailableExtension,
  type CommandContext,
  type CommandDefinition,
  clip,
  type ExtensionAPI,
  type ExtensionProgress,
  type ExtensionScope,
  type ExtensionSettingsTarget,
  type ExtensionStatusMetadata,
  extensionStatusBadge,
  extensionStatusNotice,
  formatElapsed,
  type ManagedExtension,
  type SelectSection,
  type ToolLine,
} from "@amira/api"

const USAGE =
  "usage: /ext [config <name>|install <name>|update [name…]|remove <name>|disable <name>|enable <name>|search <query>] [--project]"
const SUBS = {
  config: "Configure extension settings",
  install: "Install from the index",
  update: "Update installed packages",
  remove: "Remove a package",
  disable: "Stop loading a package",
  enable: "Load a disabled package",
  search: "Search the index",
}
type Subcommand = keyof typeof SUBS

export function parseExtArgs(args: string): { sub?: Subcommand; names: string[]; scope: ExtensionScope } {
  const quoted = /^(config)\s+(["'])(.*?)\2(?:\s+(.*))?$/s.exec(args.trim())
  if (/^config\s+["']/.test(args.trim()) && !quoted) throw new Error(USAGE)
  const words = quoted
    ? [quoted[1]!, quoted[3]!, ...(quoted[4] ?? "").split(/\s+/).filter(Boolean)]
    : args.split(/\s+/).filter(Boolean)
  const project = words.includes("--project")
  const rest = words.filter((s) => s !== "--project")
  const [sub, ...names] = rest
  if (!sub && !words.length) return { names: [], scope: "user" }
  if (
    !sub ||
    !Object.hasOwn(SUBS, sub) ||
    names.some((n) => !n || n.startsWith("-")) ||
    words.filter((w) => w === "--project").length > 1
  )
    throw new Error(USAGE)
  if (["config", "install", "remove", "disable", "enable"].includes(sub) && names.length !== 1)
    throw new Error(USAGE)
  if (project && (sub === "config" || sub === "disable" || sub === "enable" || sub === "search"))
    throw new Error(
      "--project is for install, update and remove; config asks where to save, and enable/disable apply to both scopes",
    )
  return { sub: sub as Subcommand, names, scope: project ? "project" : "user" }
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim()
const packageName = (value: ExtensionStatusMetadata & { name: string }) =>
  [value.name, extensionStatusBadge(value)].filter(Boolean).join(" ")

/** Whether the index offers a higher version than the installed one (both valid semver). */
function hasUpdate(p: ManagedExtension, available: AvailableExtension[]): boolean {
  const e = available.find((a) => a.name === p.name)
  return (
    !!e &&
    Bun.semver.satisfies(e.version, "*") &&
    Bun.semver.satisfies(p.version, "*") &&
    Bun.semver.order(e.version, p.version) > 0
  )
}

/** What `d` (and "Show details") prints about an installed package. */
function details(item: ManagedExtension): string {
  return [
    `${packageName(item)} ${item.version} · ${item.scope}${item.enabled ? "" : " · disabled"}${item.shadowed ? " · shadowed" : ""}`,
    item.description,
    item.statusMessage,
    item.replacedBy ? `Replaced by: ${item.replacedBy}` : "",
    `Source: ${item.source}`,
    item.trusted ? "Trusted" : "Not trusted: loads once you trust the project (amira ext trust)",
    item.error,
  ]
    .filter(Boolean)
    .join("\n")
}

export function extensionRows(
  installed: ManagedExtension[],
  available: AvailableExtension[],
  settings: ExtensionSettingsTarget[] = [],
) {
  const names = new Set(installed.map((p) => p.name))
  const standaloneTargets = settings.filter((target) => target.standalone)
  const standaloneCounts = new Map<string, number>()
  for (const target of standaloneTargets) {
    standaloneCounts.set(target.name, (standaloneCounts.get(target.name) ?? 0) + 1)
  }
  const standalone = standaloneTargets.map((target) => {
    const dup = (standaloneCounts.get(target.name) ?? 0) > 1
    const base = `${target.name} · standalone`
    return {
      label: dup ? `${base} (${target.identity})` : base,
      description: oneLine(target.source),
      target,
    }
  })
  const rows = installed.map((p) => ({
    label: `${packageName(p)} ${p.version} · ${p.scope} · ${p.enabled ? "enabled" : "disabled"}${!p.trusted ? " · not trusted" : ""}${p.shadowed ? " · shadowed" : ""}${hasUpdate(p, available) ? " · update available" : ""}`,
    description: oneLine(p.error ?? p.description),
    installed: p,
  }))
  const others = available
    .filter((e) => !names.has(e.name))
    .map((e) => ({ label: packageName(e), description: oneLine(e.description), available: e }))
  const sections: SelectSection[] = []
  if (rows.length)
    sections.push({ at: 0, title: "Installed", choose: "manage", keys: [{ key: "d", label: "details" }] })
  if (standalone.length)
    sections.push({
      at: rows.length,
      title: "Standalone",
      choose: "configure",
      keys: [{ key: "d", label: "details" }],
    })
  if (others.length)
    sections.push({
      at: rows.length + standalone.length,
      title: "Available from the index",
      choose: "install",
      keys: [{ key: "d", label: "details" }],
    })
  return {
    options: [...rows.map((r) => r.label), ...standalone.map((r) => r.label), ...others.map((r) => r.label)],
    descriptions: [
      ...rows.map((r) => r.description),
      ...standalone.map((r) => r.description),
      ...others.map((r) => r.description),
    ],
    optionExtensionStatuses: [
      ...installed,
      ...standalone.map(() => undefined),
      ...others.map((r) => r.available),
    ],
    sections,
    rows,
    standalone,
    others,
  }
}

export function extensionProgressLines(
  rows: (ExtensionProgress & { startedAt?: number })[],
  width: number,
  spinner = "",
  now = Date.now(),
  glyphs?: { separator?: string; more?: string },
): ToolLine[] {
  const sep = glyphs?.separator ?? "·"
  const more = glyphs?.more ?? "…"
  const doneCount = rows.filter((p) => ["done", "failed", "cancelled"].includes(p.phase)).length
  const headSummary =
    rows.length > 1 ? `Extensions ${sep} ${doneCount}/${rows.length} done` : `Extensions ${sep} working`
  return [
    { kind: "muted", text: clip(`${spinner ? `${spinner} ` : ""}${headSummary}`, width, more) },
    ...rows.map((p): ToolLine => {
      const active = !["done", "failed", "cancelled"].includes(p.phase)
      const phase = p.phase === "dependencies" ? "installing dependencies" : p.phase
      const percent = p.percent !== undefined ? ` ${Math.max(0, Math.min(100, Math.round(p.percent)))}%` : ""
      const elapsed =
        active && p.startedAt !== undefined ? ` ${sep} ${formatElapsed(Math.max(0, now - p.startedAt))}` : ""
      return {
        kind:
          p.phase === "failed"
            ? "error"
            : p.phase === "done"
              ? "success"
              : p.phase === "cancelled"
                ? "warning"
                : "accent",
        text: clip(
          `${active && spinner ? `${spinner} ` : ""}${oneLine(p.name)} ${sep} ${phase}${percent}${elapsed}${p.detail ? ` ${sep} ${oneLine(p.detail)}` : ""}`,
          width,
          more,
        ),
      }
    }),
  ]
}

/** Uses host package operations: extensions themselves import only the public API. */
export function extensionCommand(api: ExtensionAPI): { command: CommandDefinition; running(): boolean } {
  let running = false
  let sessionId = ""
  const progress = new Map<string, ExtensionProgress & { startedAt: number }>()
  // The panel shows while packages or the index are being worked on, not while a picker waits.
  api.registerPanel({
    id: "extensions",
    render: (opts) =>
      running && progress.size && opts.sessionId === sessionId
        ? extensionProgressLines([...progress.values()], opts.width, opts.spinner, opts.now, opts.glyphs)
        : [],
  })
  const update = (p: ExtensionProgress) => {
    if (!running) return
    progress.set(p.name, { ...p, startedAt: progress.get(p.name)?.startedAt ?? Date.now() })
    api.requestRender()
  }
  /** Nothing reloads on its own: a reload mid-turn would unload the tools the turn is using. */
  const reloadHint = (ctx: CommandContext) =>
    ctx.session.info().busy ? "Run /reload after the turn ends." : "Reload now? (/reload)"
  const changed = (ctx: CommandContext, message: string) => ctx.print(`${message} ${reloadHint(ctx)}`)
  const command: CommandDefinition = {
    name: "ext",
    aliases: ["extensions"],
    description: "Manage extensions: settings, install, update, remove, enable, disable or search",
    args: {
      hint: "[subcommand] [name…] [--project]",
      async complete(prefix, ctx) {
        const admin = ctx.session.extensionAdmin
        const m = /^(\S+)\s+/.exec(prefix)
        if (!m) return Object.entries(SUBS).map(([value, description]) => ({ value, description }))
        const sub = m[1]!
        if (!admin || !["config", "install", "update", "remove", "disable", "enable"].includes(sub)) return []
        const project = prefix.split(/\s+/).includes("--project")
        const before = prefix.slice(0, prefix.lastIndexOf(" ") + 1)
        if (sub === "install") {
          const list = await admin.search("", AbortSignal.timeout(2000))
          return list.extensions.map((p) => ({ value: `${before}${p.name}`, description: p.description }))
        }
        if (sub === "config" && admin.settings)
          return admin
            .settings()
            .map((target) => ({ value: `config ${target.name}`, description: target.source }))
        const installed = admin
          .list()
          .filter((p) =>
            sub === "config"
              ? p.settings
              : sub === "disable"
                ? p.enabled
                : sub === "enable"
                  ? !p.enabled
                  : p.scope === (project ? "project" : "user"),
          )
        return [
          ...new Map(
            installed.map((p) => [
              p.name,
              { value: `${before}${p.name}`, description: `${p.version} · ${p.scope}` },
            ]),
          ).values(),
        ]
      },
    },
    async run(args, ctx) {
      if (running) throw new Error("Extension management is running; cancel it or wait for it to finish.")
      const parsed = parseExtArgs(args)
      if (parsed.sub === "config") {
        await ctx.ui.extensionSettings(parsed.names[0]!, { signal: ctx.signal })
        return
      }
      const admin = ctx.session.extensionAdmin
      if (!admin) throw new Error("Extension management is unavailable on this host.")
      // The terminal UI has a manager of its own; print and RPC keep the picker below.
      if (!parsed.sub && ctx.openExtensionManager) {
        running = true
        try {
          // It also declines when the command was cancelled meanwhile, or when the terminal is
          // focused on another conversation, not only over an open dialog.
          if (!(await ctx.openExtensionManager()) && !ctx.signal.aborted)
            throw new Error(
              "Close the current dialog or view, or go back to the main conversation, to open the extension manager.",
            )
        } finally {
          running = false
        }
        return
      }
      running = true
      sessionId = ctx.session.info().id
      progress.clear()
      const clearProgress = () => {
        progress.clear()
        api.requestRender()
      }
      ctx.signal.addEventListener("abort", clearProgress, { once: true })
      const loadIndex = async (query: string) => {
        update({ name: "Extension index", phase: query ? "searching" : "fetching" })
        try {
          const result = await admin.search(query, ctx.signal)
          ctx.signal.throwIfAborted()
          return result
        } finally {
          progress.delete("Extension index")
          api.requestRender()
        }
      }
      const warnings = (messages: string[]) => {
        for (const message of messages) ctx.print(message, "warning")
      }
      const statusNotices = new Set<string>()
      const statusNotice = (name: string, value: ExtensionStatusMetadata) => {
        if (ctx.signal.aborted || statusNotices.has(name)) return
        const notice = extensionStatusNotice(name, value)
        if (!notice) return
        statusNotices.add(name)
        ctx.print(notice.message, notice.level === "warning" ? "warning" : "info")
      }
      const opts = {
        signal: ctx.signal,
        onProgress: (p: ExtensionProgress) => {
          if (!ctx.signal.aborted) update(p)
        },
        log: (message: string) => ctx.print(message, "warning"),
        onStatus: statusNotice,
      }
      let didChange = false
      const perform = async (sub: Subcommand, names: string[], scope: ExtensionScope) => {
        ctx.signal.throwIfAborted()
        const name = names[0]!
        switch (sub) {
          case "install": {
            update({ name, phase: "resolving" })
            const result = await admin.install(name, scope, opts)
            ctx.signal.throwIfAborted()
            warnings(result.warnings)
            update({ name, phase: "done", detail: result.version })
            didChange = true
            changed(ctx, `Installed ${result.name} ${result.version} into ${scope} scope.`)
            statusNotice(result.name, result)
            if (
              scope === "project" &&
              admin.list().some((p) => p.name === result.name && p.scope === scope && !p.trusted)
            )
              ctx.print(
                "Project packages load once you trust the project: Amira asks at the next start (or run amira ext trust, then restart).",
                "warning",
              )
            break
          }
          case "update": {
            const selected = names.length
              ? names
              : admin
                  .list()
                  .filter((p) => p.scope === scope)
                  .map((p) => p.name)
            if (!selected.length) {
              ctx.print(`No packages in the ${scope} scope.`)
              break
            }
            for (const name of selected) update({ name, phase: "queued" })
            await admin.update(names, scope, opts, (r) => {
              update({ name: r.name, phase: r.error ? "failed" : "done", detail: r.error ?? r.version })
              warnings(r.warnings ?? [])
              if (r.error) ctx.print(`${r.name}: update failed, kept ${r.version}: ${r.error}`, "error")
              else {
                if (r.changed) {
                  didChange = true
                  changed(ctx, `Updated ${r.name} to ${r.version}.`)
                } else ctx.print(`${r.name} is up to date (${r.version}).`)
                statusNotice(r.name, r)
              }
            })
            ctx.signal.throwIfAborted()
            break
          }
          case "remove":
            update({ name, phase: "removing" })
            admin.remove(name, scope)
            didChange = true
            changed(ctx, `Removed ${name} from ${scope} scope.`)
            break
          case "disable":
          case "enable": {
            const enabled = sub === "enable"
            didChange = admin.setEnabled(name, enabled)
            const state = enabled ? "enabled" : "disabled"
            if (didChange) changed(ctx, `${name} is ${state} now (both scopes).`)
            else ctx.print(`${name} was already ${state}.`)
            break
          }
          case "search": {
            const result = await loadIndex(names.join(" "))
            warnings(result.warnings)
            ctx.print(
              result.extensions.length
                ? result.extensions
                    .map(
                      (p) =>
                        `${packageName(p)} ${p.version}${p.description ? `\n  ${oneLine(p.description)}` : ""}`,
                    )
                    .join("\n")
                : "No extensions match in the index.",
            )
            break
          }
        }
      }
      try {
        if (parsed.sub) {
          if (
            parsed.sub === "remove" &&
            ctx.frontend !== "print" &&
            admin.list().some((p) => p.name === parsed.names[0] && p.scope === parsed.scope)
          ) {
            const confirmed = await ctx.ui.confirm(
              `Remove ${parsed.names[0]} from ${parsed.scope} scope?`,
              undefined,
              { signal: ctx.signal, tone: "warning" },
            )
            if (!confirmed) return
          }
          await perform(parsed.sub, parsed.names, parsed.scope)
          return
        }
        const installed = admin.list()
        let available: AvailableExtension[] = []
        try {
          const loaded = await loadIndex("")
          available = loaded.extensions
          warnings(loaded.warnings)
        } catch (error) {
          ctx.signal.throwIfAborted()
          ctx.print(`Index unavailable: ${error instanceof Error ? error.message : String(error)}`, "warning")
        }
        const rows = extensionRows(installed, available, admin.settings?.())
        if (!rows.options.length) {
          ctx.print("No installed extensions; the index has no available entries.")
          return
        }
        const pick = await ctx.ui.choose("Extensions", rows.options, {
          sections: rows.sections,
          descriptions: rows.descriptions,
          optionExtensionStatuses: rows.optionExtensionStatuses,
          signal: ctx.signal,
        })
        if (!pick) return
        const item = rows.rows.find((r) => r.label === pick.option)?.installed
        const entry = rows.others.find((r) => r.label === pick.option)?.available
        const standalone = rows.standalone.find((r) => r.label === pick.option)?.target
        if (standalone) {
          const detail = `${standalone.name} · standalone\nSource: ${standalone.source}`
          if (pick.key === "d") {
            ctx.print(detail)
            return
          }
          const action = await ctx.ui.select(`Configure ${standalone.name}`, ["Settings", "Show details"], {
            signal: ctx.signal,
          })
          if (action === "Settings")
            await ctx.ui.extensionSettings(standalone.identity, { signal: ctx.signal })
          else if (action === "Show details") ctx.print(detail)
          return
        }
        if (pick.key === "d") {
          ctx.print(item ? details(item) : `${entry!.name} ${entry!.version}\n${entry!.description}`)
          return
        }
        if (item) {
          const action = await ctx.ui.select(
            `Manage ${item.name} (${item.scope})`,
            [
              ...(item.settings ? ["Settings"] : []),
              "Update",
              item.enabled ? "Disable" : "Enable",
              "Remove",
              "Show details",
            ],
            { signal: ctx.signal },
          )
          if (!action) return
          if (action === "Settings") {
            await ctx.ui.extensionSettings(item.name, { signal: ctx.signal })
            return
          }
          if (action === "Show details") {
            ctx.print(details(item))
            return
          }
          if (
            action === "Remove" &&
            !(await ctx.ui.confirm(`Remove ${item.name} from ${item.scope} scope?`, undefined, {
              signal: ctx.signal,
              tone: "warning",
            }))
          )
            return
          await perform(action.toLowerCase() as Subcommand, [item.name], item.scope)
        } else if (entry) {
          const scope = await ctx.ui.select(
            `Install ${entry.name} into which scope?`,
            ["User (default)", "Project"],
            { signal: ctx.signal },
          )
          if (scope) await perform("install", [entry.name], scope === "Project" ? "project" : "user")
        }
      } catch (error) {
        if (!ctx.signal.aborted) throw error
        // An install stops atomically (the old package or none); updates done so far stay.
        ctx.print(
          `Extension operation cancelled.${didChange ? ` Completed changes are kept. ${reloadHint(ctx)}` : ""}`,
          "warning",
        )
      } finally {
        running = false
        ctx.signal.removeEventListener("abort", clearProgress)
        clearProgress()
      }
    },
  }
  return { command, running: () => running }
}
