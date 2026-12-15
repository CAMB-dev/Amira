// The ChatGPT plan provider in the CLI: only local fakes, never OpenAI or a real browser.
import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { CHATGPT_DIALECT, createAi } from "@amira/ai"
import { readChatgptAuth } from "@amira/host"
import { type FakeAuth, fakeAuthServer, fakeBrowser } from "../../host/test/chatgpt-fake.ts"
import { parseCliArgs } from "../src/args.ts"
import {
  type ChatgptOptions,
  chatgptAccountsOf,
  fileCapabilityMemory,
  readChatgptModels,
  withChatgptProvider,
} from "../src/chatgpt.ts"
import { resolveConfig } from "../src/config.ts"
import { runProviderAccountCommand } from "../src/provider-accounts-cli.ts"
import { createProviderAdmin } from "../src/provider-admin.ts"
import { runProviderAdminCommand } from "../src/provider-cli.ts"

let home: string
let fake: FakeAuth
let browser: ReturnType<typeof fakeBrowser>
let modelCalls: string[]

beforeEach(async () => {
  home = mkdtempSync(path.join(os.tmpdir(), "amira-chatgpt-cli-"))
  mkdirSync(path.join(home, "cache"))
  fake = await fakeAuthServer()
  browser = fakeBrowser()
  modelCalls = []
})
afterEach(() => {
  fake.close()
  rmSync(home, { recursive: true, force: true })
})

/** Local servers pass through; the plan's model list is answered here; anything else fails. */
const routed = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url)
    if (url.hostname === "127.0.0.1") return fetch(input, init)
    if (url.href === "https://api.openai.com/v1/models") {
      modelCalls.push((init?.headers as Record<string, string>)?.authorization ?? "")
      return Response.json({
        models: [
          { slug: "gpt-plan-1", display_name: "GPT Plan 1", visibility: "list" },
          { slug: "gpt-secret", display_name: "Hidden", visibility: "hide" },
        ],
      })
    }
    throw new Error(`no network in tests: ${url.host}`)
  },
  { preconnect: () => {} },
) as unknown as typeof fetch

const chatgpt = (): ChatgptOptions => ({
  issuer: fake.issuer,
  fetch: routed,
  openUrl: browser.open,
  restrict: async () => undefined,
})

function setup() {
  const ai = createAi({ providers: withChatgptProvider([], home, [], chatgpt()), env: {} })
  const admin = createProviderAdmin({
    ai,
    home,
    env: {},
    chatgpt: chatgpt(),
    restrict: async () => undefined,
  })
  return { ai, admin }
}

function io() {
  const out = { stdout: "", stderr: "" }
  return {
    out,
    io: {
      stdout: (s: string) => {
        out.stdout += s
      },
      stderr: (s: string) => {
        out.stderr += s
      },
    },
  }
}

test("login: Continue with ChatGPT, the plan notice once, the provider and its listed models", async () => {
  const { ai, admin } = setup()
  expect(ai.providers()).toEqual([])
  const first = io()
  expect(await runProviderAccountCommand("login", ["chatgpt"], admin, first.io)).toBe(0)
  expect(first.out.stderr).toContain("Continue with ChatGPT")
  expect(first.out.stderr).toContain("/api/accounts/authorize?")
  expect(first.out.stdout).not.toContain("Could not list")
  expect(first.out.stdout).toContain("Signed in to ChatGPT as a@example.com")
  expect(first.out.stdout).toContain("You're using your ChatGPT plan")
  expect(first.out.stdout).toContain("https://chatgpt.com/settings/usage")
  expect(browser.opened.length).toBe(1)
  // The provider now exists, with the account's listed models only.
  const p = ai.providers().find((x) => x.id === "chatgpt")!
  expect(p.dialect).toBe(CHATGPT_DIALECT)
  expect(p.models).toEqual([{ id: "gpt-plan-1" }])
  expect(ai.knownModels()).toEqual(["chatgpt/gpt-plan-1"])
  expect(modelCalls[0]).toStartWith("Bearer ")
  expect(chatgptAccountsOf(ai)).toBeDefined()
  expect(readChatgptModels(home, "user-1").map((m) => m.name)).toEqual(["GPT Plan 1"])
  // The cache names no account.
  expect(readFileSync(path.join(home, "cache", "chatgpt-models.json"), "utf8")).not.toContain("user-1")

  const again = io()
  await runProviderAccountCommand("login", ["chatgpt"], admin, again.io)
  expect(again.out.stdout).not.toContain("You're using your ChatGPT plan")
})

test("accounts: list, switch with --use, and sign out", async () => {
  const { admin } = setup()
  await runProviderAccountCommand("login", ["chatgpt"], admin, io().io)
  fake.set.sub = "user-2"
  fake.set.email = "b@example.com"
  fake.set.issuedClientId = "oaiapp_2"
  await runProviderAccountCommand("login", ["chatgpt"], admin, io().io)
  const list = io()
  await runProviderAccountCommand("accounts", ["chatgpt"], admin, list.io)
  expect(list.out.stdout).toContain("  a@example.com (user-1)\n")
  expect(list.out.stdout).toContain("* b@example.com (user-2) · active")

  const use = io()
  await runProviderAccountCommand("accounts", ["chatgpt", "--use", "a@example.com"], admin, use.io)
  expect(use.out.stdout).toContain("Using ChatGPT account a@example.com")
  expect(use.out.stdout).toContain("* a@example.com (user-1) · active")

  const out = io()
  await runProviderAccountCommand("logout", ["chatgpt", "b@example.com"], admin, out.io)
  expect(out.out.stdout).toContain("Signed out of ChatGPT account b@example.com")
  const after = io()
  await runProviderAccountCommand("accounts", ["chatgpt"], admin, after.io)
  expect(after.out.stdout).toContain("b@example.com (user-2) · signed out")

  const all = io()
  await runProviderAccountCommand("logout", ["chatgpt", "--all"], admin, all.io)
  expect(all.out.stdout).toContain("No ChatGPT account is active now")
  const auth = readChatgptAuth(path.join(home, "auth.json"))!
  expect(auth.active).toBeUndefined()
  expect(Object.values(auth.accounts).every((a) => !a.accessToken && !a.refreshToken)).toBe(true)
  expect(auth.clients).toEqual({ "user-1": "oaiapp_1", "user-2": "oaiapp_2" })
})

test("only chatgpt signs in, and wrong arguments are usage errors", async () => {
  const { admin } = setup()
  await expect(runProviderAccountCommand("login", ["openai"], admin, io().io)).rejects.toThrow(
    "does not sign in",
  )
  await expect(runProviderAccountCommand("login", ["chatgpt", "x"], admin, io().io)).rejects.toThrow(
    "unexpected",
  )
  await expect(
    runProviderAccountCommand("logout", ["chatgpt", "a", "--all"], admin, io().io),
  ).rejects.toThrow("unexpected")
})

test("amira provider accounts chatgpt with no sign-in says how to sign in", async () => {
  const { out, io: streams } = io()
  const code = await runProviderAdminCommand(["accounts", "chatgpt"], {
    io: streams,
    home,
    cwd: home,
    env: {},
    chatgpt: chatgpt(),
  })
  expect(code).toBe(0)
  expect(out.stdout).toContain("amira provider login chatgpt")
})

test("a failed sign-in exits 1 with the reason", async () => {
  fake.set.callback = { error: "access_denied" }
  const { out, io: streams } = io()
  const code = await runProviderAdminCommand(["login", "chatgpt"], {
    io: streams,
    home,
    cwd: home,
    env: {},
    chatgpt: chatgpt(),
  })
  expect(code).toBe(1)
  expect(out.stderr).toContain("access was denied")
})

test("startup adds chatgpt only after a sign-in, and a settings provider of that name wins", async () => {
  const args = parseCliArgs([], home, {})
  expect(resolveConfig(args, home).providers.map((p) => p.id)).toEqual([])
  const { admin } = setup()
  await admin.login!("chatgpt")
  const config = resolveConfig(args, home)
  const p = config.providers.find((x) => x.id === "chatgpt")!
  expect(p).toMatchObject({
    dialect: CHATGPT_DIALECT,
    baseUrl: "https://api.openai.com/v1",
    keySource: "oauth",
  })
  expect(p.compat).toEqual({ webSearch: false, compaction: "off" })
  expect(p.models).toEqual([{ id: "gpt-plan-1" }])
  expect(config.apiKeys).toEqual({})
  expect(resolveConfig(args, home, process.platform, { credentials: "omit" }).providers).toEqual([])

  writeFileSync(
    path.join(home, "settings.json"),
    JSON.stringify({ providers: { chatgpt: { dialect: "openai-chat", baseUrl: "http://x/v1" } } }),
  )
  const shadowed = resolveConfig(args, home)
  expect(shadowed.providers.find((x) => x.id === "chatgpt")!.dialect).toBe("openai-chat")
  expect(shadowed.warnings.join("\n")).toContain('provider named "chatgpt"')
})

test("the plan provider is not edited like a keyed one, and its dialect is not offered for new providers", async () => {
  const { admin } = setup()
  await admin.login!("chatgpt")
  expect(admin.dialects()).not.toContain(CHATGPT_DIALECT)
  await expect(admin.setKey("chatgpt", "sk-123456789012")).rejects.toThrow("signs in with ChatGPT")
  await expect(admin.remove("chatgpt", { removeKey: false })).rejects.toThrow("signs in with ChatGPT")
})

test("refused request features are remembered under hashed keys and logged", () => {
  const file = path.join(home, "cache", "provider-capabilities.json")
  const lines: string[] = []
  const memory = fileCapabilityMemory(file, (l) => lines.push(l))
  memory.disable("chatgpt\nuser-1\ngpt-x", "reasoning", "not supported")
  memory.disable("chatgpt\nuser-1\ngpt-x", "reasoning", "again")
  expect(fileCapabilityMemory(file).disabled("chatgpt\nuser-1\ngpt-x")).toEqual(["reasoning"])
  expect(fileCapabilityMemory(file).disabled("chatgpt\nuser-2\ngpt-x")).toEqual([])
  expect(readFileSync(file, "utf8")).not.toContain("user-1")
  expect(lines[0]).toBe('chatgpt/gpt-x: left out "reasoning" after the provider refused it: not supported')
})
