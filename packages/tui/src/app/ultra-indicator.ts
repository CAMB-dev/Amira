// Ultra sub-agents mode at the composer: an item in its bottom border for as long as the mode
// is on, and one shimmer pass along that border when it turns on during the session.
import type { AnyEvent, EventEnvelope, UltraSubagentsState } from "@amira/api"
import type { EventBus } from "@amira/core"
import type { RenderContext, StyleFn, Terminal } from "@amira/tui-kit"
import type { StatusEntry } from "../status-bar.ts"
import { SHIMMER_INTERVAL_MS, shimmerPass } from "./shimmer.ts"
import { createShimmerClock } from "./shimmer-clock.ts"

/** How long the shimmer takes to pass along the border once, when the mode turns on. */
export const ULTRA_SWEEP_MS = 1000

/** The status item's id. */
export const ULTRA_STATUS_ID = "ultra-subagents"

/** Above extensions' items (0 unless they say otherwise), level with the model label. */
const PRIORITY = 40

/**
 * The border item for the mode: `ultra sub-agents 12/50` (started since it was turned on,
 * against subagents.ultra.maxAgents; no cap: the count alone), shortened to `ultra
 * sub-agents`, then `ultra`, where the border is narrow. Undefined while the mode is off.
 */
export function ultraStatusItem(
  state: Pick<UltraSubagentsState, "on" | "maxAgents"> & { started?: number },
): StatusEntry | undefined {
  if (!state.on) return undefined
  const label = "ultra sub-agents"
  const count =
    state.started === undefined
      ? undefined
      : state.maxAgents
        ? `${state.started}/${state.maxAgents}`
        : `${state.started}`
  return {
    id: ULTRA_STATUS_ID,
    align: "right",
    tone: "accent",
    priority: PRIORITY,
    text: count ? `${label} ${count}` : label,
    shorter: count ? [label, "ultra"] : ["ultra"],
  }
}

export interface UltraIndicatorDeps {
  /** The controller's state now (Session.ultra); without it the item follows the events and has no count. */
  state?: (() => UltraSubagentsState) | undefined
  /** The session's bus, where subagents.ultra.changed and ui.focus arrive. */
  bus: Pick<EventBus, "subscribe">
  /**
   * Events from before the UI subscribed: without `state`, the last subagents.ultra.changed
   * among them says whether the mode is on. Either way the mode is there from the start, so
   * it is not announced.
   */
  startupEvents?: readonly AnyEvent[] | undefined
  terminal: Pick<Terminal, "suspend">
  /** A full-screen view covers the composer: the shimmer waits. */
  covered: () => boolean
  requestRender: () => void
  /** The shimmer clock's timer; injectable for tests. */
  schedule?: Parameters<typeof createShimmerClock>[0]["schedule"]
  cancel?: Parameters<typeof createShimmerClock>[0]["cancel"]
}

export interface UltraIndicator {
  item(): StatusEntry | undefined
  /** The shimmer's style by border column while it passes, else undefined. */
  highlight(width: number, ctx: RenderContext): ((x: number) => StyleFn | undefined) | undefined
  dispose(): void
}

/**
 * Follows the mode on the bus: turned on while the UI runs, the shimmer passes along the
 * border once (ULTRA_SWEEP_MS, the theme's shimmer and its `tui.shimmer` setting; none when
 * that is off); turned off, the pass and the item end at once.
 */
export function createUltraIndicator(deps: UltraIndicatorDeps): UltraIndicator {
  const startup = deps.startupEvents?.findLast(
    (e): e is EventEnvelope<"subagents.ultra.changed"> => e.type === "subagents.ultra.changed",
  )
  let on = deps.state?.().on ?? startup?.data.on ?? false
  let maxAgents = deps.state?.().maxAgents ?? startup?.data.maxAgents ?? 0
  let sweepFrom: number | undefined
  /** The pass and a couple of frames after it, so the last frame drawn is the plain border. */
  const sweeping = () => {
    if (sweepFrom !== undefined && Date.now() >= sweepFrom + ULTRA_SWEEP_MS + 2 * SHIMMER_INTERVAL_MS)
      sweepFrom = undefined
    return sweepFrom !== undefined
  }
  const clock = createShimmerClock({
    terminal: deps.terminal,
    active: sweeping,
    covered: deps.covered,
    requestRender: deps.requestRender,
    ...(deps.schedule ? { schedule: deps.schedule } : {}),
    ...(deps.cancel ? { cancel: deps.cancel } : {}),
  })
  const off = deps.bus.subscribe(
    (e) => {
      if (e.type === "ui.focus") return clock.focus(e.data.focused)
      if (e.type !== "subagents.ultra.changed") return
      if (e.data.on && !on) sweepFrom = Date.now()
      if (!e.data.on) sweepFrom = undefined
      on = e.data.on
      maxAgents = e.data.maxAgents
      clock.sync()
      deps.requestRender()
    },
    { types: ["subagents.ultra.changed", "ui.focus"] },
  )
  return {
    item() {
      return ultraStatusItem(deps.state?.() ?? { on, maxAgents })
    },
    highlight(width, ctx) {
      clock.visibility(true, ctx)
      if (!sweeping()) return undefined
      const progress = (Date.now() - sweepFrom!) / ULTRA_SWEEP_MS
      return progress < 1 ? shimmerPass(ctx, width, progress) : undefined
    },
    dispose() {
      off()
      sweepFrom = undefined
      clock.dispose()
    },
  }
}
