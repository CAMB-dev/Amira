import { expect, test } from "bun:test"
import { stripAnsi, visibleWidth } from "@amira/tui-kit"
import ascii from "../../cli/themes/ascii.json"
import { glyphs, setGlyphs } from "../src/glyphs.ts"
import { darkTheme, hubFixture, lightTheme, monoTheme } from "./provider-hub-fixture.ts"

const signedIn = { id: "a1", email: "alice@example.com", active: true, signedOut: false }
const otherAccount = { id: "a2", email: "sam@work.example", active: false, signedOut: false }
const signedOut = { id: "a3", email: "kai@example.org", active: false, signedOut: true }

/** Cards on the first screen row of each card row, left to right. */
const titles = (rows: string[]) =>
  rows.flatMap((r) => [...r.matchAll(/[╭┏+] (?:[›>] )?([\w+ ]+?) [─━-]/g)].map((m) => m[1]))

test("the wall takes as many columns as fit, one when narrow, and every row fits the width", () => {
  const f = hubFixture({ accounts: [signedIn] })
  for (const [width, columns] of [
    [160, 4],
    [120, 3],
    [80, 2],
    [50, 1],
  ] as const) {
    const rows = f.plain(width, 40)
    const apiRow = rows.find((r) => r.includes(" deepseek "))!
    expect(titles([apiRow])).toHaveLength(Math.min(columns, 2))
    expect(f.render(width, 40).every((r) => visibleWidth(r) <= width)).toBe(true)
    expect(rows.some((r) => r.startsWith("Sign in "))).toBe(true)
    expect(rows.some((r) => r.startsWith("API key "))).toBe(columns > 1 || width >= 50)
  }
  // Narrow: one card per row.
  const narrow = f.plain(50, 60)
  expect(narrow.filter((r) => /^[╭┏]/.test(r)).every((r) => titles([r]).length === 1)).toBe(true)
})

test("the wall reads right in dark, light and mono themes, and in ASCII", () => {
  const f = hubFixture({ accounts: [signedIn] })
  const dark = f.render(120, 34, darkTheme)
  const light = f.render(120, 34, lightTheme)
  expect(dark.join("\n")).toContain("\u001b[")
  expect(light.join("\n")).not.toBe(dark.join("\n"))
  // The same text whatever the colours.
  expect(dark.map((l) => stripAnsi(l))).toEqual(light.map((l) => stripAnsi(l)))
  const mono = f.render(120, 34, monoTheme).map((l) => stripAnsi(l))
  // Without colour, the selection still shows: the pointer and the heavy border.
  expect(mono.join("\n")).toMatch(/┏ › deepseek ━+/)
  const before = { ...glyphs }
  try {
    setGlyphs(ascii.glyphs)
    for (const width of [50, 80, 120]) {
      const rows = f.render(width, 34, darkTheme)
      expect(rows.map((l) => stripAnsi(l)).join("\n")).not.toMatch(/[^\p{ASCII}]/u)
      expect(rows.every((r) => visibleWidth(r) <= width)).toBe(true)
    }
    const plain = f.plain(120, 34)
    expect(plain.join("\n")).toMatch(/\+ > deepseek -+/)
    expect(plain.join("\n")).toContain("API key . auth.json")
  } finally {
    setGlyphs(before)
  }
})

test("each card spells out its status and its next step key", () => {
  const f = hubFixture({ accounts: [] })
  const wall = f.plain(160, 40).join("\n")
  expect(wall).toContain("not signed in")
  expect(wall).toContain("c Continue with ChatGPT")
  expect(wall).toContain("key missing")
  expect(wall).toContain("k set key")
  expect(wall).toContain("local · no key")
  expect(wall).toContain("no key needed")
  expect(wall).toContain("in use")
  expect(wall).toContain("u use a model")

  const using = hubFixture({ accounts: [signedIn], current: { provider: "chatgpt", model: "gpt-5.5" } })
  const plan = using.plain(160, 40).join("\n")
  expect(plan).toContain("Using ChatGPT plan · Manage usage")
  expect(plan).toContain("m Manage usage")
  expect(plan).toContain("signed in · alice@example.com")
})

test("each card's next-step key works on the wall", async () => {
  const f = hubFixture({ accounts: [] })
  // ChatGPT is first: c continues with ChatGPT.
  f.press("home")
  f.press("c")
  expect(f.calls).toEqual(["login new"])
  expect(f.plain().join("\n")).toContain("waiting for the browser")
  // The anthropic card: k sets its key.
  const g = hubFixture()
  g.press("right")
  expect(g.plain().join("\n")).toMatch(/┏ › anthropic/)
  g.press("k")
  // The action goes back to /provider first; closing the hub follows.
  expect(g.actions).toEqual([{ kind: "key", id: "anthropic" }, { kind: "close" }])
  // The ChatGPT plan in use: m manages usage.
  const h = hubFixture({ accounts: [signedIn], current: { provider: "chatgpt", model: "gpt-5.5" } })
  h.press("home")
  h.press("m")
  expect(h.printed.at(-1)).toBe("Manage usage: https://chatgpt.com/settings/usage")
})

test("Enter drills into a full-width page and Esc goes back to the same card", () => {
  const f = hubFixture()
  f.press("right")
  f.press("enter")
  let page = f.plain(120, 34).join("\n")
  expect(page).toContain("Providers / anthropic")
  expect(page).toContain("[Use model]")
  expect(page).toContain("[Set key]")
  expect(page).toContain("[Remove]")
  expect(page).toContain('"apiKeyEnv": "ANTHROPIC_API_KEY"')
  expect(page).toContain("claude-sonnet-4-5")
  f.press("escape")
  page = f.plain(120, 34).join("\n")
  expect(page).toMatch(/┏ › anthropic/)
  // Narrow screens stack the halves.
  f.press("enter")
  const narrow = f.plain(70, 50)
  const details = narrow.findIndex((r) => r.startsWith("Status"))
  const models = narrow.findIndex((r) => r.includes("Models (1)"))
  expect(details).toBeGreaterThan(0)
  expect(models).toBeGreaterThan(details)
})

test("/ searches the cards, Enter in the search goes to the matches", () => {
  const f = hubFixture({ extra: 9 })
  f.press("/")
  f.type("local")
  let rows = f.plain(120, 40).join("\n")
  expect(rows).toContain("lmstudio")
  expect(rows).not.toContain("extra3")
  f.press("enter")
  f.press("enter")
  expect(f.plain(120, 40).join("\n")).toContain("Providers / lmstudio")
  f.press("escape")
  f.press("/")
  f.type("zzz")
  rows = f.plain(120, 40).join("\n")
  expect(rows).toContain('No provider matches "localzzz".')
})

test("past eight providers the wall scrolls to keep the selected card in view", () => {
  const f = hubFixture({ extra: 10 })
  f.render(120, 30)
  for (let i = 0; i < 12; i++) f.press("right")
  const rows = f.plain(120, 30)
  // The selected card is whole on screen.
  const top = rows.findIndex((r) => /┏ › /.test(r))
  expect(top).toBeGreaterThan(0)
  expect(rows[top + 6]).toMatch(/^┗━+┛/)
  expect(rows.some((r) => r.startsWith("Sign in "))).toBe(false)
  f.press("home")
  expect(f.plain(120, 30).some((r) => r.startsWith("Sign in "))).toBe(true)
})

test("the ChatGPT page lists accounts and switches, signs out with a confirmation, and signs in again", async () => {
  const f = hubFixture({ accounts: [signedIn, otherAccount, signedOut] })
  f.press("home")
  f.press("enter")
  let page = f.plain(120, 40).join("\n")
  expect(page).toContain("Providers / ChatGPT")
  expect(page).toContain("alice@example.com")
  expect(page).toMatch(/sam@work\.example\s+signed in/)
  expect(page).toMatch(/kai@example\.org\s+signed out/)
  expect(page).toContain("kai@example.org: the sign-in expired or was revoked.")
  expect(page).toContain("Billing   your ChatGPT plan · no API key")

  // s switches to the other signed-in account.
  f.press("s")
  await f.settle()
  expect(f.calls).toEqual(["use a2"])
  expect(f.plain().join("\n")).toContain("ChatGPT account: a2")

  // o asks before signing out the selected account; any key but y keeps it.
  for (let i = 0; i < 3; i++) f.press("tab")
  f.press("down")
  f.press("o")
  expect(f.plain().join("\n")).toContain("Sign out sam@work.example? y signs out")
  expect(f.plain().join("\n")).toContain(
    "Amira revokes this sign-in and deletes its tokens from ~/.amira/auth.json.",
  )
  f.press("n")
  await f.settle()
  expect(f.calls).toEqual(["use a2"])
  f.press("o")
  f.press("y")
  await f.settle()
  expect(f.calls).toEqual(["use a2", "logout a2"])

  // c signs the only signed-out account in again, waiting for the browser in the page.
  f.press("c")
  expect(f.calls.at(-1)).toBe("login a3")
  expect(f.plain().join("\n")).toContain("Signing in again as kai@example.org")
  expect(f.plain().join("\n")).toContain("https://auth.example/authorize?state=1")
  f.finishLogin!({ id: "a4", email: "new@example.com", active: true, signedOut: false }, true)
  await f.settle()
  page = f.plain().join("\n")
  expect(page).toContain("You're using your ChatGPT plan")
  expect(page).toContain("[Got it]")
  expect(page).toContain("Signed in as new@example.com. Pick a model with u")
  // The new account is active; the model did not change.
  expect(f.current).toEqual({ provider: "deepseek", model: "deepseek-chat" })
  f.press("enter")
  await f.settle()
  expect(f.calls.at(-1)).toBe("notice a4")
  expect(f.plain().join("\n")).not.toContain("[Got it]")
})

test("a signed-out active account: c signs it in again, and a failed sign-in says why", async () => {
  const f = hubFixture({ accounts: [{ ...signedIn, signedOut: true }] })
  f.press("home")
  expect(f.plain(160, 40).join("\n")).toContain("signed out · alice@example.com")
  f.press("c")
  expect(f.calls).toEqual(["login a1"])
  f.press("enter")
  expect(f.plain().join("\n")).toContain("Signing in again as alice@example.com")
  f.failLogin!("The browser sign-in timed out.")
  await f.settle()
  expect(f.plain().join("\n")).toContain("The browser sign-in timed out.")
  expect(f.data.login).toBeUndefined()
})

test("registrations signed out of earlier are rows that sign in again", async () => {
  const f = hubFixture({ accounts: [], remembered: [{ id: "r1", email: "old@example.com" }] })
  f.press("home")
  expect(f.plain(160, 40).join("\n")).toContain("signed out · old@example.com")
  f.press("enter")
  const page = f.plain(120, 40).join("\n")
  expect(page).toMatch(/Sign in again as old@example\.com\s+signed out/)
  expect(page).toContain("Continue with ChatGPT: signs in again as old@example.com")
  // The focused Continue with ChatGPT reuses the remembered registration.
  f.press("enter")
  expect(f.calls).toEqual(["login r1"])
  expect(f.plain().join("\n")).toContain("Signing in again as old@example.com")
})
