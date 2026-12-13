# Window Geometry Restore

<p align="center">
  <img src="assets/icon.svg" width="120" alt="Window Geometry Restore logo">
</p>

![Release](https://img.shields.io/github/v/release/IamAndelib/window-geometry-restore)
![License](https://img.shields.io/github/license/IamAndelib/window-geometry-restore)
![KDE Plasma](https://img.shields.io/badge/Plasma-6.4%2B-1d99f3)

A KWin script for KDE Plasma 6 on Wayland. It remembers how you left your application windows (position, size, screen and tile) on each monitor and activity, and on each virtual desktop if you like, and puts them back when the app reopens. Built for apps that don't remember their own geometry, like Chrome web apps (WhatsApp Web) and Electron apps. It works with KWin, not against it: window rules, tiling, maximizing and monitor changes stay KWin's.

<p align="center">
  <a href="https://ko-fi.com/iamandelib"><img src="https://storage.ko-fi.com/cdn/kofi2.png?v=6" alt="Buy Me a Coffee at ko-fi.com" height="40"></a>
</p>

## Install

**From the KDE Store:** System Settings → Window Management → KWin Scripts → **Get New...** → search *Window Geometry Restore* → Install → enable → Apply.

**From a file:** grab `windowgeometryrestore.kwinscript` from the [releases page](https://github.com/IamAndelib/window-geometry-restore/releases) → KWin Scripts → **Install from File...** → enable → Apply.

**From source:**

```bash
git clone https://github.com/IamAndelib/window-geometry-restore
cd window-geometry-restore
./install.sh
```

When upgrading, log out and back in afterwards — KWin keeps running the old version until the session ends.

> After changing settings, reload the script (untick, Apply, tick, Apply) — a KWin limitation.

## How it works

- **What gets remembered.** When an app's last window on a monitor closes, the windows that closed together there are remembered. That happens per monitor and activity (and per virtual desktop, if you turn that on), while the app may stay open elsewhere. Windows still open when you log out, shut down or reload the script are remembered too.
- **What comes back:**
  - **When the app starts again,** every window goes back to its own monitor, on the desktop it opens on.
  - **While the app is running,** a new window it opens on a monitor where it has no window yet gets that monitor's layout and stays there. A window opened next to one already open is left where KWin put it.
  - **Virtual desktops.** By default an app comes back as you last left it, whichever desktop you closed it on and whichever it opens on, also while it is open on another desktop. With *Remember windows separately on each virtual desktop* on, each desktop keeps its own layout: Konsole closed on desktop 2 comes back the way you left it on desktop 2. A desktop where you never closed the app borrows its latest layout, until you close it there. Either way, monitors stay independent.
  - **Activities.** If you use more than one KDE activity, each keeps its own layout, also while the app is open on another: Konsole closed on *Work* comes back the way you left it on *Work*. An activity where you never closed the app borrows its latest layout (with layouts per desktop too, that desktop's), until you close it there. With *Remember windows separately on each activity* off, an app comes back as you last left it on any of them. Two things stay KWin's: a window opens on the activity you are on, not the one it closed on, and tiles belong to a desktop, so a quick tile resized on one activity is resized on all.
  - **Hidden windows.** A window you switch away from (to another desktop or activity, or by minimizing it) before it has its place gets it once you are back: an app can't be resized while it is hidden.
- **Which app a window belongs to.** Windows are told apart by their desktop file name, or by their window class when that names the same app. So a browser's web apps (a WhatsApp or Calendar web app) are apps of their own, as in the taskbar: each keeps its own layout and is restored while the browser is open. A Flatpak browser's web apps only get their own desktop file name from a KWin rule (*Desktop file name*, Force) or the web app's `StartupWMClass`, as Web App Hub sets up. A rule that matches the web app by its title works too. The browser shows the window under a placeholder title first and the rule names it a moment later; the script learns which placeholder each web app opens with, so from the second launch on the web app opens straight at its place, like any app.
- **Matching.** Windows are matched to their remembered slots by caption and size. A clear match applies at once; otherwise the window gets one within a few seconds. If you move a window yourself first, your placement wins.
- **Splash screens and startup prompts.** On Wayland, KWin can't tell a splash screen (LibreOffice's) or a prompt shown before the app's window (a profile chooser) from the app's window. Such a window doesn't become the app's layout: if the app's window opens within 3 seconds of it closing, its save is undone, provided it was the app's only window, you didn't move, resize, maximize or tile it, and it came from the same process as the app's window or couldn't be resized, as splash screens can't. A window that can't be resized is restored only from a save that matches its title or size, or one of about its size, so a splash screen stays where it opens. Splash and welcome screens without a title bar (QGIS's, Kdenlive's) are never given the layout of the app's windows that have one: they stay as they open, aren't saved, and the main window opening beside them is restored. Saves made by earlier versions don't record title bars; against those, a smaller window without a title bar that has nothing else in common with the save isn't given it either.
- **Tiles.**
  - **Back in its tile:** a window that was tiled when it closed (a quick tile or a custom Meta+T tile) reopens in the same tile. Dragging it out gives back the size it had before you tiled it.
  - **Resized quick tiles** come back at their size.
  - **When it applies:** custom tiles right away, quick tiles as soon as the window has focus; until then the window waits in the tile's place. The script never focuses a window itself.
  - **Shared tiles:** if another window already sits in that tile, the reopened window takes the tile's current size, because in KWin one tile has one size.
  - **Changed layouts:** if the tile layout changed in the meantime, the window reopens at the tile's position and size instead.
- **Works with KWin:**
  - **Window rules win.** A window that a KWin window rule places, sizes or maximizes (Apply initially, Force, Force temporarily, Remember) is left to KWin. Rules you add or remove apply to the next window, no reload needed.
  - **Maximized windows come back maximized,** and dragging them out (or the maximize button) gives back the size they had before. That also works for apps that reopen maximized, or at their maximized size, by themselves: KWin gets the normal size from the script.
  - **Monitors.** While a monitor is unplugged, KWin moves its windows to another one and back when it returns. The script keeps their place on their own monitor in the meantime. If the remembered monitor is missing when an app opens, its windows land on the screen under your cursor and move to their monitor if it shows up within a few seconds, for example a monitor that wakes late after login.
  - **Windows already placed** stay as they are: windows their app opens maximized, tiled or fullscreen, and windows already open when the script starts. Restores are fitted to the window's own monitor (one that got smaller since, a panel moved to the top), so nothing lands off-screen or on the wrong monitor.
  - **Back to the tile after a maximize.** A window you maximized from a tile (a quick tile or a custom Meta+T tile) goes back into that tile when you restore it. KWin itself drops the tile at a maximize and restores floating ([KDE bug 494229](https://bugs.kde.org/show_bug.cgi?id=494229)); the script works around that.
    - **Any restore:** a title-bar double-click, the maximize button, a shortcut or the app's own button, with no frame at its old floating size on the way.
    - **Dragging:** dragging it out of the tile afterwards gives back its floating size, and so does dragging it down off the top while it is maximized. Dropped back on the top edge, it is maximized anew, by the drag, and restores floating.
    - **Across a relaunch:** an app closed maximized over a tile reopens maximized, and restoring it puts it in the tile (that also needs *Restore tiled windows into their tile*).
    - **Limits:** apps running through XWayland go back into the tile too, but may show one frame at the old size on a double-click or button restore. If the tile is gone, or the window was moved to another monitor or desktop while maximized, it restores floating, as KWin does, even if it was moved back. Resizing the window out of its maximize is yours, with no re-tile.
    - **KDE Snap Overlay:** needs version 2.1.0 or newer; with an older one, a window put back into its tile opens Snap Assist on the rest of the screen (Escape closes it).
  - **Through KWin.** Tiles and maximizing are restored with KWin's own calls; focus, stacking and desktops stay KWin's.
- **Reliable storage.**
  - Layouts are written to disk the moment a window closes, so a crash or power loss still restores the last layout.
  - Each monitor's part of a desktop's layout is kept until the app's next close on that monitor replaces it. A window moved to another monitor and closed there takes its save along: it reopens where it closed.
  - Unreadable data, or data from a newer version of the script, is set aside, never destroyed.
  - Layouts unused for 30 days expire.
  - **What is stored:** each remembered window's place, size, tile and title (the first 256 characters, used to match windows to their places), in `~/.config/kde.org/kwin.conf`. Window titles can contain document names or page titles; add apps you don't want remembered to the exclusion list.

### Upgrading from 1.4.0

Apps whose desktop file name differs from their window class (a browser's web apps, some XWayland apps) are now remembered under the desktop file name. Their first launch after the upgrade restores from what 1.4.0 remembered; a web app only takes a window whose caption matches, and only until its browser next closes on that monitor (that close replaces the browser's layout). From their next close on, they have their own layout.

### Upgrading from 1.3

Layouts saved by 1.3 had no desktop: each app restores from them on every desktop, as its latest layout, until it closes there. The old data stays in place, so going back to 1.3 keeps working.

## Configuration

Six settings (⚙ next to the script in KWin Scripts):

| Setting | Default | Purpose |
|---|---|---|
| Excluded applications | a short safe list | Apps to never remember, by window class or desktop file name; one per line, `*` acts as a wildcard |
| Restore tiled windows into their tile | on | Off: tiled windows reopen floating at the tile's position and size |
| Restoring a maximized window puts it back into its tile | on | Off: a window maximized from a tile restores floating, as in KWin |
| Remember windows separately on each virtual desktop | off | On: each desktop keeps its own layout of an app's windows (a desktop without one borrows the latest) |
| Remember windows separately on each activity | on | Off: an app's windows come back as you last left them on any activity. Only matters with two or more activities |
| Verbose debug logging | off | Per-window detail for troubleshooting |

### Recommended: KDE's default window placement

*System Settings → Window Management → Window Behavior → Movement & Placement* has a *Window placement* setting: where KWin opens a window. Keep its default, **Centered**. KWin places each window first and the script then moves it, so the setting only decides for windows with nothing remembered: an app's first launch, an extra window of a running app, and a window that waits a few seconds to be matched. *Minimal Overlapping*, *Random*, *In Top-Left Corner* and *Under mouse* work just as well with the script.

**Maximized** works, with limits, so we suggest choosing another one if you use this script. KWin then opens every window maximized, and the script has to undo that:

- A window remembered at its own size, or in a tile, opens maximized for a moment before it goes to its place. An app with several remembered windows can show them maximized for a few seconds.
- An app that asks to open maximized also goes to its remembered place: the script can't tell the two apart. With any other placement it stays maximized.
- A window closed maximized over a tile reopens maximized, but restoring it gives its floating size, not the tile.

## Troubleshooting

**A dialog opened before the app's window.** On Wayland, a dialog an app shows without a parent (Thunderbird's password prompt at startup) looks to KWin like an app window. The script leaves a window alone, and doesn't save it, if it opens at its minimum width and is under half the size of the app's saved windows both ways. A dialog that is bigger than that, compared with a small saved window, can still be given the window's layout. With nothing saved yet (the app's first launch, or its first on a virtual desktop), there is nothing to compare with, and the prompt's place is saved; once the main window opens from the same process, that save is undone (see *Splash screens and startup prompts* above).

**LibreOffice from Flathub: Writer, Calc and the others share one layout.** The Flatpak gives every LibreOffice window the same app id, `org.libreoffice.LibreOffice`, so neither the taskbar nor the script can tell Writer from Calc: one opens where the other closed. KWin rules can give each component its own name, as distribution packages do. This adds one per component (Writer, Calc, Impress, Draw, Math, Base) to `~/.config/kwinrulesrc` and reloads them; the Start Center and the splash screen keep the suite's name:

```sh
for app in Writer Calc Impress Draw Math Base; do
  id=libreoffice-${app,,}
  kwriteconfig6 --file kwinrulesrc --group "$id" --key Description "LibreOffice $app: its own app"
  kwriteconfig6 --file kwinrulesrc --group "$id" --key wmclass org.libreoffice.LibreOffice
  kwriteconfig6 --file kwinrulesrc --group "$id" --key wmclassmatch 1
  kwriteconfig6 --file kwinrulesrc --group "$id" --key title "LibreOffice $app"
  kwriteconfig6 --file kwinrulesrc --group "$id" --key titlematch 2
  kwriteconfig6 --file kwinrulesrc --group "$id" --key desktopfile "org.libreoffice.LibreOffice.${app,,}"
  kwriteconfig6 --file kwinrulesrc --group "$id" --key desktopfilerule 2
  order=$(kreadconfig6 --file kwinrulesrc --group General --key Order)
  case ",$order," in
    *",$id,"*) ;;
    *) kwriteconfig6 --file kwinrulesrc --group General --key Order "${order:+$order,}$id" ;;
  esac
done
dbus-send --session --type=method_call --dest=org.kde.KWin /KWin org.kde.KWin.reconfigure
```

The same rules can be made in *System Settings → Window Management → Window Rules*: window class `org.libreoffice.LibreOffice` (exact match), window title containing `LibreOffice Writer`, and the property *Desktop file name* set to Force `org.libreoffice.LibreOffice.writer`; likewise for the others. Each component then keeps its own layout from its next close on.

```
journalctl --user -f | grep -i windowgeometryrestore
```

Every save and restore is logged with the app's name, the same name you'd put in the exclusion list. Turn on *Verbose debug logging* for per-window detail.

**Emergency off:**

```
kwriteconfig6 --file kwinrc --group Plugins --key windowgeometryrestoreEnabled false
dbus-send --session --type=method_call --dest=org.kde.KWin /KWin org.kde.KWin.reconfigure
```

**Where the data lives:** saved layouts are in `~/.config/kde.org/kwin.conf` under `windowgeometryrestore_windows`. Unreadable data is moved aside to `windowgeometryrestore_windows_corrupt`, and data from a newer version to `windowgeometryrestore_windows_v<N>`.

**Window rules the script can't read exactly.** The script reads KWin's rules file itself, because KWin doesn't tell scripts which rules apply. It understands rules made in System Settings. In hand-edited files, a `;` starts a comment for it. A regular expression using syntax JavaScript lacks (for example atomic groups) is matched by its plain text instead; the log says so once.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md): how the script works, the KWin behaviour it relies on, the tests (unit tests, plus scenarios against a real headless KWin) and how to try a change without logging out.

## Support

Window Geometry Restore is free and stays that way. If it saves you from rearranging your windows every day, you can buy me a coffee on [Ko-fi](https://ko-fi.com/iamandelib).

## License & credits

GPLv3 — see [LICENSE](LICENSE). Based on [Remember Window Positions](https://github.com/rxappdev/RememberWindowPositions) by rxappdev, rebuilt as a lean, deterministic rewrite.
