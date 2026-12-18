import { expect, test } from "bun:test"
import { matchesToolName } from "../src/index.ts"

test("exact names match only themselves", () => {
  expect(matchesToolName(["read", "grep"], "grep")).toBe(true)
  expect(matchesToolName(["read"], "read_file")).toBe(false)
  expect(matchesToolName([], "read")).toBe(false)
  expect(matchesToolName(new Set(["bash"]), "bash")).toBe(true)
})

test("* stands for any run of characters, also none, anywhere in the pattern", () => {
  expect(matchesToolName(["mcp__*"], "mcp__docs__search")).toBe(true)
  expect(matchesToolName(["mcp__*"], "mcp__")).toBe(true)
  expect(matchesToolName(["mcp__*"], "xmcp__docs")).toBe(false)
  expect(matchesToolName(["*_search"], "web_search")).toBe(true)
  expect(matchesToolName(["*_search"], "web_search_v2")).toBe(false)
  expect(matchesToolName(["mcp__*__read*"], "mcp__docs__read_page")).toBe(true)
  expect(matchesToolName(["mcp__*__read*"], "mcp__read")).toBe(false)
  expect(matchesToolName(["*"], "anything")).toBe(true)
  expect(matchesToolName(["a*a"], "a")).toBe(false)
  expect(matchesToolName(["a*a"], "aa")).toBe(true)
  expect(matchesToolName(["a*b*c"], "a-b-b-c")).toBe(true)
  expect(matchesToolName(["a*bc*c"], "abc")).toBe(false)
  expect(matchesToolName(["ab*ba"], "aba")).toBe(false)
  expect(matchesToolName(["ab*ba"], "abba")).toBe(true)
  expect(matchesToolName(["mcp__**"], "mcp__x")).toBe(true)
  expect(matchesToolName([""], "read")).toBe(false)
  expect(matchesToolName([""], "")).toBe(true)
})

test("other characters are literal, and names are case-sensitive", () => {
  expect(matchesToolName(["web.search"], "webXsearch")).toBe(false)
  expect(matchesToolName(["read?"], "reads")).toBe(false)
  expect(matchesToolName(["Read*"], "read_file")).toBe(false)
})
