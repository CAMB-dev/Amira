import {
  type AssistantMessage,
  addUsage,
  type CompactionUsage,
  type ContextPreview,
  type ContextWindowSource,
  formatTokens,
  hasUnpricedSearch,
  type Message,
  padCells,
  plural,
  type SubagentInfo,
  serverToolText,
  textCells,
  type Usage,
} from "@amira/api"

import { isPlanModel, PLAN_NOTE } from "./chatgpt-command.ts"

export { formatTokens }

/** "$1.25", "$0.012", "$0.0004"; tinier amounts show as "<$0.0001". */
export function formatCost(usd: number): string {
  if (usd >= 1) return `$${usd.toFixed(2)}`
  if (usd >= 0.01 || usd === 0) return `$${usd.toFixed(3)}`
  return usd < 0.00005 ? "<$0.0001" : `$${usd.toFixed(4)}`
}

export { type ReplyTiming, replySpeed, tokensPerSecond } from "./speed.ts"

/** Share of prompt tokens served from the provider's cache; undefined before any prompt tokens. */
export function cacheHitRate(input: number, cacheRead: number, cacheWrite: number): number | undefined {
  const prompt = input + cacheRead + cacheWrite
  return prompt > 0 ? cacheRead / prompt : undefined
}

const percent = (part: number, whole: number) => (whole > 0 ? `${Math.round((part / whole) * 100)}%` : "")

/**
 * A context window and where it came from, for /status: "256k (your settings)", "1.1M (from
 * the model catalog)", "128k (default guess — set contextWindow for this model)".
 */
export function windowLabel(tokens: number, source: ContextWindowSource | undefined): string {
  const size = formatTokens(tokens)
  if (source === "settings") return `${size} (your settings)`
  if (source === "provider") return `${size} (reported by the provider)`
  if (source === "catalog") return `${size} (from the model catalog)`
  if (source === "default") return `${size} (default guess; set contextWindow for this model)`
  return size
}

/** Rows of cells as aligned columns, two spaces apart; the last column is not right-padded. */
export function table(rows: string[][], align?: ("left" | "right")[]): string {
  const widths: number[] = []
  for (const row of rows) {
    for (const [i, cell] of row.entries()) widths[i] = Math.max(widths[i] ?? 0, textCells(cell))
  }
  // Measured in terminal cells, so CJK and emoji cells line up too.
  return rows
    .map((row) =>
      row
        .map((cell, i) => {
          if (align?.[i] === "right") {
            const pad = Math.max(0, widths[i]! - textCells(cell))
            return `${" ".repeat(pad)}${cell}`
          }
          return i === row.length - 1 ? cell : padCells(cell, widths[i]!)
        })
        .join("  ")
        .trimEnd(),
    )
    .join("\n")
}

export interface ModelCost {
  model: string
  speed: "fast" | "standard"
  replies: number
  usage: Usage
  /** Undefined when no reply had a price, or a search fee is unknown. */
  cost?: number
}

/** Usage and cost of replies, per model and reported speed in first-use order. */
export function costByModel(replies: readonly AssistantMessage[]): ModelCost[] {
  const out = new Map<string, ModelCost>()
  const unpricedSearch = new Set<string>()
  for (const r of replies) {
    if (!r.usage) continue
    const model = `${r.model.provider}/${r.model.model}`
    const speed = r.usage.speed === "fast" ? "fast" : "standard"
    const key = `${model}\0${speed}`
    const row = out.get(key) ?? {
      model,
      speed,
      replies: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }
    row.replies++
    const pricingUnknown = row.usage.pricingUnknown || r.usage.pricingUnknown
    row.usage = addUsage(row.usage, r.usage)
    if (pricingUnknown) row.usage.pricingUnknown = true
    // Counted search adjustments are reconciled by addUsage. Uncounted blocks and
    // missing token prices still need a separate marker: no search counter can resolve them.
    if (
      hasUnpricedSearch(r) &&
      ((r.usage.webSearchRequests ?? 0) === 0 || r.usage.webSearchCost !== undefined)
    )
      unpricedSearch.add(key)
    row.cost = row.usage.cost
    if (unpricedSearch.has(key)) {
      delete row.cost
      delete row.usage.cost
    }
    out.set(key, row)
  }
  return [...out.values()]
}

/**
 * The /usage report: replies by model, then compactions by model (as "compaction" rows;
 * `replies` then counts compactions).
 */
export function costReport(
  replies: readonly AssistantMessage[],
  compactions: readonly CompactionUsage[] = [],
  sideRequests: readonly CompactionUsage[] = [],
  subagents: readonly SubagentInfo[] = [],
  /** Providers whose usage a ChatGPT plan covers: shown as included, never as a price. */
  plan: ReadonlySet<string> = new Set(),
): string {
  const asReplies = compactions.map(
    (c): AssistantMessage => ({ role: "assistant", content: [], model: c.model, usage: c.usage }),
  )
  const compactionRows = costByModel(asReplies).map((r) => ({ ...r, compaction: true }))
  const sideReplies = sideRequests.map(
    (c): AssistantMessage => ({ role: "assistant", content: [], model: c.model, usage: c.usage }),
  )
  // Side requests by purpose, then by model; unlabelled ones are session titles.
  const sideLabels = [...new Set(sideRequests.map((c) => c.label ?? "session title"))]
  const sideRows = sideLabels.flatMap((label) =>
    costByModel(sideReplies.filter((_, i) => (sideRequests[i]?.label ?? "session title") === label)).map(
      (r) => ({ ...r, side: label }),
    ),
  )
  const subagentsWithUsage = subagents.filter(
    (s) =>
      s.usage.input + s.usage.output + s.usage.cacheRead + s.usage.cacheWrite > 0 ||
      s.usage.cost !== undefined,
  )
  const subagentRows: (ModelCost & { subagents?: number })[] = []
  if (subagentsWithUsage.length) {
    let usage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    let subUnpricedSearch = false
    for (const s of subagentsWithUsage) {
      const pricingUnknown = usage.pricingUnknown || s.usage.pricingUnknown
      usage = addUsage(usage, s.usage)
      if (pricingUnknown) usage.pricingUnknown = true
      if (hasUnpricedSearch({ content: [], usage: s.usage })) subUnpricedSearch = true
    }
    if (subUnpricedSearch) delete usage.cost
    subagentRows.push({
      model: "sub-agents",
      speed: "standard",
      replies: subagentsWithUsage.length,
      usage,
      ...(usage.cost !== undefined ? { cost: usage.cost } : {}),
      subagents: subagentsWithUsage.length,
    })
  }
  const rows: (ModelCost & { compaction?: boolean; side?: string; subagents?: number })[] = [
    ...costByModel(replies),
    ...compactionRows,
    ...sideRows,
    ...subagentRows,
  ]
  const unpricedSearch =
    rows.some((r) => r.cost === undefined && (r.usage.webSearchRequests ?? 0) > 0) ||
    [...replies, ...asReplies, ...sideReplies].some(
      (r) => hasUnpricedSearch(r) && (r.usage?.webSearchRequests ?? 0) === 0,
    ) ||
    subagentsWithUsage.some((s) => hasUnpricedSearch({ content: [], usage: s.usage }))
  if (!rows.length) return "No model replies with usage in this session yet."
  // Plan usage is not billed per token: it counts as nothing in the totals.
  const planned = new Set(rows.filter((r) => isPlanModel(plan, r.model)))
  for (const r of planned) {
    r.cost = 0
    r.usage = { ...r.usage, cost: 0 }
    delete r.usage.pricingUnknown
  }
  const line = (r: Pick<ModelCost, "usage" | "cost">, label: string, count: string) => {
    const u = r.usage
    const prompt = u.input + u.cacheRead + u.cacheWrite
    const cached = u.cacheRead ? ` (${percent(u.cacheRead, prompt)} cached)` : ""
    return [
      label,
      count,
      `in ${formatTokens(prompt)}${cached}`,
      `out ${formatTokens(u.output)}`,
      planned.has(r as (typeof rows)[number])
        ? "included in your ChatGPT plan"
        : r.cost === undefined
          ? "price unknown"
          : `${formatCost(r.cost)}${u.pricingUnknown ? " (standard-rate estimate)" : ""}`,
    ]
  }
  // Preserve the usual report for standard-only models; label both speeds once fast was used.
  const fastModels = new Set(rows.filter((r) => r.speed === "fast").map((r) => r.model))
  const body = rows.map((r) => {
    const model = fastModels.has(r.model) ? `${r.model} (${r.speed})` : r.model
    return r.subagents !== undefined
      ? line(r, "sub-agents", plural(r.subagents, "sub-agent"))
      : r.compaction
        ? line(r, `${model} (compaction)`, plural(r.replies, "compaction"))
        : r.side
          ? line(r, `${model} (${r.side})`, plural(r.replies, "request"))
          : line(r, model, plural(r.replies, "reply", "replies"))
  })
  if (rows.length > 1) {
    const usage = rows.reduce<Usage>((u, r) => addUsage(u, r.usage), {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    })
    if (rows.some((r) => r.usage.pricingUnknown)) usage.pricingUnknown = true
    const total = line({ usage, cost: unpricedSearch ? undefined : usage.cost }, "total", "")
    if (planned.size === rows.length) total[4] = "included in your ChatGPT plan"
    body.push(total)
  }
  const priced = unpricedSearch
    ? "\nSearch costs are unknown for some replies."
    : rows.some((r) => r.cost === undefined)
      ? "\nModels without known prices are not counted."
      : ""
  const premium = rows.some((r) => r.usage.pricingUnknown)
    ? "\nPremium pricing unknown for some replies; affected amounts use standard-rate estimates."
    : ""
  const planNote = planned.size
    ? `\n${PLAN_NOTE}\nChatGPT plan requests are not billed per token by Amira; they count against your plan's usage limits.`
    : ""
  return `Session cost by model:\n${table(body)}${priced}${premium}${planNote}`
}

/** Rough token estimate: about four characters per token; images count as a flat 1000. */
export function estimateTokens(value: string | Message): number {
  if (typeof value === "string") return Math.ceil(value.length / 4)
  let n = 0
  for (const b of value.content) {
    if (b.type === "image") n += 1000
    else if (b.type === "toolCall") n += estimateTokens(b.name + JSON.stringify(b.args))
    else if (b.type === "serverTool") n += estimateTokens(b.signature?.value ?? serverToolText(b))
    else n += estimateTokens(b.signature?.kind === "webSearch" ? b.signature.value : b.text)
  }
  return n + 4
}

/** The /context report: estimated tokens by part, against the model's window. */
export function contextReport(
  preview: ContextPreview,
  window: number,
  reported: number | undefined,
  source?: ContextWindowSource,
): string {
  const parts: [string, number][] = [
    ["System prompt", estimateTokens(preview.systemPrompt)],
    [
      `Tool definitions (${preview.tools.length})`,
      preview.tools.reduce(
        (n, t) => n + estimateTokens(t.name + t.description + JSON.stringify(t.parameters)),
        0,
      ),
    ],
  ]
  const byRole = { user: [0, 0], assistant: [0, 0], toolResult: [0, 0] } as Record<Message["role"], number[]>
  for (const m of preview.messages) {
    byRole[m.role]![0]!++
    byRole[m.role]![1]! += estimateTokens(m)
  }
  const label = { user: "User messages", assistant: "Assistant messages", toolResult: "Tool results" }
  for (const role of ["user", "assistant", "toolResult"] as const) {
    const [count, tokens] = byRole[role]!
    parts.push([`${label[role]} (${count})`, tokens!])
  }
  const total = parts.reduce((n, [, t]) => n + t, 0)
  const rows = parts.map(([name, t]) => [name, `~${formatTokens(t)}`, percent(t, window)])
  rows.push(["Total (estimated)", `~${formatTokens(total)}`, percent(total, window)])
  const free = Math.max(0, window - (reported ?? total))
  const guessed = source === "default" ? " (default guess)" : ""
  const head =
    reported !== undefined
      ? `Context: ${formatTokens(reported)} of ${formatTokens(window)} tokens${guessed} at the last reply (${percent(reported, window)}); ${formatTokens(free)} free.`
      : `Context window: ${formatTokens(window)} tokens${guessed}; ~${formatTokens(free)} free.`
  return `${head}\n${table(rows, ["left", "right", "right"])}\nEstimates count about four characters per token.`
}
