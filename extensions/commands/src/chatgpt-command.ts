import {
  CHATGPT_FIRST_USE_TEXT,
  CHATGPT_FIRST_USE_TITLE,
  CHATGPT_PROVIDER,
  CHATGPT_USAGE_URL,
  type CommandContext,
  type ProviderAccount,
  type ProviderAdmin,
} from "@amira/api"

/** The sign-in action's label everywhere, as OpenAI's guidelines name it. */
export const CONTINUE_WITH_CHATGPT = "Continue with ChatGPT"
const MANAGE_USAGE = "Manage usage"

export const accountName = (a: Pick<ProviderAccount, "id" | "email" | "name">) => a.email ?? a.name ?? a.id

/** The built-in plan provider (not a settings provider that happens to be named chatgpt). */
export const isPlanProvider = (p: { id: string; dialect: string }) =>
  p.id === CHATGPT_PROVIDER && p.dialect === "openai-responses-chatgpt"

/** Where plan usage is managed, as rows show it (no scheme). */
export const USAGE_LINK = CHATGPT_USAGE_URL.replace(/^https:\/\//, "")
/** What model pickers say next to a ChatGPT plan model. */
export const PLAN_NOTE = `Using ChatGPT plan · Manage usage: ${USAGE_LINK}`

/** The ids of the built-in plan providers among `providers` (at most "chatgpt"). */
export const planProviders = (providers: readonly { id: string; dialect: string }[]) =>
  new Set(providers.filter(isPlanProvider).map((p) => p.id))

/** Whether "provider/model" is a ChatGPT plan model. */
export const isPlanModel = (plan: ReadonlySet<string>, model: string) =>
  plan.has(model.slice(0, model.indexOf("/")))

/** The active ChatGPT account as the user knows it (email or name), when it can be told. */
export function activeAccountName(admin: ProviderAdmin | undefined): string | undefined {
  try {
    const a = admin?.accounts?.(CHATGPT_PROVIDER).find((x) => x.active)
    return a ? accountName(a) : undefined
  } catch {
    return undefined
  }
}

/** Whether this host can sign in to ChatGPT. */
export function canSignIn(
  admin: ProviderAdmin | undefined,
): admin is ProviderAdmin & Required<Pick<ProviderAdmin, "accounts" | "login" | "logout" | "useAccount">> {
  return Boolean(admin?.accounts && admin.login && admin.logout && admin.useAccount)
}

/** One line about the ChatGPT sign-in, for the provider list. */
export function chatgptSummary(admin: ProviderAdmin): string {
  if (!canSignIn(admin)) return "not available"
  try {
    const accounts = admin.accounts(CHATGPT_PROVIDER)
    const active = accounts.find((a) => a.active)
    if (!active) return accounts.length ? "no active account" : "not signed in"
    return `${accountName(active)}${active.signedOut ? " · sign in again" : ""}`
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
}

/** Signs in (a new account, or the registration `account` again), then shows the one-time notice when due. */
export async function signInChatgpt(
  ctx: CommandContext,
  admin: ProviderAdmin,
  account?: string,
): Promise<boolean> {
  if (!canSignIn(admin)) throw new Error("this host cannot sign in to ChatGPT")
  ctx.print(`${CONTINUE_WITH_CHATGPT}: opening your browser to sign in… (Esc cancels)`)
  const r = await admin.login(CHATGPT_PROVIDER, {
    ...(account ? { account } : { new: true }),
    onUrl: (url) => ctx.print(`If no browser opened, visit: ${url}`),
    signal: ctx.signal,
  })
  ctx.print(r.message)
  if (r.firstUse) {
    ctx.print(CHATGPT_FIRST_USE_TEXT)
    await ctx.ui.select(CHATGPT_FIRST_USE_TITLE, ["Got it"], { signal: ctx.signal })
    await admin.noticeShown?.(CHATGPT_PROVIDER, r.account.id)
  }
  return true
}

/**
 * The ChatGPT page of /provider (kept simple; the provider page is to be redesigned): the
 * accounts with the active one marked, and Continue with ChatGPT, switch, sign out and
 * Manage usage.
 */
export async function manageChatgpt(
  ctx: CommandContext,
  admin: ProviderAdmin,
  useModel: () => Promise<boolean>,
): Promise<void> {
  if (!canSignIn(admin)) throw new Error("this host cannot sign in to ChatGPT")
  const accounts = admin.accounts(CHATGPT_PROVIDER)
  // Options are told apart by label: the same email may sign in for two workspaces.
  const labels = accounts.map((a, i) =>
    accounts.some((b, j) => j !== i && accountName(b) === accountName(a))
      ? `${accountName(a)} (${a.id})`
      : accountName(a),
  )
  const options = [
    CONTINUE_WITH_CHATGPT,
    ...labels,
    ...(accounts.some((a) => a.active && !a.signedOut) ? ["Use a model from it"] : []),
    MANAGE_USAGE,
  ]
  const descriptions = [
    accounts.length ? "Add another ChatGPT account" : "Sign in to use your ChatGPT plan (Plus or Pro)",
    ...accounts.map((a) =>
      [a.active ? "current" : "", a.signedOut ? "signed out" : "signed in"].filter(Boolean).join(" · "),
    ),
    ...(accounts.some((a) => a.active && !a.signedOut) ? ["Pick a chatgpt/… model"] : []),
    CHATGPT_USAGE_URL,
  ]
  const picked = await ctx.ui.choose("ChatGPT", options, {
    sections: [{ at: 0, choose: "do" }],
    descriptions,
    signal: ctx.signal,
  })
  if (!picked) return
  if (picked.option === CONTINUE_WITH_CHATGPT) {
    await signInChatgpt(ctx, admin)
    return
  }
  if (picked.option === MANAGE_USAGE) {
    ctx.print(`Manage usage: ${CHATGPT_USAGE_URL}`)
    return
  }
  if (picked.option === "Use a model from it") {
    await useModel()
    return
  }
  const account = accounts[options.indexOf(picked.option) - 1]
  if (!account) return
  const actions = [
    ...(account.signedOut ? [CONTINUE_WITH_CHATGPT] : []),
    ...(!account.active ? ["Use this account"] : []),
    ...(!account.signedOut ? ["Sign out"] : []),
  ]
  const action = await ctx.ui.select(`ChatGPT account ${accountName(account)}`, actions, {
    signal: ctx.signal,
  })
  if (action === CONTINUE_WITH_CHATGPT) await signInChatgpt(ctx, admin, account.id)
  else if (action === "Use this account") ctx.print(await admin.useAccount(CHATGPT_PROVIDER, account.id))
  else if (action === "Sign out") {
    if (ctx.session.info().model.provider === CHATGPT_PROVIDER && account.active) {
      ctx.print(
        "It is the account in use: requests to chatgpt/… models fail until you sign in again.",
        "warning",
      )
    }
    ctx.print(await admin.logout(CHATGPT_PROVIDER, { account: account.id }))
  }
}
