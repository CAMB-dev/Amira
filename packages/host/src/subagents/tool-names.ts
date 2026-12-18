import { matchesToolName } from "@amira/api"

/** The tool names a spawn lists: exact ones, and patterns where `*` stands for any characters. */
export class ToolNames {
  readonly #exact = new Set<string>()
  readonly #patterns: string[] = []

  constructor(names: Iterable<string> = []) {
    for (const name of names) this.add(name)
  }

  add(name: string): void {
    if (name.includes("*")) this.#patterns.push(name)
    else this.#exact.add(name)
  }

  has(name: string): boolean {
    return this.#exact.has(name) || (this.#patterns.length > 0 && matchesToolName(this.#patterns, name))
  }
}
