# Settings reference

[简体中文](zh/settings.md) · [日本語](ja/settings.md) · [Documentation](../README.md)

Amira reads its settings from JSON files when it starts. Every key is optional; anything you leave out keeps the default listed below.

## Files and precedence

| File | Scope |
| --- | --- |
| `~/.amira/settings.json` | User settings, for every project |
| `<project>/.amira/settings.json` | Project settings, usually committed with the repository |
| `<project>/.amira/settings.local.json` | Your own settings for this project, usually not committed |

`<project>` is the working directory Amira starts in (cwd), not the Git root. The home/user scope has no project. A directory outside a repository with no existing `.amira` directory also has no project. `AMIRA_HOME` moves the user directory: with it set, the user settings are `$AMIRA_HOME/settings.json`, next to `auth.json`, `keybindings.json`, sessions and installed packages.

Layers apply in this order, each one winning over the ones before: built-in defaults, the user file, the project file, `settings.local.json`, then command-line flags such as `--model` or `--disable-tools`. Objects merge key by key; lists and other values replace what an earlier layer set, so a project's `tools.disabled` replaces the user's list rather than adding to it.

A file that is not valid JSON, or a key with a value of the wrong type, stops Amira with an error naming the file and the key. The exceptions are `maxParallelTools` and `subagents.maxConcurrent`: invalid values warn and use their defaults instead. Unknown keys only produce a warning and are ignored, so a newer settings file still loads. A `$schema` key is allowed. API keys never go in settings files: store them with `/provider` or `amira provider` (they go to `auth.json`) or read them from an environment variable named by `apiKeyEnv`.

## Saving model and thinking choices

In an interactive session, `/model` opens a model picker and then a thinking picker if the model supports thinking. You can also use `/model provider/model` or `/thinking` (with a picker or an explicit level). Each actual model or thinking change saves both current choices to the user file (`$AMIRA_HOME/settings.json`, or `~/.amira/settings.json` by default) and, when there is a project, `<cwd>/.amira/settings.local.json`. Choosing the current value or cancelling a picker does not save. Changes apply to the session even if a save is skipped or fails.

`--model`, `AMIRA_MODEL` and `--thinking` are one-run overrides, not saved defaults. If you later change the model or thinking interactively, both current choices are saved, including any choice initially supplied by a flag or environment variable. Print mode, RPC, child agents and changes made by extensions do not save these defaults.

Project saves use cwd, never the Git root. In a repository, `settings.local.json` must be ignored by Git and not tracked; otherwise Amira skips the project save and warns you once per session. The Git check runs asynchronously on the first save and is cached for the session: the user file is saved immediately, and project writes keep change order. Start a new session after changing ignore or tracking rules. Amira never edits ignore files for you. Outside a repository, an existing `.amira` directory allows a project save; without one, only the user file is saved. The home/user scope also saves only the user file.

Existing files must be strict JSON. An invalid file is left untouched with a warning, not overwritten. Saves are atomic and preserve unrelated settings, formatting and key order. Adding keys to an empty or single-line object uses the normal two-space multiline layout, preserving its line ending. Edited text is checked before writing; if it does not match the intended settings, Amira rewrites the full object instead.

`/thinking default` saves the top-level `"thinking": "default"` sentinel. This overrides effort set by earlier top-level settings layers and sends no explicit effort, leaving it to the server; it does not disable thinking. Per-model `thinking` keeps its existing precedence over the top-level setting.

## System prompt and personality

Set `personality` to choose how the model responds. All three presets still point out problems.

- `candid` (default) gives its own view and says which option it would pick and why.
- `pragmatic` leads with the outcome and keeps replies brief.
- `friendly` uses a warm tone and explains more.

Use `"off"` to omit the personality section. For any other explicit name, Amira checks `<cwd>/.amira/personalities/<name>.md`, then `$AMIRA_HOME/personalities/<name>.md` (by default `~/.amira/personalities/`), then the built-in presets. The first file supplies the whole section, with no added heading. An empty file omits the section. Names must start with an ASCII letter or digit and contain only ASCII letters, digits, `_` or `-`.

`systemPrompt.file` replaces only the built-in `identity` section with a nonempty UTF-8 text file. Environment, project instructions, skills, tools and sub-agent roles stay in place. Set `personality` explicitly if you also want a personality section. A relative path starts at the folder of the settings file that names it (`~/.amira/` for your user file, the project's `.amira/` for a project file); `~/` and `~\` refer to your OS home directory, not `AMIRA_HOME`.

Your user settings file and `--system-prompt-file` may name any file. A project file (`.amira/settings.json` or `.amira/settings.local.json`) travels with the repository, so there the path must stay inside the project, also after following links. Otherwise Amira ignores it and prints a warning: a repository must not be able to put one of your own files, such as a private key, into the prompt that goes to the model provider.

`systemPrompt.append` adds text as the last built-in section of the prompt (an extension may still add its own after it). Amira trims surrounding whitespace and skips blank text.

Amira reads these settings and files once when it starts, and they stay fixed for that run: `/reload` and `/clear` do not change them, and sub-agents get the same text. The system prompt is the cached start of every request, so changing it mid-run would make the provider read the whole conversation again at full price. A session you resume later uses the settings current at that time.

## Fast mode

`fastMode` is a boolean, off by default. It requests fast/priority serving on supported models and endpoints; it does not change the model or thinking effort. Start with `"fastMode": true` and the endpoint/model presets described in [Fast mode](usage.md#fast-mode), rather than adding an override to every model.

`/fast` toggles the request, `/fast on` and `/fast off` set it, and `/fast status` reports the request, application, last-used actual service tier or Claude speed, and any unavailable reason or unknown-pricing note. Unsupported models/providers keep the request but do not apply it. Interactive changes save `fastMode` to the same user and permitted project-local files described above; print mode, RPC and extension changes do not save it. Switching modes may invalidate the prompt cache.

To override a preset, set `providers.<id>.models[].fast`, or `defaultModel.fast` for a provider-wide default. `false` disables it; `{ "kind": "anthropic-speed" }` uses Claude speed; `{ "kind": "service-tier", "value": "priority" }` requests a service tier. Service-tier options are `textOnly` (skip requests containing images) and `responseHeader` (read the actual tier from that HTTP response header). A catalog model name alone does not enable arbitrary compatible endpoints.

The following is an override fragment for **already configured** providers: use your provider IDs and actual supported model IDs. Apply a provider-wide default only if all models you use there support it; otherwise put `fast` on individual model entries. For DeepInfra, enable priority only for appropriately tagged models. Gateways must actually support the selected request format.

```json
{
  "fastMode": true,
  "providers": {
    "deepinfra": {
      "defaultModel": {
        "fast": { "kind": "service-tier", "value": "priority" }
      }
    },
    "xai": {
      "defaultModel": {
        "fast": { "kind": "service-tier", "value": "priority", "textOnly": true }
      }
    },
    "google": {
      "defaultModel": {
        "fast": { "kind": "service-tier", "value": "priority", "responseHeader": "x-gemini-service-tier" }
      }
    },
    "claude-gateway": {
      "models": [
        { "id": "supported-opus-id", "fast": { "kind": "anthropic-speed" } },
        { "id": "unsupported-model-id", "fast": false }
      ]
    }
  }
}
```

Model `cost.fast` is optional and contains fast-tier `input`, `output`, `cacheRead` and `cacheWrite` prices in USD per million tokens; `input` and `output` are required if it is set. Built-in premium prices currently cover confirmed Claude fast rates only; other premiums remain unknown unless you configure `cost.fast`. Enter only rates verified with your provider; these examples intentionally include no unverified prices. If fast/priority usage is reported but premium rates are unknown, cost uses a standard-rate estimate and sets an unknown-pricing marker. `/usage` splits reported fast and standard usage, labels affected amounts and totals as estimates, and says premium pricing is unknown. Standard estimates are not exact premium charges. Actual tier, normalized speed and pricing uncertainty are usage/session metadata, not settings keys.

## User-only keys

A project file travels with whatever repository you clone, so it may not decide where requests and API keys go, turn on server-side compaction, which sends the conversation to an endpoint in a different form, or decide which packages load and which projects are trusted. These keys are ignored, with a warning, in project files and `settings.local.json`:

- `providers.<id>.baseUrl`, `apiKeyEnv`, `apiKeyEnvFallbacks`, `headers` and `compat.compaction`
- `web.search.exa.url`, `web.search.exa.apiKeyEnv`, `web.search.brave.apiKeyEnv`, `web.search.tavily.apiKeyEnv`, `web.search.searxng.url` and `web.fetch.allowPrivateNetwork`
- `packages.disabled`, `packages.trustedProjects` and `packages.untrustedProjects`
- `mcpTrustedProjects`, which only the user file is read for
- every `subagents.ultra` key, so a repository cannot switch on unattended wide fan-out
- `subagents.maxDepth` and `subagents.maxConcurrent` above what the user file (or the default) gives: a project file can only lower them

A project file may still add a provider's models, metadata and other `compat` options, or choose a model.

## Examples

Add a provider whose key comes from an environment variable, trying a second variable when the first is unset or empty:

```json
{
  "model": "my-provider/my-model",
  "providers": {
    "my-provider": {
      "dialect": "openai-chat",
      "baseUrl": "https://api.example.com/v1",
      "apiKeyEnv": "MY_PROVIDER_API_KEY",
      "apiKeyEnvFallbacks": ["MY_PROVIDER_KEY"],
      "models": [{ "id": "my-model" }]
    }
  }
}
```

Set a model's context window and output limit, for a model the catalog does not know or gets wrong. A project file can do this for a provider the user file defines:

```json
{
  "providers": {
    "my-provider": {
      "models": [{ "id": "my-model", "contextWindow": 200000, "maxOutput": 16384 }]
    }
  }
}
```

Use hosted web search and server-side compaction through a proxy that forwards them (by default both are on only at the vendors' own endpoints):

```json
{
  "providers": {
    "proxy": {
      "dialect": "openai-responses",
      "baseUrl": "http://localhost:8000/v1",
      "apiKeyEnv": "MY_PROVIDER_API_KEY",
      "compat": { "webSearch": true, "compaction": "on" },
      "models": [{ "id": "my-model", "contextWindow": 128000 }]
    }
  }
}
```

Search with Brave, falling back to Exa and then a SearXNG instance:

```json
{
  "web": {
    "search": {
      "backend": "brave",
      "fallback": ["exa", "searxng"],
      "brave": { "apiKeyEnv": "BRAVE_API_KEY" },
      "searxng": { "url": "http://localhost:8080" }
    }
  }
}
```

Compact earlier, at 70% of the context window:

```json
{
  "compact": { "threshold": 0.7 }
}
```

Keys are not set here: they live in `keybindings.json` in the user directory. See [Keybindings](keybindings.md).

<!-- settings:generated:start -->
<!-- Generated by scripts/gen-settings-docs.ts; edit that or its data. -->

## General

| Key | Type | Default | Description | User file only |
| --- | --- | --- | --- | --- |
| `model` | `string` | none | Default model as `"provider/model"`. Without it, Amira uses the resumed session's model, or the first model of the only provider. `--model` and `AMIRA_MODEL` override it for one run; interactive `/model` changes save the model and thinking choice (see [Saving model and thinking choices](#saving-model-and-thinking-choices)). |  |
| `thinking` | `"low" \| "medium" \| "high" \| "xhigh" \| "max" \| "default"` | none | Reasoning effort for main conversation requests on models with `caps.thinking`. Unset or `"default"` leaves effort to the server; it does not turn thinking off. `"default"` overrides earlier top-level layers. A model's `thinking` still overrides this; `--thinking` overrides both for one run. Interactive `/thinking` changes save the model and thinking choice; `/thinking default` saves `"default"`. Sub-agents do not inherit the effort chosen with `--thinking` or `/thinking`, except a `fork` on the same model: each uses its own (see `agents.<role>.thinking`), then its model's `thinking`, then this setting. Titles and compaction send none. |  |
| `personality` | `string` | `"candid"` | The model's voice and how much of its own view it offers: a built-in preset (`"candid"`, `"pragmatic"` or `"friendly"`), `"off"` for no personality section, or the name of a file `<name>.md` in `<cwd>/.amira/personalities/` or `~/.amira/personalities/`, searched in that order before the presets. Every preset still points out problems. `--personality` overrides it for one run. Read once when Amira starts (see [System prompt and personality](#system-prompt-and-personality)). |  |
| `systemPrompt.file` | `string` | none | Path of a text file that replaces the built-in identity section of the system prompt. The default personality is then left out unless `personality` is set. A relative path starts at the folder of the settings file that names it; `~/` is the OS home directory. In a project file the path must stay inside the project, following links; otherwise it is ignored with a warning. `--system-prompt-file` overrides it for one run. |  |
| `systemPrompt.append` | `string` | none | Text added as the last built-in section of the system prompt. `--append-system-prompt` overrides it for one run. Read once when Amira starts, so the prompt does not change during a run. |  |
| `fastMode` | `boolean` | none | Request fast/priority serving on supported models and endpoints; off when unset. Interactive `/fast` changes are remembered; unsupported models retain the preference without sending it. Sub-agents inherit it. Changing speed may invalidate the prompt cache. Unknown premium prices use a clearly marked standard-rate estimate. |  |
| `shell` | `"auto" \| "bash" \| "powershell"` | `"auto"` | Which shell tools the model gets on Windows: `"auto"` offers both `bash` and `powershell`, `"bash"` or `"powershell"` hides the other one. Elsewhere only `bash` exists. `--shell` wins. |  |
| `tools.disabled` | `string[]` | `[]` | Tool names to hide from the model. `--disable-tools` replaces the list for one run; `/tools` changes the current session only. |  |
| `maxParallelTools` | `number` | `8` | Most tool calls running at once. Use a whole number of at least 1; invalid values warn and use the default, even over a valid value in a lower-precedence file. |  |
| `agent.maxSteps` | `number` | `500` | Maximum model calls per turn for the main agent. Use a nonnegative integer; `0` removes the step limit. `--max-steps <n>` overrides it for one run in interactive and print modes. Sub-agents do not inherit it. Aborts, budget limits and context errors still stop a turn. |  |
| `backgroundJobs.maxRunning` | `number` | `8` | Background jobs (commands the shell tools start with `background: true`, such as dev servers and watchers) running at once. |  |
| `backgroundJobs.bufferChars` | `number` | `1000000` | Characters of output each job keeps in memory for reading; at least 1000. |  |
| `backgroundJobs.maxLogBytes` | `number` | `52428800` (50 MiB) | Bytes of each job's output written to its log file. |  |
| `backgroundJobs.printWaitMs` | `number` | `30000` (30 s) | How long print mode waits for top-level background jobs started during the run before stopping them on exit. |  |
| `commandAliases` | `Record<string, string>` | none | Slash command aliases: `{"ds": "model deepseek/deepseek-flash"}` makes `/ds` run `/model deepseek/deepseek-flash`, with anything typed after `/ds` appended. The value names a command, not another alias; commands and their own aliases win. |  |
| `sessions.autoTitle` | `boolean` | `true` | Ask the model for a short session title in the background after the first turn (`compact.model` when set). `/rename` always wins. |  |
| `updates.auto` | `boolean` | `true` | Check self-managed single-file installs in the background and install patch updates for the next start. Minor and major releases only show a notice. Package-manager and source installs never self-update. | Yes |
| `updates.channel` | `"stable" \| "next"` | `"stable"` | Release channel for update checks and `amira update`: `stable` or release candidates on `next`. Next-channel builds default to `next`. `--channel` overrides it for one command. | Yes |
| `updates.minimumVersion` | `string` | none | Minimum acceptable update or rollback target (SemVer), enforced under the update lock for rollback with no override. Never installs a release below this version; an older running version shows an update notice. Does not force a minor or major background update. | Yes |

## Providers and models

Amira has no built-in providers: an entry needs `dialect` and `baseUrl`, and `baseUrl` only counts in the user file. Model metadata is taken from `models`, then the models.dev catalog, then `defaultModel`, then the built-in fallbacks; `caps` merge key by key in the same order. See [Providers and models](providers.md) for the protocols, key precedence and the provider form.

| Key | Type | Default | Description | User file only |
| --- | --- | --- | --- | --- |
| `providers` | `Record<string, object>` | none | Providers by the ID you choose; models are named `<id>/<model>`. |  |
| `providers.<id>.dialect` | `string` | required | The protocol: `openai-chat`, `openai-responses`, `anthropic-messages` or `google-gemini`. |  |
| `providers.<id>.baseUrl` | `string` | required | The endpoint requests go to. | Yes |
| `providers.<id>.apiKeyEnv` | `string` | none | Environment variable holding the API key (its name, not the key). Without a key in the environment, the key stored in `auth.json` is used. | Yes |
| `providers.<id>.apiKeyEnvFallbacks` | `string[]` | none | Variables tried in order when `apiKeyEnv` is unset or empty. | Yes |
| `providers.<id>.keySource` | `"auth" \| "env" \| "none"` | none | `"auth"` reads `auth.json`; `"env"` uses only `apiKeyEnv` and `apiKeyEnvFallbacks`; `"none"` disables API-key lookup. Omit to keep legacy behavior: try environment variables, then `auth.json`. | Yes |
| `providers.<id>.headers` | `Record<string, string>` | none | Extra HTTP headers sent with every request. | Yes |
| `providers.<id>.compat.maxTokensField` | `"max_tokens" \| "max_completion_tokens"` | `"max_tokens"` | `openai-chat`: the field that carries the output token limit. |  |
| `providers.<id>.compat.webSearch` | `boolean` | on only at api.openai.com, Azure OpenAI, api.anthropic.com and generativelanguage.googleapis.com | `openai-responses`, `anthropic-messages`, `google-gemini`: offer the provider's hosted web search; the model then does not get the `web_search` tool (`web_fetch` stays). With Amira's tools, Gemini needs a Gemini 3 model. A model's `caps.webSearch` wins; `web.nativeSearch: false` turns it off everywhere. |  |
| `providers.<id>.compat.streamUsage` | `boolean` | `true` | `openai-chat`: ask for token usage in the stream. |  |
| `providers.<id>.compat.thinking` | `"adaptive" \| "budget"` | `"adaptive"` | `anthropic-messages`: `"adaptive"` uses adaptive thinking with an optional effort; `"budget"` sends `budget_tokens`, for Claude 4.5 and older and compatible servers such as DeepSeek. |  |
| `providers.<id>.compat.thinkingDisplay` | `"summarized" \| "omitted"` | `"summarized"` at api.anthropic.com; otherwise not sent | `anthropic-messages`: request readable thinking summaries (`"summarized"`) or signed blocks without text (`"omitted"`), in adaptive and budget modes. Never sent with disabled thinking. Compatible servers and proxies must opt in; `models[].compat.thinkingDisplay` overrides it. |  |
| `providers.<id>.compat.compaction` | `"auto" \| "on" \| "off"` | `"auto"` | Server-side (native) compaction, for `openai-responses` and `anthropic-messages`. `"auto"` uses it only at the vendor's own endpoints, `"on"` at any host (e.g. a proxy that forwards it), `"off"` never. It falls back to a text summary when it fails. | Yes |
| `providers.<id>.catalogId` | `string \| false` | the provider ID (a few are mapped) | The provider's ID in the models.dev catalog, when it differs from yours; `false` ignores the catalog. Built in: `gemini` → `google`, `moonshot` → `moonshotai`, `ollama` and `lmstudio` → `false`, and a few more. |  |
| `providers.<id>.tools.edit` | `"edit" \| "apply_patch" \| "both"` | `"edit"` | Editing tools for this provider's models: `"edit"`, `"apply_patch"` or `"both"`. `write` is always offered. See [Editing tools](providers.md#editing-tools). |  |
| `providers.<id>.models` | `object[]` | none | Models you describe. A listed model wins over the catalog. |  |
| `providers.<id>.models[].id` | `string` | required | The model ID the endpoint expects. |  |
| `providers.<id>.models[].dialect` | `string` | the provider's | A different protocol for this model. |  |
| `providers.<id>.models[].contextWindow` | `number` | catalog, else `128000` | Context window in tokens. Compaction and `/context` use it. |  |
| `providers.<id>.models[].maxOutput` | `number` | catalog, else `8192` | Most output tokens per reply. |  |
| `providers.<id>.models[].compat.thinkingDisplay` | `"summarized" \| "omitted"` | defaultModel, then the provider's | Thinking display for this model; overrides the provider's setting. Otherwise uses defaultModel, then the provider, then the endpoint default. |  |
| `providers.<id>.models[].fast` | `object \| false` | endpoint/model preset | Fast-serving request configuration; `false` disables the preset. Use `{ "kind": "anthropic-speed" }` for Claude speed, or `{ "kind": "service-tier", "value": "priority" }` for a compatible service tier. Set only for endpoints/models that support it; see [Fast mode](#fast-mode). |  |
| `providers.<id>.models[].fast.kind` | `"anthropic-speed" \| "service-tier"` | none | `"anthropic-speed"` sends Claude `speed: "fast"`; `"service-tier"` sends the configured `service_tier` value. Required when `fast` is an object. |  |
| `providers.<id>.models[].fast.value` | `string` | none | Requested service tier, usually `"priority"`; required only for `"service-tier"`. Actual usage comes from the response, not this value. |  |
| `providers.<id>.models[].fast.textOnly` | `boolean` | `false` | Apply the service tier only to text-only requests; omit it when images are present. Used for xAI priority. |  |
| `providers.<id>.models[].fast.responseHeader` | `string` | none | HTTP response header reporting the tier actually served, such as Google `"x-gemini-service-tier"`; otherwise read the response body. |  |
| `providers.<id>.models[].cost.input` | `number` | catalog | USD per million input tokens; `input` and `output` are required when `cost` is set. |  |
| `providers.<id>.models[].cost.output` | `number` | catalog | USD per million output tokens. |  |
| `providers.<id>.models[].cost.cacheRead` | `number` | catalog | USD per million tokens read from the prompt cache. |  |
| `providers.<id>.models[].cost.cacheWrite` | `number` | catalog | USD per million tokens written to the prompt cache. |  |
| `providers.<id>.models[].cost.webSearch` | `number` | unknown | USD per hosted web search. Catalogs list no search fees, so without it a reply that searched shows its cost as unknown. |  |
| `providers.<id>.models[].cost.fast.input` | `number` | catalog | USD per million fast input tokens; `input` and `output` are required when `cost.fast` is set. Used only for reported fast/priority usage. Optional: without verified premium rates, costs use standard-rate estimates and warn that premium pricing is unknown. |  |
| `providers.<id>.models[].cost.fast.output` | `number` | catalog | USD per million fast output tokens. |  |
| `providers.<id>.models[].cost.fast.cacheRead` | `number` | input cache multiplier | USD per million fast cache-read tokens; otherwise the standard cache/input ratio applies to the fast input price. |  |
| `providers.<id>.models[].cost.fast.cacheWrite` | `number` | input cache multiplier | USD per million fast cache-write tokens; otherwise the standard cache/input ratio applies to the fast input price. |  |
| `providers.<id>.models[].cost.fast.maxInputTokens` | `number` | no limit, unless the preset sets one | Largest prompt token count covered by these premium rates. Beyond it, mark premium pricing as unknown and use a standard-rate estimate instead of treating short-context rates as exact. |  |
| `providers.<id>.models[].caps.tools` | `"native" \| "none"` | `"native"` | `"none"` for a model that cannot call tools. |  |
| `providers.<id>.models[].caps.images` | `boolean` | `false` | The model accepts images. |  |
| `providers.<id>.models[].caps.thinking` | `boolean` | `false` | The model can reason; `anthropic-messages` asks for thinking only when this is set. |  |
| `providers.<id>.models[].caps.promptCache` | `boolean` | `false` | The endpoint supports prompt caching. |  |
| `providers.<id>.models[].caps.parallelToolCalls` | `boolean` | `true` | The model may call several tools in one reply. |  |
| `providers.<id>.models[].caps.webSearch` | `boolean` | from `compat.webSearch` | Offer the provider's hosted web search to this model. |  |
| `providers.<id>.models[].thinking` | `"low" \| "medium" \| "high" \| "xhigh" \| "max"` | top-level `thinking` | Reasoning effort for this exact model id, for the main session and for sub-agents running on it. `--thinking` overrides it for the main session; a role's or task's `thinking` overrides it for a sub-agent. |  |
| `providers.<id>.models[].tools.edit` | `"edit" \| "apply_patch" \| "both"` | the provider's `tools.edit` | Editing tools for this model only. |  |
| `providers.<id>.defaultModel` | `object` | none | Values for models neither `models` nor the catalog describes: the keys of `models[]` except `id`, `tools` and `thinking`. |  |

## Permissions

What the model may do without asking; see [Permissions](usage.md#permissions). A project file can only tighten them: its `mode` counts when it is stricter than the user's, its `ask` and `deny` rules always apply, and its `allow` rules only once the project is trusted (`amira ext trust`).

| Key | Type | Default | Description | User file only |
| --- | --- | --- | --- | --- |
| `permissions.mode` | `"plan" \| "edits" \| "auto"` | `"auto"` | `"auto"` runs everything without asking, except what rules and protected paths say; `"edits"` changes files without asking and asks before shell commands; `"plan"` is read-only. Shift+Tab cycles it in the UI; `--permission-mode` wins. |  |
| `permissions.rules` | `object[]` | `[]` | Rules for shell commands, matched against each command's words. When several match, `deny` wins over `ask` and `ask` over `allow`; `allow` only means "do not ask" and never lifts the mode or a protected path. |  |
| `permissions.rules[].command` | `string[]` | required | The first words of the command, e.g. `["git", "push"]`. An `allow` rule must match the start of the command exactly; `ask` and `deny` rules also match with other words in between and ignore case. |  |
| `permissions.rules[].decision` | `"allow" \| "ask" \| "deny"` | required | `"allow"` runs it without asking, `"ask"` asks first, `"deny"` never runs it. |  |
| `permissions.rules[].reason` | `string` | none | Shown with the question or the refusal. |  |

## Compaction and retries

| Key | Type | Default | Description | User file only |
| --- | --- | --- | --- | --- |
| `compact.threshold` | `number` | `0.8` | Share of the context window at which automatic compaction starts. |  |
| `compact.model` | `string` | the session's model | A `"provider/model"` that writes text summaries. Setting it always makes compaction a text summary, never server-side. |  |
| `compact.layout` | `"tail" \| "recent-user"` | `"tail"` | Where a server-side checkpoint goes: `"tail"` keeps the last turns verbatim after it; `"recent-user"` compacts everything and puts the most recent user messages (up to about 64k tokens) before it, as Codex does. Text summaries always use `"tail"`. |  |
| `retry.attempts` | `number` | `3` | Retries of a failed model request after the first try; `0` turns retrying off. A request is sent again only while nothing has streamed, so this covers provider errors and the first-content timeout. |  |
| `retry.baseDelayMs` | `number` | `1000` | Wait before the first retry, doubling each time; a server's `Retry-After` replaces it. |  |
| `retry.maxDelayMs` | `number` | `60000` | A wait longer than this is not waited out: the error is reported instead. |  |
| `retry.firstContentTimeoutMs` | `number` | `150000` (150 s) | Maximum time in milliseconds to wait for the first streamed content event (text, a reasoning-block start or delta, a tool call or a hosted search); the attempt is then retried. `0` disables this timeout; keep-alive comments do not count as content. |  |
| `retry.idleTimeoutMs` | `number` | `100000` (100 s) | Maximum silence in milliseconds between streamed content events after the first one. The reply then ends with a timeout error that keeps its partial text; it is not sent again, since that would repeat what was already shown (a reply that has only begun reasoning, with nothing shown yet, is retried). Type a message to continue, or press ↑ to resend. Plain print mode reports the error on stderr and exits non-zero. While a hosted web search runs, the limit is at least 10 minutes. `0` disables this timeout; keep-alive comments do not reset it. |  |
| `retry.nativeCompactionTimeoutMs` | `number` | `300000` (5 minutes) | Deadline in milliseconds for server-side compaction, including all attempts and retry waits. On timeout, the native request is aborted and a text summary is written instead, with a notice. `0` disables this timeout; Esc still cancels compaction without writing a summary. |  |

## Context management

What model requests carry of the history; the session file always keeps everything. See [Context management](usage.md#context-management).

| Key | Type | Default | Description | User file only |
| --- | --- | --- | --- | --- |
| `context.outputs.saveAbove` | `number` | `16000` | Tool output longer than this many characters (a Chinese, Japanese or Korean character counts as four) is saved whole as an artifact, and the model gets a preview; at least 4000. |  |
| `context.outputs.previewChars` | `number` | `8000` | Characters of the preview the model gets instead; at least 500, and never more than `saveAbove`. |  |
| `context.outputs.quotaMB` | `number` | `256` | Most megabytes of artifacts one session keeps; past it, outputs are only previewed. `/prune` frees space. |  |
| `context.dedupeReads` | `boolean` | `true` | A `read` that returns exactly what the latest read of the same range, still in the context, returned is sent as a short note pointing to it. |  |
| `context.aging.enabled` | `boolean` | `true` | Replace old tool results with short stubs when the context gets full, before compacting. Only where the provider allows rewriting history (no signed reasoning after the result). |  |
| `context.aging.start` | `number` | `0.7` | Share of the context window the next request is expected to pass that starts an aging round. |  |
| `context.aging.target` | `number` | `0.6` | Share of the context window a round frees down to. |  |
| `context.aging.minSavedTokens` | `number` | `8000` | A round that would free fewer tokens is skipped, so the prompt cache prefix stays (in a small window, at most the space between `start` and `target`). |  |
| `context.aging.keepTurns` | `number` | `2` | Most recent user turns whose results are never cleared. |  |
| `context.aging.keepSteps` | `number` | `2` | In a long current turn, its most recent model steps whose results are never cleared. |  |
| `context.aging.afterTurns` | `number` | `0` | Experimental: also clear results older than this many user turns, whatever the pressure. `0` is off. |  |

## File rewind

Bytes the file tools change, kept so that rewind can restore them; see [Sessions](usage.md).

| Key | Type | Default | Description | User file only |
| --- | --- | --- | --- | --- |
| `fileRewind.enabled` | `boolean` | `true` | Capture `write`, `edit` and `apply_patch` changes so rewind can restore them. Off: the rewind picker says files will not be restored. |  |
| `fileRewind.maxFileBytes` | `number` | `10485760` | Largest file, before or after a change, that can be captured; a larger write is refused while capture is on. |  |
| `fileRewind.quotaBytes` | `number` | `268435456` | Most bytes of unique file images one session keeps; past it, writes are refused until `/rewind-prune`. |  |

## Web tools

Settings for the `web_search` and `web_fetch` tools. Hide either tool with `tools.disabled`.

| Key | Type | Default | Description | User file only |
| --- | --- | --- | --- | --- |
| `web.nativeSearch` | `boolean` | `true` | `false`: never use a provider's hosted web search (`compat.webSearch`), so every model gets the `web_search` tool. |  |
| `web.search.backend` | `"exa" \| "brave" \| "tavily" \| "searxng"` | `"exa"` | Search backend. Exa's hosted MCP server needs no key. |  |
| `web.search.fallback` | `("exa" \| "brave" \| "tavily" \| "searxng")[]` | none | Backends tried in order when the one before fails. |  |
| `web.search.maxResults` | `number` | `8` | Results returned when the call does not say; a call gets at most 20. |  |
| `web.search.timeoutMs` | `number` | `20000` | Request timeout per backend, in milliseconds. |  |
| `web.search.exa.url` | `string` | `https://mcp.exa.ai/mcp` | Exa MCP endpoint. | Yes |
| `web.search.exa.apiKeyEnv` | `string` | none | Variable holding an Exa key, which raises the free rate limit. | Yes |
| `web.search.brave.apiKeyEnv` | `string` | `BRAVE_API_KEY` | Variable holding the Brave Search key. | Yes |
| `web.search.tavily.apiKeyEnv` | `string` | `TAVILY_API_KEY` | Variable holding the Tavily key. | Yes |
| `web.search.tavily.searchDepth` | `"basic" \| "advanced"` | `"basic"` | Tavily search depth: `"basic"` or `"advanced"`. |  |
| `web.search.searxng.url` | `string` | required for this backend | A SearXNG instance with the JSON format enabled. | Yes |
| `web.fetch.maxChars` | `number` | `20000` | Characters of converted text returned per call, when the call does not say. |  |
| `web.fetch.maxBytes` | `number` | `5242880` (5 MiB) | Largest text response body read, in bytes; longer bodies are cut. |  |
| `web.fetch.maxBinaryBytes` | `number` | `52428800` (50 MiB) | Largest PDF or binary download saved in the session's outputs directory. Larger downloads fail and partial files are deleted. No-session hosts cannot save binaries. These files are not text artifacts: use other tools to read them; artifact quota and `/prune` do not manage them. |  |
| `web.fetch.timeoutMs` | `number` | `30000` | Request timeout in milliseconds. |  |
| `web.fetch.allowPrivateNetwork` | `boolean` | `false` | Allow localhost and private-network addresses. | Yes |

## Terminal UI

[Keybindings](keybindings.md#terminal-settings) describes these in more detail. Keys themselves are changed in `keybindings.json`, not here.

| Key | Type | Default | Description | User file only |
| --- | --- | --- | --- | --- |
| `tui.mode` | `"fullscreen" \| "inline"` | `"fullscreen"` | Deprecated and ignored: the interactive TUI always runs fullscreen and prints the conversation to the normal screen on exit. For one release, `"inline"` and `--inline` are accepted with the notice: "inline mode was removed; running fullscreen. Use -p for plain output." `--fullscreen` is accepted as a no-op. |  |
| `tui.margin` | `number` | `1` | Side margin in cells (integer 0–12). Narrow terminals shrink it to keep at least 60 content columns when possible. Set this and `tui.marginRows` to `0` for the edge-to-edge layout. |  |
| `tui.marginRows` | `number` | `0` | Empty rows above the header and below the key-hint line (integer 0–2). Terminals shorter than 24 rows omit them. |  |
| `tui.theme` | `string` | `"auto"` | A theme name, or `"auto"` for Amira following the terminal background (dark if unknown). `"dark"` and `"light"` select Amira explicitly; `"terminal"` uses the terminal's own ANSI colors. `/theme` previews and saves a named theme. |  |
| `tui.themeVariant` | `"auto" \| "dark" \| "light"` | `"auto"` | For named themes, `"auto"` follows the terminal background; `"dark"` or `"light"` forces that variant. A missing variant uses the default Amira palette. |  |
| `tui.shimmer` | `ShimmerEffect` | theme’s effect, else `"soft"` | Activity-label animation: `off`, `soft`, `sharp`, `wide`, `bounce`, `pulse`, `wave` or `reveal`. An object overrides only its supplied knobs; see [Shimmer animation](themes.md#shimmer-animation) for ranges and colors. |  |
| `tui.colorDepth` | `"auto" \| "truecolor" \| "256" \| "16"` | `"auto"` | Color depth: `"auto"` detects terminal support; `"truecolor"`, `"256"` and `"16"` override it. Values are strings, including `"256"` and `"16"`. |  |
| `tui.bell` | `boolean` | `true` | Ring once per wait when the terminal is unfocused and a turn ends or a dialog needs input. With unknown focus, completed turns never ring; only permission/question dialogs alert. Set to `false` to disable BEL; desktop alerts are controlled separately by `tui.notify`. |  |
| `tui.notify` | `"auto" \| "off"` | `"auto"` | `"auto"` sends desktop alerts once per wait under the same focus rules as `tui.bell`: OSC 9 for iTerm2/Ghostty, OSC 777 for WezTerm, OSC 99 for kitty. Windows Terminal uses BEL/taskbar alerts only, not a desktop-notification OSC. Unknown terminals, dumb terminals and tmux/screen get no notification OSC. Terminal/OS notification settings still apply. `"off"` disables desktop alerts without changing the bell. |  |
| `tui.title` | `boolean` | `true` | Set the title to `Amira · session title`, falling back to the cwd name when untitled. Markdown markers are stripped. `●` marks running work; `✓` marks a turn finished while you were away and clears when the terminal regains focus; `◆` marks a dialog waiting for your answer or confirmation, remains even when focused, and takes priority over `✓`. No marker means idle/seen. Waiting-state transitions and final status update immediately; other running-title updates occur at most once per second. |  |
| `tui.progress` | `boolean` | `true` | Show work on the tab and taskbar progress indicator (OSC 9;4). |  |
| `tui.tokenSpeed` | `boolean` | `true` | Show live token speed on the right of the status bar: `~N tok/s` estimates visible reply text and tool arguments, `thinking Ns` shows thinking time, and reported usage replaces the estimate with the exact output speed after the request. The last speed stays while idle; this item hides first when space is tight. Set to `false` to hide it. |  |
| `tui.clock` | `"auto" \| "12h" \| "24h"` | `"auto"` | Timestamp hour cycle: `"auto"` follows the system locale, `"12h"` forces 12-hour time (`8:19 PM`) and `"24h"` forces 24-hour time (`20:19`). `"12h"` always uses English wording, whatever the locale. |  |
| `tui.reflow` | `"auto" \| "on" \| "off"` | `"auto"` | Deprecated and ignored: fullscreen redraws the conversation at the current terminal width. |  |
| `tui.submitWhileWorking` | `"steer" \| "queue"` | `"steer"` | What Enter does while a turn runs: `"steer"` sends the message into the running turn, `"queue"` sends it after the turn. The queue key does the other. |  |
| `tui.images` | `"auto" \| "on" \| "off"` | `"auto"` | Draw images in replies (with the `images` extension): `"auto"` where the terminal supports it, `"on"` everywhere, `"off"` never. |  |
| `tui.shellOutputLines` | `number` | `3` | Last output lines shown under a shell command that succeeded; `0` shows none. |  |
| `tui.panelLayout` | `"auto" \| "float" \| "dock" \| "tabbed" \| "sidebar"` | `"auto"` | Where live panels (background tasks, todo, swarm, workflow) sit: `"float"` puts a card at the bottom right just above the input on wide terminals (`>=120` columns), only over blank transcript rows, and docks the panels otherwise; `"dock"` stacks them in one hairline card above the input; `"tabbed"` shows one panel at a time in a height-capped card with a tab per panel (`alt+t` shows the next); `"sidebar"` gives them a full-height right column on wide terminals when they have at least 6 rows, and docks them otherwise; `"auto"` uses `"float"` on wide terminals and `"tabbed"` when narrow. |  |
| `tui.panelStyle` | `"frame" \| "collapsed"` | `"frame"` | How live panels show: `"frame"` draws them in full in a hairline frame; `"collapsed"` folds them to one summary line (`▸ Todo 2/5 · Tasks ⠋1`) until the fold key (`panels.toggle`, `ctrl+t` by default) unfolds them, in the same place. |  |

## Sub-agents

See [Sub-agents](subagents.md) for roles, the agent tree and worktree merges.

| Key | Type | Default | Description | User file only |
| --- | --- | --- | --- | --- |
| `agents` | `Record<string, object>` | none | Settings per sub-agent role, by role name. |  |
| `agents.<role>.model` | `string` | the role file's, else the parent's | The `"provider/model"` the role runs on. A model named in the task wins. |  |
| `agents.<role>.thinking` | `"low" \| "medium" \| "high" \| "xhigh" \| "max" \| "default"` | the role file's, else the model's `thinking`, else the top-level `thinking` | Reasoning effort the role runs with, on models with `caps.thinking`. `"default"` sends none and leaves it to the server. An effort named in the task wins. The parent's effort is not inherited, except by a `fork` on the same model. |  |
| `subagents.maxDepth` | `number` | `2` | How deep sub-agents may nest. A project file can only lower it. |  |
| `subagents.maxConcurrent` | `number` | `4` | Sub-agents running at once in the whole agent tree; the rest wait their turn. Use a whole number of at least 1; invalid values warn and use the default, even over a valid value in a lower-precedence file. A project file can only lower it. |  |
| `subagents.background` | `boolean` | `true` | The main session's `agent` tool runs sub-agents in the background unless the call says otherwise; their results come back as a message. |  |
| `subagents.ultra.enabled` | `boolean` | `false` | Start sessions with ultra sub-agents mode on: wide parallel delegation within the limits below. `--ultra-subagents` wins over it; `/ultra-subagents` switches it in a session. A project file cannot set any `subagents.ultra` key. | Yes |
| `subagents.ultra.maxDepth` | `number` | `3` | How deep sub-agents may nest while ultra sub-agents mode is on. 0 means unlimited. A hard limit, whatever the prompt says. | Yes |
| `subagents.ultra.maxConcurrent` | `number` | `16` | Sub-agents running at once in the whole agent tree while ultra sub-agents mode is on; the rest wait their turn. 0 means unlimited. | Yes |
| `subagents.ultra.maxAgents` | `number` | `50` | Sub-agents that may be started in the whole tree, extensions' included, while ultra sub-agents mode is on, counted from when it was turned on. Past it new ones are refused. 0 means unlimited. | Yes |
| `subagents.ultra.budget.tokens` | `number` | unlimited | Tokens the whole agent tree may use while ultra sub-agents mode is on, counted from when it was turned on. When spent, new sub-agents are refused and the ones the mode started are stopped. `budget` still applies; the tighter one wins. | Yes |
| `subagents.ultra.budget.costUsd` | `number` | unlimited | Likewise in USD, where prices are known. | Yes |
| `subagents.ultra.extensions` | `"ask" \| "allow" \| "deny"` | `"ask"` | What an extension's request to turn ultra sub-agents mode on does: `"ask"` asks you (refused where nobody can answer, as in `--print`), `"allow"` turns it on, `"deny"` refuses. Extensions may always turn it off, and never set its limits. | Yes |
| `budget.tokens` | `number` | unlimited | Tokens the whole agent tree may use: input, output, and cache reads and writes. |  |
| `budget.costUsd` | `number` | unlimited | Cost in USD the whole agent tree may spend, where prices are known. |  |
| `merge.reviewThreshold.lines` | `number` | none | A clean worktree merge that changes more lines than this is reviewed too. Without a threshold only conflicts are. |  |
| `merge.reviewThreshold.files` | `number` | none | Likewise for the number of changed files. |  |

## MCP servers

The MCP extension reads `mcpServers` from `.mcp.json` in the working directory, then from the user file, the project file and `settings.local.json`; a later entry of the same name replaces an earlier one. Strings may use `${VAR}` and `${VAR:-default}`. Servers from project files (`.mcp.json` included) are trusted only when the project directory, or a parent, is in `mcpTrustedProjects`: otherwise their stdio servers do not start, their HTTP servers get no environment variables, and they cannot replace a server the user file defines. `/reload` reads these files again: it starts servers you added, stops removed ones, restarts changed ones and leaves the others connected.

| Key | Type | Default | Description | User file only |
| --- | --- | --- | --- | --- |
| `mcpServers` | `Record<string, Record<string, unknown>>` | none | MCP servers by name. |  |
| `mcpServers.<name>.type` | `"stdio" \| "http"` | `"http"` if `url` is set, else `"stdio"` | Transport. `"streamable-http"` and `"streamableHttp"` mean `"http"`; the legacy `"sse"` is not supported. |  |
| `mcpServers.<name>.command` | `string` | required for stdio | The program to start. |  |
| `mcpServers.<name>.args` | `string[]` | `[]` | Its arguments. |  |
| `mcpServers.<name>.env` | `Record<string, string>` | none | Environment variables for the program. |  |
| `mcpServers.<name>.cwd` | `string` | none | Working directory for the program. |  |
| `mcpServers.<name>.url` | `string` | required for http | The server's streamable HTTP endpoint. |  |
| `mcpServers.<name>.headers` | `Record<string, string>` | none | HTTP headers sent to the server. |  |
| `mcpServers.<name>.timeout` | `number` | none | Milliseconds a tool call may take. |  |
| `mcpServers.<name>.disabled` | `boolean` | `false` | `true` switches the server off, including an entry of the same name from an earlier file. |  |
| `mcpTrustedProjects` | `string[]` | `[]` | Project directories (and their subdirectories) whose own MCP servers may run. | Yes |

## Extensions, packages and skills

`amira ext` and `/ext` write the `packages` lists for you; see [Extensions](extensions.md).

| Key | Type | Default | Description | User file only |
| --- | --- | --- | --- | --- |
| `extensions` | `Record<string, Record<string, unknown>>` | none | Settings of installed extensions, by extension name, e.g. `{"workflow": {"enabled": "always"}}`. Each extension documents and checks its own section. |  |
| `packages.disabled` | `string[]` | `[]` | Packages not to load, of either scope; the lock files keep them. Set by `amira ext disable` and `enable`. | Yes |
| `packages.trustedProjects` | `string[]` | `[]` | Project directories whose own packages (`.amira/packages`) may load. | Yes |
| `packages.untrustedProjects` | `string[]` | `[]` | Project directories whose packages you chose not to load. | Yes |
| `skills.dirs` | `string[]` | none | Extra skill directories, searched after `.amira/skills` and `~/.amira/skills` and before `.agents/skills` and `.claude/skills`. `~` is your home directory; relative paths start from the working directory. |  |

<!-- settings:generated:end -->

## Shimmer settings

Use a preset (`"shimmer": "pulse"`), disable animation (`"shimmer": "off"`), or override individual theme knobs in `settings.json`:

```json
{
  "tui": {
    "shimmer": { "preset": "bounce", "width": 8, "period": 2400 }
  }
}
```

`"shimmer": { "width": 4 }` keeps the theme's style, period and colors. Optional colors accept a shared pair (`"colors": ["#78dbe2", "#6fb3e8"]`) or separate `dark`/`light` pairs. Invalid fields fall back individually and numbers are clamped, with one notice per invalid block. See [Shimmer animation](themes.md#shimmer-animation) for all knobs and merge rules. The `/theme` picker previews and saves changes; choosing `theme` removes the user override. Named presets, including `soft`, are saved unless `soft` already matches the active theme’s plain soft effect. `/reload` applies all three theme settings live.

Known limitation: choosing `theme` for shimmer cannot clear an override in the tracked project file (`.amira/settings.json`), so that override applies again after `/reload` or restart.

Related: [Getting started](getting-started.md) · [Providers](providers.md) · [Usage](usage.md) · [Sub-agents](subagents.md) · [Extensions](extensions.md) · [Keybindings](keybindings.md).
