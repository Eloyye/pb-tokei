# Settings are per browser

_Extends [ADR 0001](0001-rally-log-is-the-seam.md)._

The [annotation UI design](../annotation-ui.md) originally specified "Dark only. No light theme." [The Settings design](https://github.com/Eloyye/pb-tokei/issues/194) reverses that decision so operators can choose their appearance and shortcuts.

## Decisions

- Store preferences per browser in `localStorage` under one versioned key, `pb-tokei:settings`. The Rally Log never stores preferences. On first load, migrate panel sizes and Court layout (swap and orientation) from `pb-tokei:panel-sizes` and `pb-tokei:court-layout` into the settings object. All subsequent reads use the settings object. JSON export includes the whole object, including the layout and schema version, so operators can import it in another browser.
- Offer Dark (default), Light, and Follow system across the app, including the workspaces, Home, Report, Leaderboard, and Compare. The Monitor and video area stay black in every theme.
- Offer Default, High contrast, and Colour-blind safe palettes independently of the theme. Each palette has light and dark variants. Operators can override Team A, Team B, and the accent color individually.
- Let operators rebind keyboard actions except `Esc`, `Tab`, `Shift+Tab`, `?`, and undo and redo. Mouse and trackpad gestures are fixed. Check for conflicts only between actions available in the same workspace. If a new binding conflicts, show both actions and offer **Replace** to unbind the other action or **Cancel** to keep the existing bindings. Warn if playback takes a plain letter or digit or if a Shot-entry action moves off one. The warning still allows the change after any conflict is resolved.
- In the Settings keymap, match bindings without Shift by character (`event.key`) and bindings with Shift by physical key (`event.code`). Calibrate's Play Segment bindings for `Shift+I` and `Shift+O` move from character matching to physical keys when they join the keymap registry. Show the live bindings in the shortcut sheet, context menus, and tooltips.
