import { expect, test } from "bun:test"
import { checkNpmLatest, stripTagPrefix } from "./check-npm-latest.ts"

test("matching npm latest and GitHub release tag reports no problem", () => {
  expect(checkNpmLatest({ npmLatest: "0.0.3", githubTag: "v0.0.3" })).toBeUndefined()
  expect(checkNpmLatest({ npmLatest: "1.2.3-rc.1", githubTag: "v1.2.3-rc.1" })).toBeUndefined()
  expect(checkNpmLatest({ npmLatest: "0.0.3", githubTag: "0.0.3" })).toBeUndefined()
})

test("a stale npm latest is reported with both versions", () => {
  const problem = checkNpmLatest({ npmLatest: "0.0.1", githubTag: "v0.0.3" })
  expect(problem).toContain("npm latest (0.0.1)")
  expect(problem).toContain("latest GitHub release (v0.0.3)")
  expect(problem).toContain("0.0.3 is missing or stale")
})

test("only one leading v is stripped from the GitHub tag", () => {
  expect(stripTagPrefix("v1.2.3")).toBe("1.2.3")
  expect(stripTagPrefix("1.2.3")).toBe("1.2.3")
  expect(stripTagPrefix("vv1.2.3")).toBe("v1.2.3")
  expect(checkNpmLatest({ npmLatest: "v1.2.3", githubTag: "vv1.2.3" })).toBeUndefined()
})
