import { expect, test } from "bun:test"
import type { ViewControl, ViewDefinition, ViewInput } from "@amira/api"
import { PromptHistory } from "../src/prompt-history.ts"
import { closeImageApp, setup, userTexts, waitFor } from "./app-harness.ts"

/** A full-screen page: "c" claims the input for a thread, "p" pushes a page, "r" releases. */
function threadFixture(
  opts: { cols?: number; rows?: number; claim?: Partial<ViewInput>; claimOnOpen?: boolean } = {},
) {
  const sent: string[] = []
  let control!: ViewControl
  const claim = (): ViewInput => ({
    placeholder: "Message the thread",
    hint: "thread oc_12ab",
    submit: (text) => void sent.push(text),
    ...opts.claim,
  })
  const definition: ViewDefinition = {
    kind: "thread",
    title: () => "Thread oc_12ab",
    render: () => [{ kind: "text", text: "Thread body" }],
    keys: [
      { key: "c", label: "claim", run: (_data, view) => view.setInput?.(claim()) },
      { key: "p", label: "page", run: (_data, view) => view.pushPage({ title: "Details" }) },
      { key: "r", label: "release", run: (_data, view) => view.setInput?.(undefined) },
    ],
    onOpen: (_data, view) => {
      control = view
      if (opts.claimOnOpen) view.setInput?.(claim())
    },
  }
  let open!: () => boolean
  const history = new PromptHistory()
  history.add(["earlier main prompt"])
  return {
    sent,
    claim,
    control: () => control,
    open: () => open(),
    start: () =>
      setup([{ text: "main reply" }], {
        cols: opts.cols ?? 100,
        rows: opts.rows ?? 30,
        tuiCommands: true,
        promptHistory: history,
        extensions: [
          (api) => {
            open = () => api.openView?.({ kind: "thread" }) ?? false
            api.registerView(definition)
            api.registerCommand({
              name: "thread",
              description: "Open a thread",
              run: (args, ctx) =>
                void ctx.openView?.({ kind: "thread", ...(args === "dock" ? { placement: "dock" } : {}) }),
            })
          },
        ],
      }),
  }
}

for (const cols of [160, 100, 64]) {
  test(`${cols} cols: a view without a claim hides the composer; keys never reach main`, async () => {
    const f = threadFixture({ cols })
    const s = await f.start()
    try {
      s.terminal.send("main draft")
      await waitFor(() => s.live().includes("› main draft"), "main draft")
      s.terminal.send("\x15/thread\r")
      await waitFor(() => s.live().includes("Thread body"), "view open")
      // The draft typed before the command was the command itself; type another main draft.
      expect(s.live()).not.toContain("Message Amira")
      expect(s.live()).not.toContain("╭")
      const footer = s.screen.lines.at(-1)!
      expect(footer).toMatch(/ m1 · auto$/)
      expect(footer).not.toContain("input")
      expect(footer).toContain("esc close")
      // Typing, Tab, F6, i and Enter all stay with the page.
      s.terminal.send("hello\t\x1b[17~i\r")
      await Bun.sleep(60)
      expect(s.live()).not.toContain("hello")
      expect(s.live()).not.toContain("Message Amira")
      expect(userTexts(s.agent)).toEqual([])
      expect(s.mock.requests).toHaveLength(0)
      s.terminal.send("\x1b[27u")
      await waitFor(() => s.live().includes("Message Amira"), "composer back after Esc")
      expect(s.live()).not.toContain("hello")
    } finally {
      f.control()?.close()
      await closeImageApp(s)
    }
  })

  test(`${cols} cols: a claimed composer shows the view's placeholder and label and sends to the view`, async () => {
    const f = threadFixture({ cols })
    const s = await f.start()
    try {
      s.terminal.send("/thread\r")
      await waitFor(() => s.live().includes("Thread body"), "view open")
      s.terminal.send("c")
      await waitFor(() => s.live().includes("Message the thread"), "claimed placeholder")
      const border = s.screen.lines.find((line) => line.includes("thread oc_12ab") && line.startsWith("╰"))
      expect(border).toBeDefined()
      expect(border).toContain("→ thread oc_12ab")
      expect(border).not.toContain("m1")
      // The claim takes the keyboard to the composer; Enter gives the text to the view, never main.
      expect(s.screen.lines.at(-1)).toContain("esc → view")
      s.terminal.send("hi there\r")
      await waitFor(() => f.sent.length === 1, "submitted")
      expect(f.sent).toEqual(["hi there"])
      await Bun.sleep(40)
      expect(userTexts(s.agent)).toEqual([])
      expect(s.mock.requests).toHaveLength(0)
      expect(s.live()).toContain("Message the thread")
      expect(s.live()).toContain("Thread body")
    } finally {
      f.control()?.close()
      await closeImageApp(s)
    }
  })
}

test("a claimed composer keeps lists, history and the main draft to itself; Esc and Ctrl+C go back to the view", async () => {
  const f = threadFixture()
  const s = await f.start()
  try {
    // An extension opens the view over a main draft: the draft waits and comes back at the end.
    s.terminal.send("main draft")
    await waitFor(() => s.live().includes("› main draft"), "main draft")
    expect(f.open()).toBe(true)
    await waitFor(() => s.live().includes("Thread body"), "view open")
    expect(s.live()).not.toContain("main draft")
    s.terminal.send("c")
    await waitFor(() => s.live().includes("Message the thread"), "claimed, empty")
    expect(s.live()).not.toContain("main draft")
    // No slash list, no prompt history: "/" is text and Up does not recall "earlier main prompt".
    s.terminal.send("/")
    await waitFor(() => s.live().includes("› /"), "slash typed")
    await Bun.sleep(40)
    expect(s.live()).not.toContain("Open a thread")
    s.terminal.send("[A")
    await Bun.sleep(40)
    expect(s.live()).not.toContain("earlier main prompt")
    expect(s.live()).not.toContain("› /thread")
    // Esc with a draft goes back to the view and keeps the draft.
    s.terminal.send("draft")
    await waitFor(() => s.live().includes("› draft"), "view draft")
    expect(s.screen.lines.at(-1)).toContain("esc → view")
    s.terminal.send("[27u")
    await waitFor(() => s.screen.lines.at(-1)!.includes("tab → input"), "view focused")
    expect(s.live()).toContain("› draft")
    // Ctrl+C in the composer clears the draft, then goes back to the view; main is never interrupted.
    s.terminal.send("	")
    await waitFor(() => s.screen.lines.at(-1)!.includes("esc → view"), "composer focused")
    s.terminal.send("")
    await waitFor(() => s.live().includes("Message the thread"), "draft cleared")
    expect(s.live()).toContain("Thread body")
    s.terminal.send("")
    await waitFor(() => s.screen.lines.at(-1)!.includes("tab → input"), "back to the view")
    expect(s.live()).toContain("Thread body")
    // Closing the view brings the main draft back.
    s.terminal.send("[27u")
    await waitFor(() => s.live().includes("› main draft"), "main draft restored")
    expect(f.sent).toEqual([])
    expect(userTexts(s.agent)).toEqual([])
  } finally {
    f.control()?.close()
    await closeImageApp(s)
  }
})

test("a claim belongs to its page; releasing it hides the composer and the keys stay with the view", async () => {
  const f = threadFixture()
  const s = await f.start()
  try {
    s.terminal.send("/thread\r")
    await waitFor(() => s.live().includes("Thread body"), "view open")
    s.terminal.send("c")
    await waitFor(() => s.live().includes("Message the thread"), "claimed")
    // Esc gives the keys back to the view: p pushes a page, which starts without a claim.
    s.terminal.send("\x1b[27u")
    await waitFor(() => s.screen.lines.at(-1)!.includes("tab → input"), "view focused")
    s.terminal.send("p")
    await waitFor(() => s.live().includes("Details"), "pushed page")
    expect(s.live()).not.toContain("Message the thread")
    expect(s.live()).not.toContain("╭")
    // Popping restores the root page's claim, and the keyboard goes back to the composer.
    s.terminal.send("\x1b[27u")
    await waitFor(() => s.live().includes("Message the thread"), "claim restored")
    // Release while the composer has focus: the keyboard returns to the view.
    s.terminal.send("x")
    await waitFor(() => s.live().includes("› x"), "typing in the composer")
    f.control().setInput?.(undefined)
    await waitFor(() => !s.live().includes("› x"), "composer hidden")
    s.terminal.send("y\r")
    await Bun.sleep(40)
    expect(f.sent).toEqual([])
    expect(userTexts(s.agent)).toEqual([])
    s.terminal.send("c")
    await waitFor(() => s.live().includes("Message the thread"), "claimed again, empty")
    expect(s.live()).not.toContain("› x")
  } finally {
    f.control()?.close()
    await closeImageApp(s)
  }
})

test("a claim made on open takes the keyboard: view keys like q and i are text", async () => {
  const f = threadFixture({ claimOnOpen: true })
  const s = await f.start()
  try {
    s.terminal.send("/thread\r")
    await waitFor(() => s.live().includes("Message the thread"), "claimed on open")
    expect(s.screen.lines.at(-1)).toContain("esc → view")
    s.terminal.send("quick question\r")
    await waitFor(() => f.sent.length === 1, "submitted")
    s.terminal.send("i am\r")
    await waitFor(() => f.sent.length === 2, "submitted again")
    expect(f.sent).toEqual(["quick question", "i am"])
    expect(s.live()).toContain("Thread body")
    await Bun.sleep(40)
    expect(userTexts(s.agent)).toEqual([])
    expect(s.mock.requests).toHaveLength(0)
  } finally {
    f.control()?.close()
    await closeImageApp(s)
  }
})

test("main-only keys stay off in a claimed composer: ? is text, Shift+Tab keeps the mode", async () => {
  const f = threadFixture({ claimOnOpen: true })
  const s = await f.start()
  try {
    s.terminal.send("/thread\r")
    await waitFor(() => s.live().includes("Message the thread"), "claimed on open")
    const mode = s.agent.permissions.mode
    s.terminal.send("\x1b[Z")
    await Bun.sleep(40)
    expect(s.agent.permissions.mode).toBe(mode)
    s.terminal.send("?")
    await waitFor(() => s.live().includes("› ?"), "? typed")
    expect(s.live()).toContain("Thread body")
    // From the view's keys too, an unbound ? moves to the composer as text.
    s.terminal.send("\x15\x1b[27u")
    await waitFor(() => s.screen.lines.at(-1)!.includes("tab → input"), "view focused")
    s.terminal.send("? what\r")
    await waitFor(() => f.sent.length === 1, "submitted")
    expect(f.sent).toEqual(["? what"])
    expect(s.live()).toContain("Thread body")
  } finally {
    f.control()?.close()
    await closeImageApp(s)
  }
})

test("a failed send shows in the border and puts the text back", async () => {
  const f = threadFixture({
    claim: {
      submit: () => Promise.reject(new Error("thread is closed")),
    },
  })
  const s = await f.start()
  try {
    s.terminal.send("/thread\r")
    await waitFor(() => s.live().includes("Thread body"), "view open")
    s.terminal.send("c")
    await waitFor(() => s.live().includes("Message the thread"), "claimed")
    s.terminal.send("lost?\r")
    await waitFor(() => s.live().includes("✗ thread is closed"), "error in the border")
    expect(s.live()).toContain("› lost?")
    expect(userTexts(s.agent)).toEqual([])
  } finally {
    f.control()?.close()
    await closeImageApp(s)
  }
})

test("opting in keeps prompt history and completions for a claimed composer", async () => {
  const f = threadFixture({ claim: { history: true, completions: true } })
  const s = await f.start()
  try {
    s.terminal.send("/thread\r")
    await waitFor(() => s.live().includes("Thread body"), "view open")
    s.terminal.send("c")
    await waitFor(() => s.live().includes("Message the thread"), "claimed")
    s.terminal.send("\x1b[A")
    await waitFor(() => s.live().includes("› /thread"), "history recalls the last main prompt")
    s.terminal.send("\x15/thr")
    await waitFor(() => s.live().includes("Open a thread"), "the command list")
    s.terminal.send("\x15sent\r")
    await waitFor(() => f.sent.length === 1, "sent")
    s.terminal.send("\x1b[A")
    await waitFor(() => s.live().includes("› sent"), "recorded in history")
  } finally {
    f.control()?.close()
    await closeImageApp(s)
  }
})

test("a dock never claims the composer; /settings hides it", async () => {
  const f = threadFixture()
  const s = await f.start()
  try {
    s.terminal.send("/thread dock\r")
    await waitFor(() => s.live().includes("Thread body"), "dock open")
    f.control().setInput?.(f.claim())
    await Bun.sleep(40)
    expect(s.live()).toContain("Message Amira")
    expect(s.live()).not.toContain("Message the thread")
    s.terminal.send("\x1b[27u")
    await waitFor(() => !s.live().includes("Thread body"), "dock closed")
    s.terminal.send("/settings\r")
    await waitFor(() => s.live().includes("Settings"), "settings open")
    expect(s.live()).not.toContain("Message Amira")
    s.terminal.send("\x1b[27u")
    await waitFor(() => s.live().includes("Message Amira"), "settings closed")
  } finally {
    f.control()?.close()
    await closeImageApp(s)
  }
})
