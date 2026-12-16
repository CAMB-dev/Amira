import { readFileSync, realpathSync, statSync } from "node:fs"
import { isBuiltin } from "node:module"
import path from "node:path"

/**
 * A small Node-style package resolver for bare specifiers ("pkg", "@scope/pkg/sub", "#internal").
 *
 * A compiled Amira executable resolves imports from files on disk without reading package.json
 * (Bun 1.4: `main`, `module` and `exports` are all ignored), so extension dependencies fail to
 * load. The compiled-mode loader hooks use this resolver instead.
 *
 * File system lookups and results are cached for the process; clearResolveCache() (called
 * whenever extension modules are forgotten for a reload) drops them, so an update is seen.
 */

export type ResolveMode = "import" | "require"

/**
 * Condition names honoured in `exports`/`imports`, as Bun's runtime honours them (the bundler-only
 * "module" condition is not among them); the key order in the package's map decides.
 */
const CONDITIONS: Record<ResolveMode, ReadonlySet<string>> = {
  import: new Set(["bun", "node", "import", "default"]),
  require: new Set(["bun", "node", "require", "default"]),
}

// Native addons (.node) are only reached by an explicit path or `main`; there is no index.node.
const EXTENSIONS = [".js", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts", ".jsx", ".json", ".node"]
const INDEX_FILES = [
  "index.js",
  "index.mjs",
  "index.cjs",
  "index.ts",
  "index.tsx",
  "index.mts",
  "index.cts",
  "index.jsx",
  "index.json",
]

interface PackageJson {
  name?: unknown
  main?: unknown
  exports?: unknown
  imports?: unknown
  type?: unknown
}

const packageJsons = new Map<string, PackageJson | null>()
const kinds = new Map<string, "file" | "dir" | null>()
const realPaths = new Map<string, string>()
const resolved = new Map<string, string | null>()

/** Forgets every cached lookup and result. */
export function clearResolveCache(): void {
  packageJsons.clear()
  kinds.clear()
  realPaths.clear()
  resolved.clear()
}

/** Whether `specifier` names a package (or a `#` import) rather than a builtin, file or URL. */
export function isBareSpecifier(specifier: string): boolean {
  if (!specifier || specifier.startsWith(".") || specifier.startsWith("/")) return false
  if (specifier.startsWith("\\") || /^[a-zA-Z]:/.test(specifier)) return false
  // node:, bun:, file:, data:, http: … and Windows drive paths all carry a colon.
  if (specifier.includes(":")) return false
  if (specifier === "bun" || isBuiltin(specifier)) return false
  // The host provides these itself (the virtual @amira/api, or bundled packages).
  if (specifier.startsWith("@amira/")) return false
  return true
}

/**
 * Resolves a bare `specifier` imported from the file `importer` to an absolute real path, or
 * undefined when no installed package provides it (so the caller keeps Bun's own error).
 */
export function resolvePackage(specifier: string, importer: string, mode: ResolveMode): string | undefined {
  if (!isBareSpecifier(specifier)) return undefined
  const dir = path.dirname(path.resolve(importer))
  const key = `${mode}\0${dir}\0${specifier}`
  const cached = resolved.get(key)
  if (cached !== undefined) return cached ?? undefined
  let found: string | undefined
  try {
    found = real(resolveUncached(specifier, dir, CONDITIONS[mode]))
  } catch {
    // A malformed package.json or an unreadable directory: leave the error to Bun.
  }
  resolved.set(key, found ?? null)
  return found
}

function resolveUncached(
  specifier: string,
  dir: string,
  conditions: ReadonlySet<string>,
): string | undefined {
  if (specifier.startsWith("#")) return resolveImportsField(specifier, dir, conditions)
  const { name, subpath } = splitSpecifier(specifier)
  if (!name) return undefined
  // A package may import itself by name through its own exports (as in Node and Bun).
  const own = nearestPackage(dir)
  if (own && own.pkg.name === name && own.pkg.exports !== undefined && own.pkg.exports !== null) {
    const self = resolveInPackage(own.dir, subpath, conditions)
    if (self) return self
  }
  for (const modules of nodeModulesDirs(dir)) {
    const pkgDir = path.join(modules, name)
    if (kindOf(pkgDir) !== "dir") continue
    const found = resolveInPackage(pkgDir, subpath, conditions)
    if (found) return found
  }
  return undefined
}

/** "@scope/pkg/a/b" -> { name: "@scope/pkg", subpath: "./a/b" }. */
export function splitSpecifier(specifier: string): { name: string; subpath: string } {
  const parts = specifier.split("/")
  const take = specifier.startsWith("@") ? 2 : 1
  if (parts.length < take || parts.slice(0, take).some((part) => !part)) return { name: "", subpath: "." }
  const name = parts.slice(0, take).join("/")
  const rest = parts.slice(take).join("/")
  return { name, subpath: rest ? `./${rest}` : "." }
}

/** node_modules directories from `dir` up to the root, nearest first. */
function nodeModulesDirs(dir: string): string[] {
  const dirs: string[] = []
  let current = path.resolve(dir)
  for (;;) {
    if (path.basename(current) !== "node_modules") dirs.push(path.join(current, "node_modules"))
    const parent = path.dirname(current)
    if (parent === current) return dirs
    current = parent
  }
}

function resolveInPackage(
  pkgDir: string,
  subpath: string,
  conditions: ReadonlySet<string>,
): string | undefined {
  const pkg = readPackageJson(pkgDir)
  if (pkg?.exports !== undefined && pkg.exports !== null) {
    // With an exports map, only what it lists is reachable (as in Node).
    const target = resolveExports(pkg.exports, subpath, conditions)
    return target ? existingFile(path.join(pkgDir, target)) : undefined
  }
  if (subpath !== ".") return resolveFileOrDir(path.join(pkgDir, subpath))
  // Bun's runtime reads `main` only (not `module`), for import and require alike.
  if (typeof pkg?.main === "string" && pkg.main) {
    const found = resolveFileOrDir(path.join(pkgDir, pkg.main))
    if (found) return found
  }
  return resolveIndex(pkgDir)
}

/** The target path (relative to the package) that `exports` maps `subpath` to. */
export function resolveExports(
  exports: unknown,
  subpath: string,
  conditions: ReadonlySet<string> | ResolveMode,
): string | undefined {
  const map = normaliseExports(exports)
  if (!map) return undefined
  return matchSubpathMap(map, subpath, typeof conditions === "string" ? CONDITIONS[conditions] : conditions)
}

/** `exports` as a subpath map: a string or a condition object stands for ".". */
function normaliseExports(exports: unknown): Record<string, unknown> | undefined {
  if (typeof exports === "string" || Array.isArray(exports)) return { ".": exports }
  if (!exports || typeof exports !== "object") return undefined
  const keys = Object.keys(exports)
  if (keys.length > 0 && keys.every((key) => !key.startsWith("."))) return { ".": exports }
  return exports as Record<string, unknown>
}

function matchSubpathMap(
  map: Record<string, unknown>,
  subpath: string,
  conditions: ReadonlySet<string>,
  /** `imports` targets may name another package; `exports` targets stay inside this one. */
  allowPackages = false,
): string | undefined {
  const target = (value: unknown) => resolveTarget(value, conditions, allowPackages)
  const checked = (value: string | undefined) =>
    value === undefined || isBareSpecifier(value) || isPackageRelative(value) ? value : undefined
  if (Object.hasOwn(map, subpath) && !subpath.includes("*")) return checked(target(map[subpath]))
  // Pattern keys ("./*", "./features/*.js"): the longest matching prefix wins.
  let best: { key: string; match: string } | undefined
  for (const key of Object.keys(map)) {
    const star = key.indexOf("*")
    if (star < 0 || key.indexOf("*", star + 1) >= 0) continue
    const prefix = key.slice(0, star)
    const suffix = key.slice(star + 1)
    if (!subpath.startsWith(prefix) || !subpath.endsWith(suffix)) continue
    if (subpath.length < prefix.length + suffix.length) continue
    if (best && best.key.indexOf("*") >= prefix.length) continue
    best = { key, match: subpath.slice(prefix.length, subpath.length - suffix.length) }
  }
  if (best) return checked(target(map[best.key])?.replaceAll("*", best.match))
  // Legacy folder mappings ("./dir/": "./lib/dir/").
  for (const key of Object.keys(map)) {
    if (!key.endsWith("/") || !subpath.startsWith(key)) continue
    const folder = target(map[key])
    if (folder) return checked(folder + subpath.slice(key.length))
  }
  return undefined
}

/**
 * Whether a target stays inside its package, as Node requires: "./" first, then no ".", ".."
 * or node_modules segment (checked after a pattern's substitution too).
 */
function isPackageRelative(target: string): boolean {
  if (!target.startsWith("./")) return false
  return !target
    .slice(2)
    .split(/[\\/]/)
    .some((segment) => segment === "." || segment === ".." || segment.toLowerCase() === "node_modules")
}

/** A target: a "./path" string, an array of fallbacks, or a (nested) condition object. */
function resolveTarget(
  target: unknown,
  conditions: ReadonlySet<string>,
  allowPackages: boolean,
): string | undefined {
  if (typeof target === "string") {
    if (target.startsWith("./")) return isPackageRelative(target.replaceAll("*", "x")) ? target : undefined
    return allowPackages && isBareSpecifier(target) ? target : undefined
  }
  if (Array.isArray(target)) {
    for (const item of target) {
      const found = resolveTarget(item, conditions, allowPackages)
      if (found) return found
    }
    return undefined
  }
  if (!target || typeof target !== "object") return undefined
  for (const [key, value] of Object.entries(target)) {
    if (!conditions.has(key)) continue
    const found = resolveTarget(value, conditions, allowPackages)
    if (found) return found
  }
  return undefined
}

/** `#name` through the `imports` field of the nearest package.json above `dir`. */
function resolveImportsField(
  specifier: string,
  dir: string,
  conditions: ReadonlySet<string>,
): string | undefined {
  const own = nearestPackage(dir)
  if (!own?.pkg.imports || typeof own.pkg.imports !== "object") return undefined
  const target = matchSubpathMap(own.pkg.imports as Record<string, unknown>, specifier, conditions, true)
  if (!target) return undefined
  if (target.startsWith("./")) return existingFile(path.join(own.dir, target))
  // An import mapped to another package ("#dep": "some-pkg").
  return resolveUncached(target, own.dir, conditions)
}

function resolveFileOrDir(file: string): string | undefined {
  const asFile = existingFile(file)
  if (asFile) return asFile
  for (const ext of EXTENSIONS) {
    const candidate = existingFile(file + ext)
    if (candidate) return candidate
  }
  if (kindOf(file) !== "dir") return undefined
  const pkg = readPackageJson(file)
  if (typeof pkg?.main === "string" && pkg.main) {
    const main = resolveFileOrDir(path.join(file, pkg.main))
    if (main) return main
  }
  return resolveIndex(file)
}

function resolveIndex(dir: string): string | undefined {
  for (const name of INDEX_FILES) {
    const candidate = existingFile(path.join(dir, name))
    if (candidate) return candidate
  }
  return undefined
}

/** The nearest directory at or above `dir` with a (readable) package.json. */
function nearestPackage(dir: string): { dir: string; pkg: PackageJson } | undefined {
  let current = path.resolve(dir)
  for (;;) {
    const pkg = readPackageJson(current)
    if (pkg) return { dir: current, pkg }
    const parent = path.dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

/** The nearest package.json's `type` at or above `file`'s directory (for ESM/CJS detection). */
export function packageTypeOf(file: string): "module" | "commonjs" | undefined {
  const type = nearestPackage(path.dirname(path.resolve(file)))?.pkg.type
  return type === "module" ? "module" : type === "commonjs" ? "commonjs" : undefined
}

function readPackageJson(dir: string): PackageJson | undefined {
  const cached = packageJsons.get(dir)
  if (cached !== undefined) return cached ?? undefined
  let pkg: PackageJson | null = null
  try {
    const parsed: unknown = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"))
    if (parsed && typeof parsed === "object") pkg = parsed as PackageJson
  } catch {
    // Missing or malformed: no package.json here.
  }
  packageJsons.set(dir, pkg)
  return pkg ?? undefined
}

function kindOf(file: string): "file" | "dir" | null {
  const cached = kinds.get(file)
  if (cached !== undefined) return cached
  let kind: "file" | "dir" | null = null
  try {
    const stat = statSync(file)
    kind = stat.isFile() ? "file" : stat.isDirectory() ? "dir" : null
  } catch {
    // Missing.
  }
  kinds.set(file, kind)
  return kind
}

function existingFile(file: string): string | undefined {
  return kindOf(file) === "file" ? file : undefined
}

function real(file: string | undefined): string | undefined {
  if (!file) return undefined
  const cached = realPaths.get(file)
  if (cached) return cached
  let out = file
  try {
    out = realpathSync.native(file)
  } catch {
    // Keep the path as found.
  }
  realPaths.set(file, out)
  return out
}
