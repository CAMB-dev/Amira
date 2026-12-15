import {
  CHATGPT_FIRST_USE_TEXT,
  CHATGPT_FIRST_USE_TITLE,
  CHATGPT_PROVIDER,
  DIALECT_NOTES,
  formDefaults,
  type ProviderAccount,
  type ProviderAdmin,
  type ProviderDraft,
  type ProviderInfo,
  type ProviderRememberedAccount,
  type ProviderVendor,
  providerFormSpec,
  type UiCard,
  type UiNode,
  type UiTreeItem,
  type ViewLine,
  type ViewSegment,
  type ViewTextTone,
} from "@amira/api"
import { accountName, CONTINUE_WITH_CHATGPT, canSignIn, USAGE_LINK } from "./chatgpt-command.ts"
import {
  ADD_PROVIDER_KEY,
  CHATGPT_KEY,
  type ChatgptSummary,
  chatgptModels,
  chatgptSummary,
  fullTest,
  GROUP_ORDER,
  type KeyProviderSummary,
  keyProviderSummary,
  listedProviders,
  type Status,
  type SummaryContext,
  shortTest,
} from "./provider-summary.ts"
import { safeProviderUrl } from "./provider-url.ts"

/** The drill-in pages over the card wall. */
export type ProviderPage = { page: "provider"; id: string } | { page: "chatgpt" } | { page: "add" }

/** A sign-in in progress, from the view. */
export interface LoginState {
  controller: AbortController
  /** Signing in again as this account (its name); a new account when unset. */
  again?: string
  /** The address to open by hand when no browser opened. */
  url?: string
}

/** What the pages draw from: the session, the admin, and what happened in the view. */
export interface PageContext extends SummaryContext {
  /** The host's ellipsis glyph. */
  more: string
  width: number
  height: number
  vendors: ProviderVendor[]
  vendorsLoading: boolean
  login?: LoginState
  /** The pending one-time plan notice. */
  notice?: { account: string }
  /** The last result of an action taken in the view. */
  message?: Status
  /** The selected ChatGPT account on its page. */
  account?: string
}

export const CARDS_ID = "providers.cards"
export const SEARCH_ID = "providers.search"
export const VENDOR_FILTER_ID = "providers.vendorFilter"
export const VENDOR_LIST_ID = "providers.vendors"
export const BTN_ADD_SELECTED_VENDOR = "providers.add.vendor"
export const BTN_CUSTOM = "providers.add.custom"
export const BTN_ADD_CHATGPT = "providers.add.chatgpt"
export const BTN = {
  use: "provider.use",
  edit: "provider.edit",
  key: "provider.key",
  test: "provider.test",
  remove: "provider.remove",
} as const
export const CHATGPT = {
  accounts: "chatgpt.accounts",
  continue: "chatgpt.continue",
  switch: "chatgpt.switch",
  signOut: "chatgpt.signout",
  usage: "chatgpt.usage",
  use: "chatgpt.use",
  test: "chatgpt.test",
  cancel: "chatgpt.cancel",
  gotIt: "chatgpt.notice.ok",
} as const

/** Self-written copy (not from OpenAI's guidelines): listed for review in the redesign. */
export const COPY = {
  billing: "your ChatGPT plan",
  noApiKey: "no API key",
  waiting: "Waiting for you to sign in in your browser",
  signingInAgain: (name: string) => `Signing in again as ${name}`,
  browserOpened:
    "Amira opened your browser. If it did not open, open this link in a browser on this computer:",
  loopback: "Amira waits on a local 127.0.0.1 address for the browser to come back. No API key is created.",
  signOutQuestion: (name: string) => `Sign out ${name}?`,
  signOutExplained: `Amira revokes this sign-in and deletes its tokens from ~/.amira/auth.json. You can sign in again later with ${CONTINUE_WITH_CHATGPT}.`,
  noAccounts:
    "Sign in with your ChatGPT Plus or Pro account. Amira opens your browser; no API key is needed.",
  expired: (names: string) =>
    `${names}: the sign-in expired or was revoked. ${CONTINUE_WITH_CHATGPT} to sign in again.`,
  missingEnvKey: (variable: string) =>
    `No key: set ${variable} in your shell, or press k to store one in ~/.amira/auth.json.`,
  missingStoredKey: "No key: press k to store one in ~/.amira/auth.json.",
  accountsHelp: `${CONTINUE_WITH_CHATGPT} adds another account. Enter on a row switches to it or signs it in again.`,
  storedIn: "~/.amira/auth.json, one entry per account",
  signOutDeletes: "Sign out revokes the sign-in and deletes it.",
  addIntro:
    "Sign in with an account, or connect with an API key. Providers are saved to settings.json; keys go to ~/.amira/auth.json.",
} as const

export const USING_PLAN = "Using ChatGPT plan"
export const MANAGE_USAGE = "Manage usage"

const POPULAR_ROW_1 = [
  { id: "anthropic", label: "Anthropic" },
  { id: "openai", label: "OpenAI" },
  { id: "google", label: "Google" },
  { id: "deepseek", label: "DeepSeek" },
] as const

const POPULAR_ROW_2 = [
  { id: "openrouter", label: "OpenRouter" },
  { id: "groq", label: "Groq" },
  { id: "mistral", label: "Mistral" },
  { id: "xai", label: "xAI" },
] as const

const PROTOCOL_BUTTONS = [
  { id: "openai-chat", label: "OpenAI-Compat" },
  { id: "openai-responses", label: "Responses" },
  { id: "anthropic-messages", label: "Anthropic API" },
  { id: "google-gemini", label: "Gemini API" },
] as const

const POPULAR_IDS = new Set<string>([...POPULAR_ROW_1, ...POPULAR_ROW_2].map((v) => v.id))

const seg = (text: string, kind: ViewTextTone = "text"): ViewSegment => ({ kind, text })
const row = (...parts: ViewSegment[]): ViewLine => ({ kind: "segments", parts })
const label = (name: string) => seg(name.padEnd(10), "muted")
const text = (lines: ViewLine[], id?: string): UiNode => ({ type: "text", ...(id ? { id } : {}), lines })
const fixed = (node: UiNode, size = 1) => ({ size, node })
const button = (id: string, name: string, accent = false, key?: string): { size: number; node: UiNode } => ({
  size: name.length + 4,
  node: {
    type: "button",
    id,
    label: name,
    ...(accent ? { tone: "accent" as const } : {}),
    ...(key ? { key } : {}),
  },
})
const buttons = (...items: { size: number; node: UiNode }[]): UiNode => ({
  type: "row",
  gap: 1,
  children: [...items, { node: { type: "spacer" } }],
})

/** "k set key": the key, then what it does. */
const step = (key: string, what: string, tone: ViewTextTone = "accent"): ViewSegment[] => [
  seg(key, "text"),
  seg(` ${what}`, tone),
]

function formatTokens(n: number | undefined): string {
  if (!n) return ""
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(1)}M`
  if (n >= 1000) return `${Math.round(n / 1000)}k`
  return String(n)
}

/** Rows `text` takes when wrapped at spaces to `width` (long words are cut). */
export function wrapCount(text: string, width: number): number {
  const w = Math.max(1, width)
  let rows = 1
  let used = 0
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const n = word.length
    if (used && used + 1 + n > w) {
      rows++
      used = 0
    }
    used += (used ? 1 : 0) + n
    while (used > w) {
      rows++
      used -= w
    }
  }
  return rows
}

/** A box's content, a cell in from each side. */
const padded = (node: UiNode): UiNode => ({
  type: "row",
  children: [{ size: 1, node: { type: "spacer" } }, { node }, { size: 1, node: { type: "spacer" } }],
})

const plural = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`

// ───────── card wall ─────────

function keyCard(s: KeyProviderSummary, sep: string): UiCard {
  const p = s.provider
  const next: ViewSegment[] = s.keyMissing
    ? step("k", "set key")
    : !s.models
      ? step("e", "add models")
      : s.test && !s.test.includes("passed")
        ? step("t", "test again")
        : s.active
          ? [seg("in use", "accent")]
          : step("u", "use a model")
  return {
    key: p.id,
    title: [seg(p.id, "text")],
    ...(s.active ? { aside: [seg("active", "accent")] } : {}),
    group: s.group,
    lines: [
      [seg(s.connection, "text")],
      [seg(s.status.text, s.status.tone)],
      [seg(`${plural(s.models, "model")} ${sep} `, "muted"), ...shortTest(s.test)],
      [seg(safeProviderUrl(p.baseUrl).replace(/^https?:\/\//, ""), "dim")],
      next,
    ],
  }
}

function chatgptCard(s: ChatgptSummary, ctx: PageContext): UiCard {
  const sep = ctx.sep
  const extra = s.accounts.length > 1 ? [seg(` +${s.accounts.length - 1}`, "muted")] : []
  const status: ViewSegment[] = ctx.login
    ? [{ kind: "spinner" }, seg(` waiting for the browser${ctx.more}`, "accent")]
    : [seg(s.status.text, s.status.tone), ...(s.ready ? extra : [])]
  const plan: ViewSegment[] =
    s.active && s.ready
      ? [seg(USING_PLAN, "accent"), seg(` ${sep} `, "muted"), seg(MANAGE_USAGE, "accent")]
      : [seg(`${COPY.billing} ${sep} ${COPY.noApiKey}`, "dim")]
  const next: ViewSegment[] = !s.ready
    ? step("c", CONTINUE_WITH_CHATGPT)
    : s.active
      ? step("m", MANAGE_USAGE)
      : step("u", "use a model")
  return {
    key: CHATGPT_KEY,
    title: [seg("ChatGPT", "text")],
    ...(s.active ? { aside: [seg("active", "accent")] } : {}),
    group: "Sign in",
    lines: [
      [seg(`sign-in ${sep} ChatGPT plan`, "text")],
      status,
      [seg(`${plural(s.models, "model")} ${sep} `, "muted"), ...shortTest(s.test)],
      plan,
      next,
    ],
  }
}

function addCard(admin: ProviderAdmin): UiCard {
  return {
    key: ADD_PROVIDER_KEY,
    title: [seg("+ Add provider", "accent")],
    lines: canSignIn(admin)
      ? [
          [seg("Sign in with ChatGPT,", "text")],
          [seg("an API key, or a local server", "text")],
          [],
          [],
          step("enter", "choose how to connect", "muted"),
        ]
      : [
          [seg("An API key or a local server", "text")],
          [],
          [],
          [],
          step("enter", "choose how to connect", "muted"),
        ],
  }
}

/** Every card, grouped Sign in, API key, Local, then Add; `query` keeps the matching ones. */
export function wallCards(ctx: PageContext, query = ""): UiCard[] {
  const q = query.trim().toLowerCase()
  const cards: { card: UiCard; haystack: string }[] = []
  if (canSignIn(ctx.admin)) {
    const s = chatgptSummary(ctx)
    cards.push({
      card: chatgptCard(s, ctx),
      haystack: ["chatgpt", "sign in", s.status.text, ...s.accounts.map(accountName)].join(" "),
    })
  }
  for (const p of listedProviders(ctx)) {
    const s = keyProviderSummary(ctx, p)
    cards.push({
      card: keyCard(s, ctx.sep),
      haystack: [p.id, p.dialect, p.baseUrl, s.group, s.connection, s.status.text, s.test ?? ""].join(" "),
    })
  }
  const order = (c: UiCard) => GROUP_ORDER.indexOf((c.group ?? "") as (typeof GROUP_ORDER)[number])
  const shown = cards
    .filter((c) => !q || c.haystack.toLowerCase().includes(q))
    .map((c) => c.card)
    .sort((a, b) => order(a) - order(b))
  return [...shown, addCard(ctx.admin)]
}

/** "Now provider/model", and the plan line while ChatGPT is in use. */
export function nowLine(ctx: PageContext): ViewSegment[] {
  const current = ctx.session.info().model
  if (!current.provider) return [seg("No model in use", "muted")]
  const out = [seg("Now ", "muted"), seg(`${current.provider}/${current.model}`, "accent")]
  if (current.provider === CHATGPT_PROVIDER && canSignIn(ctx.admin) && chatgptSummary(ctx).ready)
    out.push(
      seg(`  ${ctx.sep}  `, "dim"),
      seg(USING_PLAN, "text"),
      seg(` ${ctx.sep} `, "dim"),
      seg(MANAGE_USAGE, "accent"),
    )
  return out
}

/** The keys the selected card answers to, as the wall's hint row shows them. */
export function wallHint(ctx: PageContext, selected: string | undefined): ViewSegment[] {
  const items: [string, string][] = [["enter", "open"]]
  if (selected === CHATGPT_KEY && canSignIn(ctx.admin)) {
    items.push(...chatgptKeys(chatgptSummary(ctx)))
  } else if (selected && selected !== ADD_PROVIDER_KEY) {
    const p = listedProviders(ctx).find((x) => x.id === selected)
    if (p) items.push(...providerKeys(keyProviderSummary(ctx, p)))
  }
  items.push(["a", "add"], ["/", "search"])
  return hint(items, ctx.sep)
}

export function hint(items: [string, string][], sep: string): ViewSegment[] {
  return items.flatMap(([key, what], i) => [
    ...(i ? [seg(` ${sep} `, "dim")] : []),
    seg(key, "text"),
    seg(` ${what}`, "muted"),
  ])
}

export function providerKeys(s: KeyProviderSummary): [string, string][] {
  return [
    ["u", "use model"],
    ["e", "edit"],
    ...(s.source === "none" ? [] : ([["k", "set key"]] as [string, string][])),
    ["t", "test"],
    ["d", "remove"],
  ]
}

export function chatgptKeys(s: ChatgptSummary): [string, string][] {
  const others = s.accounts.filter((a) => !a.active && !a.signedOut).length
  return [
    ["c", CONTINUE_WITH_CHATGPT],
    ...(others ? ([["s", "switch"]] as [string, string][]) : []),
    ...(s.accounts.some((a) => !a.signedOut) ? ([["o", "sign out"]] as [string, string][]) : []),
    ["m", "manage usage"],
    ...(s.ready ? ([["u", "use model"]] as [string, string][]) : []),
  ]
}

// ───────── shared pieces ─────────

export function crumb(name: string): ViewSegment[] {
  return [seg("Providers", "muted"), seg(" / ", "dim"), seg(name, "text")]
}

/** The last result of an action in the view, wrapped. */
export function messageNode(message: Status | undefined, width: number): { size: number; node: UiNode }[] {
  if (!message) return []
  const line: ViewLine =
    message.tone === "dim" ? row(seg(message.text, "dim")) : { kind: message.tone, text: message.text }
  return [fixed(text([line]), message.tone === "dim" ? 1 : wrapCount(message.text, width))]
}

/** The one-time plan notice after a first sign-in: its own text and only Got it. */
export function noticeNode(ctx: PageContext): { size: number; node: UiNode }[] {
  if (!ctx.notice) return []
  const lines = wrapCount(CHATGPT_FIRST_USE_TEXT, ctx.width - 4)
  return [
    {
      size: lines + 4,
      node: {
        type: "box",
        title: CHATGPT_FIRST_USE_TITLE,
        border: "round",
        tone: "accent",
        child: padded({
          type: "column",
          gap: 1,
          children: [
            fixed(text([{ kind: "text", text: CHATGPT_FIRST_USE_TEXT }]), lines),
            fixed(buttons(button(CHATGPT.gotIt, "Got it", true))),
          ],
        }),
      },
    },
  ]
}

function loginNode(ctx: PageContext, width: number): { size: number; node: UiNode }[] {
  const login = ctx.login
  if (!login) return []
  const lines: ViewLine[] = [
    row(
      { kind: "spinner" },
      seg(` ${login.again ? COPY.signingInAgain(login.again) : COPY.waiting}${ctx.more}`, "text"),
    ),
    { kind: "muted", text: COPY.browserOpened },
    login.url ? row(seg(login.url, "accent")) : row(seg(`waiting for the address${ctx.more}`, "dim")),
    { kind: "muted", text: COPY.loopback },
  ]
  const height = lines.reduce((n, l) => n + ("text" in l ? wrapCount(l.text, width - 4) : 1), 0)
  return [
    {
      size: height + 4,
      node: {
        type: "box",
        title: CONTINUE_WITH_CHATGPT,
        border: "round",
        tone: "accent",
        child: padded({
          type: "column",
          gap: 1,
          children: [fixed(text(lines), height), fixed(buttons(button(CHATGPT.cancel, "Cancel")))],
        }),
      },
    },
  ]
}

const WIDE = 100
/** The left half's width in split(). */
const leftWidth = (width: number) => (width >= WIDE ? Math.floor(((width - 3) * 55) / 100) : width)

/** Left and right halves side by side when wide, else one under the other. */
function split(ctx: PageContext, left: UiNode, right: UiNode): UiNode {
  return ctx.width >= WIDE
    ? { type: "row", gap: 3, children: [{ size: "55%", node: left }, { node: right }] }
    : { type: "column", gap: 1, children: [{ node: left }, { node: right }] }
}

function page(ctx: PageContext, name: string, body: UiNode, hintItems: [string, string][]): UiNode {
  return {
    type: "column",
    children: [
      fixed({ type: "bar", left: crumb(name), right: nowLine(ctx) }),
      fixed({ type: "spacer" }),
      ...messageNode(ctx.message, ctx.width),
      ...noticeNode(ctx),
      { node: body },
      fixed({ type: "bar", left: hint(hintItems, ctx.sep) }),
    ],
  }
}

function modelLines(
  admin: ProviderAdmin,
  draft: ProviderDraft | undefined,
  ids: string[],
  current: { provider: string; model: string },
  id: string,
  sep: string,
): ViewLine[] {
  const described = draft && ids.length ? admin.describeModels(draft, ids) : ids.map((m) => ({ id: m }))
  if (!described.length)
    return [{ kind: "muted", text: "No models configured yet; press e to fetch or add models." }]
  return described.map((m) => {
    const inUse = current.provider === id && current.model === m.id
    const info = m as {
      contextWindow?: number
      cost?: { input: number; output: number }
      inCatalog?: boolean
    }
    const ctxSize = formatTokens(info.contextWindow)
    const price = info.inCatalog && info.cost ? `$${info.cost.input}/$${info.cost.output}` : ""
    const meta = [ctxSize ? `${ctxSize} ctx` : "", price, inUse ? "in use" : ""]
      .filter(Boolean)
      .join(` ${sep} `)
    return row(seg(m.id, inUse ? "accent" : "text"), ...(meta ? [seg(`  ${meta}`, "muted")] : []))
  })
}

// ───────── provider page ─────────

const previews = new WeakMap<ProviderAdmin, { key: string; lines: string[] }>()

/** The form's own settings.json preview of the saved entry. */
function settingsPreview(admin: ProviderAdmin, draft: ProviderDraft): string[] {
  const key = JSON.stringify(draft)
  const cached = previews.get(admin)
  if (cached?.key === key) return cached.lines
  let lines: string[]
  try {
    const spec = providerFormSpec(admin, draft)
    const [, ...rest] = spec.preview?.(formDefaults(spec)) ?? []
    lines = rest.flatMap((l) => l.split("\n"))
  } catch (err) {
    lines = [err instanceof Error ? err.message : String(err)]
  }
  previews.set(admin, { key, lines })
  return lines
}

function keySummary(s: KeyProviderSummary, admin: ProviderAdmin, sep: string): Status {
  const p = s.provider
  if (s.source === "none") return { text: "none (not required)", tone: "muted" }
  if (s.source === "auth") {
    const hint = admin.storedKeyHint(p.id)
    if (p.hasKey) return { text: `auth.json${hint ? ` (${hint})` : ""} ${sep} ready`, tone: "success" }
    return { text: `auth.json ${sep} missing key`, tone: "warning" }
  }
  if (s.source === "oauth") return { text: "sign-in", tone: "muted" }
  const variable = s.variable ? `env (${s.variable})` : "env"
  return p.hasKey
    ? { text: `${variable} ${sep} set`, tone: "success" }
    : { text: `${variable} ${sep} missing`, tone: "warning" }
}

export function providerPage(ctx: PageContext, p: ProviderInfo): UiNode {
  const s = keyProviderSummary(ctx, p)
  const sep = ctx.sep
  const draft = ctx.admin.draft(p.id)
  const current = ctx.session.info().model
  const vendorId =
    typeof draft?.catalogId === "string" ? draft.catalogId : draft?.catalogId === false ? undefined : p.id
  const vendor = ctx.vendors.find((v) => v.id === vendorId)
  const note = DIALECT_NOTES[p.dialect]
  const key = keySummary(s, ctx.admin, sep)
  const details: ViewLine[] = [
    row(seg(p.id, "text"), seg(`  ${s.connection} ${sep} ${vendor ? vendor.name : "custom"}`, "muted")),
    row(),
    row(
      label("Status"),
      s.active ? seg(`active ${sep} ${current.model}`, "accent") : seg("configured", "muted"),
    ),
    row(
      label("Protocol"),
      seg(p.dialect || "(none)", "text"),
      ...(note ? [seg(` ${sep} ${note}`, "muted")] : []),
    ),
    row(
      label("Endpoint"),
      seg(p.baseUrl ? safeProviderUrl(p.baseUrl) : "(no base URL)", p.baseUrl ? "text" : "muted"),
    ),
    row(label("API key"), seg(key.text, key.tone)),
    row(label("Test"), ...fullTest(s.test)),
  ]
  if (s.keyMissing) {
    details.push(row(), {
      kind: "warning",
      text: s.source === "env" && s.variable ? COPY.missingEnvKey(s.variable) : COPY.missingStoredKey,
    })
  }
  const left: UiNode = {
    type: "column",
    gap: 1,
    children: [
      fixed(text(details), details.length + (s.keyMissing ? 1 : 0)),
      fixed(
        buttons(
          button(BTN.use, "Use model", true),
          button(BTN.edit, "Edit"),
          ...(s.source === "none" ? [] : [button(BTN.key, "Set key")]),
          button(BTN.test, "Test"),
          button(BTN.remove, "Remove"),
        ),
      ),
      { node: { type: "spacer" } },
    ],
  }
  const models = draft?.models ?? []
  const right: ViewLine[] = [
    ...modelLines(ctx.admin, draft, models, current, p.id, sep),
    row(),
    ...(draft ? settingsPreview(ctx.admin, draft).map((l): ViewLine => ({ kind: "code", text: l })) : []),
  ]
  const rightNode: UiNode = {
    type: "column",
    children: [
      fixed({ type: "rule", label: `Models (${models.length}) and settings.json` }),
      { node: text(right, "provider.models") },
    ],
  }
  return page(ctx, p.id, split(ctx, left, rightNode), providerKeys(s))
}

// ───────── ChatGPT page ─────────

/** Tree keys of remembered registrations; account ids never start with it. */
export const REMEMBERED = "remembered:"

function accountItems(accounts: ProviderAccount[], remembered: ProviderRememberedAccount[]): UiTreeItem[] {
  const again = remembered.map((r): UiTreeItem => {
    const name = r.email ?? r.id
    const twin = remembered.some((o) => o !== r && (o.email ?? o.id) === name)
    return {
      key: `${REMEMBERED}${r.id}`,
      row: [seg(`Sign in again as ${name}`, "text"), ...(twin ? [seg(`  (${r.id})`, "dim")] : [])],
      aside: [seg("signed out", "muted")],
    }
  })
  return [...accountRows(accounts), ...again]
}

function accountRows(accounts: ProviderAccount[]): UiTreeItem[] {
  return accounts.map((a) => {
    const state: Status = a.signedOut
      ? { text: "signed out", tone: "warning" }
      : a.active
        ? { text: "active", tone: "accent" }
        : { text: "signed in", tone: "muted" }
    const name = accountName(a)
    const twin = accounts.some((b) => b !== a && accountName(b) === name)
    return {
      key: a.id,
      row: [
        seg(name, a.active ? "accent" : "text"),
        ...(a.name && a.email ? [seg(`  ${a.name}`, "muted")] : []),
        ...(twin ? [seg(`  (${a.id})`, "dim")] : []),
      ],
      aside: [seg(state.text, state.tone)],
    }
  })
}

export function chatgptPage(ctx: PageContext): UiNode {
  const s = chatgptSummary(ctx)
  const sep = ctx.sep
  const current = ctx.session.info().model
  const plan = ctx.session.providers().find((p) => p.id === CHATGPT_PROVIDER)
  const dialect = plan?.dialect ?? "openai-responses"
  const a = s.activeAccount
  const status: ViewSegment[] = s.error
    ? [seg(s.error, "error")]
    : !s.accounts.length
      ? s.remembered.length
        ? [seg("signed out", "warning"), seg(` ${sep} sign in again to use it`, "muted")]
        : [seg("not signed in", "muted")]
      : !a
        ? [seg("no active account", "warning")]
        : a.signedOut
          ? [seg("signed out", "warning"), seg(` ${sep} sign in again to use it`, "muted")]
          : s.active
            ? [seg(USING_PLAN, "accent"), seg(`  ${accountName(a)}`, "muted")]
            : [seg(`signed in as ${accountName(a)}`, "success")]
  const details: ViewLine[] = [
    row(seg("ChatGPT", "text"), seg(`  sign-in provider ${sep} built in`, "muted")),
    row(),
    row(label("Status"), ...status),
    row(label("Protocol"), seg(dialect, "text"), seg(` ${sep} OpenAI Responses API`, "muted")),
    row(label("Billing"), seg(`${COPY.billing} ${sep} ${COPY.noApiKey}`, "text")),
    row(label("Usage"), seg(MANAGE_USAGE, "accent"), seg(`  ${USAGE_LINK}`, "muted")),
    row(label("Test"), ...fullTest(s.test)),
  ]
  const testable = !!ctx.admin.draft(CHATGPT_PROVIDER)
  const actions = buttons(
    ...(s.ready ? [button(CHATGPT.use, "Use model", true)] : []),
    ...(s.ready && testable ? [button(CHATGPT.test, "Test")] : []),
    button(CHATGPT.usage, MANAGE_USAGE),
  )
  const expired = s.accounts.filter((x) => x.signedOut)
  const lw = leftWidth(ctx.width)
  const expiredText = COPY.expired(expired.map(accountName).join(", "))
  const selected = s.accounts.find((x) => x.id === ctx.account) ?? s.accounts[0]
  const rows = s.accounts.length + s.remembered.length
  const accountBlock: { size?: number; node: UiNode }[] = rows
    ? [
        {
          size: Math.min(rows, 8),
          node: { type: "tree", id: CHATGPT.accounts, items: accountItems(s.accounts, s.remembered) },
        },
        ...(expired.length
          ? [fixed(text([{ kind: "warning", text: expiredText }]), wrapCount(expiredText, lw))]
          : []),
        fixed(
          buttons(
            ...(selected && !selected.signedOut && !selected.active
              ? [button(CHATGPT.switch, "Switch")]
              : []),
            ...(selected && !selected.signedOut ? [button(CHATGPT.signOut, "Sign out")] : []),
            button(CHATGPT.continue, CONTINUE_WITH_CHATGPT, !s.ready),
          ),
        ),
        ...(s.reuse
          ? [fixed(text([row(seg(`${CONTINUE_WITH_CHATGPT}: signs in again as ${s.reuse.name}`, "muted"))]))]
          : []),
        ...(s.reuse
          ? []
          : [fixed(text([{ kind: "muted", text: COPY.accountsHelp }]), wrapCount(COPY.accountsHelp, lw))]),
      ]
    : [
        fixed(text([{ kind: "text", text: COPY.noAccounts }]), wrapCount(COPY.noAccounts, lw)),
        fixed(buttons(button(CHATGPT.continue, CONTINUE_WITH_CHATGPT, true))),
      ]
  const left: UiNode = {
    type: "column",
    children: [
      ...loginNode(ctx, leftWidth(ctx.width)),
      fixed(text(details), details.length),
      fixed({ type: "spacer" }),
      fixed(actions),
      fixed({ type: "spacer" }),
      fixed({ type: "rule", label: `Accounts (${rows})` }),
      ...accountBlock,
      { node: { type: "spacer" } },
    ],
  }
  const models = chatgptModels(ctx.session)
  const draft = ctx.admin.draft(CHATGPT_PROVIDER)
  const right: ViewLine[] = [
    ...(models.length
      ? modelLines(ctx.admin, draft, models, current, CHATGPT_PROVIDER, sep)
      : [{ kind: "muted" as const, text: "The plan's models appear after you sign in." }]),
    row(),
    row(seg("Stored in", "muted")),
    { kind: "text", text: COPY.storedIn },
    { kind: "muted", text: COPY.signOutDeletes },
  ]
  const rightNode: UiNode = {
    type: "column",
    children: [
      fixed({ type: "rule", label: `Models (${models.length})` }),
      { node: text(right, "chatgpt.models") },
    ],
  }
  return page(ctx, "ChatGPT", split(ctx, left, rightNode), chatgptKeys(s))
}

// ───────── Add page ─────────

export function addPage(ctx: PageContext, filterQuery: string, selectedVendorId: string | undefined): UiNode {
  const dialects = new Set(ctx.admin.dialects())
  const availableProtocols = PROTOCOL_BUTTONS.filter((p) => dialects.has(p.id))
  const vendors = ctx.vendors
  const q = filterQuery.trim().toLowerCase()
  const filteredVendors = vendors
    .filter((v) => !q || v.id.toLowerCase().includes(q) || v.name.toLowerCase().includes(q))
    .sort((a, b) => {
      const ap = POPULAR_IDS.has(a.id) ? 0 : 1
      const bp = POPULAR_IDS.has(b.id) ? 0 : 1
      return ap - bp || a.name.localeCompare(b.name)
    })
  const vendorItems: UiTreeItem[] = filteredVendors.slice(0, 40).map((v) => ({
    key: v.id,
    row: [seg(v.name, "text"), seg(` (${v.id})`, "muted")],
    aside: [seg(v.dialect ?? "pick protocol", v.dialect ? "muted" : "warning")],
  }))
  const pickedVendor = filteredVendors.find((v) => v.id === selectedVendorId) ?? filteredVendors[0]
  const buttonRow = (items: readonly { id: string; label: string }[], prefix: string): UiNode => ({
    type: "row",
    gap: 1,
    children: items.map((item) => ({
      size: Math.max(10, item.label.length + 5),
      node: { type: "button" as const, id: `${prefix}:${item.id}`, key: item.id, label: item.label },
    })),
  })
  const catalogBlock: UiNode = ctx.vendorsLoading
    ? {
        type: "text",
        lines: [
          row(
            { kind: "spinner", tone: "accent" },
            seg(` Loading vendor catalog from models.dev${ctx.more}`, "muted"),
          ),
        ],
      }
    : vendorItems.length
      ? { type: "tree", id: VENDOR_LIST_ID, items: vendorItems }
      : text([
          {
            kind: "muted",
            text: q
              ? `No catalog vendor matches "${filterQuery.trim()}". Use a protocol button above or Custom form.`
              : "Catalog unavailable offline: pick a protocol button above or open Custom form.",
          },
        ])
  const filterChildren: { node: UiNode; size?: number }[] = [
    {
      node: {
        type: "input",
        id: VENDOR_FILTER_ID,
        activate: "/",
        placeholder: `Filter vendors (e.g. kimi, qwen, ollama, together)${ctx.more}`,
      },
    },
  ]
  if (pickedVendor) {
    const name = `Add ${pickedVendor.id}`
    filterChildren.push({
      size: Math.min(24, Math.max(12, name.length + 5)),
      node: {
        type: "button",
        id: BTN_ADD_SELECTED_VENDOR,
        key: pickedVendor.id,
        label: name,
        tone: "accent",
      },
    })
  }
  const signIn: { size?: number; node: UiNode }[] = []
  if (canSignIn(ctx.admin)) {
    const s = chatgptSummary(ctx)
    signIn.push(fixed({ type: "rule", label: "Sign in" }), {
      size: 1,
      node: {
        type: "row",
        gap: 2,
        children: [
          fixed(text([row(seg("ChatGPT", "text"))]), 10),
          { node: text([row(seg("Use your ChatGPT plan (Plus or Pro)", "muted"))]) },
          s.accounts.length
            ? button(BTN_ADD_CHATGPT, `Manage ${plural(s.accounts.length, "account")}`)
            : button(BTN_ADD_CHATGPT, CONTINUE_WITH_CHATGPT, true),
        ],
      },
    })
  }
  const body: UiNode = {
    type: "column",
    children: [
      fixed(text([{ kind: "muted", text: COPY.addIntro }]), wrapCount(COPY.addIntro, ctx.width)),
      fixed({ type: "spacer" }),
      ...signIn,
      fixed({ type: "rule", label: "API key: popular vendors" }),
      fixed(buttonRow(POPULAR_ROW_1, "vendor")),
      fixed(buttonRow(POPULAR_ROW_2, "vendor")),
      fixed({ type: "rule", label: "Custom / local protocols" }),
      fixed({
        type: "row",
        gap: 1,
        children: [
          ...availableProtocols.map((p) => ({
            size: Math.max(12, p.label.length + 5),
            node: { type: "button" as const, id: `protocol:${p.id}`, key: p.id, label: p.label },
          })),
          {
            size: 18,
            node: { type: "button" as const, id: BTN_CUSTOM, label: "Custom form", tone: "accent" as const },
          },
        ],
      }),
      fixed({
        type: "rule",
        label: vendors.length
          ? `Search catalog (${filteredVendors.length}/${vendors.length} vendors, / to filter)`
          : "Search catalog (/ to filter)",
      }),
      fixed({ type: "row", gap: 1, children: filterChildren }),
      { node: catalogBlock },
    ],
  }
  return page(ctx, "Add", body, [
    ["enter", "choose"],
    ["/", "filter vendors"],
  ])
}
