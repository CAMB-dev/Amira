import { expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { createAi, createMockDialect, type MockStep } from "@amira/ai"
import { defineTool, type Settings, textResult } from "@amira/api"
import { Agent, type AgentOptions } from "../../core/src/agent.ts"
import { ToolRegistry } from "../../core/src/tool-registry.ts"
import { validateSettings } from "../src/config/schema.ts"
import { AgentTree } from "../src/subagents.ts"

const cwd = mkdtempSync(path.join(os.tmpdir(), "amira-thinking-core-"))
const levels = ["low", "medium", "high", "xhigh", "max"] as const

function setup(extra: Partial<AgentOptions> = {}, steps: MockStep[] = [{ text: "done" }]) {
  const mock = createMockDialect(steps)
  const ai = createAi({
    dialects: [mock],
    providers: [
      {
        id: "mock",
        dialect: "mock",
        baseUrl: "",
        models: [
          { id: "think", caps: { thinking: true } },
          { id: "other", caps: { thinking: true } },
          { id: "plain", caps: { thinking: false } },
        ],
      },
    ],
    retry: { retries: 0 },
  })
  const tree = new AgentTree({ ai, sections: () => [] })
  const agent = new Agent({ ai, model: ai.model("mock/think"), cwd, tree, ...extra })
  return { agent, ai, tree, mock }
}

test.each([...levels])("validates top-level and per-model thinking %s", (thinking) => {
  const input = { thinking, providers: { mock: { models: [{ id: "think", thinking }] } } }
  expect(validateSettings(input, "settings.json")).toEqual({ settings: input, warnings: [] })
})

test.each(["invalid", "", null, 3, { effort: "high" }])(
  "rejects invalid thinking %j at either scope",
  (thinking) => {
    for (const input of [{ thinking }, { providers: { mock: { models: [{ id: "think", thinking }] } } }]) {
      expect(() => validateSettings(input, "settings.json")).toThrow(
        'one of "low", "medium", "high", "xhigh", "max"',
      )
    }
  },
)

test("validates a role's thinking, including default", () => {
  const input: Settings = {
    agents: { explorer: { thinking: "low" }, coder: { model: "mock/think", thinking: "default" } },
  }
  expect(validateSettings(input, "settings.json")).toEqual({ settings: input, warnings: [] })
  expect(() => validateSettings({ agents: { explorer: { thinking: "ultra" } } }, "settings.json")).toThrow(
    "agents.explorer.thinking",
  )
})

test.each([...levels])("main conversation requests send configured thinking %s", async (thinking) => {
  const { agent, mock } = setup({ defaultThinking: thinking })
  expect((await agent.prompt("hello")).reason).toBe("done")
  expect(mock.requests[0]?.reasoning).toEqual({ effort: thinking })
})

test("unset effort is absent from the main request", async () => {
  const { agent, mock } = setup()
  await agent.prompt("hello")
  expect(mock.requests).toHaveLength(1)
  expect(mock.requests[0]).not.toHaveProperty("reasoning")
})

test.each([...levels])("non-thinking models never receive configured effort %s", async (thinking) => {
  const { agent, ai, mock } = setup({ thinking })
  agent.setModel(ai.model("mock/plain"))
  await agent.prompt("hello")
  expect(mock.requests).toHaveLength(1)
  expect(mock.requests[0]).not.toHaveProperty("reasoning")
})

test("per-model effort follows model switches and falls back to the top-level setting", async () => {
  const { agent, ai, mock } = setup(
    {
      defaultThinking: "low",
      providerSettings: { mock: { models: [{ id: "think", thinking: "xhigh" }] } },
    },
    [{ text: "one" }, { text: "two" }, { text: "three" }],
  )
  await agent.prompt("one")
  agent.setModel(ai.model("mock/other"))
  await agent.prompt("two")
  agent.setModel(ai.model("mock/think"))
  await agent.prompt("three")
  expect(mock.requests.map((r) => r.reasoning?.effort)).toEqual(["xhigh", "low", "xhigh"])
})

test.each(["fresh", "fork"] as const)(
  "%s children on another model use that model's own setting, not the parent's effort",
  async (context) => {
    const { agent, tree, mock } = setup({
      defaultThinking: "low",
      providerSettings: {
        mock: {
          models: [
            { id: "think", thinking: "xhigh" },
            { id: "other", thinking: "medium" },
          ],
        },
      },
    })
    const child = tree.spawn(agent, { prompt: "work", model: "mock/other", context })
    expect((await child.result()).status).toBe("done")
    expect(mock.requests[0]?.reasoning).toEqual({ effort: "medium" })
  },
)

test("a child whose model has no setting falls back to the top-level one", async () => {
  const { agent, tree, mock } = setup({
    defaultThinking: "low",
    providerSettings: { mock: { models: [{ id: "think", thinking: "xhigh" }] } },
  })
  expect((await tree.spawn(agent, { prompt: "work", model: "mock/other" }).result()).status).toBe("done")
  expect(mock.requests[0]?.reasoning).toEqual({ effort: "low" })
})

test("a non-thinking child sends no effort, whatever it was started with", async () => {
  const { agent, tree, mock } = setup({ defaultThinking: "max" })
  const child = tree.spawn(agent, { prompt: "work", model: "mock/plain", thinking: "high" })
  expect((await child.result()).status).toBe("done")
  expect(mock.requests[0]).not.toHaveProperty("reasoning")
})

test("a child's model setting applies even when its parent has no effort", async () => {
  const { agent, tree, mock } = setup({
    providerSettings: { mock: { models: [{ id: "other", thinking: "high" }] } },
  })
  expect((await tree.spawn(agent, { prompt: "work", model: "mock/other" }).result()).status).toBe("done")
  expect(mock.requests[0]?.reasoning).toEqual({ effort: "high" })
})

test.each(["fresh", "fork"] as const)(
  "%s children do not follow the parent's --thinking flag or /thinking override",
  async (context) => {
    const { agent, tree, mock } = setup(
      {
        thinking: "high",
        defaultThinking: "low",
        providerSettings: { mock: { models: [{ id: "other", thinking: "medium" }] } },
      },
      Array.from({ length: 3 }, () => ({ text: "done" })),
    )
    const spawn = async (model: string) => {
      const child = tree.spawn(agent, { prompt: "work", model, context })
      expect((await child.result()).status).toBe("done")
    }
    await spawn("mock/other")
    agent.thinking.set("xhigh", agent.model)
    await spawn("mock/other")
    agent.thinking.set(undefined, agent.model)
    await spawn("mock/think")
    // Back on the parent's model, a fork keeps the parent's choice (here: send none).
    expect(mock.requests.map((r) => r.reasoning?.effort)).toEqual([
      "medium",
      "medium",
      context === "fork" ? undefined : "low",
    ])
  },
)

test("a fork left on its parent's model keeps the parent's effort, for the prompt cache", async () => {
  const { agent, tree, mock } = setup(
    {
      thinking: "high",
      defaultThinking: "low",
      providerSettings: { mock: { models: [{ id: "think", thinking: "medium" }] } },
    },
    Array.from({ length: 4 }, () => ({ text: "done" })),
  )
  const spawn = async (extra: { model?: string; thinking?: "max"; context: "fresh" | "fork" }) => {
    expect((await tree.spawn(agent, { prompt: "work", ...extra }).result()).status).toBe("done")
  }
  await spawn({ context: "fork" })
  agent.thinking.set("xhigh", agent.model)
  await spawn({ context: "fork", model: "mock/think" })
  await spawn({ context: "fork", thinking: "max" })
  await spawn({ context: "fresh" })
  expect(mock.requests.map((r) => r.reasoning?.effort)).toEqual(["high", "xhigh", "max", "medium"])
})

test("a spawn's own thinking wins over every setting, and default sends none", async () => {
  const { agent, tree, mock } = setup(
    {
      defaultThinking: "low",
      providerSettings: { mock: { models: [{ id: "other", thinking: "medium" }] } },
    },
    Array.from({ length: 3 }, () => ({ text: "done" })),
  )
  const child = tree.spawn(agent, { prompt: "work", model: "mock/other", thinking: "max" })
  expect((await child.result()).status).toBe("done")
  const quiet = tree.spawn(agent, { prompt: "work", model: "mock/other", thinking: "default" })
  expect((await quiet.result()).status).toBe("done")
  expect(mock.requests[0]?.reasoning).toEqual({ effort: "max" })
  expect(mock.requests[1]).not.toHaveProperty("reasoning")
  expect(() => tree.spawn(agent, { prompt: "work", thinking: "ultra" as "max" })).toThrow(
    'thinking must be one of low, medium, high, xhigh, max, default, got "ultra"',
  )
})

test("a grandchild resolves its effort the same way as a child", async () => {
  const tools = new ToolRegistry()
  tools.register(
    defineTool({
      name: "delegate",
      description: "delegate",
      parameters: { type: "object" },
      execute: async (_params, ctx) => {
        const first = ctx.session!.spawn!({ prompt: "deeper", model: "mock/other" })
        const second = ctx.session!.spawn!({ prompt: "deeper still" })
        return textResult(`${(await first.result()).status} ${(await second.result()).status}`)
      },
    }),
    "test",
  )
  const { agent, tree, mock } = setup(
    {
      tools,
      defaultThinking: "low",
      providerSettings: { mock: { models: [{ id: "other", thinking: "medium" }] } },
    },
    [{ toolCalls: [{ name: "delegate", args: {} }] }, { text: "deep" }, { text: "deeper" }, { text: "done" }],
  )
  expect((await tree.spawn(agent, { prompt: "work", thinking: "max" }).result()).status).toBe("done")
  // The child's own "max" is not handed down: one grandchild takes its model's setting, the
  // other, on a model without one, the top-level setting.
  expect(mock.requests.map((r) => `${r.model.id}:${r.reasoning?.effort}`).sort()).toEqual([
    "other:medium",
    "think:low",
    "think:max",
    "think:max",
  ])
})

test("a conversation run for the main session keeps its effort and hands its children the saved one", () => {
  const { agent, ai } = setup({ thinking: "max", defaultThinking: "low" })
  const other = ai.model("mock/other")
  expect(agent.thinking.passOn(other)).toEqual({ thinking: "max", defaultThinking: "low" })
  // "Send none" stays explicit, so the owned conversation does not fall back on its own.
  agent.thinking.set(undefined, agent.model)
  expect(agent.thinking.passOn(other)).toEqual({ thinking: "default", defaultThinking: "low" })
})

test("compaction does not inherit the main conversation's effort", async () => {
  const { agent, mock } = setup({ thinking: "max", compaction: { auto: false, keepTurns: 1 } }, [
    { text: "first" },
    { text: "second" },
    { text: "summary" },
    { text: "after" },
  ])
  await agent.prompt("first")
  await agent.prompt("second")
  expect(await agent.compact("Summarize")).toBe(true)
  await agent.prompt("continue")
  expect(mock.requests).toHaveLength(4)
  expect(mock.requests.map((r) => r.reasoning?.effort)).toEqual(["max", "max", undefined, "max"])
  expect(mock.requests[2]).not.toHaveProperty("reasoning")
})
