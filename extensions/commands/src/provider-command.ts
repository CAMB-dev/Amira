import {
  CHATGPT_PROVIDER,
  type CommandCandidate,
  type CommandContext,
  type CommandDefinition,
  DIALECT_NOTES,
  draftFromValues,
  modelLabel,
  type ProviderAdmin,
  type ProviderFormInitial,
  providerFormSpec,
  providerVendorInitial,
} from "@amira/api"
import { canSignIn, chatgptSummary, isPlanProvider, manageChatgpt } from "./chatgpt-command.ts"
import { table } from "./format.ts"
import { pickModel } from "./model-command.ts"
import { BTN, CARDS_ID, CHATGPT as CHATGPT_BUTTONS } from "./provider-pages.ts"
import type { Status } from "./provider-summary.ts"
import { ProviderConnectionTests } from "./provider-tests.ts"
import {
  ADD_PROVIDER_KEY,
  CHATGPT_KEY,
  type ProviderHubAction,
  type ProviderHubData,
  type ProviderPage,
} from "./provider-view.ts"
import { pickThinking } from "./thinking-command.ts"

const USAGE = "usage: /provider [add [<vendor|protocol>] | edit <id> | remove <id> | key <id> | chatgpt]"
const ADD = "+ Add provider"
const CHATGPT = "ChatGPT"
const NONE = "No providers configured — add one with /provider add"

const SUBCOMMANDS: Record<string, string> = {
  add: "add a provider: pick a vendor or Custom, then fill in a form",
  edit: "change a provider in a form",
  remove: "remove a provider from settings.json",
  key: "store a new API key for a provider",
  chatgpt: "Continue with ChatGPT: use your ChatGPT plan; switch or sign out accounts",
}

type Ctx = Pick<CommandContext, "session">

function providerIds(ctx: Ctx): CommandCandidate[] {
  return ctx.session.providers().map((p) => ({ value: p.id, description: `${p.dialect} · ${p.baseUrl}` }))
}

function admin(ctx: Ctx): ProviderAdmin {
  const a = ctx.session.providerAdmin
  if (!a) throw new Error("this host cannot change providers")
  return a
}

/**
 * /provider: list configured providers, add one from a catalog vendor or a custom protocol,
 * edit, remove, and set a key.
 */
export function providerCommand(): CommandDefinition {
  const tests = new ProviderConnectionTests()
  return {
    name: "provider",
    description: "List providers; add, edit or remove one, or set its key",
    args: {
      hint: "[add|edit|remove|key]",
      complete: (prefix, ctx) => {
        const m = /^(\S+)\s+/.exec(prefix)
        const sub = m?.[1]
        if (sub === "add") {
          // Completion is synchronous: vendors are loaded only when add runs.
          return (ctx.session.providerAdmin?.dialects() ?? []).map((d) => ({
            value: `add ${d}`,
            description: DIALECT_NOTES[d] ?? "protocol",
          }))
        }
        if (sub === "edit" || sub === "remove" || sub === "key") {
          return providerIds(ctx).map((c) => ({ ...c, value: `${sub} ${c.value}` }))
        }
        return Object.entries(SUBCOMMANDS).map(([value, description]) => ({ value, description }))
      },
    },
    async run(args, ctx) {
      const [sub, id, ...rest] = args.split(/\s+/).filter(Boolean)
      if (!sub) return ctx.frontend === "tui" ? manage(ctx, tests) : list(ctx)
      if (rest.length || !Object.hasOwn(SUBCOMMANDS, sub)) throw new Error(USAGE)
      if (sub === "chatgpt") {
        if (id) throw new Error(USAGE)
        if (ctx.frontend === "tui" && ctx.openView && canSignIn(ctx.session.providerAdmin)) {
          await manageWithHub(ctx, tests, CHATGPT_KEY, { page: "chatgpt" })
          return
        }
        return manageChatgpt(ctx, admin(ctx), () => useProviderModel(ctx, CHATGPT_PROVIDER, admin(ctx)))
      }
      const tracked = () => tests.wrap(ctx.session.info().id, admin(ctx))
      if (sub === "add") {
        if (!id && ctx.frontend === "tui" && ctx.openView) {
          await manageWithHub(ctx, tests, ADD_PROVIDER_KEY, { page: "add" })
          return
        }
        const saved = await add(ctx, id, tracked())
        if (saved && ctx.frontend === "tui") await manage(ctx, tests, saved, true)
        return
      }
      if (ctx.session.providers().length === 0) throw new Error(NONE)
      if (!id) throw new Error(`usage: /provider ${sub} <id>; providers: ${ids(ctx)}`)
      if (!ctx.session.providers().some((p) => p.id === id))
        throw new Error(`no provider "${id}"; providers: ${ids(ctx)}`)
      if (sub === "edit") {
        const saved = await edit(ctx, id, tracked())
        if (saved && ctx.frontend === "tui") await manage(ctx, tests, saved, true)
        return
      }
      if (sub === "remove") {
        await remove(ctx, id, tracked())
        return
      }
      return setKey(ctx, id, tracked())
    },
  }
}

const ids = (ctx: Ctx) =>
  ctx.session
    .providers()
    .map((p) => p.id)
    .join(", ")

function list(ctx: CommandContext) {
  const current = ctx.session.info().model.provider
  const rows = ctx.session
    .providers()
    .map((p) => [
      p.id === current ? "*" : " ",
      p.id,
      p.dialect,
      p.baseUrl,
      p.hasKey ? "key set" : `no key (${p.apiKeyEnv})`,
    ])
  ctx.print(
    rows.length
      ? `Providers:\n${table(rows)}\nAdd one with /provider add; change one with /provider edit <id>.`
      : NONE,
  )
}

/** The management page is TUI-only; print and RPC keep the original table. */
async function manage(
  ctx: CommandContext,
  tests: ProviderConnectionTests,
  highlight?: string,
  openPage = false,
): Promise<void> {
  if (ctx.openView) {
    await manageWithHub(
      ctx,
      tests,
      highlight,
      openPage && highlight ? { page: "provider", id: highlight } : undefined,
    )
    return
  }
  const sessionId = ctx.session.info().id
  const a = tests.wrap(sessionId, admin(ctx))
  const signIn = canSignIn(a)
  // Only the built-in plan provider has the ChatGPT entry instead; a settings one stays listed.
  const providers = ctx.session.providers().filter((p) => !signIn || !isPlanProvider(p))
  // Like /model: open on the provider in use and mark it current.
  const current = ctx.session.info().model.provider
  const initial = highlight ?? (providers.some((p) => p.id === current) ? current : undefined)
  const descriptions = providers.map((p) => {
    const draft = a.draft(p.id)
    const url = p.baseUrl.replace(/^https?:\/\//, "").replace(/\/$/, "")
    const shortUrl = url.length > 42 ? `${url.slice(0, 41)}…` : url || "(no URL)"
    const count = draft?.models.length ?? 0
    const source = draft?.keySource ?? (p.apiKeyEnv ? "env" : "none")
    const variable = draft?.apiKeyEnv ?? p.apiKeyEnv
    const keyBase =
      source === "env" ? (variable ? `env (${variable})` : "env") : source === "auth" ? "auth.json" : "none"
    const key = !p.hasKey && source !== "none" ? `${keyBase}, missing` : keyBase
    const status = tests.status(sessionId, a, p.id)
    return `${p.id === current ? "current · " : ""}${p.dialect} · ${shortUrl} · ${count} ${count === 1 ? "model" : "models"} · key: ${key}${status ? ` · ${status}` : ""}`
  })
  const fixed = signIn ? [ADD, CHATGPT] : [ADD]
  const picked = await ctx.ui.choose("Providers", [...fixed, ...providers.map((p) => p.id)], {
    sections: [
      { at: 0, choose: "add" },
      ...(providers.length ? [{ at: fixed.length, title: "Configured", choose: "manage" }] : []),
    ],
    descriptions: [
      "Configure a provider and its models",
      ...(signIn ? [`Use your ChatGPT plan · ${chatgptSummary(a)}`] : []),
      ...descriptions,
    ],
    ...(initial ? { initial } : {}),
    signal: ctx.signal,
  })
  if (!picked) return
  if (picked.option === ADD) {
    const saved = await add(ctx, undefined, a)
    if (saved) await manage(ctx, tests, saved)
    return
  }
  if (signIn && picked.option === CHATGPT) {
    await manageChatgpt(ctx, a, () => useProviderModel(ctx, CHATGPT_PROVIDER, a))
    return
  }
  const id = picked.option
  const action = await ctx.ui.select(
    `Manage provider ${id}`,
    ["Use a model from it", "Edit", "Set key", "Test connection", "Remove"],
    {
      signal: ctx.signal,
    },
  )
  if (action === "Use a model from it") {
    await useProviderModel(ctx, id, a)
    return
  }
  if (action === "Edit") {
    const saved = await edit(ctx, id, a)
    if (saved) await manage(ctx, tests, saved)
    return
  }
  if (action === "Set key") return setKey(ctx, id, a)
  if (action === "Remove") {
    await remove(ctx, id, a)
    return
  }
  if (action === "Test connection") return testConnection(ctx, id, a)
}

/** The page a card opens. */
const pageOf = (key: string): ProviderPage =>
  key === ADD_PROVIDER_KEY
    ? { page: "add" }
    : key === CHATGPT_KEY
      ? { page: "chatgpt" }
      : { page: "provider", id: key }

/**
 * The provider hub: a wall of status cards with a page per provider. Actions that need a
 * form or dialog close it; it opens again afterwards on the page they came from.
 */
async function manageWithHub(
  ctx: CommandContext,
  tests: ProviderConnectionTests,
  initialHighlight?: string,
  initialPage?: ProviderPage,
): Promise<void> {
  // Like /model: open on the provider in use.
  const current = ctx.session.info().model.provider
  let highlight =
    initialHighlight ??
    (current === CHATGPT_PROVIDER && canSignIn(ctx.session.providerAdmin)
      ? CHATGPT_KEY
      : current || undefined)
  let open = initialPage
  // The button that was used, focused again on the reopened page, and what went wrong.
  let focus: string | undefined
  let message: Status | undefined
  const failed = (error: unknown) => {
    const text = error instanceof Error ? error.message : String(error)
    ctx.print(text, "error")
    message = { text, tone: "error" }
  }
  while (!ctx.signal.aborted) {
    const sessionId = ctx.session.info().id
    const a = tests.wrap(sessionId, admin(ctx))
    const shown = { focus, message }
    focus = undefined
    message = undefined
    const action = await openProviderHub(ctx, {
      sessionId,
      ...(highlight ? { highlight } : {}),
      ...(open ? { open } : {}),
      ...(open && shown.focus ? { focus: shown.focus } : {}),
      ...(shown.message ? { message: shown.message } : {}),
      session: ctx.session,
      admin: a,
      tests,
      onAction: () => {},
    })
    if (!action || action.kind === "close" || ctx.signal.aborted) return
    if (action.kind === "add") {
      try {
        const saved = await add(ctx, action.choice, a)
        highlight = saved ?? ADD_PROVIDER_KEY
      } catch (error) {
        if (ctx.signal.aborted) return
        failed(error)
        highlight = ADD_PROVIDER_KEY
      }
      open = pageOf(highlight)
      continue
    }
    const plan = action.id === CHATGPT_PROVIDER && canSignIn(a)
    highlight = plan ? CHATGPT_KEY : action.id
    open = pageOf(highlight)
    focus = plan ? (action.kind === "test" ? CHATGPT_BUTTONS.test : CHATGPT_BUTTONS.use) : BTN[action.kind]
    try {
      if (action.kind === "use") {
        const switched = await useProviderModel(ctx, action.id, a)
        if (switched) return
      } else if (action.kind === "edit") {
        const saved = await edit(ctx, action.id, a)
        if (saved) highlight = saved
      } else if (action.kind === "key") {
        await setKey(ctx, action.id, a)
      } else if (action.kind === "test") {
        await testConnection(ctx, action.id, a)
      } else if (action.kind === "remove") {
        if (await remove(ctx, action.id, a)) {
          highlight = undefined
          open = undefined
        }
      }
    } catch (error) {
      if (ctx.signal.aborted) return
      failed(error)
    }
  }
}

function openProviderHub(ctx: CommandContext, data: ProviderHubData): Promise<ProviderHubAction | undefined> {
  return new Promise((resolve) => {
    let settled = false
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    const done = (action: ProviderHubAction | undefined) => {
      if (settled) return
      settled = true
      if (retryTimer) clearTimeout(retryTimer)
      ctx.signal.removeEventListener("abort", onAbort)
      resolve(action)
    }
    const onAbort = () => done(undefined)
    if (ctx.signal.aborted) return done(undefined)
    ctx.signal.addEventListener("abort", onAbort, { once: true })
    const tryOpen = (attemptsLeft: number) => {
      if (settled || ctx.signal.aborted) return
      const opened = ctx.openView?.({
        kind: "providers",
        data: { ...data, onAction: done },
        state: {
          focused: CARDS_ID,
          ...(data.highlight ? { selected: { [CARDS_ID]: data.highlight } } : {}),
        },
      })
      if (opened) return
      // A just-closed FormView clears overlays.form on its settlement microtask; retry briefly before giving up.
      if (attemptsLeft > 0) retryTimer = setTimeout(() => tryOpen(attemptsLeft - 1), 10)
      else done(undefined)
    }
    tryOpen(5)
  })
}

async function useProviderModel(ctx: CommandContext, id: string, a: ProviderAdmin): Promise<boolean> {
  const models = ctx.session.models().filter((model) => model.startsWith(`${id}/`))
  if (!models.length) {
    const provider = ctx.session.providers().find((p) => p.id === id)
    const draft = a.draft(id)
    if (draft?.models.length && provider && !provider.hasKey) {
      ctx.print(`No API key available for ${id}; set one with /provider key ${id}.`, "warning")
    } else {
      ctx.print(`No models configured; add one with /provider edit ${id}.`)
    }
    return false
  }
  const model = await pickModel(ctx, `Model from ${id}`, models)
  if (!model) return false
  ctx.session.setModel(model)
  ctx.print(`Model: ${modelLabel(ctx.session.info().model)}`)
  if (ctx.session.info().supportsThinking) await pickThinking(ctx)
  return true
}

async function testConnection(ctx: CommandContext, id: string, a: ProviderAdmin) {
  const draft = a.draft(id)
  if (!draft) throw new Error(`no provider "${id}"`)
  if (!draft.models.length) {
    ctx.print(`No models configured; add one with /provider edit ${id} before testing.`)
    return
  }
  // Open on the model in use when it comes from this provider.
  const current = ctx.session.info().model
  const model = await ctx.ui.select(`Test connection for ${id}`, draft.models, {
    ...(current.provider === id && draft.models.includes(current.model) ? { initial: current.model } : {}),
    signal: ctx.signal,
  })
  if (!model) return
  const cost = a.describeModels(draft, [model])[0]?.cost
  const free = cost !== undefined && cost.input === 0 && cost.output === 0
  const plan = ctx.session.providers().some((p) => p.id === id && isPlanProvider(p))
  const ok = await ctx.ui.confirm(
    `Test ${id}/${model}?`,
    `Sends one tiny request to this model.${plan ? " It counts toward your ChatGPT plan's usage." : free ? "" : " The provider may charge for it."}`,
    { signal: ctx.signal },
  )
  if (!ok) return
  try {
    const result = await a.test(draft, model, ctx.signal)
    ctx.signal.throwIfAborted()
    ctx.print(result.message, result.ok ? "info" : "error")
  } catch (error) {
    ctx.signal.throwIfAborted()
    ctx.print(`Connection test failed: ${error instanceof Error ? error.message : String(error)}`, "error")
  }
}

/** Explicit arguments prefill the same one-page form; vendor and protocol stay editable. */
async function add(ctx: CommandContext, choice: string | undefined, a: ProviderAdmin) {
  const dialects = a.dialects()
  let initial: ProviderFormInitial = {}
  if (choice !== undefined && dialects.includes(choice)) {
    initial.dialect = choice
  } else if (choice !== undefined) {
    const vendors =
      (await a.vendors?.({ onLoading: () => ctx.print("Loading vendors from models.dev…") })) ?? []
    if (!vendors.length) {
      throw new Error(
        `Vendor catalog unavailable (offline?); cannot look up "${choice}". Choose a protocol instead: ${dialects.join(", ")}`,
      )
    }
    const vendor = vendors.find((v) => v.id === choice)
    if (!vendor) throw new Error(`unknown vendor or protocol "${choice}"; protocols: ${dialects.join(", ")}`)
    initial = providerVendorInitial(a, vendor)
  }
  const values = await ctx.ui.form(providerFormSpec(a, undefined, initial), { signal: ctx.signal })
  if (!values) {
    ctx.print("Cancelled; nothing was saved.")
    return
  }
  const draft = draftFromValues(values, undefined, initial.catalogId)
  ctx.print(await a.save(draft))
  return draft.id
}

async function edit(ctx: CommandContext, id: string, a: ProviderAdmin) {
  const existing = a.draft(id)
  if (!existing) throw new Error(`no provider "${id}"`)
  const values = await ctx.ui.form(providerFormSpec(a, existing), { signal: ctx.signal })
  if (!values) {
    ctx.print("Cancelled; nothing was changed.")
    return
  }
  ctx.print(await a.save(draftFromValues(values, id, existing.catalogId, existing)))
  return id
}

/** Whether the provider was removed. */
async function remove(ctx: CommandContext, id: string, a: ProviderAdmin): Promise<boolean> {
  if (ctx.session.info().model.provider === id) {
    throw new Error(`provider "${id}" is in use; switch to another model with /model first`)
  }
  const ok = await ctx.ui.confirm(`Remove provider ${id}?`, "Its entry is deleted from your settings.json.", {
    signal: ctx.signal,
    tone: "warning",
  })
  if (!ok) {
    ctx.print("Kept it.")
    return false
  }
  const stored = a.storedKeyHint(id)
  let removeKey = false
  if (stored) {
    const ans = await ctx.ui.confirm(`Also delete its key (${stored}) from ~/.amira/auth.json?`, undefined, {
      signal: ctx.signal,
      tone: "warning",
    })
    ctx.signal.throwIfAborted()
    if (ans === undefined) {
      ctx.print("Kept it.")
      return false
    }
    removeKey = ans
  }
  ctx.print(await a.remove(id, { removeKey }))
  return true
}

async function setKey(ctx: CommandContext, id: string, a: ProviderAdmin) {
  const stored = a.storedKeyHint(id)
  const key = await ctx.ui.input(`API key for ${id}${stored ? ` (replaces ${stored})` : ""}`, {
    secret: true,
    placeholder: "paste the key",
    signal: ctx.signal,
  })
  if (!key?.trim()) {
    ctx.print("No key given; nothing changed.")
    return
  }
  ctx.print(await a.setKey(id, key))
}
