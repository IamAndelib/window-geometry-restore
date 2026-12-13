# Per-activity restore

## Problem
The script didn't know KDE activities. Measured on 1.5.0 with KWin 6.8.4 and two activities:
- With an app open on one activity, its window opened on another was "another window of a running
  app": not restored, and closing it saved nothing until the first activity's closed.
- Closed on both, at different times, only the last close was kept, and opened on either activity.
- Windows alike in title and size, one on each activity, swapped places after a login if the
  second one's opened first.
- A window the user switched away from while it waited for its restore (up to 10 s) got its
  position but kept its old size, for good; a quick tile was lost. Virtual desktops had this too.

## Decisions (user, 2026-12-13)
- Each activity is independent at runtime, as each virtual desktop is (`per-desktop-restore.md`).
- **A setting, *Remember windows separately on each activity*, on by default.** It changes
  nothing with one activity. An activity without a layout borrows the latest one, as a desktop
  does; with layouts per desktop too, its desktop's from any activity, or from before the upgrade
  (`Engine.layoutToBorrow`). Off, all activities share their layouts, but stay independent at runtime.
- Activities are never restored or changed: a window opens on the current one, as KWin decides.
- The quick-tile split stays one per desktop, shared by its activities, as in KWin.

## KWin facts (6.8.4, source and measured)
See *Activities* and *Hidden windows* in CONTRIBUTING.md.

## Design
**Groups.** A group is an app on one desktop key and one activity key (`placeKeyOf`). The activity
key is the activity's id when there are several and the window is on exactly one, else `*`. With
one activity it is always `*`: windows opened before the activity service runs have no activity
and later ones have one, and they are one app's. `activitiesChanged` on a window, and on the
workspace (one added or removed), moves windows between groups. Unlike a move to another desktop,
it keeps everything about the window's place: a tile waited for or maximized from, a missing
monitor, a restore waiting for the window to be shown.

**Saved data, compatible both ways.** `d` (per-desktop-restore.md) gets keys with an activity part:
```
d: { "shared": ..., "shared@<activity>": ..., "<desktop id>@<activity>": ... }
```
- `<activity>` is the first 23 characters of the id, 80 bits: two whole ids make 73 characters,
  and 1.5.0 drops keys over 64 (measured: the layouts were gone at the next login).
- Older versions ignore these keys and read the latest layout, `w`, as they always did.
- The plain key is the layout of windows on all activities. `shareLatest` therefore no longer
  overwrites it for an app with layouts per activity, unless the setting is off.
- Closes of one logout burst are kept together in a shared layout by `Save.closedOn`, which
  holds the desktop and the activity: with only the activity added to the group, one activity's
  windows replaced the other's (measured).
- The one-time restore from a window class's layout (1.4.0's data) looks under the plain key too.

**Hidden windows.** KWin suspends an app once its window is hidden, and a size written then is
lost. A restore due while the window is hidden (`assignSave`) is kept as `entry.held` and applied
once it is shown (`restoreShown`): position, size, maximize and tile in one go. Closed before
that, the window is saved with the layout it waited for, not with where KWin opened it. Moved by
the user first, it stays. A window that opens hidden (a window rule) isn't suspended yet and is
restored at once. A quick tile waiting for focus when its window is hidden gets its time again
once the window is shown.

## Not covered
- KWin also suspends apps while the screen is locked or off, which scripts can't see: a restore
  due just then still loses its size.
- Going back from several activities to one, an app opens once from its all-activities layout,
  if it has one, not from that of the activity that is left.
- A window opened before the activity service runs is on all activities in KWin, so it uses the
  all-activities layout. Plasma starts the service with the desktop, before autostarted apps
  (0.9 s before them at a measured login), though nothing guarantees the order.
- Going back to 1.5.0: it reads the latest layout, which holds the windows of the activity that
  closed last. The other activities' windows miss one restore.

## Tests
- `engine.mjs`: the keys, their length, `shareLatest`, the keys in use per setting.
- `lifecycle.mjs`: the fake KWin has activities and hidden windows.
- `tests/kwin`: `Sandbox(activities=2)` runs the real `kactivitymanagerd`; `s_activity_*`,
  `s_activities_*`, `s_per_desktop_and_activity_login`, `s_restored_while_hidden*`.
