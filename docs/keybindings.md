# Keybindings

[简体中文](zh/keybindings.md) · [日本語](ja/keybindings.md) · [Documentation](../README.md)

Every key the interactive UI answers belongs to an action. To change keys, put a JSON object
in `~/.amira/keybindings.json` (or `$AMIRA_HOME/keybindings.json`) that maps action names to
a key or a list of keys:

```json
{
  "queue": "ctrl+b",
  "newline": ["shift+enter", "ctrl+j"],
  "redraw": []
}
```

- A key replaces all of the action's default keys. An empty list unbinds the action.
- The first key of an action is the one the hint line shows (for `newline`, the first one the
  terminal can report).
- The hint line under the input shows only the few keys that matter now: `Enter send · ? keys`
  while idle (`Shift+Enter newline` in place of `? keys` once the input has text), and
  `Enter steer · Alt+Enter queue · Esc interrupt` while a turn runs (`Esc send queued` while
  steering or queued messages wait, and `Esc Esc rewind` where the session is stored). The lists, the history
  search, the find bar and a block selection show their own. `?` (the `help` action) opens the
  key reference: every action with the keys bound to it now and its name for this file.
- The file is read at startup. Unknown actions, keys that cannot be read and a key bound to two
  actions in the same place are reported as warnings when Amira starts; the rest of the file
  still applies. If the file is not valid JSON, the default keys are used.

## Key specs

A key spec is modifiers and a key joined with `+`, in any case: `ctrl+q`, `alt+enter`,
`shift+tab`, `escape`, `y`.

- Modifiers: `ctrl`, `alt` (also `option`, `meta`) and `shift`.
- Keys: `enter`, `tab`, `escape` (`esc`), `backspace`, `delete`, `insert`, `space`, `up`,
  `down`, `left`, `right`, `home`, `end`, `pageup`, `pagedown`, `f1` to `f12`, or a single
  character. `ctrl++` is Ctrl and the plus key.
- A plain character matches with or without Shift (`y` also matches `Y`). Named keys and
  shortcuts match Shift exactly: `enter` is not `shift+enter`.

Some keys only reach Amira in some terminals. Shift+Enter needs a terminal that reports it
(Windows Terminal, VS Code, and others with the kitty keyboard protocol); elsewhere Ctrl+Enter
is the newline key. A terminal or editor may also keep a key for itself: Windows Terminal
takes Alt+Enter (fullscreen), and VS Code takes Ctrl+Q (Quick Open View) unless it is removed
from `terminal.integrated.commandsToSkipShell`.

## Actions

### Input

| Action | Default | What it does |
| --- | --- | --- |
| `submit` | `enter` | Send the message; while a turn runs, steer it (queue it with `tui.submitWhileWorking: "queue"`) |
| `newline` | `shift+enter`, `ctrl+enter` | Insert a line break |
| `paste.image` | `alt+v`, `ctrl+v`, `shift+insert` | Paste the clipboard's text, or attach its image when it holds no text (see [Images](usage.md#images)). Windows Terminal, VS Code and others keep Ctrl+V or Shift+Insert for their own paste; Alt+V reaches Amira (on macOS, with Option set to act as Meta) |
| `queue` | `alt+enter`, `ctrl+q` (Windows, except in VS Code: `ctrl+q` first) | While a turn runs, send the message after it (steer it with `tui.submitWhileWorking: "queue"`) |
| `submit.steer` | none | Send the message; while a turn runs, always steer it |
| `submit.queue` | none | Send the message; while a turn runs, always send it after the turn |
| `interrupt` | `escape` | Cancel a running command, preserving the input; otherwise stop the running turn. With steering or queued messages waiting, they go out at once, merged into one message in the order they were typed. Pressed twice in a row (also while idle), it opens the rewind picker: your messages, newest first; the one picked and everything after it are cut from the conversation, and it goes back into the input to change and send again. `f` forks from before it into a new session instead, leaving this one whole. Files are not restored |
| `cancel` | `ctrl+c` | Cancel a running command, preserving the input; otherwise stop the running turn (with steering or queued messages waiting, they go out as for `interrupt`), else clear the input, else quit |
| `exit` | `ctrl+d` | Quit when the input is empty and nothing runs |
| `redraw` | `ctrl+l` | Clear the screen and draw it again: the latest transcript and the input |
| `history.prev` | `up` | Recall the previous prompt (from the input's first line) |
| `history.next` | `down` | Recall the next prompt (from the input's last line) |
| `history.search` | `ctrl+r` | Search the prompt history |
| `tool-output` | `ctrl+o` | Toggle tool output between summary and full; collapsed returns to summary |
| `panels.toggle` | `ctrl+t` | Fold the live panels (such as the running background jobs, or an extension's todo list) to one summary line, or unfold them. With `tui.panelStyle` `"collapsed"` they start folded |
| `panels.next-tab` | `alt+t` | Show the next live panel in the tabbed panel dock (`tui.panelLayout` `"tabbed"`, or `"auto"` below 120 columns). A panel that appears or starts failing comes to the front by itself |
| `permissions.mode` | `shift+tab` | Cycle the [permission mode](usage.md#permissions): `auto`, `edits` (changes files, asks before shell commands), `plan` (read-only). The hint line says what the new mode does; a mode other than `auto` shows next to the model in the input box's border. It applies to the whole session, sub-agents included |
| `copy.reply` | `alt+c` | Copy the last reply of the session, as Markdown, to the clipboard |
| `help` | `?` | Open the key reference, while the input is empty and no dialog or list is open (with text, `?` is typed). It scrolls with ↑↓, PgUp/PgDn, Home/End; Esc, `q` or `?` close it |
| `edit.kill-to-start` | `ctrl+u` | Cut from the start of the line to the caret (at the start, the line break before it) |
| `edit.kill-to-end` | `ctrl+k` | Cut from the caret to the end of the line (at the end, the line break after it) |
| `edit.kill-word` | `ctrl+w` | Cut the word before the caret |
| `edit.yank` | `ctrl+y` | Paste the text cut last; cuts in a row join into one. Folded pastes stay folded |
| `edit.undo` | `ctrl+z` | Undo the last change to the input: a word typed, a run of deletes, a cut, a paste, a recalled prompt |
| `edit.redo` | `ctrl+shift+z` | Redo the change undone last. Terminals without the kitty keyboard protocol send Ctrl+Shift+Z as Ctrl+Z; bind another key there |
| `edit.external` | `ctrl+g` | Edit the message in your editor: `$VISUAL`, else `$EDITOR`, else Git's `core.editor` (a command, e.g. `code --wait`), else Notepad on Windows and vi elsewhere. The terminal is the editor's until it exits; the saved text becomes the input |

When an [extension-owned conversation](extensions.md#extension-owned-conversations) has native focus, F6 (`view.focus`, or your binding) returns to main without stopping either conversation. Esc (`interrupt`) also returns when the focused conversation is idle and the composer is empty; while it is working, Esc/Ctrl+C (`interrupt`/`cancel`) stop only that conversation, not background main work. Dialogs, completion lists and history search keep their key priority. Drafts, prompt history, images and pasted content stay scoped to the conversation; `@` file completion uses its working directory. Slash commands and skills show a hint instead of executing: return to main and execute them explicitly.

### Completion lists

The command popup, shown while the input starts with `/`; the skill popup, shown while it
starts with `$`; and the file list, shown while an `@word` is typed. Their keys come before
the input's. On a bare `/` or `$` no row is marked and Enter does nothing until one is picked
(the first ↓ marks the first row). In the skill popup, Enter runs the highlighted skill only
when it was picked or the typed name is the start of it; other text after a `$` (`$100 is the
price`) is sent as a message. A name nothing matches keeps the list open with
`no command matches /zzz`; a lone `$zzz` is then not sent until the list is closed with Esc.

| Action | Default | What it does |
| --- | --- | --- |
| `popup.up` | `up` | Select the previous command, skill, argument or file |
| `popup.down` | `down` | Select the next command, skill, argument or file |
| `popup.complete` | `tab` | Complete the selected command, skill or argument; insert the file |
| `popup.accept` | `enter` | Run the command or skill; insert the file |
| `popup.close` | `escape` | Close the list until the text changes |

### History search

While the history search runs, typing narrows it; other keys (such as the arrows) end it with
the match in the input and then do what they do.

| Action | Default | What it does |
| --- | --- | --- |
| `search.older` | `ctrl+r` | Show the next older match |
| `search.newer` | `ctrl+s` | Show the next newer match |
| `search.accept` | `enter` | Keep the match in the input to edit or send |
| `search.cancel` | `escape`, `ctrl+c`, `ctrl+g` | Leave the search with the draft back |

### Dialogs

Questions you answer inline: approvals and other confirmations, lists, diff reviews, text
input, and the model's questions (ask_user). Each is a block with a bar down its left, the
question, the options and the keys. In a list of up to nine options (not a confirmation), the
digit in front of an option chooses it, or checks it where several may be chosen. "Other…"
opens a text field in its row for an answer in your own words; there Enter keeps the text and
Esc closes the field (Esc again cancels the dialog). Several questions are asked one after
another in the same block and answered together: Enter goes on to the next question, and Esc
on a later question goes back to the one before, keeping the answers given.

Some lists are split into sections with keys of their own, shown in the hint line while an
option of that section is selected; such a key answers on the selected option.

In the tasks hub (`/tasks`; `/agents` and `/jobs` open it on their tab), Tab and Shift+Tab
switch between All, Agents, Jobs and Worktrees; up/down move; → enters the details pane and ←
leaves it. Enter opens the live view of a sub-agent or job (Esc there comes back to the hub)
and, on a worktree a sub-agent kept, shows its diff to merge, keep or discard it. `p` prints the
transcript or output into the conversation, `x` stops the selected task and `X` every live one
listed in the tab (after a search, only the matches), `m`, `k` and `d` merge, keep or discard a
kept worktree, `f` shows or hides finished tasks and `/` searches. Stopping, merging and
discarding ask first: `y` confirms, any other key cancels. Esc first leaves the details pane
(or page) or clears a search being typed, and otherwise closes the hub; Ctrl+C always closes it. See [Usage](usage.md#the-tasks-hub).

In the `/ext` manager, Tab and Shift+Tab switch between Installed, Browse and Updates; up/down
move; space ticks a package and `a` ticks every one shown; `/` searches (Enter keeps the
search, Esc clears it) and `t` steps through the index's tags; `p` switches the install scope on
Browse and the scope shown elsewhere. `i` installs, `u` updates (on Updates, every package unless
some are ticked; an untrusted project's packages only when ticked), `e` enables or disables, `x`
removes after a `y`, and `c` opens the package's settings when it declares them. Actions work on
the ticked packages, or the selected one when none is ticked; ticks a search or the scope hides
are listed under **Ticked, not in results**. Enter or right moves into the details pane (on
narrow screens, a details page; Esc goes back), where up/down, Page Up/Down, Home/End and the
mouse wheel scroll it and Enter opens settings; the batch's progress scrolls the same way. While
a batch runs, settings wait for it, Ctrl+C cancels it, `r` retries
the failed packages afterwards, and Esc hides the manager while the batch goes on. In print and
RPC modes `/ext` alone opens the plain list: Enter manages an installed extension or installs
one from the index; `d` shows details of the selected extension. Typing filters the list; once
a filter has text, `d` is part of the filter. Install and update keep the input available and
show a live progress panel. Outside a dialog or completion list, Esc (`interrupt`) or Ctrl+C (`cancel`) cancels
the running command and preserves the draft; changes already completed stay installed.
The hint uses the current keybindings. Package changes take effect with `/reload` while idle.
Loaded extensions with declared settings also offer **Settings**; standalone files appear in
**Standalone** with Settings and Show details only. `/ext config <name>` opens that page directly,
using the host-derived file-stem name shown in `/ext` (for example, `my-extension`; collisions
add `-2`, `-3`, including collisions with package names). Quoted absolute paths work too:
`/ext config "/path/to/my extension.ts"` or `/ext config "C:\\extensions\\my extension.ts"`.
These command names do not change the absolute-path storage identity of standalone settings. The live preview never changes saved values. Up/down selects a row;
left/right or `-`/`+` adjusts a number, digits set it within its bounds, left/right cycles a
choice, and space toggles on/off. Text and colour are single-line inputs. `ctrl+r` resets the
focused row to its default. Enter asks inline for user or project settings; Enter again saves
and notifies the extension immediately. Esc discards the draft. Descriptions wrap below the
focused row, and values differing from defaults are marked.

In `/provider`, arrows move between the provider cards, `/` searches them, and Enter opens
the selected provider's page; Esc goes back to the cards, then closes. Letters act on the
selected card or page: `u` use a model, `e` edit, `k` set key, `t` test, `d` remove, `a` add;
on ChatGPT, `c` Continue with ChatGPT, `s` switch to and `o` sign out the selected account, `m` Manage usage. In full-screen form multiselects,
typing filters IDs and labels, Backspace edits the filter, Space toggles, Ctrl+A selects all
filtered options or clears them, and Ctrl+X inverts filtered options, including off-screen matches.
Selections outside the filter are kept.
Esc clears a non-empty filter before cancelling the form. These field-local keys do not
change the text editor bindings or Ctrl+S to save.

In `/resume`, typing searches titles and conversation text, with the matching text under each
row; Ctrl+D deletes the selected session after a confirmation.

A confirmation (such as an approval) starts with nothing selected: Enter does nothing until
an option is picked with the arrows, so keys typed into a message just as it shows up cannot
answer it. There is no single key that says yes (`dialog.yes` is unbound unless you bind it).
Esc on an approval denies the call and stops the turn.

| Action | Default | What it does |
| --- | --- | --- |
| `dialog.up` | `up`, `shift+tab` | Select the previous option |
| `dialog.down` | `down`, `tab` | Select the next option |
| `dialog.choose` | `enter` | Choose the selected option, or submit the input |
| `dialog.cancel` | `escape`, `ctrl+c` | Cancel the dialog |
| `dialog.yes` | none | Answer yes to a confirmation at once |
| `dialog.no` | `n` | Answer no to a confirmation |
| `dialog.toggle` | `space` | Check or uncheck the selected option where several may be chosen |
| `dialog.prev-question` | `left` | Go back to the previous question of several |
| `dialog.next-question` | `right` | Go on to the next question of several, up to the first one not answered yet |

### Extension views

Full-screen views opened by commands use these host actions. Their hints show your current
bindings, including in views with a minimal footer. An empty list unbinds an action; there
is no hidden Esc or Ctrl+C fallback, so keep a way to leave the view bound.

| Action | Default | What it does |
| --- | --- | --- |
| `view.focus` | `f6`, `ctrl+tab` | Toggle focus between the view and the composer, including default views, when the view shows the composer (`ViewControl.setInput`); return to main from a natively focused owned conversation. Ctrl+Tab is an alias where delivered |
| `view.back` | `escape` | Release an activated text field, go back one page, or close the root page; cancel a view's prompt |
| `view.close` | `q`, `ctrl+c` | Close the whole view, including any nested pages |
| `view.scroll-up` | `up` | Scroll view text up a line |
| `view.scroll-down` | `down` | Scroll view text down a line |

Views also use the shared `scroll.*` actions below: Shift+↑/↓, PgUp/PgDn and Home/End by
default. Rebinding or unbinding them affects both the transcript and views. The separate
`view.scroll-up`/`view.scroll-down` actions keep plain arrows available in views without
changing how arrows recall prompt history. To disable all line scrolling in views, unbind
both the view and shared line-scroll actions.

When the terminal delivers it, F6 (`view.focus`) toggles focus between the extension view
and the composer in all views that claim the composer, including default views. A view without a claim hides the composer and keeps every key. Ctrl+Tab is an alias where the terminal delivers it. Windows Terminal may
intercept Ctrl+Tab, and legacy terminals may report it as plain Tab. F6 avoids those
Ctrl+Tab issues, but VS Code's integrated terminal intercepts F6 by default because
`workbench.action.focusNextPart` is in `terminal.integrated.commandsToSkipShell`. Add
`"-workbench.action.focusNextPart"` to `terminal.integrated.commandsToSkipShell` in VS Code
settings, or remap Amira's `view.focus` to a key your terminal passes. Plain Shift+Tab cannot
be bound to `view.focus`; it is reserved for permission mode switching and reverse view
navigation.
Default views also use Tab and keep `tab→input/view` hints without showing F6.
Views declaring `ViewDefinition.needsTab: true` keep Tab and Shift+Tab for widget or view
navigation; their default focus hints show `f6→input/view`, not Ctrl+Tab. The sub-agent viewer
uses this option, so Tab/Shift+Tab still switch children. Host focus switching never takes
Shift+Tab.

While the view is focused, `/` focuses the composer and inserts `/` to start a command;
`i` focuses it without inserting `i`. View-handled printable shortcuts (such as `m`, `p`
or `s`) keep working; any other unhandled printable key focuses the composer and inserts
that character. Active view-local text fields and prompts keep their input, including `/`
and `i`. During history search, Esc cancels the search first and restores the draft; the next
Esc in an empty composer returns focus to the view or selectable dock. Outside search, Esc
in an empty composer returns focus immediately; with text, Esc keeps its usual behavior
and is never intercepted for focus switching. Esc in the view still goes back or
closes it. Clicking the input focuses the composer. Beside an extension view, its focused
border uses the accent role; its unfocused border is muted. Selected rows in declarative views
are dimmed while the view is inactive.

Docks start with the composer focused. F6 enters a dock with selectable content (Ctrl+Tab
is an alias where delivered); Tab also does so unless the view declares `needsTab: true`.
Esc in an empty composer returns to a selectable dock, as with fullscreen views; with text,
Esc closes the dock as before, preserving the draft. Read-only docks keep their existing
scrolling behavior without taking focus and still close on Esc. While a dialog is visible,
only wheel scrolling over the dock is allowed; clicking it neither focuses it nor selects content.

Extension-defined shortcuts stay as the extension defines them and take precedence over
scrolling. In widget-based views with `needsTab: true`, Tab/Shift+Tab navigate widgets;
arrows and Enter still navigate and activate widgets, and scroll actions apply to the
focused scrollable region. A focused text field owns printable characters, including `q`
and printable back/close bindings. Non-printable close bindings (such as Ctrl+C) still close
from a text field or prompt. In a confirmation, printable keys answer the confirmation
instead of closing the view.

### Transcript (full-screen mode)

Amira keeps the conversation and
scrolls it itself. These keys act on the transcript before the input gets them. Home, End and
plain characters act on the transcript only while the input is empty; otherwise the input
uses them. The mouse wheel scrolls three rows a notch, and dragging selects text (see
[Text selection](#text-selection)). A click on the head row of a block marked `▸`/`▾` (a tool
call, an `Explored` row, thinking, a message with pastes or images, a summary or a notice:
its last head row when wrapped) folds or unfolds it, as `select.toggle` does; other clicks do nothing else, so the keyboard stays
with the input. Blocks are selected with the keyboard (`select.start`).

The view follows the newest output. Scrolled up, it stays where it is while the conversation
grows, and the row under it says how many rows are below (`↓ 124 rows below`, or
`↓ new output · 124 rows below` once more has come); scrolling to the end (or End) follows
again.

| Action | Default | What it does |
| --- | --- | --- |
| `scroll.up` | `shift+up` | Scroll up a line |
| `scroll.down` | `shift+down` | Scroll down a line |
| `scroll.page-up` | `pageup` | Scroll up a page |
| `scroll.page-down` | `pagedown` | Scroll down a page |
| `scroll.top` | `ctrl+home`, `home`, `alt+home` (VS Code: `alt+home` first) | Go to the start of the conversation |
| `scroll.bottom` | `ctrl+end`, `end`, `alt+end` (VS Code: `alt+end` first) | Go to the end and follow it again |
| `select.start` | `ctrl+up`, `alt+up` (VS Code: `alt+up` first) | Select the newest block (a message, a reply, a tool call, a notice) |
| `find` | `ctrl+f`, `alt+f` (VS Code: `alt+f` first) | Open the find bar |

### Block selection

While a block is selected its first column is marked (`▌` where it is blank, the character
there in inverse video otherwise; the block keeps its width, so nothing moves) and the row
above the input says what it is and where: `reply 3 of 9`. Selecting a block that is partly
in view does not scroll. Typing and pasting go back to the input; keys the selection does not
use (Ctrl+C, Ctrl+O, Ctrl+D) do what they do in the input.

`select.open` goes into a reply with code blocks: the first code block is selected, `↑`/`↓`
move between the reply's code blocks, `select.copy` copies the one selected (its code as
written, without the frame), and `select.back` or Esc go back to the whole reply. A folded
reply unfolds first, so its code shows whole. On a tool call with sub-agents (or a block of
background sub-agents) `select.open` opens the sub-agent viewer on the one still running, else
the latest; `←`/`→` there switch between them.

| Action | Default | What it does |
| --- | --- | --- |
| `select.prev` | `up`, `ctrl+up`, `alt+up`, `k` | Select the block before |
| `select.next` | `down`, `ctrl+down`, `alt+down`, `j` | Select the block after |
| `select.toggle` | `enter`, `space` | Fold or unfold it: a tool call's output (and its sub-agents), long code blocks and `<details>` in a reply, a sent message's long pastes and images |
| `select.copy` | `y`, `c` | Copy the block (or the selected code block) to the clipboard |
| `select.open` | `right`, `o` | Go into a reply's code blocks; open the sub-agent viewer on a call's sub-agents |
| `select.back` | `left` | Go back from a code block to its whole reply |
| `select.exit` | `escape` | Stop selecting (from a code block: back to its reply) |

`tool-output` (Ctrl+O) toggles summary ↔ full; from collapsed it returns to summary.
`/verbose collapsed` still selects collapsed, and `/verbose` without an argument cycles
summary → full → collapsed. Full also reveals thinking text:
live and retained thoughts. The thinking hint appears only when the next
press reveals text and names the current binding. Blocks folded or unfolded by hand keep
their own level.

### Text selection

In full-screen mode Amira selects text with the mouse itself. Drag with the left button to
select: the selection is marked across rows and blocks, and when the button is released it is
copied to the clipboard (OSC 52, see [Copying](#copying)) and the hint row says how many
characters were copied. A double click selects a word (letters, digits and the characters of
paths and URLs), a triple click a line. Held below the last row of the transcript, or on its
top row after it was lower, the drag scrolls the transcript, faster the longer it is held.

What is copied is the text as shown, without the transcript's own marks: the `›` in front of
your messages, the indent of replies, the bars of quotes, the `●`, `└` and tree symbols of
tool calls and sub-agents, and the frame of code blocks. Code copies as written: its
indentation kept, a line wrapped over several rows as one line, and tabs kept when the whole
line is selected. An image copies as its alt text. Other text copies row by row, as wrapped
on screen, list bullets and links as they show. A very large selection (over about 100,000
characters) may be more than the terminal takes; the note says so.

The selection stays while the conversation goes on below it and while scrolling. A click
clears it, and so do sending a message, a change to a block it covers (a tool call finishing,
folding, another tool output level) and a resize (the text flows differently). Typing still
goes to the input.

| Action | Default | What it does |
| --- | --- | --- |
| `text.clear` | `escape` | Clear the selection. With text selected Esc does this before anything else (closing a list, the find bar or the history search, stopping a turn), except answering a dialog |

Holding Shift while dragging still selects with the terminal's own selection instead (see
[Copying](#copying)): a way out when OSC 52 does not reach the clipboard.

### Find

The find bar searches the text of the whole transcript as you type, and again as the
conversation goes on. It ignores case unless the text has capitals. Text wrapped over rows
is found as one line (a row break counts as a space), so what matches does not depend on the
width. Matches are highlighted, the current one also underlined; the bar says which one of
how many it is. It starts from the newest match. `/clear` and `/resume` start the transcript
afresh: find, copying and the exit printout see only the session shown.

| Action | Default | What it does |
| --- | --- | --- |
| `find.next` | `enter`, `up`, `f3` | Go to the next match up (older) |
| `find.prev` | `shift+enter`, `down`, `shift+f3` | Go to the next match down (newer) |
| `find.close` | `escape`, `ctrl+c`, `ctrl+g` | Close the find bar, staying at the match |

### Copying

The copy keys send the text to the clipboard with OSC 52, which Windows Terminal, VS Code,
iTerm2, kitty, WezTerm and others accept (tmux only with `set-clipboard on`); nothing tells
Amira whether it arrived. Mouse reporting is on in full-screen mode, and a drag selects text
the way [Text selection](#text-selection) says. For the terminal's own selection instead hold
Shift while dragging (Windows Terminal, VS Code on Windows and Linux, xterm); in VS Code on
macOS hold Option, or set `terminal.integrated.macOptionClickForcesSelection`.
The same goes for pasting with the mouse: in Windows Terminal hold Shift while right-clicking
(on Linux terminals, Shift+middle-click), or press Ctrl+V; Amira says so when a click with
those buttons reaches it.

VS Code keeps Ctrl+F, Ctrl+Home, Ctrl+End and Ctrl+↑↓ for its terminal (they are in its
`terminal.integrated.commandsToSkipShell`), so there Alt+F, Alt+Home, Alt+End and Alt+↑ come
first and the key reference (`?`) lists them first.

Editing keys inside the input (arrows, Home/End, Ctrl+A/Ctrl+E, word moves and deletes) and
the keys of the tasks hub (above), of the sub-agent viewer (←/→ and Tab switch, `x` stops, `p`
closes it and prints a snapshot of the one shown, `q` closes) and of a job's view (`x` stops it
after a confirmation, `q` closes) are fixed for now. In those views Esc goes back to the tasks
hub when they were opened from it, and otherwise closes them.

## Terminal settings

These live under `tui` in `settings.json`, the user's or a project's (`.amira/settings.json`, which wins):

| Setting | Default | What it does |
| --- | --- | --- |
| `tui.mode` | `"fullscreen"` | Deprecated and ignored; the UI always runs fullscreen on the alternate screen. For one release, `"inline"` and `--inline` emit `inline mode was removed; running fullscreen. Use -p for plain output.` `--fullscreen` is accepted as a no-op. Live prompts pin below the header when scrolled away; resumed history has no sticky prompt. |
| `tui.margin` | `3` | Side margin in cells (integer 0–12); shrinks on narrow terminals to keep at least 60 content columns when possible. Set this and `tui.marginRows` to `0` for edge-to-edge output |
| `tui.marginRows` | `1` | Empty rows above the header and below the key-hint line in fullscreen (integer 0–2); omitted below 24 terminal rows |
| `tui.theme` | `"auto"` | A [theme name](themes.md), or `"auto"` to follow the terminal background (dark if unknown); `"dark"` and `"light"` choose Amira's palette explicitly; `"terminal"` uses the terminal's own ANSI colors |
| `tui.themeVariant` | `"auto"` | Named-theme appearance: `"auto"` follows the terminal background; `"dark"` or `"light"` forces that appearance. Missing variants use Amira's default palette for that appearance |
| `tui.colorDepth` | `"auto"` | Color depth: `"auto"` detects terminal support; `"truecolor"`, `"256"` and `"16"` override it. Use strings, not numbers, for `"256"` and `"16"` |
| `tui.title` | `true` | Set the terminal title to `Amira · <folder> · <session title> ⎇ <branch>` when a session title exists, marked with `●` while a turn runs; the previous title comes back on exit. The title bar draws it in the system's font, so `⎇` is safe there; the status in the input box's border leaves it out (Cascadia Code and Mono lack it) |
| `tui.progress` | `true` | Show a busy indicator on the tab and taskbar while a turn runs, and a paused one while a dialog waits (OSC 9;4: Windows Terminal, ConEmu, VS Code, Ghostty) |
| `tui.bell` | `true` | Ring the bell when a turn ends or a dialog opens while the terminal is in the background; where the terminal does not report focus, only after a turn of 15 seconds or more |
| `tui.clock` | `"auto"` | Timestamp hour cycle: `"auto"` follows the system locale; `"12h"` (`8:19 PM`, always in English wording) and `"24h"` (`20:19`) force one |
| `tui.reflow` | `"auto"` | Deprecated and ignored; fullscreen redraws the conversation at the current terminal width |
| `tui.submitWhileWorking` | `"steer"` | What `submit` (Enter) does while a turn runs: `"steer"` sends the message into the running turn, `"queue"` sends it after the turn. The `queue` key does the other one, and the hint line says which (`Enter queue · Ctrl+Q steer`). Slash commands run at once either way |
| `tui.images` | `"auto"` | Draw images that stand on a line of their own in replies, with the optional [`images`](https://github.com/CAMB-dev/amira-extensions/tree/main/extensions/images/README.md) extension installed (`amira ext install images`; it reads local files, and http(s) URLs with web_fetch's private-network protection, up to 10 MB): `"auto"` where the terminal says it can — Windows Terminal 1.22+ (Sixel), VS Code with `terminal.integrated.enableImages`, iTerm2, WezTerm, kitty, Ghostty; `"on"` everywhere; `"off"` never. Otherwise, and when an image fails or takes over 3 seconds, it shows as `🖼` and its alt text, linked to the image |
| `tui.shellOutputLines` | `3` | How many of its last output lines a shell command that succeeded shows under its result, as many as show while it runs; `0` shows none. A failed command shows its output's start and end, and the `full` tool output level (Ctrl+O) all of it |

Related: [usage](usage.md), [getting started](getting-started.md), [sub-agents](subagents.md), [settings reference](settings.md).
