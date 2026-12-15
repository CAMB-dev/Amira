/** A local stand-in for OpenAI's auth server, for Sign in with ChatGPT tests. Never the real one. */

export interface FakeAuthOptions {
  /** Scope the token endpoint grants. */
  scope?: string
  sub?: string
  email?: string
}

export interface FakeAuth {
  issuer: string
  /** Every request, form fields included. */
  requests: { path: string; query: URLSearchParams; form: URLSearchParams }[]
  /** Change what the next requests get. */
  set: {
    sub: string
    email: string | undefined
    scope: string
    /** Issued client id returned by a registration. */
    issuedClientId: string
    /** Mutate the ID token's claims before signing. */
    claims: (c: Record<string, unknown>) => Record<string, unknown>
    /** Mutate the ID token's header before signing. */
    header: (h: Record<string, unknown>) => Record<string, unknown>
    /** The key id the n-th key set request (from 0) lists the signing key under. */
    jwksKid: (n: number) => string
    /** Callback parameters instead of a code (e.g. { error: "access_denied" }). */
    callback?: Record<string, string>
    /** The token endpoint answers this status and error code to refresh grants. */
    refreshError?: { status: number; error: string }
    /** The token endpoint answers this to code exchanges. */
    exchangeError?: { status: number; error: string }
    /** Status the revocation endpoint answers. */
    revokeStatus: number
    /** The token endpoint holds refresh answers this long (ms), to abort or race them. */
    refreshDelayMs: number
    /** Sign with another key (bad signature). */
    wrongKey: boolean
    /** Drop the callback's client_id (a re-authorization does that). */
    omitClientId: boolean
    /** Return this client_id in the callback whatever was asked. */
    callbackClientId?: string
  }
  refreshes: number
  jwksRequests: number
  close(): void
}

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url")

export async function fakeAuthServer(opts: FakeAuthOptions = {}): Promise<FakeAuth> {
  const keyPair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair
  const other = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair
  const jwk = (await crypto.subtle.exportKey("jwk", keyPair.publicKey)) as Record<string, unknown>
  const codes = new Map<string, { clientId: string; nonce: string; challenge: string; redirect: string }>()
  // Every refresh rotates: a refresh token works once, like OpenAI's.
  const spent = new Set<string>()
  let counter = 0
  const fake: FakeAuth = {
    issuer: "",
    requests: [],
    set: {
      sub: opts.sub ?? "user-1",
      email: opts.email ?? "a@example.com",
      scope: opts.scope ?? "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
      issuedClientId: "oaiapp_1",
      claims: (c) => c,
      header: (h) => h,
      jwksKid: () => "k1",
      revokeStatus: 200,
      refreshDelayMs: 0,
      wrongKey: false,
      omitClientId: false,
    },
    refreshes: 0,
    jwksRequests: 0,
    close: () => server.stop(true),
  }
  const sign = async (claims: Record<string, unknown>) => {
    const h = b64(fake.set.header({ alg: "RS256", kid: "k1", typ: "JWT" }))
    const p = b64(fake.set.claims(claims))
    const sig = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      fake.set.wrongKey ? other.privateKey : keyPair.privateKey,
      new TextEncoder().encode(`${h}.${p}`),
    )
    return `${h}.${p}.${Buffer.from(sig).toString("base64url")}`
  }
  const json = (v: unknown, status = 200) =>
    new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } })
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      const form = req.method === "POST" ? new URLSearchParams(await req.text()) : new URLSearchParams()
      fake.requests.push({ path: url.pathname, query: url.searchParams, form })
      const issuer = fake.issuer
      switch (url.pathname) {
        case "/.well-known/openid-configuration":
          return json({
            issuer,
            authorization_endpoint: `${issuer}/api/accounts/authorize`,
            token_endpoint: `${issuer}/api/accounts/oauth/token`,
            revocation_endpoint: `${issuer}/api/accounts/oauth/revoke`,
            jwks_uri: `${issuer}/.well-known/jwks.json`,
          })
        case "/.well-known/jwks.json":
          return json({
            keys: [{ ...jwk, kid: fake.set.jwksKid(fake.jwksRequests++), alg: "RS256", use: "sig" }],
          })
        case "/api/accounts/authorize": {
          const q = url.searchParams
          const redirect = q.get("redirect_uri")!
          const back = new URL(redirect)
          back.searchParams.set("state", q.get("state") ?? "")
          if (fake.set.callback) {
            for (const [k, v] of Object.entries(fake.set.callback)) back.searchParams.set(k, v)
          } else {
            const asked = q.get("client_id")!
            const clientId = asked === "dynamic_agent_client" ? fake.set.issuedClientId : asked
            const code = `code-${++counter}`
            codes.set(code, {
              clientId,
              nonce: q.get("nonce") ?? "",
              challenge: q.get("code_challenge") ?? "",
              redirect,
            })
            back.searchParams.set("code", code)
            const returned = fake.set.callbackClientId ?? clientId
            if (!fake.set.omitClientId) back.searchParams.set("client_id", returned)
          }
          return Response.redirect(back.toString(), 302)
        }
        case "/api/accounts/oauth/token": {
          const grant = form.get("grant_type")
          if (grant === "authorization_code") {
            if (fake.set.exchangeError)
              return json({ error: fake.set.exchangeError.error }, fake.set.exchangeError.status)
            const c = codes.get(form.get("code") ?? "")
            if (!c || c.clientId !== form.get("client_id") || c.redirect !== form.get("redirect_uri"))
              return json({ error: "invalid_grant" }, 400)
            const digest = await crypto.subtle.digest(
              "SHA-256",
              new TextEncoder().encode(form.get("code_verifier") ?? ""),
            )
            if (Buffer.from(digest).toString("base64url") !== c.challenge)
              return json({ error: "invalid_grant" }, 400)
            codes.delete(form.get("code")!)
            const now = Math.floor(Date.now() / 1000)
            return json({
              access_token: `at-${++counter}`,
              refresh_token: `rt-${counter}`,
              id_token: await sign({
                iss: issuer,
                sub: fake.set.sub,
                aud: c.clientId,
                nonce: c.nonce,
                ...(fake.set.email ? { email: fake.set.email } : {}),
                name: "A User",
                iat: now,
                exp: now + 3600,
              }),
              token_type: "Bearer",
              expires_in: 3600,
              scope: fake.set.scope,
              earliest_refresh_at: 123,
            })
          }
          if (grant === "refresh_token") {
            fake.refreshes++
            if (fake.set.refreshDelayMs) await Bun.sleep(fake.set.refreshDelayMs)
            const used = form.get("refresh_token") ?? ""
            if (spent.has(used)) return json({ error: "refresh_token_reused" }, 400)
            spent.add(used)
            if (fake.set.refreshError) {
              const { status, error } = fake.set.refreshError
              // An error with no OAuth code is an HTML page, as a proxy would send.
              return error
                ? json({ error }, status)
                : new Response("<html>bad gateway</html>", {
                    status,
                    headers: { "content-type": "text/html" },
                  })
            }
            return json({
              access_token: `at-r${++counter}`,
              refresh_token: `rt-r${counter}`,
              token_type: "Bearer",
              expires_in: 3600,
              scope: fake.set.scope,
            })
          }
          return json({ error: "unsupported_grant_type" }, 400)
        }
        case "/api/accounts/oauth/revoke":
          return new Response(null, { status: fake.set.revokeStatus })
      }
      return new Response("not found", { status: 404 })
    },
  })
  fake.issuer = `http://127.0.0.1:${server.port}`
  return fake
}

/** A "browser" that follows the authorization URL to the loopback callback. */
export function fakeBrowser(): { open: (url: string) => Promise<void>; opened: string[] } {
  const opened: string[] = []
  return {
    opened,
    open: async (url) => {
      opened.push(url)
      // Leaves the redirect chain to the loopback listener, like a browser would.
      await fetch(url)
        .then((r) => r.text())
        .catch(() => {})
    },
  }
}
