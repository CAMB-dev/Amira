// B/D deliberate oracles: rounded title/footer borders, normal bold titles, › cursors and filter: label.
import { expect, spyOn, test } from "bun:test"
import type { AgentStatusState, AskQuestion } from "@amira/api"
import { EventBus } from "@amira/core"
import { UiRequests } from "@amira/host"
import { bold, CURSOR_MARKER, defaultTheme, key, stripAnsi, textKey, visibleWidth } from "@amira/tui-kit"
import { plain } from "../../tui-kit/test/context.ts"
import { Dialog, type DialogAnswer, type DialogRequest, dialogEchoLines } from "../src/dialog.ts"
import { defaultKeys, Keybindings } from "../src/keybindings.ts"

function open(request: DialogRequest, keys?: Keybindings) {
  const answers: DialogAnswer[] = []
  const dialog = new Dialog(request, (a) => answers.push(a), keys)
  const type = (text: string) => {
    for (const ch of text) dialog.handleInput(textKey(ch))
  }
  const press = (...names: string[]) => {
    for (const n of names) dialog.handleInput(key(n as never))
  }
  /**
   * Behavioral rows without the shared padded frame; raw frame geometry is asserted separately.
   * Text rows (messages, filter) read two cells in, level with the option labels after "› ".
   */
  const rows = (width = 60) =>
    dialog.render(width, plain).flatMap((l, i, frame) => {
      const row = stripAnsi(l.replace(CURSOR_MARKER, ""))
      if (row.startsWith("╭─ ")) return [row.slice(3).replace(/─*╮$/, "").trimEnd()]
      if (row.startsWith("╰")) return []
      if (row.startsWith("│ ")) {
        const content = row.slice(2, -2).trimEnd()
        return [i === frame.length - 2 || !content || /^\s|^›/.test(content) ? content : `  ${content}`]
      }
      return [row]
    })
  return { dialog, answers, type, press, rows }
}

const select = (options: string[]) => open({ kind: "select", requestId: "r1", title: "Model", options })

test("local select header handles appearance keys without selecting or filtering", () => {
  const answers: DialogAnswer[] = []
  const previews: string[] = []
  let appearance = "auto"
  const dialog = new Dialog(
    { kind: "select", requestId: "theme", title: "Theme", options: ["amira", "amber"] },
    (answer) => answers.push(answer),
    undefined,
    {
      changed: (name) => previews.push(name),
      header: () => `Appearance: [${appearance}]`,
      handleInput: (event) => {
        if (event.type !== "key" || !["tab", "left", "right"].includes(event.name)) return false
        appearance = "light"
        return true
      },
    },
  )
  expect(stripAnsi(dialog.render(60, plain).join("\n"))).toContain("Appearance: [auto]")
  for (const name of ["tab", "left", "right"] as const) expect(dialog.handleInput(key(name))).toBe(true)
  expect(stripAnsi(dialog.render(60, plain).join("\n"))).toContain("Appearance: [light]")
  expect(previews).toEqual([])
  expect(answers).toEqual([])
  dialog.handleInput(key("down"))
  expect(previews).toEqual(["amber"])
  dialog.maxRows = 3
  const rows = dialog.render(20, plain)
  expect(rows).toHaveLength(3)
  expect(rows.every((row) => visibleWidth(row) <= 20)).toBe(true)
  dialog.handleInput(key("escape"))
  expect(answers).toEqual([undefined])
})

test("host choose refreshes an open filtered, scrolled picker without changing its answer", async () => {
  const bus = new EventBus()
  const ui = new UiRequests(bus)
  const options = Array.from({ length: 15 }, (_, i) => `${i + 1}. Agent ${i + 1}`)
  const presentation = {
    optionLabels: [...options],
    optionStatuses: options.map((): AgentStatusState => "working"),
  }
  let dialog: Dialog | undefined
  let opened = 0
  bus.subscribe((event) => {
    if (event.type !== "ui.request" || event.data.kind !== "select") return
    const data = structuredClone(event.data)
    if (dialog) expect(dialog.update(data)).toBe(true)
    else {
      opened++
      dialog = new Dialog(data, (answer) => {
        expect(ui.respond(data.requestId, answer)).toBeUndefined()
      })
      dialog.maxRows = 7
    }
  })
  const choice = ui.api().choose("Agents", options, { sections: [{ at: 0 }], live: () => presentation })
  await bus.flush()
  const picker = dialog!
  for (const ch of "Agent") picker.handleInput(textKey(ch))
  for (let i = 0; i < 11; i++) picker.handleInput(key("down"))
  const before = stripAnsi(picker.render(100, plain).join("\n"))
  expect(before).toContain("filter: Agent")
  expect(before).toContain("12/15")
  presentation.optionLabels = options.map((option) => `${option} · 1.2k tok`)
  // The transport carries plain display data; the existing dialog receives it in place.
  const statuses = ["done", "failed", "stopped", "paused", "idle", "queued"] as const
  for (const status of statuses) {
    presentation.optionStatuses = options.map(() => status)
    bus.emit("subagent.state", { childSessionId: "child", state: "idle", turns: 1 }, { sessionId: "parent" })
    await bus.flush()
    const frame = stripAnsi(picker.render(100, plain).join("\n"))
    expect(frame).toContain("filter: Agent")
    expect(frame).toContain("12/15")
    expect(frame).toMatch(/›.*12\. Agent 12 · 1\.2k tok/)
    expect(frame).not.toContain("working")
  }
  bus.emit("subagent.state", { childSessionId: "child", state: "idle", turns: 1 }, { sessionId: "parent" })
  await bus.flush()
  expect(opened).toBe(1)
  picker.handleInput(key("enter"))
  expect(await choice).toEqual({ option: options[11]! })
})

test("display refresh keeps numeric and section-key answers bound to opening options", () => {
  const request: DialogRequest = {
    kind: "select",
    requestId: "live",
    title: "Agents",
    options: ["1. First", "2. Second"],
    sections: [{ at: 0, keys: [{ key: "p", label: "print" }] }],
    optionStatuses: ["working", "working"],
  }
  const numeric = open(structuredClone(request))
  expect(
    numeric.dialog.update({
      ...request,
      optionLabels: ["1. First updated", "2. Second updated"],
      optionStatuses: ["done", "paused"],
    }),
  ).toBe(true)
  numeric.type("2")
  expect(numeric.answers).toEqual(["2. Second"])
  const section = open(structuredClone(request))
  section.press("down")
  expect(
    section.dialog.update({
      ...request,
      optionLabels: ["1. First updated", "2. Second updated"],
      optionStatuses: ["done", "paused"],
    }),
  ).toBe(true)
  section.type("p")
  expect(section.answers).toEqual([{ option: "2. Second", key: "p" }])
  expect(section.dialog.update({ ...request, options: ["different"] })).toBe(false)
})

test("local picker footer keeps appearance discoverable when its header is trimmed", () => {
  const dialog = new Dialog(
    { kind: "select", requestId: "theme", title: "Theme", options: ["amira", "amber"] },
    () => {},
    undefined,
    { header: () => "Appearance: [auto] / dark / light", footer: [{ text: "tab appearance", priority: 6 }] },
  )
  for (const maxRows of [1, 2, 3]) {
    dialog.maxRows = maxRows
    for (const width of [20, 60]) {
      const rows = dialog.render(width, plain).map(stripAnsi)
      expect(rows).toHaveLength(maxRows)
      expect(rows.join("\n")).not.toContain("Appearance:")
      expect(rows.at(-1)).toContain("tab appearance")
      expect(rows.every((row) => visibleWidth(row) <= width)).toBe(true)
    }
  }
})

test("dialog footers format rebound and section keys without changing labels or prose", () => {
  const keys = new Keybindings({
    ...defaultKeys({ vscode: false }, "linux"),
    "dialog.choose": ["ctrl+shift+f6"],
    "dialog.cancel": ["alt+escape"],
  })
  const { dialog, answers, rows } = open(
    {
      kind: "select",
      requestId: "labels",
      title: "Choose a Saved Session",
      options: ["Mixed Case Session"],
      searchTexts: ["User Prose"],
      sections: [{ at: 0, keys: [{ key: "d", label: "Delete Session" }] }],
    },
    keys,
  )
  const rendered = rows(160)
  expect(rendered.join("\n")).toContain("Choose a Saved Session")
  expect(rendered.join("\n")).toContain("Mixed Case Session")
  expect(rendered.at(-1)).toBe(
    "↑↓ move · type to filter · ctrl+shift+f6 choose · ctrl+d Delete Session · alt+esc cancel",
  )
  dialog.handleInput(key("f6", { ctrl: true, shift: true }))
  expect(answers).toEqual(["Mixed Case Session"])
})

test("select badges precede titles and stay aligned when filtering without changing answers", () => {
  const d = open({
    kind: "select",
    requestId: "agents",
    title: "Agents",
    options: ["1. First", "2. Second", "Worktree"],
    optionStatuses: ["done", "paused", undefined],
    sections: [{ at: 0, keys: [{ key: "p", label: "print" }] }, { at: 2 }],
  })
  expect(d.rows()).toContain("› 1  ✓ done    First")
  expect(d.rows()).toContain("  2  ‖ paused  Second")
  expect(d.rows()).toContain("  3  Worktree")
  d.type("Second")
  expect(d.rows()).toContain("› ‖ paused  2. Second")
  d.press("enter")
  expect(d.answers).toEqual(["2. Second"])

  const warning = new Dialog(
    {
      kind: "select",
      requestId: "paused",
      title: "Agents",
      options: ["Paused task"],
      optionStatuses: ["paused"],
    },
    () => {},
  )
  const rendered = warning.render(80, {
    ...plain,
    theme: { ...plain.theme, warning: (s) => `warning(${s})` },
  })
  expect(rendered.join("\n")).toContain("warning(‖ paused ) Paused task")
  for (const maxRows of [3, 4, 8]) {
    d.dialog.maxRows = maxRows
    expect(d.dialog.render(24, plain).every((row) => visibleWidth(row) <= 24)).toBe(true)
  }
})

test("select animates only working badges at the shared spinner cadence", () => {
  const clock = spyOn(Date, "now").mockReturnValue(0)
  try {
    const d = open({
      kind: "select",
      requestId: "agents",
      title: "Agents",
      options: ["First", "Second"],
      optionStatuses: ["working", "paused"],
    })
    const first = d.rows()
    expect(first).toContain("› 1  ⠋ working First")
    expect(first).toContain("  2  ‖ paused  Second")
    clock.mockReturnValue(79)
    expect(d.rows()).toEqual(first)
    clock.mockReturnValue(80)
    const next = d.rows()
    expect(next).toContain("› 1  ⠙ working First")
    expect(next).toContain("  2  ‖ paused  Second")

    const paused = open({
      kind: "select",
      requestId: "paused",
      title: "Agents",
      options: ["Only paused"],
      optionStatuses: ["paused"],
    })
    const staticRows = paused.rows()
    clock.mockReturnValue(160)
    expect(paused.rows()).toEqual(staticRows)
  } finally {
    clock.mockRestore()
  }
})

test("select highlights its initial option, and Enter keeps it", () => {
  const d = open({
    kind: "select",
    requestId: "effort",
    title: "Thinking effort",
    options: ["low", "high (current)", "default (not sent)"],
    initial: "high (current)",
  })
  expect(d.rows()).toContain("› 2  high (current)")
  d.press("enter")
  expect(d.answers).toEqual(["high (current)"])
})

test("the selected option's cursor and label are bold accent; other rows stay plain", () => {
  const d = select(["alpha", "beta"])
  const frame = d.dialog.render(60, { theme: defaultTheme, color: true, rows: 20 }).join("\n")
  const lit = (s: string) => bold(defaultTheme.accent(s))
  expect(frame).toContain(lit("›"))
  expect(frame).toContain(lit("alpha"))
  expect(frame).not.toContain(defaultTheme.accent("beta"))
})

test("select navigates and filters from an initial option; Escape cancels", () => {
  const request: DialogRequest = {
    kind: "select",
    requestId: "effort",
    title: "Thinking effort",
    options: ["low", "high", "default (not sent)"],
    initial: "high",
  }
  const moved = open(request)
  moved.press("down", "enter")
  expect(moved.answers).toEqual(["default (not sent)"])
  const filtered = open(request)
  filtered.type("low")
  filtered.press("enter")
  expect(filtered.answers).toEqual(["low"])
  const cancelled = open(request)
  cancelled.press("escape")
  expect(cancelled.answers).toEqual([undefined])
})

test("select scrolls its initial option into view and falls back for an unknown option", () => {
  const options = Array.from({ length: 20 }, (_, i) => `option ${i}`)
  const last = open({ kind: "select", requestId: "r", title: "Pick", options, initial: "option 19" })
  expect(last.rows().some((row) => row.includes("›") && row.includes("option 19"))).toBe(true)
  last.press("enter")
  expect(last.answers).toEqual(["option 19"])
  const unknown = open({ kind: "select", requestId: "r", title: "Pick", options, initial: "missing" })
  unknown.press("enter")
  expect(unknown.answers).toEqual(["option 0"])
})

for (const width of [120, 60]) {
  test(`session picker searches content and CJK, shows snippets below rows and deletes the filtered selection at ${width} columns`, () => {
    const { dialog, type, rows, answers } = open({
      kind: "select",
      requestId: "sessions",
      title: "Resume which session?",
      options: ["s_a Old session", "s_b Database repair"],
      descriptions: ["first prompt", "unrelated prompt"],
      searchTexts: ["other text", "Assistant answer: 数据库连接 NEEDLE"],
      sections: [{ at: 0, choose: "resume", keys: [{ key: "d", label: "delete" }] }],
    })
    type("数据库")
    const rendered = rows(width)
    expect(rendered.join("\n")).toContain("s_b Database repair")
    expect(rendered.join("\n")).not.toContain("s_a")
    const row = rendered.findIndex((s) => s.includes("s_b"))
    expect(rendered[row + 1]).toContain("数据库连接")
    expect(rendered.every((s) => visibleWidth(s) <= width)).toBe(true)
    expect(rendered.join("\n")).toContain("ctrl+d delete")
    dialog.handleInput(key("d", { ctrl: true }))
    expect(answers).toEqual([{ option: "s_b Database repair", key: "d" }])
  })
}

test("session search uses substrings rather than fuzzy matching and ordinary d remains filter text", () => {
  const { type, rows, answers, dialog } = open({
    kind: "select",
    requestId: "r",
    title: "Sessions",
    options: ["s_1 Database"],
    searchTexts: ["MixedCase content"],
    sections: [{ at: 0, keys: [{ key: "d", label: "delete" }] }],
  })
  type("d")
  expect(answers).toEqual([])
  type("b")
  expect(rows().join("\n")).toContain("no match")
  dialog.handleInput(key("backspace"))
  dialog.handleInput(key("backspace"))
  type("mixedcase")
  expect(rows().join("\n")).toContain("MixedCase content")
})

function review(lines: number, options = ["merge", "keep worktree", "discard"]) {
  const diff = Array.from({ length: lines }, (_, i) => `+line ${i + 1}`).join("\n")
  return open({ kind: "diff-review", requestId: "r2", title: "Merge the worktree?", diff, options })
}

const approval = () =>
  open({
    kind: "confirm",
    requestId: "a1",
    title: "Allow bash?",
    message: 'policy\n{"command":"rm -rf build/ && bun run build"}',
    always: true,
    other: true,
    source: "approval",
  })

const QUESTIONS: AskQuestion[] = [
  {
    question: "Which approach do you prefer?",
    header: "Approach",
    options: [
      { label: "Rewrite (Recommended)", description: "Start over" },
      { label: "Patch", description: "Fix it in place" },
    ],
  },
  {
    question: "What else should I do?",
    header: "Extras",
    options: [{ label: "Tests" }, { label: "Docs" }, { label: "Changelog" }],
    multiSelect: true,
  },
]

const ask = (questions = QUESTIONS) =>
  open({ kind: "ask", requestId: "q1", title: `${questions.length} questions`, questions })

test("every dialog is a block with a bar down its left, the question, the options and the keys", () => {
  expect(approval().dialog.render(60, plain)).toEqual([
    "╭─ \u001b[1mAllow bash?\u001b[22m ────────────────────────────────────────────╮",
    "│                                                          │",
    "│ policy                                                   │",
    '│ {"command":"rm -rf build/ && bun run build"}             │',
    "│                                                          │",
    "│   Yes                                                    │",
    "│   Yes, and don't ask again this session                  │",
    "│   No                                                     │",
    "│   Other…  reject and tell the model what to do           │",
    "│                                                          │",
    "│ ↑↓ select · n no · esc stop turn                         │",
    "╰──────────────────────────────────────────────────────────╯",
  ])
  expect(ask().dialog.render(60, plain)).toEqual([
    "╭─ \u001b[1mWhich approach do you prefer?\u001b[22m ──────────────────────────╮",
    "│                                                          │",
    "│ 1/2 · Approach                                           │",
    "│                                                          │",
    "│ › 1  Rewrite (Recommended)                               │",
    "│        Start over                                        │",
    "│   2  Patch                                               │",
    "│        Fix it in place                                   │",
    "│   3  Other…                                              │",
    "│                                                          │",
    "│ ←→ question · ↑↓ move · enter next · esc cancel          │",
    "╰──────────────────────────────────────────────────────────╯",
  ])
  expect(open({ kind: "input", requestId: "i", title: "Name", placeholder: "your name" }).rows()).toEqual([
    "Name",
    "› your name",
    "",
    "enter submit · esc cancel",
  ])
})

test("a confirm starts with nothing selected: Enter and y do nothing until a choice is picked", () => {
  const early = approval()
  // Keys typed into a message just as the approval shows up do not answer it.
  early.type("1y")
  early.press("enter")
  expect(early.answers).toEqual([])
  early.press("down")
  expect(early.rows()[5]).toBe("› Yes")
  expect(early.rows().at(-1)).toBe("↑↓ move · n no · enter choose · esc stop turn")
  early.press("enter")
  expect(early.answers).toEqual([true])
  const no = approval()
  no.type("n")
  expect(no.answers).toEqual([false])
  const always = approval()
  always.press("down", "down", "enter")
  expect(always.answers).toEqual(["always"])
  // A confirm without the extras offers yes and no only; ↑ first picks the last one.
  const plainConfirm = open({ kind: "confirm", requestId: "c", title: "Go?" })
  expect(plainConfirm.rows()).toEqual(["Go?", "", "  Yes", "  No", "", "↑↓ select · n no · esc cancel"])
  plainConfirm.press("up", "enter")
  expect(plainConfirm.answers).toEqual([false])
})

test("Other opens a text field in its row; Esc closes the field, then cancels the dialog", () => {
  const d = approval()
  d.press("up", "enter")
  expect(d.rows().slice(6, 10)).toEqual([
    "  Yes, and don't ask again this session",
    "  No",
    "› Type your answer",
    "",
  ])
  expect(d.rows().at(-1)).toBe("enter submit · esc back")
  // y, n and digits are text in the field, and Enter on nothing typed does nothing.
  d.press("enter")
  d.type("no, use trash")
  expect(d.answers).toEqual([])
  expect(d.rows()[8]).toBe("› no, use trash")
  d.press("escape")
  expect(d.answers).toEqual([])
  // Closed, the text stays with the choice, and choosing it again edits it.
  expect(d.rows()[8]).toContain('› Other… "no, use trash"')
  d.press("enter")
  d.type("!")
  d.press("enter")
  expect(d.answers).toEqual([{ other: "no, use trash!" }])
  const cancel = approval()
  cancel.press("up", "enter", "escape", "escape")
  expect(cancel.answers).toEqual([undefined])
  // Ctrl+C in the field bails out of the whole dialog at once.
  const bail = approval()
  bail.press("up", "enter")
  bail.dialog.handleInput(key("c", { ctrl: true }))
  expect(bail.answers).toEqual([undefined])
})

test("a confirm's always choice says how far it reaches when the asker says so", () => {
  const r: DialogRequest = {
    kind: "confirm",
    requestId: "c",
    title: "Allow bash?",
    always: "for bash (policy)",
  }
  const { rows, press, answers } = open(r)
  expect(rows()[3]).toBe("  Yes, and don't ask again for bash (policy)")
  press("down", "down", "enter")
  expect(answers).toEqual(["always"])
  expect(dialogEchoLines(r, "always", plain.theme)).toEqual([
    "  \u001b[1mAllow bash?\u001b[22m › Yes, and don't ask again for bash (policy)",
  ])
})

test("a digit chooses an option of a short list; it shows before the option", () => {
  const { answers, type, rows } = select(["red", "green", "blue"])
  expect(rows(40)).toContain("› 1  red")
  expect(rows(40)).toContain("  2  green")
  type("2")
  expect(answers).toEqual(["green"])
})

test("in a long list digits filter, so ids with digits can be found", () => {
  const models = Array.from({ length: 12 }, (_, i) => `openai/gpt-${i}`).concat("openai/gpt-4o")
  const { dialog, answers, type, rows } = select(models)
  expect(rows().some((l) => /^. \d /.test(l))).toBe(false)
  type("4o")
  expect(answers).toEqual([])
  expect(rows()).toContain("› openai/gpt-4o")
  dialog.handleInput(key("enter"))
  expect(answers).toEqual(["openai/gpt-4o"])
})

test("only a select says it filters", () => {
  expect(select(["a", "b"]).rows(80).at(-1)).toBe("↑↓ move · type to filter · enter choose · esc cancel")
  const { answers, type, rows } = review(3)
  expect(rows(80).at(-1)).toBe("↑↓ move · enter choose · esc cancel")
  // Letters do nothing in a review.
  type("m")
  expect(answers).toEqual([])
})

test("a diff review fits the rows it has: title, options and keys stay, the diff is cut in the middle", () => {
  const { dialog, rows } = review(54)
  dialog.maxRows = 12
  const lines = rows()
  expect(dialog.render(60, plain)).toHaveLength(12)
  expect(lines.length).toBe(11)
  expect(lines[0]).toBe("Merge the worktree?")
  expect(lines.slice(-4)).toEqual([
    "› 1  merge",
    "  2  keep worktree",
    "  3  discard",
    "↑↓ move · enter choose · esc cancel",
  ])
  // Six diff rows show a scrollable slice + scroll indicator, and PgDn scrolls further into the diff.
  expect(lines.slice(1, 7)).toEqual([
    "  + line 1",
    "  + line 2",
    "  + line 3",
    "  + line 4",
    "  + line 5",
    "  ↑↓ lines 1–5 of 54 · pgup/pgdn scroll",
  ])
  dialog.handleInput(key("pagedown"))
  expect(rows().slice(1, 7)).toEqual([
    "  + line 5",
    "  + line 6",
    "  + line 7",
    "  + line 8",
    "  + line 9",
    "  ↑↓ lines 5–9 of 54 · pgup/pgdn scroll",
  ])
  // Every row still has the bar.
  expect(
    dialog
      .render(60, plain)
      .map(stripAnsi)
      .map((row) => row[0]),
  ).toEqual(["╭", ...Array(10).fill("│"), "╰"])
})

test("a short diff is shown whole with room to breathe, and a tall terminal shows more of a long one", () => {
  const short = review(5)
  short.dialog.maxRows = 24
  const rows = short.rows()
  expect(rows[0]).toBe("Merge the worktree?")
  expect(rows.some((l) => l.includes("+ line 5"))).toBe(true)
  expect(rows.some((l) => l.includes("more lines"))).toBe(false)
  expect(rows.slice(-6)).toEqual([
    "",
    "› 1  merge",
    "  2  keep worktree",
    "  3  discard",
    "",
    "↑↓ move · enter choose · esc cancel",
  ])
  const long = review(54).dialog
  long.maxRows = 40
  expect(long.render(60, plain).length).toBe(40)
})

test("with barely any room the options scroll and the title still shows", () => {
  const { dialog, rows } = review(20, ["a", "b", "c", "d", "e"])
  dialog.maxRows = 5
  const lines = rows()
  expect(lines[0]).toBe("Merge the worktree?")
  expect(lines.at(-1)).toBe("↑↓ move · enter choose · esc cancel")
  expect(lines.length).toBeLessThanOrEqual(5)
  expect(lines).toContain("› 1  a")
})

test("a long select is cut to the rows it has", () => {
  const { dialog, rows } = select(Array.from({ length: 30 }, (_, i) => `option ${i}`))
  dialog.maxRows = 6
  const lines = rows()
  expect(lines[0]).toBe("Model")
  expect(dialog.render(60, plain)).toHaveLength(6)
  expect(lines.length).toBe(5)
  expect(lines.at(-2)).toBe("  1/30")
})

test("a tight approval gives up its blank rows and message before its options", () => {
  const { dialog, rows } = approval()
  dialog.maxRows = 7
  expect(rows()).toEqual([
    "Allow bash?",
    "  Yes",
    "  Yes, and don't ask again this session",
    "  No",
    "  Other…  reject and tell the model what to do",
    "↑↓ select · n no · esc stop turn",
  ])
})

test("narrow, descriptions go under their labels; CJK text wraps by its width", () => {
  expect(ask().rows(30)).toEqual([
    "Which approach do you",
    "",
    "  1/2 · Approach",
    "  prefer?",
    "",
    "› 1  Rewrite (Recommended)",
    "       Start over",
    "  2  Patch",
    "       Fix it in place",
    "  3  Other…",
    "",
    "←→ question · enter next",
  ])
  const cjk = ask([
    {
      question: "你想用哪种方法来实现这个功能？",
      options: [
        { label: "重写（推荐）", description: "从头开始写这个模块" },
        { label: "修补", description: "就地修复" },
      ],
    },
  ])
  const lines = cjk.dialog.render(30, plain)
  expect(lines.map(stripAnsi)).toEqual([
    "╭─ 你想用哪种方法来实现这个 ─╮",
    "│                            │",
    "│ 功能？                     │",
    "│                            │",
    "│ › 1  重写（推荐）          │",
    "│        从头开始写这个模块  │",
    "│   2  修补                  │",
    "│        就地修复            │",
    "│   3  Other…                │",
    "│                            │",
    "│ enter choose · esc cancel  │",
    "╰────────────────────────────╯",
  ])
  for (const l of lines) expect(Bun.stringWidth(l)).toBeLessThanOrEqual(30)
})

test("several questions are asked one after another and answered together", () => {
  const { answers, type, press, rows } = ask()
  type("2")
  expect(answers).toEqual([])
  expect(rows()[0]).toBe("What else should I do?")
  expect(rows()).toContain("› 1  [ ] Tests")
  // ← goes back to the answered question, with the cursor on its answer; → no further than
  // the first question not answered.
  press("left")
  expect(rows()[0]).toBe("Which approach do you prefer?")
  expect(rows()).toContain("› 2  Patch")
  press("right", "right")
  expect(rows()[0]).toBe("What else should I do?")
  // Space and digits check; Enter submits.
  press("space")
  type("3")
  expect(rows()).toContain("  1  [x] Tests")
  expect(rows()).toContain("› 3  [x] Changelog")
  expect(rows(80).at(-1)).toBe("←→ question · ↑↓ move · space toggle · enter submit · esc back")
  press("enter")
  expect(answers).toEqual([[{ selected: ["Patch"] }, { selected: ["Tests", "Changelog"] }]])
})

test("Esc on a later question goes back to the one before, keeping the answers; on the first it cancels", () => {
  const { answers, type, press, rows } = ask()
  type("1")
  expect(rows()[0]).toBe("What else should I do?")
  press("escape")
  expect(answers).toEqual([])
  expect(rows()[0]).toBe("Which approach do you prefer?")
  expect(rows()).toContain("› 1  Rewrite (Recommended)")
  press("escape")
  expect(answers).toEqual([undefined])
})

test("in a multi-select, Other takes text next to the options checked", () => {
  const { answers, type, press, rows } = ask([QUESTIONS[1]!])
  type("1")
  press("up")
  expect(rows()).toContain("› 4  [ ] Other…")
  // Enter on an empty Other opens it rather than submitting.
  press("enter")
  type("release notes")
  press("enter")
  expect(rows()).toContain('› 4  [x] Other… "release notes"')
  expect(answers).toEqual([])
  press("enter")
  expect(answers).toEqual([[{ selected: ["Tests"], other: "release notes" }]])
})

test("the answer stays in the transcript as one line per question under the bar", () => {
  const theme = plain.theme
  const r: DialogRequest = { kind: "ask", requestId: "q", title: "2 questions", questions: QUESTIONS }
  expect(dialogEchoLines(r, [{ selected: ["Patch"] }, { selected: [], other: "none" }], theme)).toEqual([
    "  \u001b[1mWhich approach do you prefer?\u001b[22m › Patch",
    '  \u001b[1mWhat else should I do?\u001b[22m › "none"',
  ])
  expect(dialogEchoLines(r, undefined, theme)).toEqual(["  \u001b[1m2 questions\u001b[22m › cancelled"])
  const confirm: DialogRequest = { kind: "confirm", requestId: "c", title: "Allow bash?", always: true }
  expect(dialogEchoLines(confirm, "always", theme)).toEqual([
    "  \u001b[1mAllow bash?\u001b[22m › Yes, and don't ask again this session",
  ])
  const secret: DialogRequest = { kind: "input", requestId: "s", title: "Key", secret: true }
  expect(dialogEchoLines(secret, "sk-1", theme)).toEqual(["  \x1b[1mKey\x1b[22m › (hidden)"])
})

test("colors: the bar and › in the accent, an approval's bar in the warning color; without color the glyphs still tell", () => {
  const ctx = { ...plain, theme: defaultTheme, color: true }
  const accentBar = defaultTheme.accent("╭─ ")
  const lines = ask().dialog.render(60, ctx)
  const assertEdges = (rows: string[], style: (text: string) => string) => {
    expect(rows[0]).toStartWith(style(rows[0]!.includes("╭─ ") ? "╭─ " : "╭ "))
    expect(rows[0]).toEndWith(style(stripAnsi(rows[0]!).match(/ ?─*╮$/)![0]))
    for (const row of rows.slice(1, -1)) {
      expect(row).toStartWith(style("│"))
      expect(row).toEndWith(style("│"))
    }
    expect(rows.at(-1)).toBe(style(`╰${"─".repeat(58)}╯`))
  }
  expect(lines[0]).toStartWith(accentBar)
  assertEdges(lines, defaultTheme.accent)
  expect(lines.some((l) => l.includes(`\x1b[36m›\x1b[39m`))).toBe(true)
  const warn = approval().dialog.render(60, ctx)
  assertEdges(warn, defaultTheme.warning)
  // Stripped of color, the selected row is the one with ›.
  expect(lines.map(stripAnsi).filter((l) => l.includes("›"))).toEqual([
    "│ › 1  Rewrite (Recommended)                               │",
  ])
})

test("dialog keys come from the keybindings", () => {
  const keys = new Keybindings({ ...defaultKeys({ vscode: false }), "dialog.yes": ["j"], "dialog.no": ["x"] })
  const { dialog, answers, rows } = open({ kind: "confirm", requestId: "r3", title: "Go?" }, keys)
  expect(rows(60).at(-1)).toBe("↑↓ select · j/x · esc cancel")
  dialog.handleInput(textKey("y"))
  expect(answers).toEqual([])
  dialog.handleInput(textKey("j"))
  expect(answers).toEqual([true])
  // Ctrl+C cancels too.
  const other = open({ kind: "confirm", requestId: "r4", title: "Go?" })
  other.dialog.handleInput(key("c", { ctrl: true }))
  expect(other.answers).toEqual([undefined])
})

test("an unbound action has no footer item", () => {
  const keys = new Keybindings({
    ...defaultKeys({ vscode: false }),
    "dialog.yes": [],
    "dialog.no": [],
    "dialog.cancel": [],
    "dialog.up": [],
    "dialog.toggle": [],
  })
  const confirm = open({ kind: "confirm", requestId: "r5", title: "Go?" }, keys)
  expect(confirm.rows(40).at(-1)).toBe("↓ select")
  confirm.press("down")
  expect(confirm.rows(40).at(-1)).toBe("↓ move · enter choose")
  const list = open({ kind: "select", requestId: "r6", title: "Pick", options: ["a"] }, keys)
  expect(list.rows(60).at(-1)).toBe("↓ move · type to filter · enter choose")
  const input = open({ kind: "input", requestId: "r7", title: "Name" }, keys)
  expect(input.rows(40).at(-1)).toBe("enter submit")
  const multi = ask([QUESTIONS[1]!])
  expect(multi.rows(80).at(-1)).toBe("↑↓ move · space toggle · enter submit · esc cancel")
  const unbound = open({ kind: "ask", requestId: "q", title: "q", questions: [QUESTIONS[1]!] }, keys)
  expect(unbound.rows(80).at(-1)).toBe("↓ move · enter submit")
})

test("an input dialog short of rows keeps the caret: the title goes first, then the text scrolls", () => {
  const d = open({ kind: "input", requestId: "i2", title: "Commit message" })
  d.type("one two three four five six seven eight nine ten eleven twelve thirteen")
  d.dialog.maxRows = 3
  const lines = d.dialog.render(20, plain)
  expect(lines.length).toBeLessThanOrEqual(3)
  expect(lines.some((l) => l.includes(CURSOR_MARKER))).toBe(true)
  expect(stripAnsi(lines.at(-1)!)).toContain("enter")
})

test("the position row of a scrolled list gives way before the title when rows are short", () => {
  const { dialog, rows } = select(Array.from({ length: 30 }, (_, i) => `option ${i}`))
  dialog.maxRows = 3
  const lines = rows()
  expect(lines.length).toBe(3)
  expect(lines[0]).toBe("Model")
  expect(lines[1]).toBe("› option 0")
})

test("an input answered with nothing echoes as (empty), not as a bare question", () => {
  const r: DialogRequest = { kind: "input", requestId: "e", title: "Note" }
  expect(dialogEchoLines(r, "", plain.theme)).toEqual(["  \u001b[1mNote\u001b[22m › (empty)"])
})

const sectioned = () =>
  open({
    kind: "select",
    requestId: "s1",
    title: "Sub-agents",
    options: ["1. Fix the parser · coder", "2. Scan the logs · explorer", "sa_1 · 3 files"],
    sections: [
      { at: 0, choose: "open", keys: [{ key: "p", label: "print" }] },
      { at: 2, title: "Kept worktrees", choose: "review" },
    ],
  })

test("a select's sections: a heading over their options, and their own Enter label and keys", () => {
  const { rows, press } = sectioned()
  expect(rows()).toEqual([
    "Sub-agents",
    "",
    "› 1  Fix the parser · coder",
    "  2  Scan the logs · explorer",
    "  Kept worktrees",
    "  3  sa_1 · 3 files",
    "",
    "↑↓ move · enter open · p print · esc cancel",
  ])
  press("down", "down")
  expect(rows().at(-1)).toBe("↑↓ move · type to filter · enter review · esc cancel")
})

test("a section's key answers with the option it was pressed on; elsewhere it does nothing", () => {
  const a = sectioned()
  a.press("down")
  a.type("p")
  expect(a.answers).toEqual([{ option: "2. Scan the logs · explorer", key: "p" }])
  const b = sectioned()
  b.press("down", "down")
  b.type("p")
  // Not typed into the filter either.
  expect(b.answers).toEqual([])
  expect(b.rows().join("\n")).not.toContain("filter:")
  b.press("enter")
  expect(b.answers).toEqual(["sa_1 · 3 files"])
})

test("once a filter is typed, a section's key is part of it and leaves the hint", () => {
  const { rows, type, answers, press } = sectioned()
  type("ex")
  expect(rows().at(-1)).not.toContain("p print")
  type("p")
  expect(answers).toEqual([])
  expect(rows().join("\n")).toContain("filter: exp")
  expect(rows().join("\n")).toContain("Scan the logs · explorer")
  press("enter")
  expect(answers).toEqual(["2. Scan the logs · explorer"])
})

test("a filtered sectioned list has no headings; the echo names the key's label", () => {
  const { rows, type } = sectioned()
  type("sa")
  expect(rows().join("\n")).not.toContain("Kept worktrees")
  const r = sectioned().dialog.request
  expect(dialogEchoLines(r, { option: "1. Fix the parser · coder", key: "p" }, plain.theme)).toEqual([
    "  \u001b[1mSub-agents\u001b[22m › print 1. Fix the parser · coder",
  ])
})

test("a destructive confirm draws its frame in the warning colour, like approvals", () => {
  const ctx = { theme: defaultTheme, color: true, rows: 24 }
  const request = { kind: "confirm", requestId: "d", title: "Delete this session?" } as const
  const warn = new Dialog({ ...request, tone: "warning" }, () => {})
  expect(warn.render(40, ctx)[0]).toStartWith(defaultTheme.warning("╭─ "))
  expect(new Dialog(request, () => {}).render(40, ctx)[0]).toStartWith(defaultTheme.accent("╭─ "))
})

test("built-in askers go unnamed in the title; extensions keep their label", () => {
  const title = (source: string | undefined, sourceLabel?: string) =>
    open({
      kind: "select",
      requestId: "t",
      title: "Thinking effort",
      options: ["low"],
      ...(source ? { source } : {}),
      ...(sourceLabel ? { sourceLabel } : {}),
    }).rows()[0]
  expect(title("builtin:commands")).toBe("Thinking effort")
  expect(title("approval")).toBe("Thinking effort")
  expect(title(undefined)).toBe("Thinking effort")
  expect(title("/home/me/.amira/extensions/workflow/index.ts", "workflow")).toBe("Thinking effort (workflow)")
  expect(title("mcp")).toBe("Thinking effort (mcp)")
})
