# Using and writing extensions

[简体中文](zh/extensions.md) · [日本語](ja/extensions.md) · [Documentation](../README.md)

Extensions add tools, commands and UI behavior. Installed packages can contain multiple extensions, skills and top-level CLI commands. They run code on your computer with your permissions.

## Find and manage packages

```sh
amira ext search
amira ext search workflow
amira ext list
amira ext help
```

Search uses the official index in [CAMB-dev/amira-extensions](https://github.com/CAMB-dev/amira-extensions). A cached copy is normally reused for an hour; `--refresh` fetches it again. `AMIRA_EXTENSIONS_INDEX` can point to another index URL or a local index file. The index lists packages and their sources; searching does not install them. That repository also holds the official extensions themselves, each with its README: workflow and swarm (see [Sub-agents](subagents.md#workflow-and-swarm-extensions)), lsp diagnostics, file checkpoints, hooks, todo, notify, share, browser, images and mermaid.

Use a name returned by search, a local directory, a git URL with an optional ref, or an npm package source:

```sh
amira ext install <name>
amira ext install ./my-extension
amira ext install https://github.com/owner/repo.git#main
amira ext install npm:package-name
amira ext update <name>
amira ext disable <name>
amira ext enable <name>
amira ext remove <name>
```

These commands accept multiple package names or sources. Update without names updates all packages in the selected scope. Install without sources restores missing packages from that scope's lock file. Disable keeps the package and its lock entry; remove deletes both. Use `--quiet` for results and warnings only or `--json` for result objects, one per line, with install, update and remove.

Install and update show a note for `experimental` packages and warnings for `wip` and `deprecated` packages. `--quiet` suppresses the experimental note but retains warnings; `--json` emits a separate `type: "status"` event with a structured `status` object (`kind`, optional `message` and `replacedBy`); result events keep their existing operation outcome in `status`. `amira ext list --json` returns an array with the same structured status object on affected packages.

Install copies a local directory into the package scope; it is not a live link. After editing the source directory, install it again. Git commits and npm versions are pinned exactly in `packages.lock`; update resolves the source again and writes new pins.

Restart Amira or run `/reload` while idle to load package installs, updates, removals and enable/disable changes. `/help` lists the commands registered by loaded extensions.

### Git repository cache

Git packages share bare repositories in `~/.amira/cache/git` (under `AMIRA_HOME` when set). Caches pinned by the user lock or any known project's lock are kept, even if the package files are missing or the project is untrusted. Known paths come from session headers and trusted/untrusted project settings; Amira also checks project locks beneath those paths. Unpinned caches are automatically removed after 30 unused days.

```sh
amira ext cache list
amira ext cache prune --dry-run
amira ext cache prune
amira ext cache prune --all --dry-run
amira ext cache prune --all
```

`prune` removes unpinned repositories without waiting 30 days; `ext gc` is an alias. `--dry-run` lists the repositories and interrupted clones that would be removed without deleting them. `--all` also removes pinned repositories; `cache clean` is an alias for `cache prune --all`. Repositories locked by another Amira operation are always kept. Removing a cache does not change installed packages or lock files, but restoring missing packages may need the network again.

Cache inspection never downloads missing objects. Git 2.45 and later support `GIT_NO_LAZY_FETCH`; older Git uses command-local settings to disable the origin promisor and block transports during inspection, without changing the cached repository's configuration. Fetches and package checkouts can still download the objects they need.

### Managing packages inside Amira

`/ext` does the same work without leaving a session. On its own, in the terminal UI, it opens the extension manager: three tabs, **Installed** (grouped by scope, with standalone files that declare settings), **Browse** (the index) and **Updates** (installed packages the index has newer versions of), a list on the left and the selected package's details on the right. Details show the index fields (version, source, tags, homepage) and whether the extension API range in the index's `engines` fits this Amira, before you install; the package's own manifest still decides at install. For an installed package they also show what it registered in this session (commands, tools, settings) and the first paragraph of its README. Tick several packages with space (ticks stay when you search again or change the scope shown, listed apart) and install, update, enable, disable or remove them in one go: they run one after another with a status each, a failure shows the host's error and the rest still run. Esc closes the manager; a running batch goes on and reports in the conversation. In print and RPC modes `/ext` alone keeps the plain list. See [Keybindings](keybindings.md#dialogs) for the keys.

```text
/ext
/ext config hello-extension
/ext search lsp
/ext install todo
/ext install todo --project
/ext update
/ext disable todo
/ext remove todo --project
```

`install`, `remove`, `disable` and `enable` take one name; `update` takes any number, or none for every package in the scope; `--project` selects the project scope for install, update and remove. The rules match the CLI: project installs still need the project to be trusted, and disable and enable apply to both scopes through user settings. Install and update show a progress panel while you keep typing. Esc or Ctrl+C cancels the running operation and keeps your draft; an install is all or nothing, and updates already finished are kept.

`/ext` never reloads extension code on its own. Package changes suggest `/reload`, or running it after the current turn; settings saves notify the extension immediately without reloading it. `/reload` refuses to run until an `/ext` operation ends. A package installed into an untrusted project is loaded once you trust the project at the next start or with `amira ext trust` and a restart. In print and RPC modes the subcommands work as quoted slash commands; the list needs the interactive UI.

## User scope, project scope and trust

The default scope installs to `~/.amira/packages`, with a lock file at `~/.amira/packages.lock`. `AMIRA_HOME` moves that user directory. Add `--project` to install, update or remove in the current project's `.amira/packages`; its lock file is `.amira/packages.lock`.

```sh
amira ext install ./my-extension --project
amira ext update --project
amira ext remove <name> --project
amira ext trust
amira ext untrust
```

A trusted project package replaces a user package with the same name. Without trust, the project package is skipped and the user package can still load. On the first interactive start in a project with packages, Amira asks **Load them? [y/N]** and remembers the answer in user settings. Print and RPC modes cannot ask and leave out project packages without prior trust.

The same trust lets the project's `allow` [permission rules](usage.md#permissions) apply; its `ask` and `deny` rules apply either way.

Run trust or untrust from the project directory, then restart Amira. These decisions, and the disabled-package list, are stored in user settings; project settings cannot grant their own trust or re-enable packages. Disabling a name affects both scopes.

Use `--no-packages` to skip every installed package for one run. Explicit files supplied with `--extension` still load. Only install packages whose code you intend to run.

## Package manifest

A package describes its contributions in `amira-package.json`, or in the `amira` object inside `package.json`. Extension, skill and theme paths stay inside the package. The manifest can declare:

| Field | Purpose |
| --- | --- |
| `name` | Lowercase npm-style package name |
| `version` | Semver version; defaults to `0.0.0` when omitted |
| `engines.amira` | Supported extension API version range |
| `extensions` | Extension module paths |
| `skills` | Skill directory paths |
| `themes` | Theme JSON file paths; defaults to `[]` (see [Themes](themes.md)) |
| `commands` | Top-level CLI command names mapped to modules |
| `status` | Optional: `experimental`, `wip` or `deprecated` |
| `statusMessage` | Optional status explanation |
| `replacedBy` | Optional replacement package name; used only with `deprecated`, ignored otherwise |

The engine range describes the extension API, not the CLI release version. The exported `API_VERSION` in [the public API](../packages/api/src/index.ts) gives the current value. Without an extension list, Amira looks for `index.ts`, then `src/index.ts`. A command-only or theme-only package can omit an extension entry.

### Extension status

Status metadata is optional. In `package.json`, put it inside the `amira` object as `amira.status`, `amira.statusMessage` and `amira.replacedBy`; in `amira-package.json`, use the same fields at the top level. `experimental` marks an experimental package, `wip` means work in progress, and `deprecated` marks a package that is no longer recommended. Use `statusMessage` for context and, for a deprecated package, `replacedBy` to name its replacement.

An unknown status is ignored with a manifest warning. Status metadata and its warnings never prevent installation or loading; `replacedBy` does not automatically install a replacement.

The same optional `status`, `statusMessage` and `replacedBy` fields can appear at the top level of each `index.json` entry (not nested under `amira`), so status is available during discovery before installation. The same status values and `replacedBy` restriction apply. Index status is reported before downloading; a valid manifest status takes precedence in installed metadata. When the manifest has no valid status, the index metadata is retained in the lock file for offline lists and settings.

Status badges appear in `amira ext list`, `/extensions` and extension settings pages. Status notices are not shown at session start or when using an extension's own commands or views.

## A complete small extension

Create a directory named `hello-extension` containing these two files. It adds a user command and a status counter; it sends no model request.

`amira-package.json`:

```json
{
  "name": "hello-extension",
  "version": "1.0.0",
  "engines": { "amira": "^0.1.7" },
  "extensions": ["index.ts"]
}
```

`index.ts`:

```ts
import { defineExtension } from "@amira/api"

export default defineExtension((api) => {
  const settings = api.settings.declare({
    fields: [
      { key: "message", type: "text", label: "Greeting", default: "Hello from an extension.", maxLength: 120 },
    ],
    preview: (draft) => ({ lines: [{ kind: "text", text: draft.message }] }),
  })
  settings.onChange(() => api.requestRender())
  let greetings = 0

  api.registerStatusItem({
    id: "hello-extension.count",
    align: "right",
    text: () => greetings > 0 ? `Hello: ${greetings}` : undefined,
  })

  api.registerCommand({
    name: "hello",
    description: "Print a greeting and update its status counter",
    run(_args, ctx) {
      greetings += 1
      ctx.print(settings.get().message)
      api.requestRender()
    },
  })
})
```

From the project where you want to use it:

```sh
amira ext install ./hello-extension
amira
```

Run `/hello`. Each call prints the greeting in the transcript and updates the status item. The counter belongs to this loaded extension: restarting or reloading resets it, and it is not stored in the session.

Optionally customize the greeting in settings:

```json
{
  "extensions": {
    "hello-extension": { "message": "Welcome to this project." }
  }
}
```

Open `/ext config hello-extension` to edit the greeting with a live preview. Saving updates the next `/hello` immediately; no restart is needed. You can also develop a standalone extension file with `amira --extension ./hello-extension/index.ts`. This loads the file directly without installing its manifest. The option is repeatable; relative paths are resolved from the directory where the command starts. Amira supplies the runtime import of `@amira/api`, including for standalone files; no separate runtime install of that package is needed.

## API guide

Default-export a function, usually wrapped in `defineExtension`. Amira calls it with `ExtensionAPI` when loading the extension. It may return a promise. Import the public extension API from `@amira/api`; see [packages/api/src](../packages/api/src) for complete types.

| API | What it adds or does |
| --- | --- |
| `registerTool`, `defineTool`, `textResult` | A model tool with a JSON schema and an async executor; return text or image content and optional renderer details |
| `registerCommand` | A slash command with arguments, completion and optional aliases; its command context prints output and controls the session |
| `registerSkill` | A skill the user invokes with a dollar-prefixed name |
| `registerInputHandler` | Handle matching ordinary input before it reaches the model |
| `registerStatusItem`, `requestRender` | Read live state into the status bar; request a redraw after state changes |
| `on`, `intercept` | Subscribe to typed events or intercept documented model/tool/context stages |
| `complete` | Make a host-accounted side model call without tools or hosted web search |
| `session` | Access the current top-level `SessionControl` outside commands, when the host has injected it |
| `ui` | Ask through select, confirm, input, form and review dialogs; the command context also exposes UI requests |
| `registerPanel` | Render live lines above the activity line |
| `registerView` | Register a fullscreen or docked view kind; commands open it through `openView` when the frontend supports it |
| `registerToolRenderer`, `decorateToolRenderer` | Present tool calls and results, or wrap an existing presenter. Set `previewImage: true` to show the first attached image below a successful result in the fullscreen TUI at summary and full detail. Keep a text fallback for other frontends. |
| `serverToolView` | Turn provider-hosted tool blocks, such as native web search, into the same tool-call view shape used by presenters |
| `registerMarkdownRenderer`, `registerImageProvider` | Render matching reply code blocks, math or standalone images and supply terminal image data |
| `provideService`, `useService` | Share named extension services; look them up when needed because a provider may be absent or unloaded |
| `settings.declare` | Declare ordered settings fields and an optional isolated preview; read typed values with `get()` and subscribe with `onChange()` |
| `settings`, `cwd`, `home`, `apiVersion` | Read merged settings, provenance layers for each top-level key, the working directory, the user directory and API version |
| `frontend` | How this process runs Amira: `"tui"`, `"print"` (`-p`), `"rpc"`, `"server"` (a workspace daemon or remote server) or `"embedded"` (another host); e.g. for integrations that belong to an interactive terminal only |
| `dataDir` | Required, read-only absolute path to this extension's persistent state directory, created on first access |
| `backgroundJobs` | Start and inspect only this extension's background jobs; built-in frontend code uses the host-only `hostBackgroundJobs()` capability |
| `runCommand`, `openPipe`, `onExit` | Run managed subprocesses, open a long-lived piped process, or register short exit work |
| `onUnload` | Register synchronous cleanup for unload, reload and exit |
| `notify`, `reportError` | Show a notice or report a background failure |
| `registerFileRestoration` | Take over rewind's file restoration (for example a checkpoints extension): the picker shows your label and the core restores nothing; one owner at a time, released on unload |

The `system.build` interceptor sees system prompt sections in this order when present: `identity`, `personality`, `environment`, `project`, `skills`, `deferred-tools`, `mcp`, `role`, `append`. See [System prompt and personality](settings.md#system-prompt-and-personality) for the sections users can customize.

### Input suggestions

- `api.ui.setInputSuggestion(text: string | undefined): void` sets a suggestion, sanitized to one line of plain text, trimmed and limited to 500 Unicode code points. The latest setter owns the suggestion; `undefined` only clears the calling extension's own suggestion.
- `api.ui.onInputSuggestionAccepted(handler: (text: string) => void): () => void` notifies the owning extension with the accepted text and returns an unsubscribe function. Unload or reload removes that extension's suggestion and callbacks.

Suggestions appear as gray text only in an empty, focused prompt. Tab inserts the suggestion without submitting, so it can still be edited; Tab completion is unchanged and takes priority when the completion popup is open. Typing, pasting, history navigation, submission, turn start, becoming busy, `/clear` and session switches clear the suggestion.

```ts
api.ui.onInputSuggestionAccepted((text) => {
  api.notify(`Accepted: ${text}`)
})
api.ui.setInputSuggestion("Summarize the changes.")
```

This host API is local TUI only; it is not exposed in RPC, remote or print modes. It does not generate suggestions or make model requests.

For asynchronous prediction, use `api.ui.acquireInputSuggestionSlot(): InputSuggestionSlot | undefined` instead of the plain setter. It succeeds only for the current top-level session's local TUI with an empty, idle prompt and no pending paste, history, completion, outgoing messages or dialogs/forms/approvals/popups. The slot exposes `signal`, `set(text): boolean` and `release()`, never draft text. Any edit (including type-then-delete), pending work, turn start, `/clear`, session switch, frontend detach or extension unload/reload aborts it; late `set` returns false and shows nothing. A new acquisition aborts the same extension's previous slot. Pass the signal to prediction work and release the slot when finished with its suggestion.

### Unload cleanup

Register `api.onUnload(() => { ... })` for resources you create yourself, such as timers, subscriptions or an `AbortController` for pending work. It returns a function that removes the hook. Each registered hook runs once when this instance unloads: on `/reload`, when a disable/removal takes effect, after a failed load, or on exit. Dock and fullscreen views close first, calling `onClose` once while registrations are still available; unload hooks then run before registrations are removed. A failing hook is reported without stopping the remaining cleanup.

Cleanup is synchronous; returned promises are not awaited. Use synchronous persistence if it must finish during unload, and `api.onExit` for bounded asynchronous work needed only at exit. Exit handlers run before unload cleanup.

```ts
const pending = new AbortController()
const timer = setInterval(refresh, 1000)
api.onUnload(() => {
  pending.abort()
  clearInterval(timer)
})
```

### Declared extension settings

Declare settings once with `api.settings.declare(...)`. The host supplies the extension identity: an installed package writes to `extensions.<package-name>.<key>`, and a standalone file uses its host-known absolute path (lowercased on Windows) as the key under `extensions`. Command aliases never change that storage identity. One declaration per identity is allowed; a second declaration is a load error. Field order is page order. `settings.get()` returns a read-only, validated object with inferred keys and types; missing or invalid file values use the declared defaults. Invalid values are reported as settings issues, with their file and key.

```ts
import { defineExtension, type MarkdownRenderContext, type MarkdownRenderResult } from "@amira/api"

export default defineExtension((api) => {
  // Share this pure helper with the real renderer; always pass its settings explicitly.
  const renderSample = (
    mode: "text" | "image",
    size: number,
    ctx: MarkdownRenderContext,
  ): MarkdownRenderResult => ({
    lines: [{ kind: "text", text: `Sample: ${mode}, ${size}px (${ctx.width} columns)` }],
  })
  const settings = api.settings.declare({
    fields: [
      { key: "size", type: "number", label: "Size", description: "Font size in pixels.", default: 16, min: 8, max: 64, step: 1 },
      { key: "mode", type: "choice", label: "Mode", default: "text", options: ["text", "image"] },
      { key: "enabled", type: "toggle", label: "Render samples", default: true },
      { key: "colour", type: "colour", label: "Colour", default: "#88aaff" },
    ],
    preview: (draft, ctx) => renderSample(draft.mode, draft.size, ctx),
  })
  settings.onChange((values) => {
    // Invalidate extension-owned render caches here if necessary.
    api.requestRender()
  })
  api.registerCommand({
    name: "sample",
    description: "Print the saved sample settings",
    run(_args, ctx) {
      const values = settings.get()
      ctx.print(`${values.mode}: ${values.size}px`)
    },
  })
})
```

The five field types are `number` (optional `min`, `max`, `step`), `toggle`, `choice` (`options` are strings or `{ value, label?, description? }`), `text` (optional `placeholder`, whole-value `pattern`, `maxLength`) and `colour` (`#rrggbb`). Every field needs a flat `key`, `type`, `label` and `default`; `description` is optional. Defaults and constraints are checked at declaration time. `onChange` runs when effective saved values change, from the settings page or a settings reload; it returns a disposer and is removed on unload. Read with `get()` where values are used, or update extension state in this callback. No automatic filesystem watcher is implied: externally edited files are picked up by the host's settings reload (`/reload`).

Text `maxLength` counts Unicode code points, not UTF-16 code units: `🚀` counts as one, while `e` plus a combining accent counts as two. Editing truncates only between code points, and validation rejects unpaired surrogates in defaults, files and saved drafts. An `onChange` callback may be async; synchronous throws and returned-promise rejections are reported as extension errors. Saving and other notifications do not wait for asynchronous callbacks.

A preview is optional. It receives the draft and a render context (`width`, `theme`, `images`, `maxImageRows`, `signal`) and returns the existing `MarkdownRenderResult`: styled `lines`, inline `segments`, or an `image` with `alt`/`fallback`. It can return a promise, including a generated KaTeX picture. The host redraws on completion, aborts replaced or closed previews, and ignores superseded results even if the callback ignores the signal. Use the same rendering helper as your real renderer, with explicit settings arguments. This is simpler and safer than temporarily injecting drafts into the normal Markdown renderer: saved reads, notifications, normal rendering and caches never see an unsaved draft. Extensions must not mutate their normal rendering state from a preview callback.

In `/ext`, loaded packages with declared settings offer **Settings**. Standalone files with declared settings appear in a separate **Standalone** section and offer **Settings** and **Show details**, not package install/update/remove actions. `/ext config <name>` opens the page directly; config completion includes standalone names. The host derives each standalone name from its file stem, replacing spaces and other characters outside ASCII letters, digits, `_` and `-` with `-` (for example, `my extension.ts` becomes `my-extension`); an empty stem becomes `extension`. Collisions with other files or package names add `-2`, `-3`, and so on, in absolute-path order. Use the name shown in `/ext`, or quote the absolute path: `/ext config "/path/to/my extension.ts"` or `/ext config "C:\\extensions\\my extension.ts"`. Single quotes are also accepted; backslashes remain literal. Aliases can change when the loaded files or installed packages change, but saved settings remain under the original path identity. The preview appears above the controls; without a preview, only controls are shown. Up/down moves between rows, left/right or `-`/`+` changes a number by its step, digits set a clamped number, left/right cycles a choice, and space toggles on/off. Text and colour are single-line inputs. The focused row shows its wrapped description. `ctrl+r` resets that row to its default; a marker identifies values differing from defaults.

Changes update the preview but save nothing. Enter asks inline for user or project settings, defaulting to the current source layer (user when unset); Enter again saves to that layer, preserving unrelated keys and the formatting supported by the settings writer. Esc discards the whole draft. A higher-precedence project-local or flag value may still override a saved user/project value; the page shows provenance so you can choose deliberately.

### Extension state directory

D111 adds the required `readonly dataDir: string` property to `ExtensionAPI`. `api.dataDir` is an absolute path at `<api.home>/extension-data/<sanitized host-known identity>`. The directory name combines a deterministic, readable sanitized slug with a SHA-256 hash of the original identity, so identities that sanitize to the same slug remain distinct. The host's explicit `loadFile` name (the installed package name) selects the identity; otherwise file loads use their absolute path (case-folded on Windows), not a basename or display label. A direct load without an explicit name defaults to its source. All extension modules in one installed package share the same directory. Extensions do not choose their own owner identity.

The host creates the directory on first access to `api.dataDir`; extensions that never access it create no directory. Its contents survive unload and reload; deleting that directory resets the extension's stored state, and the first access after a later load recreates it. Use it for extension state such as caches and bookkeeping, not user files or project output.

An extension tool gets a protected-write approval exemption only when it explicitly declares `traits.writesFiles: "paths"`, supplies `getWrittenPaths`, and every path in the union of its write reports is securely contained in its own `api.dataDir`. For tools registered under built-in file-tool names, that union also includes paths named by their arguments. Reports follow file-tool path semantics: relative paths resolve from the calling agent's `cwd`, not from `api.dataDir`. A mixed inside/outside report gets no partial exemption; the entire call keeps normal protected-path checks, including for outside paths. Missing, invalid, unknown or unsafe path resolution asks for approval rather than granting the exemption.

Containment uses native filesystem realpaths for existing path prefixes, not just a string-prefix comparison, so new files can be checked through their existing parents. Redirecting the `extension-data` namespace or the owner's directory is rejected, even if the redirect stays under the user directory; a symlink for `api.home` itself is allowed. Symlink or junction escapes and ambiguous Windows path forms cannot qualify for the exemption. A symlink followed by `..`, or a parent that cannot be resolved safely before `..`, asks rather than trusting a normalized path.

This only exempts the enclosing Amira home protection. Git metadata, `.gitmodules`, configured hooks paths and nested `.amira` directories still require approval. Plan mode still denies writes; shell permission rules and interceptor requests for approval are unchanged, and sub-agents use the same policy. Path reports are trusted extension declarations, not a shell sandbox, race-free authorization or proof of exclusive ownership: a hard link may refer to the same file from outside the directory. Custom tools must resolve reports and actual file accesses consistently with file-tool semantics. See [Permissions](usage.md#permissions).

### Tool results and presenter lines

A tool result's `content` is its model-facing text or images. Optional `details` holds structured presenter data and is transient by default. Set `persistDetails: true` on the result to retain a JSON snapshot of those details in saved history, including resumed transcripts and the sub-agent viewer. Built-in provider serializers do not send details to the model.

Each result can persist at most **16 KiB (16,384 bytes) of serialized UTF-8 details**, including JSON quotes and escapes. Oversized details, or values that cannot be serialized (such as cycles or `BigInt`), are **dropped, not truncated**. Live presenters still receive the original details; history falls back to the saved result text or its artifact preview. Always make `content` useful without details. Older sessions without details continue to load; `ask_user` does not infer selections from their saved text.

Tool presenters, full-screen `ViewLine` values and block Markdown renderers share `ToolLine`. In addition to `kind` and `text`, lines can set:

- `wrap: true`: wrap text to the available columns instead of truncating it.
- `marker: "success" | "unchecked"`: prepend the theme's success or empty-choice glyph, including the ASCII theme. The marker appears once; continuation rows align under the label. Success markers use the success color, empty-choice markers are muted, and `kind` controls the label color.
- `description: string`: show a muted explanation after the label when it fits, otherwise wrap it under the label. The explanation appears once per logical line.

Markers and descriptions also request wrapping, so you do not need to set `wrap` separately on a choice line. For example, `{ kind: "text", text: "Patch", marker: "success", description: "Fix it in place", wrap: true }` shows a chosen option with a normal-color label and muted explanation. These fields describe display content; they do not alter the tool result sent to the model. Core sanitizes Markdown-renderer descriptions like their text; block line limits are unchanged.

### Markdown and math renderers

`api.registerMarkdownRenderer({ id, match, render })` claims completed reply nodes. Use `match: { codeLang: ["latex", "tex"] }` for fences, `{ image: true }` for standalone images, or `{ math: "inline" | "display" | "both" }` for math. Math nodes are `{ type: "math", display: boolean, source: string }`; `source` excludes the delimiters. Renderers run by descending priority, then registration order. Returning `undefined`, throwing, or returning an invalid result lets the next renderer try; if none claims the node, its existing Markdown rendering is unchanged.

Display math uses `$$…$$` or `\[…\]` as a block, including multiline blocks; `$$` on its own line opens a block. Like a claimed fence, a display block stays source while streaming and is rendered only after its closing delimiter arrives. Unclosed math stays source at the end of the reply. Inline math uses `$…$` or `\(…\)` inside paragraph text, never inside code spans or code blocks. A dollar opener cannot be followed by whitespace, a dollar closer cannot be preceded by whitespace or followed by a digit, and `\$` is literal: currency such as `$5 and $10` is not math.

Inline math must return `{ segments: [{ kind: "text", text: "x²" }] }`: styled text fragments concatenated into the paragraph and wrapped with it. Inline images and block `lines` results are rejected. Display math, fences and standalone images return `{ lines: ToolLine[] }` or `{ image: ImageInput, alt?: string, fallback?: ToolLine[] }`. Use `alt` to describe the image and `fallback` for a readable text rendering. Fallback lines take precedence over alt text when graphics are unavailable or the transcript is copied or printed; without either, the original node remains the fallback. Core removes escape/control sequences from renderer text and limits block results to 2000 lines.

The context includes `width`, `images`, `maxImageRows`, and `theme: { dark: boolean, foreground?: string, background?: string }`. Check `images` before doing image work. Plain `amira -p` runs completed nodes through the same registry with `images: false`, preserving unclaimed source; return text there. Image results with fallback or alt text are converted to text. A renderer that has not answered within its `waitMs` is skipped and the source is printed. `--json` keeps the original events and does not run renderers.

The TUI's light/dark theme is selected at startup using its terminal background probe (OSC 11, then `COLORFGBG`, default dark), and is fixed for the session. The renderer context uses that same selection, including in monochrome mode. Exact foreground/background colors are currently unknown and omitted. Non-interactive print mode defaults to `{ dark: true }`. Cached renderings include the theme in their key. Full-screen replies redraw when async results arrive, showing Amira's rendering until then. `MarkdownRendererDefinition.waitMs` is deprecated and ignored by the TUI, but retained for compatibility; print mode still uses it as described above. Inline math should return segments synchronously.

### Command echo

Commands echo the typed slash-command line into the transcript by default. Set `echo: false` on the `CommandDefinition` passed to `api.registerCommand()` to omit that line in the full-screen TUI, for example for `/btw <question>`. This hides only the frontend's echo: the command's own output (`ctx.print`, notices and views) still shows as usual, and prompt history (↑) still records the line. Print mode and RPC behavior are unchanged.

Set `hidden: true` on a `CommandDefinition` to keep a command out of the command list, completion and the `/help` list while it still runs when typed in full; the built-in `/agents` and `/jobs` aliases of `/tasks` use it. `ctx.commands()` leaves hidden commands out; `ctx.commands({ hidden: true })` includes them, marked `hidden: true`, which is how `/help agents` still describes one. Added in API 0.1.77.

### Fullscreen and docked views

Register a `ViewDefinition` with `api.registerView()` and open it from a command with
`ctx.openView?.({ kind, data, state })`, with optional initial `Partial<UiState>`. Views return structured `ViewLine` objects; the frontend owns
the terminal, wrapping, scrolling, prompts and confirmations. The `subagent` kind and
the `agent.tasks` service behind the tasks hub are registered by the built-in agent extension. Without that extension,
opening a child from a transcript block reports that the live view is unavailable.

When the terminal delivers it, F6 toggles focus between the view and the composer in all
views that show the composer (see below), including default views. The configurable
`view.focus` action defaults to `["f6", "ctrl+tab"]`; Ctrl+Tab is an alias where delivered, but
Windows Terminal may intercept it and legacy terminals may report it as plain Tab. F6 avoids
those Ctrl+Tab issues, but VS Code's integrated terminal intercepts F6 by default because
`workbench.action.focusNextPart` is in `terminal.integrated.commandsToSkipShell`. Add
`"-workbench.action.focusNextPart"` to `terminal.integrated.commandsToSkipShell` in VS Code
settings, or remap Amira's `view.focus` to a key your terminal passes. Plain Shift+Tab cannot
be bound to `view.focus`; it is reserved for permission mode switching and reverse view
navigation.
Default views also use Tab and keep `tab→input/view` hints without showing F6. Set
`ViewDefinition.needsTab: true` to retain Tab/Shift+Tab for widget traversal or view shortcuts;
its default focus hints show `f6→input/view`, not Ctrl+Tab. Host focus switching never takes
Shift+Tab. The built-in sub-agent view declares this option. See
[Extension views](keybindings.md#extension-views) for `/`, `i`, printable-key routing, Esc and
focus styling. Active view-local inputs and prompts keep their own input.

A full-screen view hides the main composer unless it claims it, so nothing typed on a view's
page reaches the main conversation by mistake. Without a claim the view keeps the keyboard,
its footer shows its keys with the main model and permission mode at the right, and the
`→ input` hints go; Esc or q closes the page and brings the composer back. To take text on a
page, for example a message for a chat thread, call
`view.setInput?.({ placeholder, hint?, submit, history?, completions? })` from `onOpen`,
`onEvent` or a key handler. The composer then shows `placeholder`, its border reads
`→ <hint>` instead of the model and mode, and Enter (or any send key) clears it and calls
`submit(text)` with the trimmed text, never the main conversation. A new claim takes the
keyboard to the composer, so a message starting with a view key such as `q` is text. There `?`
is text too, and Shift+Tab and the exit key leave the hidden main session alone. A throw or rejection shows
in the border and as a warning, and the text comes back into an empty composer. Prompt
history and the `/`, `$` and `@` lists stay off unless `history: true` or `completions: true`;
a command picked from the list is sent as text. Esc in the composer returns to the view and
keeps the draft; Ctrl+C clears the draft, then returns to the view. The main draft is set
aside while a claim is active and comes back when it ends. A claim belongs to the current
page: a pushed page starts without one, popping restores the previous page's, and
`setInput(undefined)` releases it. Docks never hide or claim the composer, and built-in
full-screen pages such as `/settings` hide it too. `setInput` and `ViewInput` arrived in API
0.1.74.

`title(data, opts)` returns `string | ViewLine` for the first line. A string keeps the
default `◆` marker; a semantic `ViewLine` supplies the whole title without an automatic
marker. The frontend truncates either form to the available title space.
`titleAside(data)` adds short text kept at its right end, such as `2 of 5`.

`ViewLine` supports semantic content without ANSI escape codes. Frontends own its styling:

- `{ kind: "segments", parts: ViewSegment[] }` combines styled text and live primitives into one line,
  truncated by the frontend rather than wrapped. The exported `ViewSegment` union accepts:
  - `{ text: string, kind: ViewTextTone }` where `ViewTextTone` is `"text" | "dim" | "muted" | "accent" | "success" | "warning" | "error"`.
  - `{ kind: "chip", text: string, tone?: "neutral" | "info" | "success" | "warning" | "danger" | "accent" }`.
  - `{ kind: "spinner", tone?: ViewTextTone }` — live host spinner glyph (Unicode/ASCII-adapted, default `"accent"`).
  - `{ kind: "shimmer", text: string, startedAt?: number, tone?: ViewTextTone }` — text lit by the active theme's shimmer effect, falling back to static text (`tone`, default `"muted"`) when shimmer is off or monochrome.
  - `{ kind: "badge", state: AgentStatusState, label?: string, pad?: boolean }` — declarative status badge (host symbol + semantic role; working badges spin automatically).
  - `{ kind: "elapsed", since: number, tone?: ViewTextTone }` — live elapsed duration formatted with host rules (e.g. `4s`, `1m 05s`), ticking once per second.
  All live segments (`spinner`, `shimmer`, working `badge`, `elapsed`) work across views, docks, declarative `UiNode` widgets, and live panels, and are visibility-gated: they schedule redraws only while visible on screen and sleep when clipped, scrolled offscreen, or covered.
- `{ kind: "user-message", text: string, note?: string }` renders like a transcript user
  message, including wrapping, background and spacing. Supply only the message text; do
  not add a `›` marker yourself. An optional note appears below it, inside the same band.

`ViewRenderOptions.statusBadge?(state: AgentStatusState, options?: { pad?: boolean }): ViewSegment[]` is a host-provided helper for agent status badges. `UiContext` inherits it through `ViewRenderOptions`, so it is also available in declarative views. The exported `AgentStatusState` type from `@amira/api` accepts `queued`, `working`, `idle`, `paused`, `done`, `failed` and `stopped`. The host handles theme glyphs and ASCII alternatives, plus shared spinner timing and redraws. Styles are dim for queued, accent for working, muted for idle, success for done, error for failed, and warning for stopped or paused (see the [status badge legend](subagents.md#status-badge-legend)).

Insert the returned segments directly into a semantic line, for example in a view title:

```ts
import type { ViewLine, ViewRenderOptions, ViewSegment } from "@amira/api"

function taskTitle(opts: ViewRenderOptions): ViewLine {
  const fallback: ViewSegment[] = [{ kind: "accent", text: "working" }]
  return {
    kind: "segments",
    parts: [
      ...(opts.statusBadge?.("working", { pad: true }) ?? fallback),
      { kind: "text", text: " Task" },
    ],
  }
}
```

`AGENT_STATUS_BADGES` is the exported display table, keyed by `AgentStatusState`. Each entry has `{ symbol, ascii, role, label }`: the default Unicode symbol, ASCII fallback, semantic theme role, and explicit state word. For example, `AGENT_STATUS_BADGES.stopped` is `{ symbol: "‖", ascii: "|", role: "warning", label: "stopped" }`. Rendering through the host helper additionally respects theme overrides and animation. `{ pad: true }` pads the label to seven cells so task names line up; the default is unpadded.

Pass the complete info/result to `agentStatusState(agent)`, not just `agent.status`, so early-end notes are retained. Its exported `AgentStatusSource` type also accepts legacy state strings and transcript nodes. The shared mapper interprets `done` plus any defined early-end `note` (including an empty string) as `stopped`, and an active user pause as `paused`, never `working`; it does not change lifecycle result contracts. For aligned extension rows, call `opts.statusBadge?.(agentStatusState(agent), { pad: true })`. Named imports of the mapper or table require a host build that exports them. The optional helper only protects calls on frontends where it is absent; it does not make missing named imports compatible. Extensions supporting older host builds should use a namespace import and feature detection, as below. These capabilities arrived in API 0.1.48; feature detection is still recommended.

A clean `ChildSession.stop(reason)` of a persistent child sets `reason` as that note, so the child shows as stopped. When a parent ends a child whose work is finished (for example a team winding down after its task), it calls `stop(reason, { finished: true })`: the result is `done` with no note, and status badges, agent trees and group outcomes count it as done. Hosts without the option ignore the second argument and show such a child as stopped.

```ts
import * as amira from "@amira/api"

function displayState(status: amira.SubagentState, note?: string, paused = false) {
  if (typeof amira.agentStatusState === "function") {
    try {
      if (amira.agentStatusState({ status: "done", note: "" }) === "stopped")
        return amira.agentStatusState({ status, note, paused })
    } catch {} // An older host may accept only strings.
  }
  if (status === "done" && note !== undefined) return "stopped"
  if (status === "running" && paused) return "paused"
  if (typeof amira.agentStatusState === "function") return amira.agentStatusState(status)
  return status === "running" ? "working" : status === "error" ? "failed" : status === "aborted" ? "stopped" : status
}
```

`ctx.ui.choose()` also accepts `optionStatuses?: (AgentStatusState | undefined)[]`, aligned with its options; the host prefixes those options with the same badge without changing their answer strings. For lifecycle updates while a picker remains open, pass a host-only `live()` callback returning `{ optionLabels?, optionStatuses?, descriptions? }`. These presentation arrays follow the original option order; `optionLabels` are display text, while the original `options` remain stable answer identities. The host publishes changed presentation as `ui.request` with the same `requestId`. Frontends and RPC clients must update the existing request in place, not open another picker or reset its selection/filter/scroll. The callback is not serialized and is unsubscribed when the request closes.

Keys can be one printable character or `left`, `right`, `tab`, and `shift-tab`. Keys with
the same label share one footer item (`←→ switch`); an empty label keeps a key, such as an
alias, out of the footer. Esc, q, Ctrl+C and scrolling keys remain frontend-owned. A handler receives `ViewControl` to
close, request a redraw, print a snapshot with `print(text, level?)`, prompt or confirm.
Printing uses the command output levels (`info`, `warning`, `error`); close first to return
to the conversation immediately.

Use `scrollKey(data)` to return the selected child's or tab's id. The frontend preserves
each id's scroll position and following state until the view closes. Without it, a view
has one scroll state. `follow: false` starts each new id at its top.

Read live snapshots through `api.session()` and subscribe to events with `api.on()`;
call `api.requestRender()` when your state changes. Static views have no refresh timer.
For time-dependent content, call `opts.requestRefresh?.(1000)` from the render callback
(or `ctx.requestRefresh` in a declarative view) only while time can change the display.
The shortest positive finite interval requested in a frame wins; demand resets each frame,
and the timer stops when no refresh or animation is requested. Covered or zero-height docks
suspend their demand until a visible render recomputes it. Static or clipped pickers and
command rows do not keep a clock alive; visible transitions to working restart it. Working badges and running
tools automatically request the shared spinner cadence. `header` and `render` receive the available width, current time
and an optional `renderTool(toolName, call, detail)` callback. It uses the host's current
tool presenter and fallback renderer; pass a `ToolCallView` and return the resulting lines
unchanged to preserve the host's presentation. Other frontends may omit it, so provide a
plain-line fallback. API version 0.1.15 adds these view capabilities.

D105 adds host-owned pages without registering another view: call `view.pushPage({ title?, state?, data? })` and `view.popPage()`. Render and UI contexts expose `page: { depth, data? }` on pushed pages (depth starts at 1), and omit it at the root; the view's original data remains the first callback argument. An optional page title replaces the legacy title or adds a title row above declarative content. Each page has independent selection, expansion, tabs, inputs, focus and scroll state, including legacy `scrollKey` positions; popping restores the previous page. Esc cancels an active question first, otherwise pops a page, and closes at the root. The host key bar says `Esc back` on a page and `Esc close` at the root. Ctrl+C always closes the whole view, even during a prompt or confirmation; q keeps its existing behavior. Page transitions cancel pending questions.

Optional `onOpen(data, control)` and `onClose(data)` hooks run once for each opening and closing, not on redraws or page changes. Initial state is applied before `onOpen`, which may call `setState` or `close`. Opening the same kind from the same extension instance and registration while it is visible replaces its data without closing/reopening; state is retained unless explicit initial state is supplied, which starts a fresh root page. Replacing it with another kind or extension instance closes the previous view and mounts a fresh viewer. Unloading either the opening extension or the view's provider closes its dock and fullscreen views before removing registrations; retained command contexts cannot reopen views after unload.

### Side questions: ephemeral agents, docks and display blocks

`SpawnOptions.ephemeral?: boolean` creates an in-memory child, automatically persistent even if `persistent: false` is passed. Keep its `ChildSession` and use `send(text)` for follow-ups; `stop()` ends it after its current turn, while `abort()` stops it immediately. Parent exit/switch also aborts it. The child and its descendants have no session or artifact files, parent `subagent` entries, public listings, or main transcript events. Subscribe to `child.events` instead. Usage is charged to the tree and saved as the owner's `side_usage`, like `api.complete` (buffered until the owner first writes its session). Schema results are incompatible with ephemeral/persistent children.

`SpawnOptions.callableTools?: string[]` restricts local execution without removing or reordering local declarations. A refused local call returns a short tool error before execution or approval. Provider-hosted tools execute remotely, so excluded ones are **not requested**, rather than returning a local error. The built-in hosted search in OpenAI Responses, Anthropic and Gemini uses the portable name `web_search` (including Gemini's Google Search); add that name to allow it. Omitting the list leaves tools unrestricted. The restriction also applies to the child's compaction requests and approval/question consultations. Descendants cannot widen inherited call permissions.

Use `callableTools` instead of `tools`/`excludeTools` to preserve a fork's **local** tool declarations: ephemeral children retain `mainOnly` declarations but cannot call them. Forks copy loaded deferred tools in the parent's order; unloaded deferred tools remain unoffered. Excluding hosted search removes its declaration and may turn inherited hosted results into text, so the full request/cache prefix is not identical to a parent that offers it. Role instructions, per-session interceptors, different models, child-only tools and trimming unfinished parent calls can also change the prefix.

Ephemeral work **does not bypass `maxConcurrent`**, depth, group limits or token/cost budgets. At a tree cap of at least 2, ordinary children may occupy at most `maxConcurrent - 1` busy slots, leaving one reserved for ephemeral initial or follow-up turns. Ephemeral work may also use otherwise free slots, but never exceeds the total cap or a group cap. At `maxConcurrent: 1`, it queues normally. Read `child.state === "queued"` immediately after spawning to show initial waiting. The initial `subagent.start` event fires before `spawn()` returns and is not replayed to new consumers. Subscribe to `child.events` for later `subagent.state` changes, including queued follow-ups. Idle children release admission slots. Consultation usage, including failed attempts and retries, is saved as the requesting ephemeral child's `side_usage` with the consulting model's identity.

Open a dock with `ctx.openView?.({ kind, data, placement: "dock", maxHeight?: number })`; omit `placement` for fullscreen. Height includes title/header/footer, defaults to 40% of available terminal rows, and has a five-row minimum unless the input leaves less room. The TUI uses a themed, margin-aware live dock directly above the focused input. The configured `scroll.page-up`/`scroll.page-down` keys scroll it (PgUp/PgDn by default), the wheel scrolls only over the dock, and `scroll.bottom` follows new output (End by default). Docks start with the composer focused; F6 enters a dock with selectable content (Ctrl+Tab is an alias where delivered); Tab also does so unless the view declares `needsTab: true`. While the dock is focused, widgets and extension shortcuts receive their keys. Read-only docks keep the existing scrolling behavior without taking focus. Dock `prompt`/`confirm` cancel rather than replacing the composer. Esc in a focused dock goes back or closes it; in an empty composer it returns focus to a selectable dock, as with fullscreen views. With composer text, Esc closes the dock as before and preserves the draft. Active history search takes priority: Esc cancels the search and restores the draft first; the next Esc with an empty composer returns to the view or selectable dock. Read-only docks still close before cancelling a command or interrupting a turn. While a dialog is visible, only wheel scrolling over the dock is allowed; clicking it neither focuses it nor selects content. Covering fullscreen forms/views retain their normal key priority. `follow`, `renderReply` for Markdown, and `onClose` work as in fullscreen views.

`ctx.print(text, level?, { details?: string; markdown?: boolean; persist?: boolean })` and `api.notify(text, level?, options?)` emit display-only blocks. The head is `text`; details are folded at summary detail and expanded at full detail (Ctrl+O). `markdown: true` renders the details as Markdown. `persist: true` saves a `display` session entry, restored in transcript order on resume, but skipped by context building. Neither the head nor details ever reach the model, including session forks, subagent forks and compaction. Display-only sessions also render on startup resume. A retained `ctx.print` remains bound to the session in which its command ran, even when a dock closes during a session switch. The TUI retains foldable blocks. Print mode emits the head; RPC also carries the optional detail fields.

The following `/btw`-style sketch uses only public APIs. It is documentation, not a bundled extension; a production extension should also handle an ended child, failed follow-up delivery, and unload cleanup.

```ts
import { defineExtension, type ChildSession, type SpawnGroup, type CommandContext } from "@amira/api"
export default defineExtension((api) => {
  type Side = { question: string; answer: string; child: ChildSession; group: SpawnGroup; print: CommandContext["print"] }
  let side: Side | undefined
  api.registerView({
    kind: "btw", title: (d: Side) => `btw: ${d.question}${d.child.state === "queued" ? " (waiting)" : ""}`, follow: true,
    render: (d: Side, opts) => opts.renderReply?.(d.answer) ?? [{ kind: "text", text: d.answer }],
    onClose(d: Side) { d.child.abort(); d.group.end()
      if (side !== d) return
      side = undefined
      d.print(`btw: ${d.question}`, "info", { details: d.answer, markdown: true, persist: true })
    },
  })
  api.on("session.end", () => { side?.child.abort(); side?.group.end(); side = undefined })
  api.registerCommand({
    name: "btw", description: "Ask a side question", echo: false,
    run(question, ctx) {
      if (side) { side.answer += `\n\nFollow-up: ${question}\n\n`; side.child.send(question); return }
      if (!ctx.openView || !ctx.session.createGroup) throw new Error("Side questions need the TUI and an agent tree")
      const group = ctx.session.createGroup({ name: "Side question" })
      const child = group.spawn({ prompt: question, context: "fork", ephemeral: true, callableTools: ["read", "grep", "glob"], systemPrompt: "Answer this side question; do not change files." })
      const d: Side = { question, answer: "", child, group, print: ctx.print }; side = d
      void (async () => {
        for await (const e of child.events) {
          if (e.type === "message.delta" && e.data.kind === "text") { d.answer += e.data.text; api.requestRender() }
        }
      })().catch((error) => api.reportError(String(error)))
      if (!ctx.openView({ kind: "btw", data: d, placement: "dock" })) { side = undefined; child.abort(); group.end() }
    } })
})
```

### Extension-owned conversations

`api.conversations?: OwnedConversations` is an optional host capability. Feature-detect it; do not substitute an ephemeral child while promising saved history. Unlike a `/btw`-style child, an owned conversation has a stable owner/key identity, its own saved session and a single-writer lease. It belongs to the extension, not the current main session: `/clear`, `/resume`, rewind and fork do not stop or retarget it. Closing a view only hides it. The TUI can focus it in the same native transcript and composer while the main session continues in the background.

- `openOrCreate(spec, runtime): Promise<OwnedConversation>` opens the owner's saved `key` or creates it. `open(id, runtime)` opens only that owner's conversation. Another host/process holding it gets an **in use** error. Repeated opens in the same owner instance return the live handle. Both methods reject archived conversations and incomplete archives.
- `read(ref: OwnedConversationRef): Promise<OwnedConversationSnapshot | undefined>` reads by owner-scoped `{ id }` or `{ key }`, without opening an executable handle. It uses authoritative live state for this manager's active handle, otherwise validated persisted evidence; a foreign-process writer's persisted snapshot may lag and is marked incomplete. Only genuinely missing records return `undefined`; invalid or foreign identities throw. Reading requires no configured model, runtime tools or existing cwd, and performs no agent construction, model lookup, runtime rebinding, writer lease acquisition, focus change, directory repair or provider request. Finalized archives remain readable with `archived: true`; an incomplete archive rejects rather than returning a finalized snapshot.
- `ConversationSpec` contains `key`, `name`, absolute `cwd`, optional `model` (`provider/model`), `systemPrompt`, required `callableTools: string[]`, optional `writeRoots: string[]` and optional `descendants: "research" | "inherit"`. The host persists this spec; reopening cannot silently change it or widen its policy. Saved conversations are separate from ordinary main-session listing/resume/fork paths.
- `ConversationRuntime` contains required `askUser(questions, { sessionId, signal }): Promise<AskAnswer[] | undefined>` and optional `extraTools: ToolDefinition[]`. Rebind callbacks and executors on every reopen; they are never serialized. Missing required tools fail closed. Questions go directly to this callback, never to the main model. Present real human choices, respect cancellation, and save any decision evidence before resolving. Returning `undefined` cancels.
- Opening and reopening are inert: no model request, pending-turn replay, restarted child or revived question. They remain available during extension initialization, but owned `send()`, `runTool()`, `complete()` and `createGroup()` reject until initialization finishes. Start work from a command or a `session.start` handler after initialization; do not await readiness inside the initializer, which would deadlock startup. Only an explicit `OwnedConversation.send(text, { images?: ImageBlock[], display?: MessageDisplay, signal? })` runs a turn; text may be empty for image-only sends. It resolves when that turn ends; overlapping send/tool/complete operations are rejected. The configured AI/providers and host limits still apply.
- The persisted callable allowlist gates local execution before approval and excludes forbidden provider-hosted tools from requests, including compaction. `createGroup(options)` is bound to this conversation. Descendants inherit the callable and write ceilings by intersection and cannot widen them, including through private children or extra tools. Allowed tool names trust their implementations.
- `descendants` defaults to `"research"`: children cannot run shell tools, change cwd or prepare worktrees, preserving existing saved conversations. Opt into `"inherit"` for children with normal cwd/shell support, including a different git-worktree cwd. They still share your current permissions, owner lifetime/accounting and direct-human question/approval routing; they never consult another model for an owner's human questions. `ToolSession.restricted` retains its research-only meaning.
- `writeRoots` is an immutable file-tool write ceiling: roots must be absolute and valid. Omitted means no extra ceiling; `[]` means no file-tool writes. `SpawnOptions.writeRoots` inherits when omitted and can only narrow the parent's ceiling. Reads are not confined. The host checks every reported destination after final-argument interceptors and before approval/execution, including deletes and both sides of patch moves, and rechecks at mutation hooks. All recomputed reports must agree; changed, outside, unresolved, malformed or throwing path reports deny before approval, not ask; approval, auto mode and extension data-directory exemptions cannot override this. Bounded writers reject multi-link (hard-link) targets and symlink/junction escapes. Policy-bearing metadata and session headers use a format older readers reject; old unbounded records retain their behavior.
- **This is not an OS sandbox.** The write ceiling applies to file tools (`write`, `edit`, `apply_patch` and tools with file-write/path traits), not arbitrary shell subprocesses, imported programs or trusted extension code. Shell tools still follow your current permission mode and command rules. Custom tools must honestly report every write and use mutation hooks as declared; hostile concurrent filesystem changes remain a race, not a sandbox guarantee.
- `runTool(name, args, { signal? }?): Promise<ToolResult>` invokes a tool from the persisted callable ceiling only while the conversation is idle. There is no cwd, permission or executor override. It uses the same registry/host enable mask, interceptors, ceilings, validation, permissions/approval, events, output handling and mutation hooks as model calls, without a provider request or model-history messages. Denial, cancellation, failure or timeout is an error result, never a successful check; inspect `isError` and the tool's exit/result details. `stop()` and `release()` cancel and physically drain it, retaining the busy state and lease beyond the abort grace period until executors return. Cancellation revokes mutation hooks; an executor that ignores cancellation can delay cleanup indefinitely. Unlike direct owned checks, ordinary model calls retain after-interceptor recovery of execution errors; execution-ceiling denials remain non-overridable. Tool events carry the owner's session and an operation ID (`o_…` in `turnId`), without inventing a model turn or human confirmation. Independent host custom records (`amira.tool-operations`, v1 start/execute/end records) preserve execution evidence. Start records retain requested arguments; correlated execute records durably save final authorized arguments immediately before executor dispatch; end records save the result and cancellation outcome. An execute record is not proof of completion, and unfinished operations are not replayed on reopen. In contrast, `api.runCommand` is managed process execution, **not permission-checked tool execution**: a separate confirmation followed by `runCommand` does not reproduce plan-mode denial, command rules or tool interceptors.
- `complete(request: Omit<CompleteRequest, "model">): Promise<CompleteResult>` makes one text-only logical side request using the persisted model. To use another model, create a separate owned conversation with that model. It uses no tools or hosted search, injects no conversation history and adds no model turn to history; operation/label provenance is saved separately. All reported attempts, including retries, errors and aborts, are charged to this owner and included in `usage()`, even if you reject the returned content. Unreported usage remains unknown, not a guessed charge. It rejects during initialization or overlap with `send`, `runTool` or another `complete`, respects shared admission/global limits, and is cancelled and drained by `stop`, `release` and extension unload.
- `usage(): ConversationUsageSnapshot` returns cumulative accounting, not a sum of history messages. `own` covers this session; `total` includes each attributed descendant exactly once. Descendant rows contain their own usage, not subtree totals: do not add them or runner/group totals to `total` again. Accounting includes reported retries, compactions (including failed attempts), side calls, consultations, cancelled work and late receipts. Private descendants can appear without transcripts; old anonymous receipts stay in their durable owner's `own` subtotal, without invented child identities.
- Usage and read snapshots are deeply frozen and serializable. Each `AccountedUsage` retains `knownCostUsd`, the known priced subtotal, even when `usage.cost` is absent; `Usage.pricingUnknown` and `complete: false` preserve missing price or accounting coverage. Unpersisted charges remain visible but incomplete; missing or corrupt evidence is not certified zero spend. `complete` describes reported accounting/price coverage, not provider-invoice completeness. `revision` is a persisted accounting revision, not an event sequence: replace older snapshots by revision, never by the maximum cost, because signed corrections can reduce totals. Child/group completion does not prevent late usage updates.
- `complete` is fail-safe: the host certifies it only from positive, durable coverage evidence for every contributing physical attempt and every resolved descendant reference, with no outstanding request fence. A priced subtotal alone is not proof. Missing, malformed, unreported, unpriced or unreconciled evidence keeps the snapshot incomplete; older records without sufficient coverage evidence remain incomplete too. Explicit replacement aggregates with a reported subtotal supersede earlier accounting state, including zero-amount coverage changes; merely omitted optional terminal metadata retains known amounts but leaves coverage incomplete. Reads verify evidence without repairing or writing it.
- The v1 guarantee covers process crashes, torn/partial writes, tail truncation and lost receipts through surviving request fences and receipt evidence. It is not a tamper-evident audit log: deliberate removal of complete accounting transactions, including interior transactions, is out of scope. A fresh reader cannot detect a self-consistent removal of whole transactions, so `complete: true` does not certify that the session file was never altered.
- Use `budget.update`, relevant completion events and `events.lost` only to invalidate accounting, then call `usage()`; ignore the shared cumulative budget payload as an owner ledger. Subscribe before reading snapshots, refresh before release and after drain, and use `read()` to reconcile after release or restart. Project/stage attribution and stop policy belong to the extension; a reported-spend stop can overshoot with in-flight work and does not guarantee a maximum invoice or isolate the shared host budget.
- The handle exposes `id`, `key`, `name`, `cwd`, bound `data: SessionData`, `history()` (an immutable snapshot of the full current branch, including compacted-away messages), `status()` (`state` and `busy`) and `events: AsyncIterable<AnyEvent>`. `OwnedConversation.events` includes this conversation and its ordinary descendants, with their own `sessionId`; they do not enter the main transcript bus. Ephemeral descendants retain their private bus: the extension must use their `ChildSession.events` instead. Subscribe before taking history/status snapshots. Events are live, not replayed; recover saved messages from `history()` and correlate rows by session/turn/tool-call id.
- The bound `SessionData.append(key, data): void` is not a durable-write acknowledgement. Disk failures are reported asynchronously as `extension.error`; returning from `append()` does not confirm a durable commit. If decision evidence requires a durable commit, commit it to extension-controlled storage before answering an `askUser` question.
- `stop(reason?): Promise<void>` aborts work, pending questions and descendants but retains history; a later explicit send can continue. `release(): Promise<void>` stops and drains work, releases the lease and invalidates the handle, without deleting history. It is idempotent. Owner unload/disable and host exit perform host-managed cleanup; disposal never aborts main work or main children. `release()` does not archive a conversation. There is no deletion API; stored histories remain after unload or package removal.
- `archive(ref: OwnedConversationRef): Promise<void>` is owner-scoped and idempotent. Lifecycle state is persisted separately from the immutable `ConversationSpec`, in versioned metadata that older readers reject. Archive serializes with writer claims and in-flight opens: it first fences new admissions, then cancels and drains same-owner runtime work, pending questions, descendants, tools and `complete` requests, invalidates retained handles/groups, and only then acknowledges durable archival. A foreign-process writer causes a clear conflict; archive never changes its active session underneath it. Stale `send`, `runTool`, `complete`, `createGroup` and retained group admissions reject. If the invalidated handle was focused, focus returns to main.
- A crash or drain/persistence failure can leave an incomplete archive, not a finalized one. It stays fail-closed across restart: execution, `read` and `unarchive` reject. Retry `archive(ref)` to finish draining and finalize durable archival. Known limit: if the host is killed (for example SIGKILL) while archiving, background jobs that outlive the host on POSIX are not tracked across the restart, so a retried archive does not stop them. In-flight accounting may settle during archival; final history and usage remain available through runtime-free `read()`.
- `unarchive(ref: OwnedConversationRef): Promise<void>` restores permission for a finalized archive; an already-active conversation is unchanged. It changes only lifecycle permission. It does not open a handle, run a turn, replay pending work or questions, resurrect descendants, or restore previous launch approval. Open again with fresh runtime bindings and explicitly approve/start any new work. The extension decides which conversations to unarchive; archive does not rewrite policy, move files or delete history.

The public snapshot types are:

```ts
type OwnedConversationRef = { id: string } | { key: string }

interface AccountedUsage {
  usage: Usage
  knownCostUsd: number
  complete: boolean
}

interface ConversationUsageSnapshot {
  sessionId: string
  revision: number
  own: AccountedUsage
  total: AccountedUsage
  descendants: readonly {
    sessionId: string
    parentSessionId: string
    groupId?: string
    ephemeral?: boolean
    usage: AccountedUsage
  }[]
}

interface OwnedConversationSnapshot {
  id: string
  key: string
  name: string
  cwd: string
  archived: boolean
  history: readonly Message[]
  usage: ConversationUsageSnapshot
}
```

`CommandContext.focusConversation?(owned: OwnedConversation): boolean` focuses an owned conversation; `unfocusConversation?(): boolean` returns to main. Feature-detect both methods: they are TUI-only and return `false` when the requested change cannot be made (including a released handle for focus). Focus/unfocus do not stop work or release either conversation; releasing the focused handle or unloading its owner returns to main. Renderer retention controls are internal host implementation details, not public extension APIs.

The focus indicator shows the conversation name, main's `working`/`idle` state and pending main questions. Pending main attention remains visible in reserved chrome outside fullscreen overlays, above or below their content. The composer placeholder names the target as `Message <owned name>`. F6 (the configured `view.focus` binding) returns to main; Esc does so when the focused conversation is idle and its composer is empty. While it is working, Esc/Ctrl+C stop only the focused conversation, not main. Dialogs, completion lists and history search keep their key priority. Drafts, prompt history, image attachments and pasted content are scoped to each conversation; `@` file completion uses its `cwd`. Each focus boundary preserves the outgoing draft and restores the target draft, but resets the complete editing buffers: undo/redo history, kill ring and yank state, including retained image and paste snapshots. Normal `setParts` behavior is unchanged. Slash commands and skills are guarded with a hint to return to main: input is kept, and you must explicitly execute it there.

Switching cancels active history search before saving the original draft. An unfinished bracketed paste is discarded at the input-ownership boundary; its remaining bytes stay quarantined through the closing marker, including after a timeout. Main rewind requests—including delayed double-Esc and retained `openRewind()` calls—wait on main while an owned conversation is focused. The indicator announces pending main attention; returning to main opens the picker when main is ready. Recovered prompts stay in the main draft.

Command, skill and input-handler `openView()` capabilities stay associated with the conversation where their context was created. A delayed view opening returns `false` if another conversation has focus or the originating main session has been replaced; it cannot take over the current transcript or composer. Pending question editors are suspended rather than cancelled on focus changes, so unfinished answers, selections and caret positions are restored when returning. Answering or cancelling a request releases its saved editing state.

Conversation switches show `— <name> —` or `— main —`, using the owned conversation's name, never raw IDs. New output held while a conversation was hidden may appear when returning. The TUI shows the focused conversation's saved transcript.

`UiRequestOptions.sessionId?: string` associates a UI request with a conversation (default: the host session) for presentation and conversation-specific approval cancellation; it does not change execution ownership or permissions. Cancelling an approval stops only the associated conversation, never an unrelated main or focused conversation. The association is preserved for every UI request kind in RPC live/replayed `ui.request` events and `state.uiRequests`, including request updates; `ui.resolved` and `ui.progress` retain it in the event envelope's `sessionId`. The top-level RPC `state.sessionId` remains the main session's ID. Descendant requests keep the child's ID in metadata; the native host resolves them to their owning conversation for presentation and approval cancellation, including requests already pending before focus. Forward the runtime's `sessionId` and `signal` to `ctx.ui.ask` so questions appear with the right conversation:

```ts
api.registerCommand({
  name: "notes", description: "Open saved notes",
  async run(_args, ctx) {
    if (!api.conversations) throw new Error("This host does not support saved extension conversations")
    const conversation = await api.conversations.openOrCreate({
      key: "notes", name: "Notes", cwd: api.cwd,
      systemPrompt: "Research and discuss notes. Ask the human before recording decisions.",
      callableTools: ["read", "grep", "glob", "ask_user"],
    }, {
      askUser: (questions, { sessionId, signal }) => ctx.ui.ask(questions, { sessionId, signal }),
    })
    if (!ctx.focusConversation?.(conversation)) ctx.print("Native conversation focus is unavailable")
  },
})
```

A custom view can still display an owned conversation without replacing the main composer. Read main's status from `api.session()` and this conversation's transcript/status from its handle. Do not omit the owned question's `sessionId` or infer an answer when it cannot be displayed. The conversation interfaces, `api.conversations` and `ToolSession.restricted` arrived in API 0.1.51, and native focus in API 0.1.52; still feature-detect them so older hosts degrade cleanly. `writeRoots`, `descendants` and `runTool` arrived in API 0.1.53. Require that host API version before relying on the new policies: optional TypeScript fields are not capability detection, and older hosts may ignore unknown fields when creating a conversation.

### Sub-agent controls

Import `subagentTranscriptText(info, messages, all, now?)` from `@amira/api` to render a compact plain-text child transcript. The tasks hub uses it for a sub-agent's `p`, and for Enter when the live view cannot open; the print-mode summary lists states only. It keeps the child's original task boundary across notices and follow-ups, with tool calls, result previews and the full final reply. Formatting and message-selection helpers are internal; do not import them from another extension or an internal package subpath.

`SessionControl.messageSubagent(id, text)` sends a user-authored message to a descendant: during work it reaches the next model call, an idle persistent child starts another turn, and a queued child receives it only when admitted. Messages appear in the child's transcript and bus events as user messages, not parent-model notices. It returns false for unknown, finished or stopping children. `pauseSubagent(id)` holds before the next model call, allowing current model/tool work to finish without aborting or losing results; `resumeSubagent(id)` releases that hold. Paused children report `paused` through `SubagentInfo.status` and `subagent.state`. An admitted paused child keeps its tree and group admission slot, so pausing does not free concurrency for another child. Stop still works while paused. Pause applies only to a running child (not queued or idle); pause/resume return false when unknown, finished or already in the requested state. This hold is independent of an extension's message queue (including swarm's pause); resuming one does not release the other.

RPC clients use `subagent.message` with `{ sessionId, text }`, `subagent.pause` and `subagent.resume` with `{ sessionId }`; responses carry the booleans `delivered`, `paused` and `resumed`, respectively. Delivery means accepted, not necessarily already seen by the model. These additions do not change `API_VERSION`.

### Ultra sub-agents mode

`api.ultraSubagents` (absent where the host has no agent tree) reads [ultra sub-agents mode](subagents.md#ultra-sub-agents-mode) and asks for it on or off:

```ts
const ultra = api.ultraSubagents
ultra?.state() // { on, by?, maxDepth, maxConcurrent, maxAgents, budget?, started, tokens, costUsd? }
const r = await ultra?.request(true, "fan out the audit across packages")
if (r && !r.on) api.notify(`ultra sub-agents not turned on: ${r.refused}`)
```

`request(on, reason)` settles with `{ on, refused? }`. Turning it off always works. Turning it on follows the user's `subagents.ultra.extensions`: `"ask"` (default) asks the user, naming your extension, your reason and the limits in force, and is refused where nobody can answer (print mode, RPC without a UI client); `"allow"` turns it on; `"deny"` refuses. The limits always come from the user's settings: an extension cannot pass or raise them. In `state()` and in the `subagents.ultra.changed` event (`{ on, by, maxDepth, maxConcurrent, maxAgents, budget? }`, where `0` means unlimited), `by` is `{ kind: "user" | "flag" | "settings" | "extension", name? }`, with `name` the extension that switched it. `started` and `tokens` count from when the user last turned the mode on: an extension turning it off and on continues that count and budget. The RPC `state` snapshot carries the same object as `ultra`. Sub-agents you start, in groups and private ones too, count toward the mode's limits while it is on.

### Declarative view widgets (Experimental)

D104 L3 adds an experimental `ui(data, ctx): UiNode` path to `ViewDefinition`, without changing `API_VERSION`. Import its types only from `@amira/api`; no TUI or tui-kit dependency is needed. Supply `ui` or the existing `render`. When `ui` is present it replaces the title, header and line-rendered screen content; `title` is still required for window/fallback presentation. Existing line-only views, including the sub-agent and job views, keep their current behavior.

```ts
import type { ViewDefinition } from "@amira/api"

const review: ViewDefinition<{ messages: string[] }> = {
  kind: "review",
  title: () => "Review",
  ui: (data) => ({
    type: "column",
    children: [
      { node: { type: "text", id: "log", follow: true,
        lines: data.messages.map((text) => ({ kind: "text", text })) } },
      { size: 3, node: { type: "box", title: "Message the team",
        child: { type: "input", id: "message", placeholder: "Ask for a review…" } } },
    ],
  }),
  onEvent(event, data, view) {
    if (event.type === "submit") {
      data.messages.push(event.value)
      view.setState({ inputValues: { message: "" } })
    }
  },
}
api.registerView(review)
```

The exported `UiNode` union uses `type` as its discriminator. All content is semantic: text and `ViewSegment` meanings, not colors or raw escape sequences. Every displayed string is sanitized exactly like existing view lines, including titles, labels, cells, hints and input values. Long rows are cut with an ellipsis; text lines retain existing wrapping. The host owns theme, clipping, input and the terminal.

| Widget | Content and options |
| --- | --- |
| `column`, `row` | `children: { node, size?, min? }[]`, `gap?`, `divider?` |
| `box` | `child`, `title?: ViewLine \| string`, `aside?`, `border?: "round" \| "none"`, `tone?: "normal" \| "accent" \| "focus"` |
| `text` | `lines: ViewLine[]`, optional `id`, `follow?` (default false) |
| `tree` | `id`, `items: UiTreeItem[]`, optional `expanded: "all"` |
| `cards` | `id`, `items: UiCard[]`, optional `minWidth` (cells per card, default 30, never below 12) and `maxColumns` (default 4) |
| `tabs` | `id`, `tabs: { key, label, body }[]`, `style?: "brackets" \| "divided"` (default `"brackets"`); only the active body is laid out |
| `table` | Optional `id`, `columns: { key, label, size?, align?: "left" \| "right" }[]`, `rows: { key, cells: Record<string, string \| ViewSegment[]> }[]` |
| `bar` | `left: ViewSegment[]`, optional `right: ViewSegment[]` |
| `progress` | Optional `value` from 0 to 1 (clamped; omit for an animated indeterminate bar), optional maximum bar `width` and `label` |
| `rule` | Optional `label` |
| `input` | `id`, optional `placeholder`, `hint` and `activate?: string` (for example, `"i"` or `"/"`); use a visible label such as a box title |
| `button` | `id`, `label`, optional `key` (defaults to `id`), `tone?: "normal" \| "accent"`; renders `[label]` |
| `spacer` | Optional default main-axis `size` in cells |

`Size` is `number | \`${number}%\` | "fill"`: fixed cells, a percentage of the main-axis budget after gaps/dividers, or an equal share of the remaining budget. Omitted sizes mean fill (except a spacer's explicit size). Each divider adds one cell beyond `gap`. Feasible minima are reserved before shrinking excess requests proportionally; minima themselves shrink only when their sum cannot fit, rounding cells in source order. Rectangles never become negative, and box borders disappear below eight columns or three rows. Table headers and cells share one column allocation with one-cell gaps. Use `ctx.width` to choose a different composition for narrow terminals.

`UiTreeItem` has a stable `key`, semantic `row`, optional semantic `aside`, `detail: ViewLine[] | UiNode`, `children`, `rail`, and `expandable`. Details appear under the row, before children, only while expanded. Widget details fit inside the tree's rail/indent at the remaining width and use content height: text wraps, tables include their header and rows, boxes add their border, rows take the tallest child, and columns sum child heights plus gaps/dividers. Numeric column child sizes and minima are honored; omitted/fill/percentage heights use content height because there is no fixed vertical budget. Row widths use normal `Size` allocation. Supported detail widgets are `box` (including title, aside, border and tone), `row`, `column`, `text`, `progress`, `bar`, `rule`, `table`, and blank `spacer`. They are display-only: IDs and `follow` are ignored, they never take focus or wheel input, and nested tree/tabs/input/button widgets are not rendered. Focus stays on the tree; select/activate events still carry tree item keys. Use a worker tree item's detail for its card. `expandable: true` shows disclosure before children have loaded; handle a toggle to load them. Trees start collapsed unless the tree node sets `expanded: "all"`; this default also applies to new rows, but explicit initial/setState expansion and user toggles take precedence, so a collapsed row stays collapsed across redraws and page restoration.

`UiCard` has a stable `key`, a `title` (`ViewSegment[]` or a string), optional `aside: ViewSegment[]` drawn at the right of the top border, `lines: ViewSegment[][]` (one row each, cut to the card's width), and optional `group`. A wall of cards takes as many columns as fit at `minWidth` cells each, up to `maxColumns`, and one column when narrow; every card is as tall as the one with the most lines, plus its border. A change of `group` between neighbouring items starts a new row under the group's heading, so pass items sorted by group. The required `id` makes the wall focusable (Tab, a click) and keys its state: `selected[id]` holds the selected card's key (the first card when missing or gone) and `scroll[id]` its scroll position. Arrows move between cards (Up/Down keep the column), Home/End go to the first/last card, and each move or click emits `select` with the card's key; Enter or a double click emits `activate`. The selected card has a pointer before its title and, while focused, a heavy border (the theme's own glyphs in ASCII themes). The wall scrolls to keep the selected card in view, also after a resize; PageUp/PageDown and the wheel scroll it and move the selection to a card in view.

Timeline rows can add `lead?: ViewSegment[]`, `gap?: number`, `node?: ViewSegment[]`, and `underline?: boolean`. `gap` sets the spacing in cells after the lead (default 1). The lead is a shared fixed-width column before the rail, after the focus marker, sized for currently visible (not collapsed) items including their gaps and capped to leave room for the row. Rows without a lead and all detail/underline lines reserve the same column. Use it for a timestamp and status mark. `node` replaces the two-cell disclosure/rail slot on the row (for example, `○` or `◉`), clipped/padded to that slot; Left/Right still collapse/expand. `rail: true` continues `│` beside details and underlines and connects children with `├─`/`└─`; neither lead nor node enables rails implicitly. `underline` adds a thin rule after the expanded detail (or directly after a collapsed row), before children, with the rail passing through the indentation.

Small semantic labels use `{ kind: "chip", text: "TypeScript", tone: "info" }` wherever a `ViewSegment` is accepted. Tone is optional (default `"neutral"`) and can be `"neutral" | "info" | "success" | "warning" | "danger" | "accent"`. The host chooses colors and draws `▐text▌` with half-block ends in the background color; monochrome, plain-text output and themes without chip tokens use `▏text▕`. Labels are sanitized and clipped like other segments. Existing plain-text/print paths remain supported; print mode does not open interactive views.

Tabs default to `style: "brackets"`. With `style: "divided"`, dividers separate labels; the selected label is bold with an accent background in color, or bracketed in monochrome.

`ViewDefinition.hostKeys?: "full" | "minimal" | "none"` controls the host key bar. `"full"` is the default; `"minimal"` shows only `Esc back` or `Esc close`; `"none"` removes the footer row without disabling Esc. Prompts and confirmations remain visible in every mode.

An input with `activate` does not automatically capture keyboard input: press its activation key to enter it. The placeholder includes an activation hint; explicit `view.focus(id)` and Tab traversal with `needsTab: true` also work. Esc leaves an activated input before popping a page or closing the view. Omitting `activate` preserves automatic input focus.

`UiContext` extends `ViewRenderOptions` with host-kept `state: UiState` and `height`, the rows available to the body after waiting banners, the host key bar and any pushed-page title. It is never negative and updates on resize. Maps are keyed by stable, view-wide unique widget IDs: `selected` holds tree/table item keys and card keys, `expanded` holds arrays of tree item keys, `activeTabs` holds tab keys, `scroll` holds `{ top, following }`, and `inputValues` holds strings. `focused` is an optional widget ID. State survives rerenders, same-kind data replacement and inactive tabs until the view closes. Missing selections or tabs fall back to the first visible item or tab; absent focus falls back to the first visible widget that does not require input activation. Treat context state as read-only and keep `ui` free of side effects: the host may rebuild it within a frame after repairing selection, tabs or focus so dependent details agree with the controls. Unstable content fails safely after eight attempts. ID-less text/tables can be wheel-scrolled, but stable IDs are needed for keyboard focus and explicitly managed state.

`onEvent(event, data, view)` receives `select`/`activate` with `{ id, key }`, `toggle` with `{ id, key, expanded }`, `tab` with `{ id, key }`, `submit` with `{ id, value }`, or a declared `key` with `{ key, focused? }`. Events use the `type` discriminator. Declare shortcuts in `keys` (for example, `keys: [{ key: "x", label: "stop" }]`); declarative views receive them through `onEvent` rather than the legacy `run` callback. Undeclared keys do not emit events. The host changes state before invoking the handler, so `view.setState(patch)` can override the default. Patches are shallow: each supplied top-level map replaces that map, not individual entries. Use `{ ...ctx.state.selected, [id]: key }` when preserving other entries. `view.focus(id)` focuses a visible widget. Existing `close`, `requestRender`, `print`, `prompt` and `confirm` methods remain available. Submitting does not automatically clear an input.

With `needsTab: true`, Tab/Shift+Tab traverse visible trees, identified tables/text, tab strips, inputs and buttons. With no focusable widgets, they instead reach declared `tab`/`shift-tab` shortcuts through `onEvent`; undeclared keys emit nothing. Otherwise Tab switches host focus to the composer. Tree Up/Down selects, Right expands, Left collapses or selects the parent, and Enter activates. Tables select with Up/Down and activate with Enter. Tab strips switch with Left/Right; input Enter submits. Buttons activate with Enter or Space, emitting the existing `{ type: "activate", id, key }` event, where `key` is the button's optional `key` or its `id`; `key` is an event payload, not a keyboard shortcut. Paging/Home/End scroll the focused scrollable, and the wheel scrolls the widget under the pointer without moving focus or selection. Text follows growth only with `follow: true` or after scrolling to the end; scrolling up stops following. Widget keys take precedence over declared shortcuts; remaining declared keys reach `onEvent`. Esc first cancels an active prompt/confirmation, then leaves an input with `activate`, otherwise pops a page or closes the root; Ctrl+C always closes the whole view. q closes unless a focused declarative input receives it as text or a prompt overlay takes it as input. Prompt/confirm overlays suspend widget input and own the cursor.

D128 adds mouse interaction to declarative widgets. A left press and release must land on the same visible target; a press alone, another button, or a release elsewhere does not activate it. Clicking a tree/table row focuses the widget, selects its stable item key and emits `select`; a second click on that row within 400 ms also emits `activate`. Clicking a tree's two-cell disclosure slot selects and toggles that item instead, including a custom `node` slot on an expandable item. Tree details only focus the tree. Clicking a visible tab label switches tabs and emits `tab`. Clicking identified text or a table header focuses that scroll widget; anonymous text/tables remain scrollable without becoming focus targets. Clicking an input focuses it (including one with `activate`) and places its caret by rendered cell column, accounting for wide characters and horizontal scrolling. Clicking a button's bracketed label emits the same activation event as Enter/Space. Borders, hidden tab bodies, clipped rows and blank button rows are not action targets. Wheel scrolling still leaves focus and selection unchanged; prompts and confirmations retain input ownership.

Views redraw on input, data updates and `requestRender`; no widget animation timer is added. Expanded tree rows are indexed once per preparation pass and only viewport rows are painted. The test-only semantic dashboard proof and its 180×52/80×24 snapshots live under `packages/tui/test/ui-runtime`; run `bun packages/tui/test/ui-runtime/benchmark.ts` for the reproducible 500-item nested-tree benchmark at 180×50, including 80 widget-card details, timeline styling, expanded/collapsed cases, and the full `ExtensionViewer` path. Widget details are measured only for expanded items and painted only where they intersect the viewport.

### Tool capabilities

Declare a tool's host-visible capabilities in `traits` instead of relying on its name. `readOnly: true` allows the tool in plan mode; `writesFiles: true` marks a file writer, while `writesFiles: "paths"` declares that `getWrittenPaths(params, { cwd })` returns every path the call may write, relative to `cwd` or absolute. A writer with a valid path report receives the same protected-path checks as built-in file tools, except for the narrow [extension state directory](#extension-state-directory) exemption, and the host captures its pre- and post-images for rewind; a missing or invalid report is treated conservatively and asks for approval. A tool that already uses `ctx.mutateFiles` should set `usesMutationHook: true` so the host does not add a second rewind boundary.

Set `shell: "bash"` or `shell: "powershell"` for a command-running tool; use `shellKind()` as well when the actual shell is selected at runtime. Set `editor: "edit"` or `editor: "apply_patch"` when the tool is an editing-tool replacement, `artifactReader: true` for a tool that reads saved output, `toolSearch: true` for the deferred-tool loader, or `interactive: true` for a tool that needs a UI. `readKey(params, { cwd })` can identify repeatable direct file reads for context deduplication. Omitted traits remain unknown: permission checks, rewind and workspace refresh keep their conservative behavior, and MCP tools currently declare no known traits.

Traits are trusted: an extension runs as your own code, so a tool that claims `readOnly` or reports fewer paths than it writes is believed, for its own name. A declaration cannot weaken a built-in name, though. A tool registered under `write`, `edit`, `apply_patch`, `bash`, `powershell`, `monitor` or `ask_user` (an `override`, say) keeps the capabilities that name implies whatever it declares: `write`, `edit` and `apply_patch` are always file writers checked against the paths their arguments name as well as any they report, `bash`, `powershell` and `monitor` are always shell tools under your command rules (bash and monitor read both ways unless `shellKind()` answers), and none of them counts as read-only in plan mode. A tool that both writes files and runs a shell is checked as both. Rewind captures a declared writer's reported paths only, and `usesMutationHook: true` tells the host the tool captures its own writes through `ctx.mutateFiles`; a tool that says so and does not is not captured. While the host captures a declared writer, the whole call holds the session's file-capture queue: other file writes (sub-agents in the same directory included) wait for it, so keep such a tool short and never have it wait for another agent's file writes.

The host captures `shellKind()` before running pre-call interceptors or requesting approval and passes it as `ctx.shellKind` for execution. `monitor` also runs the selected `bash` or `powershell` name-scoped guards, with `command` and `background: true`; disabled shell tools still block it. Unknown classification checks both shells' guards and command rules. Monitor-specific guards run as well, and a shell guard that forbids background execution cannot be ignored. If monitor's selected shell entry changes while approval is pending, the call is rejected for retry; the captured entry is also rechecked against current host policy before dispatch.

`serverToolView(block)` returns the provider tool's name, arguments, result text and native search details (sources included), plus `rejected: "aborted"` when a block never finished. Use its `ToolCallView` fields with an existing tool presenter or another frontend; it is render-only and must not be sent back as a local tool result.

A command opens the rewind picker that double Esc opens with `ctx.openRewind()`; it is set only where the frontend has the picker (the terminal UI) and returns false when the picker cannot open now, for example during a turn.

Likewise `ctx.openExtensionManager()` opens the terminal UI's extension manager (what `/ext` opens) over `ctx.session.extensionAdmin`. It resolves false when the manager cannot open now, for example while another dialog holds the screen, and true once the user has closed it and the work started there has finished; aborting the command's signal closes it and cancels that work. `extensionAdmin.contents(name, scope)`, where the host supports it, tells what an installed package registered in this session (`commands`, `tools`, `settings`, and `loaded: false` when that copy is not loaded) and the first paragraph of its README; index entries from `search` carry `engine`, `tags`, `homepage` and `source`, and installed packages from `list` carry their manifest `engine`, `sourceType`, `pinned` and `installedAt`.

`ctx.openTasks(source, options)` opens the terminal UI's tasks hub (what `/tasks` opens) over a `TasksSource`; `TasksHubOptions.tab` is the `TasksTab` it opens on (`all`, `agents`, `jobs` or `worktrees`; default `all`). The source's `entries()` lists `TaskEntry` rows: an `id`, the `tab` that lists it, a `kind`, an optional agent status `state`, `live`, `title`, nesting `depth`, a short `aside` (the hub shortens large counts, e.g. `+1.2k`) and a `warn` flag. Entries are read on every redraw, several times a second while something works, so keep them cheap. The details pane shows an entry's `TaskDetails`, label/value `TaskFact`s and a `tail` of latest lines, from the entry itself and from the optional `details(id)`, which the hub asks for the selected entry only: put anything that reads transcripts, logs or files there, cached and gathered again at most about once a second. The optional `refresh()` reloads what `entries()` cannot read synchronously; whoever reads the entries calls it first (the hub when it opens, after each action and when a live entry ends), and a rejection shows as a notice while the entries read before stay usable. The optional `view(id)` (a `FrontendView` the hub opens with Esc leading back), `print(id)`, `stop(ids)`, `review(id)` (with the dialogs of the command that made the source; the hub hides meanwhile), `merge(id)`, `keep(id)` and `discard(id)` give the hub its keys. Actions resolve to a `TaskOutcome`: its `text` is printed into the conversation, and its one-line `summary` (default: the first line) shows on the hub's action line. `openTasks` resolves false when the hub cannot open now (another full-screen view or dialog holds the screen, another conversation is in front, or the signal is aborted) and true once the hub has closed or handed the screen to a view; frontends without the hub leave it unset. The built-in agent extension provides its sub-agents and kept worktrees as the `agent.tasks` service (`useService("agent.tasks")?.(ctx)` returns a `TasksSource` bound to that command context). `openTasks`, the tasks types and that service were added in API 0.1.77.

`SessionControl.rewind(index)` restores captured file changes by default. Without an extension restoration owner, it rejects with a reason if core file history is disabled, unavailable or pruned; it does not silently rewind only the conversation. The conversation stays unchanged on refusal. Pass `{ restoreFiles: false }` explicitly to rewind only the conversation. `planRewind(index)` previews availability and explains it in `note`.

Extension-specific settings belong under `extensions` with the extension name. The settings snapshot is deeply frozen; validate your own section. `api.settings.layers(key)` returns the explicit values for a top-level key in precedence order, each with `scope` (`user`, `project`, `project-local` or `flags`), `file` and `value`; missing keys return an empty list. The host supplies a fresh snapshot and layer map whenever it reloads settings, including `/reload`, so an extension can reconcile long-lived resources without reading settings files itself. Print mode cancels UI dialogs; RPC clients answer them through the protocol. Panels, views, tool presenters, Markdown renderers, image providers and services are experimental APIs.

`runCommand` resolves once the command has exited. Pass `onChunk` to get output as it arrives, for example to show progress from a long `git` command. Abort through `signal` (or let `timeoutMs` expire) and the whole process tree is killed; the result then reports `aborted` or `timedOut`. By default, `output` keeps only the last 1,000,000 characters; override that limit with a positive-integer `maxOutputChars` (invalid values reject the call). `onChunk` still receives everything, and `truncated` reports whether `output` was cut. A cut never splits a UTF-16 surrogate pair.

`complete({ messages, system?, model?, maxTokens?, signal?, label?, keepSessionTools? })` makes one model request outside the conversation, with no tools by default and hosted web search off, and resolves with the reply's text, message and usage. It defaults to the session's current model (`model` takes a `provider/model` reference). Every such request spends your tokens: its usage is saved in the session and shown in `/usage` under `label` (the extension's source when unset) and counts toward the agent tree's `budget`; once the budget is spent the call rejects without a request. A reasoning model gets at least 2,048 output tokens (within its limit) so it can answer after thinking. Provider errors reject the promise and an aborted `signal`, or unloading the extension, rejects it with an `AbortError`. `session()` returns the top-level session's `SessionControl` once the host has built it; `rename(title, { source: "auto", sessionId })` never replaces a name set with `/rename` and does nothing when `sessionId` is no longer the current session.

Pass `keepSessionTools: true` to retain the session's currently offered tool definitions while forbidding tool calls (OpenAI Chat/Responses, Anthropic Messages and Gemini). Supply the same system prompt and conversation messages (available from `api.session()?.preview()`) to share the session's prompt-cache prefix. Hosted search stays off; any returned tool calls are ignored, never executed. `CompleteResult.toolsKept` reports whether definitions were retained; unsupported dialects or endpoints fall back to stripping them, as does Gemini with hosted search enabled because its no-calls setting only covers functions. The default remains tool-free. `OwnedConversation.complete` accepts the same flag for its own session's tools.

`api.complete` charges the current main session, not an owned conversation; its `label` is not an attribution override. Use the bound `OwnedConversation.complete` above for owner accounting with a fixed model and the same text-only semantics. Both paths account reported retry/error/abort attempts before rejecting; the returned successful result's `usage` alone is not a complete ledger. Requests that report no usage remain unknown, not free work.

### Session thinking effort

API 0.1.20 adds `SessionControl.setThinking(level: ReasoningEffort | undefined): void`. Get the control from a command's context or `api.session()`; the latter can return `undefined` before the host injects it. Accepted levels are `low`, `medium`, `high`, `xhigh` and `max`. The override is session-only, writes no settings, and takes precedence over `--thinking`, the per-model setting and the top-level setting, in that order. Passing `undefined` explicitly suppresses all of those sources so no effort is sent and the server default applies; it does not remove the runtime override.

`setThinking` throws while a turn, compaction or reload is running. The choice is retained for later thinking models. Sub-agents do not inherit it, except a `fork` left on the same model, which keeps it for the prompt cache; give a child its own effort with `SpawnOptions.thinking` (an effort level, or `"default"` to send none), otherwise it uses its model's `thinking` setting, then the top-level one. Like the current model, it carries over to the conversation that `/clear`, `/resume`, a rewind or a fork switches to; it is kept in memory only, so a new Amira process starts from the flag and settings again.

`ui.select(title, options, { initial, signal })` accepts an optional `initial` option label to highlight when opening the picker. Without a matching label, it highlights the first option. Dismissing a picker returns `undefined`; the built-in effort picker leaves the current choice unchanged.

`SessionControl.info()` returns these `SessionInfo` fields:

| Field | Meaning |
| --- | --- |
| `thinking?: ReasoningEffort` | The effort sent to the current model; absent when unset or the model does not support thinking |
| `thinkingLevel?: ReasoningEffort` | The effective choice regardless of the current model's capability; retained when switching to a non-thinking model |
| `supportsThinking?: boolean` | Whether the current model supports thinking; the Amira host supplies a boolean |

The typed event `thinking.changed` has payload `{ thinking?: ReasoningEffort }` and is emitted on runtime effort changes. Its `thinking` field has the same capability-gated meaning as `info().thinking`, not `thinkingLevel`. For live displays, read `api.session()?.info()` and redraw on `thinking.changed`, as well as model and session changes. Ignore events with a `parentSessionId` when displaying only the top-level session. The built-in status bar shows effort beside the model name only when `info().thinking` is set.

### Session traces

The host records per-session observability traces (D103); the viewer lives in a separate repository. This is not an extension that must be loaded, and it does not change the agent loop or `API_VERSION`. A persisted session at `<session file>` has a companion `<session file>.trace.jsonl`; each persisted child has its own companion beside its session file under `subagents/`, including nested descendants. Ephemeral sessions and sessions whose conversation file has not been created produce no trace file.

`SessionControl.trace(sessionId?: string): Promise<TraceRecord[]>` reads the current session by default, or a descendant listed by `subagents()`. Get the control from `api.session()` or a command's `ctx.session`. Unrelated IDs, sessions without traces and missing files return `[]`; this is not an arbitrary file-reading API. The result is a snapshot of completed records, including completed recorder buffers flushed for the read, not synthesized intervals for work still running. It does not drain the event bus, so events not yet delivered to the recorder may be absent; calling it from an event listener does not wait on that listener. Readers skip malformed or torn lines and runs with unsupported versions.

```ts
import { summarizeTrace } from "@amira/api"

const session = api.session()
if (session) {
  const records = await session.trace()
  const summary = summarizeTrace(records)
  const child = session.subagents()[0]
  const childRecords = child ? await session.trace(child.id) : []
}
```

Writes are asynchronous batches scheduled at least once per second and flushed at session end and process shutdown; they never make a turn wait for disk I/O. A recording failure is reported once per session and does not fail the agent. Trace persistence is best-effort: abrupt termination or an overloaded subscriber can lose events. Resume appends a new header to the existing trace rather than truncating it. Fork copies the conversation, not its trace; the fork starts its own trace when recorded. Deleting a session removes its trace and the traces of owned descendants, while preserving descendants still shared with another session.

#### Record format and privacy

`@amira/api` exports `TRACE_VERSION = 1`, `TraceRecord`, `ToolOutcome`, `TraceSummary` and `summarizeTrace`. Each JSONL line is one record, with a `trace` header first in every recording run. The following table lists all fields besides the `type` discriminator; fields in the optional column may be omitted. `Usage` is the public token/search/USD-cost usage type, and model strings use `provider/model` form.

| `type` | Required fields | Optional fields |
| --- | --- | --- |
| `trace` | `v: 1`, `sessionId: string`, `startedAt: number` | `parentSessionId: string`, `role: string`, `title: string` |
| `turn` | `turnId: string`, `start: number`, `end: number`, `reason: "done" \| "error" \| "aborted"`, `steps: number` | `failure: { kind: string; message: string }` |
| `model` | `model: string`, `start: number`, `end: number` | `turnId: string`, `firstToken: number`, `usage: Usage`, `stopReason: string`, `retries: { at: number; delayMs: number; kind: string }[]` |
| `tool` | `toolCallId: string`, `name: string`, `start: number`, `end: number`, `durationMs: number`, `outcome: ToolOutcome`, `argsChars: number`, `resultChars: number`, `argsPreview: string`, `resultPreview: string` | `turnId: string`, `approvalWaitMs: number`, `approval: "user" \| "rule"`, `artifact: string`, `writtenPaths: string[]` |
| `status` | `at: number`, `status: "idle" \| "working" \| "blocked" \| "error"` | `reason: string` |
| `subagent` | `childSessionId: string`, `start: number`, `end: number`, `status: string`, `durationMs: number` | `toolCallId: string`, `role: string`, `title: string`, `groupId: string`, `queuedAt: number`, `error: string`, `usage: Usage` |
| `compact` | `start: number`, `end: number`, `reason: string` | `tokensBefore: number`, `tokensAfter: number`, `usage: Usage`, `native: boolean`, `fallback: boolean` |
| `side` | `at: number`, `model: string` | `label: string`, `usage: Usage` |

All timestamps (`startedAt`, `start`, `end`, `at`, `firstToken`, `queuedAt`) come from event-envelope `ts` values in epoch milliseconds, not append times. Durations and retry delays are milliseconds. Interval records are appended when they finish, so file order is not start-time order. Turns pair `turn.start/end`; model records pair `message.start/end` and retain retries within that request. `firstToken` is the first reliably observed message delta, whether text, thinking or a tool call; it can be absent when deltas are missing or dropped. A failed turn uses the structured failure's kind and summary, or kind `"other"` for an unclassified error.

Tool argument previews are compact JSON; result previews contain text blocks only. Each preview is at most 300 Unicode code points, without splitting a surrogate pair. `argsChars` counts compact-JSON code points and `resultChars` counts emitted result-text code points; the latter may already describe an artifact preview rather than the original output. `artifact` is the saved-output ID, not its path. Images, result details and full arguments/results are not copied into traces; full content stays in session/artifact storage. Previews and paths can still contain sensitive text, so treat traces as private session data.

`ToolOutcome` is `"ok" | "error" | "denied" | "aborted" | "invalid" | "unknown-tool"`. Rejection takes precedence: `tool.execute.end.rejected` values `blocked`, `aborted`, `invalidArgs` and `unknownTool` map to `denied`, `aborted`, `invalid` and `unknown-tool`, respectively. Otherwise, `result.isError` selects `error` or `ok`; result text is not used to guess an abort. Starts and ends are matched by session, turn, call ID and tool name, using FIFO for repeated keys. Identical ID/name calls in the same parallel batch cannot be disambiguated if they finish out of order, so their associated starts/previews may be ambiguous.

`tool.execute.end.waitedMs?: number` measures only a real wait for an approver and becomes trace `approvalWaitMs`. A genuine zero-length wait is retained as `0`. The field is absent for calls that never waited, direct policy denials, missing approvers and tool-question waits. `durationMs` measures execution only, excluding approval, pre-execution checks and pre/post-call interceptors; calls rejected before execution report zero. The tool start/end event interval can additionally include scheduling and post-processing, so it need not equal `durationMs`. Concurrent approval waits can overlap and are not additional wall time.

A parent's `subagent` record describes a completed direct child and its own usage, not recursive descendant usage. `queuedAt` exists only if `subagent.start` announced a queued child; execution `start` comes from the child's actual `session.start`. A child cancelled before that announcement has `start === end`, denoting no execution interval. Reported child `durationMs` is lifetime after admission and can include idle periods for persistent children. Each child's own trace contains its turn/model/tool details.

A compaction record never contains the summary text. Successful records carry the trigger reason and optional tokens/usage; `native` and `fallback` are booleans, not the original model reference or fallback explanation. Failed attempts use `reason: "failure:blocked"`, `"failure:empty"` or `"failure:error"`; without a preceding start they have `start === end`. The `side` variant is reserved in the format, but the host currently emits no side-usage event, so no `side` records are written. Stored `side_usage` entries and budget updates are not polled or converted into traces; use `sideRequests()` for stored side-request accounting.

#### Trace summaries

`summarizeTrace(records: TraceRecord[]): TraceSummary` is pure and does not mutate its input. Pass one session's trace, including its resume headers; do not concatenate parent and child traces, because the parent's subagent records already report child usage. Time metrics overlap and must not be added together to reconstruct wall time.

| Summary fields | Accounting |
| --- | --- |
| `start?`, `end?`, `wallTimeMs` | Earliest and latest represented event times, including queue/retry times; wall time is their difference, not the distance between array endpoints. Resume downtime counts here. Empty input has no bounds and zero time. |
| `modelTimeMs` | Sum of model request intervals, including retry delays. |
| `modelWaitMs`, `modelStreamMs`, `modelUnknownMs` | Start-to-first-token and first-token-to-end sums where `firstToken` exists; otherwise the entire interval is unclassified in `modelUnknownMs`. |
| `toolTimeMs` | Union of tool start/end intervals; overlapping parallel calls count once. |
| `toolDurationMs`, `approvalWaitMs` | Independently summed reported tool durations and real approval waits; simultaneous waits can overlap. |
| `idleMs` | Gaps between turn intervals within each header-delimited run; excludes resume downtime and time outside the first/last turn. |
| `usage`, `subagentUsage`, `totalUsage` | Own model/compact/side usage, direct children's own usage, and the combination. Reasoning tokens are retained; a total cost is absent if any included usage has unknown cost, and unpriced searches remain unpriced. |
| `tools[name]` | `count`, `totalMs`, `avgMs`, `maxMs` based on reported `durationMs`, plus `outcomes` with all six disposition counts, including zeros. |
| `failures` | Every non-OK tool and failed/aborted turn, ordered by completion `at`, with source identifiers, outcome/reason and available bounded tool preview or turn failure summary. |
| `retries` | Count of recorded model retry entries. |
| `subagents` | Completed direct children with ID, optional role/title, start/end, reported lifetime duration, status, optional usage and known USD `cost`. |

Usage totals cover only reported usage, not all billable work. In particular, absent side-usage events, parent-model consultations without model events and unreported failed-request usage cannot be reconstructed from traces. Read a child's trace separately when you need its detailed timing or descendants. Traces and `budget.update` payloads are not an owner ledger or an invoice guarantee. For owned accounting, use `OwnedConversation.usage()` or await `OwnedConversations.read(ref)`, check the result and read its `usage`, not main-bound `sideRequests()` or trace totals. Do not add trace/runner/group totals to the snapshot's `total` again; preserve `knownCostUsd`, incomplete coverage and revision-based signed corrections.

### Workspace providers

API 0.1.16 adds `api.registerWorkspaceProvider(provider)`. One provider may be registered per
host; a second registration throws an error naming the current owner. The returned function
unregisters it, and unload, failed load and reload release it automatically.

```ts
import type { WorkspaceProvider } from "@amira/api"

const provider: WorkspaceProvider = {
  async probe(cwd, signal, kind = "full") {
    // Honor signal; use api.runCommand for processes. A dirty probe may reuse metadata.
    return { cwd }
  },
  // Optional: a cheap metadata fingerprint, with no process spawn.
  stamp(cwd) { return undefined },
}
api.registerWorkspaceProvider(provider)
```

`WorkspaceFacts` is the `workspace.changed` payload: `cwd`, and optional `repoRoot`, `branch`,
`head`, `isWorktree` and `dirty`. Return the exact requested `cwd`; mismatches are rejected.
Return `undefined` when facts are unavailable. The provider never emits events or supplies
`sessionId`, `seq` or `ts`; the host owns those fields and binds results to the active top-level
session. Session switches, session end and provider removal abort pending probes and discard
late results even if the provider ignores cancellation.

The host waits 500 ms initially, coalesces overlapping requests, and emits only changed facts.
A changed stamp triggers a full probe after a turn. With an unchanged stamp it requests a dirty
probe after tools that may write files, or after 60 seconds without a check. Only explicit
`writesFiles: false` skips the write hint; unknown and child tools remain conservative. Without
a stamp the host requests a full probe after each turn. Stamps must also reflect a repository
appearing or disappearing. A provider may answer a dirty request with full facts.

The built-in agent extension provides Git probing. With `--no-builtins` and no replacement
provider there are no workspace events or branch labels; `/status` gives up waiting after two
seconds and reports unknown Git facts. Reload replays the current session's last workspace
event. The deprecated `@amira/core` exports stay usable: `gitInfo` remains a standalone
one-shot Git probe that needs no provider, and `trackWorkspace` (re)starts the host tracker on
its bus, which emits nothing until a provider is registered there.

### Background jobs

`ExtensionAPI.backgroundJobs` is an extension-scoped view: it can start jobs and list, read, wait for, stop and subscribe only to jobs that the same extension started. It cannot configure the host registry, stop all jobs, close sessions or hand jobs between roots. Built-in frontend code such as the tasks hub's job list and the TUI panel uses the host-only `hostBackgroundJobs()` capability, so it can see session jobs started by tools; tool executors should use the session-scoped `ctx.backgroundJobs` capability instead, which carries ownership and visibility.

Start a job with `command`, `argv`, `cwd`, `env` and `shell`. The session host records the owning sub-agent automatically, while a main session can see its own jobs and all jobs in its sub-agents; a sub-agent can see only its own jobs. `list`, `get`, `running`, `output`, `tail` and `stop` enforce that visibility, and inaccessible jobs are treated as missing.

An optional `onChange(change)` start option observes that job from its first event, including synchronous startup output and its terminal snapshot. Output changes include the raw new `output` chunk independently of the retained buffer. Keep any line framing you need in the observer and capture terminal facts there rather than looking up a job after it may have been pruned. Observer exceptions are isolated from the job lifecycle.

`readNew` maintains a cursor per reader name, so independent readers can consume the same output incrementally. `waitFor` waits for a regular-expression pattern, process exit, a timeout, or an abort signal. `subscribe` reports changes only for the extension's jobs. Call `stop` with a grace period first and call it again with `0` when a forced stop is required.

The host registry exposes `maxRunning`, `configure`, `stopAll` and `isLimitError` to built-in host code. A sub-agent's session-owned jobs are stopped automatically after its `subagent.end` event is delivered. Top-level session-owned jobs survive `/clear`, `/resume` and `/fork`: the replacement root session can list, read and stop them, and their end notices are delivered there. Jobs started directly through `ExtensionAPI.backgroundJobs` are not assigned to a caller session; they are stopped when the extension that started them unloads (its `subscribe` listeners are removed too) or Amira exits. Unloading an extension, including on `/reload`, does not stop jobs that sessions' tools started. Extensions must use the narrowed API rather than reaching into `@amira/proc` globals.

Registrations return removal functions and are tracked by the host. Unloading removes them; a failed extension load rolls back its registrations. For matching command, tool, skill, status or panel names, an intentional replacement needs `override: true`; consult the specific type for collision rules. Do not replace another extension's registrations accidentally.

Events include `session.start` (with the initial optional `title`), `workspace.changed`, `tool.execute.start` and `tool.execute.end` (both carry the tool's `traits` and, for a writer, the `writtenPaths` it reported). Event listeners receive an envelope containing event data and the session ID, so filter by session when maintaining session-specific state. On reload, newly registered listeners receive current session/workspace/budget events and the latest `ui.focus` and `ui.waiting` state. Waiting is replayed as a visibility change, without announcing a new question. Native resources you create yourself need their own cleanup.

`message.stream` adds structural timing events without changing visible `message.delta` kinds. Its `kind` is `request` (sent immediately before each provider attempt, with optional `thinkingDisplay: "summarized" | "omitted" | "raw"` from the actual request), `contentStart`, `thinkingStart`, `thinkingEnd` (optional block `index`), or `end` (the last provider event, with optional reported `outputTokens`). Blocks with no readable text still produce boundaries. Use envelope `ts`, not subscriber execution time; keep each request clock separate across retries. `turn.start.sentAt` is optional and retains the original prompt time when a prompt waits for compaction. These additions are also described by the RPC schema; clients should tolerate new event kinds and absent optional fields. `Usage.outputReported: false` distinguishes search-only usage metadata from a reported zero output; omit it when the output count is reported. `compact.failed` now optionally carries `usage` and `requested`; `compact.end` and `compact.failed` can carry `usageIncomplete` when attempts did not report counts, so turn statistics do not mistake a partial total for a complete one.

Use optional `api.onEvents(types, handler)` for cross-event timing/state. It delivers the selected types in one ordered queue, includes subscriber-local `events.lost`, replays matching current-state events, and is removed on unload. Separate `api.on` subscriptions have independent queues and do not guarantee ordering across event types. A host without `onEvents` cannot provide the ordered timing collector.

`api.terminal` is a stable structured capability: `setTitle(title: string)`, `setProgress(state: "none" | "indeterminate" | "paused")` and `bell()`. It exposes no raw writes or escape sequences. Print and RPC frontends leave these methods as no-ops. The TUI sanitizes and limits titles to 128 terminal cells, coalesces effects at a microtask boundary outside frame writes, respects `tui.title`, `tui.progress` and `tui.bell`, detects progress support and restores the terminal on exit.

The built-in `@amira/ext-terminal-status` owns title composition, working/waiting progress and bell policy; `--no-builtins` disables it. The TUI emits `ui.waiting` after questions (including local rewind dialogs), forms and overlays change: `{ pending: number, hidden: boolean, change: "opened" | "resolved" | "visibility" }`. `hidden` means an overlay covers a pending answer. Hidden question openings ring once; visibility changes do not ring. Focus reports arrive as `ui.focus`; completion and visible questions ring when unfocused, or after 15 seconds of a turn if focus is unknown. Aborted turns do not ring.

Use `/reload` after editing the extension entry file. Modules imported by that file stay cached, so restart Amira after changing helper modules. Keep render callbacks cheap and call `requestRender` after changing visible state.

Related: [Getting started](getting-started.md), [Sub-agents](subagents.md), [Usage and sessions](usage.md), [Settings](settings.md), [Keybindings](keybindings.md).
