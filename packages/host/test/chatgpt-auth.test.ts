import { afterEach, beforeEach, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { ProviderAuthError } from "@amira/ai"
import { ChatgptAccounts, type ChatgptAccountsOptions } from "../src/chatgpt/accounts.ts"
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

const accounts = (now?: () => number, extra: Partial<ChatgptAccountsOptions> = {}) =>
  new ChatgptAccounts({
    file,
    issuer: fake.issuer,
    allowLoopbackHttp: true,
    ...(now ? { now } : {}),
    ...extra,
  })

async function login(a = accounts(), account?: string, fresh = false) {
  const browser = fakeBrowser()
  const printed: string[] = []
  const result = await a.login({
    ...(account ? { account } : {}),
    ...(fresh ? { new: true } : {}),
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
    id: "oaiapp_1",
    email: "a@example.com",
    name: "A User",
    active: true,
    signedOut: false,
  })
  const stored = readChatgptAuth(file)!
  expect(stored.active).toBe("oaiapp_1")
  expect(stored.pending).toBeUndefined()
  expect(stored.accounts.oaiapp_1).toMatchObject({
    clientId: "oaiapp_1",
    sub: "user-1",
    email: "a@example.com",
    scope: expect.stringContaining("chatgpt.tokens.use.direct"),
    earliestRefreshAt: 123,
  })
  expect(stored.accounts.oaiapp_1!.accessToken).toBeString()
  // API keys in the same file keep working.
  expect(loadAuth(file).keys).toEqual({})
  if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600)
})

test("signing in again uses the saved client, hints and the same host id, without a name hint", async () => {
  const a = accounts()
  await login(a)
  const hostId = readChatgptAuth(file)!.hostId
  await a.noticeShown("oaiapp_1")
  fake.set.omitClientId = true
  const { result, browser, printed } = await login(a, "a@example.com")
  const q = new URL(browser.opened[0]!).searchParams
  expect(q.get("client_id")).toBe("oaiapp_1")
  expect(q.get("agent_name_hint")).toBeNull()
  expect(q.get("ext_agent_host_id")).toBe(hostId)
  expect(q.get("login_hint")).toBe("a@example.com")
  expect(q.get("id_token_hint")).toBeString()
  // The printed fallback leaves the identifying hint out, and still works.
  const shown = new URL(printed[0]!).searchParams
  expect(shown.has("id_token_hint")).toBe(false)
  expect(printed[0]).not.toContain(q.get("id_token_hint")!)
  expect(shown.get("login_hint")).toBe("a@example.com")
  expect(shown.get("state")).toBe(q.get("state"))
  expect(result.firstUse).toBe(false)
})

test("redactAuthUrl masks only the id_token_hint", () => {
  expect(redactAuthUrl("https://x/a?client_id=c&id_token_hint=eyJ.x.y&state=s")).toBe(
    "https://x/a?client_id=c&id_token_hint=[redacted]&state=s",
  )
})

test.each([
  ["an error in the callback", () => (fake.set.callback = { error: "access_denied" }), "denied"],
  ["a different client id", () => (fake.set.callbackClientId = "oaiapp_other"), "different client"],
])("rejects %s and saves no tokens", async (_name, arrange, words) => {
  const a = accounts()
  await login(a)
  arrange()
  await expect(login(a, "oaiapp_1")).rejects.toThrow(words)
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

test("without plan usage scope the sign-in fails, revokes its token, remembers the registration and saves no tokens", async () => {
  fake.set.scope = "openid profile email offline_access"
  await expect(login()).rejects.toThrow("Plus or Pro")
  const stored = readChatgptAuth(file)!
  expect(stored.active).toBeUndefined()
  expect(stored.accounts).toEqual({})
  expect(stored.remembered).toEqual({ oaiapp_1: { clientId: "oaiapp_1", email: "a@example.com" } })
  const revoke = fake.requests.find((r) => r.path === "/api/accounts/oauth/revoke")!
  expect(revoke.form.get("token")).toStartWith("rt-")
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
  const first = readChatgptAuth(file)!.accounts.oaiapp_1!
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
  const after = readChatgptAuth(file)!.accounts.oaiapp_1!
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
  const stored = readChatgptAuth(file)!.accounts.oaiapp_1!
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
  expect(readChatgptAuth(file)!.accounts.oaiapp_1!.signedOut).toBeUndefined()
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
  expect(a.active()!.id).toBe("oaiapp_1")
  expect(a.providerAuth().account?.()).toBe("oaiapp_1")
  const out = await a.logout("b@example.com")
  expect(out.unconfirmed).toEqual([])
  const revoke = fake.requests.find((r) => r.path === "/api/accounts/oauth/revoke")!
  expect(revoke.form.get("token_type_hint")).toBe("refresh_token")
  expect(revoke.form.get("client_id")).toBe("oaiapp_2")
  const stored = readChatgptAuth(file)!
  expect(stored.active).toBe("oaiapp_1")
  // Signed out on purpose: off the list, remembered without tokens.
  expect(stored.accounts.oaiapp_2).toBeUndefined()
  expect(stored.remembered.oaiapp_2).toEqual({
    clientId: "oaiapp_2",
    email: "b@example.com",
    lastSignedInAt: expect.any(Number),
  })
  expect(a.list().map((x) => x.id)).toEqual(["oaiapp_1"])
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
  expect(stored.accounts).toEqual({})
  expect(Object.keys(stored.remembered)).toEqual(["oaiapp_1"])
  await expect(a.token()).rejects.toThrow("Not signed in")
})

test("api_key entries and the ChatGPT entry live side by side", async () => {
  setAuthKey(file, "deepseek", "sk-1")
  await login()
  expect(loadAuth(file)).toEqual({ keys: { deepseek: "sk-1" }, warnings: [] })
  setAuthKey(file, "deepseek", "sk-2")
  expect(readChatgptAuth(file)!.active).toBe("oaiapp_1")
  expect(() => setAuthKey(file, "chatgpt", "sk-x")).toThrow("unsupported type")
  // Removing a provider's key never deletes the sign-ins under the same name.
  expect(() => setAuthKey(file, "chatgpt", undefined)).toThrow("not an API key")
  expect(readChatgptAuth(file)!.active).toBe("oaiapp_1")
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
    allowLoopbackHttp: true,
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

// --- ID token checks ---

test.each([
  ["another algorithm", (h: Record<string, unknown>) => ({ ...h, alg: "HS256" }), "unexpected algorithm"],
  ["no key id", ({ kid: _, ...h }: Record<string, unknown>) => h, "no key id"],
])("an ID token with %s is refused", async (_n, header, words) => {
  fake.set.header = header
  await expect(login()).rejects.toThrow(words)
})

test("an unknown key id fetches the key set again once", async () => {
  fake.set.jwksKid = (n) => (n === 0 ? "old" : "k1")
  await login()
  expect(fake.jwksRequests).toBe(2)
})

test("a key id the key set never lists is refused", async () => {
  fake.set.jwksKid = () => "old"
  await expect(login()).rejects.toThrow("unknown signing key")
  expect(fake.jwksRequests).toBe(2)
})

// --- Loopback listener ---

test("stray, wrong-state and repeated callback requests are refused and the sign-in goes on", async () => {
  const answers: [number, string | null][] = []
  const a = accounts()
  const result = await a.login({
    openUrl: async (url) => {
      const redirect = new URL(new URL(url).searchParams.get("redirect_uri")!)
      const post = await fetch(redirect, { method: "POST" })
      answers.push([post.status, post.headers.get("cache-control")])
      const stale = new URL(redirect)
      stale.searchParams.set("state", "not-this-one")
      stale.searchParams.set("code", "x")
      const wrong = await fetch(stale)
      answers.push([wrong.status, wrong.headers.get("cache-control")])
      await fakeBrowser().open(url)
      const again = await fetch(stale)
      answers.push([again.status, again.headers.get("cache-control")])
    },
    timeoutMs: 10_000,
  })
  expect(result.account.email).toBe("a@example.com")
  expect(answers).toEqual([
    [405, "no-store"],
    [400, "no-store"],
    [400, "no-store"],
  ])
})

test("the listener stops after the sign-in", async () => {
  const { browser } = await login()
  const redirect = new URL(browser.opened[0]!).searchParams.get("redirect_uri")!
  await Bun.sleep(400)
  await expect(fetch(redirect)).rejects.toThrow()
})

test("a network error in the exchange keeps the pending registration", async () => {
  let failing = true
  const a = accounts(undefined, {
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      if (failing && String(url).endsWith("/oauth/token")) throw new Error("connection reset")
      return fetch(url, init)
    }) as typeof fetch,
  })
  await expect(login(a)).rejects.toThrow("connection reset")
  expect(readChatgptAuth(file)!.pending).toBe("oaiapp_1")
  failing = false
  await login(a)
  expect(readChatgptAuth(file)!.accounts.oaiapp_1).toBeDefined()
})

// --- Discovery ---

test("discovery endpoints must be https on the issuer's host", async () => {
  const doc = (over: Record<string, string>) =>
    (async () =>
      new Response(
        JSON.stringify({
          issuer: "https://auth.example",
          authorization_endpoint: "https://auth.example/authorize",
          token_endpoint: "https://auth.example/token",
          jwks_uri: "https://auth.example/jwks",
          ...over,
        }),
      )) as unknown as typeof fetch
  const check = (over: Record<string, string>) =>
    new ChatgptOAuth({ issuer: "https://auth.example", fetch: doc(over) }).discovery()
  await expect(check({})).resolves.toBeDefined()
  await expect(check({ token_endpoint: "http://auth.example/token" })).rejects.toThrow("token_endpoint")
  await expect(check({ jwks_uri: "https://evil.example/jwks" })).rejects.toThrow("jwks_uri")
  await expect(check({ revocation_endpoint: "https://evil.example/revoke" })).rejects.toThrow(
    "revocation_endpoint",
  )
  await expect(
    new ChatgptOAuth({ issuer: "http://127.0.0.1:1", fetch: doc({}) }).discovery(),
  ).rejects.toThrow("https")
})

test("auth server requests give up after their time limit", async () => {
  const oauth = new ChatgptOAuth({
    issuer: "https://auth.example",
    requestTimeoutMs: 50,
    fetch: ((_u: string, init: RequestInit) =>
      new Promise((_r, reject) =>
        init.signal?.addEventListener("abort", () => reject(new Error("timed out"))),
      )) as unknown as typeof fetch,
  })
  await expect(oauth.discovery()).rejects.toThrow("timed out")
})

// --- Refresh ---

test.each([
  ["an OAuth error that is not about the token", { status: 400, error: "invalid_request" }],
  ["an HTML page", { status: 401, error: "" }],
  ["invalid_client", { status: 401, error: "invalid_client" }],
])("a refresh refused with %s keeps the tokens and may be retried", async (_n, refreshError) => {
  let now = Date.now()
  const a = accounts(() => now)
  await login(a)
  now += 58 * 60_000
  fake.set.refreshError = refreshError
  const err = await a.token().catch((e) => e)
  expect(err.retryable).toBe(true)
  expect(readChatgptAuth(file)!.accounts.oaiapp_1!.refreshToken).toBeString()
})

test.each(["invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_reused"])(
  "%s ends the sign-in",
  async (error) => {
    let now = Date.now()
    const a = accounts(() => now)
    await login(a)
    now += 58 * 60_000
    fake.set.refreshError = { status: 400, error }
    const err = await a.token().catch((e) => e)
    expect(err.code).toBe("chatgpt_signed_out")
    expect(err.message).toContain("amira provider login chatgpt a@example.com")
  },
)

test("rotated tokens that cannot be written are kept and used, and written later", async () => {
  let now = Date.now()
  let broken = false
  const a = accounts(() => now, {
    update: async (f, change, o) => {
      if (broken) throw new Error("EPERM: disk says no")
      return updateChatgptAuth(f, change, o)
    },
  })
  await login(a)
  const old = readChatgptAuth(file)!.accounts.oaiapp_1!
  now += 58 * 60_000
  broken = true
  const fresh = await a.token()
  expect(fresh).not.toBe(old.accessToken)
  // auth.json still has the replaced tokens; the newer ones in memory win.
  expect(readChatgptAuth(file)!.accounts.oaiapp_1!.refreshToken).toBe(old.refreshToken!)
  expect(await a.token()).toBe(fresh)
  expect(fake.refreshes).toBe(1)
  // A forced refresh uses the newest refresh token, never the stale one on disk.
  const forced = await a.token({ force: true })
  const sent = fake.requests.filter((r) => r.form.get("grant_type") === "refresh_token")
  expect(sent[1]!.form.get("refresh_token")).not.toBe(old.refreshToken)
  broken = false
  expect(await a.token()).toBe(forced)
  await Bun.sleep(50)
  expect(readChatgptAuth(file)!.accounts.oaiapp_1!.accessToken).toBe(forced)
})

test("a refresh writes nothing back for an account signed out meanwhile", async () => {
  let now = Date.now()
  const a = accounts(() => now)
  await login(a)
  now += 58 * 60_000
  const [token, out] = await Promise.allSettled([a.token(), a.logout()])
  expect(out.status).toBe("fulfilled")
  const stored = readChatgptAuth(file)!
  expect(stored.accounts.oaiapp_1).toBeUndefined()
  expect(JSON.stringify(stored.remembered)).not.toContain("Token")
  if (token.status === "fulfilled") await expect(a.token()).rejects.toThrow()
})

test("token() stops waiting when its signal aborts", async () => {
  const a = accounts()
  await login(a)
  const controller = new AbortController()
  controller.abort()
  await expect(a.token({ force: true, signal: controller.signal })).rejects.toThrow()
  expect(fake.refreshes).toBe(0)
})

test("a rejection of a token that was since replaced does not sign out", async () => {
  const a = accounts()
  const b = accounts()
  await login(a)
  await b.token()
  await a.token({ force: true })
  await b.rejected("oaiapp_1")
  expect(a.list()[0]!.signedOut).toBe(false)
})

test("tokens and rejections are for the account that sent, not the one active now", async () => {
  const a = accounts()
  await login(a)
  fake.set.sub = "user-2"
  fake.set.email = "b@example.com"
  fake.set.issuedClientId = "oaiapp_2"
  await login(a, undefined, true)
  const first = readChatgptAuth(file)!.accounts.oaiapp_1!
  expect(await a.token({ account: "oaiapp_1" })).toBe(first.accessToken!)
  await a.rejected("oaiapp_1")
  expect(a.list().map((x) => [x.id, x.active, x.signedOut])).toEqual([
    ["oaiapp_1", false, true],
    ["oaiapp_2", true, false],
  ])
})

// --- Registrations and signing in again ---

test("a new registration of an account already saved is kept apart from the first", async () => {
  const a = accounts()
  await login(a)
  fake.set.issuedClientId = "oaiapp_9"
  await login(a, undefined, true)
  const stored = readChatgptAuth(file)!
  expect(Object.keys(stored.accounts)).toEqual(["oaiapp_1", "oaiapp_9"])
  expect(stored.accounts.oaiapp_1!.accessToken).toBeString()
  expect(stored.accounts.oaiapp_1!.accessToken).not.toBe(stored.accounts.oaiapp_9!.accessToken)
  expect(a.list().map((x) => [x.id, x.email, x.active])).toEqual([
    ["oaiapp_1", "a@example.com", false],
    ["oaiapp_9", "a@example.com", true],
  ])
})

test("which account a plain sign-in is for", async () => {
  const a = accounts()
  // None saved, or none signed out: a new account.
  expect(a.loginTarget()).toBeUndefined()
  await login(a)
  expect(a.loginTarget()).toBeUndefined()
  // The active one when it is signed out.
  await a.rejected()
  expect(a.loginTarget()?.id).toBe("oaiapp_1")
  const again = await login(a)
  expect(again.browser.opened[0]).toContain("client_id=oaiapp_1")
  expect(again.result.account.signedOut).toBe(false)
  // Otherwise the only signed-out one; with several, a name (or new) is needed.
  fake.set.sub = "user-2"
  fake.set.email = "b@example.com"
  fake.set.issuedClientId = "oaiapp_2"
  await login(a, undefined, true)
  await a.rejected("oaiapp_1")
  expect(a.loginTarget()?.id).toBe("oaiapp_1")
  fake.set.sub = "user-3"
  fake.set.email = "c@example.com"
  fake.set.issuedClientId = "oaiapp_3"
  await login(a, undefined, true)
  await a.rejected("oaiapp_2")
  expect(() => a.loginTarget()).toThrow("several ChatGPT accounts are signed out")
  expect(a.loginTarget({ new: true })).toBeUndefined()
  expect(a.loginTarget({ account: "oaiapp_2" })?.id).toBe("oaiapp_2")
})

test("signing in again as a different account revokes what it got and keeps the saved one", async () => {
  const a = accounts()
  await login(a)
  await a.rejected()
  fake.set.sub = "someone-else"
  await expect(login(a)).rejects.toThrow("different ChatGPT account")
  expect(fake.requests.some((r) => r.path === "/api/accounts/oauth/revoke")).toBe(true)
  expect(readChatgptAuth(file)!.accounts.oaiapp_1!.sub).toBe("user-1")
})

test("auth.json is parsed again only when it changes", async () => {
  const a = accounts()
  await login(a)
  const first = a.read()
  expect(a.read()).toBe(first)
  const raw = JSON.parse(readFileSync(file, "utf8"))
  raw.chatgpt.active = undefined
  writeFileSync(file, `${JSON.stringify(raw)}\n\n`)
  expect(a.read()).not.toBe(first)
  expect(a.read()!.active).toBeUndefined()
})

test("an older token save never lands after a newer refresh's", async () => {
  let now = Date.now()
  const a = accounts(() => now)
  await login(a)
  now += 58 * 60_000
  // A folder where the atomic write puts its temporary file: every write fails until removed.
  const tmp = `${file}.${process.pid}.tmp`
  mkdirSync(tmp)
  const first = a.token()
  await Bun.sleep(200)
  const forced = a.token({ force: true })
  await Bun.sleep(1000)
  rmSync(tmp, { recursive: true })
  await first
  const newest = await forced
  const sent = fake.requests.filter((r) => r.form.get("grant_type") === "refresh_token")
  expect(sent.length).toBe(2)
  const stored = readChatgptAuth(file)!.accounts.oaiapp_1!
  expect(stored.accessToken).toBe(newest)
  // The refresh token on disk is the newest: not the one either refresh sent (both are spent).
  expect(sent.map((r) => r.form.get("refresh_token"))).not.toContain(stored.refreshToken)
  expect(await accounts(() => now).token()).toBe(newest)
  // And it still works: the fake refuses a spent refresh token, as OpenAI does.
  await expect(accounts(() => now).token({ force: true })).resolves.toBeString()
})

test("one caller giving up does not cancel a refresh others share, and its tokens are kept", async () => {
  let now = Date.now()
  const a = accounts(() => now)
  await login(a)
  now += 58 * 60_000
  // The answer is held back, so the abort comes while the server is rotating the token.
  fake.set.refreshDelayMs = 300
  const controller = new AbortController()
  const quitter = a.token({ signal: controller.signal })
  const waiter = a.token()
  await Bun.sleep(100)
  controller.abort()
  await expect(quitter).rejects.toThrow()
  const token = await waiter
  expect(fake.refreshes).toBe(1)
  expect(readChatgptAuth(file)!.accounts.oaiapp_1!.accessToken).toBe(token)
})

test("a write or rename that fails for a moment is tried again; a damaged file is not", async () => {
  await login()
  // Windows refuses to replace a read-only file (the rename step); elsewhere a read-only
  // folder refuses the temporary file.
  const blocked = process.platform === "win32" ? file : dir
  const { chmodSync } = await import("node:fs")
  chmodSync(blocked, process.platform === "win32" ? 0o444 : 0o555)
  setTimeout(() => chmodSync(blocked, process.platform === "win32" ? 0o644 : 0o755), 300)
  const out = await updateChatgptAuth(file, (x) => ({ ...x, active: undefined }), { retryAll: true })
  expect(out.active).toBeUndefined()
  expect(readChatgptAuth(file)!.active).toBeUndefined()
  writeFileSync(file, "{ not json")
  const started = Date.now()
  await expect(updateChatgptAuth(file, (x) => x, { retryAll: true })).rejects.toThrow()
  expect(Date.now() - started).toBeLessThan(500)
})

test("a rejection compares the token that was refused", async () => {
  const a = accounts()
  await login(a)
  const current = readChatgptAuth(file)!.accounts.oaiapp_1!.accessToken!
  await a.rejected("oaiapp_1", "some-older-token")
  expect(a.list()[0]!.signedOut).toBe(false)
  await a.providerAuth().rejected?.("oaiapp_1", current)
  expect(a.list()[0]!.signedOut).toBe(true)
})

const revoked = () =>
  fake.requests.filter((r) => r.path === "/api/accounts/oauth/revoke").map((r) => r.form.get("token"))

test("an ID token that fails its checks gives the just-issued refresh token back", async () => {
  fake.set.claims = (c) => ({ ...c, nonce: "x" })
  await expect(login()).rejects.toThrow("nonce")
  expect(revoked()).toEqual([expect.stringMatching(/^rt-/)])
})

test("a sign-in whose tokens cannot be saved gives them back", async () => {
  const a = accounts(undefined, {
    update: (f, change, o) =>
      updateChatgptAuth(
        f,
        (cur) => {
          const next = change(cur)
          if (Object.values(next.accounts).some((x) => x.accessToken)) throw new Error("disk full")
          return next
        },
        o,
      ),
  })
  await expect(login(a)).rejects.toThrow("disk full")
  expect(revoked()).toEqual([expect.stringMatching(/^rt-/)])
  expect(readChatgptAuth(file)?.accounts ?? {}).toEqual({})
})

// --- Signing out on purpose, remembered registrations and leftovers ---

const authorizeRequests = () => fake.requests.filter((r) => r.path === "/api/accounts/authorize")

test("signing out and in again lists the account once and reuses its client id", async () => {
  const a = accounts()
  await login(a)
  await a.noticeShown("oaiapp_1")
  await a.logout()
  expect(a.list()).toEqual([])
  expect(a.remembered()).toEqual([
    { id: "oaiapp_1", email: "a@example.com", lastSignedInAt: expect.any(Number) },
  ])
  // A new registration would get another client id.
  fake.set.issuedClientId = "oaiapp_new"
  const { result } = await login(a)
  const q = authorizeRequests().at(-1)!.query
  expect(q.get("client_id")).toBe("oaiapp_1")
  expect(q.get("login_hint")).toBe("a@example.com")
  expect(q.get("id_token_hint")).toBeNull()
  expect(authorizeRequests().filter((r) => r.query.get("client_id") === "dynamic_agent_client")).toHaveLength(
    1,
  )
  expect(result.account).toMatchObject({ id: "oaiapp_1", active: true, signedOut: false })
  expect(result.firstUse).toBe(false)
  expect(a.list().map((x) => [x.id, x.signedOut])).toEqual([["oaiapp_1", false]])
  expect(a.remembered()).toEqual([])
  expect(readChatgptAuth(file)!.accounts.oaiapp_1!.signedInAt).toBeNumber()
})

test("a new registration of the same email drops tokenless leftovers, never live ones", async () => {
  const a = accounts()
  await login(a)
  await a.logout()
  fake.set.issuedClientId = "oaiapp_2"
  fake.set.sub = "pairwise-2"
  // A registration signed out of on purpose, with the same email: dropped.
  await login(a, undefined, true)
  expect(a.list().map((x) => x.id)).toEqual(["oaiapp_2"])
  expect(a.remembered()).toEqual([])
  // One whose sign-in was refused, with the same email (any case): dropped too.
  await a.rejected("oaiapp_2")
  expect(a.list().map((x) => [x.id, x.signedOut])).toEqual([["oaiapp_2", true]])
  fake.set.issuedClientId = "oaiapp_3"
  fake.set.sub = "pairwise-3"
  fake.set.email = "A@Example.com"
  await login(a, undefined, true)
  expect(a.list().map((x) => [x.id, x.active, x.signedOut])).toEqual([["oaiapp_3", true, false]])
  expect(a.remembered()).toEqual([])
  // Another workspace of the same email, signed in: both stay.
  fake.set.issuedClientId = "oaiapp_4"
  fake.set.sub = "pairwise-4"
  await login(a, undefined, true)
  expect(a.list().map((x) => [x.id, x.signedOut])).toEqual([
    ["oaiapp_3", false],
    ["oaiapp_4", false],
  ])
})

test("a refused sign-in stays listed as signed out and signs in again with its client", async () => {
  const a = accounts()
  await login(a)
  await a.rejected()
  expect(a.list()).toEqual([
    { id: "oaiapp_1", email: "a@example.com", name: "A User", active: true, signedOut: true },
  ])
  expect(a.remembered()).toEqual([])
  fake.set.issuedClientId = "oaiapp_new"
  const { result } = await login(a)
  expect(authorizeRequests().at(-1)!.query.get("client_id")).toBe("oaiapp_1")
  expect(result.account).toMatchObject({ id: "oaiapp_1", signedOut: false })
})

test("auth.json written by an earlier sign-out and sign-in is cleaned up when read", async () => {
  // The shape seen in practice: one person, two registrations with different subjects.
  writeFileSync(
    file,
    JSON.stringify({
      chatgpt: {
        type: "chatgpt_oauth",
        hostId: "urn:uuid:00000000-0000-4000-8000-000000000000",
        active: "oaiapp_new",
        accounts: {
          oaiapp_old: {
            clientId: "oaiapp_old",
            sub: "sub-old",
            email: "Person@example.com",
            name: "P",
            signedOut: true,
            noticeShown: true,
          },
          oaiapp_new: {
            clientId: "oaiapp_new",
            sub: "sub-new",
            email: "person@example.com",
            accessToken: "at",
            refreshToken: "rt",
            expiresAt: Date.now() + 3_600_000,
          },
          oaiapp_other: { clientId: "oaiapp_other", sub: "sub-x", email: "x@example.com", signedOut: true },
        },
      },
    }),
  )
  const a = accounts()
  expect(a.list().map((x) => [x.id, x.active, x.signedOut])).toEqual([
    ["oaiapp_new", true, false],
    ["oaiapp_other", false, true],
  ])
  expect(a.remembered()).toEqual([{ id: "oaiapp_old", email: "Person@example.com" }])
  // The next write keeps it that way.
  await a.noticeShown("oaiapp_new")
  const raw = JSON.parse(readFileSync(file, "utf8")).chatgpt
  expect(Object.keys(raw.accounts)).toEqual(["oaiapp_new", "oaiapp_other"])
  expect(raw.remembered).toEqual({
    oaiapp_old: { clientId: "oaiapp_old", email: "Person@example.com", noticeShown: true },
  })
})

test("a sign-in names remembered registrations by email or id; a plain one reuses the only one", async () => {
  const a = accounts()
  await login(a)
  fake.set.sub = "user-2"
  fake.set.email = "b@example.com"
  fake.set.issuedClientId = "oaiapp_2"
  await login(a, undefined, true)
  await a.logout("a@example.com")
  expect(a.loginTarget({ account: "A@EXAMPLE.COM" })).toEqual({
    id: "oaiapp_1",
    email: "a@example.com",
    remembered: true,
  })
  expect(a.loginTarget({ account: "oaiapp_1" })?.remembered).toBe(true)
  expect(a.loginTarget({ account: "b@example.com" })).toEqual({
    id: "oaiapp_2",
    email: "b@example.com",
    remembered: false,
  })
  expect(() => a.loginTarget({ account: "c@example.com" })).toThrow(
    "signed out earlier: a@example.com (oaiapp_1)",
  )
  // Nothing signed out and one remembered: that one; with new, none.
  expect(a.loginTarget()?.id).toBe("oaiapp_1")
  expect(a.loginTarget({ new: true })).toBeUndefined()
  // With two remembered a plain sign-in registers anew.
  await a.logout("b@example.com")
  expect(a.loginTarget()).toBeUndefined()
  fake.set.sub = "user-1"
  fake.set.email = "a@example.com"
  const { browser } = await login(a, "a@example.com")
  expect(new URL(browser.opened[0]!).searchParams.get("client_id")).toBe("oaiapp_1")
  expect(a.list().map((x) => x.id)).toEqual(["oaiapp_1"])
  expect(a.remembered().map((r) => r.id)).toEqual(["oaiapp_2"])
})

test("a remembered registration the server refuses is forgotten", async () => {
  const a = accounts()
  await login(a)
  await a.logout()
  fake.set.callback = { error: "invalid_client" }
  await expect(login(a)).rejects.toThrow()
  expect(a.remembered()).toEqual([])
})
