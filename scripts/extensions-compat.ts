import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs"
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

export function failedExtensions(resultsDir: string): string[] {
  if (!existsSync(resultsDir)) return []
  return readdirSync(resultsDir)
    .filter((name) => name.endsWith(".failed"))
    .map((name) => name.slice(0, -".failed".length))
    .sort()
}

export function summaryText(total: number, failed: string[]): string {
  const lines = [
    "## Official extensions compatibility (warn-only)",
    "",
    `Checked ${total} extension(s) from CAMB-dev/amira-extensions against this Amira checkout.`,
    "",
  ]
  if (failed.length === 0) {
    lines.push("All extensions passed.")
  } else {
    lines.push(`Failed (${failed.length}):`)
    for (const name of failed) lines.push(`- ${name}`)
  }
  return lines.join("\n")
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

function summarize(resultsDir: string, total: number): void {
  const failed = failedExtensions(resultsDir)
  const count = Number.isInteger(total) && total >= 0 ? total : countResults(resultsDir)
  const text = summaryText(count, failed)
  console.log(text)
  appendTo(process.env.GITHUB_STEP_SUMMARY, text)
}

function countResults(resultsDir: string): number {
  if (!existsSync(resultsDir)) return 0
  return readdirSync(resultsDir).filter((name) => name.endsWith(".txt")).length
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
  } else if (command === "summarize") {
    const resultsDir = args[0]
    if (!resultsDir) throw new Error("Usage: extensions-compat.ts summarize <results-dir> [total]")
    const total = args[1] === undefined ? -1 : Number(args[1])
    summarize(resultsDir, total)
  } else {
    throw new Error(
      "Usage: extensions-compat.ts list [extensions-dir] | record-result <results-dir> <name> <step> <pass|fail|skip> | summarize <results-dir> [total]",
    )
  }
}
