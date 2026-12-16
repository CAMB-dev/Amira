/**
 * A small JavaScript/TypeScript tokenizer: enough to tell code from comments, strings, template
 * literals (with `${}` nesting) and regular expression literals. import-rewrite.ts uses it where
 * Bun's parser reports nothing: import.meta.resolve() calls and CommonJS markers
 * (module.exports, exports.x). Which literals are imports is otherwise left to the parser.
 * JSX is not tokenized; JSX files are transpiled first.
 */

export type TokenType = "name" | "punct" | "string" | "template" | "regex" | "number" | "private"

export interface Token {
  type: TokenType
  start: number
  end: number
  /** The source text of the token. */
  text: string
  /** Template pieces: whether this piece opens or continues a `${}` substitution. */
  substitution?: boolean
}

/** Keywords after which a `/` starts a regular expression rather than a division. */
const REGEX_AFTER_KEYWORD = new Set([
  "await",
  "case",
  "delete",
  "do",
  "else",
  "in",
  "instanceof",
  "new",
  "of",
  "return",
  "throw",
  "typeof",
  "void",
  "yield",
])

const NAME = /[$_\p{ID_Start}](?:[$\p{ID_Continue}]|\u200c|\u200d)*/uy
const NUMBER = /(?:0[xXbBoO][\da-fA-F_]+|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d+)?)n?/y

export function tokenize(source: string): Token[] {
  const tokens: Token[] = []
  // Brace depths at which an open template substitution `${` resumes its template.
  const templates: number[] = []
  let depth = 0
  let i = 0
  const n = source.length
  const push = (type: TokenType, start: number, end: number, substitution?: boolean) => {
    const token: Token = { type, start, end, text: source.slice(start, end) }
    if (substitution !== undefined) token.substitution = substitution
    tokens.push(token)
  }
  /** Scans a template piece from just after "`" or "}"; returns the end index. */
  const template = (start: number, from: number): number => {
    let j = from
    while (j < n) {
      const c = source[j]
      if (c === "\\") {
        j += 2
        continue
      }
      if (c === "`") {
        push("template", start, j + 1, source[start] !== "`")
        return j + 1
      }
      if (c === "$" && source[j + 1] === "{") {
        push("template", start, j + 2, true)
        templates.push(depth)
        depth++
        return j + 2
      }
      j++
    }
    push("template", start, n, true)
    return n
  }

  while (i < n) {
    const c = source[i] as string
    if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f" || c === "\v" || c === "\uFEFF") {
      i++
      continue
    }
    if (c === "/" && source[i + 1] === "/") {
      const nl = source.slice(i).search(/[\n\r\u2028\u2029]/)
      i = nl < 0 ? n : i + nl
      continue
    }
    if (c === "/" && source[i + 1] === "*") {
      const close = source.indexOf("*/", i + 2)
      i = close < 0 ? n : close + 2
      continue
    }
    if (c === "'" || c === '"') {
      let j = i + 1
      while (j < n && source[j] !== c && source[j] !== "\n") j += source[j] === "\\" ? 2 : 1
      push("string", i, Math.min(j + 1, n))
      i = j + 1
      continue
    }
    if (c === "`") {
      i = template(i, i + 1)
      continue
    }
    if (c === "}" && templates.length > 0 && templates[templates.length - 1] === depth - 1) {
      templates.pop()
      depth--
      i = template(i, i + 1)
      continue
    }
    if (c === "/" && regexAllowed(tokens[tokens.length - 1])) {
      const end = regexEnd(source, i)
      if (end > 0) {
        push("regex", i, end)
        i = end
        continue
      }
    }
    NAME.lastIndex = i
    const name = NAME.exec(source)
    if (name) {
      push("name", i, i + name[0].length)
      i += name[0].length
      continue
    }
    if (c === "#" && i + 1 < n) {
      NAME.lastIndex = i + 1
      const priv = NAME.exec(source)
      if (priv) {
        push("private", i, i + 1 + priv[0].length)
        i += 1 + priv[0].length
        continue
      }
    }
    NUMBER.lastIndex = i
    const num = /[\d.]/.test(c) ? NUMBER.exec(source) : null
    if (num && num[0] !== ".") {
      push("number", i, i + num[0].length)
      i += num[0].length
      continue
    }
    if (c === "{") depth++
    else if (c === "}") depth = Math.max(0, depth - 1)
    push("punct", i, i + 1)
    i++
  }
  return tokens
}

function regexAllowed(prev: Token | undefined): boolean {
  if (!prev) return true
  switch (prev.type) {
    case "number":
    case "string":
    case "regex":
    case "private":
      return false
    case "template":
      // After a piece that opens `${`, an expression starts.
      return prev.text.endsWith("${")
    case "name":
      return REGEX_AFTER_KEYWORD.has(prev.text)
    default:
      return prev.text !== ")" && prev.text !== "]" && prev.text !== "}"
  }
}

/** The index after a regular expression literal starting at `start`, or 0 if there is none. */
function regexEnd(source: string, start: number): number {
  let inClass = false
  let j = start + 1
  while (j < source.length) {
    const c = source[j]
    if (c === "\n" || c === "\r") return 0
    if (c === "\\") {
      j += 2
      continue
    }
    if (c === "[") inClass = true
    else if (c === "]") inClass = false
    else if (c === "/" && !inClass) {
      j++
      while (j < source.length && /[a-z]/i.test(source[j] as string)) j++
      return j
    }
    j++
  }
  return 0
}

export type SiteKind = "static" | "dynamic" | "require" | "meta-resolve"

/** A module specifier literal at an import position. */
export interface ImportSite {
  kind: SiteKind
  specifier: string
  /** The literal token, quotes included. */
  start: number
  end: number
  /** "'", '"' or "`" (a template without substitutions). */
  quote: string
}

/**
 * Specifier literals in `import … from "x"`, `export … from "x"`, `import "x"`, `import("x")`,
 * `` import(`x`) ``, `require("x")` and `import.meta.resolve("x")`. Literals with escapes are
 * left out (their text is not the specifier).
 */
export function importSites(tokens: Token[]): ImportSite[] {
  const sites: ImportSite[] = []
  const at = (k: number) => tokens[k]
  const is = (k: number, type: TokenType, text?: string) => {
    const t = at(k)
    return !!t && t.type === type && (text === undefined || t.text === text)
  }
  const afterDot = (k: number) => is(k - 1, "punct", ".") && !is(k - 2, "punct", ".")
  const literal = (k: number, kind: SiteKind, templates: boolean) => {
    const t = at(k)
    if (!t) return
    const isString = t.type === "string"
    const isPlainTemplate = templates && t.type === "template" && !t.substitution && t.text.startsWith("`")
    if (!isString && !isPlainTemplate) return
    if (t.text.length < 2 || t.text[t.text.length - 1] !== t.text[0]) return
    const specifier = t.text.slice(1, -1)
    if (specifier.includes("\\") || (isPlainTemplate && specifier.includes("${"))) return
    sites.push({ kind, specifier, start: t.start, end: t.end, quote: t.text[0] as string })
  }
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k] as Token
    if (t.type !== "name" || afterDot(k)) continue
    if (t.text === "import") {
      if (is(k + 1, "string")) literal(k + 1, "static", false)
      else if (is(k + 1, "punct", "(")) literal(k + 2, "dynamic", true)
      else if (
        is(k + 1, "punct", ".") &&
        is(k + 2, "name", "meta") &&
        is(k + 3, "punct", ".") &&
        is(k + 4, "name", "resolve") &&
        is(k + 5, "punct", "(")
      ) {
        literal(k + 6, "meta-resolve", true)
      }
    } else if (t.text === "from" && is(k + 1, "string")) {
      const prev = at(k - 1)
      if (prev && (prev.type === "name" || prev.text === "}" || prev.text === "*"))
        literal(k + 1, "static", false)
    } else if (t.text === "require" && is(k + 1, "punct", "(") && is(k + 3, "punct", ")")) {
      literal(k + 2, "require", true)
    }
  }
  return sites
}

/** Whether code (not comments or strings) uses require(), module.exports or exports.x. */
export function usesCommonJs(tokens: Token[]): boolean {
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k] as Token
    if (t.type !== "name") continue
    const prev = tokens[k - 1]
    if (prev?.type === "punct" && prev.text === ".") continue
    const next = tokens[k + 1]
    if (t.text === "require" && next?.text === "(") return true
    if (t.text === "module" && next?.text === "." && tokens[k + 2]?.text === "exports") return true
    if (t.text === "exports" && (next?.text === "." || next?.text === "[")) return true
  }
  return false
}

/**
 * Drops a byte order mark and turns a leading `#!` line into a `//` comment (same length and
 * lines), which Bun's transpiler API and Module._compile reject but its loader accepts.
 */
export function neutraliseShebang(source: string): string {
  const text = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source
  return text.startsWith("#!") ? `//${text.slice(2)}` : text
}

/** Parses JSON with comments and trailing commas (tsconfig.json), or undefined. */
export function parseJsonc(source: string): unknown {
  const tokens = tokenize(neutraliseShebang(source))
  const kept = tokens.filter((t, k) => {
    if (t.text !== ",") return true
    const next = tokens[k + 1]
    return !(next && (next.text === "}" || next.text === "]"))
  })
  try {
    return JSON.parse(kept.map((t) => t.text).join(""))
  } catch {
    return undefined
  }
}
