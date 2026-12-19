# 设置参考

[English](../settings.md) · [日本語](../ja/settings.md) · [文档首页](../../README.zh-CN.md)

Amira 启动时从 JSON 文件读取设置。所有键都是可选的，没写的键使用下文列出的默认值。

## 设置文件与优先级

| 文件 | 作用范围 |
| --- | --- |
| `~/.amira/settings.json` | 用户设置，对所有项目生效 |
| `<project>/.amira/settings.json` | 项目设置，通常随仓库提交 |
| `<project>/.amira/settings.local.json` | 你在这个项目中的个人设置，通常不提交 |

`<project>` 指启动 Amira 时所在的工作目录（cwd），不是 Git 根目录。主目录/用户作用域没有项目。仓库外的目录如果没有现成的 `.amira` 目录，也视为没有项目。`AMIRA_HOME` 可以更改用户目录：设置后，用户设置文件变为 `$AMIRA_HOME/settings.json`，与 `auth.json`、`keybindings.json`、会话和已安装的包放在一起。

各层按以下顺序叠加，后面的覆盖前面的：内置默认值、用户文件、项目文件、`settings.local.json`，最后是 `--model`、`--disable-tools` 等命令行参数。对象逐键合并；列表和其他值则整体替换，所以项目的 `tools.disabled` 会替换用户的列表，而不是追加。

文件不是合法 JSON，或者某个键的值类型不对，Amira 会报错并停止，错误信息中包含文件和键名。`maxParallelTools` 和 `subagents.maxConcurrent` 是例外：无效值会发出警告并使用默认值。未知的键只会产生警告并被忽略，因此较新版本的设置文件仍能加载。允许使用 `$schema` 键。API 密钥不要写在设置文件里：用 `/provider` 或 `amira provider` 保存（写入 `auth.json`），或者通过 `apiKeyEnv` 指定的环境变量读取。

## 保存模型与思考设置

在交互式会话中，`/model` 打开模型选择器；如果模型支持思考，接着打开思考强度选择器。也可以使用 `/model provider/model` 或 `/thinking`（打开选择器或直接指定档位）。每次模型或思考设置实际改变时，都会将当前的两项设置保存到用户文件（`$AMIRA_HOME/settings.json`，默认为 `~/.amira/settings.json`），有项目时也保存到 `<cwd>/.amira/settings.local.json`。选择当前值或取消选择器不会保存。即使跳过保存或保存失败，更改仍对当前会话生效。

`--model`、`AMIRA_MODEL` 和 `--thinking` 只覆盖单次运行，不会保存为默认设置。如果之后在交互式会话中更改模型或思考设置，就会保存当前的两项设置，包括最初通过参数或环境变量指定的值。print 模式、RPC、子 agent 和扩展发起的更改不会保存这些默认设置。

项目保存位置以 cwd 为准，绝不使用 Git 根目录。在仓库中，`settings.local.json` 必须被 Git 忽略且未被跟踪，否则 Amira 会跳过项目保存，每个会话只警告一次。首次保存时会异步检查 Git 状态，并在该会话中缓存结果：用户文件立即保存，项目文件按更改顺序写入。更改忽略或跟踪规则后，请启动新会话。Amira 不会替你修改忽略文件。仓库外的目录如果已有 `.amira` 目录，可以保存项目设置；没有则只保存用户文件。主目录/用户作用域也只保存用户文件。

已有文件必须是严格的 JSON。无效文件会保持原样并给出警告，不会被覆盖。保存采用原子写入，保留无关设置、格式和键的顺序。向空对象或单行对象添加键时，会使用标准的双空格缩进、多行布局，并保留原有换行符。编辑后的文本会在写入前检查；如果与目标设置不一致，Amira 会改为重写整个对象。

`/thinking default` 将顶层设置保存为 `"thinking": "default"`。这个标记会覆盖之前各层的顶层推理强度设置，不发送明确的强度，沿用服务端默认值；它不会关闭思考。模型单独设置的 `thinking` 仍按原有优先级覆盖顶层设置。

## 系统提示词与个性

用 `personality` 选择模型的回复风格。三种预设都会指出问题。

- `candid`（默认）会表达自己的看法，说明会选哪个方案以及原因。
- `pragmatic` 先说结果，回答简短。
- `friendly` 语气温和，解释更详细。

设为 `"off"` 可省略个性部分。显式指定其他名称时，Amira 依次查找 `<cwd>/.amira/personalities/<name>.md`、`$AMIRA_HOME/personalities/<name>.md`（默认目录为 `~/.amira/personalities/`）和内置预设。找到的第一个文件提供整个个性部分的内容，不另加标题。文件为空则省略此部分。名称必须以 ASCII 字母或数字开头，只能包含 ASCII 字母、数字、`_` 和 `-`。

`systemPrompt.file` 用非空的 UTF-8 文本文件替换内置的 `identity` 部分。环境、项目指令、技能、工具和子 agent 角色均保留。如需同时使用个性部分，请显式设置 `personality`。相对路径从写下它的设置文件所在目录算起（用户文件是 `~/.amira/`，项目文件是项目的 `.amira/`）；`~/` 和 `~\` 指向操作系统的用户主目录，而非 `AMIRA_HOME`。

用户设置文件和 `--system-prompt-file` 可以指向任何文件。项目文件（`.amira/settings.json` 或 `.amira/settings.local.json`）随仓库分发，因此其中的路径在解析链接后也必须位于项目目录内，否则 Amira 会忽略它并给出警告：不能让一个仓库把你自己的文件（例如私钥）放进发给模型服务商的提示词里。

`systemPrompt.append` 把文本作为系统提示词的最后一个内置部分（扩展仍可在其后添加自己的内容）。Amira 会去除首尾空白，跳过空白文本。

Amira 只在启动时读取一次这些设置和文件，本次运行期间保持不变：`/reload` 和 `/clear` 都不会改变它们，子 agent 使用相同的文本。系统提示词是每次请求中被缓存的开头部分，运行中途改动会让服务商按全价重新读取整段对话。之后恢复的会话使用恢复时的设置。

## 快速模式

`fastMode` 为布尔值，默认关闭。在支持的模型和端点上请求快速/优先服务，不改变模型或思考强度。请先使用 `"fastMode": true` 和[快速模式](usage.md#快速模式)中说明的端点/模型预设，不必为每个模型添加覆盖。

`/fast` 切换请求，`/fast on` 和 `/fast off` 明确设置，`/fast status` 报告请求、应用情况、上次实际服务档位或 Claude 速度，以及不可用原因或价格未知提示。模型/provider 不支持时会保留请求，但不应用。交互式更改会将 `fastMode` 保存到上述用户文件和允许写入的项目本地文件；打印模式、RPC 和扩展中的更改不会保存。切换模式可能使提示词缓存失效。

覆盖预设时，设置 `providers.<id>.models[].fast`，或通过 `defaultModel.fast` 设置 provider 级默认值。`false` 禁用；`{ "kind": "anthropic-speed" }` 使用 Claude 速度参数；`{ "kind": "service-tier", "value": "priority" }` 请求服务档位。服务档位还支持 `textOnly`（跳过含图片的请求）和 `responseHeader`（从指定 HTTP 响应头读取实际档位）。仅匹配目录中的模型名不会为任意兼容端点开启支持。

以下是**已有配置**的 provider 的覆盖片段：请使用你的 provider ID 和实际支持的模型 ID。只有使用的所有模型都支持时才设置 provider 级默认值，否则应逐个模型设置 `fast`。DeepInfra 仅应为带有相应支持标签的模型启用优先处理。网关必须确实支持所选请求格式。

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

模型的 `cost.fast` 可选，通过 `input`、`output`、`cacheRead` 和 `cacheWrite` 指定快速档位每百万 token 的美元价格；设置时 `input` 和 `output` 必填。内置溢价目前仅包含已确认的 Claude 快速费率；其他溢价在配置 `cost.fast` 前保持未知。请只填写向 provider 核实过的费率；示例故意不包含未经核实的价格。响应报告快速/优先用量但溢价费率未知时，费用按标准价格估算，并标记价格未知。`/usage` 拆分上报的快速和标准用量，将受影响的金额和总计标为估算，并提示溢价未知。标准价格估算不是精确的快速模式费用。实际档位、归一化速度和价格不确定性属于用量/会话元数据，不是设置键。

## 仅限用户文件的键

项目文件会随你克隆的任何仓库一起出现，所以它不能决定请求和 API 密钥发往何处，不能开启服务端压缩（它会把对话以另一种形式发送到某个地址），也不能决定加载哪些包、信任哪些项目。下列键写在项目文件或 `settings.local.json` 中会被忽略，并给出警告：

- `providers.<id>.baseUrl`、`apiKeyEnv`、`apiKeyEnvFallbacks`、`headers` 和 `compat.compaction`
- `web.search.exa.url`、`web.search.exa.apiKeyEnv`、`web.search.brave.apiKeyEnv`、`web.search.tavily.apiKeyEnv`、`web.search.searxng.url` 和 `web.fetch.allowPrivateNetwork`
- `packages.disabled`、`packages.trustedProjects` 和 `packages.untrustedProjects`
- `mcpTrustedProjects`：只从用户文件读取
- 所有 `subagents.ultra` 键，使仓库无法开启无人值守的大范围扇出
- 高于用户文件（或默认值）的 `subagents.maxDepth` 与 `subagents.maxConcurrent`：项目文件只能调低它们

项目文件仍然可以为 provider 添加模型、模型信息和其他 `compat` 选项，也可以选择模型。

## 示例

添加一个从环境变量读取密钥的 provider；第一个变量未设置或为空时，再尝试第二个：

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

为模型设置上下文窗口和输出上限，适用于模型目录不认识或数据有误的模型。对于用户文件中定义的 provider，项目文件也可以这样设置：

```json
{
  "providers": {
    "my-provider": {
      "models": [{ "id": "my-model", "contextWindow": 200000, "maxOutput": 16384 }]
    }
  }
}
```

通过会转发托管网页搜索和服务端压缩的代理使用这两项功能（默认只在厂商自己的地址上开启）：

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

使用 Brave 搜索，失败时依次退回 Exa 和 SearXNG 实例：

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

更早开始压缩，在占用上下文窗口的 70% 时触发：

```json
{
  "compact": { "threshold": 0.7 }
}
```

快捷键不在这里设置，而是写在用户目录的 `keybindings.json` 中，见[快捷键](keybindings.md)。

<!-- settings:generated:start -->
<!-- Generated by scripts/gen-settings-docs.ts; edit that or its data. -->

## 常规

| 键 | 类型 | 默认值 | 说明 | 仅用户文件 |
| --- | --- | --- | --- | --- |
| `model` | `string` | 无 | 默认模型，格式为 `"provider/model"`。未设置时，Amira 使用恢复的会话上次用的模型；只配置了一个 provider 时则用它的第一个模型。`--model` 和 `AMIRA_MODEL` 只在单次运行中覆盖；交互式 `/model` 的更改会保存模型和思考设置（见[保存模型与思考设置](#保存模型与思考设置)）。 |  |
| `thinking` | `"low" \| "medium" \| "high" \| "xhigh" \| "max" \| "default"` | 无 | 对 `caps.thinking` 为真的模型，设置主对话请求的推理强度。未设置或设为 `"default"` 时沿用服务端默认强度，不会关闭思考。`"default"` 覆盖之前各层的顶层设置。模型的 `thinking` 仍优先于此项，`--thinking` 在单次运行中优先于两者。交互式 `/thinking` 的更改会保存模型和思考设置；`/thinking default` 保存 `"default"`。子 agent 不继承通过 `--thinking` 或 `/thinking` 选中的档位（沿用同一模型的 `fork` 除外）：各自使用自己的设置（见 `agents.<role>.thinking`），其次是所用模型的 `thinking`，最后是此项。标题生成和上下文压缩不发送强度。 |  |
| `personality` | `string` | `"candid"` | 模型的语气，以及它在多大程度上给出自己的看法：内置预设（`"candid"`、`"pragmatic"` 或 `"friendly"`）；`"off"` 表示不加个性段；也可以是 `<cwd>/.amira/personalities/` 或 `~/.amira/personalities/` 中 `<name>.md` 文件的名字，按此顺序查找，先于内置预设。每个预设都仍会指出问题。`--personality` 只在单次运行中覆盖此项。Amira 启动时读取一次（见[系统提示词与个性](#系统提示词与个性)）。 |  |
| `systemPrompt.file` | `string` | 无 | 文本文件的路径，其内容替换系统提示词中内置的 identity 段。此时不再加入默认个性，除非设置了 `personality`。相对路径从写下它的设置文件所在目录算起；`~/` 表示操作系统的主目录。项目文件中的路径（解析链接后）必须位于项目目录内，否则忽略并给出警告。`--system-prompt-file` 只在单次运行中覆盖此项。 |  |
| `systemPrompt.append` | `string` | 无 | 追加为系统提示词最后一个内置段的文本。`--append-system-prompt` 只在单次运行中覆盖此项。Amira 启动时读取一次，因此运行期间提示词不会变化。 |  |
| `fastMode` | `boolean` | 无 | 在支持的模型和端点上请求快速/优先服务；未设置时关闭。交互式 `/fast` 更改会保存；不支持的模型保留偏好但不发送该参数。子 agent 会继承此设置。切换速度可能使提示缓存失效。溢价未知时使用明确标注的标准价格估算。 |  |
| `shell` | `"auto" \| "bash" \| "powershell"` | `"auto"` | Windows 上模型可用的 shell 工具：`"auto"` 同时提供 `bash` 和 `powershell`，`"bash"` 或 `"powershell"` 会隐藏另一个。其他平台只有 `bash`。`--shell` 优先。 |  |
| `tools.disabled` | `string[]` | `[]` | 对模型隐藏的工具名。`--disable-tools` 在单次运行中替换这个列表，`/tools` 只修改当前会话。 |  |
| `maxParallelTools` | `number` | `8` | 同时运行的工具调用数上限。必须是至少为 1 的整数；无效值会发出警告并使用默认值，即使优先级较低的文件中已有有效值。 |  |
| `agent.maxSteps` | `number` | `500` | 主 agent 每轮调用模型的次数上限。使用非负整数；`0` 表示不限制步数。`--max-steps <n>` 在单次运行中覆盖此设置，适用于交互模式和打印模式。子 agent 不会继承。中止、预算限制和上下文错误仍会停止轮次。 |  |
| `backgroundJobs.maxRunning` | `number` | `8` | 同时运行的后台任务数上限（shell 工具以 `background: true` 启动的命令，如开发服务器和文件监视进程）。 |  |
| `backgroundJobs.bufferChars` | `number` | `1000000` | 每个后台任务在内存中保留、供读取的输出字符数，最少 1000。 |  |
| `backgroundJobs.maxLogBytes` | `number` | `52428800` (50 MiB) | 每个后台任务写入日志文件的输出字节数上限。 |  |
| `backgroundJobs.printWaitMs` | `number` | `30000` (30 s) | print 模式等待本次运行启动的顶层后台任务的时长，超时后退出时停止它们。 |  |
| `commandAliases` | `Record<string, string>` | 无 | 斜杠命令别名：`{"ds": "model deepseek/deepseek-flash"}` 让 `/ds` 执行 `/model deepseek/deepseek-flash`，`/ds` 后面输入的内容会追加在末尾。值必须是命令而不是另一个别名；与命令或命令自带的别名重名时，以命令为准。 |  |
| `sessions.autoTitle` | `boolean` | `true` | 第一个轮次结束后，在后台请模型为会话起一个简短标题（设置了 `compact.model` 时用它）。`/rename` 设置的名称始终优先。 |  |
| `updates.auto` | `boolean` | `true` | 在后台检查自管单文件安装，并安装补丁更新，在下次启动时生效。次版本和主版本仅显示提示。包管理器和源码安装不会自行更新。 | 是 |
| `updates.channel` | `"stable" \| "next"` | `"stable"` | 更新检查和 `amira update` 使用的发布渠道：`stable` 稳定版或 `next` 候选发布版。next 渠道构建默认使用 `next`。`--channel` 可为单次命令覆盖此设置。 | 是 |
| `updates.minimumVersion` | `string` | 无 | 允许更新或回退的最低目标版本（SemVer）。回退在更新锁内检查此限制，不能绕过。不会安装低于此版本的发布；运行版本过旧时显示更新提示。不会强制在后台安装次版本或主版本更新。 | 是 |

## Provider 与模型

Amira 没有内置 provider：每个条目都需要 `dialect` 和 `baseUrl`，其中 `baseUrl` 只能写在用户文件里。模型信息依次取自 `models`、models.dev 模型目录、`defaultModel`，最后是内置的兜底值；`caps` 按同样的顺序逐键合并。协议、密钥优先级和 provider 表单见 [Provider 与模型](providers.md)。

| 键 | 类型 | 默认值 | 说明 | 仅用户文件 |
| --- | --- | --- | --- | --- |
| `providers` | `Record<string, object>` | 无 | 以你自定的 ID 为键的 provider；模型写作 `<id>/<model>`。 |  |
| `providers.<id>.dialect` | `string` | 必填 | 协议：`openai-chat`、`openai-responses`、`anthropic-messages` 或 `google-gemini`。 |  |
| `providers.<id>.baseUrl` | `string` | 必填 | 请求发送到的地址。 | 是 |
| `providers.<id>.apiKeyEnv` | `string` | 无 | 存放 API 密钥的环境变量名（不是密钥本身）。环境变量中没有密钥时，使用 `auth.json` 中保存的密钥。 | 是 |
| `providers.<id>.apiKeyEnvFallbacks` | `string[]` | 无 | `apiKeyEnv` 未设置或为空时，按顺序尝试的环境变量。 | 是 |
| `providers.<id>.keySource` | `"auth" \| "env" \| "none"` | 无 | `"auth"` 读取 `auth.json`；`"env"` 只使用 `apiKeyEnv` 和 `apiKeyEnvFallbacks`；`"none"` 不查找 API 密钥。省略时保留旧版行为：先尝试环境变量，再读取 `auth.json`。 | 是 |
| `providers.<id>.headers` | `Record<string, string>` | 无 | 每个请求附带的额外 HTTP 请求头。 | 是 |
| `providers.<id>.compat.maxTokensField` | `"max_tokens" \| "max_completion_tokens"` | `"max_tokens"` | `openai-chat`：携带输出 token 上限的字段。 |  |
| `providers.<id>.compat.webSearch` | `boolean` | 仅在 api.openai.com、Azure OpenAI、api.anthropic.com 和 generativelanguage.googleapis.com 上开启 | `openai-responses`、`anthropic-messages`、`google-gemini`：使用 provider 托管的网页搜索，此时模型不再获得 `web_search` 工具（`web_fetch` 保留）。同时带有 Amira 的工具时，Gemini 需要 Gemini 3 模型。模型的 `caps.webSearch` 优先；`web.nativeSearch: false` 会全局关闭它。 |  |
| `providers.<id>.compat.streamUsage` | `boolean` | `true` | `openai-chat`：在流式响应中请求 token 用量。 |  |
| `providers.<id>.compat.thinking` | `"adaptive" \| "budget"` | `"adaptive"` | `anthropic-messages`：`"adaptive"` 使用自适应思考，可选 effort；`"budget"` 发送 `budget_tokens`，适用于 Claude 4.5 及更早的模型和 DeepSeek 等兼容服务。 |  |
| `providers.<id>.compat.thinkingDisplay` | `"summarized" \| "omitted"` | api.anthropic.com 使用 `"summarized"`；其他地址不发送 | `anthropic-messages`：在 adaptive 和 budget 模式下请求可读的思考摘要（`"summarized"`），或仅含签名、不含文字的块（`"omitted"`）。禁用思考时不发送。兼容服务与代理需显式设置；`models[].compat.thinkingDisplay` 优先。 |  |
| `providers.<id>.compat.compaction` | `"auto" \| "on" \| "off"` | `"auto"` | 服务端（原生）压缩，适用于 `openai-responses` 和 `anthropic-messages`。`"auto"` 只在厂商自己的地址上使用，`"on"` 在任何地址上使用（例如会转发该功能的代理），`"off"` 从不使用。失败时退回文字摘要。 | 是 |
| `providers.<id>.catalogId` | `string \| false` | provider ID（少数有内置映射） | 该 provider 在 models.dev 模型目录中的 ID（与你的 ID 不同时设置）；`false` 表示不使用模型目录。内置映射包括 `gemini` → `google`、`moonshot` → `moonshotai`、`ollama` 和 `lmstudio` → `false` 等。 |  |
| `providers.<id>.tools.edit` | `"edit" \| "apply_patch" \| "both"` | `"edit"` | 该 provider 的模型使用的编辑工具：`"edit"`、`"apply_patch"` 或 `"both"`。`write` 始终可用。见[编辑工具](providers.md#编辑工具)。 |  |
| `providers.<id>.models` | `object[]` | 无 | 你手动描述的模型。列出的模型优先于模型目录。 |  |
| `providers.<id>.models[].id` | `string` | 必填 | 服务端要求的模型 ID。 |  |
| `providers.<id>.models[].dialect` | `string` | 沿用 provider 的设置 | 为该模型单独指定协议。 |  |
| `providers.<id>.models[].contextWindow` | `number` | 取模型目录，否则为 `128000` | 上下文窗口大小（token）。压缩和 `/context` 依据这个值。 |  |
| `providers.<id>.models[].maxOutput` | `number` | 取模型目录，否则为 `8192` | 单次回复的输出 token 上限。 |  |
| `providers.<id>.models[].compat.thinkingDisplay` | `"summarized" \| "omitted"` | 先取 defaultModel，再取 provider 设置 | 该模型的思考显示方式，优先于 provider 设置。未设置时依次取 defaultModel、provider、地址默认值。 |  |
| `providers.<id>.models[].fast` | `object \| false` | 端点/模型预设 | 快速服务请求配置；`false` 禁用预设。Claude 速度参数使用 `{ "kind": "anthropic-speed" }`，兼容服务档位使用 `{ "kind": "service-tier", "value": "priority" }`。仅为支持的端点/模型设置；见[快速模式](#快速模式)。 |  |
| `providers.<id>.models[].fast.kind` | `"anthropic-speed" \| "service-tier"` | 无 | `"anthropic-speed"` 发送 Claude 的 `speed: "fast"`；`"service-tier"` 发送配置的 `service_tier` 值。`fast` 为对象时必填。 |  |
| `providers.<id>.models[].fast.value` | `string` | 无 | 请求的服务档位，通常为 `"priority"`；仅 `"service-tier"` 必填。实际用量以响应为准，不根据此值推断。 |  |
| `providers.<id>.models[].fast.textOnly` | `boolean` | `false` | 仅对纯文本请求应用该服务档位；含图片时不发送。用于 xAI 优先处理。 |  |
| `providers.<id>.models[].fast.responseHeader` | `string` | 无 | 报告实际服务档位的 HTTP 响应头，例如 Google 的 `"x-gemini-service-tier"`；否则读取响应体。 |  |
| `providers.<id>.models[].cost.input` | `number` | 取模型目录 | 每百万输入 token 的价格（美元）；设置 `cost` 时 `input` 和 `output` 必填。 |  |
| `providers.<id>.models[].cost.output` | `number` | 取模型目录 | 每百万输出 token 的价格（美元）。 |  |
| `providers.<id>.models[].cost.cacheRead` | `number` | 取模型目录 | 每百万缓存读取 token 的价格（美元）。 |  |
| `providers.<id>.models[].cost.cacheWrite` | `number` | 取模型目录 | 每百万缓存写入 token 的价格（美元）。 |  |
| `providers.<id>.models[].cost.webSearch` | `number` | 未知 | 每次托管网页搜索的价格（美元）。模型目录不提供搜索费用，不设置时，搜索过的回复费用显示为未知。 |  |
| `providers.<id>.models[].cost.fast.input` | `number` | 取模型目录 | 快速模式每百万输入 token 的价格（美元）；设置 `cost.fast` 时 `input` 和 `output` 必填。仅用于响应确认的快速/优先用量。此项可选：没有经核实的溢价费率时，按标准价格估算，并提示溢价未知。 |  |
| `providers.<id>.models[].cost.fast.output` | `number` | 取模型目录 | 快速模式每百万输出 token 的价格（美元）。 |  |
| `providers.<id>.models[].cost.fast.cacheRead` | `number` | 输入缓存倍率 | 快速模式每百万缓存读取 token 的价格（美元）；否则将标准缓存与输入价格之比应用于快速输入价格。 |  |
| `providers.<id>.models[].cost.fast.cacheWrite` | `number` | 输入缓存倍率 | 快速模式每百万缓存写入 token 的价格（美元）；否则将标准缓存与输入价格之比应用于快速输入价格。 |  |
| `providers.<id>.models[].cost.fast.maxInputTokens` | `number` | 不限，除非预设指定上限 | 这些溢价费率适用的提示 token 数上限。超过时标记溢价未知，并按标准价格估算，不将短上下文费率视为精确费用。 |  |
| `providers.<id>.models[].caps.tools` | `"native" \| "none"` | `"native"` | 模型不支持工具调用时设为 `"none"`。 |  |
| `providers.<id>.models[].caps.images` | `boolean` | `false` | 模型接受图片输入。 |  |
| `providers.<id>.models[].caps.thinking` | `boolean` | `false` | 模型支持推理；`anthropic-messages` 只在设置了这一项时请求思考。 |  |
| `providers.<id>.models[].caps.promptCache` | `boolean` | `false` | 服务端支持提示缓存。 |  |
| `providers.<id>.models[].caps.parallelToolCalls` | `boolean` | `true` | 模型可以在一次回复中调用多个工具。 |  |
| `providers.<id>.models[].caps.webSearch` | `boolean` | 取 `compat.webSearch` | 为该模型启用 provider 托管的网页搜索。 |  |
| `providers.<id>.models[].thinking` | `"low" \| "medium" \| "high" \| "xhigh" \| "max"` | 顶层 `thinking` | 仅针对该模型 ID 的推理强度，对主会话和使用该模型的子 agent 都生效。主会话中 `--thinking` 优先；子 agent 中角色或任务的 `thinking` 优先。 |  |
| `providers.<id>.models[].tools.edit` | `"edit" \| "apply_patch" \| "both"` | 沿用 provider 的 `tools.edit` | 仅针对该模型的编辑工具设置。 |  |
| `providers.<id>.defaultModel` | `object` | 无 | 既不在 `models` 中、模型目录也不认识的模型所用的值：键与 `models[]` 相同，但没有 `id`、`tools` 和 `thinking`。 |  |

## 权限

模型无需询问即可执行的操作，详见[权限](usage.md#权限)。项目文件只能收紧这些设置：它的 `mode` 只在比用户设置更严格时生效，它的 `ask` 和 `deny` 规则总是生效，`allow` 规则则要等项目受信任后（`amira ext trust`）才生效。

| 键 | 类型 | 默认值 | 说明 | 仅用户文件 |
| --- | --- | --- | --- | --- |
| `permissions.mode` | `"plan" \| "edits" \| "auto"` | `"auto"` | `"auto"` 除规则和受保护路径要求的以外，一律不询问直接执行；`"edits"` 修改文件不询问，执行 shell 命令前询问；`"plan"` 为只读。界面中按 Shift+Tab 切换；`--permission-mode` 优先。 |  |
| `permissions.rules` | `object[]` | `[]` | 针对 shell 命令的规则，按每条命令的单词匹配。多条规则匹配时，`deny` 优先于 `ask`，`ask` 优先于 `allow`；`allow` 只表示“不询问”，不会解除模式或受保护路径的限制。 |  |
| `permissions.rules[].command` | `string[]` | 必填 | 命令开头的若干单词，例如 `["git", "push"]`。`allow` 规则必须与命令开头完全一致；`ask` 和 `deny` 规则在中间夹有其他单词时也能匹配，且不区分大小写。 |  |
| `permissions.rules[].decision` | `"allow" \| "ask" \| "deny"` | 必填 | `"allow"` 不询问直接执行，`"ask"` 先询问，`"deny"` 永不执行。 |  |
| `permissions.rules[].reason` | `string` | 无 | 随询问或拒绝一起显示。 |  |

## 压缩与重试

| 键 | 类型 | 默认值 | 说明 | 仅用户文件 |
| --- | --- | --- | --- | --- |
| `compact.threshold` | `number` | `0.8` | 上下文占用达到上下文窗口的这个比例时，自动开始压缩。 |  |
| `compact.model` | `string` | 会话当前的模型 | 用来生成文字摘要的模型，格式为 `"provider/model"`。设置后压缩总是生成文字摘要，不再使用服务端压缩。 |  |
| `compact.layout` | `"tail" \| "recent-user"` | `"tail"` | 服务端压缩检查点的位置：`"tail"` 在检查点之后原样保留最近几个轮次；`"recent-user"` 压缩全部历史，把最近的用户消息（约 64k token 以内）放在检查点之前，与 Codex 的做法相同。文字摘要始终使用 `"tail"`。 |  |
| `retry.attempts` | `number` | `3` | 模型请求失败后，在首次尝试之外的重试次数；`0` 表示不重试。只有尚未收到流式内容时才会重发，因此适用于 provider 错误和首个内容超时。 |  |
| `retry.baseDelayMs` | `number` | `1000` | 第一次重试前的等待时间（毫秒），之后每次翻倍；服务端给出 `Retry-After` 时以它为准。 |  |
| `retry.maxDelayMs` | `number` | `60000` | 需要等待的时间超过这个值时不再等待，直接报告错误。 |  |
| `retry.firstContentTimeoutMs` | `number` | `150000` (150 s) | 等待首个流式内容事件（文字、思考块开始或思考增量、工具调用或托管搜索）的最长时间（毫秒），超时后会重试这次请求。`0` 表示关闭；SSE 保活注释不算内容。 |  |
| `retry.idleTimeoutMs` | `number` | `100000` (100 s) | 首个内容事件之后，流式内容事件之间允许的最长静默时间（毫秒）。超时后回复以超时错误结束并保留已收到的文字；不会重发，因为那样会重复已经显示的内容（只开始了思考、尚未显示任何内容的回复会重试）。输入消息可继续，或按 ↑ 重发。普通打印模式在 stderr 上报告错误，并以非零退出码结束。托管网页搜索进行期间，这个上限至少为 10 分钟。`0` 表示关闭；SSE 保活注释不会重置计时。 |  |
| `retry.nativeCompactionTimeoutMs` | `number` | `300000`（5 分钟） | 服务端压缩的总时限（毫秒），包括所有尝试及重试等待。超时后会中止服务端请求，改为生成文字摘要，并显示提示。`0` 表示关闭此超时；Esc 仍会取消压缩，不生成摘要。 |  |

## 上下文管理

模型请求携带历史中的哪些内容；会话文件始终完整保存。详见[上下文管理](usage.md#上下文管理)。

| 键 | 类型 | 默认值 | 说明 | 仅用户文件 |
| --- | --- | --- | --- | --- |
| `context.outputs.saveAbove` | `number` | `16000` | 超过这个字符数的工具输出（中文、日文、韩文字符每个按四个计）会作为 artifact 完整保存，模型收到的是预览；最少 4000。 |  |
| `context.outputs.previewChars` | `number` | `8000` | 模型收到的预览的字符数；最少 500，且不超过 `saveAbove`。 |  |
| `context.outputs.quotaMB` | `number` | `256` | 每个会话最多保存的 artifact 大小（MB）；超出后输出只保留预览。`/prune` 可以释放空间。 |  |
| `context.dedupeReads` | `boolean` | `true` | 一次 `read` 返回的内容与上下文中仍保留的同一范围的最近一次读取完全相同时，改为发送一条指向它的简短说明。 |  |
| `context.aging.enabled` | `boolean` | `true` | 上下文快满时，在压缩之前把较早的工具结果替换为简短的占位文本。只在 provider 允许改写历史时进行（结果之后没有签名的推理内容）。 |  |
| `context.aging.start` | `number` | `0.7` | 预计下一次请求超过上下文窗口的这个比例时，开始一轮清理。 |  |
| `context.aging.target` | `number` | `0.6` | 一轮清理把上下文降到窗口的这个比例。 |  |
| `context.aging.minSavedTokens` | `number` | `8000` | 一轮清理释放的 token 少于这个数时跳过，以保留提示缓存前缀（窗口较小时，最多取 `start` 与 `target` 之间的空间）。 |  |
| `context.aging.keepTurns` | `number` | `2` | 结果永不清理的最近用户回合数。 |  |
| `context.aging.keepSteps` | `number` | `2` | 在很长的当前回合中，结果永不清理的最近模型步骤数。 |  |
| `context.aging.afterTurns` | `number` | `0` | 实验性：不管上下文压力，也清理早于这么多个用户回合的结果。`0` 表示关闭。 |  |

## 文件回退

文件工具改动的字节内容，供回退时恢复，详见[会话](usage.md)。

| 键 | 类型 | 默认值 | 说明 | 仅用户文件 |
| --- | --- | --- | --- | --- |
| `fileRewind.enabled` | `boolean` | `true` | 记录 `write`、`edit` 和 `apply_patch` 的改动，供回退时恢复。关闭后回退选择器会提示不会恢复文件。 |  |
| `fileRewind.maxFileBytes` | `number` | `10485760` | 可记录的最大文件（改动前或改动后）；启用记录时，超过它的写入会被拒绝。 |  |
| `fileRewind.quotaBytes` | `number` | `268435456` | 每个会话最多保存的去重文件镜像字节数；超出后写入会被拒绝，直到执行 `/rewind-prune`。 |  |

## 网页工具

`web_search` 和 `web_fetch` 工具的设置。要隐藏其中一个工具，把它加入 `tools.disabled`。

| 键 | 类型 | 默认值 | 说明 | 仅用户文件 |
| --- | --- | --- | --- | --- |
| `web.nativeSearch` | `boolean` | `true` | 设为 `false` 时从不使用 provider 托管的网页搜索（`compat.webSearch`），所有模型都使用 `web_search` 工具。 |  |
| `web.search.backend` | `"exa" \| "brave" \| "tavily" \| "searxng"` | `"exa"` | 搜索后端。Exa 托管的 MCP 服务无需密钥。 |  |
| `web.search.fallback` | `("exa" \| "brave" \| "tavily" \| "searxng")[]` | 无 | 前一个后端失败时依次尝试的后端。 |  |
| `web.search.maxResults` | `number` | `8` | 调用未指定数量时返回的结果数；单次调用最多 20 条。 |  |
| `web.search.timeoutMs` | `number` | `20000` | 每个后端的请求超时（毫秒）。 |  |
| `web.search.exa.url` | `string` | `https://mcp.exa.ai/mcp` | Exa MCP 服务地址。 | 是 |
| `web.search.exa.apiKeyEnv` | `string` | 无 | 存放 Exa 密钥的环境变量名；有密钥可提高免费额度的速率限制。 | 是 |
| `web.search.brave.apiKeyEnv` | `string` | `BRAVE_API_KEY` | 存放 Brave Search 密钥的环境变量名。 | 是 |
| `web.search.tavily.apiKeyEnv` | `string` | `TAVILY_API_KEY` | 存放 Tavily 密钥的环境变量名。 | 是 |
| `web.search.tavily.searchDepth` | `"basic" \| "advanced"` | `"basic"` | Tavily 搜索深度：`"basic"` 或 `"advanced"`。 |  |
| `web.search.searxng.url` | `string` | 使用该后端时必填 | 已启用 JSON 格式的 SearXNG 实例地址。 | 是 |
| `web.fetch.maxChars` | `number` | `20000` | 调用未指定时，每次返回的转换后文本字符数。 |  |
| `web.fetch.maxBytes` | `number` | `5242880` (5 MiB) | 读取的文本响应体上限（字节），超出部分被截断。 |  |
| `web.fetch.maxBinaryBytes` | `number` | `52428800` (50 MiB) | 保存到会话输出目录的 PDF 或二进制下载上限。超限时下载失败并删除未完成的文件。没有会话目录的宿主无法保存二进制文件。这些文件不是文本工件：请用其他工具读取；工件配额和 `/prune` 不管理这些文件。 |  |
| `web.fetch.timeoutMs` | `number` | `30000` | 请求超时（毫秒）。 |  |
| `web.fetch.allowPrivateNetwork` | `boolean` | `false` | 允许访问 localhost 和私有网络地址。 | 是 |

## 终端界面

[快捷键](keybindings.md#终端设置)一文对这些设置有更详细的说明。按键本身在 `keybindings.json` 中修改，而不是这里。

| 键 | 类型 | 默认值 | 说明 | 仅用户文件 |
| --- | --- | --- | --- | --- |
| `tui.mode` | `"fullscreen" \| "inline"` | `"fullscreen"` | 已弃用并忽略：交互式 TUI 始终使用全屏模式，退出时将对话打印到普通屏幕。在一个过渡版本内，仍接受 `"inline"` 和 `--inline`，并提示："inline mode was removed; running fullscreen. Use -p for plain output." `--fullscreen` 仍被接受，但不执行任何操作。 |  |
| `tui.margin` | `number` | `1` | 左右留白宽度，单位为字符格（整数 0–12）。窄终端会自动缩小留白，尽可能保留至少 60 列内容。与 `tui.marginRows` 一起设为 `0` 可恢复贴边布局。 |  |
| `tui.marginRows` | `number` | `0` | 标题栏上方和按键提示行下方的空行数（整数 0–2）。终端不足 24 行时自动取消。 |  |
| `tui.theme` | `string` | `"auto"` | 主题名称，或 `"auto"`：Amira 根据终端背景选择配色（无法判断时使用深色）。`"dark"` 和 `"light"` 指定 Amira 配色；`"terminal"` 使用终端自身的 ANSI 颜色。`/theme` 可预览并保存主题。 |  |
| `tui.themeVariant` | `"auto" \| "dark" \| "light"` | `"auto"` | 命名主题的配色版本：`"auto"` 根据终端背景选择；`"dark"` 或 `"light"` 强制指定版本。缺少的版本使用默认 Amira 配色。 |  |
| `tui.shimmer` | `ShimmerEffect` | 主题的动画，否则为 `"soft"` | 活动标签动画：`off`、`soft`、`sharp`、`wide`、`bounce`、`pulse`、`wave` 或 `reveal`。对象只覆盖明确指定的参数；范围与颜色见[微光动画](themes.md#微光动画)。 |  |
| `tui.colorDepth` | `"auto" \| "truecolor" \| "256" \| "16"` | `"auto"` | 颜色深度：`"auto"` 检测终端支持情况；`"truecolor"`、`"256"` 和 `"16"` 手动指定。所有值均为字符串，包括 `"256"` 和 `"16"`。 |  |
| `tui.bell` | `boolean` | `true` | 终端失去焦点时，轮次结束或对话框需要输入，每次等待只响铃一次。焦点未知时，轮次结束从不响铃，仅权限或提问对话框提醒。设为 `false` 可关闭 BEL 响铃；桌面通知由 `tui.notify` 单独控制。 |  |
| `tui.notify` | `"auto" \| "off"` | `"auto"` | `"auto"` 按 `tui.bell` 相同的焦点规则，每次等待发送一次桌面通知：iTerm2/Ghostty 使用 OSC 9，WezTerm 使用 OSC 777，kitty 使用 OSC 99。Windows Terminal 仅使用 BEL/任务栏提醒，不发送桌面通知 OSC。未知终端、dumb 终端及 tmux/screen 不发送通知 OSC。通知仍受终端和操作系统设置限制。`"off"` 关闭桌面通知，不影响响铃。 |  |
| `tui.title` | `boolean` | `true` | 标题设为 `Amira · 会话标题`，无标题时使用当前目录名，并去除 Markdown 标记。`●` 表示运行中；`✓` 表示终端失去焦点期间轮次已结束，终端重新获得焦点后清除；`◆` 表示对话框等待回答或确认，即使终端有焦点也保留，且优先于 `✓`。无标记表示空闲或已查看。等待状态切换和最终状态立即更新，其他运行中的标题每秒最多更新一次。 |  |
| `tui.progress` | `boolean` | `true` | 在标签页和任务栏进度指示器上显示工作状态（OSC 9;4）。 |  |
| `tui.tokenSpeed` | `boolean` | `true` | 在状态栏右侧显示实时 token 速度：`~N tok/s` 根据可见回复文字和工具参数估算，`thinking Ns` 显示思考时长；请求结束后，若有用量报告则改为精确的输出速度。空闲时保留上次速度，空间不足时优先隐藏此项。设为 `false` 可关闭。 |  |
| `tui.clock` | `"auto" \| "12h" \| "24h"` | `"auto"` | 时间戳的小时制：`"auto"` 跟随系统区域设置，`"12h"` 强制 12 小时制（`8:19 PM`），`"24h"` 强制 24 小时制（`20:19`）。`"12h"` 始终使用与英文界面一致的写法，不随区域设置变化。 |  |
| `tui.reflow` | `"auto" \| "on" \| "off"` | `"auto"` | 已弃用并忽略：全屏模式会按当前终端宽度重新绘制对话。 |  |
| `tui.submitWhileWorking` | `"steer" \| "queue"` | `"steer"` | 轮次进行中按 Enter 的行为：`"steer"` 把消息发进正在进行的轮次（引导），`"queue"` 让消息排队到轮次结束后发送。排队键执行另一种行为。 |  |
| `tui.images` | `"auto" \| "on" \| "off"` | `"auto"` | 在回复中显示图片（需安装 `images` 扩展）：`"auto"` 在终端支持时显示，`"on"` 总是显示，`"off"` 从不显示。 |  |
| `tui.shellOutputLines` | `number` | `3` | 成功的 shell 命令在结果下方显示的最后几行输出；`0` 表示不显示。 |  |
| `tui.panelLayout` | `"auto" \| "float" \| "dock" \| "tabbed" \| "sidebar"` | `"auto"` | 实时面板（后台任务、TODO、Swarm、Workflow）的位置：`"float"` 在宽终端（`>=120` 列）把卡片放在输入框右上方，只在对话记录的空白行上显示，否则改为 dock；`"dock"` 在输入框上方用一个细框卡片堆叠显示；`"tabbed"` 在限高卡片中一次显示一个面板，每个面板一个标签（`alt+t` 切到下一个）；`"sidebar"` 在宽终端且面板至少有 6 行时占用右侧全高的一列，否则改为 dock；`"auto"` 在宽终端用 `"float"`，窄终端用 `"tabbed"`。 |  |
| `tui.panelStyle` | `"frame" \| "collapsed"` | `"frame"` | 实时面板的显示方式：`"frame"` 用细框完整显示；`"collapsed"` 折叠为一行摘要（`▸ Todo 2/5 · Tasks ⠋1`），按折叠键（`panels.toggle`，默认 `ctrl+t`）在原位置展开。 |  |

## 子 agent

角色、agent 树和 worktree 合并见[子 agent](subagents.md)。

| 键 | 类型 | 默认值 | 说明 | 仅用户文件 |
| --- | --- | --- | --- | --- |
| `agents` | `Record<string, object>` | 无 | 按角色名配置的子 agent 设置。 |  |
| `agents.<role>.model` | `string` | 取角色文件中的设置，否则沿用父 agent 的模型 | 该角色使用的模型，格式为 `"provider/model"`。任务中指定的模型优先。 |  |
| `agents.<role>.thinking` | `"low" \| "medium" \| "high" \| "xhigh" \| "max" \| "default"` | 取角色文件中的设置，否则取所用模型的 `thinking`，再否则取顶层 `thinking` | 该角色使用的推理强度，仅对 `caps.thinking` 为真的模型生效。`"default"` 不发送强度，沿用服务端默认值。任务中指定的强度优先。不继承父 agent 的强度（沿用同一模型的 `fork` 除外）。 |  |
| `subagents.maxDepth` | `number` | `2` | 子 agent 的最大嵌套深度。项目文件只能调低它。 |  |
| `subagents.maxConcurrent` | `number` | `4` | 整个 agent 树中同时运行的子 agent 数上限，其余的排队等待。必须是至少为 1 的整数；无效值会发出警告并使用默认值，即使优先级较低的文件中已有有效值。项目文件只能调低它。 |  |
| `subagents.background` | `boolean` | `true` | 除非调用另有说明，主会话的 `agent` 工具在后台运行子 agent，结果以消息形式返回。 |  |
| `subagents.ultra.enabled` | `boolean` | `false` | 会话启动时即开启 ultra sub-agents 模式：在下列限制内大范围并行委派。`--ultra-subagents` 优先于此设置；会话中用 `/ultra-subagents` 切换。项目文件不能设置任何 `subagents.ultra` 键。 | 是 |
| `subagents.ultra.maxDepth` | `number` | `3` | ultra sub-agents 模式开启时子 agent 的最大嵌套深度。0 表示不限。这是硬上限，不受提示词影响。 | 是 |
| `subagents.ultra.maxConcurrent` | `number` | `16` | ultra sub-agents 模式开启时整个 agent 树中同时运行的子 agent 数上限，其余的排队等待。0 表示不限。 | 是 |
| `subagents.ultra.maxAgents` | `number` | `50` | ultra sub-agents 模式开启期间整个树（包括扩展启动的）最多可启动的子 agent 数，从开启时起计。达到后拒绝启动新的子 agent。0 表示不限。 | 是 |
| `subagents.ultra.budget.tokens` | `number` | 不限 | ultra sub-agents 模式开启期间整个 agent 树可用的 token 数，从开启时起计。用完后拒绝启动新的子 agent，并停止由该模式启动的子 agent。`budget` 仍然生效，以更严格的为准。 | 是 |
| `subagents.ultra.budget.costUsd` | `number` | 不限 | 同上，按已知价格以美元计算。 | 是 |
| `subagents.ultra.extensions` | `"ask" \| "allow" \| "deny"` | `"ask"` | 扩展请求开启 ultra sub-agents 模式时的处理：`"ask"` 询问你（无人可回答时拒绝，例如 `--print`），`"allow"` 直接开启，`"deny"` 拒绝。扩展随时可以关闭它，但不能设置其限制。 | 是 |
| `budget.tokens` | `number` | 不限 | 整个 agent 树可用的 token 总数，包括输入、输出以及缓存读写。 |  |
| `budget.costUsd` | `number` | 不限 | 整个 agent 树可花费的金额（美元），按已知价格计算。 |  |
| `merge.reviewThreshold.lines` | `number` | 无 | worktree 合并即使没有冲突，改动行数超过这个值时也要审阅。未设置时只审阅有冲突的合并。 |  |
| `merge.reviewThreshold.files` | `number` | 无 | 同上，按改动的文件数计算。 |  |

## MCP 服务器

MCP 扩展依次从工作目录的 `.mcp.json`、用户文件、项目文件和 `settings.local.json` 读取 `mcpServers`，同名条目以后读到的为准。字符串中可以使用 `${VAR}` 和 `${VAR:-default}`。来自项目文件（包括 `.mcp.json`）的服务器，只有在项目目录或其上级目录列在 `mcpTrustedProjects` 中时才受信任；否则其中的 stdio 服务器不会启动，HTTP 服务器拿不到环境变量，也不能替换用户文件中定义的同名服务器。`/reload` 会重新读取这些文件：启动新增的服务器，停止已删除的服务器，重启有改动的服务器，其余服务器保持连接。

| 键 | 类型 | 默认值 | 说明 | 仅用户文件 |
| --- | --- | --- | --- | --- |
| `mcpServers` | `Record<string, Record<string, unknown>>` | 无 | 以名称为键的 MCP 服务器。 |  |
| `mcpServers.<name>.type` | `"stdio" \| "http"` | 设置了 `url` 时为 `"http"`，否则为 `"stdio"` | 传输方式。`"streamable-http"` 和 `"streamableHttp"` 等同于 `"http"`；不支持旧的 `"sse"`。 |  |
| `mcpServers.<name>.command` | `string` | stdio 必填 | 要启动的程序。 |  |
| `mcpServers.<name>.args` | `string[]` | `[]` | 程序参数。 |  |
| `mcpServers.<name>.env` | `Record<string, string>` | 无 | 传给程序的环境变量。 |  |
| `mcpServers.<name>.cwd` | `string` | 无 | 程序的工作目录。 |  |
| `mcpServers.<name>.url` | `string` | http 必填 | 服务器的 streamable HTTP 地址。 |  |
| `mcpServers.<name>.headers` | `Record<string, string>` | 无 | 发给服务器的 HTTP 请求头。 |  |
| `mcpServers.<name>.timeout` | `number` | 无 | 单次工具调用的超时（毫秒）。 |  |
| `mcpServers.<name>.disabled` | `boolean` | `false` | 设为 `true` 时停用该服务器，也会停用之前文件中的同名条目。 |  |
| `mcpTrustedProjects` | `string[]` | `[]` | 允许运行自带 MCP 服务器的项目目录（包括其子目录）。 | 是 |

## 扩展、包与技能

`amira ext` 和 `/ext` 会替你维护 `packages` 下的列表，详见[扩展](extensions.md)。

| 键 | 类型 | 默认值 | 说明 | 仅用户文件 |
| --- | --- | --- | --- | --- |
| `extensions` | `Record<string, Record<string, unknown>>` | 无 | 已安装扩展的设置，以扩展名为键，例如 `{"workflow": {"enabled": "always"}}`。各扩展自行说明并校验自己的部分。 |  |
| `packages.disabled` | `string[]` | `[]` | 不加载的包（用户和项目范围均适用），锁文件中仍保留它们。由 `amira ext disable` 和 `enable` 设置。 | 是 |
| `packages.trustedProjects` | `string[]` | `[]` | 允许加载自带包（`.amira/packages`）的项目目录。 | 是 |
| `packages.untrustedProjects` | `string[]` | `[]` | 你选择不加载其自带包的项目目录。 | 是 |
| `skills.dirs` | `string[]` | 无 | 额外的技能目录，搜索顺序在 `.amira/skills` 和 `~/.amira/skills` 之后、`.agents/skills` 和 `.claude/skills` 之前。`~` 表示用户主目录；相对路径从工作目录算起。 |  |

<!-- settings:generated:end -->

## 微光设置

在 `settings.json` 中使用预设（`"shimmer": "pulse"`）、关闭动画（`"shimmer": "off"`），或覆盖主题的个别参数：

```json
{
  "tui": {
    "shimmer": { "preset": "bounce", "width": 8, "period": 2400 }
  }
}
```

`"shimmer": { "width": 4 }` 会保留主题的样式、周期和颜色。可选颜色接受共享颜色对（`"colors": ["#78dbe2", "#6fb3e8"]`），也可分别指定 `dark`/`light` 颜色对。无效字段逐项回退，数值限制在范围内；每个无效配置块只提示一次。所有参数与合并规则见[微光动画](themes.md#微光动画)。`/theme` 选择器可预览并保存更改；选择 `theme` 时会移除用户覆盖值。命名预设（包括 `soft`）会保存，除非 `soft` 已与当前主题的普通 soft 效果一致。`/reload` 会实时应用这三个主题设置。

已知限制：为微光动画选择 `theme` 无法清除已被 Git 跟踪的项目文件（`.amira/settings.json`）中的覆盖值，因此该覆盖值会在 `/reload` 或重启后再次生效。

相关文档：[快速开始](getting-started.md) · [Provider](providers.md) · [使用说明](usage.md) · [子 agent](subagents.md) · [扩展](extensions.md) · [快捷键](keybindings.md)。
