import { expect, test } from "bun:test"
import { defaultTheme, ImageStore, stripAnsi } from "@amira/tui-kit"
import { fakeProvider } from "../../tui-kit/test/fake-images.ts"
import { type BlockEnv, imagesIn } from "../src/blocks/base.ts"
import { ToolBlock } from "../src/blocks/tool.ts"

function setup() {
  const provider = fakeProvider()
  const store = new ImageStore({
    support: { protocol: "kitty", cell: { width: 10, height: 20 } },
    cwd: "/work",
    maxRows: () => 6,
    open: provider.open,
  })
  const changed = Promise.withResolvers<void>()
  const env: BlockEnv = {
    theme: defaultTheme,
    width: 70,
    now: 0,
    spinner: "*",
    detail: "summary",
    presenters: { get: () => ({ previewImage: true }) },
    hyperlinks: false,
    nodes: new Map(),
    images: { store, changed: changed.resolve },
  }
  const block = new ToolBlock("call", "draw", {}, "session")
  block.end = {
    result: {
      content: [
        { type: "text", text: "Saved image: out.png" },
        { type: "image", mimeType: "image/png", data: Buffer.from("960x640").toString("base64") },
      ],
    },
  }
  return { env, block, provider, ready: changed.promise }
}

test("an opted-in tool previews its returned image beneath the saved path, without a Markdown reply", async () => {
  const { env, block, provider, ready } = setup()
  const loading = block.lines(env)
  expect(loading.map(stripAnsi).join("\n")).toContain("out.png")
  expect(imagesIn(loading)).toBeUndefined()
  expect(provider.opened).toEqual(["<data>"])
  await ready
  const lines = block.lines(env)
  const preview = imagesIn(lines)?.[0]
  expect(preview?.line).toBe(loading.length)
  expect(preview?.alt).toContain("image.png")
  expect(preview!.image.rows).toBeGreaterThan(0)
  expect(lines).toHaveLength(loading.length + preview!.image.rows)
  block.toggleFold(env) // full
  expect(imagesIn(block.lines(env))).toHaveLength(1)
  block.toggleFold(env) // collapsed
  expect(imagesIn(block.lines(env))).toBeUndefined()
  expect(provider.opened).toHaveLength(1)
})

test("text survives without graphics; rejected, interrupted and ordinary calls never open a preview", () => {
  const { env, block, provider } = setup()
  for (const e of [
    { ...env, images: undefined },
    { ...env, presenters: undefined },
    { ...env, width: 1 },
  ]) {
    expect(imagesIn(block.lines(e))).toBeUndefined()
  }
  expect(
    block
      .lines({ ...env, images: undefined })
      .map(stripAnsi)
      .join("\n"),
  ).toContain("out.png")
  const { result } = block.end!
  block.end = { result, interrupted: true }
  expect(imagesIn(block.lines(env))).toBeUndefined()
  block.end = { result, rejected: "blocked" }
  expect(imagesIn(block.lines(env))).toBeUndefined()
  block.end = { result: { ...result, isError: true } }
  expect(imagesIn(block.lines(env))).toBeUndefined()
  block.end = { result: { content: [{ type: "text", text: "Saved image: https://example.com/out.png" }] } }
  expect(imagesIn(block.lines(env))).toBeUndefined()
  expect(provider.opened).toHaveLength(0)
})

test("an unreadable attachment leaves the original text without empty rows", async () => {
  const { env, block, ready } = setup()
  block.end!.result.content[1] = { type: "image", mimeType: "image/png", data: "AAAA" }
  const initial = block.lines(env)
  await ready
  const fallback = block.lines(env)
  expect(imagesIn(fallback)).toBeUndefined()
  expect(fallback).toEqual(initial)
})
