import { afterEach, beforeEach, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { ProviderAuthError } from "@amira/ai"
import { ChatgptAccounts } from "../src/chatgpt/accounts.ts"
import { ChatgptOAuth, pkce, redactAuthUrl, s256 } from "../src/chatgpt/oauth.ts"
import { readChatgptAuth, updateChatgptAuth } from "../src/chatgpt/store.ts"
import { loadAuth } from "../src/config/auth.ts"
import { setAuthKey } from "../src/config/write.ts"
import { type FakeAuth, fakeAuthServer, fakeBrowser } from "./chatgpt-fake.ts"

let dir: string
let file: string
let fake: FakeAuth

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "amira-chatgpt-"))
  file = path.join(dir, "auth.json")
  fake = await fakeAuthServer()
})
afterEach(() => {
  fake.close()
  rmSync(dir, { recursive: true, force: true })
})

const accounts = (now?: () => number) =>
  new ChatgptAccounts({ file, issuer: fake.issuer, ...(now ? { now } : {}) })

async function login(a = accounts(), account?: string) {
  const browser = fakeBrowser()
  const printed: string[] = []
  const result = await a.login({
    ...(account ? { account } : {}),
    openUrl: browser.open,
    onUrl: (u) => printed.push(u),
    timeoutMs: 10_000,
  })
  return { result, browser, printed }
}

test("PKCE challenges are the unpadded base64url SHA-256 of the verifier", async () => {
  const { verifier, challenge } = await pkce()
  expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/)
  expect(challenge).toBe(await s256(verifier))
  expect(challenge).not.toContain("=")
  expect(challenge).toBe(createHash("sha256").update(verifier).digest("base64url"))
})

test("first sign-in registers Amira, checks the ID token and stores the account as active", async () => {
  const { result, browser } = await login()
  const auth = new URL(browser.opened[0]!)
  const q = auth.searchParams
  expect(auth.pathname).toBe("/api/accounts/authorize")
  expect(q.get("client_id")).toBe("dynamic_agent_client")
  expect(q.get("agent_name_hint")).toBe("Amira")
  expect(q.get("ext_agent_host_id")).toMatch(/^urn:uuid:[0-9a-f-]{36}$/)
  expect(q.get("scope")).toBe("openid profile email offline_access resource.invoke chatgpt.tokens.use.direct")
  expect(q.get("resource")).toBe("https://api.openai.com/v1")
  expect(q.get("response_type")).toBe("code")
  expect(q.get("code_challenge_method")).toBe("S256")
  expect(q.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/)
  expect(q.get("login_hint")).toBeNull()
  expect(q.get("id_token_hint")).toBeNull()
  const exchange = fake.requests.find((r) => r.form.get("grant_type") === "authorization_code")!
  expect(exchange.form.get("client_id")).toBe("oaiapp_1")
  expect(exchange.form.get("redirect_uri")).toBe(q.get("redirect_uri"))
  expect(exchange.form.get("resource")).toBe("https://api.openai.com/v1")
  expect(exchange.form.has("client_secret")).toBe(false)
  expect(result.firstUse).toBe(true)
  expect(result.account).toEqual({
    id: "user-1",
    email: "a@example.com",
    name: "A User",
    active: true,
    signedOut: false,
  })
  const stored = readChatgptAuth(file)!
  expect(stored.active).toBe("user-1")
  expect(stored.clients).toEqual({ "user-1": "oaiapp_1" })
  expect(stored.pending).toBeUndefined()
  expect(stored.accounts["user-1"]).toMatchObject({
    clientId: "oaiapp_1",
    email: "a@example.com",
    scope: expect.stringContaining("chatgpt.tokens.use.direct"),
    earliestRefreshAt: 123,
  })
  expect(stored.accounts["user-1"]!.accessToken).toBeString()
  // API keys in the same file keep working.
  expect(loadAuth(file).keys).toEqual({})
  if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600)
})

test("signing in again uses the saved client, hints and the same host id, without a name hint", async () => {
  const a = accounts()
  await login(a)
  const hostId = readChatgptAuth(file)!.hostId
  await a.noticeShown("user-1")
  fake.set.omitClientId = true
  const { result, browser, printed } = await login(a, "a@example.com")
  const q = new URL(browser.opened[0]!).searchParams
  expect(q.get("client_id")).toBe("oaiapp_1")
  expect(q.get("agent_name_hint")).toBeNull()
  expect(q.get("ext_agent_host_id")).toBe(hostId)
  expect(q.get("login_hint")).toBe("a@example.com")
  expect(q.get("id_token_hint")).toBeString()
  // The printed fallback never shows the hint.
  expect(printed[0]).toContain("id_token_hint=[redacted]")
  expect(printed[0]).not.toContain(q.get("id_token_hint")!)
  expect(result.firstUse).toBe(false)
})

test("redactAuthUrl masks only the id_token_hint", () => {
  expect(redactAuthUrl("https://x/a?client_id=c&id_token_hint=eyJ.x.y&state=s")).toBe(
    "https://x/a?client_id=c&id_token_hint=[redacted]&state=s",
  )
})

test.each([
  ["a state mismatch", () => (fake.set.callback = { state: "other", code: "c" }), "state"],
  ["an error in the callback", () => (fake.set.callback = { error: "access_denied" }), "denied"],
  ["a different client id", () => (fake.set.callbackClientId = "oaiapp_other"), "different client"],
])("rejects %s and saves no tokens", async (_name, arrange, words) => {
  const a = accounts()
  await login(a)
  arrange()
  await expect(login(a, "user-1")).rejects.toThrow(words)
})

test("a registration whose callback has no client id did not finish", async () => {
  fake.set.omitClientId = true
  await expect(login()).rejects.toThrow("registration did not finish")
  expect(readChatgptAuth(file)?.accounts ?? {}).toEqual({})
})

test.each([
  ["nonce", (c: Record<string, unknown>) => ({ ...c, nonce: "x" }), "nonce"],
  ["audience", (c: Record<string, unknown>) => ({ ...c, aud: "oaiapp_other" }), "audience"],
  ["issuer", (c: Record<string, unknown>) => ({ ...c, iss: "https://evil" }), "issuer"],
  ["expiry", (c: Record<string, unknown>) => ({ ...c, exp: 1000 }), "expired"],
])("an ID token with a bad %s is refused", async (_n, claims, words) => {
  fake.set.claims = claims
  await expect(login()).rejects.toThrow(words)
  expect(readChatgptAuth(file)!.accounts).toEqual({})
})

test("an ID token signed with another key is refused", async () => {
  fake.set.wrongKey = true
  await expect(login()).rejects.toThrow("bad signature")
})

test("without plan usage scope the sign-in fails, keeps the registration and saves no tokens", async () => {
  fake.set.scope = "openid profile email offline_access"
  await expect(login()).rejects.toThrow("Plus or Pro")
  const stored = readChatgptAuth(file)!
  expect(stored.accounts).toEqual({})
  expect(stored.clients).toEqual({ "user-1": "oaiapp_1" })
})

test("a failed exchange keeps the issued client to sign in with next time", async () => {
  fake.set.exchangeError = { status: 400, error: "invalid_grant" }
  await expect(login()).rejects.toThrow("invalid_grant")
  expect(readChatgptAuth(file)!.pending).toBe("oaiapp_1")
  fake.set.exchangeError = undefined
  const { browser } = await login()
  expect(new URL(browser.opened[0]!).searchParams.get("client_id")).toBe("oaiapp_1")
  expect(readChatgptAuth(file)!.pending).toBeUndefined()
})

test("times out and can be cancelled", async () => {
  const a = accounts()
  await expect(a.login({ openUrl: () => {}, timeoutMs: 50 })).rejects.toThrow("timed out")
  const controller = new AbortController()
  const pending = a.login({ openUrl: () => controller.abort(), timeoutMs: 10_000, signal: controller.signal })
  await expect(pending).rejects.toThrow("cancelled")
})

test("tokens near expiry are refreshed first, without scope, and the rotated token is stored", async () => {
  let now = Date.now()
  const a = accounts(() => now)
  await login(a)
  const first = readChatgptAuth(file)!.accounts["user-1"]!
  expect(await a.token()).toBe(first.accessToken!)
  expect(fake.refreshes).toBe(0)
  now += 56 * 60_000
  const token = await a.token()
  expect(token).not.toBe(first.accessToken)
  const refresh = fake.requests.find((r) => r.form.get("grant_type") === "refresh_token")!
  expect(refresh.form.get("client_id")).toBe("oaiapp_1")
  expect(refresh.form.get("refresh_token")).toBe(first.refreshToken!)
  expect(refresh.form.get("resource")).toBe("https://api.openai.com/v1")
  expect(refresh.form.has("scope")).toBe(false)
  const after = readChatgptAuth(file)!.accounts["user-1"]!
  expect(after.accessToken).toBe(token)
  expect(after.refreshToken).not.toBe(first.refreshToken)
})

test("concurrent requests in one process share one refresh", async () => {
  let now = Date.now()
  const a = accounts(() => now)
  await login(a)
  now += 58 * 60_000
  const tokens = await Promise.all([a.token(), a.token(), a.token()])
  expect(new Set(tokens).size).toBe(1)
  expect(fake.refreshes).toBe(1)
})

test("another process's refresh is used instead of refreshing again", async () => {
  let now = Date.now()
  const a = accounts(() => now)
  const b = accounts(() => now)
  await login(a)
  now += 58 * 60_000
  const fromB = await b.token()
  // a's view of the file is the same file: it re-reads under the lock and finds b's token fresh.
  expect(await a.token()).toBe(fromB)
  expect(fake.refreshes).toBe(1)
})

test("two refreshers racing for the machine-wide lock refresh once", async () => {
  let now = Date.now()
  const a = accounts(() => now)
  const b = accounts(() => now)
  await login(a)
  now += 58 * 60_000
  const [x, y] = await Promise.all([a.token(), b.token()])
  expect(x).toBe(y)
  expect(fake.refreshes).toBe(1)
})

test("a forced refresh after a rejected token refreshes even when the token looks fresh", async () => {
  const a = accounts()
  await login(a)
  const before = await a.token()
  const after = await a.token({ force: true })
  expect(after).not.toBe(before)
  expect(fake.refreshes).toBe(1)
})

test("a refused refresh marks the account signed out and says to sign in again", async () => {
  let now = Date.now()
  const a = accounts(() => now)
  await login(a)
  now += 58 * 60_000
  fake.set.refreshError = { status: 400, error: "invalid_grant" }
  const err = await a.token().catch((e) => e)
  expect(err).toBeInstanceOf(ProviderAuthError)
  expect(err.code).toBe("chatgpt_signed_out")
  expect(err.message).toContain("amira provider login chatgpt")
  const stored = readChatgptAuth(file)!.accounts["user-1"]!
  expect(stored.signedOut).toBe(true)
  expect(stored.refreshToken).toBeUndefined()
  expect(a.list()[0]!.signedOut).toBe(true)
  expect(a.providerAuth().ready()).toBe(false)
})

test("a server error while refreshing keeps the sign-in and may be retried", async () => {
  let now = Date.now()
  const a = accounts(() => now)
  await login(a)
  now += 58 * 60_000
  fake.set.refreshError = { status: 503, error: "unavailable" }
  const err = await a.token().catch((e) => e)
  expect(err.retryable).toBe(true)
  expect(readChatgptAuth(file)!.accounts["user-1"]!.signedOut).toBeUndefined()
})

test("rejected() marks the active account signed out", async () => {
  const a = accounts()
  await login(a)
  await a.providerAuth().rejected?.()
  expect(a.list()[0]!.signedOut).toBe(true)
  await expect(a.token()).rejects.toThrow("no longer works")
})

test("several accounts: switching and signing out one keeps the other", async () => {
  const a = accounts()
  await login(a)
  fake.set.sub = "user-2"
  fake.set.email = "b@example.com"
  fake.set.issuedClientId = "oaiapp_2"
  const second = await login(a)
  expect(second.result.account.active).toBe(true)
  expect(a.list().map((x) => [x.email, x.active])).toEqual([
    ["a@example.com", false],
    ["b@example.com", true],
  ])
  await a.use("a@example.com")
  expect(a.active()!.id).toBe("user-1")
  expect(a.providerAuth().account?.()).toBe("user-1")
  const out = await a.logout("b@example.com")
  expect(out.unconfirmed).toEqual([])
  const revoke = fake.requests.find((r) => r.path === "/api/accounts/oauth/revoke")!
  expect(revoke.form.get("token_type_hint")).toBe("refresh_token")
  expect(revoke.form.get("client_id")).toBe("oaiapp_2")
  const stored = readChatgptAuth(file)!
  expect(stored.active).toBe("user-1")
  expect(stored.accounts["user-2"]!.refreshToken).toBeUndefined()
  expect(stored.accounts["user-2"]!.idToken).toBeUndefined()
  expect(stored.clients["user-2"]).toBe("oaiapp_2")
})

test("signing out the active account leaves none active, and a failed revocation still clears tokens", async () => {
  const a = accounts()
  await login(a)
  const hostId = readChatgptAuth(file)!.hostId
  fake.set.revokeStatus = 400
  const out = await a.logout(undefined, { all: true })
  expect(out.unconfirmed.length).toBe(1)
  const stored = readChatgptAuth(file)!
  expect(stored.active).toBeUndefined()
  expect(stored.hostId).toBe(hostId)
  expect(stored.accounts["user-1"]!.accessToken).toBeUndefined()
  await expect(a.token()).rejects.toThrow("Not signed in")
})

test("api_key entries and the ChatGPT entry live side by side", async () => {
  setAuthKey(file, "deepseek", "sk-1")
  await login()
  expect(loadAuth(file)).toEqual({ keys: { deepseek: "sk-1" }, warnings: [] })
  setAuthKey(file, "deepseek", "sk-2")
  expect(readChatgptAuth(file)!.active).toBe("user-1")
  expect(() => setAuthKey(file, "chatgpt", "sk-x")).toThrow("unsupported type")
})

test("a damaged ChatGPT entry is reported and never overwritten", async () => {
  writeFileSync(file, JSON.stringify({ chatgpt: { type: "api_key", apiKey: "x" } }))
  expect(() => readChatgptAuth(file)).toThrow("not a ChatGPT sign-in")
  await expect(updateChatgptAuth(file, (x) => x)).rejects.toThrow("not a ChatGPT sign-in")
  expect(JSON.parse(readFileSync(file, "utf8")).chatgpt.type).toBe("api_key")
  writeFileSync(
    file,
    JSON.stringify({
      chatgpt: { type: "chatgpt_oauth", hostId: "urn:uuid:x", accounts: { u: { email: 1 } } },
    }),
  )
  expect(readChatgptAuth(file)!.accounts).toEqual({})
  expect(accounts().list()).toEqual([])
})

test("discovery must name the issuer it came from", async () => {
  const oauth = new ChatgptOAuth({
    issuer: "https://auth.example",
    fetch: (async () =>
      new Response(
        JSON.stringify({
          issuer: "https://other",
          authorization_endpoint: "a",
          token_endpoint: "t",
          jwks_uri: "j",
        }),
      )) as unknown as typeof fetch,
  })
  await expect(oauth.discovery()).rejects.toThrow("another issuer")
})
