import QtQuick
import QtCore
import org.kde.kwin
import "engine.js" as Engine

// Window Geometry Restore: saves an app's window geometry (with its tile or maximized state)
// per virtual desktop and monitor when its last window there closes, and restores it when the
// app opens there again. Works with KWin, not against it: tiles and maximizing are restored
// through KWin's own calls, focus, stacking and desktops stay KWin's, windows a KWin rule places
// are left to KWin, and KWin's own moves (monitor unplugged) aren't taken for the user's layout.

Item {
    id: root

    readonly property string storeKey: 'windowgeometryrestore_windows'
    readonly property string defaultExcluded: [
        'org.kde.spectacle',
        'org.kde.polkit-kde-authentication-agent-1',
        'steam*',
        'org.kde.plasmashell',
        'kwin',
        'ksmserver',
        'kcm_kwinrules',
        'org.kde.kmenuedit',
        'org.kde.ark',
        'org.kde.plasma.emojier',
        'org.freedesktop.impl.portal.desktop.kde'
    ].join('\n')

    property bool debugMode: false
    property bool restoreTiles: true
    // A window maximized from a tile goes back into the tile when it is restored.
    property bool restoreMaximizedTile: true
    // Layouts kept per virtual desktop (setting), or one per app that all desktops share.
    property bool perDesktop: false
    // Layouts kept per activity (setting), or the same ones on every activity.
    property bool perActivity: true
    property var excluded: Engine.parseList('')
    // Problems already logged once (see logOnce): { key: true }
    property var reported: ({})
    // The saved data as this script last wrote it: when the file still holds it, no other KWin
    // instance wrote in between, and saving skips reading it back.
    property string lastWritten: ''
    // The last close time given to a save: each close gets a later one, so saves keep the order
    // windows closed in, even closed in the same millisecond (a logout).
    property real lastClosedAt: 0
    // Added to the clock for close times, so they come after every saved one (followSavedCloses).
    property real closeOffset: 0
    // Persisted (State, types/state.d.ts). A layout (a desktop's, or the one desktops share) keeps
    // each monitor's part until the app's next close on that monitor (or of a window placed from
    // it), so a crash or power loss still restores the last layout.
    property var store: Engine.newState()
    // Runtime, per group (Group: an app on one desktop and activity, see placeKeyOf) with open windows.
    property var live: ({})
    // Runtime, per window id (Entry):
    // - `home`: the window's geometry on its own monitor: the last one seen while not away (see
    //   isAway), or the saved one after a provisional placement; null once the user moves it.
    // - `tile`: the last tile seen; `free`: the last floating geometry (both save-shaped).
    // - `pendingTile`: a quick tile waiting for the window to become active.
    // - `held`: the save to restore once the window is shown (assignSave).
    property var tracked: ({})
    // Geometry writes that have not stuck yet (Retry).
    property var retries: []
    // Layouts saved from a window that may have handed over to the app's window (handOff).
    property var handoffs: []
    // Drags of windows maximized from a tile, waiting for their swap back (startSwapBack).
    property var swapBacks: []
    // The script is being unloaded (shutdown): KWin has deleted the `KWin` object by then.
    property bool stopping: false

    // ---- logging and signals -------------------------------------------------------------

    // Messages carry app-chosen names and titles: control characters (a newline faking a log
    // line) are replaced.
    /**
     * @param {string} message
     */
    function log(message) {
        console.warn('WindowGeometryRestore: ' + String(message).replace(/[\x00-\x1f\x7f]/g, ' '))
    }

    /**
     * @param {string} message
     */
    function dbg(message) {
        if (debugMode) log(message)
    }

    // For problems that would repeat on every window or frame.
    /**
     * @param {string} key
     * @param {string} message
     */
    function logOnce(key, message) {
        if (reported[key]) return
        reported[key] = true
        log(message)
    }

    /**
     * @template T
     * @param {T[]} array
     * @param {T} item
     */
    function removeFromArray(array, item) {
        var index = array.indexOf(item)
        if (index !== -1) array.splice(index, 1)
    }

    // Connects `handler`, wrapped so that an error is logged under the script's name instead of
    // reaching KWin's log as an anonymous QML error. Returns what disconnectSignal needs.
    /**
     * @param {KWindow} w
     * @param {KWindowSignal} name
     * @param {KHandler} handler
     * @returns {KHandler | null}
     */
    function connectSignal(w, name, handler) {
        var guarded = function () {
            try {
                handler.apply(null, /** @type {any} */ (arguments))
            } catch (e) {
                log('handling ' + name + ' failed: ' + e)
            }
        }
        try {
            w[name].connect(guarded)
            return guarded
        } catch (e) {
            logOnce('signal:' + name, "cannot connect to KWin's " + name + ' signal (' + e + '); that part is skipped')
            return null
        }
    }

    /**
     * @param {KWindow} w
     * @param {KWindowSignal} name
     * @param {KHandler | null} handler
     */
    function disconnectSignal(w, name, handler) {
        if (!handler) return
        try {
            w[name].disconnect(handler)
        } catch (e) {}
    }

    // ---- configuration and saved data ------------------------------------------------------

    function loadConfig() {
        debugMode = KWin.readConfig('debug', false)
        restoreTiles = KWin.readConfig('restoreTiles', true)
        restoreMaximizedTile = KWin.readConfig('restoreMaximizedTile', true)
        perDesktop = KWin.readConfig('perDesktop', false)
        perActivity = KWin.readConfig('perActivity', true)
        // The exclusion list's config key is still the one of earlier versions.
        excluded = Engine.parseList(KWin.readConfig('blacklist', defaultExcluded))
        dbg('excluded apps: ' + (excluded.exact.length + excluded.patterns.length))
    }

    function loadPersisted() {
        var raw = String(settings.value(storeKey, '{}'))
        var result = Engine.decodeState(raw)
        if (result.error) {
            log('saved window data unreadable (' + result.error + ') - kept a copy, starting fresh')
            settings.setValue(storeKey + '_corrupt', raw)
        } else if (result.version > Engine.SCHEMA_VERSION) {
            log('saved window data was written by a newer version of the script - kept a copy, reading what this version understands')
            settings.setValue(storeKey + '_v' + result.version, raw)
        } else {
            lastWritten = raw
        }
        store = result.state
        if (!perDesktop) Engine.shareLatest(store, Engine.SHARED_KEY, perActivity)
        followSavedCloses()
        var removed = Engine.pruneExpired(store, Date.now())
        var count = 0
        for (var cls in store.apps) {
            // Only the layouts restored from: desktops' and activities' own ones stay for switching back.
            for (var key in store.apps[cls].desktops) {
                if (Engine.isKeyInUse(key, perDesktop, perActivity)) count += store.apps[cls].desktops[key].saves.length
            }
        }
        log('loaded ' + count + ' saved window(s) for ' + Object.keys(store.apps).length + ' app(s)' +
            (removed > 0 ? ', pruned ' + removed + ' expired app(s)' : ''))
        if (removed > 0 || result.error) persist()
    }

    // Writes the store and flushes it to disk at once. If another KWin instance wrote the file
    // since, its apps are adopted instead of erased.
    function persist() {
        try {
            settings.sync()
            var raw = String(settings.value(storeKey, '{}'))
            if (raw !== lastWritten) {
                var disk = Engine.decodeState(raw)
                if (!disk.error) {
                    if (Engine.mergeDiskApps(store, disk.state)) followSavedCloses()
                } else {
                    log('saved window data on disk unreadable (' + disk.error + ') - kept a copy before saving')
                    settings.setValue(storeKey + '_corrupt', raw)
                }
            }
            Engine.pruneExpired(store, Date.now())
            lastWritten = Engine.encodeState(store)
            settings.setValue(storeKey, lastWritten)
            settings.sync()
        } catch (e) {
            log('failed to persist: ' + e)
        }
    }

    // Close times come after every saved one, whatever the clock did since (it ran ahead before
    // NTP set it, or another KWin instance saved): an offset keeps the time between closes, which
    // closeRanks reads bursts from.
    function followSavedCloses() {
        closeOffset = Math.max(closeOffset, Engine.latestClose(store) + 1 - Date.now())
    }

    // A close time: after every earlier and saved one, and counting real time, as closeRanks
    // reads bursts from the time between closes. A clock set back (NTP, after it ran ahead) starts
    // a new burst rather than chaining 1 ms after the last close.
    /**
     * @returns {number}
     */
    function nextCloseTime() {
        var now = Date.now()
        if (now + closeOffset < lastClosedAt - Engine.BURST_MS) closeOffset = lastClosedAt + Engine.BURST_MS + 1 - now
        return lastClosedAt = Math.max(now + closeOffset, lastClosedAt + 1)
    }

    // ---- tracking windows ------------------------------------------------------------------

    /**
     * @param {KWindow | null} w
     * @returns {boolean}
     */
    function isValidWindow(w) {
        if (!w || w.deleted) return false
        if (!w.normalWindow || w.popupWindow || w.skipTaskbar) return false
        if (w.modal || w.transient || w.splash) return false
        if (typeof w.resourceClass !== 'string' || w.resourceClass.length === 0) return false
        return true
    }

    // The desktop a window's layout belongs to: the desktop's id when the window is on exactly
    // one desktop, '*' when it is on all or several. Ids survive logins and desktop reordering.
    /**
     * @param {KWindow} w
     * @returns {string}
     */
    function desktopKeyOf(w) {
        var desktops = w.desktops || []
        if (w.onAllDesktops || desktops.length !== 1) return '*'
        return String(desktops[0].id)
    }

    // The activity a window belongs to: the activity's id when the window is on exactly one of
    // several, '*' when it is on all or several. Also with a single activity: windows opened before
    // the activity service runs are on all of them, later ones on that one, and all are one app's.
    /**
     * @param {KWindow} w
     * @returns {string}
     */
    function activityKeyOf(w) {
        var activities = w.activities || []
        return (Workspace.activities || []).length > 1 && activities.length === 1 ? String(activities[0]) : '*'
    }

    // Where a window is, for what runs independently: an app's windows on one desktop and activity
    // are a group.
    /**
     * @param {Entry} entry
     * @returns {string}
     */
    function placeKeyOf(entry) {
        return entry.desktopKey + '\n' + entry.activityKey
    }

    // Where a group's layout is kept: its desktop key, or, with desktops not remembered
    // separately, the key all desktops share; and, with activities remembered separately, the
    // activity's part (Engine.activityLayoutKey). Runtime groups stay per desktop and activity either way,
    // so a window on another than the app's running windows is still a first window there.
    /**
     * @param {string} desktopKey
     * @param {string} activityKey
     * @returns {string}
     */
    function layoutKeyOf(desktopKey, activityKey) {
        return Engine.activityLayoutKey(perDesktop ? desktopKey : Engine.SHARED_KEY, perActivity ? activityKey : '*')
    }

    // Puts a tracked window in the group of its app on its current desktop and activity.
    /**
     * @param {Entry} entry
     * @returns {Group}
     */
    function joinGroup(entry) {
        var w = entry.w
        entry.desktopKey = desktopKeyOf(w)
        entry.activityKey = activityKeyOf(w)
        entry.groupKey = entry.cls + '\n' + placeKeyOf(entry)
        // x11DesktopNumber is KWin's name for a desktop's position, on Wayland too.
        entry.label = entry.cls + ' (' + (entry.desktopKey === '*' ? 'all desktops' : 'desktop ' + w.desktops[0].x11DesktopNumber) +
            (entry.activityKey === '*' ? '' : ', activity ' + entry.activityKey.slice(0, 8)) + ')'
        if (!live[entry.groupKey]) {
            live[entry.groupKey] = {
                key: entry.groupKey, cls: entry.cls, placeKey: placeKeyOf(entry), layoutKey: layoutKeyOf(entry.desktopKey, entry.activityKey), label: entry.label,
                legacyCls: entry.resourceClass !== entry.cls ? entry.resourceClass : null,
                open: [], buffer: [], session: null, settled: false, borrowed: null
            }
        }
        live[entry.groupKey].open.push(entry.id)
        return live[entry.groupKey]
    }

    // A splash screen or startup prompt is a normal window to KWin. Shown alone before the app's
    // window (LibreOffice's splash, a profile chooser), its close was saved as the app's layout,
    // and the app's window then opened at its size. A window opening soon after (HANDOFF_MS) is
    // the one it handed over to if it is the same app (app key or window class: a KWin rule can
    // give an app's windows their own desktop file names, as for LibreOffice's components) on the
    // same desktop and activity, no other window of the app is open (it is starting), and it comes from the
    // same process, or the closed window couldn't be resized, as a splash screen can't
    // (LibreOffice's comes from another process on a first start). That save is
    // undone: the app's layout is again what it was before. The closed window was untouched,
    // where it was placed or opened, so nothing the user did is lost.
    /**
     * @param {Entry} entry
     */
    function handOff(entry) {
        pruneHandoffs(Date.now())
        var undone = false
        for (var i = handoffs.length - 1; i >= 0; i--) {
            var h = handoffs[i]
            if (h.placeKey !== placeKeyOf(entry) || !isAppOf(entry, h)) continue
            if (!h.from.fixedSize && !(h.from.pid > 0 && h.from.pid === entry.w.pid)) continue
            var running = false
            for (var id in tracked) {
                if (id !== entry.id && isAppOf(tracked[id], h)) running = true
            }
            if (running) continue
            handoffs.splice(i, 1)
            if (!Engine.undoLayout(store, h.cls, h.layoutKey, h.recorded, h.before)) continue
            log(h.cls + ': "' + h.caption + '" handed over to a new window of the app, as a splash screen or ' +
                'startup prompt does: its save undone')
            undone = true
        }
        if (undone) persist()
    }

    /**
     * @param {number} now
     */
    function pruneHandoffs(now) {
        handoffs = handoffs.filter(function (h) { return h.until > now })
    }

    /**
     * @param {Entry} entry
     * @param {Handoff} h
     * @returns {boolean}
     */
    function isAppOf(entry, h) {
        return entry.cls === h.cls || entry.resourceClass === h.from.resourceClass
    }

    // Takes a window out of its group when it moves to another desktop, activity or app. Closes buffered
    // there are completed if it leaves a monitor without the app's windows. Returns whether the
    // window was still waiting for its restore in that group.
    /**
     * @param {Entry} entry
     * @returns {boolean}
     */
    function leaveGroup(entry) {
        var old = live[entry.groupKey]
        settleLikely(entry)
        removeFromArray(old.open, entry.id)
        var waiting = !!old.session && old.session.pending.indexOf(entry.id) !== -1
        if (waiting && old.session) {
            removeFromArray(old.session.pending, entry.id)
            unwatchCaption(entry)
        }
        if (old.buffer.length && finalizeLeftMonitors(old)) persist()
        if (!old.open.length) delete live[old.key]
        return waiting
    }

    // `adopted` windows were open before the script started (reload, KWin restart):
    // they are left where they are and only saved when they close.
    /**
     * @param {KWindow} w
     * @param {boolean} adopted
     */
    function trackWindow(w, adopted) {
        if (!isValidWindow(w)) return
        var resourceClass = String(w.resourceClass)
        var named = Engine.appKeyFor(resourceClass, w.desktopFileName)
        // Either name excludes it, so lists written for window classes keep working.
        if (Engine.isListed(named, excluded) || Engine.isListed(resourceClass, excluded)) {
            dbg('ignoring excluded app: ' + named)
            return
        }
        var id = String(w.internalId)
        if (tracked[id]) return
        // KWin may name a window only after showing it: a rule matching a web app's title applies
        // once the browser sets it. A window that opens the way one did before it was renamed is
        // taken for that app from the start, so it is restored at once, as itself.
        var caption = Engine.openingTitle(w.caption)
        var predicted = adopted ? null : Engine.predictedKey(store, named, caption)
        if (predicted && Engine.isListed(predicted, excluded)) predicted = null
        var cls = predicted || named
        /** @type {Entry} */
        var entry = {
            id: id, w: w, cls: cls, resourceClass: resourceClass, desktopKey: '', activityKey: '', groupKey: '', label: cls,
            assigned: !!adopted, userPlaced: false, provisional: null, openedAt: adopted ? 0 : Date.now(),
            opened: adopted ? null : { x: Math.round(w.x), y: Math.round(w.y), w: Math.round(w.width), h: Math.round(w.height) }, restoredFrom: null, placedFrom: null, dialog: null, framed: null, unmaximizedUntil: 0,
            placedMaximized: !adopted && w.maximizeMode === 3 && placesMaximized(), unmaximizedPlaced: false,
            openedKey: named, openingCaption: caption, learnedAs: null, learnings: 0, prediction: predicted ? { from: named, until: Date.now() + Engine.PREDICTION_MS } : null,
            home: null, tile: null, free: null, pendingTile: null, opening: true, held: null, likely: null,
            maxTile: null, draggedMaxTile: null, swapping: false, requestedMode: Number(w.maximizeMode) || 0, floatingTarget: null,
            captionHandler: null, moveHandler: null, geometryHandler: null, tileHandler: null,
            desktopsHandler: null, activitiesHandler: null, outputHandler: null, desktopFileHandler: null, minimizedHandler: null,
            maximizeHandler: null, maximizedHandler: null, moveFinishedHandler: null
        }
        tracked[id] = entry
        var group = joinGroup(entry)
        if (!adopted) handOff(entry)
        entry.moveHandler = connectSignal(w, 'interactiveMoveResizeStarted', function () { onUserMoveResize(id) })
        entry.geometryHandler = connectSignal(w, 'frameGeometryChanged', function () { noteGeometry(id) })
        entry.tileHandler = connectSignal(w, 'tileChanged', function () { noteTile(id) })
        entry.desktopsHandler = connectSignal(w, 'desktopsChanged', function () { onDesktopsChanged(id) })
        entry.minimizedHandler = connectSignal(w, 'minimizedChanged', function () { if (entry.held || entry.pendingTile) onShownChanged() })
        entry.activitiesHandler = connectSignal(w, 'activitiesChanged', function () { onActivitiesChanged(id) })
        entry.outputHandler = connectSignal(w, 'outputChanged', function () { onOutputChanged(id) })
        entry.desktopFileHandler = connectSignal(w, 'desktopFileNameChanged', function () { onAppKeyChanged(id) })
        entry.maximizeHandler = connectSignal(w, 'maximizedAboutToChange', function (mode) { onMaximizeAboutToChange(id, Number(mode)) })
        entry.maximizedHandler = connectSignal(w, 'maximizedChanged', function () { onMaximizedChanged(id) })
        entry.moveFinishedHandler = connectSignal(w, 'interactiveMoveResizeFinished', function () { onMoveResizeFinished(id) })
        noteGeometry(id)
        dbg('tracking window for ' + entry.label + (predicted ? ', opened as ' + named + ' titled "' + caption + '", as it does before KWin names it' : ''))
        if (predicted) ensureTick()
        if (!adopted) placeNewWindow(entry, group)
        entry.opening = false
        // Without a restore under way, the app is running here from this window on.
        if (!group.session) group.settled = true
    }

    // A window new to its group: restored from the group's layout, unless a window rule places
    // it or a restore for another monitor is under way.
    /**
     * @param {Entry} entry
     * @param {Group} group
     */
    function placeNewWindow(entry, group) {
        // Nothing saved that this window could be restored from: no need to read the rules.
        if (!group.session && !Engine.hasLayouts(store.apps[group.cls]) &&
                !(group.legacyCls && Engine.legacyLayoutFor(store, group.legacyCls, group.layoutKey))) return
        var rule = geometryRuleOf(entry.w)
        if (group.session && group.session.monitor && !sameMonitor(group.session.monitor, monitorOf(entry))) {
            dbg(entry.label + ': a restore for another monitor is under way, leaving this window')
        } else if (rule) {
            // Still saved, so removing the rule brings restores back. On a fresh start the app's
            // other windows restore as usual; for a running app, the window occupies its monitor.
            entry.assigned = true
            log(entry.label + ': a KWin window rule places this window (' + (rule.description || rule.id) + '), leaving it to KWin')
            if (!group.session && !group.settled) startSession(group, null)
            if (group.session) extendSession(group.session)
        } else if (group.session || startSessionFor(entry)) {
            joinSession(group, entry)
        }
    }

    // What `read` makes of one of KWin's configuration files, or null without one. Read afresh,
    // never created or written: StandardPaths finds a file only if it exists.
    /**
     * @template T
     * @param {string} name
     * @param {(value: (key: string) => RuleValue) => T | null} read
     * @returns {T | null}
     */
    function readConfigFile(name, read) {
        var url = String(StandardPaths.locate(StandardPaths.GenericConfigLocation, name) || '')
        if (!url) return null
        var file = Qt.createQmlObject('import QtCore; Settings { location: ' + JSON.stringify(url) + ' }', root)
        try {
            return read(function (key) { return file.value(key, undefined) })
        } finally {
            file.destroy()
        }
    }

    // Whether KWin maximizes every new window (System Settings, Window Behavior: the window
    // placement Maximized). Scripts in QML can't read KWin's options.
    /**
     * @returns {boolean}
     */
    function placesMaximized() {
        try {
            return readConfigFile('kwinrc', function (value) { return value('Windows/Placement') === 'Maximizing' }) === true
        } catch (e) {
            logOnce('placement', "reading KWin's window placement failed: " + e)
            return false
        }
    }

    // The first KWin window rule that places or sizes this window, or null.
    /**
     * @param {KWindow} w
     * @returns {Rule | null}
     */
    function geometryRuleOf(w) {
        try {
            return readConfigFile('kwinrulesrc', function (value) {
                var rules = Engine.parseRules(value)
                rules.forEach(function (r) {
                    if (r.unreadable) logOnce('rule:' + r.id + '/' + r.unreadable, 'cannot read the regular expression of KWin window rule ' +
                        (r.description || r.id) + ' (' + r.unreadable + '): matching its plain text instead')
                })
                // captionNormal, as KWin matches rules: without the " <2>" or "(Not Responding)" it adds.
                return Engine.geometryRuleFor(rules, {
                    resourceClass: String(w.resourceClass),
                    resourceName: String(w.resourceName || ''),
                    caption: String(w.captionNormal !== undefined ? w.captionNormal : (w.caption || ''))
                })
            })
        } catch (e) {
            logOnce('rules', 'reading KWin window rules failed: ' + e)
            return null
        }
    }

    // A window moved to another desktop joins that desktop's group, as a window of a running
    // app there. Leaving is not a close: the old desktop keeps its saved layout.
    /**
     * @param {string} id
     */
    function onDesktopsChanged(id) {
        var entry = tracked[id]
        if (!entry || desktopKeyOf(entry.w) === entry.desktopKey) return
        var label = entry.label
        // Sent elsewhere by the user: not as the script left it (Engine.keepsPlacement).
        entry.opened = null
        entry.held = null
        entry.provisional = null
        // Waiting to be tiled and maximized: maximized, as it would have been without the tile.
        dropPendingTile(entry)
        // Maximized from a tile on the desktop it left (onMaxTileLeft), checked once it has its new key.
        var maxTile = entry.maxTile
        if (maxTile) Qt.callLater(function () { onMaxTileLeft(id, maxTile) })
        if (leaveGroup(entry)) {
            entry.assigned = true
            log(label + ': window moved to another desktop before its restore, not restoring it')
        }
        joinGroup(entry).settled = true
        dbg('window of ' + label + ' moved, now in ' + entry.label)
    }

    // A window sent to another activity joins the app's group there, as on another desktop. Tiles
    // and monitors are the same on every activity, so a tile waited for or maximized from stays,
    // and so does a place on a missing screen or one waiting until the window is shown.
    /**
     * @param {string} id
     */
    function onActivitiesChanged(id) {
        var entry = tracked[id]
        if (!entry) return
        if (entry.held || entry.pendingTile) onShownChanged()
        if (activityKeyOf(entry.w) === entry.activityKey) return
        var label = entry.label
        // Sent elsewhere by the user: not as the script left it (Engine.keepsPlacement).
        entry.opened = null
        if (leaveGroup(entry)) {
            entry.assigned = true
            log(label + ': window moved to another activity before its restore, not restoring it')
        }
        joinGroup(entry).settled = true
        dbg('window of ' + label + ' is on another activity, now in ' + entry.label)
    }

    // The first activity added beside the only one, or the last but one removed: that decides
    // whether windows' activities count (activityKeyOf).
    function onActivityListChanged() {
        for (var id in tracked) onActivitiesChanged(id)
    }

    // KWin reports a window's new monitor after moving it. A user move can leave a monitor without
    // windows of the app, which completes the closes buffered there.
    /**
     * @param {string} id
     */
    function onOutputChanged(id) {
        var entry = tracked[id]
        if (!entry) return
        // Maximized from a tile on the monitor it left (onMaxTileLeft).
        var maxTile = entry.maxTile
        if (maxTile) Qt.callLater(function () { onMaxTileLeft(id, maxTile) })
        // Sent to another monitor by the user ("Window to next screen"), not by placeLikely.
        if (entry.likely && entry.likely.output && !sameMonitor(entry.likely.output, monitorOf(entry))) settleLikely(entry)
        var group = live[entry.groupKey]
        try {
            if (group.buffer.length && finalizeLeftMonitors(group)) persist()
        } catch (e) {
            log(entry.label + ': saving after a monitor change failed: ' + e)
        }
    }

    /**
     * @param {Entry} entry
     */
    function untrack(entry) {
        delete tracked[entry.id]
        unwatchCaption(entry)
        cancelPendingTile(entry)
        entry.held = null
        disconnectSignal(entry.w, 'interactiveMoveResizeStarted', entry.moveHandler)
        disconnectSignal(entry.w, 'frameGeometryChanged', entry.geometryHandler)
        disconnectSignal(entry.w, 'tileChanged', entry.tileHandler)
        disconnectSignal(entry.w, 'desktopsChanged', entry.desktopsHandler)
        disconnectSignal(entry.w, 'minimizedChanged', entry.minimizedHandler)
        disconnectSignal(entry.w, 'activitiesChanged', entry.activitiesHandler)
        disconnectSignal(entry.w, 'outputChanged', entry.outputHandler)
        disconnectSignal(entry.w, 'desktopFileNameChanged', entry.desktopFileHandler)
        disconnectSignal(entry.w, 'maximizedAboutToChange', entry.maximizeHandler)
        disconnectSignal(entry.w, 'maximizedChanged', entry.maximizedHandler)
        disconnectSignal(entry.w, 'interactiveMoveResizeFinished', entry.moveFinishedHandler)
        unwatchMaxTile(entry.maxTile)
        unwatchMaxTile(entry.draggedMaxTile)
    }

    // ---- app identity: names KWin gives late, openings learned from them ---------------------

    // KWin may give a window its desktop file name after showing it: a window rule matching its
    // title applies when the app sets the title, and an app may set its id late. The window then
    // belongs to another app. A fresh one is restored as if it had opened as that app, and a save
    // it took from the old app's restore goes back to that restore. One that has been open a
    // while, or that the user placed, only changes app.
    /**
     * @param {string} id
     */
    function onAppKeyChanged(id) {
        var entry = tracked[id]
        if (!entry) return
        var resourceClass = String(entry.w.resourceClass)
        var cls = Engine.appKeyFor(resourceClass, entry.w.desktopFileName)
        if (entry.prediction) {
            // Still named as the app it opened as: KWin hasn't named it yet.
            if (cls === entry.prediction.from) return
            entry.prediction = null
            if (cls === entry.cls) {
                dbg(entry.label + ': KWin named it as expected')
                return
            }
            // Another app opens the same way: it is learned too below, and predictedKey stops
            // guessing for an opening two apps share, instead of guessing wrong every other time.
            log(entry.label + ': KWin named the window ' + cls + ', which opens the same way; not guessing this opening any more')
        }
        if (!cls || cls === entry.cls) return
        // Renamed again: what it was named before was a step on the way, not how that app opens.
        if (entry.learnedAs && entry.learnedAs !== cls && Engine.forgetOpening(store, entry.learnedAs, entry.openedKey, entry.openingCaption)) persist()
        var label = entry.label
        var fresh = !entry.userPlaced && Date.now() - entry.openedAt < Engine.RESTORE_TIMEOUT_MS
        var from = entry.restoredFrom
        if (fresh && from && live[entry.groupKey].session === from.session) {
            from.session.taken[from.index] = false
            from.session.remaining++
        }
        // Waiting to be tiled and maximized, and the restore stays: maximized, as it would have been.
        if (!(fresh && from)) dropPendingTile(entry)
        // The old app's save stays free for another window.
        if (fresh) entry.likely = null
        var waiting = leaveGroup(entry)
        entry.provisional = null
        cancelPendingTile(entry)
        // Waiting to be shown: the old app's restore hasn't touched it.
        if (fresh && from && !entry.held) undoRestore(entry, from)
        entry.held = null
        entry.cls = cls
        entry.resourceClass = resourceClass
        entry.restoredFrom = null
        entry.placedFrom = null
        entry.dialog = null
        if (Engine.isListed(cls, excluded) || Engine.isListed(resourceClass, excluded)) {
            // Excluded apps aren't brought back to a tile: KWin's own restore, as without the script.
            releaseMaxTile(entry)
            untrack(entry)
            dbg('window of ' + label + ' is now ' + cls + ', an excluded app: no longer tracked')
            return
        }
        var group = joinGroup(entry)
        dbg('window of ' + label + ' now belongs to ' + entry.label)
        // Renamed right after opening, untouched: its next window opening the same way is this
        // app, unless the old app's own windows have that title too.
        // At most twice per window (a name on the way, then the last): a window renaming itself
        // over and over must not fill the saved data and push out real layouts.
        if (!entry.userPlaced && entry.learnings < 2 && Date.now() - entry.openedAt < Engine.LEARN_MS && !isOwnTitle(entry.openedKey, entry.openingCaption) &&
                Engine.learnOpening(store, cls, entry.openedKey, entry.openingCaption, Date.now())) {
            entry.learnedAs = cls
            entry.learnings++
            log(entry.label + ': learned that it opens as ' + entry.openedKey + ' titled "' + entry.openingCaption + '"')
            persist()
        }
        if (fresh) {
            entry.assigned = false
            placeNewWindow(entry, group)
        } else if (waiting) {
            entry.assigned = true
        }
        if (!group.session) group.settled = true
    }

    // Whether windows of app `cls`, saved or open, have this title.
    /**
     * @param {string} cls
     * @param {string} caption
     * @returns {boolean}
     */
    function isOwnTitle(cls, caption) {
        if (Engine.captionSavedFor(store, cls, caption)) return true
        for (var id in tracked) {
            if (tracked[id].cls === cls && Engine.openingTitle(tracked[id].w.caption) === caption) return true
        }
        return false
    }

    // Puts a window back the way KWin opened it, before the old app's restore tiled, maximized
    // or moved it: otherwise the new app's restore would leave it as the old app left it.
    /**
     * @param {Entry} entry
     * @param {RestoredFrom} from
     */
    function undoRestore(entry, from) {
        var w = entry.w
        try {
            dropRetries(entry.id)
            var before = from.before
            // The app opened it maximized, or KWin tiled it: the restore didn't touch it.
            if (before.maximized || before.tile) {
                // Unless KWin had maximized it and the restore didn't keep that (unmaximizePlaced).
                if (before.maximized && entry.unmaximizedPlaced) {
                    w.setMaximize(true, true)
                    entry.placedMaximized = true
                }
                return
            }
            // Maximized from the tile the old app's save put it in: not back into it on the
            // un-maximize below.
            dropMaxTile(entry)
            if (w.tile) {
                if (typeof w.tile.unmanage === 'function') w.tile.unmanage(w)
                else w.tile = null
            }
            if (from.save.maximized) {
                // The frame stays maximized until the app follows: canPlace must not wait for it.
                if (w.maximizeMode) entry.unmaximizedUntil = Date.now() + Engine.RETRY_MAX_AGE_MS
                // Also when KWin hasn't confirmed the maximize yet (see applyMaximized).
                w.setMaximize(false, false)
            }
            setGeometry(w, before)
            entry.free = null
            // The old app's place on a missing screen is not the window's own.
            entry.home = null
            entry.provisional = null
            dbg(entry.label + ': put back as KWin opened it, before restoring it as its new app')
        } catch (e) {
            log(entry.label + ': undoing the restore of its old app failed: ' + e)
        }
    }

    // ---- observing windows -----------------------------------------------------------------

    // A rect in save shape: global position plus the position on `output`.
    /**
     * @param {KOutput | null} output
     * @param {number} x
     * @param {number} y
     * @param {number} width
     * @param {number} height
     * @returns {Geometry}
     */
    function geometryOf(output, x, y, width, height) {
        var relative = output ? output.mapFromGlobal(Qt.point(x, y)) : null
        return {
            x: Math.round(x),
            y: Math.round(y),
            width: Math.round(width),
            height: Math.round(height),
            output: output && relative ? {
                x: Math.round(relative.x),
                y: Math.round(relative.y),
                serial: String(output.serialNumber || ''),
                name: String(output.name || '')
            } : null
        }
    }

    /**
     * @param {Geometry} g
     * @returns {Geometry}
     */
    function copyGeometry(g) {
        return { x: g.x, y: g.y, width: g.width, height: g.height, output: g.output }
    }

    // { kind: 'quick', index, rel } | { kind: 'custom', path, rel } | null. Quick tiles have no
    // layoutDirection and sit directly under their root, in KWin's fixed creation order.
    // Custom tiles are found again by their child-index path from the root.
    /**
     * @param {KTile | null} tile
     * @returns {TileRef | null}
     */
    function describeTile(tile) {
        if (!tile) return null
        try {
            var path = []
            for (var node = tile; node.parent; node = node.parent) {
                var siblings = node.parent.tiles || []
                var index = -1
                for (var i = 0; i < siblings.length; i++) {
                    if (siblings[i] === node) index = i
                }
                if (index === -1 || path.length >= Engine.MAX_TILE_DEPTH) return null
                path.unshift(index)
            }
            var g = tile.relativeGeometry
            var round = /** @param {number} v */ function (v) { return Math.round(v * 10000) / 10000 }
            var rel = { x: round(g.x), y: round(g.y), width: round(g.width), height: round(g.height) }
            if (tile.layoutDirection === undefined) {
                return path.length === 1 && path[0] < Engine.QUICK_TILES ? { kind: 'quick', index: path[0], rel: rel } : null
            }
            return { kind: 'custom', path: path, rel: rel }
        } catch (e) {
            logOnce('tile', 'reading a tile failed: ' + e)
            return null
        }
    }

    // KWin moves the windows of a monitor that goes away to another one, and back when it
    // returns. Those moves are not the user's: while the window's own screen is missing, its
    // last geometry there (`home`) is what counts. A window the script placed on a fallback
    // screen belongs to its saved screen the same way. The user moving it ends this.
    /**
     * @param {{ w: KWindow, home: Home | null }} entry
     * @returns {boolean}
     */
    function isAway(entry) {
        var home = entry.home && entry.home.output
        if (!home) return false
        var screens = Workspace.screens || []
        var sameSerial = []
        for (var i = 0; i < screens.length; i++) {
            if (String(screens[i].name) === home.name) return false
            if (home.serial && String(screens[i].serialNumber) === home.serial) sameSerial.push(screens[i])
        }
        // Its screen came back under another connector name (a serial no other screen shares).
        return !(sameSerial.length === 1 && entry.w.output === sameSerial[0])
    }

    // KWin's own maximize state (MaximizeRestore is 0).
    /**
     * @param {KWindow} w
     * @returns {boolean}
     */
    function isMaximized(w) {
        return !!w.maximizeMode
    }

    // As large as the work area: never moved, never taken for the floating size. Taken for so
    // while the script is unloaded: the work area can't be read then (see workArea).
    /**
     * @param {KWindow} w
     * @returns {boolean}
     */
    function isMaximizedLike(w) {
        if (stopping) return true
        try {
            var area = Workspace.clientArea(KWin.MaximizeArea, w)
            return Math.round(w.width) >= Math.round(area.width) && Math.round(w.height) >= Math.round(area.height)
        } catch (e) {
            return false
        }
    }

    // Only records a tile, never clears one: KWin may drop the tile while it closes the
    // window, and that close must still save the tile. A floating frame clears it instead.
    /**
     * @param {string} id
     */
    function noteTile(id) {
        var entry = tracked[id]
        if (entry && entry.w.tile && !isAway(entry)) entry.tile = describeTile(entry.w.tile) || entry.tile
    }

    // KWin sets the requested tile before it moves the window into it, so tile-sized
    // frames always arrive with `tile` set and are never taken as the floating size.
    /**
     * @param {string} id
     */
    function noteGeometry(id) {
        var entry = tracked[id]
        if (!entry) return
        var w = entry.w
        try {
            var framed = framedOf(w)
            if (framed !== null) entry.framed = framed
            if (isAway(entry)) {
                if (entry.pendingTile) quickTileWhenActive(id)
                return
            }
            var frame = geometryOf(w.output, w.x, w.y, w.width, w.height)
            entry.home = frame
            // A window taken for a dialog that grew out of it (the app sized it, or the user did)
            // is the app's window after all: saved, and counted.
            if (entry.dialog && !entry.dialog.framedUnlike && !Engine.isDialog(dialogSizeOf(w), entry.dialog.saves, [])) {
                entry.dialog = null
                dbg(entry.label + ': no longer dialog-sized, the app\'s window after all')
            }
            // Unmaximized by the script and the app has followed: maximized means maximized again.
            if (entry.unmaximizedUntil && !isMaximizedLike(w)) entry.unmaximizedUntil = 0
            if (w.tile) {
                noteTile(id)
            } else if (entry.maxTile || entry.swapping) {
                // Maximized from a tile: the frames on the way back (the tile's area, as KWin
                // restores to it) are not the floating geometry.
                entry.tile = null
            } else {
                // A frame without a tile: the window left it (KWin also untiles a window it maximizes).
                entry.tile = null
                // Not when screen-sized: an app opening at its maximized size, or a maximized window
                // being dragged out (its size shrinks only once the app has followed).
                // Nor while a quick tile waits: the window waits at the tile's rect, and its pre-tile
                // geometry is the one written just before tiling (see quickTileWhenActive).
                if (!w.fullScreen && w.width >= 1 && w.height >= 1 && !isMaximized(w) && !isMaximizedLike(w) && !entry.pendingTile) {
                    entry.free = frame
                } else if (!w.fullScreen && (w.maximizeMode === 1 || w.maximizeMode === 2) && entry.free && sameMonitor(entry.free.output, frame.output)) {
                    // Maximized one way only: moves and resizes along the other one stay the
                    // user's, as KWin keeps them for its own restore geometry.
                    var free = copyGeometry(entry.free)
                    if (w.maximizeMode === 1) {
                        free.x = frame.x
                        free.width = frame.width
                    } else {
                        free.y = frame.y
                        free.height = frame.height
                    }
                    entry.free = geometryOf(w.output, free.x, free.y, free.width, free.height)
                }
            }
        } catch (e) {
            logOnce('geometry', 'reading window geometry failed: ' + e)
        }
        if (entry.pendingTile) quickTileWhenActive(id)
    }

    // ---- saving closes ---------------------------------------------------------------------

    // KWin carries a tiled or maximized window's restore geometry along when it sends the window
    // to another monitor. The floating geometry follows the same way: same place on the window's
    // current monitor.
    /**
     * @param {Geometry | null} g
     * @param {KWindow} w
     * @returns {Geometry | null}
     */
    function onCurrentMonitor(g, w) {
        var output = w.output
        if (!g || !g.output || !output || sameMonitor(g.output, monitorOf({ w: w, home: null }))) return g
        var at = output.mapToGlobal(Qt.point(g.output.x, g.output.y))
        return geometryOf(output, at.x, at.y, g.width, g.height)
    }

    // A quick tile still waiting for the window to get focus is the window's tile all the same.
    /**
     * @param {Entry} entry
     * @returns {QuickTileRef | null}
     */
    function waitingQuickTile(entry) {
        var pending = entry.pendingTile
        return pending ? { kind: 'quick', index: pending.index, rel: pending.rel || null } : null
    }

    /**
     * @param {Entry} entry
     * @returns {Save | null}
     */
    function snapshotWindow(entry) {
        var w = entry.w
        try {
            // Never shown since its restore was due (assignSave): where KWin opened it isn't the
            // user's layout, the save it waited for is.
            if (entry.held) {
                return Engine.makeSave(Object.assign({}, entry.held, {
                    caption: Engine.openingTitle(w.caption), closedAt: nextCloseTime(), closedOn: placeKeyOf(entry)
                }))
            }
            if (w.fullScreen || !(w.width >= 1) || !(w.height >= 1)) return null
            // Away only with a home (see isAway).
            var home = isAway(entry) ? entry.home : null
            var away = !!home
            /** @type {SaveFields} */
            var fields
            if (home) {
                // KWin keeps a maximized window maximized on the screen it moves it to: its
                // normal geometry at home is the one to save, as for any maximized window.
                if (isMaximized(w) && !w.tile && entry.free && sameMonitor(entry.free.output, home.output)) {
                    fields = copyGeometry(entry.free)
                    fields.maximized = w.maximizeMode
                } else {
                    fields = copyGeometry(home)
                    // A provisional placement: the save it came from, maximized or tiled.
                    fields.maximized = home.maximized || 0
                }
                dbg(entry.label + ': closed while its screen ' + (home.output ? home.output.name : '') + ' is missing, saved its place there')
            } else if (isMaximized(w) && !w.tile) {
                // Saved as its normal geometry, to maximize it with again (see applyMaximized).
                if (!entry.free) {
                    dbg(entry.label + ': closed maximized, normal geometry unknown, not saved')
                    return null
                }
                fields = copyGeometry(/** @type {Geometry} */ (onCurrentMonitor(entry.free, w)))
                fields.maximized = w.maximizeMode
                // Maximized from a tile: the tile too, to go back into it after a relaunch. Not
                // one it couldn't go back to now (moved to another monitor or desktop since, the
                // tile gone), as its restore here wouldn't either.
                if (entry.maxTile && maxTileUsable(entry)) fields.maxTile = entry.maxTile.ref
            } else if (entry.pendingTile && entry.pendingTile.maximize && entry.free) {
                // Reopened maximized from a quick tile, closed before it got focus to go into the
                // tile: saved as it was.
                fields = copyGeometry(entry.free)
                fields.maximized = entry.pendingTile.maximize
                fields.maxTile = waitingQuickTile(entry)
            } else {
                fields = geometryOf(w.output, w.x, w.y, w.width, w.height)
            }
            fields.caption = Engine.openingTitle(w.caption)
            fields.framed = entry.framed
            // When it closed, in close order (equal matches are ranked by it: Engine.closeRanks).
            fields.closedAt = nextCloseTime()
            fields.closedOn = placeKeyOf(entry)
            // The tile as last seen while the window was open: on close, KWin lets go of the window
            // before scripts hear of it, and resets the quick-tile split if no quick tile is used.
            var current = away ? null : describeTile(w.tile)
            if (w.tile && !current && !away) dbg(entry.label + ': closed in a tile that could not be identified')
            var tile = fields.maxTile ? null : entry.tile || current || waitingQuickTile(entry) || (home && home.tile) || null
            fields.tile = tile
            fields.free = tile ? (home ? (home.tile ? home.free : entry.free) : onCurrentMonitor(entry.free, w)) : null
            if (tile) {
                dbg(entry.label + ': closed in ' + tile.kind + ' tile ' +
                    (tile.kind === 'quick' ? tile.index : '[' + tile.path.join(',') + ']') +
                    (tile.rel ? ' at ' + percentText(tile.rel) : '') +
                    (current ? '' : ' (last tile seen, none at close)') +
                    (fields.free ? ', pre-tile ' + fields.free.width + 'x' + fields.free.height : ', pre-tile size unknown'))
            }
            return Engine.makeSave(fields)
        } catch (e) {
            log(entry.label + ': saving the window failed: ' + e)
            return null
        }
    }

    // Forgets a window. Returns true when new saves were made: it was the app's last window on
    // its monitor.
    /**
     * @param {string} id
     * @returns {boolean}
     */
    function releaseWindow(id) {
        var entry = tracked[id]
        var group = live[entry.groupKey]
        removeFromArray(group.open, id)
        // A window still awaiting its restore shows the app's default placement, not the user's layout.
        // Nor a window taken for an app KWin hasn't confirmed: it may belong to another.
        // Nor a window set aside (see matchFor): a dialog without a parent, or one framed unlike the
        // app's saves; its place isn't the app's layout. Unless the latter closes as the app's only
        // window: a splash or welcome screen closes beside the main window, so it is the app's
        // window, its title bar changed (an app switched to drawing its own), and saved.
        var aside = !!entry.dialog && !(entry.dialog.framedUnlike && !group.open.length)
        var skipSave = !!entry.prediction || aside || (!!group.session && group.session.pending.indexOf(id) !== -1)
        if (group.session) removeFromArray(group.session.pending, id)
        // Snapshot first: untrack() drops what the window was still waiting for (its quick tile).
        var snap = null
        try {
            snap = skipSave ? null : snapshotWindow(entry)
        } finally {
            untrack(entry)
        }
        if (snap) {
            // Untouched: it may hand over to a window opening next (handOff).
            var w = entry.w
            // A drag counts even back to where it was: out of a tile and into it again.
            var handoff = !entry.userPlaced && Engine.keepsPlacement(snap, entry.placedFrom, entry.opened)
                ? { resourceClass: entry.resourceClass, pid: w.pid > 0 ? w.pid : 0, fixedSize: !w.resizeable } : null
            group.buffer.push({ closeTime: Date.now(), snap: snap, monitor: snap.output, from: entry.placedFrom, handoff: handoff })
            if (group.buffer.length > Engine.MAX_BUFFER) group.buffer.shift()
        }
        var saved = finalizeLeftMonitors(group)
        if (!group.open.length) delete live[group.key]
        return saved
    }

    // Saves the closes of every monitor the app has no window on any more: its last window there
    // closed, or was moved to another monitor or desktop.
    /**
     * @param {Group} group
     * @returns {boolean}
     */
    function finalizeLeftMonitors(group) {
        /** @type {(SavedScreen | null)[]} */
        var monitors = []
        group.buffer.forEach(function (close) {
            if (!monitors.some(function (m) { return sameMonitor(m, close.monitor) })) monitors.push(close.monitor)
        })
        var saved = false
        monitors.forEach(function (monitor) {
            if (!hasWindowOn(group, monitor) && finalizeMonitor(group, monitor)) saved = true
        })
        return saved
    }

    // The windows that closed together on one monitor (each within BURST_MS of the next) become
    // that monitor's part of the group's layout (layoutKeyOf), or of the latest layout it
    // restored from (borrowed). Other monitors keep theirs, except the saves these windows were
    // placed from: a window moved here keeps no save where it left. Desktops and activities sharing a
    // layout close their groups one after another (a logout): the windows others closed on this
    // monitor in the same burst stay part of it.
    /**
     * @param {Group} group
     * @param {SavedScreen | null} monitor
     * @returns {boolean}
     */
    function finalizeMonitor(group, monitor) {
        /** @type {Close[]} */
        var closed = []
        /** @type {Close[]} */
        var others = []
        for (var i = 0; i < group.buffer.length; i++) {
            (sameMonitor(group.buffer[i].monitor, monitor) ? closed : others).push(group.buffer[i])
        }
        group.buffer = others
        if (!closed.length) return false
        /** @type {Save[]} */
        var saves = []
        // The saves these windows were placed from: each is replaced by the window's new save.
        // Only for closes kept here, or a window would lose its old save and its new one.
        /** @type {Save[]} */
        var replaced = []
        var last = closed[closed.length - 1].closeTime
        for (var j = closed.length - 1; j >= 0 && last - closed[j].closeTime <= Engine.BURST_MS; j--) {
            saves.unshift(closed[j].snap)
            var from = closed[j].from
            if (from) replaced.push(from)
            last = closed[j].closeTime
        }
        var own = Engine.layoutFor(store, group.cls, group.layoutKey)
        var layout = own || group.borrowed
        var sharedBurst = own ? burstBefore(own.saves, saves[0].closedAt) : []
        var kept = []
        for (var k = 0; layout && k < layout.saves.length; k++) {
            var save = layout.saves[k]
            if (sameMonitor(save.output, monitor)) {
                // Another desktop's or activity's close: this group's own earlier ones are replaced, as always.
                if (sharedBurst.indexOf(save) !== -1 && save.closedOn !== group.placeKey && replaced.indexOf(save) === -1) kept.push(save)
                continue
            }
            // By identity: the store keeps a layout's save objects while the script runs (recordLayout
            // and the sessions reuse them). A monitor the app still has windows on keeps them until
            // its own closes rewrite it, so a crash meanwhile loses nothing.
            if (replaced.indexOf(save) !== -1 && !hasWindowOn(group, save.output)) {
                dbg(group.label + ': dropped the save on ' + (save.output ? save.output.name : 'no screen') + ' of a window moved away from it')
                continue
            }
            kept.push(save)
        }
        // The app's only window here, which may hand over to the app's window (handOff).
        var handoff = closed.length === 1 ? closed[0].handoff : null
        var before = handoff ? Engine.layoutBefore(store, group.cls, group.layoutKey) : null
        var recorded = Engine.recordLayout(store, group.cls, group.layoutKey, kept.concat(saves), Date.now())
        log(group.label + ' closed' + (monitor ? ' on ' + monitor.name : '') + ', saved ' + saves.length + ' window(s)')
        if (handoff && before) {
            pruneHandoffs(Date.now())
            handoffs.push({
                from: handoff, cls: group.cls, placeKey: group.placeKey, layoutKey: group.layoutKey, caption: saves[0].caption,
                until: Date.now() + Engine.HANDOFF_MS, recorded: recorded, before: before
            })
        }
        return true
    }

    // The saves that closed in the burst ending at `start` (each within BURST_MS of the next, by
    // close time, on any monitor, as closeRanks reads bursts).
    /**
     * @param {Save[]} saves
     * @param {number} start
     * @returns {Save[]}
     */
    function burstBefore(saves, start) {
        var earlier = saves.filter(function (s) { return s.closedAt > 0 && s.closedAt <= start })
        earlier.sort(function (a, b) { return b.closedAt - a.closedAt })
        var burst = []
        for (var i = 0; i < earlier.length && start - earlier[i].closedAt <= Engine.BURST_MS; i++) {
            burst.push(earlier[i])
            start = earlier[i].closedAt
        }
        return burst
    }

    // ---- screens and monitors --------------------------------------------------------------

    // Serial + name first, then a serial no other screen shares (identical monitor
    // models often report the same one), then the connector name.
    /**
     * @param {MonitorRef} saved
     * @returns {KOutput | null}
     */
    function resolveOutput(saved) {
        var screens = Workspace.screens || []
        var bySerial = []
        var byName = null
        for (var i = 0; i < screens.length; i++) {
            var serialMatch = !!saved.serial && String(screens[i].serialNumber) === saved.serial
            var nameMatch = !!saved.name && String(screens[i].name) === saved.name
            if (serialMatch && nameMatch) return screens[i]
            if (serialMatch) bySerial.push(screens[i])
            if (nameMatch && !byName) byName = screens[i]
        }
        if (bySerial.length === 1) return bySerial[0]
        return byName || bySerial[0] || null
    }

    // The monitor a window belongs to, as a saved screen: its own while KWin keeps it on
    // another one (see isAway).
    /**
     * @param {{ w: KWindow, home: Home | null }} entry
     * @returns {MonitorRef | null}
     */
    function monitorOf(entry) {
        // Away only with a home (see isAway).
        if (entry.home && isAway(entry)) return entry.home.output
        var output = entry.w.output
        return output ? { name: String(output.name || ''), serial: String(output.serialNumber || '') } : null
    }

    // Saved screens are the same monitor when they resolve to the same connected screen, or,
    // when neither is connected, have the same name and serial.
    /**
     * @param {MonitorRef | null} a
     * @param {MonitorRef | null} b
     * @returns {boolean}
     */
    function sameMonitor(a, b) {
        if (!a || !b) return !a && !b
        var screenA = resolveOutput(a)
        var screenB = resolveOutput(b)
        if (screenA || screenB) return screenA === screenB
        return a.name === b.name && a.serial === b.serial
    }

    // Whether the app has a window open on `monitor` (undefined: on any; null is a save's "no
    // screen"). A window set aside (see matchFor: a dialog without a parent, or one framed unlike
    // the saves) doesn't count: the app's window still gets restored.
    /**
     * @param {Group} group
     * @param {MonitorRef | null | undefined} monitor
     * @param {string} [exceptId]
     * @returns {boolean}
     */
    function hasWindowOn(group, monitor, exceptId) {
        for (var i = 0; i < group.open.length; i++) {
            var other = tracked[group.open[i]]
            if (group.open[i] === exceptId || !other || other.dialog) continue
            if (monitor === undefined || sameMonitor(monitorOf(other), monitor)) return true
        }
        return false
    }

    // The desktop shown on `output`: KWin 6.7 can show a different one on each monitor.
    /**
     * @param {KOutput | null} output
     * @returns {KVirtualDesktop}
     */
    function currentDesktopOn(output) {
        try {
            if (output && typeof Workspace.currentDesktopForScreen === 'function') return Workspace.currentDesktopForScreen(output)
        } catch (e) {}
        return Workspace.currentDesktop
    }

    // Unknown while the script is unloaded: KWin deletes a declarative script's `KWin` object
    // before its root item, so reading KWin.MaximizeArea from Component.onDestruction crashes KWin
    // (DeclarativeScript, scripting.cpp).
    /**
     * @param {KOutput | null} output
     * @returns {KRect | null}
     */
    function workArea(output) {
        if (stopping) return null
        try {
            return Workspace.clientArea(KWin.MaximizeArea, output, currentDesktopOn(output))
        } catch (e) {
            return null
        }
    }

    /**
     * @returns {KOutput | null}
     */
    function outputUnderCursor() {
        try {
            var at = Workspace.screenAt(Workspace.cursorPos)
            if (at) return at
        } catch (e) {}
        try {
            return Workspace.activeScreen
        } catch (e) {
            return null
        }
    }

    /**
     * @param {number} x
     * @param {number} y
     * @returns {boolean}
     */
    function isOnScreen(x, y) {
        var screens = Workspace.screens || []
        for (var i = 0; i < screens.length; i++) {
            var g = screens[i].geometry
            if (x >= g.x && x < g.x + g.width && y >= g.y && y < g.y + g.height) return true
        }
        return false
    }

    // ---- restore sessions ------------------------------------------------------------------

    // A fresh start restores the app's whole layout (layoutKeyOf), each window back on its own
    // monitor. An app already running here restores a new window only from the layout of the
    // monitor KWin opened it on, and only if the app has no other window there.
    // An app with only windows set aside open (see matchFor) hasn't started yet: a fresh start.
    /**
     * @param {Entry} entry
     * @returns {boolean}
     */
    function startSessionFor(entry) {
        var group = live[entry.groupKey]
        if (!group.settled || !hasWindowOn(group, undefined, entry.id)) return startSession(group, null)
        var monitor = monitorOf(entry)
        return !hasWindowOn(group, monitor, entry.id) && startSession(group, monitor)
    }

    // Only the group's layout is restored (layoutKeyOf): its own desktop's when desktops are
    // remembered separately, else the one all desktops share. A desktop or activity the app
    // never closed on borrows one, read only (Engine.layoutToBorrow): its first close there gives
    // it its own. With `monitor`, only that monitor's part of it.
    // An app keyed by its desktop file name that has nothing saved under that key yet (saved by
    // a version that keyed by window class) restores once from its class's layout, read only.
    // A web app shared that layout with its browser: only windows whose caption matches take a
    // save from it.
    /**
     * @param {Group} group
     * @param {MonitorRef | null} monitor
     * @returns {boolean}
     */
    function startSession(group, monitor) {
        var saved = Engine.layoutFor(store, group.cls, group.layoutKey)
        var borrowed = !saved && Engine.layoutToBorrow(store, group.cls, group.layoutKey)
        if (borrowed) saved = group.borrowed = borrowed
        var legacy = !saved && !!group.legacyCls && !Engine.hasLayouts(store.apps[group.cls])
        if (legacy && group.legacyCls) saved = Engine.legacyLayoutFor(store, group.legacyCls, group.layoutKey)
        if (!saved) return false
        var saves = saved.saves
        if (monitor) {
            saves = []
            for (var i = 0; i < saved.saves.length; i++) {
                if (sameMonitor(saved.saves[i].output, monitor)) saves.push(saved.saves[i])
            }
            if (!saves.length) return false
        }
        if (!legacy) saved.lastAccess = store.apps[group.cls].lastAccess = Date.now()
        group.session = {
            saves: saves, ranks: Engine.closeRanks(saves), monitor: monitor, taken: [], remaining: saves.length, pending: [], deadline: 0,
            captionOnly: legacy && Engine.isSubApp(group.cls, group.legacyCls)
        }
        dbg(group.label + ': restore session started - ' + saves.length + ' saved window(s)' +
            (monitor ? ' for ' + monitor.name + ', where it has no window yet' : '') +
            (legacy ? ' saved under ' + group.legacyCls + ' by an earlier version' : '') +
            (borrowed ? ' borrowed from where it was last used (none saved here yet)' : ''))
        ensureTick()
        return true
    }

    /**
     * @param {Session} session
     */
    function extendSession(session) {
        session.deadline = Math.max(session.deadline, Date.now() + Engine.RESTORE_TIMEOUT_MS)
    }

    /**
     * @param {Group} group
     */
    function closeSession(group) {
        group.session = null
        group.settled = true
    }

    /**
     * @param {Group} group
     * @param {Entry} entry
     */
    function joinSession(group, entry) {
        // Called once a session runs (placeNewWindow).
        var session = /** @type {Session} */ (group.session)
        session.pending.push(entry.id)
        extendSession(session)
        watchCaption(entry)
        tryAssign(entry.id)
    }

    /**
     * @param {Entry} entry
     */
    function watchCaption(entry) {
        if (!entry.captionHandler) entry.captionHandler = connectSignal(entry.w, 'captionChanged', function () { tryAssign(entry.id) })
    }

    /**
     * @param {Entry} entry
     */
    function unwatchCaption(entry) {
        disconnectSignal(entry.w, 'captionChanged', entry.captionHandler)
        entry.captionHandler = null
    }

    /**
     * @param {string} id
     */
    function onUserMoveResize(id) {
        var entry = tracked[id]
        if (!entry) return
        if (entry.maxTile) {
            // KWin keeps the restore target it has now for a maximize that ends the drag (Escape,
            // a drop on the top edge: Window::updateElectricGeometryRestore).
            entry.maxTile.targetAtDrag = entry.maxTile.swapped && entry.w.move && entry.free ? copyGeometry(entry.free) : null
            // A move only: KWin un-maximizes a resized window to the resized geometry itself.
            if (entry.w.move) startSwapBack(entry)
        }
        if (entry.userPlaced) return
        entry.userPlaced = true
        entry.provisional = null
        entry.held = null
        entry.home = null
        cancelPendingTile(entry)
        settleLikely(entry)
        var session = live[entry.groupKey].session
        if (entry.assigned || !session) return
        entry.assigned = true
        unwatchCaption(entry)
        removeFromArray(session.pending, id)
        log(entry.label + ': window placed by the user, not restoring it')
    }

    // A window's size as Engine.isDialog reads it.
    /**
     * @param {KWindow} w
     * @returns {DialogSize}
     */
    function dialogSizeOf(w) {
        return {
            width: Math.round(w.width),
            height: Math.round(w.height),
            clientWidth: Math.round(w.clientGeometry ? w.clientGeometry.width : w.width),
            minWidth: w.minSize ? Math.round(w.minSize.width) : 0
        }
    }

    // A window as Engine.bestMatch compares it.
    /**
     * @param {Entry} entry
     * @returns {LiveWindow}
     */
    function liveWindowOf(entry) {
        var w = entry.w
        return {
            caption: Engine.openingTitle(w.caption), width: Math.round(w.width), height: Math.round(w.height), framed: entry.framed,
            maximized: w.maximizeMode === 3, placedMaximized: entry.placedMaximized
        }
    }

    // Whether KWin draws a title bar on the window: its frame is taller than its client area.
    // Unknown (null) when KWin itself turned it off (noBorder: a rule, "No titlebar", borderless
    // maximized windows): only an app's own choice tells its windows apart. And while the window
    // is maximized or fullscreen, or fills the work area: KWin drops the title bar of a window
    // going fullscreen (or maximized, with some decorations) and changes its frame before it
    // confirms the state (XdgToplevelWindow::handleRoleCommit).
    /**
     * @param {KWindow} w
     * @returns {boolean | null}
     */
    function framedOf(w) {
        if (w.maximizeMode || w.fullScreen || w.noBorder || !w.clientGeometry || isMaximizedLike(w)) return null
        return w.height - w.clientGeometry.height >= 1
    }

    // `scores` (optional): this window's caption scores against the session's saves, kept by a
    // caller that matches it again (endSession). With `others`, the other waiting windows, it
    // also tells whether the match is decided (tryAssign).
    /**
     * @param {Entry} entry
     * @param {Session} session
     * @param {number[]} [scores]
     * @param {LiveWindow[]} [others]
     * @returns {Match | null}
     */
    function matchFor(entry, session, scores, others) {
        var w = entry.w
        var caption = Engine.openingTitle(w.caption)
        scores = scores || []
        var taken = session.taken
        if (session.captionOnly) {
            // The class's layout holds another app's windows (the browser of a web app):
            // only a caption tells them apart, so saves with another caption are out.
            taken = session.taken.slice()
            for (var i = 0; i < session.saves.length; i++) {
                if (taken[i]) continue
                if (scores[i] === undefined) scores[i] = Engine.captionScore(session.saves[i].caption, caption)
                if (scores[i] < Engine.CAPTION_FALLBACK) taken[i] = true
            }
        }
        // Not the app's window but a dialog shown without a parent (Engine.isDialog): Gecko's
        // primary-password prompt opens that way before the main window, and took the main
        // window's maximized or tiled state, then saved it as the app's layout. Judged against
        // the saves this window could take; noteGeometry looks again when its size changes.
        var size = dialogSizeOf(w)
        if (Engine.isDialog(size, session.saves, taken)) {
            if (!entry.dialog) log(entry.label + ': "' + caption + '" is a dialog-sized window (much smaller than the ' +
                'app\'s saved windows, at its minimum width): left as it is, not saved')
            entry.dialog = { saves: session.saves.filter(function (s, i) { return !taken[i] }), framedUnlike: false }
            return null
        }
        // Framed unlike every save of the restore (a splash or welcome screen without a title bar,
        // QGIS's or Kdenlive's, before the framed main window): not restored, not saved, and the
        // main window, opening beside it, is the app's first. Every save, taken or not: a second
        // window framed like one the first took only finds no save of its own.
        if (Engine.isFramedUnlike(entry.framed, session.saves, [])) {
            if (!entry.dialog) log(entry.label + ': "' + caption + '" has ' + (entry.framed ? 'a' : 'no') + ' title bar, unlike ' +
                'the app\'s saved windows (a splash or welcome screen): left as it is, not saved')
            entry.dialog = { saves: [], framedUnlike: true }
            return null
        }
        var liveWindow = liveWindowOf(entry)
        var match = Engine.bestMatch(session.saves, liveWindow, taken, scores, session.ranks)
        // A window that can't be resized (other than by asking for fullscreen) always opens at its
        // size, which its own saves have. Matched by neither title nor size, only as the save
        // left, and far from its size, it is another window: a splash screen (LibreOffice's) took
        // the app window's place, off centre.
        if (match && match.tier === 5 && !w.resizeable && !w.fullScreen && !Engine.nearSize(size, session.saves[match.index])) {
            dbg(entry.label + ': "' + caption + '" can\'t be resized and matches no save by title or size: left as it is')
            return null
        }
        // A save that doesn't record its title bar (made by an older version, or only ever seen
        // maximized) can't be told from a splash screen's by it. A window without a title bar,
        // smaller both ways, taking it on neither title nor size, is likely one (QGIS's, the first
        // launch with older saves): left as it is. Still counted and saved, so the window of an
        // app drawing its own title bar misses one restore, and its save then records it.
        if (match && match.tier === 5 && entry.framed === false && Engine.smallerUnframed(size, session.saves[match.index])) {
            dbg(entry.label + ': "' + caption + '" has no title bar and is smaller than the save, which records none: left as it is')
            return null
        }
        // Placed already (placeLikely): only another save's own title moves it on, not a page no
        // save has. A window titled like its save now comes first (its score is higher).
        var likely = entry.likely ? session.saves.indexOf(entry.likely) : -1
        if (likely !== -1 && !taken[likely] && (!match || match.score < 100)) {
            match = { index: likely, tier: 2, dims: 0, score: 0, rank: session.ranks[likely] }
        }
        // A save after all (its title or size changed): the app's window.
        if (match) {
            entry.dialog = null
            if (others) {
                var retitled = liveWindow.caption !== entry.openingCaption
                match.decided = Engine.isDecided(session.saves, taken, match, liveWindow, others, retitled)
                match.likely = Engine.isLikely(session.saves, taken, match, liveWindow, others, retitled)
            }
        }
        return match
    }

    // Decided matches apply at once (Engine.isDecided); the rest wait for their title, the app's
    // other windows, or the deadline. A likely one is placed meanwhile (placeLikely).
    /**
     * @param {string} id
     */
    function tryAssign(id) {
        var entry = tracked[id]
        if (!entry || entry.assigned) return
        var group = live[entry.groupKey]
        var session = group.session
        if (!session) return
        var others = session.pending.filter(function (p) { return p !== id }).map(function (p) { return liveWindowOf(tracked[p]) })
        var match = matchFor(entry, session, [], others)
        if (!match) return
        if (!match.decided) {
            if (match.likely) placeLikely(entry, session.saves[match.index])
            return
        }
        assignSave(entry, session, match, false)
        if (session.remaining === 0) {
            endSession(group)
            return
        }
        // A save and a window fewer: another window's match may be decided now.
        var waiting = session.pending.slice()
        for (var i = 0; i < waiting.length; i++) tryAssign(waiting[i])
    }

    // Puts a maximized window where its title says (Engine.isLikely), without taking the save: the
    // window still waits, and its restore is settled as if it hadn't been placed (assignSave), or
    // by the user taking the window (settleLikely). Not on a missing monitor, nor a window KWin's
    // placement maximized (unmaximizePlaced): another save couldn't replace that placement.
    /**
     * @param {Entry} entry
     * @param {Save} save
     */
    function placeLikely(entry, save) {
        if (entry.likely === save || entry.requestedMode !== 3 || !isShownNow(entry.w)) return
        if (save.output && !resolveOutput(save.output)) return
        if (entry.placedMaximized) return
        var before = entry.likely
        entry.likely = null // its own un-maximize isn't the user's (onMaximizeAboutToChange)
        try {
            if (!applySave(entry, save, Date.now() + Engine.RESTORE_TIMEOUT_MS)) {
                entry.likely = before
                return
            }
        } catch (e) {
            log(entry.label + ': placing the window failed: ' + e)
            return
        }
        entry.likely = save
        dbg(entry.label + ': placed by its title, until its restore is settled')
    }

    // A window placed by its title keeps that save once the user takes it (moved, un-maximized,
    // sent to another monitor or desktop): its title doesn't move it any more.
    /**
     * @param {Entry} entry
     */
    function settleLikely(entry) {
        var save = entry.likely
        entry.likely = null
        // Nothing placed, also while it is in no group (undoRestore un-maximizes it between two).
        if (!save) return
        var session = live[entry.groupKey].session
        if (!session) return
        entry.assigned = true
        unwatchCaption(entry)
        removeFromArray(session.pending, entry.id)
        var index = session.saves.indexOf(save)
        if (session.taken[index]) {
            entry.placedFrom = null // another window's meanwhile
        } else {
            session.taken[index] = true
            session.remaining--
            if (session.remaining === 0) session.deadline = 0 // over at the next tick
        }
    }

    /**
     * @param {Entry} entry
     * @param {Session} session
     * @param {Match} match
     * @param {boolean} bestEffort
     */
    function assignSave(entry, session, match, bestEffort) {
        session.taken[match.index] = true
        session.remaining--
        entry.assigned = true
        var w = entry.w
        // What the window was like before: an undo (see undoRestore) reverts only what changed.
        entry.restoredFrom = {
            session: session, index: match.index, save: session.saves[match.index],
            before: { x: w.x, y: w.y, w: w.width, h: w.height, maximized: w.maximizeMode || 0, tile: w.tile || null }
        }
        unwatchCaption(entry)
        removeFromArray(session.pending, entry.id)
        var placed = entry.likely === session.saves[match.index]
        entry.likely = null
        if (placed) {
            log(entry.label + ': restored window to saved state (placed by its title)')
            return
        }
        // KWin suspends an app whose window was shown and is hidden now: a size written then is lost,
        // also once the window is shown, and a maximized or tiled window keeps its old size. So a
        // restore due meanwhile (the deadline, a late title) waits until the window is shown
        // (restoreShown). Not one due as the window opens, even if hidden (a window rule): the app
        // isn't suspended yet.
        if (!entry.opening && !isShownNow(w)) {
            entry.held = session.saves[match.index]
            log(entry.label + ': the window is hidden, restoring it once it is shown')
            return
        }
        var moved = false
        try {
            moved = applySave(entry, session.saves[match.index], Date.now() + Engine.RESTORE_TIMEOUT_MS)
        } catch (e) {
            log(entry.label + ': placing the window failed: ' + e)
            return
        }
        var mode = bestEffort ? 'best effort' : (moved ? 'moved' : 'left as is')
        log(entry.label + ': restored window to saved state (' + mode + '), caption match ' + Math.round(match.score) + '%')
    }

    // Deadline: give each waiting window the best remaining save, best pair first.
    /**
     * @param {Group} group
     */
    function endSession(group) {
        // Called for a running session (tryAssign, sweepSessions).
        var session = /** @type {Session} */ (group.session)
        // Caption scores don't change while the sweep runs: each pair is scored once.
        /** @type {Record<string, number[]>} */
        var scores = {}
        for (;;) {
            var best = null
            for (var i = 0; i < session.pending.length; i++) {
                var id = session.pending[i]
                var match = matchFor(tracked[id], session, scores[id] || (scores[id] = []))
                if (match && (!best || Engine.isBetterMatch(match, best.match))) best = { id: session.pending[i], match: match }
            }
            if (!best) break
            assignSave(tracked[best.id], session, best.match, true)
        }
        session.pending.slice().forEach(function (p) {
            unwatchCaption(tracked[p])
            settleLikely(tracked[p])
        })
        closeSession(group)
        dbg(group.label + ': restore session ended')
    }

    // ---- restores waiting for a hidden window -----------------------------------------------

    // Whether the user could see the window: on the desktop its monitor shows, on the current
    // activity, not minimized.
    /**
     * @param {KWindow} w
     * @returns {boolean}
     */
    function isShownNow(w) {
        var activities = w.activities || []
        if (w.minimized) return false
        if (activities.length && Workspace.currentActivity && activities.indexOf(Workspace.currentActivity) === -1) return false
        return !!w.onAllDesktops || !w.desktops.length || w.desktops.indexOf(currentDesktopOn(w.output)) !== -1
    }

    // Another desktop or activity is shown, or a window waiting for its restore or its quick tile
    // was minimized, brought back or sent to another activity. From a later event: KWin is still
    // switching here.
    function onShownChanged() {
        Qt.callLater(restoreShown)
    }

    function restoreShown() {
        for (var id in tracked) {
            var entry = tracked[id]
            var save = entry.held
            if (!save && !entry.pendingTile) continue
            var shown = isShownNow(entry.w)
            // A hidden window gets no focus: its time to get it, for its quick tile, starts once it
            // is shown. Not for one saved maximized, which is maximized after a short wait anyway.
            var pending = entry.pendingTile
            if (pending && !pending.maximize) {
                if (!shown && Date.now() <= pending.until) pending.until = Infinity
                else if (shown && pending.until === Infinity) pending.until = Date.now() + Engine.RESTORE_TIMEOUT_MS
            }
            if (!save || !shown) continue
            entry.held = null
            try {
                applySave(entry, save, Date.now() + Engine.RESTORE_TIMEOUT_MS)
                log(entry.label + ': restored window to saved state, now that it is shown')
            } catch (e) {
                log(entry.label + ': placing the window failed: ' + e)
            }
        }
    }

    // ---- placement -------------------------------------------------------------------------

    // Windows that KWin, the app or the user is managing right now are never moved. A window
    // the script just unmaximized still shows its maximized frame until the app follows.
    /**
     * @param {KWindow} w
     * @returns {boolean}
     */
    function canPlace(w) {
        var entry = tracked[String(w.internalId)]
        var unmaximized = !!entry && entry.unmaximizedUntil > Date.now()
        return !w.tile && !w.fullScreen && w.moveable && !w.move && !w.resize && (unmaximized || !isMaximizedLike(w))
    }

    /**
     * @param {number} saved
     * @param {number | undefined} min
     * @param {number | undefined} max
     * @param {number} limit
     * @returns {number}
     */
    function fitLength(saved, min, max, limit) {
        var upper = max ? Math.min(Math.floor(max), limit) : limit
        return Math.max(min ? Math.ceil(min) : 0, Math.min(saved, upper))
    }

    // Returns { rect, provisional, output } or null. `provisional` means the saved screen is
    // missing and a fallback screen was used; the size then fits that screen.
    /**
     * @param {KWindow} w
     * @param {Geometry} save
     * @returns {Target | null}
     */
    function targetFor(w, save) {
        var virtual = Workspace.virtualScreenGeometry
        if (!virtual || virtual.width <= 0 || virtual.height <= 0) return null
        var x = save.x
        var y = save.y
        var output = null
        var provisional = false
        if (save.output) {
            output = resolveOutput(save.output)
            if (!output) {
                output = Workspace.screens.length === 1 ? Workspace.screens[0] : outputUnderCursor()
                provisional = true
            }
            if (output) {
                var position = output.mapToGlobal(Qt.point(save.output.x, save.output.y))
                x = position.x
                y = position.y
            }
        }
        var bounds = (provisional && output && workArea(output)) || virtual
        // KWin's minSize and maxSize are the client's: the frame adds the title bar and borders.
        // 0 is no limit.
        var padW = w.clientGeometry ? Math.max(0, w.width - w.clientGeometry.width) : 0
        var padH = w.clientGeometry ? Math.max(0, w.height - w.clientGeometry.height) : 0
        var minW = w.minSize && w.minSize.width > 0 ? w.minSize.width + padW : 0
        var minH = w.minSize && w.minSize.height > 0 ? w.minSize.height + padH : 0
        var maxW = w.maxSize && w.maxSize.width > 0 ? w.maxSize.width + padW : 0
        var maxH = w.maxSize && w.maxSize.height > 0 ? w.maxSize.height + padH : 0
        var width = w.resizeable ? fitLength(save.width, minW, maxW, bounds.width) : w.width
        var height = w.resizeable ? fitLength(save.height, minH, maxH, bounds.height) : w.height
        x = Math.max(virtual.x, Math.min(x, virtual.x + virtual.width - width))
        y = Math.max(virtual.y, Math.min(y, virtual.y + virtual.height - height))
        // On its own monitor: if that got smaller since (resolution, scale, another monitor on the
        // connector), the window is fitted to it rather than pushed onto the next one; KWin also
        // maximizes a window on the monitor under the centre of the geometry written. And its
        // title bar not under a panel moved to the top since.
        if (output && !provisional) {
            var g = output.geometry
            var own = workArea(output) || g
            var cx = x + width / 2
            var cy = y + height / 2
            if (cx < g.x || cx >= g.x + g.width || cy < g.y || cy >= g.y + g.height) {
                if (w.resizeable) {
                    width = fitLength(width, minW, maxW, own.width)
                    height = fitLength(height, minH, maxH, own.height)
                }
                x = Math.max(own.x, Math.min(x, own.x + own.width - width))
                y = Math.max(own.y, Math.min(y, own.y + own.height - height))
            } else if (y < own.y) {
                y = own.y
            }
        }
        // The virtual bounding box has gaps between unequal screens: keep the title bar reachable.
        var area = !isOnScreen(x + width / 2, y) && workArea(output || outputUnderCursor())
        if (area) {
            x = Math.max(area.x, Math.min(x, area.x + area.width - width))
            y = Math.max(area.y, Math.min(y, area.y + area.height - height))
        }
        return { rect: { x: Math.round(x), y: Math.round(y), w: Math.round(width), h: Math.round(height) }, provisional: provisional, output: output }
    }

    /**
     * @param {KWindow} w
     * @param {PixelRect} target
     * @returns {boolean}
     */
    function rectEquals(w, target) {
        return Math.round(w.x) === target.x && Math.round(w.y) === target.y &&
               Math.round(w.width) === target.w && Math.round(w.height) === target.h
    }

    /**
     * @param {string} id
     */
    function dropRetries(id) {
        for (var i = retries.length - 1; i >= 0; i--) {
            if (retries[i].id === id) retries.splice(i, 1)
        }
    }

    /**
     * @param {KWindow} w
     * @param {PixelRect} rect
     */
    function setGeometry(w, rect) {
        w.frameGeometry = Qt.rect(rect.x, rect.y, rect.w, rect.h)
    }

    // Where a save puts a window: on its own monitor, or provisionally on another (its own is
    // missing), until `until`.
    /**
     * @param {Entry} entry
     * @param {Save} save
     * @param {Target} target
     * @param {number} until
     */
    function notePlacement(entry, save, target, until) {
        entry.provisional = target.provisional ? { save: save, until: until } : null
        if (target.provisional) entry.home = save // the whole save: maximized and tile included
        // Placed on the save's own monitor: a close elsewhere takes this save along (issue #8).
        // Not when its monitor is missing: the window didn't leave it, the script couldn't get there.
        entry.placedFrom = target.provisional ? null : save
    }

    // Moves a window onto another monitor at the size it has, near `rect` (on that monitor). KWin
    // applies a move at once on Wayland, and has the window on that monitor from then on
    // (WaylandWindow::updateGeometry); a new size waits for the app's acknowledgement, and the
    // monitor with it. Not if the window, at its size, can't have its centre on that monitor.
    /**
     * @param {KWindow} w
     * @param {KOutput} output
     * @param {PixelRect} rect
     */
    function moveOntoOutput(w, output, rect) {
        var g = output.geometry
        var width = Math.round(w.width)
        var height = Math.round(w.height)
        var x = Math.max(g.x, Math.min(rect.x, g.x + g.width - width))
        var y = Math.max(g.y, Math.min(rect.y, g.y + g.height - height))
        if (x + width / 2 >= g.x + g.width || y + height / 2 >= g.y + g.height) return
        setGeometry(w, { x: x, y: y, w: width, h: height })
    }

    // Returns true when the window was moved. A provisional placement may be redone
    // until `until` if the saved screen shows up (see reapplyProvisional).
    // A tiled save first goes to its pre-tile geometry and is then tiled, so KWin keeps that
    // geometry as the one a drag out of the tile gives back. Without its saved screen or its
    // tile, it restores as plain geometry at the tile rect, as untiled saves do.
    /**
     * @param {Entry} entry
     * @param {Save} save
     * @param {number} until
     * @returns {boolean}
     */
    function applySave(entry, save, until) {
        var w = entry.w
        /** @type {Tiling | null} */
        var behind = null
        /** @type {Target | null} */
        var floating = null
        if (save.maximized && w.maximizable) {
            // Maximized from a tile: put back into the tile at its floating geometry, then
            // maximized from it (startTile), so that a restore goes back into the tile. Not a window
            // already maximized or tiled (canPlace): put into a tile, it would leave the maximize.
            if (save.maxTile && restoreTiles && restoreMaximizedTile && w.resizeable && !w.maximizeMode && canPlace(w)) {
                floating = targetFor(w, save)
                behind = floating && !floating.provisional ? planTile(entry, save, true) : null
            }
            if (!behind) return applyMaximized(entry, save, until)
            behind.maximize = save.maximized
        }
        if (!save.maximized) unmaximizePlaced(entry)
        if (!canPlace(w)) return false
        var tiling = behind || (restoreTiles && save.tile && w.resizeable ? planTile(entry, save, false) : null)
        var free = behind ? floating : tiling && save.free ? targetFor(w, save.free) : null
        // The pre-tile geometry was on a screen that is missing: start from the tile rect.
        if (free && free.provisional) free = null
        // A quick tile waiting for the window to become active: the window waits at the tile's
        // rect, so it doesn't show at its floating geometry first (see quickTileWhenActive).
        // One to be maximized from waits at its floating geometry, the save's own.
        var target = free && tiling && tiling.tile ? free : targetFor(w, save)
        if (!target) return false
        notePlacement(entry, save, target, until)
        // Not maximized here: a maximize the app asked for that KWin hasn't confirmed would keep the
        // geometry written (see applyMaximized). One KWin confirmed one way only stays.
        if (!w.maximizeMode) w.setMaximize(false, false)
        // A quick tile on another monitor: the window goes there at its size first, so that it is
        // on that monitor at once, and the quick tile below runs in this call as on its own
        // monitor, not once the app acknowledged its new size (KDE Snap Overlay takes a tile
        // after windowAdded for the user's).
        if (tiling && !tiling.tile && tiling.output !== w.output) moveOntoOutput(w, tiling.output, target.rect)
        var moved = !rectEquals(w, target.rect)
        if (moved) setGeometry(w, target.rect)
        // Also when it is there already: the app may still resize it (sweepRetries).
        dropRetries(entry.id)
        var now = Date.now()
        retries.push({ id: entry.id, target: target.rect, tries: 1, born: now, seen: moved ? null : { at: now, output: w.output } })
        ensureTick()
        if (tiling) {
            // On Wayland the frame of this write arrives after the window is tiled, so
            // noteGeometry never sees it: record the pre-tile geometry here.
            var pre = free || target
            var r = pre.rect
            entry.free = geometryOf(pre.output || w.output, r.x, r.y, r.w, r.h)
            tiling.free = free ? free.rect : null
            startTile(entry, tiling, until)
        }
        return moved
    }

    // A window that opened maximized is left so (canPlace): its app asked for it. Not when KWin's
    // placement did it, to every window: then one saved floating or tiled is un-maximized, to be
    // restored as with any other placement. Not once it was un-maximized or maximized since.
    /**
     * @param {Entry} entry
     */
    function unmaximizePlaced(entry) {
        if (!entry.placedMaximized) return
        // The frame stays maximized until the app follows: canPlace must not wait for it.
        entry.unmaximizedUntil = Date.now() + Engine.RETRY_MAX_AGE_MS
        entry.unmaximizedPlaced = true
        entry.w.setMaximize(false, false)
    }

    // A window closed maximized comes back maximized by KWin, with its normal geometry as the one
    // to return to (a drag out, the maximize button). Apps that reopen maximized, or at their
    // maximized size, by themselves leave KWin without that geometry otherwise. KWin takes a
    // restore geometry only when the maximize state changes, so the window is unmaximized first;
    // KWin configures the app once, for the final state. Also when it doesn't show as maximized:
    // an app may have asked to be (Kdenlive, as it shows), which KWin hasn't confirmed yet, and
    // `maximizeMode` is only what the app confirmed. Maximized again, then, it changes nothing,
    // and the normal geometry written meanwhile stays: maximized, at its normal size.
    /**
     * @param {Entry} entry
     * @param {Save} save
     * @param {number} until
     * @returns {boolean}
     */
    function applyMaximized(entry, save, until) {
        var w = entry.w
        if (w.tile || w.fullScreen || w.move || w.resize) return false
        var target = targetFor(w, save)
        if (!target) return false
        notePlacement(entry, save, target, until)
        var r = target.rect
        w.setMaximize(false, false) // nothing if neither maximized nor asked to be
        setGeometry(w, r) // onto its monitor: KWin maximizes the window where it is
        w.setMaximize(!!(save.maximized & 1), !!(save.maximized & 2), Qt.rect(r.x, r.y, r.w, r.h))
        entry.free = geometryOf(target.output || w.output, r.x, r.y, r.w, r.h)
        log(entry.label + ': maximized again, ' + r.w + 'x' + r.h + ' to return to')
        return true
    }

    // A screen came or went (e.g. a monitor that finished initialising after login):
    // windows restored onto a fallback screen get another chance to reach their own.
    function reapplyProvisional() {
        var now = Date.now()
        for (var id in tracked) {
            var entry = tracked[id]
            if (!entry.provisional) continue
            if (entry.userPlaced || now > entry.provisional.until) {
                entry.provisional = null
                continue
            }
            try {
                applySave(entry, entry.provisional.save, entry.provisional.until)
            } catch (e) {
                log(entry.label + ': moving the window to its screen failed: ' + e)
            }
        }
    }

    // ---- tiles -----------------------------------------------------------------------------

    /**
     * @param {Rel} rel
     * @returns {string}
     */
    function percentText(rel) {
        return Math.round(rel.width * 100) + '%x' + Math.round(rel.height * 100) + '%'
    }

    /**
     * @param {KOutput} output
     * @param {KVirtualDesktop} desktop
     * @returns {KTile | null}
     */
    function rootTileFor(output, desktop) {
        try {
            if (typeof Workspace.rootTile === 'function') return Workspace.rootTile(output, desktop)
        } catch (e) {}
        try {
            return Workspace.tilingForScreen(output).rootTile
        } catch (e) {
            return null
        }
    }

    /**
     * @param {KTile | null | undefined} tile
     * @param {Rel} rel
     * @returns {boolean}
     */
    function isTileAt(tile, rel) {
        if (!tile || (tile.tiles && tile.tiles.length)) return false
        var g = tile.relativeGeometry
        var near = /** @param {number} a @param {number} b */ function (a, b) { return Math.abs(a - b) <= Engine.TILE_TOLERANCE }
        return near(g.x, rel.x) && near(g.y, rel.y) && near(g.width, rel.width) && near(g.height, rel.height)
    }

    // The saved path first; after a layout edit, any leaf tile with the same geometry.
    /**
     * @param {KTile | null} root
     * @param {CustomTileRef} saved
     * @returns {KTile | null}
     */
    function findCustomTile(root, saved) {
        if (!root) return null
        /** @type {KTile | null | undefined} */
        var node = root
        for (var i = 0; i < saved.path.length && node; i++) node = (node.tiles || [])[saved.path[i]]
        if (node && isTileAt(node, saved.rel)) return node
        var queue = [root]
        while (queue.length) {
            var tile = /** @type {KTile} */ (queue.shift()) // the queue isn't empty
            if (isTileAt(tile, saved.rel)) return tile
            var children = tile.tiles || []
            for (var j = 0; j < children.length; j++) queue.push(children[j])
        }
        return null
    }

    // Scripts cannot ask for the quick-tile root of a screen, but a window already
    // quick-tiled on the same screen and desktop leads to it.
    /**
     * @param {KWindow} w
     * @param {KOutput} output
     * @param {KVirtualDesktop} desktop
     * @returns {KTile | null}
     */
    function quickRootFor(w, output, desktop) {
        var windows = Workspace.stackingOrder || []
        for (var i = 0; i < windows.length; i++) {
            var other = windows[i]
            if (other === w || !other.tile || other.output !== output) continue
            if (!other.desktops || other.desktops.length !== 1 || other.desktops[0] !== desktop) continue
            var described = describeTile(other.tile)
            if (described && described.kind === 'quick') return other.tile.parent
        }
        return null
    }

    // { tile, rel? } to manage now, { quick, rel, output } to quick-tile once the window is active,
    // or null when the saved tile cannot be found. `maximized`: the tile a window saved maximized
    // was maximized from (save.maxTile), not save.tile.
    /**
     * @param {Entry} entry
     * @param {Save} save
     * @param {boolean} maximized
     * @returns {Tiling | null}
     */
    function planTile(entry, save, maximized) {
        try {
            var output = save.output ? resolveOutput(save.output) : entry.w.output
            if (!output) return null
            // Tile layouts are per desktop; a window on all desktops is tiled on the one its monitor shows.
            var desktops = entry.w.desktops || []
            var desktop = desktops.length === 1 ? desktops[0] : currentDesktopOn(output)
            var saved = maximized ? save.maxTile : save.tile
            if (!saved) return null
            if (saved.kind === 'quick') {
                var root = quickRootFor(entry.w, output, desktop)
                var quick = root && root.tiles ? root.tiles[saved.index] : null
                return quick ? { tile: quick, rel: saved.rel } : { quick: saved.index, rel: saved.rel, output: output }
            }
            var tile = findCustomTile(rootTileFor(output, desktop), saved)
            if (!tile) log(entry.label + (maximized ? ': the tile it was maximized from is not in the current layout, maximizing it as it was'
                : ': saved tile is not in the current layout, restoring plain geometry'))
            return tile ? { tile: tile } : null
        } catch (e) {
            log(entry.label + ': looking up the saved tile failed: ' + e)
            return null
        }
    }

    // `tiling.maximize`: maximized again once in the tile (maximizeAfterTile), tiled or not.
    /**
     * @param {Entry} entry
     * @param {Tiling} tiling
     * @param {number} until
     */
    function startTile(entry, tiling, until) {
        if (!tiling.tile) {
            cancelPendingTile(entry)
            // One to be maximized waits only briefly, at its floating geometry (MAXIMIZE_TILE_WAIT_MS).
            // Another that opens minimized gets its time once it is shown (restoreShown).
            var wait = tiling.maximize ? Math.min(until, Date.now() + Engine.MAXIMIZE_TILE_WAIT_MS) : isShownNow(entry.w) ? until : Infinity
            /** @type {PendingTile} */
            var pending = { index: tiling.quick, rel: tiling.rel, output: tiling.output, free: tiling.free || null, maximize: tiling.maximize || 0, until: wait, handler: null }
            pending.handler = connectSignal(entry.w, 'activeChanged', function () { quickTileWhenActive(entry.id) })
            if (!pending.handler) {
                if (tiling.maximize) maximizeAfterTile(entry, tiling.maximize)
                return
            }
            entry.pendingTile = pending
            // A window saved maximized is maximized at the deadline at the latest (sweepPendingTiles).
            if (pending.maximize) ensureTick()
            if (!entry.w.active) dbg(entry.label + ': waiting for the window to become active to quick-tile it')
            quickTileWhenActive(entry.id)
            return
        }
        try {
            var managed = true
            if (typeof tiling.tile.manage === 'function') managed = tiling.tile.manage(entry.w) !== false
            else entry.w.tile = tiling.tile
            if (!managed) {
                log(entry.label + ': KWin did not accept the window into its tile')
                return
            }
            log(entry.label + ': put the window back into its tile')
            restoreQuickSplit(entry, tiling.rel)
        } catch (e) {
            log(entry.label + ': tiling the window failed: ' + e)
        } finally {
            if (tiling.maximize) maximizeAfterTile(entry, tiling.maximize)
        }
    }

    // KWin's quick-tile action works on the active window, so it runs only once the window
    // is active by itself: focus stays native. Runs on activation and on every frame change,
    // because on Wayland a window only reaches its saved screen once its new frame arrives.
    /**
     * @param {string} id
     */
    function quickTileWhenActive(id) {
        var entry = tracked[id]
        var pending = entry && entry.pendingTile
        if (!pending) return
        var w = entry.w
        // Not a window KWin was asked to maximize and hasn't yet (canPlace reads the frame).
        if (Date.now() > pending.until || !canPlace(w) || entry.requestedMode) {
            dbg(entry.label + ': not quick-tiling the window, it was not active on its screen in time')
            dropPendingTile(entry)
            return
        }
        if (!w.active || Workspace.activeWindow !== w || w.output !== pending.output) return
        cancelPendingTile(entry)
        try {
            // The pre-tile geometry goes in just before tiling: KWin keeps the requested
            // geometry for a drag out of the tile, and the app is only asked for the tile.
            dropRetries(entry.id)
            if (pending.free && !rectEquals(w, pending.free)) setGeometry(w, pending.free)
            Workspace[Engine.QUICK_TILE_ACTIONS[pending.index]]()
            log(entry.label + ': put the window back into its quick tile')
            restoreQuickSplit(entry, pending.rel)
        } catch (e) {
            log(entry.label + ': quick-tiling the window failed: ' + e)
        } finally {
            if (pending.maximize) maximizeAfterTile(entry, pending.maximize)
        }
    }

    // KWin resets the quick-tile split once no quick tile on a screen holds a window, so a
    // resized quick tile would come back at half size. The split is shared: windows in the
    // other quick tiles follow it, as when the user resized the tile. A tile that already
    // holds another window keeps its size: a tile has one size, and that window was there first.
    /**
     * @param {Entry} entry
     * @param {Rel | null | undefined} rel
     */
    function restoreQuickSplit(entry, rel) {
        var tile = entry.w.tile
        if (!rel || !tile || isTileAt(tile, rel)) return
        var windows = tile.windows || []
        for (var i = 0; i < windows.length; i++) {
            if (windows[i] !== entry.w) {
                dbg(entry.label + ': quick tile already holds another window, keeping its size')
                return
            }
        }
        try {
            tile.relativeGeometry = Qt.rect(rel.x, rel.y, rel.width, rel.height)
            dbg(entry.label + ': quick tile resized back to ' + percentText(rel))
        } catch (e) {
            log(entry.label + ': resizing the quick tile failed: ' + e)
        }
    }

    /**
     * @param {Entry} entry
     */
    function cancelPendingTile(entry) {
        if (!entry.pendingTile) return
        disconnectSignal(entry.w, 'activeChanged', entry.pendingTile.handler)
        entry.pendingTile = null
    }

    // A quick tile waiting for focus, given up: its time ran out, KWin or the app took the window
    // (canPlace), or the window went to another desktop or app. One saved maximized is maximized
    // now, as it would have been without the tile behind it (applyMaximized, which leaves a window
    // tiled, full screen, or moved or resized by the user): never left floating. Nothing acts on
    // the given-up tile afterwards. Not a window whose restore was undone (placedFrom): a rename
    // right after opening.
    /**
     * @param {Entry} entry
     */
    function dropPendingTile(entry) {
        var pending = entry.pendingTile
        cancelPendingTile(entry)
        var save = entry.placedFrom
        if (!pending || !pending.maximize || !save) return
        // Its place until now: not written onto the maximized window.
        dropRetries(entry.id)
        try {
            applyMaximized(entry, save, pending.until)
        } catch (e) {
            log(entry.label + ': maximizing the window failed: ' + e)
        }
    }

    // A window saved maximized from a tile, just put back into it (startTile, quickTileWhenActive):
    // maximized again from the tile as the user's maximize would be, so that it goes back into
    // the tile on restore (onMaximizeAboutToChange notes the tile). From a later event, not in
    // this call: KDE Snap Overlay connects to a new window in windowAdded too, maybe after this
    // script, and must see the window in its tile before it leaves it. Not if the restore was
    // undone meanwhile (renamed to another app: placedFrom), or the user or the app took the window.
    /**
     * @param {Entry} entry
     * @param {number} mode
     */
    function maximizeAfterTile(entry, mode) {
        var id = entry.id
        var from = entry.placedFrom
        Qt.callLater(function () {
            var now = tracked[id]
            if (!now || !from || now.placedFrom !== from) return
            var w = now.w
            if (w.fullScreen || w.move || w.resize || now.requestedMode) return
            try {
                var tiled = !!w.tile
                // The floating geometry applySave wrote: a retry would write it onto the
                // maximized window (sweepRetries only skips a window the size of the work area).
                dropRetries(id)
                w.setMaximize(!!(mode & 1), !!(mode & 2))
                log(now.label + (tiled ? ': maximized again from its tile, back into it on restore' : ': maximized again'))
            } catch (e) {
                log(now.label + ': maximizing the window failed: ' + e)
            }
        })
    }

    // ---- back to the tile after a maximize --------------------------------------------------

    // KWin drops a window's tile when it maximizes it, and restores it to its floating geometry
    // (KDE bug 494229). A window maximized from a tile goes back into it instead
    // (docs/plans/maximize-from-tile.md):
    // - once the maximize is confirmed, KWin's restore geometry becomes the tile's area (the swap);
    // - a restore then lands on the tile, and the window is put back into the tile with its
    //   floating geometry written just before, which KWin keeps for a drag out. On Wayland the
    //   app gets one configure, at the tile's size: it never shows its floating size;
    // - a drag down while maximized gives the floating size, as for any maximized window.
    // Nothing calls into KWin from inside maximizedAboutToChange (KWin is mid-maximize there):
    // only state is noted, and the calls run from a later event.

    // X11Window configures the app on every geometry write, unlike Wayland windows' batched
    // configures, so a swap would show an X11 app two sizes: X11 windows get no swap, only the
    // re-tile (one frame at the floating size). No Window property tells them apart: QML's
    // String(window) gives the C++ class ("KWin::X11Window(0x...)"; no Window class defines
    // toString). A window that can't be told is taken for a Wayland one.
    /**
     * @param {KWindow} w
     * @returns {boolean}
     */
    function isX11Window(w) {
        try {
            return /^KWin::X11Window\(/.test(String(w))
        } catch (e) {
            return false
        }
    }

    // Where `manage` puts a window: the tile's window area (Tile::windowGeometry, which scripts
    // can't read), its absoluteGeometry within the maximize area, minus its padding: the full
    // padding against the screen's edges, half of it between tiles (quick tiles have none).
    // Null when the tile can't be read (deleted with its layout).
    /**
     * @param {KTile | null} tile
     * @returns {PixelRect | null}
     */
    function tileAreaOf(tile) {
        if (!tile) return null
        try {
            var g = tile.absoluteGeometry
            if (!g || !(g.width > 0) || !(g.height > 0)) return null
            var left = g.x
            var top = g.y
            var right = g.x + g.width
            var bottom = g.y + g.height
            var area = workArea(Workspace.screenAt(Qt.point(g.x + g.width / 2, g.y + g.height / 2)))
            if (area) {
                left = Math.max(left, area.x)
                top = Math.max(top, area.y)
                right = Math.min(right, area.x + area.width)
                bottom = Math.min(bottom, area.y + area.height)
            }
            var rel = tile.relativeGeometry
            var padding = Number(tile.padding) || 0
            left += rel.x > 0 ? padding / 2 : padding
            top += rel.y > 0 ? padding / 2 : padding
            right -= rel.x + rel.width < 1 ? padding / 2 : padding
            bottom -= rel.y + rel.height < 1 ? padding / 2 : padding
            var rect = { x: Math.round(left), y: Math.round(top), w: Math.round(right - left), h: Math.round(bottom - top) }
            return rect.w > 0 && rect.h > 0 ? rect : null
        } catch (e) {
            return null
        }
    }

    // The monitor a tile is on. Not the window's: on Wayland a window moved into a tile on
    // another monitor changes `output` only once the app commits its new size, which may be
    // after it is maximized (a relaunch tiles, then maximizes from the next event).
    /**
     * @param {KTile} tile
     * @returns {KOutput | null}
     */
    function tileOutputOf(tile) {
        try {
            var g = tile.absoluteGeometry
            if (!g || !(g.width > 0) || !(g.height > 0)) return null
            return Workspace.screenAt(Qt.point(g.x + g.width / 2, g.y + g.height / 2)) || null
        } catch (e) {
            return null
        }
    }

    // Whether a window other than `w` is in one of the quick tiles beside `tile`. KWin puts the
    // shared split back to half once none is (QuickRootTile::tryReset): a split that moves while
    // one is, is the user's.
    /**
     * @param {KTile} tile
     * @param {KWindow} w
     * @returns {boolean}
     */
    function otherQuickTileHeld(tile, w) {
        var tiles = (tile.parent && tile.parent.tiles) || []
        for (var i = 0; i < tiles.length; i++) {
            var windows = tiles[i].windows || []
            for (var j = 0; j < windows.length; j++) {
                if (windows[j] !== w) return true
            }
        }
        return false
    }

    // Whether the window can go back into the tile it was maximized from: the tile is still there,
    // and the window is still on its monitor and desktop, not full screen. Otherwise KWin's own
    // restore wins (fallBackFromTile). From what the script holds, never KWin's tile or area
    // geometry: a save on unload calls this (see workArea). The tile is gone once its layout
    // dropped it (watchMaxTile); its monitor gone, the window is on another.
    /**
     * @param {Entry} entry
     * @returns {boolean}
     */
    function maxTileUsable(entry) {
        var maxTile = entry.maxTile
        var w = entry.w
        if (!maxTile) return false
        var why = maxTile.gone || !maxTile.area ? 'the tile is gone'
            : w.output !== maxTile.output ? 'the window is on another monitor now'
            : entry.desktopKey !== maxTile.desktopKey ? 'the window is on another desktop now'
            : w.fullScreen ? 'the window is full screen'
            : ''
        if (why) dbg(entry.label + ': not going back into the tile it was maximized from: ' + why)
        return !why
    }

    // `mode` is the one KWin requests (maximizeMode is only what the app confirmed). A maximize
    // notes the tile the window is in, before KWin drops it; a restore schedules the re-tile.
    /**
     * @param {string} id
     * @param {number} mode
     */
    function onMaximizeAboutToChange(id, mode) {
        var entry = tracked[id]
        if (!entry) return
        entry.requestedMode = mode
        entry.placedMaximized = false
        if (mode !== 3) settleLikely(entry)
        if (entry.swapping || !restoreMaximizedTile) return
        var w = entry.w
        if (mode !== 0) {
            if (entry.maxTile && w.resize) {
                // A side of a maximized window resized: KWin drops that axis, its restore geometry
                // that axis resized. The user's size, as below; no swap back, which would undo it.
                setMaxTileAside(entry)
            } else if (entry.maxTile) {
                // From one maximize mode to another: the window has no tile by then.
                entry.maxTile.mode = mode
            } else if (w.tile && !w.move && w.output) {
                // Not in a move: a drag to the top edge maximizes a window it took out of its tile.
                var ref = describeTile(w.tile)
                /** @type {MaxTile} */
                var maxTile = {
                    tile: w.tile, ref: ref, output: tileOutputOf(w.tile) || w.output, desktopKey: entry.desktopKey,
                    area: tileAreaOf(w.tile), rel: ref ? ref.rel : null, mode: mode, swapped: false, geometryHandler: null,
                    parent: null, parentHandler: null, gone: false, targetAtDrag: null
                }
                entry.maxTile = maxTile
                watchMaxTile(id, maxTile)
                dbg(entry.label + ': maximized from a tile, to go back into it on restore')
            }
            return
        }
        if (!entry.maxTile) return
        if (w.move || w.resize) {
            // The user's drag out of the maximize (floating, as for any window: startSwapBack),
            // or a resize, which KWin un-maximizes to the resized geometry: theirs, not a restore.
            setMaxTileAside(entry)
            return
        }
        // Before the app confirms the restore: KWin has restored the window to the tile's area
        // by then, and the re-tile reaches the app in the same configure.
        Qt.callLater(function () { retileAfterRestore(id) })
    }

    // The user's drag or resize takes the window out of its maximize: no tile to go back to. It
    // is kept aside until the drag ends, which KWin may end with the window maximized again:
    // Escape gives it back its maximize and the restore target it had as the drag started.
    /**
     * @param {Entry} entry
     */
    function setMaxTileAside(entry) {
        var maxTile = entry.maxTile
        if (!maxTile) return
        entry.maxTile = null
        // KWin's restore target is its own once the window leaves the maximize.
        maxTile.swapped = false
        if (entry.draggedMaxTile && entry.draggedMaxTile !== maxTile) unwatchMaxTile(entry.draggedMaxTile)
        entry.draggedMaxTile = maxTile
    }

    // Follows the tile's size while the window is maximized from it (onMaxTileGeometryChanged),
    // and its layout: a custom tile removed from it (CustomTile::remove: Tile::removeChild emits
    // the parent's childTilesChanged, then the tile is deleted) is gone. Scripts can't connect to a
    // tile's `destroyed` (QML doesn't give it), and the tile's own signals stay quiet. A quick
    // tile is never removed: its monitor goes, and the window with it (onOutputChanged).
    /**
     * @param {string} id
     * @param {MaxTile} maxTile
     */
    function watchMaxTile(id, maxTile) {
        var handler = function () {
            try {
                onMaxTileGeometryChanged(id, maxTile)
            } catch (e) {
                log('following a tile\'s size failed: ' + e)
            }
        }
        try {
            maxTile.tile.absoluteGeometryChanged.connect(handler)
            maxTile.geometryHandler = handler
        } catch (e) {
            logOnce('signal:absoluteGeometryChanged', 'cannot follow a tile\'s size (' + e + '); a window maximized from a tile resized meanwhile goes back at the old size first')
        }
        var tileParent = maxTile.tile.parent
        if (!tileParent) return
        var parent = tileParent
        var parentHandler = function () {
            try {
                var tiles = parent.tiles || []
                for (var i = 0; i < tiles.length; i++) {
                    if (tiles[i] === maxTile.tile) return
                }
                if (maxTile.gone) return
                maxTile.gone = true
                Qt.callLater(function () { onMaxTileLeft(id, maxTile) })
            } catch (e) {
                log('following a tile layout failed: ' + e)
            }
        }
        try {
            parent.childTilesChanged.connect(parentHandler)
            maxTile.parent = parent
            maxTile.parentHandler = parentHandler
        } catch (e) {
            logOnce('signal:childTilesChanged', 'cannot follow a tile layout (' + e + '); a window maximized from a tile removed meanwhile is moved to its floating geometry on restore')
        }
    }

    /**
     * @param {MaxTile | null} maxTile
     */
    function unwatchMaxTile(maxTile) {
        if (!maxTile) return
        if (maxTile.geometryHandler) {
            try {
                maxTile.tile.absoluteGeometryChanged.disconnect(maxTile.geometryHandler)
            } catch (e) {}
            maxTile.geometryHandler = null
        }
        if (maxTile.parent && maxTile.parentHandler) {
            try {
                maxTile.parent.childTilesChanged.disconnect(maxTile.parentHandler)
            } catch (e) {}
        }
        maxTile.parent = null
        maxTile.parentHandler = null
    }

    /**
     * @param {Entry} entry
     */
    function dropMaxTile(entry) {
        unwatchMaxTile(entry.maxTile)
        entry.maxTile = null
    }

    // The tile changed size while the window is maximized from it. While another window holds a
    // quick tile beside it, or for a custom tile, that is the user's layout: the window goes back
    // at the new size, and its restore target follows. Not the split KWin puts back to half as it
    // maximizes the only quick-tiled window: that one is undone on restore (restoreQuickSplit).
    // KWin may be mid-maximize here: the swap runs from a later event.
    /**
     * @param {string} id
     * @param {MaxTile} maxTile
     */
    function onMaxTileGeometryChanged(id, maxTile) {
        var entry = tracked[id]
        if (!entry || entry.maxTile !== maxTile) return
        if (maxTile.ref && maxTile.ref.kind === 'quick' && !otherQuickTileHeld(maxTile.tile, entry.w)) return
        var area = tileAreaOf(maxTile.tile)
        if (!area) return
        maxTile.area = area
        var ref = describeTile(maxTile.tile)
        if (ref) {
            maxTile.ref = ref
            maxTile.rel = ref.rel
        }
        // A dragged split changes the tile at every step: one swap per event, to the latest area
        // (not swapped while one is due).
        if (!maxTile.swapped) return
        maxTile.swapped = false
        Qt.callLater(function () { swapToTile(id, maxTile) })
    }

    // The window can't go back into the tile it was maximized from any more: sent to another
    // monitor or desktop, or the tile is gone. KWin's restore target becomes the floating
    // geometry at once, on the window's monitor, as KWin's own would be: the restore is then
    // KWin's, one configure, not the tile's area followed by a move (fallBackFromTile). From a
    // later event: KWin may be moving the window. Not once KWin was asked to restore it: the
    // re-tile due falls back. `maxTile`: the one noted when this was scheduled.
    /**
     * @param {string} id
     * @param {MaxTile | null} maxTile
     */
    function onMaxTileLeft(id, maxTile) {
        var entry = tracked[id]
        if (!entry || !maxTile || entry.maxTile !== maxTile || !entry.requestedMode || maxTileUsable(entry)) return
        dropMaxTile(entry)
        log(entry.label + ': maximized from a tile it can no longer go back into, falls back to its floating geometry on restore')
        if (!maxTile.swapped || !entry.free) return
        maxTile.swapped = false
        entry.floatingTarget = copyGeometry(entry.free)
        swapToFloating(id)
    }

    /**
     * @param {string} id
     */
    function onMaximizedChanged(id) {
        var entry = tracked[id]
        if (!entry || entry.swapping) return
        if (entry.floatingTarget) {
            Qt.callLater(function () { swapToFloating(id) })
            return
        }
        var maxTile = entry.maxTile
        if (!maxTile || maxTile.swapped || !entry.w.maximizeMode) return
        if (entry.w.tile && entry.requestedMode) {
            // Maximized and still in its tile: a KWin that keeps the tile itself. Left to it.
            dbg(entry.label + ': KWin keeps its tile through the maximize, leaving it to KWin')
            dropMaxTile(entry)
            return
        }
        Qt.callLater(function () { swapToTile(id, maxTile) })
    }

    // The swap, from a fresh event once the maximize is confirmed: KWin then restores the
    // window to the tile's area. Not without the floating geometry, which the re-tile gives
    // KWin back.
    // `maxTile`: the one noted when this was scheduled; not if the window has another since.
    /**
     * @param {string} id
     * @param {MaxTile | null} maxTile
     */
    function swapToTile(id, maxTile) {
        var entry = tracked[id]
        if (!entry || !maxTile || entry.maxTile !== maxTile || maxTile.swapped || !maxTile.area || !entry.free) return
        if (!entry.requestedMode || !entry.w.maximizeMode) return
        if (isX11Window(entry.w)) {
            dbg(entry.label + ': an X11 window, its restore target stays floating')
            return
        }
        try {
            swapRestoreTarget(entry, maxTile.area)
            maxTile.swapped = true
            dbg(entry.label + ': restore target is its tile while maximized')
        } catch (e) {
            log(entry.label + ': changing the restore target failed: ' + e)
        }
    }

    // KWin takes a restore geometry only when the maximize mode changes: restored, then
    // maximized again with `rect` to return to, in one call stack. On Wayland the app gets one
    // configure, the maximized state it already has.
    /**
     * @param {Entry} entry
     * @param {PixelRect} rect
     */
    function swapRestoreTarget(entry, rect) {
        var w = entry.w
        var mode = Number(w.maximizeMode) || 0
        if (!mode) return
        entry.swapping = true
        try {
            w.setMaximize(false, false)
            w.setMaximize(!!(mode & 1), !!(mode & 2), Qt.rect(rect.x, rect.y, rect.w, rect.h))
        } finally {
            entry.swapping = false
        }
    }

    // KWin's restore target back to the floating geometry `floatingTarget`, on the window's
    // monitor, for a window that stays maximized with no tile to go back to while the target is
    // still the tile's area: one that can't go back into its tile (onMaxTileLeft), or one the user
    // maximized again by dropping it on the top edge (onMoveResizeFinished). Once KWin has
    // confirmed the maximize (onMaximizedChanged calls again), as the swap.
    /**
     * @param {string} id
     */
    function swapToFloating(id) {
        var entry = tracked[id]
        var target = entry && entry.floatingTarget
        if (!entry || !target) return
        var w = entry.w
        if (!entry.requestedMode) {
            // Restored before the maximize was confirmed: KWin put it at the tile's area.
            entry.floatingTarget = null
            fallBackFromTile(entry)
            return
        }
        if (!w.maximizeMode) return
        entry.floatingTarget = null
        var free = onCurrentMonitor(target, w)
        if (!free) return
        try {
            swapRestoreTarget(entry, { x: free.x, y: free.y, w: free.width, h: free.height })
            dbg(entry.label + ': maximized with no tile to go back to, restore target back to floating')
        } catch (e) {
            log(entry.label + ': putting back the floating restore target failed: ' + e)
        }
    }

    // Scheduled by the restore. The floating geometry is written first, so that KWin records it
    // as the window enters the tile, then the window goes into the tile, in one call stack.
    /**
     * @param {string} id
     */
    function retileAfterRestore(id) {
        var entry = tracked[id]
        var maxTile = entry && entry.maxTile
        // Maximized again meanwhile: the tile stays noted.
        if (!entry || !maxTile || entry.requestedMode) return
        var w = entry.w
        var usable = !w.tile && maxTileUsable(entry)
        // KWin is running: the tile itself can be read (deleted with its layout).
        if (usable && !tileAreaOf(maxTile.tile)) {
            dbg(entry.label + ': not going back into the tile it was maximized from: the tile is gone')
            usable = false
        }
        dropMaxTile(entry)
        if (w.tile) {
            repairTileRestore(entry, w.tile)
            return
        }
        if (!usable) {
            fallBackFromTile(entry)
            return
        }
        try {
            var free = onCurrentMonitor(entry.free, w)
            if (free) setGeometry(w, { x: free.x, y: free.y, w: free.width, h: free.height })
            if (maxTile.tile.manage(w) === false) {
                dbg(entry.label + ': KWin did not take the window back into its tile')
                fallBackFromTile(entry)
                return
            }
            // KWin put a quick tile's split back to half as it maximized the only quick-tiled
            // window. Not when another one is in a quick tile: the split is the user's.
            if (maxTile.ref && maxTile.ref.kind === 'quick' && !otherQuickTileHeld(maxTile.tile, w)) restoreQuickSplit(entry, maxTile.rel)
            log(entry.label + ': back into its tile after a maximize')
        } catch (e) {
            log(entry.label + ': putting the window back into its tile failed: ' + e)
            fallBackFromTile(entry)
        }
    }

    // Tiled while maximized (Meta+Right, another script's manage): KWin un-maximized it to its
    // restore target, the swapped tile's area, and took that for its floating geometry as the
    // window entered a tile from none. The window stays in the tile the user chose; KWin is
    // given back the floating geometry by the same steps as the re-tile, from out of the tile.
    // On Wayland, one configure at the tile's size. Not for X11 windows: never swapped, KWin
    // took their floating geometry, and the steps would reach the app as three configures.
    /**
     * @param {Entry} entry
     * @param {KTile} tile
     */
    function repairTileRestore(entry, tile) {
        var w = entry.w
        var free = onCurrentMonitor(entry.free, w)
        if (!free || isX11Window(w)) {
            dbg(entry.label + ': tiled while maximized, left there')
            return
        }
        try {
            tile.unmanage(w)
            setGeometry(w, { x: free.x, y: free.y, w: free.width, h: free.height })
            if (tile.manage(w) === false) {
                log(entry.label + ': KWin did not take the window back into the tile it was put in while maximized')
                return
            }
            dbg(entry.label + ': tiled while maximized, its floating geometry given back to KWin')
        } catch (e) {
            log(entry.label + ': giving back the floating geometry of a window tiled while maximized failed: ' + e)
        }
    }

    // KWin's own restore: the floating geometry, carried to the monitor the window is on, as KWin
    // carries a maximized window's restore geometry. A swapped window was restored to the tile's
    // area first, so this is a visible move, accepted for these rare cases.
    /**
     * @param {Entry} entry
     */
    function fallBackFromTile(entry) {
        var w = entry.w
        try {
            var free = onCurrentMonitor(entry.free, w)
            if (free) {
                var rect = { x: free.x, y: free.y, w: free.width, h: free.height }
                if (!rectEquals(w, rect)) setGeometry(w, rect)
            }
            log(entry.label + ': falls back to its floating geometry, not into the tile it was maximized from')
        } catch (e) {
            log(entry.label + ': moving the window to its floating geometry failed: ' + e)
        }
    }

    // A drag of a window maximized from a tile, as it starts: the floating geometry becomes the
    // restore target again, so that KWin's drag out of the maximize gives the floating size.
    // From a zero-length Timer, which runs before the configure timer KWin starts as a fast drag
    // unmaximizes the window in the same event; Qt.callLater runs after it, and the app shows the
    // tile's size first. A new Timer for each drag: measured in a nested KWin 6.8, one declared
    // in this file and started here ran after KWin's timer too.
    /**
     * @param {Entry} entry
     */
    function startSwapBack(entry) {
        var maxTile = entry.maxTile
        var free = onCurrentMonitor(entry.free, entry.w)
        if (!maxTile || !maxTile.swapped || !free || !entry.requestedMode) return
        swapBacks.push({ id: entry.id, free: copyGeometry(free) })
        try {
            var timer = Qt.createQmlObject('import QtQuick; Timer { interval: 0 }', root)
            timer.triggered.connect(function () {
                timer.destroy()
                runSwapBacks()
            })
            timer.start()
        } catch (e) {
            logOnce('swapBackTimer', 'cannot make a timer (' + e + '); a fast drag out of a maximize may show the tile\'s size first')
            Qt.callLater(runSwapBacks)
        }
    }

    function runSwapBacks() {
        var due = swapBacks
        swapBacks = []
        for (var i = 0; i < due.length; i++) {
            var entry = tracked[due[i].id]
            if (!entry) continue
            var w = entry.w
            var free = due[i].free
            try {
                if (entry.requestedMode) {
                    swapRestoreTarget(entry, { x: free.x, y: free.y, w: free.width, h: free.height })
                    if (entry.maxTile) entry.maxTile.swapped = false
                    dbg(entry.label + ': dragged while maximized, restore target back to floating')
                } else if (!w.tile) {
                    // KWin unmaximized it first (a fast drag): to the tile's area. The floating
                    // size; KWin places a moving window from the grab point.
                    setGeometry(w, { x: Math.round(w.x), y: Math.round(w.y), w: free.width, h: free.height })
                    dbg(entry.label + ': dragged out of the maximize before the swap back, given its floating size')
                }
            } catch (e) {
                log(entry.label + ': giving back the floating size for a drag failed: ' + e)
            }
        }
    }

    // Where KWin maximizes a window the user's drag drops (Window::checkQuickTilingMaximizationZones):
    // the pointer within 5 px of the top of the maximize area of the monitor it is on.
    /**
     * @returns {boolean}
     */
    function pointerOnTopEdge() {
        try {
            var at = Workspace.cursorPos
            var area = workArea(Workspace.screenAt(at))
            return !!area && at.y <= area.y + 5
        } catch (e) {
            return false
        }
    }

    // A drag that ends with the window still maximized: its tile is the restore target again.
    // So does one that took it out of the maximize and ends with it maximized again as it was
    // (Escape): KWin gave it back the restore target it had as the drag started. A drag ended by
    // a different maximize (a side resized: one axis less) doesn't, nor a drop on the top edge: a
    // new maximize, by a drag (KWin's, floating on restore). KWin gave that one the restore
    // target the window had as the drag started too: the tile's area, if swapped then, so it is
    // made floating, as it is for a window maximized again where it can't go back to its tile.
    /**
     * @param {string} id
     */
    function onMoveResizeFinished(id) {
        var entry = tracked[id]
        if (!entry) return
        // Still maximized: the drag never took it out, the queued swap-back isn't needed. One
        // KWin un-maximized (press, drag and release before the timer) still needs its size.
        if (entry.requestedMode) {
            for (var i = swapBacks.length - 1; i >= 0; i--) {
                if (swapBacks[i].id === id) swapBacks.splice(i, 1)
            }
        }
        var aside = entry.draggedMaxTile
        if (aside) {
            entry.draggedMaxTile = null
            var again = !entry.maxTile && !entry.w.tile && !!entry.requestedMode
            // The mode is never 0: the window is maximized again, as it was.
            if (again && entry.requestedMode === aside.mode && !pointerOnTopEdge()) {
                entry.maxTile = aside
                if (maxTileUsable(entry)) dbg(entry.label + ': maximized again as the drag ended, back into its tile on restore')
                else dropMaxTile(entry)
            } else {
                unwatchMaxTile(aside)
            }
            if (again && !entry.maxTile && aside.targetAtDrag) {
                dbg(entry.label + ': maximized by the drag, not from its tile: floating on restore')
                entry.floatingTarget = aside.targetAtDrag
                Qt.callLater(function () { swapToFloating(id) })
            }
        }
        var maxTile = entry.maxTile
        if (!maxTile || maxTile.swapped || !entry.requestedMode) return
        Qt.callLater(function () { swapToTile(id, maxTile) })
    }

    // Puts KWin's floating restore target back for a window still swapped, as the script lets go
    // of it while it stays open: KWin's own restore then works without the script. The tile stays
    // noted, for the window's save.
    /**
     * @param {Entry} entry
     */
    function releaseMaxTile(entry) {
        if (entry.floatingTarget) swapToFloating(entry.id)
        var maxTile = entry.maxTile
        var free = onCurrentMonitor(entry.free, entry.w)
        // Not once KWin was asked to restore it (the re-tile is due): the swap would maximize it again.
        if (!maxTile || !maxTile.swapped || !free || !entry.requestedMode) return
        try {
            swapRestoreTarget(entry, { x: free.x, y: free.y, w: free.width, h: free.height })
            maxTile.swapped = false
            dbg(entry.label + ': let go of while maximized from a tile, restore target back to floating')
        } catch (e) {
            log(entry.label + ': putting back the floating restore target failed: ' + e)
        }
    }

    // Script unload or KWin exit (KWin unloads scripts before it lets go of windows).
    function releaseMaxTiles() {
        for (var id in tracked) {
            try {
                releaseMaxTile(tracked[id])
            } catch (e) {
                // The other windows are still let go of, and every window still saved.
                log('letting go of a window maximized from a tile failed: ' + e)
            }
        }
    }

    // ---- timer: retries, session deadlines, unconfirmed guesses -----------------------------

    // Resized by its app since it was seen in its place, not by the user or another script, which
    // KWin doesn't report as a user's move ("Move window right", "Window to next screen", a
    // maximize one way, a tiling script). For an app's resize KWin keeps the window's top left corner, or from 6.8 on
    // its center, with the title bar kept below the top of the work area.
    /**
     * @param {Entry} entry
     * @param {Retry} retry
     * @returns {boolean}
     */
    function resizedByApp(entry, retry) {
        var w = entry.w
        var target = retry.target
        if (!retry.seen || entry.requestedMode || w.output !== retry.seen.output) return false
        var near = function (/** @type {number} */ a, /** @type {number} */ b) { return Math.abs(a - b) <= 1 }
        if (near(w.x, target.x) && near(w.y, target.y)) return true
        var area = workArea(w.output)
        var centered = target.y + (target.h - w.height) / 2
        return near(w.x, target.x + (target.w - w.width) / 2) &&
               near(w.y, area ? Math.max(centered, area.y) : centered)
    }

    /**
     * @param {number} now
     */
    function sweepRetries(now) {
        for (var i = retries.length - 1; i >= 0; i--) {
            var retry = retries[i]
            var entry = tracked[retry.id]
            try {
                if (!entry || entry.userPlaced || now - retry.born > Engine.RETRY_MAX_AGE_MS || !canPlace(entry.w) ||
                        (retry.seen && now - retry.seen.at > Engine.IN_PLACE_MS)) {
                    retries.splice(i, 1)
                } else if (rectEquals(entry.w, retry.target)) {
                    if (!retry.seen) retry.seen = { at: now, output: entry.w.output }
                } else if (retry.seen && !resizedByApp(entry, retry)) {
                    retries.splice(i, 1)
                } else if (retry.tries >= Engine.MAX_GEOMETRY_TRIES) {
                    dbg(entry.label + ': geometry did not stick, giving up silently (a window rule or the app owns this window)')
                    retries.splice(i, 1)
                } else {
                    retry.tries++
                    setGeometry(entry.w, retry.target)
                }
            } catch (e) {
                log((entry ? entry.label : 'window') + ': placing the window again failed: ' + e)
                retries.splice(i, 1)
            }
        }
    }

    /**
     * @param {number} now
     */
    function sweepSessions(now) {
        for (var key in live) {
            var group = live[key]
            if (!group.session || now < group.session.deadline) continue
            try {
                endSession(group)
            } catch (e) {
                log(group.label + ': ending restore session failed: ' + e)
                closeSession(group)
            }
        }
    }

    // A window taken for an app it opens as, but that KWin didn't name so in time: it is that
    // app after all, and the opening is forgotten.
    /**
     * @param {number} now
     */
    function sweepPredictions(now) {
        for (var id in tracked) {
            var entry = tracked[id]
            if (!entry.prediction || now < entry.prediction.until) continue
            try {
                Engine.forgetOpening(store, entry.cls, entry.prediction.from, entry.openingCaption)
                log(entry.label + ': KWin did not name the window as learned; it is ' + entry.prediction.from + ' after all, left where it is')
                entry.prediction = null
                persist()
                onAppKeyChanged(id)
            } catch (e) {
                log(entry.label + ': correcting a mistaken app failed: ' + e)
                entry.prediction = null
            }
        }
    }

    // A window saved maximized that waits for focus to go into its quick tile, past its time: no
    // event may come to give it up (quickTileWhenActive), so the timer does.
    /**
     * @param {number} now
     */
    function sweepPendingTiles(now) {
        for (var id in tracked) {
            var entry = tracked[id]
            var pending = entry.pendingTile
            if (!pending || !pending.maximize || now <= pending.until) continue
            dbg(entry.label + ': not quick-tiling the window, it was not active on its screen in time')
            dropPendingTile(entry)
        }
    }

    /**
     * @returns {boolean}
     */
    function isIdle() {
        if (retries.length > 0) return false
        for (var id in tracked) {
            if (tracked[id].prediction) return false
            var pending = tracked[id].pendingTile
            if (pending && pending.maximize) return false
        }
        for (var key in live) {
            if (live[key].session) return false
        }
        return true
    }

    function ensureTick() {
        if (!tickTimer.running) tickTimer.start()
    }

    function onTick() {
        var now = Date.now()
        sweepRetries(now)
        sweepSessions(now)
        sweepPredictions(now)
        sweepPendingTiles(now)
        if (isIdle()) tickTimer.stop()
    }

    // ---- KWin events -----------------------------------------------------------------------

    /**
     * @param {KWindow} w
     */
    function handleAdded(w) {
        try {
            trackWindow(w, false)
        } catch (e) {
            log('tracking a new window failed: ' + e)
        }
    }

    /**
     * @param {KWindow | null} w
     */
    function handleRemoved(w) {
        try {
            var id = w ? String(w.internalId) : ''
            if (tracked[id] && releaseWindow(id)) persist()
        } catch (e) {
            log('close handling failed: ' + e)
        }
    }

    function startup() {
        loadConfig()
        try {
            loadPersisted()
        } catch (e) {
            log('loading saved window data failed: ' + e)
        }
        var windows = Workspace.stackingOrder
        for (var i = 0; i < windows.length; i++) {
            try {
                trackWindow(windows[i], true)
            } catch (e) {
                log('tracking an existing window failed: ' + e)
            }
        }
    }

    // Script unload or KWin exit: windows still open are saved as if they closed now,
    // so a logout, reboot or reload that never closed them keeps their layout. KWin's restore
    // targets are put back first: a window maximized from a tile restores floating without the script.
    function shutdown() {
        stopping = true
        releaseMaxTiles()
        for (var id in tracked) {
            try {
                releaseWindow(id)
            } catch (e) {
                log('saving a window on shutdown failed: ' + e)
                // Disconnected all the same: KWin keeps an unloaded script's connections to
                // windows, whose handlers would throw until the next login.
                try {
                    if (tracked[id]) untrack(tracked[id])
                } catch (e2) {
                    log('letting go of a window on shutdown failed: ' + e2)
                }
            }
        }
        persist()
    }

    Timer {
        id: tickTimer
        interval: Engine.TICK_MS
        repeat: true
        onTriggered: root.onTick()
    }

    // The file KWin's default settings location has always given this script, named explicitly
    // so that a change of KWin's application name can't move the saved layouts.
    Settings {
        id: settings
        location: StandardPaths.writableLocation(StandardPaths.GenericConfigLocation) + '/kde.org/kwin.conf'
    }

    Connections {
        target: Workspace

        function onWindowAdded(window) {
            root.handleAdded(window)
        }

        function onWindowRemoved(window) {
            root.handleRemoved(window)
        }

        function onScreensChanged() {
            root.reapplyProvisional()
        }

        function onCurrentDesktopChanged() {
            root.onShownChanged()
        }

        function onActivitiesChanged() {
            root.onActivityListChanged()
        }

        function onCurrentActivityChanged() {
            root.onShownChanged()
        }
    }

    Component.onCompleted: startup()

    Component.onDestruction: shutdown()
}
