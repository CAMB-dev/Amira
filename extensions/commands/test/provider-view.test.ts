import { expect, test } from "bun:test"
import type {
  ProviderAccount,
  ProviderAdmin,
  SessionControl,
  UiContext,
  UiControl,
  UiState,
} from "@amira/api"
import { ProviderConnectionTests } from "../src/provider-tests.ts"
import {
  ADD_PROVIDER_KEY,
  CHATGPT_KEY,
  type ProviderHubAction,
  type ProviderHubData,
  type ProviderPage,
  providerView,
} from "../src/provider-view.ts"

function makeHub(
  providers: ReturnType<SessionControl["providers"]> = [
    { id: "deepseek", dialect: "openai-chat", baseUrl: "https://api.deepseek.com", hasKey: true },
    {
      id: "anthropic",
      dialect: "anthropic-messages",
      baseUrl: "https://api.anthropic.com",
      hasKey: false,
      apiKeyEnv: "ANTHROPIC_API_KEY",
    },
  ],
  current = { provider: "deepseek", model: "deepseek-chat" },
) {
  const actions: ProviderHubAction[] = []
  let closed = 0
  let redraws = 0
  let lastPatch: Partial<UiState> | undefined
  const pages: ProviderPage[] = []
  const printed: string[] = []
  let confirmAnswer = true
  /** Each confirmation asked, with the message on screen when it was asked. */
  const asked: { question: string; message?: string }[] = []
  const admin: ProviderAdmin = {
    dialects: () => ["openai-chat", "openai-responses", "anthropic-messages", "google-gemini"],
    cachedVendors: () => [
      {
        id: "anthropic",
        name: "Anthropic",
        dialect: "anthropic-messages",
        baseUrl: "https://api.anthropic.com",
        env: ["ANTHROPIC_API_KEY"],
        models: [],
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
    exists: (id) => providers.some((p) => p.id === id),
    draft: (id) =>
      id === "deepseek"
        ? {
            id,
            dialect: "openai-chat",
            baseUrl: "https://api.deepseek.com",
            keySource: "auth",
            models: ["deepseek-chat", "deepseek-reasoner"],
          }
        : id === "anthropic"
          ? {
              id,
              dialect: "anthropic-messages",
              baseUrl: "https://api.anthropic.com",
              keySource: "env",
              apiKeyEnv: "ANTHROPIC_API_KEY",
              models: ["claude-sonnet-4-5"],
            }
          : undefined,
    storedKeyHint: (id) => (id === "deepseek" ? "…wxyz" : undefined),
    envIsSet: () => false,
    listModels: async () => [],
    describeModels: (_d, ids) =>
      ids.map((id) => ({
        id,
        contextWindow: 128_000,
        cost: { input: 0.27, output: 1.1 },
        inCatalog: true,
      })),
    test: async () => ({ ok: true, latencyMs: 12, message: "OK" }),
    save: async () => "Saved",
    remove: async () => "Removed",
    setKey: async () => "Stored",
  }
  const session = {
    providers: () => providers,
    models: () => ["deepseek/deepseek-chat", "deepseek/deepseek-reasoner"],
    info: () => ({
      id: "s1",
      cwd: "/work",
      model: current,
      contextWindow: 128_000,
      busy: false,
      shell: "auto",
    }),
  } as unknown as SessionControl
  const tests = new ProviderConnectionTests()
  const data: ProviderHubData = {
    sessionId: "s1",
    session,
    admin,
    tests,
    onAction: (action) => actions.push(action),
  }
  const state: UiState = {
    selected: {},
    expanded: {},
    activeTabs: {},
    scroll: {},
    inputValues: {},
  }
  const ctx: UiContext = {
    width: 120,
    height: 30,
    now: Date.now(),
    toolDetail: "summary",
    state,
  }
  const control: UiControl = {
    close: () => {
      closed++
    },
    pushPage: (page) => {
      pages.push(page.data as ProviderPage)
    },
    popPage: () => {
      pages.pop()
    },
    requestRender: () => {
      redraws++
    },
    print: (text) => {
      printed.push(text)
    },
    prompt: async () => undefined,
    confirm: async (question) => {
      asked.push({ question, ...(data.message ? { message: data.message.text } : {}) })
      return confirmAnswer
    },
    setState: (patch) => {
      lastPatch = patch
    },
    focus: () => {},
  }
  const view = providerView()
  /** The tree for the page on top, as the host would draw it. */
  const ui = () => {
    const page = pages.at(-1)
    return view.ui!(data, page ? { ...ctx, page: { depth: pages.length, data: page } } : ctx)
  }
  const event = (e: Parameters<NonNullable<typeof view.onEvent>>[0]) => {
    ui()
    view.onEvent!(e, data, control)
  }
  return {
    view,
    data,
    ctx,
    control,
    actions,
    pages,
    printed,
    ui,
    json: () => JSON.stringify(ui()),
    event,
    confirm: (answer: boolean) => {
      confirmAnswer = answer
    },
    asked,
    closed: () => closed,
    redraws: () => redraws,
    lastPatch: () => lastPatch,
  }
}

const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

function withChatgpt(
  hub: ReturnType<typeof makeHub>,
  accounts: ProviderAccount[],
  opts: { ignoreAbort?: boolean } = {},
) {
  const calls: string[] = []
  let finish: ((firstUse: boolean) => void) | undefined
  Object.assign(hub.data.admin, {
    accounts: () => accounts,
    login: (
      _p: string,
      o?: { account?: string; new?: boolean; signal?: AbortSignal; onUrl?: (u: string) => void },
    ) => {
      calls.push(`login ${o?.account ?? (o?.new ? "new" : "default")}`)
      o?.onUrl?.("https://auth.example/authorize")
      return new Promise((resolve, reject) => {
        if (!opts.ignoreAbort) o?.signal?.addEventListener("abort", () => reject(new Error("aborted")))
        finish = (firstUse) =>
          resolve({
            message: "Signed in as new@example.com.",
            account: { id: "u9", email: "new@example.com", active: true, signedOut: false },
            firstUse,
          })
      })
    },
    logout: async (_p: string, o?: { account?: string }) => {
      calls.push(`logout ${o?.account}`)
      return `Signed out ${o?.account}.`
    },
    useAccount: async (_p: string, a: string) => {
      calls.push(`use ${a}`)
      return `Using ChatGPT account ${a}.`
    },
    noticeShown: async (_p: string, a: string) => {
      calls.push(`notice ${a}`)
    },
  })
  return { calls, finish: (firstUse = false) => finish?.(firstUse) }
}

test("the wall has a card per provider with its connection, status spelled out, models and next step", () => {
  const hub = makeHub()
  expect(hub.view.title(hub.data, hub.ctx)).toBe("Providers (2)")
  const json = hub.json()
  expect(json).toContain('"type":"cards"')
  expect(json).toContain("API key · auth.json")
  expect(json).toContain("API key · $ANTHROPIC_API_KEY")
  expect(json).toContain("key ready")
  expect(json).toContain("key missing")
  expect(json).toContain("2 models · ")
  expect(json).toContain("not tested")
  // Next steps: the key is missing, or the provider is in use.
  expect(json).toContain('{"kind":"text","text":"k"},{"kind":"accent","text":" set key"}')
  expect(json).toContain("in use")
  expect(json).toContain("+ Add provider")
  // Without sign-in support there is no ChatGPT card.
  expect(json).not.toContain(CHATGPT_KEY)
})

test("cards are grouped by how they connect, and / searches them", () => {
  const hub = makeHub([
    { id: "deepseek", dialect: "openai-chat", baseUrl: "https://api.deepseek.com", hasKey: true },
    { id: "lmstudio", dialect: "openai-chat", baseUrl: "http://127.0.0.1:1234/v1", hasKey: true },
  ])
  const cards = (
    hub.ui() as { children: { node: { type: string; items?: { key: string; group?: string }[] } }[] }
  ).children.find((c) => c.node.type === "cards")!.node.items!
  expect(cards.map((c) => [c.key, c.group])).toEqual([
    ["deepseek", "API key"],
    ["lmstudio", "Local"],
    [ADD_PROVIDER_KEY, undefined],
  ])
  hub.ctx.state.inputValues["providers.search"] = "local"
  expect(hub.json()).not.toContain('"key":"deepseek"')
  expect(hub.json()).toContain('"key":"lmstudio"')
  hub.ctx.state.inputValues["providers.search"] = "zzz"
  expect(hub.json()).toContain('No provider matches \\"zzz\\".')
})

test("Enter on a card opens its page; the page has details, models, settings.json and the actions", () => {
  const hub = makeHub()
  hub.event({ type: "activate", id: "providers.cards", key: "deepseek" })
  expect(hub.pages).toEqual([{ page: "provider", id: "deepseek" }])
  expect(hub.closed()).toBe(0)
  const json = hub.json()
  for (const text of [
    "Use model",
    "Edit",
    "Set key",
    "Test",
    "Remove",
    "deepseek-reasoner",
    "auth.json (…wxyz)",
  ])
    expect(json).toContain(text)
  expect(json).toContain("Providers")
  expect(json).toContain("not tested this session")
  // Each action button hands the provider back to /provider and closes the hub.
  hub.event({ type: "activate", id: "provider.edit", key: "provider.edit" })
  expect(hub.actions.at(-1)).toEqual({ kind: "edit", id: "deepseek" })
  hub.event({ type: "key", key: "t" })
  expect(hub.actions.at(-1)).toEqual({ kind: "test", id: "deepseek" })
  hub.event({ type: "key", key: "d" })
  expect(hub.actions.at(-1)).toEqual({ kind: "remove", id: "deepseek" })
  hub.event({ type: "activate", id: "provider.use", key: "provider.use" })
  expect(hub.actions.at(-1)).toEqual({ kind: "use", id: "deepseek" })
  expect(hub.closed()).toBe(4)
})

test("a missing key says how to set it, and letters on the wall act on the selected card", () => {
  const hub = makeHub()
  hub.event({ type: "select", id: "providers.cards", key: "anthropic" })
  hub.ctx.state.selected["providers.cards"] = "anthropic"
  expect(hub.json()).toContain('"text":"k"},{"kind":"muted","text":" set key"}')
  hub.event({ type: "key", key: "k" })
  expect(hub.actions.at(-1)).toEqual({ kind: "key", id: "anthropic" })
  hub.event({ type: "key", key: "e" })
  expect(hub.actions.at(-1)).toEqual({ kind: "edit", id: "anthropic" })
  hub.event({ type: "activate", id: "providers.cards", key: "anthropic" })
  expect(hub.json()).toContain(
    "No key: set ANTHROPIC_API_KEY in your shell, or press k to store one in ~/.amira/auth.json.",
  )
})

test("the Add page keeps popular vendors, protocols, Custom form and the catalog filter", () => {
  const hub = makeHub([], { provider: "", model: "" })
  hub.event({ type: "key", key: "a" })
  expect(hub.pages).toEqual([{ page: "add" }])
  const json = hub.json()
  for (const text of [
    "Popular vendors",
    "Anthropic",
    "DeepSeek",
    "OpenAI-Compat",
    "Custom form",
    "Moonshot Kimi",
  ])
    expect(json.toLowerCase()).toContain(text.toLowerCase())
  hub.ctx.state.inputValues["providers.vendorFilter"] = "kimi"
  const filtered = hub.json()
  expect(filtered).toContain("Moonshot Kimi")
  expect(filtered).not.toContain("(anthropic)")
  hub.event({ type: "activate", id: "vendor:deepseek", key: "deepseek" })
  expect(hub.actions.at(-1)).toEqual({ kind: "add", choice: "deepseek" })
  hub.event({ type: "activate", id: "protocol:openai-chat", key: "openai-chat" })
  expect(hub.actions.at(-1)).toEqual({ kind: "add", choice: "openai-chat" })
  hub.event({ type: "activate", id: "providers.add.custom", key: "providers.add.custom" })
  expect(hub.actions.at(-1)).toEqual({ kind: "add" })
  hub.event({ type: "activate", id: "providers.vendors", key: "kimi" })
  expect(hub.actions.at(-1)).toEqual({ kind: "add", choice: "kimi" })
})

test("onOpen drills into the page it is asked to, e.g. back on a provider after editing it", () => {
  const hub = makeHub()
  hub.data.open = { page: "provider", id: "anthropic" }
  hub.view.onOpen!(hub.data, hub.control)
  expect(hub.pages).toEqual([{ page: "provider", id: "anthropic" }])
  expect(hub.data.open).toBeUndefined()
})

const PLAN = [
  { id: "deepseek", dialect: "openai-chat", baseUrl: "https://api.deepseek.com", hasKey: true },
  { id: "chatgpt", dialect: "openai-responses-chatgpt", baseUrl: "https://api.openai.com/v1", hasKey: true },
]

test("the ChatGPT card replaces the chatgpt provider and says what to do next", () => {
  const hub = makeHub(PLAN)
  withChatgpt(hub, [])
  let json = hub.json()
  expect(json).toContain(`"key":"${CHATGPT_KEY}"`)
  expect(json).not.toContain('"key":"chatgpt"')
  expect(json).toContain("not signed in")
  expect(json).toContain('{"kind":"text","text":"c"},{"kind":"accent","text":" Continue with ChatGPT"}')
  const hub2 = makeHub(PLAN, { provider: "chatgpt", model: "gpt-plan-1" })
  withChatgpt(hub2, [{ id: "u1", email: "a@example.com", active: true, signedOut: false }])
  json = hub2.json()
  expect(json).toContain("signed in · a@example.com")
  expect(json).toContain('"text":"Using ChatGPT plan"')
  expect(json).toContain('{"kind":"text","text":"m"},{"kind":"accent","text":" Manage usage"}')
  hub2.ctx.state.selected["providers.cards"] = CHATGPT_KEY
  hub2.event({ type: "key", key: "m" })
  expect(hub2.printed.at(-1)).toBe("Manage usage: https://chatgpt.com/settings/usage")
})

test("ChatGPT page: accounts with the active one, signed-out rows, switch and sign out with a confirmation", async () => {
  const hub = makeHub(PLAN, { provider: "chatgpt", model: "gpt-plan-1" })
  const accounts: ProviderAccount[] = [
    { id: "u1", email: "a@example.com", active: true, signedOut: false },
    { id: "u2", email: "b@example.com", active: false, signedOut: false },
    { id: "u3", email: "c@example.com", active: false, signedOut: true },
  ]
  const chat = withChatgpt(hub, accounts)
  hub.event({ type: "activate", id: "providers.cards", key: CHATGPT_KEY })
  expect(hub.pages).toEqual([{ page: "chatgpt" }])
  const json = hub.json()
  for (const text of [
    "a@example.com",
    "active",
    "signed out",
    "Continue with ChatGPT",
    "Manage usage",
    "your ChatGPT plan · no API key",
    "c@example.com: the sign-in expired or was revoked. Continue with ChatGPT to sign in again.",
  ])
    expect(json).toContain(text)
  // s switches to the selected account.
  hub.ctx.state.selected["chatgpt.accounts"] = "u2"
  hub.event({ type: "select", id: "chatgpt.accounts", key: "u2" })
  hub.event({ type: "key", key: "s" })
  await settle()
  expect(chat.calls).toEqual(["use u2"])
  expect(hub.data.message?.text).toBe("Using ChatGPT account u2.")
  // o signs out after the confirmation; no keeps it.
  hub.confirm(false)
  hub.event({ type: "key", key: "o" })
  await settle()
  expect(chat.calls).toEqual(["use u2"])
  expect(hub.data.message?.text).toBe("Kept it.")
  hub.confirm(true)
  hub.event({ type: "activate", id: "chatgpt.signout", key: "chatgpt.signout" })
  await settle()
  expect(chat.calls).toEqual(["use u2", "logout u2"])
  // Enter on a signed-out row signs it in again.
  hub.event({ type: "activate", id: "chatgpt.accounts", key: "u3" })
  expect(chat.calls.at(-1)).toBe("login u3")
  expect(hub.json()).toContain("Signing in again as c@example.com")
  hub.event({ type: "activate", id: "chatgpt.cancel", key: "chatgpt.cancel" })
  await settle()
  expect(hub.data.login).toBeUndefined()
  expect(hub.data.message?.text).toBe("Sign-in cancelled.")
  expect(hub.closed()).toBe(0)
})

test("Continue with ChatGPT waits for the browser in the page, then shows the one-time notice with Got it", async () => {
  const hub = makeHub(PLAN)
  const chat = withChatgpt(hub, [])
  hub.event({ type: "activate", id: "providers.cards", key: CHATGPT_KEY })
  hub.event({ type: "key", key: "c" })
  expect(chat.calls).toEqual(["login new"])
  let json = hub.json()
  expect(json).toContain("Waiting for you to sign in in your browser")
  expect(json).toContain("https://auth.example/authorize")
  chat.finish(true)
  await settle()
  json = hub.json()
  expect(json).toContain("You're using your ChatGPT plan")
  expect(json).toContain('"label":"Got it"')
  // The new account is active, but the model stays: pick one with u.
  expect(hub.data.message?.text).toBe("Signed in as new@example.com. Pick a model with u.")
  hub.event({ type: "activate", id: "chatgpt.notice.ok", key: "chatgpt.notice.ok" })
  await settle()
  expect(chat.calls).toEqual(["login new", "notice u9"])
  expect(hub.json()).not.toContain("Got it")
})

test("the signed-out active account signs in again with c; u and t hand the plan back to /provider", () => {
  const hub = makeHub(PLAN)
  const chat = withChatgpt(hub, [{ id: "u1", email: "a@example.com", active: true, signedOut: true }])
  hub.ctx.state.selected["providers.cards"] = CHATGPT_KEY
  hub.event({ type: "key", key: "u" })
  expect(hub.actions).toEqual([])
  expect(hub.data.message?.text).toBe("Sign in first: Continue with ChatGPT.")
  hub.event({ type: "key", key: "c" })
  expect(chat.calls).toEqual(["login u1"])
  const hub2 = makeHub(PLAN)
  withChatgpt(hub2, [{ id: "u1", email: "a@example.com", active: true, signedOut: false }])
  hub2.ctx.state.selected["providers.cards"] = CHATGPT_KEY
  hub2.event({ type: "key", key: "u" })
  expect(hub2.actions).toEqual([{ kind: "use", id: "chatgpt" }])
})

test("closing the hub cancels a sign-in and records a pending notice as shown", async () => {
  const hub = makeHub(PLAN)
  const chat = withChatgpt(hub, [])
  hub.event({ type: "activate", id: "providers.cards", key: CHATGPT_KEY })
  hub.event({ type: "key", key: "c" })
  const login = hub.data.login
  hub.view.onClose!(hub.data)
  expect(login?.controller.signal.aborted).toBe(true)
  expect(hub.actions.at(-1)).toEqual({ kind: "close" })
  hub.data.notice = { account: "u9" }
  hub.view.onClose!(hub.data)
  await settle()
  expect(chat.calls).toContain("notice u9")
})

test("remembered registrations are Sign in again rows; Enter on one signs it in again", () => {
  const hub = makeHub(PLAN)
  const chat = withChatgpt(hub, [{ id: "u1", email: "a@example.com", active: true, signedOut: false }])
  Object.assign(hub.data.admin, { rememberedAccounts: () => [{ id: "r1", email: "old@example.com" }] })
  hub.event({ type: "activate", id: "providers.cards", key: CHATGPT_KEY })
  const json = hub.json()
  expect(json).toContain("Sign in again as old@example.com")
  expect(json).toContain('"key":"remembered:r1"')
  hub.event({ type: "activate", id: "chatgpt.accounts", key: "remembered:r1" })
  expect(chat.calls).toEqual(["login r1"])
  expect(hub.json()).toContain("Signing in again as old@example.com")
})

test("while signing in, an action that closes the hub asks first; Close and Esc cancel the sign-in and say so", async () => {
  const hub = makeHub(PLAN)
  withChatgpt(hub, [{ id: "u1", email: "a@example.com", active: true, signedOut: false }])
  hub.event({ type: "activate", id: "providers.cards", key: CHATGPT_KEY })
  hub.event({ type: "activate", id: "chatgpt.continue", key: "chatgpt.continue" })
  const login = hub.data.login!
  // No: the sign-in goes on and the hub stays.
  hub.confirm(false)
  hub.event({ type: "key", key: "u" })
  await settle()
  expect(hub.asked.at(-1)?.question).toBe("Cancel the sign-in in progress?")
  expect(hub.actions).toEqual([])
  expect(hub.closed()).toBe(0)
  expect(hub.data.login).toBe(login)
  expect(hub.data.message?.text).toBe("Still waiting for the browser.")
  // Yes: cancelled, then the action.
  hub.confirm(true)
  hub.event({ type: "activate", id: "providers.close", key: "providers.close" })
  await settle()
  expect(login.controller.signal.aborted).toBe(true)
  expect(hub.actions.at(-1)).toEqual({ kind: "close" })
  expect(hub.closed()).toBe(1)
  expect(hub.printed.at(-1)).toBe("Sign-in cancelled.")
  // Esc (the host closing the view) cannot ask: it cancels and says so.
  const hub2 = makeHub(PLAN)
  withChatgpt(hub2, [])
  hub2.ctx.state.selected["providers.cards"] = CHATGPT_KEY
  hub2.event({ type: "key", key: "c" })
  expect(hub2.data.login).toBeDefined()
  hub2.view.onClose!(hub2.data)
  await settle()
  expect(hub2.printed.at(-1)).toBe("Sign-in cancelled.")
})

test("c on the wall opens the ChatGPT page and starts the sign-in there; the Add page button does too", () => {
  const hub = makeHub(PLAN)
  const chat = withChatgpt(hub, [])
  hub.ctx.state.selected["providers.cards"] = CHATGPT_KEY
  hub.event({ type: "key", key: "c" })
  expect(hub.pages).toEqual([{ page: "chatgpt" }])
  expect(chat.calls).toEqual(["login new"])
  const json = hub.json()
  expect(json).toContain("https://auth.example/authorize")
  expect(json).toContain('"id":"chatgpt.cancel"')
  // Without an opened browser the page does not claim one opened.
  expect(json).toContain("Open this link in a browser on this computer:")
  expect(json).not.toContain("Amira opened your browser")

  const add = makeHub(PLAN)
  const addChat = withChatgpt(add, [])
  add.event({ type: "key", key: "a" })
  expect(add.json()).toContain('"label":"Continue with ChatGPT"')
  add.event({ type: "activate", id: "providers.add.chatgpt", key: "providers.add.chatgpt" })
  // One page at a time over the wall: the ChatGPT page replaced the Add page.
  expect(add.pages).toEqual([{ page: "chatgpt" }])
  expect(addChat.calls).toEqual(["login new"])
})

test("a sign-in that finishes after Cancel says so and keeps the first-use notice", async () => {
  const hub = makeHub(PLAN)
  const chat = withChatgpt(hub, [], { ignoreAbort: true })
  hub.event({ type: "activate", id: "providers.cards", key: CHATGPT_KEY })
  hub.event({ type: "key", key: "c" })
  hub.event({ type: "activate", id: "chatgpt.cancel", key: "chatgpt.cancel" })
  expect(hub.data.message?.text).toBe("Cancelling the sign-in.")
  chat.finish(true)
  await settle()
  expect(hub.data.message?.text).toBe(
    "The sign-in finished before it could be cancelled. Signed in as new@example.com. Pick a model with u.",
  )
  expect(hub.data.notice).toEqual({ account: "u9" })
})

test("Switch and Sign out act on the selected row only, and the buttons follow the selection", async () => {
  const hub = makeHub(PLAN, { provider: "chatgpt", model: "gpt-plan-1" })
  const chat = withChatgpt(hub, [
    { id: "u1", email: "a@example.com", active: true, signedOut: false },
    { id: "u3", email: "c@example.com", active: false, signedOut: true },
  ])
  Object.assign(hub.data.admin, { rememberedAccounts: () => [{ id: "r1", email: "old@example.com" }] })
  // On the wall, s and o open the page to pick the account.
  hub.ctx.state.selected["providers.cards"] = CHATGPT_KEY
  hub.event({ type: "key", key: "s" })
  expect(hub.pages).toEqual([{ page: "chatgpt" }])
  expect(hub.data.message?.text).toBe("Pick the account to switch to.")
  // The first row (the active account) is selected: Sign out, no Switch.
  let json = hub.json()
  expect(json).toContain('"label":"Sign out"')
  expect(json).not.toContain('"label":"Switch"')
  hub.event({ type: "key", key: "s" })
  expect(hub.data.message?.text).toBe("a@example.com is already the active account.")
  // A signed-out row: Sign in again, and s/o say why not.
  hub.ctx.state.selected["chatgpt.accounts"] = "u3"
  hub.event({ type: "select", id: "chatgpt.accounts", key: "u3" })
  json = hub.json()
  expect(json).toContain('"label":"Sign in again"')
  expect(json).not.toContain('"label":"Sign out"')
  hub.event({ type: "key", key: "s" })
  expect(hub.data.message?.text).toBe("c@example.com is already signed out; sign in again first.")
  hub.event({ type: "key", key: "o" })
  expect(hub.data.message?.text).toBe("c@example.com is already signed out; sign in again first.")
  hub.ctx.state.selected["chatgpt.accounts"] = "remembered:r1"
  hub.event({ type: "select", id: "chatgpt.accounts", key: "remembered:r1" })
  hub.event({ type: "key", key: "o" })
  expect(hub.data.message?.text).toBe("old@example.com is already signed out; sign in again first.")
  await settle()
  expect(chat.calls).toEqual([])
  hub.event({ type: "activate", id: "chatgpt.again", key: "chatgpt.again" })
  expect(chat.calls).toEqual(["login r1"])
})

test("signing out the account in use warns in the view before the user confirms", async () => {
  const hub = makeHub(PLAN, { provider: "chatgpt", model: "gpt-plan-1" })
  const chat = withChatgpt(hub, [{ id: "u1", email: "a@example.com", active: true, signedOut: false }])
  hub.event({ type: "activate", id: "providers.cards", key: CHATGPT_KEY })
  hub.confirm(true)
  hub.event({ type: "key", key: "o" })
  await settle()
  expect(hub.asked.at(-1)?.question).toBe("Sign out a@example.com?")
  expect(hub.asked.at(-1)?.message).toContain(
    "It is the account in use: requests to ChatGPT plan models will fail",
  )
  expect(hub.asked.at(-1)?.message).toContain("Amira remembers the account (without tokens)")
  expect(chat.calls).toEqual(["logout u1"])
})
