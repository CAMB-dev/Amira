import { transferUsageAccounting } from "./accounting.ts"
import { catalogProviderId, findCatalogModel, type ModelCatalog, type ModelLimits } from "./catalog.ts"
import { usageCost, withCost } from "./cost.ts"
import type { Dialect, DialectCompactOutcome, DialectContext } from "./dialect.ts"
import { BUILTIN_DIALECTS } from "./dialects/index.ts"
import { modelErrorKind } from "./errors.ts"
import { fastOption, fastVendor, withFastFallback } from "./fast-mode.ts"
import { resolveEndpointHeaders } from "./local-credentials.ts"
import {
  type CompactAttempt,
  CompactionFailures,
  type CompactionMemory,
  type CompactReceipt,
  type CompactResult,
  endpointKey,
  type NativeCompaction,
} from "./native-compaction.ts"
import type { ProbeEndpoint } from "./probe.ts"
import type { CapabilityMemory, RequestCapabilities } from "./provider-auth.ts"
import { isNoModel, type ProviderConfig, resolveModelInfo } from "./providers.ts"
import { type RateClock, RateLimiters } from "./rate-limiter.ts"
import { requestBoundaryFetch } from "./request-boundary.ts"
import { type RetryOptions, sleep, withRetry } from "./retry.ts"
import { hasNativeWebSearch } from "./server-tools.ts"
import {
  DEFAULT_NATIVE_COMPACTION,
  DEFAULT_NATIVE_COMPACTION_TIMEOUT_MS,
  DEFAULT_RETRY_ATTEMPTS,
  DEFAULT_RETRY_BASE_DELAY_MS,
} from "./settings-defaults.ts"
import { withTextTools } from "./text-tools.ts"
import { canReplay, forReplay, type ReplayTarget, withSignatureHost } from "./thinking.ts"
import {
  addUsage,
  emptyUsage,
  type ModelInfo,
  type ModelRequest,
  type Signature,
  type StreamEvent,
  type Usage,
  withoutDisplay,
} from "./types.ts"

export interface AiOptions {
  providers?: ProviderConfig[]
  dialects?: Dialect[]
  fetch?: typeof fetch
  /** User-Agent for HTTP requests; provider headers can override it. */
  userAgent?: string
  env?: Record<string, string | undefined>
  /** Stored API keys by provider id (e.g. from auth.json), used when the key variables are unset. */
  apiKeys?: Record<string, string>
  /** Model facts (context window, caps, prices) under the provider's own settings (D51). */
  catalog?: ModelCatalog
  /** Cached endpoint-reported limits; lookup must match both provider id and base URL. */
  modelLimits?: (provider: ProviderConfig, modelId: string) => ModelLimits | undefined
  /** Keeps limits learned from the endpoint (learnModelLimits), e.g. in the cache modelLimits reads. */
  learnModelLimits?: (provider: ProviderConfig, modelId: string, limits: ModelLimits) => void
  /** Retrying failed requests (D52); by default 3 retries, backing off from 1 s. */
  retry?: RetryOptions
  /** Clock for the adaptive per-provider rate limiter (tests). */
  rateClock?: RateClock
  /** false turns every provider's hosted web search off (settings web.nativeSearch). */
  webSearch?: boolean
  /** Keeps the ways of server-side compaction that failed as unsupported between runs. */
  compactionMemory?: CompactionMemory
  /** Keeps request features a provider refused (per provider, account and model) between runs. */
  capabilityMemory?: CapabilityMemory
}

type CredentialSource = "explicit" | "env" | "stored" | "oauth" | "none"

export interface Ai {
  /** Resolves "provider/model" (the model id may itself contain slashes). */
  model(ref: string): ModelInfo
  stream(req: ModelRequest, signal?: AbortSignal): AsyncIterable<StreamEvent>
  registerProvider(p: ProviderConfig): void
  registerDialect(d: Dialect): void
  providers(): ProviderConfig[]
  /** Host-only resolved endpoint, using the live request's in-memory credentials. Never emit it or put it in a public draft. */
  providerEndpoint(providerId: string): ProbeEndpoint & { credentialSource: CredentialSource }
  /** Whether a request to this provider would have an API key, or needs none (e.g. a local server). */
  hasKey(providerId: string): boolean
  /** Effective live credential source, without exposing its value; unlike hasKey, none means no key. */
  credentialSource?(providerId: string): CredentialSource
  /**
   * "provider/model" refs worth offering, e.g. for completion: the models each provider lists
   * and its own catalog's models (not a borrowed catalog's), from providers that have a key or need none.
   */
  knownModels(): string[]
  /** Replaces the catalog, e.g. after a refresh; affects models resolved from now on. */
  setCatalog?(catalog: ModelCatalog | undefined): void
  /** The catalog in use, if any. */
  catalog?(): ModelCatalog | undefined
  /** Replaces the cached endpoint limit lookup; affects models resolved from now on. */
  setModelLimits?(lookup: AiOptions["modelLimits"], learn?: AiOptions["learnModelLimits"]): void
  /**
   * Notes limits the endpoint revealed for `model`, e.g. the window an overflow error stated:
   * models resolved from now on use them (as "provider"-reported), and learnModelLimits keeps them.
   */
  learnModelLimits?(model: ModelInfo, limits: ModelLimits): void
  /** Forgets a provider. */
  removeProvider?(id: string): void
  /** Sets or (undefined) forgets the stored key (auth.json) used for a provider when its variables are unset. */
  setStoredKey?(id: string, apiKey: string | undefined): void
  /** Where a request for `model` goes: its dialect, provider, host and model (ReplayTarget). */
  replayTarget(model: ModelInfo): ReplayTarget
  /**
   * Whether a request for `model` would send this signed data back as it is (canReplay);
   * `producer` is the provider of the message that holds it. Requests drop what it cannot.
   */
  canReplay(sig: Signature, model: ModelInfo, producer?: string): boolean
  /**
   * The server-side compaction `model`'s provider offers now: its dialect has one, the provider
   * turns it on (ProviderCompat.compaction; by default only on the vendor's own endpoints), and
   * a way to ask is left that has not failed here as unsupported. Undefined otherwise.
   */
  nativeCompaction(model: ModelInfo): NativeCompaction | undefined
  /**
   * Compacts `req.messages` on the server, trying each way nativeCompaction lists in order
   * and retrying transient failures. A way the endpoint turns out not to support is
   * remembered (compactionMemory) and skipped from then on. All attempts share the deadline
   * retry.nativeCompactionTimeoutMs (DEFAULT_NATIVE_COMPACTION_TIMEOUT_MS); a timeout aborts the native request
   * and returns a failure for the caller to fall back to a text summary. Never throws.
   * onUsage receives one receipt per physical attempt, including failures and late outcomes
   * after timeout/cancellation. These are the same charges as returned usage, not extra usage.
   * Observer errors are ignored; returned promises are caught but not awaited.
   */
  compact(
    req: ModelRequest,
    signal?: AbortSignal,
    onProgress?: () => void,
    onUsage?: (receipt: CompactReceipt) => void | Promise<void>,
  ): Promise<CompactResult>
}

export function createAi(opts: AiOptions = {}): Ai {
  const providers = new Map<string, ProviderConfig>()
  const dialects = new Map<string, Dialect>()
  // Only the providers given exist: Amira has none built in, just the dialects to speak to them.
  for (const p of opts.providers ?? []) providers.set(p.id, p)
  for (const d of [...BUILTIN_DIALECTS, ...(opts.dialects ?? [])]) dialects.set(d.id, d)
  const env = opts.env ?? process.env
  const doFetch = opts.fetch ?? fetch
  let catalog = opts.catalog
  let modelLimits = opts.modelLimits
  let learnLimits = opts.learnModelLimits
  /** Learned this run, by provider, base URL and model: a lower bound on what lookups report. */
  const learned = new Map<string, ModelLimits>()
  const learnedKey = (p: ProviderConfig, modelId: string) => `${p.id}\n${p.baseUrl}\n${modelId}`
  const reportedLimits = (p: ProviderConfig, modelId: string): ModelLimits | undefined => {
    const reported = modelLimits?.(p, modelId)
    const own = learned.get(learnedKey(p, modelId))
    if (!own) return reported
    const out: ModelLimits = { ...reported }
    for (const field of ["contextWindow", "maxOutput"] as const) {
      const value = own[field]
      if (value !== undefined) out[field] = Math.min(value, out[field] ?? value)
    }
    return out
  }
  // A copy, so keys stored or deleted later (/provider) change what requests use.
  // Null-prototype, so ids such as "constructor" never find Object's members.
  const storedKeys: Record<string, string> = Object.assign(Object.create(null), opts.apiKeys)

  const credentialOf = (p: ProviderConfig): { source: CredentialSource; apiKey: string | undefined } => {
    if (p.auth) return { source: "oauth", apiKey: undefined }
    if (p.keySource === "none" || p.keySource === "oauth") return { source: "none", apiKey: undefined }
    if (p.apiKey !== undefined) return { source: "explicit", apiKey: p.apiKey.trim() || undefined }
    if (p.keySource !== "auth") {
      const fromEnv = keyFromEnv(p, env)
      if (fromEnv !== undefined) return { source: "env", apiKey: fromEnv }
      if (p.keySource === "env") return { source: "none", apiKey: undefined }
    }
    const stored = storedKeys[p.id]?.trim() || undefined
    return { source: stored ? "stored" : "none", apiKey: stored }
  }
  const endpointOf = (p: ProviderConfig, credential = credentialOf(p)): DialectContext["endpoint"] => {
    const { apiKey } = credential
    return {
      baseUrl: p.baseUrl,
      ...(apiKey ? { apiKey } : {}),
      ...(p.headers ? { headers: resolveEndpointHeaders(p.headers, env) } : {}),
    }
  }
  const hasKey = (p: ProviderConfig) =>
    p.auth ? p.auth.ready() : p.keySource === "none" || !p.apiKeyEnv || Boolean(credentialOf(p).apiKey)

  const unknownProvider = (id: string) => {
    const ids = [...providers.keys()]
    const known = ids.length > 0 ? `configured: ${ids.join(", ")}` : "no providers are configured"
    return `unknown provider "${id}" (${known})`
  }

  const provider = (id: string) => {
    const p = providers.get(id)
    if (!p) throw new Error(unknownProvider(id))
    return p
  }

  /** What a dialect needs to reach the provider, or why no request can be sent. */
  const contextOf = (p: ProviderConfig, signal: AbortSignal): DialectContext | string => {
    const endpoint = endpointOf(p)
    if (p.keySource === "oauth" && !p.auth) return `provider ${p.id} has no sign-in`
    if (!p.auth && p.keySource !== "none" && p.apiKeyEnv && !endpoint.apiKey) {
      const names = [p.apiKeyEnv, ...(p.apiKeyEnvFallbacks ?? [])].join(" or ")
      return `${names} is not set; export it to use provider ${p.id}`
    }
    return {
      endpoint,
      signal,
      fetch: requestBoundaryFetch(doFetch),
      ...(opts.userAgent !== undefined ? { userAgent: opts.userAgent } : {}),
      ...(p.compat ? { compat: p.compat } : {}),
      ...(p.auth ? { auth: p.auth } : {}),
    }
  }

  /** What this provider, account and model refused before, when a memory is kept. */
  const capabilitiesOf = (p: ProviderConfig, modelId: string): RequestCapabilities | undefined => {
    const memory = opts.capabilityMemory
    if (!memory) return undefined
    const key = `${p.id}\n${p.auth?.account?.() ?? ""}\n${modelId}`
    return {
      disabled: () => {
        try {
          return memory.disabled(key)
        } catch {
          return []
        }
      },
      disable: (capability, reason) => {
        try {
          memory.disable(key, capability, reason)
        } catch {}
      },
    }
  }

  const failures = new CompactionFailures(opts.compactionMemory)

  /** The provider's server-side compaction for `model`, if it is on and a way is left to try. */
  const nativeCompaction = (model: ModelInfo): NativeCompaction | undefined => {
    const p = providers.get(model.provider)
    const native = dialects.get(model.dialect)?.compaction
    if (!p || !native || isNoModel(model)) return undefined
    const mode = p.compat?.compaction ?? DEFAULT_NATIVE_COMPACTION
    if (mode === "off" || (mode === "auto" && !native.official(p.baseUrl))) return undefined
    const skipped = failures.skipped(endpointKey(p.id, hostOf(p.baseUrl), model.id))
    const methods = native.methods.filter((m) => !skipped.has(m))
    if (!methods.length) return undefined
    return { dialect: model.dialect, methods, layouts: [...native.layouts], midTurn: native.midTurn }
  }

  /** Tries each way the provider has, in order, until one returns a checkpoint (Ai.compact). */
  const compact = async (
    full: ModelRequest,
    signal: AbortSignal = new AbortController().signal,
    onProgress?: () => void,
    onUsage?: (receipt: CompactReceipt) => void | Promise<void>,
  ): Promise<CompactResult> => {
    const usage = emptyUsage()
    let usageIncomplete = false
    let inFlight = false
    const tried: CompactAttempt[] = []
    const aborted = (): CompactResult => ({
      ok: false,
      error: "aborted",
      usage,
      tried,
      aborted: true,
      ...(usageIncomplete || inFlight ? { usageIncomplete: true } : {}),
    })
    if (signal.aborted) return aborted()
    const controller = new AbortController()
    const timeoutMs = Math.max(
      0,
      Math.floor(opts.retry?.nativeCompactionTimeoutMs ?? DEFAULT_NATIVE_COMPACTION_TIMEOUT_MS),
    )
    const stopped = Promise.withResolvers<CompactResult>()
    const onAbort = () => {
      stopped.resolve(aborted())
      controller.abort()
    }
    signal.addEventListener("abort", onAbort, { once: true })
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            // Resolve before aborting: the dialect may finish synchronously on abort.
            stopped.resolve({
              ok: false,
              error: `native compaction timed out after ${timeoutMs} ms`,
              timedOut: true,
              ...(usageIncomplete || inFlight ? { usageIncomplete: true } : {}),
              usage,
              tried,
            })
            controller.abort()
          }, timeoutMs)
        : undefined
    const run = async (): Promise<CompactResult> => {
      const signal = controller.signal
      const model = full.model
      const support = nativeCompaction(model)
      const p = providers.get(model.provider)
      const native = dialects.get(model.dialect)?.compaction
      if (!support || !p || !native) {
        return {
          ok: false,
          error: `${model.provider}/${model.id} has no server-side compaction`,
          usage,
          tried,
        }
      }
      const ctx = contextOf(p, signal)
      if (typeof ctx === "string") return { ok: false, error: ctx, usage, tried }
      const target = targetOf(p, model)
      const key = endpointKey(p.id, target.host, model.id)
      const req = withoutDisplay(full)
      const sendable = { ...req, messages: forReplay(req.messages, target) }
      const retries = opts.retry?.retries ?? DEFAULT_RETRY_ATTEMPTS
      const base = opts.retry?.baseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS
      const progress = onProgress ? () => !signal.aborted && onProgress() : undefined
      for (const method of support.methods) {
        for (let attempt = 0; ; attempt++) {
          if (signal.aborted) return aborted()
          inFlight = true
          const id = crypto.randomUUID()
          let out: DialectCompactOutcome
          try {
            out = await native.compact(method, sendable, ctx, progress)
          } catch (error) {
            out = {
              ok: false,
              error: { message: error instanceof Error ? error.message : String(error) },
              unsupported: false,
              retryable: false,
            }
          }
          const priced = out.usage ? withPrice(out.usage, model) : undefined
          // Late receipts still belong to this call, but must not mutate its returned result.
          const late = signal.aborted
          if (!late) {
            // Preserve each attempt's coverage before a later price can hide its missing cost.
            if (
              !priced ||
              priced.outputReported === false ||
              (priced.cost === undefined &&
                [
                  priced.input,
                  priced.output,
                  priced.cacheRead,
                  priced.cacheWrite,
                  priced.webSearchRequests ?? 0,
                ].some((amount) => amount !== 0))
            )
              usageIncomplete = true
            if (priced) addTo(usage, priced)
          }
          inFlight = false
          try {
            const receiptUsage = priced ? { ...priced } : undefined
            if (priced && receiptUsage) transferUsageAccounting(priced, receiptUsage)
            const pending = onUsage?.({ id, late, usage: receiptUsage })
            if (pending) void Promise.resolve(pending).catch(() => {})
          } catch {}
          if (signal.aborted) return aborted()
          if (out.ok) {
            const checkpoint: Signature = {
              dialect: model.dialect,
              value: out.value,
              kind: "checkpoint",
              provider: p.id,
              host: target.host,
              model: model.id,
            }
            return {
              ok: true,
              checkpoint,
              ...(out.summary?.trim() ? { summary: out.summary.trim() } : {}),
              usage,
              method,
              tried,
              ...(usageIncomplete ? { usageIncomplete: true } : {}),
            }
          }
          if (out.retryable && !out.unsupported && attempt < retries) {
            if (!(await sleep(base * 2 ** attempt, signal))) return aborted()
            continue
          }
          tried.push({ method, error: out.error.message, unsupported: out.unsupported })
          if (out.unsupported) failures.remember(key, method)
          break
        }
      }
      const error = tried.map((t) => `${t.method}: ${t.error}`).join("; ")
      return { ok: false, error, usage, tried, ...(usageIncomplete ? { usageIncomplete: true } : {}) }
    }
    try {
      // Do not wait for a dialect that ignores abort; local summary compaction can start now.
      return await Promise.race([run(), stopped.promise])
    } finally {
      clearTimeout(timer)
      signal.removeEventListener("abort", onAbort)
    }
  }

  // Shared by every request through this client, so sub-agents and owned conversations queue
  // behind one provider's rate limit together.
  const limiters = new RateLimiters(opts.rateClock)
  return {
    model(ref) {
      const slash = ref.indexOf("/")
      if (slash <= 0 || slash === ref.length - 1) {
        throw new Error(`model must look like "provider/model", got "${ref}"`)
      }
      const p = provider(ref.slice(0, slash))
      const id = ref.slice(slash + 1)
      const info = resolveModelInfo(p, id, findCatalogModel(catalog, p, id), reportedLimits(p, id))
      if (opts.webSearch === false) info.caps.webSearch = false
      return info
    },
    stream(full, signal) {
      // A message's display is for frontends; the model only ever sees its content.
      const req = withoutDisplay(full)
      if (isNoModel(req.model)) {
        const message =
          providers.size === 0
            ? "no providers configured; add one with /provider add, then pick a model with /model"
            : "no model selected; pick one with /model"
        return failed(req, message, "no_model")
      }
      const p = providers.get(req.model.provider)
      if (!p) return failed(req, unknownProvider(req.model.provider), "unknown_provider")
      const dialect = dialects.get(req.model.dialect)
      if (!dialect) return failed(req, `unknown dialect "${req.model.dialect}"`, "unknown_dialect")
      const sig = signal ?? new AbortController().signal
      const resolved = contextOf(p, sig)
      if (typeof resolved === "string") return failed(req, resolved, "missing_api_key")
      const capabilities = capabilitiesOf(p, req.model.id)
      const ctx = capabilities ? { ...resolved, capabilities } : resolved
      // Signed reasoning, output items, checkpoints and server tools' items go back only where
      // they came from (canReplay, canReplayServerTool); elsewhere they go as text.
      const host = hostOf(p.baseUrl)
      const messages = forReplay(req.messages, targetOf(p, req.model, req.tools.length > 0))
      const sendable = messages === req.messages ? req : { ...req, messages }
      // A dialect's fast fallback is scoped to this stream, including subsequent normal retries.
      let standard = false
      const attempt = async function* (attemptSignal: AbortSignal): AsyncGenerator<StreamEvent> {
        const req = standard ? { ...sendable, fastMode: false, forceStandard: true } : sendable
        for await (const ev of withFastFallback(
          req,
          (request) =>
            withTextTools(request, async function* (r) {
              const header =
                fastVendor(ctx.endpoint.baseUrl) === "google"
                  ? "x-gemini-service-tier"
                  : r.model.fast && r.model.fast.kind === "service-tier"
                    ? r.model.fast.responseHeader
                    : undefined
              yield { type: "request.attempt", id: crypto.randomUUID() }
              let tier: string | null = null
              const fetchWithTier = (async (input, init) => {
                const response = await ctx.fetch(input, init)
                if (header) tier = response.headers.get(header)
                return response
              }) as typeof ctx.fetch
              for await (const ev of dialect.stream(r, {
                ...ctx,
                fetch: fetchWithTier,
                signal: attemptSignal,
              })) {
                if (header && (ev.type === "done" || ev.type === "error" || ev.type === "request.end")) {
                  if (tier) {
                    ev.message.usage ??= { ...emptyUsage(), outputReported: false }
                    ev.message.usage.serviceTier = tier
                  } else if (ev.message.usage) {
                    // An authoritative header's absence cannot be replaced with body metadata.
                    delete ev.message.usage.serviceTier
                    delete ev.message.usage.speed
                  }
                }
                yield ev
              }
            }),
          attemptSignal,
        )) {
          if (ev.type === "fast.fallback") standard = true
          yield ev
        }
      }
      const events = withSignatureHost(
        withRetry(
          attempt,
          sig,
          opts.retry,
          { provider: req.model.provider, model: req.model.id },
          limiters.for(req.model.provider),
        ),
        host,
      )
      return withErrorFacts(withCost(events, req.model, fastOption(req) !== undefined), host)
    },
    nativeCompaction,
    compact,
    replayTarget: (model) => {
      const p = providers.get(model.provider)
      return p
        ? targetOf(p, model)
        : {
            dialect: model.dialect,
            provider: model.provider,
            host: "",
            model: model.id,
            webSearch: hasNativeWebSearch(model),
          }
    },
    canReplay(sig, model, producer) {
      const p = providers.get(model.provider)
      return p !== undefined && canReplay(sig, targetOf(p, model), producer)
    },
    registerProvider: (p) => void providers.set(p.id, p),
    registerDialect: (d) => void dialects.set(d.id, d),
    providers: () => [...providers.values()],
    providerEndpoint: (id) => {
      const p = provider(id)
      const credential = credentialOf(p)
      return {
        dialect: p.dialect,
        ...endpointOf(p, credential),
        credentialSource: credential.source,
        ...(p.compat ? { compat: p.compat } : {}),
      }
    },
    hasKey: (id) => {
      const p = providers.get(id)
      return p !== undefined && hasKey(p)
    },
    credentialSource: (id) => {
      const p = providers.get(id)
      if (!p) return "none"
      return credentialOf(p).source
    },
    knownModels() {
      const out = new Set<string>()
      for (const p of providers.values()) {
        if (!hasKey(p)) continue
        for (const m of p.models ?? []) if (m.id) out.add(`${p.id}/${m.id}`)
        const catalogId = catalogProviderId(p)
        // A borrowed catalog describes the provider's models, not which models it serves.
        if (catalogId !== p.id && catalogId !== catalogProviderId({ id: p.id })) continue
        for (const id of catalogId ? (catalog?.list?.(catalogId) ?? []) : []) out.add(`${p.id}/${id}`)
      }
      return [...out]
    },
    setCatalog: (c) => {
      catalog = c
    },
    catalog: () => catalog,
    setModelLimits: (lookup, learn) => {
      modelLimits = lookup
      learnLimits = learn
    },
    learnModelLimits: (model, limits) => {
      const p = providers.get(model.provider)
      if (!p) return
      const key = learnedKey(p, model.id)
      const merged: ModelLimits = { ...learned.get(key) }
      let lowered = false
      for (const field of ["contextWindow", "maxOutput"] as const) {
        const value = limits[field]
        if (value === undefined || !(value > 0) || value >= (merged[field] ?? model[field])) continue
        merged[field] = value
        lowered = true
      }
      // Never raises a limit: a learned one only says the endpoint accepts less than assumed.
      if (!lowered) return
      learned.set(key, merged)
      try {
        learnLimits?.(p, model.id, merged)
      } catch {}
    },
    setStoredKey: (id, key) => {
      if (key === undefined) delete storedKeys[id]
      else storedKeys[id] = key
    },
    removeProvider: (id) => void providers.delete(id),
  }
}

function keyFromEnv(p: ProviderConfig, env: Record<string, string | undefined>): string | undefined {
  for (const name of [p.apiKeyEnv, ...(p.apiKeyEnvFallbacks ?? [])]) {
    const value = name ? env[name]?.trim() : undefined
    if (value) return value
  }
  return undefined
}

/** Usage with its cost at the model's prices, when they are known. */
function withPrice(u: Usage, model: ModelInfo): Usage {
  if (!model.cost) return u
  const cost = usageCost(u, model.cost)
  const priced = {
    ...u,
    ...(cost !== undefined ? { cost } : {}),
    ...(u.webSearchRequests !== undefined && model.cost.webSearch !== undefined
      ? { webSearchCost: u.webSearchRequests * model.cost.webSearch }
      : {}),
  }
  if (cost === undefined) transferUsageAccounting(u, priced)
  return priced
}

function addTo(to: Usage, u: Usage) {
  const sum = addUsage(to, u)
  if (sum.cost === undefined) delete to.cost
  if (sum.webSearchCost === undefined) delete to.webSearchCost
  Object.assign(to, sum)
  transferUsageAccounting(sum, to)
}

/** Where requests for `model` on `p` go, and what they offer, for canReplay and canReplayServerTool. */
function targetOf(p: ProviderConfig, model: ModelInfo, functionTools = true): ReplayTarget {
  return {
    dialect: model.dialect,
    provider: p.id,
    host: hostOf(p.baseUrl),
    model: model.id,
    webSearch: hasNativeWebSearch(model, functionTools),
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).host || url
  } catch {
    return url
  }
}

/** Errors (and retries) handed out carry their kind and the host the request went to. */
async function* withErrorFacts(
  events: AsyncIterable<StreamEvent>,
  where: string,
): AsyncGenerator<StreamEvent> {
  for await (const ev of events) {
    if (ev.type === "error" || ev.type === "retry") {
      const host = ev.error.host ?? where
      const kind = ev.error.kind ?? modelErrorKind(ev.error)
      yield { ...ev, error: { ...ev.error, ...(host ? { host } : {}), kind } }
    } else yield ev
  }
}

/** A stream that ends at once with an error, so callers see one failure path. */
async function* failed(req: ModelRequest, message: string, code: string): AsyncGenerator<StreamEvent> {
  yield {
    type: "error",
    error: { message, code, kind: "config" },
    retryable: false,
    message: {
      role: "assistant",
      content: [],
      model: { provider: req.model.provider, model: req.model.id },
      stopReason: "error",
    },
  }
}
