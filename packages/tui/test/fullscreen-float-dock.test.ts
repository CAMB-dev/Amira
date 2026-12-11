import { afterEach, expect, setSystemTime, test } from "bun:test"
import { FakeTerminal, Spinner } from "@amira/tui-kit"
import { plain } from "../../tui-kit/test/context.ts"
import { createFullscreenView } from "../src/fullscreen-view.ts"
import { defaultKeys, Keybindings } from "../src/keybindings.ts"
import { ReplyRenderers } from "../src/markdown-nodes.ts"

const CARD_WIDTH = 44
/** Rows that reach the card's columns, then short rows that leave them blank. */
const LONG = `${"word ".repeat(60)}\n\n`
const SHORT = "- a\n- b\n- c\n- d\n- e\n- f\n\n"

afterEach(() => setSystemTime())

/** A float card of five rows over a fake host whose dock adds nine rows above the input. */
function setup() {
  const terminal = new FakeTerminal(150, 40)
  let docked = false
  let bottomCalls = 0
  let signature = "tasks:3"
  const view = createFullscreenView({
    terminal,
    theme: plain.theme,
    capabilities: { win32InputMode: false, kittyKeyboard: true, synchronizedOutput: false, shiftEnter: true },
    settings: {},
    presenters: undefined,
    hyperlinks: false,
    renders: new ReplyRenderers(undefined),
    keys: new Keybindings(defaultKeys({ vscode: false })),
    spinner: new Spinner(),
    sessionId: () => "s",
    detail: () => "summary",
    sidePanels: () => {
      docked = false
      return {
        kind: "float",
        width: CARD_WIDTH,
        signature,
        render: (h: number) => Array.from({ length: Math.min(5, h) }, () => "|CARD".padEnd(CARD_WIDTH)),
      }
    },
    dockSidePanels: () => {
      docked = true
    },
    bottom: () => {
      bottomCalls++
      return docked ? [...Array<string>(9).fill("DOCK"), "input"] : ["input"]
    },
    overlay: { render: () => [] },
    editorEmpty: () => true,
    showNote: () => {},
  })
  view.banner("banner")
  view.start()
  /** Draws a frame: whether the panels docked and how often the bottom area was laid out. */
  const frame = () => {
    bottomCalls = 0
    view.render()
    return { docked, bottomCalls }
  }
  return {
    view,
    terminal,
    frame,
    setSignature: (s: string) => {
      signature = s
    },
  }
}

test("once docked while following, streaming text does not flip the card back to float", () => {
  const { view, frame } = setup()
  const frames: { docked: boolean; bottomCalls: number }[] = []
  for (let i = 0; i < 4; i++) {
    view.replyDelta(LONG)
    frames.push(frame())
    view.replyDelta(SHORT)
    frames.push(frame())
  }
  const first = frames.findIndex((f) => f.docked)
  expect(first).toBeGreaterThanOrEqual(0)
  // Docked from then on, the bottom area laid out once a frame.
  for (const f of frames.slice(first + 1)) expect(f).toEqual({ docked: true, bottomCalls: 1 })
  view.stop()
})

test("the docked card floats again once its rows stay blank for a second while following", () => {
  const start = new Date("2026-01-01T00:00:00Z").getTime()
  setSystemTime(start)
  const { view, frame } = setup()
  view.replyDelta(LONG)
  expect(frame().docked).toBe(true)
  view.replyDelta(SHORT)
  // Blank under the card, but not for long enough yet.
  expect(frame().docked).toBe(true)
  setSystemTime(start + 500)
  expect(frame().docked).toBe(true)
  setSystemTime(start + 1100)
  frame()
  // The next frame tries the float, and it fits.
  expect(frame()).toEqual({ docked: false, bottomCalls: 1 })
  view.stop()
})

test("text under the card restarts the blank wait", () => {
  const start = new Date("2026-01-01T00:00:00Z").getTime()
  setSystemTime(start)
  const { view, frame } = setup()
  view.replyDelta(LONG)
  frame()
  view.replyDelta(SHORT)
  frame()
  setSystemTime(start + 900)
  view.replyDelta(LONG)
  frame()
  view.replyDelta(SHORT)
  frame()
  setSystemTime(start + 1500)
  frame()
  expect(frame().docked).toBe(true)
  view.stop()
})

test("a resize or a change of panels tries the float again", () => {
  const { view, terminal, frame, setSignature } = setup()
  view.replyDelta(LONG)
  frame()
  view.replyDelta(SHORT)
  expect(frame().docked).toBe(true)
  setSignature("tasks:4")
  // Tried first at the float's height (fits over the short rows): one layout.
  expect(frame()).toEqual({ docked: false, bottomCalls: 1 })
  view.replyDelta(LONG)
  expect(frame()).toEqual({ docked: true, bottomCalls: 2 })
  view.replyDelta(SHORT)
  expect(frame().docked).toBe(true)
  terminal.setSize(152, 40)
  expect(frame().docked).toBe(false)
  view.stop()
})
