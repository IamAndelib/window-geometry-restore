# Contributing

Thanks for helping. This guide covers how the script is built, the facts about KWin it relies
on, and how to test a change before it reaches anyone's desktop.

## Principles
- **Work with KWin, not against it.** KWin already places, tiles and moves windows, and has
  window rules. The script fills one gap, remembering an app's layout across launches, and
  defers to KWin everywhere else:
  - a window a KWin rule places, sizes or maximizes is left to KWin;
  - focus, stacking and desktops are never changed;
  - tiles and the maximized state are restored through KWin's own calls (`Tile.manage`, the
    quick-tile actions, `setMaximize` with a restore geometry), so KWin keeps the geometry to
    return to;
  - KWin's own moves are not taken for the user's layout (a monitor unplugged, a maximized
    window being dragged out).
- **Rely only on what KWin exposes to scripts.** When a behaviour depends on KWin's internals
  (event order on close, the order of the quick tiles), it is checked in KWin's source, noted
  below, and covered by a real-KWin scenario, so a KWin update that changes it fails a test.
- **Never lose a layout.**
  - Saves are written at once.
  - Unreadable data, or data from a newer version, is kept aside, not overwritten.
  - Data stays readable by older versions (schema v2, additive fields only).
- **Plasma 6.4+ on Wayland.** X11 sessions are not tested (Plasma 6.8 drops them).

## Layout
| Path | What |
|---|---|
| `src/contents/ui/main.qml` | Runtime: KWin signals, tracking, restore sessions, placement, tiles, persistence |
| `src/contents/ui/engine.js` | Pure logic, no KWin: the saved-data format, matching, exclusion list, window rules |
| `src/contents/config/main.xml`, `src/contents/ui/config.ui` | Settings. The default exclusion list is also in `main.qml`; a test checks the two copies match |
| `types/` | Types for the type check: KWin's scripting API, the script's data, what `main.qml` sees |
| `tests/engine.mjs` | Unit tests for `engine.js` |
| `tests/lifecycle.mjs` | The real functions of `main.qml` against a fake KWin |
| `tests/kwin/` | Scenarios against a real, headless KWin |
| `docs/plans/` | Design notes and decisions, one per feature |
| `bin/` | `load.sh` and `unload.sh`, for running the working tree in a live session |

## How the runtime works
- **Groups.** Windows are tracked per *group*: an app on one virtual desktop key (the desktop's
  UUID, or `*` for windows on all or several desktops) and one activity key (its UUID, or `*` for
  windows on all or several, and with a single activity; `placeKeyOf`). Groups are per desktop and
  activity at runtime whatever the settings, so a window on another desktop or activity than the
  app's open windows starts a group of its own.
  - Where a group's layout is kept is its `layoutKey` (`layoutKeyOf`): its desktop key with
    *Remember windows separately on each virtual desktop* on, else `Engine.SHARED_KEY`, one layout
    per app that every desktop shares (not `*`, which stays the all-desktops windows' own layout
    for switching back). Switched to shared, each app's latest layout (`App.saves`) becomes its
    shared one at load (`Engine.shareLatest`).
    With *Remember windows separately on each activity* on (the default), a group on one of
    several activities adds its activity (`Engine.activityLayoutKey`: `shared@<23 characters of
    its id>`, since 1.5.0 and older drop keys over 64). The plain key is then the layout of
    windows on all activities, and `shareLatest` leaves it alone.
  - Groups sharing a layout close one after another at a logout: `finalizeMonitor` keeps, with a
    monitor's new part, the saves other desktops and activities closed there in the same burst
    (`burstBefore`, `Save.closedOn`).
  - A group with no layout under its key borrows one, read only (`Engine.layoutToBorrow`,
    `startSession`): with layouts per desktop, the one its desktop used last on any activity,
    or else the app's latest; its first close gives the key its own.
  - The app is its *app key* (`Engine.appKeyFor`): the window's desktop file name, or its
    class when the two differ only in case. It is read when the window is tracked and again
    whenever KWin changes its desktop file name: a fresh window is then restored as the new app,
    an older one only changes group.
    Saved data is keyed by it too. A key with nothing saved yet restores once from its class's
    layout (data from 1.4.0, which keyed by class); by caption only when the key is inside the
    class (a browser's web app, which shared that layout).
  - The exclusion list matches the key or the class; window rules match the class, as in KWin.
  - Each group has its open windows, a buffer of recent closes, at most one restore session,
    and a `settled` flag. `settled` means the app is running there, and its later windows are
    restored only on a monitor it has no window on yet.
- **Closing.**
  - A closing window is snapshotted into its group's buffer.
  - When the app has no window left on that monitor, the closes there that came together
    (each within 1.5 s of the next) become that monitor's part of the group's layout.
  - The saves those windows were placed from are dropped, on any monitor: a window moved
    to another monitor leaves no save behind where it was. Not a save the window was only
    matched to, or placed near while its monitor was missing, and not on a monitor the app
    still has windows on.
  - The layout is written to disk at once.
- **Opening.**
  - A window that starts a group (a fresh start) begins a restore session with the group's
    whole layout. In a running app, a window on a monitor the app has no window on gets that
    monitor's part only.
  - A window that opens the way a renamed one did (same app, same title at open: a web app
    under its browser's placeholder title) is taken for the app it became, before KWin names
    it. The script learns this from renames within 3 s of opening, of windows the user hasn't
    touched, and never from a title the old app's own windows have. KWin's name confirms the
    guess; without it within 10 s the window becomes its old app's again, where it is. An
    opening two apps share is not guessed.
  - Windows are matched to saves by caption and size (`Engine.bestMatch`): the same title and
    size first, then the same title (apps reopen windows at the size of the last one closed),
    then the same size, then a title alike, then the only save left. Titles are compared with
    digits dropped (apps number new windows). A match applies at once when waiting can't change it
    (`Engine.isDecided`): the same title and size, the only save left, or the same title when no
    other save fits the window and no other waiting window fits the save, so a save the app
    doesn't reopen doesn't hold it up. Not by size alone, nor by the title a window opens with:
    apps open a window at the size of the one closed last, and Firefox opens as "Mozilla Firefox",
    which a save can be titled too. A maximized window's size isn't the normal size its save has:
    it doesn't rule out another maximized save (or any, if KWin's placement maximized it). With a
    maximized save by its title it is placed there meanwhile (`Engine.isLikely`, `placeLikely`),
    and moves on if its title becomes another save's (a sign-in page leading to the inbox), until
    the restore is settled or the user takes the window (`settleLikely`). The rest wait up to
    10 s for the set to arrive. Equal matches (alike windows) are ranked by when their saves
    closed: one closed clearly later, on its own, wins (a single window reopens where it was
    closed last); saves closed together (a logout, an app quitting) go in close order, so
    alike windows reopening in the order they opened keep their places (`Engine.closeRanks`,
    bursts chained as `finalizeMonitor` chains closes). Close times count real time, after every
    saved one (`followSavedCloses`, `nextCloseTime`): a clock that ran ahead, or was set back,
    doesn't chain later closes into one burst.
  - A window at its minimum width (sized to its content) and under half the width and height of
    every save it could take is a dialog shown without a parent (a startup password prompt,
    `Engine.isDialog`; the client width, as KWin's `minSize` is the client's): it isn't restored,
    isn't saved, and doesn't count as the app being open (on its monitor, or at all for a fresh
    start), until it grows out of it (noteGeometry) (issue #3).
  - Saves record whether KWin drew a title bar on the window (`framed`, seen while it wasn't
    maximized, `framedOf`). A save framed unlike the window is never its own (`bestMatch`), and a
    window framed unlike every save it could take is set aside like a dialog
    (`Engine.isFramedUnlike`): a splash or welcome screen without a title bar (QGIS's, Kdenlive's)
    shown before or beside the framed main window. The main window is then the app's first and
    restored. Judged against every save of the restore, taken or not. Set aside until it closes
    as the app's only window: then it is the app's, its title bar changed, and saved
    (`releaseWindow`). A title bar KWin turned off itself (`noBorder`) is unknown, and so is one
    seen while the window fills the work area (KWin changes the frame before it confirms
    fullscreen or maximized).
    A save that doesn't record it (older versions, or only seen maximized) isn't given as the
    only save left to a smaller window without a title bar (`Engine.smallerUnframed`); that one
    is still counted and saved, so an app drawing its own title bar misses one restore at most.
  - A window that can't be resized takes the one save left only if its size is near the save's
    (`Engine.nearSize`), otherwise only a save matching its title or size: a splash screen opens
    before the app's window and would take its place (`matchFor`).
  - **Hand-offs** (`handOff`). A splash screen or startup prompt shown alone before the app's
    window is saved when it closes, as any window. That save is undone (`Engine.undoLayout`,
    unless the layout was saved again since) when a window of the same app (app key or window
    class) opens after the close, within `HANDOFF_MS`, on that desktop, while no other window of
    the app is open, and:
    - the closed window was the only one closed there (its monitor's buffer) and untouched: where,
      and in the maximize mode and tile, it was placed, or where it opened
      (`Engine.keepsPlacement`), never dragged (`userPlaced`) or sent to another desktop, so
      undoing its save loses nothing the user did;
    - it came from the same process (`pid`), or couldn't be resized.

    Saves are still written at once. See docs/plans/splash-handoff.md.
  - A tiled save first goes to its pre-tile geometry and is then tiled, so KWin keeps that
    geometry for a drag out of the tile. A quick tile that waits for the window to become
    active waits at the tile's rect instead; the pre-tile geometry is written just before the
    quick-tile action, which keeps the requested geometry (`moveResizeGeometry`, updated at
    once by a script write) as the one to return to. So the window is never shown at its
    pre-tile geometry first. A quick tile on another monitor than the window's is preceded by a
    move there at the window's own size (`moveOntoOutput`), so the window is on that monitor at
    once and is tiled in the same call when it is active.
  - A save maximized from a tile (`mt`) is put into that tile the same way (the window waits at
    its floating geometry for a quick tile), then maximized from a `Qt.callLater` scheduled
    right after the tile step (`maximizeAfterTile`), so that the maximize notes the tile as a
    user's does. Not in the same call: KDE Snap Overlay connects to a new window in
    `windowAdded` too, maybe after this script, and has to see the window in its tile. A quick
    tile given up (no focus within `MAXIMIZE_TILE_WAIT_MS`, which the timer watches; the window
    sent to another desktop or app, or taken by KWin or the app) gets today's maximize instead
    (`applyMaximized`, `dropPendingTile`); a window the user moves meanwhile stays where they
    drop it, as a drag out of the maximize would leave it. Its geometry retries are dropped as
    it is maximized: the floating geometry they write would land on the maximized window.
  - **An app that resizes itself just after the restore** (Firefox reopened after a crash, 0.1 to
    0.3 s later) is put back: the window's place is watched for `IN_PLACE_MS` after it is first
    seen there (`sweepRetries`). Only a resize as KWin does it for an app counts
    (`resizedByApp`): KWin's shortcuts and other scripts report no move by the user either.
- **Back to the tile after a maximize** (`main.qml`, *back to the tile after a maximize*; design in
  docs/plans/maximize-from-tile.md). Per tracked entry, `maxTile`: the tile the window was in at
  `maximizedAboutToChange` (not in a move), its area, split and monitor. Nothing calls into KWin
  from that handler (KWin is mid-maximize); only state is noted.
  - **The swap.** Once the maximize is confirmed, from a scheduled call, `setMaximize(false,
    false)` then `setMaximize(v, h, tileArea)` in one call stack: KWin's restore geometry is the
    tile's area, so a restore lands on the tile and the app gets one configure
    (`entry.swapping` marks the script's own calls). The tile's area is followed while the window
    is maximized (`absoluteGeometryChanged`), except the quick-tile split reset a maximize causes.
  - **The re-tile.** On `maximizedAboutToChange(0)`, not in a drag: `Qt.callLater`
    (`retileAfterRestore`), before the app confirms the restore, which is what KDE Snap Overlay
    needs. In one call stack: write the floating geometry (`entry.free`), then `Tile.manage`, so
    KWin keeps it for a drag out. A window already in another tile (Meta+Left while maximized)
    isn't pulled back: KWin's restore geometry is repaired (`repairTileRestore`). The floating
    geometry written is carried to the window's monitor (`onCurrentMonitor`), as KWin carries
    its restore geometry.
  - **No tile to go back to.** The window sent to another monitor or desktop while maximized, or
    its custom tile removed (the parent's `childTilesChanged`): from a scheduled call, KWin's
    restore target is made the floating geometry at once and `maxTile` is dropped
    (`onMaxTileLeft`, `swapToFloating`), so the restore is KWin's own, one configure. One
    restored before that call: KWin's restore, then a move (`fallBackFromTile`).
  - **A drag down.** `interactiveMoveResizeStarted` with the swap in place starts a swap back
    (`startSwapBack`) from a zero-length `Timer` made for each drag, not `Qt.callLater`: it runs
    before KWin's configure timer, so a fast drag or Meta+drag shows the app only the floating
    size. A drag KWin un-maximized first gets the floating size written (`runSwapBacks`). A drag
    that ends maximized (Escape) puts the swap back. One dropped on the top edge
    (`pointerOnTopEdge`) is a new maximize, with no tile: KWin gave it the restore target of the
    drag's start, so the floating geometry of then is swapped in once the maximize is confirmed.
  - **X11 windows** (`isX11Window`, from `String(w)`) get no swap: each write is its own
    configure. They only get the re-tile.
  - **Unload.** The floating restore target is put back for every swapped window
    (`releaseMaxTiles`). Nothing on that path reads `KWin` or the tile's or work area's geometry
    (see *Unloading a declarative script* below): whether the tile can still be gone back to
    (`maxTileUsable`) is decided from what the script holds.
  - **Saving.** A window closed maximized with `maxTile` saves the tile as `mt` (optional); see
    the relaunch step above. The setting `restoreMaximizedTile` gates all of it; excluded and
    untracked windows don't get it.
- **While a window is open:**
  - its last tile and last floating geometry are recorded from KWin's signals;
  - its geometry on its own monitor (`home`) is kept while that monitor is unplugged.

### KWin facts the script relies on (checked in KWin 6.7.5's source unless noted; 6.8.4 is the source `dnf download --source kwin` gives while the container runs 6.8.2)
- **Close order.** Tiles connect to `Workspace::windowRemoved` before any script does. On
  close, KWin unmanages the window and may reset the quick-tile split (`QuickRootTile::tryReset`)
  before the script hears of the close, so tiles are recorded while windows are open.
  `requestTile()` ignores deleted windows, so `w.tile` still reads the tile at close.
- **Quick tiles.**
  - They are plain `Tile`s, without `layoutDirection`, under a quick root, created in the
    order L, R, T, B, TL, TR, BL, BR. They share one horizontal and one vertical split.
  - `relativeGeometry` is writable from scripts, and resizes every window in the tile.
  - Quick-tile actions (`slotWindowQuickTile*`) work on the active window.
- **A new window** (6.8.4, `Workspace::addWaylandWindow`) is activated, when KWin activates it
  on map, before `windowAdded` is emitted: a window restored in that call is already active.
- **A move is applied at once on Wayland, a new size isn't** (6.8.4,
  `XdgSurfaceWindow::moveResizeInternal`, `WaylandWindow::updateGeometry`): a geometry write at
  the client size the window has updates its frame and its `output` at once (`frameGeometryChanged`,
  then `outputChanged`); one with another size only once the app acknowledges the configure,
  `output` with it.
- **An app's own resize** (6.8.4 and 6.4 to 6.7, `XdgToplevelWindow::handleRoleCommit`): up to 6.7
  the window keeps its top left corner, from 6.8 its center (`preferredSpontaneousGravity`), or
  the corner when the app answers a configure with another size. `confineInteractiveMove` then
  keeps the title bar inside the work area.
- **A full-screen window can't be maximized or restored by a script** (6.8,
  `XdgToplevelWindow::maximize`): `isResizable()` is false while full screen is requested, and
  `maximize` returns at once.
- **`Tile.manage()`** adds the window and requests the tile (`requestTile`, see *Maximizing and
  restoring a tiled window*), and returns false when it can't.
- **Monitor unplugged.** KWin first moves the window (its frame changes, on a screen list that
  no longer has the old monitor), then emits `outputChanged`, then `screensChanged`. On replug
  it moves windows back itself.
- **Around a maximize from a tile** (6.8.0 source: `tiles/tile.cpp`, `tiles/quicktile.cpp`,
  `window.cpp`, `x11window.cpp`, `workspace.cpp`):
  - Once the maximize has untiled the window, a quick root with no window left in its tiles puts
    its splits back to half (`tryReset`, on `windowRemoved`), still inside the maximize.
    `Tile::setRelativeGeometry` emits `absoluteGeometryChanged` (6.4 to 6.8) for the reset as for
    a split the user drags.
  - A custom tile removed from its layout (`CustomTile::remove`, 6.8.4) leaves its parent
    (`Tile::removeChild` emits the parent's `childTilesChanged`) and is deleted later
    (`deleteLater`); its own signals stay quiet. QML doesn't give scripts a `Tile`'s `destroyed`
    (measured in 6.8.2: `undefined`).
  - Escape during a drag or resize (`finishInteractiveMoveResize(cancel)`) maximizes the window
    again with the restore geometry it had as the drag started. A drop on the top edge maximizes
    it too, after the move has ended, with the same restore geometry
    (`updateElectricGeometryRestore`, at `startInteractiveMoveResize`). The top edge is the
    pointer within 5 px of the top of the maximize area (`checkQuickTilingMaximizationZones`),
    so `Workspace.cursorPos` tells the two apart. `interactiveMoveResizeFinished` comes after
    either.
  - `Window::sendToOutput` (Window to Next Screen, 6.8.4) carries a maximized or tiled window's
    restore geometry to the new monitor (`moveToArea`) without a maximize: no
    `maximizedAboutToChange`, only `outputChanged`.
  - Resizing a maximized window by a side drops that axis (`maximize(mode ^ axis, …)`), its
    restore geometry that axis resized; by a corner, `maximize(MaximizeRestore, …)`.
  - `~Workspace` unloads scripts before it lets go of windows: a script can still call into its
    windows as it unloads.
- **Unloading a declarative script** (6.8.4, `scripting.cpp`; unticked in System Settings, or
  `Scripting.unloadScript` over D-Bus, which `deleteLater`s it; `Scripting.start` loads it
  again):
  - The script's `KWin` object (`JSEngineGlobalMethodsWrapper`, a context property parented to
    the script) is created before the script's root item, so it is deleted first. Reading it from
    `Component.onDestruction` (`KWin.MaximizeArea`) crashes KWin: measured in 6.8.2, that read
    alone gives SIGSEGV. `Workspace` still works there (measured: `Workspace.clientArea` with a
    numeric option), and so do windows, which KWin owns (`setMaximize` puts back a restore
    target). `shutdown` sets `stopping`, and `workArea` and `isMaximizedLike` don't read `KWin`
    then.
  - KWin keeps an unloaded script's connections to windows: a handler still connected throws on
    every signal until the next login. `shutdown` disconnects every window, even one whose save
    failed.
- **Maximizing and restoring a tiled window** (6.8.4 and 6.4 to 6.7, same logic;
  `XdgToplevelWindow::maximize`, `Window::requestTile`, `XdgSurfaceWindow::scheduleConfigure`,
  `X11Window::moveResizeInternal`):
  - `maximize` emits `maximizedAboutToChange` while the window still has its tile, then calls
    `exitQuickTileMode()` for any mode but restore. A tiled window's restore geometry is its
    floating geometry and a maximize leaves it alone. This is KDE bug 494229 (open).
  - The decoration's double-click and button reach `maximize` queued, later than a shortcut: the
    app is sent the floating size before a script can react, unless the script changes the
    restore geometry beforehand.
  - `requestTile(tile)` un-maximizes first, then moves the window to the tile. It takes the
    current requested geometry as the restore geometry only when the window enters a tile from
    none: neither a requested tile nor a committed one (`m_tile`). A Wayland window commits its
    tile when the app acknowledges the configure, an X11 window at once
    (`X11Window::doSetQuickTileMode`). So `unmanage`, a geometry write and `manage` in one call
    stack give KWin that geometry, as long as a Wayland app hasn't acknowledged the tile yet.
  - A Wayland window's configures are merged by a zero-length timer (`scheduleConfigure`): writes
    in one call stack reach the app as one configure. An X11 window gets each geometry write as
    its own X configure at once (only `maximize` blocks that around its own work), so it may take
    an intermediate size.
  - `Tile::windowGeometry`, where `manage` puts a window, isn't scriptable. One formula fits 6.4
    to 6.8: `absoluteGeometry` within the maximize area, minus the padding (the full padding
    against the screen's edges, half between tiles; quick tiles have none).
  - A fast drag or Meta+drag takes a window out of the maximize (see *Restore geometry*) in the
    event that starts the move, before a scheduled call: `maximizedAboutToChange(0)` arrives with
    `move` set. KWin doesn't undo a resize made during the move and places a moving window from
    the pointer and `interactiveMoveOffset`, so only the size needs setting.
- **Restore geometry.** `setMaximize(v, h, restore)` keeps `restore` as the geometry to return to,
  but only when the maximize state changes (an unchanged mode returns early). A window mapped
  maximized by its app has no restore geometry. Dragging a maximized window out unmaximizes it
  and moves it under the pointer at once; on Wayland its size only shrinks once the app has
  followed.
- **Title bar** (6.8.3): KWin's decoration is the frame's part outside the client area, so a
  frame taller than `clientGeometry` has a title bar. An app drawing its own (GTK, Chrome) has
  none from KWin; Breeze can hide it on maximized windows. QGIS 3.28's splash and Kdenlive 26.08's
  welcome screen have none (frame = client), their main windows one.
- **Activities** (6.8.4, `Window::activities`, `Workspace::activities`): a window's list of ids is
  empty when it is on all activities, also when it is on each of several. A new Wayland window gets
  the current activity before `windowAdded`. Ids are UUIDs from `kactivitymanagerd`; until it runs,
  `Workspace.activities` is one null id, `currentActivity` is `''`, and windows opened then stay on
  all activities. So with one activity both kinds of windows exist (`activityKeyOf` treats them
  alike). When the service stops, the list falls back to the null id without a signal, and windows
  keep their ids. Removing an activity puts its windows on all. Tiles and the quick-tile split
  belong to a monitor and desktop, never to an activity. KWin shows the desktop last shown on an
  activity when switching to it (`Activities::m_lastVirtualDesktop`).
- **Hidden windows** (6.8.4, `WindowItem::updateVisibility`, `Window::setSuspended`): KWin
  suspends an app once its window is hidden: on another desktop or activity than the one shown,
  or minimized. A size written then is lost (Dolphin, Kate and Konsole keep their old one, also
  once shown): a restored window moves but keeps its size, a maximized one is maximized at its
  old size. So `assignSave` leaves a restore due meanwhile until the window is shown
  (`Entry.held`, `restoreShown`). A window a rule opens hidden isn't suspended yet and takes its size;
  its quick tile, which needs focus, waits until it is shown (`startTile`).
- **Window placement setting** (6.8.4, `Placement::place`, `kwinrc [Windows] Placement`): applied
  as a window maps, before `windowAdded`. `Maximizing` comes as the window's initial maximize
  mode (`XdgToplevelWindow::initialMaximizeMode`), so to a script it looks like an app that asked
  to be maximized. QML scripts don't get KWin's `options`, so `placesMaximized` reads the file,
  and `unmaximizePlaced` undoes it for a window saved floating or tiled. Dialogs are maximized by
  it too.
- **Placement** (6.8.3): KWin maximizes a window on its `moveResizeOutput()`, the output under
  the centre of the geometry last written (`XdgToplevelWindow::maximize`, `Window`), so a restore
  keeps that centre on the save's monitor (`targetFor`). `minSize`/`maxSize` are the client's
  (`constrainFrameSize`); the frame adds the decoration. A window maximized one way keeps moves
  and resizes along the other in its restore geometry, and the script follows (`noteGeometry`).
- **Maximize requested, not yet confirmed** (6.8.3, `XdgToplevelWindow::maximize`,
  `handleMaximizeRequested`): `maximizeMode` is the mode the app confirmed; KWin compares a new
  request with the requested one (`m_requestedMaximizeMode`), which scripts can't read. An app
  that asks to be maximized as it shows (Kdenlive) is added as not maximized while KWin has the
  request, so `setMaximize(true, true)` then returns early, and a geometry written meanwhile is
  sent with the maximized state: maximized at that size. `applyMaximized`, `undoRestore` (of a
  maximized save) and `applySave` (when `maximizeMode` is 0) unmaximize before writing geometry;
  with nothing requested that returns early.
- **Class and desktop file name** (6.8.2, `XdgToplevelWindow::handleAppIdChanged`): both come
  from the app id. For a sandboxed (Flatpak) client whose app id doesn't start with the sandbox's
  id, KWin uses the sandbox's id instead, so a Flatpak browser's web apps get the browser's class.
  `initialize()` applies a *Desktop file name* rule, and `windowAdded` is only emitted once the
  window is ready for painting. A later app id change sets the name again, through the rule (a
  Force rule keeps it).
  - **A rule with a title condition is re-evaluated when the title changes** (`Rules::match`
    connects `captionNormalChanged` to `evaluateWindowRules`, which re-applies Force rules, the
    desktop file name included). Browsers show a web app as "New Tab" and set its title a moment
    later, so its desktop file name arrives after `windowAdded`: the script follows
    `desktopFileNameChanged`. On X11 the name comes from
  `_KDE_NET_WM_DESKTOP_FILE`, `_GTK_APPLICATION_ID`, or a desktop file's `StartupWMClass`.
- **A window's process** (6.8.3, `Window::pid`): on Wayland, the client's (from the connection's
  credentials, `WaylandWindow`), fixed for the window's life; -1 unknown. A Flatpak app's windows
  report the sandboxed process. LibreOffice (26.8) shows its splash from another process than its
  windows on a first start (two splashes, the second from the app's process).
- **Fixed size** (6.8.3, `XdgToplevelWindow::isResizable`): `resizeable` is false when the
  minimum and maximum sizes are equal, for a fullscreen request, and under a Force size rule.
  LibreOffice's splash: 644x199 both ways, decorated, `splash` false.
- **Dialogs without a parent are ordinary windows** (6.8.2): an xdg toplevel is
  `WindowType::Normal` unless a Plasma shell role says otherwise (`xdgshellwindow.h`),
  `transient` only with a parent (`handleTransientForChanged`), and `modal` only through
  xdg-dialog-v1, which GTK3 (Firefox, Thunderbird, Betterbird) doesn't use. Thunderbird's
  primary-password prompt at startup and its profile chooser open that way, before the main
  window; the same prompt shown later has the main window as its parent. So do splash screens:
  `splash` is an X11 window type, and a Wayland one isn't.
- **Rules.** Window rules are not exposed to scripts. The script reads `kwinrulesrc` through
  QSettings, which hands lists over as QML sequences, not Arrays, and drops escape sequences
  it doesn't know.
  - KWin 6.8 (`RuleBookSettings::usrRead`) lists the rules in `[General] Order`. It moves an
    older `rules` list there, drops `count`, and rewrites the file. A rule with `Enabled=false`
    is ignored. KWin also takes rule groups missing from `Order`; QSettings in QML can't list
    groups, so the script doesn't (System Settings always writes `Order`).

## Testing
All tests run in a development container. On the host, only the step of trying a build changes
anything.

| Layer | Command | What it covers |
|---|---|---|
| Unit | `make test` (Node 22; `npm ci` once) | A type check of `engine.js` and `main.qml`'s functions, then `engine.js`, plus `main.qml`'s functions against a fake KWin. Runs in CI. |
| Real KWin | `make test-kwin` (`K=name` to filter) | Real windows, monitors, tiles, rules and logouts in a headless KWin, about 5 minutes |

- **`make test`** runs before every commit.
- **Types.** `make test` first type-checks the shipped JavaScript as it is (`tests/typecheck.mjs`,
  TypeScript in strict mode; nothing is compiled or shipped differently). Types are JSDoc
  comments in `engine.js` and `main.qml`, and declarations in `types/`:
  - `kwin.d.ts`: the KWin API the script uses, checked against KWin's source. A name KWin
    doesn't give scripts reads as `undefined`, silently: add one only after checking it there.
  - `state.d.ts`: saves (in memory, and the compact form on disk), entries, groups, sessions.
  - `qml.d.ts`: main.qml's properties and what QML gives it.

  A new function needs `@param`/`@returns`, a new field its place in `state.d.ts`. A type
  cast (`/** @type {X} */ (value)`) says what the code can't show; it comes with a comment why.
  Errors are reported at the real file and line.
- **`make test-kwin`** runs for anything touching screens, tiles, placement, rules or saving.
  - Every scenario also fails if the script logged an error.
  - Scenarios assert their own preconditions, so they can't pass vacuously.
- **The lifecycle harness** extracts every function at 4-space indent from `main.qml`, and
  `REQUIRED_FUNCTIONS` lists them in file order. Update the list when you add or remove one.
- **Mutation checks.** Break the code you changed in a copy, and make sure a test fails:
  - unit tests: run them inside a copy of `src/` and `tests/`;
  - real-KWin scenarios: `WGR_ROOT=/path/to/copy make test-kwin K=…`.

### The development container
The real-KWin scenarios start their own `kwin_wayland --virtual`, with their own D-Bus and HOME
under `/var/tmp`. They need, from Fedora's packages:

```
kwin plasma-breeze qt6-qtdeclarative qt6-qtwayland qt6-qtbase-devel python3-pywayland
dbus-daemon gcc gcc-c++ wayland-devel plasma-wayland-protocols-devel nodejs
```

Use a distrobox or toolbox. It shares `$HOME` and the session bus with the host, so never run
`make load`/`install`, `kpackagetool6` or `kwriteconfig6` from it unless you mean to change your
own desktop.

### Trying a change in your session
KWin caches a loaded script's code for the whole session. To run the working tree without
logging out:

```bash
# once: disable the installed copy, so the two don't both act on windows
kwriteconfig6 --file kwinrc --group Plugins --key windowgeometryrestoreEnabled false
dbus-send --session --type=method_call --dest=org.kde.KWin /KWin org.kde.KWin.reconfigure

make reload    # (re)load the working tree as the script "windowgeometryrestore-test"
make logs      # follow its log (and QML errors from its files)
make unload    # stop it, then enable the installed copy again
```

The test copy uses default settings and shares the saved data with the installed script.

## Style
- **Code style:** 4-space indentation, no semicolons in QML/JS. `main.qml` is split into
  sections in reading order, so keep new functions in their section.
- **Comments say why,** or what KWin does that makes the code necessary.
- **Logging:**
  - `log()` is for outcomes a user may want to know (saved, restored, left to KWin,
    failures);
  - `dbg()` is for detail;
  - `logOnce()` is for problems that would repeat on every window or frame.
- **Saved data:** extend it only with optional fields, so older versions keep reading it.

## Releasing
1. Bump `Version` in `src/metadata.json`.
2. Add a `## [x.y.z] - YYYY-MM-DD` section to `CHANGELOG.md`; it becomes the release notes.
3. Merge to `main`, then push a matching `v<version>` tag.

The Release workflow refuses a tag that doesn't match `metadata.json` or has no changelog
section.
