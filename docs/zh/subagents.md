# 子 agent

[English](../subagents.md) · [日本語](../ja/subagents.md) · [文档首页](../../README.zh-CN.md)

内置 agent 扩展向模型提供 `agent` 工具，用于将任务交给独立的子 agent；需要收取结果时使用 `agent_result`。直接用自然语言要求分工即可，这两个名字是模型工具，不是斜杠命令。

例如：“让一个 explorer 追踪请求处理流程，再让一个 reviewer 检查错误路径。它们工作时，你继续检查测试。” 每个任务应说明目标、相关路径、限制和期望的报告内容。

## 任务、角色与上下文

一次 `agent` 调用可以启动多个任务，每个任务必须有简短标题和完整提示词，也可以指定角色、模型、上下文和隔离方式。不指定角色时，启动可使用父 agent 当前工具的通用子 agent。

| 内置角色 | 用途 |
| --- | --- |
| `explorer` | 只读研究代码库 |
| `coder` | 使用可用工具实现明确的改动 |
| `reviewer` | 只读审查代码正确性 |

explorer 和 reviewer 的工具列表受到限制，指令要求 shell 命令只能读取内容；这些角色并不是操作系统沙盒。所有角色默认共用工作目录，`coder` 也不会自动获得 worktree。

`context` 默认是 `"fresh"`：子 agent 有自己的对话，获得任务、角色和项目指令。如果需要父 agent 的对话内容，使用 `"fork"`。子 agent 会把最终回答和改动情况交给父 agent；使用 fresh 上下文时，应在任务中写清必要信息，不能假定它看过之前的对话。

模型选择优先级为：任务的 `model`、设置中的 `agents.<role>.model`、角色文件的 `model`，最后是父 agent 的模型。参见[设置](settings.md)。

推理强度按同样的顺序选择，并且不继承父 agent 的强度：任务的 `thinking`、设置中的 `agents.<role>.thinking`、角色文件的 `thinking`。都没有时，子 agent 使用所用模型的 `thinking` 设置，其次是顶层的 `thinking` 设置。可用的值为 `low`、`medium`、`high`、`xhigh`、`max` 和 `default`；`default` 不发送强度，沿用服务端默认值。通过 `--thinking` 或 `/thinking` 为主会话选择的强度只对主会话生效。有一个例外：沿用父 agent 模型且没有指定强度的 `fork` 子 agent 保持父 agent 当前的强度，因为换一个强度的请求无法命中 fork 要复用的 prompt 缓存。

### 自定义角色

角色文件为 Markdown，放在用户目录的 `agents/` 或项目的 `.amira/agents/` 中。同名角色依次由项目角色覆盖用户角色，用户角色覆盖内置角色。frontmatter 无效的文件会被报告并跳过。

例如创建 `.amira/agents/test-reviewer.md`：

```markdown
---
name: test-reviewer
description: Review tests for missing cases
tools: [read, grep, glob]
---
Review the tests named in the task. Do not edit files.
Report missing cases with file paths and concrete examples.
```

frontmatter 支持 `name`、`description`、`model`、`thinking`、`tools` 和 `isolation`。名称默认取文件名；`model` 使用 provider/model；`thinking` 为推理强度或 `default`；`tools` 可以是列表或逗号分隔的字符串；`isolation` 为 `none` 或 `worktree`。正文成为角色指令。角色不能重新启用父会话中已禁用的工具。

## 后台运行与限制

默认情况下，主会话的 `agent` 调用立即返回子 agent ID，即使模型要求同步等待也是如此。你可以继续和主 agent 交谈，子 agent 在后台工作。结果自动返回：主轮次仍在运行时，结果会在下一次模型请求前加入；主 agent 空闲时，结果会启动后续轮次。完成时间接近的报告可能合并为一条消息。

主会话采用默认后台模式时，`agent_result` 不会阻塞等待，只报告进度或收取已经完成的结果，每份结果只投递一次。设置 `subagents.background` 为 `false` 后，调用恢复为默认等待，也可在单次调用中使用 `background: true`。子 agent 自己发起的调用默认等待；如果在后台启动任务，通常必须在结束前收取结果，除非它是由扩展管理的持久子 agent。

Esc 只打断主轮次，其后台子 agent 会继续运行。可在[任务中心](usage.md#任务中心)中停止它们：`x` 停止选中的子 agent，`X` 停止当前标签页中所有未结束的任务。手动停止的子 agent 的报告会等待下一条用户消息，不会主动启动新的模型轮次。`/clear`、切换会话和退出会停止已关闭对话的子 agent 及其后台任务；切换会话时，该对话自己的顶层后台任务会转到新会话。[打印和 RPC 模式](usage.md#打印模式)在正常退出前会等待后台结果及其触发的轮次。

默认允许主 agent 下面嵌套两层子 agent，**整个 agent 树**最多同时有四个工作中的子 agent，其余任务排队。用 `subagents.maxDepth` 与 `subagents.maxConcurrent` 修改限制。等待子任务的父 agent 不占工作名额。`budget.tokens` 与 `budget.costUsd` 限制整个 agent 树，包括主 agent；默认不设预算。token 预算包含输入、输出、缓存读取和写入；费用预算依赖上报费用。预算超限会停止仍在运行的子 agent，并拒绝启动新的子 agent。需要更大范围的扇出时，见 [Ultra sub-agents 模式](#ultra-sub-agents-模式)。

子 agent 与父 agent 使用相同的权限模式和规则，并共享你通过“Don't ask again”给出的批准。[权限策略](usage.md#权限)对子 agent 的工具调用提出询问时，问题直接交给你，而不是父 agent 的模型，因此任何 agent 都无法放宽其子 agent 的权限。扩展为子 agent 提出的审批请求仍交给父 agent 的模型决定；问题也先由父 agent 回答，父 agent 可以转交给用户。主会话审批界面见[使用说明](usage.md#工具与审批)。

## Ultra sub-agents 模式

想把一项工作尽可能拆开并行时，用 `/ultra-subagents on` 开启 ultra sub-agents 模式，或用 `--ultra-subagents` 启动 Amira（打印与 RPC 模式同样适用），或在用户设置中设置 `subagents.ultra.enabled`。它默认关闭，以免会话意外花掉大量额度。

开启期间：

- 新启动的子 agent 使用 `subagents.ultra` 的限制而非常规限制：嵌套深度 `maxDepth`（默认 3）、整个树同时工作的 `maxConcurrent`（默认 16），以及自开启时起最多启动 `maxAgents` 个子 agent（默认 50）。各项中 `0` 表示不限。这些是硬上限：无论提示词怎么说，模型都无法突破。扩展启动的子 agent（例如 workflow 或 swarm 成员）同样计入；组自身的上限仍然有效，以更严格的为准。临时的旁支问题子 agent 同样计入。模式开启期间 ultra 限制取代常规限制，即使常规限制更宽松：`subagents.maxConcurrent` 为 32 时，开启期间同时运行 16 个。已在运行的子 agent 不受影响。只有你会重新开始计数：扩展关闭再开启该模式时，沿用你的计数。
- `subagents.ultra.budget`（`tokens` 和/或 `costUsd`）限制自开启起整个树的花费。用完后拒绝启动新的子 agent，并停止由该模式启动的子 agent；开启之前启动的子 agent 继续运行。只有模式开启期间的花费才计入：扩展再次开启时，从上次停下的地方继续计数，中间关闭期间的花费不算。顶层 `budget` 仍然生效，以更严格的为准。未设置 `subagents.ultra.budget` 时，该模式没有自己的上限。
- 通过在对话末尾追加一条消息告知模型，绝不修改系统提示词或工具描述，因此提示缓存保持有效。这条消息随下一次本来就会发生的模型调用一起发送（你的下一条消息，或子 agent 结果触发的轮次），绝不会自行启动轮次。每次调用前 Amira 会检查对话上次被告知的状态，因此在压缩、回退、`/clear` 或 `/resume` 之后，模型会收到一次当前状态。可以再启动子 agent 的子 agent 也会被告知它可以继续委派。
- Amira 会随时提醒你：模式开启时（限制和预算，或说明未设预算以及用哪个键设置），启动的子 agent 数达到 10、25、50、100 及此后每 100 个时，预算用到 80% 时，预算或 `maxAgents` 用尽时，以及模式关闭时（总计）。每条提醒都说明是谁切换的：你、`--ultra-subagents`、设置或某个扩展。打印模式下这些提醒输出到 stderr。
- 在终端界面中，模式开启期间，输入框的下边框会在模型和权限模式之后用主题的强调色显示它：`ultra sub-agents 12/50`，即自开启以来启动的子 agent 数与 `maxAgents` 的对比（`maxAgents` 为 `0` 时只显示数量）。边框较窄时依次缩短为 `ultra sub-agents` 和 `ultra`，绝不会挤掉模型或权限模式。会话中途开启时，主题的 shimmer 会沿这条边框扫过一次（约一秒；`tui.shimmer` 为 off 时没有，启动时就已开启时也没有）。它只出现在主会话的输入框上，模式一关闭就立即消失。

不带参数的 `/ultra-subagents` 显示状态：开或关以及由谁切换、各项限制、自开启以来启动的子 agent 数和花费的 token，以及预算。`/ultra-subagents off` 恢复常规委派，正在运行的子 agent 会正常结束。`/ultra-subagents stop` 关闭模式，停止所有仍在运行或排队的子 agent（包括开启之前启动的），并结束扩展的组（例如正在运行的 workflow），因此之后不会再有新的子 agent 启动；同时报告停止了多少个。

模型无法开启该模式：`/ultra-subagents` 是 Amira 自己的命令，没有任何模型工具能执行斜杠命令。扩展可以请求开启（见[扩展](extensions.md#ultra-sub-agents-模式)）；由 `subagents.ultra.extensions` 决定是询问你（`"ask"`，默认）、直接允许还是拒绝。`subagents.ultra` 的各项只从你的用户设置文件读取，因此项目无法开启无人值守的大范围扇出，也无法放宽其限制。

## 列表与查看器

`/tasks` 打开任务中心，其中列出本会话的子 agent，以及后台任务、监控和保留的 worktree；`/agents` 直接打开其中的 Agents 标签页。按键见[任务中心](usage.md#任务中心)。每个子 agent 的行显示状态、标题和耗时，并缩进在启动它的子 agent 之下；详情窗格还显示角色和模型、token 与费用用量、持久子 agent 的轮次、ID、任务以及回复的最后几行。已结束的子 agent 保留在 Finished 分组中（按 `f` 隐藏）。

在子 agent 上按 Enter 打开其实时查看器，在查看器中按 Esc 返回任务中心；按 `p` 则将其对话记录输出到主对话。这些命令不接受参数。在打印和 RPC 模式下，`/agents` 输出与 `/tasks` 相同的只读摘要（子 agent、后台任务与监控，以及保留的 worktree 及其路径），因为查看器和停止操作需要交互界面。

查看器随子 agent 工作实时更新。←/→ 或 Tab/Shift+Tab 切换子 agent。视图声明 `needsTab: true`，因此 F6（`view.focus`，默认按键 `["f6", "ctrl+tab"]`）在查看器与主输入框之间切换焦点；Tab/Shift+Tab 仍切换子 agent。终端能传递 Ctrl+Tab 时，它也是别名；Windows Terminal 可能截获它，旧式终端可能将其报告为普通 Tab，因此通常优先使用 F6；VS Code 需要下方按键绑定文档中说明的配置。默认焦点提示显示 `f6→input/view`，而不是 Ctrl+Tab。其他焦点操作见[扩展视图](keybindings.md#扩展视图)。`p` 输出当前对话记录；`x` 请求停止当前子 agent，接着 `y` 确认，其他键取消停止。从任务中心打开时，Esc 返回任务中心，否则关闭查看器；`q` 或 Ctrl+C 关闭查看器。主会话有待回答的对话框时，查看器会显示提醒。

### 状态徽标图例

agent 状态徽标使用当前主题的符号，必要时使用 ASCII 替代。工作中的徽标共用宿主的旋转指示器时序和重绘机制，扩展无需自行设置动画定时器。

| 徽标状态 | 含义 | 样式 |
| --- | --- | --- |
| `queued` | 等待工作名额 | 暗淡 |
| `working` | 正在执行一轮任务 | 强调色、旋转动画 |
| `idle` | 持久子 agent 等待下一条消息 | 弱化色 |
| `paused` | 在下一次模型调用前暂停 | 警告色 |
| `done` | 成功完成 | 成功色 |
| `failed` | 因错误结束 | 错误色 |
| `stopped` | 完成前被停止 | 警告色 |

这些是显示状态，不改变生命周期契约。请把完整的 info/result 传给 `@amira/api` 的 `agentStatusState(info)`：`done` 加已定义的提前结束备注（包括空备注、正常停止或轮次上限）显示为 `stopped`。暂停的成员仍占用工作名额，但在显示计数中与 working 分开。折叠树和紧凑组显示实际状态及结果计数；最后一个成员离开后，会话记录仍保留组的最终摘要。扩展可以通过宿主提供的可选 `statusBadge` 辅助函数显示相同的徽标（见[扩展](extensions.md#全屏与停靠视图)）。

## Worktree 与合并

可以要求 agent 对实现任务使用 `isolation: "worktree"`，或在角色中设置 `isolation: worktree`。Amira 基于父 agent 当前已跟踪的文件创建 detached Git worktree，包含已跟踪文件的未提交改动，**不复制未跟踪文件**。如果创建失败，例如不在 Git 仓库中或仓库还没有提交，任务会退回共享目录运行，并在报告中说明。

成功完成的子 agent 会将改动收集为补丁，应用到父 agent 工作区。默认自动应用无冲突补丁，多个合并依次执行；不会在父 agent 分支上创建提交。`merge.reviewThreshold.lines` 和 `merge.reviewThreshold.files` 可要求超过任一阈值的无冲突补丁也进入审查。

冲突时打开 diff 审查，提供以下选项：

- `Apply what fits (.rej files for the rest)`：应用能够匹配的部分，拒绝的部分写入 `.rej` 文件，并保留 worktree。
- `Keep in the worktree`：保留文件和补丁，稍后处理。
- `Discard`：删除子 agent 的 worktree 和改动。

需要审查的无冲突补丁提供 `Merge`，而非部分应用。取消审查或无法回答时会保留 worktree。失败或停止的子 agent 也保留未完成的改动，不自动合并；结果会说明 worktree 与补丁路径。共享目录中的任务直接修改当前目录，没有隔离补丁可供合并。

保留的 worktree 列在任务中心（`/tasks`）的 Worktrees 标签页中；有待审查的 worktree 时也会列在 All 中。按 Enter 查看当前 diff，再选择合并、保留或丢弃；也可以直接在列表中按 `m` 合并、`k` 保留、`d` 丢弃，其中合并和丢弃会先确认。后续合并若有冲突，不会应用任何内容，worktree 继续保留。

保留的 worktree 会参与清理：七天未活动后先公告删除，至少再过一天才删除。清理在当前仓库另一个子 agent 获得 worktree 时执行，并非持续后台运行。选择 `Keep` 会重新开始保留期限，正在使用的 worktree 不参与清理。

## Workflow 与 swarm 扩展

有两个官方扩展基于子 agent 构建。它们不随 Amira 内置，而是放在 [CAMB-dev/amira-extensions](https://github.com/CAMB-dev/amira-extensions) 仓库中，和其他扩展包一样安装（见[扩展](extensions.md)）：

```sh
amira ext install workflow
amira ext install swarm
```

- [workflow](https://github.com/CAMB-dev/amira-extensions/tree/main/extensions/workflow/README.md) 提供 `/workflow` 命令和 `workflow` 工具：用 TypeScript 脚本在后台编排大量子 agent（并行分派、交叉验证、流水线），可以用 `/workflow view` 查看进度，并能根据日志恢复运行。脚本保存在 `.amira/workflows/` 或用户目录的 `workflows/` 下。默认每次运行最多启动 30 个 agent，同时工作的最多 6 个。
- [swarm](https://github.com/CAMB-dev/amira-extensions/tree/main/extensions/swarm/README.md) 提供 `/swarm <goal>` 命令和 `swarm` 工具：几个长期运行的成员通过共享黑板和消息围绕同一目标协作，可以在 `/swarm view` 中观察。未配置预算时，一个 swarm 最多消耗 3,000,000 token。

你可以主动要求使用（`/workflow <task>`、`/swarm <goal>` 或直接在消息里说明），模型也可能在合适时提议。默认情况下，每次启动都会请你确认，并显示计划和限制；在打印模式等无人确认的场景下，模型无法启动它们。只有主会话可以启动。相关设置位于 `extensions.workflow` 和 `extensions.swarm`（`enabled` 可取 `"ask"`、`"always"` 或 `"never"`，另有各自的限制和预算）；这些限制都在上文 agent 树的 `subagents` 和 `budget` 限制之内生效。完整说明见各扩展的 README。

相关文档：[使用说明](usage.md) · [设置](settings.md) · [扩展](extensions.md) · [快捷键](keybindings.md)。
