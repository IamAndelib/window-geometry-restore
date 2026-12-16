<p align="center">
  <img src="assets/icon.svg" width="112" alt="Window Geometry Restore logo">
</p>

<h1 align="center">Window Geometry Restore</h1>

<p align="center">
  <b>Your windows, right where you left them.</b><br>
  A free KWin script for KDE Plasma 6 on Wayland.
</p>

<p align="center">
  <a href="https://github.com/IamAndelib/window-geometry-restore/releases/latest"><img src="https://img.shields.io/github/v/release/IamAndelib/window-geometry-restore" alt="Latest release"></a>
  <img src="https://img.shields.io/badge/Plasma-6.4%2B-1d99f3" alt="Plasma 6.4 or newer">
  <a href="LICENSE"><img src="https://img.shields.io/github/license/IamAndelib/window-geometry-restore" alt="License"></a>
</p>

<p align="center">
  <img src="assets/demo.svg" alt="Without the script, reopened windows pile up in the middle of the screen. With it, each one is back in its place.">
</p>

Many apps on Wayland forget where their windows were, especially Electron apps and Chrome web apps like WhatsApp Web. Window Geometry Restore remembers for them. Close an app, open it again, and its windows are back: same size, same place, same monitor.

## Why you'll like it

- **Works out of the box.** Turn it on and use your apps as usual.
- **Made for several monitors.** Each window returns to the monitor you closed it on.
- **Remembers tiles.** Snapped and custom-tiled windows go back into their tile, even after you maximize and restore them.
- **Fits how you work.** Keep a separate layout for each activity, and for each virtual desktop if you like.
- **Stays out of your way.** Move a window yourself and your choice wins. Your KWin window rules always come first.
- **Private.** Everything it remembers stays on your computer.

## Install

You need KDE Plasma 6.4 or newer, on Wayland.

1. Open **System Settings → Window Management → KWin Scripts**.
2. Click **Get New...**, search for **Window Geometry Restore** and install it.
3. Tick it in the list and click **Apply**.

That's it. Close an app and open it again to see it work.

<details>
<summary>Other ways to install</summary>

**From a file:** download `windowgeometryrestore.kwinscript` from the [latest release](https://github.com/IamAndelib/window-geometry-restore/releases/latest), then choose **Install from File...** in KWin Scripts.

**From source:**

```bash
git clone https://github.com/IamAndelib/window-geometry-restore
cd window-geometry-restore
./install.sh
```

</details>

> **Updating?** Log out and back in afterwards. KWin keeps running the old version until then.

## Settings

Click ⚙ next to the script in KWin Scripts. The defaults suit most people.

| Setting | Default | What it does |
|---|---|---|
| Excluded applications | a short list | Apps to leave alone |
| Restore tiled windows into their tile | on | Tiled windows reopen in their tile |
| Restoring a maximized window puts it back into its tile | on | Un-maximizing returns a window to its tile |
| Remember windows separately on each virtual desktop | off | Each desktop gets its own layout |
| Remember windows separately on each activity | on | Each activity gets its own layout |
| Verbose debug logging | off | More detail for troubleshooting |

After a change, untick the script, click **Apply**, tick it and click **Apply** again.

**Tip:** keep KDE's *Window placement* on **Centered**, its default. With **Maximized**, windows can show maximized for a moment before they go to their place. [More about this](docs/guide.md#window-placement)

## Learn more

- [**Guide**](docs/guide.md): what is remembered, and how monitors, desktops, activities and tiles behave
- [**Troubleshooting**](docs/troubleshooting.md): when a window doesn't go where you expect
- [**Changelog**](CHANGELOG.md): what's new in each version
- [**Contributing**](CONTRIBUTING.md): how the script works inside, and how to test a change

Found a problem? [Open an issue](https://github.com/IamAndelib/window-geometry-restore/issues).

## Support the project

Window Geometry Restore is free and stays that way. If it saves you from rearranging your windows every day, you can buy me a coffee.

<a href="https://ko-fi.com/iamandelib"><img src="https://storage.ko-fi.com/cdn/kofi2.png?v=6" alt="Buy me a coffee on Ko-fi" height="40"></a>

## License

[GPLv3](LICENSE). Based on [Remember Window Positions](https://github.com/rxappdev/RememberWindowPositions) by rxappdev, rebuilt from scratch.
