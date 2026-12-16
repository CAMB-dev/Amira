import { readFileSync } from "node:fs"
import Module from "node:module"
import path from "node:path"
import { isBareSpecifier, packageTypeOf, type ResolveMode, resolvePackage } from "./package-resolve.ts"

/**
 * Package resolution for files on disk when Amira runs as a compiled executable.
 *
 * Bun 1.4's standalone executables resolve bare specifiers from on-disk files without reading
 * package.json (`exports`, `module` and `main` are all ignored), so an extension's own
 * node_modules dependencies fail with "Cannot find package". A runtime plugin's onResolve is
 * not consulted for those imports, but onLoad is, and CommonJS `require()` goes through
 * Module._resolveFilename. So:
 *
 *  - every module file on disk is loaded through onLoad with each bare specifier the resolver
 *    finds rewritten to its absolute file path;
 *  - CommonJS files (.cjs, CommonJS .js) are compiled as CommonJS there and handed back as their
 *    exports (Bun treats plugin-provided source as ESM and hands onLoad required files too);
 *  - `require()` of a bare specifier the source does not spell out (a computed name, a .cts
 *    file) resolves through the same resolver via Module._resolveFilename.
 *
 * Files inside the executable (the `B:/~BUN/` or `/$bunfs/` root) are never touched.
 */

/** Whether this code runs from inside a `bun build --compile` executable. */
export function isCompiledExecutable(url: string = import.meta.url): boolean {
  return /\/(?:%7EBUN|~BUN|\$bunfs)\//i.test(url)
}

/** Paths inside the executable's virtual file system. */
const EMBEDDED = /^(?:[a-zA-Z]:[\\/]~BUN[\\/]|\/\$bunfs\/)/i

/** Module files on disk (.js .mjs .cjs .ts .mts .jsx .tsx); .cts stays with Bun's loader. */
export const ON_DISK_MODULE_FILTER = /^(?![a-zA-Z]:[\\/]~BUN[\\/]|\/\$bunfs\/).*\.(?:[cm]?js|m?ts|[jt]sx)$/i

type Loader = "js" | "jsx" | "ts" | "tsx"

export type OnDiskLoad =
  | { contents: string; loader: Loader }
  | { exports: Record<string, unknown>; loader: "object" }

let installed = false

/** Installs the compiled-mode hooks once; a no-op outside a compiled executable unless forced. */
export function installCompiledImports(force = false): boolean {
  if (installed) return true
  if (!force && !isCompiledExecutable()) return false
  installed = true
  installRequireHook()
  Bun.plugin({
    name: "amira-compiled-imports",
    setup(build) {
      build.onLoad({ filter: ON_DISK_MODULE_FILTER }, (args) => loadOnDisk(args.path))
    },
  })
  return true
}

/** What onLoad returns for the on-disk module `file`. */
export function loadOnDisk(file: string): OnDiskLoad {
  const source = readFileSync(file, "utf8")
  const loader = loaderFor(file)
  const ext = path.extname(file).toLowerCase()
  if (ext === ".cjs" || (ext === ".js" && isCommonJs(file, source))) {
    return { exports: commonJsNamespace(loadCommonJs(file, source)), loader: "object" }
  }
  return { contents: rewriteImports(source, file, loader), loader }
}

function loaderFor(file: string): Loader {
  const ext = path.extname(file).toLowerCase()
  if (ext === ".ts" || ext === ".mts") return "ts"
  if (ext === ".tsx") return "tsx"
  if (ext === ".jsx") return "jsx"
  return "js"
}

/**
 * Whether a .js file is CommonJS: ES module syntax or `"type": "module"` makes it ESM, as Bun
 * decides; otherwise it is CommonJS when it uses require/module/exports.
 */
export function isCommonJs(file: string, source: string): boolean {
  const type = packageTypeOf(file)
  if (type === "module") return false
  try {
    const scan = transpiler("js").scan(source)
    if (scan.exports.length > 0 || scan.imports.some((entry) => entry.kind === "import-statement"))
      return false
  } catch {
    // Unparseable as plain JS: let Bun's ESM path report the syntax error.
    return false
  }
  if (type === "commonjs") return true
  return /\b(?:require\s*\(|module\.exports\b|exports\.\w|exports\[)/.test(source)
}

/**
 * Rewrites the bare specifiers of `source`'s imports, re-exports, dynamic imports and require
 * calls that resolve to an installed package into absolute paths. Specifiers the resolver does
 * not find are left for Bun to report.
 */
export function rewriteImports(source: string, file: string, loader: Loader = loaderFor(file)): string {
  let specifiers: Set<string>
  try {
    specifiers = new Set(
      transpiler(loader)
        .scanImports(source)
        .map((entry) => entry.path),
    )
  } catch {
    return source
  }
  if (![...specifiers].some(isBareSpecifier)) return source
  const resolved = new Map<string, string | undefined>()
  const resolve = (specifier: string, mode: ResolveMode) => {
    const key = `${mode}\0${specifier}`
    if (!resolved.has(key)) resolved.set(key, resolvePackage(specifier, file, mode))
    return resolved.get(key)
  }
  // `from "x"`, `import "x"`, `import("x")`, `require("x")`: only string literals in import
  // positions that the parser reported as imports are replaced, so the same string elsewhere
  // in the code stays as it is.
  return source.replace(
    /(\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(["'])([^"'\n]+)\2/g,
    (whole, lead: string, _quote: string, specifier: string) => {
      if (!specifiers.has(specifier) || !isBareSpecifier(specifier)) return whole
      const target = resolve(specifier, lead.startsWith("require") ? "require" : "import")
      return target ? `${lead}${JSON.stringify(target)}` : whole
    },
  )
}

const transpilers = new Map<Loader, Bun.Transpiler>()

function transpiler(loader: Loader): Bun.Transpiler {
  let found = transpilers.get(loader)
  if (!found) {
    found = new Bun.Transpiler({ loader })
    transpilers.set(loader, found)
  }
  return found
}

interface ModuleInternals {
  new (id: string, parent?: unknown): CommonJsModule
  _cache: Record<string, CommonJsModule | undefined>
  _nodeModulePaths(dir: string): string[]
  _resolveFilename(request: string, parent: unknown, ...rest: unknown[]): string
}

interface CommonJsModule {
  exports: unknown
  filename: string
  loaded: boolean
  paths: string[]
  _compile(source: string, filename: string): unknown
}

const NodeModule = Module as unknown as ModuleInternals

/**
 * Runs a CommonJS file the way require() would, into the module Bun's require() already put in
 * the cache when it is the one loading it, so both share one exports object.
 */
function loadCommonJs(file: string, source: string): unknown {
  let mod = NodeModule._cache[file]
  if (!mod) {
    mod = new NodeModule(file, null)
    NodeModule._cache[file] = mod
  }
  if (!mod.loaded) {
    mod.filename = file
    mod.paths = NodeModule._nodeModulePaths(path.dirname(file))
    try {
      mod._compile(rewriteImports(source, file, "js"), file)
    } catch (err) {
      delete NodeModule._cache[file]
      throw err
    }
    mod.loaded = true
  }
  return mod.exports
}

/**
 * An ES namespace for CommonJS exports, as Bun builds it: named keys plus `default`. The
 * "module.exports" key is what Bun's require() returns for the module, so a require() that
 * reached onLoad still gets the exports value itself (a function, a string …), not this object.
 */
export function commonJsNamespace(exports: unknown): Record<string, unknown> {
  if (exports === null || (typeof exports !== "object" && typeof exports !== "function")) {
    return { default: exports, "module.exports": exports }
  }
  const source = exports as Record<string, unknown>
  const namespace: Record<string, unknown> = {}
  for (const key of Object.keys(source)) namespace[key] = source[key]
  namespace.default = source.__esModule === true && "default" in source ? source.default : exports
  namespace["module.exports"] = exports
  return namespace
}

/** Routes require() of bare specifiers from files on disk through the package resolver. */
function installRequireHook(): void {
  const original = NodeModule._resolveFilename
  NodeModule._resolveFilename = function resolveFilename(request, parent, ...rest) {
    const from = (parent as { filename?: unknown } | null | undefined)?.filename
    if (
      typeof from === "string" &&
      path.isAbsolute(from) &&
      !EMBEDDED.test(from) &&
      isBareSpecifier(request)
    ) {
      const found = resolvePackage(request, from, "require")
      if (found) return found
    }
    return original.call(this, request, parent, ...rest)
  }
}
