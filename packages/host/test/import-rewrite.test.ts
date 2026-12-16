// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the strings are JavaScript source under test
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { loadOnDisk } from "../src/compiled-imports.ts"
import { isCommonJs, loaderFor, prepareModule, rewriteImports } from "../src/import-rewrite.ts"
import { importSites, neutraliseShebang, parseJsonc, tokenize, usesCommonJs } from "../src/js-tokens.ts"
import { forgetModulesUnder } from "../src/module-cache.ts"
import { writePackageFixture } from "./package-fixture.ts"

let root = ""
let pkg = ""
let src = ""
const nm = (...parts: string[]) => realpathSync.native(path.join(pkg, "node_modules", ...parts))
const esmOnly = () => nm("esm-only", "dist", "index.mjs")
/** A path as it appears inside a literal quoted with `quote`. */
const inQuotes = (file: string, quote: string) =>
  quote + file.replaceAll("\\", "\\\\").replaceAll(quote, `\\${quote}`) + quote

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "amira-import-rewrite-"))
  ;({ pkg, src } = writePackageFixture(root))
})

afterAll(() => {
  forgetModulesUnder(root)
  rmSync(root, { recursive: true, force: true })
})

describe("tokenize", () => {
  const kinds = (source: string) => tokenize(source).map((t) => `${t.type}:${t.text}`)

  test("skips comments and keeps strings, templates and regular expressions whole", () => {
    expect(kinds('a // b "c"\n/* d */ "e\\"f" \'g\'')).toEqual(["name:a", 'string:"e\\"f"', "string:'g'"])
    expect(kinds("x = /a[/]b\\/c/gi.test(y)")).toContain("regex:/a[/]b\\/c/gi")
    expect(kinds("x = a / b / c")).toEqual([
      "name:x",
      "punct:=",
      "name:a",
      "punct:/",
      "name:b",
      "punct:/",
      "name:c",
    ])
    expect(kinds("return /re/")).toEqual(["name:return", "regex:/re/"])
  })

  test("nested template substitutions resume the outer template", () => {
    const source = "t = `a ${b + `c ${d}`} e` + f"
    expect(kinds(source)).toEqual([
      "name:t",
      "punct:=",
      "template:`a ${",
      "name:b",
      "punct:+",
      "template:`c ${",
      "name:d",
      "template:}`",
      "template:} e`",
      "punct:+",
      "name:f",
    ])
  })

  test("braces inside a substitution do not end it", () => {
    expect(kinds("`${ {a: 1}.a }x`").at(-1)).toBe("template:}x`")
  })
})

describe("importSites", () => {
  const specs = (source: string) => importSites(tokenize(source)).map((s) => `${s.kind}:${s.specifier}`)

  test("finds specifiers at import positions only", () => {
    const source = [
      'import a from "a"',
      "import { b } from 'b'",
      'import "c"',
      'export * from "d"',
      'export { e } from "e"',
      'const f = await import("f")',
      "const g = import(`g`)",
      'const h = require("h")',
      'const i = import.meta.resolve("i")',
      'obj.require("no1"); obj.import("no2")',
      "const s = \"import x from 'no3'\"",
      "// require('no4')",
      "const t = `${\"from 'no5'\"}`",
      'const r = /from "no6"/',
      "const u = import(`no7${x}`)",
      'const v = require("no\\u0038")',
    ].join("\n")
    expect(specs(source)).toEqual([
      "static:a",
      "static:b",
      "static:c",
      "static:d",
      "static:e",
      "dynamic:f",
      "dynamic:g",
      "require:h",
      "meta-resolve:i",
    ])
  })
})

describe("rewriteImports", () => {
  const file = () => path.join(src, "probe.ts")

  test("keeps each literal's quote and escapes the path for it", () => {
    const out = rewriteImports(
      "import a from 'esm-only'\nimport b from \"esm-only\"\nexport { a, b }\n",
      file(),
    )
    expect(out).toBe(
      `import a from ${inQuotes(esmOnly(), "'")}\nimport b from ${inQuotes(esmOnly(), '"')}\nexport { a, b }\n`,
    )
  })

  test("a template without substitutions and import.meta.resolve", () => {
    const out = rewriteImports(
      "const a = import(`esm-only`)\nconst b = import.meta.resolve('esm-only')\n",
      file(),
    )
    expect(out).toContain(`import(\`${esmOnly().replace(/[\\`$]/g, "\\$&")}\`)`)
    expect(out).toContain(`import.meta.resolve(${inQuotes(esmOnly(), "'")})`)
  })

  test("leaves import-looking text in strings, templates, regular expressions and comments", () => {
    const source = [
      "import { encode } from 'esm-only'",
      "const help = \"usage: import { v } from 'esm-only'\"",
      "const single = 'from \"esm-only\"'",
      'const tpl = `import("esm-only") ${`require("esm-only")`}`',
      'const re = /from "esm-only"/',
      '// import x from "esm-only"',
      '/* require("esm-only") */',
      "export const all = [encode, help, single, tpl, re]",
    ].join("\n")
    const out = rewriteImports(source, file()).split("\n")
    expect(out[0]).toBe(`import { encode } from ${inQuotes(esmOnly(), "'")}`)
    expect(out.slice(1)).toEqual(source.split("\n").slice(1))
  })

  test("a regular expression the tokenizer mistakes for code is still left alone", () => {
    // After `)` the tokenizer reads `/` as division, so `from "esm-only"` looks like an import
    // site; the parser does not report it, so only the real import is rewritten.
    const source = 'import { encode } from "esm-only"\nif (encode) /from "esm-only"/.test("x")\n'
    const out = rewriteImports(source, file()).split("\n")
    expect(out[0]).toBe(`import { encode } from ${inQuotes(esmOnly(), '"')}`)
    expect(out[1]).toBe('if (encode) /from "esm-only"/.test("x")')
  })

  test("the safety net: a rewrite the parser does not confirm is dropped", () => {
    // The real import is spelled with an escape, so the only plain "esm-only" is a string; the
    // counts match, the string is rewritten, and the final scan catches it.
    const source = 'import a from "esm\\x2donly"\nexport const s = "esm-only"\nexport { a }\n'
    expect(rewriteImports(source, file())).toBe(source)
  })

  test("leaves sources with nothing to resolve, or that do not parse, untouched", () => {
    for (const source of [
      'import fs from "node:fs"\nexport { fs }\n',
      'import x from "not-installed"\nexport { x }\n',
      'import x from "esm-only"\nexport const = \n',
    ]) {
      expect(rewriteImports(source, file())).toBe(source)
    }
  })
})

describe("prepareModule", () => {
  test("transpiles JSX so the runtime import resolves, leaving JSX text alone", () => {
    const view = path.join(src, "view.tsx")
    const out = prepareModule(readFileSync(view, "utf8"), view)
    expect(out.loader).toBe("js")
    expect(out.contents).toContain(inQuotes(nm("react", "jsx", "dev.mjs"), '"'))
    expect(out.contents).toContain(`"import x from 'esm-only'"`)
    // Neither the attribute nor the JSX text was taken for an import.
    expect(out.contents).not.toContain("dist")
  })

  test(".js files use the JSX-capable loader, and JSX in them is transpiled", () => {
    expect(loaderFor("/x/a.js")).toBe("jsx")
    expect(loaderFor("/x/a.mjs")).toBe("js")
    expect(loaderFor("/x/a.cjs")).toBe("js")
    const legacy = path.join(src, "legacy.js")
    const out = prepareModule(readFileSync(legacy, "utf8"), legacy)
    expect(out.loader).toBe("js")
    expect(out.contents).toContain(inQuotes(nm("react", "jsx", "dev.mjs"), '"'))
    // A plain .js file without JSX stays as written, with the jsx loader.
    const plain = prepareModule("export const a = b < c > d\n", path.join(src, "plain.js"))
    expect(plain).toEqual({ contents: "export const a = b < c > d\n", loader: "jsx" })
  })

  test("a shebang line becomes a comment of the same length, so the rewrite still applies", () => {
    const cli = path.join(src, "cli.mjs")
    const out = prepareModule(readFileSync(cli, "utf8"), cli)
    expect(out.contents.startsWith("///usr/bin/env bun\n")).toBe(true)
    expect(out.contents).toContain(inQuotes(esmOnly(), "'"))
  })
})

test("a CommonJS bin with a byte order mark, shebang and CRLF loads, its requires resolved", () => {
  const result = loadOnDisk(nm("tool", "bin.cjs"))
  if (!("exports" in result)) throw new Error("expected exports")
  expect(result.exports["module.exports"]).toBe("bin:top-dep")
})

test("neutraliseShebang keeps line numbers and drops a byte order mark", () => {
  expect(neutraliseShebang("#!/x\r\ncode")).toBe("///x\r\ncode")
  expect(neutraliseShebang(`${String.fromCharCode(0xfeff)}#!/x\ncode`)).toBe("///x\ncode")
  expect(neutraliseShebang("code # not a shebang")).toBe("code # not a shebang")
})

test("isCommonJs ignores require and exports in comments and strings", () => {
  const plain = path.join(root, "plain.js")
  expect(isCommonJs(plain, '// require("x")\nconsole.log("module.exports")\n')).toBe(false)
  expect(isCommonJs(plain, "#!/usr/bin/env node\nmodule.exports = 1\n")).toBe(true)
  expect(usesCommonJs(tokenize("a.require(x); b.exports.c = 1"))).toBe(false)
  expect(usesCommonJs(tokenize("exports['a'] = 1"))).toBe(true)
})

test("parseJsonc reads tsconfig-style JSON", () => {
  const text = '{\n  // comment\n  "compilerOptions": { "jsx": "react-jsx", /* x */ "n": -1, },\n}'
  expect(parseJsonc(text)).toEqual({ compilerOptions: { jsx: "react-jsx", n: -1 } })
  expect(parseJsonc("{ nope")).toBeUndefined()
})
