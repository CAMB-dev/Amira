import { expect, test } from "bun:test"
import { compareResults, listingFailedText, summaryText } from "./extensions-compat"

const done = (entries: Record<string, string>) => new Map(Object.entries(entries))

test("compareResults reports completed passes and lists failures and unfinished legs", () => {
  expect(compareResults(["a", "b", "c"], done({ a: "pass", b: "fail" }))).toEqual({
    failed: ["b"],
    unfinished: ["c"],
  })
  expect(compareResults(["a"], done({ a: "pass" }))).toEqual({ failed: [], unfinished: [] })
  expect(compareResults([], done({ a: "pass" }))).toEqual({ failed: [], unfinished: [] })
})

test("compareResults treats any non-pass result as failed and ignores unlisted completions", () => {
  expect(compareResults(["a", "b"], done({ a: "skip", b: "cancelled", extra: "fail" }))).toEqual({
    failed: ["a", "b"],
    unfinished: [],
  })
})

test("summaryText says all passed only when every listed extension completed with pass", () => {
  expect(summaryText(["a", "b"], done({ a: "pass", b: "pass" }))).toContain("All extensions passed.")
  expect(summaryText([], new Map())).toContain("All extensions passed.")
  const text = summaryText(["a", "b", "c"], done({ a: "pass", b: "fail" }))
  expect(text).not.toContain("All extensions passed.")
  expect(text).toContain("Checked 3 extension(s)")
  expect(text).toContain("Failed (1):\n- b")
  expect(text).toContain("Unfinished (1)")
  expect(text).toContain("- c")
})

test("listingFailedText reports the list job failure instead of a pass", () => {
  expect(listingFailedText()).toContain("Listing the extensions failed")
  expect(listingFailedText()).not.toContain("All extensions passed.")
})

interface Step {
  id?: string
  name?: string
  if?: string
  uses?: string
  run?: string
  env?: Record<string, string>
  with?: Record<string, unknown>
}

interface Job {
  needs?: string | string[]
  if?: string
  strategy?: { matrix: Record<string, unknown> }
  steps: Step[]
}

const source = await Bun.file(new URL("../.github/workflows/extensions-compat.yml", import.meta.url)).text()
const workflow = Bun.YAML.parse(source) as { jobs: Record<string, Job> }

function step(job: string, name: string): Step {
  const found = workflow.jobs[job]!.steps.find((candidate) => candidate.name === name)
  if (!found) throw new Error(`workflow step ${job}/${name} not found`)
  return found
}

function script(job?: string, name?: string): string {
  if (job && name) return step(job, name).run ?? ""
  const text = Object.values(workflow.jobs ?? {})
    .flatMap((candidate) => candidate.steps.map((candidateStep) => candidateStep.run ?? ""))
    .join("\n")
  return text
}

test("workflow parses as YAML and keeps the list job outputs", () => {
  expect(workflow.jobs.list!.steps.length).toBeGreaterThan(0)
  const listed = step("list", "List extensions with a package.json").run ?? ""
  expect(listed).toContain("extensions-compat.ts list")
  expect(listed).toContain("amira-extensions/extensions")
})

test("extension legs check out Amira and the extensions repo as siblings", () => {
  const checkouts = workflow.jobs.extension!.steps.filter((candidate) =>
    candidate.uses?.includes("actions/checkout"),
  )
  expect(checkouts.map((candidate) => candidate.with?.path)).toEqual(["amira", "amira-extensions"])
  expect(script("extension", "Install Amira dependencies")).toContain(
    'bun install --frozen-lockfile --cwd "$GITHUB_WORKSPACE/amira"',
  )
  const install = script("extension", "Install extension dependencies and link Amira")
  expect(install).toContain('bun run link-amira "$GITHUB_WORKSPACE/amira"')
  expect(install).not.toContain('bun run link-amira "$GITHUB_WORKSPACE"')
  expect(script()).not.toContain("$GITHUB_WORKSPACE/scripts/extensions-compat.ts")
  expect(script()).toContain("$GITHUB_WORKSPACE/amira/scripts/extensions-compat.ts")
})

test("extensions run their own test script and typecheck/test failures only warn", () => {
  expect(script("extension", "Test")).toContain("bun run test")
  expect(script("extension", "Test")).not.toContain("bun test")
  for (const name of ["Typecheck", "Test"]) {
    const run = script("extension", name)
    expect(run).toContain("::warning::")
    expect(run).not.toContain('if [ "$status" = fail ]; then exit 1; fi')
  }
  expect(step("extension", "Typecheck").run).toContain("typecheck: fail")
  expect(step("extension", "Test").run).toContain("test: fail")
})

test("each leg writes its done marker before the results upload", () => {
  const names = workflow.jobs.extension!.steps.map((candidate) => candidate.name)
  const doneIndex = names.indexOf("Record done")
  const uploadIndex = names.indexOf("Upload step results")
  expect(doneIndex).toBeGreaterThan(-1)
  expect(uploadIndex).toBeGreaterThan(doneIndex)
  const record = step("extension", "Record done")
  expect(record.if).toBe("always()")
  expect(record.run).toContain("record-done")
  // biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression, not JavaScript.
  expect(record.env?.EXTENSION).toBe("${{ matrix.extension }}")
  // biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression, not JavaScript.
  expect(record.env?.INSTALL_OUTCOME).toBe("${{ steps.install.outcome }}")
  // biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression, not JavaScript.
  expect(record.env?.TYPECHECK_STATUS).toBe("${{ steps.typecheck.outputs.status }}")
  // biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression, not JavaScript.
  expect(record.env?.TEST_STATUS).toBe("${{ steps.test.outputs.status }}")
})

test("summary job receives the extension list and the list result", () => {
  const write = step("summary", "Write summary")
  // biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression, not JavaScript.
  expect(write.env?.EXTENSIONS).toBe("${{ needs.list.outputs.extensions }}")
  // biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression, not JavaScript.
  expect(write.env?.LIST_RESULT).toBe("${{ needs.list.result }}")
  expect(write.run).toContain("summarize")
  expect(write.run).toContain('"$EXTENSIONS"')
  expect(write.run).toContain('"$LIST_RESULT"')
})
