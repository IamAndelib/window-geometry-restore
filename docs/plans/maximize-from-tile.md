# Back to the tile after a maximize

## Status
Implemented (branch `maximize-from-tile`), tested in the nested KWin (unit tests and real-KWin
scenarios), and joint-tested with KDE Snap Overlay's `fix/restore-not-a-snap`. The live check on
the user's desktop (*Feasibility checks*, 5) is the preview before the release. The X11 decision
holds: X11 windows get the re-tile, not the swap.
- Top edge: a drag out of the maximize dropped back on the top edge is a new maximize, floating.
- Unload: nothing on the unload path reads `KWin`, a tile's or the work area's geometry. Each
  window is let go of on its own: an error on one still lets the others go and saves them all.
- The monitor a window was maximized from is the tile's (`tileOutputOf`), not the window's: on
  Wayland a relaunch into a tile on another monitor changes `output` only once the app commits.
- Known limits, accepted (the user, 2026-12-08):
  - a drag dropped back on the top edge, then restored before the app confirms that maximize,
    can leave a stale floating target: a later restore may show one frame at an old floating size;
  - the script unloaded during that unconfirmed top-edge maximize leaves KWin's restore target at
    the tile's area: the next restore lands there once.
- Full screen: KWin ignores `setMaximize` on a window that is full screen (`isResizable()` is
  false), so no swap can resize one.

## Intent
A window in a tile (a quick tile, or a custom Meta+T tile) that the user maximizes goes back into
that tile when it is restored, as on Windows 11. The user maximizes to see something bigger for a
while, then wants the tiled layout back without tiling the window again. Once back in the tile,
dragging it out gives back its floating size and place, as for any tiled window.

Today KWin drops the tile when it maximizes a window, and restoring the window puts it at its
floating size and place (KDE bug 494229, still open). The feature belongs here, not in KDE Snap
Overlay: it restores geometry, and the overlay's users don't need it to snap windows (decided with
the user, 2026-12-08; the overlay's roadmap drops its own "un-maximize back to the zone").

## Goals
- Maximized from a tile, then restored by any means (title-bar double-click, the maximize button,
  a shortcut, the app's own button): the window is back in the tile, with **no frame at its
  floating size** on the way.
- Afterwards, dragging it out of the tile gives its floating size, as KWin does today.
- Dragged down off the top while maximized (KWin's restore by dragging): it comes out at its
  **floating size**, like any maximized window and as on Windows (the user's choice).
- An app closed while maximized over a tile reopens maximized, and restoring it puts it in the
  tile, with the same goals as above.
- A setting, on by default: *Restoring a maximized window puts it back into its tile*, next to
  *Restore tiled windows into their tile*.

## Non-goals
- Full screen (F11). Whether KWin keeps a tile through full screen is not looked into here.
- Maximizing by dragging a tiled window to the top edge: the drag takes it out of the tile first,
  so there is no tile to return to, and KWin's behaviour stays.
- Snap groups and Snap Assist: KDE Snap Overlay's business (see *KDE Snap Overlay* below).

## Anti-goals
- A visible jump: any frame at the floating size (or at another size) between maximized and
  tiled is a failure, even if the window ends up in the right place.
- Calling into KWin while KWin is in the middle of maximizing or restoring (from inside
  `maximizedAboutToChange`). That risks KWin's state and its stability. Every call the script
  makes runs from a later event.
- Hardening that breaks the common case: when anything is unclear (the tile is gone, the window
  changed screen or desktop), KWin's own behaviour wins, without the script fighting it.

## KWin facts (6.8 source: `xdgshellwindow.cpp`, `window.cpp`)
- `XdgToplevelWindow::maximize`:
  - emits `maximizedAboutToChange(mode)` while the window still has its tile;
  - then calls `exitQuickTileMode()` for any mode but restore, which forgets the tile;
  - a tiled window's restore geometry (`geometryRestore`) is its floating geometry, and maximize
    doesn't change it;
  - restoring moves the window to that geometry.
  The decoration's double-click and button reach `maximize` later than a shortcut does (queued),
  so the app is already sent the floating size before any script can react.
- `Window::setMaximize(vertically, horizontally, restore)` is scriptable. Its `restore` sets
  `geometryRestore`, but `maximize` returns early when the mode doesn't change.
- `Window::requestTile` (behind `Tile.manage`):
  - un-maximizes first;
  - sets `geometryRestore` from the current requested geometry when the window enters a tile
    from no tile;
  - then moves the window to the tile.
- `XdgSurfaceWindow::scheduleConfigure` starts a zero-length timer: changes made in one call stack
  reach the app as **one** configure, with the final state.

## Measured in the nested KWin (2026-12-08, throwaway test)
A test app logged every configure KWin sent it. Window tiled left (960×1080), floating 1000×650:

| | Re-tile after KWin restores | Approach A (below) |
|---|---|---|
| restore by double-click or shortcut | 1000×614 (floating), then 960×1044 (tile): **flash** | 960×1044 untiled, then 960×1044 tiled: **no flash** |
| the swap at maximize time | — | the same maximized configure again: invisible |
| drag out of the tile afterwards | floating 1000×650 | floating 1000×650 |
| drag down off the top, swap back at drag start | floating | floating, app never sees the tile size |

The sizes the app gets are client sizes (frame minus the 36 px title bar). Animations were off
in the test bed.

The same results were measured again with step 2's timing, in a declarative script like this one
(`Qt.callLater` from `maximizedAboutToChange(0)`):
- no flash on a double-click or a shortcut restore;
- the re-tile ran before the app confirmed the restore;
- a drag down gave the floating size.

In a declarative script, `Tile` has no `windowGeometry`: the tile's area is `absoluteGeometry`. The
builder checks in KWin's source whether that includes the tile padding (it doesn't: see
*Feasibility checks*, 4).

## Feasibility checks (2026-12-08)
The design's unverified points, checked in the nested KWin (6.8.2 in the container) with a
throwaway declarative script: the swap at maximize time and the `Qt.callLater` re-tile, as in steps
1 and 2. The test app logs every size it takes (`testwindow log-resizes`, read with
`Sandbox.resizes`). Sizes below are client sizes: frame minus the 36 px title bar. Window tiled
left (960×1080, client 960×1044), floating 1000×650 (client 1000×614). The lists are the sizes the
app took from the restore (or the drag) on.

**1. Wayland, animations off: passes.**

| | KWin alone | With the swap |
|---|---|---|
| title-bar double-click | 1000×614 | 960×1044 |
| shortcut | 1000×614 | 960×1044 |
| gentle drag down | 1000×614 | 1000×614 |

Dragging the re-tiled window out of its tile afterwards gives 1000×614 (the floating size). The same
lists with KWin alone show that the log catches the flash.

**2. Animations on: passes.** The sandbox's KWin ran OpenGL ES compositing with the maximize effect
loaded and the default animation speed. All three paths give the same lists as without animations,
and the log has one `maximizedChanged` (the app's confirmation) per user action. What the effect
draws can only be judged by eye, in the live check (5).

**3. XWayland (the app through `QT_QPA_PLATFORM=xcb`): fails.**
- Shortcut restore: 960×1044. Passes (4 runs).
- Double-click restore: 1000×614, then 960×1044, in 4 runs out of 4. **The floating size reaches
  the app.**
- Gentle drag down: 960×1044, 1920×1044, then 1000×614. It ends at the floating size, but **the app
  gets the tile size and the maximized size again** from the swap-back.
- Fast drag and Meta+drag (3b): 1000×614 only.
- Dragging out of the tile afterwards: 1000×614.

Cause, in `x11window.cpp`:
- `X11Window::moveResizeInternal` sends the X configure at once for every geometry change, unless
  geometry updates are blocked. Only `maximize()` blocks them, around its own work.
- So each write the script makes in one call stack (`frameGeometry`, each `setMaximize`, `manage`)
  reaches an X11 app as its own configure. There is no zero-length timer that merges them, as
  `scheduleConfigure` does for Wayland windows.
- Whether the app takes the intermediate size depends on timing: when two configures reach it
  together, the app took only the last. Hence the shortcut path passing and the double-click path
  not.
- The swap at maximize time (restore, then maximize) didn't show in any X11 run, for the same
  reason. It is two configures as well.

Also on X11:
- `maximize()` confirms at once: `maximizedChanged` comes before the scheduled re-tile.
- The restore to the swapped target is a frame change at once, before the re-tile. The floating
  geometry must not be taken from frame changes while a maximize from a tile is under way: the
  throwaway script did that at first, and dragging out of the tile then kept the tile size.

**Approach A's "one configure" holds for Wayland windows only.**

**Decided (user, 2026-12-08): X11 windows go back to the tile, with a flash.**
- **No swap.** An X11 window gets no swap while maximized, and no swap-back on a drag; a drag
  down is KWin's, at the floating size.
- **On restore, the same re-tile as a Wayland window:** `Qt.callLater` from
  `maximizedAboutToChange(0)`, with the floating geometry written first.
- **The cost:** one frame at the floating size on a double-click or button restore. The shortcut
  restore was clean in the test bed.
- **Telling them apart:** the script tells X11 windows from Wayland windows by a scriptable KWin
  property, found in KWin's source. A window it can't classify is taken for Wayland.

**3b. Fast drag down and Meta+drag: passes, with a 0 ms timer.**
- A fast drag (press, then one pointer jump of 300×400 px) and a Meta+drag (the jump right after
  the press) both lose the race: KWin un-maximizes to the swapped target in the same event that
  starts the move. `maximizedAboutToChange(0)` arrives with `move` set, before the script's
  deferred call.
- The script tracks the requested mode from `maximizedAboutToChange`. Its deferred call sees the
  window no longer requested maximized, skips the swap-back, and sets the floating size.
- Both end at 1000×650, at the same place as with KWin alone. The KWin log has a single
  `maximizedAboutToChange(0)`: no re-maximize during the drag.
- KWin doesn't undo a resize during the move, so the drop (`interactiveMoveResizeFinished`) isn't
  needed. On Wayland, each commit during an interactive move places the frame from the pointer and
  `interactiveMoveOffset`, a fraction of the size (`XdgToplevelWindow::handleRoleCommit`,
  `nextInteractiveMoveGeometry`). The script only needs to set the size: KWin keeps the grab point.
- **The deferred call must be a zero-length `Timer`, not `Qt.callLater`.** With `Qt.callLater`
  the app first got the tile size (960×1044, then 1000×614), because KWin's configure timer, started
  as it un-maximizes, ran before the posted call. A 0 ms `Timer` started at
  `interactiveMoveResizeStarted` is due before KWin's configure timer and runs first: 1000×614 only,
  in 3 runs out of 3 for each path. The gentle drag gives the same with either.

**4. Older KWin (6.4.0, 6.5.0, 6.6.0, 6.7.0 against 6.8; source from invent.kde.org): the same
logic, with the differences below.**

| | 6.4–6.6 | 6.7 | 6.8 |
|---|---|---|---|
| `maximize()` (Wayland and X11): early return on the same mode, `exitQuickTileMode` for any mode but restore, restore geometry kept while tiled | same | same | — |
| Wayland un-maximize | takes the restore geometry's position and size | keeps its center, at least the minimum size | as 6.7 |
| `requestTile()`: un-maximize first, `setGeometryRestore(quickTileGeometryRestore())` from no tile, then the tile's window geometry | same | same | — |
| `scheduleConfigure`: single-shot `QTimer`, interval 0 | same | same | — |
| `Tile::manage`, `absoluteGeometryChanged`, `windowGeometryChanged` | same | same | — |
| `Tile::absoluteGeometry` relative to | the output's full geometry | its maximize area (no panels) | as 6.7 |

- The un-maximize difference gives the same result for a target at least the window's minimum size,
  which a tile area is.
- X11's `maximize()` differs only in `constrainFrameSize` arguments and shaded windows (6.4).
- A drag moves a maximized window the same way in all of them (`processDecorationMove`,
  `updateInteractiveMoveResize`). 6.4–6.6 place a moving Wayland window at commit from the pointer
  and `interactiveMoveOffset` as well, without 6.7's confinement step.

**The tile's window area** (`Tile::windowGeometry`, which `manage` moves the window to, isn't
scriptable in any version):
- 6.4–6.6: `absoluteGeometry` ∩ the maximize area of the tile's desktop, minus the padding;
- 6.7–6.8: `absoluteGeometry` ∩ the output's geometry, minus the padding.
- The padding is the full `padding` against the screen's edges and half of it between tiles. Quick
  tiles have padding 0; custom tiles have the layout's padding (4 by default).
- `absoluteGeometry` doesn't include the padding. Since 6.7's `absoluteGeometry` lies inside the
  maximize area, one formula fits every version: `absoluteGeometry` ∩
  `clientArea(MaximizeArea, …)`, minus the padding.
- Measured on a quick tile only (padding 0, no panel), where it equals `absoluteGeometry`.

**5. Live check on the user's desktop: not done yet** (deferred to a later task).

Source read: KWin 6.8.4 from the distribution's source package. `window.cpp` and
`xdgshellwindow.cpp` are identical to the copy the measurement above used.

## Approaches
- **A. Swap KWin's restore target (picked).** While the window is maximized, KWin's restore
  geometry is made the tile's area. A restore then lands exactly on the tile, and the script
  re-tiles the window there, giving KWin back the real floating geometry in the same step. A drag
  off the top swaps the target back to floating as the drag starts.
  - No flash on any path; proven in the test bed.
  - Costs: extra restore-and-maximize calls the app never sees, and edge cases to keep consistent.
- **B. Re-tile after KWin restores** (the overlay's former plan). Least code, but a one-frame flash
  on button and double-click restores, measured above. Rejected: the flash is the anti-goal.
- **C. Change KWin.** The clean fix, for KDE to make (a comment proposing it goes to bug 494229).
  It ships in some future Plasma and does nothing for 6.4–6.8, so A is needed regardless. When
  KWin does it natively, the script should step aside (see *Left to the builder*).

## Design (approach A)
**Runtime state per tracked entry:**
- `maxTile`: the KWin `Tile` the window was in when it was maximized.
- its description (`describeTile`), for saving.
- the floating geometry (`entry.free`, already kept, never tile- or screen-sized).
- whether the swap is in place.

**1. Maximize.**
- On `maximizedAboutToChange(mode)` with `mode` not restore: note `maxTile = w.tile` if the window
  has a tile and isn't in an interactive move. Nothing else happens here.
- A window already maximized that only changes mode (vertical to full) has no tile by then: keep
  what was noted.
- Once the maximize is confirmed (`maximizedChanged`, mode not restore), from a fresh event (a
  zero timer): `w.setMaximize(false, false)`, then `w.setMaximize(v, h, tileArea)`, in one call
  stack.
  - `v` and `h` are the current mode.
  - `tileArea` is the tile's window geometry.
  - The app gets one configure, the maximized state it already has.

**2. Restore.**
- On `maximizedAboutToChange(0)`, not during an interactive move, with `maxTile` set: schedule the
  re-tile with `Qt.callLater`. KWin is mid-restore inside the handler, so the re-tile can't run
  there.
- **Timing:** the re-tile must not wait for `maximizedChanged` (the app's confirmation) either.
  KDE Snap Overlay forgets the window's zone at that confirmation, and would take a later re-tile
  for a new snap. The same timing does no harm without the overlay.
- In the scheduled call, in one call stack:
  - `w.frameGeometry = entry.free`, the floating geometry, so that KWin records it as the restore
    geometry;
  - then `maxTile.manage(w)`.
- The window is already at `tileArea`, so the app gets the tile size only. Measured with this
  timing: the re-tile ran before the confirmation, and there was no flash on either path.
- Clear the state.

**3. Drag down off the top.**
- On `interactiveMoveResizeStarted` while maximized with the swap in place: from a fresh event,
  `w.setMaximize(false, false); w.setMaximize(v, h, entry.free)`. KWin's own drag un-maximize
  then uses the floating size.
- Clear `maxTile`.
- If the drag ends with the window still maximized, the swap is put back
  (`interactiveMoveResizeFinished`).
- **The race.** KWin can un-maximize the window before that scheduled call runs. On a title-bar
  drag, `processDecorationMove` starts the move and calls `updateInteractiveMoveResize` in the
  same call, and Meta+drag starts on the press. Border snapping (`adjustWindowPosition`) keeps a
  maximized window in place for a small first step, which is why a gentle drag gives the script
  time; a fast drag doesn't.
  - Then KWin un-maximizes to the swapped target, the tile area. `maximizedAboutToChange(0)`
    arrives with `w.move` set.
  - The script tracks the requested mode from `maximizedAboutToChange`, because `maximizeMode` is
    only what the app confirmed.
  - The scheduled swap-back sees the window no longer requested maximized, and doesn't touch the
    maximize state.
  - Instead, the script resizes the dragged window to its floating size, keeping the grab point:
    KWin positions a moved window from `interactiveMoveOffset`, a fraction of its size. This is
    to be proven in the test bed (plan, Task 1) with a single large pointer jump and with
    Meta+drag. If KWin fights a resize during the move, it's done at the drop instead.

**4. Fall back to KWin's behaviour** (restore at the floating geometry; when the window already
went to `tileArea`, move it to `entry.free`) when:
- the tile is gone (custom layout edited, its monitor unplugged);
- the window is now on another monitor or desktop than the tile's;
- KWin refuses `manage`;
- the floating geometry is unknown (then no swap at all).

A fallback after the window went to `tileArea` is a visible move, accepted for these rare cases.
As built, the window leaving the tile's monitor or desktop, or the tile leaving its layout, while
maximized makes KWin's restore target floating at once, so that its restore is KWin's own; the
move remains only for a restore that comes first.

**5. Script unload or shutdown:** put back the floating restore target (as in step 3) for every
swapped window, so that KWin's own restore keeps working without the script.

**6. Across a relaunch.**
- **Saving:** a window closed maximized with `maxTile` set saves as a maximized window does today
  (its normal geometry is the floating one), plus a new field, the tile behind the maximize.
  - The new field is optional, so data from older versions decodes as before.
  - Older versions ignore an unknown field, and simply restore the window maximized, as today.
- **Reopening** (agreed with KDE Snap Overlay's maintainer): two steps, back to back in one call
  stack.
  1. Put the window into the saved tile as the script does today (`planTile`, `startTile`): write
     the floating geometry, then use the custom tile's `manage` or the quick-tile action, and
     restore the split.
  2. Then `w.setMaximize(v, h)`.
  - KWin then records the floating geometry as the window enters the tile. Maximizing it goes
    through step 1 like a user's maximize: `maximizedAboutToChange` sees the tile, and the swap
    follows once the maximize is confirmed.
  - This needs no tile area computed by the script. It works for quick tiles without another
    quick-tiled window, because the quick-tile action finds the tile itself.
  - The overlay first takes the tile step for a snap; its Snap Assist waits a moment and gives up
    once the window has left the tile, which the immediate maximize does.
  - A quick tile waits for the window to become active (`quickTileWhenActive`), so the maximize
    runs then, right after the tile action.
  - If the tile can't be found, the window reopens maximized as today (`applyMaximized`).

**7. Tiled elsewhere while maximized** (Meta+Left, another script's `Tile.manage`):
- KWin's `requestTile` un-maximizes the window to its restore geometry, which is the swapped tile
  area. It then records that area as the floating geometry, because the window enters a tile from
  none.
- Today KWin keeps the floating size here, so approach A must not lose it.
- `requestTile` un-maximizes from inside, so `maximizedAboutToChange(0)` fires here too. When the
  scheduled re-tile (step 2) finds the window already in a tile:
  - the script doesn't pull it back into `maxTile`: the user chose the new tile;
  - it repairs KWin's restore geometry in one call stack: `unmanage`, write `entry.free`, then
    `manage` the window back into the tile it is in.
- The builder confirms in KWin's source and in a real-KWin scenario that this reaches the app as
  one configure. If it can't be made invisible, the repair still runs: keeping the floating size
  matters more than one frame here (my call).

**8. A resized quick tile comes back at the size it had.**
- The tile's `rel` (the split) is recorded at the maximize.
- After `manage`, `restoreQuickSplit` puts the split back, in the same call stack if that still
  gives one configure.
- KWin resets the shared quick-tile split to 50% once no quick tile holds a window. Maximizing the
  only quick-tiled window does that, so the reset is not followed: no re-swap to the reset area.
- A split dragged by the user while the window is maximized (another window still in a quick
  tile) is followed: the window comes back at the tile's current size. The user's latest layout
  wins (my call).

**Setting:** `restoreMaximizedTile`, Bool, default true, with the label and tooltip in
`config.ui`. When off, none of the above runs (my calls):
- **Relaunch:** step 6 also needs *Restore tiled windows into their tile*, which governs putting
  windows into tiles at a relaunch. With that one off, the window reopens maximized and restores
  floating.
- **Exclusion list:** excluded apps don't get the behaviour; the list means "never remember".
  Untracked windows (dialogs) don't either.

**Logs:** one log line each when a window goes back into its tile after a maximize and when it
falls back; debug lines for the swap.

## KDE Snap Overlay
The overlay counted any tile change that isn't a drag as a keyboard snap
(`Logic.isKeyboardSnap`), and opened Snap Assist. A re-tile by this script would have opened Snap
Assist after every restore.

**The overlay's change** (its branch `fix/restore-not-a-snap`):
- It remembers a snapped window's zone through a maximize.
- Going back into that zone as the window is restored is no snap.
- It forgets the zone once the app confirms the restore. Hence the timing in step 2.

**Release:** the overlay's change ships first, or on the same day as this, so users of both never
get the stray Snap Assist.

**Nothing here depends on the overlay:** without it, every step works the same. The timing it
asks for (re-tile before the confirmation) is also the one with the fewest configures.

**Open, for the joint test with both scripts installed:** a normal reopen into a quick tile (not
maximized) uses KWin's quick-tile action once the window is active. That is what the overlay
takes for Meta+Left, so it may open Snap Assist when a zone is empty. This predates this feature.
The overlay's maintainer checks it before adding any rule.

## Tests
- **Unit (`tests/lifecycle.mjs`).** The fake KWin gains:
  - `maximizedAboutToChange`;
  - `setMaximize` with a restore geometry, kept as the window's restore geometry;
  - `Tile.manage` that un-maximizes;
  - interactive move signals.

  Cases:
  - restore by each path;
  - drag down;
  - a drag that ends maximized;
  - each fallback;
  - setting off;
  - save and reopen;
  - older data;
  - a window maximized without a tile (unchanged behaviour).
- **Real KWin (`tests/kwin/scenarios.py`).** The test app's resizes are logged (as in the
  measurement above, by the test window's `log-resizes`, read with `Sandbox.resizes`).
  Scenarios assert the configure sizes, not only the final geometry:
  - a double-click restore;
  - a shortcut restore;
  - a drag down;
  - drag out afterwards;
  - a custom tile;
  - relaunch.
- **Mutation checks:** remove the swap, the swap-back on drag, the floating write before `manage`,
  and the setting check; a test must fail for each.

## Left to the builder
- How a confirmed maximize is told from the script's own swap calls (a busy flag around them, as
  in the measurement script, and the repeated `maximizedChanged` they may cause).
- Where the state lives on the entry, and how it interacts with `noteGeometry`.
  - `noteGeometry` clears `entry.tile` when a frame comes without a tile.
  - `entry.free` must not take the tile area the window passes through while restoring.
- **Keeping the swapped target current:**
  - when the tile's geometry changes while the window is maximized (the split was dragged),
    re-swap to the new area;
  - when the floating geometry changes, update the restore target. One-way maximize (mode 1 or 2)
    already updates `entry.free` along the free axis.
- One-way maximize (vertical or horizontal only): KWin drops the tile for these too; the same
  steps apply with the current mode.
- When KWin natively keeps the tile through a maximize (bug 494229 fixed), detect it and step
  aside. One sign: the window still has its tile after the maximize, or is back in it after a
  restore without the script.
