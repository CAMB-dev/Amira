// The key hints shown under the input box while a list is open: history search, files, commands.
import type { CommandPopup } from "../command-popup.ts"
import type { fitHint } from "../hint.ts"
import type { Keybindings } from "../keybindings.ts"

/** The items of a hint line, most useful ones with the highest priority. */
export type HintItems = Parameters<typeof fitHint>[0]

/** Ctrl+R history search: accept, step older or newer, cancel. */
export function searchHint(keys: Keybindings): HintItems {
  const accept = keys.label("search.accept")
  const older = keys.label("search.older")
  const newer = keys.label("search.newer")
  const cancel = keys.label("search.cancel")
  return [
    accept && { text: `${accept} accept`, priority: 5 },
    older && { text: `${older} older`, priority: 3 },
    newer && { text: `${newer} newer`, priority: 2 },
    cancel && { text: `${cancel} cancel`, priority: 4 },
  ]
}

/** The file list takes the command popup's keys; Tab and Enter both insert. */
export function fileHint(keys: Keybindings, open: boolean, canAccept = open): HintItems {
  // On a bare "@" Enter inserts nothing yet: only Tab is named.
  const insert = [keys.label("popup.complete"), canAccept && keys.label("popup.accept")]
    .filter(Boolean)
    .join("/")
  const close = keys.label("popup.close")
  // Nothing to choose yet (the project is still listed, or the query still searched).
  if (!open) return [close && { text: `${close} close`, priority: 4 }]
  return [
    insert && { text: `${insert} insert`, priority: 5 },
    close && { text: `${close} close`, priority: 4 },
  ]
}

/** The command (or skill) list: select, complete, run, close. */
export function popupHint(keys: Keybindings, popup: CommandPopup | undefined): HintItems {
  const complete = keys.label("popup.complete")
  const accept = keys.label("popup.accept")
  const close = keys.label("popup.close")
  const move = keys.pairLabel("popup.up", "popup.down")
  // A usage line or "no command matches": nothing to pick or complete.
  if (!popup?.hasCandidates) return [close && { text: `${close} close`, priority: 4 }]
  return [
    !popup.canAccept && move && { text: `${move} select`, priority: 5 },
    complete && { text: `${complete} complete`, priority: 2 },
    popup.canAccept && accept && { text: `${accept} run`, priority: 5 },
    close && { text: `${close} close`, priority: 4 },
  ]
}
