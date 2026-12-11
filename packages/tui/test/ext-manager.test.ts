import { expect, test } from "bun:test"
import type { CommandContext } from "@amira/api"
import { defaultTheme, type InputEvent, type RenderContext, stripAnsi, visibleWidth } from "@amira/tui-kit"
import type { LocalOverlay } from "../src/app/overlays.ts"
import { createBatch, runBatch } from "../src/ext-manager/batch.ts"
import { ManagerModel } from "../src/ext-manager/model.ts"
import { openExtensionManager } from "../src/ext-manager/open.ts"
import { ManagerView } from "../src/ext-manager/view.ts"
import { type FakeAdmin, fakeAdmin, INDEX } from "./ext-manager-fixture.ts"

const SIZES = [
  [160, 44],
  [100, 32],
  [64, 24],
] as const

const key = (name: string, mods: { ctrl?: boolean; shift?: boolean } = {}): InputEvent => ({
  type: "key",
  name,
  ctrl: !!mods.ctrl,
  alt: false,
  shift: !!mods.shift,
  ...(name.length === 1 ? { text: name } : {}),
})

const ctx = (rows: number): RenderContext => ({ theme: defaultTheme, color: true, rows })

function setup(admin: FakeAdmin = fakeAdmin()) {
  const model = new ManagerModel({ apiVersion: "0.1.74", cwd: "/work", installed: admin.list() }, (p) =>
    admin.contents?.(p.name, p.scope),
  )
  model.setIndex(INDEX)
  const started: Promise<void>[] = []
  const actions = { closed: 0, settings: [] as string[] }
  const view = new ManagerView(model, {
    close: () => actions.closed++,
    cancel: () => model.batch?.controller.abort(),
    disposed: () => {},
    openSettings: (name) => actions.settings.push(name),
    start(op, targets) {
      const batch = createBatch(op, targets)
      model.batch = batch
      model.batchSeen = false
      started.push(runBatch(batch, admin, { changed: () => {}, warn: () => {} }))
    },
    now: () => 1_000_000,
  })
  const screen = (w: number, h: number) => view.render(w, ctx(h)).map(stripAnsi)
  const press = (...names: string[]) => {
    for (const n of names) view.handleInput(n === " " ? key("space") : key(n))
  }
  const type = (text: string) => {
    for (const ch of text) view.handleInput(key(ch))
  }
  return { admin, model, view, screen, press, type, started, actions }
}

test.each(SIZES)("renders a full frame at %dx%d", (w, h) => {
  const { screen, model } = setup()
  for (const tab of ["installed", "browse", "updates"] as const) {
    model.tab = tab
    const rows = screen(w, h)
    expect(rows).toHaveLength(h)
    for (const row of rows) expect(visibleWidth(row)).toBe(w)
    expect(rows[0]).toStartWith("╭─ Extensions")
    expect(rows[0]).toContain("Amira API 0.1.74")
    expect(rows[1]).toContain("Installed 5 · Browse 7 · Updates 2")
    expect(rows.at(-1)).toStartWith("╰")
    // Two panes from 90 columns, joined into the rules; one column below.
    expect(rows[2]!.includes("┬")).toBe(w >= 90)
    expect(rows[h - 5]!.includes("┴")).toBe(w >= 90)
  }
})

test("columns give up name width rather than cut the last column when margins narrow the pane", () => {
  const { screen, model } = setup()
  model.tab = "updates"
  for (const w of [98, 96]) {
    const rows = screen(w, 32)
    expect(rows.find((r) => r.includes("Name"))!.split("│")[1]).not.toContain("…")
    expect(rows.find((r) => r.includes("› [ ] btw"))).toContain("✓ ^0.1.49")
  }
})

test("installed rows group by scope with their states; details show what the package provides", () => {
  const { screen, model, press, actions } = setup()
  model.cursor.installed = "user/btw"
  const rows = screen(160, 44)
  const text = rows.join("\n")
  expect(text).toContain("User · 4")
  expect(text).toContain("Project · /work · 1")
  expect(rows.find((r) => r.includes("swarm"))).toContain("disabled")
  expect(rows.find((r) => r.includes("my-tools"))).toContain("local path")
  expect(rows.find((r) => r.includes("› [ ] btw"))).toContain("↑ 0.6.2")
  expect(text).toContain("Provides   /btw · settings")
  expect(text).toContain("Ask a side question in Amira")
  expect(text).toContain("Pinned     commit 9c41e07 · installed 2026-11-02")
  press("enter")
  const focused = screen(160, 44).join("\n")
  expect(focused).toContain("Details  ← list")
  expect(focused).toContain("› Settings  c open btw's settings")
  expect(focused).toContain("enter open settings")
  press("enter")
  expect(actions.settings).toEqual(["btw"])
})

test("browse shows compatibility before install and an uninstalled entry's index fields only", () => {
  const { screen, model, press } = setup()
  press("tab")
  expect(model.tab).toBe("browse")
  model.cursor.browse = "connector"
  const rows = screen(160, 44)
  expect(rows.find((r) => r.includes("› [ ] connector"))).toContain("needs ^0.1.99")
  const text = rows.join("\n")
  expect(text).toContain("needs a newer Amira; this is 0.1.74")
  expect(text).toContain("Provides   install to see more")
  expect(text).not.toContain("README")
  expect(text).toContain("connector needs Amira API ^0.1.99")
  // Narrow: a short status.
  expect(screen(64, 24).find((r) => r.includes("connector"))).toContain("needs newer")
})

test("ticks survive a new search in a group of their own", () => {
  const { screen, model, press, type } = setup()
  press("tab")
  model.cursor.browse = "notify"
  press(" ")
  model.cursor.browse = "connector"
  press(" ")
  press("/")
  type("lsp")
  press("enter")
  expect(model.query.browse).toBe("lsp")
  press(" ")
  const rows = screen(160, 44)
  const text = rows.join("\n")
  expect(text).toContain("1 of 7")
  expect(text).toContain("Ticked, not in results")
  expect(rows.findIndex((r) => r.includes("Ticked, not in results"))).toBeLessThan(
    rows.findIndex((r) => r.includes("[x] notify")),
  )
  expect(rows[0]).toContain("Extensions · 3 ticked")
  expect(text).toContain("3 ticked lsp, notify, connector")
  expect(text).toContain("i install 3")
  // Esc in the search clears it; the ticks stay.
  press("/")
  press("escape")
  expect(model.query.browse).toBe("")
  expect(model.ticks.browse.size).toBe(3)
})

test("a batch runs in order, a failure keeps its error text and the rest still run", async () => {
  const { screen, model, press, started, admin } = setup()
  press("tab")
  for (const name of ["connector", "lsp", "notify"]) {
    model.cursor.browse = name
    press(" ")
  }
  press("i")
  await Promise.all(started)
  expect(admin.calls).toEqual(["install lsp user", "install notify user", "install connector user"])
  const rows = screen(160, 44)
  const text = rows.join("\n")
  expect(text).toContain("Installed 2 of 3 to user · 1 failed")
  expect(text).toContain("✓ lsp")
  const flat = rows.map((r) => r.slice(80, -2).trim()).join(" ")
  expect(flat).toContain("connector 0.1.0 needs Amira extension API ^0.1.99; this Amira has 0.1.74")
  expect(flat).toContain("Update Amira with /update, then r retries it. Nothing of connector was installed.")
  expect(rows.find((r) => r.includes("[x] connector"))).toContain("✗ failed")
  // r retries only the failed one.
  press("r")
  await Promise.all(started)
  expect(admin.calls.at(-1)).toBe("install connector user")
  expect(model.batch?.items.map((i) => i.name)).toEqual(["connector"])
  // The one-column layout shows the batch as a page.
  expect(screen(64, 24).join("\n")).toContain("Installed 0 of 1 to user · 1 failed")
})

test("while a batch runs, actions wait and ctrl+c cancels the rest", async () => {
  const admin = fakeAdmin()
  admin.hold = true
  const { screen, model, press, started, view } = setup(admin)
  press("tab")
  press("a", "i")
  await Bun.sleep(1)
  const running = screen(160, 44).join("\n")
  expect(running).toContain("Progress")
  expect(running).toContain("installing dependencies")
  expect(running).toContain("ctrl+c cancel")
  press("x")
  expect(screen(160, 44).join("\n")).toContain("A batch is running; ctrl+c cancels it.")
  view.handleInput(key("c", { ctrl: true }))
  await Promise.all(started)
  expect(model.batch?.running).toBe(false)
  expect(model.batch?.items.every((i) => i.status === "cancelled")).toBe(true)
})

test("remove asks first; enable/disable and update act on the cursor row", async () => {
  const { model, press, started, admin, screen } = setup()
  model.cursor.installed = "user/todo"
  press("x")
  expect(screen(160, 44).join("\n")).toContain("Remove todo from user scope?")
  press("n")
  expect(admin.calls).toEqual([])
  press("x", "y")
  await Promise.all(started)
  expect(admin.calls).toEqual(["remove todo user"])
  model.cursor.installed = "user/swarm"
  press("e")
  await Promise.all(started)
  expect(admin.calls.at(-1)).toBe("enable swarm")
  press("tab", "tab")
  expect(model.tab).toBe("updates")
  press("u")
  await Promise.all(started)
  expect(admin.calls.slice(-2)).toEqual(["update btw user", "update review project"])
})

test("scope, tag and tab keys change the fields shown", () => {
  const { model, press, screen, view } = setup()
  press("p")
  expect(screen(160, 44)[1]).toContain("scope ‹ user ›")
  press("tab")
  press("p")
  expect(screen(160, 44)[1]).toContain("install to ‹ project ›")
  press("t")
  expect(model.tag).toBeDefined()
  expect(screen(160, 44).join("\n")).toContain(`tag ‹ ${model.tag} ›`)
  press("tab")
  expect(model.tab).toBe("updates")
  view.handleInput(key("tab", { shift: true }))
  expect(model.tab).toBe("browse")
})

function overlays() {
  const state = { open: undefined as LocalOverlay | undefined, opened: 0 }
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
      requestRender: () => {},
    },
  }
}

test("esc while a batch runs hides the manager; the command ends with the batch and reports it", async () => {
  const admin = fakeAdmin()
  admin.hold = true
  const printed: string[] = []
  const abort = new AbortController()
  const command = {
    cwd: "/work",
    session: { extensionAdmin: admin },
    signal: abort.signal,
    print: (text: string) => printed.push(text),
    ui: { extensionSettings: async () => undefined },
  } as unknown as CommandContext
  const { state, deps } = overlays()
  let done = false
  const opened = openExtensionManager(command, deps).then((v) => {
    done = true
    return v
  })
  await Bun.sleep(1)
  const view = state.open as ManagerView
  expect(view).toBeInstanceOf(ManagerView)
  view.render(160, ctx(44))
  view.handleInput(key("tab"))
  view.model.cursor.browse = "lsp"
  view.handleInput(key("i"))
  await Bun.sleep(1)
  view.handleInput(key("escape"))
  expect(state.open).toBeUndefined()
  await Bun.sleep(5)
  expect(done).toBe(false)
  admin.release()
  expect(await opened).toBe(true)
  expect(printed.join("\n")).toContain("Installed 1 of 1 (user scope).")
  expect(printed.join("\n")).toContain("lsp: installed 0.1.0")
})

test("the manager does not open over another full-screen view, and c opens settings in its place", async () => {
  const admin = fakeAdmin()
  const settings: string[] = []
  const command = {
    cwd: "/work",
    session: { extensionAdmin: admin },
    signal: new AbortController().signal,
    print: () => {},
    ui: {
      extensionSettings: async (name: string) => {
        settings.push(name)
      },
    },
  } as unknown as CommandContext
  const { state, deps } = overlays()
  const first = openExtensionManager(command, deps)
  expect(await openExtensionManager(command, deps)).toBe(false)
  const view = state.open as ManagerView
  view.render(160, ctx(44))
  view.model.cursor.installed = "user/btw"
  view.handleInput(key("c"))
  expect(settings).toEqual(["btw"])
  await Bun.sleep(1)
  expect(state.open).toBe(view)
  expect(state.opened).toBe(2)
  view.handleInput(key("escape"))
  expect(await first).toBe(true)
})

test("standalone files with settings are listed under Installed and open their settings", () => {
  const { model, press, screen, actions } = setup()
  model.data.standalone = [
    {
      name: "my-extension",
      identity: "/abs/my extension.ts",
      source: "/abs/my extension.ts",
      standalone: true,
    },
  ]
  model.cursor.installed = "standalone//abs/my extension.ts"
  const text = screen(160, 44).join("\n")
  expect(text).toContain("Standalone · 1")
  expect(text).toContain("standalone file, not a package")
  expect(text).toContain("c settings")
  press("x", "e", "u")
  expect(model.confirm).toBeUndefined()
  expect(model.batch).toBeUndefined()
  press("c")
  expect(actions.settings).toEqual(["/abs/my extension.ts"])
})
