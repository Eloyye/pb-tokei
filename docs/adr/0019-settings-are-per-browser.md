# Settings are per browser

The [annotation UI design](../annotation-ui.md) originally specified "Dark only. No light theme." [The Settings design](https://github.com/Eloyye/pb-tokei/issues/194) reverses that decision so operators can choose their appearance and shortcuts.

## Decisions

- Store preferences per browser in `localStorage` under one versioned key, `pb-tokei:settings`. The Rally Log never stores preferences, in keeping with [ADR 0001](0001-rally-log-is-the-seam.md). Operators can export and import settings as JSON to move them between browsers or machines.
- Offer Dark (default), Light, and Follow system across the app, including the workspaces, Home, Report, Leaderboard, and Compare. The Monitor and video area stay black in every theme.
- Offer Default, High contrast, and Colour-blind safe palettes independently of the theme. Each palette has light and dark variants. Operators can override Team A, Team B, and the accent colour individually.
- Let operators rebind keyboard actions except `Esc`, `Tab`, `Shift+Tab`, `?`, and undo and redo. Mouse and trackpad gestures are fixed. Check for conflicts only between actions available in the same workspace. Warn about binding playback to a plain letter or digit and allow the operator to save it.
- Match bindings without Shift by character (`event.key`) and bindings with Shift by physical key (`event.code`). Show the live bindings in the shortcut sheet, context menus, and tooltips.
