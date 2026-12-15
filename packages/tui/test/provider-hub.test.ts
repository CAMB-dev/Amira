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
  // ChatGPT is first: c continues with ChatGPT on its page, with the address and Cancel.
  f.press("home")
  f.press("c")
  expect(f.calls).toEqual(["login new"])
  const signingIn = f.plain().join("\n")
  expect(signingIn).toContain("Providers / ChatGPT")
  expect(signingIn).toContain("Waiting for you to sign in in your browser")
  expect(signingIn).toContain("https://auth.example/authorize?state=1")
  expect(signingIn).toContain("› [Cancel]")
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

  // s switches to the selected account; on the active one it says so.
  f.press("s")
  expect(f.plain().join("\n")).toContain("alice@example.com is already the active account.")
  for (let i = 0; i < 3; i++) f.press("tab")
  f.press("down")
  expect(f.plain().join("\n")).toContain("[Switch]")
  f.press("s")
  await f.settle()
  expect(f.calls).toEqual(["use a2"])
  expect(f.plain().join("\n")).toContain("ChatGPT account: a2")

  // o asks before signing out the selected account; any key but y keeps it.
  f.press("o")
  expect(f.plain().join("\n")).toContain("Sign out sam@work.example? y signs out")
  expect(f.plain().join("\n")).toContain(
    "Sign-out revokes this sign-in and deletes its tokens from ~/.amira/auth.json.",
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

/** The screen's text with box sides and line breaks folded, to find wrapped sentences. */
const flat = (rows: string[]) =>
  rows
    .map((r) => r.replace(/^[│|]\s?|\s?[│|]$/g, "").trim())
    .join(" ")
    .replace(/\s+/g, " ")

test("below 100 columns the pages stack: status and buttons first at their own height, models after", () => {
  // ChatGPT, signed out, 80x24: the whole intro and Continue with ChatGPT.
  const a = hubFixture({ accounts: [] })
  a.press("home")
  a.press("enter")
  const signedOutPage = a.plain(80, 24)
  expect(flat(signedOutPage)).toContain(
    "Sign in with your ChatGPT account to use your ChatGPT plan. You sign in in your browser; no API key is needed.",
  )
  expect(signedOutPage.join("\n")).toContain("[Continue with ChatGPT]")

  // Two accounts and a remembered one: every row and the selected row's buttons.
  const b = hubFixture({
    accounts: [signedIn, otherAccount],
    remembered: [{ id: "r1", email: "old@example.com" }],
  })
  b.press("home")
  b.press("enter")
  for (let i = 0; i < 3; i++) b.press("tab")
  b.press("down")
  for (const [w, h] of [
    [80, 24],
    [99, 30],
    [60, 30],
  ] as const) {
    const page = b.plain(w, h).join("\n")
    for (const text of [
      "alice@example.com",
      "sam@work.example",
      "Sign in again as old@example.com",
      "[Switch]",
      "[Sign out]",
      "[Continue with ChatGPT]",
    ])
      expect(`${w}x${h} ${page.includes(text) ? "" : "missing "}${text}`).toBe(`${w}x${h} ${text}`)
  }

  // The sign-in box at 60x40 keeps its last line and Cancel.
  const c = hubFixture({ accounts: [] })
  c.press("home")
  c.press("c")
  const signingIn = c.plain(60, 40)
  expect(flat(signingIn)).toContain("No API key is created.")
  expect(signingIn.join("\n")).toContain("[Cancel]")

  // A provider missing its key at 80x24: the warning and the buttons.
  const d = hubFixture()
  d.press("right")
  d.press("enter")
  const missing = d.plain(80, 24)
  expect(flat(missing)).toContain(
    "No key: set ANTHROPIC_API_KEY in your shell, or press k to store one in ~/.amira/auth.json.",
  )
  expect(missing.join("\n")).toMatch(/\[Use model\].*\[Set key\].*\[Remove\]/)

  // A healthy provider at 80x22.
  const e = hubFixture()
  e.press("enter")
  expect(e.plain(80, 22).join("\n")).toMatch(/\[Use model\].*\[Edit\].*\[Test\].*\[Remove\]/)
  // Narrower, the buttons wrap instead of being cut.
  const narrow = e.plain(51, 22).join("\n")
  for (const name of ["[Use model]", "[Edit]", "[Set key]", "[Test]", "[Remove]"])
    expect(narrow).toContain(name)
})

test("the sign-in address wraps in full, and the breadcrumb keeps its place on a narrow page", () => {
  const f = hubFixture({ accounts: [] })
  f.press("home")
  f.press("c")
  const url =
    "https://auth.openai.com/oauth/authorize?client_id=app_EMoamEEZ73f0CkXaXp7hrann&response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&state=abc"
  f.data.login!.url = url
  const rows = f.plain(60, 40)
  const box = rows.filter((r) => r.startsWith("│")).map((r) => r.slice(2, -2).trimEnd())
  expect(box.join("")).toContain(url)
  // Without word about the browser, the page does not claim it opened.
  expect(rows.join("\n")).toContain("Open this link in a browser on this computer:")
  f.data.login!.browser = true
  expect(flat(f.plain(60, 40))).toContain("Amira opened your browser. If you don't see it, open this link")

  const g = hubFixture({ current: { provider: "deepseek", model: "deepseek-reasoner-with-a-long-name" } })
  g.press("enter")
  expect(g.plain(40, 24)[0]).toMatch(/^Providers \/ deepseek/)
})
