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
      'import fs from "node:fs"',
      'import { createRequire } from "node:module"',
      "const req = createRequire(import.meta.path)",
      'const fromCjs = req("./req.cjs")',
      "export const result = [",
      '  encode("x"), sub, feature, hello(), fn(), mid, which, kind, linked, internal,',
      "  typeof fs.readFileSync, fromCjs.result,",
      '  req("fn-export")(), req("fn-export") === req("fn-export"),',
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
].join(",")
