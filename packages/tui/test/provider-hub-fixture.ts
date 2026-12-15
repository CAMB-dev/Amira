import type {
  ProviderAccount,
  ProviderAdmin,
  ProviderDraft,
  ProviderInfo,
  ProviderRememberedAccount,
  SessionControl,
  ViewDefinition,
} from "@amira/api"
import { createTheme, key, monoTheme, stripAnsi, type Theme, textKey } from "@amira/tui-kit"
import { ProviderConnectionTests } from "../../../extensions/commands/src/provider-tests.ts"
import {
  type ProviderHubAction,
  type ProviderHubData,
  providerView,
} from "../../../extensions/commands/src/provider-view.ts"
import { ExtensionViewer } from "../src/extension-view.ts"

export const darkTheme = createTheme({ theme: "dark", colorDepth: "truecolor", env: {}, platform: "linux" })
export const lightTheme = createTheme({ theme: "light", colorDepth: "truecolor", env: {}, platform: "linux" })
export { monoTheme }

export interface HubFixture {
  providers: ProviderInfo[]
  drafts: Record<string, ProviderDraft>
  accounts: ProviderAccount[]
  current: { provider: string; model: string }
  actions: ProviderHubAction[]
  printed: string[]
  calls: string[]
  /** Resolves the pending sign-in. */
  finishLogin?: (account: ProviderAccount, firstUse?: boolean) => void
  failLogin?: (message: string) => void
  loginOpts?: { account?: string; new?: boolean }
  admin: ProviderAdmin
  session: SessionControl
  data: ProviderHubData
  viewer: ExtensionViewer
  view: ViewDefinition<ProviderHubData>
  render(width?: number, rows?: number, theme?: Theme): string[]
  plain(width?: number, rows?: number): string[]
  press(name: string): void
  type(text: string): void
  /** Lets promise callbacks (login, switch, sign out) settle. */
  settle(): Promise<void>
}

const key3 = (id: string, extra: Partial<ProviderDraft> = {}): ProviderDraft => ({
  id,
  dialect: "openai-chat",
  baseUrl: `https://api.${id}.example/v1`,
  keySource: "auth",
  models: [`${id}-chat`],
  ...extra,
})

/** A hub with a stored-key, an env-key (missing), a local and a ChatGPT provider by default. */
export function hubFixture(
  opts: {
    providers?: ProviderInfo[]
    drafts?: Record<string, ProviderDraft>
    accounts?: ProviderAccount[]
    remembered?: ProviderRememberedAccount[]
    current?: { provider: string; model: string }
    signIn?: boolean
    extra?: number
  } = {},
): HubFixture {
  const providers: ProviderInfo[] = opts.providers ?? [
    {
      id: "chatgpt",
      dialect: "openai-responses-chatgpt",
      baseUrl: "https://api.openai.com/v1",
      hasKey: true,
    },
    { id: "deepseek", dialect: "openai-chat", baseUrl: "https://api.deepseek.com", hasKey: true },
    {
      id: "anthropic",
      dialect: "anthropic-messages",
      baseUrl: "https://api.anthropic.com",
      hasKey: false,
      apiKeyEnv: "ANTHROPIC_API_KEY",
    },
    { id: "lmstudio", dialect: "openai-chat", baseUrl: "http://127.0.0.1:1234/v1", hasKey: true },
  ]
  for (let i = 0; i < (opts.extra ?? 0); i++)
    providers.push({
      id: `extra${i}`,
      dialect: "openai-chat",
      baseUrl: `https://api.extra${i}.example/v1`,
      hasKey: true,
    })
  const drafts: Record<string, ProviderDraft> = opts.drafts ?? {
    deepseek: key3("deepseek", {
      baseUrl: "https://api.deepseek.com",
      models: ["deepseek-chat", "deepseek-reasoner"],
    }),
    anthropic: key3("anthropic", {
      dialect: "anthropic-messages",
      baseUrl: "https://api.anthropic.com",
      keySource: "env",
      apiKeyEnv: "ANTHROPIC_API_KEY",
      models: ["claude-sonnet-4-5"],
    }),
    lmstudio: key3("lmstudio", {
      baseUrl: "http://127.0.0.1:1234/v1",
      keySource: "none",
      models: ["qwen3-coder"],
    }),
    chatgpt: key3("chatgpt", {
      dialect: "openai-responses-chatgpt",
      keySource: "oauth",
      models: ["gpt-5.5"],
    }),
  }
  for (const p of providers) drafts[p.id] ??= key3(p.id)
  const f = {
    providers,
    drafts,
    accounts: opts.accounts ?? [],
    current: opts.current ?? { provider: "deepseek", model: "deepseek-chat" },
    actions: [] as ProviderHubAction[],
    printed: [] as string[],
    calls: [] as string[],
  } as HubFixture
  const signIn = opts.signIn ?? true
  const admin: ProviderAdmin = {
    dialects: () => ["openai-chat", "openai-responses", "anthropic-messages", "google-gemini"],
    cachedVendors: () => [
      {
        id: "deepseek",
        name: "DeepSeek",
        dialect: "openai-chat",
        baseUrl: "https://api.deepseek.com",
        env: ["DEEPSEEK_API_KEY"],
        models: ["deepseek-chat"],
      },
      {
        id: "anthropic",
        name: "Anthropic",
        dialect: "anthropic-messages",
        baseUrl: "https://api.anthropic.com",
        env: ["ANTHROPIC_API_KEY"],
        models: ["claude-sonnet-4-5"],
      },
      {
        id: "kimi",
        name: "Moonshot Kimi",
        dialect: "openai-chat",
        baseUrl: "https://api.moonshot.ai/v1",
        env: ["MOONSHOT_API_KEY"],
        models: [],
      },
    ],
    exists: (id) => f.providers.some((p) => p.id === id),
    draft: (id) => f.drafts[id],
    storedKeyHint: (id) => (id === "deepseek" ? "…wxyz" : undefined),
    envIsSet: () => false,
    listModels: async () => [],
    describeModels: (_d, ids) =>
      ids.map((id) => ({ id, contextWindow: 128_000, cost: { input: 0.27, output: 1.1 }, inCatalog: true })),
    test: async () => ({ ok: true, latencyMs: 12, message: "OK" }),
    save: async () => "Saved",
    remove: async () => "Removed",
    setKey: async () => "Stored",
    ...(signIn
      ? {
          accounts: () => f.accounts.map((a) => ({ ...a })),
          rememberedAccounts: () => opts.remembered ?? [],
          login: (
            _provider: string,
            o?: { account?: string; new?: boolean; signal?: AbortSignal; onUrl?: (url: string) => void },
          ) => {
            f.calls.push(`login ${o?.account ?? (o?.new ? "new" : "default")}`)
            f.loginOpts = { ...(o?.account ? { account: o.account } : {}), ...(o?.new ? { new: true } : {}) }
            o?.onUrl?.("https://auth.example/authorize?state=1")
            return new Promise((resolve, reject) => {
              o?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
              f.finishLogin = (account, firstUse = false) => {
                f.accounts = [
                  ...f.accounts.map((a) => ({ ...a, active: false })),
                  { ...account, active: true },
                ]
                resolve({ message: `Signed in as ${account.email}.`, account, firstUse })
              }
              f.failLogin = (message) => reject(new Error(message))
            })
          },
          logout: async (_provider: string, o?: { account?: string }) => {
            f.calls.push(`logout ${o?.account}`)
            f.accounts = f.accounts.filter((a) => a.id !== o?.account)
            return `Signed out ${o?.account}.`
          },
          useAccount: async (_provider: string, account: string) => {
            f.calls.push(`use ${account}`)
            f.accounts = f.accounts.map((a) => ({ ...a, active: a.id === account }))
            return `ChatGPT account: ${account}`
          },
          noticeShown: async (_provider: string, account: string) => {
            f.calls.push(`notice ${account}`)
          },
        }
      : {}),
  }
  const session = {
    providers: () => f.providers,
    models: () => f.providers.flatMap((p) => (f.drafts[p.id]?.models ?? []).map((m) => `${p.id}/${m}`)),
    info: () => ({
      id: "s1",
      cwd: "/work",
      model: f.current,
      contextWindow: 128_000,
      busy: false,
      shell: "auto",
    }),
  } as unknown as SessionControl
  const data: ProviderHubData = {
    sessionId: "s1",
    session,
    admin,
    tests: new ProviderConnectionTests(),
    onAction: (action) => f.actions.push(action),
  }
  const view = providerView()
  let theme: Theme = monoTheme
  let width = 120
  let rows = 34
  const viewer = new ExtensionViewer(view, data, {
    // As /provider opens it: on the provider in use.
    state: {
      focused: "providers.cards",
      selected: { "providers.cards": f.current.provider === "chatgpt" ? "__chatgpt__" : f.current.provider },
    },
    onPrint: (text) => f.printed.push(text),
  })
  viewer.mount()
  Object.assign(f, {
    admin,
    session,
    data,
    view,
    viewer,
    render: (w = width, r = rows, t = theme) => {
      width = w
      rows = r
      theme = t
      return viewer.render(w, { theme: t, color: t !== monoTheme, rows: r })
    },
    plain: (w = width, r = rows) => f.render(w, r, theme).map((l) => stripAnsi(l).trimEnd()),
    press: (name: string) => {
      viewer.handleInput(name.length === 1 ? textKey(name) : key(name))
      f.render()
    },
    type: (text: string) => {
      for (const ch of text) viewer.handleInput(textKey(ch))
      f.render()
    },
    settle: async () => {
      for (let i = 0; i < 5; i++) await Promise.resolve()
      f.render()
    },
  })
  f.render()
  return f
}
