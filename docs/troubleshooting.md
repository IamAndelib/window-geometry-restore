# Troubleshooting

- [See what the script does](#see-what-the-script-does)
- [A window takes a few seconds to move](#a-window-takes-a-few-seconds-to-move)
- [A window isn't restored at all](#a-window-isnt-restored-at-all)
- [A dialog opens in the wrong place](#a-dialog-opens-in-the-wrong-place)
- [LibreOffice from Flathub: all windows share one place](#libreoffice-from-flathub-all-windows-share-one-place)
- [Hand-edited window rules](#hand-edited-window-rules)
- [Turn the script off quickly](#turn-the-script-off-quickly)

## See what the script does

```
journalctl --user -f | grep -i windowgeometryrestore
```

Every save and restore is listed with the app's name, the same name you would put in the exclusion list. Turn on *Verbose debug logging* in the settings for more detail, and include this output when you [report a problem](https://github.com/IamAndelib/window-geometry-restore/issues).

## A window takes a few seconds to move

The app has several remembered windows, and the script can't tell yet which one this is. It waits up to 10 seconds for the title or size to settle it.

If windows show maximized first, check your [window placement](guide.md#window-placement).

## A window isn't restored at all

- The app may be in *Excluded applications*.
- A KWin [window rule](guide.md#window-rules) may place it.
- Another window of the same app may already be open on that monitor. The new one then stays where KWin puts it.
- The app may have opened it maximized, tiled or fullscreen by itself.
- After an update or a settings change, the old version may still be running. Log out and back in.

## A dialog opens in the wrong place

Some apps show a dialog before their main window, such as Thunderbird's password prompt. On Wayland it looks like a normal app window to KWin.

The script leaves such a window alone if it opens at its minimum width and is less than half as wide and half as tall as the app's remembered windows. A larger dialog can still be given a window's place.

The first time you use an app, or use it on a virtual desktop, there is nothing to compare with. The dialog's place is then saved, and forgotten again once the main window opens ([details](guide.md#splash-screens-and-startup-prompts)).

## LibreOffice from Flathub: all windows share one place

The Flatpak gives Writer, Calc and the others the same app name, so the script can't tell them apart, and neither can the taskbar. KWin rules can give each its own name. This adds them to `~/.config/kwinrulesrc`:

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

Each one then keeps its own layout from its next close on. The Start Center and the splash screen keep the shared name.

You can also make the rules yourself in *System Settings → Window Management → Window Rules*. For Writer:

- **Window class:** `org.libreoffice.LibreOffice` (exact match)
- **Window title:** contains `LibreOffice Writer`
- **Desktop file name:** Force, `org.libreoffice.LibreOffice.writer`

Do the same for the others.

## Hand-edited window rules

KWin doesn't tell scripts which rules apply, so the script reads KWin's rules file itself. Rules made in System Settings always work. In a file you edited by hand:

- a `;` starts a comment;
- a regular expression with syntax JavaScript lacks, such as atomic groups, is matched by its plain text. The log says so once.

## Turn the script off quickly

```
kwriteconfig6 --file kwinrc --group Plugins --key windowgeometryrestoreEnabled false
dbus-send --session --type=method_call --dest=org.kde.KWin /KWin org.kde.KWin.reconfigure
```
