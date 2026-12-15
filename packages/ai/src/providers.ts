import { type CatalogModel, catalogProviderId, type ModelLimits } from "./catalog.ts"
import type { ProviderCompat } from "./dialect.ts"
import {
  anthropicFastCost,
  builtinFastCost,
  builtinFastOption,
  compatibleFast,
  fastVendor,
  sameFastTier,
} from "./fast-mode.ts"
import type { ProviderAuth } from "./provider-auth.ts"
import { defaultWebSearch } from "./server-tools.ts"
import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_OUTPUT,
  DEFAULT_MODEL_IMAGES,
  DEFAULT_MODEL_PARALLEL_TOOL_CALLS,
  DEFAULT_MODEL_PROMPT_CACHE,
  DEFAULT_MODEL_THINKING,
  DEFAULT_MODEL_TOOLS,
} from "./settings-defaults.ts"
import type { ContextWindowSource, ModelCaps, ModelInfo } from "./types.ts"

/** Model settings a provider overrides; caps are merged key by key over the defaults. */
export type ModelOverrides = Partial<Omit<ModelInfo, "caps">> & { caps?: Partial<ModelCaps> }

/** A provider is configuration: where to connect and which dialect it speaks. */
export interface ProviderConfig {
  id: string
  dialect: string
  baseUrl: string
  /** Environment variable holding the API key. */
  apiKeyEnv?: string
  /** Variables tried in order when apiKeyEnv is unset. */
  apiKeyEnvFallbacks?: string[]
  /**
   * Selects stored, environment or no key; omitted keeps environment-then-stored resolution.
   * "oauth": a sign-in supplies the token (`auth`).
   */
  keySource?: "auth" | "env" | "none" | "oauth"
  apiKey?: string
  /** A sign-in that supplies access tokens; wins over any key. Never in settings files. */
  auth?: ProviderAuth
  headers?: Record<string, string>
  compat?: ProviderCompat
  /**
   * The model catalog's id for this provider (models.dev), or false to not use the catalog.
   * Defaults to CATALOG_PROVIDER_IDS, then to the provider id. A catalog matching neither
   * supplies metadata only; it does not add models to the provider's offered model list.
   */
  catalogId?: string | false
  /** Known models. Unlisted models get defaultModel values. */
  models?: ModelOverrides[]
  defaultModel?: ModelOverrides
}

export const DEFAULT_CAPS: ModelCaps = {
  tools: DEFAULT_MODEL_TOOLS,
  images: DEFAULT_MODEL_IMAGES,
  thinking: DEFAULT_MODEL_THINKING,
  promptCache: DEFAULT_MODEL_PROMPT_CACHE,
  parallelToolCalls: DEFAULT_MODEL_PARALLEL_TOOL_CALLS,
}

/**
 * The model while no provider is configured or none was picked. Its empty provider matches
 * no configured one, so stream() explains what to do instead of sending a request.
 */
export const NO_MODEL: ModelInfo = {
  id: "",
  provider: "",
  dialect: "",
  contextWindow: DEFAULT_CONTEXT_WINDOW,
  maxOutput: DEFAULT_MAX_OUTPUT,
  caps: DEFAULT_CAPS,
}

/** Whether a model is the NO_MODEL placeholder (any model without a provider). */
export function isNoModel(model: Pick<ModelInfo, "provider">): boolean {
  return model.provider === ""
}

/**
 * Per-model settings win over endpoint-reported limits, then catalog facts, then the
 * provider's defaultModel (meant for models nobody described), then built-in defaults.
 */
export function resolveModelInfo(
  provider: ProviderConfig,
  modelId: string,
  catalog?: CatalogModel,
  reported?: ModelLimits,
): ModelInfo {
  const known = provider.models?.find((m) => m.id === modelId)
  const d = provider.defaultModel
  let cost = known?.cost ?? catalog?.cost ?? d?.cost
  const compat = { ...d?.compat, ...known?.compat }
  const window: [number, ContextWindowSource] =
    known?.contextWindow !== undefined
      ? [known.contextWindow, "settings"]
      : reported?.contextWindow !== undefined
        ? [reported.contextWindow, "provider"]
        : catalog?.contextWindow !== undefined
          ? [catalog.contextWindow, "catalog"]
          : d?.contextWindow !== undefined
            ? [d.contextWindow, "settings"]
            : [DEFAULT_CONTEXT_WINDOW, "default"]
  const dialect = known?.dialect ?? d?.dialect ?? provider.dialect
  const caps: ModelCaps = { ...DEFAULT_CAPS, ...d?.caps, ...catalog?.caps, ...known?.caps }
  const vendor = fastVendor(provider.baseUrl)
  const catalogId = catalogProviderId(provider)
  const ownCatalog =
    vendor !== undefined
      ? catalogId === vendor
      : catalogId === provider.id &&
        ![
          "anthropic",
          "openai",
          "xai",
          "x-ai",
          "google",
          "google-vertex",
          "openrouter",
          "deepinfra",
        ].includes(catalogId ?? "")
  // A borrowed catalog must not turn on a premium option or supply another endpoint's prices.
  const declared = known?.fast ?? d?.fast ?? (ownCatalog ? catalog?.fast : undefined)
  let fast = compatibleFast(declared ?? (vendor ? builtinFastOption(vendor, modelId) : undefined), dialect)
  if (vendor === "anthropic" && fast?.kind === "anthropic-speed" && !anthropicFastCost(modelId))
    fast = undefined
  if (known?.fast === undefined && d?.fast === undefined && vendor) {
    const supportedDialect =
      vendor === "anthropic"
        ? dialect === "anthropic-messages"
        : vendor === "google"
          ? ["google-gemini", "openai-chat", "openai-responses"].includes(dialect)
          : vendor === "openrouter"
            ? ["anthropic-messages", "openai-chat", "openai-responses"].includes(dialect)
            : vendor === "deepinfra"
              ? dialect === "openai-chat"
              : ["openai-chat", "openai-responses"].includes(dialect)
    if (!supportedDialect) fast = undefined
  }
  if (cost) {
    const preset = vendor ? builtinFastOption(vendor, modelId) : undefined
    const matchesPreset =
      !preset ||
      !fast ||
      (preset.kind === fast.kind &&
        (preset.kind !== "service-tier" ||
          (fast.kind === "service-tier" && sameFastTier(preset.value, fast.value))))
    if (
      cost === catalog?.cost &&
      (!ownCatalog || !matchesPreset || (catalog.fast && !compatibleFast(catalog.fast, dialect)))
    ) {
      const { fast: _, ...standard } = cost
      cost = standard
    }
    const premium =
      known?.cost?.fast ??
      d?.cost?.fast ??
      cost.fast ??
      (vendor && dialect === "anthropic-messages" && matchesPreset
        ? builtinFastCost(vendor, modelId)
        : undefined)
    if (premium) cost = { ...cost, fast: premium }
  }
  // Hosted web search: the model's caps, then the provider's compat, then on only at the vendor.
  if (
    caps.webSearch === undefined &&
    (provider.compat?.webSearch ?? defaultWebSearch(dialect, provider.baseUrl))
  ) {
    caps.webSearch = true
  }
  return {
    id: modelId,
    provider: provider.id,
    dialect,
    contextWindow: window[0],
    contextWindowSource: window[1],
    maxOutput:
      known?.maxOutput ?? reported?.maxOutput ?? catalog?.maxOutput ?? d?.maxOutput ?? DEFAULT_MAX_OUTPUT,
    caps,
    ...(fast ? { fast } : declared === false ? { fast: false } : {}),
    ...(cost ? { cost } : {}),
    ...(Object.keys(compat).length ? { compat } : {}),
  }
}
