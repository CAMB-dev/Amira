import {
  CHATGPT_FIRST_USE_TEXT,
  CHATGPT_PROVIDER,
  CHATGPT_USAGE_URL,
  type ProviderAdmin,
  type ProviderVendor,
  type SessionControl,
  type UiContext,
  type UiControl,
  type UiEvent,
  type UiNode,
  type ViewDefinition,
} from "@amira/api"
import { accountName, CONTINUE_WITH_CHATGPT, canSignIn } from "./chatgpt-command.ts"
import {
  addPage,
  BTN,
  BTN_ADD_CHATGPT,
  BTN_ADD_SELECTED_VENDOR,
  BTN_CUSTOM,
  CARDS_ID,
  CHATGPT,
  COPY,
  chatgptPage,
  type LoginState,
  MANAGE_USAGE,
  messageNode,
  noticeNode,
  nowLine,
  type PageContext,
  type ProviderPage,
  providerPage,
  REMEMBERED,
  SEARCH_ID,
  VENDOR_FILTER_ID,
  VENDOR_LIST_ID,
  wallCards,
  wallHint,
} from "./provider-pages.ts"
import {
  ADD_PROVIDER_KEY,
  CHATGPT_KEY,
  chatgptSummary,
  listedProviders,
  type Status,
} from "./provider-summary.ts"
import type { ProviderConnectionTests } from "./provider-tests.ts"

export type { ProviderPage } from "./provider-pages.ts"
export { ADD_PROVIDER_KEY, CHATGPT_KEY } from "./provider-summary.ts"

/** What the hub hands back to /provider: actions that need its forms and dialogs. */
export type ProviderHubAction =
  | { kind: "add"; choice?: string }
  | { kind: "edit"; id: string }
  | { kind: "key"; id: string }
  | { kind: "test"; id: string }
  | { kind: "use"; id: string }
  | { kind: "remove"; id: string }
  | { kind: "close" }

export interface ProviderHubData {
  sessionId: string
  /** The card selected on the wall when it opens. */
  highlight?: string
  /** The page to open over the wall, e.g. back on a provider after editing it. */
  open?: ProviderPage
  session: SessionControl
  admin: ProviderAdmin
  tests: ProviderConnectionTests
  vendors?: ProviderVendor[]
  vendorsLoading?: boolean
  onAction: (action: ProviderHubAction) => void
  /** A sign-in in progress (Continue with ChatGPT). */
  login?: LoginState
  /** The one-time plan notice, until Got it. */
  notice?: { account: string }
  /** The last result of an action taken in the view. */
  message?: Status
  /** The page drawn last (undefined: the wall); events come from it. */
  page?: ProviderPage
  /** The card selected on the wall. */
  selected?: string
  /** The account selected on the ChatGPT page. */
  account?: string
}

const KEYS = ["a", "u", "e", "k", "t", "d", "c", "s", "o", "m"] as const

function pageContext(
  data: ProviderHubData,
  ctx: Pick<UiContext, "width" | "height" | "glyphs">,
): PageContext {
  return {
    sessionId: data.sessionId,
    session: data.session,
    admin: data.admin,
    tests: data.tests,
    sep: ctx.glyphs?.separator ?? "·",
    more: ctx.glyphs?.more ?? "…",
    width: ctx.width,
    height: ctx.height,
    vendors: data.vendors ?? data.admin.cachedVendors?.() ?? [],
    vendorsLoading: !!data.vendorsLoading,
    ...(data.login ? { login: data.login } : {}),
    ...(data.notice ? { notice: data.notice } : {}),
    ...(data.message ? { message: data.message } : {}),
    ...(data.account ? { account: data.account } : {}),
  }
}

const fixedText = (text: string, kind: Status["tone"] = "muted"): { size: number; node: UiNode } => ({
  size: 1,
  node: { type: "text", lines: [{ kind: "segments", parts: [{ kind, text }] }] },
})

function wall(data: ProviderHubData, ctx: UiContext): UiNode {
  const pc = pageContext(data, ctx)
  const query = ctx.state.inputValues[SEARCH_ID] ?? ""
  const cards = wallCards(pc, query)
  const shown = listedProviders(pc).length + (canSignIn(data.admin) ? 1 : 0)
  return {
    type: "column",
    children: [
      {
        size: 1,
        node: {
          type: "bar",
          left: [
            { kind: "text", text: "Providers" },
            { kind: "muted", text: `  ${shown}` },
          ],
          right: nowLine(pc),
        },
      },
      {
        size: 1,
        node: { type: "input", id: SEARCH_ID, activate: "/", placeholder: `Search providers${pc.more}` },
      },
      ...messageNode(data.message, ctx.width),
      ...noticeNode(pc),
      ...(query.trim() && cards.length === 1 ? [fixedText(`No provider matches "${query.trim()}".`)] : []),
      { node: { type: "cards", id: CARDS_ID, items: cards, minWidth: 32, maxColumns: 4 } },
      { size: 1, node: { type: "bar", left: wallHint(pc, ctx.state.selected[CARDS_ID]) } },
    ],
  }
}

/** Unified provider hub: a wall of status cards; Enter drills into a full-width page per provider. */
export function providerView(): ViewDefinition<ProviderHubData> {
  // Always deliver the chosen action BEFORE control.close(), because close() synchronously triggers
  // onClose() -> onAction({ kind: "close" }); settling the real action first prevents close from winning.
  const dispatch = (data: ProviderHubData, control: UiControl, action: ProviderHubAction) => {
    data.onAction(action)
    control.close()
  }

  const say = (data: ProviderHubData, control: UiControl, text: string, tone: Status["tone"] = "text") => {
    data.message = { text, tone }
    control.requestRender()
  }

  const openPage = (data: ProviderHubData, control: UiControl, page: ProviderPage) => {
    data.message = undefined
    const focused =
      page.page === "chatgpt"
        ? data.notice
          ? CHATGPT.gotIt
          : chatgptSummary({ ...data, sep: "·" }).ready
            ? CHATGPT.use
            : CHATGPT.continue
        : page.page === "provider"
          ? BTN.use
          : undefined
    control.pushPage({ data: page, ...(focused ? { state: { focused } } : {}) })
  }

  const cardPage = (key: string): ProviderPage =>
    key === ADD_PROVIDER_KEY
      ? { page: "add" }
      : key === CHATGPT_KEY
        ? { page: "chatgpt" }
        : { page: "provider", id: key }

  /** The provider the letters act on: the page's, or the card selected on the wall. */
  const target = (data: ProviderHubData): string | undefined => {
    const page = data.page
    if (page?.page === "provider") return page.id
    if (page?.page === "chatgpt") return CHATGPT_KEY
    if (page?.page === "add") return undefined
    return data.selected
  }

  const accounts = (data: ProviderHubData) => {
    try {
      return canSignIn(data.admin) ? data.admin.accounts(CHATGPT_PROVIDER) : []
    } catch {
      return []
    }
  }

  const startLogin = (data: ProviderHubData, control: UiControl, account?: string) => {
    if (!canSignIn(data.admin)) return
    if (data.login) return say(data, control, "Already waiting for the browser.", "muted")
    const known = account ? accounts(data).find((a) => a.id === account) : undefined
    const remembered = account
      ? data.admin.rememberedAccounts?.(CHATGPT_PROVIDER).find((r) => r.id === account)
      : undefined
    const again = known ? accountName(known) : remembered ? (remembered.email ?? remembered.id) : undefined
    const controller = new AbortController()
    const login: LoginState = { controller, ...(again ? { again } : {}) }
    data.login = login
    data.message = undefined
    control.print(`${CONTINUE_WITH_CHATGPT}: opening your browser to sign in…`)
    control.requestRender()
    data.admin
      .login(CHATGPT_PROVIDER, {
        ...(account ? { account } : { new: true }),
        onUrl: (url) => {
          login.url = url
          control.print(`If no browser opened, visit: ${url}`)
          control.requestRender()
        },
        signal: controller.signal,
      })
      .then((r) => {
        if (data.login !== login) return
        data.login = undefined
        control.print(r.message)
        const usingPlan = data.session.info().model.provider === CHATGPT_PROVIDER
        say(
          data,
          control,
          usingPlan ? r.message : `${r.message} Pick a model with u to start using your ChatGPT plan.`,
          "success",
        )
        if (r.firstUse) {
          data.notice = { account: r.account.id }
          control.print(CHATGPT_FIRST_USE_TEXT)
          control.focus(CHATGPT.gotIt)
        }
      })
      .catch((error: unknown) => {
        if (data.login !== login) return
        data.login = undefined
        if (controller.signal.aborted)
          return say(data, control, "Sign-in cancelled; nothing changed.", "muted")
        const message = error instanceof Error ? error.message : String(error)
        control.print(message, "error")
        say(data, control, message, "error")
      })
  }

  const cancelLogin = (data: ProviderHubData, control?: UiControl) => {
    const login = data.login
    if (!login) return
    login.controller.abort()
    data.login = undefined
    if (control) say(data, control, "Sign-in cancelled; nothing changed.", "muted")
  }

  const gotIt = (data: ProviderHubData, control?: UiControl) => {
    const notice = data.notice
    if (!notice) return
    data.notice = undefined
    void data.admin.noticeShown?.(CHATGPT_PROVIDER, notice.account).catch(() => {})
    control?.requestRender()
  }

  /** c and the button: a signed-out or remembered registration to reuse, as the host picks, else a new one. */
  const continueWithChatgpt = (data: ProviderHubData, control: UiControl) =>
    startLogin(data, control, chatgptSummary({ ...data, sep: "·" }).reuse?.id)

  const switchAccount = (data: ProviderHubData, control: UiControl, id?: string) => {
    const list = accounts(data)
    const account =
      list.find((a) => a.id === id && !a.active && !a.signedOut) ??
      list.find((a) => !a.active && !a.signedOut)
    if (!account)
      return say(data, control, `No other signed-in account; add one with ${CONTINUE_WITH_CHATGPT}.`, "muted")
    void data.admin.useAccount!(CHATGPT_PROVIDER, account.id).then(
      (message) => {
        control.print(message)
        say(data, control, message)
      },
      (error: unknown) => say(data, control, error instanceof Error ? error.message : String(error), "error"),
    )
  }

  const signOut = (data: ProviderHubData, control: UiControl, id?: string) => {
    const list = accounts(data)
    const account =
      list.find((a) => a.id === id && !a.signedOut) ?? list.find((a) => a.active && !a.signedOut)
    if (!account) return say(data, control, "No signed-in account to sign out.", "muted")
    say(data, control, COPY.signOutExplained, "warning")
    void control
      .confirm(COPY.signOutQuestion(accountName(account)), { yes: "signs out", no: "keeps it" })
      .then(async (yes) => {
        if (!yes) return say(data, control, "Kept it.", "muted")
        if (data.session.info().model.provider === CHATGPT_PROVIDER && account.active) {
          control.print(
            "It is the account in use: requests to chatgpt/… models fail until you sign in again.",
            "warning",
          )
        }
        try {
          const message = await data.admin.logout!(CHATGPT_PROVIDER, { account: account.id })
          control.print(message)
          say(data, control, message)
        } catch (error) {
          say(data, control, error instanceof Error ? error.message : String(error), "error")
        }
      })
  }

  const manageUsage = (data: ProviderHubData, control: UiControl) => {
    control.print(`${MANAGE_USAGE}: ${CHATGPT_USAGE_URL}`)
    say(data, control, `${MANAGE_USAGE}: ${CHATGPT_USAGE_URL}`, "accent")
  }

  /** Enter on an account row: sign it in again, switch to it, or say it is in use. */
  const accountAction = (data: ProviderHubData, control: UiControl, id: string) => {
    if (id.startsWith(REMEMBERED)) return startLogin(data, control, id.slice(REMEMBERED.length))
    const account = accounts(data).find((a) => a.id === id)
    if (!account) return
    if (account.signedOut) return startLogin(data, control, account.id)
    if (!account.active) return switchAccount(data, control, account.id)
    say(data, control, `${accountName(account)} is the active account.`, "muted")
  }

  const letter = (data: ProviderHubData, control: UiControl, key: string) => {
    if (key === "a") return openPage(data, control, { page: "add" })
    const id = target(data)
    if (!id || id === ADD_PROVIDER_KEY) return
    if (id === CHATGPT_KEY) {
      if (!canSignIn(data.admin)) return
      const s = chatgptSummary({ ...data, sep: "·" })
      if (key === "c") return continueWithChatgpt(data, control)
      if (key === "s")
        return switchAccount(data, control, data.page?.page === "chatgpt" ? data.account : undefined)
      if (key === "o") return signOut(data, control, data.page?.page === "chatgpt" ? data.account : undefined)
      if (key === "m") return manageUsage(data, control)
      if (key === "u") {
        if (!s.ready) return say(data, control, `Sign in first: ${CONTINUE_WITH_CHATGPT}.`, "warning")
        return dispatch(data, control, { kind: "use", id: CHATGPT_PROVIDER })
      }
      if (key === "t" && s.ready && data.admin.draft(CHATGPT_PROVIDER))
        return dispatch(data, control, { kind: "test", id: CHATGPT_PROVIDER })
      return
    }
    if (!data.session.providers().some((p) => p.id === id)) return
    if (key === "u") return dispatch(data, control, { kind: "use", id })
    if (key === "e") return dispatch(data, control, { kind: "edit", id })
    if (key === "k") return dispatch(data, control, { kind: "key", id })
    if (key === "t") return dispatch(data, control, { kind: "test", id })
    if (key === "d") return dispatch(data, control, { kind: "remove", id })
  }

  return {
    kind: "providers",
    needsTab: true,
    title: (data) => `Providers (${data.session.providers().length})`,
    // The page draws its own hint row for the selected card; these stay out of the footer.
    keys: KEYS.map((key) => ({ key, label: "" })),
    onOpen: (data, control) => {
      if (data.open) {
        openPage(data, control, data.open)
        data.open = undefined
      }
      if (data.vendors || data.admin.cachedVendors?.()?.length || !data.admin.vendors) return
      data.vendorsLoading = true
      control.requestRender()
      void data.admin
        .vendors()
        .then((list) => {
          data.vendors = list
          data.vendorsLoading = false
          control.requestRender()
        })
        .catch(() => {
          data.vendorsLoading = false
          control.requestRender()
        })
    },
    ui: (data, ctx) => {
      const page = ctx.page?.data as ProviderPage | undefined
      // Events come from the page drawn last; remember which one that is.
      data.page = page
      if (!page) {
        data.selected = ctx.state.selected[CARDS_ID] ?? data.highlight
        return wall(data, ctx)
      }
      const pc = pageContext(data, ctx)
      if (page.page === "chatgpt") {
        data.account = ctx.state.selected[CHATGPT.accounts]
        return chatgptPage({ ...pc, ...(data.account ? { account: data.account } : {}) })
      }
      if (page.page === "add")
        return addPage(pc, ctx.state.inputValues[VENDOR_FILTER_ID] ?? "", ctx.state.selected[VENDOR_LIST_ID])
      const provider = data.session.providers().find((p) => p.id === page.id)
      if (!provider)
        return {
          type: "text",
          lines: [{ kind: "muted", text: `Provider ${page.id} is gone. Esc goes back.` }],
        }
      return providerPage(pc, provider)
    },
    onEvent: (event: UiEvent, data, control) => {
      if (event.type === "select") {
        if (event.id === CARDS_ID) data.selected = event.key
        if (event.id === CHATGPT.accounts) data.account = event.key
        control.requestRender()
        return
      }
      if (event.type === "submit" && event.id === SEARCH_ID) {
        control.focus(CARDS_ID)
        return
      }
      if (event.type === "key") return letter(data, control, event.key)
      if (event.type !== "activate") return
      const id = event.id
      if (id === CARDS_ID) return openPage(data, control, cardPage(event.key))
      if (id === CHATGPT.gotIt) return gotIt(data, control)
      if (id === CHATGPT.cancel) return cancelLogin(data, control)
      if (id === CHATGPT.continue) return continueWithChatgpt(data, control)
      if (id === CHATGPT.accounts) return accountAction(data, control, event.key)
      if (id === CHATGPT.switch) return switchAccount(data, control, data.account)
      if (id === CHATGPT.signOut) return signOut(data, control, data.account ?? accounts(data)[0]?.id)
      if (id === CHATGPT.usage) return manageUsage(data, control)
      if (id === CHATGPT.use) return letter(data, control, "u")
      if (id === CHATGPT.test) return letter(data, control, "t")
      if (id === BTN_ADD_CHATGPT) return openPage(data, control, { page: "chatgpt" })
      if (id === BTN_CUSTOM) return dispatch(data, control, { kind: "add" })
      if (
        id.startsWith("vendor:") ||
        id.startsWith("protocol:") ||
        id === VENDOR_LIST_ID ||
        id === BTN_ADD_SELECTED_VENDOR
      )
        return dispatch(data, control, { kind: "add", choice: event.key })
      const page = data.page
      if (page?.page !== "provider") return
      if (id === BTN.use) return dispatch(data, control, { kind: "use", id: page.id })
      if (id === BTN.edit) return dispatch(data, control, { kind: "edit", id: page.id })
      if (id === BTN.key) return dispatch(data, control, { kind: "key", id: page.id })
      if (id === BTN.test) return dispatch(data, control, { kind: "test", id: page.id })
      if (id === BTN.remove) return dispatch(data, control, { kind: "remove", id: page.id })
    },
    onClose: (data) => {
      cancelLogin(data)
      gotIt(data)
      data.onAction({ kind: "close" })
    },
  }
}
