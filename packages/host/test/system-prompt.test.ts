import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { PERSONALITIES } from "@amira/core"
import { resolveSystemPrompt, SystemPromptError } from "../src/index.ts"

let dir: string
let where: { cwd: string; home: string }
let project: string
let user: string

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "amira-prompt-"))
  where = { cwd: path.join(dir, "project"), home: path.join(dir, "home") }
  project = path.join(where.cwd, ".amira", "personalities")
  user = path.join(where.home, "personalities")
  mkdirSync(project, { recursive: true })
  mkdirSync(user, { recursive: true })
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

test("the default is built-in candid; named presets and off select the whole section", () => {
  const prompt = resolveSystemPrompt({}, where)
  expect(prompt.identity).toBeUndefined()
  expect(prompt.personality).toBe(PERSONALITIES.candid)
  expect(prompt.append).toBe("")
  for (const personality of ["pragmatic", "friendly"] as const) {
    expect(resolveSystemPrompt({ personality }, where).personality).toBe(PERSONALITIES[personality])
  }
  writeFileSync(path.join(project, "off.md"), "ignored")
  expect(resolveSystemPrompt({ personality: "off" }, where).personality).toBe("")
})

test("an explicit name checks the project, then the user, then the preset, even for candid", () => {
  const candid = () => resolveSystemPrompt({ personality: "candid" }, where).personality
  expect(candid()).toBe(PERSONALITIES.candid)
  writeFileSync(path.join(user, "candid.md"), "  User voice\n")
  expect(candid()).toBe("User voice")
  writeFileSync(path.join(project, "candid.md"), "\nProject voice  ")
  expect(candid()).toBe("Project voice")
  writeFileSync(path.join(project, "candid.md"), " \n")
  expect(candid()).toBe("")
  expect(resolveSystemPrompt({}, where).personality).toBe(PERSONALITIES.candid)
  writeFileSync(path.join(user, "1_my-Voice.md"), "Custom")
  expect(resolveSystemPrompt({ personality: "1_my-Voice" }, where).personality).toBe("Custom")
})

test("invalid names are rejected and unknown names list the choices and search directories", () => {
  for (const personality of ["", "../bad", "bad.md", "two words", "_name", "-name"]) {
    expect(() => resolveSystemPrompt({ personality }, where)).toThrow(/invalid personality/i)
  }
  const unknown = () => resolveSystemPrompt({ personality: "constructor" }, where)
  expect(unknown).toThrow(SystemPromptError)
  for (const detail of ["constructor", "candid", "pragmatic", "friendly", "off", project, user]) {
    expect(unknown).toThrow(detail)
  }
})

test("a relative identity file suppresses only the implicit personality; append is trimmed", () => {
  const systemPrompt = { file: "identity.md", append: "\n  Last line.  " }
  // A bare relative path starts at the Amira home, where the user settings file is.
  writeFileSync(path.join(where.home, systemPrompt.file), "  Héllo!\n")
  expect(resolveSystemPrompt({ systemPrompt }, where)).toEqual({
    identity: "Héllo!",
    personality: "",
    append: "Last line.",
  })
  expect(resolveSystemPrompt({ systemPrompt, personality: "friendly" }, where).personality).toBe(
    PERSONALITIES.friendly,
  )
  expect(resolveSystemPrompt({ systemPrompt: { append: " \n " } }, where).append).toBe("")
})

test("both tilde prefixes use the OS home, not the Amira home", () => {
  // The test preload isolates os.homedir().
  const folder = mkdtempSync(path.join(os.homedir(), "identity-"))
  try {
    writeFileSync(path.join(folder, "prompt.md"), "Home identity")
    for (const prefix of ["~/", "~\\"]) {
      const file = `${prefix}${path.basename(folder)}/prompt.md`
      expect(resolveSystemPrompt({ systemPrompt: { file } }, where).identity).toBe("Home identity")
    }
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})

test("missing, unreadable and empty identity files report the path", () => {
  const file = path.join(where.cwd, "identity.md")
  const resolve = () => resolveSystemPrompt({ systemPrompt: { file } }, where)
  expect(resolve).toThrow(SystemPromptError)
  expect(resolve).toThrow(file)
  mkdirSync(file)
  expect(resolve).toThrow(SystemPromptError)
  expect(resolve).toThrow(file)
  expect(resolve).toThrow("(EISDIR)")
  rmSync(file, { recursive: true })
  expect(resolve).toThrow("(ENOENT)")
  expect(() => resolveSystemPrompt({ systemPrompt: { file: "  " } }, where)).toThrow(
    "systemPrompt.file is empty",
  )
  writeFileSync(file, "  \n")
  expect(resolve).toThrow(SystemPromptError)
  expect(resolve).toThrow(file)
  expect(resolve).toThrow(/empty/i)
})
