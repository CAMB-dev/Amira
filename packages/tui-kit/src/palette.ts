import type { Background, Rgb } from "./capabilities.ts"
import { blend, channels, type Hex } from "./colors.ts"

/** RGB source of truth. bg/fg are references for surfaces, never the base terminal colours. */
export const palettes = {
  dark: {
    bg: "#121212",
    fg: "#e4e4e4",
    accent: "#78dbe2",
    heading1: "#7aa2f7",
    heading: "#7aa2f7",
    path: "#7aa2f7",
    command: "#7aa2f7",
    fg2: "#bdbdbd",
    muted: "#949494",
    dim: "#525252",
    border: "#3c3c3c",
    borderFocused: "#6e6e6e",
    success: "#8fc46a",
    error: "#e5737a",
    warning: "#e2b356",
    thinking: "#949494",
    shimmer: "#bcdcf6",
    shimmerEnd: "#c6f1f4",
    userBg: "#202020",
    codeBg: "#1b1c20",
    diffAddedBg: "#0f3a12",
    diffRemovedBg: "#47141a",
    diffAddedWordBg: "#1f6e26",
    diffRemovedWordBg: "#7d2834",
    keyword: "#6fb3e8",
    string: "#8dd8bd",
    number: "#b5b4ee",
    findMatchBg: "#4a3d1a",
    findCurrentBg: "#e2b356",
    findCurrentFg: "#121212",
  },
  light: {
    bg: "#f6f5f2",
    fg: "#222222",
    accent: "#0f6b72",
    heading1: "#285f9e",
    heading: "#285f9e",
    path: "#285f9e",
    command: "#285f9e",
    fg2: "#444444",
    muted: "#5f5f5f",
    dim: "#8a867e",
    border: "#b3aea5",
    borderFocused: "#7a766f",
    success: "#2c6e1b",
    error: "#b22a36",
    warning: "#8a5b00",
    thinking: "#5f5f5f",
    shimmer: "#123f6a",
    shimmerEnd: "#0b4f55",
    userBg: "#e8e6e1",
    codeBg: "#edeae4",
    diffAddedBg: "#d6f0cf",
    diffRemovedBg: "#f6d5d8",
    diffAddedWordBg: "#a8dc9a",
    diffRemovedWordBg: "#eaaab3",
    keyword: "#1f6aa8",
    string: "#23765d",
    number: "#6356a6",
    findMatchBg: "#f3e3b5",
    findCurrentBg: "#e6c35c",
  },
} satisfies Record<Background, Record<string, Hex>>

/** Find marks keep each cell's own text colour unless findCurrentFg is set (dark forces ink). */
export type Palette = Record<Exclude<keyof typeof palettes.dark, "findCurrentFg">, Hex> & {
  findCurrentFg?: Hex
}
export type SurfaceName =
  | "userBg"
  | "codeBg"
  | "diffAddedBg"
  | "diffRemovedBg"
  | "diffAddedWordBg"
  | "diffRemovedWordBg"
const surfaceNames: SurfaceName[] = [
  "userBg",
  "codeBg",
  "diffAddedBg",
  "diffRemovedBg",
  "diffAddedWordBg",
  "diffRemovedWordBg",
]

export type ConsoleHost = "windows-terminal" | "conhost" | "other"
export function consoleHost(env: Record<string, string | undefined>): ConsoleHost {
  if (env.TERM_PROGRAM || env.TMUX || env.STY || env.WSL_DISTRO_NAME) return "other"
  if (env.WT_SESSION) return "windows-terminal"
  return env.TERM && env.TERM !== "dumb" ? "other" : "conhost"
}

/** Small extra separation for Windows console renderers, without changing foregrounds. */
export function boostSurface(surface: Hex, base: Hex, fg: Hex, platform: string, host: ConsoleHost): Hex {
  if (platform !== "win32" || host === "other") return surface
  const separation = Math.max(...channels(surface).map((v, i) => Math.abs(v - channels(base)[i]!)))
  return blend(surface, fg, separation < 24 ? 0.035 : 0.015)
}

export function surfacePalette(
  palette: Palette,
  detected: Rgb | undefined,
  platform: string,
  host: ConsoleHost,
): Record<SurfaceName, Hex> {
  const base: Hex = detected
    ? `#${[detected.r, detected.g, detected.b]
        .map((v) =>
          Math.round(v * 255)
            .toString(16)
            .padStart(2, "0"),
        )
        .join("")}`
    : palette.bg
  // A 32-channel gap covers near-black/near-white themes, but not mid-grey or coloured ones.
  const unusual = channels(base).some((v, i) => Math.abs(v - channels(palette.bg)[i]!) > 32)
  const out = {} as Record<SurfaceName, Hex>
  for (const name of surfaceNames) {
    let value = palette[name]
    if (unusual) {
      const word = name.includes("Word")
      const amount = name === "userBg" ? 0.1 : name === "codeBg" ? 0.06 : word ? 0.24 : 0.14
      value = blend(base, palette.fg, amount)
      if (name.startsWith("diff")) {
        value = blend(value, name.includes("Added") ? palette.success : palette.error, word ? 0.25 : 0.15)
      }
    }
    out[name] = boostSurface(value, base, palette.fg, platform, host)
  }
  return out
}
