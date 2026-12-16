// The ChatGPT plan (Sign in with ChatGPT) dialect: only fake servers, never OpenAI.
import { expect, test } from "bun:test"
import { createAi } from "../src/client.ts"
import type { DialectContext } from "../src/dialect.ts"
import { BUILTIN_DIALECTS } from "../src/dialects/index.ts"
import {
  CHATGPT_DIALECT,
  chatgptBody,
  openaiResponsesChatgpt,
} from "../src/dialects/openai-responses-chatgpt.ts"
import { describeModelError, modelErrorKind } from "../src/errors.ts"
import { listModels } from "../src/probe.ts"
import { type CapabilityMemory, type ProviderAuth, ProviderAuthError } from "../src/provider-auth.ts"
import type { Message, StreamEvent } from "../src/types.ts"
import { namedSSE, req, run, sse } from "./dialect-helpers.ts"
import { events } from "./helpers.ts"

const completed = { type: "response.completed", response: { status: "completed" } }
const tool = { name: "read", description: "Read a file", parameters: { type: "object", properties: {} } }

/** A context whose fetch answers from `responses` in turn and records each request. */
function ctxWith(responses: (() => Response)[], auth?: ProviderAuth, extra: Partial<DialectContext> = {}) {
  const seen: { body: any; headers: any }[] = []
  let i = 0
  const ctx: DialectContext = {
    endpoint: { baseUrl: "http://test/v1" },
    signal: new AbortController().signal,
    fetch: (async (_url: string, init: RequestInit) => {
      seen.push({ body: JSON.parse(init.body as string), headers: init.headers })
      return responses[Math.min(i++, responses.length - 1)]!()
    }) as unknown as typeof fetch,
    ...(auth ? { auth } : {}),
    ...extra,
  }
  return { ctx, seen }
}

function fakeAuth(tokens: string[]) {
  const state = { forced: 0, rejected: 0, calls: 0, accounts: [] as (string | undefined)[], active: "acct" }
  const auth: ProviderAuth = {
    ready: () => true,
    token: async (o) => {
      state.calls++
      state.accounts.push(o?.account)
      if (o?.force) state.forced++
      return tokens[Math.min(state.forced, tokens.length - 1)]!
    },
    rejected: (account, token) => {
      state.rejected++
      state.accounts.push(`rejected ${account} ${token}`)
    },
    account: () => state.active,
    label: (account) => (account === "acct" ? "a@example.com" : undefined),
  }
  return { auth, state }
}

const json = (status: number, body: unknown) => () =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

test("sends only the plan's fields: store false, stream true, instructions, namespaced tools", () => {
  const body = chatgptBody(
    req(CHATGPT_DIALECT, {
      systemPrompt: "be brief",
      tools: [tool],
      maxTokens: 500,
      temperature: 0.2,
      reasoning: { effort: "high" },
      fastMode: true,
    }),
  )
  expect(body).toEqual({
    model: "m",
    instructions: "be brief",
    input: [],
    stream: true,
    store: false,
    tools: [
      {
        type: "namespace",
        name: "amira",
        description: expect.any(String),
        tools: [{ type: "function", ...tool, strict: false }],
      },
    ],
    reasoning: { effort: "high", summary: "auto" },
  })
})

test.each([
  "background",
  "conversation",
  "max_output_tokens",
  "max_tool_calls",
  "metadata",
  "moderation",
  "multi_agent",
  "prompt",
  "prompt_cache_retention",
  "safety_identifier",
  "temperature",
  "top_logprobs",
  "top_p",
  "truncation",
  "user",
  "previous_response_id",
  "service_tier",
  "include",
  "parallel_tool_calls",
])("never sends %s", (field) => {
  const body = chatgptBody(
    req(CHATGPT_DIALECT, {
      systemPrompt: "s",
      tools: [tool],
      maxTokens: 10,
      temperature: 1,
      reasoning: { effort: "low" },
      fastMode: true,
      forceStandard: true,
    }),
  )
  expect(Object.hasOwn(body, field)).toBe(false)
})

test("never offers hosted tools, and no system-role message", () => {
  const r = req(CHATGPT_DIALECT, { systemPrompt: "sys", tools: [tool] }, { webSearch: true })
  const body = chatgptBody(r)
  expect(JSON.stringify(body.tools)).not.toContain("web_search")
  expect(JSON.stringify(body.input)).not.toContain('"system"')
})

test("replays reasoning, calls under the namespace, and their outputs in order", () => {
  const sig = (value: string) => ({ dialect: CHATGPT_DIALECT, value })
  const messages: Message[] = [
    { role: "user", content: [{ type: "text", text: "hi" }] },
    {
      role: "assistant",
      model: { provider: "test", model: "m" },
      content: [
        {
          type: "thinking",
          text: "plan",
          signature: sig(JSON.stringify({ id: "rs_1", encrypted_content: "enc" })),
        },
        { type: "toolCall", id: "call_1", name: "read", args: { path: "a" } },
      ],
    },
    {
      role: "toolResult",
      toolCallId: "call_1",
      toolName: "read",
      content: [{ type: "text", text: "file" }],
      isError: false,
    },
  ]
  const body = chatgptBody(req(CHATGPT_DIALECT, { messages, tools: [tool] }))
  expect(body.input).toEqual([
    { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
    {
      type: "reasoning",
      id: "rs_1",
      summary: [{ type: "summary_text", text: "plan" }],
      encrypted_content: "enc",
    },
    { type: "function_call", call_id: "call_1", name: "read", arguments: '{"path":"a"}', namespace: "amira" },
    { type: "function_call_output", call_id: "call_1", output: "file" },
  ])
})

test("streams a namespaced call back as Amira's tool, signed for this dialect", async () => {
  const item = {
    type: "function_call",
    id: "fc_1",
    call_id: "call_9",
    name: "read",
    namespace: "amira",
    arguments: "",
  }
  const stream = namedSSE([
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "reasoning", id: "rs_1", summary: [] },
    },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "ENC" },
    },
    { type: "response.output_item.added", output_index: 1, item },
    { type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 1, delta: '{"path":' },
    { type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 1, delta: '"x"}' },
    { type: "response.output_item.done", output_index: 1, item: { ...item, arguments: '{"path":"x"}' } },
    completed,
  ])
  const { ctx, seen } = ctxWith([() => sse(stream)], fakeAuth(["tok"]).auth)
  const evs = await events(openaiResponsesChatgpt.stream(req(CHATGPT_DIALECT, { tools: [tool] }), ctx))
  const last = evs.at(-1)!
  expect(last.type).toBe("done")
  if (last.type !== "done") return
  expect(last.message.stopReason).toBe("toolUse")
  const call = last.message.content.find((b) => b.type === "toolCall")
  expect(call).toEqual({ type: "toolCall", id: "call_9", name: "read", args: { path: "x" } })
  const thinking = last.message.content.find((b) => b.type === "thinking")
  expect(thinking?.type === "thinking" && thinking.signature?.dialect).toBe(CHATGPT_DIALECT)
  expect(seen[0]!.headers.authorization).toBe("Bearer tok")
  // Only the bearer token: no private headers.
  const names = Object.keys(seen[0]!.headers).map((h) => h.toLowerCase())
  for (const h of ["originator", "chatgpt-account-id", "session_id", "openai-beta"])
    expect(names).not.toContain(h)
})

test("only response.completed is success: a failed response mid-stream is an error", async () => {
  const stream = namedSSE([
    { type: "response.output_text.delta", item_id: "m1", output_index: 0, delta: "Hel" },
    {
      type: "response.failed",
      response: {
        status: "failed",
        error: { code: "subscription_sharing_usage_limit_exceeded", message: "limit" },
      },
    },
  ])
  const { ctx } = ctxWith([() => sse(stream)], fakeAuth(["tok"]).auth)
  const evs = await events(openaiResponsesChatgpt.stream(req(CHATGPT_DIALECT), ctx))
  const last = evs.at(-1)!
  expect(last.type).toBe("error")
  if (last.type !== "error") return
  expect(last.retryable).toBe(false)
  expect(last.error.code).toBe("subscription_sharing_usage_limit_exceeded")
  expect(last.error.status).toBe(429)
  expect(modelErrorKind(last.error)).toBe("other")
  const info = describeModelError(last.error)
  expect(info.summary).toContain("Usage limit reached")
  expect(info.hint).toBe(
    "Manage usage: https://chatgpt.com/settings/usage. Check this app's limit and credit use in ChatGPT Settings → Usage → App limits.",
  )
})

test("a stream that ends without response.completed fails", async () => {
  const stream = namedSSE([
    { type: "response.output_text.delta", item_id: "m1", output_index: 0, delta: "x" },
  ])
  const { ctx } = ctxWith([() => sse(stream)], fakeAuth(["tok"]).auth)
  const evs = await events(openaiResponsesChatgpt.stream(req(CHATGPT_DIALECT), ctx))
  expect(evs.at(-1)?.type).toBe("error")
})

test("a 401 refreshes the token once and sends again", async () => {
  const { auth, state } = fakeAuth(["old", "new"])
  const { ctx, seen } = ctxWith([json(401, { detail: "nope" }), () => sse(namedSSE([completed]))], auth)
  const evs = await events(openaiResponsesChatgpt.stream(req(CHATGPT_DIALECT), ctx))
  expect(evs.at(-1)?.type).toBe("done")
  expect(state.forced).toBe(1)
  expect(seen.map((s) => s.headers.authorization)).toEqual(["Bearer old", "Bearer new"])
  expect(state.rejected).toBe(0)
})

test("a second 401 marks the sign-in rejected and says how to sign in again", async () => {
  const { auth, state } = fakeAuth(["old", "new"])
  const { ctx, seen } = ctxWith([json(401, { detail: "Unauthorized" })], auth)
  const evs = await events(openaiResponsesChatgpt.stream(req(CHATGPT_DIALECT), ctx))
  const last = evs.at(-1)!
  expect(seen.length).toBe(2)
  expect(state.rejected).toBe(1)
  expect(last.type === "error" && last.error.code).toBe("chatgpt_signed_out")
  if (last.type !== "error") return
  expect(last.retryable).toBe(false)
  const info = describeModelError(last.error)
  expect(info.summary).toContain("no longer works")
  expect(info.hint).toContain("/provider chatgpt")
  expect(info.hint).toContain("amira provider login chatgpt")
})

test("a refresh that is refused is reported without sending", async () => {
  const auth: ProviderAuth = {
    ready: () => true,
    token: async () => {
      throw new ProviderAuthError("The ChatGPT sign-in no longer works", "chatgpt_signed_out")
    },
  }
  const { ctx, seen } = ctxWith([() => sse(namedSSE([completed]))], auth)
  const evs = await events(openaiResponsesChatgpt.stream(req(CHATGPT_DIALECT), ctx))
  const last = evs.at(-1)!
  expect(seen.length).toBe(0)
  expect(last.type === "error" && last.error.code).toBe("chatgpt_signed_out")
  expect(last.type === "error" && last.retryable).toBe(false)
})

test.each([
  ["subscription_sharing_user_not_eligible", 403, "Plus or Pro"],
  ["subscription_sharing_route_not_supported", 403, "refused"],
  ["chatpass_v2_scope_not_authorized", 403, "refused"],
  ["chatpass_v2_invalid_authorization_context", 403, "refused"],
])("maps %s without retrying", async (code, status, words) => {
  const { ctx } = ctxWith([json(status, { error: { code, message: "no" } })], fakeAuth(["t"]).auth)
  const evs = await events(openaiResponsesChatgpt.stream(req(CHATGPT_DIALECT), ctx))
  const last = evs.at(-1)!
  expect(last.type).toBe("error")
  if (last.type !== "error") return
  expect(last.retryable).toBe(false)
  expect(last.error.code).toBe(code)
  const info = describeModelError(last.error)
  expect(`${info.summary} ${info.hint}`).toContain(words)
})

test.each(["subscription_sharing_usage_unavailable", "subscription_sharing_user_unavailable"])(
  "%s keeps the sign-in and may be retried",
  async (code) => {
    const { ctx } = ctxWith([json(503, { error: { code, message: "later" } })], fakeAuth(["t"]).auth)
    const evs = await events(openaiResponsesChatgpt.stream(req(CHATGPT_DIALECT), ctx))
    const last = evs.at(-1)!
    expect(last.type === "error" && last.retryable).toBe(true)
    expect(describeModelError((last as any).error).summary).toContain("unavailable")
  },
)

test("a usage limit before the stream is not retried and not a rate limit", async () => {
  const { ctx } = ctxWith(
    [json(429, { error: { code: "subscription_sharing_usage_limit_exceeded", message: "limit" } })],
    fakeAuth(["t"]).auth,
  )
  const last = (await events(openaiResponsesChatgpt.stream(req(CHATGPT_DIALECT), ctx))).at(-1)!
  expect(last.type === "error" && last.retryable).toBe(false)
  expect(modelErrorKind((last as any).error)).toBe("other")
})

test("a bare 403 detail body gets a plan hint instead of the API-key one", async () => {
  const { ctx } = ctxWith([json(403, { detail: "Region not allowed" })], fakeAuth(["t"]).auth)
  const last = (await events(openaiResponsesChatgpt.stream(req(CHATGPT_DIALECT), ctx))).at(-1)!
  const info = describeModelError((last as any).error)
  expect(info.summary).toContain("Region not allowed")
  expect(info.hint).not.toContain("/provider key")
})

test("an unsupported reasoning capability is left out, sent again and remembered", async () => {
  const disabled: string[] = []
  const reasons: string[] = []
  const { ctx, seen } = ctxWith(
    [
      json(400, {
        error: {
          code: "subscription_sharing_unsupported_capability",
          param: "reasoning",
          message: "not supported",
        },
      }),
      () => sse(namedSSE([completed])),
    ],
    fakeAuth(["t"]).auth,
    {
      capabilities: {
        disabled: () => disabled,
        disable: (c, reason) => {
          disabled.push(c)
          reasons.push(reason)
        },
      },
    },
  )
  const evs = await events(
    openaiResponsesChatgpt.stream(req(CHATGPT_DIALECT, { reasoning: { effort: "high" } }), ctx),
  )
  expect(evs.at(-1)?.type).toBe("done")
  expect(seen[0]!.body.reasoning).toBeDefined()
  expect(seen[1]!.body.reasoning).toBeUndefined()
  expect(disabled).toEqual(["reasoning"])
  expect(reasons[0]).toContain("not supported")
})

test("a refused namespace falls back to tools offered at the start of the input", async () => {
  const { ctx, seen } = ctxWith(
    [
      json(400, {
        error: { code: "invalid_value", param: "tools[0].type", message: "unknown type namespace" },
      }),
      () => sse(namedSSE([completed])),
    ],
    fakeAuth(["t"]).auth,
  )
  const evs = await events(openaiResponsesChatgpt.stream(req(CHATGPT_DIALECT, { tools: [tool] }), ctx))
  expect(evs.at(-1)?.type).toBe("done")
  expect(seen[1]!.body.tools).toBeUndefined()
  expect(seen[1]!.body.input[0]).toEqual({
    type: "additional_tools",
    role: "developer",
    tools: [{ type: "function", ...tool, strict: false }],
  })
})

test("remembered refusals are left out from the first request", () => {
  const body = chatgptBody(
    req(CHATGPT_DIALECT, { reasoning: { effort: "low" }, tools: [tool] }),
    new Set(["reasoning", "namespace"]),
  )
  expect(body.reasoning).toBeUndefined()
  expect(body.tools).toBeUndefined()
})

test("an unsupported capability the dialect cannot leave out is reported once", async () => {
  const { ctx, seen } = ctxWith(
    [
      json(400, {
        error: { code: "subscription_sharing_unsupported_capability", param: "input", message: "audio" },
      }),
    ],
    fakeAuth(["t"]).auth,
  )
  const last = (await events(openaiResponsesChatgpt.stream(req(CHATGPT_DIALECT), ctx))).at(-1)!
  expect(seen.length).toBe(1)
  expect(last.type === "error" && last.retryable).toBe(false)
})

test("through the client: the provider's sign-in supplies the token and capabilities are kept per account", async () => {
  const memory = new Map<string, string[]>()
  const capabilityMemory: CapabilityMemory = {
    disabled: (k) => memory.get(k) ?? [],
    disable: (k, c) => void memory.set(k, [...(memory.get(k) ?? []), c]),
  }
  const bodies: any[] = []
  let n = 0
  const ai = createAi({
    retry: { retries: 0 },
    capabilityMemory,
    fetch: (async (_u: string, init: RequestInit) => {
      bodies.push(JSON.parse(init.body as string))
      return n++ === 0
        ? json(400, { error: { code: "subscription_sharing_unsupported_capability", param: "reasoning" } })()
        : sse(namedSSE([completed]))
    }) as unknown as typeof fetch,
    providers: [
      {
        id: "chatgpt",
        dialect: CHATGPT_DIALECT,
        baseUrl: "http://test/v1",
        keySource: "oauth",
        auth: fakeAuth(["t"]).auth,
      },
    ],
  })
  expect(ai.hasKey("chatgpt")).toBe(true)
  expect(ai.credentialSource?.("chatgpt")).toBe("oauth")
  const model = ai.model("chatgpt/gpt-x")
  expect(model.caps.webSearch).toBeUndefined()
  expect(model.fast).toBeUndefined()
  expect(ai.nativeCompaction(model)).toBeUndefined()
  const out: StreamEvent[] = await events(
    ai.stream({ model, systemPrompt: "", messages: [], tools: [], reasoning: { effort: "low" } }),
  )
  expect(out.at(-1)?.type).toBe("done")
  expect([...memory.entries()]).toEqual([["chatgpt\nacct\ngpt-x", ["reasoning"]]])
})

test("a provider with no signed-in account reports no key", () => {
  const ai = createAi({
    providers: [
      {
        id: "chatgpt",
        dialect: CHATGPT_DIALECT,
        baseUrl: "http://test/v1",
        keySource: "oauth",
        auth: { ready: () => false, token: async () => "" },
      },
    ],
  })
  expect(ai.hasKey("chatgpt")).toBe(false)
})

test("lists only listed models by slug, with their display names, in order", async () => {
  let auth = ""
  const models = await listModels(
    { dialect: CHATGPT_DIALECT, baseUrl: "http://test/v1", apiKey: "tok" },
    {
      fetch: (async (_u: string, init: RequestInit) => {
        auth = (init.headers as Record<string, string>).authorization ?? ""
        return json(200, {
          models: [
            { slug: "gpt-b", display_name: "GPT B", visibility: "list" },
            { slug: "gpt-hidden", display_name: "Hidden", visibility: "hide" },
            { slug: "gpt-a", display_name: "GPT A", visibility: "list" },
          ],
        })()
      }) as unknown as typeof fetch,
    },
  )
  expect(auth).toBe("Bearer tok")
  expect(models).toEqual([
    { id: "gpt-b", name: "GPT B" },
    { id: "gpt-a", name: "GPT A" },
  ])
})

test("a model list without models[] is a format error", async () => {
  await expect(
    listModels(
      { dialect: CHATGPT_DIALECT, baseUrl: "http://test/v1", apiKey: "t" },
      { fetch: (async () => json(200, { data: [] })()) as unknown as typeof fetch },
    ),
  ).rejects.toThrow("models")
})

const textDelta = { type: "response.output_text.delta", item_id: "m1", output_index: 0, delta: "Hi" }

test("a 401 after output is reported as it is: no refresh, the sign-in is kept", async () => {
  const { auth, state } = fakeAuth(["tok", "new"])
  const { ctx, seen } = ctxWith(
    [() => sse(namedSSE([textDelta, { type: "error", error: { message: "expired", status: 401 } }]))],
    auth,
  )
  const evs = await events(openaiResponsesChatgpt.stream(req(CHATGPT_DIALECT), ctx))
  expect(seen.length).toBe(1)
  expect(state.forced).toBe(0)
  expect(state.rejected).toBe(0)
  const last = evs.at(-1)!
  expect(last.type === "error" && last.error.code).not.toBe("chatgpt_signed_out")
})

test("only the forced-refresh retry's own 401 signs out, naming the account that sent it", async () => {
  const { auth, state } = fakeAuth(["old", "new"])
  const { ctx } = ctxWith(
    [
      () => {
        // The active account changes while the request runs: the request keeps its own.
        state.active = "other"
        return json(401, { detail: "Unauthorized" })()
      },
    ],
    auth,
  )
  const last = (await events(openaiResponsesChatgpt.stream(req(CHATGPT_DIALECT), ctx))).at(-1)!
  // The rejection names the token that was refused: the forced one.
  expect(state.accounts).toEqual(["acct", "acct", "rejected acct new"])
  expect(last.type === "error" && last.error.account).toBe("a@example.com")
  if (last.type !== "error") return
  const info = describeModelError(last.error)
  expect(info.summary).toContain("sign-in of a@example.com no longer works")
  expect(info.hint).toContain("amira provider login chatgpt a@example.com")
})

test("a retried request emits start once", async () => {
  const { ctx } = ctxWith(
    [
      () => sse(namedSSE([{ type: "error", error: { message: "no", status: 401 } }])),
      () => sse(namedSSE([completed])),
    ],
    fakeAuth(["a", "b"]).auth,
  )
  const evs = await events(openaiResponsesChatgpt.stream(req(CHATGPT_DIALECT), ctx))
  expect(evs.filter((e) => e.type === "start").length).toBe(1)
  expect(evs.at(-1)?.type).toBe("done")
})

function memo() {
  const disabled: string[] = []
  return {
    disabled,
    capabilities: { disabled: () => disabled, disable: (c: string) => void disabled.push(c) },
  }
}

test("a refusal is remembered only after the request without it was admitted", async () => {
  const m = memo()
  const refuse = json(400, {
    error: { code: "subscription_sharing_unsupported_capability", param: "reasoning", message: "no" },
  })
  const { ctx, seen } = ctxWith([refuse, json(500, { error: { message: "down" } })], fakeAuth(["t"]).auth, {
    capabilities: m.capabilities,
  })
  await events(openaiResponsesChatgpt.stream(req(CHATGPT_DIALECT, { reasoning: { effort: "high" } }), ctx))
  expect(seen.length).toBe(2)
  expect(m.disabled).toEqual([])
})

test.each([
  [
    "the unsupported code without a param",
    { code: "subscription_sharing_unsupported_capability", message: "reasoning is not supported" },
  ],
  ["a message that only mentions it", { code: "invalid_request", message: "reasoning namespace bad" }],
])("no downgrade for %s", async (_name, error) => {
  const m = memo()
  const { ctx, seen } = ctxWith([json(400, { error })], fakeAuth(["t"]).auth, {
    capabilities: m.capabilities,
  })
  const last = (
    await events(
      openaiResponsesChatgpt.stream(
        req(CHATGPT_DIALECT, { reasoning: { effort: "high" }, tools: [tool] }),
        ctx,
      ),
    )
  ).at(-1)!
  expect(seen.length).toBe(1)
  expect(last.type).toBe("error")
  expect(m.disabled).toEqual([])
})

test("a refused reasoning effort is left out of this request only", async () => {
  const m = memo()
  const { ctx, seen } = ctxWith(
    [
      json(400, { error: { code: "invalid_value", param: "reasoning.effort", message: "bad effort" } }),
      () => sse(namedSSE([completed])),
    ],
    fakeAuth(["t"]).auth,
    { capabilities: m.capabilities },
  )
  const evs = await events(
    openaiResponsesChatgpt.stream(req(CHATGPT_DIALECT, { reasoning: { effort: "xhigh" as any } }), ctx),
  )
  expect(evs.at(-1)?.type).toBe("done")
  expect(seen[1]!.body.reasoning).toBeUndefined()
  expect(m.disabled).toEqual([])
})

test("reasoning is signed for its account and not replayed for another", async () => {
  const stream = namedSSE([
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "reasoning", id: "rs_1", summary: [] },
    },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "ENC" },
    },
    textDelta,
    completed,
  ])
  const { ctx } = ctxWith([() => sse(stream)], fakeAuth(["t"]).auth)
  const last = (await events(openaiResponsesChatgpt.stream(req(CHATGPT_DIALECT), ctx))).at(-1)!
  if (last.type !== "done") throw new Error("expected done")
  const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "hi" }] }, last.message]
  const items = (account: string) =>
    (chatgptBody(req(CHATGPT_DIALECT, { messages }), new Set(), account).input as any[]).map((i) => i.type)
  expect(items("acct")).toContain("reasoning")
  expect(items("other")).not.toContain("reasoning")
})

test("after one forced refresh, a feature retry sends without forcing another", async () => {
  const { auth, state } = fakeAuth(["old", "new", "newer"])
  const { ctx, seen } = ctxWith(
    [
      json(401, { detail: "expired" }),
      json(400, {
        error: { code: "subscription_sharing_unsupported_capability", param: "reasoning", message: "no" },
      }),
      () => sse(namedSSE([completed])),
    ],
    auth,
  )
  const evs = await events(
    openaiResponsesChatgpt.stream(req(CHATGPT_DIALECT, { reasoning: { effort: "high" } }), ctx),
  )
  expect(evs.at(-1)?.type).toBe("done")
  expect(state.forced).toBe(1)
  expect(seen.map((s) => s.headers.authorization)).toEqual(["Bearer old", "Bearer new", "Bearer new"])
})

test("a 401 to a later, unforced send is reported without signing out", async () => {
  const { auth, state } = fakeAuth(["old", "new"])
  const { ctx } = ctxWith(
    [
      json(401, { detail: "expired" }),
      json(400, {
        error: { code: "subscription_sharing_unsupported_capability", param: "reasoning", message: "no" },
      }),
      json(401, { detail: "again" }),
    ],
    auth,
  )
  const last = (
    await events(openaiResponsesChatgpt.stream(req(CHATGPT_DIALECT, { reasoning: { effort: "high" } }), ctx))
  ).at(-1)!
  expect(state.forced).toBe(1)
  expect(state.rejected).toBe(0)
  expect(last.type === "error" && last.error.code).not.toBe("chatgpt_signed_out")
})

test("a cache key goes out as the session-id header on every send, the 401 retry included", async () => {
  const { auth } = fakeAuth(["old", "new"])
  const { ctx, seen } = ctxWith([json(401, { detail: "nope" }), () => sse(namedSSE([completed]))], auth)
  const evs = await events(openaiResponsesChatgpt.stream(req(CHATGPT_DIALECT, { cacheKey: "sess-1" }), ctx))
  expect(evs.at(-1)?.type).toBe("done")
  expect(seen.map((s) => s.headers["session-id"])).toEqual(["sess-1", "sess-1"])
  expect(seen.map((s) => s.headers.authorization)).toEqual(["Bearer old", "Bearer new"])
  // The header only: a body prompt_cache_key made no difference, so none is sent.
  for (const s of seen) {
    expect(s.body.prompt_cache_key).toBeUndefined()
    expect(JSON.stringify(s.body)).not.toContain("sess-1")
  }
})

test("each conversation's key is its own, and no key sends no session-id", async () => {
  const sent: (string | undefined)[] = []
  for (const cacheKey of ["parent", "child", undefined]) {
    const { ctx, seen } = ctxWith([() => sse(namedSSE([completed]))], fakeAuth(["tok"]).auth)
    await events(openaiResponsesChatgpt.stream(req(CHATGPT_DIALECT, cacheKey ? { cacheKey } : {}), ctx))
    sent.push(seen[0]!.headers["session-id"])
    if (!cacheKey)
      expect(Object.keys(seen[0]!.headers).map((h) => h.toLowerCase())).not.toContain("session-id")
  }
  expect(sent).toEqual(["parent", "child", undefined])
})

test.each(BUILTIN_DIALECTS.filter((d) => d.id !== CHATGPT_DIALECT).map((d) => [d.id, d] as const))(
  "the %s dialect never sends the cache key",
  async (id, dialect) => {
    const { seen } = await run(
      dialect,
      req(id, { cacheKey: "sess-1" }),
      json(400, { error: { message: "x" } }),
    )
    expect(seen.body).toBeDefined()
    expect(new Headers(seen.headers).has("session-id")).toBe(false)
    expect(JSON.stringify(seen.body)).not.toContain("sess-1")
    expect(`${seen.url}`).not.toContain("sess-1")
  },
)
