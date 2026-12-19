// The header row over the transcript: where the main session is, or the focused conversation.
import type { EventMap } from "@amira/api"
import type { Agent } from "@amira/core"
import type { StatusRegistry } from "@amira/host"
import { headerContextTokens, headerLimit, headerLine } from "../header.ts"
import type { ViewHost } from "../view.ts"
import { tildePath } from "./startup.ts"

/** The functions are read at draw time: the agent, focus and workspace change as the UI runs. */
export function mainHeader(deps: {
  agent: () => Agent
  conversation: () => { cwd: string; name: string } | undefined
  workspace: () => EventMap["workspace.changed"] | undefined
  status: StatusRegistry
  env: Record<string, string | undefined>
}): NonNullable<ViewHost["header"]> {
  return (width, ctx) => {
    const conversation = deps.conversation()
    const agent = deps.agent()
    const workspace = deps.workspace()
    return [
      headerLine(
        conversation
          ? { cwd: tildePath(conversation.cwd, deps.env), title: conversation.name }
          : {
              cwd: tildePath(agent.cwd, deps.env),
              ...(workspace?.cwd === agent.cwd
                ? { branch: workspace.branch ?? workspace.head, dirty: workspace.dirty }
                : {}),
              title: agent.session?.title,
              cost: deps.status.snapshot().find((i) => i.id === "cost")?.text,
              used: headerContextTokens(agent.contextTokens, agent),
              ...headerLimit(agent.model.contextWindow, agent.model),
            },
        width,
        ctx,
      ),
    ]
  }
}
