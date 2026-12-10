import type { IDisposable, ITheme, Terminal } from "@xterm/headless"

/** Whether the emulated terminal has a light or a dark default background. */
export type TerminalAppearance = "light" | "dark"

/** Default colours of the emulated terminal; ANSI palette entries stay xterm's. */
export const TERMINAL_THEMES: Record<TerminalAppearance, ITheme> = {
  dark: { foreground: "#ffffff", background: "#000000" },
  light: { foreground: "#000000", background: "#ffffff" },
}

/** `--terminal` wins; otherwise the legacy `light` theme gets a light terminal, everything else dark. */
export function terminalAppearance(
  terminal: string | undefined,
  theme: string | undefined,
): TerminalAppearance {
  if (terminal === undefined) return theme === "light" ? "light" : "dark"
  if (terminal === "light" || terminal === "dark") return terminal
  throw new Error(`terminal must be light or dark, not ${terminal}`)
}

function xParseColor(hex: string): string {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex)
  if (!match) throw new Error(`Expected a #rrggbb colour: ${hex}`)
  return `rgb:${match
    .slice(1)
    .map((channel) => channel.repeat(2).toLowerCase())
    .join("/")}`
}

/**
 * Headless xterm ignores OSC 10/11 queries, so a TUI asking for the background would fall back to
 * guessing. Answer them from the terminal's theme, through onData like any other terminal reply.
 */
export function answerColorQueries(terminal: Terminal): IDisposable {
  const handlers = ([10, 11] as const).map((ident) =>
    terminal.parser.registerOscHandler(ident, (data) => {
      if (data !== "?") return false
      const theme = terminal.options.theme ?? {}
      const color = ident === 10 ? (theme.foreground ?? "#ffffff") : (theme.background ?? "#000000")
      terminal.input(`\x1b]${ident};${xParseColor(color)}\x1b\\`, false)
      return true
    }),
  )
  return {
    dispose: () => {
      for (const handler of handlers) handler.dispose()
    },
  }
}
