import { readFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { Settings } from "@amira/api"
import { DEFAULT_PERSONALITY, PERSONALITIES, type PersonalityPreset } from "@amira/core"

export class SystemPromptError extends Error {}

export interface ResolvedSystemPrompt {
  /** Replaces the built-in identity text; undefined keeps it. */
  identity?: string
  /** Text of the "personality" section; "" for none. */
  personality: string
  /** Text of the "append" section; "" for none. */
  append: string
}

export function resolveSystemPrompt(
  settings: Pick<Settings, "personality" | "systemPrompt">,
  where: { cwd: string; home: string },
): ResolvedSystemPrompt {
  const { file, append } = settings.systemPrompt ?? {}
  const fallback = file === undefined ? PERSONALITIES[DEFAULT_PERSONALITY] : ""
  const personality =
    settings.personality === undefined ? fallback : resolvePersonality(settings.personality, where)
  const prompt: ResolvedSystemPrompt = { personality, append: append?.trim() ?? "" }
  if (file !== undefined) {
    if (!file.trim())
      throw new SystemPromptError("systemPrompt.file is empty: name a text file, or remove it")
    // Settings files and --system-prompt-file give an absolute path (loadSettings, parseCliArgs).
    // A bare relative one is taken from the Amira home, as in the user settings file.
    const expanded = /^~[/\\]/.test(file) ? path.join(os.homedir(), file.slice(2)) : file
    const resolved = path.resolve(where.home, expanded)
    try {
      prompt.identity = readFileSync(resolved, "utf8").trim()
    } catch (err) {
      throw new SystemPromptError(`Cannot read system prompt file: ${resolved} (${cause(err)})`)
    }
    if (!prompt.identity) throw new SystemPromptError(`System prompt file is empty: ${resolved}`)
  }
  return prompt
}

function resolvePersonality(name: string, { cwd, home }: { cwd: string; home: string }): string {
  if (!/^[A-Za-z0-9][\w-]*$/.test(name)) {
    throw new SystemPromptError(
      `Invalid personality "${name}": start with a letter or digit and use only A-Z, a-z, 0-9, _ or -`,
    )
  }
  if (name === "off") return ""
  const dirs = [path.join(cwd, ".amira", "personalities"), path.join(home, "personalities")]
  for (const dir of dirs) {
    const file = path.join(dir, `${name}.md`)
    try {
      return readFileSync(file, "utf8").trim()
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new SystemPromptError(`Cannot read personality file: ${file} (${cause(err)})`)
      }
    }
  }
  if (Object.hasOwn(PERSONALITIES, name)) return PERSONALITIES[name as PersonalityPreset]
  const choices = [...Object.keys(PERSONALITIES), "off"].join(", ")
  throw new SystemPromptError(
    `Unknown personality "${name}". Choose ${choices}, or add ${name}.md in ${dirs.join(" or ")}.`,
  )
}

/** The system's short name for a failed read (ENOENT, EISDIR, EACCES), else its message. */
function cause(err: unknown): string {
  return (err as NodeJS.ErrnoException).code ?? (err instanceof Error ? err.message : String(err))
}
