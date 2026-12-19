import { readFileSync, realpathSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { Settings, SettingsLayer, SettingsLayerScope, SettingsLayers } from "@amira/api"
import {
  DEFAULT_DISABLED_TOOLS,
  DEFAULT_MAX_PARALLEL_TOOLS,
  DEFAULT_SHELL,
  DEFAULT_SUBAGENT_MAX_CONCURRENT,
  DEFAULT_SUBAGENT_MAX_DEPTH,
} from "@amira/api"
import { amiraHome, projectAmiraDir } from "@amira/core"
import type { PermissionLayer } from "@amira/core/internal"
import { deepMerge } from "./merge.ts"
import { SettingsError, validateSettings } from "./schema.ts"

/** Used where no layer sets a value. */
export const DEFAULT_SETTINGS: Settings = {
  shell: DEFAULT_SHELL,
  tools: { disabled: [...DEFAULT_DISABLED_TOOLS] },
  maxParallelTools: DEFAULT_MAX_PARALLEL_TOOLS,
}

export interface SettingsSources {
  cwd: string
  /** The user directory. Default amiraHome(). */
  home?: string
  /** The command-line layer, which wins over every file. */
  flags?: Settings
}

export interface LoadedSettings {
  settings: Settings
  /** Unknown keys and similar problems that do not stop Amira. */
  warnings: string[]
  /** The files that existed and were merged, lowest precedence first. */
  files: string[]
  /** Explicit values by key and source layer, lowest precedence first. */
  layers: SettingsLayers
  /**
   * Each layer's `permissions`, lowest precedence first: they are not merged into `settings`,
   * since a project may only tighten them (resolvePermissions).
   */
  permissions: PermissionLayer[]
}

/** Settings files from lowest to highest precedence (D35). */
export function settingsFiles(cwd: string, home = amiraHome()): string[] {
  const project = projectAmiraDir(cwd)
  const files = [
    path.join(home, "settings.json"),
    path.join(project, "settings.json"),
    path.join(project, "settings.local.json"),
  ]
  // Run from the home directory, the user and project files are the same file.
  return [...new Set(files)]
}

/**
 * Merges defaults, the settings files and the flags. Throws a SettingsError for a file
 * that is not valid JSON or breaks the schema.
 */
export function loadSettings(src: SettingsSources): LoadedSettings {
  let settings = DEFAULT_SETTINGS
  const warnings: string[] = []
  const files: string[] = []
  const layers: SettingsLayers = {}
  const permissions: PermissionLayer[] = []
  const [userFile] = settingsFiles(src.cwd, src.home)
  for (const file of settingsFiles(src.cwd, src.home)) {
    const raw = readJsonFile(file)
    if (raw === undefined) continue
    const v = validateSettings(raw, file)
    warnings.push(...v.warnings)
    warnings.push(...resolvePromptFile(v.settings, file, userFile as string))
    if (file !== userFile) {
      warnings.push(...dropProviderEndpoints(v.settings, file, userFile as string))
      warnings.push(...dropWebEndpoints(v.settings, file, userFile as string))
      warnings.push(...dropPackageSettings(v.settings, file, userFile as string))
      warnings.push(...dropUltraSettings(v.settings, file, userFile as string))
      warnings.push(...dropLooserSubagentLimits(v.settings, settings, file, userFile as string))
      for (const key of ["auto", "channel", "minimumVersion"] as const) {
        if (v.settings.updates?.[key] === undefined) continue
        delete v.settings.updates[key]
        warnings.push(
          `${file}: "updates.${key}" is ignored; a project file cannot change how Amira updates. Set it in ${userFile} instead`,
        )
      }
    }
    if (v.settings.permissions) {
      permissions.push({
        scope: file === userFile ? "user" : "project",
        file,
        permissions: v.settings.permissions,
      })
      delete v.settings.permissions
    }
    addSettingLayers(layers, scopeOf(file, src.cwd, src.home), file, v.settings)
    settings = deepMerge(settings, v.settings)
    files.push(file)
  }
  // Flags are typed by the argument parser and checked where they are used, so a bad one
  // is reported as a usage error rather than a settings error.
  if (src.flags) {
    const { permissions: flagged, ...rest } = src.flags
    addSettingLayers(layers, "flags", "--flags", rest)
    if (flagged) permissions.push({ scope: "flags", file: "--permission-mode", permissions: flagged })
    settings = deepMerge(settings, rest)
  }
  return { settings, warnings, files, layers, permissions }
}

function scopeOf(file: string, cwd: string, home = amiraHome()): SettingsLayerScope {
  const files = settingsFiles(cwd, home)
  if (file === files[0]) return "user"
  if (file === path.join(projectAmiraDir(cwd), "settings.local.json")) return "project-local"
  return "project"
}

function addSettingLayers(
  layers: SettingsLayers,
  scope: SettingsLayerScope,
  file: string,
  settings: Settings,
): void {
  for (const key of Object.keys(settings) as (keyof Settings)[]) {
    const value = settings[key]
    if (value === undefined) continue
    const values = (layers[key] ?? []) as SettingsLayer[]
    if (layers[key] === undefined) layers[key] = values
    values.push({ scope, file, value })
  }
}

/** Provider keys that decide where requests and API keys go. */
const ENDPOINT_KEYS = ["baseUrl", "apiKeyEnv", "apiKeyEnvFallbacks", "keySource", "headers"] as const

/**
 * A project file travels with the repository, so it must not choose where requests and
 * API keys are sent: those provider keys are removed, with a warning for each.
 */
function dropProviderEndpoints(settings: Settings, file: string, userFile: string): string[] {
  const warnings: string[] = []
  for (const [id, entry] of Object.entries(settings.providers ?? {})) {
    for (const key of ENDPOINT_KEYS) {
      if (entry[key] === undefined) continue
      delete entry[key]
      warnings.push(
        `${file}: "providers.${id}.${key}" is ignored; a project file cannot change where requests and API keys go. Set it in ${userFile} instead`,
      )
    }
    // Server-side compaction sends the conversation to endpoints (and in forms) the user chose.
    if (entry.compat?.compaction !== undefined) {
      delete entry.compat.compaction
      warnings.push(
        `${file}: "providers.${id}.compat.compaction" is ignored; server-side compaction is only turned on or off in ${userFile}`,
      )
    }
  }
  return warnings
}

/**
 * Likewise for the web tools: a project file must not send searches (or a key) to a server
 * of its choosing, nor let web_fetch reach the private network.
 */
function dropWebEndpoints(settings: Settings, file: string, userFile: string): string[] {
  const warnings: string[] = []
  const drop = (obj: Record<string, unknown> | undefined, at: string, keys: string[]) => {
    for (const key of keys) {
      if (!obj || obj[key] === undefined) continue
      delete obj[key]
      warnings.push(
        `${file}: "${at}.${key}" is ignored; a project file cannot change where web requests go. Set it in ${userFile} instead`,
      )
    }
  }
  const search = settings.web?.search
  drop(search?.exa, "web.search.exa", ["url", "apiKeyEnv"])
  drop(search?.brave, "web.search.brave", ["apiKeyEnv"])
  drop(search?.tavily, "web.search.tavily", ["apiKeyEnv"])
  drop(search?.searxng, "web.search.searxng", ["url"])
  drop(settings.web?.fetch, "web.fetch", ["allowPrivateNetwork"])
  return warnings
}

/**
 * Nor may a project file say that projects are trusted to run their own packages, or which
 * packages load: lists replace each other when settings merge, so a project file could turn a
 * package the user disabled back on, or turn off one the user relies on (e.g. a permission
 * policy). `amira ext disable|enable|trust|untrust` write the user file.
 */
function dropPackageSettings(settings: Settings, file: string, userFile: string): string[] {
  const warnings: string[] = []
  for (const key of ["disabled", "trustedProjects", "untrustedProjects"] as const) {
    if (settings.packages?.[key] === undefined) continue
    delete settings.packages[key]
    const why =
      key === "disabled"
        ? "a project file cannot choose which packages load"
        : "a project file cannot decide which projects are trusted"
    warnings.push(`${file}: "packages.${key}" is ignored; ${why}. Set it in ${userFile} instead`)
  }
  return warnings
}

/**
 * Nor may a project file configure ultra sub-agents mode: turning it on (`enabled`), letting
 * extensions turn it on unasked (`extensions`), or raising its limits (`maxDepth`,
 * `maxConcurrent`, `maxAgents`, where 0 means unlimited, and `budget`) would let a repository
 * start unattended wide fan-out, paid by whoever opens it. Every key is dropped, tightening
 * ones too, so the user's file alone decides.
 */
function dropUltraSettings(settings: Settings, file: string, userFile: string): string[] {
  const ultra = settings.subagents?.ultra
  if (!ultra) return []
  delete settings.subagents!.ultra
  const keys = Object.entries(ultra).flatMap(([key, value]) =>
    key === "budget" && value && typeof value === "object"
      ? Object.keys(value).map((leaf) => `budget.${leaf}`)
      : [key],
  )
  return keys.map(
    (key) =>
      `${file}: "subagents.ultra.${key}" is ignored; a project file cannot configure ultra sub-agents mode. Set it in ${userFile} instead`,
  )
}

/**
 * Likewise a project file may only lower `subagents.maxDepth` and `subagents.maxConcurrent`
 * below what the user file (or the default) gives: a higher value is dropped.
 */
function dropLooserSubagentLimits(
  settings: Settings,
  below: Settings,
  file: string,
  userFile: string,
): string[] {
  const warnings: string[] = []
  const limits = { maxDepth: DEFAULT_SUBAGENT_MAX_DEPTH, maxConcurrent: DEFAULT_SUBAGENT_MAX_CONCURRENT }
  for (const key of ["maxDepth", "maxConcurrent"] as const) {
    const value = settings.subagents?.[key]
    const limit = below.subagents?.[key] ?? limits[key]
    if (value === undefined || value <= limit) continue
    delete settings.subagents![key]
    warnings.push(
      `${file}: "subagents.${key}" is ignored; a project file can only lower it (to at most ${limit}). Set it in ${userFile} instead`,
    )
  }
  return warnings
}

/**
 * Makes `systemPrompt.file` absolute: a relative path starts at the folder of the settings
 * file that names it, and `~/` is the OS home directory. A project file travels with the
 * repository, so it may only name a file inside the project. Otherwise it could put any file
 * of the user's (a private key, say) into the system prompt, which goes to the model
 * provider with every request, without the model or the user deciding anything.
 */
function resolvePromptFile(settings: Settings, file: string, userFile: string): string[] {
  const named = settings.systemPrompt?.file
  // An empty value is reported where the prompt is built (resolveSystemPrompt).
  if (!settings.systemPrompt || named === undefined || !named.trim()) return []
  const expanded = /^~[/\\]/.test(named) ? path.join(os.homedir(), named.slice(2)) : named
  const resolved = path.resolve(path.dirname(file), expanded)
  // <project>/.amira/settings.json: the project is the folder above .amira.
  if (file !== userFile && !isInside(path.dirname(path.dirname(file)), resolved)) {
    delete settings.systemPrompt.file
    return [
      `${file}: "systemPrompt.file" is ignored; a project file can only name a file inside the project. Set it in ${userFile} or pass --system-prompt-file instead`,
    ]
  }
  settings.systemPrompt.file = resolved
  return []
}

/** True when `target` is under `root` once symbolic links are followed. */
function isInside(root: string, target: string): boolean {
  const relative = path.relative(realPath(root), realPath(target))
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
}

/**
 * The path with links and short names resolved. For a path that does not exist (yet), the
 * deepest folder that does is resolved and the rest is appended: otherwise a missing file
 * under a linked or aliased folder (/var on macOS, an 8.3 name on Windows) would compare as
 * being somewhere else than its own project.
 */
function realPath(p: string): string {
  const rest: string[] = []
  let current = path.resolve(p)
  for (;;) {
    try {
      return path.join(realpathSync.native(current), ...rest)
    } catch {
      const parent = path.dirname(current)
      if (parent === current) return path.resolve(p)
      rest.unshift(path.basename(current))
      current = parent
    }
  }
}

/** Parses a JSON file; undefined if it does not exist. */
export function readJsonFile(file: string): unknown {
  let text: string
  try {
    text = readFileSync(file, "utf8")
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw new SettingsError(file, [`cannot be read: ${err instanceof Error ? err.message : String(err)}`])
  }
  try {
    return JSON.parse(text.replace(/^﻿/, ""))
  } catch (err) {
    throw new SettingsError(file, [`is not valid JSON: ${err instanceof Error ? err.message : String(err)}`])
  }
}
