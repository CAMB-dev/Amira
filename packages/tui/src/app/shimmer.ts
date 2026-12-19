import { resolveShimmer } from "@amira/host"
import {
  graphemes,
  type RenderContext,
  type StyleFn,
  type Theme,
  themeToken,
  visibleWidth,
} from "@amira/tui-kit"

type ResolvedShimmer = ReturnType<typeof resolveShimmer>
const effects = new WeakMap<Theme, ResolvedShimmer>()
const soft = resolveShimmer()

/** Target frame interval for animated shimmer text (~30 fps). */
export const SHIMMER_INTERVAL_MS = 33

/** Configuration belongs to a built theme, just like its precomputed colour tokens. */
export function configureShimmer(theme: Theme, effect: ResolvedShimmer): void {
  effects.set(theme, effect)
}

/** Preserve a theme's shimmer configuration when deriving a surface-adjusted copy (e.g. a dock). */
export function inheritShimmer(from: Theme, to: Theme): void {
  const effect = effects.get(from)
  if (effect) effects.set(to, effect)
}

function falloff(distance: number, half: number, edge: ResolvedShimmer["edge"]): number {
  if (distance >= half) return 0
  const x = distance / half
  return edge === "hard" ? 1 : edge === "linear" ? 1 - x : Math.cos((x * Math.PI) / 2) ** 2
}

export function hasAnimatedShimmer(ctx: RenderContext): boolean {
  return (
    (effects.get(ctx.theme) ?? soft).style !== "off" && ctx.color && !!themeToken(ctx.theme, "shimmer0Fade8")
  )
}

/**
 * The shimmer style of cell `cell` of `cells` at `phase` (0..1 of one period), or undefined
 * where the effect leaves the cell unlit.
 */
function cellStyle(
  effect: ResolvedShimmer,
  theme: Theme,
  fades: number,
  cell: number,
  cells: number,
  phase: number,
): StyleFn | undefined {
  const i = effect.direction === "rtl" ? cells - 1 - cell : cell
  const half = effect.width / 2
  let intensity = 0
  let stop = i / Math.max(1, cells - 1)
  if (effect.style === "sweep") {
    intensity = falloff(Math.abs(i - (phase * (cells + effect.width) - half)), half, effect.edge)
  } else if (effect.style === "bounce") {
    const p = phase < 0.5 ? phase * 2 : 2 - phase * 2
    intensity = falloff(Math.abs(i - (p * (cells - 1 + effect.width) - half)), half, effect.edge)
  } else if (effect.style === "pulse") {
    intensity = (0.5 - 0.5 * Math.cos(phase * 2 * Math.PI)) * (effect.edge === "hard" ? 1 : 0.9)
  } else if (effect.style === "wave") {
    intensity = 0.85
    stop = 0.5 - 0.5 * Math.cos(2 * Math.PI * (i / Math.max(4, effect.width * 2) - phase))
  } else if (effect.style === "reveal") {
    const lit = phase * (cells + 4)
    intensity =
      i < lit
        ? Math.min(1, (lit - i) / (effect.edge === "hard" ? 1 : 3)) *
          (lit > cells + 2 ? Math.max(0, (cells + 4 - lit) / 2) : 1)
        : 0
  }
  if (effect.edge === "hard" && effect.style !== "pulse") intensity = intensity > 0 ? 1 : 0
  const fade = Math.round(intensity * fades)
  return fade ? themeToken(theme, `shimmer${Math.round(stop * 15)}Fade${fade}`) : undefined
}

/** Sample the prototype's motion in terminal cells, using only prequantized theme styles. */
export function paintShimmer(label: string, ctx: RenderContext, animationMs: number): string {
  const effect = effects.get(ctx.theme) ?? soft
  if (effect.style === "off" || !ctx.color || !themeToken(ctx.theme, "shimmer0Fade8"))
    return ctx.theme.muted(label)
  const fades = themeToken(ctx.theme, "shimmer0Fade32") ? 32 : 8
  const cells = visibleWidth(label)
  const phase = (animationMs % effect.period) / effect.period
  let cell = 0
  return graphemes(label)
    .map((char) => {
      const style = cellStyle(effect, ctx.theme, fades, cell, cells, phase)
      cell += visibleWidth(char)
      return (style ?? ctx.theme.muted)(char)
    })
    .join("")
}

/**
 * One pass of the theme's shimmer over a row `cells` wide, `progress` (0..1) of the way
 * through: the style of each lit cell by its column, undefined for the others. Undefined
 * altogether where the shimmer is off or the terminal has no colour.
 */
export function shimmerPass(
  ctx: RenderContext,
  cells: number,
  progress: number,
): ((x: number) => StyleFn | undefined) | undefined {
  if (!hasAnimatedShimmer(ctx)) return undefined
  const effect = effects.get(ctx.theme) ?? soft
  const fades = themeToken(ctx.theme, "shimmer0Fade32") ? 32 : 8
  const phase = Math.min(1, Math.max(0, progress))
  return (x) => (x < 0 || x >= cells ? undefined : cellStyle(effect, ctx.theme, fades, x, cells, phase))
}
