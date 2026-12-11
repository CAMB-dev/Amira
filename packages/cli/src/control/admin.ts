import { isNoModel } from "@amira/ai"
import type { SessionControl } from "@amira/api"
import { createExtensionAdmin, packageReadmeSummary } from "@amira/extensions"
import { createProviderAdmin } from "../provider-admin.ts"
import type { ControlContext } from "./context.ts"

type AdminControl = Pick<
  SessionControl,
  "providers" | "extensionAdmin" | "providerAdmin" | "reloadExtensions"
>

export function createAdminControl(ctx: ControlContext): AdminControl {
  const extensions = createExtensionAdmin({ cwd: ctx.cwd, ...(ctx.home ? { home: ctx.home } : {}) })
  ctx.session.host.setExtensionSettingsPackageNames(() => extensions.list().map((p) => p.name))
  const list = () => {
    const installed = extensions.list()
    const trustedProjects = new Set(
      installed.filter((p) => p.scope === "project" && p.trusted).map((p) => p.name),
    )
    return installed.map((p) => ({
      ...p,
      ...(ctx.session.host.extensionSettings.has(p.name) &&
      p.enabled &&
      p.trusted &&
      (p.scope === "project" || !trustedProjects.has(p.name))
        ? { settings: true }
        : {}),
    }))
  }
  return {
    providers: () =>
      ctx.ai.providers().map((p) => ({
        id: p.id,
        dialect: p.dialect,
        baseUrl: p.baseUrl,
        ...(p.apiKeyEnv ? { apiKeyEnv: p.apiKeyEnv } : {}),
        hasKey: ctx.ai.hasKey(p.id),
      })),
    extensionAdmin: {
      ...extensions,
      settings: () => ctx.session.host.extensionSettingsTargets(),
      list,
      contents(name, scope) {
        const where = { cwd: ctx.cwd, ...(ctx.home ? { home: ctx.home } : {}) }
        const readme = packageReadmeSummary(where, name, scope)
        const p = list().find((q) => q.name === name && q.scope === scope)
        // A shadowed, disabled or untrusted copy loaded nothing; its namesake's work is not its own.
        const sources = new Set(
          p?.enabled && p.trusted && !p.shadowed && !p.error ? ctx.session.host.sourcesOf(name) : [],
        )
        return {
          loaded: sources.size > 0,
          commands: ctx.session.host.commands
            .list()
            .filter((c) => sources.has(c.source))
            .map((c) => c.name),
          tools: ctx.tools
            .list()
            .filter((t) => sources.has(t.source))
            .map((t) => t.tool.name),
          settings: !!p?.settings,
          ...(readme ? { readme } : {}),
        }
      },
    },
    providerAdmin: createProviderAdmin({
      ai: ctx.ai,
      ...(ctx.home ? { home: ctx.home } : {}),
      platform: ctx.platform,
      currentProvider: () => ctx.agent().model.provider,
      // A first provider is used at once, and an edit of the one in use applies at once:
      // neither needs /model. Not during a turn; /model does it then.
      captureOnSaved: () => {
        const a = ctx.agent()
        return (id, models) => {
          if (ctx.agent() !== a || a.busy) return undefined
          const m = a.model
          const ref = isNoModel(m)
            ? models[0] && `${id}/${models[0]}`
            : m.provider === id
              ? `${id}/${models.length && !models.includes(m.id) ? models[0] : m.id}`
              : undefined
          if (!ref) return undefined
          try {
            a.setModel(ctx.ai.model(ref))
            return ref
          } catch {
            return undefined
          }
        }
      },
    }),
    reloadExtensions: async () => {
      // Unloading drops tools and MCP connections a running tool call may still be using.
      ctx.idle("reload extensions")
      // Held like a compaction: a prompt or notice meanwhile would reach the model with the
      // tools half loaded, so it waits for the reload and starts its turn after.
      const a = ctx.agent()
      return a.hold("reload", async () => {
        try {
          return await ctx.session.reload(a, ctx.applyDisabled)
        } finally {
          // Also retain choices if a reload fails before reaching its reconciliation point.
          ctx.applyDisabled()
        }
      })
    },
  }
}
