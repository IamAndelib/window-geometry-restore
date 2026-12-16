"""Scenarios for window-geometry-restore, run against a real KWin.

Each scenario builds its own sandbox (tests/kwin/sandbox.py), opens and
closes real windows and checks what KWin actually did. Scenarios assert their
own preconditions (e.g. that KWin first placed a window somewhere else), so
they can't pass vacuously. Several check that the script leaves KWin's own
mechanisms alone: window rules, quick tiling, a monitor coming back.

Usage (inside the dev container):
    python3 -I tests/kwin/scenarios.py [-k substring] [--keep]
"""

import argparse
import json
import sys
import time
import traceback
from contextlib import contextmanager
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from sandbox import LOG_PREFIX, PKG_ID, Sandbox, titlebar  # noqa: E402

KEEP = False


class Fail(AssertionError):
    pass


def check(cond, msg):
    if not cond:
        raise Fail(msg)


def rect(w):
    g = w["geo"]
    return (g["x"], g["y"], g["w"], g["h"])


def near(a, b, tol=2):
    return a is not None and b is not None and all(abs(p - q) <= tol for p, q in zip(a, b))


@contextmanager
def sandbox(**kw):
    """A sandbox for one scenario. The scenario also fails if the script logged a failure."""
    with Sandbox(keep=KEEP, **kw) as sb:
        yield sb
        errors = sb.script_errors()
        check(not errors, "the script logged errors: %s" % errors[:5])


def logged(lines, text):
    return any(text in line for line in lines)


def drag_to(sb, title, x, y):
    """Drag a window by its title bar to x, y, as the user would: a drag also cancels a restore
    still settling, which a script move doesn't."""
    sb.settle(0.5)
    w = sb.window(title)
    tx, ty = titlebar(w)
    sb.drag((tx, ty), (tx + x - rect(w)[0], ty + y - rect(w)[1]))
    sb.wait(lambda: rect(sb.window(title))[:2] == (x, y), 3, "the drag of %s to %s" % (title, (x, y)))


def move_to(sb, title, x, y):
    """Move a window, keeping the size KWin gave it (apps reopen at their own last size)."""
    w = sb.window(title)
    sb.set_geometry(title, x, y, w["geo"]["w"], w["geo"]["h"])


def tile_left_at(sb, title, width):
    """Quick-tile a window left, as the user would (Meta+Left), and drag the split to `width`."""
    sb.activate(title)
    sb.probe("workspace.slotWindowQuickTileLeft(); return 1")
    sb.settle(0.5)
    check(sb.window(title)["tile"]["quick"], "precondition: quick-tiled")
    sb.probe("win(%r).tile.relativeGeometry = {x: 0, y: 0, width: %s, height: 1}; return 1" % (title, width))
    sb.settle(0.5)


# ---- basics ----------------------------------------------------------------------

def s_returns_to_its_monitor():
    """Closed on monitor 2, reopened with the pointer on monitor 1: KWin opens
    it on monitor 1, the script puts it back where it was."""
    with sandbox(outputs=2) as sb:
        a = sb.open_app("org.example.alpha", "Alpha")
        sb.set_geometry("Alpha", 2300, 150, 900, 600)
        check(sb.window("Alpha")["output"] == "Virtual-1", "precondition: on monitor 2")
        a.close()
        sb.script_log()
        sb.pointer.move(400, 400)
        sb.open_app("org.example.alpha", "Alpha")
        w = sb.window("Alpha")
        log = sb.script_log()
        check(logged(log, "restored window to saved state (moved)"), "precondition: KWin placed it elsewhere: %s" % log)
        check(rect(w) == (2300, 150, 900, 600), "restored geometry %s" % (rect(w),))
        check(w["output"] == "Virtual-1", "back on monitor 2, got %s" % w["output"])
        check(not (sb.root / "config" / "kwinrulesrc").exists(), "no KWin rules file created")


def s_logout_login():
    """Windows open at logout are saved by the script on exit and restored
    after the next login."""
    with sandbox(outputs=2) as sb:
        sb.open_app("org.example.alpha", "Alpha")
        sb.set_geometry("Alpha", 2100, 300, 1000, 650)
        sb.restart_kwin()
        saved = sb.saved()
        check(saved and "org.example.alpha" in saved["apps"], "saved at exit: %s" % saved)
        sb.pointer.move(400, 400)
        sb.open_app("org.example.alpha", "Alpha")
        check(rect(sb.window("Alpha")) == (2100, 300, 1000, 650), "restored after login: %s" % (rect(sb.window("Alpha")),))


def s_fixed_size_window():
    """A non-resizable window gets its position back and keeps its size."""
    with sandbox(outputs=1) as sb:
        a = sb.open_app("org.example.fixed", "Fixed", size=(600, 400), fixed=True)
        size = rect(sb.window("Fixed"))[2:]
        sb.set_geometry("Fixed", 100, 120, size[0], size[1])
        a.close()
        sb.open_app("org.example.fixed", "Fixed", size=(600, 400), fixed=True)
        w = sb.window("Fixed")
        check(rect(w)[:2] == (100, 120), "position restored: %s" % (rect(w),))
        check(rect(w)[2:] == size, "size kept: %s" % (rect(w),))


def s_splash_hands_over():
    """A splash screen, a fixed-size window shown alone before the app's window, isn't the
    app's layout: saved, the app's window opened at its size (LibreOffice). Nor does it take the
    app window's save by elimination: it was moved off centre."""
    title = "Untitled 1 - Suite Writer"
    with sandbox(outputs=1) as sb:
        splash = sb.open_app("org.example.suite", "Suite 1.0", size=(644, 235), fixed=True, settle=0.1)
        where = rect(sb.window("Suite 1.0"))
        splash.close()
        app = sb.open_app("org.example.suite", title, size=(1200, 700))
        check("org.example.suite" not in ((sb.saved() or {}).get("apps") or {}), "the splash's save undone: %s" % (sb.saved(),))
        check(logged(sb.script_log(), '"Suite 1.0" handed over to a new window of the app'), "logged")
        w = sb.window(title)
        size = rect(w)[2:]
        check(size[0] == 1200 and size[1] >= 700, "the window at its own size (with its title bar): %s" % (rect(w),))
        x, y = titlebar(w)
        sb.drag((x, y), (x + 300 - rect(w)[0], y + 150 - rect(w)[1]))
        sb.wait(lambda: rect(sb.window(title))[:2] == (300, 150), 3, "the drag")
        app.close()
        splash = sb.open_app("org.example.suite", "Suite 1.0", size=(644, 235), fixed=True, settle=0.5)
        check(rect(sb.window("Suite 1.0")) == where, "the splash left where KWin put it: %s" % (rect(sb.window("Suite 1.0")),))
        splash.close()
        sb.open_app("org.example.suite", title, size=(1200, 700))
        check(rect(sb.window(title)) == (300, 150) + size, "the window restored: %s" % (rect(sb.window(title)),))


def s_splash_hands_over_to_renamed_component():
    """LibreOffice's components, given their own desktop file names by KWin rules: the splash
    keeps the suite's, and hands over by window class."""
    title = "Untitled 1 - Suite Writer"
    rules = [rule("org.example.suite", title=title, titlematch="1", desktopfile="org.example.suite.writer", desktopfilerule=2)]
    with sandbox(outputs=1, rules=rules) as sb:
        splash = sb.open_app("org.example.suite", "Suite 1.0", size=(644, 235), fixed=True, settle=0.1)
        splash.close()
        app = sb.open_app("org.example.suite", title, size=(1200, 700))
        check(sb.window(title)["df"] == "org.example.suite.writer", "precondition: the rule names it: %s" % (sb.window(title),))
        check("org.example.suite" not in ((sb.saved() or {}).get("apps") or {}), "the splash's save undone: %s" % (sb.saved(),))
        sb.set_geometry(title, 300, 150, 1200, 700)
        app.close()
        check(list(sb.saved()["apps"]) == ["org.example.suite.writer"], "only Writer saved: %s" % (list(sb.saved()["apps"]),))


def maximize_and_close(sb, title, x, y, w, h, app="org.example.alpha"):
    """Open a window at x, y, w, h, maximize it, close it."""
    a = sb.open_app(app, title)
    sb.set_geometry(title, x, y, w, h)
    sb.probe("win(%r).setMaximize(true, true); return 1" % title)
    sb.settle(0.5)
    check(sb.window(title)["maximized"] == 3, "precondition: maximized")
    a.close()


def drag_out(sb, title, to):
    """The user drags a maximized window by its title bar: KWin unmaximizes it."""
    sb.drag(titlebar(sb.window(title)), to)
    sb.settle(0.5)
    return sb.window(title)


def s_maximized_at_close():
    """A window closed maximized reopens maximized; dragged out, it gets its normal size back,
    which KWin has from the script."""
    with sandbox(outputs=1) as sb:
        maximize_and_close(sb, "Alpha", 300, 200, 1000, 650)
        sb.open_app("org.example.alpha", "Alpha")
        check(sb.window("Alpha")["maximized"] == 3, "maximized again: %s" % sb.window("Alpha"))
        w = drag_out(sb, "Alpha", (900, 500))
        check(w["maximized"] == 0 and rect(w)[2:] == (1000, 650), "normal size after a drag out: %s" % w)


def s_maximized_by_dragging_to_the_top():
    """Maximized by dragging it to the top edge (KWin's electric border), closed, reopened:
    maximized again, and the maximize button gives back its normal geometry."""
    with sandbox(outputs=1) as sb:
        a = sb.open_app("org.example.alpha", "Alpha")
        sb.set_geometry("Alpha", 300, 200, 1000, 650)
        sb.drag(titlebar(sb.window("Alpha")), (960, 0))
        sb.settle(0.8)
        check(sb.window("Alpha")["maximized"] == 3, "precondition: KWin maximized it: %s" % sb.window("Alpha"))
        a.close()
        sb.open_app("org.example.alpha", "Alpha")
        check(sb.window("Alpha")["maximized"] == 3, "maximized again")
        sb.probe("win('Alpha').setMaximize(false, false); return 1")
        sb.settle(0.6)
        w = sb.window("Alpha")
        check(w["maximized"] == 0 and rect(w)[2:] == (1000, 650), "normal size after unmaximizing: %s" % w)


def s_app_opens_maximized_by_itself():
    """An app that reopens maximized by itself: KWin knows no normal size for it; the script
    gives it the saved one, so a drag out works, and the window stays maximized meanwhile."""
    with sandbox(outputs=1) as sb:
        maximize_and_close(sb, "Alpha", 300, 200, 1000, 650)
        sb.open_app("org.example.alpha", "Alpha", maximized=True)
        check(sb.window("Alpha")["maximized"] == 3, "still maximized: %s" % sb.window("Alpha"))
        w = drag_out(sb, "Alpha", (900, 500))
        check(w["maximized"] == 0 and rect(w)[2:] == (1000, 650), "normal size after a drag out: %s" % w)


def s_app_opens_at_screen_size():
    """An app that stores its maximized size as its own (System Monitor does) reopens floating
    at screen size: the script maximizes it with its normal size to return to."""
    with sandbox(outputs=1) as sb:
        maximize_and_close(sb, "Alpha", 300, 200, 1000, 650)
        sb.open_app("org.example.alpha", "Alpha", size=(1920, 1044))
        check(sb.window("Alpha")["maximized"] == 3, "maximized: %s" % sb.window("Alpha"))
        w = drag_out(sb, "Alpha", (900, 500))
        check(w["maximized"] == 0 and rect(w)[2:] == (1000, 650), "normal size after a drag out: %s" % w)
        sb.restart_kwin()
        saved = sb.saved()["apps"]["org.example.alpha"]["w"][0]
        check(saved.get("max") is None and (saved["w"], saved["h"]) == (1000, 650), "saved at its normal size: %s" % saved)


def s_maximized_on_monitor_2():
    """Maximized on monitor 2, reopened with the pointer on monitor 1: maximized on monitor 2,
    and its normal geometry there."""
    with sandbox(outputs=2) as sb:
        maximize_and_close(sb, "Alpha", 2300, 200, 1000, 650)
        sb.pointer.move(400, 400)
        sb.open_app("org.example.alpha", "Alpha")
        w = sb.window("Alpha")
        check(w["maximized"] == 3 and w["output"] == "Virtual-1", "maximized on monitor 2: %s" % w)
        sb.probe("win('Alpha').setMaximize(false, false); return 1")
        sb.settle(0.6)
        check(rect(sb.window("Alpha")) == (2300, 200, 1000, 650), "its normal geometry there: %s" % (rect(sb.window("Alpha")),))


# ---- KWin's own mechanisms ---------------------------------------------------------

def rule(app_id, **fields):
    r = {"Description": "test rule", "wmclass": app_id, "wmclassmatch": "1"}
    r.update({k: str(v) for k, v in fields.items()})
    return r


def s_window_rule_apply_initially_wins():
    """A window rule that places the window initially is the user's explicit
    choice: the script must not override it."""
    with sandbox(outputs=1, rules=[rule("org.example.unrelated", size="300,300", sizerule=2),
                                   rule("org.example.ruled", position="100,100", positionrule=3)]) as sb:
        a = sb.open_app("org.example.ruled", "Ruled")
        check(rect(sb.window("Ruled"))[:2] == (100, 100), "precondition: the rule placed it: %s" % (rect(sb.window("Ruled")),))
        sb.set_geometry("Ruled", 900, 400, 700, 500)
        a.close()
        sb.open_app("org.example.ruled", "Ruled")
        w = sb.window("Ruled")
        check(rect(w)[:2] == (100, 100), "the rule's position kept, got %s" % (rect(w),))


def s_window_rule_force_no_fight():
    """A forced position rule: KWin refuses other positions. The script must
    end up not fighting it (the window stays at the forced position)."""
    with sandbox(outputs=1, rules=[rule("org.example.forced", position="150,150", positionrule=2)]) as sb:
        a = sb.open_app("org.example.forced", "Forced")
        check(rect(sb.window("Forced"))[:2] == (150, 150), "precondition: forced at 150,150")
        a.close()
        sb.open_app("org.example.forced", "Forced")
        sb.settle(1.5)
        check(rect(sb.window("Forced"))[:2] == (150, 150), "still at the forced position: %s" % (rect(sb.window("Forced")),))


def s_window_rule_remember_agrees():
    """A 'Remember' position rule is KWin restoring the window itself: both
    agree, and the script does not move the window."""
    with sandbox(outputs=1, rules=[rule("org.example.remembered", position="0,0", positionrule=4,
                                        size="800,536", sizerule=4)]) as sb:
        a = sb.open_app("org.example.remembered", "Remembered")
        sb.set_geometry("Remembered", 640, 300, 800, 536)
        a.close()
        sb.script_log()
        sb.open_app("org.example.remembered", "Remembered")
        w = sb.window("Remembered")
        log = sb.script_log()
        check(rect(w) == (640, 300, 800, 536), "KWin's remembered geometry: %s" % (rect(w),))
        check(not logged(log, "(moved)"), "the script did not move it: %s" % log)


def s_window_rule_title_condition():
    """A rule for one title (with a comma in it): that window is left to KWin, the app's other
    window restores."""
    with sandbox(outputs=1, rules=[rule("org.example.other", position="0,0", positionrule=2),
                                   rule("org.example.alpha", title="Pinned, notes", titlematch=1,
                                        position="100,100", positionrule=3)]) as sb:
        sb.open_app("org.example.alpha", "Pinned, notes")
        check(rect(sb.window("Pinned, notes"))[:2] == (100, 100), "precondition: the rule placed it")
        sb.open_app("org.example.alpha", "Work")
        move_to(sb, "Work", 900, 400)
        move_to(sb, "Pinned, notes", 500, 500)
        sb.restart_kwin()
        sb.open_app("org.example.alpha", "Pinned, notes")
        sb.open_app("org.example.alpha", "Work")
        check(rect(sb.window("Pinned, notes"))[:2] == (100, 100), "the rule's window: %s" % (rect(sb.window("Pinned, notes")),))
        check(rect(sb.window("Work"))[:2] == (900, 400), "the other window restored: %s" % (rect(sb.window("Work")),))


def s_window_rule_size_only():
    """A forced size rule: the window is left to KWin entirely."""
    with sandbox(outputs=1, rules=[rule("org.example.sized", size="700,450", sizerule=2)]) as sb:
        a = sb.open_app("org.example.sized", "Sized")
        move_to(sb, "Sized", 900, 400)
        a.close()
        sb.script_log()
        sb.open_app("org.example.sized", "Sized")
        log = sb.script_log()
        check(logged(log, "a KWin window rule places this window"), "left to KWin: %s" % log)
        check(not logged(log, "restored window"), "not restored: %s" % log)


def s_window_rule_regex_class():
    """A regular-expression rule as System Settings stores it (KConfig escaping)."""
    with sandbox(outputs=1, rules=[rule("^org\\.example\\.re", wmclassmatch=3, position="50,60", positionrule=2)]) as sb:
        a = sb.open_app("org.example.regex", "Regex")
        check(rect(sb.window("Regex"))[:2] == (50, 60), "precondition: KWin applied the rule")
        a.close()
        sb.open_app("org.example.regex", "Regex")
        check(logged(sb.script_log(), "leaving it to KWin"), "the script matched it too")


def s_window_rule_other_app_and_apply_now():
    """A rule for another app, and a one-time 'Apply now' rule, leave restores alone."""
    with sandbox(outputs=1, rules=[rule("org.example.other", position="0,0", positionrule=2),
                                   rule("org.example.alpha", position="0,0", positionrule=5)]) as sb:
        a = sb.open_app("org.example.alpha", "Alpha")
        move_to(sb, "Alpha", 900, 400)
        a.close()
        sb.open_app("org.example.alpha", "Alpha")
        check(rect(sb.window("Alpha"))[:2] == (900, 400), "restored: %s" % (rect(sb.window("Alpha")),))


def s_window_rule_changed_at_runtime():
    """Rules created or deleted while KWin runs apply to the next window, without a reload."""
    with sandbox(outputs=1) as sb:
        a = sb.open_app("org.example.alpha", "Alpha")
        move_to(sb, "Alpha", 900, 400)
        a.close()
        sb.change_rules([rule("org.example.alpha", position="100,100", positionrule=3)])
        a = sb.open_app("org.example.alpha", "Alpha")
        check(rect(sb.window("Alpha"))[:2] == (100, 100), "the new rule respected: %s" % (rect(sb.window("Alpha")),))
        move_to(sb, "Alpha", 700, 300)
        a.close()
        sb.change_rules([])
        sb.open_app("org.example.alpha", "Alpha")
        check(rect(sb.window("Alpha"))[:2] == (700, 300), "restores again once the rule is gone: %s" % (rect(sb.window("Alpha")),))


# ---- tiles -------------------------------------------------------------------------
# The quick tile that waits for a background window to get focus is covered by the unit
# tests only: KWin 6.7.5 activated the Qt test window even at FocusStealingPreventionLevel 4
# (it presents an activation token), so a background window can't be produced here.

def s_quick_tile_roundtrip():
    """Quick-tiled left and resized to 65%, closed (KWin resets the split),
    reopened: back in the left tile at 65%, and a drag out gives back the
    pre-tile size through KWin's own restore geometry."""
    with sandbox(outputs=1) as sb:
        a = sb.open_app("org.example.alpha", "Alpha")
        sb.set_geometry("Alpha", 300, 200, 1000, 650)
        sb.activate("Alpha")
        sb.probe("workspace.slotWindowQuickTileLeft(); return 1")
        sb.settle(0.5)
        check(sb.window("Alpha")["tile"]["quick"], "precondition: quick-tiled")
        sb.probe("win('Alpha').tile.relativeGeometry = {x: 0, y: 0, width: 0.65, height: 1}; return 1")
        sb.settle(0.5)
        check(near(rect(sb.window("Alpha"))[2:3], (1248,)), "precondition: resized tile %s" % (rect(sb.window("Alpha")),))
        a.close()
        sb.open_app("org.example.alpha", "Alpha")
        w = sb.window("Alpha")
        check(w["tile"] and w["tile"]["quick"], "back in a quick tile: %s" % w["tile"])
        check(abs(w["tile"]["rel"]["w"] - 0.65) < 0.01 and w["tile"]["rel"]["x"] == 0, "the left tile at 65%%: %s" % w["tile"])
        sb.drag(titlebar(w), (900, 500))
        w = sb.window("Alpha")
        check(w["tile"] is None, "dragged out of the tile")
        check(rect(w)[2:] == (1000, 650), "pre-tile size back: %s" % (rect(w),))


def s_custom_tile_roundtrip():
    """In the middle column of KWin's default Meta+T layout, closed and
    reopened: back in that tile; a drag out gives back the pre-tile size."""
    with sandbox(outputs=1) as sb:
        a = sb.open_app("org.example.alpha", "Alpha")
        sb.set_geometry("Alpha", 300, 200, 1000, 650)
        sb.probe("var w = win('Alpha'); workspace.rootTile(w.output, workspace.currentDesktop).tiles[1].manage(w); return 1")
        sb.settle(0.5)
        t = sb.window("Alpha")["tile"]
        check(t and not t["quick"] and t["rel"]["x"] == 0.25, "precondition: in the middle column: %s" % t)
        a.close()
        sb.open_app("org.example.alpha", "Alpha")
        w = sb.window("Alpha")
        check(w["tile"] and not w["tile"]["quick"] and w["tile"]["rel"]["x"] == 0.25, "back in the middle column: %s" % w["tile"])
        sb.drag(titlebar(w), (900, 500))
        # Custom tiles work in fractions: KWin's geometry can be off by a rounding error.
        check(near(rect(sb.window("Alpha"))[2:], (1000, 650), tol=1), "pre-tile size back: %s" % (rect(sb.window("Alpha")),))


def s_shared_quick_tile_keeps_its_size():
    """A window restored into a quick tile that already holds another window
    takes the tile's size; the window already there is not resized."""
    with sandbox(outputs=1) as sb:
        a = sb.open_app("org.example.wide", "Wide")
        sb.activate("Wide")
        sb.probe("workspace.slotWindowQuickTileLeft(); return 1")
        sb.settle(0.4)
        sb.probe("win('Wide').tile.relativeGeometry = {x: 0, y: 0, width: 0.6, height: 1}; return 1")
        sb.settle(0.4)
        a.close()
        sb.open_app("org.example.narrow", "Narrow")
        sb.activate("Narrow")
        sb.probe("workspace.slotWindowQuickTileLeft(); return 1")
        sb.settle(0.4)
        sb.probe("win('Narrow').tile.relativeGeometry = {x: 0, y: 0, width: 0.4, height: 1}; return 1")
        sb.settle(0.4)
        narrow = rect(sb.window("Narrow"))
        sb.open_app("org.example.wide", "Wide")
        w = sb.window("Wide")
        check(w["tile"] and w["tile"]["quick"], "joined the left tile: %s" % w["tile"])
        check(rect(sb.window("Narrow")) == narrow, "the window already there kept its size: %s" % (rect(sb.window("Narrow")),))
        check(abs(w["tile"]["rel"]["w"] - 0.4) < 0.01, "the tile kept its 40%%: %s" % w["tile"])


def s_quick_tile_on_monitor_2():
    """Quick-tiled left at 65% on monitor 2, reopened with the pointer on monitor 1: back in
    monitor 2's left tile at 65%."""
    with sandbox(outputs=2) as sb:
        a = sb.open_app("org.example.alpha", "Alpha")
        sb.set_geometry("Alpha", 2300, 200, 1000, 650)
        tile_left_at(sb, "Alpha", 0.65)
        check(sb.window("Alpha")["output"] == "Virtual-1", "precondition: on monitor 2")
        a.close()
        sb.pointer.move(400, 400)
        sb.open_app("org.example.alpha", "Alpha")
        sb.settle(1.0)
        w = sb.window("Alpha")
        check(w["output"] == "Virtual-1", "back on monitor 2: %s" % w)
        check(w["tile"] and w["tile"]["quick"] and abs(w["tile"]["rel"]["w"] - 0.65) < 0.01, "left tile at 65%%: %s" % w["tile"])


def due_while_hidden(sb, prepare, hide, show):
    """Alpha (as `prepare` leaves it) and Beta are saved together. Alpha reopens alone at another
    size, so it waits 10 s for Beta; `hide` hides it meanwhile, `show` brings it back after. Returns
    Alpha as it was saved and as it is once shown."""
    app = "org.example.hidden"
    a = sb.open_app(app, "Alpha")
    sb.set_geometry("Alpha", 100, 100, 900, 600)
    prepare()
    sb.settle(0.5)
    before = sb.window("Alpha")
    b = sb.open_app(app, "Beta")
    sb.set_geometry("Beta", 900, 300, 700, 500)
    a.proc.terminate()
    b.proc.terminate()
    sb.wait(lambda: sb.saved() and len(sb.saved()["apps"][app]["w"]) == 2, 5, "both saved")
    sb.script_log()
    sb.open_app(app, "Alpha", size=(640, 400), first_title="Starting", retitle_ms=4000)
    check(not logged(sb.script_log(), "restored window"), "precondition: waiting for its title")
    hide()
    sb.settle(12)
    show()
    sb.settle(1.5)
    return before, sb.window("Alpha")


def s_restored_while_hidden():
    """A restore due while the window is on another desktop or activity than the one shown, or
    minimized: KWin has suspended the app, which would never take its size (measured with Dolphin,
    Kate and Konsole). It gets its place and size once shown."""
    ways = {
        "desktop": ({"desktops": 2}, lambda sb: sb.go_to_desktop(2), lambda sb: sb.go_to_desktop(1)),
        "desktop, animated": ({"desktops": 2, "animations": True}, lambda sb: sb.go_to_desktop(2), lambda sb: sb.go_to_desktop(1)),
        "activity": ({"activities": 2}, lambda sb: sb.go_to_activity(2), lambda sb: sb.go_to_activity(1)),
        "minimized": ({}, lambda sb: sb.probe("win('Starting').minimized = true; return 1"), lambda sb: sb.probe("win('Alpha').minimized = false; return 1")),
    }
    for way, (config, hide, show) in ways.items():
        with sandbox(outputs=1, **config) as sb:
            before, after = due_while_hidden(sb, lambda: None, lambda: hide(sb), lambda: show(sb))
            check(rect(after) == rect(before) == (100, 100, 900, 600), "%s: %s" % (way, rect(after)))


def s_restored_while_hidden_maximized_or_tiled():
    """As above, for a maximized window (it came back maximized at its old size), one in a custom
    tile and one in a quick tile (it lost the tile)."""
    ways = {
        "maximized": lambda sb: sb.probe("win('Alpha').setMaximize(true, true); return 1"),
        "custom tile": lambda sb: sb.probe("var w = win('Alpha'); workspace.rootTile(w.output, workspace.currentDesktop).tiles[1].manage(w); return 1"),
        "quick tile": lambda sb: tile_left_at(sb, "Alpha", 0.65),
    }
    for config, other, back in (({"desktops": 2}, lambda sb: sb.go_to_desktop(2), lambda sb: sb.go_to_desktop(1)),
                                ({"activities": 2}, lambda sb: sb.go_to_activity(2), lambda sb: sb.go_to_activity(1))):
        for way, prepare in ways.items():
            with sandbox(outputs=1, **config) as sb:
                before, after = due_while_hidden(sb, lambda: prepare(sb), lambda: other(sb), lambda: back(sb))
                for key in ("maximized", "tile"):
                    check(after[key] == before[key], "%s, %s: %s %s, was %s" % (way, config, key, after[key], before[key]))
                check(near(rect(after), rect(before)), "%s, %s: %s, was %s" % (way, config, rect(after), rect(before)))


def s_opens_hidden_restored_at_once():
    """A window rule opens the window on a desktop that isn't shown: restored as it opens."""
    with sandbox(outputs=1, desktops=2, desktop_ids=["11111111-1111-1111-1111-111111111111", "22222222-2222-2222-2222-222222222222"]) as sb:
        a = sb.open_app("org.example.alpha", "Alpha")
        sb.set_geometry("Alpha", 100, 100, 900, 600)
        a.close()
        sb.change_rules([{"Description": "to desktop 2", "wmclass": "org.example.alpha", "wmclassmatch": "1",
                          "desktops": "22222222-2222-2222-2222-222222222222", "desktopsrule": "2"}])
        sb.open_app("org.example.alpha", "Alpha", size=(640, 400))
        w = sb.window("Alpha")
        check(w["desktops"] == [2], "precondition: on desktop 2, %s" % w["desktops"])
        check(rect(w) == (100, 100, 900, 600), "restored while hidden: %s" % (rect(w),))


def s_opens_minimized_quick_tiled_once_back():
    """Closed in a quick tile, opened minimized (a window rule): KWin tiles the active window only,
    so it goes into the tile once it is brought back, however late."""
    with sandbox(outputs=1) as sb:
        a = sb.open_app("org.example.alpha", "Alpha")
        tile_left_at(sb, "Alpha", 0.5)
        before = sb.window("Alpha")
        a.close()
        sb.change_rules([{"Description": "minimized at first", "wmclass": "org.example.alpha", "wmclassmatch": "1",
                          "minimize": "true", "minimizerule": "3"}])
        sb.open_app("org.example.alpha", "Alpha", size=(640, 400))
        sb.settle(12)
        state = "return [win('Alpha').minimized, !!win('Alpha').tile]"
        check(sb.probe(state)["result"] == [True, False], "precondition: minimized, not tiled yet")
        sb.probe("win('Alpha').minimized = false; return 1")
        sb.settle(0.3)
        sb.activate("Alpha")
        sb.settle(0.8)
        w = sb.window("Alpha")
        check(w["tile"] and w["tile"]["quick"] and near(rect(w), rect(before)), "in its tile: %s, was %s" % (w, rect(before)))


ON_1, ON_2 = (100, 100, 900, 600), (900, 350, 800, 500)


def on_both_activities(sb, app):
    """One on activity 1 at ON_1, Two on activity 2 at ON_2. Returns both apps."""
    apps = []
    for number, title, place in ((1, "One", ON_1), (2, "Two", ON_2)):
        sb.go_to_activity(number)
        apps.append(sb.open_app(app, title, size=client_size((0, 0) + place[2:])))
        sb.set_geometry(title, *place)
        check(sb.window(title)["activities"] == [sb.activities[number - 1]], "precondition: %s on activity %d" % (title, number))
    return apps


def s_activity_open_beside_other_activity():
    """An app open on one activity and opened on another on the same monitor: a first window
    there, restored, as on another desktop."""
    app = "org.example.alpha"
    with sandbox(outputs=1, activities=2) as sb:
        a = sb.open_app(app, "Alpha")
        sb.set_geometry("Alpha", *ON_1)
        a.close()
        sb.settle(2)
        sb.open_app(app, "Other")
        sb.set_geometry("Other", *ON_2)
        sb.go_to_activity(2)
        sb.open_app(app, "Alpha", size=(640, 400))
        check(rect(sb.window("Alpha")) == ON_1, "restored on activity 2: %s" % (rect(sb.window("Alpha")),))
        check(rect(sb.window("Other")) == ON_2, "the other stays: %s" % (rect(sb.window("Other")),))


def s_activity_close_is_saved():
    """Closed on one activity while the app is open on another on the same monitor: saved then."""
    app = "org.example.alpha"
    with sandbox(outputs=1, activities=2) as sb:
        one, two = on_both_activities(sb, app)
        two.close()
        sb.wait(lambda: sb.saved() and "Two" in [x["c"] for x in sb.saved()["apps"].get(app, {"w": []})["w"]], 4, "Two saved")
        sb.open_app(app, "Two", size=(640, 400))
        check(rect(sb.window("Two")) == ON_2, "reopened there: %s" % (rect(sb.window("Two")),))


def s_activity_sent_away():
    """The app's only window sent to another activity: it stays where it is, and the app's next
    window on the first activity is restored."""
    app = "org.example.alpha"
    with sandbox(outputs=1, activities=2) as sb:
        a = sb.open_app(app, "Alpha")
        sb.set_geometry("Alpha", *ON_1)
        a.close()
        sb.settle(2)
        sb.open_app(app, "Alpha")
        sb.probe("win('Alpha').activities = [%r]; return 1" % sb.activities[1])
        sb.settle(0.5)
        check(sb.window("Alpha")["activities"] == [sb.activities[1]] and rect(sb.window("Alpha")) == ON_1, "sent, not moved: %s" % sb.window("Alpha"))
        sb.open_app(app, "Next", size=(640, 400))
        check(rect(sb.window("Next")) == ON_1, "restored on activity 1: %s" % (rect(sb.window("Next")),))


def s_activity_logout():
    """A logout with an app's windows on two activities of one desktop: both are saved, and come
    back at the next login. With one layout for both activities, and one each."""
    for per_activity in ("false", "true"):
        activity_logout(per_activity)


def activity_logout(per_activity):
    app = "org.example.alpha"
    with sandbox(outputs=1, activities=2, script_config={"perActivity": per_activity}) as sb:
        on_both_activities(sb, app)
        sb.restart_kwin()
        saved = sb.saved()["apps"][app]["d"]
        check(sorted({x["c"] for layout in saved.values() for x in layout["w"]}) == ["One", "Two"], "both saved: %s" % saved)
        check(len(saved) == (2 if per_activity == "true" else 1), "layouts: %s" % list(saved))
        for number, title, place in ((1, "One", ON_1), (2, "Two", ON_2)):
            sb.go_to_activity(number)
            sb.open_app(app, title, size=client_size((0, 0) + place[2:]))
            check(rect(sb.window(title)) == place, "%s: %s" % (title, rect(sb.window(title))))


def s_activity_removed():
    """An activity added or removed while windows are open moves none of them, and they are saved
    when they close."""
    app = "org.example.alpha"
    with sandbox(outputs=1, activities=2) as sb:
        one, two = on_both_activities(sb, app)
        sb.go_to_activity(1)
        sb.activity_service("AddActivity", "Third")
        sb.settle(0.5)
        sb.activity_service("RemoveActivity", sb.activities[1])
        sb.settle(1)
        check(sb.window("Two")["activities"] == [], "precondition: Two on all activities")
        check((rect(sb.window("One")), rect(sb.window("Two"))) == (ON_1, ON_2), "not moved")
        one.proc.terminate()
        two.proc.terminate()
        titles = lambda: {x["c"] for layout in ((sb.saved() or {"apps": {}})["apps"].get(app) or {"d": {}})["d"].values() for x in layout["w"]}
        sb.wait(lambda: titles() == {"One", "Two"}, 5, "both saved")


def s_activity_tile_after_maximize():
    """Maximized from a tile, sent to another activity, restored: back in the tile, which is the
    desktop's on every activity."""
    with sandbox(outputs=1, activities=2) as sb:
        sb.open_app("org.example.alpha", "Alpha")
        tile_left_at(sb, "Alpha", 0.65)
        tiled = rect(sb.window("Alpha"))
        sb.probe("win('Alpha').setMaximize(true, true); return 1")
        sb.settle(0.8)
        sb.probe("win('Alpha').activities = [%r]; return 1" % sb.activities[1])
        sb.go_to_activity(2)
        sb.probe("win('Alpha').setMaximize(false, false); return 1")
        sb.settle(0.8)
        w = sb.window("Alpha")
        check(w["tile"] and near(rect(w), tiled), "back in the tile: %s %s, was %s" % (w["tile"], rect(w), tiled))


def s_activities_closed_apart():
    """Closed on activity 2, a minute later on 1 (which must not replace 2's layout): each comes
    back in its own place, also when it opens on 2 first."""
    app = "org.example.alpha"
    with sandbox(outputs=1, activities=2) as sb:
        one, two = on_both_activities(sb, app)
        two.close()
        sb.settle(2.5)
        one.close()
        sb.settle(2)
        for number, title, place in ((2, "Two", ON_2), (1, "One", ON_1)):
            sb.go_to_activity(number)
            sb.open_app(app, title, size=(640, 400))
            check(rect(sb.window(title)) == place, "%s: %s" % (title, rect(sb.window(title))))


def s_activities_alike_after_login():
    """Windows alike in title and size, one on each activity, after a login: each in its own
    place, also when the second one's opens first."""
    app, size = "org.example.alpha", (800, 500)
    places = {1: (100, 100, 800, 536), 2: (900, 350, 800, 536)}
    active = "var w = workspace.activeWindow; "
    with sandbox(outputs=1, activities=2) as sb:
        def open_on(number):
            sb.go_to_activity(number)
            sb.open_app(app, "Same", size=size)
            found = sb.probe(active + "return {on: w.activities.slice(), geo: g(w.frameGeometry)}")["result"]
            check(found["on"] == [sb.activities[number - 1]], "precondition: the window opened on activity %d is active" % number)
            return rect(found)
        for number, (x, y, w, h) in places.items():
            open_on(number)
            sb.probe(active + "w.frameGeometry = {x: %d, y: %d, width: %d, height: %d}; return 1" % (x, y, w, h))
            sb.settle(0.4)
        sb.restart_kwin()
        for number in (2, 1):
            at = open_on(number)
            check(at == places[number], "activity %d: %s" % (number, at))


def go_to(sb, desktop, activity):
    """The desktop last: KWin shows the one last shown on an activity when switching to it."""
    sb.go_to_activity(activity)
    sb.go_to_desktop(desktop)


def s_per_desktop_and_activity_login():
    """Both settings on, across a login: a layout for each desktop on each activity."""
    app = "org.example.alpha"
    places = {(d, a): (100 * d, 100 + 250 * (a - 1), 700 + 50 * d, 436 + 30 * a) for d in (1, 2) for a in (1, 2)}
    with sandbox(outputs=1, desktops=2, activities=2, script_config=PER_DESKTOP) as sb:
        for (d, a), place in places.items():
            go_to(sb, d, a)
            title = "Doc %d%d" % (d, a)
            sb.open_app(app, title)
            sb.set_geometry(title, *place)
        sb.restart_kwin()
        check(len(sb.saved()["apps"][app]["d"]) == 4, "a layout each: %s" % list(sb.saved()["apps"][app]["d"]))
        for (d, a), place in reversed(places.items()):
            go_to(sb, d, a)
            title = "Doc %d%d" % (d, a)
            sb.open_app(app, title, size=client_size(place))
            w = sb.window(title)
            check((w["desktops"], w["activities"]) == ([d], [sb.activities[a - 1]]), "precondition: %s opens there, %s" % (title, w))
            check(rect(sb.window(title)) == place, "%s: %s, was %s" % (title, rect(sb.window(title)), place))


PLACEMENTS = ("Smart", "Maximizing", "Random", "Centered", "ZeroCornered", "UnderMouse")


def s_window_placements():
    """Every KWin window placement (System Settings, Window Behavior): nothing saved, KWin's
    placement stays; saved floating, restored, also at a login. Maximizing opens every window
    maximized."""
    app, place = "org.example.alpha", (137, 211, 900, 600)
    for placement in PLACEMENTS:
        with sandbox(outputs=1, windows_config={"Placement": placement}) as sb:
            a = sb.open_app(app, "Alpha", size=(640, 400))
            w = sb.window("Alpha")
            check(w["maximized"] == (3 if placement == "Maximizing" else 0), "%s, nothing saved: %s" % (placement, w))
            sb.probe("win('Alpha').setMaximize(false, false); return 1")
            sb.settle(0.5)
            sb.set_geometry("Alpha", *place)
            a.close()
            sb.wait(lambda: sb.saved() and app in sb.saved()["apps"], 4, "saved")
            sb.open_app(app, "Alpha", size=(640, 400))
            w = sb.window("Alpha")
            check(rect(w) == place and not w["maximized"], "%s: %s" % (placement, w))
            sb.restart_kwin()
            sb.open_app(app, "Alpha", size=(640, 400))
            w = sb.window("Alpha")
            check(rect(w) == place and not w["maximized"], "%s, after a login: %s" % (placement, w))


def s_placed_maximized():
    """KWin's placement Maximizing: a window saved in a custom or quick tile, or on monitor 2,
    goes back there; one saved maximized stays so and un-maximizes to its normal size."""
    app, place = "org.example.alpha", (2137, 211, 900, 600)
    ways = {
        "monitor 2": lambda sb: None,
        "maximized": lambda sb: sb.probe("win('Alpha').setMaximize(true, true); return 1"),
        "custom tile": lambda sb: sb.probe("var w = win('Alpha'); workspace.rootTile(w.output, workspace.currentDesktop).tiles[1].manage(w); return 1"),
        "quick tile": lambda sb: tile_left_at(sb, "Alpha", 0.6),
    }
    for way, prepare in ways.items():
        with sandbox(outputs=2, windows_config={"Placement": "Maximizing"}) as sb:
            sb.pointer.move(500, 500)
            a = sb.open_app(app, "Alpha", size=(640, 400))
            sb.probe("win('Alpha').setMaximize(false, false); return 1")
            sb.settle(0.5)
            sb.set_geometry("Alpha", *place)
            prepare(sb)
            sb.settle(0.6)
            before = sb.window("Alpha")
            a.close()
            sb.wait(lambda: sb.saved() and app in sb.saved()["apps"], 4, "saved")
            sb.open_app(app, "Alpha", size=(640, 400), settle=1.5)
            w = sb.window("Alpha")
            check(near(rect(w), rect(before)) and all(w[k] == before[k] for k in ("maximized", "tile", "output")), "%s: %s, was %s" % (way, w, before))
            if way != "monitor 2":
                sb.probe("var w = win('Alpha'); if (w.tile) w.tile = null; else w.setMaximize(false, false); return 1")
                sb.settle(0.6)
                check(rect(sb.window("Alpha")) == place, "%s, its normal size after: %s" % (way, rect(sb.window("Alpha"))))


def s_app_opens_maximized_with_other_placement():
    """With another placement, a window its app opens maximized is left so, as before."""
    with sandbox(outputs=1, windows_config={"Placement": "Centered"}) as sb:
        a = sb.open_app("org.example.alpha", "Alpha")
        sb.set_geometry("Alpha", 137, 211, 900, 600)
        a.close()
        sb.settle(2)
        sb.open_app("org.example.alpha", "Alpha", maximized=True)
        check(sb.window("Alpha")["maximized"] == 3, "left maximized: %s" % sb.window("Alpha"))


def s_save_never_filled_two_monitors():
    """A browser window tiled on each monitor, the one on monitor 1 closed alone, then the other:
    the browser reopens only the second, first titled "Mozilla Firefox". It is back in its tile
    on monitor 2 as soon as it has its title, not when the restore gives up waiting (10 s)."""
    app = "org.example.firefox"
    with sandbox(outputs=2) as sb:
        alone = sb.open_app(app, "Weather report — Mozilla Firefox")
        tile_left_at(sb, "Weather report — Mozilla Firefox", 0.5)
        last = sb.open_app(app, "Release notes — Mozilla Firefox")
        sb.set_geometry("Release notes — Mozilla Firefox", 2300, 200, 1000, 650)
        tile_left_at(sb, "Release notes — Mozilla Firefox", 0.5)
        check(sb.window("Release notes — Mozilla Firefox")["output"] == "Virtual-1", "precondition: on monitor 2")
        alone.close()
        last.close()
        check(len(sb.saved()["apps"][app]["w"]) == 2, "precondition: a save on each monitor: %s" % sb.saved()["apps"][app])
        sb.pointer.move(400, 400)
        sb.open_app(app, "Release notes — Mozilla Firefox", size=(1200, 800), first_title="Mozilla Firefox", settle=0)

        def in_tile():
            w = sb.window("Release notes — Mozilla Firefox")
            return w and w["output"] == "Virtual-1" and w["tile"] and w["tile"]["quick"]
        sb.wait(in_tile, 3, "the window in its tile on monitor 2")


def two_browser_windows(sb, app, first="Weather report — Mozilla Firefox"):
    """Two windows of different sizes, closed together, "Release notes" last."""
    a = sb.open_app(app, first)
    sb.set_geometry(first, 100, 100, 900, 600)
    last = sb.open_app(app, "Release notes — Mozilla Firefox")
    sb.set_geometry("Release notes — Mozilla Firefox", 1000, 300, 800, 500)
    a.close()
    last.close()
    check(len(sb.saved()["apps"][app]["w"]) == 2, "precondition: both saved")


def s_reopened_at_last_closed_size():
    """Both reopen at the size of the last one closed, titled "Mozilla Firefox" at first."""
    app = "org.example.firefox"
    with sandbox(outputs=1) as sb:
        two_browser_windows(sb, app)
        size = client_size((0, 0, 800, 500))
        sb.open_app(app, "Weather report — Mozilla Firefox", size=size, first_title="Mozilla Firefox", settle=0.1)
        sb.open_app(app, "Release notes — Mozilla Firefox", size=size, first_title="Mozilla Firefox")
        sb.settle(11)
        got = [rect(sb.window(t + " — Mozilla Firefox")) for t in ("Weather report", "Release notes")]
        check(got == [(100, 100, 900, 600), (1000, 300, 800, 500)], "each in its own place: %s" % got)


def s_one_reopened_at_the_others_size():
    """Only the first one closed reopens, at the size of the last one closed."""
    app = "org.example.firefox"
    with sandbox(outputs=1) as sb:
        two_browser_windows(sb, app)
        sb.open_app(app, "Weather report — Mozilla Firefox", size=client_size((0, 0, 800, 500)), first_title="Mozilla Firefox")
        sb.settle(11)
        got = rect(sb.window("Weather report — Mozilla Firefox"))
        check(got == (100, 100, 900, 600), "in its own place: %s" % (got,))


def s_opening_title_of_a_save():
    """A saved window has the title the browser opens with: the window reopened waits for its own
    title, not taking that save, and is then placed at once."""
    app = "org.example.firefox"
    with sandbox(outputs=1) as sb:
        two_browser_windows(sb, app, first="Mozilla Firefox")
        sb.open_app(app, "Release notes — Mozilla Firefox", size=(1200, 800), first_title="Mozilla Firefox", settle=0)

        def in_place():
            w = sb.window("Release notes — Mozilla Firefox")
            return w and rect(w) == (1000, 300, 800, 500)
        sb.wait(in_place, 3, "the window in its own place")


SIGN_IN, INBOX = "Sign in — Mozilla Firefox", "Inbox — Mozilla Firefox"


def two_maximized_windows(sb, app, sign_in=(100, 100, 900, 600)):
    """"Sign in" and "Inbox" (on monitor 2), both maximized, closed together, "Inbox" last."""
    windows = []
    for title, place in ((SIGN_IN, sign_in), (INBOX, (2300, 200, 1000, 650))):
        windows.append(sb.open_app(app, title))
        sb.set_geometry(title, *place)
        sb.probe("win(%s).setMaximize(true, true); return 1" % json.dumps(title))
        sb.settle(0.5)
    for w in windows:
        w.close()
    check([x.get("max") for x in sb.saved()["apps"][app]["w"]] == [3, 3], "precondition: both saved maximized")
    sb.pointer.move(400, 400)


def s_maximized_by_a_title_on_the_way():
    """Of two windows saved maximized, only "Inbox" reopens, maximized, titled "Mozilla Firefox" and
    then "Sign in" at first. It is back on monitor 2 as soon as it has its own title, before the
    restore gives up waiting (10 s), and stays there, un-maximizing to its own normal size."""
    app = "org.example.firefox"
    for via in (None, SIGN_IN):
        with sandbox(outputs=2) as sb:
            two_maximized_windows(sb, app)
            sb.open_app(app, INBOX, size=(1200, 800), maximized=True, first_title="Mozilla Firefox", via=via, retitle_ms=700, settle=0)
            if via:
                sb.wait(lambda: sb.window(via), 3, "its title on the way")
                sb.settle(0.4)
                check(sb.window(via)["output"] == "Virtual-0", "by the title on the way: %s" % sb.window(via))

            def in_place():
                w = sb.window(INBOX)
                return w and w["output"] == "Virtual-1" and w["maximized"] == 3
            sb.wait(in_place, 3, "the window maximized on monitor 2")
            sb.settle(11)
            check(in_place(), "still there once the restore is over: %s" % sb.window(INBOX))
            sb.probe("win(%s).setMaximize(false, false); return 1" % json.dumps(INBOX))
            sb.settle(0.6)
            check(rect(sb.window(INBOX)) == (2300, 200, 1000, 650), "its normal size after: %s" % (rect(sb.window(INBOX)),))


def s_maximized_by_its_title_then_taken():
    """Placed on monitor 2 by its title, then un-maximized, or sent to monitor 1 with KWin's "Window
    to next screen": another saved window's title (monitor 2 too) doesn't move it again."""
    app = "org.example.firefox"
    for take in ("workspace.slotWindowToNextScreen()", "win(%s).setMaximize(false, false)" % json.dumps(INBOX)):
        with sandbox(outputs=2) as sb:
            two_maximized_windows(sb, app, sign_in=(2100, 100, 900, 600))
            sb.open_app(app, SIGN_IN, size=(1200, 800), maximized=True, first_title="Mozilla Firefox", via=INBOX, retitle_ms=2500, settle=0)
            sb.wait(lambda: sb.window(INBOX) and sb.window(INBOX)["output"] == "Virtual-1", 4, "placed by its title")
            sb.settle(0.4)
            sb.activate(INBOX)
            sb.probe(take + "; return 1")
            sb.settle(0.6)
            before = sb.window(INBOX)
            check(before and (before["output"] == "Virtual-0" or not before["maximized"]), "precondition, taken: %s" % before)
            sb.wait(lambda: sb.window(SIGN_IN), 4, "the other title")
            sb.settle(11)
            after = sb.window(SIGN_IN)
            check(all(after[k] == before[k] for k in ("geo", "maximized", "output")), "%s: %s, was %s" % (take, after, before))


def s_tiled_sent_to_other_monitor():
    """Quick-tiled left on monitor 1, sent to monitor 2 with KWin's "Window to next screen":
    reopened, it is tiled left on monitor 2, and a drag out gives back its pre-tile size."""
    with sandbox(outputs=2) as sb:
        a = sb.open_app("org.example.alpha", "Alpha")
        sb.set_geometry("Alpha", 300, 200, 1000, 650)
        sb.activate("Alpha")
        sb.probe("workspace.slotWindowQuickTileLeft(); return 1")
        sb.settle(0.4)
        sb.probe("workspace.slotWindowToNextScreen(); return 1")
        sb.settle(0.6)
        w = sb.window("Alpha")
        check(w["output"] == "Virtual-1" and w["tile"] and w["tile"]["rel"]["x"] == 0,
              "precondition: KWin re-tiled it on monitor 2: %s" % w)
        a.close()
        sb.pointer.move(400, 400)
        sb.open_app("org.example.alpha", "Alpha")
        sb.settle(0.5)
        w = sb.window("Alpha")
        check(w["output"] == "Virtual-1" and w["tile"] and w["tile"]["rel"]["x"] == 0,
              "tiled left on monitor 2: %s on %s" % (w["tile"], w["output"]))
        sb.drag(titlebar(w), (2600, 500))
        check(near(rect(sb.window("Alpha"))[2:], (1000, 650), tol=1), "pre-tile size back: %s" % (rect(sb.window("Alpha")),))


def s_quick_tiled_window_on_unplugged_monitor():
    """Quick-tiled left at 65% on monitor 2; monitor 2 unplugged (KWin moves it into monitor
    1's left tile); closed there; monitor 2 back; reopened: in monitor 2's left tile at 65%."""
    with sandbox(outputs=2) as sb:
        sb.open_app("org.example.kept", "Kept")
        sb.set_geometry("Kept", 2500, 600, 600, 400)
        a = sb.open_app("org.example.alpha", "Alpha")
        sb.set_geometry("Alpha", 2300, 200, 1000, 650)
        tile_left_at(sb, "Alpha", 0.65)
        sb.layout(**{"Virtual-1": {"enabled": False}})
        check(sb.window("Alpha")["output"] == "Virtual-0", "precondition: KWin moved it to monitor 1")
        a.close()
        sb.layout(**{"Virtual-1": {"enabled": True}})
        sb.pointer.move(400, 400)
        sb.open_app("org.example.alpha", "Alpha")
        sb.settle(1.0)
        w = sb.window("Alpha")
        check(w["output"] == "Virtual-1", "back on monitor 2: %s" % w)
        check(w["tile"] and w["tile"]["quick"] and abs(w["tile"]["rel"]["w"] - 0.65) < 0.01, "left tile at 65%%: %s" % w["tile"])


def tile_left_maximize_and_close(sb):
    """Alpha at 300,200 1000x650, quick-tiled left, maximized (KWin untiles it), closed."""
    a = sb.open_app("org.example.alpha", "Alpha")
    sb.set_geometry("Alpha", 300, 200, 1000, 650)
    sb.activate("Alpha")
    sb.probe("workspace.slotWindowQuickTileLeft(); return 1")
    sb.settle(0.4)
    sb.probe("win('Alpha').setMaximize(true, true); return 1")
    sb.settle(0.5)
    w = sb.window("Alpha")
    check(w["maximized"] == 3 and w["tile"] is None, "precondition: KWin untiled it to maximize it: %s" % w)
    a.close()


def s_tiled_then_maximized():
    """Tiled, then maximized (KWin untiles it), then closed, with "back to the tile after a
    maximize" off: it reopens maximized, not tiled, and unmaximizing gives back its geometry
    from before it was tiled."""
    with sandbox(outputs=1, script_config={"restoreMaximizedTile": "false"}) as sb:
        tile_left_maximize_and_close(sb)
        sb.open_app("org.example.alpha", "Alpha")
        sb.settle(0.5)
        w = sb.window("Alpha")
        check(w["tile"] is None and w["maximized"] == 3, "maximized, not tiled: %s" % w)
        sb.probe("win('Alpha').setMaximize(false, false); return 1")
        sb.settle(0.6)
        check(rect(sb.window("Alpha")) == (300, 200, 1000, 650), "normal geometry: %s" % (rect(sb.window("Alpha")),))


def s_maximized_from_tile_relaunch():
    """Tiled, then maximized, then closed: it reopens maximized, and unmaximizing puts it back
    into its tile; taken out of the tile, it gets back its geometry from before it was tiled."""
    with sandbox(outputs=1) as sb:
        tile_left_maximize_and_close(sb)
        saved = sb.saved()["apps"]["org.example.alpha"]["w"][0]
        check(saved.get("max") == 3 and saved.get("mt", {}).get("k") == "q" and saved["mt"].get("i") == 0,
              "saved maximized with the tile behind it: %s" % saved)
        sb.open_app("org.example.alpha", "Alpha")
        sb.settle(0.5)
        w = sb.window("Alpha")
        check(w["tile"] is None and w["maximized"] == 3, "maximized: %s" % w)
        sb.probe("win('Alpha').setMaximize(false, false); return 1")
        sb.settle(0.6)
        w = sb.window("Alpha")
        check(w["tile"] and w["tile"]["quick"] and rect(w) == (0, 0, 960, 1080), "back in its left tile: %s" % w)
        # Out of the tile without a drag: KWin's restore geometry is the floating one.
        sb.probe("var x = win('Alpha'); x.tile.unmanage(x); return 1")
        sb.settle(0.6)
        check(rect(sb.window("Alpha")) == (300, 200, 1000, 650), "floating geometry: %s" % (rect(sb.window("Alpha")),))


# ---- back to the tile after a maximize ---------------------------------------------
# Sizes the app takes (Sandbox.resizes) are client sizes: the frame minus Breeze's 36 px title
# bar. Alpha floats at 300,200 1000x650 (client 1000x614); the left quick tile is 0,0 960x1080
# (client 960x1044); maximized, it is 1920x1044.

FLOATING = (300, 200, 1000, 650)
FLOATING_SIZE = (1000, 614)
LEFT_TILE = (0, 0, 960, 1080)
TILE_SIZE = (960, 1044)
MAXIMIZED_SIZE = (1920, 1044)


def client_size(r):
    """The app's size for a frame rect."""
    return (round(r[2]), round(r[3]) - 36)


def wait_logged(sb, text, timeout=3):
    """Wait for the script to log `text`. Lines logged before the previous script_log() call
    don't count."""
    seen = []

    def found():
        seen.extend(sb.script_log())
        return logged(seen, text)
    sb.wait(found, timeout, "the script to log %r" % text)


def maximize_by_double_click(sb, title, swap=True):
    """Double-click the title bar of a tiled window: KWin maximizes it and drops the tile. With
    `swap`, waits for the script to make the tile the restore target (Wayland windows only)."""
    sb.script_log()
    sb.double_click_titlebar(title)
    sb.wait(lambda: sb.window(title)["maximized"] == 3, 3, "the maximize of " + title)
    if swap:
        wait_logged(sb, "restore target is its tile while maximized")
    sb.settle(0.3)
    w = sb.window(title)
    check(w["maximized"] == 3 and w["tile"] is None, "precondition: KWin maximized it out of its tile: %s" % w)


def alpha_in_left_tile(sb, x11=False):
    """Alpha at its floating geometry, quick-tiled left (Meta+Left), logging its sizes."""
    a = sb.open_app("org.example.alpha", "Alpha", log_resizes=True, x11=x11)
    sb.set_geometry("Alpha", *FLOATING)
    sb.activate("Alpha")
    sb.probe("workspace.slotWindowQuickTileLeft(); return 1")
    sb.settle(0.5)
    w = sb.window("Alpha")
    check(w["tile"] and w["tile"]["quick"] and rect(w) == LEFT_TILE, "precondition: in the left tile: %s" % w)
    return a


def restored_into(sb, title, before, tile_rect, what):
    """The window, back in a tile at `tile_rect`, took that tile's size only from the restore on:
    never its floating size. `before`: the count of its sizes before the restore."""
    sb.wait(lambda: sb.window(title)["tile"] is not None, 3, "%s: %s back in a tile" % (what, title))
    sb.settle(0.4)
    w = sb.window(title)
    sizes = sb.resizes(title)[before:]
    check(w["maximized"] == 0 and rect(w) == tile_rect, "%s: back in the tile at %s: %s" % (what, tile_rect, w))
    check(sizes and sizes[-1] == client_size(tile_rect), "%s: the app ends at the tile's size: %s" % (what, sizes))
    check(FLOATING_SIZE not in sizes, "%s: no frame at the floating size: %s" % (what, sizes))
    return sizes


def dragged_out_floating(sb, title, to=(900, 500)):
    """Drag a tiled window out of its tile: it gets its floating size back. Returns the sizes the
    app took from the drag on."""
    before = len(sb.resizes(title))
    sb.drag(titlebar(sb.window(title)), to)
    sb.settle(0.4)
    w = sb.window(title)
    sizes = sb.resizes(title)[before:]
    check(w["tile"] is None and w["maximized"] == 0 and rect(w)[2:] == FLOATING[2:],
          "dragged out of the tile at its floating size: %s" % w)
    check(sizes and sizes[-1] == FLOATING_SIZE, "the app ends at the floating size after the drag out: %s" % sizes)
    return sizes


def s_max_from_tile_double_click():
    """Quick-tiled left, maximized and restored by title-bar double-clicks: back in the left
    tile, and the app never gets its floating size on the way; then a drag out of the tile gives
    the floating size."""
    with sandbox(outputs=1) as sb:
        alpha_in_left_tile(sb)
        maximize_by_double_click(sb, "Alpha")
        before = len(sb.resizes("Alpha"))
        sb.double_click_titlebar("Alpha")
        restored_into(sb, "Alpha", before, LEFT_TILE, "double-click restore")
        dragged_out_floating(sb, "Alpha")


def s_max_from_tile_shortcut():
    """Quick-tiled left, maximized and restored by KWin's maximize shortcut: back in the left
    tile, never at its floating size."""
    with sandbox(outputs=1) as sb:
        alpha_in_left_tile(sb)
        sb.script_log()
        sb.probe("workspace.slotWindowMaximize(); return 1")
        sb.wait(lambda: sb.window("Alpha")["maximized"] == 3, 3, "the maximize")
        wait_logged(sb, "restore target is its tile while maximized")
        sb.settle(0.3)
        before = len(sb.resizes("Alpha"))
        sb.probe("workspace.slotWindowMaximize(); return 1")
        restored_into(sb, "Alpha", before, LEFT_TILE, "shortcut restore")


def dragged_down_floating(sb, how, start=None):
    """Alpha maximized from the left tile, dragged 300 px right and 400 px down by
    `how(start, end)`, from `start` (its title bar by default): it comes out at its floating
    size, never at the tile's size, never maximized again."""
    alpha_in_left_tile(sb)
    maximize_by_double_click(sb, "Alpha")
    before = len(sb.resizes("Alpha"))
    start = start or titlebar(sb.window("Alpha"))
    how(start, (start[0] + 300, start[1] + 400))
    sb.settle(0.5)
    w = sb.window("Alpha")
    sizes = sb.resizes("Alpha")[before:]
    check(w["maximized"] == 0 and w["tile"] is None and rect(w)[2:] == FLOATING[2:],
          "out of the maximize at its floating size, not tiled: %s" % w)
    check(sizes and sizes[-1] == FLOATING_SIZE, "the app ends at the floating size: %s" % sizes)
    check(not any(s[0] == TILE_SIZE[0] for s in sizes), "no frame at the tile's width: %s" % sizes)
    check(MAXIMIZED_SIZE not in sizes, "never maximized again: %s" % sizes)
    return sizes


def s_max_from_tile_drag_down():
    """Maximized from the left tile, dragged down off the top (a gentle drag): out at the
    floating size, as KWin does for any maximized window."""
    with sandbox(outputs=1) as sb:
        dragged_down_floating(sb, sb.drag)


def s_max_from_tile_fast_drag_down():
    """As s_max_from_tile_drag_down, with a fast drag: KWin takes the window out of the maximize
    in the event that starts the move, before the script's swap back."""
    with sandbox(outputs=1) as sb:
        dragged_down_floating(sb, sb.fast_drag)


def s_max_from_tile_meta_drag_down():
    """As s_max_from_tile_drag_down, with a Meta+drag from inside the window, which starts the
    move on the press."""
    with sandbox(outputs=1) as sb:
        dragged_down_floating(sb, sb.meta_drag, start=(960, 540))


def s_max_from_custom_tile():
    """In the middle column of KWin's default Meta+T layout (padding 4), maximized and restored
    by title-bar double-clicks: back in that tile, never at its floating size."""
    with sandbox(outputs=1) as sb:
        sb.open_app("org.example.alpha", "Alpha", log_resizes=True)
        sb.set_geometry("Alpha", *FLOATING)
        sb.probe("var w = win('Alpha'); workspace.rootTile(w.output, workspace.currentDesktop).tiles[1].manage(w); return 1")
        sb.settle(0.5)
        w = sb.window("Alpha")
        check(w["tile"] and not w["tile"]["quick"] and w["tile"]["rel"]["x"] == 0.25, "precondition: in the middle column: %s" % w)
        tile_rect = tuple(round(v) for v in rect(w))
        sb.activate("Alpha")
        maximize_by_double_click(sb, "Alpha")
        before = len(sb.resizes("Alpha"))
        sb.double_click_titlebar("Alpha")
        restored_into(sb, "Alpha", before, tile_rect, "double-click restore")
        w = sb.window("Alpha")
        check(not w["tile"]["quick"] and w["tile"]["rel"]["x"] == 0.25, "the middle column: %s" % w["tile"])


def close_maximized_from_left_tile(sb):
    """Alpha quick-tiled left, maximized by a double-click, closed; the tile saved behind it."""
    a = alpha_in_left_tile(sb)
    maximize_by_double_click(sb, "Alpha")
    a.close()
    saved = sb.saved()["apps"]["org.example.alpha"]["w"][0]
    check(saved.get("max") == 3 and saved.get("mt", {}).get("k") == "q", "precondition: saved maximized from the tile: %s" % saved)


def s_max_from_tile_relaunch():
    """Closed maximized from the left tile, reopened: maximized; a double-click restore puts it
    into the left tile, never at its floating size; a drag out gives the floating size."""
    with sandbox(outputs=1) as sb:
        close_maximized_from_left_tile(sb)
        sb.script_log()
        sb.open_app("org.example.alpha", "Alpha", log_resizes=True)
        sb.wait(lambda: sb.window("Alpha")["maximized"] == 3, 3, "the maximize of the reopened window")
        wait_logged(sb, "restore target is its tile while maximized")
        sb.settle(0.3)
        check(sb.window("Alpha")["tile"] is None, "maximized out of the tile: %s" % sb.window("Alpha"))
        before = len(sb.resizes("Alpha"))
        sb.double_click_titlebar("Alpha")
        restored_into(sb, "Alpha", before, LEFT_TILE, "double-click restore after a relaunch")
        dragged_out_floating(sb, "Alpha")


def s_max_from_tile_relaunch_no_tile_frame():
    """Closed maximized from the left tile, reopened: the script tiles the window, then maximizes
    it from a later event. The app's sizes from the start show no frame at the tile's size
    before the maximized one."""
    with sandbox(outputs=1) as sb:
        close_maximized_from_left_tile(sb)
        sb.script_log()
        sb.open_app("org.example.alpha", "Alpha", log_resizes=True)
        sb.wait(lambda: sb.window("Alpha")["maximized"] == 3, 3, "the maximize of the reopened window")
        # Maximized from the tile, not straight from the save.
        wait_logged(sb, "restore target is its tile while maximized")
        sb.settle(0.3)
        sizes = sb.resizes("Alpha")
        check(MAXIMIZED_SIZE in sizes and sizes[-1] == MAXIMIZED_SIZE, "the app ends maximized: %s" % sizes)
        check(TILE_SIZE not in sizes[:sizes.index(MAXIMIZED_SIZE)], "no frame at the tile's size before the maximize: %s" % sizes)


def s_max_from_tile_then_meta_right():
    """Maximized from the left tile, then Meta+Right: in the right tile, never at the floating
    size; a drag out of it gives the floating size (the script gives KWin back the floating
    geometry before the app acknowledges the tile)."""
    with sandbox(outputs=1) as sb:
        alpha_in_left_tile(sb)
        maximize_by_double_click(sb, "Alpha")
        before = len(sb.resizes("Alpha"))
        sb.probe("workspace.slotWindowQuickTileRight(); return 1")
        restored_into(sb, "Alpha", before, (960, 0, 960, 1080), "Meta+Right")
        check(sb.window("Alpha")["tile"]["rel"]["x"] == 0.5, "the right tile: %s" % sb.window("Alpha")["tile"])
        dragged_out_floating(sb, "Alpha", to=(1400, 500))


def s_max_from_tile_setting_off():
    """With "back to the tile after a maximize" off, a window maximized from the left tile is
    restored floating, as KWin does."""
    with sandbox(outputs=1, script_config={"restoreMaximizedTile": "false"}) as sb:
        alpha_in_left_tile(sb)
        maximize_by_double_click(sb, "Alpha", swap=False)
        before = len(sb.resizes("Alpha"))
        sb.double_click_titlebar("Alpha")
        sb.wait(lambda: sb.window("Alpha")["maximized"] == 0, 3, "the restore")
        sb.settle(0.8)
        w = sb.window("Alpha")
        sizes = sb.resizes("Alpha")[before:]
        check(w["tile"] is None and rect(w) == FLOATING, "restored floating: %s" % w)
        check(sizes and sizes[-1] == FLOATING_SIZE, "the app ends at the floating size: %s" % sizes)


def s_max_from_tile_x11():
    """An X11 app (through Xwayland), maximized from the left tile: a double-click restore puts
    it back into the tile (one frame at the floating size first is the accepted cost on X11);
    maximized from the tile again and dragged down, it comes out at its floating size."""
    with sandbox(outputs=1, xwayland=True) as sb:
        alpha_in_left_tile(sb, x11=True)
        maximize_by_double_click(sb, "Alpha", swap=False)
        before = len(sb.resizes("Alpha"))
        sb.double_click_titlebar("Alpha")
        sb.wait(lambda: sb.window("Alpha")["tile"] is not None, 3, "Alpha back in a tile")
        sb.settle(0.5)
        w = sb.window("Alpha")
        sizes = sb.resizes("Alpha")[before:]
        check(w["maximized"] == 0 and rect(w) == LEFT_TILE, "back in the left tile: %s" % w)
        check(sizes and sizes[-1] == TILE_SIZE, "the app ends at the tile's size: %s" % sizes)
        check(all(s in (FLOATING_SIZE, TILE_SIZE) for s in sizes), "only the floating and the tile's size: %s" % sizes)
        maximize_by_double_click(sb, "Alpha", swap=False)
        before = len(sb.resizes("Alpha"))
        sb.drag(titlebar(sb.window("Alpha")), (1260, 412))
        sb.settle(0.5)
        w = sb.window("Alpha")
        sizes = sb.resizes("Alpha")[before:]
        check(w["maximized"] == 0 and w["tile"] is None and rect(w)[2:] == FLOATING[2:],
              "dragged down at its floating size, not tiled: %s" % w)
        check(sizes and sizes[-1] == FLOATING_SIZE, "the app ends at the floating size: %s" % sizes)
        check(TILE_SIZE not in sizes and MAXIMIZED_SIZE not in sizes, "no frame at the tile's size, never maximized again: %s" % sizes)


def s_max_from_tile_resize_corner():
    """Maximized from the left tile, then resized by a corner (Meta + right button near the
    bottom right): KWin takes it out of the maximize at the user's size, and it stays there,
    not put back into the tile."""
    with sandbox(outputs=1) as sb:
        alpha_in_left_tile(sb)
        maximize_by_double_click(sb, "Alpha")
        before = len(sb.resizes("Alpha"))
        sb.meta_resize((1800, 1000), (1500, 800))
        sb.settle(1.0)
        w = sb.window("Alpha")
        sizes = sb.resizes("Alpha")[before:]
        check(w["maximized"] == 0 and w["tile"] is None, "out of the maximize, not tiled: %s" % w)
        check(near(rect(w), (0, 0, 1620, 880), tol=4), "at the user's size: %s" % w)
        check(sizes and near(sizes[-1], client_size(rect(w)), tol=1), "the app ends at the user's size: %s" % sizes)
        check(TILE_SIZE not in sizes and FLOATING_SIZE not in sizes, "never at the tile's or the floating size: %s" % sizes)


def s_max_from_tile_unload_survives():
    """Maximized from the left tile, then the script is unloaded (unticked in System Settings):
    KWin keeps running, and the window's restore target is floating again. Loaded again, the
    script adopts the window, and a double-click restore gives the floating geometry, as KWin
    does. KWin deletes a script's `KWin` object before the script's own item, so its unload
    must not read it. The script's log is checked up to the unload only: KWin keeps an unloaded
    script's leftover connections until the next login."""
    with Sandbox(keep=KEEP, outputs=1) as sb:
        alpha_in_left_tile(sb)
        maximize_by_double_click(sb, "Alpha")
        errors = sb.script_errors()
        check(not errors, "the script logged errors before the unload: %s" % errors[:5])
        sb.script_log()
        sb.qdbus("org.kde.KWin", "/Scripting", "org.kde.kwin.Scripting.unloadScript", PKG_ID)
        sb.settle(1.5)
        check(sb.kwin.poll() is None, "KWin survives the unload (exit code %s)" % sb.kwin.poll())
        check(sb.probe("return workspace.screens.length")["result"] == 1, "KWin answers a probe after the unload")
        check(logged(sb.script_log(), "let go of while maximized from a tile, restore target back to floating"),
              "the floating restore target put back as the script let go")
        w = sb.window("Alpha")
        check(w["maximized"] == 3 and w["tile"] is None, "still maximized: %s" % w)
        loads = sb.log_text().count(LOG_PREFIX + "loaded ")
        sb.qdbus("org.kde.KWin", "/Scripting", "org.kde.kwin.Scripting.start")
        sb.wait(lambda: sb.log_text().count(LOG_PREFIX + "loaded ") > loads, 10, "the script to load again")
        sb.settle(0.5)
        before = len(sb.resizes("Alpha"))
        sb.double_click_titlebar("Alpha")
        sb.wait(lambda: sb.window("Alpha")["maximized"] == 0, 3, "the restore")
        sb.settle(0.8)
        w = sb.window("Alpha")
        sizes = sb.resizes("Alpha")[before:]
        check(sb.kwin.poll() is None, "KWin still running")
        check(w["tile"] is None and rect(w) == FLOATING, "restored floating, as KWin does: %s" % w)
        check(sizes == [FLOATING_SIZE], "the app gets the floating size only: %s" % sizes)


def s_max_from_tile_restore_after_monitor_move():
    """Maximized from the left tile, sent to the other monitor (Window to Next Screen): it can't
    go back into the tile there, so KWin's restore target is made floating at once. A double-click
    restore is then KWin's own: the floating geometry on that monitor, with no frame at the
    tile's size first."""
    with sandbox(outputs=2) as sb:
        alpha_in_left_tile(sb)
        maximize_by_double_click(sb, "Alpha")
        first, second = sb.screens()[:2]
        sb.script_log()
        sb.probe("workspace.slotWindowToNextScreen(); return 1")
        wait_logged(sb, "falls back to its floating geometry on restore")
        sb.settle(0.6)
        w = sb.window("Alpha")
        check(w["maximized"] == 3 and w["output"] == second["name"], "precondition: maximized on the other monitor: %s" % w)
        before = len(sb.resizes("Alpha"))
        sb.double_click_titlebar("Alpha")
        sb.wait(lambda: sb.window("Alpha")["maximized"] == 0, 3, "the restore")
        sb.settle(1.0)
        w = sb.window("Alpha")
        sizes = sb.resizes("Alpha")[before:]
        x = second["geo"]["x"] + FLOATING[0] - first["geo"]["x"]
        check(w["tile"] is None and rect(w) == (x, FLOATING[1], FLOATING[2], FLOATING[3]),
              "floating at the same place on the other monitor: %s" % w)
        check(TILE_SIZE not in sizes, "no frame at the tile's size: %s" % sizes)
        check(sizes == [FLOATING_SIZE], "the app gets the floating size only: %s" % sizes)


def s_logout_with_tiles():
    """Logout with one window quick-tiled at 65% and one in a custom tile: both come back tiled."""
    with sandbox(outputs=1) as sb:
        sb.open_app("org.example.alpha", "Alpha")
        sb.set_geometry("Alpha", 300, 200, 1000, 650)
        tile_left_at(sb, "Alpha", 0.65)
        sb.open_app("org.example.beta", "Beta")
        sb.set_geometry("Beta", 400, 300, 900, 600)
        sb.probe("var w = win('Beta'); workspace.rootTile(w.output, workspace.currentDesktop).tiles[2].manage(w); return 1")
        sb.settle(0.5)
        check(sb.window("Beta")["tile"] and not sb.window("Beta")["tile"]["quick"], "precondition: Beta custom-tiled")
        sb.restart_kwin()
        saved = sb.saved()["apps"]
        a, b = saved["org.example.alpha"]["w"][0], saved["org.example.beta"]["w"][0]
        check(a.get("t", {}).get("k") == "q" and abs(a["t"]["g"]["w"] - 0.65) < 0.01, "Alpha's tile saved at exit: %s" % a)
        check(b.get("t", {}).get("k") == "c", "Beta's custom tile saved at exit: %s" % b)
        sb.open_app("org.example.alpha", "Alpha")
        sb.open_app("org.example.beta", "Beta")
        sb.settle(1.0)
        wa, wb = sb.window("Alpha"), sb.window("Beta")
        check(wa["tile"] and wa["tile"]["quick"] and abs(wa["tile"]["rel"]["w"] - 0.65) < 0.01, "Alpha tiled: %s" % wa["tile"])
        check(wb["tile"] and not wb["tile"]["quick"], "Beta tiled: %s" % wb["tile"])


DESK1 = "11111111-1111-1111-1111-111111111111"
DESK2 = "22222222-2222-2222-2222-222222222222"


def s_tile_on_desktop_not_shown():
    """A desktop rule opens the app on desktop 2 while desktop 1 is shown: the window goes back
    into its custom tile there."""
    rules = [rule("org.example.alpha", desktops=DESK2, desktopsrule=3)]
    with sandbox(outputs=1, desktops=2, desktop_ids=[DESK1, DESK2], rules=rules) as sb:
        sb.probe("workspace.currentDesktop = workspace.desktops[1]; return 1")
        a = sb.open_app("org.example.alpha", "Alpha")
        sb.set_geometry("Alpha", 300, 200, 1000, 650)
        sb.probe("var w = win('Alpha'); workspace.rootTile(w.output, workspace.desktops[1]).tiles[1].manage(w); return 1")
        sb.settle(0.5)
        check(sb.window("Alpha")["tile"], "precondition: tiled")
        a.close()
        sb.probe("workspace.currentDesktop = workspace.desktops[0]; return 1")
        sb.open_app("org.example.alpha", "Alpha")
        check(sb.window("Alpha")["desktops"] == [2], "precondition: the rule put it on desktop 2")
        sb.probe("workspace.currentDesktop = workspace.desktops[1]; return 1")
        sb.settle(0.5)
        w = sb.window("Alpha")
        check(w["tile"] and not w["tile"]["quick"] and w["tile"]["rel"]["x"] == 0.25, "in its tile once desktop 2 is shown: %s" % w["tile"])


# ---- desktops ----------------------------------------------------------------------

def s_desktops_are_independent():
    """An app open on desktop 1 does not stop its restore on desktop 2."""
    with sandbox(outputs=1, desktops=2) as sb:
        sb.probe("workspace.currentDesktop = workspace.desktops[1]; return 1")
        a = sb.open_app("org.example.alpha", "Alpha")
        sb.set_geometry("Alpha", 1000, 300, 800, 550)
        a.close()
        sb.probe("workspace.currentDesktop = workspace.desktops[0]; return 1")
        sb.open_app("org.example.alpha", "Alpha elsewhere")
        sb.probe("workspace.currentDesktop = workspace.desktops[1]; return 1")
        sb.open_app("org.example.alpha", "Alpha")
        w = sb.window("Alpha")
        check(w["desktops"] == [2], "precondition: on desktop 2")
        check(rect(w) == (1000, 300, 800, 550), "desktop 2's layout: %s" % (rect(w),))


# ---- app keys ----------------------------------------------------------------------

# A browser's web apps share its app id as their window class (Flatpak on Wayland). A rule
# that forces their desktop file name, as Web App Hub's setup does, is what tells them apart.
BROWSER = "org.example.browser"
WEB_APP = "org.example.browser.webapp-abc"


def web_app_rule(title):
    return rule(BROWSER, title=title, titlematch="1", desktopfile=WEB_APP, desktopfilerule=2)


def s_web_app_restored_with_browser_open():
    """A web app with its own desktop file name is restored while its browser runs."""
    with sandbox(outputs=1, rules=[web_app_rule("WhatsApp")]) as sb:
        a = sb.open_app(BROWSER, "WhatsApp")
        w = sb.window("WhatsApp")
        check(w["cls"] == BROWSER and w["df"] == WEB_APP, "precondition: the rule set its desktop file name: %s" % (w,))
        check(not logged(sb.script_log(), "leaving it to KWin"), "a desktop file rule is not a geometry rule")
        sb.set_geometry("WhatsApp", 900, 300, 700, 500)
        a.close()
        sb.open_app(BROWSER, "Browser", first_title="Loading")
        sb.settle(0.5)
        sb.open_app(BROWSER, "WhatsApp")
        w = sb.window("WhatsApp")
        check(rect(w) == (900, 300, 700, 500), "restored beside the open browser: %s" % (rect(w),))
        saved = sb.saved()["apps"]
        check(WEB_APP in saved and BROWSER not in saved, "saved under its own key: %s" % (list(saved),))


def s_browser_and_web_app_separate():
    """Closing the browser does not overwrite its web app's layout, nor the other way round."""
    with sandbox(outputs=1, rules=[web_app_rule("WhatsApp")]) as sb:
        b = sb.open_app(BROWSER, "Browser", first_title="Loading")
        a = sb.open_app(BROWSER, "WhatsApp")
        sb.set_geometry("Browser", 100, 100, 800, 600)
        sb.set_geometry("WhatsApp", 1000, 300, 700, 500)
        a.close()
        b.close()
        sb.settle(0.3)
        saved = sb.saved()["apps"]
        captions = lambda key: [s["c"] for s in saved[key]["w"]]
        check(captions(BROWSER) == ["Browser"] and captions(WEB_APP) == ["WhatsApp"], "separate layouts: %s" % (saved,))
        sb.open_app(BROWSER, "WhatsApp")
        sb.open_app(BROWSER, "Browser", first_title="Loading")
        check(rect(sb.window("WhatsApp")) == (1000, 300, 700, 500), "web app: %s" % (rect(sb.window("WhatsApp")),))
        check(rect(sb.window("Browser")) == (100, 100, 800, 600), "browser: %s" % (rect(sb.window("Browser")),))


def s_web_app_from_older_saves():
    """Saved by 1.4.0 under the browser's class: the web app restores from there once, by its caption."""
    with sandbox(outputs=1, desktop_ids=[DESK1], rules=[web_app_rule("WhatsApp")]) as sb:
        desk = sb.probe("return workspace.desktops[0].id")["result"]
        check(desk == DESK1, "precondition: the desktop keeps its id across the restart")
        now = int(time.time() * 1000)
        out = {"x": 0, "y": 0, "s": "", "n": "Virtual-0"}
        saves = [{"c": "Browser", "x": 100, "y": 100, "w": 700, "h": 500, "o": dict(out, x=100, y=100)},
                 {"c": "WhatsApp", "x": 1000, "y": 300, "w": 700, "h": 500, "o": dict(out, x=1000, y=300)}]
        sb.restart_kwin(store=json.dumps({"version": 2, "apps": {BROWSER: {"t": now, "w": saves, "d": {desk: {"t": now, "w": saves}}}}}))
        sb.open_app(BROWSER, "WhatsApp", size=(700, 500))
        w = sb.window("WhatsApp")
        check(w["df"] == WEB_APP, "precondition: keyed by its desktop file name")
        check(logged(sb.script_log(), "by an earlier version"), "restored through the fallback")
        check(rect(w) == (1000, 300, 700, 500), "its own save from the browser's layout: %s" % (rect(w),))


def s_web_app_named_by_its_title():
    """As Chrome does: the window is shown as "New Tab" and renamed to WhatsApp a moment
    later, so the rule gives it its desktop file name only after the script saw it."""
    with sandbox(outputs=1, rules=[web_app_rule("WhatsApp")]) as sb:
        b = sb.open_app(BROWSER, "Browser", first_title="Loading")
        sb.set_geometry("Browser", 100, 100, 700, 500)
        b.close()
        a = sb.open_app(BROWSER, "WhatsApp", size=(700, 464), first_title="New Tab")
        log = sb.script_log()
        check(logged(log, "tracking window for " + BROWSER) and logged(log, "now belongs to " + WEB_APP),
              "precondition: seen as the browser first, then as the web app")
        # The user drags it (a window still waiting for its restore isn't saved), then places it.
        w = sb.window("WhatsApp")
        sb.drag(titlebar(w), (titlebar(w)[0] + 40, titlebar(w)[1] + 40))
        check(logged(sb.script_log(), "placed by the user"), "precondition: the drag counts as the user's")
        sb.set_geometry("WhatsApp", 1000, 300, 700, 500)
        a.close()
        b = sb.open_app(BROWSER, "Browser", first_title="Loading")
        sb.open_app(BROWSER, "WhatsApp", size=(700, 464), first_title="New Tab")
        check(rect(sb.window("WhatsApp")) == (1000, 300, 700, 500), "web app: %s" % (rect(sb.window("WhatsApp")),))
        check(rect(sb.window("Browser")) == (100, 100, 700, 500), "browser: %s" % (rect(sb.window("Browser")),))
        saved = sb.saved()["apps"]
        check([s["c"] for s in saved[BROWSER]["w"]] == ["Browser"], "the browser's layout is its own: %s" % (saved[BROWSER],))


def s_web_app_same_with_or_without_browser():
    """The user's case: the browser is saved maximized, its web app (named by a rule on its
    title, set after the window is shown) quick-tiled. Once the script has seen how the web app
    opens, it reopens straight in its tile, taken for the web app from the start: never restored
    as the browser, never moved twice, whether the browser is closed or open."""
    with sandbox(outputs=1, rules=[web_app_rule("WhatsApp")]) as sb:
        b = sb.open_app(BROWSER, "Browser", first_title="Loading")
        sb.set_geometry("Browser", 200, 150, 900, 600)
        sb.probe("win('Browser').setMaximize(true, true); return 1")
        sb.settle(0.5)
        check(sb.window("Browser")["maximized"] == 3, "precondition: the browser maximized")
        b.close()

        a = sb.open_app(BROWSER, "WhatsApp", size=(700, 464), first_title="New Tab")
        check(sb.window("WhatsApp")["df"] == WEB_APP, "precondition: renamed by the rule")
        w = sb.window("WhatsApp")
        sb.drag(titlebar(w), (titlebar(w)[0] + 40, titlebar(w)[1] + 40))
        sb.set_geometry("WhatsApp", 300, 200, 1000, 650)
        tile_left_at(sb, "WhatsApp", 0.5)
        a.close()
        check(WEB_APP in sb.saved()["apps"] and sb.saved()["apps"][WEB_APP].get("o") == [{"k": BROWSER, "c": "New Tab"}],
              "learned how the web app opens: %s" % (sb.saved()["apps"].get(WEB_APP),))

        def reopen_web_app(situation):
            sb.script_log()
            app = sb.open_app(BROWSER, "WhatsApp", size=(700, 464), first_title="New Tab")
            sb.wait(lambda: (sb.window("WhatsApp")["tile"] or {}).get("quick"), 5, "the web app tiled (%s)" % situation)
            w = sb.window("WhatsApp")
            log = sb.script_log()
            check(w["maximized"] == 0, "%s: not maximized: %s" % (situation, w))
            check(not any(BROWSER + " (desktop 1): maximized again" in l or BROWSER + " (desktop 1): restored" in l for l in log),
                  "%s: never restored as the browser: %s" % (situation, log))
            check(any("tracking window for " + WEB_APP in l and "as it does before KWin names it" in l for l in log),
                  "%s: taken for the web app from the start: %s" % (situation, log))
            check(not any("put back as KWin opened it" in l for l in log), "%s: nothing to undo: %s" % (situation, log))
            sb.drag(titlebar(w), (900, 500))
            check(rect(sb.window("WhatsApp"))[2:] == (1000, 650), "%s: its own floating size back: %s" % (situation, rect(sb.window("WhatsApp"))))
            sb.set_geometry("WhatsApp", 300, 200, 1000, 650)  # its floating geometry again, then tiled
            tile_left_at(sb, "WhatsApp", 0.5)
            app.close()

        reopen_web_app("browser closed")
        sb.open_app(BROWSER, "Browser", first_title="Loading")
        sb.wait(lambda: sb.window("Browser")["maximized"] == 3, 5, "the browser restored maximized")
        reopen_web_app("browser open")


def learn_web_app(sb, title, geometry, first="New Tab"):
    """Open a web app once (shown as `first`, renamed by its rule), place it as the user would,
    close it: the script learns how it opens and saves its place."""
    a = sb.open_app(BROWSER, title, size=(700, 464), first_title=first)
    w = sb.window(title)
    sb.drag(titlebar(w), (titlebar(w)[0] + 40, titlebar(w)[1] + 40))
    sb.set_geometry(title, *geometry)
    a.close()


def watch(sb, titles, seconds):
    """Every distinct (rect, maximized) state a window shows during `seconds`."""
    seen, end = [], time.time() + seconds
    while time.time() < end:
        w = next((sb.window(t) for t in titles if sb.window(t)), None)
        state = (rect(w), w["maximized"]) if w else None
        if state and (not seen or seen[-1] != state):
            seen.append(state)
        time.sleep(0.1)
    return seen


def s_wrong_guess_left_alone():
    """A browser window opening like a learned web app, but never named so: taken for the web
    app at once, and when no name comes it becomes the browser's again where it is, never
    maximized as the browser. The opening is forgotten."""
    with sandbox(outputs=1, rules=[web_app_rule("WhatsApp")]) as sb:
        b = sb.open_app(BROWSER, "Browser", first_title="Loading")
        sb.set_geometry("Browser", 200, 150, 900, 600)
        sb.probe("win('Browser').setMaximize(true, true); return 1")
        sb.settle(0.5)
        b.close()
        learn_web_app(sb, "WhatsApp", (1000, 300, 700, 500))
        sb.script_log()
        sb.open_app(BROWSER, "Docs", size=(700, 464), first_title="New Tab", settle=0)
        seen = watch(sb, ["New Tab", "Docs"], 11.5)
        log = sb.script_log()
        check(logged(log, "after all, left where it is"), "the guess ran out: %s" % log)
        check(seen[-1] == ((1000, 300, 700, 500), 0) and all(m == 0 for _, m in seen), "placed once, never moved again: %s" % seen)
        check(not sb.saved()["apps"].get(WEB_APP, {}).get("o"), "forgotten")


def s_two_web_apps_same_opening():
    """Two web apps of one browser open as "New Tab". Once both are known, neither is guessed:
    each waits for its name and is restored once, at its own place."""
    rules = [web_app_rule("WhatsApp"), rule(BROWSER, title="Telegram", titlematch="1", desktopfile=WEB_APP + "2", desktopfilerule=2)]
    with sandbox(outputs=1, rules=rules) as sb:
        learn_web_app(sb, "WhatsApp", (1000, 300, 700, 500))
        learn_web_app(sb, "Telegram", (100, 100, 600, 400))
        for title, geometry in [("WhatsApp", (1000, 300, 700, 500)), ("Telegram", (100, 100, 600, 400)), ("WhatsApp", (1000, 300, 700, 500))]:
            sb.script_log()
            a = sb.open_app(BROWSER, title, size=(700, 464), first_title="New Tab")
            sb.settle(0.5)
            log = sb.script_log()
            check(rect(sb.window(title)) == geometry, "%s at its place: %s" % (title, rect(sb.window(title))))
            check(not any("as it does before KWin names it" in l for l in log), "%s not guessed: %s" % (title, log))
            check(not any("put back as KWin opened it" in l for l in log), "%s nothing to undo: %s" % (title, log))
            a.close()


def s_slow_rename_confirmed():
    """The learned web app is named only after 6 s (a slow start): it is placed once, and the
    late name confirms it without moving it."""
    with sandbox(outputs=1, rules=[web_app_rule("WhatsApp")]) as sb:
        b = sb.open_app(BROWSER, "Browser", first_title="Loading")
        sb.set_geometry("Browser", 200, 150, 900, 600)
        sb.probe("win('Browser').setMaximize(true, true); return 1")
        sb.settle(0.5)
        b.close()
        learn_web_app(sb, "WhatsApp", (1000, 300, 700, 500))
        sb.script_log()
        sb.open_app(BROWSER, "WhatsApp", size=(700, 464), first_title="New Tab", retitle_ms=6000, settle=0)
        seen = watch(sb, ["New Tab", "WhatsApp"], 8)
        log = sb.script_log()
        check(logged(log, "KWin named it as expected"), "confirmed: %s" % log)
        check(seen[-1] == ((1000, 300, 700, 500), 0) and all(m == 0 for _, m in seen), "placed once, never moved again: %s" % seen)


# ---- dialogs without a parent ----------------------------------------------------

# Thunderbird/Betterbird ask for the primary password at startup in a window with no parent
# and no xdg-dialog: to KWin and scripts an ordinary window, opened before the main window.
# Measured with Thunderbird 158: 426x183 (issue #3).
MAIL = "org.example.mail"


def s_dialog_before_maximized_main_window():
    """The main window saved maximized; a password prompt opens first: it stays a small
    dialog, its close saves nothing, and the main window comes back maximized."""
    with sandbox(outputs=1) as sb:
        a = sb.open_app(MAIL, "Inbox", size=(1000, 650))
        sb.probe("win('Inbox').setMaximize(true, true); return 1")
        sb.settle(0.5)
        check(sb.window("Inbox")["maximized"] == 3, "precondition: maximized")
        a.close()
        d = sb.open_app(MAIL, "Password Required", size=(426, 150), dialog=True)
        w = sb.window("Password Required")
        check(w["maximized"] == 0 and rect(w)[2] < 500, "the prompt stays a dialog: %s" % w)
        check(logged(sb.script_log(), "is a dialog-sized window"), "logged")
        d.close()
        sb.open_app(MAIL, "Inbox", size=(800, 500))
        check(sb.window("Inbox")["maximized"] == 3, "the main window maximized again: %s" % sb.window("Inbox"))


def place_main(sb, app, main):
    """Open the app's framed main window, drag it to 300,150 and close it; returns its size."""
    a = sb.open_app(app, main, size=(1200, 700))
    w = sb.window(main)
    size = rect(w)[2:]
    x, y = titlebar(w)
    sb.drag((x, y), (x + 300 - rect(w)[0], y + 150 - rect(w)[1]))
    sb.wait(lambda: rect(sb.window(main))[:2] == (300, 150), 3, "the drag")
    a.close()
    return size


def s_welcome_screen_beside_main_window():
    """Kdenlive 26.08: a welcome screen without a title bar opens first, and the framed main
    window opens beside it. The welcome screen stays as it opens and isn't saved; the main
    window, the app's first, is restored (with 1.4.5 it was left where KWin put it, the welcome
    screen at its place)."""
    app, main = "org.example.studio", "Untitled - Studio"
    with sandbox(outputs=1) as sb:
        size = place_main(sb, app, main)
        welcome = sb.open_app(app, "Studio", size=(612, 648), frameless=True)
        check(rect(sb.window("Studio"))[2:] == (612, 648), "the welcome screen keeps its size: %s" % (rect(sb.window("Studio")),))
        check(logged(sb.script_log(), '"Studio" has no title bar, unlike the app\'s saved windows'), "logged")
        m = sb.open_app(app, main, size=(1200, 700))
        check(rect(sb.window(main)) == (300, 150) + size, "the main window restored: %s" % (rect(sb.window(main)),))
        welcome.close()
        m.close()
        saved = [s["c"] for s in sb.saved()["apps"][app]["w"]]
        check(saved == [main], "only the main window saved: %s" % saved)


def s_splash_without_title_bar_before_main_window():
    """QGIS 3.28: a splash without a title bar (resizable, at no minimum size) shows while the
    app loads; the framed main window opens and the splash closes right after. The splash keeps
    its size (with 1.4.5 it took the main window's), and the main window is restored."""
    app, main = "org.example.maps", "Untitled Project - Maps"
    with sandbox(outputs=1) as sb:
        size = place_main(sb, app, main)
        splash = sb.open_app(app, "Maps3", size=(640, 306), frameless=True, settle=1.5)
        check(rect(sb.window("Maps3"))[2:] == (640, 306), "the splash keeps its size: %s" % (rect(sb.window("Maps3")),))
        sb.open_app(app, main, size=(1200, 700), settle=0.2)
        splash.close()
        sb.settle(0.8)
        check(rect(sb.window(main)) == (300, 150) + size, "the main window restored: %s" % (rect(sb.window(main)),))


def s_splash_without_title_bar_older_save():
    """The same splash on the first launch with a save from an older version, which doesn't
    record its title bar: smaller, without one, and matching it on neither title nor size, the
    splash isn't given it. The main window, opening within the restore, is."""
    app, main = "org.example.maps", "Untitled Project - Maps"
    with sandbox(outputs=1) as sb:
        size = place_main(sb, app, main)
        blob = sb.saved()
        for saves in [blob["apps"][app]["w"]] + [d["w"] for d in blob["apps"][app]["d"].values()]:
            for save in saves:
                save.pop("fr", None)
        sb.restart_kwin(store=json.dumps(blob))
        splash = sb.open_app(app, "Maps3", size=(640, 306), frameless=True, settle=1.5)
        check(rect(sb.window("Maps3"))[2:] == (640, 306), "the splash keeps its size: %s" % (rect(sb.window("Maps3")),))
        sb.open_app(app, main, size=(1200, 700), settle=0.2)
        splash.close()
        sb.settle(0.8)
        check(rect(sb.window(main)) == (300, 150) + size, "the main window restored: %s" % (rect(sb.window(main)),))


def s_fullscreen_round_trip_keeps_title_bar():
    """A window that went fullscreen and back: KWin drops its title bar and changes its frame
    before it confirms fullscreen, so the title bar must not be read from that frame. Saved as
    framed, it is restored next time, not set aside as unlike its own save."""
    app, title = "org.example.viewer", "Viewer"
    with sandbox(outputs=1) as sb:
        a = sb.open_app(app, title, size=(1000, 650))
        w = sb.window(title)
        x, y = titlebar(w)
        sb.drag((x, y), (x + 300 - rect(w)[0], y + 150 - rect(w)[1]))
        sb.wait(lambda: rect(sb.window(title))[:2] == (300, 150), 3, "the drag")
        size = rect(sb.window(title))[2:]
        for full in ("true", "false"):
            sb.probe("win(%r).fullScreen = %s; return 1" % (title, full))
            sb.settle(0.8)
        check(rect(sb.window(title)) == (300, 150) + size, "precondition: back from fullscreen: %s" % (rect(sb.window(title)),))
        a.close()
        sb.open_app(app, title, size=(1000, 650))
        check(rect(sb.window(title)) == (300, 150) + size, "restored: %s; log: %s" % (rect(sb.window(title)), [l for l in sb.script_log() if "title bar" in l]))


def s_maximized_by_app_as_it_shows():
    """An app that asks to be maximized as it shows, before KWin confirms it (Kdenlive): the
    window shows as not maximized, and maximizing it again changed nothing, so the normal
    geometry the restore wrote stayed: maximized at its normal size. It fills the screen."""
    with sandbox(outputs=1) as sb:
        a = sb.open_app("org.example.late", "Late", size=(1000, 650))
        sb.probe("win('Late').setMaximize(true, true); return 1")
        sb.settle(0.5)
        full = rect(sb.window("Late"))
        check(sb.window("Late")["maximized"] == 3, "precondition: maximized")
        a.close()
        sb.open_app("org.example.late", "Late", size=(1000, 650), maximize_late=True, settle=1.2)
        w = sb.window("Late")
        check(w["maximized"] == 3 and rect(w) == full, "maximized, filling the screen: %s" % (w,))


def s_app_resizes_itself_after_the_restore():
    """Firefox reopened after a crash: its window gets its place, and a moment later the app
    sets a size of its own. It goes back to its place. An app that does so later, once its
    window has been in place for a while, keeps the size it wants."""
    with sandbox(outputs=1) as sb:
        a = sb.open_app("org.example.own", "Own", size=(1000, 650))
        sb.set_geometry("Own", 150, 120, 900, 600)
        home = rect(sb.window("Own"))
        a.close()
        b = sb.open_app("org.example.own", "Own", size=(1000, 650), resize_to=(1200, 800), log_resizes=True, settle=2)
        check(any(size[0] == 1200 for size in sb.resizes("Own")), "precondition: the app resized itself: %s" % sb.resizes("Own"))
        check(rect(sb.window("Own")) == home, "back in its place: %s" % (rect(sb.window("Own")),))
        b.close()
        # Taller than the room above and below it: KWin keeps the title bar on screen.
        b = sb.open_app("org.example.own", "Own", size=(1000, 650), resize_to=(950, 950), log_resizes=True, settle=2)
        check(any(size[0] == 950 for size in sb.resizes("Own")), "precondition: resized itself: %s" % sb.resizes("Own"))
        check(rect(sb.window("Own")) == home, "back in its place from the top: %s" % (rect(sb.window("Own")),))
        b.close()
        sb.open_app("org.example.own", "Own", size=(1000, 650), resize_to=(1200, 800), resize_ms=4000, settle=5.5)
        check(rect(sb.window("Own"))[2] == 1200, "resized later, left alone: %s" % (rect(sb.window("Own")),))


def s_moved_by_a_shortcut_after_the_restore():
    """KWin reports no user move for its shortcuts: a window moved by one, sent to the next
    screen or maximized one way just after its restore stays so."""
    with sandbox(outputs=2) as sb:
        a = sb.open_app("org.example.shortcut", "Short", size=(1000, 650))
        sb.set_geometry("Short", 150, 120, 900, 600)
        home = rect(sb.window("Short"))
        a.close()
        for slot in ("slotWindowMoveRight", "slotWindowToNextScreen", "slotWindowMaximizeVertical"):
            a = sb.open_app("org.example.shortcut", "Short", size=(1000, 650), settle=0.6)
            check(rect(sb.window("Short")) == home, "precondition: restored: %s" % (rect(sb.window("Short")),))
            sb.activate("Short")
            sb.probe("workspace.%s(); return 1" % slot)
            sb.settle(0.2)
            moved = rect(sb.window("Short"))
            check(moved != home, "precondition: %s moved it" % slot)
            sb.settle(2.5)
            check(rect(sb.window("Short")) == moved, "%s: stays there: %s" % (slot, rect(sb.window("Short"))))
            sb.probe("win('Short').setMaximize(false, false); return 1")
            sb.set_geometry("Short", *home)
            a.close()


def s_dialog_before_tiled_main_window():
    """The main window saved in the left quick tile; the prompt opens first and gets focus:
    not tiled. The main window, opened while the prompt is still up, gets its tile."""
    with sandbox(outputs=1) as sb:
        a = sb.open_app(MAIL, "Inbox", size=(1000, 650))
        tile_left_at(sb, "Inbox", 0.5)
        a.close()
        sb.open_app(MAIL, "Password Required", size=(426, 150), dialog=True)
        sb.settle(0.5)
        w = sb.window("Password Required")
        check(w["tile"] is None and rect(w)[2] < 500, "the prompt is not tiled: %s" % w)
        sb.open_app(MAIL, "Inbox", size=(800, 500))
        sb.activate("Inbox")
        sb.wait(lambda: sb.window("Inbox")["tile"] is not None, 5, "the main window tiled")
        check(sb.window("Inbox")["tile"]["quick"], "in its quick tile: %s" % sb.window("Inbox"))


# ---- monitors ----------------------------------------------------------------------

def s_late_monitor():
    """Closed on monitor 2; reopened while monitor 2 is off (it lands on
    monitor 1); monitor 2 comes back within the restore window: the window
    moves to it, once, and stays."""
    with sandbox(outputs=2) as sb:
        a = sb.open_app("org.example.alpha", "Alpha")
        sb.set_geometry("Alpha", 2300, 150, 900, 600)
        a.close()
        sb.layout(**{"Virtual-1": {"enabled": False}})
        sb.pointer.move(400, 400)
        sb.open_app("org.example.alpha", "Alpha")
        check(sb.window("Alpha")["output"] == "Virtual-0", "precondition: on monitor 1 while 2 is off")
        sb.layout(**{"Virtual-1": {"enabled": True}})
        sb.settle(1.0)
        first = rect(sb.window("Alpha"))
        sb.settle(1.5)
        check(first == rect(sb.window("Alpha")), "settled, no back and forth")
        check(first == (2300, 150, 900, 600), "moved to monitor 2: %s" % (first,))


def s_unplugged_monitor_then_close():
    """A window on monitor 2 when monitor 2 is unplugged: KWin moves it to
    monitor 1 for the time being. Closed there and reopened after monitor 2
    is back, it should return to monitor 2, as KWin itself does for windows
    that stay open (it moves them back on replug)."""
    with sandbox(outputs=2) as sb:
        sb.open_app("org.example.kept", "Kept")
        sb.set_geometry("Kept", 2500, 200, 700, 500)
        a = sb.open_app("org.example.alpha", "Alpha")
        sb.set_geometry("Alpha", 2300, 150, 900, 600)
        sb.layout(**{"Virtual-1": {"enabled": False}})
        check(sb.window("Alpha")["output"] == "Virtual-0", "precondition: KWin moved it to monitor 1")
        a.close()
        sb.layout(**{"Virtual-1": {"enabled": True}})
        check(sb.window("Kept")["output"] == "Virtual-1", "precondition: KWin moved the open window back")
        sb.pointer.move(400, 400)
        sb.open_app("org.example.alpha", "Alpha")
        w = sb.window("Alpha")
        check(w["output"] == "Virtual-1" and rect(w) == (2300, 150, 900, 600),
              "back on monitor 2 like the window that stayed open: %s on %s" % (rect(w), w["output"]))


def s_monitors_independent_while_running():
    """The app is open on monitor 1. Its window closed on monitor 2 comes back on monitor 2
    when reopened there, although the app is running."""
    with sandbox(outputs=2) as sb:
        sb.open_app("org.example.alpha", "Left")
        move_to(sb, "Left", 200, 150)
        right = sb.open_app("org.example.alpha", "Right")
        move_to(sb, "Right", 2400, 300)
        right.close()
        log = sb.script_log()
        check(logged(log, "closed on Virtual-1, saved 1 window(s)"), "monitor 2's layout saved while open on monitor 1: %s" % log)
        sb.pointer.move(2900, 600)
        sb.open_app("org.example.alpha", "Right")
        w = sb.window("Right")
        log = sb.script_log()
        check(logged(log, "for Virtual-1, where it has no window yet"), "restored from monitor 2's layout: %s" % log)
        check(w["output"] == "Virtual-1" and rect(w)[:2] == (2400, 300), "back at its spot on monitor 2: %s" % (rect(w),))
        check(rect(sb.window("Left"))[:2] == (200, 150), "the window on monitor 1 untouched")


def s_new_window_beside_open_one_left_alone():
    """A second window opened next to the app's open window on the same monitor stays where
    KWin put it."""
    with sandbox(outputs=2) as sb:
        sb.open_app("org.example.alpha", "One")
        two = sb.open_app("org.example.alpha", "Two")
        move_to(sb, "Two", 1000, 400)
        two.close()
        sb.pointer.move(400, 400)
        sb.open_app("org.example.alpha", "Two")
        w = sb.window("Two")
        check(w["output"] == "Virtual-0", "precondition: opened on monitor 1")
        check(rect(w)[:2] != (1000, 400), "left where KWin put it: %s" % (rect(w),))


def s_fresh_start_both_monitors():
    """Windows closed on two monitors at different times all come back, each on its own
    monitor, when the app starts again."""
    with sandbox(outputs=2) as sb:
        left = sb.open_app("org.example.alpha", "Left", size=(700, 450))
        move_to(sb, "Left", 200, 150)
        right = sb.open_app("org.example.alpha", "Right", size=(900, 600))
        move_to(sb, "Right", 2400, 300)
        right.close()
        sb.settle(2.0)
        left.close()
        sb.pointer.move(400, 400)
        sb.open_app("org.example.alpha", "Left", size=(700, 450))
        sb.open_app("org.example.alpha", "Right", size=(900, 600))
        l, r = sb.window("Left"), sb.window("Right")
        check(l["output"] == "Virtual-0" and rect(l)[:2] == (200, 150), "Left back on monitor 1: %s %s" % (rect(l), l["output"]))
        check(r["output"] == "Virtual-1" and rect(r)[:2] == (2400, 300), "Right back on monitor 2: %s %s" % (rect(r), r["output"]))


def s_moved_to_other_monitor():
    """Restored on monitor 2, moved to monitor 1 at the same size and closed there: it reopens
    on monitor 1, although KWin opens it on monitor 2."""
    with sandbox(outputs=2) as sb:
        a = sb.open_app("org.example.alpha", "Alpha", size=(900, 600))
        move_to(sb, "Alpha", 2300, 150)
        a.close()
        sb.pointer.move(400, 400)
        a = sb.open_app("org.example.alpha", "Alpha", size=(900, 600))
        check(sb.window("Alpha")["output"] == "Virtual-1", "precondition: restored on monitor 2")
        move_to(sb, "Alpha", 300, 200)
        check(sb.window("Alpha")["output"] == "Virtual-0", "precondition: moved to monitor 1")
        a.close()
        sb.pointer.move(2600, 400)
        sb.open_app("org.example.alpha", "Alpha", size=(900, 600))
        w = sb.window("Alpha")
        check(w["output"] == "Virtual-0" and rect(w)[:2] == (300, 200), "back on monitor 1: %s on %s" % (rect(w), w["output"]))


def s_maximized_on_unplugged_monitor():
    """Maximized on monitor 2; monitor 2 unplugged (KWin keeps it maximized on
    monitor 1); closed there; monitor 2 back; reopened: maximized on monitor 2."""
    with sandbox(outputs=2) as sb:
        sb.open_app("org.example.kept", "Kept")
        sb.set_geometry("Kept", 2500, 600, 600, 400)
        a = sb.open_app("org.example.alpha", "Alpha")
        sb.set_geometry("Alpha", 2300, 200, 1000, 650)
        sb.probe("win('Alpha').setMaximize(true, true); return 1")
        sb.settle(0.5)
        check(sb.window("Alpha")["maximized"] == 3, "precondition: maximized")
        sb.layout(**{"Virtual-1": {"enabled": False}})
        w = sb.window("Alpha")
        check(w["output"] == "Virtual-0" and w["maximized"] == 3, "precondition: KWin keeps it maximized on monitor 1: %s" % w)
        a.close()
        sb.layout(**{"Virtual-1": {"enabled": True}})
        sb.pointer.move(400, 400)
        sb.open_app("org.example.alpha", "Alpha")
        sb.settle(1.0)
        w = sb.window("Alpha")
        check(w["output"] == "Virtual-1" and w["maximized"] == 3, "maximized on monitor 2 again: %s; saved %s; log %s" % (w, json.dumps(sb.saved()), sb.script_log()[-8:]))


def s_used_undocked_keeps_docked_layout():
    """A laptop undocked: the window saved on the external monitor opens on the laptop screen,
    the user works with it there and closes it. Docked again, the external monitor's save is
    still there: the window never left it, the script just couldn't put it there."""
    with sandbox(outputs=2) as sb:
        a = sb.open_app("org.example.alpha", "Alpha", size=(900, 600))
        move_to(sb, "Alpha", 2300, 150)
        a.close()
        sb.layout(**{"Virtual-1": {"enabled": False}})
        sb.pointer.move(400, 400)
        a = sb.open_app("org.example.alpha", "Alpha", size=(900, 600))
        check(sb.window("Alpha")["output"] == "Virtual-0", "precondition: on the laptop screen")
        w = sb.window("Alpha")
        sb.drag(titlebar(w), (titlebar(w)[0] + 40, titlebar(w)[1] + 40))
        a.close()
        sb.layout(**{"Virtual-1": {"enabled": True}})
        sb.settle(0.5)
        saved = sb.saved()["apps"]["org.example.alpha"]
        outputs = sorted(s["o"]["n"] for layout in saved["d"].values() for s in layout["w"])
        check(outputs == ["Virtual-0", "Virtual-1"], "both monitors' saves kept: %s" % outputs)


def s_single_window_reopens_where_closed_last():
    """Two alike windows (same title once digits are ignored, same size), one on each monitor,
    closed one after the other. One window opened again, three times: it comes back on the
    monitor where it was closed last each time, instead of alternating (PR #14). The other
    monitor keeps its save, for a second window. It opens as "Home 3": alike to both, the title
    of neither (an exact title would pick that window's own save; the sandbox finds windows by
    title, so the two need different ones)."""
    with sandbox(outputs=2) as sb:
        a = sb.open_app("org.example.files", "Home 1")
        move_to(sb, "Home 1", 200, 150)
        b = sb.open_app("org.example.files", "Home 2")
        move_to(sb, "Home 2", 2300, 250)
        check(sb.window("Home 2")["output"] == "Virtual-1", "precondition: one on each monitor")
        a.close()
        sb.settle(2.0)  # longer than BURST_MS: two separate closes
        b.close()
        for i in range(3):
            sb.pointer.move(400, 400)  # KWin opens it on monitor 1
            c = sb.open_app("org.example.files", "Home 3")
            w = sb.window("Home 3")
            check(w["output"] == "Virtual-1" and rect(w)[:2] == (2300, 250),
                  "opening %d: back on monitor 2, where it was closed: %s on %s" % (i + 1, rect(w), w["output"]))
            c.close()
        saved = sb.saved()["apps"]["org.example.files"]
        saves = sorted((s["o"]["n"], s["x"], s["y"]) for layout in saved["d"].values() for s in layout["w"])
        check(saves == [("Virtual-0", 200, 150), ("Virtual-1", 2300, 250)], "monitor 1 keeps its own save: %s" % saves)


def s_alike_windows_keep_places_across_logouts():
    """Two alike windows (titles alike once digits are ignored, same size), one on each monitor,
    left open at logout. Apps reopen them in the order they opened: each comes back to its own
    place, login after login, instead of swapping (found reviewing #14)."""
    with sandbox(outputs=2) as sb:
        sb.open_app("org.example.term", "Term 1")
        move_to(sb, "Term 1", 200, 150)
        sb.open_app("org.example.term", "Term 2")
        move_to(sb, "Term 2", 2300, 250)
        for i in range(2):
            sb.restart_kwin()  # logout and login: the script saves the open windows
            sb.pointer.move(400, 400)
            sb.open_app("org.example.term", "Term 1")
            sb.open_app("org.example.term", "Term 2")
            sb.settle(1.0)
            places = (rect(sb.window("Term 1"))[:2], rect(sb.window("Term 2"))[:2])
            check(places == ((200, 150), (2300, 250)), "login %d: each back at its own place: %s" % (i + 1, places))


def s_undock_two_of_three_monitors():
    """Three monitors, the app open on each; monitors 2 and 3 go at once (undocking), the
    parked windows close at different times; docked again, each window returns to its monitor."""
    with sandbox(outputs=3) as sb:
        apps = []
        for title, x in (("A", 200), ("B", 2200), ("C", 4100)):
            apps.append(sb.open_app("org.example.alpha", title, size=(800, 500)))
            move_to(sb, title, x, 200)
        sb.layout(**{"Virtual-1": {"enabled": False}, "Virtual-2": {"enabled": False}})
        check(sb.window("B")["output"] == "Virtual-0" and sb.window("C")["output"] == "Virtual-0", "precondition: parked")
        apps[2].close()
        sb.settle(2.0)
        apps[1].close()
        apps[0].close()
        sb.layout(**{"Virtual-1": {"enabled": True}, "Virtual-2": {"enabled": True}})
        sb.pointer.move(400, 400)
        for title in ("A", "B", "C"):
            sb.open_app("org.example.alpha", title, size=(800, 500))
        got = {t: (sb.window(t)["output"], rect(sb.window(t))[:2]) for t in ("A", "B", "C")}
        check(got == {"A": ("Virtual-0", (200, 200)), "B": ("Virtual-1", (2200, 200)), "C": ("Virtual-2", (4100, 200))}, "got %s" % got)


# ---- pressure ----------------------------------------------------------------------

def s_many_windows_logout():
    """Eight windows of one app over two monitors survive a logout, each back in its slot."""
    with sandbox(outputs=2) as sb:
        spots = {}
        for i in range(8):
            title = "Win %d" % i
            sb.open_app("org.example.many", title, size=(500 + 20 * i, 350 + 10 * i), settle=0.3)
            spots[title] = (100 + 220 * (i % 4) + (1920 if i >= 4 else 0), 60 + 70 * i)
            move_to(sb, title, *spots[title])
        sb.restart_kwin()
        sb.pointer.move(400, 400)
        for i in range(8):
            sb.open_app("org.example.many", "Win %d" % i, size=(500 + 20 * i, 350 + 10 * i), settle=0.3)
        sb.settle(1.0)
        for title, spot in spots.items():
            check(rect(sb.window(title))[:2] == spot, "%s at %s, got %s" % (title, spot, rect(sb.window(title))))


PER_DESKTOP = {"perDesktop": "true"}


def s_shared_layout_across_desktops():
    """Desktops not remembered separately (the default): a window placed on desktop 1 comes back
    there on desktop 2, also while the app is still open on desktop 1; a close on desktop 2 is
    then the layout desktop 1 restores."""
    app, title = "org.example.notes", "Notes"
    with sandbox(outputs=1, desktops=2) as sb:
        a = sb.open_app(app, title, size=(800, 500))
        move_to(sb, title, 300, 150)
        a.close()
        sb.probe("workspace.currentDesktop = workspace.desktops[1]; return 1")
        sb.settle(0.5)
        b = sb.open_app(app, title, size=(800, 500))
        w = sb.window(title)
        check(w["desktops"] == [2] and rect(w)[:2] == (300, 150), "restored on desktop 2: %s" % (w,))
        move_to(sb, title, 600, 250)
        b.close()
        sb.probe("workspace.currentDesktop = workspace.desktops[0]; return 1")
        sb.settle(0.5)
        sb.open_app(app, title, size=(800, 500))
        check(rect(sb.window(title))[:2] == (600, 250), "the latest place, on desktop 1: %s" % (rect(sb.window(title)),))


def s_per_desktop_fallback():
    """Desktops remembered separately: a desktop where the app never closed borrows its latest
    layout; once closed there, the desktop keeps its own, and desktop 1 keeps its own."""
    app, title = "org.example.notes", "Notes"
    with sandbox(outputs=1, desktops=2, script_config=PER_DESKTOP) as sb:
        a = sb.open_app(app, title, size=(800, 500))
        move_to(sb, title, 300, 150)
        a.close()
        sb.probe("workspace.currentDesktop = workspace.desktops[1]; return 1")
        sb.settle(0.5)
        b = sb.open_app(app, title, size=(800, 500))
        check(rect(sb.window(title))[:2] == (300, 150), "borrowed on desktop 2: %s" % (rect(sb.window(title)),))
        move_to(sb, title, 600, 250)
        b.close()
        sb.probe("workspace.currentDesktop = workspace.desktops[0]; return 1")
        sb.settle(0.5)
        sb.open_app(app, title, size=(800, 500))
        check(rect(sb.window(title))[:2] == (300, 150), "desktop 1 keeps its own: %s" % (rect(sb.window(title)),))


def s_logout_two_monitors_two_desktops():
    """Desktops remembered separately: logout with an app open on both monitors of desktop 1 and
    on monitor 2 of desktop 2: after login every window returns to its own desktop's layout and
    monitor."""
    with sandbox(outputs=2, desktops=2, script_config=PER_DESKTOP) as sb:
        sb.open_app("org.example.alpha", "Left", size=(700, 450))
        move_to(sb, "Left", 200, 150)
        sb.open_app("org.example.alpha", "Right", size=(900, 600))
        move_to(sb, "Right", 2400, 300)
        sb.probe("workspace.currentDesktop = workspace.desktops[1]; return 1")
        sb.open_app("org.example.alpha", "Two", size=(800, 500))
        move_to(sb, "Two", 2600, 500)
        sb.restart_kwin()
        d = sb.saved()["apps"]["org.example.alpha"]["d"]
        check(len(d) == 2 and sorted(len(v["w"]) for v in d.values()) == [1, 2], "two desktops saved: %s" % d)
        sb.probe("workspace.currentDesktop = workspace.desktops[0]; return 1")
        sb.pointer.move(400, 400)
        sb.open_app("org.example.alpha", "Left", size=(700, 450))
        sb.open_app("org.example.alpha", "Right", size=(900, 600))
        l, r = sb.window("Left"), sb.window("Right")
        check(rect(l)[:2] == (200, 150) and l["output"] == "Virtual-0", "Left: %s" % l)
        check(rect(r)[:2] == (2400, 300) and r["output"] == "Virtual-1", "Right: %s" % r)
        sb.probe("workspace.currentDesktop = workspace.desktops[1]; return 1")
        sb.open_app("org.example.alpha", "Two", size=(800, 500))
        t = sb.window("Two")
        check(rect(t)[:2] == (2600, 500) and t["desktops"] == [2], "Two: %s" % t)


def s_logout_shared_desktops():
    """Desktops sharing a layout (the default): logout with an app open on both monitors of
    desktop 1 and on monitor 2 of desktop 2. The desktops' groups close one after another into
    one layout: all three windows are kept, and each comes back to its own place."""
    with sandbox(outputs=2, desktops=2) as sb:
        sb.open_app("org.example.alpha", "Left", size=(700, 450))
        move_to(sb, "Left", 200, 150)
        sb.open_app("org.example.alpha", "Right", size=(900, 600))
        move_to(sb, "Right", 2400, 300)
        sb.probe("workspace.currentDesktop = workspace.desktops[1]; return 1")
        sb.open_app("org.example.alpha", "Two", size=(800, 500))
        move_to(sb, "Two", 2600, 500)
        sb.restart_kwin()
        d = sb.saved()["apps"]["org.example.alpha"]["d"]
        check(sorted(d) == ["shared"] and sorted(s["c"] for s in d["shared"]["w"]) == ["Left", "Right", "Two"], "one layout, every window: %s" % d)
        sb.probe("workspace.currentDesktop = workspace.desktops[0]; return 1")
        sb.pointer.move(400, 400)
        sb.open_app("org.example.alpha", "Left", size=(700, 450))
        sb.open_app("org.example.alpha", "Right", size=(900, 600))
        l, r = sb.window("Left"), sb.window("Right")
        check(rect(l)[:2] == (200, 150) and l["output"] == "Virtual-0", "Left: %s" % l)
        check(rect(r)[:2] == (2400, 300) and r["output"] == "Virtual-1", "Right: %s" % r)
        sb.probe("workspace.currentDesktop = workspace.desktops[1]; return 1")
        sb.open_app("org.example.alpha", "Two", size=(800, 500))
        t = sb.window("Two")
        check(rect(t)[:2] == (2600, 500) and t["desktops"] == [2], "Two: %s" % t)


def s_rapid_open_close():
    """Twenty quick open/move/close cycles: the last place wins, nothing breaks. The user drags
    the window: a script write right after the restore would be undone by the restore's own
    retries, which only a user's move cancels."""
    with sandbox(outputs=2) as sb:
        for i in range(20):
            a = sb.open_app("org.example.rapid", "Rapid", settle=0.15)
            if i:  # restored to the last place: wait for it, so the drag starts on the title bar
                last = (100 + 37 * (i - 1), 80 + 23 * (i - 1))
                sb.wait(lambda: rect(sb.window("Rapid"))[:2] == last, 3, "the restore to %s" % (last,))
            w = sb.window("Rapid")
            x, y = titlebar(w)
            target = (100 + 37 * i, 80 + 23 * i)
            sb.drag((x, y), (x + target[0] - rect(w)[0], y + target[1] - rect(w)[1]))
            sb.wait(lambda: rect(sb.window("Rapid"))[:2] == target, 3, "the drag to %s" % (target,))
            a.close()
        sb.open_app("org.example.rapid", "Rapid")
        check(rect(sb.window("Rapid"))[:2] == (100 + 37 * 19, 80 + 23 * 19), "the last place: %s" % (rect(sb.window("Rapid")),))


def s_two_apps_interleaved():
    with sandbox(outputs=2) as sb:
        for app, spot in (("org.example.one", (300, 200)), ("org.example.two", (2300, 300))):
            a = sb.open_app(app, app)
            move_to(sb, app, *spot)
            a.close()
        sb.pointer.move(400, 400)
        sb.open_app("org.example.two", "org.example.two", settle=0.1)
        sb.open_app("org.example.one", "org.example.one", settle=0.1)
        sb.settle(1.0)
        check(rect(sb.window("org.example.one"))[:2] == (300, 200), "app one")
        check(rect(sb.window("org.example.two"))[:2] == (2300, 300), "app two")


def s_desktops_times_monitors():
    """Desktops remembered separately: one app with its own layout on each desktop and monitor;
    each combination comes back."""
    with sandbox(outputs=2, desktops=2, script_config=PER_DESKTOP) as sb:
        spots = {(0, 0): (200, 150), (0, 1): (2300, 250), (1, 0): (600, 350), (1, 1): (2700, 450)}
        # Titles that differ in more than digits, which matching ignores ("(3) Inbox"). With titles
        # alike, the windows here, reopened one at a time, would each go where an alike one was
        # closed last (#14): the scenario is about desktops and monitors, not about alike windows.
        name = lambda desk, mon: "Grid %s %s" % ("AB"[desk], "LR"[mon])
        # Both windows of a desktop are open at once: a window restored from one monitor's save
        # and moved to the other would take that save along. Dragged: on desktop 2 they first
        # borrow desktop 1's layout, whose restore a script move wouldn't stop.
        for desk in (0, 1):
            sb.probe("workspace.currentDesktop = workspace.desktops[%d]; return 1" % desk)
            apps = []
            for mon in (0, 1):
                title = name(desk, mon)
                apps.append(sb.open_app("org.example.grid", title))
                drag_to(sb, title, *spots[(desk, mon)])
            for a in apps:
                a.close()
        for (desk, mon), spot in spots.items():
            sb.probe("workspace.currentDesktop = workspace.desktops[%d]; return 1" % desk)
            sb.pointer.move(400 + 1920 * mon, 400)
            title = name(desk, mon)
            a = sb.open_app("org.example.grid", title)
            w = sb.window(title)
            check(rect(w)[:2] == spot and w["desktops"] == [desk + 1], "%s: %s on %s" % (title, rect(w), w["desktops"]))
            a.close()


def s_big_saved_data():
    """500 apps on 3 desktops in the saved data: loading works, a save stays fast and keeps
    the store at its 500-app cap."""
    with sandbox(outputs=1, desktops=3) as sb:
        ids = sb.probe("return workspace.desktops.map(function (d) { return d.id })")["result"]
        now = int(time.time() * 1000)
        save = {"c": "Some window title - Application", "x": 100, "y": 100, "w": 800, "h": 600,
                "o": {"x": 100, "y": 100, "s": "", "n": "Virtual-0"}}
        apps = {"org.example.app%03d" % i: {"t": now - i, "w": [save, save], "d": {d: {"t": now - i, "w": [save, save]} for d in ids}}
                for i in range(500)}
        sb.restart_kwin(store=json.dumps({"version": 2, "apps": apps}))
        check(logged(sb.script_log(), "for 500 app(s)"), "loaded the big store")
        start = time.time()
        a = sb.open_app("org.example.alpha", "Alpha")
        move_to(sb, "Alpha", 400, 300)
        a.close()
        took = time.time() - start
        saved = sb.saved()
        check(len(saved["apps"]) == 500 and "org.example.alpha" in saved["apps"], "the newest app kept, the cap held")
        check(took < 5, "open, move and close took %.1fs" % took)


SCENARIOS = [
    s_returns_to_its_monitor,
    s_logout_login,
    s_fixed_size_window,
    s_splash_hands_over,
    s_splash_hands_over_to_renamed_component,
    s_maximized_at_close,
    s_maximized_by_dragging_to_the_top,
    s_app_opens_maximized_by_itself,
    s_app_opens_at_screen_size,
    s_maximized_on_monitor_2,
    s_window_rule_apply_initially_wins,
    s_window_rule_force_no_fight,
    s_window_rule_remember_agrees,
    s_window_rule_title_condition,
    s_window_rule_size_only,
    s_window_rule_regex_class,
    s_window_rule_other_app_and_apply_now,
    s_window_rule_changed_at_runtime,
    s_quick_tile_roundtrip,
    s_custom_tile_roundtrip,
    s_shared_quick_tile_keeps_its_size,
    s_quick_tile_on_monitor_2,
    s_restored_while_hidden,
    s_restored_while_hidden_maximized_or_tiled,
    s_opens_hidden_restored_at_once,
    s_opens_minimized_quick_tiled_once_back,
    s_activity_open_beside_other_activity,
    s_activity_close_is_saved,
    s_activity_sent_away,
    s_activity_logout,
    s_activity_removed,
    s_activity_tile_after_maximize,
    s_activities_closed_apart,
    s_activities_alike_after_login,
    s_per_desktop_and_activity_login,
    s_window_placements,
    s_placed_maximized,
    s_app_opens_maximized_with_other_placement,
    s_save_never_filled_two_monitors,
    s_reopened_at_last_closed_size,
    s_one_reopened_at_the_others_size,
    s_opening_title_of_a_save,
    s_maximized_by_a_title_on_the_way,
    s_maximized_by_its_title_then_taken,
    s_tiled_sent_to_other_monitor,
    s_quick_tiled_window_on_unplugged_monitor,
    s_tiled_then_maximized,
    s_maximized_from_tile_relaunch,
    s_max_from_tile_double_click,
    s_max_from_tile_shortcut,
    s_max_from_tile_drag_down,
    s_max_from_tile_fast_drag_down,
    s_max_from_tile_meta_drag_down,
    s_max_from_custom_tile,
    s_max_from_tile_relaunch,
    s_max_from_tile_relaunch_no_tile_frame,
    s_max_from_tile_then_meta_right,
    s_max_from_tile_setting_off,
    s_max_from_tile_x11,
    s_max_from_tile_resize_corner,
    s_max_from_tile_unload_survives,
    s_max_from_tile_restore_after_monitor_move,
    s_logout_with_tiles,
    s_tile_on_desktop_not_shown,
    s_desktops_are_independent,
    s_web_app_restored_with_browser_open,
    s_browser_and_web_app_separate,
    s_web_app_from_older_saves,
    s_web_app_named_by_its_title,
    s_web_app_same_with_or_without_browser,
    s_wrong_guess_left_alone,
    s_two_web_apps_same_opening,
    s_slow_rename_confirmed,
    s_dialog_before_maximized_main_window,
    s_app_resizes_itself_after_the_restore, s_moved_by_a_shortcut_after_the_restore,
    s_dialog_before_tiled_main_window,
    s_welcome_screen_beside_main_window,
    s_splash_without_title_bar_before_main_window,
    s_splash_without_title_bar_older_save,
    s_maximized_by_app_as_it_shows,
    s_fullscreen_round_trip_keeps_title_bar,
    s_late_monitor,
    s_unplugged_monitor_then_close,
    s_monitors_independent_while_running,
    s_new_window_beside_open_one_left_alone,
    s_fresh_start_both_monitors,
    s_moved_to_other_monitor,
    s_single_window_reopens_where_closed_last,
    s_alike_windows_keep_places_across_logouts,
    s_used_undocked_keeps_docked_layout,
    s_maximized_on_unplugged_monitor,
    s_undock_two_of_three_monitors,
    s_many_windows_logout,
    s_logout_two_monitors_two_desktops,
    s_logout_shared_desktops,
    s_shared_layout_across_desktops,
    s_per_desktop_fallback,
    s_rapid_open_close,
    s_two_apps_interleaved,
    s_desktops_times_monitors,
    s_big_saved_data,
]


def main():
    global KEEP
    parser = argparse.ArgumentParser()
    parser.add_argument("-k", help="run only scenarios whose name contains this")
    parser.add_argument("--keep", action="store_true", help="keep sandbox folders (KWin logs)")
    args = parser.parse_args()
    KEEP = args.keep
    failed = []
    for s in SCENARIOS:
        if args.k and args.k not in s.__name__:
            continue
        try:
            s()
            print("PASS", s.__name__, flush=True)
        except Fail as e:
            failed.append(s.__name__)
            print("FAIL", s.__name__, "-", e, flush=True)
        except Exception:
            failed.append(s.__name__)
            print("ERROR", s.__name__, flush=True)
            traceback.print_exc()
    print("%d failed" % len(failed) if failed else "all passed")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
