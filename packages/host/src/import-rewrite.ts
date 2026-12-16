import { readFileSync } from "node:fs"
import path from "node:path"
import { importSites, neutraliseShebang, parseJsonc, tokenize, usesCommonJs } from "./js-tokens.ts"
import { isBareSpecifier, packageTypeOf, type ResolveMode, resolvePackage } from "./package-resolve.ts"

/**
 * Source rewriting for compiled-mode loading (see compiled-imports.ts): bare specifiers at real
 * import positions become absolute paths, so Bun's compiled resolver, which ignores package.json,
 * never has to resolve a package.
 */

export type Loader = "js" | "jsx" | "ts" | "tsx"

/** The loader Bun uses for a file: .js accepts JSX as Bun's default loader does. */
export function loaderFor(file: string): Loader {
  const ext = path.extname(file).toLowerCase()
  if (ext === ".ts" || ext === ".mts" || ext === ".cts") return "ts"
  if (ext === ".tsx") return "tsx"
  if (ext === ".jsx" || ext === ".js") return "jsx"
  return "js"
}

/**
 * An ES module's source, ready for onLoad. JSX files are transpiled first (the JSX runtime
 * import only becomes a literal there), then bare specifiers are rewritten.
 */
export function prepareModule(
  source: string,
  file: string,
  /** The parser's imports for `source`, if already known. */
  scanned?: ScannedImport[],
): { contents: string; loader: Loader } {
  let contents = neutraliseShebang(source)
  let loader = loaderFor(file)
  if (hasJsx(contents, file, loader)) {
    const transpiled = transpileJsx(contents, file, loader)
    if (transpiled !== undefined) {
      contents = transpiled
      loader = "js"
      scanned = undefined
    }
  }
  return {
    contents: rewriteImports(contents, file, loader, scanned ?? scanImports(contents, loader)),
    loader,
  }
}

/** .tsx/.jsx always; a .js file only when it does not parse as plain JavaScript. */
function hasJsx(source: string, file: string, loader: Loader): boolean {
  if (loader === "tsx") return true
  if (loader !== "jsx") return false
  if (path.extname(file).toLowerCase() === ".jsx") return true
  try {
    transpiler("js").scanImports(source)
    return false
  } catch {
    return true
  }
}

/**
 * Transpiles JSX the way Bun's runtime would, with the runtime import written out: the nearest
 * tsconfig.json's compilerOptions (jsx, jsxImportSource …), else the automatic runtime, in its
 * development form unless NODE_ENV is production. Undefined when it does not parse.
 */
function transpileJsx(source: string, file: string, loader: Loader): string | undefined {
  const compilerOptions = { ...nearestCompilerOptions(path.dirname(file)) }
  compilerOptions.jsx ??= process.env.NODE_ENV === "production" ? "react-jsx" : "react-jsxdev"
  try {
    return jsxTranspiler(loader, { compilerOptions }).transformSync(source)
  } catch {
    return undefined
  }
}

function nearestCompilerOptions(dir: string): Record<string, unknown> {
  let current = path.resolve(dir)
  for (;;) {
    const config = readTsconfig(path.join(current, "tsconfig.json"))
    if (config !== undefined) {
      const options = (config as { compilerOptions?: unknown } | null)?.compilerOptions
      return options && typeof options === "object" ? (options as Record<string, unknown>) : {}
    }
    const parent = path.dirname(current)
    if (parent === current) return {}
    current = parent
  }
}

function readTsconfig(file: string): unknown {
  let text: string
  try {
    text = readFileSync(file, "utf8")
  } catch {
    return undefined
  }
  return parseJsonc(text) ?? null
}

/** An import the parser reported: its specifier and kind ("import-statement", "require-call" …). */
export interface ScannedImport {
  path: string
  kind: string
}

/**
 * Rewrites the bare specifiers of `source`'s imports, re-exports, dynamic imports, require
 * calls and import.meta.resolve calls that resolve to an installed package into absolute paths,
 * keeping each literal's quote. `scanned` is the parser's import list for `source`, if known.
 *
 * Which literals are imports is decided by Bun's own parser, never by pattern matching: every
 * quoted occurrence of an imported bare specifier is swapped for a unique marker of the same
 * quotes, which leaves the source's lexical structure as it was, and only the markers the
 * parser then reports as imports are rewritten (so text in comments, strings, templates or
 * regular expressions never is). The parser must report the same imports for the marked source
 * as for the original, and for the result exactly the expected ones; otherwise the source is
 * returned unchanged. import.meta.resolve() calls, which the parser does not report, are found
 * with the tokenizer (js-tokens.ts).
 */
export function rewriteImports(
  source: string,
  file: string,
  loader: Loader = loaderFor(file),
  scanned: ScannedImport[] | undefined = scanImports(source, loader),
): string {
  if (!scanned) return source
  const bare = [...new Set(scanned.map((entry) => entry.path))].filter(isBareSpecifier)
  const metaResolve = source.includes("import.meta.resolve")
  if (bare.length === 0 && !metaResolve) return source
  const edits: { site: Site; text: string }[] = []
  for (const { site, mode } of confirmedSites(source, loader, scanned, quotedOccurrences(source, bare)) ??
    []) {
    const target = resolvePackage(site.specifier, file, mode)
    if (target) edits.push({ site, text: quoteAs(target, site.quote) })
  }
  if (metaResolve) {
    for (const site of importSites(tokenize(source))) {
      if (site.kind !== "meta-resolve" || !isBareSpecifier(site.specifier)) continue
      const target = resolvePackage(site.specifier, file, "import")
      if (target) edits.push({ site, text: quoteAs(target, site.quote) })
    }
  }
  if (edits.length === 0) return source
  edits.sort((a, b) => a.site.start - b.site.start)
  const out = splice(source, edits)
  // The safety net: the result's imports are the original ones with the rewritten replaced.
  const expected = new Map<string, number>()
  for (const entry of scanned) expected.set(entry.path, (expected.get(entry.path) ?? 0) + 1)
  for (const { site, text } of edits) {
    if (site.kind === "meta-resolve") continue
    expected.set(site.specifier, (expected.get(site.specifier) ?? 0) - 1)
    const target = unquote(text)
    expected.set(target, (expected.get(target) ?? 0) + 1)
  }
  const actual = scanImports(out, loader)
  if (!actual) return source
  for (const entry of actual) expected.set(entry.path, (expected.get(entry.path) ?? 0) - 1)
  return [...expected.values()].every((count) => count === 0) ? out : source
}

const REQUIRE_BEFORE = /\brequire\s*\(\s*$/

/**
 * Which quoted occurrences are import specifiers, and whether each is required or imported.
 * When the occurrences of every specifier (split into require() and other positions by the
 * text before them) number exactly what the parser reported, all of them are imports; else
 * a marker pass asks the parser. Undefined when the marked source does not scan the same.
 */
function confirmedSites(
  source: string,
  loader: Loader,
  scanned: ScannedImport[],
  candidates: Site[],
): { site: Site; mode: ResolveMode }[] | undefined {
  if (candidates.length === 0) return []
  const isRequire = (kind: string) => kind === "require-call" || kind === "require-resolve"
  const key = (specifier: string, mode: ResolveMode) => `${mode}\0${specifier}`
  const reported = new Map<string, number>()
  for (const entry of scanned) {
    const k = key(entry.path, isRequire(entry.kind) ? "require" : "import")
    reported.set(k, (reported.get(k) ?? 0) + 1)
  }
  const guessed = candidates.map((site) => ({
    site,
    mode: (REQUIRE_BEFORE.test(source.slice(Math.max(0, site.start - 40), site.start))
      ? "require"
      : "import") as ResolveMode,
  }))
  const counts = new Map<string, number>()
  for (const { site, mode } of guessed)
    counts.set(key(site.specifier, mode), (counts.get(key(site.specifier, mode)) ?? 0) + 1)
  const bareReported = [...reported].filter(([k]) => isBareSpecifier(k.slice(k.indexOf("\0") + 1)))
  if (counts.size === bareReported.length && bareReported.every(([k, n]) => counts.get(k) === n))
    return guessed

  const marker = (k: number) => `amira-import-site-${k}-${MARKER_SALT}`
  const marked = scanImports(
    splice(
      source,
      candidates.map((site, k) => ({ site, text: site.quote + marker(k) + site.quote })),
    ),
    loader,
  )
  if (!marked) return undefined
  const byMarker = new Map(candidates.map((site, k) => [marker(k), site]))
  // Marking must not have changed what the parser sees, only the marked literals' text.
  const unmarked = marked.map((entry) => byMarker.get(entry.path)?.specifier ?? entry.path)
  if (
    !sameList(
      unmarked,
      scanned.map((entry) => entry.path),
    )
  )
    return undefined
  const sites: { site: Site; mode: ResolveMode }[] = []
  for (const entry of marked) {
    const site = byMarker.get(entry.path)
    if (site) sites.push({ site, mode: isRequire(entry.kind) ? "require" : "import" })
  }
  return sites
}

interface Site {
  start: number
  end: number
  specifier: string
  quote: string
  kind?: string
}

/** Every `"x"`, `'x'` and `` `x` `` occurrence of the given specifiers, in source order. */
function quotedOccurrences(source: string, specifiers: string[]): Site[] {
  const found: Site[] = []
  for (const specifier of specifiers) {
    for (const quote of ['"', "'", "`"]) {
      const needle = quote + specifier + quote
      for (let at = source.indexOf(needle); at >= 0; at = source.indexOf(needle, at + 1)) {
        found.push({ start: at, end: at + needle.length, specifier, quote })
      }
    }
  }
  found.sort((a, b) => a.start - b.start)
  // Overlapping occurrences (`"a"b"`) cannot both be literals; keep the first.
  return found.filter((site, k) => k === 0 || site.start >= (found[k - 1] as Site).end)
}

function scanImports(source: string, loader: Loader): ScannedImport[] | undefined {
  try {
    return transpiler(loader).scanImports(source)
  } catch {
    return undefined
  }
}

/** A per-process salt, so a marker cannot collide with a specifier in the source. */
const MARKER_SALT = Math.random().toString(36).slice(2)

function splice(source: string, edits: { site: Site; text: string }[]): string {
  let out = ""
  let at = 0
  for (const { site, text } of edits) {
    out += source.slice(at, site.start) + text
    at = site.end
  }
  return out + source.slice(at)
}

function quoteAs(text: string, quote: string): string {
  if (quote === "`") return `\`${text.replace(/[\\`$]/g, "\\$&")}\``
  return quote + text.replaceAll("\\", "\\\\").replaceAll(quote, `\\${quote}`) + quote
}

/** The path inside a literal quoteAs() made. */
function unquote(literal: string): string {
  return literal.slice(1, -1).replace(/\\(.)/g, "$1")
}

function sameList(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false
  const x = [...a].sort()
  const y = [...b].sort()
  return x.every((item, k) => item === y[k])
}

/**
 * How Bun loads a .js file: ES module syntax or `"type": "module"` makes it ESM; otherwise it
 * is CommonJS when its code uses require() (as the parser reports), module.exports or exports
 * (checked with the tokenizer, so comments and strings do not count). Also returns the parser's
 * imports, for rewriteImports.
 */
export function classifyJs(file: string, source: string): { commonJs: boolean; imports?: ScannedImport[] } {
  const type = packageTypeOf(file)
  const text = neutraliseShebang(source)
  const imports = scanImports(text, "jsx")
  // Unparseable: let Bun's ESM path report the syntax error.
  if (!imports) return { commonJs: false }
  if (type === "module" || imports.some((entry) => entry.kind === "import-statement")) {
    return { commonJs: false, imports }
  }
  if (/\bexport\b/.test(text)) {
    try {
      if (transpiler("jsx").scan(text).exports.length > 0) return { commonJs: false, imports }
    } catch {
      return { commonJs: false }
    }
  }
  if (type === "commonjs" || imports.some((entry) => entry.kind === "require-call")) {
    return { commonJs: true, imports }
  }
  const cheap = /\b(?:module\s*\.\s*exports|exports\s*[.[])/.test(text)
  return { commonJs: cheap && usesCommonJs(tokenize(text)), imports }
}

/** Whether a .js file is CommonJS (see classifyJs). */
export function isCommonJs(file: string, source: string): boolean {
  return classifyJs(file, source).commonJs
}

const transpilers = new Map<string, Bun.Transpiler>()

function transpiler(loader: Loader): Bun.Transpiler {
  return cachedTranspiler(loader, () => new Bun.Transpiler({ loader }))
}

function jsxTranspiler(
  loader: Loader,
  tsconfig: { compilerOptions: Record<string, unknown> },
): Bun.Transpiler {
  // autoImportJSX writes the JSX runtime import into the output (not in Bun's types).
  const options = { loader, autoImportJSX: true, tsconfig } as Bun.TranspilerOptions
  return cachedTranspiler(`${loader}\0${JSON.stringify(tsconfig)}`, () => new Bun.Transpiler(options))
}

function cachedTranspiler(key: string, create: () => Bun.Transpiler): Bun.Transpiler {
  let found = transpilers.get(key)
  if (!found) {
    found = create()
    transpilers.set(key, found)
  }
  return found
}
