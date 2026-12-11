import { readFileSync } from "node:fs"
import path from "node:path"
import type { ExtensionAdmin, ExtensionOperationOptions, ExtensionScope } from "@amira/api"
import { DEFAULT_PACKAGES_DISABLED } from "@amira/api"
import { extensionStatusMetadata } from "@amira/api/internal/extension-status"
import { amiraHome } from "@amira/core"
import { loadSettings } from "@amira/host"
import { defaultGitCacheDir, GitCache } from "./git-cache.ts"
import { type IndexOptions, loadIndex, searchIndex } from "./index-file.ts"
import { installPackage, removePackage, updatePackages } from "./install.ts"
import { listInstalled, projectScopeIsUser, type Where } from "./installed.ts"
import { describeSource, type LockEntry, packageScope } from "./lock.ts"
import { PackageError } from "./manifest.ts"
import { projectTrust, setPackageDisabled } from "./settings.ts"

/** The same package operations as `amira ext`, without owning a frontend or loading code. */
export function createExtensionAdmin(
  where: Where,
  options: { index?: IndexOptions; fetch?: typeof fetch } = {},
): ExtensionAdmin {
  const home = where.home ?? amiraHome()
  const location = { ...where, home }
  const index = { cacheFile: path.join(home, "cache", "extensions-index.json"), ...options.index }
  const installed = () => listInstalled(location)
  const requireInstalled = (name: string, scope?: ExtensionScope) => {
    if (installed().some((p) => p.name === name && (!scope || p.scope === scope))) return
    const other = installed().find((p) => p.name === name)
    throw new PackageError(
      `${name} is not installed in ${scope ? `the ${scope} scope` : "either scope"}${other ? `; it is in the ${other.scope} scope (use ${other.scope === "project" ? "--project" : "user scope"})` : ""}`,
    )
  }
  const operation = (scope: ExtensionScope, opts: ExtensionOperationOptions) => {
    const cacheDir = defaultGitCacheDir(home)
    return {
      ...opts,
      scope: packageScope(scope, location),
      cwd: where.cwd,
      index: { ...index, signal: opts.signal },
      cacheDir,
      gitCache: new GitCache(cacheDir),
      ...(options.fetch ? { fetch: options.fetch } : {}),
    }
  }
  return {
    list() {
      const settings = loadSettings(location).settings
      const disabled = new Set(settings.packages?.disabled ?? [...DEFAULT_PACKAGES_DISABLED])
      const trusted = projectScopeIsUser(location) || projectTrust(where.cwd, settings) === true
      return installed().map((p) => ({
        name: p.name,
        version: p.entry.version,
        scope: p.scope,
        enabled: !disabled.has(p.name),
        trusted: p.scope === "user" || trusted,
        source: describeSource(p.entry.source),
        description: p.manifest?.description ?? "",
        ...(p.manifest?.engine ? { engine: p.manifest.engine } : {}),
        sourceType: p.entry.source.type,
        ...(pinnedLabel(p.entry.pinned) ? { pinned: pinnedLabel(p.entry.pinned) } : {}),
        ...(p.entry.installedAt ? { installedAt: p.entry.installedAt } : {}),
        ...extensionStatusMetadata(p),
        ...(p.manifest?.warnings ? { warnings: p.manifest.warnings } : {}),
        ...(p.error ? { error: p.error } : {}),
        ...(p.shadowed ? { shadowed: true } : {}),
      }))
    },
    async search(query, signal) {
      const loaded = await loadIndex({ ...index, signal })
      return {
        extensions: searchIndex(loaded.index, query).map(({ source, ...e }) => ({
          ...e,
          source: describeSource(source),
        })),
        warnings: loaded.warnings,
      }
    },
    async install(name, scope, opts) {
      // Like the CLI, reinstalling refreshes the package atomically and keeps the old copy on failure.
      const result = await installPackage(name, operation(scope, opts))
      return {
        name: result.name,
        version: result.entry.version,
        ...extensionStatusMetadata(result),
        warnings: result.warnings,
      }
    },
    async update(names, scope, opts, each) {
      for (const name of names) requireInstalled(name, scope)
      await updatePackages(operation(scope, opts), names, (r) =>
        each(
          "error" in r
            ? {
                name: r.name,
                version: r.from.version,
                changed: false,
                error: r.error,
                ...(r.warnings ? { warnings: r.warnings } : {}),
              }
            : {
                name: r.name,
                version: r.to.version,
                changed: r.changed,
                ...extensionStatusMetadata(r),
                ...(r.warnings ? { warnings: r.warnings } : {}),
              },
        ),
      )
    },
    remove(name, scope) {
      requireInstalled(name, scope)
      if (!removePackage(name, packageScope(scope, location)))
        throw new PackageError(`${name} was not removed`)
    },
    setEnabled(name, enabled) {
      requireInstalled(name)
      return setPackageDisabled(name, !enabled, home)
    },
  }
}

/** A lock entry's pin as people read it: a short commit, or the npm version. */
function pinnedLabel(pinned: LockEntry["pinned"]): string | undefined {
  if (pinned.commit) return `commit ${pinned.commit.slice(0, 7)}`
  if (pinned.version) return `npm ${pinned.version}`
  return undefined
}

/**
 * The first paragraph of an installed package's README.md as plain text: headings, badges,
 * images, HTML and code fences are skipped, links keep their text. Undefined without one.
 */
export function packageReadmeSummary(where: Where, name: string, scope: ExtensionScope): string | undefined {
  const p = listInstalled(where).find((q) => q.name === name && q.scope === scope)
  if (!p) return undefined
  let text: string
  try {
    text = readFileSync(path.join(p.dir, "README.md"), "utf8")
  } catch {
    return undefined
  }
  return readmeSummary(text)
}

export function readmeSummary(text: string, max = 600): string | undefined {
  const lines: string[] = []
  let fence = false
  for (const raw of text.replace(/<!--[\s\S]*?-->/g, "").split(/\r?\n/)) {
    const line = raw.trim()
    if (/^(```|~~~)/.test(line)) {
      fence = !fence
      if (lines.length) break
      continue
    }
    if (fence) continue
    if (!line) {
      if (lines.length) break
      continue
    }
    if (/^(#|<|!\[|\[!\[|---|===|\||>)/.test(line)) {
      if (lines.length) break
      continue
    }
    lines.push(line)
  }
  const plain = lines
    .join(" ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim()
  if (!plain) return undefined
  return plain.length > max ? `${plain.slice(0, max - 1).trimEnd()}…` : plain
}
