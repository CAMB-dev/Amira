import { emptyUsage, addUsage as sumUsage, type Usage } from "@amira/ai"
import { knownUsageCost, transferUsageAccounting } from "@amira/ai/accounting"
import type { Budget } from "@amira/api"

/** All tokens a reply used, cache included: what a token budget counts. */
export function usageTokens(u: Usage): number {
  return u.input + u.output + u.cacheRead + u.cacheWrite
}

export function addUsage(to: Usage, u: Usage) {
  const sum = sumUsage(to, u)
  if (sum.cost === undefined) delete to.cost
  if (sum.webSearchCost === undefined) delete to.webSearchCost
  Object.assign(to, sum)
  transferUsageAccounting(sum, to)
}

/** Why `used` is over `limit`, if it is. */
export function overBudget(used: Usage, limit: Budget | undefined): string | undefined {
  return overSpent(usageTokens(used), knownUsageCost(used), limit)
}

/** Why `tokens` and `costUsd` (undefined: unknown) are over `limit`, if they are. */
export function overSpent(
  tokens: number,
  costUsd: number | undefined,
  limit: Budget | undefined,
): string | undefined {
  if (!limit) return undefined
  if (limit.tokens !== undefined && tokens > limit.tokens)
    return `${tokens} tokens used, limit ${limit.tokens}`
  if (limit.costUsd !== undefined && costUsd !== undefined && costUsd > limit.costUsd) {
    return `$${costUsd.toFixed(4)} spent, limit $${limit.costUsd}`
  }
  return undefined
}

/** How far `tokens` and `costUsd` are into `limit`, 0 to 1 and over; 0 without one. */
export function budgetShare(tokens: number, costUsd: number | undefined, limit: Budget | undefined): number {
  let share = 0
  if (limit?.tokens) share = Math.max(share, tokens / limit.tokens)
  if (limit?.costUsd && costUsd !== undefined) share = Math.max(share, costUsd / limit.costUsd)
  return share
}

/** Shared cost/token accounting and limit arithmetic for an agent tree. */
export class BudgetLedger {
  readonly usage = emptyUsage()
  /** Why the budget is spent, once it is. */
  #exceeded: string | undefined

  constructor(readonly limit: Budget | undefined) {}

  get exceeded(): string | undefined {
    return this.#exceeded
  }

  add(usage: Usage): void {
    addUsage(this.usage, usage)
  }

  /** Carves a group's requested budget down to what remains in the tree. */
  carve(asked: Budget | undefined): Budget | undefined {
    if (!asked) return undefined
    const out: Budget = {}
    if (asked.tokens !== undefined) {
      const left = this.limit?.tokens !== undefined ? this.limit.tokens - usageTokens(this.usage) : Infinity
      out.tokens = Math.max(0, Math.min(asked.tokens, left))
    }
    if (asked.costUsd !== undefined) {
      const left =
        this.limit?.costUsd !== undefined ? this.limit.costUsd - (knownUsageCost(this.usage) ?? 0) : Infinity
      out.costUsd = Math.max(0, Math.min(asked.costUsd, left))
    }
    return out
  }

  markExceeded(reason: string): void {
    this.#exceeded = reason
  }
}
