import { expect, test } from "bun:test"
import type {
  AssistantMessage,
  EventMap,
  ProviderAccount,
  ProviderAdmin,
  ProviderRememberedAccount,
  SessionControl,
  SessionInfo,
} from "@amira/api"
import { createAi, createMockDialect } from "../../../packages/ai/src/index.ts"
import { Agent, EventBus, InterceptorRegistry, ToolRegistry } from "../../../packages/core/src/index.ts"
import { CommandHost, ExtensionHost } from "../../../packages/host/src/index.ts"
import commandsExtension from "../src/index.ts"
import statusExtension from "../src/status.ts"

type Request = EventMap["ui.request"]

/** A ProviderAdmin with ChatGPT accounts kept in memory. */
function fakeAdmin(
  accounts: ProviderAccount[],
  firstUse = true,
  remembered: ProviderRememberedAccount[] = [],
) {
  const calls: string[] = []
  const admin = {
    dialects: () => ["openai-chat"],
    exists: () => false,
    draft: () => undefined,
    storedKeyHint: () => undefined,
    envIsSet: () => false,
    listModels: async () => [],
    describeModels: () => [],
    test: async () => ({ ok: true, latencyMs: 1, message: "ok" }),
    save: async () => "",
    remove: async () => "",
    setKey: async () => "",
    accounts: () => accounts,
    rememberedAccounts: () => remembered,
    login: async (_p, o) => {
      calls.push(`login ${o?.account ?? (o?.new ? "new" : "default")}`)
      o?.onUrl?.("https://auth.example/authorize?id_token_hint=[redacted]")
      const account = { id: "user-1", email: "a@example.com", active: true, signedOut: false }
      return { message: "Signed in to ChatGPT as a@example.com.", account, firstUse }
    },
    logout: async (_p, o) => {
      calls.push(`logout ${o?.account}`)
      return "Signed out."
    },
    useAccount: async (_p, a) => {
      calls.push(`use ${a}`)
      return `Using ChatGPT account ${a}.`
    },
    noticeShown: async (_p, a) => {
      calls.push(`notice ${a}`)
    },
  } satisfies ProviderAdmin
  return { admin, calls }
}

async function setup(
  answer: (r: Request) => unknown,
  admin: ProviderAdmin,
  providers: ReturnType<SessionControl["providers"]> = [],
  extra: { current?: string; replies?: AssistantMessage[] } = {},
) {
  const bus = new EventBus()
  const ext = new ExtensionHost({ bus, interceptors: new InterceptorRegistry(), tools: new ToolRegistry() })
  await ext.load(commandsExtension, "builtin:commands")
  const ai = createAi({
    dialects: [createMockDialect([])],
    providers: [{ id: "mock", dialect: "mock", baseUrl: "" }],
  })
  const agent = new Agent({ ai, model: ai.model("mock/m"), cwd: "/work", bus })
  const control = {
    models: () => ["chatgpt/gpt-plan-1"],
    setModel: () => {},
    info: () => ({
      id: "s1",
      cwd: "/work",
      model: { provider: extra.current ?? "mock", model: extra.current ? "gpt-plan-1" : "m" },
      contextWindow: 1,
      busy: false,
      shell: "bash",
    }),
    replies: () => extra.replies ?? [],
    subagents: () => [],
    setThinking: () => {},
    providers: () => providers,
    providerAdmin: admin,
  } as unknown as SessionControl
  const host = new CommandHost({ registry: ext.commands, bus, ui: ext.ui, control, agent })
  const asked: Request[] = []
  bus.subscribe(
    (e) => {
      if (e.type !== "ui.request") return
      asked.push(e.data)
      const v = answer(e.data)
      if (v === undefined) ext.ui.cancel(e.data.requestId)
      else {
        const problem = ext.ui.respond(e.data.requestId, v)
        if (problem) throw new Error(problem)
      }
    },
    { types: ["ui.request"] },
  )
  const run = async (line: string) => {
    const r = await host.run(line, { frontend: "tui" })
    await bus.flush()
    return { ...r, text: r.output.join("\n") }
  }
  return { run, asked, host }
}

const pick = (r: Request, option: string) =>
  r.kind === "select" && r.options.includes(option) ? option : undefined

test("/provider chatgpt: Continue with ChatGPT signs in and shows the plan notice once with Got it", async () => {
  const { admin, calls } = fakeAdmin([])
  const s = await setup((r) => {
    if (r.kind !== "select") return undefined
    if (r.title === "ChatGPT") return pick(r, "Continue with ChatGPT")
    if (r.title === "You're using your ChatGPT plan") return pick(r, "Got it")
    return undefined
  }, admin)
  const result = await s.run("/provider chatgpt")
  expect(result.ok).toBe(true)
  const menu = s.asked[0] as Extract<Request, { kind: "select" }>
  expect(menu.options).toEqual(["Continue with ChatGPT", "Manage usage"])
  const notice = s.asked[1] as Extract<Request, { kind: "select" }>
  expect(notice.title).toBe("You're using your ChatGPT plan")
  expect(notice.options).toEqual(["Got it"])
  expect(calls).toEqual(["login default", "notice user-1"])
  expect(result.text).toContain("Continue with ChatGPT: opening your browser")
  expect(result.text).toContain("id_token_hint=[redacted]")
  expect(result.text).toContain("Eligible AI requests in Amira use your ChatGPT plan")
  expect(result.text).toContain("https://chatgpt.com/settings/usage")
})

test("a later sign-in shows no notice", async () => {
  const { admin, calls } = fakeAdmin([], false)
  const s = await setup((r) => (r.kind === "select" ? pick(r, "Continue with ChatGPT") : undefined), admin)
  await s.run("/provider chatgpt")
  expect(s.asked.length).toBe(1)
  expect(calls).toEqual(["login default"])
})

test("registrations signed out of earlier are offered as Sign in again as …", async () => {
  const remembered = [
    { id: "oaiapp_1", email: "a@example.com", lastSignedInAt: 2 },
    { id: "oaiapp_2", email: "b@example.com", lastSignedInAt: 1 },
  ]
  const { admin, calls } = fakeAdmin([], false, remembered)
  const s = await setup(
    (r) => (r.kind === "select" ? pick(r, "Sign in again as b@example.com") : undefined),
    admin,
  )
  await s.run("/provider chatgpt")
  const menu = s.asked[0] as Extract<Request, { kind: "select" }>
  expect(menu.options).toEqual([
    "Continue with ChatGPT",
    "Sign in again as a@example.com",
    "Sign in again as b@example.com",
    "Manage usage",
  ])
  expect(menu.descriptions?.slice(0, 3)).toEqual([
    "Sign in to use your ChatGPT plan (Plus or Pro)",
    "Signed out earlier",
    "Signed out earlier",
  ])
  expect(calls).toEqual(["login oaiapp_2"])
})

test("Continue with ChatGPT reuses a single earlier registration, and adds one when several are signed out", async () => {
  const one = fakeAdmin([], false, [{ id: "oaiapp_1", email: "a@example.com" }])
  const s1 = await setup(
    (r) => (r.kind === "select" ? pick(r, "Continue with ChatGPT") : undefined),
    one.admin,
  )
  await s1.run("/provider chatgpt")
  const menu = s1.asked[0] as Extract<Request, { kind: "select" }>
  expect(menu.descriptions?.[0]).toBe("Sign in again as a@example.com")
  // The host picks the remembered registration.
  expect(one.calls).toEqual(["login default"])

  const several = fakeAdmin([
    { id: "oaiapp_1", email: "a@example.com", active: false, signedOut: true },
    { id: "oaiapp_2", email: "b@example.com", active: false, signedOut: true },
  ])
  const s2 = await setup(
    (r) => (r.kind === "select" ? pick(r, "Continue with ChatGPT") : undefined),
    several.admin,
  )
  await s2.run("/provider chatgpt")
  expect((s2.asked[0] as Extract<Request, { kind: "select" }>).descriptions?.[0]).toBe(
    "Add another ChatGPT account",
  )
  expect(several.calls[0]).toBe("login new")
})

test("accounts are listed with the active one marked, and can be switched to or signed out", async () => {
  const accounts: ProviderAccount[] = [
    { id: "user-1", email: "a@example.com", active: true, signedOut: false },
    { id: "user-2", email: "b@example.com", active: false, signedOut: true },
  ]
  const { admin, calls } = fakeAdmin(accounts)
  let step = 0
  const s = await setup((r) => {
    if (r.kind !== "select") return undefined
    if (r.title === "ChatGPT") return pick(r, step === 0 ? "b@example.com" : "a@example.com")
    if (r.title === "ChatGPT account b@example.com") return pick(r, "Use this account")
    if (r.title === "ChatGPT account a@example.com") return pick(r, "Sign out")
    return undefined
  }, admin)
  await s.run("/provider chatgpt")
  const menu = s.asked[0] as Extract<Request, { kind: "select" }>
  expect(menu.options).toEqual([
    "Continue with ChatGPT",
    "a@example.com",
    "b@example.com",
    "Use a model from it",
    "Manage usage",
  ])
  expect(menu.descriptions?.slice(1, 3)).toEqual(["current · signed in", "signed out"])
  const actions = s.asked[1] as Extract<Request, { kind: "select" }>
  expect(actions.options).toEqual(["Continue with ChatGPT", "Use this account"])
  step = 1
  await s.run("/provider chatgpt")
  expect(calls).toEqual(["use user-2", "logout user-1"])
})

test("the /provider list has a fixed ChatGPT entry instead of the chatgpt provider", async () => {
  const { admin } = fakeAdmin([{ id: "user-1", email: "a@example.com", active: true, signedOut: false }])
  const s = await setup(() => undefined, admin, [
    {
      id: "chatgpt",
      dialect: "openai-responses-chatgpt",
      baseUrl: "https://api.openai.com/v1",
      hasKey: true,
    },
  ])
  await s.run("/provider")
  const list = s.asked[0] as Extract<Request, { kind: "select" }>
  expect(list.options).toEqual(["+ Add provider", "ChatGPT"])
  expect(list.descriptions?.[1]).toBe("Use your ChatGPT plan · a@example.com")
})

function statusSetup(provider: string) {
  const bus = new EventBus()
  const host = new ExtensionHost({ bus, interceptors: new InterceptorRegistry(), tools: new ToolRegistry() })
  const ai = createAi({
    dialects: [createMockDialect([])],
    providers: [{ id: "mock", dialect: "mock", baseUrl: "" }],
  })
  const agent = new Agent({ ai, model: ai.model("mock/m"), cwd: "/w", systemPrompt: "", bus })
  const info: SessionInfo = {
    id: agent.sessionId,
    cwd: "/w",
    model: { provider, model: "gpt-plan-1" },
    contextWindow: 1000,
    busy: false,
    shell: "bash",
  }
  host.setSessionControl({ info: () => info } as Partial<SessionControl> as SessionControl, () => agent)
  return host
}

test("the plan label is not in the input area's status row", async () => {
  const plan = statusSetup("chatgpt")
  await plan.load(statusExtension, "builtin:status")
  expect(JSON.stringify(plan.status.snapshot())).not.toContain("ChatGPT plan")
})

const PLAN_PROVIDER = {
  id: "chatgpt",
  dialect: "openai-responses-chatgpt",
  baseUrl: "https://api.openai.com/v1",
  hasKey: true,
}

test("the model picker and completion mark plan models with Using ChatGPT plan · Manage usage", async () => {
  const { admin } = fakeAdmin([])
  const s = await setup(() => undefined, admin, [PLAN_PROVIDER])
  await s.run("/model")
  const picker = s.asked[0] as Extract<Request, { kind: "select" }>
  expect(picker.options).toEqual(["chatgpt/gpt-plan-1"])
  expect(picker.descriptions).toEqual(["Using ChatGPT plan · Manage usage: chatgpt.com/settings/usage"])
  const done = await s.host.complete("/model ")
  expect(done.candidates.map((c) => c.description)).toEqual([
    "Using ChatGPT plan · Manage usage: chatgpt.com/settings/usage",
  ])
  // A settings provider that is only named chatgpt is no plan.
  const other = await setup(() => undefined, admin, [{ ...PLAN_PROVIDER, dialect: "openai-chat" }])
  await other.run("/model")
  expect((other.asked[0] as Extract<Request, { kind: "select" }>).descriptions).toEqual([""])
})

test("a settings provider that is only named chatgpt stays listed as itself", async () => {
  const { admin } = fakeAdmin([])
  const s = await setup(() => undefined, admin, [
    { id: "chatgpt", dialect: "openai-chat", baseUrl: "http://x/v1", hasKey: true },
  ])
  await s.run("/provider")
  const list = s.asked[0] as Extract<Request, { kind: "select" }>
  expect(list.options).toEqual(["+ Add provider", "ChatGPT", "chatgpt"])
})

const reply = (provider: string, model: string, cost: number): AssistantMessage => ({
  role: "assistant",
  content: [],
  model: { provider, model },
  usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, cost },
})

test("/status names the plan, the signed-in account and where usage is managed", async () => {
  const { admin } = fakeAdmin([{ id: "oaiapp_1", email: "a@example.com", active: true, signedOut: false }])
  const s = await setup(() => undefined, admin, [PLAN_PROVIDER], {
    current: "chatgpt",
    replies: [reply("chatgpt", "gpt-plan-1", 0.5)],
  })
  const out = (await s.run("/status")).text
  expect(out).toMatch(
    /Plan\s+Using ChatGPT plan as a@example\.com · Manage usage: chatgpt\.com\/settings\/usage/,
  )
  expect(out).toContain("ChatGPT plan usage is included in your plan")
  expect(out).not.toContain("$0.50")
  const other = await setup(() => undefined, admin, [PLAN_PROVIDER])
  expect((await other.run("/status")).text).not.toContain("ChatGPT plan")
})

test("/usage shows plan usage as included, with Manage usage, and keeps other prices", async () => {
  const { admin } = fakeAdmin([])
  const s = await setup(() => undefined, admin, [PLAN_PROVIDER], {
    replies: [reply("chatgpt", "gpt-plan-1", 0.5), reply("mock", "m", 0.25)],
  })
  const out = (await s.run("/usage")).text
  expect(out).toMatch(/chatgpt\/gpt-plan-1 .*included in your ChatGPT plan/)
  expect(out).not.toContain("$0.50")
  expect(out).toMatch(/total .*\$0\.25/)
  expect(out).toContain("Using ChatGPT plan · Manage usage: chatgpt.com/settings/usage")
  expect(out).toContain("not billed per token")
  const only = await setup(() => undefined, admin, [PLAN_PROVIDER], {
    replies: [reply("chatgpt", "gpt-plan-1", 0.5), reply("chatgpt", "gpt-plan-2", 0.5)],
  })
  expect((await only.run("/usage")).text).toMatch(/total .*included in your ChatGPT plan/)
})
