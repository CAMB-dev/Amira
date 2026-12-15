import { expect, test } from "bun:test"
import type { CommandContext, FrontendView, TaskEntry } from "@amira/api"
import {
  createTheme,
  defaultTheme,
  type InputEvent,
  type RenderContext,
  stripAnsi,
  type Theme,
  visibleWidth,
} from "@amira/tui-kit"
import type { LocalOverlay } from "../src/app/overlays.ts"
import { TasksModel } from "../src/tasks-hub/model.ts"
import { openTasksHub, tasksHubOpener } from "../src/tasks-hub/open.ts"
import { shortAside } from "../src/tasks-hub/render.ts"
import { TasksHubView } from "../src/tasks-hub/view.ts"
import { type FakeSource, fakeSource, sampleEntries } from "./tasks-hub-fixture.ts"

const lightTheme = createTheme({ theme: "light", colorDepth: "truecolor", env: {}, platform: "linux" })
const darkTheme = createTheme({ theme: "dark", colorDepth: "truecolor", env: {}, platform: "linux" })

const key = (name: string, mods: { ctrl?: boolean; shift?: boolean } = {}): InputEvent => ({
  type: "key",
  name: name.length === 1 ? name.toLowerCase() : name,
  ctrl: !!mods.ctrl,
  alt: false,
  shift: !!mods.shift,
  ...(name.length === 1 ? { text: name } : {}),
})

const ctx = (rows: number, theme: Theme = defaultTheme): RenderContext => ({ theme, color: true, rows })

function setup(source: FakeSource = fakeSource(), tab: "all" | "agents" | "jobs" | "worktrees" = "all") {
  const model = new TasksModel(source, tab)
  const actions = { closed: 0, opened: [] as string[], printed: [] as string[], reviewed: [] as string[] }
  const runs: Promise<unknown>[] = []
  const view = new TasksHubView(model, {
    close: () => actions.closed++,
    disposed: () => {},
    open: (e) => actions.opened.push(e.id),
    print: (e) => actions.printed.push(e.id),
    review: (e) => actions.reviewed.push(e.id),
    run(doing, act) {
      model.busy = doing
      runs.push(
        act().then((o) => {
          model.busy = undefined
          model.message = { text: o.text, tone: "text" }
          model.refresh()
        }),
      )
    },
    now: () => 1_000_000,
  })
  const screen = (w = 120, h = 34, theme: Theme = defaultTheme) =>
    view.render(w, ctx(h, theme)).map(stripAnsi)
  const press = async (...names: string[]) => {
    for (const n of names) view.handleInput(key(n))
    await Promise.all(runs)
  }
  /** Puts the cursor on an entry of the current tab. */
  const select = (id: string) => {
    model.cursor[model.tab] = id
  }
  return { source, model, view, screen, press, select, actions }
}

test.each([
  [120, 34],
  [96, 30],
  [64, 24],
] as const)("renders a full frame at %dx%d in dark and light themes", (w, h) => {
  const { screen, model } = setup()
  for (const theme of [darkTheme, lightTheme]) {
    for (const tab of ["all", "agents", "jobs", "worktrees"] as const) {
      model.tab = tab
      const rows = screen(w, h, theme)
      expect(rows).toHaveLength(h)
      for (const row of rows) expect(visibleWidth(row)).toBe(w)
      expect(rows[0]).toStartWith("╭─ Tasks")
      expect(rows.at(-1)).toStartWith("╰")
    }
  }
  model.tab = "all"
  const rows = screen(w, h)
  expect(rows[1]).toContain("All 9 · Agents 4 · Jobs 3 · Worktrees 2")
  // Two panes from 90 columns, joined into the rules; one column below.
  expect(rows[2]!.includes("┬")).toBe(w >= 90)
})

test("the hub's colours come from the theme, so light and dark differ only by theme", () => {
  const { view } = setup()
  const light = view.render(120, ctx(34, lightTheme)).join("\n")
  const dark = view.render(120, ctx(34, darkTheme)).join("\n")
  expect(light).toContain(lightTheme.border("╭─ "))
  expect(dark).toContain(darkTheme.border("╭─ "))
  expect(light).not.toBe(dark)
  expect(light.split("\n").map(stripAnsi)).toEqual(dark.split("\n").map(stripAnsi))
})

test("All groups live tasks, worktrees to review and finished ones; f hides the finished", async () => {
  const { screen, press, model } = setup()
  const text = screen().join("\n")
  expect(text).toContain("Tasks · 3 working · 1 queued · 2 worktrees to review")
  expect(text).toMatch(/Live 4[\s\S]*Worktrees to review 2[\s\S]*Finished 3/)
  expect(text).toMatch(/› ⠋? ?\S* ?working explorer +Trace the request handler +1m 12s/)
  expect(text).toContain("monitor   Watch app errors")
  expect(text).toContain("◆ review  worktree  Fix parser edge cases")
  // The details of the selected one: its facts and latest lines.
  expect(text).toContain("Role       explorer · mock/big")
  expect(text).toContain("The request passes four middlewares before the router.")
  await press("f")
  expect(model.showFinished).toBe(false)
  const hidden = screen().join("\n")
  expect(hidden).not.toContain("Finished")
  expect(hidden).toContain("finished ‹ hidden ›")
})

test("tab and shift+tab switch tabs; each lists its own entries", async () => {
  const { screen, press, model, view } = setup()
  await press("tab")
  expect(model.tab).toBe("agents")
  let text = screen().join("\n")
  expect(text).toContain("Trace the request handler")
  expect(text).not.toContain("bun run dev --watch")
  // A sub-agent's own sub-agent is indented under it.
  expect(text).toMatch(/queued {4}Check the retry tests/)
  await press("tab")
  text = screen().join("\n")
  expect(model.tab).toBe("jobs")
  expect(text).toContain("bun run dev --watch")
  expect(text).not.toContain("Trace the request handler")
  await press("tab")
  expect(model.tab).toBe("worktrees")
  expect(screen().join("\n")).toContain("Kept with their changes 2")
  view.handleInput(key("tab", { shift: true }))
  expect(model.tab).toBe("jobs")
})

test("enter opens, p prints, x asks then stops the selected one", async () => {
  const { press, actions, source, model, screen, select } = setup()
  await press("enter")
  expect(actions.opened).toEqual(["s_7f3a21c4"])
  await press("p")
  expect(actions.printed).toEqual(["s_7f3a21c4"])
  await press("x")
  expect(screen().join("\n")).toContain(
    "Stop Trace the request handler (explorer s_7f3a21c4)?  ·  y stops it",
  )
  // Any other key keeps it running.
  await press("n")
  expect(model.confirm).toBeUndefined()
  expect(source.calls).toEqual([])
  select("job1")
  await press("x", "y")
  expect(source.calls).toEqual(["stop job1"])
  expect(screen().join("\n")).toContain("Stopped job1.")
  // A finished one cannot be stopped: x does nothing.
  select("s_0c44aa10")
  await press("x")
  expect(model.confirm).toBeUndefined()
})

test("X stops every live one in the tab after one question that names them", async () => {
  const { press, source, screen, model } = setup()
  await press("X")
  expect(model.confirm?.question).toBe(
    'Stop the 4 live tasks in All ("Trace the request handler" (explorer), "Check the retry tests" (reviewer), job1, job2 monitor)? Worktrees are not touched.',
  )
  expect(screen(160, 34).join("\n")).toContain("Stop the 4 live tasks in All")
  await press("y")
  expect(source.calls).toEqual(["stop s_7f3a21c4,s_b19e0d55,job1,job2"])
  // Nothing live is left: X has nothing to ask about.
  await press("X")
  expect(model.confirm).toBeUndefined()
  // In a tab, only that tab's.
  const jobs = setup(fakeSource(), "jobs")
  await jobs.press("X", "y")
  expect(jobs.source.calls).toEqual(["stop job1,job2"])
})

test("on a kept worktree enter reviews, m and d ask first, k keeps at once", async () => {
  const { press, actions, source, model, screen } = setup(fakeSource(), "worktrees")
  const text = screen().join("\n")
  expect(text).toContain("enter diff · m merge · k keep · d discard")
  await press("enter")
  expect(actions.reviewed).toEqual(["sa_41d0c2e9"])
  await press("k")
  expect(source.calls).toEqual(["keep sa_41d0c2e9"])
  await press("m")
  expect(screen().join("\n")).toContain("Merge the changes of Fix parser edge cases into the working tree?")
  await press("y")
  expect(source.calls.at(-1)).toBe("merge sa_41d0c2e9")
  expect(model.all("worktrees").map((e) => e.id)).toEqual(["sa_1e0f3390"])
  await press("d")
  expect(model.confirm?.question).toContain("Discard the worktree of sa_1e0f3390")
  await press("n")
  expect(source.calls.at(-1)).toBe("merge sa_41d0c2e9")
  await press("d", "y")
  expect(source.calls.at(-1)).toBe("discard sa_1e0f3390")
  expect(screen().join("\n")).toContain("No worktrees kept in this repository.")
})

test("/ searches the tab by title, kind and id; esc clears it", async () => {
  const { press, screen, view, model } = setup()
  await press("/")
  for (const ch of "monitor") view.handleInput(key(ch))
  let text = screen().join("\n")
  expect(text).toContain("/ monitor")
  expect(text).toContain("Watch app errors")
  expect(text).not.toContain("Trace the request handler")
  await press("escape")
  expect(model.query.all).toBe("")
  text = screen().join("\n")
  expect(text).toContain("Trace the request handler")
})

test("→ moves into the details pane and ← back; narrow, the details are a page esc leaves", async () => {
  const { press, model, screen } = setup()
  screen(120, 34)
  await press("right")
  expect(model.focus).toBe("details")
  expect(screen(120, 34).join("\n")).toContain("Details  ← list")
  await press("escape")
  expect(model.focus).toBe("list")
  screen(64, 24)
  await press("right")
  expect(model.page).toBe("details")
  expect(screen(64, 24).join("\n")).toContain("← All / Trace the request handler")
  await press("escape")
  expect(model.page).toBeUndefined()
  await press("escape")
})

test("with nothing at all to list the hub says what shows there", () => {
  const { screen } = setup(fakeSource([]))
  const text = screen(100, 20).join("\n")
  expect(text).toContain("All 0 · Agents 0 · Jobs 0 · Worktrees 0")
  expect(text).toContain("Nothing in the background.")
  expect(text).toContain("background: true")
  expect(text).toContain("tab switch tab · esc close")
  expect(text).not.toContain("finished ‹")
})

function overlays() {
  const state = {
    open: undefined as LocalOverlay | undefined,
    opened: 0,
    views: [] as { view: FrontendView; back?: { onBack: () => void; label: string } }[],
    canOpenView: true,
  }
  return {
    state,
    deps: {
      overlays: {
        get hasFullscreen() {
          return !!state.open
        },
        dialogs: [],
        openLocalOverlay(o: LocalOverlay) {
          state.open = o
          state.opened++
          return () => {
            if (state.open === o) state.open = undefined
          }
        },
      },
      openView(view: FrontendView, back: { onBack: () => void; label: string }) {
        if (!state.canOpenView) return false
        state.views.push({ view, back })
        return true
      },
      requestRender: () => {},
    },
  }
}

function command(printed: string[] = []) {
  return {
    signal: new AbortController().signal,
    print: (text: string) => printed.push(text),
  } as unknown as CommandContext
}

test("enter hands the screen to the live view and ends the command; esc there brings the hub back", async () => {
  const source = fakeSource()
  const { state, deps } = overlays()
  const opened = openTasksHub(command(), source, { tab: "agents" }, deps)
  const hub = state.open as TasksHubView
  expect(hub).toBeInstanceOf(TasksHubView)
  expect(hub.model.tab).toBe("agents")
  hub.handleInput(key("enter"))
  expect(state.open).toBeUndefined()
  expect(await opened).toBe(true)
  expect(state.views).toHaveLength(1)
  expect(state.views[0]!.view).toEqual({ kind: "subagent", data: { sessionId: "s_7f3a21c4" } })
  expect(state.views[0]!.back?.label).toBe("back to tasks")
  // Going back from the view shows the same hub, where it was.
  state.views[0]!.back!.onBack()
  expect(state.open).toBe(hub)
  expect(hub.model.tab).toBe("agents")
  hub.handleInput(key("escape"))
  expect(state.open).toBeUndefined()
})

test("p prints into the conversation and closes; a review hides the hub until it is done", async () => {
  const printed: string[] = []
  const source = fakeSource()
  let finish!: () => void
  source.review = async (id) => {
    source.calls.push(`review ${id}`)
    await new Promise<void>((resolve) => {
      finish = resolve
    })
  }
  const { state, deps } = overlays()
  const first = openTasksHub(command(printed), source, {}, deps)
  ;(state.open as TasksHubView).handleInput(key("p"))
  expect(await first).toBe(true)
  expect(printed).toEqual(["printed s_7f3a21c4"])
  expect(state.open).toBeUndefined()

  let done = false
  const second = openTasksHub(command(printed), source, { tab: "worktrees" }, deps).then(() => (done = true))
  const hub = state.open as TasksHubView
  hub.handleInput(key("enter"))
  expect(state.open).toBeUndefined()
  expect(source.calls).toContain("review sa_41d0c2e9")
  await Bun.sleep(1)
  expect(done).toBe(false)
  finish()
  await Bun.sleep(1)
  expect(state.open).toBe(hub)
  hub.handleInput(key("escape"))
  await second
  expect(done).toBe(true)
})

test("an action's outcome is shown on the hub and printed into the conversation", async () => {
  const printed: string[] = []
  const { state, deps } = overlays()
  const opened = openTasksHub(command(printed), fakeSource(), { tab: "jobs" }, deps)
  const hub = state.open as TasksHubView
  hub.handleInput(key("x"))
  hub.handleInput(key("y"))
  await Bun.sleep(1)
  expect(printed).toEqual(["Stopped job1."])
  expect(hub.render(120, ctx(34)).map(stripAnsi).join("\n")).toContain("Stopped job1.")
  hub.handleInput(key("escape"))
  expect(await opened).toBe(true)
})

test("the hub does not open over another full-screen view; a view that cannot open prints instead", async () => {
  const printed: string[] = []
  const { state, deps } = overlays()
  const first = openTasksHub(command(printed), fakeSource(), {}, deps)
  expect(await openTasksHub(command(printed), fakeSource(), {}, deps)).toBe(false)
  state.canOpenView = false
  ;(state.open as TasksHubView).handleInput(key("enter"))
  expect(await first).toBe(true)
  expect(printed).toEqual(["printed s_7f3a21c4"])
})

test("the app's opener shows the hub and its views only while the main session is in front", async () => {
  const printed: string[] = []
  const { state, deps } = overlays()
  let foreground = false
  const open = tasksHubOpener({ ...deps.overlays, openView: deps.openView }, deps, () => foreground)
  // Not in front: the hub does not open, so the command prints its summary instead.
  expect(await open(command(printed), fakeSource())).toBe(false)
  expect(state.opened).toBe(0)
  foreground = true
  const first = open(command(printed), fakeSource())
  // Another conversation came to the front: Enter prints rather than opening a view over it.
  foreground = false
  ;(state.open as TasksHubView).handleInput(key("enter"))
  expect(await first).toBe(true)
  expect(state.views).toEqual([])
  expect(printed).toEqual(["printed s_7f3a21c4"])
  foreground = true
  void open(command(printed), fakeSource(), { tab: "jobs" })
  ;(state.open as TasksHubView).handleInput(key("enter"))
  expect(state.views.map((v) => v.view.kind)).toEqual(["background-job"])
  // Back from the view while another conversation is in front: the hub stays away.
  foreground = false
  state.views[0]!.back!.onBack()
  expect(state.open).toBeUndefined()
})

test("a view that throws on opening brings the hub back with the error; so does a print that throws", async () => {
  const printed: string[] = []
  const { state, deps } = overlays()
  const source = fakeSource()
  source.print = () => {
    throw new Error("the transcript is gone")
  }
  const opened = openTasksHub(
    command(printed),
    source,
    {},
    {
      ...deps,
      openView: () => {
        throw new Error("no such view")
      },
    },
  )
  const hub = state.open as TasksHubView
  hub.handleInput(key("enter"))
  expect(state.open).toBe(hub)
  expect(hub.model.message).toEqual({ text: "no such view", tone: "error" })
  hub.handleInput(key("p"))
  expect(state.open).toBe(hub)
  expect(hub.model.message).toEqual({ text: "the transcript is gone", tone: "error" })
  expect(printed).toEqual([])
  hub.handleInput(key("escape"))
  expect(await opened).toBe(true)
})

test("a source that cannot reload leaves a notice; what it listed stays usable", async () => {
  const { state, deps } = overlays()
  const source = fakeSource()
  source.refresh = () => Promise.reject(new Error("the worktrees cannot be listed"))
  void openTasksHub(command(), source, {}, deps)
  const hub = state.open as TasksHubView
  await Bun.sleep(0)
  expect(hub.model.notice).toBe("Some tasks cannot be listed: the worktrees cannot be listed")
  expect(hub.render(120, ctx(34)).map(stripAnsi).join("\n")).toContain(
    "Some tasks cannot be listed: the worktrees cannot be listed",
  )
  expect(hub.model.rows().length).toBeGreaterThan(0)
  hub.handleInput(key("x"))
  expect(hub.model.confirm?.question).toContain("Stop")
})

test("when a live entry ends, the hub reloads the source to show what it left", async () => {
  const { state, deps } = overlays()
  const source = fakeSource()
  let reloads = 0
  source.refresh = async () => {
    reloads++
  }
  void openTasksHub(command(), source, {}, deps)
  const hub = state.open as TasksHubView
  await Bun.sleep(0)
  expect(reloads).toBe(1)
  hub.render(120, ctx(34))
  expect(reloads).toBe(1)
  Object.assign(source.list.find((e) => e.id === "job1")!, { live: false, state: "done" })
  hub.render(120, ctx(34))
  await Bun.sleep(0)
  expect(reloads).toBe(2)
})

test("entries without a view print on enter", () => {
  const entry: TaskEntry = { id: "x1", tab: "jobs", kind: "job", state: "done", live: false, title: "gone" }
  const source = fakeSource([entry])
  const printed: string[] = []
  const { state, deps } = overlays()
  void openTasksHub(command(printed), source, {}, deps)
  ;(state.open as TasksHubView).handleInput(key("enter"))
  expect(printed).toEqual(["printed x1"])
  expect(state.views).toEqual([])
})

test("k keeps a kept worktree and does nothing elsewhere; j and k do not move", async () => {
  const { press, model, source } = setup()
  const first = model.current()!.id
  await press("k", "j")
  expect(model.current()!.id).toBe(first)
  expect(source.calls).toEqual([])
  model.tab = "worktrees"
  await press("k")
  expect(source.calls).toEqual(["keep sa_41d0c2e9"])
})

test("large change counts are shortened, never cut, and the aside column fits the widest", () => {
  expect(shortAside("+1200 -350")).toBe("+1.2k -350")
  expect(shortAside("+45678 -1234567")).toBe("+46k -1.2M")
  expect(shortAside("1m 12s")).toBe("1m 12s")
  const entries = sampleEntries()
  Object.assign(entries.find((e) => e.id === "sa_41d0c2e9")!, { aside: "+1200 -350" })
  const { screen, model } = setup(fakeSource(entries))
  model.tab = "worktrees"
  const text = screen(120, 34).join("\n")
  expect(text).toMatch(/Fix parser edge cases +\+1\.2k -350 │/)
})

test("when the selected entry leaves, the cursor lands on its neighbour, not the first row", async () => {
  const { press, model, select } = setup()
  model.tab = "worktrees"
  select("sa_1e0f3390")
  expect(model.current()!.id).toBe("sa_1e0f3390")
  await press("d", "y")
  expect(model.current()!.id).toBe("sa_41d0c2e9")
  model.tab = "all"
  model.moveTo("last")
  const rows = model.rows()
  const last = rows.at(-1)!.id
  const before = rows.at(-2)!.id
  model.source.entries = () => rows.filter((e) => e.id !== last)
  model.refresh()
  expect(model.current()!.id).toBe(before)
  // A middle row leaving lands on the one after it.
  select(rows[1]!.id)
  model.current()
  model.source.entries = () => rows.filter((e) => e.id !== rows[1]!.id)
  model.refresh()
  expect(model.current()!.id).toBe(rows[2]!.id)
})
