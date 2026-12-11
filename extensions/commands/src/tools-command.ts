import type { CommandContext, CommandDefinition } from "@amira/api"
import { oneLine, sourceLabels, subcommandCandidates } from "./command-utils.ts"
import { table } from "./format.ts"

/** Words whose trailing dot does not end a sentence, and single initials. */
const ABBREVIATION = /(?:^|[\s(])(?:e\.g|i\.e|etc|vs|cf|approx|incl|a\.k\.a|[a-z])\.$/i

/**
 * What a tool does in one sentence: its description's first one, whole (a tool's description
 * is written for the model and can run to a paragraph).
 */
export function firstSentence(description: string): string {
  const text = oneLine(description, Number.POSITIVE_INFINITY)
  // A sentence ends at . ! or ? before the end or before a word that starts a new sentence
  // (not lowercase), and not after an abbreviation such as "e.g." or "etc.".
  const end = /[.!?](?=$|\s+[^\s\p{Ll}])/gu
  for (let m = end.exec(text); m; m = end.exec(text)) {
    const head = text.slice(0, m.index + 1)
    if (!ABBREVIATION.test(head)) return oneLine(head, 200)
  }
  return oneLine(text, 200)
}

export function toolsCommand(): CommandDefinition {
  const toolNames = (ctx: { session: CommandContext["session"] }, enabled: boolean) => () =>
    ctx.session
      .tools()
      .filter((t) => t.enabled !== enabled)
      .map((t) => ({ value: t.name, description: t.source }))

  return {
    name: "tools",
    description: "List tools; enable or disable one for this session",
    args: {
      hint: "[enable|disable <name>]",
      complete: (prefix, ctx) =>
        subcommandCandidates(prefix, {
          disable: { description: "hide a tool from the model", values: toolNames(ctx, false) },
          enable: { description: "give a disabled tool back", values: toolNames(ctx, true) },
        }),
    },
    run(args, ctx) {
      const [sub, name, ...rest] = args.split(/\s+/).filter(Boolean)
      if (sub) {
        if ((sub !== "enable" && sub !== "disable") || !name || rest.length) {
          throw new Error("usage: /tools [enable|disable <name>]")
        }
        const enable = sub === "enable"
        const existing = ctx.session.tools().find((t) => t.name === name)
        if (existing && existing.enabled === enable) {
          ctx.print(`${name} is already ${enable ? "enabled" : "disabled"}.`)
          return
        }
        ctx.session.setToolEnabled(name, enable)
        ctx.print(`${enable ? "Enabled" : "Disabled"} ${name} for this session.`)
        return
      }
      const tools = ctx.session.tools()
      if (!tools.length) {
        ctx.print("No tools registered.")
        return
      }
      const hasDesc = tools.some((t) => t.description?.trim())
      // The TUI card wraps descriptions under their column; plain frontends get one line each.
      const whole = ctx.frontend === "tui"
      const label = sourceLabels(tools.map((t) => t.source))
      const rows = tools.map((t) => {
        const from = label(t.source)
        return [
          t.enabled ? "on" : "off",
          t.name,
          t.exposure === "active" ? from : `${from}, ${t.exposure}`,
          ...(hasDesc
            ? [t.description ? (whole ? firstSentence(t.description) : oneLine(t.description, 56)) : ""]
            : []),
        ]
      })
      const off = tools.filter((t) => !t.enabled).length
      ctx.print(`Tools (${tools.length - off} on, ${off} off):\n${table(rows)}`)
    },
  }
}
