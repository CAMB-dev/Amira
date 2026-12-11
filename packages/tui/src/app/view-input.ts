// Owns the composer while a full-screen view claims it (ViewControl.setInput): the main draft
// set aside, the border's label and the last failed send.
import type { ViewInput } from "@amira/api"
import { type Editor, type EditorPart, type RenderContext, visibleWidth } from "@amira/tui-kit"
import { swapEditorDraft } from "../../../tui-kit/src/internal/editor-state.ts"
import { oneLine } from "../extension-view-rendering.ts"
import { glyphs } from "../glyphs.ts"
import type { TranscriptView } from "../view.ts"
import type { Composer } from "./composer.ts"
import type { OverlayManager } from "./overlays.ts"

export interface ViewInputDeps {
  editor: Editor
  composer: Pick<Composer, "search" | "popups" | "filePicker" | "cancelClipboard" | "resetHistory">
  suggestion: { changed(): void; clearDraft(): void }
  /** The overlay manager, whose open view holds the claim. */
  ui: () => Pick<OverlayManager, "inputClaim" | "focusInputView">
  view: () => Pick<TranscriptView, "notice" | "requestOverlayRender">
}

/** The main draft waits while a view owns the input; the view's draft goes when it ends. */
export function createViewInput(deps: ViewInputDeps) {
  const { editor, composer, suggestion } = deps
  const claim = () => deps.ui().inputClaim
  let mainDraft: EditorPart[] | undefined
  let failure: { claim: ViewInput; text: string } | undefined

  const resetLists = () => {
    composer.cancelClipboard()
    composer.resetHistory()
    for (const popup of composer.popups) popup.update("")
    composer.filePicker.update("")
    suggestion.changed()
  }

  return {
    claim,
    /** What the composer shows for the claim: placeholder and border label, or undefined. */
    border() {
      const current = claim()
      if (!current) return undefined
      return {
        placeholder: oneLine(current.placeholder),
        label: `${glyphs.goesTo} ${oneLine(current.hint ?? "") || "this view"}`,
        error: failure?.claim === current ? failure.text : undefined,
      }
    },
    /** A list or history search in the input takes Esc before the view does. */
    listOpen() {
      return (
        composer.search.active ||
        composer.popups.some((popup) => popup.visible) ||
        composer.filePicker.visible
      )
    },
    /**
     * The cancel key in a claimed input: never the main turn. It clears the draft, then gives the
     * keys back to the view; false without a claim.
     */
    cancel() {
      if (!claim()) return false
      if (!editor.isEmpty) suggestion.clearDraft()
      else deps.ui().focusInputView()
      return true
    },
    changed(next: ViewInput | undefined, previous: ViewInput | undefined) {
      failure = undefined
      if (next && !previous) {
        composer.search.cancel()
        mainDraft = editor.getParts()
        swapEditorDraft(editor, [])
      } else if (!next && previous) {
        composer.search.cancel()
        swapEditorDraft(editor, mainDraft ?? [])
        mainDraft = undefined
      } else return
      resetLists()
    },
    /** A conversation switch saves the editor as the outgoing draft: the main one, not a view's. */
    release() {
      if (mainDraft === undefined) return
      swapEditorDraft(editor, mainDraft)
      mainDraft = undefined
    },
    sent() {
      failure = undefined
    },
    /** A send the view refused: said in the border, and the text back into an empty input. */
    failed(refused: ViewInput, text: string | undefined, error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      if (text !== undefined) deps.view().notice("warning", `View input: ${message}`)
      if (claim() !== refused) return
      failure = { claim: refused, text: `${glyphs.error} ${oneLine(message)}` }
      if (text !== undefined && editor.isEmpty) editor.setText(text)
      deps.view().requestOverlayRender()
    },
  }
}

/** `  keys ··· model · mode`: a view's hint, with the main status at the right when it fits. */
export function viewFooter(
  width: number,
  ctx: RenderContext,
  hint: (width: number) => string,
  status?: (width: number, ctx: RenderContext) => string,
): string {
  const room = Math.max(1, width - 3)
  const right = status?.(Math.max(0, Math.min(48, Math.floor(room / 2))), ctx) ?? ""
  const rightWidth = visibleWidth(right)
  const left = hint(Math.max(1, room - (rightWidth ? rightWidth + 2 : 0)))
  if (!rightWidth) return `  ${left}`
  return `  ${left}${" ".repeat(Math.max(2, room - visibleWidth(left) - rightWidth))}${right}`
}
