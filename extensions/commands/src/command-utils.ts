import { type CommandCandidate, clip } from "@amira/api"

/** `s` on one line, cut to `max` terminal cells. */
export const oneLine = (s: string, max = 60, more?: string) => clip(s.replace(/\s+/g, " ").trim(), max, more)

/**
 * Where a command or tool came from, short enough for a column: `builtin:tools` and other
 * ids stay as they are, while an extension loaded from a file path becomes `ext:<name>`, named
 * after its file, or after its folder when the file is a generic entry point (`index.ts`).
 */
export function shortSource(source: string): string {
  if (!/[\\/]/.test(source)) return source
  const parts = source.split(/[\\/]+/).filter(Boolean)
  const generic = /^(index|main|mod|extension)$/i
  const strip = (s: string) => s.replace(/\.[cm]?[jt]sx?$/i, "")
  let name = strip(parts.at(-1) ?? source)
  for (let i = parts.length - 2; i >= 0 && (generic.test(name) || name === "src"); i--) name = parts[i]!
  return `ext:${name}`
}

/** Candidates "<word> <rest>" for a two-level argument such as "/tools disable <name>". */
export function subcommandCandidates(
  prefix: string,
  subs: Record<string, { description: string; values?: () => CommandCandidate[] }>,
): CommandCandidate[] {
  const m = /^(\S+)\s+/.exec(prefix)
  if (m) {
    const sub = subs[m[1]!]
    return sub?.values ? sub.values().map((c) => ({ ...c, value: `${m[1]} ${c.value}` })) : []
  }
  return Object.entries(subs).map(([value, s]) => ({ value, description: s.description }))
}
