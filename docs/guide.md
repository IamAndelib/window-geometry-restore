# Guide

How Window Geometry Restore behaves, in detail. You don't need any of this to use it.

- [What is remembered](#what-is-remembered)
- [What comes back](#what-comes-back)
- [Monitors](#monitors)
- [Virtual desktops](#virtual-desktops)
- [Activities](#activities)
- [Tiles](#tiles)
- [Maximized windows](#maximized-windows)
- [Window rules](#window-rules)
- [Window placement](#window-placement)
- [Which app a window belongs to](#which-app-a-window-belongs-to)
- [Splash screens and startup prompts](#splash-screens-and-startup-prompts)
- [Your data](#your-data)
- [Upgrading from old versions](#upgrading-from-old-versions)

## What is remembered

The windows an app closes together on a monitor: their position, size, tile and title. This happens when the app's last window on that monitor closes, even if the app stays open on another one. Windows still open when you log out, shut down or reload the script are remembered too.

## What comes back

- **When the app starts again,** every window goes back to its own monitor, on the desktop it opens on.
- **While the app is running,** a new window on a monitor where the app has none yet gets that monitor's layout. A window that opens next to another one of the same app stays where KWin puts it.
- **With several windows,** each is matched to its place by title and size. A clear match is placed at once. Otherwise it can take up to 10 seconds.
- **If you move a window first,** it stays where you put it.
- **Hidden windows** wait. If you switch desktop or activity, or minimize a window, before it has its place, it gets it once you're back. An app can't be resized while it is hidden.
- **Windows left alone:** those their app opens maximized, tiled or fullscreen, and those already open when the script starts.
- **An app that resizes itself** right after opening is put back, for about 2 seconds. An app that insists on its own size gets it. One of KWin's grow or shrink shortcuts used in that time may be undone too: press it again.

Restores are fitted to the monitor, so nothing lands off-screen, even if the monitor got smaller or a panel moved.

## Monitors

Each monitor has its own layout, independent of the others.

- **Moved windows:** a window you move to another monitor and close there reopens there.
- **Unplugged while a window is open:** KWin moves the window to another monitor, and back when the monitor returns. The script keeps its place in the meantime.
- **Missing when an app opens:** the window opens on the screen under your cursor, and moves over if its monitor shows up within a few seconds, for example one that wakes late after login.

## Virtual desktops

By default, an app comes back as you last left it, whichever desktop you closed it on.

Turn on *Remember windows separately on each virtual desktop* to give each desktop its own layout. A desktop where you haven't closed the app yet uses its latest layout until you do.

## Activities

If you use more than one activity, each keeps its own layout. An activity where you haven't closed the app yet uses its latest layout until you do. Turn off *Remember windows separately on each activity* to share one layout between them.

Two things are KWin's and stay that way:

- A window opens on the activity you are on, not the one it was closed on.
- Tiles belong to a desktop, so resizing a quick tile on one activity resizes it on all of them.

## Tiles

- **Quick tiles and custom tiles** (Meta+T) both work. Dragging a window out of its tile gives back the size it had before.
- **Resized quick tiles** come back at their size.
- **Timing:** custom tiles apply right away, quick tiles once the window has focus. Until then, the window waits in the tile's place. The script never takes focus.
- **Shared tiles:** in KWin, one tile has one size. If another window is already in the tile, the reopened one takes the tile's current size.
- **Changed layout:** if the tile no longer exists, the window reopens at the same position and size, floating.

## Maximized windows

A window closed maximized reopens maximized. Dragging it out, or pressing the maximize button, gives back the size it had before. That also works for apps that reopen maximized by themselves.

### Back to the tile after a maximize

A window you maximized from a tile goes back into it when you restore it. KWin itself would leave it floating ([KDE bug 494229](https://bugs.kde.org/show_bug.cgi?id=494229)).

- **Any restore works:** double-clicking the title bar, the maximize button, a shortcut or the app's own button.
- **Dragging** it down from the top, or out of the tile later, gives its floating size. Drop it back on the top edge and it is maximized anew, and restores floating.
- **After reopening:** an app closed maximized over a tile reopens maximized, and restoring it still puts it in the tile. This needs *Restore tiled windows into their tile*.

Limits:

- If the tile is gone, or you moved the window to another monitor or desktop while it was maximized, it restores floating, even if you moved it back.
- If you resize a window out of its maximize, it doesn't go back into the tile.
- Apps running through XWayland may show one frame at their old size first.
- [KDE Snap Overlay](https://github.com/IamAndelib/kde-snap-overlay) needs version 2.1.0 or newer. With an older one, Snap Assist opens on the rest of the screen when a window goes back into its tile. Escape closes it.

## Window rules

Your KWin window rules win. A window that a rule places, sizes or maximizes (Apply Initially, Force, Force Temporarily or Remember) is left to KWin. A rule you add or remove applies to the next window that opens.

The script never changes focus, stacking or desktops.

## Window placement

*System Settings → Window Management → Window Behavior → Movement & Placement* has a setting called *Window placement*. It decides where KWin opens a window before the script moves it, and where windows with nothing remembered stay.

**Keep the default, Centered.** *Minimal Overlapping*, *Random*, *In Top-Left Corner* and *Under mouse* work just as well.

**Maximized** works, with limits. KWin then opens every window maximized, and the script has to undo it:

- A window with a remembered size or tile shows maximized for a moment first. If the app has several remembered windows, this can take a few seconds.
- An app that asks to open maximized goes to its remembered place instead. The script can't tell the two apart.
- A window closed maximized over a tile reopens maximized, but restoring it gives its floating size, not the tile.

## Which app a window belongs to

Windows are told apart by their desktop file name, or by their window class when that names the same app. So a browser's web apps count as apps of their own, as in the taskbar, and are restored while the browser is open.

**Web apps from a Flatpak browser** need help to get their own name. Use either:

- a KWin rule that forces their *Desktop file name*. A rule that matches the web app by its title works too;
- the web app's `StartupWMClass`, which Web App Hub sets for you.

With a rule, KWin only names the window a moment after it opens. The script learns this, so from the second launch on the web app opens straight in its place.

## Splash screens and startup prompts

On Wayland, KWin can't tell a splash screen, or a prompt shown before the app, from the app's own window. The script works it out like this:

- **If the app's window opens within 3 seconds** of the splash screen closing, the splash screen's place is forgotten. This applies if:
  - it was the app's only window;
  - you didn't move, resize, maximize or tile it;
  - it came from the same process as the app's window, or couldn't be resized, as splash screens can't.
- **A window that can't be resized** only gets a place saved for the same title or about the same size, so splash screens stay where they open.
- **A window without a title bar,** like the splash screens of QGIS and Kdenlive, never gets the place of one that has it. It isn't saved either. Places saved by old versions don't record title bars. With those, a smaller window without a title bar is left alone if nothing else matches.

For dialogs that open before the app, see [Troubleshooting](troubleshooting.md#a-dialog-opens-in-the-wrong-place).

## Your data

Everything is stored in `~/.config/kde.org/kwin.conf`, under `windowgeometryrestore_windows`, and never leaves your computer.

- **What is stored:** each window's place, size, tile and title (up to 256 characters). Titles can contain document or page names. Add apps you don't want remembered to the exclusion list.
- **When:** the moment a window closes, so a crash or power cut doesn't lose it.
- **For how long:** layouts you don't use for 30 days are removed.
- **If something is wrong with the data,** it is set aside, never deleted: unreadable data under `windowgeometryrestore_windows_corrupt`, and data from a newer version under `windowgeometryrestore_windows_v<N>`.

### Excluding apps

Add an app's window class or desktop file name to *Excluded applications*, one per line. `*` matches anything, so `steam*` covers every name that starts with "steam".

## Upgrading from old versions

**From 1.4.0:** browser web apps and some XWayland apps are now remembered under their own name. Their first launch uses what 1.4.0 remembered, and they have their own layout from their next close on. A web app only takes a window with a matching title, and only until the browser next closes on that monitor.

**From 1.3:** layouts had no desktop, so each app uses its old one on every desktop until you close it there. The old data stays, so you can go back to 1.3.
