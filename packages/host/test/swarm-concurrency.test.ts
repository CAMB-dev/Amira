import { expect, test } from "bun:test"
import { createAi, createMockDialect } from "@amira/ai"
import { Agent } from "../../core/src/agent.ts"
import { EventBus } from "../../core/src/event-bus.ts"
import { ToolRegistry } from "../../core/src/tool-registry.ts"
import { AgentTree } from "../src/subagents.ts"

function setup(maxConcurrent: number) {
  const mock = createMockDialect()
  for (let i = 0; i < 50; i++) mock.push(() => ({ text: "x", delayMs: 120 }))
  const ai = createAi({
    dialects: [mock],
    providers: [{ id: "mock", dialect: "mock", baseUrl: "" }],
    retry: { retries: 0 },
  })
  const bus = new EventBus()
  const tree = new AgentTree({ ai, sections: () => [{ name: "identity", text: "child" }], maxConcurrent })
  const root = new Agent({
    ai,
    model: ai.model("mock/m"),
    cwd: process.cwd(),
    systemPrompt: "root",
    bus,
    tree,
    tools: new ToolRegistry(),
  })
  return { tree, root }
}

const idleAll = async (kids: { state: string }[]) => {
  while (kids.some((k) => k.state !== "idle")) await Bun.sleep(5)
}

test("persistent members of a group under a roomy cap all work at once, then wait as idle", async () => {
  const { tree, root } = setup(16)
  const group = tree.createGroup(root, { name: "swarm", maxConcurrent: 8 })
  const kids = [1, 2, 3, 4, 5, 6].map((i) => group.spawn({ prompt: `t${i}`, persistent: true }))
  await Bun.sleep(30)
  expect(kids.map((k) => k.state)).toEqual(Array(6).fill("working"))
  await idleAll(kids)
  expect(group.info().agents).toMatchObject({ idle: 6, queued: 0, working: 0 })
  for (const k of kids) k.stop("done")
  await Promise.all(kids.map((k) => k.result()))
})

test("raising the tree limit starts the members that wait for a place", async () => {
  const { tree, root } = setup(4)
  const group = tree.createGroup(root, { name: "swarm", maxConcurrent: 8 })
  const kids = [1, 2, 3, 4, 5, 6].map((i) => group.spawn({ prompt: `t${i}`, persistent: true }))
  await Bun.sleep(30)
  // Four places, one kept for private turns: three work, the rest wait for admission.
  expect(kids.map((k) => k.state)).toEqual(["working", "working", "working", "queued", "queued", "queued"])
  tree.setMaxConcurrent(16)
  expect(tree.maxConcurrent).toBe(16)
  await Bun.sleep(30)
  expect(kids.map((k) => k.state)).toEqual(Array(6).fill("working"))
  await idleAll(kids)
  expect(group.info().agents).toMatchObject({ idle: 6, queued: 0, working: 0 })
  for (const k of kids) k.stop("done")
  await Promise.all(kids.map((k) => k.result()))
})
