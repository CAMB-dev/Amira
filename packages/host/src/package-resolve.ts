import { readFileSync, realpathSync, statSync } from "node:fs"
import { isBuiltin } from "node:module"
import path from "node:path"

/**
 * A small Node-style package resolver for bare specifiers ("pkg", "@scope/pkg/sub", "#internal").
 *
 * A compiled Amira executable resolves imports from files on disk without reading package.json
 * (Bun 1.4: `main`, `module` and `exports` are all ignored), so extension dependencies fail to
 * load. The compiled-mode loader hooks use this resolver instead.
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

const EXTENSIONS = [".js", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts", ".jsx", ".json", ".node"]
const INDEX_FILES = ["index.js", "index.mjs", "index.cjs", "index.ts", "index.tsx", "index.json"]

interface PackageJson {
  name?: unknown
  main?: unknown
  exports?: unknown
  imports?: unknown
  type?: unknown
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
  const conditions = CONDITIONS[mode]
  try {
    if (specifier.startsWith("#")) return real(resolveImportsField(specifier, importer, conditions))
    const { name, subpath } = splitSpecifier(specifier)
    if (!name) return undefined
    for (const dir of nodeModulesDirs(path.dirname(importer))) {
      const pkgDir = path.join(dir, name)
      if (!isDir(pkgDir)) continue
      const found = resolveInPackage(pkgDir, subpath, conditions)
      if (found) return real(found)
    }
  } catch {
    // A malformed package.json or an unreadable directory: leave the error to Bun.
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
  if (Object.hasOwn(map, subpath) && !subpath.includes("*")) return target(map[subpath])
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
  if (best) return target(map[best.key])?.replaceAll("*", best.match)
  // Legacy folder mappings ("./dir/": "./lib/dir/").
  for (const key of Object.keys(map)) {
    if (!key.endsWith("/") || !subpath.startsWith(key)) continue
    const folder = target(map[key])
    if (folder) return folder + subpath.slice(key.length)
  }
  return undefined
}

/** A target: a "./path" string, an array of fallbacks, or a (nested) condition object. */
function resolveTarget(
  target: unknown,
  conditions: ReadonlySet<string>,
  allowPackages: boolean,
): string | undefined {
  if (typeof target === "string") {
    if (target.startsWith("./")) return target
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

/** `#name` through the `imports` field of the importer's nearest package.json. */
function resolveImportsField(
  specifier: string,
  importer: string,
  conditions: ReadonlySet<string>,
): string | undefined {
  let dir = path.dirname(path.resolve(importer))
  for (;;) {
    const pkg = readPackageJson(dir)
    if (pkg) {
      if (!pkg.imports || typeof pkg.imports !== "object") return undefined
      const target = matchSubpathMap(pkg.imports as Record<string, unknown>, specifier, conditions, true)
      if (!target) return undefined
      if (target.startsWith("./")) return existingFile(path.join(dir, target))
      // An import mapped to another package ("#dep": "some-pkg").
      return resolvePackage(
        target,
        path.join(dir, "package.json"),
        conditions.has("import") ? "import" : "require",
      )
    }
    const parent = path.dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

function resolveFileOrDir(file: string): string | undefined {
  const asFile = existingFile(file)
  if (asFile) return asFile
  for (const ext of EXTENSIONS) {
    const candidate = existingFile(file + ext)
    if (candidate) return candidate
  }
  if (!isDir(file)) return undefined
  const pkg = readPackageJson(file)
  if (typeof pkg?.main === "string" && pkg.main) {
    const main = existingFile(path.join(file, pkg.main)) ?? resolveFileOrDir(path.join(file, pkg.main))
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

/** The nearest package.json at or above `file`'s directory (for ESM/CJS detection). */
export function packageTypeOf(file: string): "module" | "commonjs" | undefined {
  let dir = path.dirname(path.resolve(file))
  for (;;) {
    const pkg = readPackageJson(dir)
    if (pkg) return pkg.type === "module" ? "module" : pkg.type === "commonjs" ? "commonjs" : undefined
    const parent = path.dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

function readPackageJson(dir: string): PackageJson | undefined {
  let text: string
  try {
    text = readFileSync(path.join(dir, "package.json"), "utf8")
  } catch {
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  return parsed && typeof parsed === "object" ? (parsed as PackageJson) : undefined
}

function existingFile(file: string): string | undefined {
  try {
    return statSync(file).isFile() ? file : undefined
  } catch {
    return undefined
  }
}

function isDir(dir: string): boolean {
  try {
    return statSync(dir).isDirectory()
  } catch {
    return false
  }
}

function real(file: string | undefined): string | undefined {
  if (!file) return undefined
  try {
    return realpathSync.native(file)
  } catch {
    return file
  }
}
