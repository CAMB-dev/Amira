import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"

// Helper for .github/workflows/extensions-compat.yml. That workflow checks out the
// public CAMB-dev/amira-extensions repo and runs every official extension's
// typecheck and tests against this Amira checkout, so a public-API change that
// breaks an official extension shows up here instead of breaking users downstream.

const root = path.resolve(import.meta.dir, "..")

export function listExtensions(extensionsDir: string): string[] {
  if (!existsSync(extensionsDir)) return []
  return readdirSync(extensionsDir)
    .filter((name) => {
      const dir = path.join(extensionsDir, name)
      return statSync(dir).isDirectory() && existsSync(path.join(dir, "package.json"))
    })
    .sort()
}

export function completedExtensions(resultsDir: string): Map<string, string> {
  const completed = new Map<string, string>()
  if (!existsSync(resultsDir)) return completed
  for (const name of readdirSync(resultsDir)) {
    if (!name.endsWith(".done")) continue
    let result = "fail"
    try {
      result = readFileSync(path.join(resultsDir, name), "utf8").trim() || result
    } catch {
      result = "fail"
    }
    completed.set(name.slice(0, -".done".length), result)
  }
  return completed
}

// Compare the extensions the `list` job found with the `done` markers the `extension`
// legs uploaded. A leg that timed out or failed at checkout, setup or install never
// writes its marker, so it is unfinished; a leg whose marker is not `pass` failed.
export function compareResults(
  expected: readonly string[],
  completed: ReadonlyMap<string, string>,
): { failed: string[]; unfinished: string[] } {
  const failed: string[] = []
  const unfinished: string[] = []
  for (const name of new Set(expected)) {
    const result = completed.get(name)
    if (result === undefined) unfinished.push(name)
    else if (result !== "pass") failed.push(name)
  }
  return { failed, unfinished }
}

export function summaryText(expected: readonly string[], completed: ReadonlyMap<string, string>): string {
  const { failed, unfinished } = compareResults(expected, completed)
  const lines = [
    "## Official extensions compatibility (warn-only)",
    "",
    `Checked ${expected.length} extension(s) from CAMB-dev/amira-extensions against this Amira checkout.`,
    "",
  ]
  if (failed.length === 0 && unfinished.length === 0) {
    lines.push("All extensions passed.")
  } else {
    if (failed.length > 0) {
      lines.push(`Failed (${failed.length}):`)
      for (const name of failed) lines.push(`- ${name}`)
    }
    if (unfinished.length > 0) {
      lines.push(
        `Unfinished (${unfinished.length}): legs that never reported a result (timed out, or failed before finishing)`,
      )
      for (const name of unfinished) lines.push(`- ${name}`)
    }
  }
  return lines.join("\n")
}

export function listingFailedText(): string {
  return [
    "## Official extensions compatibility (warn-only)",
    "",
    "Listing the extensions failed: the list job did not succeed, so no extensions were checked.",
  ].join("\n")
}

function appendTo(file: string | undefined, text: string): void {
  if (!file) throw new Error("Expected a GITHUB_OUTPUT or GITHUB_STEP_SUMMARY path")
  writeFileSync(file, `${text}\n`, { flag: "a" })
}

// The `extension` job runs one extension per matrix leg; each leg records its step
// results as marker files that are uploaded as an artifact. The separate `summary`
// job cannot see the legs' step summaries, so it reads the markers back instead.
function recordResult(resultsDir: string, name: string, step: string, status: string): void {
  mkdirSync(resultsDir, { recursive: true })
  writeFileSync(path.join(resultsDir, `${name}.txt`), `${step}: ${status}\n`, { flag: "a" })
  if (status === "fail") {
    writeFileSync(path.join(resultsDir, `${name}.failed`), `${step}\n`, { flag: "a" })
  }
}

// Each leg writes its `done` marker as its last step, after the upload of the other
// markers, so the summary can tell a leg that finished from one that did not.
function recordDone(resultsDir: string, name: string, result: string): void {
  mkdirSync(resultsDir, { recursive: true })
  writeFileSync(path.join(resultsDir, `${name}.done`), `${result}\n`)
}

function summarize(
  resultsDir: string,
  extensionsArg: string | undefined,
  listResult: string | undefined,
): void {
  const text =
    listResult !== undefined && listResult !== "success"
      ? listingFailedText()
      : summaryText(expectedExtensions(extensionsArg, resultsDir), completedExtensions(resultsDir))
  console.log(text)
  appendTo(process.env.GITHUB_STEP_SUMMARY, text)
}

// The workflow passes the list job's JSON output. Anything else (an old invocation
// passing a count, or no argument at all) falls back to the extensions that reported.
function expectedExtensions(extensionsArg: string | undefined, resultsDir: string): string[] {
  if (extensionsArg !== undefined) {
    try {
      const parsed: unknown = JSON.parse(extensionsArg)
      if (Array.isArray(parsed) && parsed.every((name) => typeof name === "string")) return parsed
    } catch {
      // Fall through to the reported extensions.
    }
  }
  return [...completedExtensions(resultsDir).keys()].sort()
}

const [command, ...args] = process.argv.slice(2)
if (import.meta.main) {
  if (command === "list") {
    const extensionsDir = args[0] ?? path.join(root, "amira-extensions", "extensions")
    const names = listExtensions(extensionsDir)
    console.log(JSON.stringify(names))
    if (process.env.GITHUB_OUTPUT) {
      appendTo(process.env.GITHUB_OUTPUT, `extensions=${JSON.stringify(names)}`)
      appendTo(process.env.GITHUB_OUTPUT, `count=${names.length}`)
    }
  } else if (command === "record-result") {
    const [resultsDir, name, step, status] = args
    if (!resultsDir || !name || !step || !status) {
      throw new Error(
        "Usage: extensions-compat.ts record-result <results-dir> <name> <step> <pass|fail|skip>",
      )
    }
    recordResult(resultsDir, name, step, status)
  } else if (command === "record-done") {
    const [resultsDir, name, result] = args
    if (!resultsDir || !name || !result) {
      throw new Error("Usage: extensions-compat.ts record-done <results-dir> <name> <pass|fail>")
    }
    recordDone(resultsDir, name, result)
  } else if (command === "summarize") {
    const resultsDir = args[0]
    if (!resultsDir) {
      throw new Error("Usage: extensions-compat.ts summarize <results-dir> [extensions-json] [list-result]")
    }
    summarize(resultsDir, args[1], args[2])
  } else {
    throw new Error(
      "Usage: extensions-compat.ts list [extensions-dir] | record-result <results-dir> <name> <step> <pass|fail|skip> | record-done <results-dir> <name> <pass|fail> | summarize <results-dir> [extensions-json] [list-result]",
    )
  }
}
