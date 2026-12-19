/** JSON Schemas of ultra sub-agents mode in the rpc protocol (rpc-schema.ts). */
type Schema = Record<string, unknown>

const num = { type: "number" }
const object = (properties: Record<string, Schema>, required: string[], description?: string): Schema => ({
  type: "object",
  ...(description ? { description } : {}),
  properties,
  required,
})

const by = object(
  { kind: { enum: ["user", "flag", "settings", "extension"] }, name: { type: "string" } },
  ["kind"],
  "Who switched it: user (/ultra-subagents), flag (--ultra-subagents), settings, or extension (name).",
)
const limits = {
  maxDepth: num,
  maxConcurrent: num,
  maxAgents: num,
  budget: object({ tokens: num, costUsd: num }, []),
}

/** The subagents.ultra.changed event. */
export const ULTRA_CHANGED_SCHEMA = object(
  { on: { type: "boolean" }, by, ...limits },
  ["on", "by", "maxDepth", "maxConcurrent", "maxAgents"],
  "Ultra sub-agents mode was turned on or off, or its limits changed. For the numbers 0 means unlimited.",
)

/** The `ultra` field of the state snapshot. */
export const ULTRA_STATE_SCHEMA = object(
  { on: { type: "boolean" }, by, ...limits, started: num, tokens: num, costUsd: num },
  ["on", "maxDepth", "maxConcurrent", "maxAgents", "started", "tokens"],
  "Ultra sub-agents mode now: its limits (0 means unlimited), and the sub-agents started and tokens spent since the user turned it on.",
)
