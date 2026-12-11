import { type CommandCandidate, clip } from "@amira/api"

/** `s` on one line, cut to `max` terminal cells. */
export const oneLine = (s: string, max = 60, more?: string) => clip(s.replace(/\s+/g, " ").trim(), max, more)

/**
 * Where a command or tool came from, short enough for a column: `builtin:tools` and other
 * ids stay as they are, while an extension loaded from a file path becomes `ext:<name>`, named
 * after its file, or after its folder when the file is a generic entry point (`index.ts`).
 * `parents` folders above that name are kept in front of it (`ext:a/foo`).
 */
export function shortSource(source: string, parents = 0): string {
  if (!/[\\/]/.test(source)) return source
  const parts = source.split(/[\\/]+/).filter(Boolean)
  const generic = /^(index|main|mod|extension)$/i
  const strip = (s: string) => s.replace(/\.[cm]?[jt]sx?$/i, "")
  let at = parts.length - 1
  let name = strip(parts[at] ?? source)
  while (at > 0 && (generic.test(name) || name === "src")) name = parts[--at]!
  const lead = parts.slice(Math.max(0, at - parents), at).filter((p) => !/^[a-z]:$/i.test(p))
  return `ext:${[...lead, name].join("/")}`
}

/**
 * Short source names for a set of sources that tell them apart: when two extensions share a
 * file or folder name, each keeps as many parent folders as it takes (`ext:a/foo`, `ext:b/foo`),
 * or its whole path when even that cannot tell them apart.
 */
export function sourceLabels(sources: Iterable<string>): (source: string) => string {
  const unique = [...new Set(sources)]
  const labels = new Map<string, string>()
  const depth = Math.max(0, ...unique.map((s) => s.split(/[\\/]+/).length))
  for (const source of unique) {
    const short = shortSource(source)
    const clashes = unique.filter((o) => o !== source && shortSource(o) === short)
    let label = short
    for (let parents = 1; clashes.length && parents <= depth; parents++) {
      label = shortSource(source, parents)
      if (!clashes.some((o) => shortSource(o, parents) === label)) break
      label = source
    }
    labels.set(source, label)
  }
  return (source) => labels.get(source) ?? shortSource(source)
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
