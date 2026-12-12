# Amira

[English](README.md) · [日本語](README.ja.md)

Amira 是用 TypeScript 和 Bun 开发的轻量终端编程 agent。它可以读取和修改项目文件、运行工具、把任务交给子 agent。你可以自行配置模型 provider，在终端中交互使用，也可以通过 print 或 RPC 模式接入脚本。

> 项目仍在开发中。

## 安装

使用一行安装命令安装最新稳定版：

```sh
# macOS / Linux
curl -fsSL https://github.com/CAMB-dev/Amira/releases/latest/download/install.sh | sh
```

```powershell
# Windows (PowerShell)
irm https://github.com/CAMB-dev/Amira/releases/latest/download/install.ps1 | iex
```

该脚本会安装最新稳定版，在 OpenSSL 3 支持 Ed25519 时验证其签名 manifest（否则仅校验 SHA-256）；此后可用已安装的 `amira update` 更新。安装 `next` 渠道版本（最新的候选发布版或 nightly）：

```sh
curl -fsSL https://github.com/CAMB-dev/Amira/releases/latest/download/install.sh | sh -s -- --channel next
```

```powershell
& ([scriptblock]::Create((irm https://github.com/CAMB-dev/Amira/releases/latest/download/install.ps1))) -Channel next
```

或者，使用任一包管理器安装预构建的可执行文件（npm/pnpm 启动器需要 Node.js ≥18；不需要安装 Bun）：

```sh
npm i -g amira
pnpm add -g amira
bun add -g amira
```

安装脚本、支持的平台、签名 manifest、`amira update`、回退和离线开关见[安装与验证](docs/zh/install.md)。只有安装脚本管理的单文件安装会自行更新；包管理器安装使用对应的升级命令。

### 从源码安装

先安装 [Bun](https://bun.sh)，然后在本仓库的本地副本中执行：

```sh
bun install
cd packages/cli
bun link
cd ../..
```

CLI 包提供全局 `amira` 命令；请确认 Bun 的可执行文件目录已加入 PATH。在仓库根目录也可以用 `bun run amira` 启动。

获取最新的候选发布版或 nightly：按上文使用 `--channel next` 安装，或在安装脚本管理的安装上运行 `amira update --channel next`。预发布版本也可从 [GitHub Releases](https://github.com/CAMB-dev/Amira/releases) 下载。本地构建和诊断方法见[构建 Amira](docs/zh/building.md)。

## 第一次使用

交互式 UI 始终使用全屏模式，退出时将对话打印到普通屏幕。需要纯文本输出时，请使用 `amira -p "<prompt>"`。

在项目目录运行 `amira`。输入 `/provider add`，按名称或 ID 搜索 models.dev 目录中的服务商，再确认预填的设置、模型和密钥来源。本地服务、未列出的服务，或离线时无法获取目录的情况，选择 `Custom` 并手动指定协议和服务地址。内置协议包括 `openai-chat`、`openai-responses`、`anthropic-messages` 和 `google-gemini`。使用环境变量存放密钥时，在表单中选择 `Environment variable`，填入变量名（`apiKeyEnv`），并在启动 Amira 的 shell 中设置该变量。然后用 `/model` 选择模型。配置详情见[provider 文档](docs/zh/providers.md)。

输入需求后按 Enter 发送。默认情况下，轮次运行期间 Enter 用于引导，Alt+Enter 把消息排队到下一轮次（Windows 可能使用 Ctrl+Q，以界面提示为准）。Esc 中断当前轮次；若有等待中的消息，会立即发送。连续按两次 Esc 可以回退已保存会话中的消息；回退只改变对话，不恢复文件。输入 `@` 选择文件路径，`$` 选择 skill，`/` 浏览命令；输入框为空时按 `?` 查看快捷键。`/ext` 用于浏览、安装和管理扩展。`/provider` 打开 provider 管理页面；Enter 提供编辑、设置密钥、测试连接和删除操作，Esc 关闭。模型多选列表支持直接输入过滤，Ctrl+A 全选或清空所有匹配过滤条件的选项，Ctrl+X 反选这些选项。

## 文档

- [快速开始](docs/zh/getting-started.md)
- [Provider 与 API 密钥](docs/zh/providers.md)
- [日常使用、会话与自动化](docs/zh/usage.md)
- [子 agent 与 worktree](docs/zh/subagents.md)
- [使用和编写扩展](docs/zh/extensions.md)
- [快捷键](docs/zh/keybindings.md)
- [主题](docs/zh/themes.md)
- [设置参考](docs/zh/settings.md)

## 许可证

Apache License 2.0。见 [LICENSE](LICENSE) 和 [NOTICE](NOTICE)。分发 Amira 或基于 Amira 的产品时，请一并保留 NOTICE 文件。
