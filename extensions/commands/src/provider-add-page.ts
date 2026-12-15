import type { UiNode, UiTreeItem } from "@amira/api"
import { CONTINUE_WITH_CHATGPT, canSignIn } from "./chatgpt-command.ts"
import {
  BTN_ADD_CHATGPT,
  BTN_ADD_SELECTED_VENDOR,
  BTN_CUSTOM,
  button,
  buttonRows,
  buttons,
  COPY,
  cellWidth,
  fixed,
  type PageContext,
  page,
  plural,
  row,
  type Sized,
  seg,
  text,
  VENDOR_FILTER_ID,
  VENDOR_LIST_ID,
  wrapCount,
} from "./provider-pages.ts"
import { chatgptSummary } from "./provider-summary.ts"

/** The Add page of /provider: sign in, a popular vendor, a protocol, or the catalog. */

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
  const choice = (id: string, key: string, label: string, min: number): Sized => ({
    size: Math.max(min, cellWidth(label) + 4),
    node: { type: "button", id, key, label },
  })
  const buttonRow = (items: readonly { id: string; label: string }[], prefix: string): Sized =>
    buttonRows(
      ctx.width,
      items.map((item) => choice(`${prefix}:${item.id}`, item.id, item.label, 10)),
    )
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
    const action = s.accounts.length
      ? button(BTN_ADD_CHATGPT, `Manage ${plural(s.accounts.length, "account")}`)
      : button(BTN_ADD_CHATGPT, CONTINUE_WITH_CHATGPT, true)
    const about = text([
      row(seg("ChatGPT", "text"), seg(`  Use your ChatGPT plan ${ctx.sep} no API key`, "muted")),
    ])
    signIn.push(
      fixed({ type: "rule", label: "Sign in" }),
      // Side by side when there is room, else the button under the text.
      ctx.width >= 40 + action.size
        ? fixed({ type: "row", gap: 2, children: [{ node: about }, action] })
        : { size: 2, node: { type: "column", children: [fixed(about), fixed(buttons(action))] } },
    )
  }
  const body: UiNode = {
    type: "column",
    children: [
      fixed(text([{ kind: "muted", text: COPY.addIntro }]), wrapCount(COPY.addIntro, ctx.width)),
      fixed({ type: "spacer" }),
      ...signIn,
      fixed({ type: "rule", label: "API key: popular vendors" }),
      buttonRow(POPULAR_ROW_1, "vendor"),
      buttonRow(POPULAR_ROW_2, "vendor"),
      fixed({ type: "rule", label: "Custom / local protocols" }),
      buttonRows(ctx.width, [
        ...availableProtocols.map((p) => choice(`protocol:${p.id}`, p.id, p.label, 12)),
        button(BTN_CUSTOM, "Custom form", true),
      ]),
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
