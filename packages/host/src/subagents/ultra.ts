import type { Usage } from "@amira/ai"
import { knownUsageCost } from "@amira/ai/accounting"
import type { Budget } from "@amira/api"
import { overSpent, usageTokens } from "./budget.ts"
import { SpawnError } from "./lifecycle.ts"

/** Ultra sub-agents limits for the whole tree (AgentTree.setUltra); for the numbers 0 means unlimited. */
export interface UltraLimits {
  maxDepth: number
  maxConcurrent: number
  maxAgents: number
  budget?: Budget
}

/** What the tree tells whoever turned ultra sub-agents mode on. */
export interface UltraHooks {
  /** A sub-agent started; `count` since the mode was turned on. */
  spawned?(count: number): void
  /** The tree spent something. */
  usage?(): void
  /** The ultra budget is spent: new spawns are refused and live sub-agents are stopped. */
  exceeded?(reason: string): void
  /** A spawn was refused because maxAgents sub-agents have started. */
  refused?(): void
}

/** What the tree did since ultra sub-agents mode was turned on. */
export interface UltraSpend {
  started: number
  tokens: number
  costUsd?: number
}

/** One stretch of ultra sub-agents mode: its limits and what was started and spent since it began. */
export class UltraRun {
  started = 0
  /** Why its budget is spent, once it is; cleared when its limits change and allow more. */
  exceeded: string | undefined
  /** The sub-agents it started: only these are stopped when its budget runs out. */
  readonly ids = new Set<string>()
  #baseTokens: number
  #baseCost: number

  constructor(
    public limits: UltraLimits,
    public hooks: UltraHooks,
    usage: Usage,
  ) {
    this.#baseTokens = usageTokens(usage)
    this.#baseCost = knownUsageCost(usage) ?? 0
  }

  /** Depth for new spawns; Infinity when unlimited. */
  get maxDepth(): number {
    return this.limits.maxDepth || Infinity
  }

  get maxConcurrent(): number {
    return this.limits.maxConcurrent || Infinity
  }

  /** What was started and spent since it began, given what the tree has used in all. */
  spend(usage: Usage): UltraSpend {
    const cost = knownUsageCost(usage)
    return {
      started: this.started,
      tokens: usageTokens(usage) - this.#baseTokens,
      ...(cost !== undefined ? { costUsd: Math.max(0, cost - this.#baseCost) } : {}),
    }
  }

  /** Refuses a spawn past its limits. */
  check(): void {
    if (this.exceeded) {
      throw new SpawnError(
        `the ultra sub-agents budget is spent (${this.exceeded}); finish the task with the sub-agents and results you already have`,
      )
    }
    const max = this.limits.maxAgents
    if (max > 0 && this.started >= max) {
      this.hooks.refused?.()
      throw new SpawnError(
        `ultra sub-agents mode has started its limit of ${max} sub-agent${max === 1 ? "" : "s"} (setting subagents.ultra.maxAgents); finish the task with the sub-agents and results you already have`,
      )
    }
  }

  /** A sub-agent started. */
  count(id: string): this {
    this.started++
    this.ids.add(id)
    return this
  }

  /** New limits: the spent budget is judged again against them. */
  relimit(limits: UltraLimits, hooks: UltraHooks, usage: Usage): void {
    this.limits = limits
    this.hooks = hooks
    const spend = this.spend(usage)
    this.exceeded = overSpent(spend.tokens, spend.costUsd, limits.budget)
  }

  /** Checks what the tree used against its budget; returns why it just went over, if it did. */
  charge(usage: Usage): string | undefined {
    this.hooks.usage?.()
    if (this.exceeded || !this.limits.budget) return undefined
    const spend = this.spend(usage)
    const over = overSpent(spend.tokens, spend.costUsd, this.limits.budget)
    if (!over) return undefined
    this.exceeded = over
    this.hooks.exceeded?.(over)
    return over
  }
}

/** Limits every scope of a tree shares: the configured concurrency, and an ultra run while on. */
export class TreeLimits {
  ultra: UltraRun | undefined
  /** The last run that ended, which `resume` continues. */
  #ended: UltraRun | undefined
  #base: number

  constructor(private admission: { maxConcurrent: number; setMaxConcurrent(max: number): void }) {
    this.#base = admission.maxConcurrent
  }

  setBase(max: number): void {
    this.#base = Math.max(1, max)
    this.#apply()
  }

  /** Turns a run on (continuing the last one with `resume`), or changes the limits of the one on. */
  start(limits: UltraLimits, hooks: UltraHooks, usage: Usage, resume: boolean): UltraRun {
    const run = this.ultra ?? (resume ? this.#ended : undefined)
    if (run) run.relimit(limits, hooks, usage)
    this.ultra = run ?? new UltraRun(limits, hooks, usage)
    this.#apply()
    return this.ultra
  }

  end(): UltraRun | undefined {
    this.#ended = this.ultra ?? this.#ended
    this.ultra = undefined
    this.#apply()
    return this.#ended
  }

  #apply(): void {
    this.admission.setMaxConcurrent(this.ultra ? this.ultra.maxConcurrent : this.#base)
  }
}
