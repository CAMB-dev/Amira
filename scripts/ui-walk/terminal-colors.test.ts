import { afterEach, expect, test } from "bun:test"
import { Terminal } from "@xterm/headless"
import { answerColorQueries, TERMINAL_THEMES, terminalAppearance } from "./terminal-colors.ts"

const terminals: Terminal[] = []

function terminal(appearance: "light" | "dark"): { term: Terminal; replies: string[] } {
  const term = new Terminal({ cols: 10, rows: 2, allowProposedApi: true, theme: TERMINAL_THEMES[appearance] })
  terminals.push(term)
  const replies: string[] = []
  term.onData((data) => replies.push(data))
  answerColorQueries(term)
  return { term, replies }
}

function write(term: Terminal, data: string): Promise<void> {
  return new Promise((resolve) => term.write(data, resolve))
}

afterEach(() => {
  for (const term of terminals) term.dispose()
  terminals.length = 0
})

test("the terminal follows the legacy light theme unless --terminal says otherwise", () => {
  expect(terminalAppearance(undefined, undefined)).toBe("dark")
  expect(terminalAppearance(undefined, "dark")).toBe("dark")
  expect(terminalAppearance(undefined, "light")).toBe("light")
  expect(terminalAppearance(undefined, "amber")).toBe("dark")
  expect(terminalAppearance("light", "amber")).toBe("light")
  expect(terminalAppearance("dark", "light")).toBe("dark")
  expect(() => terminalAppearance("sepia", undefined)).toThrow("terminal must be light or dark, not sepia")
})

test("answers OSC 10 and 11 queries from the light theme", async () => {
  const { term, replies } = terminal("light")
  await write(term, "\x1b]11;?\x07\x1b]10;?\x1b\\")
  expect(replies).toEqual(["\x1b]11;rgb:ffff/ffff/ffff\x1b\\", "\x1b]10;rgb:0000/0000/0000\x1b\\"])
})

test("answers OSC 11 from the dark theme and leaves colour changes alone", async () => {
  const { term, replies } = terminal("dark")
  await write(term, "\x1b]11;#123456\x07\x1b]11;?\x07")
  expect(replies).toEqual(["\x1b]11;rgb:0000/0000/0000\x1b\\"])
})
