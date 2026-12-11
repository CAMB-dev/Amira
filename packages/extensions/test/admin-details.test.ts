import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { createExtensionAdmin, packageReadmeSummary, readmeSummary, writeLock } from "../src/index.ts"

let dir: string
let home: string
let cwd: string

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "amira-admin-details-"))
  home = path.join(dir, "home")
  cwd = path.join(dir, "project")
  mkdirSync(home)
  mkdirSync(cwd)
})
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))

test("readmeSummary keeps the first paragraph as plain text", () => {
  const text = [
    "<!-- generated -->",
    "# Language server diagnostics",
    "",
    "[![CI](https://x/badge.svg)](https://x)",
    "",
    "Diagnostics for **Amira**: after the model edits files, the [language server](https://lsp.dev)",
    "checks them with `tsc` and friends.",
    "",
    "Second paragraph.",
  ].join("\n")
  expect(readmeSummary(text)).toBe(
    "Diagnostics for Amira: after the model edits files, the language server checks them with tsc and friends.",
  )
  expect(readmeSummary("# Only a title\n\n```sh\ncode\n```\n")).toBeUndefined()
  expect(readmeSummary(`${"word ".repeat(300)}`, 40)).toHaveLength(40)
})

test("admin lists the manifest engine, source type, pin and install time; search describes index fields", async () => {
  const pkg = path.join(home, "packages", "demo")
  mkdirSync(pkg, { recursive: true })
  writeFileSync(
    path.join(pkg, "package.json"),
    JSON.stringify({
      name: "demo",
      version: "1.2.0",
      description: "Demo",
      engines: { amira: "^0.1.2" },
      amira: {},
    }),
  )
  writeFileSync(path.join(pkg, "index.ts"), "export default () => {}\n")
  writeFileSync(path.join(pkg, "README.md"), "# demo\n\nA demo package.\n")
  writeLock(path.join(home, "packages.lock"), {
    lockfileVersion: 1,
    packages: {
      demo: {
        version: "1.2.0",
        source: { type: "git", url: "https://example.invalid/demo.git", path: "pkg" },
        pinned: { commit: "0123456789abcdef" },
        installedAt: "2026-11-02T10:00:00.000Z",
      },
    },
  })
  const indexFile = path.join(dir, "index.json")
  writeFileSync(
    indexFile,
    JSON.stringify({
      schemaVersion: 1,
      extensions: [
        {
          name: "demo",
          version: "1.3.0",
          description: "Demo",
          source: { git: "https://example.invalid/demo.git", path: "pkg" },
          engines: { amira: "^0.1.9" },
          tags: ["demo"],
          homepage: "https://example.invalid/demo",
        },
      ],
    }),
  )
  const admin = createExtensionAdmin({ home, cwd }, { index: { url: indexFile } })
  expect(admin.list()[0]).toMatchObject({
    name: "demo",
    engine: "^0.1.2",
    sourceType: "git",
    pinned: "commit 0123456",
    installedAt: "2026-11-02T10:00:00.000Z",
  })
  const { extensions } = await admin.search("", AbortSignal.timeout(5000))
  expect(extensions[0]).toEqual({
    name: "demo",
    version: "1.3.0",
    description: "Demo",
    engine: "^0.1.9",
    tags: ["demo"],
    homepage: "https://example.invalid/demo",
    source: "https://example.invalid/demo.git (pkg)",
  })
  expect(packageReadmeSummary({ home, cwd }, "demo", "user")).toBe("A demo package.")
  expect(packageReadmeSummary({ home, cwd }, "demo", "project")).toBeUndefined()
})
