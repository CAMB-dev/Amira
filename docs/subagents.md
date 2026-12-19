# Sub-agents

[简体中文](zh/subagents.md) · [日本語](ja/subagents.md) · [Documentation](../README.md)

The bundled agent extension gives the model an `agent` tool for delegating tasks to separate agents and an `agent_result` tool for collecting results when needed. You ask for delegation in ordinary language; these are model tools, not slash commands.

For example: “Ask an explorer to trace the request handler and a reviewer to inspect the error paths. Continue checking the tests while they work.” Give each task a clear goal, relevant paths, constraints and the desired report.

## Tasks, roles and context

One `agent` call can start multiple tasks. Each needs a short title and complete prompt. A task can specify a role, model, context and isolation. Omitting the role starts a general agent with the parent's available tools.

| Built-in role | Purpose |
| --- | --- |
| `explorer` | Read-only research across the codebase |
| `coder` | Implement a clearly specified change with the available tools |
| `reviewer` | Read-only review for correctness problems |

Explorer and reviewer roles have a restricted tool list and instructions to use shell tools only for read-only commands. They are not operating-system sandboxes. By default, all roles work in the shared directory; even `coder` does not automatically get a worktree.

The default `context` is `"fresh"`: the child receives its task, role and project instructions, with its own conversation. Use `"fork"` when it needs the parent's conversation as well. A child reports its final answer and changes back to its parent. Do not rely on it having seen unmentioned conversation when using fresh context.

The model precedence is the task's `model`, then `agents.<role>.model` in settings, then the role file's `model`, then the parent's model. See [Settings](settings.md).

Reasoning effort is chosen the same way and is not inherited from the parent: the task's `thinking`, then `agents.<role>.thinking` in settings, then the role file's `thinking`. With none of these, the child uses the `thinking` setting of the model it runs on, then the top-level `thinking` setting. The values are `low`, `medium`, `high`, `xhigh`, `max` and `default`; `default` sends no effort and leaves it to the server. An effort chosen for the main session with `--thinking` or `/thinking` applies to the main session only. One exception: a `fork` child that stays on its parent's model and names no effort keeps the parent's current effort, because a request with a different effort would miss the prompt cache the fork reuses.

### Custom roles

Role files are Markdown under the user directory's `agents/` folder or the project's `.amira/agents/` folder. Project roles override user roles, which override built-in roles of the same name. Files with invalid frontmatter are reported and skipped.

For example, create `.amira/agents/test-reviewer.md`:

```markdown
---
name: test-reviewer
description: Review tests for missing cases
tools: [read, grep, glob]
---
Review the tests named in the task. Do not edit files.
Report missing cases with file paths and concrete examples.
```

Frontmatter supports `name`, `description`, `model`, `thinking`, `tools` and `isolation`. The name defaults to the filename; `model` uses provider/model, `thinking` is a reasoning effort or `default`, `tools` can be a list or a comma-separated string, and `isolation` accepts `none` or `worktree`. The body becomes the role's instructions. A role does not enable tools disabled in the parent session.

## Background runs and limits

By default, the main session's `agent` call returns immediately with child IDs, even if the model requests a blocking call. The children keep working while you talk to the main agent. Their reports arrive automatically: during a running turn they join before its next model request; while idle they start a follow-up turn. Reports finishing close together may arrive as one message.

`agent_result` does not wait in this default main-session mode; it reports progress or collects a result already available. A result is delivered once. Setting `subagents.background` to `false` restores blocking calls by default, with `background: true` still available on individual calls. A child agent's own calls wait by default; for background tasks it must collect results before finishing unless it is a persistent child managed by an extension.

Esc interrupts the main turn while its background children continue. Stop them from the [tasks hub](usage.md#the-tasks-hub): `x` stops the selected child, `X` every live one in the tab. A manually stopped child's report waits for the next user message instead of starting a new model turn. `/clear`, switching sessions and exiting stop the closed conversation's sub-agents and their background jobs; on a switch, the conversation's own top-level background jobs carry over to the new session. In [print and RPC modes](usage.md#print-mode), Amira waits for background results and the turns they start before exiting normally.

Defaults allow two nesting levels below the main agent and four working children **across the whole agent tree**; further tasks queue. Configure `subagents.maxDepth` and `subagents.maxConcurrent` to change them. A parent waiting on its children does not occupy a working slot. `budget.tokens` and `budget.costUsd` constrain the whole tree, including the main agent; no budget is set by default. Token budgets count input, output and cache reads and writes. Cost budgets depend on reported costs. Exceeding the budget stops live children and refuses new ones. For wider fan-out when you ask for it, see [Ultra sub-agents mode](#ultra-sub-agents-mode).

A child works under the same permission mode and rules as its parent, and shares the approvals you gave with "Don't ask again". When the [permission policy](usage.md#permissions) asks about a child's tool call, the question comes to you, not to the parent's model, so no agent can widen what its children may do. Approval requests an extension raises for a child go to its parent's model. A child's questions are also answered by the parent, which can pass them to the user. See [Usage](usage.md#tools-and-approvals) for top-level approval dialogs.

## Ultra sub-agents mode

When you want a job split as widely as it goes, turn on ultra sub-agents mode with `/ultra-subagents on`, start Amira with `--ultra-subagents` (also in print and RPC modes), or set `subagents.ultra.enabled` in your user settings. It is off by default, so a session does not spend a lot by accident.

While it is on:

- New sub-agents get the `subagents.ultra` limits instead of the usual ones: nesting depth `maxDepth` (default 3), `maxConcurrent` working at once across the whole tree (default 16), and at most `maxAgents` sub-agents started (default 50), counted from when the mode was turned on. For each, `0` means unlimited. These are hard limits: the model cannot go past them, whatever the prompt says. Sub-agents started by extensions, such as workflow or swarm members, count too; a group's own caps still apply, and the tighter one wins. Private side-question children count as well. The ultra limits replace the normal ones while the mode is on, even where a normal limit is looser: with `subagents.maxConcurrent` 32, 16 run at once while the mode is on. Sub-agents already running are not disturbed. Only you start a new count: an extension switching the mode off and on continues yours.
- `subagents.ultra.budget` (`tokens` and/or `costUsd`) caps what the whole tree spends from the moment the mode is turned on. When it is spent, new sub-agents are refused and the ones the mode started are stopped; sub-agents started before it was turned on keep running. Only what is spent while the mode is on counts: when an extension turns it on again, the count continues from where it stopped, without what was spent in between. The top-level `budget` still applies; the tighter one wins. Without `subagents.ultra.budget` the mode has no cap of its own.
- The model is told through a message added to the end of the conversation, never by changing the system prompt or the tool descriptions, so the prompt cache stays valid. The message joins the next model call that happens anyway (your next message, or a turn that sub-agent results start) and never starts a turn by itself. Before each call Amira checks what the conversation was last told, so after a compaction, a rewind, `/clear` or `/resume` the model hears the current state once. Sub-agents that may start their own are told they may delegate too.
- Amira reminds you as it goes: when the mode turns on (its limits and budget, or that none is set and which key sets one), when the sub-agents started reach 10, 25, 50, 100 and every further 100, at 80 percent of the budget, when the budget or `maxAgents` is reached, and when it turns off (the totals). Every notice says who switched the mode: you, `--ultra-subagents`, settings or an extension. In print mode they go to stderr.
- In the terminal UI, the bottom border of the input box shows the mode for as long as it is on, after the model and permission mode and in the theme's accent colour: `ultra sub-agents 12/50`, the sub-agents started since it was turned on against `maxAgents` (the count alone when that is `0`). Where the border is narrow it becomes `ultra sub-agents`, then `ultra`; it never pushes out the model or the mode. When the mode turns on during a session, the theme's shimmer passes once along that border (about a second; not with `tui.shimmer` off, and not when it was on from the start). It shows on the main session's input box only, and goes as soon as the mode turns off.

`/ultra-subagents` without an argument shows the state: on or off and who switched it, the limits, the sub-agents started and tokens spent since it was turned on, and the budget. `/ultra-subagents off` returns to normal delegation; running sub-agents finish. `/ultra-subagents stop` turns it off, stops every sub-agent still running or queued, those started before the mode included, and ends extension groups such as a running workflow, so nothing starts right after; it says how many it stopped.

The model cannot turn the mode on: `/ultra-subagents` is Amira's own command, and no model tool runs slash commands. An extension may ask for it (see [Extensions](extensions.md#ultra-sub-agents-mode)); `subagents.ultra.extensions` decides whether you are asked (`"ask"`, the default), or the request is allowed or denied. The `subagents.ultra` keys are read only from your user settings file, so a project cannot switch on unattended fan-out or raise its limits.

## Listing and viewing

`/tasks` opens the tasks hub, which lists this session's sub-agents next to background jobs, monitors and kept worktrees; `/agents` opens it on its Agents tab. See [The tasks hub](usage.md#the-tasks-hub) for its keys. Each sub-agent's row shows its state, title and elapsed time, nested under the child that started it; the details pane adds its role and model, token and cost usage, turns for a persistent child, ID, task and the last lines of its reply. Finished children stay listed under Finished (`f` hides them).

Enter on a child opens its live viewer, and Esc there returns to the hub; `p` prints its transcript into the conversation instead. The commands take no arguments. In print and RPC modes `/agents` prints the same read-only summary as `/tasks` (sub-agents, jobs and monitors, and kept worktrees with their paths), since the viewer and stopping need the interactive UI.

The viewer updates as the child works. ←/→ or Tab/Shift+Tab switch children. The view declares `needsTab: true`, so F6 (`view.focus`, default keys `["f6", "ctrl+tab"]`) switches focus between the viewer and the composer, while Tab/Shift+Tab keep switching children. Ctrl+Tab is an alias where delivered; Windows Terminal may intercept it and legacy terminals may report it as plain Tab, so prefer F6, except that VS Code needs the configuration described in the linked keybindings docs. The default focus hints show `f6→input/view`, not Ctrl+Tab. See [Extension views](keybindings.md#extension-views) for the other focus controls. `p` prints the displayed transcript, `x` asks to stop the displayed child and `y` confirms; another key cancels that stop. Esc goes back to the tasks hub when the viewer was opened from it, and otherwise closes the viewer; `q` or Ctrl+C closes it. It also displays a reminder when a main-session dialog waits behind it.

### Status badge legend

Agent status badges use the current theme's glyphs, with ASCII alternatives when needed. Working badges share the host's spinner timing and redraws; extensions do not need their own animation timers.

| Badge state | Meaning | Style |
| --- | --- | --- |
| `queued` | Waiting for a working slot | Dim |
| `working` | Running a turn | Accent, animated spinner |
| `idle` | Persistent child waiting for another message | Muted |
| `paused` | Held before the next model call | Warning |
| `done` | Finished successfully | Success |
| `failed` | Ended with an error | Error |
| `stopped` | Stopped before completion | Warning |

These are display states, not changes to the lifecycle contract. Use `agentStatusState(info)` from `@amira/api` with the complete info/result: `done` plus a defined early-end note (including an empty note, graceful stop or turn limit) displays as `stopped`. Paused members keep their admission slots but are counted separately from working members. Collapsed trees and compact groups show actual state/outcome counts, and group summaries remain after the last member leaves. Extensions can use the optional host-provided `statusBadge` helper to render the same badges (see [Extensions](extensions.md#fullscreen-and-docked-views)).

## Worktrees and merging

Ask the agent to use `isolation: "worktree"` for an implementation task, or give its role `isolation: worktree`. Amira creates a detached Git worktree from the parent's current tracked files, including uncommitted tracked changes. **Untracked files are not copied.** If worktree creation fails, including outside a Git repository or before its first commit, the task falls back to the shared directory and reports that fact.

A successfully finished child's changes are collected as a patch and applied to the parent's working tree. Clean patches apply automatically by default; merges are serialized. This does not create a commit on the parent's branch. `merge.reviewThreshold.lines` and `merge.reviewThreshold.files` can require review for a clean patch larger than either limit.

Conflicts open a diff review with these choices:

- `Apply what fits (.rej files for the rest)`: apply matching hunks, leave rejected hunks in `.rej` files and retain the worktree.
- `Keep in the worktree`: retain the files and patch for later review.
- `Discard`: remove the child's worktree and changes.

A clean patch requiring review offers `Merge` instead of partial application. Cancelling or being unable to answer keeps the worktree. Failed or stopped children keep their incomplete changes without merging them. The result identifies the worktree and patch paths. A shared-directory task's edits already affect your directory and have no isolated patch to merge.

Kept worktrees are listed on the Worktrees tab of the tasks hub (`/tasks`), and on All while any wait for review. Enter shows the current diff to merge, keep or discard it; `m` merges, `k` keeps and `d` discards straight from the list, merging and discarding after a confirmation. A later merge that conflicts applies nothing and retains the worktree.

Kept worktrees are subject to cleanup: after seven days of inactivity they are announced for deletion, with at least another day before removal. Cleanup runs when another child gets a worktree in this repository, rather than continuously. Choosing `Keep` restarts the retention period. Worktrees currently in use are excluded.

## Workflow and swarm extensions

Two official extensions build on sub-agents. They are not bundled with Amira; they live in [CAMB-dev/amira-extensions](https://github.com/CAMB-dev/amira-extensions) and install like any other package (see [Extensions](extensions.md)):

```sh
amira ext install workflow
amira ext install swarm
```

- [workflow](https://github.com/CAMB-dev/amira-extensions/tree/main/extensions/workflow/README.md) adds `/workflow` and a `workflow` tool: TypeScript scripts that orchestrate many sub-agents in the background (fan out, verify, pipelines), with a progress view (`/workflow view`) and resume from a journal. Scripts are saved under `.amira/workflows/` or in the user directory's `workflows/`. By default a run may start 30 agents in all, 6 at once.
- [swarm](https://github.com/CAMB-dev/amira-extensions/tree/main/extensions/swarm/README.md) adds `/swarm <goal>` and a `swarm` tool: a few long-lived members that work on one goal through a shared blackboard and messages, watched in `/swarm view`. A swarm inherits the tree's budget unless `extensions.swarm.budget` sets a tighter limit.

You can ask for either one (`/workflow <task>`, `/swarm <goal>`, or in a message), and the model may propose one when it helps. By default (`enabled: "mode"`), they follow the session's permission mode — auto-starting in `auto` mode and asking to confirm in `edits`/`plan` (showing the plan and its limits); where nobody can confirm, as in print mode, the model cannot start one. Only the main session can start them. Their settings live under `extensions.workflow` and `extensions.swarm` (`enabled`: `"mode"`, `"ask"`, `"always"` or `"never"`, plus limits and a budget); their own limits apply within the tree's `subagents` and `budget` limits above. Each extension's README is the full reference.

Related: [Usage](usage.md) · [Settings](settings.md) · [Extensions](extensions.md) · [Keybindings](keybindings.md).
