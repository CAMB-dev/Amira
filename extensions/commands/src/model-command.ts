import { type CommandContext, type CommandDefinition, modelLabel } from "@amira/api"
import { isPlanModel, PLAN_NOTE, planProviders } from "./chatgpt-command.ts"
import { pickThinking } from "./thinking-command.ts"

/** A model's note in pickers and completion: current, and the ChatGPT plan's usage line. */
function modelNote(model: string, current: string, plan: ReadonlySet<string>): string {
  return [model === current ? "current" : "", isPlanModel(plan, model) ? PLAN_NOTE : ""]
    .filter(Boolean)
    .join(" · ")
}

/**
 * Picks one of `models`, opening on the current one and marking it as the completion list
 * does; resolves with the model ref, or undefined when cancelled.
 */
export async function pickModel(
  ctx: CommandContext,
  title: string,
  models: string[],
): Promise<string | undefined> {
  const current = modelLabel(ctx.session.info().model)
  const plan = planProviders(ctx.session.providers())
  // Group by provider when multiple providers are present so long model lists stay scannable.
  const groups = new Map<string, string[]>()
  for (const model of models) {
    const slash = model.indexOf("/")
    const provider = slash > 0 ? model.slice(0, slash) : ""
    const list = groups.get(provider) ?? []
    list.push(model)
    groups.set(provider, list)
  }
  const multiProvider = groups.size > 1 && [...groups.keys()].every(Boolean)
  const ordered = multiProvider ? [...groups.values()].flat() : models
  const sections: { at: number; title?: string }[] = []
  if (multiProvider) {
    let at = 0
    for (const [provider, list] of groups) {
      sections.push({ at, title: provider })
      at += list.length
    }
  } else {
    sections.push({ at: 0 })
  }
  const pick = await ctx.ui.choose(title, ordered, {
    sections,
    ...(ordered.includes(current) ? { initial: current } : {}),
    descriptions: ordered.map((model) => modelNote(model, current, plan)),
    signal: ctx.signal,
  })
  return pick?.option
}

export function modelCommand(): CommandDefinition {
  return {
    name: "model",
    description: "Switch the model, or pick one",
    args: {
      hint: "[provider/model]",
      complete: (_prefix, ctx) => {
        const current = modelLabel(ctx.session.info().model)
        const plan = planProviders(ctx.session.providers())
        return ctx.session.models().map((value) => {
          const description = modelNote(value, current, plan)
          return { value, ...(description ? { description } : {}) }
        })
      },
    },
    async run(args, ctx) {
      const ref = args
      if (!ref) {
        if (ctx.session.info().busy) throw new Error("Wait for the turn to end before switching models")
        const current = modelLabel(ctx.session.info().model)
        const models = ctx.session.models()
        if (!models.length) {
          const providers = ctx.session.providers()
          throw new Error(
            !providers.length
              ? "No providers configured — add one with /provider add"
              : !providers.some((p) => p.hasKey)
                ? "No provider has an API key available — store one with /provider key <id>, or pass a model: /model provider/model"
                : "No models to pick from: list some with /provider edit <id>, store a key with /provider key <id>, or pass one: /model provider/model",
          )
        }
        const picked = await pickModel(ctx, "Choose a model", models)
        if (!picked) {
          // The TUI's picker leaves its own cancelled echo.
          if (ctx.frontend !== "tui")
            ctx.print(`Model: ${current}. Pass one to switch: /model provider/model`)
          return
        }
        // The same result line as a typed /model, in every frontend.
        ctx.session.setModel(picked)
        ctx.print(`Model: ${modelLabel(ctx.session.info().model)}`)
        if (ctx.session.info().supportsThinking) await pickThinking(ctx)
        return
      }
      ctx.session.setModel(ref)
      ctx.print(`Model: ${modelLabel(ctx.session.info().model)}`)
    },
  }
}
