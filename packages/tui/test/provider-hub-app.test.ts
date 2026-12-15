import { expect, test } from "bun:test"
import type { ProviderAdmin, SessionControl } from "@amira/api"
import commandsExtension from "../../../extensions/commands/src/index.ts"
import { setup, waitFor } from "./app-harness.ts"

test("fullscreen /provider: the card wall drills into pages, opens forms and returns to the page they came from", async () => {
  const savedIds: string[] = []
  const providers = [
    { id: "deepseek", dialect: "openai-chat", baseUrl: "https://api.deepseek.com", hasKey: true },
    {
      id: "anthropic",
      dialect: "anthropic-messages",
      baseUrl: "https://api.anthropic.com",
      hasKey: false,
      apiKeyEnv: "ANTHROPIC_API_KEY",
    },
  ]
  const admin: ProviderAdmin = {
    dialects: () => ["openai-chat", "openai-responses", "anthropic-messages", "google-gemini"],
    cachedVendors: () => [
      {
        id: "deepseek",
        name: "DeepSeek",
        dialect: "openai-chat",
        baseUrl: "https://api.deepseek.com/v1",
        env: ["DEEPSEEK_API_KEY"],
        models: ["deepseek-chat"],
      },
      {
        id: "anthropic",
        name: "Anthropic",
        dialect: "anthropic-messages",
        baseUrl: "https://api.anthropic.com",
        env: ["ANTHROPIC_API_KEY"],
        models: ["claude-sonnet-4-5"],
      },
    ],
    vendors: async () => admin.cachedVendors!(),
    exists: (id) => providers.some((p) => p.id === id),
    draft: (id) =>
      id === "deepseek"
        ? {
            id,
            dialect: "openai-chat",
            baseUrl: "https://api.deepseek.com",
            keySource: "auth",
            models: ["deepseek-chat"],
          }
        : id === "anthropic"
          ? {
              id,
              dialect: "anthropic-messages",
              baseUrl: "https://api.anthropic.com",
              keySource: "env",
              apiKeyEnv: "ANTHROPIC_API_KEY",
              models: ["claude-sonnet-4-5"],
            }
          : undefined,
    storedKeyHint: (id) => (id === "deepseek" ? "…wxyz" : undefined),
    envIsSet: () => false,
    listModels: async () => [],
    describeModels: (_d, ids) => ids.map((id) => ({ id, inCatalog: false })),
    test: async () => ({ ok: true, latencyMs: 10, message: "OK" }),
    save: async (draft) => {
      savedIds.push(draft.id)
      return `Saved ${draft.id}`
    },
    remove: async () => "Removed",
    setKey: async () => "Stored",
  }
  const control = {
    providers: () => providers,
    models: () => ["deepseek/deepseek-chat"],
    setModel: () => {},
    setThinking: () => {},
    info: () => ({
      id: "s1",
      cwd: "/work",
      model: { provider: "deepseek", model: "deepseek-chat" },
      contextWindow: 128_000,
      busy: false,
      shell: "auto",
    }),
    providerAdmin: admin,
  } as unknown as SessionControl

  const app = await setup([], {
    cols: 120,
    rows: 32,
    extensions: [commandsExtension],
    control,
  })
  const clickText = (text: string, offset = 2) => {
    const y = app.screen.lines.findIndex((line) => line.includes(text))
    expect(y).toBeGreaterThanOrEqual(0)
    const x = app.screen.lines[y]!.indexOf(text) + offset
    app.terminal.send(`\x1b[<0;${x + 1};${y + 1}M\x1b[<0;${x + 1};${y + 1}m`)
  }
  try {
    app.terminal.send("/provider\r")
    await waitFor(() => app.live().includes("+ Add provider"), "provider wall opened", 1000)
    // The wall opens on the provider in use, with each card's status and next step.
    expect(app.live()).toContain("› deepseek")
    expect(app.live()).toContain("key missing")
    expect(app.live()).toContain("k set key")

    // 1. Enter drills into the provider's page; Esc goes back to the wall.
    app.terminal.send("\r")
    await waitFor(() => app.live().includes("[Remove]"), "deepseek page opened", 1000)
    expect(app.live()).toContain("Providers / deepseek")
    expect(app.live()).toContain("auth.json (…wxyz)")
    app.terminal.send("\x1b")
    await waitFor(() => app.live().includes("+ Add provider"), "back on the wall", 1000)

    // 2. A double click opens a card; e opens the edit form, Cancel comes back to the page.
    clickText("anthropic")
    clickText("anthropic")
    await waitFor(() => app.live().includes("Providers / anthropic"), "anthropic page opened", 1000)
    expect(app.live()).toContain("No key: set ANTHROPIC_API_KEY in your shell")
    app.terminal.send("e")
    await waitFor(() => app.live().includes("Edit provider · anthropic"), "edit form opened", 1000)
    clickText("[ Cancel ]")
    await waitFor(() => app.live().includes("Providers / anthropic"), "back on the page after cancel", 1000)
    // Focus is back on the button that was used.
    expect(app.live()).toContain("› [Edit]")

    // 3. a opens the Add page; a protocol opens the add form, Cancel returns to the Add page.
    app.terminal.send("a")
    await waitFor(() => app.live().includes("Custom / local protocols"), "add page opened", 1000)
    clickText("[OpenAI-Compat]")
    await waitFor(() => app.live().includes("Base URL *"), "add form opened from the hub", 1000)
    expect(app.live()).toContain("[ auth.json ] [ Environment variable ] [ No key ]")
    clickText("[ Cancel ]")
    await waitFor(() => app.live().includes("Custom / local protocols"), "back on the add page", 1000)

    // 4. Esc walks back to the wall; d on the provider in use fails, and the reopened page says why.
    app.terminal.send("\x1b")
    await waitFor(() => app.live().includes("+ Add provider"), "wall again", 1000)
    app.terminal.send("\x1b[H")
    await waitFor(() => app.live().includes("› deepseek"), "deepseek selected", 1000)
    app.terminal.send("d")
    await waitFor(() => app.live().includes("Providers / deepseek"), "deepseek page after the error", 1000)
    expect(app.live()).toContain('provider "deepseek" is in use')

    // 5. The Close button closes the hub.
    clickText("[Close]")
    await waitFor(() => !app.live().includes("Providers / deepseek"), "hub closed", 1000)
    expect(savedIds).toEqual([])
  } finally {
    app.terminal.send("\x03")
    await Bun.sleep(20)
    app.terminal.send("\x03\x03")
    await app.exited
  }
})
