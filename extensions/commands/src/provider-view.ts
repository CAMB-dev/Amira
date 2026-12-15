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
import { addPage } from "./provider-add-page.ts"
import {
  BTN,
  BTN_ADD_CHATGPT,
  BTN_ADD_SELECTED_VENDOR,
  BTN_CUSTOM,
  CARDS_ID,
  CHATGPT,
  CLOSE_ID,
  COPY,
  cellWidth,
  chatgptPage,
  hintBar,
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
  selectedAccountRow,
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
  /** The button to focus on the page `open` opens, e.g. the one that was used. */
  focus?: string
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
    // One frame reads accounts and settings once.
    memo: new Map(),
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
  const title = `Providers  ${shown}`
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
          right: nowLine(pc, ctx.width - cellWidth(title) - 3),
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
      { size: 1, node: hintBar(wallHint(pc, ctx.state.selected[CARDS_ID])) },
    ],
  }
}

/** Unified provider hub: a wall of status cards; Enter drills into a full-width page per provider. */
export function providerView(): ViewDefinition<ProviderHubData> {
  const say = (data: ProviderHubData, control: UiControl, text: string, tone: Status["tone"] = "text") => {
    data.message = { text, tone }
    control.requestRender()
  }

  /** The view may have closed when a sign-in settles; printing then is best effort. */
  const print = (control: UiControl, text: string, level?: "info" | "warning" | "error") => {
    try {
      control.print(text, level)
    } catch {}
  }

  // Always deliver the chosen action BEFORE control.close(), because close() synchronously triggers
  // onClose() -> onAction({ kind: "close" }); settling the real action first prevents close from winning.
  // A sign-in in progress is cancelled only when the user agrees.
  const dispatch = (data: ProviderHubData, control: UiControl, action: ProviderHubAction) => {
    const go = () => {
      data.onAction(action)
      control.close()
    }
    const login = data.login
    if (!login) return go()
    void control
      .confirm("Cancel the sign-in in progress?", { yes: "cancels it", no: "keeps waiting" })
      .then((yes) => {
        if (!yes) return say(data, control, "Still waiting for the browser.", "muted")
        if (data.login === login) cancelLogin(data)
        go()
      })
  }

  /** Opens a page over the wall; one at a time, so Esc always goes back to the wall. */
  const openPage = (data: ProviderHubData, control: UiControl, page: ProviderPage, focus?: string) => {
    data.message = undefined
    const focused =
      focus ??
      (page.page === "chatgpt"
        ? data.notice
          ? CHATGPT.gotIt
          : chatgptSummary({ ...data, sep: "·" }).ready
            ? CHATGPT.use
            : CHATGPT.continue
        : page.page === "provider"
          ? BTN.use
          : undefined)
    if (data.page) control.popPage()
    data.page = page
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

  const rememberedAccounts = (data: ProviderHubData) => {
    try {
      return canSignIn(data.admin) ? (data.admin.rememberedAccounts?.(CHATGPT_PROVIDER) ?? []) : []
    } catch {
      return []
    }
  }

  /** Which accounts are signed in, to tell whether a cancelled sign-in changed anything. */
  const signedInSet = (data: ProviderHubData) =>
    accounts(data)
      .filter((a) => !a.signedOut)
      .map((a) => a.id)
      .sort()
      .join(" ")

  const startLogin = (data: ProviderHubData, control: UiControl, account?: string) => {
    if (!canSignIn(data.admin)) return
    if (data.login) return say(data, control, "Already waiting for the browser.", "muted")
    const known = account ? accounts(data).find((a) => a.id === account) : undefined
    const remembered = account ? rememberedAccounts(data).find((r) => r.id === account) : undefined
    const again = known ? accountName(known) : remembered ? (remembered.email ?? remembered.id) : undefined
    const before = signedInSet(data)
    const controller = new AbortController()
    const login: LoginState = { controller, ...(again ? { again } : {}) }
    const settled = () => {
      if (data.login === login) data.login = undefined
    }
    data.login = login
    data.message = undefined
    print(control, `${CONTINUE_WITH_CHATGPT}: signing in through your browser…`)
    control.requestRender()
    data.admin
      .login(CHATGPT_PROVIDER, {
        ...(account ? { account } : { new: true }),
        onUrl: (url) => {
          login.url = url
          print(control, `If no browser opened, open this link in a browser on this computer: ${url}`)
          control.requestRender()
        },
        onBrowser: (opened) => {
          login.browser = opened
          control.requestRender()
        },
        signal: controller.signal,
      })
      .then((r) => {
        settled()
        print(control, r.message)
        const usingPlan = data.session.info().model.provider === CHATGPT_PROVIDER
        const signedIn = `Signed in as ${accountName(r.account)}.${usingPlan ? "" : " Pick a model with u."}`
        // Cancel came too late: the tokens were already saved.
        say(
          data,
          control,
          login.cancelled ? `The sign-in finished before it could be cancelled. ${signedIn}` : signedIn,
          "success",
        )
        if (r.firstUse) {
          data.notice = { account: r.account.id }
          print(control, CHATGPT_FIRST_USE_TEXT)
          control.focus(CHATGPT.gotIt)
        }
      })
      .catch((error: unknown) => {
        settled()
        if (login.cancelled || controller.signal.aborted) {
          const text =
            signedInSet(data) === before
              ? "Sign-in cancelled."
              : "Sign-in cancelled, but an account had already signed in; see the account list."
          print(control, text)
          return say(data, control, text, "muted")
        }
        const message = error instanceof Error ? error.message : String(error)
        print(control, message, "error")
        say(data, control, message, "error")
      })
  }

  /** Stops waiting; the sign-in reports how it ended (it may have finished first). */
  const cancelLogin = (data: ProviderHubData, control?: UiControl) => {
    const login = data.login
    if (!login) return
    login.cancelled = true
    login.controller.abort()
    data.login = undefined
    if (control) say(data, control, "Cancelling the sign-in.", "muted")
  }

  const gotIt = (data: ProviderHubData, control?: UiControl) => {
    const notice = data.notice
    if (!notice) return
    data.notice = undefined
    void data.admin.noticeShown?.(CHATGPT_PROVIDER, notice.account).catch(() => {})
    control?.requestRender()
  }

  /** c and the button: a signed-out or remembered registration to reuse, as the host picks, else a new one. */
  const continueWithChatgpt = (data: ProviderHubData, control: UiControl) => {
    if (!canSignIn(data.admin)) return
    // On the ChatGPT page, where the address and Cancel show.
    if (data.page?.page !== "chatgpt") openPage(data, control, { page: "chatgpt" }, CHATGPT.cancel)
    else if (!data.login) control.focus(CHATGPT.cancel)
    startLogin(data, control, chatgptSummary({ ...data, sep: "·" }).reuse?.id)
  }

  /** The account row the page acts on (the selected one), or undefined off the page. */
  const selectedRow = (data: ProviderHubData) =>
    data.page?.page === "chatgpt"
      ? selectedAccountRow({ accounts: accounts(data), remembered: rememberedAccounts(data) }, data.account)
      : undefined

  /** s and o on the wall: the page, to pick the account there. */
  const pickOnPage = (data: ProviderHubData, control: UiControl, what: string) => {
    openPage(data, control, { page: "chatgpt" }, CHATGPT.accounts)
    say(data, control, `Pick the account to ${what}.`, "muted")
  }

  /** The selected row, when it is a signed-in account; else says why not. */
  const signedInRow = (data: ProviderHubData, control: UiControl) => {
    const key = selectedRow(data)
    if (!key) {
      say(data, control, `No accounts yet: ${CONTINUE_WITH_CHATGPT} to sign in.`, "muted")
      return
    }
    if (key.startsWith(REMEMBERED)) {
      const r = rememberedAccounts(data).find((x) => `${REMEMBERED}${x.id}` === key)
      say(data, control, `${r?.email ?? r?.id ?? "It"} is already signed out; sign in again first.`, "muted")
      return
    }
    const account = accounts(data).find((a) => a.id === key)
    if (!account) return
    if (account.signedOut) {
      say(data, control, `${accountName(account)} is already signed out; sign in again first.`, "muted")
      return
    }
    return account
  }

  const switchAccount = (data: ProviderHubData, control: UiControl) => {
    if (data.page?.page !== "chatgpt") return pickOnPage(data, control, "switch to")
    const account = signedInRow(data, control)
    if (!account) return
    if (account.active)
      return say(data, control, `${accountName(account)} is already the active account.`, "muted")
    void data.admin.useAccount!(CHATGPT_PROVIDER, account.id).then(
      (message) => {
        print(control, message)
        say(data, control, message)
      },
      (error: unknown) => say(data, control, error instanceof Error ? error.message : String(error), "error"),
    )
  }

  const signOut = (data: ProviderHubData, control: UiControl) => {
    if (data.page?.page !== "chatgpt") return pickOnPage(data, control, "sign out")
    const account = signedInRow(data, control)
    if (!account) return
    const inUse = data.session.info().model.provider === CHATGPT_PROVIDER && account.active
    // What sign-out does, and that requests will fail, before the user answers.
    say(
      data,
      control,
      inUse ? `${COPY.signOutInUse} ${COPY.signOutExplained}` : COPY.signOutExplained,
      "warning",
    )
    void control
      .confirm(COPY.signOutQuestion(accountName(account)), { yes: "signs out", no: "keeps it" })
      .then(async (yes) => {
        if (!yes) return say(data, control, "Kept it.", "muted")
        try {
          const message = await data.admin.logout!(CHATGPT_PROVIDER, { account: account.id })
          print(control, message)
          say(data, control, message)
        } catch (error) {
          say(data, control, error instanceof Error ? error.message : String(error), "error")
        }
      })
  }

  const manageUsage = (data: ProviderHubData, control: UiControl) => {
    print(control, `${MANAGE_USAGE}: ${CHATGPT_USAGE_URL}`)
    say(data, control, `${MANAGE_USAGE}: ${CHATGPT_USAGE_URL}`, "accent")
  }

  /** Enter on an account row (or Sign in again): sign it in again, switch to it, or say it is in use. */
  const accountAction = (data: ProviderHubData, control: UiControl, id: string | undefined) => {
    if (!id) return
    const again = (account: string) => {
      control.focus(CHATGPT.cancel)
      startLogin(data, control, account)
    }
    if (id.startsWith(REMEMBERED)) return again(id.slice(REMEMBERED.length))
    const account = accounts(data).find((a) => a.id === id)
    if (!account) return
    if (account.signedOut) return again(account.id)
    if (!account.active) return switchAccount(data, control)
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
      if (key === "s") return switchAccount(data, control)
      if (key === "o") return signOut(data, control)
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
        // What /provider says about the action it ran shows on the page it reopens.
        const message = data.message
        openPage(data, control, data.open, data.focus)
        if (message) data.message = message
        data.open = undefined
        data.focus = undefined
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
      if (id === CLOSE_ID) return dispatch(data, control, { kind: "close" })
      if (id === CARDS_ID) return openPage(data, control, cardPage(event.key))
      if (id === CHATGPT.gotIt) return gotIt(data, control)
      if (id === CHATGPT.cancel) return cancelLogin(data, control)
      if (id === CHATGPT.continue) return continueWithChatgpt(data, control)
      if (id === CHATGPT.accounts) return accountAction(data, control, event.key)
      if (id === CHATGPT.switch) return switchAccount(data, control)
      if (id === CHATGPT.signOut) return signOut(data, control)
      if (id === CHATGPT.again) return accountAction(data, control, selectedRow(data))
      if (id === CHATGPT.usage) return manageUsage(data, control)
      if (id === CHATGPT.use) return letter(data, control, "u")
      if (id === CHATGPT.test) return letter(data, control, "t")
      if (id === BTN_ADD_CHATGPT) {
        // Continue with ChatGPT starts the sign-in; Manage N accounts opens the page.
        if (accounts(data).length) return openPage(data, control, { page: "chatgpt" })
        return continueWithChatgpt(data, control)
      }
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
