/**
 * A streaming response without a content type: recognised as an event stream by its first
 * bytes, while other untyped bodies still take the plain path.
 */
import { expect, test } from "bun:test"
import { sniffEventStream } from "../src/dialects/http-stream.ts"
import { openaiResponses } from "../src/dialects/openai-responses.ts"
import type { StreamEvent } from "../src/types.ts"
import { namedSSE, req, run } from "./dialect-helpers.ts"

/** A body streamed in the given pieces, with no content-type header at all. */
function untyped(...pieces: string[]): Response {
  const enc = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const p of pieces) c.enqueue(enc.encode(p))
      c.close()
    },
  })
  const res = new Response(body)
  expect(res.headers.get("content-type")).toBeNull()
  return res
}

const events = [
  { type: "response.created", response: { id: "r", status: "in_progress", output: [] } },
  {
    type: "response.output_item.added",
    output_index: 0,
    item: { id: "m", type: "message", status: "in_progress", role: "assistant", content: [] },
  },
  { type: "response.output_text.delta", item_id: "m", output_index: 0, content_index: 0, delta: "hi" },
  {
    type: "response.output_item.done",
    output_index: 0,
    item: {
      id: "m",
      type: "message",
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text: "hi", annotations: [] }],
    },
  },
  { type: "response.completed", response: { id: "r", status: "completed", output: [] } },
]

test("an event stream without a content type is read as a stream", async () => {
  const text = namedSSE(events)
  // Split mid-event, so the sniffed first chunk must be replayed intact.
  const { evs, last } = await run(openaiResponses, req("openai-responses"), () =>
    untyped(text.slice(0, 20), text.slice(20)),
  )
  expect(last.type).toBe("done")
  const deltas = evs.filter((e): e is Extract<StreamEvent, { type: "text.delta" }> => e.type === "text.delta")
  expect(deltas.map((d) => d.text).join("")).toBe("hi")
})

test("an untyped JSON error body still takes the plain path", async () => {
  const { last } = await run(openaiResponses, req("openai-responses"), () =>
    untyped(JSON.stringify({ error: { message: "nope", code: "bad" } })),
  )
  expect(last.type).toBe("error")
  expect(JSON.stringify(last)).toContain("nope")
})

test("sniffEventStream recognises event-stream starts and replays every byte", async () => {
  for (const [head, sse] of [
    ["event: x\ndata: {}\n\n", true],
    ["data: {}\n\n", true],
    [": keep-alive\n\n", true],
    ["﻿event: x\n\n", true],
    ['{"error":{}}', false],
    ["", false],
  ] as const) {
    const pieces = head ? [head, "tail"] : []
    const sniffed = await sniffEventStream(untyped(...pieces).body as ReadableStream<Uint8Array>)
    expect(sniffed.sse).toBe(sse)
    // Compare bytes: text() would drop a leading BOM.
    const bytes = new Uint8Array(await new Response(sniffed.body).arrayBuffer())
    expect(bytes).toEqual(new TextEncoder().encode(pieces.join("")))
  }
})
