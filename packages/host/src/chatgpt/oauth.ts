/**
 * Sign in with ChatGPT for open-source apps (OpenAI's "ChatGPT plan usage" flow): OAuth 2.0
 * authorization code with PKCE through the system browser and a 127.0.0.1 loopback callback,
 * dynamic client registration inside the authorization request, ID token checks against the
 * published keys, token refresh and revocation. Endpoints come from the issuer's discovery
 * document. Tokens never appear in URLs, messages or logs.
 */

/** OpenAI's issuer; tests point a fake server's URL here instead. */
export const CHATGPT_ISSUER = "https://auth.openai.com"
/** The API the plan's tokens are for (the `resource` of every grant). */
export const CHATGPT_RESOURCE = "https://api.openai.com/v1"
/** Identity scopes, then plan usage scopes. */
export const CHATGPT_SCOPES = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct"
/** The scope without which an account cannot use its plan here. */
export const CHATGPT_PLAN_SCOPE = "chatgpt.tokens.use.direct"
/** The client id that registers this app for an account in the browser; never saved or used to exchange. */
export const DYNAMIC_CLIENT = "dynamic_agent_client"
/** The app's name as the user is asked to approve it. */
export const AGENT_NAME = "Amira"
export const CALLBACK_PATH = "/auth/callback"
export const LOGIN_TIMEOUT_MS = 5 * 60_000
/** How long one request to the auth server may take. */
export const AUTH_REQUEST_TIMEOUT_MS = 20_000

/**
 * Refresh errors that mean the refresh token is gone for good (sign in again). Anything else,
 * including other 4xx answers, HTML pages and proxies, keeps the tokens.
 */
export function terminalRefreshError(code: string): boolean {
  return (
    code === "invalid_grant" ||
    code === "invalid_refresh_token" ||
    code === "token_expired" ||
    code.startsWith("refresh_token_")
  )
}

/** A failed sign-in step; `terminal` when the grant itself was refused (sign in again). */
export class ChatgptAuthError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly terminal = false,
  ) {
    super(message)
    this.name = "ChatgptAuthError"
  }
}

export interface OAuthOptions {
  issuer?: string
  fetch?: typeof fetch
  /** Clock for token checks, in ms. */
  now?: () => number
  /** Accepts http:// endpoints on 127.0.0.1 (local test servers only); https:// otherwise. */
  allowLoopbackHttp?: boolean
  /** Per-request limit for the auth server (default AUTH_REQUEST_TIMEOUT_MS). */
  requestTimeoutMs?: number
}

/** A published RSA signing key (JWK). */
interface Jwk {
  kty?: string
  kid?: string
  n?: string
  e?: string
}

export interface Discovery {
  issuer: string
  authorization_endpoint: string
  token_endpoint: string
  revocation_endpoint?: string
  jwks_uri: string
}

export interface TokenSet {
  accessToken: string
  refreshToken?: string
  idToken?: string
  expiresAt: number
  earliestRefreshAt?: unknown
  scope?: string
}

export interface IdClaims {
  sub: string
  email?: string
  name?: string
}

/** What one sign-in produced, already checked. */
export interface SignIn {
  clientId: string
  claims: IdClaims
  tokens: TokenSet
}

const base64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url")

/** A PKCE verifier (32 random bytes) and its S256 challenge. */
export async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)))
  return { verifier, challenge: await s256(verifier) }
}

export async function s256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))
  return base64url(new Uint8Array(digest))
}

const random = () => base64url(crypto.getRandomValues(new Uint8Array(24)))

/** An authorization URL with its id_token_hint (an identifying token) masked, for logs and screens. */
export function redactAuthUrl(url: string): string {
  return url.replace(/([?&]id_token_hint=)[^&#]*/g, "$1[redacted]")
}

/** The same authorization URL without its id_token_hint: still usable, safe to print. */
export function printableAuthUrl(url: string): string {
  const u = new URL(url)
  u.searchParams.delete("id_token_hint")
  return u.toString()
}

/** The discovery document, fetched once per issuer and process. */
export class ChatgptOAuth {
  readonly issuer: string
  readonly #fetch: typeof fetch
  readonly #now: () => number
  readonly #loopbackHttp: boolean
  readonly #timeoutMs: number
  #discovery: Promise<Discovery> | undefined
  #jwks: Promise<Jwk[]> | undefined

  constructor(opts: OAuthOptions = {}) {
    this.issuer = (opts.issuer ?? CHATGPT_ISSUER).replace(/\/+$/, "")
    this.#fetch = opts.fetch ?? fetch
    this.#now = opts.now ?? Date.now
    this.#loopbackHttp = opts.allowLoopbackHttp ?? false
    this.#timeoutMs = opts.requestTimeoutMs ?? AUTH_REQUEST_TIMEOUT_MS
  }

  /** Whether an endpoint is on the issuer's own host over https (or a test's loopback http). */
  #trusted(url: string): boolean {
    let u: URL
    let issuer: URL
    try {
      u = new URL(url)
      issuer = new URL(this.issuer)
    } catch {
      return false
    }
    const secure =
      u.protocol === "https:" || (this.#loopbackHttp && u.protocol === "http:" && u.hostname === "127.0.0.1")
    return secure && u.host === issuer.host
  }

  discovery(): Promise<Discovery> {
    this.#discovery ??= (async () => {
      if (!this.#trusted(this.issuer))
        throw new ChatgptAuthError("the issuer must be an https:// URL", "discovery")
      const d = await this.#json(`${this.issuer}/.well-known/openid-configuration`, { method: "GET" })
      for (const k of ["issuer", "authorization_endpoint", "token_endpoint", "jwks_uri"] as const) {
        if (typeof d?.[k] !== "string" || !d[k])
          throw new ChatgptAuthError(`discovery document lacks ${k}`, "discovery")
      }
      if (d.issuer !== this.issuer) throw new ChatgptAuthError("discovery names another issuer", "discovery")
      for (const k of [
        "authorization_endpoint",
        "token_endpoint",
        "jwks_uri",
        "revocation_endpoint",
      ] as const) {
        if (d[k] !== undefined && (typeof d[k] !== "string" || !this.#trusted(d[k]))) {
          throw new ChatgptAuthError(
            `discovery gives ${k} outside ${new URL(this.issuer).host} or without https`,
            "discovery",
          )
        }
      }
      return d as Discovery
    })()
    this.#discovery.catch(() => {
      this.#discovery = undefined
    })
    return this.#discovery
  }

  /**
   * Signs in through the browser and checks the result. With `clientId`, signs in again an
   * account registered before (hints optional); without, registers Amira for whichever account
   * the user picks. `onClientIssued` runs before the code is exchanged, so a registration is
   * kept even when the exchange fails.
   */
  async signIn(opts: {
    hostId: string
    clientId?: string
    loginHint?: string
    idTokenHint?: string
    /** Opens the URL in the system browser; injectable so tests never launch one. */
    openUrl: (url: string) => void | Promise<void>
    /** Receives the URL with any id_token_hint masked, to print as a fallback. */
    onUrl?: (url: string) => void
    onClientIssued?: (clientId: string) => void | Promise<void>
    timeoutMs?: number
    signal?: AbortSignal
    port?: number
  }): Promise<SignIn> {
    const d = await this.discovery()
    const { verifier, challenge } = await pkce()
    const state = random()
    const nonce = random()
    const registering = !opts.clientId
    const callback = await listen(opts.port ?? 0, state)
    try {
      const redirectUri = `http://127.0.0.1:${callback.port}${CALLBACK_PATH}`
      const q = new URLSearchParams({
        client_id: opts.clientId ?? DYNAMIC_CLIENT,
        ...(registering ? { agent_name_hint: AGENT_NAME } : {}),
        ext_agent_host_id: opts.hostId,
        response_type: "code",
        redirect_uri: redirectUri,
        scope: CHATGPT_SCOPES,
        resource: CHATGPT_RESOURCE,
        state,
        nonce,
        code_challenge: challenge,
        code_challenge_method: "S256",
        ...(!registering && opts.loginHint ? { login_hint: opts.loginHint } : {}),
        ...(!registering && opts.idTokenHint ? { id_token_hint: opts.idTokenHint } : {}),
      })
      const url = `${d.authorization_endpoint}?${q}`
      opts.onUrl?.(printableAuthUrl(url))
      await Promise.resolve(opts.openUrl(url)).catch(() => {})
      const params = await callback.wait(opts.timeoutMs ?? LOGIN_TIMEOUT_MS, opts.signal)
      if (params.get("state") !== state) {
        throw new ChatgptAuthError("the browser answered for another sign-in (state mismatch)", "state")
      }
      const error = params.get("error")
      if (error) {
        throw new ChatgptAuthError(
          error === "access_denied" ? "access was denied in the browser" : `the sign-in failed (${error})`,
          error,
        )
      }
      const returned = params.get("client_id") ?? undefined
      let clientId: string
      if (registering) {
        if (!returned || returned === DYNAMIC_CLIENT)
          throw new ChatgptAuthError(
            "the registration did not finish (no client id came back)",
            "registration",
          )
        clientId = returned
      } else {
        if (returned && returned !== opts.clientId)
          throw new ChatgptAuthError("the browser returned a different client id", "client_mismatch")
        clientId = opts.clientId!
      }
      await opts.onClientIssued?.(clientId)
      const code = params.get("code")
      if (!code) throw new ChatgptAuthError("the browser returned no authorization code", "no_code")
      const tokens = await this.#token({
        grant_type: "authorization_code",
        client_id: clientId,
        code,
        code_verifier: verifier,
        redirect_uri: redirectUri,
        resource: CHATGPT_RESOURCE,
      })
      try {
        if (!tokens.idToken) throw new ChatgptAuthError("the token endpoint returned no ID token", "id_token")
        const claims = await this.verifyIdToken(tokens.idToken, clientId, nonce)
        return { clientId, claims, tokens }
      } catch (err) {
        // Tokens that are not kept are given back.
        if (tokens.refreshToken) await this.revoke(clientId, tokens.refreshToken).catch(() => false)
        throw err
      }
    } finally {
      callback.close()
    }
  }

  /**
   * New tokens for a refresh token; the scope is left out to keep the grant as it was. Takes no
   * signal on purpose: once sent, the server may rotate the token, so the answer must be read
   * (the request time limit bounds it).
   */
  refresh(clientId: string, refreshToken: string): Promise<TokenSet> {
    return this.#token({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: refreshToken,
      resource: CHATGPT_RESOURCE,
    })
  }

  /**
   * Revokes a refresh token; resolves whether the server confirmed it. Network failures and
   * server errors are tried again a few times.
   */
  async revoke(clientId: string, refreshToken: string, delays = [500, 1500]): Promise<boolean> {
    let d: Discovery
    try {
      d = await this.discovery()
    } catch {
      return false
    }
    if (!d.revocation_endpoint) return false
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await this.#fetch(d.revocation_endpoint, {
          signal: AbortSignal.timeout(this.#timeoutMs),
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
          body: new URLSearchParams({
            token: refreshToken,
            token_type_hint: "refresh_token",
            client_id: clientId,
          }),
        })
        await res.body?.cancel().catch(() => {})
        if (res.ok) return true
        if (res.status < 500) return false
      } catch {}
      const delay = delays[attempt]
      if (delay === undefined) return false
      await Bun.sleep(delay)
    }
  }

  /** Checks an ID token: RS256 with a published key, issuer, audience, expiry and nonce. */
  async verifyIdToken(jwt: string, clientId: string, nonce: string): Promise<IdClaims> {
    const bad = (why: string) => new ChatgptAuthError(`the ID token is not valid: ${why}`, "id_token")
    const parts = jwt.split(".")
    if (parts.length !== 3) throw bad("malformed")
    const [h, p, s] = parts as [string, string, string]
    let header: any
    let claims: any
    try {
      header = JSON.parse(Buffer.from(h, "base64url").toString("utf8"))
      claims = JSON.parse(Buffer.from(p, "base64url").toString("utf8"))
    } catch {
      throw bad("malformed")
    }
    if (header?.alg !== "RS256") throw bad("unexpected algorithm")
    if (typeof header.kid !== "string" || !header.kid) throw bad("no key id")
    const jwk = await this.#key(header.kid)
    if (!jwk) throw bad("unknown signing key")
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: jwk.kty, n: jwk.n, e: jwk.e },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    )
    const ok = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      Buffer.from(s, "base64url"),
      new TextEncoder().encode(`${h}.${p}`),
    )
    if (!ok) throw bad("bad signature")
    const d = await this.discovery()
    if (claims?.iss !== d.issuer) throw bad("wrong issuer")
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
    if (!aud.includes(clientId)) throw bad("wrong audience")
    if ((aud.length > 1 || claims.azp !== undefined) && claims.azp !== clientId)
      throw bad("wrong authorized party")
    const skewS = 5
    if (typeof claims.exp !== "number" || claims.exp + skewS < this.#now() / 1000) throw bad("expired")
    if (claims.nonce !== nonce) throw bad("nonce mismatch")
    if (typeof claims.sub !== "string" || !claims.sub) throw bad("no subject")
    return {
      sub: claims.sub,
      ...(typeof claims.email === "string" && claims.email ? { email: claims.email } : {}),
      ...(typeof claims.name === "string" && claims.name ? { name: claims.name } : {}),
    }
  }

  /** The published key with this id; the key set is fetched again once for an unknown id. */
  async #key(kid: string): Promise<Jwk | undefined> {
    for (let pass = 0; pass < 2; pass++) {
      if (pass === 1 || !this.#jwks) {
        const d = await this.discovery()
        this.#jwks = this.#json(d.jwks_uri, { method: "GET" }).then((j) =>
          Array.isArray(j?.keys) ? j.keys : [],
        )
        this.#jwks.catch(() => {
          this.#jwks = undefined
        })
      }
      const key = (await this.#jwks!).find((k: any) => k?.kid === kid && k?.kty === "RSA")
      if (key) return key
    }
    return undefined
  }

  async #token(form: Record<string, string>): Promise<TokenSet> {
    const d = await this.discovery()
    let res: Response
    try {
      res = await this.#fetch(d.token_endpoint, {
        signal: this.#signal(),
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams(form),
      })
    } catch (err) {
      throw new ChatgptAuthError(
        `cannot reach ${new URL(d.token_endpoint).host}: ${err instanceof Error ? err.message : String(err)}`,
        "network",
      )
    }
    const text = await res.text().catch(() => "")
    let body: any
    try {
      body = JSON.parse(text)
    } catch {}
    if (!res.ok) {
      const code =
        typeof body?.error === "string"
          ? body.error
          : typeof body?.error?.code === "string"
            ? body.error.code
            : ""
      // Only an OAuth error saying the token is gone means signing in again; any other answer
      // (another 4xx, an HTML page, a proxy) may pass, and the tokens are kept.
      throw new ChatgptAuthError(
        `the token endpoint refused (HTTP ${res.status}${code ? `, ${code}` : ""})`,
        code || `http_${res.status}`,
        Boolean(code) && terminalRefreshError(code),
      )
    }
    if (typeof body?.access_token !== "string" || !body.access_token)
      throw new ChatgptAuthError("the token endpoint returned no access token", "token")
    const expiresIn = typeof body.expires_in === "number" && body.expires_in > 0 ? body.expires_in : 3600
    return {
      accessToken: body.access_token,
      ...(typeof body.refresh_token === "string" && body.refresh_token
        ? { refreshToken: body.refresh_token }
        : {}),
      ...(typeof body.id_token === "string" && body.id_token ? { idToken: body.id_token } : {}),
      expiresAt: this.#now() + expiresIn * 1000,
      ...(body.earliest_refresh_at !== undefined ? { earliestRefreshAt: body.earliest_refresh_at } : {}),
      ...(typeof body.scope === "string" ? { scope: body.scope } : {}),
    }
  }

  /** The request's own limit, with the caller's signal when there is one. */
  #signal(signal?: AbortSignal): AbortSignal {
    const timeout = AbortSignal.timeout(this.#timeoutMs)
    return signal ? AbortSignal.any([signal, timeout]) : timeout
  }

  async #json(url: string, init: RequestInit): Promise<any> {
    let res: Response
    try {
      res = await this.#fetch(url, {
        ...init,
        signal: this.#signal(),
        headers: { accept: "application/json" },
      })
    } catch (err) {
      throw new ChatgptAuthError(
        `cannot reach ${new URL(url).host}: ${err instanceof Error ? err.message : String(err)}`,
        "network",
      )
    }
    if (!res.ok)
      throw new ChatgptAuthError(`HTTP ${res.status} from ${new URL(url).host}`, `http_${res.status}`)
    try {
      return await res.json()
    } catch {
      throw new ChatgptAuthError(`${new URL(url).host} did not answer with JSON`, "format")
    }
  }
}

/** Whether a granted scope string includes plan usage. */
export function hasPlanScope(scope: string | undefined): boolean {
  return (scope ?? "").split(/\s+/).includes(CHATGPT_PLAN_SCOPE)
}

const PAGE = (title: string, text: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head>` +
  `<body style="font-family:sans-serif;margin:3em"><h1>${title}</h1><p>${text}</p></body></html>`

/** Every loopback answer: never cached, nothing from the request echoed back. */
const page = (status: number, title: string, text: string) =>
  new Response(PAGE(title, text), {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  })

/**
 * A loopback listener on 127.0.0.1 for the browser's redirect. Only a GET of the callback path
 * with this sign-in's `state` counts; anything else is refused and the listener keeps waiting
 * (until it times out), so a stray or stale request cannot end the sign-in.
 */
async function listen(port: number, state: string) {
  const got = Promise.withResolvers<URLSearchParams>()
  let done = false
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch(req) {
      const url = new URL(req.url)
      if (url.pathname !== CALLBACK_PATH) return page(404, "Not found", "This page does not exist.")
      if (req.method !== "GET")
        return page(405, "Not allowed", "Only the browser's sign-in redirect is accepted.")
      if (done) return page(400, "Already finished", "This sign-in has already finished; return to Amira.")
      if (url.searchParams.get("state") !== state) {
        return page(400, "Not this sign-in", "This link is not for the sign-in Amira is waiting for.")
      }
      done = true
      got.resolve(url.searchParams)
      const ok = url.searchParams.has("code") && !url.searchParams.has("error")
      return ok
        ? page(200, "Signed in", "You can close this page and return to Amira.")
        : page(200, "Sign-in did not finish", "You can close this page; Amira shows what happened.")
    },
  })
  let closed = false
  return {
    port: server.port as number,
    get closed() {
      return closed
    },
    async wait(timeoutMs: number, signal?: AbortSignal): Promise<URLSearchParams> {
      const timer = setTimeout(
        () => got.reject(new ChatgptAuthError("the sign-in timed out; nothing was saved", "timeout")),
        timeoutMs,
      )
      const onAbort = () =>
        got.reject(new ChatgptAuthError("the sign-in was cancelled; nothing was saved", "cancelled"))
      if (signal?.aborted) onAbort()
      signal?.addEventListener("abort", onAbort, { once: true })
      try {
        return await got.promise
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener("abort", onAbort)
      }
    },
    close() {
      closed = true
      // Let the browser receive its page before the listener goes away.
      setTimeout(() => server.stop(true), 200)
    },
  }
}
