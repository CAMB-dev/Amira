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

/**
 * Signs in (the registration `account` again; else a new account with `fresh`; else as the
 * host picks: a signed-out or remembered registration when there is one to reuse), then shows
 * the one-time notice when due.
 */
export async function signInChatgpt(
  ctx: CommandContext,
  admin: ProviderAdmin,
  account?: string,
  fresh = false,
): Promise<boolean> {
  if (!canSignIn(admin)) throw new Error("this host cannot sign in to ChatGPT")
  ctx.print(`${CONTINUE_WITH_CHATGPT}: opening your browser to sign in… (Esc cancels)`)
  const r = await admin.login(CHATGPT_PROVIDER, {
    ...(account ? { account } : fresh ? { new: true } : {}),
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
 * accounts with the active one marked, registrations signed out of earlier ("Sign in again
 * as …"), and Continue with ChatGPT, switch, sign out and Manage usage.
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
  const remembered = admin.rememberedAccounts?.(CHATGPT_PROVIDER) ?? []
  const again = remembered.map((r) => {
    const name = r.email ?? r.id
    return `Sign in again as ${remembered.some((o) => o !== r && (o.email ?? o.id) === name) ? `${name} (${r.id})` : name}`
  })
  // What Continue with ChatGPT signs in, as the host picks it: an account whose sign-in no
  // longer works, else the only remembered registration, else a new one. With several signed
  // out (and none active) the host would ask which; each has its own row, so Continue adds one.
  const signedOut = accounts.filter((a) => a.signedOut)
  const reuse =
    signedOut.find((a) => a.active) ??
    (signedOut.length === 1 ? signedOut[0] : undefined) ??
    (!signedOut.length && remembered.length === 1 ? remembered[0] : undefined)
  const fresh = !reuse && signedOut.length > 1
  const options = [
    CONTINUE_WITH_CHATGPT,
    ...labels,
    ...again,
    ...(accounts.some((a) => a.active && !a.signedOut) ? ["Use a model from it"] : []),
    MANAGE_USAGE,
  ]
  const descriptions = [
    reuse
      ? `Sign in again as ${reuse.email ?? reuse.id}`
      : accounts.length
        ? "Add another ChatGPT account"
        : "Sign in to use your ChatGPT plan (Plus or Pro)",
    ...accounts.map((a) =>
      [a.active ? "current" : "", a.signedOut ? "signed out" : "signed in"].filter(Boolean).join(" · "),
    ),
    ...remembered.map(() => "Signed out earlier"),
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
    await signInChatgpt(ctx, admin, undefined, fresh)
    return
  }
  const earlier = remembered[again.indexOf(picked.option)]
  if (earlier) {
    await signInChatgpt(ctx, admin, earlier.id)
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
