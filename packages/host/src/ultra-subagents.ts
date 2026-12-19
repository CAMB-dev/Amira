import type { UserMessage } from "@amira/ai"
import {
  type Budget,
  type CommandDefinition,
  DEFAULT_ULTRA_SUBAGENT_EXTENSIONS,
  DEFAULT_ULTRA_SUBAGENT_MAX_AGENTS,
  DEFAULT_ULTRA_SUBAGENT_MAX_CONCURRENT,
  DEFAULT_ULTRA_SUBAGENT_MAX_DEPTH,
  type NoticeLevel,
  type Settings,
  type SettingsLayers,
  type UltraSubagentsApi,
  type UltraSubagentsLimits,
  type UltraSubagentsState,
  USER_STOP_REASON,
} from "@amira/api"
import type { Agent, EventBus } from "@amira/core"
import type { AgentTree, UltraSpend } from "./subagents.ts"

/** Who turned the mode on or off from the user's side. */
export const ULTRA_BY_USER = "you"
export const ULTRA_BY_FLAG = "--ultra-subagents"
export const ULTRA_BY_SETTINGS = "settings"
/** Where user notices about the mode come from. */
export const ULTRA_SOURCE = "ultra-subagents"
/** The user-file key that sets a budget for the mode. */
const BUDGET_KEY = "subagents.ultra.budget"

export interface UltraSubagentsOptions {
  tree: AgentTree
  bus: EventBus
  /** The merged settings as they are now. */
  settings: () => Settings
  /** The current top-level agent: the model's messages go to its conversation. */
  agent: () => Agent | undefined
  /**
   * Asks the user to confirm; undefined when nobody answered. Unset, or `unavailable()`
   * giving a reason, when nobody can be asked.
   */
  confirm?: (title: string, message: string) => Promise<boolean | undefined>
  /** Why nobody can answer a question now (e.g. "print mode"); undefined when someone can. */
  unavailable?: () => string | undefined
}

/** The limits in force while the mode is on: the user's settings, else the defaults. */
export function ultraLimits(settings: Settings): UltraSubagentsLimits {
  const u = settings.subagents?.ultra
  return {
    maxDepth: u?.maxDepth ?? DEFAULT_ULTRA_SUBAGENT_MAX_DEPTH,
    maxConcurrent: u?.maxConcurrent ?? DEFAULT_ULTRA_SUBAGENT_MAX_CONCURRENT,
    maxAgents: u?.maxAgents ?? DEFAULT_ULTRA_SUBAGENT_MAX_AGENTS,
    ...(u?.budget && (u.budget.tokens !== undefined || u.budget.costUsd !== undefined)
      ? { budget: { ...u.budget } }
      : {}),
  }
}

/**
 * Who starts a session with the mode on: the flag, else settings `subagents.ultra.enabled`;
 * undefined when neither does.
 */
export function ultraAtStart(settings: Settings, layers: SettingsLayers | undefined): string | undefined {
  if (settings.subagents?.ultra?.enabled !== true) return undefined
  const flagged = layers?.subagents?.some(
    (layer) => layer.scope === "flags" && (layer.value as Settings["subagents"])?.ultra?.enabled === true,
  )
  return flagged ? ULTRA_BY_FLAG : ULTRA_BY_SETTINGS
}

function formatBudget(budget: Budget): string {
  const parts: string[] = []
  if (budget.tokens !== undefined) parts.push(`${budget.tokens} tokens`)
  if (budget.costUsd !== undefined) parts.push(`$${budget.costUsd}`)
  return parts.join(" or ")
}

function formatSpend(spend: Pick<UltraSpend, "tokens" | "costUsd">): string {
  return `${spend.tokens} tokens${spend.costUsd !== undefined ? ` ($${spend.costUsd.toFixed(4)})` : ""}`
}

function byText(by: string): string {
  return by === ULTRA_BY_USER || by === ULTRA_BY_FLAG || by === ULTRA_BY_SETTINGS
    ? `by ${by}`
    : `by extension ${by}`
}

/** What the model is told when the mode turns on, for the limits in force. */
export function ultraOnMessage(limits: UltraSubagentsLimits): string {
  const depth =
    limits.maxDepth === 0
      ? "Sub-agents may start sub-agents of their own, with no depth limit."
      : limits.maxDepth >= 2
        ? `Sub-agents may start sub-agents of their own, down to ${limits.maxDepth} levels.`
        : "Sub-agents cannot start their own."
  const concurrent =
    limits.maxConcurrent === 0
      ? "There is no limit on how many run at once."
      : `Up to ${limits.maxConcurrent} run at once; the rest wait their turn.`
  const total =
    limits.maxAgents === 0
      ? "There is no limit on the total number."
      : `At most ${limits.maxAgents} sub-agents may be started in all.`
  const budget = limits.budget
    ? `This mode may spend up to ${formatBudget(limits.budget)}.`
    : "No budget is set for this mode."
  return [
    "Ultra sub-agents mode is on: the user wants wide delegation for this work. Split it into as many independent pieces as it really has and run them as sub-agents in parallel, starting several in one agent call where you can.",
    depth,
    "For a large job, give a few leads one part each and have each one fan out and report back a summary, so the results stay readable.",
    concurrent,
    total,
    budget,
    "Do not start a sub-agent that has nothing useful to do, and give each one a complete brief: goal, paths, constraints and what to report.",
  ].join(" ")
}

export const ULTRA_OFF_MESSAGE = "Ultra sub-agents mode is off. Delegate as usual from here on."

/** How many sub-agents started set off the next reminder after `count`: 10, 25, 50, 100, then every 100. */
export function nextUltraReminder(count: number): number {
  for (const n of [10, 25, 50, 100]) if (count < n) return n
  return (Math.floor(count / 100) + 1) * 100
}

function limitsText(limits: UltraSubagentsLimits): string {
  const n = (v: number, what: string) => (v === 0 ? `no ${what} limit` : `${what} ${v}`)
  return [
    n(limits.maxDepth, "depth"),
    limits.maxConcurrent === 0 ? "no limit at once" : `${limits.maxConcurrent} at once`,
    limits.maxAgents === 0 ? "no limit on sub-agents started" : `at most ${limits.maxAgents} sub-agents`,
  ].join(", ")
}

/**
 * Ultra sub-agents mode (wide fan-out the user switches on): applies its limits to the agent
 * tree, tells the model through a message at the tail of the conversation (never through the
 * system prompt or tool descriptions, which stay byte-identical), reminds the user as it
 * spends, and emits subagents.ultra.changed.
 */
export class UltraSubagents {
  #opts: UltraSubagentsOptions
  #on = false
  #by: string | undefined
  #limits: UltraSubagentsLimits
  /** The totals of the last run, kept once it is off. */
  #last: UltraSpend = { started: 0, tokens: 0 }
  #nextReminder = nextUltraReminder(0)
  #warned80 = false
  #warnedMaxAgents = false
  /** The conversation the ON message last went to. */
  #toldSession: string | undefined
  #unsubscribe: () => void

  constructor(opts: UltraSubagentsOptions) {
    this.#opts = opts
    this.#limits = ultraLimits(opts.settings())
    // A compaction may summarize the ON message away, and another conversation (/clear,
    // /resume) never had it: either way the model is told again with its next turn.
    this.#unsubscribe = opts.bus.subscribe(
      (e) => {
        if (!this.#on || e.parentSessionId !== undefined) return
        const agent = opts.agent()
        if (!agent || e.sessionId !== agent.sessionId) return
        if (e.type === "compact.end" || (e.type === "session.start" && this.#toldSession !== agent.sessionId))
          this.#tellModel(ultraOnMessage(this.#limits), "Ultra sub-agents mode is on")
      },
      { types: ["compact.end", "session.start"] },
    )
  }

  dispose(): void {
    this.#unsubscribe()
  }

  get on(): boolean {
    return this.#on
  }

  state(): UltraSubagentsState {
    const spend = this.#on ? (this.#opts.tree.ultraSpend ?? this.#last) : this.#last
    return {
      on: this.#on,
      ...(this.#by !== undefined ? { by: this.#by } : {}),
      ...this.#limits,
      ...(this.#limits.budget ? { budget: { ...this.#limits.budget } } : {}),
      started: spend.started,
      tokens: spend.tokens,
      ...(spend.costUsd !== undefined ? { costUsd: spend.costUsd } : {}),
    }
  }

  /** Turns the mode on or off for the user (command, flag, settings) or an extension that may. */
  set(on: boolean, by: string): UltraSubagentsState {
    if (on === this.#on) return this.state()
    if (on) this.#turnOn(by)
    else this.#turnOff(by)
    return this.state()
  }

  /** Turns the mode off and stops every sub-agent still running or queued; returns how many. */
  stop(by: string): number {
    this.set(false, by)
    const stopped = this.#opts.tree.stopAll(USER_STOP_REASON)
    this.#notify(
      `Stopped ${stopped} sub-agent${stopped === 1 ? "" : "s"} that ${stopped === 1 ? "was" : "were"} still running or queued.`,
      "info",
    )
    return stopped
  }

  /** An extension asks for the mode on or off (settings `subagents.ultra.extensions` decides "on"). */
  async request(extension: string, on: boolean, reason: string): Promise<{ on: boolean; refused?: string }> {
    const why = String(reason).replace(/\s+/g, " ").trim().slice(0, 300) || "(no reason given)"
    if (!on || this.#on) {
      this.set(on, extension)
      return { on: this.#on }
    }
    const refuse = (refused: string) => {
      this.#notify(
        `Extension ${extension} asked to turn ultra sub-agents mode on (${why}); refused: ${refused}.`,
      )
      return { on: false, refused }
    }
    const policy = this.#opts.settings().subagents?.ultra?.extensions ?? DEFAULT_ULTRA_SUBAGENT_EXTENSIONS
    if (policy === "deny") return refuse('settings "subagents.ultra.extensions" is "deny"')
    if (policy === "ask") {
      const unavailable = this.#opts.unavailable?.() ?? (this.#opts.confirm ? undefined : "no frontend")
      if (unavailable) return refuse(`nobody can confirm it here (${unavailable})`)
      const limits = ultraLimits(this.#opts.settings())
      const answer = await this.#opts.confirm!(
        "Turn on ultra sub-agents mode?",
        `Extension ${extension} asks: ${why}\nLimits: ${limitsText(limits)}. ${
          limits.budget ? `Budget: ${formatBudget(limits.budget)}.` : `No budget is set (${BUDGET_KEY}).`
        }`,
      )
      if (answer === undefined) return refuse("nobody answered")
      if (!answer) return refuse("the user declined")
      if (this.#on) return { on: true }
    }
    this.set(true, extension)
    return { on: true }
  }

  /** Settings were reloaded: while on, the new limits apply to new spawns. */
  settingsChanged(): void {
    const next = ultraLimits(this.#opts.settings())
    if (JSON.stringify(next) === JSON.stringify(this.#limits)) return
    this.#limits = next
    if (!this.#on) return
    this.#opts.tree.setUltra(this.#treeLimits(), this.#hooks())
    this.#emitChanged(ULTRA_BY_SETTINGS)
    this.#notify(`Ultra sub-agents limits changed (by settings): ${this.#describe()}`)
  }

  /** The extension-facing API, attributed to `extension`. */
  apiFor(extension: string): UltraSubagentsApi {
    return {
      state: () => this.state(),
      request: (on, reason) => this.request(extension, on === true, reason),
    }
  }

  #treeLimits() {
    return { ...this.#limits, ...(this.#limits.budget ? { budget: { ...this.#limits.budget } } : {}) }
  }

  #hooks() {
    return {
      spawned: (count: number) => {
        if (count < this.#nextReminder) return
        this.#nextReminder = nextUltraReminder(count)
        const spend = this.#opts.tree.ultraSpend
        this.#notify(
          `Ultra sub-agents: ${count} sub-agents started since it was turned on, ${spend ? formatSpend(spend) : "0 tokens"} spent.`,
        )
      },
      usage: () => {
        const budget = this.#limits.budget
        const spend = this.#opts.tree.ultraSpend
        if (!budget || !spend || this.#warned80) return
        const tokenShare = budget.tokens ? spend.tokens / budget.tokens : 0
        const costShare = budget.costUsd && spend.costUsd !== undefined ? spend.costUsd / budget.costUsd : 0
        if (Math.max(tokenShare, costShare) < 0.8) return
        this.#warned80 = true
        this.#notify(
          `Ultra sub-agents: 80% of its budget (${formatBudget(budget)}) is spent: ${formatSpend(spend)}.`,
          "warning",
        )
      },
      exceeded: (reason: string) => {
        this.#warned80 = true
        this.#opts.tree.stopAll(`the ultra sub-agents budget ran out (${reason})`)
        this.#notify(
          `Ultra sub-agents: its budget is spent (${reason}). New sub-agents are refused and running ones were stopped; raise ${BUDGET_KEY} or turn the mode off.`,
          "warning",
        )
      },
      refused: () => {
        if (this.#warnedMaxAgents) return
        this.#warnedMaxAgents = true
        this.#notify(
          `Ultra sub-agents: the limit of ${this.#limits.maxAgents} sub-agents started is reached, so new ones are refused. To allow more, raise subagents.ultra.maxAgents in your settings (0 means unlimited) and /reload, or turn the mode off and on again to count from zero.`,
          "warning",
        )
      },
    }
  }

  #turnOn(by: string) {
    this.#limits = ultraLimits(this.#opts.settings())
    this.#on = true
    this.#by = by
    this.#nextReminder = nextUltraReminder(0)
    this.#warned80 = false
    this.#warnedMaxAgents = false
    this.#opts.tree.setUltra(this.#treeLimits(), this.#hooks())
    this.#last = { started: 0, tokens: 0 }
    this.#tellModel(ultraOnMessage(this.#limits), "Ultra sub-agents mode is on")
    this.#emitChanged(by)
    this.#notify(
      `Ultra sub-agents mode is on (${byText(by)}): ${this.#describe()} /ultra-subagents off turns it off; /ultra-subagents stop also stops running sub-agents.`,
      "warning",
    )
  }

  #turnOff(by: string) {
    this.#last = this.#opts.tree.setUltra() ?? this.#last
    this.#on = false
    this.#by = by
    this.#tellModel(ULTRA_OFF_MESSAGE, "Ultra sub-agents mode is off")
    this.#emitChanged(by)
    this.#notify(
      `Ultra sub-agents mode is off (${byText(by)}): ${this.#last.started} sub-agent${this.#last.started === 1 ? "" : "s"} started and ${formatSpend(this.#last)} spent while it was on. Running sub-agents finish normally.`,
    )
  }

  #describe(): string {
    const l = this.#limits
    return `${limitsText(l)}. ${
      l.budget
        ? `Budget: ${formatBudget(l.budget)}.`
        : `No budget is set; set one with ${BUDGET_KEY} in your settings file.`
    }`
  }

  /** Into the top-level conversation, at its tail, with the next model call. */
  #tellModel(text: string, display: string) {
    const agent = this.#opts.agent()
    if (!agent) return
    const message: UserMessage = {
      role: "user",
      content: [{ type: "text", text }],
      display: { text: display, origin: ULTRA_SOURCE },
    }
    agent.expectNotice().deliver(message, { wake: false })
    this.#toldSession = agent.sessionId
  }

  #emitChanged(by: string) {
    this.#opts.bus.emit(
      "subagents.ultra.changed",
      { on: this.#on, by, ...this.#treeLimits() },
      { sessionId: this.#opts.agent()?.sessionId ?? "host" },
    )
  }

  #notify(text: string, level: NoticeLevel = "info") {
    this.#opts.bus.emit(
      "extension.notice",
      { source: ULTRA_SOURCE, text, level },
      { sessionId: this.#opts.agent()?.sessionId ?? "host" },
    )
  }
}

/** `/ultra-subagents [on|off|stop]`: the user's switch; no argument prints the state. */
export function ultraSubagentsCommand(ultra: UltraSubagents): CommandDefinition {
  const choices = [
    { value: "on", description: "Wide parallel delegation within subagents.ultra limits" },
    { value: "off", description: "Back to normal delegation; running sub-agents finish" },
    { value: "stop", description: "Turn it off and stop every running or queued sub-agent" },
  ]
  return {
    name: "ultra-subagents",
    description: "Turn ultra sub-agents mode on or off, or show it",
    args: { hint: "[on|off|stop]", complete: () => choices },
    run(args, ctx) {
      const arg = args.trim().toLowerCase()
      if (arg === "on") ultra.set(true, ULTRA_BY_USER)
      else if (arg === "off") ultra.set(false, ULTRA_BY_USER)
      else if (arg === "stop") ultra.stop(ULTRA_BY_USER)
      else if (arg === "") ctx.print(ultraStateText(ultra.state()))
      else throw new Error(`Unknown argument "${args.trim()}": use on, off or stop`)
    },
  }
}

/** The state as /ultra-subagents prints it. */
export function ultraStateText(s: UltraSubagentsState): string {
  const by = s.by !== undefined ? ` (${byText(s.by)})` : ""
  const lines = [
    `Ultra sub-agents mode: ${s.on ? "on" : "off"}${by}`,
    `Limits${s.on ? "" : " when on"}: ${limitsText(s)}`,
    `Budget: ${s.budget ? formatBudget(s.budget) : `no budget (set ${BUDGET_KEY})`}`,
  ]
  if (s.on || s.started || s.tokens)
    lines.push(
      `${s.on ? "Since it was turned on" : "Last time it was on"}: ${s.started} sub-agent${s.started === 1 ? "" : "s"} started, ${formatSpend(s)} spent`,
    )
  return lines.join("\n")
}
