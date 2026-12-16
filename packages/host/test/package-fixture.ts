import { mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"

/**
 * An extension package with its own node_modules, shaped like the dependencies that failed in
 * the compiled executable: an ESM package exporting only {import, require} (like uqr), a scoped
 * CommonJS package with a transitive dependency (like the Lark SDK and axios), and more.
 */
export function writePackageFixture(root: string): { pkg: string; src: string } {
  const pkg = path.join(root, "ext")
  const nm = path.join(pkg, "node_modules")
  const file = (rel: string, text: string) => {
    const abs = path.join(pkg, rel)
    mkdirSync(path.dirname(abs), { recursive: true })
    writeFileSync(abs, text)
  }
  const json = (rel: string, value: unknown) => file(rel, JSON.stringify(value))

  json("package.json", {
    name: "fixture-ext",
    type: "module",
    imports: { "#internal": "./src/internal.ts", "#dep": "dep-cjs" },
    // Lets the package import itself by name ("fixture-ext/self").
    exports: { "./self": "./src/self.ts" },
  })
  file("src/internal.ts", 'export const internal = "internal-ok"\n')

  // (a) ESM with exports {import, require} only, a subpath and a pattern.
  json("node_modules/esm-only/package.json", {
    name: "esm-only",
    type: "module",
    exports: {
      ".": { import: "./dist/index.mjs", require: "./dist/index.cjs" },
      "./sub": { import: "./dist/sub.mjs" },
      "./features/*": "./dist/features/*.mjs",
      "./package.json": "./package.json",
    },
  })
  file("node_modules/esm-only/dist/index.mjs", 'export const encode = (s) => "esm:" + s\n')
  file("node_modules/esm-only/dist/index.cjs", 'exports.encode = (s) => "cjs:" + s\n')
  file("node_modules/esm-only/dist/sub.mjs", 'export const sub = "sub-ok"\n')
  file("node_modules/esm-only/dist/features/a.mjs", 'export const feature = "feature-a"\n')

  // (b) Scoped CommonJS with a transitive dependency; its nested copy of dep-cjs wins.
  json("node_modules/@scope/cjs/package.json", { name: "@scope/cjs", main: "lib/index.js" })
  file(
    "node_modules/@scope/cjs/lib/index.js",
    'const dep = require("dep-cjs")\nexports.hello = () => "scoped+" + dep.value\nexports.__esModule = false\n',
  )
  json("node_modules/@scope/cjs/node_modules/dep-cjs/package.json", { name: "dep-cjs", main: "main.js" })
  file("node_modules/@scope/cjs/node_modules/dep-cjs/main.js", 'module.exports = { value: "nested-dep" }\n')

  // A top-level dep-cjs whose index.js is a decoy: only `main` is right.
  json("node_modules/dep-cjs/package.json", { name: "dep-cjs", main: "main.js" })
  file("node_modules/dep-cjs/main.js", 'module.exports = { value: "top-dep" }\n')
  file("node_modules/dep-cjs/index.js", 'module.exports = { value: "WRONG-index" }\n')

  // CommonJS whose exports are a function and a string.
  json("node_modules/fn-export/package.json", { name: "fn-export", main: "f.js" })
  file("node_modules/fn-export/f.js", 'module.exports = function fn() { return "fn-ok" }\n')
  json("node_modules/str-export/package.json", { name: "str-export", main: "s" })
  file("node_modules/str-export/s.js", 'module.exports = "str-ok"\n')

  // An ES module dependency importing its own bare dependencies.
  json("node_modules/esm-mid/package.json", {
    name: "esm-mid",
    type: "module",
    exports: { import: "./i.js" },
  })
  file(
    "node_modules/esm-mid/i.js",
    'import { encode } from "esm-only"\nimport dep from "dep-cjs"\nexport const mid = encode("m") + "/" + dep.value\n',
  )

  // Nested condition objects.
  json("node_modules/nested-cond/package.json", {
    name: "nested-cond",
    exports: { ".": { node: { import: "./node.mjs", require: "./node.cjs" }, default: "./default.mjs" } },
  })
  file("node_modules/nested-cond/node.mjs", 'export const which = "node-import"\n')
  file("node_modules/nested-cond/node.cjs", 'exports.which = "node-require"\n')
  file("node_modules/nested-cond/default.mjs", 'export const which = "default"\n')

  // Bun's runtime reads `main`, never `module`.
  json("node_modules/dual/package.json", { name: "dual", module: "esm.mjs", main: "cjs.js" })
  file("node_modules/dual/esm.mjs", 'export const kind = "module-field"\n')
  file("node_modules/dual/cjs.js", 'exports.kind = "main-field"\n')

  // A linked package (as a workspace or `bun link` leaves it).
  const linked = path.join(root, "linked-src")
  mkdirSync(linked, { recursive: true })
  writeFileSync(path.join(linked, "package.json"), JSON.stringify({ name: "linked", main: "l.js" }))
  writeFileSync(path.join(linked, "l.js"), 'exports.linked = "linked-ok"\n')
  symlinkSync(linked, path.join(nm, "linked"), "junction")

  // A fake React whose JSX runtimes sit where only the exports map says.
  json("node_modules/react/package.json", {
    name: "react",
    exports: {
      ".": "./index.js",
      "./jsx-runtime": "./jsx/runtime.mjs",
      "./jsx-dev-runtime": "./jsx/dev.mjs",
    },
  })
  file("node_modules/react/index.js", 'exports.createElement = (t, p) => ({ t, p, via: "classic" })\n')
  file(
    "node_modules/react/jsx/runtime.mjs",
    'export const jsx = (t, p) => ({ t, p, via: "prod" })\nexport const jsxs = jsx\nexport const Fragment = "F"\n',
  )
  file(
    "node_modules/react/jsx/dev.mjs",
    'export const jsxDEV = (t, p) => ({ t, p, via: "dev" })\nexport const Fragment = "F"\n',
  )
  file(
    "src/view.tsx",
    [
      'export const view = <b title="import x from \'esm-only\'">import y from "esm-only"</b>',
      "export const jsx =",
      "  view.p.title === \"import x from 'esm-only'\" && view.p.children === 'import y from \"esm-only\"' && view.via",
      '    ? "jsx-ok"',
      "    : JSON.stringify(view)",
      "",
    ].join("\n"),
  )
  // JSX in a .js file, which Bun's default loader accepts.
  file("src/legacy.js", 'export const legacy = (<i>hi</i>).via ? "legacy-jsx-ok" : "no-jsx"\n')

  // Import-looking text that is not an import: comments, strings, templates, regex literals.
  file(
    "src/adversarial.ts",
    [
      '// import "comment-pkg" and require("esm-only")',
      '/* import { x } from "esm-only" */',
      "import { encode } from 'esm-only'",
      "const inner = \"from 'esm-only'\"",
      "export const texts = [",
      "  \"usage: import { v } from 'esm-only'\",",
      "  'from \"esm-only\"',",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: this is source text for the fixture
      '  `import("esm-only") ${inner} ${`nested ${"require(\'esm-only\')"}`}`,',
      '  /from "esm-only"/.source,',
      '  String.raw`require("esm-only")`,',
      "]",
      "const expected = [",
      '  "usage: imp" + "ort { v } fr" + "om \'esm-only\'",',
      '  "fr" + \'om "esm-only"\',',
      '  "imp" + \'ort("esm-only") \' + "fr" + "om \'esm-only\' nested req" + "uire(\'esm-only\')",',
      '  "fr" + \'om "esm-only"\',',
      '  "req" + \'uire("esm-only")\',',
      "]",
      "const lazy = await import(`esm-only/sub`)",
      'const meta = import.meta.resolve("esm-only")',
      'const ok = JSON.stringify(texts) === JSON.stringify(expected) && lazy.sub === "sub-ok"',
      'export const adversarial = ok && meta.endsWith("index.mjs") && encode("q") === "esm:q"',
      '  ? "adversarial-ok"',
      "  : JSON.stringify({ texts, meta })",
      "",
    ].join("\n"),
  )

  // Shebang lines, in an ES module and in a CommonJS bin with a byte order mark and CRLF.
  file(
    "src/cli.mjs",
    "#!/usr/bin/env bun\nimport { encode } from 'esm-only'\nexport const cli = encode('c')\n",
  )
  json("node_modules/tool/package.json", { name: "tool" })
  file(
    "node_modules/tool/bin.cjs",
    `${String.fromCharCode(0xfeff)}#!/usr/bin/env node\r\nconst dep = require("dep-cjs")\r\nmodule.exports = "bin:" + dep.value\r\n`,
  )
  file("src/self.ts", 'export const self = "self-ok"\n')

  file(
    "src/main.ts",
    [
      'import { encode } from "esm-only"',
      'import { sub } from "esm-only/sub"',
      'import { feature } from "esm-only/features/a"',
      'import { hello } from "@scope/cjs"',
      'import fn from "fn-export"',
      'import { mid } from "esm-mid"',
      'import { which } from "nested-cond"',
      'import { kind } from "dual"',
      'import { linked } from "linked"',
      'import { internal } from "#internal"',
      'import { jsx } from "./view.tsx"',
      'import { legacy } from "./legacy.js"',
      'import { adversarial } from "./adversarial.ts"',
      'import { cli } from "./cli.mjs"',
      'import { self } from "fixture-ext/self"',
      'import fs from "node:fs"',
      'import { createRequire } from "node:module"',
      "const req = createRequire(import.meta.path)",
      'const fromCjs = req("./req.cjs")',
      "export const result = [",
      '  encode("x"), sub, feature, hello(), fn(), mid, which, kind, linked, internal,',
      "  typeof fs.readFileSync, fromCjs.result,",
      '  req("fn-export")(), req("fn-export") === req("fn-export"),',
      '  jsx, legacy, adversarial, cli, self, req("../node_modules/tool/bin.cjs"),',
      '].join(",")',
      "",
    ].join("\n"),
  )
  file(
    "src/req.cjs",
    [
      'const esm = require("esm-only")',
      'module.exports.result = [esm.encode("y"), require("str-export"), require("dual").kind,',
      '  require("nested-cond").which, require("#dep").value, typeof require("path").join].join("|")',
      "",
    ].join("\n"),
  )
  return { pkg, src: path.join(pkg, "src") }
}

/** What src/main.ts's `result` is when every import resolves as Bun resolves it. */
export const FIXTURE_RESULT = [
  "esm:x",
  "sub-ok",
  "feature-a",
  "scoped+nested-dep",
  "fn-ok",
  "esm:m/top-dep",
  "node-import",
  "main-field",
  "linked-ok",
  "internal-ok",
  "function",
  "cjs:y|str-ok|main-field|node-require|top-dep|function",
  "fn-ok",
  "true",
  "jsx-ok",
  "legacy-jsx-ok",
  "adversarial-ok",
  "esm:c",
  "self-ok",
  "bin:top-dep",
].join(",")
