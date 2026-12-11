import { expect, test } from "bun:test"
import { EventBus, InterceptorRegistry, ToolRegistry } from "@amira/core"
import { ExtensionHost } from "../src/index.ts"

test("sourcesOf names the loaded sources of a package identity, until they unload", async () => {
  const host = new ExtensionHost({
    bus: new EventBus(),
    interceptors: new InterceptorRegistry(),
    tools: new ToolRegistry(),
  })
  await host.load(
    (api) => {
      api.registerCommand({ name: "demo-a", description: "a", run() {} })
    },
    "demo/a.ts",
    "demo",
  )
  await host.load(() => {}, "demo/b.ts", "demo")
  await host.load(() => {}, "other", "other")
  expect(host.sourcesOf("demo").sort()).toEqual(["demo/a.ts", "demo/b.ts"])
  expect(host.commands.list().find((c) => c.name === "demo-a")?.source).toBe("demo/a.ts")
  host.unload("demo/a.ts")
  expect(host.sourcesOf("demo")).toEqual(["demo/b.ts"])
  expect(host.sourcesOf("missing")).toEqual([])
})
