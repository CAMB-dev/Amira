import { readFileSync } from "node:fs"
import Module from "node:module"
import path from "node:path"
import { classifyJs, loaderFor, prepareModule, rewriteImports, type ScannedImport } from "./import-rewrite.ts"
import { neutraliseShebang } from "./js-tokens.ts"
import { isBareSpecifier, resolvePackage } from "./package-resolve.ts"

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
 *    finds at an import position rewritten to its absolute file path (import-rewrite.ts; JSX
 *    is transpiled first so its runtime import can be rewritten too);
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

export type OnDiskLoad =
  | { contents: string; loader: ReturnType<typeof loaderFor> }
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
  const source = neutraliseShebang(readFileSync(file, "utf8"))
  const ext = path.extname(file).toLowerCase()
  if (ext === ".cjs") return { exports: commonJsNamespace(loadCommonJs(file, source)), loader: "object" }
  if (ext !== ".js") return prepareModule(source, file)
  const { commonJs, imports } = classifyJs(file, source)
  if (commonJs) return { exports: commonJsNamespace(loadCommonJs(file, source, imports)), loader: "object" }
  return prepareModule(source, file, imports)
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
function loadCommonJs(file: string, source: string, imports?: ScannedImport[]): unknown {
  let mod = NodeModule._cache[file]
  if (!mod) {
    mod = new NodeModule(file, null)
    NodeModule._cache[file] = mod
  }
  if (!mod.loaded) {
    mod.filename = file
    mod.paths = NodeModule._nodeModulePaths(path.dirname(file))
    try {
      mod._compile(rewriteImports(source, file, loaderFor(file), imports), file)
    } catch (err) {
      delete NodeModule._cache[file]
      throw err
    }
    mod.loaded = true
  }
  return mod.exports
}

/**
 * An ES namespace for CommonJS exports, as Bun builds it: every own property (non-enumerable
 * ones too) plus `default`. The "module.exports" key is what Bun's require() returns for the
 * module, so a require() that reached onLoad still gets the exports value itself (a function,
 * a string …), not this object.
 */
export function commonJsNamespace(exports: unknown): Record<string, unknown> {
  if (exports === null || (typeof exports !== "object" && typeof exports !== "function")) {
    return { default: exports, "module.exports": exports }
  }
  const source = exports as Record<string, unknown>
  const namespace: Record<string, unknown> = {}
  for (const key of Object.getOwnPropertyNames(source)) {
    try {
      namespace[key] = source[key]
    } catch {
      // A throwing getter (or a strict function's caller): left out.
    }
  }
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
