import { createHash, randomUUID } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import {
  type Ai,
  type CapabilityMemory,
  CHATGPT_DIALECT,
  type ListedModel,
  listModels,
  ProbeError,
  type ProviderConfig,
} from "@amira/ai"
import {
  CHATGPT_PROVIDER,
  CHATGPT_USAGE_URL,
  type ProviderAccount,
  type ProviderAdmin,
  type ProviderLoginResult,
} from "@amira/api"
import { accountLabel, authFile, ChatgptAccounts, readChatgptAuth, restrictToCurrentUser } from "@amira/host"
import { USER_AGENT } from "./user-agent.ts"

/** The public API that ChatGPT plan requests and model lists go to. */
export const CHATGPT_BASE_URL = "https://api.openai.com/v1"

/** How the ChatGPT plan provider reaches OpenAI; tests point it at local fakes. */
export interface ChatgptOptions {
  /** The auth server (default https://auth.openai.com). */
  issuer?: string
  /** For sign-in, refresh and model lists. */
  fetch?: typeof fetch
  /** Opens a URL in the system browser; tests pass a fake so none opens. False: it could not. */
  openUrl?: (url: string) => unknown
  /** Where requests and model lists go (default CHATGPT_BASE_URL). */
  baseUrl?: string
  platform?: string
  /** Makes auth.json private on Windows after writes (default restrictToCurrentUser); tests stub it. */
  restrict?: (file: string) => Promise<string | undefined>
  /** Accepts a local http:// auth server (tests only). */
  allowLoopbackHttp?: boolean
}

/** Plan usage is not billed per token: its models carry no price, whatever the catalog says. */
const PLAN_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
const planModel = (id: string) => ({ id, cost: PLAN_COST })

const runtimes = new WeakMap<ProviderConfig, ChatgptAccounts>()

/** The sign-ins in `home`'s auth.json. */
export function chatgptAccounts(home: string, opts: ChatgptOptions = {}): ChatgptAccounts {
  return new ChatgptAccounts({
    file: authFile(home),
    ...(opts.issuer ? { issuer: opts.issuer } : {}),
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    ...(opts.allowLoopbackHttp ? { allowLoopbackHttp: true } : {}),
    restrict:
      opts.restrict ??
      ((file) => restrictToCurrentUser(file, opts.platform ? { platform: opts.platform } : {})),
  })
}

/** Whether auth.json holds any ChatGPT account (signed in or not). */
export function hasChatgptAccounts(home: string): boolean {
  try {
    return Object.keys(readChatgptAuth(authFile(home))?.accounts ?? {}).length > 0
  } catch {
    return false
  }
}

/**
 * The `chatgpt` provider: plan usage through the public Responses API with the active
 * account's token. No hosted web search, no server-side compaction, no fast tier; model
 * metadata from the OpenAI catalog. Its models are the active account's cached list.
 */
export function chatgptProvider(
  accounts: ChatgptAccounts,
  home: string,
  opts: ChatgptOptions = {},
): ProviderConfig {
  const id = accounts.active()?.id
  const models = id ? readChatgptModels(home, id) : []
  const p: ProviderConfig = {
    id: CHATGPT_PROVIDER,
    dialect: CHATGPT_DIALECT,
    baseUrl: opts.baseUrl ?? CHATGPT_BASE_URL,
    keySource: "oauth",
    auth: accounts.providerAuth(),
    catalogId: "openai",
    compat: { webSearch: false, compaction: "off" },
    models: models.map((m) => planModel(m.id)),
  }
  runtimes.set(p, accounts)
  return p
}

/**
 * Adds the `chatgpt` provider to `providers` once an account has signed in (plan usage needs
 * a sign-in). A settings provider of that name wins, with a warning.
 */
export function withChatgptProvider(
  providers: ProviderConfig[],
  home: string,
  warnings: string[] = [],
  opts: ChatgptOptions = {},
): ProviderConfig[] {
  if (!hasChatgptAccounts(home)) return providers
  if (providers.some((p) => p.id === CHATGPT_PROVIDER)) {
    warnings.push(
      `settings.json has a provider named "${CHATGPT_PROVIDER}", so your ChatGPT sign-in is not used; rename that provider to use your ChatGPT plan`,
    )
  } else providers.push(chatgptProvider(chatgptAccounts(home, opts), home, opts))
  return providers
}

/** The ChatGPT sign-ins behind a registered `chatgpt` provider, if it is the built-in one. */
export function chatgptAccountsOf(ai: Ai): ChatgptAccounts | undefined {
  const p = ai.providers().find((x) => x.id === CHATGPT_PROVIDER)
  return p ? runtimes.get(p) : undefined
}

/**
 * Asks for the active account's models, caches them for that account and registers the
 * provider again with them, so /model offers them. Resolves with the model ids in order.
 */
export async function refreshChatgptModels(
  ai: Ai,
  home: string,
  opts: ChatgptOptions = {},
): Promise<ListedModel[]> {
  const accounts = chatgptAccountsOf(ai)
  const p = ai.providers().find((x) => x.id === CHATGPT_PROVIDER)
  const id = accounts?.active()?.id
  if (!accounts || !p || !id) return []
  const list = async (force: boolean) =>
    listModels(
      {
        dialect: CHATGPT_DIALECT,
        baseUrl: p.baseUrl,
        apiKey: await accounts.token({ account: id, ...(force ? { force: true } : {}) }),
      },
      { userAgent: USER_AGENT, ...(opts.fetch ? { fetch: opts.fetch } : {}) },
    )
  let listed: ListedModel[]
  try {
    try {
      listed = await list(false)
    } catch (err) {
      // Like a request: a refused token is refreshed once and the list asked for again.
      if (!(err instanceof ProbeError && err.status === 401)) throw err
      listed = await list(true)
    }
  } catch (err) {
    if (err instanceof ProbeError && err.kind === "auth") {
      throw new Error(err.message.replace("the API key was rejected", "the ChatGPT sign-in was refused"))
    }
    throw err
  }
  writeChatgptModels(home, id, listed)
  // Only if the account did not change meanwhile.
  if (accounts.active()?.id === id) {
    const next = { ...p, models: listed.map((m) => planModel(m.id)) }
    runtimes.set(next, accounts)
    ai.registerProvider(next)
  }
  return listed
}

const modelsFile = (home: string) => path.join(home, "cache", "chatgpt-models.json")
// The cache file names no account: only a digest of its id.
const accountKey = (id: string) => createHash("sha256").update(id).digest("hex")

/** The model list last fetched for an account, in the server's order. */
export function readChatgptModels(home: string, account: string): ListedModel[] {
  try {
    const raw = JSON.parse(readFileSync(modelsFile(home), "utf8"))
    const list = raw?.version === 1 ? raw.accounts?.[accountKey(account)] : undefined
    if (!Array.isArray(list)) return []
    return list.flatMap((m: any) =>
      typeof m?.id === "string" && m.id
        ? [{ id: m.id, ...(typeof m.name === "string" ? { name: m.name } : {}) }]
        : [],
    )
  } catch {
    return []
  }
}

function writeChatgptModels(home: string, account: string, models: ListedModel[]): void {
  const file = modelsFile(home)
  try {
    let raw: any
    try {
      raw = JSON.parse(readFileSync(file, "utf8"))
    } catch {}
    const accounts =
      raw?.version === 1 && raw.accounts && typeof raw.accounts === "object" ? raw.accounts : {}
    accounts[accountKey(account)] = models.map((m) => ({ id: m.id, ...(m.name ? { name: m.name } : {}) }))
    mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
    try {
      writeFileSync(tmp, JSON.stringify({ version: 1, accounts }))
      renameSync(tmp, file)
    } finally {
      rmSync(tmp, { force: true })
    }
  } catch {
    // A read-only cache only costs a list request next time.
  }
}

/** How long a refused request feature is left out before it is tried again. */
export const CAPABILITY_TTL_MS = 7 * 24 * 60 * 60_000
const CAPABILITY_VERSION = 1

/**
 * Request features a provider refused, by provider, account and model (keys hashed), in a
 * cache file, each for CAPABILITY_TTL_MS. `onDisable` gets a line for a debug log.
 */
export function fileCapabilityMemory(
  file: string,
  onDisable?: (line: string) => void,
  now: () => number = Date.now,
): CapabilityMemory {
  const key = (k: string) => createHash("sha256").update(k).digest("hex")
  type Entries = Record<string, Record<string, number>>
  /** Entries still in force: capability -> when it was refused. Another version reads as empty. */
  const read = (): Entries => {
    try {
      const raw = JSON.parse(readFileSync(file, "utf8"))
      if (raw?.version !== CAPABILITY_VERSION || !raw.entries || typeof raw.entries !== "object") return {}
      const out: Entries = {}
      for (const [k, caps] of Object.entries(raw.entries as Record<string, unknown>)) {
        if (!caps || typeof caps !== "object") continue
        for (const [cap, at] of Object.entries(caps as Record<string, unknown>)) {
          if (typeof at === "number" && now() - at < CAPABILITY_TTL_MS) out[k] = { ...out[k], [cap]: at }
        }
      }
      return out
    } catch {
      return {}
    }
  }
  return {
    disabled: (k) => Object.keys(read()[key(k)] ?? {}),
    disable: (k, capability, reason) => {
      const [provider, , model] = k.split("\n")
      onDisable?.(`${provider}/${model}: left out "${capability}" after the provider refused it: ${reason}`)
      const entries = read()
      entries[key(k)] = { ...entries[key(k)], [capability]: now() }
      try {
        mkdirSync(path.dirname(file), { recursive: true })
        const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
        try {
          writeFileSync(tmp, `${JSON.stringify({ version: CAPABILITY_VERSION, entries }, null, 2)}\n`)
          renameSync(tmp, file)
        } finally {
          rmSync(tmp, { force: true })
        }
      } catch {}
    },
  }
}

/**
 * Opens a URL in the system browser without a shell; whether an opener started (the URL is
 * printed too). Linux without a display has no browser to open.
 */
export async function openBrowser(
  url: string,
  platform = process.platform,
  env: Record<string, string | undefined> = process.env,
): Promise<boolean> {
  if (platform !== "win32" && platform !== "darwin" && !env.DISPLAY && !env.WAYLAND_DISPLAY) return false
  const argv =
    platform === "win32"
      ? ["rundll32", "url.dll,FileProtocolHandler", url]
      : platform === "darwin"
        ? ["open", url]
        : ["xdg-open", url]
  try {
    const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore" })
    proc.unref()
    return true
  } catch {
    return false
  }
}

const accountInfo = (a: ProviderAccount): ProviderAccount => ({ ...a })

/**
 * The account methods of ProviderAdmin for the ChatGPT plan provider. `register` makes the
 * provider exist on `ai` after a first sign-in; `onSignedIn` gets its models (to start using one).
 */
export function chatgptAdmin(opts: {
  ai: Ai
  home: string
  chatgpt?: ChatgptOptions
  onSignedIn?: (models: string[]) => string | undefined
}): Pick<
  ProviderAdmin,
  "accounts" | "rememberedAccounts" | "login" | "logout" | "useAccount" | "noticeShown"
> {
  const { ai, home } = opts
  const check = (provider: string) => {
    if (provider !== CHATGPT_PROVIDER)
      throw new Error(`provider "${provider}" does not sign in; only ${CHATGPT_PROVIDER} does`)
    const p = ai.providers().find((x) => x.id === CHATGPT_PROVIDER)
    if (p && !runtimes.has(p)) {
      throw new Error(
        `a provider named "${CHATGPT_PROVIDER}" is configured in settings.json; rename or remove it to use your ChatGPT plan`,
      )
    }
  }
  const accounts = () => chatgptAccountsOf(ai) ?? chatgptAccounts(home, opts.chatgpt)
  /** Registers the provider when it is missing, then fetches the active account's models. */
  const refresh = async (a: ChatgptAccounts): Promise<{ models: string[]; warning?: string }> => {
    if (!chatgptAccountsOf(ai)) ai.registerProvider(chatgptProvider(a, home, opts.chatgpt))
    else {
      // The cached list of the account now active, until the fresh one arrives.
      const p = ai.providers().find((x) => x.id === CHATGPT_PROVIDER)!
      const id = a.active()?.id
      const next = { ...p, models: (id ? readChatgptModels(home, id) : []).map((m) => planModel(m.id)) }
      runtimes.set(next, a)
      ai.registerProvider(next)
    }
    try {
      const listed = await refreshChatgptModels(ai, home, opts.chatgpt)
      return { models: listed.map((m) => m.id) }
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err)
      const p = ai.providers().find((x) => x.id === CHATGPT_PROVIDER)
      return { models: (p?.models ?? []).flatMap((m) => (m.id ? [m.id] : [])), warning: why }
    }
  }
  return {
    accounts: (provider) => {
      check(provider)
      return accounts().list().map(accountInfo)
    },
    rememberedAccounts: (provider) => {
      check(provider)
      return accounts()
        .remembered()
        .map((r) => ({ ...r }))
    },
    login: async (provider, o = {}): Promise<ProviderLoginResult> => {
      check(provider)
      const a = accounts()
      const r = await a.login({
        ...(o.account ? { account: o.account } : {}),
        ...(o.new ? { new: true } : {}),
        openUrl: async (url) => {
          let opened = false
          try {
            opened = (await (opts.chatgpt?.openUrl ?? openBrowser)(url)) !== false
          } catch {}
          o.onBrowser?.(opened)
        },
        ...(o.onUrl ? { onUrl: o.onUrl } : {}),
        ...(o.signal ? { signal: o.signal } : {}),
      })
      const { models, warning } = await refresh(a)
      const lines = [`Signed in to ChatGPT as ${accountLabel(r.account)}; it is the active account.`]
      lines.push(
        models.length
          ? `Models: ${models.join(", ")}. Pick one with /model ${CHATGPT_PROVIDER}/${models[0]}.`
          : "No models listed yet; try /provider chatgpt again later.",
      )
      if (warning) lines.push(`Could not list models: ${warning}.`)
      for (const w of r.warnings) lines.push(`Warning: ${w}.`)
      const now = opts.onSignedIn?.(models)
      if (now) lines.push(`Now using ${now}.`)
      lines.push(`Using ChatGPT plan · Manage usage: ${CHATGPT_USAGE_URL}`)
      return { message: lines.join("\n"), account: accountInfo(r.account), firstUse: r.firstUse }
    },
    logout: async (provider, o = {}) => {
      check(provider)
      const a = accounts()
      const r = await a.logout(o.account, o.all ? { all: true } : {})
      const lines = r.signedOut.map(
        (x) => `Signed out of ChatGPT account ${accountLabel(x)}; its tokens were deleted.`,
      )
      for (const x of r.unconfirmed) {
        lines.push(
          `The server did not confirm revoking ${accountLabel(x)}'s sign-in; disconnect Amira in ChatGPT settings to be sure.`,
        )
      }
      if (!a.active())
        lines.push("No ChatGPT account is active now; sign in or pick one to use your plan again.")
      return lines.join("\n")
    },
    useAccount: async (provider, account) => {
      check(provider)
      const a = accounts()
      const target = await a.use(account)
      const { models, warning } = await refresh(a)
      const lines = [`Using ChatGPT account ${accountLabel(target)}.`]
      if (target.signedOut)
        lines.push("Its sign-in no longer works: sign in again with Continue with ChatGPT.")
      else if (warning) lines.push(`Could not list models: ${warning}.`)
      else lines.push(`Models: ${models.join(", ") || "none"}.`)
      return lines.join("\n")
    },
    noticeShown: async (provider, account) => {
      check(provider)
      await accounts().noticeShown(account)
    },
  }
}
