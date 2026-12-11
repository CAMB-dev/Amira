import type { KeySpec } from "../keybindings.ts"

/** Shift+Enter is no use where the terminal sends it as plain Enter. */
export const keyReaches =
  (capabilities: { readonly shiftEnter: boolean }) =>
  (s: KeySpec): boolean => {
    if (capabilities.shiftEnter) return true
    if (s.shift && s.name === "enter") return false
    if (s.ctrl && s.shift) return false
    if (s.ctrl && s.name === "tab") return false
    return true
  }
