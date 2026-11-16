# Keyboard

Grove can be used without a mouse. Alt+H shows every key in the browser.
On macOS Ctrl is ⌘, except where a key says MacCtrl (the Control key).

## Tab numbers

Each tab in the sidebar shows its number. The count starts with the
Essentials, then the workspace's pins, then its other tabs. A folder's tabs
are counted even while the folder is collapsed, so numbers don't change as
folders open and close. An unloaded pin or Essential keeps its number, and
going to it loads it again. Ctrl+1 to Ctrl+8 go to the first eight tabs.
Ctrl+9 always goes to the last tab, as in Chrome. To reach any other tab,
press Ctrl+Shift+A, type its number and press Enter. Numbers past 8 that
aren't the last tab are drawn dimmer. Settings → Number the tabs hides the
numbers.

## Keys

| Keys | What it does | |
|---|---|---|
| Ctrl+1 … Ctrl+8 | Go to tab 1–8 | Grove |
| Ctrl+9 | Go to the last tab | Grove |
| Ctrl+Tab, Ctrl+PgDn | Next tab (wraps around) | Grove |
| Ctrl+Shift+Tab, Ctrl+PgUp | Previous tab | Grove |
| Alt+Q | Go back to the previously used tab | Grove |
| Ctrl+Shift+A | Search tabs in every workspace (a number jumps to that tab) | Grove |
| Ctrl+Shift+PgUp / PgDn | Move the tab up / down (into and out of folders) | Grove |
| Ctrl+Shift+D | Pin or unpin the tab | Grove (Zen's key) |
| Ctrl+Shift+E | Add the tab to Essentials or remove it | Grove |
| Alt+U | Unload the tab | Grove |
| Alt+M | The tab's menu (folders, split view, move to window…) | Grove |
| Ctrl+Shift+K | Close all unpinned tabs (Clear) | Grove (Zen's key) |
| Ctrl+T / Ctrl+W / Ctrl+Shift+T | New tab, close the tab, reopen the last closed tab | Chrome |
| Alt+1 … Alt+9 (mac ⌃1…9) | Go to workspace 1–9 | Grove |
| Alt+PgDn / Alt+PgUp | Next / previous workspace | Grove |
| Alt+Shift+1 … 9 | Move the tab to workspace 1–9 | Grove |
| Alt+W | Workspace menu (edit, new, delete) | Grove |
| Ctrl+L, Alt+D | URL bar | Grove |
| Alt+S | Move the keyboard into the sidebar | Grove |
| Ctrl+Shift+S | Hide or show the sidebar (compact mode) | Grove |
| Alt+F | Grove's menu | Grove |
| Ctrl+, | Grove settings | Grove |
| Alt+H | Keyboard shortcuts | Grove |
| Ctrl+N / Ctrl+Shift+N / Ctrl+Shift+P | New window / blank window / private window | Chrome / Grove |
| Ctrl+R, F5, Alt+←/→, Ctrl+F, F12, Ctrl+±/0, Ctrl+D, Ctrl+P, Ctrl+H, Ctrl+J, F11 | Page keys | Chrome |

After Alt+S, these keys work in the sidebar:

- ↑ ↓, Home and End move between rows.
- Enter or Space opens a tab and gives the keyboard back to the page.
- Enter or Space opens or closes a folder.
- ← and → close and open folders.
- Delete closes a tab.
- F2 renames a folder.
- Shift+F10, the Menu key or M opens the row's menu.
- Typing a number moves to that tab's row.
- Esc gives the keyboard back to the page.

## How it works

Grove's keys are commands of the bridge extension. Chrome runs an
extension's command before the page, Grove's UI and Chrome's own shortcut
for the same key can act on it. So the keys work wherever the keyboard is,
and no page can block them. The key table is `shared/keys.ts`. The launcher
writes each default key into the profile once. You can change any of them
at chrome://extensions/shortcuts, and Grove keeps your change.

Chrome only lets an extension command use these keys:

- Ctrl or Alt, but not both (no Ctrl+Alt).
- Shift only together with Ctrl or Alt.
- A–Z, 0–9, the arrows, Home, End, PgUp, PgDn, Insert, Delete, Space,
  Tab, comma and period.

That rules out F-keys, Ctrl+/ and Zen's Ctrl+Alt keys for workspaces and
split view.
