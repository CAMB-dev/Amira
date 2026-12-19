// Owns complete turn execution, including model preparation and ordered finalization.
import {
  type Ai,
  type AssistantMessage,
  describeModelError,
  isContextOverflow,
  isNoModel,
  type ModelError,
  type ModelInfo,
  overflowLimit,
  type ToolCallBlock,
  type ToolSpec,
  type Usage,
  type UserMessage,
  userMessage,
} from "@amira/ai"
import type { EventMap, SessionStatus } from "@amira/api"
import { type CompactionOptions, contextTokens } from "../compaction.ts"
import type { InterceptorRegistry } from "../interceptors.ts"
import { resolveToolName } from "../tool-names.ts"
import type { ToolRegistry } from "../tool-registry.ts"
import type { Compactor } from "./compactor.ts"
import type { buildContext } from "./context-builder.ts"
import type { ContextManager } from "./context-manager.ts"
import type { History } from "./history.ts"
import { rememberMessageTurn } from "./message-turn.ts"
import { joinMessages, modelRef } from "./messages.ts"
import { modelCall, reportedSpeed, type Thinking } from "./model-call.ts"
import type { NoticeInbox } from "./notices.ts"
import type { PauseGate } from "./pause.ts"
import type { ToolRunner } from "./tool-runner.ts"
import {
  AgentBusyError,
  type Emit,
  newTurnId,
  type PromptOptions,
  type Turn,
  type TurnResult,
} from "./types.ts"

/** Shared ownership: the abort controller guards both turns and between-turn holds. */
export interface TurnState {
  abort: AbortController | undefined
  turn: Turn | undefined
  /** Steering messages waiting for the next model call of the running turn. */
  steering: UserMessage[]
  /** Aborts waits that can return partial output as soon as steering arrives. */
  steerAbort: AbortController | undefined
}

interface TurnRunnerDeps {
  ai: Ai
  history: History
  compactor: Compactor
  contextManager: ContextManager
  toolRunner: ToolRunner
  inbox: NoticeInbox
  execution: PauseGate
  tools: ToolRegistry
  thinking: Thinking
  fastMode: () => boolean
  recordSpeed: (speed: string | undefined, pricingUnknown?: boolean) => void
  model: () => ModelInfo
  /** Replaces the session's model, e.g. with the smaller window an overflow error stated. */
  setModel: (model: ModelInfo) => void
  maxSteps: number
  maxTokens: number | undefined
  depth: number
  compaction: CompactionOptions
  buildContext: (signal: AbortSignal) => ReturnType<typeof buildContext>
  offeredTools: () => ToolSpec[]
  checkRestoredTools: () => void
  emit: Emit
  setStatus: (turn: Turn, status: SessionStatus, reason?: string) => void
  prompt: (input: UserMessage, opts: PromptOptions) => Promise<TurnResult>
  disposed: () => boolean
  ownsIdleNotices: () => boolean
  endTurn: () => boolean | undefined
  /** A message to join the conversation before a model call that happens anyway (AgentOptions.rider). */
  rider: () => UserMessage | undefined
  recordTreeUsage: (usage: Usage) => void
  /** Live shared state: a child may exhaust the budget while this session runs tools. */
  budgetExceeded: () => boolean
  recordAttempt: (message: AssistantMessage) => void
  sessionId: string
  interceptors: InterceptorRegistry
}

const MAX_STOP_BLOCKS = 32

type ModelReply =
  | { kind: "ok"; message: AssistantMessage }
  /** `sent`: the model the failed request went to, when one was sent. */
  | { kind: "error"; error: string; model?: ModelError; sent?: ModelInfo }
  | { kind: "aborted" }

/** One async driver: delegation adds no await between admission and finalization. */
export class TurnRunner {
  #state: TurnState
  #deps: TurnRunnerDeps

  constructor(state: TurnState, deps: TurnRunnerDeps) {
    this.#state = state
    this.#deps = deps
  }

  async run(input: string | UserMessage, opts: PromptOptions): Promise<TurnResult> {
    if (this.#state.abort) throw new AgentBusyError("a turn or compaction is already running")
    const abort = new AbortController()
    this.#state.abort = abort
    this.#state.steerAbort = new AbortController()
    const turn: Turn = {
      id: opts.turnId ?? newTurnId(),
      signal: abort.signal,
    }
    this.#state.turn = turn
    const user = typeof input === "string" ? userMessage(input) : input
    rememberMessageTurn(user, turn.id)
    // Whatever starts now takes the held notices along: no retry is needed any more.
    this.#deps.inbox.cancelRetry()
    this.#deps.inbox.resume()
    if (user.display?.origin) turn.unanswered = true

    let steps = 0
    let result: TurnResult = { reason: "done", steps: 0 }
    this.#deps.emit(turn, "turn.start", {
      prompt: user,
      ...(opts.sentAt !== undefined ? { sentAt: opts.sentAt } : {}),
    })
    this.#deps.setStatus(turn, "working")
    try {
      this.#deps.history.push(user)
      let compactFailed = false
      /** A request over the context window is compacted and sent again, once a turn. */
      let overflowRetried = false
      let overflowCompacted: boolean | undefined
      /** A request over the window first gets one aging round (A3), once a turn. */
      let overflowAged = false
      let stopBlockCount = 0
      while (true) {
        if (abort.signal.aborted || this.#deps.budgetExceeded()) {
          result = { reason: "aborted", steps }
          break
        }
        const terminal = this.#terminalFailure(turn, steps)
        if (terminal) {
          result = terminal
          break
        }
        if (this.#deps.maxSteps > 0 && steps >= this.#deps.maxSteps) {
          result = {
            reason: "error",
            steps,
            error: `stopped after ${this.#deps.maxSteps} model calls${
              this.#deps.depth === 0 ? "; raise agent.maxSteps or use --max-steps 0" : ""
            }`,
          }
          break
        }
        const ready = this.#deps.execution.beforeModel(abort.signal)
        if (ready) await ready
        if (abort.signal.aborted || this.#deps.budgetExceeded()) {
          result = { reason: "aborted", steps }
          break
        }
        this.#deps.compactor.noteWindowGuess(turn)
        // Planned synchronously: a turn with nothing to age goes on without waiting.
        const aging = this.#deps.contextManager.age(turn)
        if (aging) await aging
        if (!compactFailed && this.#deps.compactor.needsCompaction()) {
          compactFailed = (await this.#deps.compactor.compact("threshold", abort.signal, turn)) === false
        }
        if (abort.signal.aborted || this.#deps.budgetExceeded()) {
          result = { reason: "aborted", steps }
          break
        }
        const compactFailure = this.#terminalFailure(turn, steps)
        if (compactFailure) {
          result = compactFailure
          break
        }
        steps++
        this.#injectSteering(turn)
        const reply = await this.#callModel(turn)
        if (this.#deps.execution.paused) await this.#deps.execution.wait(abort.signal)
        if (
          reply.kind === "aborted" ||
          abort.signal.aborted ||
          (reply.kind === "error" && this.#deps.budgetExceeded())
        ) {
          result = { reason: "aborted", steps }
          break
        }
        const modelFailure = this.#terminalFailure(turn, steps)
        if (modelFailure) {
          result = modelFailure
          break
        }
        if (reply.kind === "error") {
          const overflow = reply.model && isContextOverflow(reply.model)
          if (overflow && reply.sent) this.#learnWindow(turn, reply.model!, reply.sent)
          if (overflow && !overflowAged) {
            overflowAged = true
            const aging = this.#deps.contextManager.age(turn, true)
            if (aging && (await aging)) continue
          }
          if (overflow && !overflowRetried && this.#deps.compaction.auto !== false) {
            overflowRetried = true
            this.#deps.compactor.noteWindowGuess(turn, true)
            overflowCompacted = await this.#deps.compactor.compact("overflow", abort.signal, turn)
            const failure = this.#terminalFailure(turn, steps)
            if (failure && !abort.signal.aborted) {
              result = failure
              break
            }
            if (overflowCompacted === true) continue
          }
          const failure = reply.model
            ? describeModelError(reply.model, { provider: this.#deps.model().provider })
            : undefined
          // Compacted once already, or nothing could be: the user decides what to leave out.
          if (failure && overflow && overflowRetried) {
            failure.hint =
              overflowCompacted === undefined
                ? "Nothing older to compact: /clear starts over, or /model switches to a model with a larger window"
                : "Run /compact with what to keep, /clear to start over, or /model for a larger window"
          }
          result = { reason: "error", steps, error: reply.error, ...(failure ? { failure } : {}) }
          break
        }
        turn.unanswered = false
        const calls = reply.message.content.filter((b): b is ToolCallBlock => b.type === "toolCall")
        if (calls.length === 0) {
          if (this.#deps.budgetExceeded() || abort.signal.aborted) {
            result = { reason: "aborted", steps }
            break
          }
          if (stopBlockCount < MAX_STOP_BLOCKS) {
            const gate = await this.#deps.interceptors.run(
              "turn.beforeEnd",
              {
                lastMessage: reply.message,
                steps,
                stopHookActive: stopBlockCount > 0,
                stopBlockCount,
              },
              { sessionId: this.#deps.sessionId, signal: abort.signal },
            )
            if (abort.signal.aborted || this.#deps.budgetExceeded()) {
              result = { reason: "aborted", steps }
              break
            }
            if (gate.blocked && gate.reason.trim()) {
              stopBlockCount++
              const origin = gate.value.displayOrigin?.trim() || "goal"
              const continuation = userMessage(
                gate.reason,
                gate.value.displayText
                  ? { text: gate.value.displayText, origin }
                  : { text: gate.reason.split("\n")[0]!.slice(0, 140), origin },
              )
              this.#deps.history.push(continuation)
              this.#deps.emit(turn, "turn.steer", { message: continuation, state: "injected" })
              turn.unanswered = true
              continue
            }
          }
          result = { reason: "done", steps }
          break
        }
        await this.#deps.execution.tools(() =>
          this.#deps.toolRunner.run(turn, calls, (results) => {
            const views = this.#deps.contextManager.dedupe(results)
            this.#deps.history.push(...results)
            this.#deps.history.storeViews(views)
          }),
        )
        // Preserve refusal results from this batch, but never pay for another model call.
        if (this.#deps.budgetExceeded()) {
          result = { reason: "aborted", steps }
          break
        }
        if (this.#deps.execution.paused) await this.#deps.execution.wait(abort.signal)
        if (abort.signal.aborted || this.#deps.budgetExceeded()) {
          result = { reason: "aborted", steps }
          break
        }
        const toolFailure = this.#terminalFailure(turn, steps)
        if (toolFailure) {
          result = toolFailure
          break
        }
        if (this.#deps.endTurn()) {
          result = { reason: "done", steps }
          break
        }
      }
    } catch (err) {
      result = { reason: "error", steps, error: err instanceof Error ? err.message : String(err) }
    } finally {
      this.#deps.history.repair()
      this.#state.abort = undefined
      this.#state.turn = undefined
      this.#state.steerAbort = undefined
      const leftover = this.#state.steering.splice(0)
      // Notices are never dropped: after an interrupted or failed turn they wait for the next.
      // An owner that decides when turns run (onIdleNotice) starts the next one itself.
      const notices = result.reason === "done" && !this.#deps.ownsIdleNotices() ? this.#deps.inbox.take() : []
      const nextTurnId =
        result.reason === "done" && (leftover.length || notices.length) ? newTurnId() : undefined
      for (const message of leftover) {
        this.#deps.emit(
          turn,
          "turn.steer",
          nextTurnId ? { message, state: "promoted", nextTurnId } : { message, state: "dropped" },
        )
      }
      if (notices.length && nextTurnId) {
        const message = joinMessages(notices)
        this.#deps.emit(turn, "turn.steer", { message, state: "promoted", nextTurnId })
        leftover.push(message)
      }
      const abortCause =
        result.reason === "aborted"
          ? this.#deps.disposed()
            ? "disposed"
            : this.#deps.budgetExceeded()
              ? "budget"
              : "user"
          : undefined
      if (result.reason === "error") this.#deps.setStatus(turn, "error", result.error)
      this.#deps.emit(turn, "turn.end", {
        reason: result.reason,
        ...(abortCause ? { abortCause } : {}),
        steps,
        ...(result.error !== undefined ? { error: result.error } : {}),
        ...(result.failure ? { failure: result.failure } : {}),
      })
      this.#deps.setStatus(turn, "idle")
      // A success resets the notice retries; after an interrupt the user decides when to go on.
      if (result.reason === "error" && this.#deps.compactor.failure(turn.signal)) this.#deps.inbox.suspend()
      else if (result.reason !== "error") this.#deps.inbox.resetRetries()
      else if (!this.#deps.disposed() && (turn.unanswered || this.#deps.inbox.waiting))
        this.#deps.inbox.scheduleRetry(result.error)
      if (nextTurnId && !this.#deps.disposed()) {
        this.#deps.prompt(joinMessages(leftover), { turnId: nextTurnId }).catch(() => {})
      }
    }
    return result
  }

  /**
   * Takes the window an overflow error states when it is smaller than the model's: the
   * recovery below then ages and compacts to it, and the ai client keeps it for next time.
   */
  #learnWindow(turn: Turn, error: ModelError, sent: ModelInfo): void {
    const limit = overflowLimit(error)
    const model = this.#deps.model()
    // The session switched models meanwhile: the limit is about one it no longer uses.
    if (model.provider !== sent.provider || model.id !== sent.id) return
    if (limit === undefined || isNoModel(model) || limit >= model.contextWindow) return
    this.#deps.setModel({ ...model, contextWindow: limit, contextWindowSource: "provider" })
    // The compaction floor was measured against the larger window.
    this.#deps.compactor.modelChanged()
    this.#deps.ai.learnModelLimits?.(model, { contextWindow: limit })
    const ref = `${model.provider}/${model.id}`
    this.#deps.emit(turn, "extension.notice", {
      source: "context",
      text: `The provider says ${ref} fits ${limit.toLocaleString("en-US")} tokens; using that from now on. Set contextWindow in the provider's settings to override.`,
      level: "info",
    })
  }

  #terminalFailure(turn: Turn, steps: number): TurnResult | undefined {
    const error = this.#deps.compactor.failure(turn.signal)
    if (!error) return undefined
    return {
      reason: "error",
      steps,
      error: error.message,
      failure: describeModelError(error, { provider: this.#deps.model().provider }),
    }
  }

  /** A hook that throws is skipped: it must not cost the user their turn. */
  #rider(): UserMessage | undefined {
    try {
      return this.#deps.rider()
    } catch {
      return undefined
    }
  }

  #injectSteering(turn: Turn) {
    const notices = this.#deps.inbox.take()
    if (notices.length) turn.unanswered = true
    // The steers reach the model now: later waits in this turn wait again.
    if (this.#state.steerAbort?.signal.aborted) this.#state.steerAbort = new AbortController()
    // Not a notice: it never makes the turn count as unanswered, so it is never resent alone.
    const rider = this.#rider()
    for (const message of [
      ...(rider ? [rider] : []),
      ...this.#state.steering.splice(0),
      ...(notices.length ? [joinMessages(notices)] : []),
    ]) {
      this.#deps.history.push(message)
      this.#deps.emit(turn, "turn.steer", { message, state: "injected" })
    }
  }

  /** Rebuilt for a sub-agent's user messages, a few times at most: a stream of them cannot starve the model. */
  async #callModel(turn: Turn): Promise<ModelReply> {
    if (turn.signal.aborted || this.#deps.budgetExceeded()) return { kind: "aborted" }
    const unreadable = await this.#deps.compactor.fillSummaries(turn, turn.signal)
    if (turn.signal.aborted || this.#deps.budgetExceeded()) return { kind: "aborted" }
    const failure = this.#deps.compactor.failure(turn.signal)
    if (failure) return { kind: "error", error: failure.message, model: failure }
    if (unreadable) return { kind: "error", error: unreadable }
    let ctx = await this.#deps.buildContext(turn.signal)
    for (let rebuilds = 0; ; rebuilds++) {
      if (this.#deps.budgetExceeded() || (await this.#deps.execution.wait(turn.signal)))
        return { kind: "aborted" }
      if (
        this.#deps.depth === 0 ||
        rebuilds >= 3 ||
        !(this.#state.steering.length || this.#deps.inbox.waiting)
      )
        break
      this.#injectSteering(turn)
      ctx = await this.#deps.buildContext(turn.signal)
    }
    this.#deps.checkRestoredTools()
    if (turn.signal.aborted || this.#deps.budgetExceeded()) return { kind: "aborted" }
    const admissionFailure = this.#deps.compactor.failure(turn.signal)
    if (admissionFailure) return { kind: "error", error: admissionFailure.message, model: admissionFailure }
    if (ctx.blocked) return { kind: "error", error: `context.build blocked the request: ${ctx.reason}` }

    const sent = this.#deps.model()
    const requestModelRef = modelRef(sent)
    this.#deps.emit(turn, "message.start", {
      model: requestModelRef,
      contextWindow: this.#deps.model().contextWindow,
    })
    const call = await modelCall({
      ai: this.#deps.ai,
      model: this.#deps.model(),
      modelRef: requestModelRef,
      systemPrompt: ctx.value.systemPrompt,
      messages: ctx.value.messages,
      tools: () => this.#deps.offeredTools(),
      maxTokens: this.#deps.maxTokens,
      thinking: this.#deps.thinking.for(this.#deps.model()),
      fastMode: this.#deps.fastMode(),
      cacheKey: this.#deps.sessionId,
      recordAttempt: this.#deps.recordAttempt,
      signal: turn.signal,
      emit: <K extends keyof EventMap>(type: K, data: EventMap[K]) => this.#deps.emit(turn, type, data),
    })
    const { message, aborted, error, modelError } = call
    const speed = reportedSpeed(this.#deps.model(), message.usage)
    this.#deps.recordSpeed(speed, message.usage?.pricingUnknown)
    if (!aborted && !error)
      message.content = message.content.map((b) => (b.type === "toolCall" ? this.#fixToolName(b) : b))
    if (message.content.length) this.#deps.history.push(message)
    // An interrupted reply may end with no usage counted: the context is still what it was.
    if (message.usage && contextTokens(message.usage) > 0)
      this.#deps.compactor.noteContext(contextTokens(message.usage))
    this.#deps.emit(turn, "message.end", { message })
    if (message.usage) this.#deps.recordTreeUsage(message.usage)

    if (aborted || turn.signal.aborted) return { kind: "aborted" }
    if (error) return { kind: "error", error, sent, ...(modelError ? { model: modelError } : {}) }
    return { kind: "ok", message }
  }

  /** Renames a call to a tool the model misspelled, so history, events and results agree. */
  #fixToolName(call: ToolCallBlock): ToolCallBlock {
    if (this.#deps.tools.get(call.name)) return call
    const name = resolveToolName(
      call.name,
      this.#deps.tools.active().map((t) => t.name),
    )
    return name ? { ...call, name } : call
  }
}
