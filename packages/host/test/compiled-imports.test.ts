import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  commonJsNamespace,
  isCompiledExecutable,
  loadOnDisk,
  ON_DISK_MODULE_FILTER,
} from "../src/compiled-imports.ts"
import { isCommonJs, rewriteImports } from "../src/import-rewrite.ts"
import { forgetModulesUnder } from "../src/module-cache.ts"
import { writePackageFixture } from "./package-fixture.ts"

let root = ""
let pkg = ""
let src = ""
const nm = (...parts: string[]) => realpathSync.native(path.join(pkg, "node_modules", ...parts))
const lit = (file: string) => JSON.stringify(file)

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "amira-compiled-imports-"))
  ;({ pkg, src } = writePackageFixture(root))
})

afterAll(() => {
  forgetModulesUnder(root)
  rmSync(root, { recursive: true, force: true })
})

test("isCompiledExecutable recognises the executable's virtual root only", () => {
  expect(isCompiledExecutable("file:///B:/%7EBUN/root/amira.exe")).toBe(true)
  expect(isCompiledExecutable("file:///$bunfs/root/amira")).toBe(true)
  expect(isCompiledExecutable("file:///D:/dev/Amira/packages/host/src/compiled-imports.ts")).toBe(false)
  expect(isCompiledExecutable()).toBe(false)
})

test("the onLoad filter takes module files on disk, never the executable's own", () => {
  for (const f of ["C:\\x\\a.ts", "/x/a.mjs", "/x/a.js", "/x/a.cjs", "/x/a.tsx", "/x/a.jsx", "/x/a.mts"]) {
    expect(ON_DISK_MODULE_FILTER.test(f)).toBe(true)
  }
  for (const f of [
    "B:\\~BUN\\root\\a.js",
    "B:/~BUN/root/a.ts",
    "/$bunfs/root/a.js",
    "/x/a.json",
    "/x/a.cts",
  ]) {
    expect(ON_DISK_MODULE_FILTER.test(f)).toBe(false)
  }
})

describe("rewriteImports", () => {
  test("rewrites bare imports, re-exports, dynamic imports and requires that resolve", () => {
    const file = path.join(src, "probe.ts")
    const source = [
      'import { encode } from "esm-only"',
      "import type { T } from 'esm-only/sub'",
      'export * from "@scope/cjs"',
      'import "dual"',
      'const lazy = () => import("esm-only/sub")',
      'const cjs = require("esm-only")',
      'import fs from "node:fs"',
      'import path from "path"',
      'import api from "@amira/api"',
      'import rel from "./internal.ts"',
      'import missing from "not-installed"',
      'const label = "esm-only"',
      "export const x = [encode, lazy, cjs, fs, path, api, rel, missing, label]",
    ].join("\n")
    const out = rewriteImports(source, file).split("\n")
    expect(out[0]).toBe(`import { encode } from ${lit(nm("esm-only", "dist", "index.mjs"))}`)
    expect(out[2]).toBe(`export * from ${lit(nm("@scope", "cjs", "lib", "index.js"))}`)
    expect(out[3]).toBe(`import ${lit(nm("dual", "cjs.js"))}`)
    expect(out[4]).toBe(`const lazy = () => import(${lit(nm("esm-only", "dist", "sub.mjs"))})`)
    // The same name resolves by the require conditions in a require call.
    expect(out[5]).toBe(`const cjs = require(${lit(nm("esm-only", "dist", "index.cjs"))})`)
    // Builtins, the host's own packages, relative paths, unknown packages and plain strings stay.
    expect(out.slice(6)).toEqual(source.split("\n").slice(6))
  })

  test("leaves a source with nothing to resolve untouched", () => {
    const source = 'import fs from "node:fs"\nexport const a = fs\n'
    expect(rewriteImports(source, path.join(src, "x.ts"))).toBe(source)
  })
})

describe("isCommonJs", () => {
  const write = (rel: string, text: string) => {
    const file = path.join(root, rel)
    writeFileSync(file, text)
    return file
  }

  test("ESM syntax or type module means ESM; require/module/exports mean CommonJS", () => {
    expect(isCommonJs(write("a.js", "module.exports = 1\n"), "module.exports = 1\n")).toBe(true)
    expect(isCommonJs(write("b.js", 'const x = require("y")\n'), 'const x = require("y")\n')).toBe(true)
    expect(isCommonJs(write("c.js", "export const a = 1\n"), "export const a = 1\n")).toBe(false)
    expect(isCommonJs(write("d.js", 'import "x"\n'), 'import "x"\n')).toBe(false)
    expect(isCommonJs(write("e.js", "console.log(1)\n"), "console.log(1)\n")).toBe(false)
    // Inside the fixture package ("type": "module"), even require() code is ESM, as Bun treats it.
    const inModule = path.join(src, "f.js")
    expect(isCommonJs(inModule, "module.exports = 1\n")).toBe(false)
  })
})

describe("commonJsNamespace", () => {
  test("named keys, default and the value require() returns", () => {
    const exports = { a: 1, b: () => 2 }
    expect(commonJsNamespace(exports)).toEqual({ ...exports, default: exports, "module.exports": exports })
  })

  test("__esModule takes default from exports.default", () => {
    const exports = { __esModule: true, default: "d", named: "n" }
    const ns = commonJsNamespace(exports)
    expect(ns.default).toBe("d")
    expect(ns.named).toBe("n")
    expect(ns["module.exports"]).toBe(exports)
  })

  test("functions, non-enumerable properties and primitives, as source-mode Bun lists them", () => {
    const fn = Object.assign(() => 1, { extra: 2 })
    expect(commonJsNamespace(fn)).toEqual({
      length: 0,
      name: "",
      extra: 2,
      default: fn,
      "module.exports": fn,
    })
    const hidden = Object.defineProperty({ v: 1 }, "hidden", { value: "h", enumerable: false })
    expect(commonJsNamespace(hidden).hidden).toBe("h")
    expect(commonJsNamespace("s")).toEqual({ default: "s", "module.exports": "s" })
  })
})

describe("loadOnDisk", () => {
  test("ES modules come back as rewritten source with their loader", () => {
    const result = loadOnDisk(path.join(src, "main.ts"))
    expect(result.loader).toBe("ts")
    if (!("contents" in result)) throw new Error("expected source")
    expect(result.contents).toContain(lit(nm("esm-only", "dist", "index.mjs")))
    expect(result.contents).toContain('from "node:fs"')
  })

  test("CommonJS comes back as its evaluated exports, its own requires resolved", () => {
    const result = loadOnDisk(nm("@scope", "cjs", "lib", "index.js"))
    expect(result.loader).toBe("object")
    if (!("exports" in result)) throw new Error("expected exports")
    expect((result.exports.hello as () => string)()).toBe("scoped+nested-dep")
    // Shared with require(): a second load returns the same exports object.
    const again = loadOnDisk(nm("@scope", "cjs", "lib", "index.js"))
    if (!("exports" in again)) throw new Error("expected exports")
    expect(again.exports["module.exports"]).toBe(result.exports["module.exports"])
  })
})
