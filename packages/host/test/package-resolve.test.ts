import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  clearResolveCache,
  isBareSpecifier,
  resolveExports,
  resolvePackage,
  splitSpecifier,
} from "../src/package-resolve.ts"
import { writePackageFixture } from "./package-fixture.ts"

let root = ""
let src = ""
let nm = ""
const from = () => path.join(src, "main.ts")
const at = (...parts: string[]) => realpathSync.native(path.join(nm, ...parts))

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "amira-package-resolve-"))
  const fixture = writePackageFixture(root)
  src = fixture.src
  nm = path.join(fixture.pkg, "node_modules")
})

afterAll(() => rmSync(root, { recursive: true, force: true }))

describe("isBareSpecifier", () => {
  test("names packages and # imports only", () => {
    for (const s of ["uqr", "@larksuiteoapi/node-sdk", "pkg/sub", "#internal"])
      expect(isBareSpecifier(s)).toBe(true)
    for (const s of [
      "node:fs",
      "fs",
      "fs/promises",
      "bun",
      "bun:test",
      "@amira/api",
      "@amira/core/internal",
      "./a.ts",
      "../b",
      "/abs/c.js",
      "C:\\abs\\d.js",
      "C:/abs/e.js",
      "file:///x.js",
      "data:text/javascript,1",
      "",
    ]) {
      expect(isBareSpecifier(s)).toBe(false)
    }
  })
})

test("splitSpecifier separates scoped names and subpaths", () => {
  expect(splitSpecifier("pkg")).toEqual({ name: "pkg", subpath: "." })
  expect(splitSpecifier("pkg/a/b")).toEqual({ name: "pkg", subpath: "./a/b" })
  expect(splitSpecifier("@s/pkg")).toEqual({ name: "@s/pkg", subpath: "." })
  expect(splitSpecifier("@s/pkg/sub")).toEqual({ name: "@s/pkg", subpath: "./sub" })
  expect(splitSpecifier("@s").name).toBe("")
})

describe("resolveExports", () => {
  test("a string stands for the package root", () => {
    expect(resolveExports("./i.js", ".", "import")).toBe("./i.js")
    expect(resolveExports("./i.js", "./sub", "import")).toBeUndefined()
  })

  test("the package's key order decides among matching conditions", () => {
    const exports = { require: "./r.cjs", import: "./i.mjs" }
    expect(resolveExports(exports, ".", "import")).toBe("./i.mjs")
    expect(resolveExports(exports, ".", "require")).toBe("./r.cjs")
    expect(resolveExports({ node: "./n.mjs", bun: "./b.mjs" }, ".", "import")).toBe("./n.mjs")
    expect(resolveExports({ bun: "./b.mjs", node: "./n.mjs" }, ".", "import")).toBe("./b.mjs")
  })

  test("like Bun's runtime, ignores the module condition and has no require fallback for import", () => {
    expect(resolveExports({ module: "./m.mjs", default: "./d.mjs" }, ".", "import")).toBe("./d.mjs")
    expect(resolveExports({ require: "./r.cjs" }, ".", "import")).toBeUndefined()
  })

  test("nested conditions, arrays and subpath maps", () => {
    const exports = {
      ".": { node: { import: "./n.mjs", require: "./n.cjs" }, default: "./d.mjs" },
      "./sub": [{ worker: "./w.js" }, "./sub.js"],
      "./hidden": null,
    }
    expect(resolveExports(exports, ".", "import")).toBe("./n.mjs")
    expect(resolveExports(exports, ".", "require")).toBe("./n.cjs")
    expect(resolveExports(exports, "./sub", "import")).toBe("./sub.js")
    expect(resolveExports(exports, "./hidden", "import")).toBeUndefined()
    expect(resolveExports(exports, "./missing", "import")).toBeUndefined()
  })

  test("patterns: the longest prefix wins", () => {
    const exports = { "./*": "./dist/*.js", "./icons/*": { import: "./icons/*.mjs" } }
    expect(resolveExports(exports, "./a/b", "import")).toBe("./dist/a/b.js")
    expect(resolveExports(exports, "./icons/x", "import")).toBe("./icons/x.mjs")
  })

  test("refuses targets outside the package", () => {
    expect(resolveExports({ ".": "other-pkg" }, ".", "import")).toBeUndefined()
  })
})

describe("resolvePackage", () => {
  test("ESM exports {import, require}: the condition follows the mode", () => {
    expect(resolvePackage("esm-only", from(), "import")).toBe(at("esm-only", "dist", "index.mjs"))
    expect(resolvePackage("esm-only", from(), "require")).toBe(at("esm-only", "dist", "index.cjs"))
  })

  test("subpaths through the exports map, and only those", () => {
    expect(resolvePackage("esm-only/sub", from(), "import")).toBe(at("esm-only", "dist", "sub.mjs"))
    expect(resolvePackage("esm-only/features/a", from(), "import")).toBe(
      at("esm-only", "dist", "features", "a.mjs"),
    )
    expect(resolvePackage("esm-only/package.json", from(), "import")).toBe(at("esm-only", "package.json"))
    expect(resolvePackage("esm-only/dist/sub.mjs", from(), "import")).toBeUndefined()
  })

  test("scoped packages use main, not a decoy index.js", () => {
    expect(resolvePackage("@scope/cjs", from(), "import")).toBe(at("@scope", "cjs", "lib", "index.js"))
    expect(resolvePackage("dep-cjs", from(), "require")).toBe(at("dep-cjs", "main.js"))
  })

  test("main without an extension, and module ignored as Bun's runtime does", () => {
    expect(resolvePackage("str-export", from(), "require")).toBe(at("str-export", "s.js"))
    expect(resolvePackage("dual", from(), "import")).toBe(at("dual", "cjs.js"))
  })

  test("a dependency's own nested node_modules comes first", () => {
    const importer = path.join(nm, "@scope", "cjs", "lib", "index.js")
    expect(resolvePackage("dep-cjs", importer, "require")).toBe(
      at("@scope", "cjs", "node_modules", "dep-cjs", "main.js"),
    )
    // From a package without its own copy, the walk reaches the extension's node_modules.
    expect(resolvePackage("dep-cjs", path.join(nm, "esm-mid", "i.js"), "import")).toBe(
      at("dep-cjs", "main.js"),
    )
  })

  test("subpaths without exports resolve as files or directories", () => {
    expect(resolvePackage("dep-cjs/main", from(), "require")).toBe(at("dep-cjs", "main.js"))
    expect(resolvePackage("@scope/cjs/lib", from(), "require")).toBe(at("@scope", "cjs", "lib", "index.js"))
  })

  test("follows symlinked packages to their real path", () => {
    expect(resolvePackage("linked", from(), "import")).toBe(
      realpathSync.native(path.join(root, "linked-src", "l.js")),
    )
  })

  test("# imports from the nearest package.json, to a file or another package", () => {
    expect(resolvePackage("#internal", from(), "import")).toBe(
      realpathSync.native(path.join(src, "internal.ts")),
    )
    expect(resolvePackage("#dep", from(), "require")).toBe(at("dep-cjs", "main.js"))
    expect(resolvePackage("#missing", from(), "import")).toBeUndefined()
  })

  test("not found: missing packages, builtins, relative and host specifiers", () => {
    for (const s of ["not-installed", "@scope/missing", "node:fs", "fs", "bun:test", "@amira/api", "./x"]) {
      expect(resolvePackage(s, from(), "import")).toBeUndefined()
    }
  })

  test("a malformed package.json is not fatal", () => {
    const dir = path.join(nm, "broken")
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, "package.json"), "{ nope")
    writeFileSync(path.join(dir, "index.js"), "exports.x = 1\n")
    expect(resolvePackage("broken", from(), "require")).toBe(at("broken", "index.js"))
  })
})

describe("resolvePackage, Node's package rules", () => {
  const write = (rel: string, text: string) => {
    const file = path.join(nm, rel)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, text)
  }

  test("a package imports itself by name through its own exports", () => {
    expect(resolvePackage("fixture-ext/self", from(), "import")).toBe(
      realpathSync.native(path.join(src, "self.ts")),
    )
    expect(resolvePackage("fixture-ext/hidden", from(), "import")).toBeUndefined()
  })

  test("exports targets that leave the package are refused", () => {
    write(
      "escape/package.json",
      JSON.stringify({
        name: "escape",
        exports: { ".": "./../dep-cjs/main.js", "./nm": "./node_modules/x.js", "./*": "./lib/*.js" },
      }),
    )
    write("escape/lib/ok.js", "exports.ok = 1\n")
    expect(resolveExports({ ".": "./../x.js" }, ".", "import")).toBeUndefined()
    expect(resolvePackage("escape", from(), "import")).toBeUndefined()
    expect(resolvePackage("escape/nm", from(), "import")).toBeUndefined()
    expect(resolvePackage("escape/ok", from(), "import")).toBe(at("escape", "lib", "ok.js"))
    expect(resolvePackage("escape/../../dep-cjs/main", from(), "import")).toBeUndefined()
  })

  test("index files include .jsx, .mts and .cts", () => {
    for (const ext of ["jsx", "mts", "cts"]) {
      write(`idx-${ext}/package.json`, JSON.stringify({ name: `idx-${ext}` }))
      write(`idx-${ext}/index.${ext}`, "export {}\n")
      expect(resolvePackage(`idx-${ext}`, from(), "import")).toBe(at(`idx-${ext}`, `index.${ext}`))
    }
  })

  test("results are cached until clearResolveCache()", () => {
    expect(resolvePackage("late", from(), "import")).toBeUndefined()
    write("late/package.json", JSON.stringify({ name: "late", main: "l.js" }))
    write("late/l.js", "exports.l = 1\n")
    expect(resolvePackage("late", from(), "import")).toBeUndefined()
    clearResolveCache()
    expect(resolvePackage("late", from(), "import")).toBe(at("late", "l.js"))
  })
})
