import type { ExtensionStatusMetadata } from "./extension-status.ts"

/**
 * Managing extension packages from a slash command (`/ext`), supplied by the host as
 * SessionControl.extensionAdmin. The same operations and rules as `amira ext`: a project
 * install does not trust the project, disabling writes the user settings, and nothing here
 * loads or reloads code (that is /reload, while the session is idle).
 */
export type ExtensionScope = "user" | "project"

/** A package one of the two scopes' lock files records. */
export interface ManagedExtension extends ExtensionStatusMetadata {
  name: string
  version: string
  scope: ExtensionScope
  /** Not in `packages.disabled` of the user settings. */
  enabled: boolean
  /** User packages always; a project package once the project is trusted. */
  trusted: boolean
  /** Where it was installed from, for people. */
  source: string
  description: string
  /** Why the package cannot be used, when it cannot. */
  error?: string
  /** Non-blocking manifest diagnostics. */
  warnings?: string[]
  /** A user package hidden by a project package of the same name. */
  shadowed?: boolean
  /** A loaded extension in this package declares configurable settings. */
  settings?: boolean
  /** Semver range of the extension API its manifest asks for (`engines.amira`). */
  engine?: string
  /** What kind of source it was installed from. */
  sourceType?: "path" | "git" | "npm"
  /** What was installed, for people: a short git commit or an npm version. */
  pinned?: string
  /** When it was installed, as an ISO time. */
  installedAt?: string
}

/**
 * What an installed package brings, for a details display: what its extensions registered in
 * this session and the first paragraph of its README.md.
 */
export interface ExtensionContents {
  /** Whether this copy is loaded now; one that is not (disabled, shadowed, untrusted, failed) registered nothing. */
  loaded: boolean
  /** Slash commands, without the slash. */
  commands: string[]
  tools: string[]
  /** A loaded extension in this package declares configurable settings. */
  settings: boolean
  /** The README's first paragraph as plain text, when the package has one. */
  readme?: string
}

/** A loaded declaration's command address and stable host-owned storage identity. */
export interface ExtensionSettingsTarget {
  name: string
  identity: string
  source: string
  /** A standalone file, not a package managed by install/update/remove. */
  standalone: boolean
}

/** An entry of the extensions index. */
export interface AvailableExtension extends ExtensionStatusMetadata {
  name: string
  version: string
  description: string
  /**
   * Semver range of the extension API the index says it needs (its `engines.amira`). The
   * package's own manifest still decides at install.
   */
  engine?: string
  tags?: string[]
  homepage?: string
  /** Where it is installed from, for people. */
  source?: string
}

/** What one package is doing, for a progress display; `phase` is the core's install phase. */
export interface ExtensionProgress {
  name: string
  phase: string
  detail?: string
  /** 0 to 100, when the phase reports it. */
  percent?: number
}

export interface ExtensionOperationOptions {
  /** Stops the operation; an install then leaves the old package, or none. */
  signal: AbortSignal
  onProgress(progress: ExtensionProgress): void
  /** Advisory lifecycle metadata, before downloading when the index declares it. */
  onStatus?(name: string, status: ExtensionStatusMetadata): void
  /** Warnings, e.g. that a cached index was used. */
  log(message: string): void
}

/** One package's update: what it is at now, or why it could not move (the installed one is kept). */
export interface ExtensionUpdate extends ExtensionStatusMetadata {
  name: string
  version: string
  changed: boolean
  error?: string
  warnings?: string[]
}

export interface ExtensionAdmin {
  /** Every installed package of both scopes, user scope first. */
  list(): ManagedExtension[]
  /** Loaded settings declarations, including standalone files, when this host supports them. */
  settings?(): ExtensionSettingsTarget[]
  /** Searches the index; an empty query lists it. Throws when it cannot be loaded. */
  search(
    query: string,
    signal: AbortSignal,
  ): Promise<{ extensions: AvailableExtension[]; warnings: string[] }>
  /** Installs a name from the index (or a source, as the CLI takes); reinstalling refreshes. */
  install(
    name: string,
    scope: ExtensionScope,
    opts: ExtensionOperationOptions,
  ): Promise<{ name: string; version: string; warnings: string[] } & ExtensionStatusMetadata>
  /** Updates the named packages of a scope, or all of them with no names; `each` hears of each. */
  update(
    names: string[],
    scope: ExtensionScope,
    opts: ExtensionOperationOptions,
    each: (result: ExtensionUpdate) => void,
  ): Promise<void>
  /** Deletes the package's files and lock entry; throws when it is not in that scope. */
  remove(name: string, scope: ExtensionScope): void
  /** Writes user settings; a name is disabled in both scopes, as in the CLI. Whether it changed. */
  setEnabled(name: string, enabled: boolean): boolean
  /** What an installed package of a scope registered, and its README summary, where the host knows. */
  contents?(name: string, scope: ExtensionScope): ExtensionContents
}
