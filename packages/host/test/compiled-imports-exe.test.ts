import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { FIXTURE_RESULT, writePackageFixture } from "./package-fixture.ts"

// Builds a small `bun build --compile` executable that loads an extension-like package from
// disk, as the release binary does. Compiling takes about a second.

let root = ""
let exe = ""
let pkg = ""

beforeAll(async () => {
  root = mkdtempSync(path.join(tmpdir(), "amira-compiled-exe-"))
  ;({ pkg } = writePackageFixture(root))
  const entry = path.join(root, "host.ts")
  const srcDir = path.resolve(import.meta.dir, "../src")
  writeFileSync(
    entry,
    [
      `import { installCompiledImports } from ${JSON.stringify(path.join(srcDir, "compiled-imports.ts"))}`,
      `import { forgetModulesUnder } from ${JSON.stringify(path.join(srcDir, "module-cache.ts"))}`,
      'import { writeFileSync } from "node:fs"',
      'import { pathToFileURL } from "node:url"',
      "const [pkg, mode] = process.argv.slice(2)",
      'const main = pathToFileURL(pkg + "/src/main.ts").href',
      'if (mode !== "bare") console.log("installed", installCompiledImports())',
      "try {",
      '  console.log("RESULT " + (await import(main)).result)',
      '  if (mode === "reload") {',
      '    writeFileSync(pkg + "/node_modules/dep-cjs/main.js", \'module.exports = { value: "top-dep-2" }\\n\')',
      "    forgetModulesUnder(pkg)",
      '    console.log("RELOADED " + (await import(main)).result)',
      "  }",
      "} catch (err) {",
      '  console.log("FAILED " + (err instanceof Error ? err.message : String(err)))',
      "}",
      "",
    ].join("\n"),
  )
  exe = path.join(root, process.platform === "win32" ? "host.exe" : "host")
  const built = await Bun.build({ entrypoints: [entry], compile: { outfile: exe }, minify: true })
  if (!built.success) throw new AggregateError(built.logs, "compile failed")
}, 120_000)

afterAll(() => rmSync(root, { recursive: true, force: true }))

function run(mode: string): string {
  const proc = Bun.spawnSync([exe, pkg, mode], { cwd: root, stdout: "pipe", stderr: "pipe" })
  return proc.stdout.toString() + proc.stderr.toString()
}

test("canary: without the hooks, a compiled executable cannot load an extension's dependencies", () => {
  // Documents the Bun behaviour the hooks work around. When a Bun upgrade fixes it, this only
  // warns (an upgrade must not be blocked); the hooked path below is still asserted.
  const out = run("bare")
  if (!out.includes("FAILED Cannot find package")) {
    console.warn(
      "compiled-imports canary: the unhooked compiled executable loaded the fixture. Bun may have fixed " +
        "compiled resolution — consider removing the hooks (packages/host/src/compiled-imports.ts).\n" +
        out,
    )
  }
}, 30_000)

test("with the hooks, ESM, CommonJS, scoped, nested and transitive dependencies all load", () => {
  const out = run("load")
  expect(out).toContain("installed true")
  expect(out).toContain(`RESULT ${FIXTURE_RESULT}`)
}, 30_000)

test("a reload picks up a changed dependency", () => {
  const out = run("reload")
  expect(out).toContain(`RESULT ${FIXTURE_RESULT}`)
  expect(out).toContain(`RELOADED ${FIXTURE_RESULT.replaceAll("top-dep", "top-dep-2")}`)
}, 30_000)
