import { readFileSync } from 'node:fs'
import test from 'node:test'
import assert from 'node:assert/strict'
import Engine from './load-engine.mjs'

// Integration harness: extracts the real functions from main.qml and drives them
// against a fake KWin Workspace, so the save -> persist -> relaunch -> restore
// lifecycle is verified without a running Plasma session.

const qml = readFileSync(new URL('../src/contents/ui/main.qml', import.meta.url), 'utf8')


function extractFunctions(source) {
    const functions = {}
    const re = /^    function (\w+)\(([^)]*)\) \{/gm
    let match
    while ((match = re.exec(source)) !== null) {
        const start = match.index + match[0].length - 1
        let depth = 0
        let end = -1
        for (let i = start; i < source.length; i++) {
            if (source[i] === '{') depth++
            else if (source[i] === '}') {
                depth--
                if (depth === 0) {
                    end = i
                    break
                }
            }
        }
        assert.ok(end > 0, `unbalanced function ${match[1]}`)
        functions[match[1]] = { params: match[2], body: source.slice(start, end + 1) }
    }
    return functions
}

const extracted = extractFunctions(qml)

// Every function at 4-space indent in main.qml, in its order. A function added to or removed
// from main.qml must be listed here too.
const REQUIRED_FUNCTIONS = [
    'log', 'dbg', 'logOnce', 'removeFromArray', 'connectSignal', 'disconnectSignal',
    'loadConfig', 'loadPersisted', 'persist', 'followSavedCloses', 'nextCloseTime',
    'isValidWindow', 'desktopKeyOf', 'activityKeyOf', 'placeKeyOf', 'layoutKeyOf', 'joinGroup', 'handOff', 'pruneHandoffs', 'isAppOf', 'leaveGroup', 'trackWindow', 'placeNewWindow', 'readConfigFile', 'placesMaximized', 'geometryRuleOf', 'onDesktopsChanged', 'onActivitiesChanged', 'onActivityListChanged',
    'onOutputChanged', 'untrack', 'onAppKeyChanged', 'isOwnTitle', 'undoRestore',
    'geometryOf', 'copyGeometry', 'describeTile', 'isAway', 'isMaximized', 'isMaximizedLike', 'noteTile', 'noteGeometry',
    'onCurrentMonitor', 'waitingQuickTile', 'snapshotWindow', 'releaseWindow', 'finalizeLeftMonitors', 'finalizeMonitor', 'burstBefore',
    'resolveOutput', 'monitorOf', 'sameMonitor', 'hasWindowOn', 'currentDesktopOn', 'workArea', 'outputUnderCursor', 'isOnScreen',
    'startSessionFor', 'startSession', 'extendSession', 'closeSession', 'joinSession', 'watchCaption', 'unwatchCaption',
    'onUserMoveResize', 'dialogSizeOf', 'liveWindowOf', 'framedOf', 'matchFor', 'tryAssign', 'placeLikely', 'settleLikely', 'assignSave', 'endSession',
    'isShownNow', 'onShownChanged', 'restoreShown',
    'canPlace', 'fitLength', 'targetFor', 'rectEquals', 'dropRetries', 'setGeometry', 'notePlacement', 'moveOntoOutput', 'applySave', 'unmaximizePlaced', 'applyMaximized', 'reapplyProvisional',
    'percentText', 'rootTileFor', 'isTileAt', 'findCustomTile', 'quickRootFor', 'planTile', 'startTile', 'quickTileWhenActive',
    'restoreQuickSplit', 'cancelPendingTile', 'dropPendingTile', 'maximizeAfterTile',
    'isX11Window', 'tileAreaOf', 'tileOutputOf', 'otherQuickTileHeld', 'maxTileUsable', 'onMaximizeAboutToChange', 'setMaxTileAside',
    'watchMaxTile', 'unwatchMaxTile', 'dropMaxTile', 'onMaxTileGeometryChanged', 'onMaxTileLeft', 'onMaximizedChanged', 'swapToTile',
    'swapRestoreTarget', 'swapToFloating', 'retileAfterRestore', 'repairTileRestore', 'fallBackFromTile', 'startSwapBack', 'runSwapBacks',
    'pointerOnTopEdge', 'onMoveResizeFinished', 'releaseMaxTile', 'releaseMaxTiles',
    'resizedByApp', 'sweepRetries', 'sweepSessions', 'sweepPredictions', 'sweepPendingTiles', 'isIdle', 'ensureTick', 'onTick',
    'handleAdded', 'handleRemoved', 'startup', 'shutdown'
]
assert.deepEqual(Object.keys(extracted), REQUIRED_FUNCTIONS, 'harness drift: main.qml functions changed')

function makeOutput(name, serial, gx, gy, width, height) {
    return {
        name, serialNumber: serial, x: gx, y: gy, width, height,
        geometry: { x: gx, y: gy, width, height },
        mapToGlobal: (p) => ({ x: p.x + gx, y: p.y + gy }),
        mapFromGlobal: (p) => ({ x: p.x - gx, y: p.y - gy })
    }
}

const outputs = [
    makeOutput('DP-1', 'SER-1', 0, 0, 1920, 1080),
    makeOutput('HDMI-A-1', 'SER-2', 2000, 0, 1280, 1024),
    // A third monitor where HDMI-A-1 is, for setups where one replaces the other.
    makeOutput('DP-3', 'SER-3', 2000, 0, 1280, 1024)
]

// KWin's tile trees (src/tiles in KWin 6.7). Quick tiles are plain Tiles (no layoutDirection)
// under a QuickRootTile, created in a fixed order; custom (Meta+T) tiles are CustomTiles,
// which have a layoutDirection.
function makeTile(output, parent, rel, custom) {
    const tile = {
        parent,
        tiles: [],
        windows: [],
        _rel: { ...rel },
        _handlers: {},
        get relativeGeometry() { return { ...this._rel } },
        // Tile::setRelativeGeometry: managed windows follow, and a quick root moves its splits.
        set relativeGeometry(r) {
            this._set(r)
            if (parent && parent._relayout) parent._relayout(this)
        },
        // Tile::setRelativeGeometry emits absoluteGeometryChanged on a change, then moves its windows.
        _set(r) {
            const old = this._rel
            this._rel = { x: r.x, y: r.y, width: r.width, height: r.height }
            if (old.x !== r.x || old.y !== r.y || old.width !== r.width || old.height !== r.height) {
                for (const fn of [...(this._handlers.absoluteGeometryChanged || [])]) fn()
            }
            for (const w of [...this.windows]) w._setFrame(this.absoluteGeometry)
        },
        get absoluteGeometryChanged() {
            const handlers = this._handlers.absoluteGeometryChanged || (this._handlers.absoluteGeometryChanged = [])
            return {
                connect: (fn) => handlers.push(fn),
                disconnect: (fn) => { const i = handlers.indexOf(fn); if (i !== -1) handlers.splice(i, 1) }
            }
        },
        // Tile::removeChild emits it on the parent (a custom tile removed from the layout).
        get childTilesChanged() {
            const handlers = this._handlers.childTilesChanged || (this._handlers.childTilesChanged = [])
            return {
                connect: (fn) => handlers.push(fn),
                disconnect: (fn) => { const i = handlers.indexOf(fn); if (i !== -1) handlers.splice(i, 1) }
            }
        },
        _connected(name) { return (this._handlers[name] || []).length },
        get absoluteGeometry() {
            const g = output.geometry
            const r = this._rel
            return {
                x: Math.round(g.x + r.x * g.width), y: Math.round(g.y + r.y * g.height),
                width: Math.round(r.width * g.width), height: Math.round(r.height * g.height)
            }
        }
    }
    tile._managed = 0
    tile.manage = (w) => {
        tile._managed++
        w._tileTo(tile)
        return true
    }
    // Tile::unmanage: the window leaves the tile for its restore geometry (requestTile(nullptr)).
    tile.unmanage = (w) => {
        if (!tile.windows.includes(w)) return false
        if (w.tile === tile) w._untile()
        return true
    }
    // CustomTile::remove (the layout edited): out of its parent's tiles, which emits the parent's
    // childTilesChanged, then without a parent (deleted later).
    tile._remove = () => {
        const from = tile.parent
        from.tiles.splice(from.tiles.indexOf(tile), 1)
        for (const fn of [...(from._handlers.childTilesChanged || [])]) fn()
        tile.parent = null
    }
    if (custom) tile.layoutDirection = 1
    if (parent) parent.tiles.push(tile)
    return tile
}

const QUICK_RECTS = [
    { x: 0, y: 0, width: 0.5, height: 1 }, { x: 0.5, y: 0, width: 0.5, height: 1 },
    { x: 0, y: 0, width: 1, height: 0.5 }, { x: 0, y: 0.5, width: 1, height: 0.5 },
    { x: 0, y: 0, width: 0.5, height: 0.5 }, { x: 0.5, y: 0, width: 0.5, height: 0.5 },
    { x: 0, y: 0.5, width: 0.5, height: 0.5 }, { x: 0.5, y: 0.5, width: 0.5, height: 0.5 }
]

// QuickRootTile: the eight tiles share one horizontal and one vertical split. Resizing one
// moves the split for all (relayoutToFit); once no quick tile holds a window, both splits
// go back to 0.5 (tryReset).
function makeQuickRoot(output) {
    const root = makeTile(output, null, { x: 0, y: 0, width: 1, height: 1 }, false)
    for (const rect of QUICK_RECTS) makeTile(output, root, rect, false)
    const [L, R, T, B, TL, TR, BL, BR] = root.tiles
    const setH = (s) => {
        for (const t of [L, TL, BL]) t._set({ ...t._rel, width: s - t._rel.x })
        for (const t of [R, TR, BR]) t._set({ ...t._rel, x: s, width: 1 - s })
    }
    const setV = (s) => {
        for (const t of [T, TL, TR]) t._set({ ...t._rel, height: s - t._rel.y })
        for (const t of [B, BL, BR]) t._set({ ...t._rel, y: s, height: 1 - s })
    }
    root._relayout = (t) => {
        const g = t._rel
        const right = g.x + g.width
        const bottom = g.y + g.height
        if (t === T) setV(bottom)
        else if (t === B) setV(g.y)
        else if (t === L) setH(right)
        else if (t === R) setH(g.x)
        else if (t === TL) { setH(right); setV(bottom) }
        else if (t === TR) { setH(g.x); setV(bottom) }
        else if (t === BR) { setH(g.x); setV(g.y) }
        else if (t === BL) { setH(right); setV(g.y) }
    }
    root._tryReset = () => {
        if ([TL, TR, BL, BR].some((t) => t.windows.length)) return
        if (!L.windows.length && !R.windows.length) setH(0.5)
        if (!T.windows.length && !B.windows.length) setV(0.5)
    }
    return root
}

// A left column (0.4) and a right column split into top and bottom halves.
function makeCustomRoot(output) {
    const root = makeTile(output, null, { x: 0, y: 0, width: 1, height: 1 }, true)
    makeTile(output, root, { x: 0, y: 0, width: 0.4, height: 1 }, true)
    const right = makeTile(output, root, { x: 0.4, y: 0, width: 0.6, height: 1 }, true)
    makeTile(output, right, { x: 0.4, y: 0, width: 0.6, height: 0.5 }, true)
    makeTile(output, right, { x: 0.4, y: 0.5, width: 0.6, height: 0.5 }, true)
    return root
}

const fakeWorkspace = {
    screens: [outputs[0], outputs[1]],
    stackingOrder: [],
    desktops: [{ x11DesktopNumber: 1, id: 'desk-uuid-1' }, { x11DesktopNumber: 2, id: 'desk-uuid-2' }, { x11DesktopNumber: 3, id: 'desk-uuid-3' }],
    virtualScreenGeometry: { x: 0, y: 0, width: 3280, height: 1080 },
    cursorPos: { x: 100, y: 100 },
    screenAt(p) {
        return this.screens.find((o) => p.x >= o.x && p.x < o.x + o.width && p.y >= o.y && p.y < o.y + o.height) || null
    },
    // Accepts a window (its screen) or an output; panels are not modelled.
    clientArea(_option, target) {
        const out = this.screens.find((o) => o === target || o === (target && target._output)) || this.screens[0]
        return { x: out.x, y: out.y, width: out.width, height: out.height }
    },
    activeWindow: null,
    // One activity, as on most desktops. Windows carry its id (Window.activities; none is all).
    activities: ['act-1'],
    currentActivity: 'act-1',
    // Set by buildRuntime: what Workspace.currentDesktopChanged and currentActivityChanged call.
    shownChanged: null,
    // The user switches to another desktop (a number), or to another activity.
    _showDesktop(number) {
        this.currentDesktop = this.desktops[number - 1]
        this.shownChanged()
    },
    _showActivity(id) {
        this.currentActivity = id
        this.shownChanged()
    },
    // Set by buildRuntime: what Workspace.activitiesChanged calls.
    activityListChanged: null,
    // An activity is added or removed, or the activity service starts. Windows keep their ids.
    _setActivities(...ids) {
        this.activities = ids
        this.activityListChanged()
    },
    // Per screen: the custom (Meta+T) layout, and the quick-tile root KWin keeps internally.
    _customRoots: new Map(),
    _quickRoots: new Map(),
    // A layout set for one desktop (key 'output/desktop id') wins over one set for the screen.
    rootTile(output, desktop) {
        return this._customRoots.get(output.name + '/' + (desktop && desktop.id)) || this._customRoots.get(output) || null
    },
    // Set by buildRuntime: what Workspace.windowRemoved would call.
    removed: null
}
fakeWorkspace.currentDesktop = fakeWorkspace.desktops[0]
const quickRootOf = (output) => {
    if (!fakeWorkspace._quickRoots.has(output)) fakeWorkspace._quickRoots.set(output, makeQuickRoot(output))
    return fakeWorkspace._quickRoots.get(output)
}
Engine.QUICK_TILE_ACTIONS.forEach((name, i) => {
    fakeWorkspace[name] = function () {
        if (this.activeWindow) this.activeWindow._tileTo(quickRootOf(this.activeWindow._output).tiles[i])
    }
})

const fakeKWin = {
    MaximizeArea: 3,
    config: {},
    readConfig: (key, fallback) => (key in fakeKWin.config ? fakeKWin.config[key]
        : key === 'blacklist' ? 'org.kde.spectacle\nsteam*'
        : key === 'debug' ? true
        // Most tests were written for layouts per desktop; the default (shared) has its own below.
        : key === 'perDesktop' ? true : fallback)
}

let windowCounter = 0
function makeWindow(fields) {
    const w = {
        internalId: 'uuid-' + (++windowCounter),
        deleted: false,
        normalWindow: true,
        popupWindow: false,
        skipTaskbar: false,
        modal: false,
        transient: false,
        splash: false,
        resourceClass: fields.cls,
        desktopFileName: fields.df !== undefined ? fields.df : fields.cls,
        caption: fields.caption || '',
        fullScreen: false,
        maximizeMode: 0,
        maximizable: true,
        tile: null,
        activities: fields.activity === 'all' ? [] : [fields.activity || fakeWorkspace.currentActivity],
        minimized: false,
        move: false,
        resize: false,
        moveable: true,
        resizeable: true,
        minSize: null,
        maxSize: null,
        onAllDesktops: fields.desktop === 'all',
        desktops: fields.desktop === 'all' ? [] : fields.desktop ? [fakeWorkspace.desktops[fields.desktop - 1]] : [fakeWorkspace.desktops[0]],
        _output: fields.outputIndex !== undefined ? outputs[fields.outputIndex] : outputs[0],
        _geometryWrites: 0,
        _ignoreGeometry: false,
        _handlers: {},
        _restoreGeometry: null,
        _async: false,
        _requested: null,
        active: false,
        // KWin's title bar (px): the frame is that much taller than the client area. Apps drawing
        // their own (and splash or welcome screens) have none: titleBar 0.
        _titleBar: fields.titleBar ?? 30,
        get clientGeometry() { return { x: this._g.x, y: this._g.y + this._titleBar, width: this._g.width, height: this._g.height - this._titleBar } },
        get x() { return this._g.x },
        get y() { return this._g.y },
        get width() { return this._g.width },
        get height() { return this._g.height },
        set frameGeometry(rect) {
            this._geometryWrites++
            if (this._ignoreGeometry) return
            // Wayland: the frame only changes once the app acknowledges the new size.
            if (this._async && (rect.width !== this._g.width || rect.height !== this._g.height)) {
                this._requested = { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
            } else if (this._async) {
                // A move at the window's size needs no acknowledgement
                // (XdgSurfaceWindow::moveResizeInternal): KWin applies it at once, and the window is
                // on the monitor under its centre from then on, reported after the frame
                // (WaylandWindow::updateGeometry).
                const old = this._output
                this._output = fakeWorkspace.screenAt({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }) || old
                this._setFrame(rect)
                if (this._output !== old) this._emit('outputChanged')
            } else {
                this._setFrame(rect)
            }
        },
        get frameGeometryChanged() { return this._signal('frameGeometryChanged') },
        get tileChanged() { return this._signal('tileChanged') },
        get activeChanged() { return this._signal('activeChanged') },
        get desktopsChanged() { return this._signal('desktopsChanged') },
        get outputChanged() { return this._signal('outputChanged') },
        get activitiesChanged() { return this._signal('activitiesChanged') },
        get minimizedChanged() { return this._signal('minimizedChanged') },
        get desktopFileNameChanged() { return this._signal('desktopFileNameChanged') },
        // KWin moves the frame first, then reports the new monitor.
        _moveToOutput(output, rect) {
            this._output = output
            this._setFrame(rect)
            this._emit('outputChanged')
        },
        _minimize(minimized) {
            this.minimized = minimized
            this._emit('minimizedChanged')
        },
        // The user sends the window to another desktop (a number), or to all desktops ('all').
        _moveToDesktop(desktop) {
            this.onAllDesktops = desktop === 'all'
            this.desktops = desktop === 'all' ? [] : [fakeWorkspace.desktops[desktop - 1]]
            this._emit('desktopsChanged')
        },
        // The user sends the window to other activities; none is all of them.
        _moveToActivity(...ids) {
            this.activities = ids
            this._emit('activitiesChanged')
        },
        get output() { return this._output },
        get captionChanged() { return this._signal('captionChanged') },
        get interactiveMoveResizeStarted() { return this._signal('interactiveMoveResizeStarted') },
        get interactiveMoveResizeFinished() { return this._signal('interactiveMoveResizeFinished') },
        get maximizedAboutToChange() { return this._signal('maximizedAboutToChange') },
        get maximizedChanged() { return this._signal('maximizedChanged') },
        // What QML's String(window) gives: the C++ class (X11Window for XWayland apps).
        _x11: !!fields.x11,
        toString() { return (this._x11 ? 'KWin::X11Window' : 'KWin::XdgToplevelWindow') + '(0x5555)' },
        _signal(name) {
            const handlers = this._handlers[name] || (this._handlers[name] = [])
            return {
                connect: (fn) => handlers.push(fn),
                disconnect: (fn) => { const i = handlers.indexOf(fn); if (i !== -1) handlers.splice(i, 1) }
            }
        },
        _emit(name, ...args) { for (const fn of [...(this._handlers[name] || [])]) fn(...args) },
        _connected(name) { return (this._handlers[name] || []).length },
        // A geometry change made by KWin, the app or the user (not a script write).
        _setFrame(rect) {
            const g = this._g
            this._g = { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
            if (g.x !== rect.x || g.y !== rect.y || g.width !== rect.width || g.height !== rect.height) this._emit('frameGeometryChanged')
        },
        // KWin's maximize (XdgToplevelWindow::maximize): a mode the window already has changes
        // nothing, so a restore geometry is taken only when the mode changes. Without one, the
        // geometry before maximizing is kept; unmaximizing returns to it.
        _maxRestore: null,
        _maximizeCalls: 0,
        // The setMaximize calls that changed the requested mode: [vertically, horizontally, restore].
        _maximizeLog: [],
        // A mode the app asked for that KWin hasn't confirmed yet (maximizeMode is the confirmed one).
        _pendingMaximize: undefined,
        // Wayland as it is: a mode KWin requests stays pending until the app acknowledges it
        // (_confirmPending), and only then is maximizedChanged emitted.
        _asyncMaximize: false,
        // A KWin that keeps a window's tile through a maximize (KDE bug 494229 fixed).
        _keepsTileOnMaximize: false,
        // What KWin captured as the drag started (startInteractiveMoveResize), for a cancel.
        _dragStart: null,
        // KWin confirms it: maximized, at whatever geometry was written meanwhile.
        _confirmPending() {
            const old = this.maximizeMode
            if (this._pendingMaximize !== undefined) this.maximizeMode = this._pendingMaximize
            this._pendingMaximize = undefined
            if (this.maximizeMode !== old) this._emit('maximizedChanged')
        },
        // KWin's maximize (XdgToplevelWindow::maximize, KWin 6.8): a mode the window already has
        // changes nothing, so a restore geometry is taken only when the mode changes. Otherwise it
        // emits maximizedAboutToChange(mode) while the window still has its tile, then a tiled
        // window leaves its tile (exitQuickTileMode). A tiled window's restore geometry is its
        // pre-tile one; an untiled window's is its geometry before maximizing. Unmaximizing
        // returns to it, along the axes that were maximized.
        setMaximize(vertically, horizontally, restore) {
            const mode = (vertically ? 1 : 0) | (horizontally ? 2 : 0)
            const requested = this._pendingMaximize ?? this.maximizeMode
            if (mode === requested) {
                if (!this._asyncMaximize) this._confirmPending()
                return
            }
            this._maximizeCalls++
            this._maximizeLog.push([!!vertically, !!horizontally, restore ? { ...restore } : null])
            this._emit('maximizedAboutToChange', mode)
            const current = { ...(this._requested || this._g) }
            if (restore && restore.width) this._maxRestore = { x: restore.x, y: restore.y, width: restore.width, height: restore.height }
            else if (this.tile && this._restoreGeometry) this._maxRestore = { ...this._restoreGeometry }
            else if (!this.maximizeMode) this._maxRestore = current
            if (mode && this.tile && !this._keepsTileOnMaximize) {
                this._leaveTile()
                this.tile = null
                this._emit('tileChanged')
            }
            const old = this.maximizeMode
            if (this._asyncMaximize) {
                this._pendingMaximize = mode
            } else {
                this._pendingMaximize = undefined
                this.maximizeMode = mode
            }
            this._requested = null
            // Wayland: the frame follows once the app acknowledges, like a geometry write.
            const frame = (rect) => { if (this._async) this._requested = { ...rect }; else this._setFrame(rect) }
            const a = fakeWorkspace.clientArea(3, this)
            const r = this._maxRestore || current
            frame({
                x: mode & 2 ? a.x : requested & 2 ? r.x : current.x,
                y: mode & 1 ? a.y : requested & 1 ? r.y : current.y,
                width: mode & 2 ? a.width : requested & 2 ? r.width : current.width,
                height: mode & 1 ? a.height : requested & 1 ? r.height : current.height
            })
            if (this.maximizeMode !== old) this._emit('maximizedChanged')
        },
        // The user drags a maximized window out: KWin unmaximizes it (to its restore geometry) and
        // moves it under the pointer at once, but on Wayland its size only shrinks once the app
        // acknowledges it. `between` runs after the move started, before KWin unmaximizes: what
        // the script gets to do first on a gentle drag; a fast one gives it no time.
        _dragOutOfMaximize(x, y, between) {
            const full = { ...this._g }
            this._dragStart = { frame: { ...full }, mode: this._pendingMaximize ?? this.maximizeMode, restore: this._maxRestore ? { ...this._maxRestore } : null }
            // KWin is in the move as it emits interactiveMoveResizeStarted.
            this.move = true
            this.emitMoveResizeStarted()
            if (between) between()
            const restore = this._maxRestore
            this._emit('maximizedAboutToChange', 0)
            this._pendingMaximize = undefined
            this.maximizeMode = 0
            this._setFrame({ x, y, width: full.width, height: full.height })
            this._emit('maximizedChanged')
            this._setFrame({ x, y, width: restore.width, height: restore.height })
            this.move = false
        },
        // Escape during that drag (Window::finishInteractiveMoveResize(cancel)): out of the move,
        // back at the geometry the drag started from, maximized again with the restore geometry
        // KWin had then, and only then interactiveMoveResizeFinished.
        _cancelDrag() {
            const start = this._dragStart
            this.move = false
            this._setFrame({ ...start.frame })
            if (start.mode) this.setMaximize(!!(start.mode & 1), !!(start.mode & 2), start.restore)
            this.emitMoveResizeFinished()
        },
        // The user resizes a maximized window by a corner (Meta+right-drag): KWin un-maximizes it
        // to the resized geometry (Window::updateInteractiveMoveResize: maximize(MaximizeRestore,
        // geometry)). `between` runs after the resize started, before KWin un-maximizes.
        _resizeOutOfMaximize(rect, between) {
            this.resize = true
            this.emitMoveResizeStarted()
            if (between) between()
            this._emit('maximizedAboutToChange', 0)
            this._maxRestore = { ...rect }
            this._pendingMaximize = undefined
            this.maximizeMode = 0
            this._setFrame({ ...rect })
            this._emit('maximizedChanged')
            this.resize = false
            this.emitMoveResizeFinished()
        },
        // KWin's Window::requestTile: the free geometry at tiling time becomes the restore
        // geometry, and the tile is set before the window is moved into it.
        _tileTo(tile) {
            // A maximized window is unmaximized first, to its restore geometry.
            if (this._pendingMaximize ?? this.maximizeMode) this.setMaximize(false, false)
            if (!this.tile) this._restoreGeometry = { ...(this._requested || this._g) }
            this._requested = null
            this._leaveTile()
            tile.windows.push(this)
            this.tile = tile
            this._emit('tileChanged')
            this._setFrame(tile.absoluteGeometry)
        },
        // Dragging out of a tile: a user move that untiles first, then resizes to the restore
        // geometry under the cursor.
        _dragOut(x, y) {
            this.emitMoveResizeStarted()
            this._leaveTile()
            this.tile = null
            this._emit('tileChanged')
            this._setFrame({ x, y, width: this._restoreGeometry.width, height: this._restoreGeometry.height })
        },
        // KWin's requestTile(nullptr) (Tile.unmanage): out of the tile, back at its restore geometry.
        _untile() {
            this._leaveTile()
            this.tile = null
            this._emit('tileChanged')
            if (this._restoreGeometry) this._setFrame({ ...this._restoreGeometry })
        },
        // The app acknowledges the size the script asked for (Wayland).
        _commit(output) {
            if (output) this._output = output
            const rect = this._requested
            this._requested = null
            if (rect) this._setFrame(rect)
        },
        // The user (or KWin's focus policy) activates the window; the script never does.
        _activate() {
            if (fakeWorkspace.activeWindow) fakeWorkspace.activeWindow.active = false
            fakeWorkspace.activeWindow = this
            this.active = true
            this._emit('activeChanged')
        },
        _leaveTile() {
            const tile = this.tile
            if (!tile || !tile.windows.includes(this)) return
            tile.windows.splice(tile.windows.indexOf(this), 1)
            if (tile.parent && tile.parent._tryReset) tile.parent._tryReset()
        },
        // KWin's tiles connect to Workspace::windowRemoved at startup, before any script, so
        // the tile lets go first (and a quick root may reset its splits). `tile` keeps its
        // value: requestTile() ignores deleted windows.
        emitClosed() {
            this._leaveTile()
            fakeWorkspace.removed(this)
        },
        emitCaptionChanged() { this._emit('captionChanged') },
        emitMoveResizeStarted() { this._emit('interactiveMoveResizeStarted') },
        emitMoveResizeFinished() { this._emit('interactiveMoveResizeFinished') }
    }
    w._g = { x: fields.x ?? 100, y: fields.y ?? 100, width: fields.width ?? 800, height: fields.height ?? 600 }
    return w
}

// `rules`: the user's kwinrulesrc as QSettings reads it ({ 'rules': 'id', 'id/wmclass': ... }),
// or null for no rules file.
function buildRuntime(initialBlob = '{}', config = {}, rules = null, kwinrc = null) {
    fakeKWin.config = config
    fakeWorkspace.activeWindow = null
    fakeWorkspace.currentDesktop = fakeWorkspace.desktops[0]
    fakeWorkspace.activities = ['act-1']
    fakeWorkspace.currentActivity = 'act-1'
    fakeWorkspace._customRoots = new Map()
    fakeWorkspace._quickRoots = new Map()
    const rulesFiles = []
    // Qt.callLater's calls and the zero-length Timers started, run by rt.flushLater() (the event
    // loop, for the tests).
    const later = []
    const timers = []
    const Qt = {
        rect: (x, y, w, h) => ({ x, y, width: w, height: h }),
        point: (x, y) => ({ x, y }),
        callLater: (fn, ...args) => { later.push(() => fn(...args)) },
        // A Settings object for the rules file, or a zero-length Timer (startSwapBack).
        createQmlObject: (source) => {
            if (source === 'import QtQuick; Timer { interval: 0 }') {
                const handlers = []
                const timer = {
                    destroyed: false,
                    triggered: { connect: (fn) => handlers.push(fn) },
                    start() { timers.push(() => { for (const fn of handlers) fn() }) },
                    destroy() { this.destroyed = true }
                }
                return timer
            }
            const [, name] = source.match(/^import QtCore; Settings \{ location: "file:\/\/\/sandbox\/(kwinrulesrc|kwinrc)" \}$/)
            const content = name === 'kwinrc' ? kwinrc : rules
            // QSettings splits a value at commas; QML hands the list over as a sequence object.
            const read = (key) => {
                const v = content[key]
                if (typeof v !== 'string' || v.indexOf(',') === -1) return v
                const items = v.split(',').map((x) => x.trim())
                return Object.assign(Object.create({}), items, { length: items.length })
            }
            const file = { destroyed: false, value: (key, fallback) => (key in content ? read(key) : fallback), destroy() { this.destroyed = true } }
            rulesFiles.push(file)
            return file
        }
    }
    const StandardPaths = {
        GenericConfigLocation: 13,
        locate: (location, name) => (location === 13 && { kwinrulesrc: rules, kwinrc }[name] ? 'file:///sandbox/' + name : '')
    }

    const Workspace = fakeWorkspace
    const KWin = fakeKWin

    const stored = { windowgeometryrestore_windows: initialBlob }
    const settings = {
        value: (key, fallback) => (stored[key] === undefined || stored[key] === '' ? fallback : stored[key]),
        setValue: (key, v) => { stored[key] = v },
        sync: () => {}
    }

    const tickTimer = {
        running: false,
        start() { this.running = true },
        stop() { this.running = false }
    }

    const scope = `
        var now = 1000000000;
        var logs = [];
        var Date = { now: function () { return now } };
        var console = { warn: function (m) { logs.push(String(m)) } };
        var debugMode = true;
        var restoreTiles = true;
        var restoreMaximizedTile = true;
        var perDesktop = false;
        var perActivity = true;
        var storeKey = 'windowgeometryrestore_windows';
        var defaultExcluded = '';
        var excluded = Engine.parseList('');
        var reported = {};
        var lastWritten = '';
        var lastClosedAt = 0;
        var closeOffset = 0;
        var store = Engine.newState();
        var live = {};
        var tracked = {};
        var retries = [];
        var handoffs = [];
        var swapBacks = [];
        var stopping = false;
        var root = {};
        ${Object.keys(extracted).map((name) => {
            const fn = extracted[name]
            return `function ${name}(${fn.params}) ${fn.body}`
        }).join('\n')}
        return { ${Object.keys(extracted).join(', ')}, trackedRef: () => tracked, storeRef: () => store, liveRef: () => live, retriesRef: () => retries, blobRef: () => settings.value(storeKey, '{}'), stored, getLogs: () => logs, nowRef: () => now, setNow: (n) => { now = n }, tick: onTick, tickRef: () => tickTimer };
    `

    const runtime = new Function('Engine', 'Workspace', 'KWin', 'Qt', 'StandardPaths', 'settings', 'tickTimer', 'stored', `
        ${scope}
    `)(Engine, Workspace, KWin, Qt, StandardPaths, settings, tickTimer, stored)
    runtime.rulesFiles = rulesFiles
    // Runs what is due at the next turns of the event loop: zero-length Timers (due first, as
    // measured), then Qt.callLater's calls, and whatever those schedule, until nothing is left.
    runtime.flushLater = () => {
        for (let turns = 0; timers.length || later.length; turns++) {
            assert.ok(turns < 100, 'Qt.callLater or a timer keeps rescheduling itself')
            for (const fn of timers.splice(0)) fn()
            for (const fn of later.splice(0)) fn()
        }
    }

    fakeWorkspace.removed = runtime.handleRemoved
    fakeWorkspace.activityListChanged = () => runtime.onActivityListChanged && runtime.onActivityListChanged()
    fakeWorkspace.shownChanged = () => runtime.onShownChanged && runtime.onShownChanged()
    runtime.startup()
    return runtime
}

// Moves the script's clock forward; the timer still only runs on rt.tick().
const advanceClock = (runtime, ms) => runtime.setNow(runtime.nowRef() + ms)
// The runtime group of an app on one desktop (desktop numbers as in makeWindow, or 'all').
const groupOf = (rt, cls, desktop = 1) => rt.liveRef()[cls + '\n' + (desktop === 'all' ? '*' : 'desk-uuid-' + desktop) + '\n*']

test('single-window app (chrome PWA): close, relaunch, geometry restored', () => {
    const rt = buildRuntime()

    const w = makeWindow({ cls: 'whatsapp', caption: 'WhatsApp', x: 2040, y: 100, width: 1000, height: 700, outputIndex: 1, desktop: 2 })
    rt.trackWindow(w)

    w.emitClosed()

    const blob = JSON.parse(rt.blobRef())
    assert.ok(blob.apps['whatsapp'], 'app saved to settings')
    assert.equal(blob.apps['whatsapp'].w.length, 1)
    const save = blob.apps['whatsapp'].w[0]
    assert.equal(save.c, 'WhatsApp')
    assert.equal(save.w, 1000)
    assert.equal(save.o.n, 'HDMI-A-1')

    const relaunched = makeWindow({ cls: 'whatsapp', caption: 'WhatsApp', x: 200, y: 200, width: 1280, height: 720, outputIndex: 0, desktop: 2 })
    rt.trackWindow(relaunched)

    assert.equal(relaunched.x, 2040)
    assert.equal(relaunched.y, 100)
    assert.equal(relaunched.width, 1000)
    assert.equal(relaunched.height, 700)
    assert.equal(relaunched.desktops[0].x11DesktopNumber, 2, 'desktop untouched')
})

test('multi-window app: windows restored to their own slots regardless of launch order', () => {
    const rt = buildRuntime()

    const a = makeWindow({ cls: 'firefox', caption: 'Inbox - Mail', x: 10, y: 10, width: 800, height: 600, outputIndex: 0 })
    const b = makeWindow({ cls: 'firefox', caption: 'News - Mail', x: 2010, y: 50, width: 1200, height: 800, outputIndex: 1 })
    rt.trackWindow(a)
    rt.trackWindow(b)
    b.emitClosed()
    a.emitClosed()

    const saved = JSON.parse(rt.blobRef()).apps['firefox']
    assert.equal(saved.w.length, 2)

    // Windows reopen at default placement with swapped-ish sizes: the window whose
    // caption matches a save exactly is restored instantly; the other must not steal
    // that slot by size alone, and takes the one save left once it is unambiguous.
    const b2 = makeWindow({ cls: 'firefox', caption: 'News - Mail', x: 0, y: 0, width: 800, height: 600, outputIndex: 0 })
    const a2 = makeWindow({ cls: 'firefox', caption: 'Inbox - Mail', x: 0, y: 0, width: 800, height: 600, outputIndex: 0 })
    rt.trackWindow(b2)
    rt.trackWindow(a2)

    assert.equal(a2.x, 10, 'tier-1 match restored instantly')
    assert.equal(a2.width, 800)
    assert.equal(b2.x, 2010, 'deferred window got the last slot as soon as it was the only one left')
    assert.equal(b2.width, 1200)
})

test('ambiguous caption in a multi-save set is deferred, then best-effort assigned at deadline', () => {
    const rt = buildRuntime()

    const one = makeWindow({ cls: 'konsole', caption: 'Window One', x: 0, y: 0, width: 800, height: 600 })
    const two = makeWindow({ cls: 'konsole', caption: 'Window Two', x: 100, y: 100, width: 900, height: 700 })
    rt.trackWindow(one)
    rt.trackWindow(two)
    one.emitClosed()
    two.emitClosed()

    const reopened = makeWindow({ cls: 'konsole', caption: 'Window On', x: 500, y: 500, width: 640, height: 480 })
    rt.trackWindow(reopened)
    assert.equal(reopened._geometryWrites, 0, 'a title-alike match in a multi-save set must not apply instantly')

    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1000)
    rt.tick()
    assert.equal(reopened._geometryWrites > 0, true, 'deadline sweep applied the save')
    assert.equal(reopened.width, 800)
})

test('window already at saved geometry is not touched (native-first no-op)', () => {
    const rt = buildRuntime()

    const w = makeWindow({ cls: 'app', caption: 'App', x: 100, y: 100, width: 800, height: 600 })
    rt.trackWindow(w)
    w.emitClosed()

    const reopened = makeWindow({ cls: 'app', caption: 'App', x: 100, y: 100, width: 800, height: 600 })
    rt.trackWindow(reopened)
    assert.equal(reopened._geometryWrites, 0, 'already-correct windows must be left alone')
})

test('excluded apps and splash windows are never tracked', () => {
    const rt = buildRuntime()

    const excludedWindow = makeWindow({ cls: 'org.kde.spectacle', caption: 'Spectacle' })
    const wildcard = makeWindow({ cls: 'steam_app_440', caption: 'Game' })
    const splash = makeWindow({ cls: 'gimp', caption: 'GIMP Startup' })
    splash.splash = true
    rt.trackWindow(excludedWindow)
    rt.trackWindow(wildcard)
    rt.trackWindow(splash)
    assert.deepEqual(Object.keys(rt.trackedRef()), [])
})

test('corrupt persisted data is discarded safely, saving still works afterwards', () => {
    const rt = buildRuntime('{"apps": broken json{{{')

    assert.ok(rt.getLogs().some((l) => l.includes('unreadable')), 'corruption logged')
    assert.deepEqual(Object.keys(rt.storeRef().apps), [])
    assert.equal(rt.stored.windowgeometryrestore_windows_corrupt, '{"apps": broken json{{{', 'unreadable data kept aside')

    const w = makeWindow({ cls: 'app', caption: 'App', x: 10, y: 10, width: 500, height: 400 })
    rt.trackWindow(w)
    w.emitClosed()

    const blob = JSON.parse(rt.blobRef())
    assert.ok(blob.apps['app'], 'next save round-trips through valid JSON')
})

test('restore is clamped to the virtual screen (never off-screen)', () => {
    const rt = buildRuntime()

    const w = makeWindow({ cls: 'app', caption: 'App', x: 5000, y: 5000, width: 1000, height: 800 })
    rt.trackWindow(w)
    w.emitClosed()

    const reopened = makeWindow({ cls: 'app', caption: 'App', x: 0, y: 0, width: 1000, height: 800 })
    rt.trackWindow(reopened)
    assert.ok(reopened.x >= 0 && reopened.x + reopened.width <= 3280, 'x clamped: ' + reopened.x)
    assert.ok(reopened.y >= 0 && reopened.y + reopened.height <= 1080, 'y clamped: ' + reopened.y)
})

test('user moving the window during retries cancels further restore attempts', () => {
    const rt = buildRuntime()

    const w = makeWindow({ cls: 'app', caption: 'App', x: 50, y: 50, width: 700, height: 500 })
    rt.trackWindow(w)
    w.emitClosed()

    const reopened = makeWindow({ cls: 'app', caption: 'App', x: 0, y: 0, width: 600, height: 400 })
    reopened._ignoreGeometry = true
    rt.trackWindow(reopened)
    assert.equal(rt.retriesRef().length, 1, 'geometry retry queued')
    reopened.move = true
    rt.tick()
    reopened.move = false
    rt.tick()
    assert.equal(rt.retriesRef().length, 0, 'retry dropped after user interaction')
})

test('single monitor: restore works even when the connector name changed', () => {
    const rt = buildRuntime()

    const w = makeWindow({ cls: 'app', caption: 'App', x: 100, y: 100, width: 800, height: 600, outputIndex: 0 })
    rt.trackWindow(w)
    w.emitClosed()

    const renamed = makeOutput('HDMI-A-0', 'SER-CHANGED', 0, 0, 1920, 1080)
    fakeWorkspace.screens = [renamed]
    fakeWorkspace.virtualScreenGeometry = { x: 0, y: 0, width: 1920, height: 1080 }
    try {
        const reopened = makeWindow({ cls: 'app', caption: 'App', x: 400, y: 400, width: 900, height: 700, outputIndex: 0 })
        reopened._output = renamed
        rt.trackWindow(reopened)
        assert.equal(reopened.x, 100)
        assert.equal(reopened.y, 100)
        assert.equal(reopened.width, 800)
        assert.equal(reopened.height, 600)
    } finally {
        fakeWorkspace.screens = [outputs[0], outputs[1]]
        fakeWorkspace.virtualScreenGeometry = { x: 0, y: 0, width: 3280, height: 1080 }
    }
})

test('multi-monitor: saved screen missing -> lands on the cursor screen with size clamped to it', () => {
    const rt = buildRuntime()

    fakeWorkspace.screens = [outputs[0], outputs[1], outputs[2]]
    const w = makeWindow({ cls: 'app', caption: 'App', x: 2400, y: 100, width: 2400, height: 1600, outputIndex: 2 })
    rt.trackWindow(w)
    w.emitClosed()

    fakeWorkspace.screens = [outputs[0], outputs[1]]
    try {
        const reopened = makeWindow({ cls: 'app', caption: 'App', x: 0, y: 0, width: 800, height: 600, outputIndex: 0 })
        rt.trackWindow(reopened)
        assert.equal(reopened.x, 400, 'same relative position on the fallback screen (2400 - 2000)')
        assert.equal(reopened.y, 0, 'clamped to the fallback screen height')
        assert.equal(reopened.width, 1920, 'size clamped to the fallback screen work area')
        assert.equal(reopened.height, 1080)
    } finally {
        fakeWorkspace.screens = [outputs[0], outputs[1]]
    }
})

test('close buffer is capped while an app keeps a window open (no unbounded memory)', () => {
    const rt = buildRuntime()

    const main = makeWindow({ cls: 'chatty', caption: 'Main' })
    rt.trackWindow(main)

    for (let i = 0; i < 70; i++) {
        const aux = makeWindow({ cls: 'chatty', caption: 'Aux ' + i, x: i, y: i })
        rt.trackWindow(aux)
        aux.emitClosed()
    }

    const app = groupOf(rt, 'chatty')
    assert.equal(app.open.length, 1, 'main window still open')
    assert.equal(app.buffer.length, Engine.MAX_BUFFER, 'buffer capped at MAX_BUFFER')
})

test('saves hit disk synchronously when the last window closes (no timers involved)', () => {
    const rt = buildRuntime()

    const a = makeWindow({ cls: 'app', caption: 'One', x: 5, y: 5, width: 600, height: 400 })
    const b = makeWindow({ cls: 'app', caption: 'Two', x: 50, y: 60, width: 700, height: 500 })
    rt.trackWindow(a)
    rt.trackWindow(b)
    b.emitClosed()
    a.emitClosed()

    const blob = JSON.parse(rt.blobRef())
    assert.equal(blob.apps['app'].w.length, 2, 'save written inside the close event itself')
    assert.equal(blob.apps['app'].w[0].c, 'Two')
    assert.equal(blob.apps['app'].w[1].c, 'One')
})

test('persist re-adopts apps present on disk but missing from memory (self-healing merge)', () => {
    const rt = buildRuntime()
    rt.stored.windowgeometryrestore_windows = JSON.stringify({
        version: 2,
        apps: { 'lost-app': { t: rt.nowRef(), w: [{ c: 'Lost window', x: 1, y: 2, w: 300, h: 200, o: null }] } }
    })

    const w = makeWindow({ cls: 'app', caption: 'App', x: 10, y: 10, width: 500, height: 400 })
    rt.trackWindow(w)
    w.emitClosed()

    const blob = JSON.parse(rt.blobRef())
    assert.ok(blob.apps['app'], 'own save written')
    assert.ok(blob.apps['lost-app'], 'disk-only app rescued instead of erased')
    assert.equal(blob.apps['lost-app'].w[0].c, 'Lost window')
})

// --- Regression tests: persistence across restarts ---


function closeAll(...windows) {
    for (const w of windows) w.emitClosed()
}

test('an app that is open is never pruned: its close is saved even if its entry had aged out', () => {
    const now = 1000000000
    const rt = buildRuntime(JSON.stringify({
        version: 2,
        apps: { foo: { t: now - Engine.EXPIRY_MS + 3600000, w: [{ c: 'Foo', x: 10, y: 10, w: 500, h: 400, o: null }] } }
    }))
    const w = makeWindow({ cls: 'foo', caption: 'Foo', x: 10, y: 10, width: 500, height: 400 })
    rt.trackWindow(w)
    rt.setNow(now + 2 * 3600000)
    const other = makeWindow({ cls: 'bar', caption: 'Bar' })
    rt.trackWindow(other)
    other.emitClosed() // persists and prunes

    w._g = { x: 300, y: 300, width: 500, height: 400 }
    w.emitClosed()
    const saved = JSON.parse(rt.blobRef()).apps.foo
    assert.ok(saved, 'close of the still-open app was saved')
    assert.equal(saved.w[0].x, 300)
})

test('expired apps are removed from disk and not resurrected by the merge', () => {
    const now = 1000000000
    const rt = buildRuntime(JSON.stringify({
        version: 2,
        apps: {
            stale: { t: now - Engine.EXPIRY_MS - 1, w: [{ c: 'Old', x: 1, y: 1, w: 300, h: 200, o: null }] },
            fresh: { t: now, w: [{ c: 'New', x: 1, y: 1, w: 300, h: 200, o: null }] }
        }
    }))
    assert.equal(JSON.parse(rt.blobRef()).apps.stale, undefined, 'pruned at load and written back without it')

    const w = makeWindow({ cls: 'app', caption: 'App' })
    rt.trackWindow(w)
    w.emitClosed()
    const apps = JSON.parse(rt.blobRef()).apps
    assert.equal(apps.stale, undefined, 'still gone after a later save')
    assert.ok(apps.fresh)
    assert.ok(apps.app)
})

test('saves survive a restore: a crash after relaunch still restores the last layout', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: 'app', caption: 'App', x: 40, y: 50, width: 700, height: 500 })
    rt.trackWindow(w)
    w.emitClosed()

    const reopened = makeWindow({ cls: 'app', caption: 'App', x: 0, y: 0, width: 700, height: 500 })
    rt.trackWindow(reopened)
    assert.equal(reopened.x, 40)
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    rt.tick()

    const blob = JSON.parse(rt.blobRef())
    assert.equal(blob.apps.app.w[0].x, 40, 'layout still on disk while the app runs')

    const fresh = buildRuntime(rt.blobRef()) // KWin restarted without the app closing
    const again = makeWindow({ cls: 'app', caption: 'App', x: 0, y: 0, width: 700, height: 500 })
    fresh.trackWindow(again)
    assert.equal(again.x, 40)
    assert.equal(again.y, 50)
})

test('a running app does not restore windows it opens later on the same monitor', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: 'app', caption: 'App', x: 40, y: 50, width: 700, height: 500 })
    rt.trackWindow(w)
    w.emitClosed()

    const first = makeWindow({ cls: 'app', caption: 'App', x: 0, y: 0 })
    rt.trackWindow(first)
    const second = makeWindow({ cls: 'app', caption: 'App', x: 5, y: 5 })
    rt.trackWindow(second)
    assert.equal(second._geometryWrites, 0, 'restore session already settled')
})

test('shutdown saves windows that are still open, and disconnects from them', () => {
    const rt = buildRuntime()
    const a = makeWindow({ cls: 'app', caption: 'One', x: 10, y: 20, width: 600, height: 400 })
    const b = makeWindow({ cls: 'app', caption: 'Two', x: 900, y: 20, width: 500, height: 400 })
    rt.trackWindow(a)
    rt.trackWindow(b)

    rt.shutdown()

    const saved = JSON.parse(rt.blobRef()).apps.app
    assert.equal(saved.w.length, 2, 'both open windows saved as one layout')
    assert.deepEqual(saved.w.map((s) => s.c).sort(), ['One', 'Two'])
    assert.deepEqual(Object.keys(rt.trackedRef()), [])
    assert.equal(a._connected('interactiveMoveResizeStarted'), 0)
    assert.equal(b._connected('interactiveMoveResizeStarted'), 0)
})

test('windows open before the script started are adopted, never moved, and saved on close', () => {
    const blob = JSON.stringify({ version: 2, apps: { app: { t: 1000000000, w: [{ c: 'App', x: 1, y: 1, w: 300, h: 200, o: null }] } } })
    const existing = makeWindow({ cls: 'app', caption: 'App', x: 500, y: 400, width: 800, height: 600 })
    fakeWorkspace.stackingOrder = [existing]
    let rt
    try {
        rt = buildRuntime(blob)
    } finally {
        fakeWorkspace.stackingOrder = []
    }
    assert.equal(existing._geometryWrites, 0, 'script reload must not move open windows')

    const extra = makeWindow({ cls: 'app', caption: 'App', x: 0, y: 0 })
    rt.trackWindow(extra)
    assert.equal(extra._geometryWrites, 0, 'app is already running: no restore session')

    extra.emitClosed()
    existing.emitClosed()
    const saved = JSON.parse(rt.blobRef()).apps.app
    assert.equal(saved.w[saved.w.length - 1].x, 500)
})

test('reopening while the previous restore session still runs uses the newest layout', () => {
    const rt = buildRuntime()
    const a = makeWindow({ cls: 'app', caption: 'One', x: 10, y: 10, width: 500, height: 400 })
    const b = makeWindow({ cls: 'app', caption: 'Two', x: 900, y: 10, width: 600, height: 400 })
    rt.trackWindow(a)
    rt.trackWindow(b)
    closeAll(a, b)

    const r1 = makeWindow({ cls: 'app', caption: 'One', x: 0, y: 0, width: 500, height: 400 })
    rt.trackWindow(r1) // tier 1, session keeps waiting for 'Two'
    r1._g = { x: 1200, y: 500, width: 500, height: 400 }
    r1.emitClosed()

    const r2 = makeWindow({ cls: 'app', caption: 'One', x: 0, y: 0, width: 500, height: 400 })
    rt.trackWindow(r2)
    assert.deepEqual([r2.x, r2.y], [1200, 500])
})

test('a window closed before its deferred restore does not overwrite the saved layout', () => {
    const rt = buildRuntime()
    const a = makeWindow({ cls: 'app', caption: 'One', x: 10, y: 10, width: 500, height: 400 })
    const b = makeWindow({ cls: 'app', caption: 'Two', x: 900, y: 10, width: 600, height: 400 })
    rt.trackWindow(a)
    rt.trackWindow(b)
    closeAll(a, b)

    const early = makeWindow({ cls: 'app', caption: 'Loading', x: 0, y: 0, width: 640, height: 480 })
    rt.trackWindow(early) // no unambiguous match: waits for the deadline
    assert.equal(early._geometryWrites, 0)
    early.emitClosed()

    const saved = JSON.parse(rt.blobRef()).apps.app
    assert.equal(saved.w.length, 2, 'previous two-window layout kept')
    assert.deepEqual(saved.w.map((s) => s.x), [10, 900])
})

// --- Regression tests: placement and retries ---

test('retries never fight a window that got maximized after the restore', () => {
    const rt = buildRuntime()
    const a = makeWindow({ cls: 'max', caption: 'M', x: 10, y: 10, width: 500, height: 400 })
    rt.trackWindow(a)
    a.emitClosed()

    const r = makeWindow({ cls: 'max', caption: 'M', x: 0, y: 0, width: 800, height: 600 })
    r._ignoreGeometry = true
    rt.trackWindow(r) // first write does not stick
    r._ignoreGeometry = false
    r._g = { x: 0, y: 0, width: 1920, height: 1080 } // the app maximizes itself
    advanceClock(rt, Engine.TICK_MS)
    rt.tick()
    assert.equal(r.width, 1920)
    assert.equal(rt.retriesRef().length, 0)
})

// One window of 'app' closed at 50,50 700x500 and reopened, restored and seen in place once.
const reopenedInPlace = (rt, size = { width: 600, height: 400 }) => {
    const w = makeWindow({ cls: 'app', caption: 'App', x: 50, y: 50, width: 700, height: 500 })
    rt.trackWindow(w)
    w.emitClosed()
    const r = makeWindow({ cls: 'app', caption: 'App', x: 50, y: 50, ...size })
    rt.trackWindow(r)
    assert.deepEqual(frameOf(r), [50, 50, 700, 500], 'precondition: restored')
    advanceClock(rt, Engine.TICK_MS)
    rt.tick()
    return r
}

test('an app that resizes its window just after the restore: the window goes back to its place', () => {
    // KWin up to 6.7 keeps the top left corner; from 6.8 on the center, the title bar on screen.
    const resized = [{ x: 50, y: 50, width: 760, height: 560 }, { x: 20, y: 20, width: 760, height: 560 }, { x: 20, y: 0, width: 760, height: 800 }]
    // Also when it opened in its place by itself, and nothing had to be written.
    for (const size of [{ width: 600, height: 400 }, { width: 700, height: 500 }]) {
        for (const frame of resized) {
            const rt = buildRuntime()
            const r = reopenedInPlace(rt, size)
            r._g = { ...frame }
            advanceClock(rt, Engine.TICK_MS)
            rt.tick()
            assert.deepEqual(frameOf(r), [50, 50, 700, 500], JSON.stringify(frame))
        }
    }
})

test('an app that resizes its window later keeps its size, and the timer stops', () => {
    const rt = buildRuntime()
    const r = reopenedInPlace(rt)
    for (let passed = 0; passed <= Engine.IN_PLACE_MS; passed += Engine.TICK_MS) {
        advanceClock(rt, Engine.TICK_MS)
        rt.tick()
    }
    assert.equal(rt.retriesRef().length, 0)
    assert.equal(rt.tickRef().running, false)
    r._g = { x: 20, y: 20, width: 760, height: 560 }
    advanceClock(rt, Engine.TICK_MS)
    rt.tick()
    assert.deepEqual(frameOf(r), [20, 20, 760, 560])
})

test('an app that insists on its own size gets it: the script gives up', () => {
    const rt = buildRuntime()
    const r = reopenedInPlace(rt)
    for (let i = 0; i < Engine.MAX_GEOMETRY_TRIES + 1; i++) {
        r._g = { x: 20, y: 20, width: 760, height: 560 }
        advanceClock(rt, Engine.TICK_MS)
        rt.tick()
    }
    assert.deepEqual(frameOf(r), [20, 20, 760, 560])
    assert.equal(rt.retriesRef().length, 0)
})

test('a window moved by a KWin shortcut or another script just after the restore stays there', () => {
    // KWin reports no interactive move for these. The next screen may be smaller: resized too.
    const cases = [
        { x: 1220, y: 50, width: 700, height: 500 },
        { x: 1970, y: 50, width: 600, height: 400, next: true },
        // As an app's resize, but on the next screen.
        { x: 50, y: 50, width: 760, height: 560, next: true },
        // A zone or a tiling script: in part as an app's resize would be, on one side only.
        { x: 0, y: 0, width: 960, height: 1080 },
        { x: 50, y: 300, width: 760, height: 560 },
        { x: 300, y: 50, width: 760, height: 560 },
        { x: 20, y: 300, width: 760, height: 560 },
        { x: 300, y: 20, width: 760, height: 560 }
    ]
    for (const moved of cases) {
        const rt = buildRuntime()
        const r = reopenedInPlace(rt)
        r._g = { x: moved.x, y: moved.y, width: moved.width, height: moved.height }
        if (moved.next) r._output = fakeWorkspace.screens[1]
        for (let i = 0; i < 3; i++) {
            advanceClock(rt, Engine.TICK_MS)
            rt.tick()
        }
        assert.deepEqual(frameOf(r), [moved.x, moved.y, moved.width, moved.height])
        assert.equal(rt.retriesRef().length, 0)
    }
})

test('a window that opens in its place and is moved by a KWin shortcut at once stays there', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: 'app', caption: 'App', x: 50, y: 50, width: 700, height: 500 })
    rt.trackWindow(w)
    w.emitClosed()
    const r = makeWindow({ cls: 'app', caption: 'App', x: 50, y: 50, width: 700, height: 500 })
    rt.trackWindow(r)
    r._g = { x: 1220, y: 50, width: 700, height: 500 }
    advanceClock(rt, Engine.TICK_MS)
    rt.tick()
    assert.deepEqual(frameOf(r), [1220, 50, 700, 500])
})

test('a window maximized one way just after the restore stays maximized', () => {
    // Its frame is the one an app's resize from the center would have.
    const rt = buildRuntime()
    const r = reopenedInPlace(rt)
    r.setMaximize(true, false)
    r._g = { x: 50, y: 0, width: 700, height: 1080 }
    advanceClock(rt, Engine.TICK_MS)
    rt.tick()
    assert.deepEqual(frameOf(r), [50, 0, 700, 1080])
})

test('an app\'s resize is left alone once KWin was asked to maximize the window', () => {
    const rt = buildRuntime()
    const r = reopenedInPlace(rt)
    r._g = { x: 20, y: 20, width: 760, height: 560 }
    rt.trackedRef()[r.internalId].requestedMode = 3 // the app hasn't followed yet
    advanceClock(rt, Engine.TICK_MS)
    rt.tick()
    assert.deepEqual(frameOf(r), [20, 20, 760, 560])
})

test('a user move before a deferred restore wins: the window is left where the user put it', () => {
    const rt = buildRuntime()
    const a = makeWindow({ cls: 'app', caption: 'One', x: 10, y: 10, width: 500, height: 400 })
    const b = makeWindow({ cls: 'app', caption: 'Two', x: 900, y: 10, width: 600, height: 400 })
    rt.trackWindow(a)
    rt.trackWindow(b)
    closeAll(a, b)

    const w = makeWindow({ cls: 'app', caption: 'Other', x: 0, y: 0, width: 640, height: 480 })
    rt.trackWindow(w)
    w.emitMoveResizeStarted()
    w._g = { x: 333, y: 222, width: 640, height: 480 }

    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    rt.tick()
    assert.equal(w._geometryWrites, 0)
    assert.equal(w.x, 333)

    w.emitClosed()
    assert.equal(JSON.parse(rt.blobRef()).apps.app.w[0].x, 333, 'user placement is saved')
})

test('a user move signal cancels pending geometry retries immediately', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: 'app', caption: 'App', x: 50, y: 50, width: 700, height: 500 })
    rt.trackWindow(w)
    w.emitClosed()

    const reopened = makeWindow({ cls: 'app', caption: 'App', x: 0, y: 0, width: 600, height: 400 })
    reopened._ignoreGeometry = true
    rt.trackWindow(reopened)
    assert.equal(rt.retriesRef().length, 1)
    reopened.emitMoveResizeStarted()
    const writes = reopened._geometryWrites
    rt.tick()
    assert.equal(reopened._geometryWrites, writes)
    assert.equal(rt.retriesRef().length, 0)
})

test('deadline sweep assigns the best pair overall, whatever order windows arrived in', () => {
    for (const sizedFirst of [true, false]) {
        const rt = buildRuntime()
        const s1 = makeWindow({ cls: 'app', caption: 'Alpha docs', x: 10, y: 10, width: 500, height: 400 })
        const s2 = makeWindow({ cls: 'app', caption: 'Beta', x: 900, y: 10, width: 700, height: 400 })
        const s3 = makeWindow({ cls: 'app', caption: 'Gamma', x: 10, y: 600, width: 300, height: 300 })
        rt.trackWindow(s1)
        rt.trackWindow(s2)
        rt.trackWindow(s3)
        closeAll(s1, s2, s3)

        // Both windows want save 1: one only by a title alike (tier 4), the other by size (tier 3).
        const sized = makeWindow({ cls: 'app', caption: 'Untitled', x: 0, y: 0, width: 500, height: 400 })
        const loose = makeWindow({ cls: 'app', caption: 'Alpha doc', x: 0, y: 0, width: 640, height: 480 })
        for (const w of sizedFirst ? [sized, loose] : [loose, sized]) rt.trackWindow(w)
        advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
        rt.tick()
        assert.deepEqual([sized.x, sized.y], [10, 10], 'size match (tier 3) gets slot 1')
        assert.notDeepEqual([loose.x, loose.y], [10, 10])
    }
})

test('identical monitors sharing a serial: the connector name decides', () => {
    const left = makeOutput('DP-1', 'SAME', 0, 0, 1920, 1080)
    const right = makeOutput('DP-2', 'SAME', 1920, 0, 1920, 1080)
    fakeWorkspace.screens = [left, right]
    fakeWorkspace.virtualScreenGeometry = { x: 0, y: 0, width: 3840, height: 1080 }
    try {
        const rt = buildRuntime()
        const w = makeWindow({ cls: 'app', caption: 'App', x: 2020, y: 100, width: 800, height: 600 })
        w._output = right
        rt.trackWindow(w)
        w.emitClosed()

        const reopened = makeWindow({ cls: 'app', caption: 'App', x: 0, y: 0, width: 800, height: 600 })
        reopened._output = left
        rt.trackWindow(reopened)
        assert.equal(reopened.x, 2020)
    } finally {
        fakeWorkspace.screens = [outputs[0], outputs[1]]
        fakeWorkspace.virtualScreenGeometry = { x: 0, y: 0, width: 3280, height: 1080 }
    }
})

test('a monitor that appears late (login) gets its window moved to it', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: 'app', caption: 'App', x: 2040, y: 100, width: 800, height: 600, outputIndex: 1 })
    rt.trackWindow(w)
    w.emitClosed()

    fakeWorkspace.screens = [outputs[0]]
    fakeWorkspace.virtualScreenGeometry = { x: 0, y: 0, width: 1920, height: 1080 }
    try {
        const reopened = makeWindow({ cls: 'app', caption: 'App', x: 0, y: 0, width: 800, height: 600 })
        rt.trackWindow(reopened)
        assert.deepEqual([reopened.x, reopened.y], [40, 100], 'provisionally on the only screen')

        fakeWorkspace.screens = [outputs[0], outputs[1]]
        fakeWorkspace.virtualScreenGeometry = { x: 0, y: 0, width: 3280, height: 1080 }
        rt.reapplyProvisional()
        assert.deepEqual([reopened.x, reopened.y], [2040, 100], 'moved once its own screen is back')
    } finally {
        fakeWorkspace.screens = [outputs[0], outputs[1]]
        fakeWorkspace.virtualScreenGeometry = { x: 0, y: 0, width: 3280, height: 1080 }
    }
})

test('a late monitor does not move a window the user already placed', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: 'app', caption: 'App', x: 2040, y: 100, width: 800, height: 600, outputIndex: 1 })
    rt.trackWindow(w)
    w.emitClosed()

    fakeWorkspace.screens = [outputs[0]]
    try {
        const reopened = makeWindow({ cls: 'app', caption: 'App', x: 0, y: 0, width: 800, height: 600 })
        rt.trackWindow(reopened)
        reopened.emitMoveResizeStarted()
        fakeWorkspace.screens = [outputs[0], outputs[1]]
        const writes = reopened._geometryWrites
        rt.reapplyProvisional()
        assert.equal(reopened._geometryWrites, writes)
    } finally {
        fakeWorkspace.screens = [outputs[0], outputs[1]]
    }
})

test('a window never lands in the gap between unequal screens', () => {
    const rt = buildRuntime(JSON.stringify({
        version: 2,
        apps: { app: { t: 1000000000, w: [{ c: 'App', x: 1900, y: 100, w: 100, h: 100, o: null }] } }
    }))
    const w = makeWindow({ cls: 'app', caption: 'App', x: 0, y: 0, width: 100, height: 100 })
    rt.trackWindow(w)
    assert.ok(rt.isOnScreen(w.x + w.width / 2, w.y), `title bar reachable at ${w.x},${w.y}`)
})

test('fixed-size windows get their position restored and keep their size', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: 'dialogish', caption: 'Calc', x: 300, y: 200, width: 400, height: 500 })
    rt.trackWindow(w)
    w.emitClosed()

    const reopened = makeWindow({ cls: 'dialogish', caption: 'Calc', x: 0, y: 0, width: 420, height: 520 })
    reopened.resizeable = false
    rt.trackWindow(reopened)
    assert.deepEqual([reopened.x, reopened.y, reopened.width, reopened.height], [300, 200, 420, 520])
})

test('fullscreen windows are not saved over a good layout', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: 'player', caption: 'Video', x: 100, y: 100, width: 800, height: 450 })
    rt.trackWindow(w)
    w.emitClosed()

    const reopened = makeWindow({ cls: 'player', caption: 'Video', x: 100, y: 100, width: 800, height: 450 })
    rt.trackWindow(reopened)
    reopened.fullScreen = true
    reopened._g = { x: 0, y: 0, width: 1920, height: 1080 }
    reopened.emitClosed()
    assert.equal(JSON.parse(rt.blobRef()).apps.player.w[0].w, 800, 'windowed layout kept')
})

// --- Regression tests: error containment ---

test('one broken window at startup does not stop the others from being tracked', () => {
    const broken = makeWindow({ cls: 'bad', caption: 'Bad' })
    Object.defineProperty(broken, 'normalWindow', { get() { throw new Error('boom') } })
    const good = makeWindow({ cls: 'good', caption: 'Good' })
    fakeWorkspace.stackingOrder = [broken, good]
    let rt
    try {
        rt = buildRuntime()
    } finally {
        fakeWorkspace.stackingOrder = []
    }
    assert.equal(Object.keys(rt.trackedRef()).length, 1)
    assert.ok(rt.getLogs().some((l) => l.includes('tracking an existing window failed')))
})

test('a failing geometry retry does not stop other sessions from ending', () => {
    const rt = buildRuntime()
    for (const cls of ['p', 'q']) {
        const one = makeWindow({ cls, caption: 'One', x: 10, y: 10, width: 500, height: 400 })
        const two = makeWindow({ cls, caption: 'Two', x: 900, y: 10, width: 600, height: 400 })
        rt.trackWindow(one)
        rt.trackWindow(two)
        closeAll(one, two)
    }
    const bad = makeWindow({ cls: 'p', caption: 'One', x: 0, y: 0, width: 500, height: 400 })
    bad._ignoreGeometry = true
    rt.trackWindow(bad)
    Object.defineProperty(bad, 'frameGeometry', { set() { throw new Error('boom') } })
    const waiting = makeWindow({ cls: 'q', caption: 'Other', x: 0, y: 0, width: 640, height: 480 })
    rt.trackWindow(waiting)

    advanceClock(rt, Engine.TICK_MS)
    rt.tick()
    assert.equal(rt.retriesRef().length, 0, 'failing retry dropped')
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS)
    rt.tick()
    assert.equal(groupOf(rt, 'q').session, null, 'q session ended at its deadline')
    assert.equal(rt.tickRef().running, false, 'timer stops once idle')
})

const savedApp = (rt, cls) => JSON.parse(rt.blobRef()).apps[cls]

test('a quick-tiled window saves its tile and the size it had before tiling', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: 'editor', caption: 'Editor', x: 300, y: 200, width: 1000, height: 700 })
    rt.trackWindow(w)
    w._tileTo(makeQuickRoot(outputs[0]).tiles[0])
    assert.equal(w.width, 960, 'window sits in the left half')

    w.emitClosed()
    const [s] = savedApp(rt, 'editor').w
    assert.deepEqual(s.t, { k: 'q', i: 0, g: { x: 0, y: 0, w: 0.5, h: 1 } })
    assert.deepEqual(s.f, { x: 300, y: 200, w: 1000, h: 700, o: { x: 300, y: 200, s: 'SER-1', n: 'DP-1' } })
    assert.deepEqual([s.x, s.y, s.w, s.h], [0, 0, 960, 1080], 'plain geometry is the tile rect, as before')
})

test('a custom-tiled window saves the tile path and its relative geometry', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: 'term', caption: 'Term', x: 50, y: 60, width: 640, height: 480 })
    rt.trackWindow(w)
    w._tileTo(makeCustomRoot(outputs[0]).tiles[1].tiles[1])

    w.emitClosed()
    const [s] = savedApp(rt, 'term').w
    assert.deepEqual(s.t, { k: 'c', p: [1, 1], g: { x: 0.4, y: 0.5, w: 0.6, h: 0.5 } })
    assert.equal(s.f.w, 640)
    assert.equal(s.f.h, 480)
})

test('a tile KWin drops while closing the window is still saved', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: 'editor', caption: 'Editor', x: 300, y: 200, width: 1000, height: 700 })
    rt.trackWindow(w)
    w._tileTo(makeQuickRoot(outputs[0]).tiles[1])
    w.tile = null
    w._emit('tileChanged')

    w.emitClosed()
    const [s] = savedApp(rt, 'editor').w
    assert.deepEqual(s.t, { k: 'q', i: 1, g: { x: 0.5, y: 0, w: 0.5, h: 1 } })
    assert.equal(s.f.w, 1000)
})

test('frames seen while tiled never replace the pre-tile size', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: 'editor', caption: 'Editor', x: 300, y: 200, width: 1000, height: 700 })
    rt.trackWindow(w)
    const quick = makeQuickRoot(outputs[0])
    w._tileTo(quick.tiles[0])
    w._tileTo(quick.tiles[4])
    quick.tiles[4].relativeGeometry = { x: 0, y: 0, width: 0.6, height: 0.5 } // the user resizes the tile

    w.emitClosed()
    const [s] = savedApp(rt, 'editor').w
    assert.deepEqual(s.t, { k: 'q', i: 4, g: { x: 0, y: 0, w: 0.6, h: 0.5 } })
    assert.deepEqual([s.f.w, s.f.h], [1000, 700])
})

test('a window dragged out of its tile saves as a plain floating window', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: 'editor', caption: 'Editor', x: 300, y: 200, width: 1000, height: 700 })
    rt.trackWindow(w)
    w._tileTo(makeQuickRoot(outputs[0]).tiles[0])
    w._dragOut(500, 300)
    assert.deepEqual([w.width, w.height], [1000, 700], 'KWin gave back the pre-tile size')

    w.emitClosed()
    const [s] = savedApp(rt, 'editor').w
    assert.equal(s.t, undefined)
    assert.equal(s.f, undefined)
    assert.deepEqual([s.x, s.y, s.w, s.h], [500, 300, 1000, 700])
})

test('maximized and fullscreen frames are not taken as the pre-tile size', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: 'editor', caption: 'Editor', x: 300, y: 200, width: 1000, height: 700 })
    rt.trackWindow(w)
    w._setFrame({ x: 0, y: 0, width: 1920, height: 1080 }) // maximized
    w.fullScreen = true
    w._setFrame({ x: 0, y: 0, width: 1920, height: 1081 })
    w.fullScreen = false
    w._setFrame({ x: 300, y: 200, width: 1000, height: 700 })
    w._setFrame({ x: 0, y: 0, width: 1920, height: 1080 })
    w._tileTo(makeQuickRoot(outputs[0]).tiles[1])

    w.emitClosed()
    assert.deepEqual([savedApp(rt, 'editor').w[0].f.w, savedApp(rt, 'editor').w[0].f.h], [1000, 700])
})

test('a window already tiled when the script starts saves its tile without a pre-tile size', () => {
    const existing = makeWindow({ cls: 'editor', caption: 'Editor', x: 0, y: 0, width: 960, height: 1080 })
    existing.tile = makeQuickRoot(outputs[0]).tiles[0]
    fakeWorkspace.stackingOrder = [existing]
    let rt
    try {
        rt = buildRuntime()
    } finally {
        fakeWorkspace.stackingOrder = []
    }

    existing.emitClosed()
    const [s] = savedApp(rt, 'editor').w
    assert.deepEqual(s.t, { k: 'q', i: 0, g: { x: 0, y: 0, w: 0.5, h: 1 } })
    assert.equal(s.f, undefined, 'unknown: the restore falls back to the tile rect')
})

test('a tile that cannot be identified saves the window as plain geometry', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: 'editor', caption: 'Editor', x: 300, y: 200, width: 1000, height: 700 })
    rt.trackWindow(w)
    const quick = makeQuickRoot(outputs[0])
    const stray = quick.tiles.pop() // detached from its parent: no index to save
    w._tileTo(stray)

    w.emitClosed()
    const [s] = savedApp(rt, 'editor').w
    assert.equal(s.t, undefined)
    assert.equal(s.w, 960)
})

test('shutdown saves tiles too and disconnects the geometry and tile handlers', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: 'editor', caption: 'Editor', x: 300, y: 200, width: 1000, height: 700 })
    rt.trackWindow(w)
    w._tileTo(makeCustomRoot(outputs[0]).tiles[0])
    assert.equal(w._connected('frameGeometryChanged'), 1)
    assert.equal(w._connected('tileChanged'), 1)

    rt.shutdown()
    assert.deepEqual(savedApp(rt, 'editor').w[0].t, { k: 'c', p: [0], g: { x: 0, y: 0, w: 0.4, h: 1 } })
    assert.equal(w._connected('frameGeometryChanged'), 0)
    assert.equal(w._connected('tileChanged'), 0)
})

// Saves a window tiled into `tile` from a floating 1000x700 at (300, 200) on DP-1.
function saveTiled(rt, cls, tile) {
    const w = makeWindow({ cls, caption: 'Doc', x: 300, y: 200, width: 1000, height: 700 })
    rt.trackWindow(w)
    w._tileTo(tile)
    w.emitClosed()
}

const reopen = (rt, cls, fields = {}) => {
    const w = makeWindow({ cls, caption: 'Doc', x: 40, y: 40, width: 960, height: 1080, ...fields })
    if (fields.active) {
        w.active = true
        fakeWorkspace.activeWindow = w
    }
    rt.trackWindow(w)
    return w
}

test('a custom-tiled window reopens in its tile, and a drag out gives back the pre-tile size', () => {
    const rt = buildRuntime()
    const layout = makeCustomRoot(outputs[0])
    fakeWorkspace._customRoots.set(outputs[0], layout)
    saveTiled(rt, 'doc', layout.tiles[1].tiles[0])

    const w = reopen(rt, 'doc')
    assert.equal(w.tile, layout.tiles[1].tiles[0], 'back in the same tile')
    assert.deepEqual(w._restoreGeometry, { x: 300, y: 200, width: 1000, height: 700 }, 'KWin holds the pre-tile geometry')
    assert.equal(rt.retriesRef().length, 1)
    rt.tick()
    assert.equal(rt.retriesRef().length, 0, 'the pre-tile geometry retry stops once the window is tiled')
    w._dragOut(600, 400)
    assert.deepEqual([w.x, w.y, w.width, w.height], [600, 400, 1000, 700])
})

test('a quick-tiled window reopens in its quick tile once it is active', () => {
    const rt = buildRuntime()
    saveTiled(rt, 'doc', makeQuickRoot(outputs[0]).tiles[5])

    const w = reopen(rt, 'doc', { active: true })
    assert.equal(w.tile, quickRootOf(outputs[0]).tiles[5], 'top-right quarter')
    assert.deepEqual(w._restoreGeometry, { x: 300, y: 200, width: 1000, height: 700 })
})

test('quick-tiling waits for the window to become active and never activates it', () => {
    const rt = buildRuntime()
    saveTiled(rt, 'doc', makeQuickRoot(outputs[0]).tiles[0])
    const other = makeWindow({ cls: 'other', caption: 'Other' })
    other._activate()

    const w = reopen(rt, 'doc')
    assert.equal(w.tile, null, 'not tiled while in the background')
    assert.deepEqual([w.x, w.y, w.width, w.height], [0, 0, 960, 1080], 'waits at its tile\'s rect, never shown at its pre-tile geometry')
    assert.equal(fakeWorkspace.activeWindow, other, 'focus untouched')

    advanceClock(rt, 2000)
    w._activate()
    assert.equal(w.tile, quickRootOf(outputs[0]).tiles[0])
    assert.deepEqual(w._restoreGeometry, { x: 300, y: 200, width: 1000, height: 700 })
    assert.equal(w._connected('activeChanged'), 0, 'stops listening once tiled')
})

test('a window that becomes active after the restore window is not quick-tiled', () => {
    const rt = buildRuntime()
    saveTiled(rt, 'doc', makeQuickRoot(outputs[0]).tiles[0])

    const w = reopen(rt, 'doc')
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    w._activate()
    assert.equal(w.tile, null)
    assert.deepEqual([w.x, w.y, w.width, w.height], [0, 0, 960, 1080], 'stays at the tile\'s rect, untiled')
    assert.equal(w._connected('activeChanged'), 0)
})

test('a window the user moves before it is active is not quick-tiled', () => {
    const rt = buildRuntime()
    saveTiled(rt, 'doc', makeQuickRoot(outputs[0]).tiles[0])

    const w = reopen(rt, 'doc')
    w.emitMoveResizeStarted()
    w._activate()
    assert.equal(w.tile, null)
    assert.equal(w._connected('activeChanged'), 0)
})

test('a window already quick-tiled on the same screen lets a background window tile at once', () => {
    const rt = buildRuntime()
    saveTiled(rt, 'doc', makeQuickRoot(outputs[0]).tiles[1])
    const neighbour = makeWindow({ cls: 'other', caption: 'Other' })
    neighbour._tileTo(quickRootOf(outputs[0]).tiles[0])
    fakeWorkspace.stackingOrder = [neighbour]
    let w
    try {
        w = reopen(rt, 'doc')
    } finally {
        fakeWorkspace.stackingOrder = []
    }
    assert.equal(w.tile, quickRootOf(outputs[0]).tiles[1], 'tiled without being active')
    assert.equal(w._restoreGeometry.width, 1000)
})

test('a quick-tiled neighbour on another desktop or screen is not used', () => {
    const rt = buildRuntime()
    saveTiled(rt, 'doc', makeQuickRoot(outputs[0]).tiles[1])
    const elsewhere = makeWindow({ cls: 'a', caption: 'A', desktop: 2 })
    elsewhere._tileTo(makeQuickRoot(outputs[0]).tiles[0])
    const otherScreen = makeWindow({ cls: 'b', caption: 'B', outputIndex: 1 })
    otherScreen._tileTo(makeQuickRoot(outputs[1]).tiles[0])
    fakeWorkspace.stackingOrder = [elsewhere, otherScreen]
    let w
    try {
        w = reopen(rt, 'doc')
    } finally {
        fakeWorkspace.stackingOrder = []
    }
    assert.equal(w.tile, null, 'waits for activation instead')
})

test('after a layout edit the custom tile is found again by its geometry', () => {
    const rt = buildRuntime()
    saveTiled(rt, 'doc', makeCustomRoot(outputs[0]).tiles[1].tiles[1])
    // Same right-bottom tile, but the left column is now split, so the path moved.
    const edited = makeTile(outputs[0], null, { x: 0, y: 0, width: 1, height: 1 }, true)
    const right = makeTile(outputs[0], edited, { x: 0.4, y: 0, width: 0.6, height: 1 }, true)
    const left = makeTile(outputs[0], edited, { x: 0, y: 0, width: 0.4, height: 1 }, true)
    makeTile(outputs[0], left, { x: 0, y: 0, width: 0.4, height: 0.5 }, true)
    makeTile(outputs[0], left, { x: 0, y: 0.5, width: 0.4, height: 0.5 }, true)
    makeTile(outputs[0], right, { x: 0.4, y: 0, width: 0.6, height: 0.5 }, true)
    const target = makeTile(outputs[0], right, { x: 0.4, y: 0.5, width: 0.6, height: 0.5 }, true)
    fakeWorkspace._customRoots.set(outputs[0], edited)

    const w = reopen(rt, 'doc')
    assert.equal(w.tile, target)
})

test('a custom tile that no longer exists restores plain geometry at the tile rect', () => {
    const rt = buildRuntime()
    saveTiled(rt, 'doc', makeCustomRoot(outputs[0]).tiles[0])
    const other = makeTile(outputs[0], null, { x: 0, y: 0, width: 1, height: 1 }, true)
    makeTile(outputs[0], other, { x: 0, y: 0, width: 0.5, height: 1 }, true)
    makeTile(outputs[0], other, { x: 0.5, y: 0, width: 0.5, height: 1 }, true)
    fakeWorkspace._customRoots.set(outputs[0], other)

    const w = reopen(rt, 'doc', { x: 500, y: 500, width: 640, height: 480 })
    assert.equal(w.tile, null)
    assert.deepEqual([w.x, w.y, w.width, w.height], [0, 0, 768, 1080], 'today\'s behaviour: the tile rect')
    assert.ok(rt.getLogs().some((l) => l.includes('saved tile is not in the current layout')))
})

test('with tile restore turned off, tiled saves reopen floating at the tile rect', () => {
    const rt = buildRuntime('{}', { restoreTiles: false })
    saveTiled(rt, 'doc', makeQuickRoot(outputs[0]).tiles[1])
    assert.ok(savedApp(rt, 'doc').w[0].t, 'tiles are still saved, so turning it back on works at once')

    const w = reopen(rt, 'doc', { active: true, x: 10, y: 10, width: 640, height: 480 })
    assert.equal(w.tile, null)
    assert.deepEqual([w.x, w.y, w.width, w.height], [960, 0, 960, 1080])
})

test('a tiled save whose screen is missing restores plain geometry, then tiles once the screen is back', () => {
    const rt = buildRuntime()
    const w0 = makeWindow({ cls: 'doc', caption: 'Doc', x: 2100, y: 100, width: 900, height: 600, outputIndex: 1 })
    rt.trackWindow(w0)
    const layout = makeCustomRoot(outputs[1])
    w0._tileTo(layout.tiles[0])
    w0.emitClosed()
    fakeWorkspace._customRoots.set(outputs[1], layout)

    fakeWorkspace.screens = [outputs[0]]
    let w
    try {
        w = reopen(rt, 'doc', { width: 640, height: 480 })
        assert.equal(w.tile, null, 'not tiled on the fallback screen')
        fakeWorkspace.screens = [outputs[0], outputs[1]]
        w._output = outputs[1]
        rt.reapplyProvisional()
    } finally {
        fakeWorkspace.screens = [outputs[0], outputs[1]]
    }
    assert.equal(w.tile, layout.tiles[0], 'tiled once its own screen showed up')
    assert.equal(w._restoreGeometry.width, 900)
})

test('a tiled save without a pre-tile size goes to the tile rect, then into the tile', () => {
    const existing = makeWindow({ cls: 'doc', caption: 'Doc', x: 0, y: 0, width: 960, height: 1080 })
    existing.tile = makeQuickRoot(outputs[0]).tiles[0]
    fakeWorkspace.stackingOrder = [existing]
    let rt
    try {
        rt = buildRuntime()
    } finally {
        fakeWorkspace.stackingOrder = []
    }
    existing.emitClosed()

    const w = reopen(rt, 'doc', { active: true, x: 300, y: 300, width: 640, height: 480 })
    assert.equal(w.tile, quickRootOf(outputs[0]).tiles[0])
    assert.deepEqual(w._restoreGeometry, { x: 0, y: 0, width: 960, height: 1080 })
})

test('fixed-size windows are not tiled', () => {
    const rt = buildRuntime()
    saveTiled(rt, 'doc', makeQuickRoot(outputs[0]).tiles[0])
    const w = makeWindow({ cls: 'doc', caption: 'Doc', x: 40, y: 40, width: 1000, height: 700 })
    w.resizeable = false
    w.active = true
    fakeWorkspace.activeWindow = w
    rt.trackWindow(w)
    assert.equal(w.tile, null)
    assert.deepEqual([w.x, w.y], [0, 0], 'position restored as before')
})

test('closing a window that waits for its quick tile stops listening for activation', () => {
    const rt = buildRuntime()
    saveTiled(rt, 'doc', makeQuickRoot(outputs[0]).tiles[0])
    const w = reopen(rt, 'doc')
    assert.equal(w._connected('activeChanged'), 1)
    w.emitClosed()
    assert.equal(w._connected('activeChanged'), 0)
})

test('a window dragged from another monitor into a tile keeps its pre-tile size on the tile\'s monitor', () => {
    const rt = buildRuntime()
    const w0 = makeWindow({ cls: 'doc', caption: 'Doc', x: 2100, y: 100, width: 900, height: 600, outputIndex: 1 })
    rt.trackWindow(w0)
    w0._output = outputs[0] // dragged over to DP-1 and into its left quick tile
    w0._tileTo(makeQuickRoot(outputs[0]).tiles[0])
    w0.emitClosed()
    const { f } = savedApp(rt, 'doc').w[0]
    assert.deepEqual([f.o.n, f.o.x, f.o.y, f.w, f.h], ['DP-1', 100, 100, 900, 600], 'its place on HDMI-A-1, on DP-1')

    const w = reopen(rt, 'doc', { active: true, width: 640, height: 480 })
    assert.equal(w.tile, quickRootOf(outputs[0]).tiles[0])
    assert.deepEqual(w._restoreGeometry, { x: 100, y: 100, width: 900, height: 600 })
})

test('a saved pre-tile geometry on a missing monitor still tiles, starting from the tile rect', () => {
    const blob = JSON.stringify({ version: 2, apps: { doc: { t: 1000000000, d: { 'desk-uuid-1': { t: 1000000000, w: [{
        c: 'Doc', x: 0, y: 0, w: 960, h: 1080, o: { x: 0, y: 0, s: 'SER-1', n: 'DP-1' },
        t: { k: 'q', i: 0 }, f: { x: 2100, y: 100, w: 900, h: 600, o: { x: 100, y: 100, s: 'SER-9', n: 'GONE-1' } }
    }] } } } } })
    const rt = buildRuntime(blob)
    const w = reopen(rt, 'doc', { active: true, width: 640, height: 480 })
    assert.equal(w.tile, quickRootOf(outputs[0]).tiles[0])
    assert.deepEqual(w._restoreGeometry, { x: 0, y: 0, width: 960, height: 1080 })
})

test('a window that changed screens while waiting is not quick-tiled on the wrong one', () => {
    const rt = buildRuntime()
    saveTiled(rt, 'doc', makeQuickRoot(outputs[0]).tiles[0])
    const w = reopen(rt, 'doc')
    w._output = outputs[1] // a window rule or the app moved it
    w._activate()
    assert.equal(w.tile, null)
    w._output = outputs[0]
    w._setFrame({ x: 310, y: 200, width: 1000, height: 700 })
    assert.equal(w.tile, quickRootOf(outputs[0]).tiles[0], 'tiles once it is back on its screen')
})

test('on Wayland a window opening on another screen is quick-tiled once it reaches its own', () => {
    const rt = buildRuntime()
    saveTiled(rt, 'doc', makeQuickRoot(outputs[0]).tiles[1])
    const w = makeWindow({ cls: 'doc', caption: 'Doc', x: 2100, y: 100, width: 640, height: 480, outputIndex: 1 })
    w._async = true
    w._activate()
    rt.trackWindow(w)
    // It reaches DP-1 at once: moved there at its size first, which needs no acknowledgement.
    assert.equal(w.output, outputs[0])
    assert.equal(w.tile, quickRootOf(outputs[0]).tiles[1])

    w._commit(outputs[0])
    assert.equal(w.tile, quickRootOf(outputs[0]).tiles[1])
    assert.deepEqual(w._restoreGeometry, { x: 300, y: 200, width: 1000, height: 700 })
    assert.equal(w._connected('activeChanged'), 0)
})

test('a saved custom tile that was split since is not used as a tile', () => {
    const rt = buildRuntime()
    saveTiled(rt, 'doc', makeCustomRoot(outputs[0]).tiles[0])
    const edited = makeCustomRoot(outputs[0])
    makeTile(outputs[0], edited.tiles[0], { x: 0, y: 0, width: 0.4, height: 0.5 }, true)
    makeTile(outputs[0], edited.tiles[0], { x: 0, y: 0.5, width: 0.4, height: 0.5 }, true)
    fakeWorkspace._customRoots.set(outputs[0], edited)

    const w = reopen(rt, 'doc', { x: 500, y: 500, width: 640, height: 480 })
    assert.equal(w.tile, null)
    assert.equal(w.width, 768, 'plain restore at the tile rect')
})

test('on Wayland the pre-tile geometry is kept although its frame arrives after tiling', () => {
    const rt = buildRuntime()
    const layout = makeCustomRoot(outputs[0])
    fakeWorkspace._customRoots.set(outputs[0], layout)
    saveTiled(rt, 'doc', layout.tiles[0])

    const w = makeWindow({ cls: 'doc', caption: 'Doc', x: 40, y: 40, width: 640, height: 480 })
    w._async = true
    rt.trackWindow(w)
    assert.equal(w.tile, layout.tiles[0])
    assert.deepEqual(w._restoreGeometry, { x: 300, y: 200, width: 1000, height: 700 })

    w.emitClosed()
    const [s] = savedApp(rt, 'doc').w
    assert.deepEqual(s.f, { x: 300, y: 200, w: 1000, h: 700, o: { x: 300, y: 200, s: 'SER-1', n: 'DP-1' } }, 'not the app\'s default placement')
})

test('a resized quick tile is saved at its size although KWin resets the split at close', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: 'mon', caption: 'Mon', x: 300, y: 200, width: 1000, height: 700 })
    rt.trackWindow(w)
    const root = quickRootOf(outputs[0])
    w._tileTo(root.tiles[0])
    root.tiles[0].relativeGeometry = { x: 0, y: 0, width: 0.68, height: 1 } // the user drags the tile edge
    assert.equal(w.width, 1306)

    w.emitClosed()
    assert.equal(root.tiles[0].relativeGeometry.width, 0.5, 'KWin reset the split before the script saw the close')
    assert.deepEqual(savedApp(rt, 'mon').w[0].t, { k: 'q', i: 0, g: { x: 0, y: 0, w: 0.68, h: 1 } })
})

test('a resized quick tile reopens at its size, with the pre-tile size kept for a drag out', () => {
    const rt = buildRuntime()
    const w0 = makeWindow({ cls: 'mon', caption: 'Mon', x: 300, y: 200, width: 1000, height: 700 })
    rt.trackWindow(w0)
    const root = quickRootOf(outputs[0])
    w0._tileTo(root.tiles[0])
    root.tiles[0].relativeGeometry = { x: 0, y: 0, width: 0.68, height: 1 }
    w0.emitClosed()

    const w = reopen(rt, 'mon', { caption: 'Mon', active: true })
    assert.equal(w.tile, root.tiles[0])
    assert.deepEqual([w.x, w.y, w.width, w.height], [0, 0, 1306, 1080], 'the resized tile, not a half')
    assert.deepEqual(w._restoreGeometry, { x: 300, y: 200, width: 1000, height: 700 })
    w._dragOut(500, 300)
    assert.deepEqual([w.width, w.height], [1000, 700])
})

test('the saved split comes back even when a neighbour shares the quick layout', () => {
    const rt = buildRuntime()
    const root = quickRootOf(outputs[0])
    const neighbour = makeWindow({ cls: 'term', caption: 'Term' })
    neighbour._tileTo(root.tiles[1])
    const w0 = makeWindow({ cls: 'mon', caption: 'Mon', x: 300, y: 200, width: 1000, height: 700 })
    rt.trackWindow(w0)
    w0._tileTo(root.tiles[0])
    root.tiles[0].relativeGeometry = { x: 0, y: 0, width: 0.68, height: 1 }
    w0.emitClosed()
    root.tiles[1].relativeGeometry = { x: 0.4932, y: 0, width: 0.5068, height: 1 } // later, the neighbour is resized
    fakeWorkspace.stackingOrder = [neighbour]
    let w
    try {
        w = reopen(rt, 'mon', { caption: 'Mon' })
    } finally {
        fakeWorkspace.stackingOrder = []
    }
    assert.equal(w.tile, root.tiles[0], 'tiled through the neighbour, without focus')
    assert.equal(w.width, 1306)
    assert.equal(neighbour.x, 1306, 'the neighbour follows the shared split, as with a manual resize')
    assert.equal(neighbour.width, 614)
})

test('saves from before quick tile sizes were recorded still restore into the tile', () => {
    const blob = JSON.stringify({ version: 2, apps: { mon: { t: 1000000000, d: { 'desk-uuid-1': { t: 1000000000, w: [
        { c: 'Mon', x: 0, y: 0, w: 960, h: 1080, o: { x: 0, y: 0, s: 'SER-1', n: 'DP-1' }, t: { k: 'q', i: 1 }, f: { x: 300, y: 200, w: 1000, h: 700, o: null } }
    ] } } } } })
    const rt = buildRuntime(blob)
    const w = reopen(rt, 'mon', { caption: 'Mon', active: true })
    assert.equal(w.tile, quickRootOf(outputs[0]).tiles[1])
    assert.equal(w.width, 960)
})

// Saves one window of `cls` closed on `desktop` at the given geometry.
// The user leaves a window of `cls` at `geometry` on `desktop` and closes it (a desktop without a
// save of its own first restores the app's latest layout: the user moves it).
function saveOn(rt, cls, desktop, geometry) {
    const w = makeWindow({ cls, caption: 'Doc', desktop, ...geometry })
    rt.trackWindow(w)
    if (w.x !== geometry.x || w.y !== geometry.y) {
        w.emitMoveResizeStarted()
        w._setFrame({ x: geometry.x, y: geometry.y, width: geometry.width, height: geometry.height })
    }
    w.emitClosed()
}

test('an app open on one desktop does not stop a restore on another', () => {
    const rt = buildRuntime()
    saveOn(rt, 'bazaar', 2, { x: 500, y: 300, width: 900, height: 700 })
    const elsewhere = makeWindow({ cls: 'bazaar', caption: 'Doc', desktop: 1 })
    rt.trackWindow(elsewhere)

    const w = makeWindow({ cls: 'bazaar', caption: 'Doc', desktop: 2, x: 0, y: 0, width: 640, height: 480 })
    rt.trackWindow(w)
    assert.deepEqual([w.x, w.y, w.width, w.height], [500, 300, 900, 700])
    assert.ok(rt.getLogs().some((l) => l.includes('bazaar (desktop 2): restored window')))
})

test('each desktop restores its own layout', () => {
    const rt = buildRuntime()
    saveOn(rt, 'konsole', 1, { x: 10, y: 10, width: 800, height: 600 })
    saveOn(rt, 'konsole', 2, { x: 900, y: 300, width: 700, height: 500 })

    const one = makeWindow({ cls: 'konsole', caption: 'Doc', desktop: 1, x: 0, y: 0, width: 640, height: 480 })
    rt.trackWindow(one)
    const two = makeWindow({ cls: 'konsole', caption: 'Doc', desktop: 2, x: 0, y: 0, width: 640, height: 480 })
    rt.trackWindow(two)
    assert.deepEqual([one.x, one.width], [10, 800])
    assert.deepEqual([two.x, two.width], [900, 700])
})

test('a desktop without a save of its own borrows the app\'s latest layout, until its first close there', () => {
    const rt = buildRuntime()
    saveOn(rt, 'konsole', 1, { x: 10, y: 10, width: 800, height: 600 })
    const w = makeWindow({ cls: 'konsole', caption: 'Doc', desktop: 3, x: 0, y: 0, width: 640, height: 480 })
    rt.trackWindow(w)
    assert.deepEqual(frameOf(w), [10, 10, 800, 600], 'the latest layout, from desktop 1')
    advanceClock(rt, 60000)
    w.emitMoveResizeStarted()
    w._setFrame({ x: 500, y: 300, width: 700, height: 500 })
    w.emitClosed()
    const d = savedApp(rt, 'konsole').d
    assert.equal(d['desk-uuid-3'].w[0].x, 500, 'desktop 3 has its own layout now')
    assert.equal(d['desk-uuid-1'].w[0].x, 10, 'desktop 1 keeps its own')
    const again = makeWindow({ cls: 'konsole', caption: 'Doc', desktop: 1, x: 0, y: 0, width: 640, height: 480 })
    rt.trackWindow(again)
    assert.deepEqual([again.x, again.y], [10, 10], 'desktop 1 restores its own, not the latest')
})

test('a desktop without a save borrows even while the app runs on another desktop', () => {
    const rt = buildRuntime()
    saveOn(rt, 'konsole', 1, { x: 10, y: 10, width: 800, height: 600 })
    makeWindow({ cls: 'konsole', caption: 'Doc', desktop: 1 })
    const running = makeWindow({ cls: 'konsole', caption: 'Doc', desktop: 1, x: 0, y: 0, width: 800, height: 600 })
    rt.trackWindow(running)
    const w = makeWindow({ cls: 'konsole', caption: 'Doc', desktop: 2, x: 0, y: 0, width: 640, height: 480 })
    rt.trackWindow(w)
    assert.deepEqual(frameOf(w), [10, 10, 800, 600])
})

test('data from before per-desktop layouts restores as the latest layout, and is kept for older versions', () => {
    const blob = JSON.stringify({ version: 2, apps: { konsole: { t: 1000000000, w: [{ c: 'Doc', x: 10, y: 10, w: 800, h: 600, o: null }] } } })
    const rt = buildRuntime(blob)
    const w = makeWindow({ cls: 'konsole', caption: 'Doc', x: 0, y: 0, width: 640, height: 480 })
    rt.trackWindow(w)
    assert.deepEqual([w.x, w.y], [10, 10])
    rt.persist()
    assert.equal(JSON.parse(rt.blobRef()).apps.konsole.w[0].x, 10)
})

test('closing an app on one desktop saves that desktop only, while it stays open elsewhere', () => {
    const rt = buildRuntime()
    saveOn(rt, 'konsole', 1, { x: 10, y: 10, width: 800, height: 600 })
    const stays = makeWindow({ cls: 'konsole', caption: 'Doc', desktop: 1, x: 10, y: 10, width: 800, height: 600 })
    rt.trackWindow(stays)
    const closes = makeWindow({ cls: 'konsole', caption: 'Doc', desktop: 2, x: 0, y: 0, width: 640, height: 480 })
    rt.trackWindow(closes)
    closes.emitMoveResizeStarted()
    closes._setFrame({ x: 700, y: 50, width: 900, height: 500 })

    closes.emitClosed()
    const app = savedApp(rt, 'konsole')
    assert.equal(app.d['desk-uuid-2'].w[0].x, 700)
    assert.equal(app.d['desk-uuid-1'].w[0].x, 10, 'desktop 1 keeps its layout')
    assert.ok(rt.getLogs().some((l) => l.includes('konsole (desktop 2) closed on DP-1, saved 1 window(s)')))
})

test('windows on all desktops share one layout of their own', () => {
    const rt = buildRuntime()
    saveOn(rt, 'player', 'all', { x: 1500, y: 800, width: 400, height: 250 })
    assert.deepEqual(Object.keys(savedApp(rt, 'player').d), ['*'])

    const onOne = makeWindow({ cls: 'player', caption: 'Doc', desktop: 1, x: 0, y: 0, width: 640, height: 480 })
    rt.trackWindow(onOne)
    assert.deepEqual([onOne.x, onOne.width], [1500, 400], 'desktop 1 has none: it borrows the latest')
    onOne.emitMoveResizeStarted()
    onOne._setFrame({ x: 20, y: 20, width: 640, height: 480 })
    onOne.emitClosed()
    assert.deepEqual(Object.keys(savedApp(rt, 'player').d).sort(), ['*', 'desk-uuid-1'], 'its own layout now')
    const everywhere = makeWindow({ cls: 'player', caption: 'Doc', desktop: 'all', x: 0, y: 0, width: 640, height: 480 })
    rt.trackWindow(everywhere)
    assert.deepEqual([everywhere.x, everywhere.width], [1500, 400])
    assert.ok(rt.getLogs().some((l) => l.includes('player (all desktops)')))
})

test('a window moved to another desktop is saved there; leaving is not a close', () => {
    const rt = buildRuntime()
    saveOn(rt, 'konsole', 1, { x: 10, y: 10, width: 800, height: 600 })
    const w = makeWindow({ cls: 'konsole', caption: 'Doc', desktop: 1, x: 10, y: 10, width: 800, height: 600 })
    rt.trackWindow(w)
    w._moveToDesktop(3)
    assert.equal(groupOf(rt, 'konsole', 1), undefined, 'desktop 1 has no open windows now')
    assert.equal(savedApp(rt, 'konsole').d['desk-uuid-3'], undefined, 'nothing saved yet')
    assert.ok(groupOf(rt, 'konsole', 3).settled, 'the app now runs on desktop 3')

    w._setFrame({ x: 400, y: 300, width: 700, height: 500 })
    w.emitClosed()
    const app = savedApp(rt, 'konsole')
    assert.equal(app.d['desk-uuid-3'].w[0].x, 400)
    assert.equal(app.d['desk-uuid-1'].w[0].x, 10, 'desktop 1 kept its layout')
    assert.equal(w._connected('desktopsChanged'), 0)
})

test('a window moved to another desktop before its restore is not restored', () => {
    const rt = buildRuntime()
    const a = makeWindow({ cls: 'konsole', caption: 'One', x: 10, y: 10, width: 800, height: 600 })
    const b = makeWindow({ cls: 'konsole', caption: 'Two', x: 900, y: 10, width: 700, height: 500 })
    rt.trackWindow(a)
    rt.trackWindow(b)
    closeAll(a, b)

    const w = makeWindow({ cls: 'konsole', caption: 'Something else', x: 0, y: 0, width: 640, height: 480 })
    rt.trackWindow(w)
    assert.equal(w._geometryWrites, 0, 'ambiguous: waits for the deadline')
    w._moveToDesktop(2)
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    rt.tick()
    assert.equal(w._geometryWrites, 0)
    assert.equal(rt.tickRef().running, false)
})

test('a window opening on another desktop is tiled in that desktop\'s layout', () => {
    const rt = buildRuntime()
    const layout2 = makeCustomRoot(outputs[0])
    fakeWorkspace._customRoots.set('DP-1/desk-uuid-2', layout2)
    fakeWorkspace._customRoots.set(outputs[0], makeCustomRoot(outputs[0])) // the current desktop's
    const w0 = makeWindow({ cls: 'doc', caption: 'Doc', desktop: 2, x: 300, y: 200, width: 1000, height: 700 })
    rt.trackWindow(w0)
    w0._tileTo(layout2.tiles[0])
    w0.emitClosed()

    const w = makeWindow({ cls: 'doc', caption: 'Doc', desktop: 2, x: 40, y: 40, width: 640, height: 480 })
    rt.trackWindow(w)
    assert.equal(w.tile, layout2.tiles[0])
})

test('a quick-tiled neighbour on the window\'s own desktop is used, whatever desktop is current', () => {
    const rt = buildRuntime()
    const root2 = makeQuickRoot(outputs[0])
    saveOn(rt, 'doc', 2, { x: 300, y: 200, width: 1000, height: 700 })
    const saved = savedApp(rt, 'doc')
    assert.ok(saved)
    const w0 = makeWindow({ cls: 'mon', caption: 'Mon', desktop: 2, x: 300, y: 200, width: 1000, height: 700 })
    rt.trackWindow(w0)
    w0._tileTo(root2.tiles[1])
    w0.emitClosed()
    const neighbour = makeWindow({ cls: 'other', caption: 'Other', desktop: 2 })
    neighbour._tileTo(root2.tiles[0])
    fakeWorkspace.stackingOrder = [neighbour]
    let w
    try {
        w = makeWindow({ cls: 'mon', caption: 'Mon', desktop: 2, x: 40, y: 40, width: 640, height: 480 })
        rt.trackWindow(w)
    } finally {
        fakeWorkspace.stackingOrder = []
    }
    assert.equal(w.tile, root2.tiles[1], 'desktop 1 is current, but the window lives on desktop 2')
})

test('a tile KWin refuses leaves the window floating at its pre-tile geometry', () => {
    const rt = buildRuntime()
    const layout = makeCustomRoot(outputs[0])
    fakeWorkspace._customRoots.set(outputs[0], layout)
    saveTiled(rt, 'doc', layout.tiles[0])
    layout.tiles[0].manage = () => false

    const w = reopen(rt, 'doc')
    assert.equal(w.tile, null)
    assert.deepEqual([w.x, w.y, w.width, w.height], [300, 200, 1000, 700])
    assert.ok(rt.getLogs().some((l) => l.includes('KWin did not accept the window into its tile')))
    assert.ok(!rt.getLogs().some((l) => l.includes('put the window back into its tile')))
})

test('a window restored into a quick tile that holds another window takes the tile\'s size', () => {
    const rt = buildRuntime()
    const root = quickRootOf(outputs[0])
    const w0 = makeWindow({ cls: 'bazaar', caption: 'Doc', x: 300, y: 200, width: 1000, height: 700 })
    rt.trackWindow(w0)
    w0._tileTo(root.tiles[0])
    root.tiles[0].relativeGeometry = { x: 0, y: 0, width: 0.6, height: 1 }
    w0.emitClosed()

    const mon = makeWindow({ cls: 'mon', caption: 'Mon' })
    mon._tileTo(root.tiles[0])
    root.tiles[0].relativeGeometry = { x: 0, y: 0, width: 0.41, height: 1 }
    fakeWorkspace.stackingOrder = [mon]
    let w
    try {
        w = reopen(rt, 'bazaar')
    } finally {
        fakeWorkspace.stackingOrder = []
    }
    assert.equal(w.tile, root.tiles[0])
    assert.equal(root.tiles[0].relativeGeometry.width, 0.41, 'the tile keeps its size')
    assert.equal(mon.width, 787, 'the window already in the tile is not resized')
    assert.equal(w.width, 787)
})

test('shutdown saves each desktop\'s layout separately', () => {
    const rt = buildRuntime()
    const one = makeWindow({ cls: 'konsole', caption: 'Doc', desktop: 1, x: 10, y: 10, width: 800, height: 600 })
    const two = makeWindow({ cls: 'konsole', caption: 'Doc', desktop: 2, x: 900, y: 10, width: 700, height: 500 })
    rt.trackWindow(one)
    rt.trackWindow(two)
    rt.shutdown()
    const app = savedApp(rt, 'konsole')
    assert.equal(app.d['desk-uuid-1'].w[0].x, 10)
    assert.equal(app.d['desk-uuid-2'].w[0].x, 900)
})

test('a window moved away during a restore that goes on for other windows is not restored', () => {
    const rt = buildRuntime()
    const a = makeWindow({ cls: 'konsole', caption: 'One', x: 10, y: 10, width: 800, height: 600 })
    const b = makeWindow({ cls: 'konsole', caption: 'Two', x: 900, y: 10, width: 700, height: 500 })
    const c = makeWindow({ cls: 'konsole', caption: 'Three', x: 300, y: 500, width: 600, height: 400 })
    rt.trackWindow(a)
    rt.trackWindow(b)
    rt.trackWindow(c)
    closeAll(a, b, c)

    // Each titled like one save and sized like another: not decisive, so both wait for the deadline.
    const stays = makeWindow({ cls: 'konsole', caption: 'One', x: 0, y: 0, width: 700, height: 500 })
    const moves = makeWindow({ cls: 'konsole', caption: 'Two', x: 0, y: 0, width: 800, height: 600 })
    rt.trackWindow(stays)
    rt.trackWindow(moves)
    assert.equal(stays._geometryWrites + moves._geometryWrites, 0, 'both waiting')
    moves._moveToDesktop(2)
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    rt.tick()
    assert.ok(stays._geometryWrites > 0, 'the window that stayed got a save at the deadline')
    assert.equal(moves._geometryWrites, 0, 'the moved window was left alone')
})

test('a window closed maximized saves its floating geometry, not the maximized frame', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: 'app', caption: 'App', x: 300, y: 200, width: 1000, height: 650 })
    rt.trackWindow(w)
    w.maximizeMode = 3
    w._setFrame({ x: 0, y: 0, width: 1920, height: 1080 })
    w.emitClosed()
    const [s] = savedApp(rt, 'app').w
    assert.deepEqual([s.x, s.y, s.w, s.h], [300, 200, 1000, 650])
})

test('a window maximized all along saves nothing, so the previous layout stays', () => {
    const rt = buildRuntime()
    saveOn(rt, 'app', 1, { x: 40, y: 50, width: 900, height: 600 })
    const w = makeWindow({ cls: 'app', caption: 'Other', x: 0, y: 0, width: 1920, height: 1080 })
    w.maximizeMode = 3
    rt.trackWindow(w)
    w.emitClosed()
    assert.equal(savedApp(rt, 'app').d['desk-uuid-1'].w[0].x, 40)
})

// KWin moves the windows of a monitor that goes away to another one first, then reports it.
function unplug(window, to, rect) {
    fakeWorkspace.screens = [outputs[0]]
    window._output = to
    window._setFrame(rect)
}

test('a window KWin moved off an unplugged monitor is saved where it was on that monitor', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: 'app', caption: 'App', x: 2100, y: 150, width: 900, height: 600, outputIndex: 1 })
    rt.trackWindow(w)
    try {
        unplug(w, outputs[0], { x: 180, y: 150, width: 900, height: 600 })
        w.emitClosed()
    } finally {
        fakeWorkspace.screens = [outputs[0], outputs[1]]
    }
    const [s] = savedApp(rt, 'app').w
    assert.deepEqual([s.x, s.y, s.w, s.h, s.o.n], [2100, 150, 900, 600, 'HDMI-A-1'])
})

test('once KWin moves it back to its monitor, the window is tracked as usual again', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: 'app', caption: 'App', x: 2100, y: 150, width: 900, height: 600, outputIndex: 1 })
    rt.trackWindow(w)
    try {
        unplug(w, outputs[0], { x: 180, y: 150, width: 900, height: 600 })
    } finally {
        fakeWorkspace.screens = [outputs[0], outputs[1]]
    }
    w._output = outputs[1]
    w._setFrame({ x: 2100, y: 150, width: 900, height: 600 })
    w._setFrame({ x: 2200, y: 250, width: 800, height: 500 })
    w.emitClosed()
    const [s] = savedApp(rt, 'app').w
    assert.deepEqual([s.x, s.y, s.w, s.h], [2200, 250, 800, 500])
})

test('a window the user moves after its monitor went away is saved where the user put it', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: 'app', caption: 'App', x: 2100, y: 150, width: 900, height: 600, outputIndex: 1 })
    rt.trackWindow(w)
    try {
        unplug(w, outputs[0], { x: 180, y: 150, width: 900, height: 600 })
        w.emitMoveResizeStarted()
        w._setFrame({ x: 400, y: 300, width: 900, height: 600 })
        w.emitClosed()
    } finally {
        fakeWorkspace.screens = [outputs[0], outputs[1]]
    }
    const [s] = savedApp(rt, 'app').w
    assert.deepEqual([s.x, s.y, s.o.n], [400, 300, 'DP-1'])
})

test('a window placed on a fallback screen keeps its saved monitor when it closes there', () => {
    const rt = buildRuntime()
    saveOn(rt, 'app', 1, { x: 2100, y: 150, width: 900, height: 600, outputIndex: 1 })
    fakeWorkspace.screens = [outputs[0]]
    try {
        const w = makeWindow({ cls: 'app', caption: 'Doc', x: 0, y: 0, width: 640, height: 480 })
        rt.trackWindow(w)
        assert.equal(w._geometryWrites, 1, 'placed on the fallback screen')
        w.emitClosed()
    } finally {
        fakeWorkspace.screens = [outputs[0], outputs[1]]
    }
    const [s] = savedApp(rt, 'app').d['desk-uuid-1'].w
    assert.deepEqual([s.x, s.y, s.o.n], [2100, 150, 'HDMI-A-1'], 'not the fallback spot')
})

test('a monitor that comes back under another connector name counts as the window\'s own', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: 'app', caption: 'App', x: 2100, y: 150, width: 900, height: 600, outputIndex: 1 })
    rt.trackWindow(w)
    const renamed = makeOutput('HDMI-A-2', 'SER-2', 2000, 0, 1280, 1024)
    try {
        unplug(w, outputs[0], { x: 180, y: 150, width: 900, height: 600 })
        fakeWorkspace.screens = [outputs[0], renamed]
        w._output = renamed
        w._setFrame({ x: 2100, y: 150, width: 900, height: 600 })
        w._setFrame({ x: 2300, y: 250, width: 800, height: 500 })
        w.emitClosed()
    } finally {
        fakeWorkspace.screens = [outputs[0], outputs[1]]
    }
    const [s] = savedApp(rt, 'app').w
    assert.deepEqual([s.x, s.y, s.o.n], [2300, 250, 'HDMI-A-2'])
})

const positionRule = (extra = {}) => ({ rules: 'r1', 'r1/Description': 'Konsole at 100,100', 'r1/wmclass': 'konsole',
    'r1/wmclassmatch': '1', 'r1/position': '100,100', 'r1/positionrule': '3', ...extra })

test('a window a KWin rule places is left to KWin, and still saved', () => {
    const rt = buildRuntime('{}', {}, positionRule())
    saveOn(rt, 'konsole', 1, { x: 900, y: 400, width: 700, height: 500 })
    const w = makeWindow({ cls: 'konsole', caption: 'Doc', x: 100, y: 100, width: 640, height: 480 })
    rt.trackWindow(w)
    assert.equal(w._geometryWrites, 0, 'the rule\'s placement stays')
    assert.ok(rt.getLogs().some((l) => l.includes('a KWin window rule places this window (Konsole at 100,100), leaving it to KWin')))
    assert.ok(rt.rulesFiles.length > 0 && rt.rulesFiles.every((f) => f.destroyed), 'the rules file was read, then let go')
    w._setFrame({ x: 120, y: 130, width: 640, height: 480 })
    w.emitClosed()
    assert.equal(savedApp(rt, 'konsole').d['desk-uuid-1'].w[0].x, 120)
})

test('a rule for one window of an app leaves its other windows restoring', () => {
    const rt = buildRuntime('{}', {}, positionRule({ 'r1/title': 'Pinned', 'r1/titlematch': '2' }))
    const a = makeWindow({ cls: 'konsole', caption: 'Pinned', x: 100, y: 100, width: 640, height: 480 })
    const b = makeWindow({ cls: 'konsole', caption: 'Work', x: 900, y: 300, width: 800, height: 600 })
    rt.trackWindow(a)
    rt.trackWindow(b)
    closeAll(a, b)

    const pinned = makeWindow({ cls: 'konsole', caption: 'Pinned', x: 100, y: 100, width: 640, height: 480 })
    rt.trackWindow(pinned)
    const work = makeWindow({ cls: 'konsole', caption: 'Work', x: 0, y: 0, width: 800, height: 600 })
    rt.trackWindow(work)
    assert.equal(pinned._geometryWrites, 0)
    assert.equal(work.x, 900, 'restored, although the ruled window opened first')
})

test('a rule for another app, or one that does not place windows, changes nothing', () => {
    for (const rules of [positionRule({ 'r1/wmclass': 'dolphin' }), positionRule({ 'r1/positionrule': '1' })]) {
        const rt = buildRuntime('{}', {}, rules)
        saveOn(rt, 'konsole', 1, { x: 900, y: 400, width: 700, height: 500 })
        const w = makeWindow({ cls: 'konsole', caption: 'Doc', x: 0, y: 0, width: 640, height: 480 })
        rt.trackWindow(w)
        assert.equal(w.x, 900)
    }
})

test('without a rules file, nothing is read or created', () => {
    const rt = buildRuntime()
    saveOn(rt, 'konsole', 1, { x: 900, y: 400, width: 700, height: 500 })
    const w = makeWindow({ cls: 'konsole', caption: 'Doc', x: 0, y: 0, width: 640, height: 480 })
    rt.trackWindow(w)
    assert.equal(w.x, 900)
    assert.equal(rt.rulesFiles.length, 0)
})

test('an app whose first window a rule places counts as running: later windows are not restored', () => {
    const rt = buildRuntime('{}', {}, positionRule({ 'r1/title': 'Pinned', 'r1/titlematch': '2' }))
    saveOn(rt, 'konsole', 1, { x: 900, y: 400, width: 700, height: 500 })
    const pinned = makeWindow({ cls: 'konsole', caption: 'Pinned', x: 100, y: 100, width: 640, height: 480 })
    rt.trackWindow(pinned)
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    rt.tick()
    const later = makeWindow({ cls: 'konsole', caption: 'Doc', x: 0, y: 0, width: 640, height: 480 })
    rt.trackWindow(later)
    assert.equal(later._geometryWrites, 0)
})

// ---- monitors: independent while the app runs, all back on a fresh start ----

const onMonitor = (rt, cls, monitor, geometry, caption = 'Doc') => {
    const w = makeWindow({ cls, caption, outputIndex: monitor, ...geometry })
    rt.trackWindow(w)
    return w
}

test('closing an app\'s last window on one monitor saves that monitor while it stays open on the other', () => {
    const rt = buildRuntime()
    const left = onMonitor(rt, 'konsole', 0, { x: 100, y: 100, width: 800, height: 600 }, 'Left')
    const right = onMonitor(rt, 'konsole', 1, { x: 2100, y: 150, width: 900, height: 600 }, 'Right')
    right.emitClosed()
    const saved = savedApp(rt, 'konsole').d['desk-uuid-1'].w
    assert.deepEqual(saved.map((s) => [s.c, s.o.n]), [['Right', 'HDMI-A-1']])
    assert.ok(rt.getLogs().some((l) => l.includes('konsole (desktop 1) closed on HDMI-A-1, saved 1 window(s)')))
    left.emitClosed()
    const both = savedApp(rt, 'konsole').d['desk-uuid-1'].w
    assert.deepEqual(both.map((s) => s.c).sort(), ['Left', 'Right'], 'each monitor keeps its part of the layout')
})

test('an app running on one monitor restores a new window on another monitor from that monitor\'s layout', () => {
    const rt = buildRuntime()
    onMonitor(rt, 'konsole', 0, { x: 100, y: 100, width: 800, height: 600 }, 'Left')
    onMonitor(rt, 'konsole', 1, { x: 2100, y: 150, width: 900, height: 600 }).emitClosed()

    const w = onMonitor(rt, 'konsole', 1, { x: 2000, y: 0, width: 640, height: 480 })
    assert.deepEqual([w.x, w.y, w.width, w.height], [2100, 150, 900, 600])
    assert.equal(w._output, outputs[1], 'stays on the monitor KWin opened it on')
})

test('a new window on a monitor where the app already has a window is left alone', () => {
    const rt = buildRuntime()
    const a = onMonitor(rt, 'konsole', 0, { x: 100, y: 100, width: 800, height: 600 }, 'One')
    const b = onMonitor(rt, 'konsole', 0, { x: 900, y: 300, width: 700, height: 500 }, 'Two')
    b.emitClosed()
    a.emitClosed()
    onMonitor(rt, 'konsole', 0, { x: 100, y: 100, width: 800, height: 600 }, 'One')
    const extra = onMonitor(rt, 'konsole', 0, { x: 0, y: 0, width: 700, height: 500 }, 'Two')
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    rt.tick()
    const later = onMonitor(rt, 'konsole', 0, { x: 5, y: 5, width: 700, height: 500 }, 'Two')
    assert.equal(later._geometryWrites, 0)
    assert.ok(extra, 'precondition')
})

test('a running app\'s new window takes only its own monitor\'s layout, never another monitor\'s', () => {
    const rt = buildRuntime()
    onMonitor(rt, 'konsole', 1, { x: 2100, y: 150, width: 900, height: 600 }, 'Right').emitClosed()
    onMonitor(rt, 'konsole', 1, { x: 2100, y: 150, width: 900, height: 600 }, 'Right')
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    rt.tick()
    const w = onMonitor(rt, 'konsole', 0, { x: 10, y: 10, width: 900, height: 600 }, 'Right')
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    rt.tick()
    assert.equal(w._geometryWrites, 0, 'monitor 1 has no layout of its own: nothing to restore')
})

test('a fresh start brings back the windows of both monitors, saved at different times', () => {
    const rt = buildRuntime()
    const left = onMonitor(rt, 'konsole', 0, { x: 100, y: 100, width: 800, height: 600 }, 'Left')
    const right = onMonitor(rt, 'konsole', 1, { x: 2100, y: 150, width: 900, height: 600 }, 'Right')
    right.emitClosed()
    advanceClock(rt, 60000)
    left.emitClosed()

    // Apps reopen at their own last size: caption and size match, so each restores at once.
    const a = onMonitor(rt, 'konsole', 0, { x: 0, y: 0, width: 800, height: 600 }, 'Left')
    const b = onMonitor(rt, 'konsole', 0, { x: 0, y: 0, width: 900, height: 600 }, 'Right')
    assert.deepEqual([a.x, a.y], [100, 100])
    assert.deepEqual([b.x, b.y], [2100, 150], 'back on monitor 2')
})

test('a window moved to another monitor is saved in that monitor\'s layout', () => {
    const rt = buildRuntime()
    const stays = onMonitor(rt, 'konsole', 0, { x: 100, y: 100, width: 800, height: 600 }, 'Stays')
    onMonitor(rt, 'konsole', 0, { x: 900, y: 300, width: 700, height: 500 }, 'Older').emitClosed()
    stays.emitClosed()
    const w = onMonitor(rt, 'konsole', 0, { x: 100, y: 100, width: 800, height: 600 }, 'Stays')
    const mover = onMonitor(rt, 'konsole', 0, { x: 300, y: 300, width: 700, height: 500 }, 'Mover')
    // Restored as Older: its size, and the only save left.
    assert.deepEqual([mover.x, mover.y], [900, 300], 'precondition')
    mover._output = outputs[1]
    mover._setFrame({ x: 2200, y: 200, width: 700, height: 500 })
    mover.emitClosed()
    const saved = savedApp(rt, 'konsole').d['desk-uuid-1'].w
    // Older's save stays while the app still has a window on DP-1 (crash-safe)...
    assert.deepEqual(saved.map((s) => [s.c, s.o.n]).sort(), [['Older', 'DP-1'], ['Stays', 'DP-1'], ['Mover', 'HDMI-A-1']].sort())
    // ...and goes when that window's close rewrites DP-1's part.
    w.emitClosed()
    const after = savedApp(rt, 'konsole').d['desk-uuid-1'].w
    assert.deepEqual(after.map((s) => [s.c, s.o.n]).sort(), [['Stays', 'DP-1'], ['Mover', 'HDMI-A-1']].sort())
})

test('a window moved to another monitor reopens there, not on the monitor it left', () => {
    const rt = buildRuntime()
    onMonitor(rt, 'chat', 1, { x: 2100, y: 150, width: 900, height: 600 }, 'Chat').emitClosed()
    const w = onMonitor(rt, 'chat', 1, { x: 2050, y: 50, width: 900, height: 600 }, 'Chat')
    assert.deepEqual([w.x, w.y], [2100, 150], 'precondition: restored on HDMI-A-1')
    // Moved to DP-1 at the same size, and closed there.
    w._output = outputs[0]
    w._setFrame({ x: 500, y: 200, width: 900, height: 600 })
    w.emitClosed()

    const saved = savedApp(rt, 'chat').d['desk-uuid-1'].w
    assert.deepEqual(saved.map((s) => s.o.n), ['DP-1'], 'the monitor it left keeps no save')
    // KWin opens it on HDMI-A-1 again, at its own last size.
    const again = onMonitor(rt, 'chat', 1, { x: 2050, y: 50, width: 900, height: 600 }, 'Chat')
    assert.deepEqual([again.x, again.y], [500, 200], 'back where it was closed')
})

test('a monitor the app opened no window on this time keeps its part of the layout', () => {
    const rt = buildRuntime()
    const left = onMonitor(rt, 'konsole', 0, { x: 100, y: 100, width: 800, height: 600 }, 'Left')
    const right = onMonitor(rt, 'konsole', 1, { x: 2100, y: 150, width: 900, height: 600 }, 'Right')
    closeAll(left, right)
    // Only the left window comes back this time; it is closed again on its own monitor.
    const again = onMonitor(rt, 'konsole', 0, { x: 0, y: 0, width: 800, height: 600 }, 'Left')
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    rt.tick()
    assert.deepEqual([again.x, again.y], [100, 100], 'precondition: restored')
    again.emitClosed()
    const saved = savedApp(rt, 'konsole').d['desk-uuid-1'].w
    assert.deepEqual(saved.map((s) => [s.c, s.o.n]).sort(), [['Left', 'DP-1'], ['Right', 'HDMI-A-1']])
})

// A browser window titled `alone` closed alone on DP-1, then the browser quit from HDMI-A-1 with
// the windows titled `last`. It reopens only those: DP-1's save is never filled.
function quitBrowser(rt, last = ['Release notes'], alone = 'Weather report — Mozilla Firefox') {
    const first = onMonitor(rt, 'firefox', 0, { x: 100, y: 100, width: 960, height: 1000 }, alone)
    const quit = last.map((title, i) => onMonitor(rt, 'firefox', 1, { x: 2000 + 640 * i, y: 0, width: 640, height: 1000 }, title + ' — Mozilla Firefox'))
    first.emitClosed()
    closeAll(...quit)
    advanceClock(rt, 4000)
}
const openBrowser = (rt, width, height, caption = 'Mozilla Firefox') => onMonitor(rt, 'firefox', 0, { x: 500, y: 200, width, height }, caption)
const retitle = (w, caption) => {
    w.caption = caption
    w.emitCaptionChanged()
}

test('a window titled like one save, the only one it could take, is restored at once, not at the deadline', () => {
    const rt = buildRuntime()
    quitBrowser(rt)
    const w = openBrowser(rt, 1200, 800)
    assert.equal(w._geometryWrites, 0, 'precondition: no save to take by its opening title')
    retitle(w, 'Release notes — Mozilla Firefox')
    assert.deepEqual([w.x, w.y, w.width], [2000, 0, 640])
    assert.ok(groupOf(rt, 'firefox').session, 'the session still waits for the other save')
})

test('the title a window opens with doesn\'t decide its save: a save may have it too', () => {
    const rt = buildRuntime()
    quitBrowser(rt, ['Release notes'], 'Mozilla Firefox')
    const w = openBrowser(rt, 1200, 800)
    assert.equal(w._geometryWrites, 0, 'it waits for its own title')
    retitle(w, 'Release notes — Mozilla Firefox')
    assert.deepEqual([w.x, w.y, w.width], [2000, 0, 640])
})

test('a window titled like one save waits while another waiting window could take that save', () => {
    const rt = buildRuntime()
    quitBrowser(rt, ['Release notes', 'Bug tracker'])
    const other = openBrowser(rt, 640, 1000)
    const w = openBrowser(rt, 1200, 800)
    retitle(w, 'Release notes — Mozilla Firefox')
    assert.equal(w._geometryWrites, 0, 'the other window has the save\'s size')
    retitle(other, 'Bug tracker — Mozilla Firefox')
    assert.deepEqual([other.x, w.x], [2640, 2000], 'the other window placed, no other window could take it')
})

test('one window of an app saved alike on two monitors reopens where it was closed last, every time', () => {
    const rt = buildRuntime()
    const left = onMonitor(rt, 'dolphin', 0, { x: 100, y: 100, width: 960, height: 635 }, 'Home')
    const right = onMonitor(rt, 'dolphin', 1, { x: 2100, y: 150, width: 960, height: 635 }, 'Home')
    left.emitClosed()
    advanceClock(rt, 5000)
    right.emitClosed()
    for (let i = 0; i < 3; i++) {
        advanceClock(rt, 5000)
        const w = onMonitor(rt, 'dolphin', 0, { x: 400, y: 300, width: 960, height: 635 }, 'Home')
        assert.deepEqual([w.x, w.y], [2100, 150], `opening ${i + 1}: back on HDMI-A-1, where it was closed`)
        w._output = outputs[1] // KWin follows the move
        advanceClock(rt, 2000)
        w.emitClosed()
    }
    const saved = savedApp(rt, 'dolphin').d['desk-uuid-1'].w
    assert.deepEqual(saved.map((s) => [s.o.n, s.x, s.y]).sort(), [['DP-1', 100, 100], ['HDMI-A-1', 2100, 150]],
        'a second window still has DP-1\'s own save to go to')
    assert.equal(saved[saved.length - 1].o.n, 'HDMI-A-1', 'the save closed last is last in the layout')
})

// The order bestMatch's tie-break relies on: a layout lists its saves in close order, the save
// closed last at the end (finalizeMonitor appends the closing monitor's part after the others').
test('a layout keeps its saves in close order, across monitors and closes', () => {
    const rt = buildRuntime()
    const a = onMonitor(rt, 'files', 0, { x: 100, y: 100, width: 960, height: 635 }, 'A')
    const b = onMonitor(rt, 'files', 1, { x: 2100, y: 150, width: 960, height: 635 }, 'B')
    const c = onMonitor(rt, 'files', 0, { x: 300, y: 200, width: 960, height: 635 }, 'C')
    closeAll(a, c) // DP-1's part: A then C, one burst
    advanceClock(rt, 5000)
    b.emitClosed() // then HDMI-A-1's
    const order = () => savedApp(rt, 'files').d['desk-uuid-1'].w.map((s) => s.c)
    assert.deepEqual(order(), ['A', 'C', 'B'])
    const again = onMonitor(rt, 'files', 0, { x: 0, y: 0, width: 500, height: 400 }, 'D')
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    rt.tick()
    again._output = outputs[0]
    again._setFrame({ x: 50, y: 60, width: 500, height: 400 })
    again.emitClosed() // DP-1's part rewritten: it moves to the end, after HDMI-A-1's
    assert.deepEqual(order(), ['B', 'D'])
    const reloaded = buildRuntime(rt.blobRef())
    reloaded.persist()
    assert.deepEqual(JSON.parse(reloaded.blobRef()).apps.files.d['desk-uuid-1'].w.map((s) => s.c), ['B', 'D'], 'kept through saving and loading')
})

test('one of two windows moved to another monitor takes only its own save along', () => {
    const rt = buildRuntime()
    const one = onMonitor(rt, 'konsole', 1, { x: 2100, y: 150, width: 900, height: 600 }, 'Doc')
    const two = onMonitor(rt, 'konsole', 1, { x: 2300, y: 400, width: 700, height: 500 }, 'Doc')
    closeAll(one, two)
    const a = onMonitor(rt, 'konsole', 1, { x: 2000, y: 0, width: 900, height: 600 }, 'Doc')
    const b = onMonitor(rt, 'konsole', 1, { x: 2000, y: 0, width: 700, height: 500 }, 'Doc')
    assert.deepEqual([a.x, b.x], [2100, 2300], 'precondition: both restored')
    a._moveToOutput(outputs[0], { x: 500, y: 200, width: 900, height: 600 })
    a.emitClosed()
    const saved = savedApp(rt, 'konsole').d['desk-uuid-1'].w
    assert.deepEqual(saved.map((s) => [s.w, s.o.n]).sort(), [[700, 'HDMI-A-1'], [900, 'DP-1'], [900, 'HDMI-A-1']],
        'HDMI-A-1 keeps its part while the app still has a window there')
    b.emitClosed()
    const after = savedApp(rt, 'konsole').d['desk-uuid-1'].w
    assert.deepEqual(after.map((s) => [s.w, s.o.n]).sort(), [[700, 'HDMI-A-1'], [900, 'DP-1']])
})

test('a window placed on another screen because its monitor is missing keeps that monitor\'s save (undocked laptop)', () => {
    const rt = buildRuntime()
    onMonitor(rt, 'doc', 1, { x: 2100, y: 150, width: 900, height: 600 }).emitClosed()
    fakeWorkspace.screens = [outputs[0]] // undocked
    try {
        const w = onMonitor(rt, 'doc', 0, { x: 50, y: 50, width: 900, height: 600 })
        assert.ok(rt.trackedRef()[w.internalId].provisional, 'precondition: placed provisionally, HDMI-A-1 missing')
        w._emit('interactiveMoveResizeStarted') // the user works with it on the laptop screen
        w._setFrame({ x: 200, y: 100, width: 880, height: 600 })
        w.emitClosed()
    } finally {
        fakeWorkspace.screens = [outputs[0], outputs[1]]
    }
    const saved = savedApp(rt, 'doc').d['desk-uuid-1'].w
    assert.deepEqual(saved.map((s) => s.o.n).sort(), ['DP-1', 'HDMI-A-1'], 'the external monitor\'s save is kept for docking again')
})

test('a window restored from a save it was never put at does not drop that save', () => {
    const rt = buildRuntime()
    onMonitor(rt, 'doc', 1, { x: 2100, y: 150, width: 900, height: 600 }).emitClosed()
    // Opens screen-sized on DP-1: matched to the save, but the script never moves such a window.
    const w = onMonitor(rt, 'doc', 0, { x: 0, y: 0, width: 1920, height: 1080 })
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    rt.tick()
    assert.deepEqual([w.x, w.width], [0, 1920], 'precondition: left as is')
    w.emitClosed()
    const saved = savedApp(rt, 'doc').d['desk-uuid-1'].w
    assert.deepEqual(saved.map((s) => s.o.n).sort(), ['DP-1', 'HDMI-A-1'])
})

test('a window closed long before its monitor\'s last close keeps its old save (its own is not kept either)', () => {
    const rt = buildRuntime()
    const a = onMonitor(rt, 'doc', 1, { x: 2100, y: 150, width: 900, height: 600 }, 'A')
    const b = onMonitor(rt, 'doc', 0, { x: 100, y: 100, width: 800, height: 500 }, 'B')
    closeAll(a, b)
    const a2 = onMonitor(rt, 'doc', 1, { x: 2000, y: 0, width: 900, height: 600 }, 'A')
    const b2 = onMonitor(rt, 'doc', 0, { x: 0, y: 0, width: 800, height: 500 }, 'B')
    assert.deepEqual([a2.x, b2.x], [2100, 100], 'precondition: both restored')
    a2._moveToOutput(outputs[0], { x: 900, y: 300, width: 900, height: 600 })
    a2.emitClosed() // DP-1 still has B: nothing is saved yet
    advanceClock(rt, 30000)
    b2.emitClosed() // only B's close is DP-1's last burst
    const saved = savedApp(rt, 'doc').d['desk-uuid-1'].w
    assert.deepEqual(saved.map((s) => [s.c, s.o.n]).sort(), [['A', 'HDMI-A-1'], ['B', 'DP-1']], 'A is not lost')
})

test('a window whose monitor is unplugged is saved in that monitor\'s layout', () => {
    const rt = buildRuntime()
    const left = onMonitor(rt, 'konsole', 0, { x: 100, y: 100, width: 800, height: 600 }, 'Left')
    const right = onMonitor(rt, 'konsole', 1, { x: 2100, y: 150, width: 900, height: 600 }, 'Right')
    try {
        unplug(right, outputs[0], { x: 180, y: 150, width: 900, height: 600 })
        right.emitClosed()
    } finally {
        fakeWorkspace.screens = [outputs[0], outputs[1]]
    }
    const saved = savedApp(rt, 'konsole').d['desk-uuid-1'].w
    assert.deepEqual(saved.map((s) => [s.c, s.x, s.o.n]), [['Right', 2100, 'HDMI-A-1']], 'not saved as a monitor-1 window')
    assert.ok(left, 'precondition')
})

test('an app whose first window had nothing to restore counts as running: a later window next to it is left alone', () => {
    const rt = buildRuntime()
    onMonitor(rt, 'konsole', 0, { x: 100, y: 100, width: 800, height: 600 }, 'First')
    onMonitor(rt, 'konsole', 1, { x: 2100, y: 150, width: 900, height: 600 }, 'Right').emitClosed()
    const next = onMonitor(rt, 'konsole', 0, { x: 300, y: 300, width: 900, height: 600 }, 'Right')
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    rt.tick()
    assert.equal(next._geometryWrites, 0, 'not sent to monitor 2: the app already has a window on monitor 1')
})

test('a window KWin parked on another monitor does not occupy it', () => {
    const rt = buildRuntime()
    onMonitor(rt, 'konsole', 0, { x: 100, y: 100, width: 800, height: 600 }, 'Left').emitClosed()
    const right = onMonitor(rt, 'konsole', 1, { x: 2100, y: 150, width: 900, height: 600 }, 'Right')
    try {
        unplug(right, outputs[0], { x: 180, y: 150, width: 900, height: 600 })
        const left = onMonitor(rt, 'konsole', 0, { x: 0, y: 0, width: 800, height: 600 }, 'Left')
        assert.deepEqual([left.x, left.y], [100, 100], 'monitor 1 is free: the parked window belongs to monitor 2')
    } finally {
        fakeWorkspace.screens = [outputs[0], outputs[1]]
    }
})

test('a monitor back under another connector name keeps its layout for a running app', () => {
    const rt = buildRuntime()
    onMonitor(rt, 'konsole', 0, { x: 100, y: 100, width: 800, height: 600 }, 'Left')
    onMonitor(rt, 'konsole', 1, { x: 2100, y: 150, width: 900, height: 600 }, 'Right').emitClosed()
    const renamed = makeOutput('HDMI-A-2', 'SER-2', 2000, 0, 1280, 1024)
    fakeWorkspace.screens = [outputs[0], renamed]
    try {
        const w = makeWindow({ cls: 'konsole', caption: 'Right', x: 2000, y: 0, width: 900, height: 600 })
        w._output = renamed
        rt.trackWindow(w)
        assert.deepEqual([w.x, w.y], [2100, 150])
    } finally {
        fakeWorkspace.screens = [outputs[0], outputs[1]]
    }
})

// ---- review findings (pre-1.4.0) ----

test('a quick-tiled window KWin sent to another monitor keeps its pre-tile size on that monitor', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: 'mon', caption: 'Mon', x: 300, y: 200, width: 1000, height: 700 })
    rt.trackWindow(w)
    w._tileTo(quickRootOf(outputs[0]).tiles[0])
    // "Window to next screen": KWin re-manages it into the other monitor's quick tile.
    w._output = outputs[1]
    w._tileTo(quickRootOf(outputs[1]).tiles[0])
    w.emitClosed()
    const [s] = savedApp(rt, 'mon').w
    assert.equal(s.o.n, 'HDMI-A-1')
    assert.deepEqual([s.f.w, s.f.h, s.f.o.n, s.f.o.x, s.f.o.y], [1000, 700, 'HDMI-A-1', 300, 200], 'pre-tile size, now on the tile\'s monitor')

    const again = makeWindow({ cls: 'mon', caption: 'Mon', x: 0, y: 0, width: 640, height: 480 })
    again.active = true
    fakeWorkspace.activeWindow = again
    again._output = outputs[1]
    rt.trackWindow(again)
    assert.equal(again.tile, quickRootOf(outputs[1]).tiles[0], 'tiled on monitor 2 instead of waiting on monitor 1')
})

test('a maximized window KWin sent to another monitor is saved at its normal size on that monitor', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: 'app', caption: 'App', x: 300, y: 200, width: 1000, height: 650 })
    rt.trackWindow(w)
    w.maximizeMode = 3
    w._setFrame({ x: 0, y: 0, width: 1920, height: 1080 })
    w._output = outputs[1]
    w._setFrame({ x: 2000, y: 0, width: 1280, height: 1024 })
    w.emitClosed()
    const [s] = savedApp(rt, 'app').w
    assert.deepEqual([s.w, s.h, s.o.n, s.o.x, s.o.y], [1000, 650, 'HDMI-A-1', 300, 200])
})

test('a restore for one monitor does not take a window that opens on another monitor', () => {
    const rt = buildRuntime()
    onMonitor(rt, 'konsole', 0, { x: 100, y: 100, width: 800, height: 600 }, 'Left')
    const a = onMonitor(rt, 'konsole', 1, { x: 2100, y: 150, width: 900, height: 600 }, 'One')
    const b = onMonitor(rt, 'konsole', 1, { x: 2300, y: 400, width: 700, height: 500 }, 'Two')
    closeAll(a, b)
    // A new window on monitor 2 starts a restore for monitor 2's two saves...
    onMonitor(rt, 'konsole', 1, { x: 2000, y: 0, width: 640, height: 480 }, 'Unknown')
    // ...and one opening on monitor 1 meanwhile must not be pulled over to monitor 2.
    // It matches monitor 2's 'One' exactly, but it opened next to 'Left' on monitor 1.
    const stray = onMonitor(rt, 'konsole', 0, { x: 50, y: 50, width: 900, height: 600 }, 'One')
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    rt.tick()
    assert.equal(stray._geometryWrites, 0)
})

test('a close is saved when the last window left on its monitor is moved away', () => {
    const rt = buildRuntime()
    const a = onMonitor(rt, 'konsole', 0, { x: 100, y: 100, width: 800, height: 600 }, 'A')
    const b = onMonitor(rt, 'konsole', 0, { x: 900, y: 300, width: 700, height: 500 }, 'B')
    a.emitClosed()
    assert.equal((JSON.parse(rt.blobRef()).apps || {}).konsole, undefined, 'B still open on monitor 1: nothing saved yet')
    b._moveToOutput(outputs[1], { x: 2100, y: 300, width: 700, height: 500 })
    const saved = savedApp(rt, 'konsole').d['desk-uuid-1'].w
    assert.deepEqual(saved.map((s) => [s.c, s.o.n]), [['A', 'DP-1']], 'monitor 1 now empty: A\'s close is its layout')
})

test('a close is saved when the last window left on its monitor goes to another desktop', () => {
    const rt = buildRuntime()
    const a = onMonitor(rt, 'konsole', 0, { x: 100, y: 100, width: 800, height: 600 }, 'A')
    const b = onMonitor(rt, 'konsole', 0, { x: 900, y: 300, width: 700, height: 500 }, 'B')
    a.emitClosed()
    b._moveToDesktop(2)
    assert.deepEqual(savedApp(rt, 'konsole').d['desk-uuid-1'].w.map((s) => s.c), ['A'])
})

test('a window closed while waiting for its quick tile keeps the tile in its save', () => {
    const rt = buildRuntime()
    saveTiled(rt, 'doc', makeQuickRoot(outputs[0]).tiles[1])
    const w = reopen(rt, 'doc')
    assert.equal(w.tile, null, 'precondition: waiting for focus')
    w.emitClosed()
    const [s] = savedApp(rt, 'doc').d['desk-uuid-1'].w
    assert.equal(s.t.k, 'q')
    assert.equal(s.t.i, 1)
    assert.equal(s.f.w, 1000)
})

test('a tiled window that is then maximized is saved untiled, at its normal size', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: 'app', caption: 'App', x: 300, y: 200, width: 1000, height: 650 })
    rt.trackWindow(w)
    w._tileTo(quickRootOf(outputs[0]).tiles[0])
    // KWin untiles a window it maximizes.
    w.tile = null
    w._emit('tileChanged')
    w.maximizeMode = 3
    w._setFrame({ x: 0, y: 0, width: 1920, height: 1080 })
    w.emitClosed()
    const [s] = savedApp(rt, 'app').w
    assert.equal(s.t, undefined, 'no stale tile')
    assert.deepEqual([s.x, s.y, s.w, s.h], [300, 200, 1000, 650])
})

test('a rules file with several rules, as System Settings writes it, is read', () => {
    const rt = buildRuntime('{}', {}, {
        rules: 'e3b0c442-98fc,1c14-9afb-4c8996fb', count: '2',
        'e3b0c442-98fc/wmclass': 'dolphin', 'e3b0c442-98fc/wmclassmatch': '1', 'e3b0c442-98fc/positionrule': '3',
        '1c14-9afb-4c8996fb/wmclass': 'konsole', '1c14-9afb-4c8996fb/wmclassmatch': '1', '1c14-9afb-4c8996fb/positionrule': '3'
    })
    saveOn(rt, 'konsole', 1, { x: 900, y: 400, width: 700, height: 500 })
    const w = makeWindow({ cls: 'konsole', caption: 'Doc', x: 100, y: 100, width: 640, height: 480 })
    rt.trackWindow(w)
    assert.equal(w._geometryWrites, 0, 'the second rule applies')
})

test('a rule with a regular expression the script cannot read is logged once', () => {
    // Rules are read for an app with something to restore.
    const rt = buildRuntime(savedLayouts({ dolphin: [{ c: 'Doc', x: 40, y: 40, w: 800, h: 600, o: null }] }), {},
        { rules: 'r1', 'r1/wmclass': '(?>konsole)+', 'r1/wmclassmatch': '3', 'r1/positionrule': '3' })
    for (let i = 0; i < 3; i++) rt.trackWindow(makeWindow({ cls: 'dolphin', caption: 'Doc ' + i }))
    assert.equal(rt.getLogs().filter((l) => l.includes('cannot read the regular expression')).length, 1)
})

// ---- reliability ----

test('an error in a window signal handler is logged under the script\'s name and contained', () => {
    const rt = buildRuntime()
    const a = makeWindow({ cls: 'konsole', caption: 'Doc', x: 900, y: 400, width: 700, height: 500 })
    const b = makeWindow({ cls: 'konsole', caption: 'Doc', x: 100, y: 100, width: 700, height: 500 })
    rt.trackWindow(a)
    rt.trackWindow(b)
    closeAll(a, b)
    const w = makeWindow({ cls: 'konsole', caption: 'Doc', x: 0, y: 0, width: 640, height: 480 })
    rt.trackWindow(w)
    assert.equal(w._connected('captionChanged'), 1, 'precondition: waiting, watching its caption')
    Object.defineProperty(w, 'caption', { get() { throw new Error('caption gone') } })
    assert.doesNotThrow(() => w.emitCaptionChanged())
    assert.ok(rt.getLogs().some((l) => l.startsWith('WindowGeometryRestore: ') && l.includes('captionChanged') && l.includes('caption gone')))
})

test('a signal a future KWin no longer has is logged once', () => {
    const rt = buildRuntime()
    for (let i = 0; i < 2; i++) {
        const w = makeWindow({ cls: 'app', caption: 'App ' + i })
        Object.defineProperty(w, 'tileChanged', { get() { return undefined } })
        rt.trackWindow(w)
    }
    assert.equal(rt.getLogs().filter((l) => l.includes("cannot connect to KWin's tileChanged")).length, 1)
})

test('saved data that turned unreadable on disk is kept aside when saving, not overwritten', () => {
    const rt = buildRuntime()
    rt.stored.windowgeometryrestore_windows = '{broken'
    saveOn(rt, 'app', 1, { x: 10, y: 10, width: 700, height: 500 })
    assert.equal(rt.stored.windowgeometryrestore_windows_corrupt, '{broken')
    assert.ok(savedApp(rt, 'app'))
})

test('saved data from a newer version of the script is kept aside before being rewritten', () => {
    const newer = JSON.stringify({ version: 99, apps: {} })
    const rt = buildRuntime(newer)
    assert.equal(rt.stored.windowgeometryrestore_windows_v99, newer)
    assert.ok(rt.getLogs().some((l) => l.includes('written by a newer version')))
})

test('saving does not decode the saved data again when only the script wrote it', () => {
    const rt = buildRuntime()
    saveOn(rt, 'app', 1, { x: 10, y: 10, width: 700, height: 500 })
    const decode = Engine.decodeState
    let calls = 0
    Engine.decodeState = (...args) => { calls++; return decode(...args) }
    try {
        saveOn(rt, 'app', 1, { x: 20, y: 20, width: 700, height: 500 })
        assert.equal(calls, 0, 'nothing else wrote it')
        rt.stored.windowgeometryrestore_windows = rt.stored.windowgeometryrestore_windows.replace('"apps":{', '"apps":{"other":{"t":' + rt.nowRef() + ',"w":[{"c":"o","x":1,"y":1,"w":500,"h":400}]},')
        saveOn(rt, 'app', 1, { x: 30, y: 30, width: 700, height: 500 })
        assert.equal(calls, 1, 'another KWin instance wrote it: merged')
        assert.ok(JSON.parse(rt.blobRef()).apps.other)
    } finally {
        Engine.decodeState = decode
    }
})

// ---- coverage review (pre-1.4.0) ----


test('only the windows that closed together are saved: an earlier close on the same monitor is not', () => {
    const rt = buildRuntime()
    const a = onMonitor(rt, 'konsole', 0, { x: 10, y: 10, width: 500, height: 400 }, 'Early')
    const b = onMonitor(rt, 'konsole', 0, { x: 600, y: 10, width: 500, height: 400 }, 'B')
    const c = onMonitor(rt, 'konsole', 0, { x: 10, y: 500, width: 500, height: 400 }, 'C')
    a.emitClosed()
    advanceClock(rt, 60000)
    closeAll(b, c)
    const saved = savedApp(rt, 'konsole').d['desk-uuid-1'].w
    assert.deepEqual(saved.map((s) => s.c), ['B', 'C'], 'the window closed a minute earlier is not part of the layout')
})

test('a ruled first window keeps the restore open for the app\'s other windows until the deadline', () => {
    const rt = buildRuntime('{}', {}, positionRule({ 'r1/title': 'Pinned', 'r1/titlematch': '2' }))
    const a = makeWindow({ cls: 'konsole', caption: 'Pinned', x: 100, y: 100, width: 640, height: 480 })
    const b = makeWindow({ cls: 'konsole', caption: 'Work', x: 900, y: 300, width: 800, height: 600 })
    rt.trackWindow(a)
    rt.trackWindow(b)
    closeAll(a, b)

    rt.trackWindow(makeWindow({ cls: 'konsole', caption: 'Pinned', x: 100, y: 100, width: 640, height: 480 }))
    advanceClock(rt, 2000) // the app's second window maps two seconds later
    rt.tick()
    const work = makeWindow({ cls: 'konsole', caption: 'Work', x: 0, y: 0, width: 800, height: 600 })
    rt.trackWindow(work)
    assert.equal(work.x, 900)
})

test('undocking two monitors at once: each parked window saves its own monitor and keeps the other\'s', () => {
    const mid = makeOutput('HDMI-A-1', 'SER-2', 1920, 0, 1920, 1080)
    const right = makeOutput('DP-3', 'SER-3', 3840, 0, 1920, 1080)
    fakeWorkspace.screens = [outputs[0], mid, right]
    fakeWorkspace.virtualScreenGeometry = { x: 0, y: 0, width: 5760, height: 1080 }
    try {
        const rt = buildRuntime()
        const l = makeWindow({ cls: 'konsole', caption: 'L', x: 100, y: 100, width: 800, height: 600 })
        const m = makeWindow({ cls: 'konsole', caption: 'M', x: 2000, y: 100, width: 800, height: 600 })
        m._output = mid
        const r = makeWindow({ cls: 'konsole', caption: 'R', x: 4000, y: 100, width: 800, height: 600 })
        r._output = right
        for (const w of [l, m, r]) rt.trackWindow(w)
        // Undock: both external monitors go; KWin parks their windows on the laptop panel.
        fakeWorkspace.screens = [outputs[0]]
        fakeWorkspace.virtualScreenGeometry = { x: 0, y: 0, width: 1920, height: 1080 }
        m._output = outputs[0]
        m._setFrame({ x: 300, y: 100, width: 800, height: 600 })
        r._output = outputs[0]
        r._setFrame({ x: 500, y: 100, width: 800, height: 600 })
        r.emitClosed()
        assert.deepEqual(savedApp(rt, 'konsole').d['desk-uuid-1'].w.map((s) => s.c), ['R'], 'DP-3 saved at once, although M is parked too')
        advanceClock(rt, 60000)
        m.emitClosed()
        l.emitClosed()
        const saved = savedApp(rt, 'konsole').d['desk-uuid-1'].w
        assert.deepEqual(saved.map((s) => [s.c, s.x, s.o.n]).sort(), [['L', 100, 'DP-1'], ['M', 2000, 'HDMI-A-1'], ['R', 4000, 'DP-3']])
    } finally {
        fakeWorkspace.screens = [outputs[0], outputs[1]]
        fakeWorkspace.virtualScreenGeometry = { x: 0, y: 0, width: 3280, height: 1080 }
    }
})

test('a custom-tiled neighbour does not stand in for the quick-tile layout', () => {
    const rt = buildRuntime()
    saveTiled(rt, 'doc', makeQuickRoot(outputs[0]).tiles[1])
    const layout = makeCustomRoot(outputs[0])
    const neighbour = makeWindow({ cls: 'other', caption: 'Other' })
    neighbour._tileTo(layout.tiles[1].tiles[0])
    fakeWorkspace.stackingOrder = [neighbour]
    let w
    try {
        w = reopen(rt, 'doc')
    } finally {
        fakeWorkspace.stackingOrder = []
    }
    assert.notEqual(w.tile, layout.tiles[1].tiles[1], 'not put into a custom tile')
    assert.equal(w.tile, null, 'waits for activation to quick-tile instead')
})

test('a window maximized vertically or horizontally saves its floating geometry', () => {
    for (const [mode, frame] of [[1, { x: 300, y: 0, width: 1000, height: 1080 }], [2, { x: 0, y: 200, width: 1920, height: 650 }]]) {
        const rt = buildRuntime()
        const w = makeWindow({ cls: 'app', caption: 'App', x: 300, y: 200, width: 1000, height: 650 })
        rt.trackWindow(w)
        w.maximizeMode = mode
        w._setFrame(frame)
        w.emitClosed()
        const [s] = savedApp(rt, 'app').w
        assert.deepEqual([s.x, s.y, s.w, s.h], [300, 200, 1000, 650], 'maximizeMode ' + mode)
    }
})

test('a monitor that comes back after the restore window does not move the window', () => {
    const rt = buildRuntime()
    saveOn(rt, 'app', 1, { x: 2040, y: 100, width: 800, height: 600, outputIndex: 1 })
    fakeWorkspace.screens = [outputs[0]]
    fakeWorkspace.virtualScreenGeometry = { x: 0, y: 0, width: 1920, height: 1080 }
    try {
        const w = makeWindow({ cls: 'app', caption: 'Doc', x: 0, y: 0, width: 800, height: 600 })
        rt.trackWindow(w)
        assert.deepEqual([w.x, w.y], [40, 100], 'precondition: provisional')
        advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
        fakeWorkspace.screens = [outputs[0], outputs[1]]
        fakeWorkspace.virtualScreenGeometry = { x: 0, y: 0, width: 3280, height: 1080 }
        rt.reapplyProvisional()
        assert.deepEqual([w.x, w.y], [40, 100], 'a monitor plugged in later does not yank the window')
    } finally {
        fakeWorkspace.screens = [outputs[0], outputs[1]]
        fakeWorkspace.virtualScreenGeometry = { x: 0, y: 0, width: 3280, height: 1080 }
    }
})

test('a window that maximizes itself while waiting for its quick tile is not tiled', () => {
    const rt = buildRuntime()
    saveTiled(rt, 'doc', makeQuickRoot(outputs[0]).tiles[0])
    const w = reopen(rt, 'doc')
    w.maximizeMode = 3
    w._setFrame({ x: 0, y: 0, width: 1920, height: 1080 })
    w._activate()
    assert.equal(w.tile, null)
    assert.equal(w._connected('activeChanged'), 0)
})

test('a window on some but not all desktops belongs to the shared "*" layout', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: 'player', caption: 'Doc', x: 1500, y: 800, width: 400, height: 250 })
    w.desktops = [fakeWorkspace.desktops[0], fakeWorkspace.desktops[1]]
    rt.trackWindow(w)
    w.emitClosed()
    assert.deepEqual(Object.keys(savedApp(rt, 'player').d), ['*'])
})

test('a window placed on a fallback screen leaves exactly one save, on its own monitor', () => {
    const rt = buildRuntime()
    saveOn(rt, 'app', 1, { x: 2100, y: 150, width: 900, height: 600, outputIndex: 1 })
    fakeWorkspace.screens = [outputs[0]]
    try {
        const w = makeWindow({ cls: 'app', caption: 'Doc', x: 0, y: 0, width: 640, height: 480 })
        rt.trackWindow(w)
        w.emitClosed()
    } finally {
        fakeWorkspace.screens = [outputs[0], outputs[1]]
    }
    const saves = savedApp(rt, 'app').d['desk-uuid-1'].w
    assert.deepEqual(saves.map((s) => [s.x, s.y, s.o.n]), [[2100, 150, 'HDMI-A-1']], 'no extra save at the fallback spot')
})

test('a desktopsChanged that keeps the desktop does not cancel a pending restore', () => {
    const rt = buildRuntime()
    const a = makeWindow({ cls: 'konsole', caption: 'One', x: 10, y: 10, width: 800, height: 600 })
    const b = makeWindow({ cls: 'konsole', caption: 'Two', x: 900, y: 10, width: 700, height: 500 })
    rt.trackWindow(a)
    rt.trackWindow(b)
    closeAll(a, b)
    const w = makeWindow({ cls: 'konsole', caption: 'One', x: 0, y: 0, width: 640, height: 480 })
    rt.trackWindow(w)
    w._emit('desktopsChanged') // e.g. an activity change or KWin re-announcing the same desktop
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    rt.tick()
    assert.deepEqual([w.x, w.y], [10, 10])
})

test('a window waiting for its quick tile and sent to another desktop is not tiled there', () => {
    const rt = buildRuntime()
    saveTiled(rt, 'doc', makeQuickRoot(outputs[0]).tiles[0])
    const w = reopen(rt, 'doc')
    w._moveToDesktop(2)
    w._activate()
    assert.equal(w.tile, null)
    assert.equal(w._connected('activeChanged'), 0)
})

test('a window on all desktops reopens in its custom tile on the current desktop', () => {
    const rt = buildRuntime()
    const layout = makeCustomRoot(outputs[0])
    fakeWorkspace._customRoots.set('DP-1/desk-uuid-1', layout)
    const w0 = makeWindow({ cls: 'doc', caption: 'Doc', desktop: 'all', x: 300, y: 200, width: 1000, height: 700 })
    rt.trackWindow(w0)
    w0._tileTo(layout.tiles[0])
    w0.emitClosed()
    const w = makeWindow({ cls: 'doc', caption: 'Doc', desktop: 'all', x: 40, y: 40, width: 640, height: 480 })
    rt.trackWindow(w)
    assert.equal(w.tile, layout.tiles[0])
})

test('many windows of one app restore into their own slots', () => {
    const rt = buildRuntime()
    const n = 24
    const ws = []
    for (let i = 0; i < n; i++) ws.push(onMonitor(rt, 'browser', i % 2, { x: (i % 2 ? 2000 : 0) + i * 10, y: i * 10, width: 600 + i, height: 400 + i }, 'Tab ' + i))
    closeAll(...ws)
    assert.equal(savedApp(rt, 'browser').d['desk-uuid-1'].w.length, n)
    const back = []
    for (let i = n - 1; i >= 0; i--) back.push(onMonitor(rt, 'browser', 0, { x: 0, y: 0, width: 600 + i, height: 400 + i }, 'Tab ' + i))
    back.reverse()
    back.forEach((w, i) => assert.deepEqual([w.x, w.y], [(i % 2 ? 2000 : 0) + i * 10, i * 10], 'Tab ' + i))
})

// KWin 6.7 Workspace::updateOutputs: after the output list changes, windows in the removed
// output's quick tiles are managed by the same quick tile on another output; windows in its
// custom tiles are unmanaged (they float back to their restore geometry).
test('a quick-tiled window whose monitor is unplugged keeps its own tile and split', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: 'mon', caption: 'Mon', x: 2100, y: 100, width: 900, height: 600, outputIndex: 1 })
    rt.trackWindow(w)
    const root2 = quickRootOf(outputs[1])
    w._tileTo(root2.tiles[0])
    root2.tiles[0].relativeGeometry = { x: 0, y: 0, width: 0.65, height: 1 }
    try {
        fakeWorkspace.screens = [outputs[0]]
        w._output = outputs[0]
        w._tileTo(quickRootOf(outputs[0]).tiles[0]) // KWin migrates it into DP-1's left tile
        w.emitClosed()
    } finally {
        fakeWorkspace.screens = [outputs[0], outputs[1]]
    }
    const [s] = savedApp(rt, 'mon').w
    assert.equal(s.o.n, 'HDMI-A-1')
    assert.deepEqual(s.t, { k: 'q', i: 0, g: { x: 0, y: 0, w: 0.65, h: 1 } }, 'monitor 2\'s split, not DP-1\'s')
    assert.equal(s.f.w, 900)
})

test('a custom-tiled window whose monitor is unplugged is saved in its tile there', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: 'doc', caption: 'Doc', x: 2100, y: 100, width: 900, height: 600, outputIndex: 1 })
    rt.trackWindow(w)
    const layout = makeCustomRoot(outputs[1])
    w._tileTo(layout.tiles[0])
    try {
        fakeWorkspace.screens = [outputs[0]]
        // Unmanaged: untiled, back at its restore geometry, then moved onto DP-1.
        w._leaveTile()
        w.tile = null
        w._emit('tileChanged')
        w._output = outputs[0]
        w._setFrame({ x: 180, y: 100, width: 900, height: 600 })
        w.emitClosed()
    } finally {
        fakeWorkspace.screens = [outputs[0], outputs[1]]
    }
    const [s] = savedApp(rt, 'doc').w
    assert.deepEqual([s.o.n, s.t && s.t.k, s.t && s.t.p], ['HDMI-A-1', 'c', [0]])
    assert.equal(s.f.w, 900)
})


test('a running app\'s new window next to its rule-placed window on another monitor is left alone', () => {
    const rt = buildRuntime('{}', {}, positionRule({ 'r1/title': 'Pinned', 'r1/titlematch': '2', 'r1/position': '2100,100' }))
    onMonitor(rt, 'konsole', 0, { x: 100, y: 100, width: 800, height: 600 }, 'Main') // running on monitor 1
    onMonitor(rt, 'konsole', 1, { x: 2400, y: 300, width: 700, height: 500 }, 'Work').emitClosed() // monitor 2's part
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    rt.tick()
    onMonitor(rt, 'konsole', 1, { x: 2100, y: 100, width: 640, height: 480 }, 'Pinned') // the rule puts it on monitor 2
    const next = onMonitor(rt, 'konsole', 1, { x: 2000, y: 0, width: 700, height: 500 }, 'Work')
    assert.equal(next._geometryWrites, 0, 'the app already has a window on monitor 2: the ruled one')
})

// ---- maximized windows ----

// A window at 300,200 1000x650, maximized, then closed.
function saveMaximized(rt, cls) {
    const w = makeWindow({ cls, caption: 'Doc', x: 300, y: 200, width: 1000, height: 650 })
    rt.trackWindow(w)
    w.setMaximize(true, true)
    w.emitClosed()
}

test('a window closed maximized reopens maximized, and unmaximizing gives back its normal size', () => {
    const rt = buildRuntime()
    saveMaximized(rt, 'app')
    const [s] = savedApp(rt, 'app').w
    assert.deepEqual([s.x, s.y, s.w, s.h, s.max], [300, 200, 1000, 650, 3])

    const w = makeWindow({ cls: 'app', caption: 'Doc', x: 40, y: 40, width: 640, height: 480 })
    rt.trackWindow(w)
    assert.equal(w.maximizeMode, 3, 'maximized again')
    assert.deepEqual(w._maxRestore, { x: 300, y: 200, width: 1000, height: 650 }, 'KWin holds its normal geometry')
    w.setMaximize(false, false)
    assert.deepEqual([w.x, w.y, w.width, w.height], [300, 200, 1000, 650])
    assert.ok(rt.getLogs().some((l) => l.includes('maximized again')))
})

test('an app that opens maximized by itself gets its normal size to return to', () => {
    const rt = buildRuntime()
    saveMaximized(rt, 'app')
    const w = makeWindow({ cls: 'app', caption: 'Doc', x: 0, y: 0, width: 1920, height: 1080 })
    w.maximizeMode = 3 // mapped maximized: KWin has no restore geometry for it
    rt.trackWindow(w)
    assert.equal(w.maximizeMode, 3)
    assert.deepEqual(w._maxRestore, { x: 300, y: 200, width: 1000, height: 650 })
    w._dragOutOfMaximize(500, 300)
    assert.deepEqual([w.width, w.height], [1000, 650], 'a drag out gives back the normal size')
})

test('an app that opens at screen size by itself is maximized with its normal size to return to', () => {
    const rt = buildRuntime()
    saveMaximized(rt, 'mon')
    // System Monitor stores its maximized size as its own size and opens floating at it.
    const w = makeWindow({ cls: 'mon', caption: 'Doc', x: 0, y: 0, width: 1920, height: 1080 })
    rt.trackWindow(w)
    assert.equal(w.maximizeMode, 3)
    assert.deepEqual(w._maxRestore, { x: 300, y: 200, width: 1000, height: 650 })
})

test('dragging a maximized window out does not take its maximized size for its normal size', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: 'app', caption: 'Doc', x: 300, y: 200, width: 1000, height: 650 })
    rt.trackWindow(w)
    w.setMaximize(true, true)
    w._dragOutOfMaximize(500, 300)
    w.emitClosed()
    const [s] = savedApp(rt, 'app').w
    assert.deepEqual([s.x, s.y, s.w, s.h, s.max], [500, 300, 1000, 650, undefined])
})

test('a screen-sized floating window moved by the user is not taken for its normal size', () => {
    const rt = buildRuntime()
    saveMaximized(rt, 'mon')
    const w = makeWindow({ cls: 'mon', caption: 'Doc', x: 0, y: 0, width: 1920, height: 1080 })
    rt.trackWindow(w)
    w.setMaximize(false, false) // the user unmaximizes it...
    w.setMaximize(true, true) // ...and maximizes it again before closing
    w.emitClosed()
    const [s] = savedApp(rt, 'mon').w
    assert.deepEqual([s.w, s.h, s.max], [1000, 650, 3])
})

test('a window whose maximizing a KWin rule controls is left to KWin', () => {
    const rt = buildRuntime('{}', {}, { rules: 'r1', 'r1/wmclass': 'app', 'r1/wmclassmatch': '1', 'r1/maximizehoriz': 'true', 'r1/maximizehorizrule': '2' })
    saveMaximized(rt, 'app')
    const w = makeWindow({ cls: 'app', caption: 'Doc', x: 40, y: 40, width: 640, height: 480 })
    rt.trackWindow(w)
    assert.equal(w._maximizeCalls, 0)
    assert.equal(w._geometryWrites, 0)
})

test('with the window not maximizable, a maximized save restores its normal geometry', () => {
    const rt = buildRuntime()
    saveMaximized(rt, 'app')
    const w = makeWindow({ cls: 'app', caption: 'Doc', x: 40, y: 40, width: 640, height: 480 })
    w.maximizable = false
    rt.trackWindow(w)
    assert.equal(w.maximizeMode, 0)
    assert.deepEqual([w.x, w.y, w.width, w.height], [300, 200, 1000, 650])
})

test('a screen-sized floating window dragged by the user is not taken for its normal size', () => {
    const rt = buildRuntime()
    // System Monitor opening at its own stored, screen-sized size; then dragged and maximized.
    const w = makeWindow({ cls: 'mon', caption: 'Doc', x: 0, y: 0, width: 1920, height: 1080 })
    rt.trackWindow(w)
    w.emitMoveResizeStarted()
    w.move = true
    w._setFrame({ x: -196, y: 94, width: 1920, height: 1080 })
    w.move = false
    w.setMaximize(true, true)
    w.emitClosed()
    assert.equal((JSON.parse(rt.blobRef()).apps || {}).mon, undefined, 'its normal size is unknown: nothing saved')
})

// --- App keys: the desktop file name tells a browser's web apps apart (issue #5) ---

const CHROME = 'com.google.Chrome'
const WHATSAPP = 'com.google.Chrome.chrome-wah-abc'
const webApp = (fields) => makeWindow({ cls: CHROME, df: WHATSAPP, caption: 'WhatsApp', ...fields })

test('a web app with its own desktop file name is its own app: restored while the browser is open', () => {
    const rt = buildRuntime()
    const app = webApp({ x: 300, y: 200, width: 900, height: 700 })
    rt.trackWindow(app)
    app.emitClosed()
    const apps = JSON.parse(rt.blobRef()).apps
    assert.ok(apps[WHATSAPP], 'saved under its desktop file name')
    assert.equal(apps[CHROME], undefined, 'not under the browser')

    const browser = makeWindow({ cls: CHROME, caption: 'New Tab - Google Chrome', x: 0, y: 0, width: 1200, height: 900 })
    rt.trackWindow(browser)
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    rt.tick()
    assert.ok(groupOf(rt, CHROME).settled, 'precondition: the browser runs here')

    const again = webApp({ x: 0, y: 0, width: 900, height: 700 })
    rt.trackWindow(again)
    assert.deepEqual([again.x, again.y], [300, 200])
    assert.ok(groupOf(rt, WHATSAPP), 'grouped by its desktop file name')
})

test('a browser and two of its web apps keep separate layouts', () => {
    const rt = buildRuntime()
    const browser = makeWindow({ cls: CHROME, caption: 'Google Chrome', x: 10, y: 10, width: 1200, height: 900 })
    const whatsapp = webApp({ x: 300, y: 200, width: 900, height: 700 })
    const other = makeWindow({ cls: CHROME, df: 'com.google.Chrome.chrome-wah-xyz', caption: 'Calendar', x: 600, y: 50, width: 800, height: 600 })
    rt.trackWindow(browser)
    rt.trackWindow(whatsapp)
    rt.trackWindow(other)
    whatsapp.emitClosed()
    browser._g = { x: 40, y: 40, width: 1200, height: 900 }
    browser.emitClosed()
    other.emitClosed()
    const apps = JSON.parse(rt.blobRef()).apps
    assert.deepEqual(apps[CHROME].w.map((s) => s.c), ['Google Chrome'])
    assert.deepEqual(apps[WHATSAPP].w.map((s) => [s.c, s.x]), [['WhatsApp', 300]], 'the browser\'s close left it alone')
    assert.deepEqual(apps['com.google.Chrome.chrome-wah-xyz'].w.map((s) => s.c), ['Calendar'])
})

test('an app whose desktop file name is its class (or differs only in case) keeps its saves', () => {
    const blob = JSON.stringify({ version: 2, apps: {
        'org.kde.dolphin': { t: 1000000000, w: [], d: { 'desk-uuid-1': { t: 1000000000, w: [{ c: 'Home', x: 70, y: 80, w: 800, h: 600, o: null }] } } },
        discord: { t: 1000000000, w: [], d: { 'desk-uuid-1': { t: 1000000000, w: [{ c: 'Discord', x: 90, y: 60, w: 800, h: 600, o: null }] } } }
    } })
    const rt = buildRuntime(blob)
    const dolphin = makeWindow({ cls: 'org.kde.dolphin', caption: 'Home', width: 800, height: 600 })
    const discord = makeWindow({ cls: 'discord', df: 'Discord', caption: 'Discord', width: 800, height: 600 })
    rt.trackWindow(dolphin)
    rt.trackWindow(discord)
    assert.deepEqual([dolphin.x, dolphin.y], [70, 80])
    assert.deepEqual([discord.x, discord.y], [90, 60])
    assert.ok(groupOf(rt, 'discord'), 'keyed by its class')
})

test('the exclusion list matches the window class as well as the app key', () => {
    const rt = buildRuntime('{}', { blacklist: 'steam*\ncom.example.byclass\ncom.example.bykey' })
    rt.trackWindow(makeWindow({ cls: 'steam', df: 'com.valvesoftware.Steam', caption: 'Steam' }))
    rt.trackWindow(makeWindow({ cls: 'com.example.byclass', df: 'com.example.other', caption: 'A' }))
    rt.trackWindow(makeWindow({ cls: 'com.example.app', df: 'com.example.bykey', caption: 'B' }))
    assert.deepEqual(Object.keys(rt.trackedRef()), [])
})

// Saves written by 1.4.0 under the class, for the browser and its web app together.
const legacyChromeBlob = () => JSON.stringify({ version: 2, apps: { [CHROME]: { t: 1000000000, w: [], d: { 'desk-uuid-1': { t: 1000000000, w: [
    { c: 'Google Chrome', x: 40, y: 40, w: 900, h: 700, o: null },
    { c: 'WhatsApp', x: 300, y: 200, w: 900, h: 700, o: null }
] } } } } })

test('first launch under a new app key restores once from the class\'s layout, by caption only', () => {
    const rt = buildRuntime(legacyChromeBlob())
    const app = webApp({ x: 0, y: 0, width: 900, height: 700 })
    rt.trackWindow(app)
    assert.deepEqual([app.x, app.y], [300, 200], 'the save with its caption, not the browser\'s of the same size')
    assert.equal(rt.storeRef().apps[CHROME].lastAccess, 1000000000, 'the class\'s entry is only read')

    app._g = { x: 500, y: 100, width: 900, height: 700 }
    app.emitClosed()
    const apps = JSON.parse(rt.blobRef()).apps
    assert.equal(apps[WHATSAPP].d['desk-uuid-1'].w[0].x, 500, 'saved under the new key')
    assert.equal(apps[CHROME].d['desk-uuid-1'].w.length, 2, 'the class\'s layout untouched')

    const again = webApp({ x: 0, y: 0, width: 900, height: 700 })
    rt.trackWindow(again)
    assert.deepEqual([again.x, again.y], [500, 100], 'from then on its own layout')
})

test('the fallback applies at once when one save has the window\'s caption, whatever its size', () => {
    const rt = buildRuntime(legacyChromeBlob())
    const app = webApp({ x: 0, y: 0, width: 700, height: 536 })
    rt.trackWindow(app)
    assert.deepEqual([app.x, app.y], [300, 200], 'no wait for the browser\'s save, which belongs to another app')
})

test('the fallback never gives a web app a save with another caption', () => {
    const rt = buildRuntime(legacyChromeBlob())
    const app = makeWindow({ cls: CHROME, df: 'com.google.Chrome.chrome-wah-xyz', caption: 'Calendar', x: 5, y: 5, width: 900, height: 700 })
    rt.trackWindow(app)
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    rt.tick()
    assert.deepEqual([app.x, app.y], [5, 5], 'left where KWin put it')
    assert.equal(app._geometryWrites, 0)
})

test('an app that only changed name restores from its class\'s layout as usual, whatever its caption', () => {
    const blob = JSON.stringify({ version: 2, apps: { spotify: { t: 1000000000, w: [], d: { 'desk-uuid-1': { t: 1000000000, w: [
        { c: 'Spotify Premium', x: 120, y: 90, w: 1000, h: 700, o: null }
    ] } } } } })
    const rt = buildRuntime(blob)
    const w = makeWindow({ cls: 'spotify', df: 'com.spotify.Client', caption: 'Daft Punk - Around the World', x: 0, y: 0, width: 1000, height: 700 })
    rt.trackWindow(w)
    assert.deepEqual([w.x, w.y], [120, 90], 'matched by size: nothing else shared that layout')
    assert.ok(groupOf(rt, 'com.spotify.Client'), 'keyed by its desktop file name')
})

test('no fallback once the new key has saved data, even on another desktop', () => {
    const blob = JSON.parse(legacyChromeBlob())
    blob.apps[WHATSAPP] = { t: 1000000000, w: [], d: { 'desk-uuid-2': { t: 1000000000, w: [{ c: 'WhatsApp', x: 700, y: 300, w: 900, h: 700, o: null }] } } }
    const rt = buildRuntime(JSON.stringify(blob))
    const app = webApp({ x: 5, y: 5, width: 900, height: 700 })
    rt.trackWindow(app)
    assert.deepEqual([app.x, app.y], [5, 5], 'desktops are independent; the class\'s layout is not used')
})

// --- A desktop file name that arrives after the window is shown (a rule matching the title) ---

// KWin gives the web app its desktop file name only once its title matches the rule.
function renameTo(w, df, caption) {
    w.caption = caption
    w.desktopFileName = df
    w._emit('desktopFileNameChanged')
}

const savedLayouts = (layouts) => JSON.stringify({ version: 2, apps: Object.fromEntries(Object.entries(layouts).map(([key, saves]) =>
    [key, { t: 1000000000, w: [], d: { 'desk-uuid-1': { t: 1000000000, w: saves } } }])) })

test('a window that gets its desktop file name late is restored as that app, and gives back the save it took', () => {
    const rt = buildRuntime(savedLayouts({
        [CHROME]: [{ c: 'Google Chrome', x: 40, y: 40, w: 900, h: 700, o: null }],
        [WHATSAPP]: [{ c: 'WhatsApp', x: 300, y: 200, w: 900, h: 700, o: null }]
    }))
    const app = makeWindow({ cls: CHROME, caption: '', x: 0, y: 0, width: 900, height: 700 })
    rt.trackWindow(app)
    assert.deepEqual([app.x, app.y], [40, 40], 'precondition: the browser\'s restore took it as its only window')

    renameTo(app, WHATSAPP, 'WhatsApp')
    assert.deepEqual([app.x, app.y], [300, 200], 'restored from its own layout')
    assert.ok(groupOf(rt, WHATSAPP).open.length === 1 && !groupOf(rt, CHROME), 'moved to its own group')

    const browser = makeWindow({ cls: CHROME, caption: 'Google Chrome', x: 0, y: 0, width: 900, height: 700 })
    rt.trackWindow(browser)
    assert.deepEqual([browser.x, browser.y], [40, 40], 'the browser still gets its save')

    app.emitClosed()
    browser.emitClosed()
    // The seeded saves have no monitor, so they stay beside each close's own save.
    const captions = (key) => JSON.parse(rt.blobRef()).apps[key].d['desk-uuid-1'].w.map((s) => s.c)
    assert.ok(!captions(WHATSAPP).includes('Google Chrome') && captions(WHATSAPP).includes('WhatsApp'))
    assert.ok(!captions(CHROME).includes('WhatsApp'), 'the layouts stay apart')
})

test('a renamed window that was still waiting in the old app\'s restore is restored in the new one', () => {
    const rt = buildRuntime(savedLayouts({
        [CHROME]: [{ c: 'Google Chrome', x: 40, y: 40, w: 900, h: 700, o: null }, { c: 'Mail', x: 60, y: 60, w: 900, h: 700, o: null }],
        [WHATSAPP]: [{ c: 'WhatsApp', x: 300, y: 200, w: 900, h: 700, o: null }]
    }))
    const app = makeWindow({ cls: CHROME, caption: '', x: 0, y: 0, width: 500, height: 400 })
    rt.trackWindow(app)
    assert.ok(groupOf(rt, CHROME).session.pending.includes(app.internalId), 'precondition: waiting for a clear match')
    renameTo(app, WHATSAPP, 'WhatsApp')
    assert.deepEqual([app.x, app.y], [300, 200])
    assert.equal(groupOf(rt, CHROME), undefined, 'the browser\'s restore had no other window')
})

test('a window renamed after it has been open a while only changes app', () => {
    const rt = buildRuntime(savedLayouts({ [WHATSAPP]: [{ c: 'WhatsApp', x: 300, y: 200, w: 900, h: 700, o: null }] }))
    const tab = makeWindow({ cls: CHROME, caption: 'New Tab - Google Chrome', x: 10, y: 10, width: 900, height: 700 })
    rt.trackWindow(tab)
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    rt.tick()
    renameTo(tab, WHATSAPP, 'web.whatsapp.com - Google Chrome')
    assert.deepEqual([tab.x, tab.y], [10, 10], 'not moved')
    assert.equal(tab._geometryWrites, 0)
    assert.ok(groupOf(rt, WHATSAPP).settled)
    tab._g = { x: 500, y: 50, width: 900, height: 700 }
    tab.emitClosed()
    assert.ok(JSON.parse(rt.blobRef()).apps[WHATSAPP].d['desk-uuid-1'].w.some((s) => s.x === 500), 'saved under its new app')
})

test('a window the user placed is not moved when it is renamed', () => {
    const rt = buildRuntime(savedLayouts({ [WHATSAPP]: [{ c: 'WhatsApp', x: 300, y: 200, w: 900, h: 700, o: null }] }))
    const app = makeWindow({ cls: CHROME, caption: '', x: 10, y: 10, width: 900, height: 700 })
    rt.trackWindow(app)
    app._emit('interactiveMoveResizeStarted')
    renameTo(app, WHATSAPP, 'WhatsApp')
    assert.deepEqual([app.x, app.y], [10, 10])
})

test('a window renamed to an excluded app is no longer tracked', () => {
    const rt = buildRuntime('{}', { blacklist: 'com.example.private' })
    const w = makeWindow({ cls: 'com.example.browser', caption: '' })
    rt.trackWindow(w)
    renameTo(w, 'com.example.private', 'Private')
    assert.deepEqual(Object.keys(rt.trackedRef()), [])
    assert.equal(w._connected('desktopFileNameChanged'), 0, 'disconnected')
    assert.deepEqual(Object.keys(rt.liveRef()), [])
})

test('a renamed window that keeps its key (case only, or unchanged) stays where it is', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: 'discord', caption: 'Discord' })
    rt.trackWindow(w)
    renameTo(w, 'Discord', 'Discord')
    assert.ok(groupOf(rt, 'discord'), 'same group')
    w.emitClosed()
    assert.equal(w._connected('desktopFileNameChanged'), 0, 'disconnected on close')
})

test('a save a renamed window took goes back to the browser\'s restore while it still runs', () => {
    const rt = buildRuntime(savedLayouts({
        [CHROME]: [
            { c: 'New Tab - Google Chrome', x: 40, y: 40, w: 900, h: 700, o: null },
            { c: 'Mail', x: 60, y: 60, w: 800, h: 600, o: null },
            { c: 'Docs', x: 80, y: 80, w: 800, h: 600, o: null }
        ],
        [WHATSAPP]: [{ c: 'WhatsApp', x: 300, y: 200, w: 900, h: 700, o: null }]
    }))
    const mail = makeWindow({ cls: CHROME, caption: 'Mail', x: 0, y: 0, width: 800, height: 600 })
    rt.trackWindow(mail)
    const app = makeWindow({ cls: CHROME, caption: 'New Tab - Google Chrome', x: 0, y: 0, width: 900, height: 700 })
    rt.trackWindow(app)
    assert.deepEqual([app.x, app.y], [40, 40], 'precondition: it took the browser\'s window\'s save')
    assert.equal(groupOf(rt, CHROME).session.remaining, 1, 'precondition: the browser\'s restore still runs')
    renameTo(app, WHATSAPP, 'WhatsApp')
    assert.deepEqual([app.x, app.y], [300, 200])
    const browser = makeWindow({ cls: CHROME, caption: 'New Tab - Google Chrome', x: 0, y: 0, width: 900, height: 700 })
    rt.trackWindow(browser)
    assert.deepEqual([browser.x, browser.y], [40, 40], 'the browser\'s window gets its save back')
})

const chromeMaximizedAndWhatsappSaved = () => savedLayouts({
    [CHROME]: [{ c: 'Google Chrome', x: 40, y: 40, w: 945, h: 693, o: null, max: 3 }],
    [WHATSAPP]: [{ c: 'WhatsApp', x: 300, y: 200, w: 900, h: 700, o: null }]
})

test('a rename no rule predicts undoes the old app\'s maximized restore before restoring the new app', () => {
    const rt = buildRuntime(chromeMaximizedAndWhatsappSaved())
    const app = makeWindow({ cls: CHROME, caption: 'Loading', x: 500, y: 300, width: 900, height: 700 })
    app._async = true
    rt.trackWindow(app)
    app._commit()
    assert.equal(app.maximizeMode, 3, 'precondition: restored as the browser, maximized')

    renameTo(app, WHATSAPP, 'WhatsApp') // the app changes its id after showing the window
    assert.equal(app.maximizeMode, 0, 'unmaximized at once')
    app._commit()
    assert.deepEqual([app.x, app.y, app.width, app.height], [300, 200, 900, 700], 'restored as its new app, although its frame was still maximized')
})

// --- Learned openings: a web app opens under a placeholder title before KWin names it ---

const OPENING = 'web.whatsapp.com_/'
// The browser shows the web app as OPENING; a rule on its title names it a moment later.
const openWebApp = (rt) => {
    const w = makeWindow({ cls: CHROME, caption: OPENING, x: 500, y: 300, width: 900, height: 700 })
    rt.trackWindow(w)
    return w
}
const learnedBlob = () => {
    const blob = JSON.parse(chromeMaximizedAndWhatsappSaved())
    blob.apps[WHATSAPP].o = [{ k: CHROME, c: OPENING }]
    return JSON.stringify(blob)
}

test('a window renamed right after opening teaches how its app opens, and that is saved', () => {
    const rt = buildRuntime(chromeMaximizedAndWhatsappSaved())
    const app = openWebApp(rt)
    renameTo(app, WHATSAPP, 'WhatsApp')
    assert.deepEqual(rt.storeRef().apps[WHATSAPP].opens, [{ cls: CHROME, caption: OPENING }])
    assert.ok(rt.getLogs().some((l) => l.includes('learned that it opens as ' + CHROME + ' titled "' + OPENING + '"')))
    assert.deepEqual(JSON.parse(rt.blobRef()).apps[WHATSAPP].o, [{ k: CHROME, c: OPENING }], 'on disk at once')
})

test('a window opening as a learned app is restored at once as that app, and its naming changes nothing', () => {
    const rt = buildRuntime(learnedBlob())
    const app = openWebApp(rt)
    assert.deepEqual([app.x, app.y, app.maximizeMode], [300, 200, 0], 'its own layout at once, never the browser\'s maximized state')
    assert.ok(groupOf(rt, WHATSAPP) && !groupOf(rt, CHROME), 'grouped as itself from the start')
    const writes = app._geometryWrites
    renameTo(app, WHATSAPP, 'WhatsApp')
    assert.equal(app._geometryWrites, writes, 'KWin naming it moves nothing')
    assert.equal(app._maximizeCalls, 0)
    assert.equal(rt.trackedRef()[app.internalId].prediction, null, 'the prediction is settled')
    assert.deepEqual(rt.storeRef().apps[WHATSAPP].opens, [{ cls: CHROME, caption: OPENING }], 'still known for next time')
})

test('the browser\'s own windows are restored at once as the browser', () => {
    const rt = buildRuntime(learnedBlob())
    const w = makeWindow({ cls: CHROME, caption: 'Facebook - Google Chrome', x: 500, y: 300, width: 945, height: 693 })
    rt.trackWindow(w)
    assert.equal(w.maximizeMode, 3)
    assert.ok(groupOf(rt, CHROME))
})

test('a window taken for a learned app that KWin does not name so becomes its own app again, where it is', () => {
    const rt = buildRuntime(learnedBlob())
    const w = openWebApp(rt)
    assert.deepEqual([w.x, w.y], [300, 200], 'precondition: taken for the web app')
    advanceClock(rt, Engine.PREDICTION_MS + 1)
    rt.tick()
    assert.deepEqual([w.x, w.y, w.maximizeMode], [300, 200, 0], 'not moved again')
    assert.ok(groupOf(rt, CHROME) && !groupOf(rt, WHATSAPP))
    assert.equal(JSON.parse(rt.blobRef()).apps[WHATSAPP].o, undefined, 'the opening is forgotten')
    assert.equal(rt.trackedRef()[w.internalId].prediction, null)
})

test('a mistaken window the user already placed is not moved when it is corrected', () => {
    const rt = buildRuntime(learnedBlob())
    const w = openWebApp(rt)
    w._emit('interactiveMoveResizeStarted')
    w._g = { x: 10, y: 10, width: 900, height: 700 }
    advanceClock(rt, Engine.PREDICTION_MS + 1)
    rt.tick()
    assert.deepEqual([w.x, w.y, w.maximizeMode], [10, 10, 0])
    assert.ok(groupOf(rt, CHROME))
})

test('a window KWin names as another app than guessed goes to that app, and the shared opening is not guessed again', () => {
    const rt = buildRuntime(learnedBlob())
    const w = openWebApp(rt)
    renameTo(w, 'com.google.Chrome.chrome-wah-other', 'Other')
    assert.ok(groupOf(rt, 'com.google.Chrome.chrome-wah-other') && !groupOf(rt, WHATSAPP))
    assert.deepEqual(rt.storeRef().apps['com.google.Chrome.chrome-wah-other'].opens, [{ cls: CHROME, caption: OPENING }])
    assert.equal(Engine.predictedKey(rt.storeRef(), CHROME, OPENING), null, 'two apps open this way')
})

test('a window renamed twice right after opening teaches only its last name', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: CHROME, caption: OPENING })
    rt.trackWindow(w)
    renameTo(w, 'com.google.Chrome.step', 'Step')
    renameTo(w, WHATSAPP, 'WhatsApp')
    assert.equal(Engine.predictedKey(rt.storeRef(), CHROME, OPENING), WHATSAPP)
})

test('a window navigated by the user is not learned from', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: CHROME, caption: 'New Tab - Google Chrome' })
    rt.trackWindow(w)
    w._emit('interactiveMoveResizeStarted')
    renameTo(w, WHATSAPP, 'WhatsApp')
    assert.equal(Engine.predictedKey(rt.storeRef(), CHROME, 'New Tab - Google Chrome'), null)
})

test('a quick tile waiting for focus keeps its pre-tile size when it closes before tiling (Wayland)', () => {
    const rt = buildRuntime()
    saveTiled(rt, 'doc', makeQuickRoot(outputs[0]).tiles[0])
    const other = makeWindow({ cls: 'other', caption: 'Other' })
    other._activate()
    const w = makeWindow({ cls: 'doc', caption: 'Doc', x: 40, y: 40, width: 960, height: 1080 })
    w._async = true
    rt.trackWindow(w)
    w._commit()
    assert.deepEqual([w.x, w.y, w.width, w.height], [0, 0, 960, 1080], 'precondition: waits at the tile rect')
    w.emitClosed()
    const save = JSON.parse(rt.blobRef()).apps.doc.d['desk-uuid-1'].w[0]
    assert.deepEqual([save.f.w, save.f.h], [1000, 700], 'pre-tile size, not the tile rect')
})

test('a title the browser\'s own windows have is never learned', () => {
    const rt = buildRuntime(savedLayouts({ [CHROME]: [{ c: 'New Tab - Google Chrome', x: 40, y: 40, w: 900, h: 700, o: null }] }))
    const w = makeWindow({ cls: CHROME, caption: 'New Tab - Google Chrome', x: 0, y: 0, width: 800, height: 600 })
    rt.trackWindow(w)
    renameTo(w, WHATSAPP, 'WhatsApp')
    assert.ok(!(rt.storeRef().apps[WHATSAPP] && rt.storeRef().apps[WHATSAPP].opens && rt.storeRef().apps[WHATSAPP].opens.length))
})

test('a window renamed long after opening teaches nothing', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: CHROME, caption: OPENING })
    rt.trackWindow(w)
    advanceClock(rt, Engine.LEARN_MS + 1)
    renameTo(w, WHATSAPP, 'WhatsApp')
    assert.ok(!(rt.storeRef().apps[WHATSAPP] && rt.storeRef().apps[WHATSAPP].opens))
})

test('a predicted window whose desktop file name arrives as its own class is still corrected', () => {
    const rt = buildRuntime(learnedBlob())
    // Opens with no desktop file name yet; the app sets its id (the class, case aside) a moment later.
    const w = makeWindow({ cls: CHROME, df: '', caption: OPENING, x: 500, y: 300, width: 900, height: 700 })
    rt.trackWindow(w)
    assert.deepEqual([w.x, w.y], [300, 200], 'precondition: taken for the web app')
    renameTo(w, 'com.google.chrome', OPENING)
    advanceClock(rt, Engine.PREDICTION_MS + 1)
    rt.tick()
    assert.ok(groupOf(rt, CHROME) && !groupOf(rt, WHATSAPP), 'a browser window is the browser again')
})

test('a window the old app restored onto a fallback screen saves its own place under its new app', () => {
    const rt = buildRuntime(savedLayouts({
        [CHROME]: [{ c: 'Google Chrome', x: 2100, y: 150, w: 900, h: 600, o: { n: 'HDMI-A-1', s: 'SER-2', x: 100, y: 150 } }],
        [WHATSAPP]: [{ c: 'WhatsApp', x: 300, y: 200, w: 700, h: 500, o: { n: 'DP-1', s: 'SER-1', x: 300, y: 200 } }]
    }))
    fakeWorkspace.screens = [outputs[0]]
    try {
        const app = makeWindow({ cls: CHROME, caption: '', x: 0, y: 0, width: 640, height: 480 })
        rt.trackWindow(app)
        renameTo(app, WHATSAPP, 'WhatsApp')
        assert.deepEqual([app.x, app.y, app.width, app.height], [300, 200, 700, 500], 'precondition: restored as itself')
        app.emitClosed()
    } finally {
        fakeWorkspace.screens = [outputs[0], outputs[1]]
    }
    const saves = JSON.parse(rt.blobRef()).apps[WHATSAPP].d['desk-uuid-1'].w
    assert.deepEqual(saves.map((s) => [s.x, s.y, s.w, s.o && s.o.n]), [[300, 200, 700, 'DP-1']], 'not the browser\'s save on its missing screen')
})

test('undoing the old app\'s maximized restore keeps a window the app opened maximized maximized', () => {
    const rt = buildRuntime(savedLayouts({ [CHROME]: [{ c: 'Google Chrome', x: 40, y: 40, w: 945, h: 693, o: null, max: 3 }] }))
    const app = makeWindow({ cls: CHROME, caption: 'Loading', x: 0, y: 0, width: 1920, height: 1080 })
    app.maximizeMode = 3
    rt.trackWindow(app)
    assert.equal(app.maximizeMode, 3)
    renameTo(app, 'com.google.Chrome.chrome-wah-new', 'New web app')
    assert.equal(app.maximizeMode, 3, 'KWin opened it maximized; nothing saved for the new app')
})

test('two web apps that open with the same title: once both are known, neither is guessed', () => {
    const OTHER = 'com.google.Chrome.chrome-wah-other'
    const rt = buildRuntime(savedLayouts({
        [WHATSAPP]: [{ c: 'WhatsApp', x: 300, y: 200, w: 900, h: 700, o: { n: 'DP-1', s: 'SER-1', x: 300, y: 200 } }],
        [OTHER]: [{ c: 'Other', x: 1000, y: 100, w: 600, h: 500, o: { n: 'DP-1', s: 'SER-1', x: 1000, y: 100 } }]
    }))
    const open = (to, caption) => {
        const w = makeWindow({ cls: CHROME, caption: 'about:blank', x: 500, y: 300, width: 900, height: 700 })
        rt.trackWindow(w)
        const first = [w.x, w.y]
        advanceClock(rt, 800)
        renameTo(w, to, caption)
        advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
        rt.tick()
        w.emitClosed()
        return first
    }
    open(WHATSAPP, 'WhatsApp')
    open(OTHER, 'Other')
    const third = open(WHATSAPP, 'WhatsApp')
    assert.deepEqual(third, [500, 300], 'not guessed: left where KWin put it until KWin names it')
    assert.equal(Engine.predictedKey(rt.storeRef(), CHROME, 'about:blank'), null)
})

test('an app that only has a learned opening still restores once from the class layout', () => {
    const blob = JSON.parse(savedLayouts({ [CHROME]: [
        { c: 'Google Chrome', x: 40, y: 40, w: 900, h: 700, o: null },
        { c: 'WhatsApp', x: 600, y: 250, w: 800, h: 600, o: null }] }))
    blob.apps[WHATSAPP] = { t: 1000000000, o: [{ k: CHROME, c: OPENING }] }
    const rt = buildRuntime(JSON.stringify(blob))
    const w = openWebApp(rt)
    assert.ok(groupOf(rt, WHATSAPP), 'predicted')
    w.caption = 'WhatsApp'
    w.emitCaptionChanged()
    renameTo(w, WHATSAPP, 'WhatsApp')
    assert.deepEqual([w.x, w.y], [600, 250])
})

test('a guess KWin confirms only after it ran out does not move the window', () => {
    const rt = buildRuntime(learnedBlob())
    const w = openWebApp(rt)
    advanceClock(rt, Engine.PREDICTION_MS + 1)
    rt.tick()
    const between = [w.x, w.y, w.maximizeMode]
    advanceClock(rt, 1000)
    renameTo(w, WHATSAPP, 'WhatsApp')
    assert.deepEqual(between, [300, 200, 0], 'left where the guess put it, not the browser\'s maximized state')
    assert.deepEqual([w.x, w.y, w.maximizeMode], [300, 200, 0], 'nor moved when KWin names it after all')
})

test('a guessed window closed before KWin confirms it is not saved under the guessed app', () => {
    const rt = buildRuntime(learnedBlob())
    const w = openWebApp(rt)
    w.caption = 'New Tab - Google Chrome'
    w.emitCaptionChanged()
    advanceClock(rt, 2000)
    w.emitClosed()
    const wa = JSON.parse(rt.blobRef()).apps[WHATSAPP].d['desk-uuid-1'].w.map((s) => s.c)
    assert.ok(!wa.includes('New Tab - Google Chrome'), 'saved ' + JSON.stringify(wa))
})

test('once the app follows an unmaximize, a maximized window is never placed over', () => {
    const rt = buildRuntime(chromeMaximizedAndWhatsappSaved())
    const app = makeWindow({ cls: CHROME, caption: 'Loading', x: 500, y: 300, width: 900, height: 700 })
    app._async = true
    rt.trackWindow(app)
    app._commit()
    renameTo(app, WHATSAPP, 'WhatsApp')
    app._commit()
    const entry = rt.trackedRef()[app.internalId]
    assert.equal(entry.unmaximizedUntil, 0, 'the exception ends with the app\'s unmaximized frame')
    app._async = false
    app.setMaximize(true, true) // the user maximizes it again
    assert.equal(rt.canPlace(app), false)
})

test('a long opening title is learned and recognised', () => {
    const long = 'https://example.com/' + 'x'.repeat(400)
    const rt = buildRuntime()
    const first = makeWindow({ cls: CHROME, caption: long })
    rt.trackWindow(first)
    renameTo(first, WHATSAPP, 'WhatsApp')
    first.emitClosed()
    const again = makeWindow({ cls: CHROME, caption: long })
    rt.trackWindow(again)
    assert.ok(groupOf(rt, WHATSAPP), 'guessed from the first 256 characters')
})

// --- Security and performance: app-controlled names and titles, hostile saved data ---

test('an app id "__proto__" must not pollute Object.prototype of the shared engine', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: '__proto__', caption: 'hostile', x: 10, y: 10, width: 500, height: 400 })
    rt.trackWindow(w)
    w.emitClosed()
    const polluted = ({}).saves !== undefined || ({}).desktops !== undefined
    const blobApps = Object.keys(JSON.parse(rt.blobRef()).apps)
    // a later restart decodes a quick tile's split as "no size": decodeRel's for-in sees the inherited keys
    const rel = Engine.decodeRel({ x: 0, y: 0, w: 0.5, h: 1 })
    // shutdown walks tracked with for-in and hits the inherited keys
    const other = makeWindow({ cls: 'editor', caption: 'Editor' })
    rt.trackWindow(other)
    rt.shutdown()
    const shutdownErrors = rt.getLogs().filter((l) => /shutdown failed/.test(l))
    delete Object.prototype.saves; delete Object.prototype.desktops; delete Object.prototype.lastAccess
    assert.deepEqual({ polluted, blobApps, rel, shutdownErrors }, { polluted: false, blobApps: ['__proto__'], rel: { x: 0, y: 0, width: 0.5, height: 1 }, shutdownErrors: [] },
        'saved like any app, without touching the shared prototype')
})

test('a corrupt blob with a "__proto__" desktop key must not abort startup', () => {
    const blob = '{"version":2,"apps":{"a":{"t":1000000000,"d":{"desk-uuid-1":{"t":1000000000,"w":[{"c":"y","x":0,"y":0,"w":10,"h":10}]},"__proto__":{"t":1000000000,"w":[{"c":"x","x":0,"y":0,"w":10,"h":10}]}}}}}'
    assert.doesNotThrow(() => buildRuntime(blob))
})

test('saved captions are bounded', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: 'app', caption: 'x'.repeat(100000) })
    rt.trackWindow(w)
    w.emitClosed()
    const c = savedApp(rt, 'app').w[0].c
    assert.ok(c.length <= Engine.MAX_CAPTION, 'caption stored with ' + c.length + ' chars')
})

test('one restore deadline with 64 windows and 4 KB titles stays fast', () => {
    const rt = buildRuntime()
    const cap = (i) => ('Some long document title ' + i + ' ').repeat(200).slice(0, 4096)
    const first = []
    for (let i = 0; i < 64; i++) { const w = makeWindow({ cls: 'browser', caption: cap(i) + 'a', width: 800, height: 600 }); rt.trackWindow(w); first.push(w) }
    for (const w of first) w.emitClosed()
    for (let i = 0; i < 64; i++) rt.trackWindow(makeWindow({ cls: 'browser', caption: cap(i + 500) + 'b', width: 800, height: 600 }))
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    const t = process.hrtime.bigint()
    rt.tick()
    const ms = Number(process.hrtime.bigint() - t) / 1e6
    assert.ok(ms < 100, 'deadline sweep took ' + ms.toFixed(0) + ' ms')
})

test('one window spamming app id changes cannot force a save per change or evict other apps', () => {
    const rt = buildRuntime(savedLayouts({ 'org.user.editor': [{ c: 'Editor', x: 1, y: 2, w: 900, h: 700, o: null }] }))
    const w = makeWindow({ cls: 'com.evil.App', caption: 'x' })
    rt.trackWindow(w)
    for (let n = 0; n < 600; n++) renameTo(w, 'com.evil.App.n' + n, 'x')
    const learned = rt.getLogs().filter((l) => /learned that it opens/.test(l)).length
    const kept = !!JSON.parse(rt.blobRef()).apps['org.user.editor']
    assert.ok(learned <= 2, 'learned ' + learned + ' openings from one window')
    assert.ok(kept, 'the user\'s layout is kept')
    assert.deepEqual(Object.keys(JSON.parse(rt.blobRef()).apps), ['org.user.editor'], 'nothing else saved')
})

test('an app id with control characters cannot fake a log line', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: 'evil\nWindowGeometryRestore: fake line', caption: 'x' })
    rt.trackWindow(w)
    w.emitClosed()
    assert.ok(rt.getLogs().length > 0 && rt.getLogs().every((l) => !/[\x00-\x1f]/.test(l)))
})

// --- Monitors that are missing: the place, maximized state and tile kept for them ---

test('a maximized window whose monitor is unplugged is saved maximized there', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: 'app', caption: 'App', x: 2100, y: 150, width: 900, height: 600, outputIndex: 1 })
    rt.trackWindow(w)
    w.setMaximize(true, true)
    assert.deepEqual([w.x, w.width, w.maximizeMode], [2000, 1280, 3], 'precondition: maximized on HDMI-A-1')
    try {
        // KWin keeps it maximized on the remaining monitor (checkWorkspacePosition).
        unplug(w, outputs[0], { x: 0, y: 0, width: 1920, height: 1080 })
        w.emitClosed()
    } finally {
        fakeWorkspace.screens = [outputs[0], outputs[1]]
    }
    const [s] = savedApp(rt, 'app').w
    assert.equal(s.o.n, 'HDMI-A-1', 'precondition: saved on its own monitor')
    assert.deepEqual([s.max, s.w, s.h], [3, 900, 600], 'maximized, with its normal size to return to')
})

test('a maximized save restored on a fallback screen and closed there stays maximized', () => {
    const rt = buildRuntime()
    const first = makeWindow({ cls: 'app', caption: 'Doc', x: 2100, y: 150, width: 900, height: 600, outputIndex: 1 })
    rt.trackWindow(first)
    first.setMaximize(true, true)
    first.emitClosed()
    assert.equal(savedApp(rt, 'app').w[0].max, 3, 'precondition: saved maximized')
    fakeWorkspace.screens = [outputs[0]]
    try {
        const w = makeWindow({ cls: 'app', caption: 'Doc', x: 0, y: 0, width: 640, height: 480 })
        rt.trackWindow(w)
        assert.equal(w.maximizeMode, 3, 'precondition: maximized on the fallback screen')
        w.emitClosed()
    } finally {
        fakeWorkspace.screens = [outputs[0], outputs[1]]
    }
    const [s] = savedApp(rt, 'app').d['desk-uuid-1'].w
    assert.equal(s.o.n, 'HDMI-A-1', 'precondition: kept on its own monitor')
    assert.equal(s.max, 3, 'still maximized')
})

test('a tiled save restored on a fallback screen and closed there keeps its tile', () => {
    const rt = buildRuntime()
    const first = makeWindow({ cls: 'app', caption: 'Doc', x: 2100, y: 150, width: 900, height: 600, outputIndex: 1 })
    rt.trackWindow(first)
    quickRootOf(outputs[1]).tiles[0].manage(first)
    first.emitClosed()
    assert.equal(savedApp(rt, 'app').w[0].t.k, 'q', 'precondition: saved quick-tiled')
    fakeWorkspace.screens = [outputs[0]]
    try {
        const w = makeWindow({ cls: 'app', caption: 'Doc', x: 0, y: 0, width: 640, height: 480 })
        rt.trackWindow(w)
        w.emitClosed()
    } finally {
        fakeWorkspace.screens = [outputs[0], outputs[1]]
    }
    const [s] = savedApp(rt, 'app').d['desk-uuid-1'].w
    assert.equal(s.o.n, 'HDMI-A-1', 'precondition: kept on its own monitor')
    assert.ok(s.t && s.t.k === 'q' && s.f, 'still in its quick tile, with its pre-tile size: ' + JSON.stringify(s))
})

test('a window restored onto a fallback screen, left there after re-docking, keeps the docked save', () => {
    const rt = buildRuntime()
    saveOn(rt, 'app', 1, { x: 2100, y: 150, width: 900, height: 600, outputIndex: 1 })
    fakeWorkspace.screens = [outputs[0]]
    let w
    try {
        w = makeWindow({ cls: 'app', caption: 'Doc', x: 0, y: 0, width: 640, height: 480 })
        rt.trackWindow(w)
    } finally {
        fakeWorkspace.screens = [outputs[0], outputs[1]]
    }
    // Docked again after the restore window: nothing moves the window to HDMI-A-1.
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    rt.reapplyProvisional()
    assert.equal(w.output.name, 'DP-1', 'precondition: still on the laptop screen')
    w._setFrame({ x: 120, y: 160, width: 900, height: 600 })
    w.emitClosed()
    const saves = savedApp(rt, 'app').d['desk-uuid-1'].w
    assert.ok(saves.some((s) => s.o.n === 'HDMI-A-1'), 'the monitor it never reached keeps its save: ' + JSON.stringify(saves.map((s) => s.o.n)))
})


// --- A dialog the app shows without a parent before its main window (issue #3) ---
// Measured with Thunderbird 158 on KWin 6.8.2: its primary-password prompt opens as an ordinary
// window (no parent, not modal) of 426x183, before the main window.

const prompt = (rt, fields = {}) => {
    const w = makeWindow({ cls: 'mail', caption: 'Password Required - Mail', x: 747, y: 448, width: 426, height: 183, ...fields })
    w.minSize = { width: 425, height: 150 }
    rt.trackWindow(w)
    return w
}
const mainWindow = (rt) => {
    const w = makeWindow({ cls: 'mail', caption: 'Inbox - Mail', x: 100, y: 100, width: 900, height: 600 })
    rt.trackWindow(w)
    return w
}

test('a dialog-sized window opening first doesn\'t get the main window\'s maximized state, nor overwrite it', () => {
    const rt = buildRuntime()
    saveMaximized(rt, 'mail')
    const dialog = prompt(rt)
    assert.deepEqual([dialog.x, dialog.y, dialog.width, dialog.height, dialog.maximizeMode], [747, 448, 426, 183, 0], 'left as KWin opened it')
    assert.equal(dialog._geometryWrites + dialog._maximizeCalls, 0)
    assert.ok(rt.getLogs().some((l) => l.includes('is a dialog-sized window')))
    dialog._emit('interactiveMoveResizeStarted') // even moved by the user
    dialog._setFrame({ x: 10, y: 10, width: 426, height: 183 })
    dialog.emitClosed()
    const save = savedApp(rt, 'mail').d['desk-uuid-1'].w[0]
    assert.deepEqual([save.c, save.max, save.w], ['Doc', 3, 1000], 'the main window\'s layout is intact')
    const main = mainWindow(rt)
    assert.equal(main.maximizeMode, 3, 'the main window comes back maximized')
})

test('a dialog-sized window doesn\'t take the main window\'s quick tile', () => {
    const rt = buildRuntime()
    saveTiled(rt, 'mail', makeQuickRoot(outputs[0]).tiles[0])
    const dialog = prompt(rt)
    dialog._activate()
    assert.equal(dialog.tile, null)
    assert.deepEqual([dialog.width, dialog.height], [426, 183])
    dialog.emitClosed()
    const main = mainWindow(rt)
    main._activate()
    assert.equal(main.tile, quickRootOf(outputs[0]).tiles[0], 'the main window gets its tile')
})

test('the main window is restored while the dialog is still open, or after its restore window ran out', () => {
    for (const late of [false, true]) {
        const rt = buildRuntime()
        saveMaximized(rt, 'mail')
        const dialog = prompt(rt)
        if (late) {
            advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
            rt.tick()
        }
        const main = mainWindow(rt)
        assert.equal(main.maximizeMode, 3, late ? 'after the restore window: the dialog doesn\'t count as the app being open' : 'beside the dialog')
        assert.equal(dialog.maximizeMode, 0)
    }
})

test('a main window opening smaller than saved, with another title, is still restored', () => {
    const rt = buildRuntime()
    saveMaximized(rt, 'mail')
    const w = makeWindow({ cls: 'mail', caption: 'Something else', x: 100, y: 100, width: 600, height: 400 })
    rt.trackWindow(w)
    assert.equal(w.maximizeMode, 3, '600x400 against 1000x650 is not dialog-sized')
})

test('a small window whose size matches its save is restored as usual', () => {
    const rt = buildRuntime()
    const first = makeWindow({ cls: 'calc', caption: 'Calculator', x: 900, y: 300, width: 400, height: 300 })
    rt.trackWindow(first)
    first.emitClosed()
    const w = makeWindow({ cls: 'calc', caption: 'Calculator - 12', x: 0, y: 0, width: 400, height: 300 })
    rt.trackWindow(w)
    assert.deepEqual([w.x, w.y], [900, 300])
})

test('a window taken for a dialog that KWin names as another app is that app\'s window again', () => {
    // The new app has a layout, but on another desktop: nothing to restore here.
    const blob = JSON.parse(savedLayouts({}))
    blob.apps['org.other'] = { t: 1000000000, w: [], d: { 'desk-uuid-2': { t: 1000000000, w: [{ c: 'Other', x: 5, y: 5, w: 400, h: 200, o: null }] } } }
    const rt = buildRuntime(JSON.stringify(blob))
    saveMaximized(rt, 'mail')
    const w = prompt(rt)
    assert.ok(rt.trackedRef()[w.internalId].dialog, 'precondition: taken for a dialog')
    renameTo(w, 'org.other', 'Other')
    w._emit('interactiveMoveResizeStarted')
    w._setFrame({ x: 70, y: 80, width: 426, height: 183 })
    w.emitClosed()
    assert.ok(savedApp(rt, 'org.other').d['desk-uuid-1'].w.some((s) => s.x === 70 && s.y === 80), 'its close is saved for that app')
})

test('an app\'s window opening small at its default size, above its minimum, is restored and saved', () => {
    const rt = buildRuntime(savedLayouts({ mail: [{ c: 'Doc', x: 100, y: 40, w: 1700, h: 1000, o: null }] }))
    const w = makeWindow({ cls: 'mail', caption: 'Another document', x: 0, y: 0, width: 800, height: 480 })
    w.minSize = { width: 360, height: 200 }
    rt.trackWindow(w)
    assert.deepEqual([w.x, w.y, w.width, w.height], [100, 40, 1700, 1000], 'not taken for a dialog')
    w.emitClosed()
    assert.ok(savedApp(rt, 'mail').d['desk-uuid-1'].w.length > 0)
})

test('a window first taken for a dialog that grows into a match is the app\'s window', () => {
    const rt = buildRuntime(savedLayouts({ mail: [{ c: 'Inbox - Mail', x: 100, y: 40, w: 1000, h: 650, o: null }] }))
    const w = prompt(rt, { caption: 'Mail' })
    assert.ok(rt.trackedRef()[w.internalId].dialog, 'precondition')
    w._setFrame({ x: 0, y: 0, width: 1000, height: 650 }) // the app sizes its window, and titles it
    w.minSize = { width: 400, height: 300 }
    w.caption = 'Inbox - Mail'
    w.emitCaptionChanged()
    assert.deepEqual([w.x, w.y], [100, 40], 'restored')
    assert.equal(rt.trackedRef()[w.internalId].dialog, null)
})

test('a dialog-sized window isn\'t saved over a layout of several windows either', () => {
    const rt = buildRuntime(savedLayouts({ mail: [
        { c: 'Inbox - Mail', x: 100, y: 40, w: 1000, h: 650, o: null },
        { c: 'Calendar - Mail', x: 300, y: 200, w: 1000, h: 650, o: null }] }))
    const dialog = prompt(rt)
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    rt.tick() // the user takes a while to type the password
    assert.equal(dialog._geometryWrites, 0)
    dialog.emitClosed()
    assert.deepEqual(savedApp(rt, 'mail').d['desk-uuid-1'].w.map((s) => s.c).sort(), ['Calendar - Mail', 'Inbox - Mail'])
})

test('with only a dialog open after the restore window, the main window gets the whole layout back', () => {
    const rt = buildRuntime()
    const left = onMonitor(rt, 'mail', 0, { x: 100, y: 100, width: 1000, height: 650 }, 'Inbox - Mail')
    const right = onMonitor(rt, 'mail', 1, { x: 2100, y: 150, width: 1000, height: 650 }, 'Calendar - Mail')
    closeAll(left, right)
    const dialog = prompt(rt)
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    rt.tick()
    const a = onMonitor(rt, 'mail', 0, { x: 0, y: 0, width: 900, height: 600 }, 'Inbox - Mail')
    const b = onMonitor(rt, 'mail', 0, { x: 0, y: 0, width: 900, height: 600 }, 'Calendar - Mail')
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    rt.tick() // matched by title, not size: applied when the set is complete
    assert.deepEqual([a.x, b.x], [100, 2100], 'a fresh start: each window back on its own monitor')
    assert.equal(dialog._geometryWrites, 0)
})

test('a dialog titled like its app is still a dialog', () => {
    const rt = buildRuntime(savedLayouts({ mail: [{ c: 'Mail', x: 100, y: 40, w: 1000, h: 650, o: null, max: 3 }] }))
    const dialog = prompt(rt, { caption: 'Mail' })
    assert.equal(dialog.maximizeMode, 0)
    assert.equal(dialog._geometryWrites, 0)
})

test('a dialog on a monitor doesn\'t keep the app\'s window opened there from its restore', () => {
    const rt = buildRuntime()
    const left = onMonitor(rt, 'mail', 0, { x: 100, y: 100, width: 1000, height: 650 }, 'Inbox - Mail')
    const right = onMonitor(rt, 'mail', 1, { x: 2100, y: 150, width: 1000, height: 650 }, 'Calendar - Mail')
    closeAll(left, right)
    const running = onMonitor(rt, 'mail', 1, { x: 2000, y: 0, width: 1000, height: 650 }, 'Calendar - Mail')
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    rt.tick() // running on HDMI-A-1
    const dialog = prompt(rt) // on DP-1, nothing restored there yet
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    rt.tick() // the restore it started for DP-1 runs out while the user types
    const again = onMonitor(rt, 'mail', 0, { x: 0, y: 0, width: 900, height: 600 }, 'Inbox - Mail')
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    rt.tick()
    assert.equal(running.x, 2100, 'precondition')
    assert.deepEqual([again.x, again.y], [100, 100], 'DP-1\'s part restored beside the dialog')
    assert.equal(dialog._geometryWrites, 0)
})

test('a window wrongly taken for a dialog that the user makes bigger is saved', () => {
    const rt = buildRuntime(savedLayouts({ mail: [{ c: 'Inbox - Mail', x: 100, y: 40, w: 1000, h: 650, o: null }] }))
    const w = prompt(rt, { caption: 'Notes' })
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    rt.tick() // its restore ran out: nothing else will look at it again
    assert.ok(rt.trackedRef()[w.internalId].dialog, 'precondition')
    w._emit('interactiveMoveResizeStarted')
    w._setFrame({ x: 50, y: 50, width: 900, height: 600 })
    assert.equal(rt.trackedRef()[w.internalId].dialog, null, 'the app\'s window after all')
    w.emitClosed()
    assert.ok(savedApp(rt, 'mail').d['desk-uuid-1'].w.some((s) => s.c === 'Notes' && s.w === 900))
})

test('a web app\'s prompt is judged only against the saves its fallback could give it', () => {
    // The browser's layout holds a small browser window and the web app's maximized one.
    const rt = buildRuntime(savedLayouts({ [CHROME]: [
        { c: 'Tiny - Google Chrome', x: 0, y: 0, w: 600, h: 300, o: null },
        { c: 'WhatsApp', x: 40, y: 40, w: 1600, h: 1000, o: null, max: 3 }] }))
    const w = makeWindow({ cls: CHROME, df: WHATSAPP, caption: 'WhatsApp', x: 700, y: 400, width: 426, height: 183 })
    w.minSize = { width: 425, height: 150 }
    rt.trackWindow(w)
    assert.equal(w.maximizeMode, 0, 'not given the web app\'s maximized save')
    assert.ok(rt.trackedRef()[w.internalId].dialog)
})

// --- Alike windows across logouts: closed together, they keep their places (1.4.5 review) ---

// Logs out (the script saves the open windows) and in, then opens `count` alike windows in the
// same order on `monitors` (output index per window); returns where each came back.
function logoutCycles(placesOf, monitors, cycles) {
    let rt = buildRuntime()
    let windows = monitors.map((m, i) => onMonitor(rt, 'term', m, placesOf[i], 'Term ' + (i + 1)))
    const seen = []
    for (let c = 0; c < cycles; c++) {
        rt.shutdown()
        rt = buildRuntime(rt.blobRef())
        windows = monitors.map((m, i) => onMonitor(rt, 'term', m, { x: 0, y: 0, width: placesOf[i].width, height: placesOf[i].height }, 'Term ' + (i + 1)))
        advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
        rt.tick()
        seen.push(windows.map((w) => [w.x, w.y]))
    }
    return seen
}

test('alike windows keep their places across logouts, on one monitor and on two', () => {
    const one = [{ x: 100, y: 100, width: 960, height: 635 }, { x: 500, y: 300, width: 960, height: 635 }]
    for (const s of logoutCycles(one, [0, 0], 4)) assert.deepEqual(s, [[100, 100], [500, 300]], 'one monitor')
    const two = [{ x: 100, y: 100, width: 960, height: 635 }, { x: 2100, y: 150, width: 960, height: 635 }]
    for (const s of logoutCycles(two, [0, 1], 4)) assert.deepEqual(s, [[100, 100], [2100, 150]], 'two monitors')
    const three = [two[0], two[1], { x: 600, y: 300, width: 960, height: 635 }]
    for (const s of logoutCycles(three, [0, 1, 0], 4)) assert.deepEqual(s, [[100, 100], [2100, 150], [600, 300]], 'three windows')
})

test('after a clock that ran ahead, close times still count real time: separate closes stay separate bursts', () => {
    const future = 1000000000 + 7200000
    const rt = buildRuntime(savedLayouts({ files: [{ c: 'Home', x: 2100, y: 150, w: 960, h: 635, o: null, ct: future }] }))
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    rt.tick()
    const first = makeWindow({ cls: 'other', caption: 'One' })
    rt.trackWindow(first)
    first.emitClosed()
    const ct = () => savedApp(rt, 'other').d['desk-uuid-1'].w[0].ct
    const one = ct()
    assert.ok(one > future, 'after the saved close')
    advanceClock(rt, 60000)
    const second = makeWindow({ cls: 'other', caption: 'Two' })
    rt.trackWindow(second)
    second.emitClosed()
    assert.equal(ct() - one, 60000, 'a minute apart, as they closed')
})

test('a fixed-size window asking for fullscreen still takes the one save left', () => {
    const rt = buildRuntime(savedLayouts({ player: [{ c: 'Library', x: 300, y: 200, w: 900, h: 600, o: null }] }))
    const w = makeWindow({ cls: 'player', caption: 'Movie', x: 0, y: 0, width: 1920, height: 1080 })
    w.resizeable = false
    w.fullScreen = true
    rt.trackWindow(w)
    assert.ok(rt.getLogs().some((l) => /restored window to saved state/.test(l)), rt.getLogs().join('\n'))
})

test('close times keep increasing across sessions, whatever the clock did', () => {
    // A save from a session whose clock ran ahead (before NTP corrected it).
    const future = 1000000000 + 7200000
    const rt = buildRuntime(savedLayouts({ files: [{ c: 'Home', x: 2100, y: 150, w: 960, h: 635, o: null, ct: future }] }))
    const w = onMonitor(rt, 'files', 0, { x: 100, y: 100, width: 960, height: 635 }, 'Doc')
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    rt.tick()
    w.emitClosed()
    const saves = savedApp(rt, 'files').d['desk-uuid-1'].w
    assert.ok(Math.max(...saves.filter((s) => s.c === 'Doc').map((s) => s.ct)) > future, 'closed later, so ranked later')
})

// ---- splash screens and startup prompts: a window handing over to the app's is not saved ----

const LO = 'org.libreoffice.LibreOffice'
// LibreOffice's splash: a fixed size, from another process than the app's window on a first start.
const splashWindow = (rt, fields = {}) => {
    const w = makeWindow({ cls: LO, caption: 'LibreOffice 26.8', x: 638, y: 422, width: 644, height: 235, ...fields })
    w.resizeable = false
    w.pid = fields.pid ?? 401431
    rt.trackWindow(w)
    return w
}
const appWindow = (rt, fields = {}) => {
    const w = makeWindow({ cls: LO, caption: 'Untitled 1 — LibreOffice Writer', x: 298, y: 165, width: 1324, height: 750, ...fields })
    w.pid = fields.pid ?? 401486
    rt.trackWindow(w)
    return w
}
const frameOf = (w) => [w.x, w.y, w.width, w.height]
// The splash's short life, then the app's window.
const handOver = (rt, from, open) => {
    advanceClock(rt, 120)
    from.emitClosed()
    advanceClock(rt, 700)
    return open()
}

test('a splash screen handing over to the app\'s window is not saved: the window opens at its own size', () => {
    const rt = buildRuntime()
    const writer = handOver(rt, splashWindow(rt), () => appWindow(rt))
    assert.equal(savedApp(rt, LO), undefined, 'the splash\'s save is undone')
    assert.ok(rt.getLogs().some((l) => /"LibreOffice 26\.8" handed over to a new window of the app/.test(l)))
    assert.deepEqual(frameOf(writer), [298, 165, 1324, 750])

    // The user places the window; next launch, the splash stays where it opens, and the window
    // is restored.
    advanceClock(rt, 60000)
    writer.emitMoveResizeStarted()
    writer._setFrame({ x: 100, y: 80, width: 1500, height: 900 })
    writer.emitClosed()
    advanceClock(rt, 60000)
    const splash = splashWindow(rt)
    assert.deepEqual(frameOf(splash), [638, 422, 644, 235], 'a fixed-size window takes no save by elimination')
    const again = handOver(rt, splash, () => appWindow(rt))
    assert.deepEqual(frameOf(again), [100, 80, 1500, 900])
    assert.deepEqual(savedApp(rt, LO).d['desk-uuid-1'].w.map((s) => [s.c, s.w]), [['Untitled 1 — LibreOffice Writer', 1500]])
})

test('a splash screen shared with LibreOffice\'s components (a rule names them) hands over by window class', () => {
    const rt = buildRuntime()
    handOver(rt, splashWindow(rt), () => appWindow(rt, { df: LO + '.writer' }))
    assert.equal(savedApp(rt, LO), undefined)
})

test('a startup prompt hands over to a window of its own process, not to the app opened again', () => {
    const prompt = (rt, pid) => {
        const w = makeWindow({ cls: 'mail', caption: 'Choose User Profile', x: 700, y: 300, width: 520, height: 400 })
        w.pid = pid
        rt.trackWindow(w)
        return w
    }
    const main = (rt, pid) => {
        const w = makeWindow({ cls: 'mail', caption: 'Inbox - Mail', x: 200, y: 100, width: 1400, height: 900 })
        w.pid = pid
        rt.trackWindow(w)
        return w
    }
    let rt = buildRuntime()
    handOver(rt, prompt(rt, 42), () => main(rt, 42))
    assert.equal(savedApp(rt, 'mail'), undefined, 'the same process: a hand-off')

    rt = buildRuntime()
    handOver(rt, prompt(rt, 42), () => main(rt, 43))
    assert.equal(savedApp(rt, 'mail').d['desk-uuid-1'].w[0].c, 'Choose User Profile', 'another process: the app opened again, kept')

    rt = buildRuntime()
    handOver(rt, prompt(rt, 0), () => main(rt, 0))
    assert.ok(savedApp(rt, 'mail'), 'a resizable window of an unknown process: kept')
})

test('a hand-off needs an untouched lone window, closed just before', () => {
    // Moved by the user.
    let rt = buildRuntime()
    let splash = splashWindow(rt)
    splash.emitMoveResizeStarted()
    splash._setFrame({ x: 10, y: 10, width: 644, height: 235 })
    handOver(rt, splash, () => appWindow(rt))
    assert.ok(savedApp(rt, LO), 'moved: kept')

    // Too late.
    rt = buildRuntime()
    splash = splashWindow(rt)
    advanceClock(rt, 120)
    splash.emitClosed()
    advanceClock(rt, Engine.HANDOFF_MS + 1)
    appWindow(rt)
    assert.ok(savedApp(rt, LO), 'too late: kept')

    // Closed with another window: the app quitting, not a hand-off.
    rt = buildRuntime()
    splash = splashWindow(rt)
    const other = appWindow(rt, { caption: 'Other' })
    advanceClock(rt, 120)
    other.emitClosed()
    handOver(rt, splash, () => appWindow(rt))
    assert.equal(savedApp(rt, LO).d['desk-uuid-1'].w.length, 2, 'closed together: kept')

    // On another desktop.
    rt = buildRuntime()
    handOver(rt, splashWindow(rt), () => appWindow(rt, { desktop: 2 }))
    assert.ok(savedApp(rt, LO).d['desk-uuid-1'], 'another desktop: kept')

    // Maximized by the user (no move or resize).
    rt = buildRuntime()
    const prompt = makeWindow({ cls: 'mail', caption: 'Choose User Profile', x: 700, y: 300, width: 520, height: 400 })
    prompt.pid = 42
    rt.trackWindow(prompt)
    prompt.setMaximize(true, true)
    handOver(rt, prompt, () => {
        const w = makeWindow({ cls: 'mail', caption: 'Inbox - Mail', x: 200, y: 100, width: 1400, height: 900 })
        w.pid = 42
        rt.trackWindow(w)
        return w
    })
    assert.equal(savedApp(rt, 'mail').d['desk-uuid-1'].w[0].max, 3, 'maximized: kept')

    // Moved without a drag (a shortcut, another script): not where it opened.
    rt = buildRuntime()
    splash = splashWindow(rt)
    splash._setFrame({ x: 10, y: 10, width: 644, height: 235 })
    handOver(rt, splash, () => appWindow(rt))
    assert.ok(savedApp(rt, LO), 'moved by a shortcut: kept')

    // A window opened before the close (moved here from another desktop): not handed over to.
    rt = buildRuntime()
    const earlier = appWindow(rt, { desktop: 2 })
    advanceClock(rt, 1000)
    splash = splashWindow(rt)
    advanceClock(rt, 120)
    splash.emitClosed()
    earlier._moveToDesktop(1)
    assert.ok(savedApp(rt, LO).d['desk-uuid-1'], 'an earlier window: kept')

    // Restored, then sent to another desktop and closed there.
    rt = buildRuntime(savedLayouts({ [LO]: [{ c: 'Untitled 1 — LibreOffice Writer', x: 100, y: 80, w: 1500, h: 900, o: null }] }))
    const sent = appWindow(rt)
    assert.deepEqual(frameOf(sent), [100, 80, 1500, 900], 'precondition: restored')
    sent._moveToDesktop(2)
    handOver(rt, sent, () => appWindow(rt, { desktop: 2 }))
    assert.ok(savedApp(rt, LO).d['desk-uuid-2'], 'sent to another desktop: kept')

    // The app has a window open on another desktop: it is running, not starting.
    rt = buildRuntime()
    appWindow(rt, { caption: 'Elsewhere', desktop: 2 })
    handOver(rt, splashWindow(rt), () => appWindow(rt))
    assert.ok(savedApp(rt, LO).d['desk-uuid-1'], 'running on another desktop: kept')

    // Closed after another window on its monitor, outside the burst: not the app's only window.
    rt = buildRuntime()
    const main = appWindow(rt, { caption: 'Main' })
    splash = splashWindow(rt)
    main.emitClosed()
    advanceClock(rt, 2000)
    handOver(rt, splash, () => appWindow(rt))
    assert.ok(savedApp(rt, LO).d['desk-uuid-1'], 'after another window: kept')

    // The app still has a window on another monitor: it is running, not starting.
    rt = buildRuntime()
    appWindow(rt, { caption: 'Left', x: 100, y: 100, outputIndex: 0 })
    handOver(rt, splashWindow(rt, { x: 2600, y: 400, outputIndex: 1 }), () => appWindow(rt, { x: 2200, y: 100, outputIndex: 1 }))
    assert.ok(savedApp(rt, LO).d['desk-uuid-1'].w.some((s) => s.c === 'LibreOffice 26.8'), 'app running: kept')
})

test('a startup prompt restored to the app\'s save hands over, and the app\'s layout comes back', () => {
    const W = { c: 'Inbox - Mail', x: 200, y: 100, w: 1400, h: 900, o: null }
    const rt = buildRuntime(savedLayouts({ mail: [W] }))
    const prompt = makeWindow({ cls: 'mail', caption: 'Choose User Profile', x: 700, y: 300, width: 800, height: 600 })
    prompt.pid = 42
    rt.trackWindow(prompt)
    assert.deepEqual(frameOf(prompt), [200, 100, 1400, 900], 'the only save, restored to the prompt (not dialog-sized)')
    const main = handOver(rt, prompt, () => {
        const w = makeWindow({ cls: 'mail', caption: 'Inbox - Mail', x: 0, y: 0, width: 1000, height: 700 })
        w.pid = 42
        rt.trackWindow(w)
        return w
    })
    assert.deepEqual(savedApp(rt, 'mail').d['desk-uuid-1'].w.map((s) => s.c), ['Inbox - Mail'], 'the layout from before')
    assert.deepEqual(frameOf(main), [200, 100, 1400, 900])
})

test('a fixed-size window near its save\'s size takes it as the one save left: its frame grew, not another window', () => {
    const rt = buildRuntime(savedLayouts({ calc: [{ c: 'Calculator', x: 300, y: 200, w: 400, h: 500, o: null }] }))
    const w = makeWindow({ cls: 'calc', caption: '12 + 30 = 42', x: 0, y: 0, width: 410, height: 530 })
    w.resizeable = false
    rt.trackWindow(w)
    assert.deepEqual([w.x, w.y], [300, 200])
})

// One window of an app reopened after its windows closed a minute apart on two monitors: it goes
// where the last one closed (#14), as long as close times count real time.
const reopenAfterTwoCloses = (rt) => {
    const right = onMonitor(rt, 'files', 1, { x: 2100, y: 150, width: 960, height: 635 }, 'Home 2')
    const left = onMonitor(rt, 'files', 0, { x: 100, y: 100, width: 960, height: 635 }, 'Home 1')
    advanceClock(rt, 60000)
    right.emitClosed()
    advanceClock(rt, 60000)
    left.emitClosed()
    advanceClock(rt, 60000)
    const again = onMonitor(rt, 'files', 0, { x: 0, y: 0, width: 960, height: 635 }, 'Home 3')
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    rt.tick()
    return [again.x, again.y]
}

test('a clock set back during the session starts a new burst: the window closed last still wins', () => {
    assert.deepEqual(reopenAfterTwoCloses(buildRuntime()), [100, 100], 'control')
    const rt = buildRuntime()
    const start = rt.nowRef()
    rt.setNow(start + 2 * 3600 * 1000) // ahead at login
    onMonitor(rt, 'other', 0, { x: 0, y: 0, width: 500, height: 500 }, 'X').emitClosed()
    rt.setNow(start + 60000) // NTP sets it back
    assert.deepEqual(reopenAfterTwoCloses(rt), [100, 100])
})

test('a window dragged out of its tile and back in is not untouched: no hand-off undoes its save', () => {
    const rt = buildRuntime()
    const layout = makeCustomRoot(outputs[0])
    fakeWorkspace._customRoots.set(outputs[0], layout)
    saveTiled(rt, 'doc', layout.tiles[1].tiles[0])
    advanceClock(rt, 60000)
    const w = reopen(rt, 'doc')
    w.pid = 7
    rt.tick()
    w._dragOut(600, 400)
    w._setFrame({ x: 600, y: 400, width: 1200, height: 800 })
    w._tileTo(layout.tiles[1].tiles[0])
    advanceClock(rt, 60000)
    w.emitClosed()
    advanceClock(rt, 500)
    const next = makeWindow({ cls: 'doc', caption: 'Other', x: 40, y: 40, width: 960, height: 1080 })
    next.pid = 7
    rt.trackWindow(next)
    const f = savedApp(rt, 'doc').d['desk-uuid-1'].w[0].f
    assert.deepEqual([f.x, f.y, f.w, f.h], [600, 400, 1200, 800])
})

// --- A splash or welcome screen without a title bar, beside the framed main window ---
// Measured on KWin 6.8.2. Kdenlive 26.08: a welcome screen "Kdenlive", 612x648, no title bar;
// "New Project…" opens the main window, framed and titled "Kdenlive" too, while it stays open.
// QGIS 3.28 (Flatpak): a splash "QGIS3", 640x306, no title bar, minimum 20x20; the main window
// opens framed 3 s later, and the splash closes 1 ms after.

const KDENLIVE = 'org.kde.kdenlive'
const MAIN_SAVE = { c: 'Untitled / HD 1080p 25 fps — Kdenlive', x: 150, y: 90, w: 1280, h: 756, o: null, fr: 1 }
const welcomeScreen = (rt) => {
    const w = makeWindow({ cls: KDENLIVE, caption: 'Kdenlive', x: 654, y: 216, width: 612, height: 648, titleBar: 0 })
    w.minSize = { width: 612, height: 648 }
    rt.trackWindow(w)
    return w
}
const kdenliveMain = (rt) => {
    const w = makeWindow({ cls: KDENLIVE, caption: 'Kdenlive', x: 320, y: 162, width: 1280, height: 756, titleBar: 36 })
    w.minSize = { width: 960, height: 663 }
    rt.trackWindow(w)
    return w
}

test('a welcome screen without a title bar stays as it opens, and the framed main window opened beside it is restored', () => {
    const rt = buildRuntime(savedLayouts({ [KDENLIVE]: [MAIN_SAVE] }))
    const welcome = welcomeScreen(rt)
    assert.deepEqual(frameOf(welcome), [654, 216, 612, 648], 'left as it opened')
    assert.ok(rt.getLogs().some((l) => l.includes('"Kdenlive" has no title bar, unlike the app\'s saved windows')))
    advanceClock(rt, 3000)
    const main = kdenliveMain(rt)
    assert.deepEqual(frameOf(main), [150, 90, 1280, 756], 'the main window restored')
    welcome.emitClosed()
    advanceClock(rt, 60000)
    main.emitMoveResizeStarted()
    main._setFrame({ x: 200, y: 120, width: 1300, height: 760 })
    main.emitClosed()
    assert.deepEqual(savedApp(rt, KDENLIVE).d['desk-uuid-1'].w.map((s) => [s.c, s.x, s.w, s.fr]), [['Kdenlive', 200, 1300, 1]],
        'only the main window saved, framed')
})

test('a welcome screen closing together with the main window (the app quitting) isn\'t saved', () => {
    const rt = buildRuntime(savedLayouts({ [KDENLIVE]: [MAIN_SAVE] }))
    const welcome = welcomeScreen(rt)
    const main = kdenliveMain(rt)
    advanceClock(rt, 60000)
    welcome.emitClosed()
    advanceClock(rt, 100)
    main.emitClosed()
    assert.deepEqual(savedApp(rt, KDENLIVE).d['desk-uuid-1'].w.map((s) => s.c), ['Kdenlive'], 'the main window only')
})

test('the welcome screen stays aside even when the main window was saved under the same title', () => {
    // Closed with only the app's name as its title: the welcome screen's title matches it fully.
    const rt = buildRuntime(savedLayouts({ [KDENLIVE]: [{ ...MAIN_SAVE, c: 'Kdenlive' }] }))
    const welcome = welcomeScreen(rt)
    assert.deepEqual(frameOf(welcome), [654, 216, 612, 648])
    assert.deepEqual(frameOf(kdenliveMain(rt)), [150, 90, 1280, 756])
})

test('a main window opened after the welcome screen\'s restore deadline is restored too: the welcome screen isn\'t the app', () => {
    const rt = buildRuntime(savedLayouts({ [KDENLIVE]: [MAIN_SAVE] }))
    const welcome = welcomeScreen(rt)
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 5000)
    rt.tick()
    welcome._setFrame({ x: 600, y: 200, width: 700, height: 680 }) // the app resizes it: still aside
    assert.deepEqual(frameOf(kdenliveMain(rt)), [150, 90, 1280, 756])
})

test('a welcome screen doesn\'t take the main window\'s maximized state; the main window does', () => {
    const rt = buildRuntime(savedLayouts({ [KDENLIVE]: [{ ...MAIN_SAVE, max: 3 }] }))
    const welcome = welcomeScreen(rt)
    assert.equal(welcome.maximizeMode, 0)
    assert.equal(kdenliveMain(rt).maximizeMode, 3)
})

test('a splash screen without a title bar (QGIS) keeps its size, and the main window opened beside it is restored', () => {
    const rt = buildRuntime(savedLayouts({ 'org.qgis.qgis': [{ c: 'Untitled Project — QGIS', x: 789, y: 152, w: 911, h: 741, o: null, fr: 1 }] }))
    const splash = makeWindow({ cls: 'org.qgis.qgis', caption: 'QGIS3', x: 640, y: 366, width: 640, height: 306, titleBar: 0 })
    splash.minSize = { width: 20, height: 20 }
    rt.trackWindow(splash)
    assert.deepEqual(frameOf(splash), [640, 366, 640, 306], 'its own size, where it opened')
    advanceClock(rt, 3000)
    const main = makeWindow({ cls: 'org.qgis.qgis', caption: 'QGIS - 3.28.9-Firenze (\'Firenze\')', x: 504, y: 148, width: 911, height: 741, titleBar: 33 })
    rt.trackWindow(main)
    advanceClock(rt, 1)
    splash.emitClosed()
    assert.deepEqual(frameOf(main), [789, 152, 911, 741])
})

test('an older save that doesn\'t record its title bar isn\'t given to a smaller splash without one; the main window is restored', () => {
    const rt = buildRuntime(savedLayouts({ 'org.qgis.qgis': [{ c: 'Untitled Project — QGIS', x: 789, y: 152, w: 911, h: 741, o: null }] }))
    const splash = makeWindow({ cls: 'org.qgis.qgis', caption: 'QGIS3', x: 640, y: 366, width: 640, height: 306, titleBar: 0 })
    rt.trackWindow(splash)
    assert.deepEqual(frameOf(splash), [640, 366, 640, 306], 'its own size, where it opened')
    advanceClock(rt, 3000)
    const main = makeWindow({ cls: 'org.qgis.qgis', caption: 'QGIS - 3.28.9-Firenze', x: 504, y: 148, width: 911, height: 741, titleBar: 33 })
    rt.trackWindow(main)
    assert.deepEqual(frameOf(main), [789, 152, 911, 741], 'restored the same launch')
    splash.emitClosed()
    advanceClock(rt, 60000)
    main.emitClosed()
    assert.equal(savedApp(rt, 'org.qgis.qgis').d['desk-uuid-1'].w.find((s) => s.c === 'QGIS - 3.28.9-Firenze').fr, 1, 'its save records the title bar')
})

test('a window of an app drawing its own title bar misses one restore from an older save, then its save records it', () => {
    const rt = buildRuntime(savedLayouts({ gtkapp: [{ c: 'notes.txt', x: 100, y: 100, w: 900, h: 700, o: null }] }))
    const w = makeWindow({ cls: 'gtkapp', caption: 'todo.md', x: 300, y: 200, width: 700, height: 500, titleBar: 0 })
    rt.trackWindow(w)
    assert.deepEqual([w.x, w.y], [300, 200], 'smaller, no title bar, nothing in common: left as it is')
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 60000)
    rt.tick()
    w.emitClosed()
    assert.equal(savedApp(rt, 'gtkapp').d['desk-uuid-1'].w.find((s) => s.c === 'todo.md').fr, 0, 'saved, recording no title bar')
})

test('a window without a title bar not smaller than an older save still takes it as the one save left', () => {
    const rt = buildRuntime(savedLayouts({ gtkapp: [{ c: 'notes.txt', x: 100, y: 100, w: 900, h: 700, o: null }] }))
    const w = makeWindow({ cls: 'gtkapp', caption: 'todo.md', x: 300, y: 200, width: 1000, height: 650, titleBar: 0 })
    rt.trackWindow(w)
    assert.deepEqual([w.x, w.y, w.width, w.height], [100, 100, 900, 700])
})

test('a window framed unlike the app\'s saves, placed by the user and closed alone, is the app\'s window: saved', () => {
    // Firefox after switching its title bar setting: its saves have one, the window none.
    const rt = buildRuntime(savedLayouts({ firefox: [{ c: 'Mozilla Firefox', x: 100, y: 100, w: 1200, h: 800, o: null, fr: 1 }] }))
    const w = makeWindow({ cls: 'firefox', caption: 'Mozilla Firefox', x: 300, y: 200, width: 1200, height: 800, titleBar: 0 })
    rt.trackWindow(w)
    assert.deepEqual([w.x, w.y], [300, 200], 'not restored from a save framed otherwise')
    advanceClock(rt, 60000)
    w.emitMoveResizeStarted()
    w._setFrame({ x: 50, y: 60, width: 1200, height: 800 })
    w.emitClosed()
    assert.equal(savedApp(rt, 'firefox').d['desk-uuid-1'].w.find((s) => s.x === 50).fr, 0)
})

test('windows of an app drawing its own title bars all match as before', () => {
    const rt = buildRuntime(savedLayouts({ gtkapp: [{ c: 'Files', x: 100, y: 100, w: 900, h: 600, o: null, fr: 0 }] }))
    const w = makeWindow({ cls: 'gtkapp', caption: 'Other', x: 0, y: 0, width: 700, height: 500, titleBar: 0 })
    rt.trackWindow(w)
    assert.deepEqual([w.x, w.y, w.width], [100, 100, 900], 'the only save left')
})

test('a window whose app asked to be maximized as it showed, with a save that isn\'t, comes back at its save', () => {
    const rt = buildRuntime(savedLayouts({ [KDENLIVE]: [MAIN_SAVE] }))
    const w = makeWindow({ cls: KDENLIVE, caption: 'Untitled / HD 1080p 25 fps — Kdenlive', x: 320, y: 162, width: 1280, height: 756, titleBar: 36 })
    w._pendingMaximize = 3 // Kdenlive closed maximized on another desktop: it maximizes itself
    rt.trackWindow(w)
    w._confirmPending()
    assert.equal(w.maximizeMode, 0)
    assert.deepEqual(frameOf(w), [150, 90, 1280, 756])
})

test('a window whose app asked to be maximized as it showed comes back maximized at full size', () => {
    // Kdenlive asks for it before KWin's first configure: the window shows as not maximized,
    // KWin has the request. Maximizing it again then changes nothing, and the normal geometry
    // written meanwhile would stay: maximized, at its normal size.
    const rt = buildRuntime(savedLayouts({ [KDENLIVE]: [{ ...MAIN_SAVE, max: 3 }] }))
    const w = makeWindow({ cls: KDENLIVE, caption: 'Kdenlive', x: 320, y: 162, width: 1280, height: 756, titleBar: 36 })
    w._pendingMaximize = 3
    rt.trackWindow(w)
    w._confirmPending()
    const a = fakeWorkspace.clientArea(3, w)
    assert.equal(w.maximizeMode, 3)
    assert.deepEqual(frameOf(w), [a.x, a.y, a.width, a.height], 'filling the screen')
    w._dragOutOfMaximize(500, 300)
    assert.deepEqual([w.width, w.height], [1280, 756], 'its normal size to return to')
})

test('a window closed maximized keeps the title bar seen before, though KWin hides it while maximized', () => {
    // Breeze's "hide title bars of maximized windows": maximized, the frame is the client area.
    const rt = buildRuntime()
    const w = makeWindow({ cls: 'framedapp', caption: 'Doc', x: 100, y: 100, width: 900, height: 600, titleBar: 30 })
    rt.trackWindow(w)
    w._titleBar = 0
    w.setMaximize(true, true)
    advanceClock(rt, 60000)
    w.emitClosed()
    const save = savedApp(rt, 'framedapp').d['desk-uuid-1'].w[0]
    assert.deepEqual([save.max, save.fr], [3, 1])
})

// --- Precision (review): where a restored window lands ---

// Runs `fn` with another screen setup, putting the shared fake back afterwards.
function withScreens(screens, fn) {
    const saved = { screens: fakeWorkspace.screens, virtual: fakeWorkspace.virtualScreenGeometry }
    const set = (list) => {
        fakeWorkspace.screens = list
        const x0 = Math.min(...list.map((o) => o.x)), y0 = Math.min(...list.map((o) => o.y))
        const x1 = Math.max(...list.map((o) => o.x + o.width)), y1 = Math.max(...list.map((o) => o.y + o.height))
        fakeWorkspace.virtualScreenGeometry = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 }
    }
    try {
        set(screens)
        return fn(set)
    } finally {
        fakeWorkspace.screens = saved.screens
        fakeWorkspace.virtualScreenGeometry = saved.virtual
    }
}
const outputAt = (x, y) => fakeWorkspace.screens.find((o) => x >= o.x && x < o.x + o.width && y >= o.y && y < o.y + o.height) || null

test('at the deadline, a save with the window\'s exact title beats one with only its size', () => {
    const rt = buildRuntime()
    const a = onMonitor(rt, 'okular', 0, { x: 100, y: 50, width: 900, height: 1000 }, 'Thesis.pdf — Okular')
    const b = onMonitor(rt, 'okular', 1, { x: 2050, y: 0, width: 1200, height: 1000 }, 'Invoice.pdf — Okular')
    a.emitClosed()
    b.emitClosed()
    const rt2 = buildRuntime(rt.blobRef())
    // The app opens every window at the size of its last closed one (KConfig "last window size").
    const w = onMonitor(rt2, 'okular', 0, { x: 0, y: 0, width: 1200, height: 1000 }, 'Thesis.pdf — Okular')
    advanceClock(rt2, Engine.RESTORE_TIMEOUT_MS + 1)
    rt2.tick()
    assert.deepEqual([w.x, w.y, w.width, w.height], [100, 50, 900, 1000], 'Thesis back at its own place and size')
})

test('a window maximized one way keeps the user\'s moves and resizes the other way', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: 'app', caption: 'App', x: 100, y: 200, width: 800, height: 600 })
    rt.trackWindow(w)
    w.setMaximize(true, false)
    w._setFrame({ x: 100, y: 0, width: 800, height: 1080 })
    // KWin keeps vertical maximize through a horizontal move or resize (Window::updateInteractiveMoveResize).
    w.emitMoveResizeStarted()
    w._setFrame({ x: 1000, y: 0, width: 700, height: 1080 })
    w.emitClosed()
    const [s] = savedApp(rt, 'app').w
    assert.deepEqual([s.x, s.w, s.max], [1000, 700, 1])
})

test('a monitor that got smaller (resolution, scale) keeps its window on it', () => {
    const big = makeOutput('DP-1', 'SER-1', 0, 0, 2560, 1440)
    const right = makeOutput('HDMI-A-1', 'SER-2', 2560, 0, 1920, 1080)
    withScreens([big, right], (set) => {
        const rt = buildRuntime()
        const w = makeWindow({ cls: 'app', caption: 'App', x: 1800, y: 200, width: 700, height: 800 })
        w._output = big
        rt.trackWindow(w)
        w.emitClosed()
        // Same monitor, now at 125%: 2048 logical; KWin keeps the outputs adjacent.
        const small = makeOutput('DP-1', 'SER-1', 0, 0, 2048, 1152)
        const right2 = makeOutput('HDMI-A-1', 'SER-2', 2048, 0, 1920, 1080)
        set([small, right2])
        const rt2 = buildRuntime(rt.blobRef())
        const w2 = makeWindow({ cls: 'app', caption: 'App', x: 10, y: 10, width: 1000, height: 800 })
        w2._output = small
        rt2.trackWindow(w2)
        const center = outputAt(w2.x + w2.width / 2, w2.y + w2.height / 2)
        assert.equal(center && center.name, 'DP-1', 'restored at ' + [w2.x, w2.y, w2.width, w2.height] + ': not on its saved monitor')
    })
})

test('a maximized window KWin sent to a smaller monitor reopens maximized on that monitor', () => {
    const small = makeOutput('HDMI-A-1', 'SER-2', 0, 0, 1280, 1024)
    const big = makeOutput('DP-1', 'SER-1', 1280, 0, 2560, 1440)
    withScreens([small, big], () => {
        const rt = buildRuntime()
        const w = makeWindow({ cls: 'app', caption: 'App', x: 1280 + 1500, y: 200, width: 1000, height: 800 })
        w._output = big
        rt.trackWindow(w)
        w.setMaximize(true, true)
        // Meta+Shift+Left: KWin keeps it maximized on the other monitor.
        w._moveToOutput(small, { x: 0, y: 0, width: 1280, height: 1024 })
        w.emitClosed()
        const rt2 = buildRuntime(rt.blobRef())
        const w2 = makeWindow({ cls: 'app', caption: 'App', x: 10, y: 10, width: 1000, height: 800 })
        w2._output = small
        rt2.trackWindow(w2)
        assert.equal(w2.maximizeMode, 3)
        // KWin maximizes on moveResizeOutput: the output under the centre of the rect just written.
        const r = w2._maxRestore
        const on = outputAt(r.x + r.width / 2, r.y + r.height / 2)
        assert.equal(on && on.name, 'HDMI-A-1', 'normal geometry ' + [r.x, r.y, r.width, r.height] + ' is centred on ' + (on && on.name))
    })
})

test('a window with a maximum client size comes back at its saved frame size', () => {
    const rt = buildRuntime()
    const a = makeWindow({ cls: 'app', caption: 'App', x: 100, y: 50, width: 700, height: 630 })
    a.maxSize = { width: 2000, height: 600 } // client size (KWin's maxSize); frame = client + 30 px title bar
    rt.trackWindow(a)
    a.emitClosed()
    const rt2 = buildRuntime(rt.blobRef())
    const w = makeWindow({ cls: 'app', caption: 'App', x: 300, y: 300, width: 500, height: 400 })
    w.maxSize = { width: 2000, height: 600 }
    rt2.trackWindow(w)
    assert.equal(w.height, 630, 'frame height written: ' + w.height)
})

test('a window saved at the top of a monitor that now has a top panel keeps its title bar reachable', () => {
    const rt = buildRuntime()
    const a = makeWindow({ cls: 'app', caption: 'App', x: 200, y: 0, width: 900, height: 700 })
    rt.trackWindow(a)
    a.emitClosed()
    const clientArea = fakeWorkspace.clientArea
    // The user moved the panel from the bottom to the top (44 px).
    fakeWorkspace.clientArea = function (option, target) {
        const r = clientArea.call(this, option, target)
        return r.x === 0 ? { x: r.x, y: r.y + 44, width: r.width, height: r.height - 44 } : r
    }
    try {
        const rt2 = buildRuntime(rt.blobRef())
        const w = makeWindow({ cls: 'app', caption: 'App', x: 300, y: 300, width: 900, height: 700 })
        rt2.trackWindow(w)
        assert.ok(w.y >= 44, 'title bar under the panel at y=' + w.y)
    } finally {
        fakeWorkspace.clientArea = clientArea
    }
})

test('a window framed unlike the app\'s saves that closes as the app\'s only window is its window: saved, without a drag', () => {
    // Firefox after switching to its own title bar, only maximized and closed by the user.
    const rt = buildRuntime(savedLayouts({ firefox: [{ c: 'Mozilla Firefox', x: 100, y: 100, w: 1200, h: 800, o: null, fr: 1 }] }))
    const w = makeWindow({ cls: 'firefox', caption: 'Mozilla Firefox', x: 300, y: 200, width: 1200, height: 800, titleBar: 0 })
    rt.trackWindow(w)
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    rt.tick()
    w.emitClosed()
    assert.ok(savedApp(rt, 'firefox').d['desk-uuid-1'].w.some((s) => s.x === 300 && s.fr === 0), 'saved, recording no title bar')
})

test('a title bar KWin turns off itself (borderless maximized, no-titlebar rule) isn\'t recorded as none', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: 'framedapp', caption: 'Doc', x: 100, y: 100, width: 900, height: 600 })
    rt.trackWindow(w)
    // Borderless maximized windows: KWin drops the decoration before the app confirms the maximize.
    w.noBorder = true
    w._titleBar = 0
    w._setFrame({ x: 100, y: 100, width: 900, height: 570 })
    w.setMaximize(true, true)
    advanceClock(rt, 60000)
    w.emitClosed()
    assert.equal(savedApp(rt, 'framedapp').d['desk-uuid-1'].w[0].fr, 1)
})

test('a fixed-size window fitted to a smaller monitor keeps its size', () => {
    const big = makeOutput('DP-1', 'SER-1', 0, 0, 2560, 1440)
    const right = makeOutput('HDMI-A-1', 'SER-2', 2560, 0, 1920, 1080)
    withScreens([big, right], (set) => {
        const rt = buildRuntime()
        const w = makeWindow({ cls: 'fixed', caption: 'Calc', x: 1800, y: 200, width: 1400, height: 900 })
        w._output = big
        rt.trackWindow(w)
        w.emitClosed()
        const small = makeOutput('DP-1', 'SER-1', 0, 0, 1280, 1024)
        set([small, makeOutput('HDMI-A-1', 'SER-2', 1280, 0, 1920, 1080)])
        const rt2 = buildRuntime(rt.blobRef())
        const w2 = makeWindow({ cls: 'fixed', caption: 'Calc', x: 0, y: 0, width: 1400, height: 900 })
        w2.resizeable = false
        w2._output = small
        rt2.trackWindow(w2)
        assert.deepEqual([w2.width, w2.height], [1400, 900], 'its size: it can\'t be resized')
    })
})

test('a maximum size of 0 is no limit', () => {
    const rt = buildRuntime(savedLayouts({ app: [{ c: 'App', x: 100, y: 50, w: 900, h: 700, o: null }] }))
    const w = makeWindow({ cls: 'app', caption: 'App', x: 300, y: 300, width: 500, height: 400 })
    w.maxSize = { width: 0, height: 0 }
    rt.trackWindow(w)
    assert.deepEqual([w.width, w.height], [900, 700])
})

test('a window an app opens maximized one way stays so when restored from a save that isn\'t', () => {
    const rt = buildRuntime(savedLayouts({ app: [{ c: 'App', x: 100, y: 50, w: 900, h: 700, o: null }] }))
    const w = makeWindow({ cls: 'app', caption: 'App', x: 300, y: 0, width: 900, height: 1080 })
    w.maximizeMode = 1
    rt.trackWindow(w)
    assert.equal(w.maximizeMode, 1)
})

test('a window maximized one way and moved to another monitor keeps a free geometry on its own monitor', () => {
    const left = makeOutput('DP-1', 'SER-1', 0, 0, 1920, 1080)
    const right = makeOutput('HDMI-A-1', 'SER-2', 1920, 300, 1920, 1080)
    withScreens([left, right], () => {
        const rt = buildRuntime()
        const w = makeWindow({ cls: 'app', caption: 'App', x: 100, y: 200, width: 800, height: 600 })
        w._output = left
        rt.trackWindow(w)
        w.setMaximize(true, false)
        w._moveToOutput(right, { x: 2100, y: 300, width: 800, height: 1080 })
        w.emitClosed()
        const [s] = savedApp(rt, 'app').w
        assert.ok(s.o.y >= 0, 'not above its monitor: ' + s.o.y)
    })
})

// --- Title bars and KWin's event order (debugging pass): the frame changes before the state ---

test('a window that went fullscreen and back keeps its title bar recorded, and is restored', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: 'gwenview', caption: 'Gwenview', x: 200, y: 150, width: 1000, height: 700 })
    rt.trackWindow(w)
    advanceClock(rt, 5000)
    // F11: decoration None (preferredDecorationMode: requested fullscreen), frame = screen, then state.
    w._titleBar = 0
    w._setFrame({ x: 0, y: 0, width: 1920, height: 1080 })
    w.fullScreen = true
    advanceClock(rt, 5000)
    // F11 again: decoration back with the normal frame while fullScreen is still true, then state.
    w._titleBar = 30
    w._setFrame({ x: 200, y: 150, width: 1000, height: 700 })
    w.fullScreen = false
    advanceClock(rt, 5000)
    w.emitClosed()
    const save = savedApp(rt, 'gwenview').d['desk-uuid-1'].w[0]
    const rt2 = buildRuntime(rt.blobRef())
    const w2 = makeWindow({ cls: 'gwenview', caption: 'Gwenview', x: 500, y: 300, width: 1000, height: 700 })
    rt2.trackWindow(w2)
    assert.deepEqual(frameOf(w2), [200, 150, 1000, 700], 'not restored; save fr=' + save.fr + '; ' + rt2.getLogs().filter((l) => l.includes('title bar')).join(' | '))
})

test('a window closed maximized with borderless maximized windows comes back maximized', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: 'kate', caption: 'Kate', x: 200, y: 150, width: 1000, height: 700 })
    rt.trackWindow(w)
    advanceClock(rt, 5000)
    // Maximize button: setNoBorder(true) at request; the commit applies no decoration and the full
    // frame, then the maximized state is acknowledged.
    w._titleBar = 0
    w._setFrame({ x: 0, y: 0, width: 1920, height: 1080 })
    w.maximizeMode = 3
    advanceClock(rt, 60000)
    w.emitClosed()
    const save = savedApp(rt, 'kate').d['desk-uuid-1'].w[0]
    const rt2 = buildRuntime(rt.blobRef())
    const w2 = makeWindow({ cls: 'kate', caption: 'Kate', x: 500, y: 300, width: 1000, height: 700 })
    rt2.trackWindow(w2)
    assert.equal(w2.maximizeMode, 3, 'not maximized; save fr=' + save.fr + ' max=' + save.max)
})

test('a second framed window, beyond the layout\'s framed saves, is saved when it closes', () => {
    // Layout: the main window (title bar) and a frameless one closed with it (a PiP, a welcome
    // screen the user had moved).
    const rt = buildRuntime(savedLayouts({ firefox: [
        { c: 'Inbox — Mozilla Firefox', x: 100, y: 100, w: 1200, h: 800, o: null, fr: 1 },
        { c: 'Picture-in-Picture', x: 1500, y: 700, w: 400, h: 225, o: null, fr: 0 }
    ] }))
    const a = makeWindow({ cls: 'firefox', caption: 'Inbox — Mozilla Firefox', x: 300, y: 200, width: 1200, height: 800 })
    rt.trackWindow(a)
    const b = makeWindow({ cls: 'firefox', caption: 'News — Mozilla Firefox', x: 350, y: 250, width: 1000, height: 700 })
    rt.trackWindow(b)
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    rt.tick()
    advanceClock(rt, 60000)
    b.emitClosed() // the app quitting: the second window first, beside the first
    advanceClock(rt, 100)
    a.emitClosed()
    const saves = savedApp(rt, 'firefox').d['desk-uuid-1'].w
    assert.ok(saves.some((s) => s.c === 'News — Mozilla Firefox'), 'second window not saved: ' + JSON.stringify(saves.map((s) => s.c)) +
        ' | ' + rt.getLogs().filter((l) => l.includes('title bar')).join(' | '))
})

test('a welcome screen the user moved stays aside: the main window opened after the deadline is restored', () => {
    const rt = buildRuntime(savedLayouts({ [KDENLIVE]: [MAIN_SAVE] }))
    const welcome = welcomeScreen(rt)
    advanceClock(rt, 2000)
    welcome.emitMoveResizeStarted() // Alt+drag, or the app's own drag area (startSystemMove)
    welcome._setFrame({ x: 100, y: 100, width: 612, height: 648 })
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 5000) // browsing recent projects
    rt.tick()
    const main = kdenliveMain(rt)
    assert.deepEqual(frameOf(main), [150, 90, 1280, 756])
})

test('an app given a "no titlebar" rule keeps where the user put its window', () => {
    const rt = buildRuntime(savedLayouts({ konsole: [{ c: 'Konsole', x: 100, y: 100, w: 900, h: 600, o: null, fr: 1 }] }))
    const w = makeWindow({ cls: 'konsole', caption: 'Konsole', x: 300, y: 200, width: 900, height: 600, titleBar: 0 })
    w.noBorder = true // the rule: KWin's decoration policy None
    rt.trackWindow(w)
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    rt.tick()
    w._moveToOutput(outputs[1], { x: 2100, y: 200, width: 900, height: 600 }) // Window to Next Screen
    advanceClock(rt, 60000)
    w.emitClosed()
    const rt2 = buildRuntime(rt.blobRef())
    const w2 = makeWindow({ cls: 'konsole', caption: 'Konsole', x: 300, y: 200, width: 900, height: 600, titleBar: 0 })
    w2.noBorder = true
    rt2.trackWindow(w2)
    assert.deepEqual(frameOf(w2), [2100, 200, 900, 600])
})

// --- Desktops not remembered separately (the default): one layout per app, shared ---

const shared = (blob = '{}') => buildRuntime(blob, { perDesktop: false })
const onDesktop = (rt, desktop, geometry, caption = 'Notes', outputIndex = 0) => {
    const w = makeWindow({ cls: 'notes', caption, desktop, outputIndex, ...geometry })
    rt.trackWindow(w)
    return w
}

test('shared layouts: a window placed on one desktop comes back on another', () => {
    const rt = shared()
    onDesktop(rt, 1, { x: 100, y: 100, width: 900, height: 600 }).emitClosed()
    const w = onDesktop(rt, 2, { x: 400, y: 300, width: 700, height: 500 })
    assert.deepEqual(frameOf(w), [100, 100, 900, 600])
    assert.deepEqual(Object.keys(savedApp(rt, 'notes').d), ['shared'], 'one layout, shared')
})

test('shared layouts: a window opening on another desktop while the app runs on the first is restored', () => {
    const rt = shared()
    onDesktop(rt, 1, { x: 100, y: 100, width: 900, height: 600 }).emitClosed()
    onDesktop(rt, 1, { x: 0, y: 0, width: 900, height: 600 }) // running on desktop 1
    const w = onDesktop(rt, 2, { x: 400, y: 300, width: 900, height: 600 })
    assert.deepEqual(frameOf(w), [100, 100, 900, 600])
})

test('shared layouts: a close on any desktop is the layout every desktop restores', () => {
    const rt = shared()
    onDesktop(rt, 1, { x: 100, y: 100, width: 900, height: 600 }).emitClosed()
    const w = onDesktop(rt, 2, { x: 0, y: 0, width: 900, height: 600 })
    advanceClock(rt, 60000)
    w.emitMoveResizeStarted()
    w._setFrame({ x: 600, y: 200, width: 800, height: 500 })
    w.emitClosed()
    assert.deepEqual(frameOf(onDesktop(rt, 1, { x: 0, y: 0, width: 900, height: 600 })), [600, 200, 800, 500])
})

test('shared layouts: data saved per desktop restores at once from the latest layout', () => {
    const blob = JSON.stringify({ version: 2, apps: { notes: { t: 1000000000,
        w: [{ c: 'Notes', x: 321, y: 123, w: 900, h: 600, o: null }],
        d: { 'desk-uuid-1': { t: 999000000, w: [{ c: 'Notes', x: 10, y: 10, w: 500, h: 400, o: null }] },
             'desk-uuid-2': { t: 1000000000, w: [{ c: 'Notes', x: 321, y: 123, w: 900, h: 600, o: null }] } } } } })
    const rt = shared(blob)
    assert.deepEqual(frameOf(onDesktop(rt, 3, { x: 0, y: 0, width: 700, height: 500 })), [321, 123, 900, 600], 'the latest, from any desktop')
    const rt2 = shared(blob)
    assert.deepEqual(frameOf(onDesktop(rt2, 1, { x: 0, y: 0, width: 700, height: 500 })), [321, 123, 900, 600], 'not desktop 1\'s own, older layout')
})

test('shared layouts: the first close after switching keeps the other monitor\'s part of the latest layout', () => {
    const out = (n, x) => ({ x, y: 100, s: n === 'DP-1' ? 'SER-1' : 'SER-2', n })
    const blob = JSON.stringify({ version: 2, apps: { notes: { t: 1000000000,
        w: [{ c: 'Left', x: 100, y: 100, w: 800, h: 600, o: out('DP-1', 100) }, { c: 'Right', x: 2100, y: 100, w: 800, h: 600, o: out('HDMI-A-1', 180) }],
        d: { 'desk-uuid-2': { t: 1000000000, w: [{ c: 'Left', x: 100, y: 100, w: 800, h: 600, o: out('DP-1', 100) }, { c: 'Right', x: 2100, y: 100, w: 800, h: 600, o: out('HDMI-A-1', 180) }] } } } } })
    const rt = shared(blob)
    const w = onDesktop(rt, 1, { x: 0, y: 0, width: 800, height: 600 }, 'Left', 0)
    advanceClock(rt, 60000)
    w.emitClosed()
    const saves = savedApp(rt, 'notes').d.shared.w.map((s) => s.c).sort()
    assert.deepEqual(saves, ['Left', 'Right'], 'the other monitor\'s window is still saved')
})

test('shared layouts: monitors stay independent, whichever desktop closes', () => {
    const rt = shared()
    const left = onDesktop(rt, 1, { x: 100, y: 100, width: 800, height: 600 }, 'Left', 0)
    const right = onDesktop(rt, 1, { x: 2100, y: 150, width: 900, height: 600 }, 'Right', 1)
    left.emitClosed()
    right.emitClosed()
    // On desktop 2, only the left monitor's window is opened and moved, then closed.
    const w = onDesktop(rt, 2, { x: 0, y: 0, width: 800, height: 600 }, 'Left', 0)
    advanceClock(rt, 60000)
    w.emitMoveResizeStarted()
    w._setFrame({ x: 300, y: 200, width: 800, height: 600 })
    w.emitClosed()
    const saves = savedApp(rt, 'notes').d.shared.w.map((s) => [s.c, s.o.n, s.x]).sort()
    assert.deepEqual(saves, [['Left', 'DP-1', 300], ['Right', 'HDMI-A-1', 2100]], 'the other monitor keeps its part')
})

test('shared layouts: a splash handing over is undone in the shared layout', () => {
    const rt = shared()
    const splash = makeWindow({ cls: LO, caption: 'LibreOffice 26.8', x: 638, y: 422, width: 644, height: 235, desktop: 2 })
    splash.resizeable = false
    splash.pid = 1
    rt.trackWindow(splash)
    advanceClock(rt, 120)
    splash.emitClosed()
    advanceClock(rt, 700)
    const main = makeWindow({ cls: LO, caption: 'Untitled 1 — LibreOffice Writer', x: 298, y: 165, width: 1324, height: 750, desktop: 2 })
    main.pid = 2
    rt.trackWindow(main)
    assert.equal(savedApp(rt, LO), undefined)
})

test('shared layouts: a logout keeps the windows of every desktop', () => {
    const rt = shared()
    onDesktop(rt, 1, { x: 10, y: 10, width: 800, height: 600 }, 'One')
    onDesktop(rt, 1, { x: 300, y: 300, width: 800, height: 600 }, 'Two')
    onDesktop(rt, 2, { x: 900, y: 10, width: 700, height: 500 }, 'Three')
    rt.shutdown()
    assert.deepEqual(savedApp(rt, 'notes').d.shared.w.map((s) => s.c).sort(), ['One', 'Three', 'Two'])
})

test('shared layouts: a later close replaces the monitor\'s part, whichever desktop its windows were on', () => {
    const rt = shared()
    const one = onDesktop(rt, 1, { x: 10, y: 10, width: 800, height: 600 }, 'One')
    const three = onDesktop(rt, 2, { x: 900, y: 10, width: 700, height: 500 }, 'Three')
    one.emitClosed()
    three.emitClosed()
    assert.deepEqual(savedApp(rt, 'notes').d.shared.w.map((s) => s.c).sort(), ['One', 'Three'], 'closed together')
    advanceClock(rt, 60000)
    const again = onDesktop(rt, 1, { x: 0, y: 0, width: 800, height: 600 }, 'One')
    advanceClock(rt, 60000)
    again.emitClosed()
    assert.deepEqual(savedApp(rt, 'notes').d.shared.w.map((s) => s.c), ['One'])
})

test('a desktop\'s first close keeps the other monitor\'s part of the layout it borrowed', () => {
    const rt = buildRuntime()
    const left = makeWindow({ cls: 'notes', caption: 'Left', desktop: 1, outputIndex: 0, x: 100, y: 100, width: 800, height: 600 })
    const right = makeWindow({ cls: 'notes', caption: 'Right', desktop: 1, outputIndex: 1, x: 2100, y: 150, width: 900, height: 600 })
    rt.trackWindow(left)
    rt.trackWindow(right)
    left.emitClosed()
    right.emitClosed()
    advanceClock(rt, 60000)
    const w = makeWindow({ cls: 'notes', caption: 'Left', desktop: 3, outputIndex: 0, x: 0, y: 0, width: 800, height: 600 })
    rt.trackWindow(w)
    assert.deepEqual(frameOf(w), [100, 100, 800, 600], 'borrowed')
    advanceClock(rt, 60000)
    w.emitClosed()
    const app = savedApp(rt, 'notes')
    assert.deepEqual(app.d['desk-uuid-3'].w.map((s) => s.c).sort(), ['Left', 'Right'], 'desktop 3 keeps the other monitor\'s part')
    assert.deepEqual(app.w.map((s) => s.c).sort(), ['Left', 'Right'], 'so does the latest layout')
})

test('switching to shared layouts and back keeps the all-desktops windows\' own layout', () => {
    const rt = buildRuntime()
    saveOn(rt, 'player', 'all', { x: 1500, y: 800, width: 400, height: 250 })
    advanceClock(rt, 60000)
    saveOn(rt, 'player', 1, { x: 10, y: 10, width: 640, height: 480 })
    const sharedRt = shared(rt.blobRef())
    sharedRt.shutdown()
    const back = buildRuntime(sharedRt.blobRef())
    const w = makeWindow({ cls: 'player', caption: 'Doc', desktop: 'all', x: 0, y: 0, width: 640, height: 480 })
    back.trackWindow(w)
    assert.deepEqual([w.x, w.width], [1500, 400])
})

test('a logout keeps each desktop\'s layout to its own windows, on every monitor', () => {
    const rt = buildRuntime()
    rt.trackWindow(makeWindow({ cls: 'notes', caption: 'Left', desktop: 1, outputIndex: 0, x: 100, y: 100, width: 800, height: 600 }))
    rt.trackWindow(makeWindow({ cls: 'notes', caption: 'Right', desktop: 1, outputIndex: 1, x: 2100, y: 150, width: 900, height: 600 }))
    rt.trackWindow(makeWindow({ cls: 'notes', caption: 'Two', desktop: 2, outputIndex: 1, x: 2300, y: 300, width: 800, height: 500 }))
    rt.shutdown()
    const d = savedApp(rt, 'notes').d
    assert.deepEqual(d['desk-uuid-1'].w.map((s) => s.c).sort(), ['Left', 'Right'])
    assert.deepEqual(d['desk-uuid-2'].w.map((s) => s.c), ['Two'], 'not desktop 1\'s windows, closed just before')
})

test('shared layouts: a quick reopen, move and close replaces the window\'s earlier close', () => {
    const rt = shared()
    onDesktop(rt, 1, { x: 100, y: 100, width: 900, height: 600 }).emitClosed()
    advanceClock(rt, 400)
    const w = onDesktop(rt, 1, { x: 0, y: 0, width: 900, height: 600 })
    assert.deepEqual(frameOf(w), [100, 100, 900, 600])
    w.emitMoveResizeStarted()
    w._setFrame({ x: 600, y: 300, width: 900, height: 600 })
    advanceClock(rt, 400)
    w.emitClosed()
    assert.deepEqual(savedApp(rt, 'notes').d.shared.w.map((s) => s.x), [600])
})

// --- Back to the tile after a maximize ---

const FREE = { x: 300, y: 200, width: 1000, height: 650 }
// A window at FREE, then put into DP-1's left quick tile (960x1080).
function tiledLeft(rt, fields = {}) {
    const w = makeWindow({ cls: 'app', caption: 'Doc', ...FREE, ...fields })
    rt.trackWindow(w)
    const left = quickRootOf(outputs[0]).tiles[0]
    w._tileTo(left)
    return { w, left, entry: rt.trackedRef()[w.internalId] }
}

test('maximized from a quick tile, restored: back in the tile, floating size kept for a drag out', () => {
    const rt = buildRuntime()
    const { w, left } = tiledLeft(rt)
    w.setMaximize(true, true)
    rt.flushLater()
    assert.deepEqual(w._maxRestore, left.absoluteGeometry, 'KWin restores to the tile')
    w.setMaximize(false, false)
    rt.flushLater()
    assert.equal(w.tile, left)
    assert.deepEqual(w._restoreGeometry, FREE, 'the floating geometry, for a drag out')
    assert.ok(rt.getLogs().some((l) => l.includes('back into its tile after a maximize')))
    w._dragOut(500, 300)
    assert.deepEqual([w.width, w.height], [1000, 650])
})

test('the swap happens only after the maximize is confirmed, and the re-tile before the restore is confirmed', () => {
    const rt = buildRuntime()
    const { w, left } = tiledLeft(rt)
    w._async = true
    w._asyncMaximize = true
    w.setMaximize(true, true)
    rt.flushLater()
    assert.equal(w._maximizeCalls, 1, 'nothing before the app confirmed the maximize')
    w._confirmPending()
    w._commit()
    assert.equal(w._maximizeCalls, 1, 'nothing from inside KWin\'s signal')
    rt.flushLater()
    assert.equal(w._maximizeCalls, 3, 'the swap: restore, then maximize again')
    assert.deepEqual(w._maxRestore, left.absoluteGeometry)
    w._confirmPending()
    w._commit()
    assert.equal(w.maximizeMode, 3, 'still maximized for the app')
    w.setMaximize(false, false)
    rt.flushLater()
    assert.equal(w.maximizeMode, 3, 'precondition: the app has not confirmed the restore yet')
    assert.equal(w.tile, left, 'back in the tile before the app confirms the restore')
    assert.deepEqual(w._restoreGeometry, FREE)
    w._confirmPending()
    w._commit()
    assert.equal(w.maximizeMode, 0)
    assert.equal(w.tile, left)
})

test('dragged down while maximized from a tile: floating size, not tiled', () => {
    const rt = buildRuntime()
    const { w, entry } = tiledLeft(rt)
    w.setMaximize(true, true)
    rt.flushLater()
    w._dragOutOfMaximize(800, 400, () => rt.flushLater())
    assert.deepEqual([w.width, w.height], [1000, 650])
    assert.equal(w.tile, null)
    assert.equal(entry.maxTile, null)
    rt.flushLater()
    assert.equal(w.tile, null, 'not re-tiled afterwards either')
})

test('a fast drag un-maximizes before the swap-back runs: no re-maximize, floating size', () => {
    const rt = buildRuntime()
    const { w, entry } = tiledLeft(rt)
    w.setMaximize(true, true)
    rt.flushLater()
    w._dragOutOfMaximize(800, 400)
    const calls = w._maximizeCalls
    rt.flushLater()
    assert.equal(w._maximizeCalls, calls, 'not maximized again')
    assert.deepEqual(frameOf(w), [800, 400, 1000, 650], 'the floating size, where KWin put it')
    assert.equal(w.tile, null)
    assert.equal(entry.maxTile, null)
})

test('a drag that ends still maximized swaps the tile target back', () => {
    const rt = buildRuntime()
    const { w, left } = tiledLeft(rt)
    w.setMaximize(true, true)
    rt.flushLater()
    w.move = true
    w.emitMoveResizeStarted()
    rt.flushLater()
    assert.deepEqual(w._maxRestore, FREE, 'precondition: KWin\'s drag would give the floating size')
    w.move = false
    w.emitMoveResizeFinished()
    rt.flushLater()
    assert.deepEqual(w._maxRestore, left.absoluteGeometry)
    w.setMaximize(false, false)
    rt.flushLater()
    assert.equal(w.tile, left)
    assert.deepEqual(w._restoreGeometry, FREE)
})

test('the app unmaximizes itself: back to the tile', () => {
    const rt = buildRuntime()
    const { w, left } = tiledLeft(rt)
    w.setMaximize(true, true)
    rt.flushLater()
    // A client-side-decorated app's own button: the app asks, KWin's maximize(MaximizeRestore)
    // requests it, and the app confirms later.
    w._asyncMaximize = true
    w.setMaximize(false, false)
    assert.equal(w._pendingMaximize, 0)
    rt.flushLater()
    w._confirmPending()
    assert.equal(w.maximizeMode, 0)
    assert.equal(w.tile, left)
    assert.deepEqual(w._restoreGeometry, FREE)
})

test('minimized and restored from the taskbar while maximized from a tile: still back to the tile on restore', () => {
    const rt = buildRuntime()
    const { w, left } = tiledLeft(rt)
    w.setMaximize(true, true)
    rt.flushLater()
    // KWin keeps a minimized window maximized.
    w.minimized = true
    rt.flushLater()
    w.minimized = false
    rt.flushLater()
    assert.deepEqual(w._maxRestore, left.absoluteGeometry)
    w.setMaximize(false, false)
    rt.flushLater()
    assert.equal(w.tile, left)
    assert.deepEqual(w._restoreGeometry, FREE)
})

test('one-way maximize from a tile: restored to the tile; the swap keeps the mode', () => {
    const rt = buildRuntime()
    const { w, left } = tiledLeft(rt)
    w.setMaximize(true, false)
    rt.flushLater()
    assert.deepEqual(w._maximizeLog.slice(1), [[false, false, null], [true, false, left.absoluteGeometry]])
    assert.equal(w.maximizeMode, 1)
    w.setMaximize(false, false)
    rt.flushLater()
    assert.equal(w.tile, left)
    assert.deepEqual(w._restoreGeometry, FREE)
})

test('mode change while maximized keeps the noted tile', () => {
    const rt = buildRuntime()
    const { w, left, entry } = tiledLeft(rt)
    w.setMaximize(true, false)
    rt.flushLater()
    w.setMaximize(true, true)
    rt.flushLater()
    assert.ok(entry.maxTile, 'still noted')
    assert.deepEqual(w._maxRestore, left.absoluteGeometry)
    w.setMaximize(false, false)
    rt.flushLater()
    assert.equal(w.tile, left)
    assert.deepEqual(w._restoreGeometry, FREE)
})

test('a window maximized without a tile: unchanged behaviour', () => {
    const rt = buildRuntime()
    const w = makeWindow({ cls: 'app', caption: 'Doc', ...FREE })
    rt.trackWindow(w)
    w.setMaximize(true, true)
    rt.flushLater()
    assert.equal(w._maximizeCalls, 1, 'no swap')
    assert.deepEqual(w._maxRestore, FREE)
    w.setMaximize(false, false)
    rt.flushLater()
    assert.deepEqual(frameOf(w), [300, 200, 1000, 650])
    assert.equal(w.tile, null)
    assert.ok(quickRootOf(outputs[0]).tiles.every((t) => t._managed === 0), 'no manage call')
})

test('setting off: no swap, no re-tile', () => {
    const rt = buildRuntime('{}', { restoreMaximizedTile: false })
    const { w, left } = tiledLeft(rt)
    w.setMaximize(true, true)
    rt.flushLater()
    assert.equal(w._maximizeCalls, 1, 'no swap')
    assert.deepEqual(w._maxRestore, FREE)
    w.setMaximize(false, false)
    rt.flushLater()
    assert.equal(w.tile, null)
    assert.deepEqual(frameOf(w), [300, 200, 1000, 650])
    assert.equal(left._managed, 0)
})

test('an excluded app is left alone', () => {
    const rt = buildRuntime()
    const { w, left } = tiledLeft(rt, { cls: 'org.kde.spectacle' })
    assert.equal(rt.trackedRef()[w.internalId], undefined, 'precondition: not tracked')
    w.setMaximize(true, true)
    rt.flushLater()
    assert.equal(w._maximizeCalls, 1)
    w.setMaximize(false, false)
    rt.flushLater()
    assert.equal(w.tile, null)
    assert.equal(left._managed, 0)
})

test('maximized by a drag to the top edge (move in progress): no tile noted', () => {
    const rt = buildRuntime()
    const { w, left, entry } = tiledLeft(rt)
    w.emitMoveResizeStarted()
    w.move = true
    w.setMaximize(true, true)
    w.move = false
    w.emitMoveResizeFinished()
    rt.flushLater()
    assert.equal(entry.maxTile, null)
    assert.equal(w._maximizeCalls, 1, 'no swap')
    w.setMaximize(false, false)
    rt.flushLater()
    assert.equal(w.tile, null)
    assert.equal(left._managed, 0)
})

test('handlers are disconnected when the window closes', () => {
    const rt = buildRuntime()
    const { w } = tiledLeft(rt)
    const names = ['maximizedAboutToChange', 'maximizedChanged', 'interactiveMoveResizeFinished']
    assert.deepEqual(names.map((n) => w._connected(n)), [1, 1, 1], 'precondition: connected')
    w.emitClosed()
    assert.deepEqual(names.map((n) => w._connected(n)), [0, 0, 0])
})

test('resized by a corner while maximized from a tile: the user\'s resize, not put back into the tile', () => {
    const rt = buildRuntime()
    const { w, left, entry } = tiledLeft(rt)
    w.setMaximize(true, true)
    rt.flushLater()
    const calls = w._maximizeCalls
    const resized = { x: 100, y: 80, width: 1500, height: 900 }
    w._resizeOutOfMaximize(resized, () => rt.flushLater())
    assert.equal(w._maximizeCalls, calls, 'no swap back for a resize')
    rt.flushLater()
    assert.equal(w._maximizeCalls, calls)
    assert.equal(w.tile, null, 'not tiled in the middle of the resize')
    assert.equal(left._managed, 0)
    assert.deepEqual(frameOf(w), [100, 80, 1500, 900])
    assert.equal(entry.maxTile, null)
})

test('X11 window maximized from a tile: no swap, still back to the tile on restore', () => {
    // X11Window configures the app on every write: a swap would show it two sizes.
    const rt = buildRuntime()
    const { w, left } = tiledLeft(rt, { x11: true })
    w.setMaximize(true, true)
    rt.flushLater()
    assert.equal(w._maximizeCalls, 1, 'no swap')
    assert.deepEqual(w._maxRestore, FREE)
    w.setMaximize(false, false)
    rt.flushLater()
    assert.equal(w.tile, left)
    assert.deepEqual(w._restoreGeometry, FREE)
})

test('X11 window dragged down while maximized from a tile: no swap-back, KWin\'s floating size', () => {
    const rt = buildRuntime()
    const { w } = tiledLeft(rt, { x11: true })
    w.setMaximize(true, true)
    rt.flushLater()
    w._dragOutOfMaximize(800, 400, () => rt.flushLater())
    rt.flushLater()
    assert.equal(w._maximizeCalls, 1, 'no swap-back')
    assert.deepEqual([w.width, w.height], [1000, 650])
    assert.equal(w.tile, null)
})

test('a tile\'s window area: inside the maximize area, minus the tile\'s padding', () => {
    const rt = buildRuntime()
    const tile = makeCustomRoot(outputs[0]).tiles[1].tiles[0] // right column, top half: 768,0 1152x540
    tile.padding = 4
    const clientArea = fakeWorkspace.clientArea
    // A 44 px top panel; absoluteGeometry as KWin 6.4-6.6 give it, from the screen's top.
    fakeWorkspace.clientArea = function (option, target) {
        const r = clientArea.call(this, option, target)
        return r.x === 0 ? { x: r.x, y: r.y + 44, width: r.width, height: r.height - 44 } : r
    }
    try {
        // Full padding at the screen's edges (top, right), half between tiles (left, bottom).
        assert.deepEqual(rt.tileAreaOf(tile), { x: 770, y: 48, w: 1146, h: 490 })
    } finally {
        fakeWorkspace.clientArea = clientArea
    }
    assert.deepEqual(rt.tileAreaOf(quickRootOf(outputs[0]).tiles[0]), { x: 0, y: 0, w: 960, h: 1080 }, 'quick tiles: no padding')
    assert.equal(rt.tileAreaOf({ get absoluteGeometry() { throw new Error('deleted') } }), null)
})

// Fallbacks: KWin's own behaviour, the window at its floating geometry (it went to the tile's
// area first: a visible move, accepted for these rare cases).
function assertFellBack(rt, w, frame = [300, 200, 1000, 650]) {
    assert.deepEqual(frameOf(w), frame)
    assert.equal(w.tile, null)
    assert.ok(rt.getLogs().some((l) => l.includes('falls back')), 'logged')
}

test('maximized from a tile, the tile gone meanwhile (layout edited): falls back to the floating geometry', () => {
    const rt = buildRuntime()
    const { w, left } = tiledLeft(rt)
    w.setMaximize(true, true)
    rt.flushLater()
    // A deleted tile: QML reads its properties as undefined, and calling it throws.
    let managed = 0
    Object.defineProperty(left, 'absoluteGeometry', { get: () => undefined })
    left.manage = () => { managed++; throw new TypeError('Cannot call method \'manage\' of null') }
    w.setMaximize(false, false)
    rt.flushLater()
    assertFellBack(rt, w)
    assert.equal(managed, 0, 'not asked')
})

test('maximized from a tile, moved to another monitor meanwhile: falls back to the floating geometry there', () => {
    const rt = buildRuntime()
    const { w, left } = tiledLeft(rt)
    w.setMaximize(true, true)
    rt.flushLater()
    w._moveToOutput(outputs[1], { x: 2000, y: 0, width: 1280, height: 1024 })
    w.setMaximize(false, false)
    rt.flushLater()
    // As KWin carries a maximized window's restore geometry along: the same place on HDMI-A-1.
    assertFellBack(rt, w, [2300, 200, 1000, 650])
    assert.equal(left._managed, 0)
})

test('maximized from a tile, sent to another desktop meanwhile: falls back to the floating geometry', () => {
    const rt = buildRuntime()
    const { w, left } = tiledLeft(rt)
    w.setMaximize(true, true)
    rt.flushLater()
    w._moveToDesktop(2)
    w.setMaximize(false, false)
    rt.flushLater()
    assertFellBack(rt, w)
    assert.equal(left._managed, 0)
})

test('maximized from a tile, KWin\'s manage refused on restore: falls back to the floating geometry', () => {
    const rt = buildRuntime()
    const { w, left } = tiledLeft(rt)
    w.setMaximize(true, true)
    rt.flushLater()
    left.manage = () => false
    w.setMaximize(false, false)
    rt.flushLater()
    assertFellBack(rt, w)
})

test('tiled elsewhere while maximized: stays there, floating size repaired', () => {
    const rt = buildRuntime()
    const { w, left } = tiledLeft(rt)
    w.setMaximize(true, true)
    rt.flushLater()
    // Meta+Right: KWin un-maximizes it to its restore target (the left tile's area, swapped) and
    // records that as the floating geometry, as the window enters a tile from none.
    const right = quickRootOf(outputs[0]).tiles[1]
    right.manage(w)
    assert.deepEqual(w._restoreGeometry, left.absoluteGeometry, 'precondition: KWin took the swapped target')
    rt.flushLater()
    assert.equal(w.tile, right)
    assert.deepEqual(frameOf(w), [960, 0, 960, 1080])
    assert.deepEqual(w._restoreGeometry, { x: 300, y: 200, width: 1000, height: 650 })
    assert.ok(!left.windows.includes(w), 'not back in the left tile')
    w._dragOut(500, 300)
    assert.deepEqual([w.width, w.height], [1000, 650])
})

test('X11 window tiled elsewhere while maximized: no repair needed, its restore target stayed floating', () => {
    const rt = buildRuntime()
    const { w } = tiledLeft(rt, { x11: true })
    w.setMaximize(true, true)
    rt.flushLater()
    const right = quickRootOf(outputs[0]).tiles[1]
    right.manage(w)
    rt.flushLater()
    assert.equal(w.tile, right)
    assert.equal(right._managed, 1, 'no unmanage and manage again: three configures for an X11 app')
    assert.deepEqual(w._restoreGeometry, FREE)
})

test('a resized quick tile comes back at its width after KWin reset the split', () => {
    const rt = buildRuntime()
    const { w, left } = tiledLeft(rt)
    left.relativeGeometry = { x: 0, y: 0, width: 0.7, height: 1 }
    assert.equal(w.width, 1344, 'precondition: the window follows the split')
    w.setMaximize(true, true)
    assert.equal(left.relativeGeometry.width, 0.5, 'precondition: KWin reset the split, no quick tile holds a window')
    rt.flushLater()
    w.setMaximize(false, false)
    rt.flushLater()
    assert.equal(w.tile, left)
    assert.equal(w.width, Math.round(0.7 * 1920))
    assert.deepEqual(w._restoreGeometry, FREE)
})

test('a split the user moved while maximized (another window still tiled) is followed', () => {
    const rt = buildRuntime()
    const { w, left } = tiledLeft(rt)
    const right = quickRootOf(outputs[0]).tiles[1]
    const other = makeWindow({ cls: 'other', caption: 'Other', x: 1000, y: 100, width: 700, height: 500 })
    rt.trackWindow(other)
    other._tileTo(right)
    w.setMaximize(true, true)
    rt.flushLater()
    right.relativeGeometry = { x: 0.6, y: 0, width: 0.4, height: 1 }
    rt.flushLater()
    assert.deepEqual(w._maxRestore, { x: 0, y: 0, width: 1152, height: 1080 }, 'restore target: the tile at its new size')
    w.setMaximize(false, false)
    assert.equal(w.width, 1152, 'KWin restores it at the new size')
    rt.flushLater()
    assert.equal(w.tile, left)
    assert.equal(w.width, 0.6 * 1920)
    assert.equal(other.width, 768, 'the other window keeps the split the user chose')
})

test('two windows maximized from the same quick tile each go back on their own restore', () => {
    const rt = buildRuntime()
    const { w: a, left } = tiledLeft(rt)
    const b = makeWindow({ cls: 'other', caption: 'B', x: 400, y: 300, width: 900, height: 500 })
    rt.trackWindow(b)
    b._tileTo(left)
    a.setMaximize(true, true)
    rt.flushLater()
    b.setMaximize(true, true)
    rt.flushLater()
    a.setMaximize(false, false)
    rt.flushLater()
    assert.equal(a.tile, left)
    assert.deepEqual(a._restoreGeometry, FREE)
    assert.equal(b.maximizeMode, 3, 'the other one stays maximized')
    assert.equal(b.tile, null)
    b.setMaximize(false, false)
    rt.flushLater()
    assert.equal(b.tile, left)
    assert.deepEqual(b._restoreGeometry, { x: 400, y: 300, width: 900, height: 500 })
    assert.deepEqual(left.windows, [a, b])
})

test('KWin keeps the tile through a maximize itself (a future KWin): the script steps aside', () => {
    const rt = buildRuntime()
    const { w, left, entry } = tiledLeft(rt)
    w._keepsTileOnMaximize = true
    w.setMaximize(true, true)
    const calls = w._maximizeCalls
    rt.flushLater()
    assert.equal(w._maximizeCalls, calls, 'no swap')
    assert.equal(entry.maxTile, null)
    assert.equal(left._connected('absoluteGeometryChanged'), 0, 'the tile is not watched')
    w.setMaximize(false, false)
    rt.flushLater()
    assert.equal(left._managed, 0, 'no manage on restore')
})

test('unload while swapped: KWin restores floating afterwards', () => {
    const rt = buildRuntime()
    const { w, left } = tiledLeft(rt)
    w.setMaximize(true, true)
    rt.flushLater()
    assert.deepEqual(w._maxRestore, left.absoluteGeometry, 'precondition: swapped')
    rt.shutdown()
    assert.deepEqual(w._maxRestore, { x: 300, y: 200, width: 1000, height: 650 })
    assert.equal(w.maximizeMode, 3, 'still maximized')
    assert.equal(left._connected('absoluteGeometryChanged'), 0, 'the tile is not watched any more')
    // The script loaded again (a reload), the window adopted while maximized.
    fakeWorkspace.stackingOrder = [w]
    let again
    try {
        again = buildRuntime(rt.blobRef())
    } finally {
        fakeWorkspace.stackingOrder = []
    }
    w.setMaximize(false, false)
    again.flushLater()
    assert.deepEqual(frameOf(w), [300, 200, 1000, 650])
    assert.equal(w.tile, null)
})

test('a window renamed to an excluded app while maximized from a tile: its restore target is floating again', () => {
    const rt = buildRuntime('{}', { blacklist: 'com.example.private' })
    const { w, left } = tiledLeft(rt)
    w.setMaximize(true, true)
    rt.flushLater()
    assert.deepEqual(w._maxRestore, left.absoluteGeometry, 'precondition: swapped')
    renameTo(w, 'com.example.private', 'Private')
    assert.deepEqual(Object.keys(rt.trackedRef()), [], 'precondition: no longer tracked')
    assert.deepEqual(w._maxRestore, { x: 300, y: 200, width: 1000, height: 650 })
    assert.equal(w.maximizeMode, 3)
    assert.equal(left._connected('absoluteGeometryChanged'), 0)
})

test('a fast flick (press, drag and release before the timer): the floating size all the same', () => {
    const rt = buildRuntime()
    const { w } = tiledLeft(rt)
    w.setMaximize(true, true)
    rt.flushLater()
    // KWin handles the whole flick in one dispatch: un-maximized to the tile's area, then dropped.
    w._dragOutOfMaximize(800, 400)
    w.emitMoveResizeFinished()
    rt.flushLater()
    assert.deepEqual(frameOf(w), [800, 400, 1000, 650])
    assert.equal(w.tile, null)
})

test('Escape during a drag out of the maximize: maximized again from the same tile, back to it on restore', () => {
    const rt = buildRuntime()
    const { w, left, entry } = tiledLeft(rt)
    w.setMaximize(true, true)
    rt.flushLater()
    w._dragOutOfMaximize(800, 400, () => rt.flushLater())
    // KWin maximizes it again with the restore target it had as the drag started: the tile's area.
    w._cancelDrag()
    rt.flushLater()
    assert.equal(w.maximizeMode, 3)
    assert.ok(entry.maxTile, 'the tile is noted again')
    assert.deepEqual(w._maxRestore, left.absoluteGeometry)
    w.setMaximize(false, false)
    rt.flushLater()
    assert.equal(w.tile, left)
    assert.deepEqual([w._restoreGeometry.width, w._restoreGeometry.height], [1000, 650], 'the floating size, for a drag out')
})

test('a drag out of the maximize that ends maximized on another monitor: not back to the tile', () => {
    const rt = buildRuntime()
    const { w, left, entry } = tiledLeft(rt)
    w.setMaximize(true, true)
    rt.flushLater()
    w._dragOutOfMaximize(2100, 100, () => rt.flushLater())
    w._moveToOutput(outputs[1], { x: 2100, y: 100, width: 1000, height: 650 })
    // Dropped on HDMI-A-1's top edge: KWin maximizes it there.
    w.setMaximize(true, true, { x: 2100, y: 100, width: 1000, height: 650 })
    w.emitMoveResizeFinished()
    rt.flushLater()
    assert.equal(entry.maxTile, null)
    assert.equal(left._connected('absoluteGeometryChanged'), 0)
    w.setMaximize(false, false)
    rt.flushLater()
    assert.equal(w.tile, null)
    assert.equal(left._managed, 0)
})

test('resized along one axis while maximized from a tile: the user\'s resize, the tile is dropped', () => {
    const rt = buildRuntime()
    const { w, left, entry } = tiledLeft(rt)
    w.setMaximize(true, true)
    rt.flushLater()
    const calls = w._maximizeCalls
    // Window::handleInteractiveMoveResize: a side edge of a fully maximized window drops the
    // horizontal maximize, its restore geometry with the resized axis replaced.
    const restore = { x: 200, y: 0, width: 1200, height: 1080 }
    w.resize = true
    w.emitMoveResizeStarted()
    rt.flushLater()
    w.setMaximize(true, false, restore)
    w.resize = false
    w.emitMoveResizeFinished()
    rt.flushLater()
    assert.equal(w._maximizeCalls, calls + 1, 'KWin\'s own only: no swap back, it would undo the resized axis')
    assert.equal(entry.maxTile, null)
    assert.deepEqual(w._maxRestore, restore, 'KWin\'s restore geometry left as it is')
    assert.equal(left._connected('absoluteGeometryChanged'), 0)
    w.setMaximize(false, false)
    rt.flushLater()
    assert.equal(w.tile, null)
    assert.equal(left._managed, 0)
})

test('a window closing before the deferred calls run: nothing throws, nothing acts on it', () => {
    const rt = buildRuntime()
    // Restored, closed before the re-tile.
    const { w: restored, left } = tiledLeft(rt)
    restored.setMaximize(true, true)
    rt.flushLater()
    restored.setMaximize(false, false)
    restored.emitClosed()
    // Maximized, closed before the swap.
    const swapped = makeWindow({ cls: 'other', caption: 'Other', ...FREE })
    rt.trackWindow(swapped)
    swapped._tileTo(left)
    swapped.setMaximize(true, true)
    swapped.emitClosed()
    // A drag started, closed before the swap-back's timer.
    const dragged = makeWindow({ cls: 'third', caption: 'Third', ...FREE })
    rt.trackWindow(dragged)
    dragged._tileTo(left)
    dragged.setMaximize(true, true)
    rt.flushLater()
    const draggedCalls = dragged._maximizeCalls
    dragged.move = true
    dragged.emitMoveResizeStarted()
    dragged.emitClosed()
    rt.flushLater()
    assert.equal(left._managed, 0, 'no re-tile')
    assert.equal(restored._maximizeCalls, 4, 'the maximize, the swap and the restore only')
    assert.equal(swapped._maximizeCalls, 1, 'no swap')
    assert.equal(dragged._maximizeCalls, draggedCalls, 'no swap-back')
    assert.equal(left._connected('absoluteGeometryChanged'), 0, 'the tile is not watched')
    assert.deepEqual(Object.keys(rt.trackedRef()), [])
})

test('unload while a restore is under way: the window is not maximized again', () => {
    const rt = buildRuntime()
    const { w } = tiledLeft(rt)
    w.setMaximize(true, true)
    rt.flushLater()
    // Restored, the app hasn't confirmed it yet, and the re-tile hasn't run.
    w._asyncMaximize = true
    w.setMaximize(false, false)
    rt.shutdown()
    assert.equal(w._pendingMaximize, 0, 'still being restored')
    assert.equal(w._maximizeCalls, 4, 'the maximize, the swap and the restore only')
})

// ---- back to the tile across a relaunch ----

// A window maximized from DP-1's left quick tile, closed.
function closedMaximizedFromLeft(rt) {
    const { w } = tiledLeft(rt)
    w.setMaximize(true, true)
    rt.flushLater()
    w.emitClosed()
}

const MAXIMIZED_SAVE = { c: 'Doc', x: 300, y: 200, w: 1000, h: 650, o: { x: 300, y: 200, s: 'SER-1', n: 'DP-1' }, max: 3 }

test('closed maximized from a tile: saved maximized, with the tile behind it', () => {
    const rt = buildRuntime()
    closedMaximizedFromLeft(rt)
    const [s] = savedApp(rt, 'app').w
    assert.equal(s.max, 3)
    assert.deepEqual(s.mt, { k: 'q', i: 0, g: { x: 0, y: 0, w: 0.5, h: 1 } })
    assert.deepEqual([s.x, s.y, s.w, s.h], [FREE.x, FREE.y, FREE.width, FREE.height], 'its floating geometry')
    assert.equal(s.t, undefined, 'not saved as tiled')
})

test('maximized from a tile, moved to another monitor, closed: saved maximized there without the tile', () => {
    const rt = buildRuntime()
    const { w } = tiledLeft(rt)
    w.setMaximize(true, true)
    rt.flushLater()
    w._moveToOutput(outputs[1], { x: 2000, y: 0, width: 1280, height: 1024 })
    w.emitClosed()
    const [s] = savedApp(rt, 'app').w
    assert.equal(s.o.n, 'HDMI-A-1')
    assert.equal(s.max, 3)
    assert.equal(s.mt, undefined, 'not a tile on a monitor it was never in')
})

test('maximized from a tile, sent to another desktop, closed: saved maximized there without the tile', () => {
    const rt = buildRuntime()
    const { w } = tiledLeft(rt)
    w.setMaximize(true, true)
    rt.flushLater()
    w._moveToDesktop(2)
    w.emitClosed()
    const [s] = savedApp(rt, 'app').d['desk-uuid-2'].w
    assert.equal(s.max, 3)
    assert.equal(s.mt, undefined, 'not a tile of another desktop')
})

test('reopened: tiled then maximized in one go, and restoring it goes back to the tile', () => {
    const rt = buildRuntime()
    closedMaximizedFromLeft(rt)
    const left = quickRootOf(outputs[0]).tiles[0]
    const w = reopen(rt, 'app', { active: true })
    const entry = rt.trackedRef()[w.internalId]
    assert.equal(w.tile, left, 'in its tile within the windowAdded call')
    assert.deepEqual(w._restoreGeometry, FREE, 'KWin took the floating geometry as the window entered the tile')
    assert.equal(w.maximizeMode, 0, 'maximized from a later event, not within the windowAdded call (KDE Snap Overlay)')
    rt.flushLater()
    assert.equal(w.maximizeMode, 3)
    assert.equal(entry.maxTile && entry.maxTile.tile, left, 'maximized from its tile')
    assert.deepEqual(w._maxRestore, left.absoluteGeometry, 'restore target: the tile')
    w.setMaximize(false, false)
    rt.flushLater()
    assert.equal(w.tile, left, 'back in the tile')
    w._dragOut(500, 300)
    assert.deepEqual([w.width, w.height], [1000, 650], 'a drag out gives the floating size')
})

test('reopened from a custom tile: managed, then maximized from a later event', () => {
    const rt = buildRuntime()
    const layout = makeCustomRoot(outputs[0])
    fakeWorkspace._customRoots.set(outputs[0], layout)
    const tile = layout.tiles[1].tiles[0]
    const w0 = makeWindow({ cls: 'app', caption: 'Doc', ...FREE })
    rt.trackWindow(w0)
    w0._tileTo(tile)
    w0.setMaximize(true, true)
    rt.flushLater()
    w0.emitClosed()
    assert.deepEqual(savedApp(rt, 'app').w[0].mt, { k: 'c', p: [1, 0], g: { x: 0.4, y: 0, w: 0.6, h: 0.5 } })

    const w = reopen(rt, 'app')
    assert.equal(w.tile, tile, 'managed at once, active or not')
    assert.equal(tile._managed, 1)
    assert.deepEqual(w._restoreGeometry, FREE)
    assert.equal(w.maximizeMode, 0)
    rt.flushLater()
    assert.equal(w.maximizeMode, 3)
    assert.deepEqual(w._maxRestore, tile.absoluteGeometry)
    w.setMaximize(false, false)
    rt.flushLater()
    assert.equal(w.tile, tile)
    assert.deepEqual(w._restoreGeometry, FREE)
})

test('reopened, quick tile pending activation: maximized right after the quick-tile action', () => {
    const rt = buildRuntime()
    closedMaximizedFromLeft(rt)
    const left = quickRootOf(outputs[0]).tiles[0]
    const other = makeWindow({ cls: 'other', caption: 'Other' })
    other._activate()
    const w = reopen(rt, 'app')
    const entry = rt.trackedRef()[w.internalId]
    rt.flushLater()
    assert.equal(w.tile, null, 'waits for activation')
    assert.equal(w.maximizeMode, 0, 'not maximized while it waits: into the tile first')
    assert.deepEqual(frameOf(w), [300, 200, 1000, 650], 'waits at its floating geometry')

    advanceClock(rt, 500)
    w._activate()
    assert.equal(w.tile, left)
    assert.deepEqual(w._restoreGeometry, FREE)
    assert.equal(w.maximizeMode, 0, 'maximized from a later event')
    rt.flushLater()
    assert.equal(w.maximizeMode, 3)
    assert.equal(entry.maxTile && entry.maxTile.tile, left)
    assert.deepEqual(w._maxRestore, left.absoluteGeometry)
})

test('not active in time for its quick tile: maximized all the same, without the tile behind it', () => {
    const rt = buildRuntime()
    closedMaximizedFromLeft(rt)
    const other = makeWindow({ cls: 'other', caption: 'Other' })
    other._activate()
    const w = reopen(rt, 'app')
    const entry = rt.trackedRef()[w.internalId]
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    w._activate()
    rt.flushLater()
    assert.equal(w.tile, null)
    assert.equal(w.maximizeMode, 3, 'maximized as it was saved')
    assert.deepEqual(w._maxRestore, FREE, 'its floating geometry to return to')
    assert.equal(entry.maxTile, null)
})

// Reopened maximized over DP-1's left quick tile while another window has focus: it waits for activation.
function reopenedWaiting(rt) {
    closedMaximizedFromLeft(rt)
    const other = makeWindow({ cls: 'other', caption: 'Other' })
    other._activate()
    const w = reopen(rt, 'app')
    assert.equal(w.tile, null, 'precondition: waits for activation')
    assert.equal(w.maximizeMode, 0, 'precondition: not maximized while it waits')
    return { w, entry: rt.trackedRef()[w.internalId], left: quickRootOf(outputs[0]).tiles[0] }
}

test('reopened maximized over a quick tile, its desktop hidden and shown before its deadline: maximized all the same', () => {
    const rt = buildRuntime()
    const { w } = reopenedWaiting(rt)
    fakeWorkspace._showDesktop(2)
    rt.flushLater()
    fakeWorkspace._showDesktop(1)
    rt.flushLater()
    advanceClock(rt, Engine.MAXIMIZE_TILE_WAIT_MS + Engine.TICK_MS)
    rt.tick()
    assert.equal(w.maximizeMode, 3)
})

test('reopened maximized over a quick tile, never activated in time: maximized as before, at the deadline', () => {
    const rt = buildRuntime()
    const { w, entry, left } = reopenedWaiting(rt)
    rt.tick()
    assert.ok(rt.tickRef().running, 'the timer keeps running for the deadline')
    advanceClock(rt, Engine.MAXIMIZE_TILE_WAIT_MS)
    rt.tick()
    assert.equal(w.maximizeMode, 0, 'not before its deadline')
    advanceClock(rt, Engine.TICK_MS)
    rt.tick()
    assert.equal(w.maximizeMode, 3, 'maximized as it was saved, at the next tick past its deadline')
    assert.deepEqual(w._maxRestore, FREE, 'its floating geometry to return to')
    assert.equal(entry.maxTile, null, 'no tile noted')
    assert.equal(entry.pendingTile, null)
    assert.equal(rt.tickRef().running, false, 'the timer stops once nothing waits')
    const calls = w._maximizeCalls
    w._activate()
    w._setFrame({ x: 10, y: 10, width: 1920, height: 1080 })
    rt.flushLater()
    assert.equal(w.tile, null, 'a later activation does nothing')
    assert.equal(left._managed, 0)
    assert.equal(w._maximizeCalls, calls, 'no further maximize')
})

test('reopened maximized over a quick tile, activated just before its deadline: tiled, then maximized', () => {
    const rt = buildRuntime()
    const { w, entry, left } = reopenedWaiting(rt)
    advanceClock(rt, Engine.MAXIMIZE_TILE_WAIT_MS - 1)
    rt.tick()
    w._activate()
    assert.equal(w.tile, left)
    assert.deepEqual(w._restoreGeometry, FREE)
    rt.flushLater()
    advanceClock(rt, Engine.TICK_MS)
    rt.tick()
    assert.equal(w.maximizeMode, 3)
    assert.equal(entry.maxTile && entry.maxTile.tile, left, 'maximized from its tile')
    assert.deepEqual(w._maxRestore, left.absoluteGeometry)
})

test('a plain quick-tiled save keeps its long wait for activation', () => {
    const rt = buildRuntime()
    saveTiled(rt, 'doc', makeQuickRoot(outputs[0]).tiles[0])
    const other = makeWindow({ cls: 'other', caption: 'Other' })
    other._activate()
    const w = reopen(rt, 'doc')
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS - 1)
    rt.tick()
    w._activate()
    assert.equal(w.tile, quickRootOf(outputs[0]).tiles[0])
    assert.equal(w.maximizeMode, 0)
})

test('reopened maximized over a quick tile, moved by the user before activation: floating where dropped, as a drag out of today\'s maximize', () => {
    // Today the window would be maximized at once, and the user's drag would take it out of the
    // maximize at its floating size: floating, where the user drops it. So here too.
    const rt = buildRuntime()
    const { w, entry } = reopenedWaiting(rt)
    w.move = true
    w.emitMoveResizeStarted()
    w._setFrame({ x: 500, y: 300, width: 1000, height: 650 })
    w.move = false
    w.emitMoveResizeFinished()
    rt.flushLater()
    assert.equal(entry.pendingTile, null)
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    rt.tick()
    w._activate()
    rt.flushLater()
    assert.equal(w.maximizeMode, 0)
    assert.equal(w.tile, null)
    assert.deepEqual(frameOf(w), [500, 300, 1000, 650])
})

test('reopened maximized over a quick tile, sent to another desktop before activation: maximized as before', () => {
    const rt = buildRuntime()
    const { w, entry } = reopenedWaiting(rt)
    w._moveToDesktop(2)
    assert.equal(w.maximizeMode, 3, 'maximized there and then, as it would have stayed')
    assert.deepEqual(w._maxRestore, FREE)
    assert.equal(entry.pendingTile, null)
    w._activate()
    rt.flushLater()
    assert.equal(w.tile, null)
})

test('reopened maximized over a quick tile, renamed later, before the timer gave its tile up: maximized as before', () => {
    const rt = buildRuntime()
    closedMaximizedFromLeft(rt)
    const other = makeWindow({ cls: 'other', caption: 'Other' })
    other._activate()
    const w = makeWindow({ cls: 'example', df: 'app', caption: 'Doc', x: 40, y: 40, width: 960, height: 1080 })
    rt.trackWindow(w)
    assert.equal(w.maximizeMode, 0, 'precondition: waits for activation')
    // Open for the restore window (no longer fresh: the restore isn't undone, the window only
    // changes app); no tick has given its quick tile up yet.
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS)
    renameTo(w, 'another', 'Another')
    assert.equal(w.maximizeMode, 3, 'maximized, as the restore left it')
    assert.deepEqual(w._maxRestore, FREE)
})

test('reopened maximized over a quick tile, renamed right after opening while waiting: undone, not maximized', () => {
    const rt = buildRuntime()
    closedMaximizedFromLeft(rt)
    const other = makeWindow({ cls: 'other', caption: 'Other' })
    other._activate()
    const w = makeWindow({ cls: 'example', df: 'app', caption: 'Doc', x: 40, y: 40, width: 960, height: 1080 })
    rt.trackWindow(w)
    assert.equal(w.maximizeMode, 0, 'precondition: waits for activation')
    renameTo(w, 'another', 'Another')
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    rt.tick()
    w._activate()
    rt.flushLater()
    assert.equal(w.maximizeMode, 0)
    assert.equal(w._maximizeCalls, 0)
    assert.equal(w.tile, null)
    assert.deepEqual(frameOf(w), [40, 40, 960, 1080], 'as KWin opened it')
})

test('closed while waiting for its quick tile, to be maximized after it: saved as it was', () => {
    const rt = buildRuntime()
    closedMaximizedFromLeft(rt)
    const other = makeWindow({ cls: 'other', caption: 'Other' })
    other._activate()
    const w = reopen(rt, 'app')
    w.emitClosed()
    const [s] = savedApp(rt, 'app').w
    assert.equal(s.max, 3)
    assert.deepEqual(s.mt, { k: 'q', i: 0, g: { x: 0, y: 0, w: 0.5, h: 1 } })
    assert.deepEqual([s.x, s.y, s.w, s.h], [300, 200, 1000, 650])
    assert.equal(s.t, undefined)
})

test('restoreTiles off: reopens maximized, restores floating', () => {
    const rt = buildRuntime('{}', { restoreTiles: false })
    closedMaximizedFromLeft(rt)
    assert.ok(savedApp(rt, 'app').w[0].mt, 'still saved, so turning it back on works at once')
    const left = quickRootOf(outputs[0]).tiles[0]
    const w = reopen(rt, 'app', { active: true })
    assert.equal(w.maximizeMode, 3, 'maximized at once, as before')
    assert.equal(w.tile, null)
    assert.deepEqual(w._maxRestore, FREE)
    rt.flushLater()
    w.setMaximize(false, false)
    rt.flushLater()
    assert.deepEqual(frameOf(w), [300, 200, 1000, 650])
    assert.equal(w.tile, null)
    assert.equal(left._managed, 0)
})

test('restoreMaximizedTile off: a save with the tile behind it reopens maximized, restores floating', () => {
    const rt = buildRuntime(savedLayouts({ app: [{ ...MAXIMIZED_SAVE, mt: { k: 'q', i: 0 } }] }), { restoreMaximizedTile: false })
    const w = reopen(rt, 'app', { active: true })
    assert.equal(w.maximizeMode, 3, 'maximized at once, as before')
    assert.equal(w.tile, null)
    rt.flushLater()
    w.setMaximize(false, false)
    rt.flushLater()
    assert.deepEqual(frameOf(w), [300, 200, 1000, 650])
    assert.equal(w.tile, null)
})

test('older data (maximized, no mt): reopens maximized as before', () => {
    const rt = buildRuntime(savedLayouts({ app: [MAXIMIZED_SAVE] }))
    const w = reopen(rt, 'app', { active: true })
    assert.equal(w.maximizeMode, 3, 'maximized at once')
    assert.equal(w.tile, null)
    assert.deepEqual(w._maxRestore, FREE)
    assert.ok(rt.getLogs().some((l) => l.includes('maximized again, 1000x650 to return to')))
    rt.flushLater()
    w.setMaximize(false, false)
    rt.flushLater()
    assert.deepEqual(frameOf(w), [300, 200, 1000, 650])
    assert.equal(w.tile, null)
})

test('tile not found on reopen: reopens maximized as today', () => {
    const layout = makeCustomRoot(outputs[0])
    const rt = buildRuntime(savedLayouts({ app: [{ ...MAXIMIZED_SAVE, mt: { k: 'c', p: [3], g: { x: 0.1, y: 0, w: 0.2, h: 1 } } }] }))
    fakeWorkspace._customRoots.set(outputs[0], layout)
    const w = reopen(rt, 'app', { active: true })
    assert.equal(w.maximizeMode, 3, 'maximized at once')
    assert.equal(w.tile, null)
    assert.deepEqual(w._maxRestore, FREE)
    assert.ok(rt.getLogs().some((l) => l.includes('not in the current layout')))
    rt.flushLater()
    w.setMaximize(false, false)
    rt.flushLater()
    assert.deepEqual(frameOf(w), [300, 200, 1000, 650])
})

test('an app asking to be maximized as it shows: put into its tile while not maximized, maximized after', () => {
    const rt = buildRuntime()
    const layout = makeCustomRoot(outputs[0])
    fakeWorkspace._customRoots.set(outputs[0], layout)
    const tile = layout.tiles[0]
    const w0 = makeWindow({ cls: 'app', caption: 'Doc', ...FREE })
    rt.trackWindow(w0)
    w0._tileTo(tile)
    w0.setMaximize(true, true)
    rt.flushLater()
    w0.emitClosed()

    const w = makeWindow({ cls: 'app', caption: 'Doc', x: 40, y: 40, width: 640, height: 480 })
    w._asyncMaximize = true
    w._pendingMaximize = 3
    const manage = tile.manage
    const requested = []
    tile.manage = (win) => { requested.push(win._pendingMaximize ?? win.maximizeMode); return manage(win) }
    rt.trackWindow(w)
    assert.deepEqual(requested, [0], 'not requested maximized as it is put into the tile (KDE Snap Overlay)')
    assert.equal(w.tile, tile)
    rt.flushLater()
    w._confirmPending()
    rt.flushLater()
    assert.equal(w.maximizeMode, 3)
    assert.deepEqual(w._maxRestore, tile.absoluteGeometry)
})

test('renamed to another app before its maximize: the old app\'s restore is undone, not maximized', () => {
    const rt = buildRuntime()
    // A class unlike the app key: the new app has no class layout to fall back to.
    const w0 = makeWindow({ cls: 'example', df: 'app', caption: 'Doc', ...FREE })
    rt.trackWindow(w0)
    w0._tileTo(quickRootOf(outputs[0]).tiles[0])
    w0.setMaximize(true, true)
    rt.flushLater()
    w0.emitClosed()
    const w = makeWindow({ cls: 'example', df: 'app', caption: 'Doc', x: 40, y: 40, width: 960, height: 1080 })
    w._activate()
    rt.trackWindow(w)
    assert.equal(w.tile, quickRootOf(outputs[0]).tiles[0])
    renameTo(w, 'another', 'Doc')
    rt.flushLater()
    assert.equal(w.maximizeMode, 0)
    assert.equal(w.tile, null)
    assert.deepEqual(frameOf(w), [40, 40, 960, 1080], 'as KWin opened it')
})

test('renamed to another app after its maximize: the old app\'s restore is undone, not put back into its tile', () => {
    const rt = buildRuntime()
    const left = quickRootOf(outputs[0]).tiles[0]
    const w0 = makeWindow({ cls: 'example', df: 'app', caption: 'Doc', ...FREE })
    rt.trackWindow(w0)
    w0._tileTo(left)
    w0.setMaximize(true, true)
    rt.flushLater()
    w0.emitClosed()
    const w = makeWindow({ cls: 'example', df: 'app', caption: 'Doc', x: 40, y: 40, width: 960, height: 1080 })
    w._activate()
    rt.trackWindow(w)
    rt.flushLater()
    assert.equal(w.maximizeMode, 3, 'precondition: maximized from its tile')
    const managed = left._managed
    renameTo(w, 'another', 'Doc')
    rt.flushLater()
    assert.equal(w.maximizeMode, 0)
    assert.equal(w.tile, null, 'not put back into the old app\'s tile')
    assert.equal(left._managed, managed)
    assert.deepEqual(frameOf(w), [40, 40, 960, 1080], 'as KWin opened it')
})

test('reopened into a quick tile on another monitor: moved there at its size, tiled in the same call', () => {
    const rt = buildRuntime()
    const w0 = makeWindow({ cls: 'doc', caption: 'Doc', x: 2100, y: 200, width: 1000, height: 700, outputIndex: 1 })
    rt.trackWindow(w0)
    w0._tileTo(quickRootOf(outputs[1]).tiles[0])
    w0.emitClosed()

    const w = makeWindow({ cls: 'doc', caption: 'Doc', x: 40, y: 40, width: 640, height: 480 })
    w._async = true
    w._activate()
    const frames = []
    w.frameGeometryChanged.connect(() => frames.push(frameOf(w)))
    rt.trackWindow(w)
    assert.deepEqual(frames[0], [2000, 0, 640, 480], 'first moved onto HDMI-A-1 at its size')
    assert.equal(w.output, outputs[1])
    assert.equal(w.tile, quickRootOf(outputs[1]).tiles[0], 'tiled in the same call: no flush, no acknowledgement')
    assert.deepEqual(w._restoreGeometry, { x: 2100, y: 200, width: 1000, height: 700 })
    assert.equal(w._connected('activeChanged'), 0)
})

test('reopened into a quick tile on another monitor, not active: moved there at once, tiled once active', () => {
    const rt = buildRuntime()
    const w0 = makeWindow({ cls: 'doc', caption: 'Doc', x: 2100, y: 200, width: 1000, height: 700, outputIndex: 1 })
    rt.trackWindow(w0)
    w0._tileTo(quickRootOf(outputs[1]).tiles[0])
    w0.emitClosed()
    const other = makeWindow({ cls: 'other', caption: 'Other' })
    other._activate()

    const w = makeWindow({ cls: 'doc', caption: 'Doc', x: 40, y: 40, width: 640, height: 480 })
    w._async = true
    rt.trackWindow(w)
    assert.equal(w.output, outputs[1], 'on HDMI-A-1 at once')
    assert.equal(w.tile, null, 'waits for activation, as on its own monitor')
    w._activate()
    assert.equal(w.tile, quickRootOf(outputs[1]).tiles[0])
    assert.deepEqual(w._restoreGeometry, { x: 2100, y: 200, width: 1000, height: 700 })
})

test('reopened maximized from a custom tile on another monitor: the tile stays noted once the app commits there', () => {
    const rt = buildRuntime()
    const layout = makeCustomRoot(outputs[1])
    fakeWorkspace._customRoots.set(outputs[1], layout)
    const tile = layout.tiles[1].tiles[0]
    const w0 = makeWindow({ cls: 'app', caption: 'Doc', x: 2100, y: 100, width: 900, height: 600, outputIndex: 1 })
    rt.trackWindow(w0)
    w0._tileTo(tile)
    w0.setMaximize(true, true)
    rt.flushLater()
    w0.emitClosed()
    // KWin opens it on the other monitor; on Wayland its output changes once the app commits.
    const w = makeWindow({ cls: 'app', caption: 'Doc', x: 40, y: 40, width: 640, height: 480 })
    w._async = true
    w._asyncMaximize = true
    rt.trackWindow(w)
    rt.flushLater()
    const entry = rt.trackedRef()[w.internalId]
    assert.equal(entry.maxTile && entry.maxTile.output, outputs[1], 'the tile\'s monitor, not the one it opened on')
    w._commit(outputs[1])
    w._emit('outputChanged')
    w._confirmPending()
    rt.flushLater()
    assert.ok(entry.maxTile, 'still noted after the commit on the tile\'s monitor')
    w.setMaximize(false, false)
    rt.flushLater()
    assert.equal(w.tile, tile, 'back into its tile on restore')
})

test('reopened maximized from a quick tile on another monitor: moved there, tiled, then maximized', () => {
    const rt = buildRuntime()
    const right = quickRootOf(outputs[1]).tiles[1]
    const w0 = makeWindow({ cls: 'doc', caption: 'Doc', x: 2100, y: 100, width: 900, height: 600, outputIndex: 1 })
    rt.trackWindow(w0)
    w0._tileTo(right)
    w0.setMaximize(true, true)
    rt.flushLater()
    w0.emitClosed()
    assert.deepEqual(savedApp(rt, 'doc').w[0].mt, { k: 'q', i: 1, g: { x: 0.5, y: 0, w: 0.5, h: 1 } })

    const w = makeWindow({ cls: 'doc', caption: 'Doc', x: 40, y: 40, width: 640, height: 480 })
    w._async = true
    w._activate()
    rt.trackWindow(w)
    assert.equal(w.tile, right, 'tiled in the same call')
    assert.deepEqual(w._restoreGeometry, { x: 2100, y: 100, width: 900, height: 600 })
    rt.flushLater()
    w._commit()
    assert.equal(w.maximizeMode, 3)
    assert.equal(w.output, outputs[1])
    assert.deepEqual(w._maxRestore, right.absoluteGeometry)
})

// ---- back to the tile after a maximize: final review ----

// Records the reads the script makes of `obj[name]` while `fn` runs (a getter put on the object
// itself, removed afterwards).
function readsOf(targets, fn) {
    const reads = []
    const undo = []
    for (const [label, obj, name] of targets) {
        const own = Object.getOwnPropertyDescriptor(obj, name)
        const proto = own || Object.getOwnPropertyDescriptor(Object.getPrototypeOf(obj), name)
        const read = !proto ? () => undefined : proto.get ? () => proto.get.call(obj) : () => proto.value
        Object.defineProperty(obj, name, { configurable: true, enumerable: true, get: () => { reads.push(label); return read() } })
        undo.push(() => { if (own) Object.defineProperty(obj, name, own); else delete obj[name] })
    }
    try {
        fn()
    } finally {
        for (const u of undo) u()
    }
    return reads
}

test('unload while maximized from a tile: neither KWin\'s global object nor any tile or area geometry is read', () => {
    // KWin deletes a declarative script's `KWin` object before the script's root item
    // (DeclarativeScript's children, in creation order): read from Component.onDestruction, it
    // crashes KWin.
    const rt = buildRuntime()
    const { w, left } = tiledLeft(rt)
    w.setMaximize(true, true)
    rt.flushLater()
    assert.deepEqual(w._maxRestore, left.absoluteGeometry, 'precondition: swapped')
    // KWin's own work inside setMaximize isn't the script's.
    const setMaximize = w.setMaximize
    let inKWin = 0
    w.setMaximize = function (...args) { inKWin++; try { return setMaximize.apply(this, args) } finally { inKWin-- } }
    const clientArea = fakeWorkspace.clientArea
    let areas = 0
    fakeWorkspace.clientArea = function (...args) { if (!inKWin) areas++; return clientArea.apply(this, args) }
    let reads
    try {
        reads = readsOf([['KWin.MaximizeArea', fakeKWin, 'MaximizeArea'], ['absoluteGeometry', left, 'absoluteGeometry'],
            ['relativeGeometry', left, 'relativeGeometry'], ['padding', left, 'padding']], () => rt.shutdown())
    } finally {
        fakeWorkspace.clientArea = clientArea
        w.setMaximize = setMaximize
    }
    assert.deepEqual(reads, [], 'no KWin object, no tile geometry')
    assert.equal(areas, 0, 'no Workspace.clientArea')
    assert.deepEqual(w._maxRestore, FREE, 'the floating restore target put back all the same')
    assert.deepEqual(savedApp(rt, 'app').w[0].mt, { k: 'q', i: 0, g: { x: 0, y: 0, w: 0.5, h: 1 } }, 'saved with the tile behind it')
})

test('a custom tile removed from the layout while maximized from it, then an unload: saved without the tile', () => {
    const rt = buildRuntime()
    const layout = makeCustomRoot(outputs[0])
    fakeWorkspace._customRoots.set(outputs[0], layout)
    const tile = layout.tiles[1].tiles[0]
    const w = makeWindow({ cls: 'app', caption: 'Doc', ...FREE })
    rt.trackWindow(w)
    w._tileTo(tile)
    w.setMaximize(true, true)
    rt.flushLater()
    tile._remove()
    rt.shutdown()
    const [s] = savedApp(rt, 'app').w
    assert.equal(s.max, 3)
    assert.equal(s.mt, undefined, 'not a tile that is gone')
    assert.equal(layout.tiles[1]._connected('childTilesChanged'), 0, 'its layout is not watched any more')
})

// A window saved maximized (`maximized`: 1 vertically, 3 fully) from the top of the custom
// layout's right column (768,0 1152x540 on DP-1).
function savedMaximizedFromCustomTile(rt, maximized) {
    const layout = makeCustomRoot(outputs[0])
    fakeWorkspace._customRoots.set(outputs[0], layout)
    const tile = layout.tiles[1].tiles[0]
    const w0 = makeWindow({ cls: 'app', caption: 'Doc', ...FREE })
    rt.trackWindow(w0)
    w0._tileTo(tile)
    w0.setMaximize(!!(maximized & 1), !!(maximized & 2))
    rt.flushLater()
    w0.emitClosed()
    const [s] = savedApp(rt, 'app').w
    assert.equal(s.max, maximized, 'precondition: saved maximized')
    assert.ok(s.mt, 'precondition: with the tile behind it')
    return tile
}

test('reopened maximized one way from a custom tile: the geometry retry never pushes it to its floating geometry', () => {
    const rt = buildRuntime()
    savedMaximizedFromCustomTile(rt, 1)
    const w = reopen(rt, 'app')
    rt.flushLater()
    assert.equal(w.maximizeMode, 1, 'precondition: maximized vertically again from its tile')
    const frame = frameOf(w)
    assert.deepEqual(frame, [768, 0, 1152, 1080], 'precondition: the tile\'s x and width, at full height')
    for (let i = 0; i < Engine.MAX_GEOMETRY_TRIES + 1; i++) {
        advanceClock(rt, Engine.TICK_MS)
        rt.tick()
    }
    assert.deepEqual(frameOf(w), frame, 'still maximized vertically over the tile')
})

test('reopened maximized from a custom tile, a tick before the app confirms the maximize: no geometry written', () => {
    const rt = buildRuntime()
    savedMaximizedFromCustomTile(rt, 3)
    const w = makeWindow({ cls: 'app', caption: 'Doc', x: 40, y: 40, width: 960, height: 1080 })
    w._async = true
    w._asyncMaximize = true
    rt.trackWindow(w)
    w._commit()
    rt.flushLater()
    assert.equal(w._pendingMaximize, 3, 'precondition: maximize requested, not confirmed')
    const writes = w._geometryWrites
    advanceClock(rt, Engine.TICK_MS)
    rt.tick()
    assert.equal(w._geometryWrites, writes, 'no write onto a window KWin is maximizing')
    w._confirmPending()
    w._commit()
    assert.equal(w.maximizeMode, 3)
    assert.equal(w.width, 1920, 'maximized at full size')
})

test('unload after a monitor move while maximized from a tile: the floating restore target is on the window\'s monitor', () => {
    const rt = buildRuntime()
    const { w } = tiledLeft(rt)
    w.setMaximize(true, true)
    rt.flushLater()
    w._moveToOutput(outputs[1], { x: 2000, y: 0, width: 1280, height: 1024 })
    rt.shutdown()
    assert.deepEqual(w._maxRestore, { x: 2300, y: 200, width: 1000, height: 650 }, 'as KWin carries it: the same place on HDMI-A-1')
})

test('maximized from a tile, moved to another monitor and tiled there at once: untiled, it is floating on that monitor', () => {
    const rt = buildRuntime()
    const { w } = tiledLeft(rt)
    w.setMaximize(true, true)
    rt.flushLater()
    w._moveToOutput(outputs[1], { x: 2000, y: 0, width: 1280, height: 1024 })
    // KWin carried the restore target (the tile's area) along (Window::sendToOutput).
    w._maxRestore = { x: 2000, y: 0, width: 640, height: 1024 }
    // Meta+Left there before the script heard of the move.
    w._tileTo(quickRootOf(outputs[1]).tiles[0])
    rt.flushLater()
    assert.equal(w.tile, quickRootOf(outputs[1]).tiles[0])
    w.tile.unmanage(w)
    assert.deepEqual(frameOf(w), [2300, 200, 1000, 650], 'the floating geometry on HDMI-A-1')
})

test('tiled, sent to another monitor in its tile, maximized and restored there: a drag out is floating on that monitor', () => {
    const rt = buildRuntime()
    const { w } = tiledLeft(rt)
    // Window::sendToOutput: into the same quick tile there, the restore geometry carried along;
    // tile-sized frames don't change the floating geometry the script keeps.
    const left2 = quickRootOf(outputs[1]).tiles[0]
    w._output = outputs[1]
    w._emit('outputChanged')
    w._tileTo(left2)
    w._restoreGeometry = { x: 2300, y: 200, width: 1000, height: 650 }
    w.setMaximize(true, true)
    rt.flushLater()
    w.setMaximize(false, false)
    rt.flushLater()
    assert.equal(w.tile, left2, 'precondition: back in its tile')
    w.tile.unmanage(w)
    assert.deepEqual(frameOf(w), [2300, 200, 1000, 650], 'the floating geometry on HDMI-A-1')
})

test('maximized from a tile, sent to another monitor: KWin\'s restore target is floating there at once, its restore the only move', () => {
    const rt = buildRuntime()
    const { w, left, entry } = tiledLeft(rt)
    w.setMaximize(true, true)
    rt.flushLater()
    w._moveToOutput(outputs[1], { x: 2000, y: 0, width: 1280, height: 1024 })
    rt.flushLater()
    assert.equal(entry.maxTile, null, 'no tile to go back to')
    assert.equal(left._connected('absoluteGeometryChanged'), 0)
    assert.deepEqual(w._maxRestore, { x: 2300, y: 200, width: 1000, height: 650 }, 'the floating geometry, on HDMI-A-1')
    assert.equal(w.maximizeMode, 3, 'still maximized')
    assert.ok(rt.getLogs().some((l) => l.includes('falls back')), 'logged')
    const writes = w._geometryWrites
    w.setMaximize(false, false)
    rt.flushLater()
    assert.deepEqual(frameOf(w), [2300, 200, 1000, 650], 'KWin\'s own restore')
    assert.equal(w._geometryWrites, writes, 'the script moves nothing afterwards')
    assert.equal(left._managed, 0)
})

test('maximized from a tile, sent to another desktop: KWin\'s restore target is floating at once', () => {
    const rt = buildRuntime()
    const { w, entry } = tiledLeft(rt)
    w.setMaximize(true, true)
    rt.flushLater()
    w._moveToDesktop(2)
    rt.flushLater()
    assert.equal(entry.maxTile, null)
    assert.deepEqual(w._maxRestore, FREE)
    const writes = w._geometryWrites
    w.setMaximize(false, false)
    rt.flushLater()
    assert.deepEqual(frameOf(w), [300, 200, 1000, 650])
    assert.equal(w._geometryWrites, writes)
    assert.equal(w.tile, null)
})

test('maximized from a custom tile removed from the layout: KWin\'s restore target is floating at once', () => {
    const rt = buildRuntime()
    const layout = makeCustomRoot(outputs[0])
    fakeWorkspace._customRoots.set(outputs[0], layout)
    const tile = layout.tiles[1].tiles[0]
    const w = makeWindow({ cls: 'app', caption: 'Doc', ...FREE })
    rt.trackWindow(w)
    const entry = rt.trackedRef()[w.internalId]
    w._tileTo(tile)
    w.setMaximize(true, true)
    rt.flushLater()
    assert.deepEqual(w._maxRestore, tile.absoluteGeometry, 'precondition: swapped')
    tile._remove()
    rt.flushLater()
    assert.equal(entry.maxTile, null)
    assert.deepEqual(w._maxRestore, FREE)
    assert.equal(tile._connected('absoluteGeometryChanged'), 0)
    w.setMaximize(false, false)
    rt.flushLater()
    assert.deepEqual(frameOf(w), [300, 200, 1000, 650])
    assert.equal(tile._managed, 0, 'not asked')
})

test('maximized from a tile and moved to another monitor and back before the script hears of it: still back to the tile', () => {
    const rt = buildRuntime()
    const { w, left, entry } = tiledLeft(rt)
    w.setMaximize(true, true)
    rt.flushLater()
    w._moveToOutput(outputs[1], { x: 2000, y: 0, width: 1280, height: 1024 })
    w._moveToOutput(outputs[0], { x: 0, y: 0, width: 1920, height: 1080 })
    rt.flushLater()
    assert.ok(entry.maxTile, 'the tile is still noted')
    assert.deepEqual(w._maxRestore, left.absoluteGeometry)
    w.setMaximize(false, false)
    rt.flushLater()
    assert.equal(w.tile, left)
})

test('an X11 window maximized from a tile, sent to another monitor: the tile is dropped, its target was floating all along', () => {
    const rt = buildRuntime()
    const { w, entry } = tiledLeft(rt, { x11: true })
    w.setMaximize(true, true)
    rt.flushLater()
    const calls = w._maximizeCalls
    w._moveToOutput(outputs[1], { x: 2000, y: 0, width: 1280, height: 1024 })
    rt.flushLater()
    assert.equal(entry.maxTile, null)
    assert.equal(w._maximizeCalls, calls, 'no swap: two configures for an X11 app')
})

test('a window asking to be maximized, not confirmed yet, is not quick-tiled when it becomes active', () => {
    const rt = buildRuntime()
    const left = quickRootOf(outputs[0]).tiles[0]
    saveTiled(rt, 'app', left)
    const other = makeWindow({ cls: 'other', caption: 'Other' })
    other._activate()
    const w = reopen(rt, 'app')
    assert.ok(rt.trackedRef()[w.internalId].pendingTile, 'precondition: waits for activation')
    // The app asks to be maximized; KWin requests it, the app hasn't confirmed it.
    w._async = true
    w._asyncMaximize = true
    w.setMaximize(true, true)
    w._activate()
    assert.equal(w.tile, null, 'no quick-tile action on a window requested maximized')
    assert.equal(left._managed, 0)
    assert.equal(w._pendingMaximize, 3, 'the app\'s maximize stands')
})

test('a drag out of the maximize dropped on the top edge: a new maximize by drag, restored floating, not into the tile', () => {
    const rt = buildRuntime()
    const { w, left, entry } = tiledLeft(rt)
    w.setMaximize(true, true)
    rt.flushLater()
    const cursor = fakeWorkspace.cursorPos
    try {
        w._dragOutOfMaximize(800, 400, () => rt.flushLater())
        // Dropped on the top edge: KWin's electric-border maximize, with the restore target it
        // took as the drag started (Window::updateElectricGeometryRestore): the tile's area.
        fakeWorkspace.cursorPos = { x: 800, y: 0 }
        w.setMaximize(true, true, left.absoluteGeometry)
        w.emitMoveResizeFinished()
        rt.flushLater()
    } finally {
        fakeWorkspace.cursorPos = cursor
    }
    assert.equal(w.maximizeMode, 3)
    assert.equal(entry.maxTile, null, 'no tile behind this maximize')
    assert.equal(left._connected('absoluteGeometryChanged'), 0)
    assert.deepEqual(w._maxRestore, FREE, 'KWin\'s restore target: floating')
    w.setMaximize(false, false)
    rt.flushLater()
    assert.equal(w.tile, null)
    assert.equal(left._managed, 0)
    assert.deepEqual(frameOf(w), [300, 200, 1000, 650])
})

test('dropped on the top edge, the app confirms the maximize later: the floating target once it is confirmed', () => {
    const rt = buildRuntime()
    const { w, left, entry } = tiledLeft(rt)
    w.setMaximize(true, true)
    rt.flushLater()
    const cursor = fakeWorkspace.cursorPos
    try {
        w._dragOutOfMaximize(800, 400, () => rt.flushLater())
        fakeWorkspace.cursorPos = { x: 800, y: 3 }
        w._asyncMaximize = true
        w.setMaximize(true, true, left.absoluteGeometry)
        w.emitMoveResizeFinished()
        rt.flushLater()
    } finally {
        fakeWorkspace.cursorPos = cursor
    }
    assert.deepEqual(w._maxRestore, left.absoluteGeometry, 'nothing before the app confirmed the maximize')
    w._confirmPending()
    rt.flushLater()
    w._confirmPending()
    assert.equal(w.maximizeMode, 3)
    assert.equal(entry.maxTile, null)
    assert.deepEqual(w._maxRestore, FREE)
})

test('Escape during a drag out of the maximize, the pointer away from the top edge: back to the tile on restore', () => {
    const rt = buildRuntime()
    const { w, left, entry } = tiledLeft(rt)
    w.setMaximize(true, true)
    rt.flushLater()
    const cursor = fakeWorkspace.cursorPos
    try {
        fakeWorkspace.cursorPos = { x: 800, y: 6 }
        w._dragOutOfMaximize(800, 400, () => rt.flushLater())
        w._cancelDrag()
        rt.flushLater()
    } finally {
        fakeWorkspace.cursorPos = cursor
    }
    assert.ok(entry.maxTile, 'the tile is noted again')
    assert.deepEqual(w._maxRestore, left.absoluteGeometry)
})

test('unload: an error letting go of one window maximized from a tile still saves the others', () => {
    const rt = buildRuntime()
    const { w, entry } = tiledLeft(rt)
    w.setMaximize(true, true)
    rt.flushLater()
    const other = makeWindow({ cls: 'other', caption: 'Other', x: 200, y: 150, width: 700, height: 500 })
    rt.trackWindow(other)
    // Letting go of the first window throws (its floating geometry unreadable).
    Object.defineProperty(entry, 'free', { get() { throw new Error('boom') } })
    rt.shutdown()
    assert.ok(rt.getLogs().some((l) => l.includes('letting go of a window maximized from a tile failed')), 'precondition: letting go failed')
    const [s] = savedApp(rt, 'other').w
    assert.ok(s, 'the other window is saved')
    assert.equal(s.w, 700)
})

test('unload: a window whose save fails is still disconnected (KWin keeps an unloaded script\'s connections)', () => {
    const rt = buildRuntime()
    const { w, left, entry } = tiledLeft(rt)
    w.setMaximize(true, true)
    rt.flushLater()
    // Its group lost: saving it throws.
    delete rt.liveRef()[entry.groupKey]
    rt.shutdown()
    assert.ok(rt.getLogs().some((l) => l.includes('saving a window on shutdown failed')), 'precondition: the save failed')
    for (const name of ['frameGeometryChanged', 'maximizedAboutToChange', 'maximizedChanged', 'interactiveMoveResizeFinished', 'outputChanged']) {
        assert.equal(w._connected(name), 0, name)
    }
    assert.equal(left._connected('absoluteGeometryChanged'), 0)
    assert.deepEqual(Object.keys(rt.trackedRef()), [])
})

// ---- restored while hidden -------------------------------------------------------------------
// KWin suspends an app once its window is hidden (another desktop or activity, minimized): the
// app never takes a size written then, not even once shown. A restore due then waits.

// `One` (as `prepare` left it) and `Two` saved together, then `One` reopened at another size: its
// title comes late, as `hide` has hidden it.
function dueWhile(rt, hide, prepare = () => {}) {
    const one = makeWindow({ cls: 'app', caption: 'One', x: 10, y: 10, width: 800, height: 600 })
    const two = makeWindow({ cls: 'app', caption: 'Two', x: 900, y: 10, width: 700, height: 500 })
    rt.trackWindow(one)
    rt.trackWindow(two)
    prepare(one)
    closeAll(one, two)
    const w = makeWindow({ cls: 'app', caption: 'Starting', x: 300, y: 300, width: 640, height: 480 })
    rt.trackWindow(w)
    assert.equal(w._geometryWrites, 0, 'precondition: waiting for the app\'s other window')
    hide(w)
    w.caption = 'One'
    w._emit('captionChanged')
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    rt.tick()
    return w
}
const otherDesktop = () => fakeWorkspace._showDesktop(2)

test('a restore due while the window is on a hidden desktop waits until it is shown', () => {
    const rt = buildRuntime()
    const w = dueWhile(rt, otherDesktop)
    assert.equal(w._geometryWrites, 0, 'hidden: left alone')
    fakeWorkspace._showDesktop(3)
    rt.flushLater()
    assert.equal(w._geometryWrites, 0, 'still hidden')
    advanceClock(rt, 60000)
    fakeWorkspace._showDesktop(1)
    rt.flushLater()
    assert.deepEqual(frameOf(w), [10, 10, 800, 600])
})

test('a restore due while the window is on a hidden activity waits until it is shown', () => {
    const rt = buildRuntime()
    fakeWorkspace.activities = ['act-1', 'act-2']
    const w = dueWhile(rt, () => fakeWorkspace._showActivity('act-2'))
    assert.equal(w._geometryWrites, 0)
    fakeWorkspace._showActivity('act-1')
    rt.flushLater()
    assert.deepEqual(frameOf(w), [10, 10, 800, 600])
})

test('a restore due while the window is minimized waits until it is shown', () => {
    const rt = buildRuntime()
    const w = dueWhile(rt, (one) => one._minimize(true))
    assert.equal(w._geometryWrites, 0)
    w._minimize(false)
    rt.flushLater()
    assert.deepEqual(frameOf(w), [10, 10, 800, 600])
    w.emitClosed()
    assert.equal(w._connected('minimizedChanged'), 0)
})

test('a window on all desktops and activities is never hidden by switching', () => {
    const rt = buildRuntime()
    const one = makeWindow({ cls: 'app', caption: 'One', x: 10, y: 10, width: 800, height: 600, desktop: 'all', activity: 'all' })
    const two = makeWindow({ cls: 'app', caption: 'Two', x: 900, y: 10, width: 700, height: 500, desktop: 'all', activity: 'all' })
    rt.trackWindow(one)
    rt.trackWindow(two)
    closeAll(one, two)
    const w = makeWindow({ cls: 'app', caption: 'One', x: 300, y: 300, width: 640, height: 480, desktop: 'all', activity: 'all' })
    rt.trackWindow(w)
    fakeWorkspace._showActivity('act-2')
    fakeWorkspace._showDesktop(2)
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    rt.tick()
    assert.deepEqual(frameOf(w), [10, 10, 800, 600])
})

test('a window that opens hidden (a window rule) is restored at once', () => {
    const rt = buildRuntime()
    const a = makeWindow({ cls: 'app', caption: 'One', x: 10, y: 10, width: 800, height: 600, desktop: 2 })
    rt.trackWindow(a)
    a.emitClosed()
    const w = makeWindow({ cls: 'app', caption: 'One', x: 300, y: 300, width: 640, height: 480, desktop: 2 })
    rt.trackWindow(w)
    assert.equal(fakeWorkspace.currentDesktop.x11DesktopNumber, 1, 'precondition: hidden')
    assert.deepEqual(frameOf(w), [10, 10, 800, 600])
})

test('restored once shown: a maximized window', () => {
    const rt = buildRuntime()
    const w = dueWhile(rt, otherDesktop, (one) => one.setMaximize(true, true))
    assert.equal(w.maximizeMode, 0)
    fakeWorkspace._showDesktop(1)
    rt.flushLater()
    assert.equal(w.maximizeMode, 3)
    const area = fakeWorkspace.clientArea(3, w)
    assert.deepEqual(frameOf(w), [area.x, area.y, area.width, area.height])
    assert.deepEqual(w._maxRestore, { x: 10, y: 10, width: 800, height: 600 })
})

test('restored once shown: a custom-tiled window', () => {
    const rt = buildRuntime()
    const layout = makeCustomRoot(outputs[0])
    fakeWorkspace._customRoots.set(outputs[0], layout)
    const w = dueWhile(rt, otherDesktop, (one) => one._tileTo(layout.tiles[1].tiles[0]))
    assert.equal(w.tile, null)
    fakeWorkspace._showDesktop(1)
    rt.flushLater()
    assert.equal(w.tile, layout.tiles[1].tiles[0])
})

test('restored once shown: a quick-tiled window, however late it is shown', () => {
    const rt = buildRuntime()
    const w = dueWhile(rt, otherDesktop, (one) => one._tileTo(quickRootOf(outputs[0]).tiles[0]))
    advanceClock(rt, 25000)
    rt.tick()
    w._activate() // KWin activates it as it shows the desktop, before scripts hear of the switch
    fakeWorkspace._showDesktop(1)
    rt.flushLater()
    assert.equal(w.tile, quickRootOf(outputs[0]).tiles[0])
})

test('a window the user drags as it is shown again is not restored', () => {
    const rt = buildRuntime()
    const w = dueWhile(rt, otherDesktop)
    fakeWorkspace._showDesktop(1)
    w.emitMoveResizeStarted()
    w._setFrame({ x: 50, y: 60, width: 640, height: 480 })
    rt.flushLater()
    rt.tick()
    assert.equal(w._geometryWrites, 0)
    assert.deepEqual(frameOf(w), [50, 60, 640, 480])
})

test('hidden again before the event loop turned: still waiting, restored the next time', () => {
    const rt = buildRuntime()
    const w = dueWhile(rt, otherDesktop)
    fakeWorkspace._showDesktop(1)
    fakeWorkspace._showDesktop(2)
    rt.flushLater()
    assert.equal(w._geometryWrites, 0)
    fakeWorkspace._showDesktop(1)
    rt.flushLater()
    assert.deepEqual(frameOf(w), [10, 10, 800, 600])
})

test('a window closed, or still open at a logout, while its restore waits keeps the layout it waited for', () => {
    for (const end of [(rt, w) => w.emitClosed(), (rt) => rt.shutdown()]) {
        const rt = buildRuntime()
        const w = dueWhile(rt, otherDesktop, (one) => one.setMaximize(true, true))
        end(rt, w)
        const saves = savedApp(rt, 'app').w
        assert.deepEqual(saves.map((s) => [s.c, s.x, s.y, s.w, s.h, s.max]), [['One', 10, 10, 800, 600, 3]])
        assert.equal(w._connected('minimizedChanged'), 0)
    }
})

test('a window sent to another desktop while its restore waits is not restored, and saved where it is', () => {
    const rt = buildRuntime()
    const w = dueWhile(rt, otherDesktop)
    w._moveToDesktop(2)
    fakeWorkspace._showDesktop(1)
    fakeWorkspace._showDesktop(2)
    rt.flushLater()
    assert.equal(w._geometryWrites, 0)
    w.emitClosed()
    assert.deepEqual(savedApp(rt, 'app').d['desk-uuid-2'].w.map((s) => [s.x, s.y, s.w]), [[300, 300, 640]])
})

test('a window renamed to another app while its restore waits does not get the old app\'s layout', () => {
    const rt = buildRuntime()
    const w = dueWhile(rt, otherDesktop)
    w.desktopFileName = 'other.app'
    w._emit('desktopFileNameChanged')
    fakeWorkspace._showDesktop(1)
    rt.flushLater()
    assert.equal(w._geometryWrites, 0)
})

test('a late title matching a hidden window: waits too, and a rename to another app then writes nothing', () => {
    const rt = buildRuntime()
    const one = makeWindow({ cls: 'app', caption: 'One', x: 10, y: 10, width: 800, height: 600 })
    const two = makeWindow({ cls: 'app', caption: 'Two', x: 900, y: 10, width: 700, height: 500 })
    rt.trackWindow(one)
    rt.trackWindow(two)
    closeAll(one, two)
    const w = makeWindow({ cls: 'app', caption: 'Loading', x: 300, y: 300, width: 800, height: 600 })
    rt.trackWindow(w)
    otherDesktop()
    w.caption = 'One'
    w._emit('captionChanged')
    rt.flushLater()
    assert.ok(rt.getLogs().some((l) => l.includes('the window is hidden')), 'precondition: matched by its title while hidden')
    assert.equal(w._geometryWrites, 0)
    w.desktopFileName = 'other.app'
    w._emit('desktopFileNameChanged')
    rt.flushLater()
    assert.equal(w._geometryWrites, 0, 'nothing to undo: the old app\'s restore never touched it')
})

test('the timer stops while a restore waits for its window to be shown', () => {
    const rt = buildRuntime()
    dueWhile(rt, otherDesktop)
    rt.tick()
    assert.equal(rt.tickRef().running, false)
})

test('a window hidden while it waits for focus to go into its quick tile gets its time once shown', () => {
    for (const [late, tiled] of [[0, true], [Engine.RESTORE_TIMEOUT_MS + 1, false]]) {
        const rt = buildRuntime()
        saveTiled(rt, 'doc', makeQuickRoot(outputs[0]).tiles[0])
        const w = reopen(rt, 'doc')
        assert.equal(w.tile, null, 'precondition: waiting for focus')
        otherDesktop()
        rt.flushLater()
        advanceClock(rt, 25000)
        fakeWorkspace._showDesktop(1)
        rt.flushLater()
        advanceClock(rt, late)
        w._activate()
        assert.equal(w.tile, tiled ? quickRootOf(outputs[0]).tiles[0] : null, late + ' ms after it is shown')
    }
})

test('a window minimized while it waits for focus to go into its quick tile gets its time once brought back', () => {
    for (const [late, tiled] of [[0, true], [Engine.RESTORE_TIMEOUT_MS + 1, false]]) {
        const rt = buildRuntime()
        saveTiled(rt, 'doc', makeQuickRoot(outputs[0]).tiles[0])
        const w = reopen(rt, 'doc')
        w._minimize(true)
        rt.flushLater()
        otherDesktop()
        rt.flushLater()
        fakeWorkspace._showDesktop(1)
        rt.flushLater()
        advanceClock(rt, 25000)
        w._minimize(false)
        rt.flushLater()
        advanceClock(rt, late)
        w._activate()
        assert.equal(w.tile, tiled ? quickRootOf(outputs[0]).tiles[0] : null, late + ' ms after it is back')
    }
})

test('a window that opens minimized gets its time for focus and its quick tile once brought back', () => {
    for (const [late, tiled] of [[0, true], [Engine.RESTORE_TIMEOUT_MS + 1, false]]) {
        const rt = buildRuntime()
        saveTiled(rt, 'doc', makeQuickRoot(outputs[0]).tiles[0])
        const w = makeWindow({ cls: 'doc', caption: 'Doc', x: 40, y: 40, width: 960, height: 1080 })
        w.minimized = true
        rt.trackWindow(w)
        rt.flushLater()
        advanceClock(rt, 60000)
        w._minimize(false)
        rt.flushLater()
        advanceClock(rt, late)
        w._activate()
        assert.equal(w.tile, tiled ? quickRootOf(outputs[0]).tiles[0] : null, late + ' ms after it is back')
    }
})

test('a window hidden after its time for focus ran out does not get it back', () => {
    const rt = buildRuntime()
    saveTiled(rt, 'doc', makeQuickRoot(outputs[0]).tiles[0])
    const w = reopen(rt, 'doc')
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    otherDesktop()
    rt.flushLater()
    fakeWorkspace._showDesktop(1)
    rt.flushLater()
    w._activate()
    assert.equal(w.tile, null)
})

test('a window KWin activates as it shows its desktop goes into its quick tile, however late', () => {
    const rt = buildRuntime()
    saveTiled(rt, 'doc', makeQuickRoot(outputs[0]).tiles[0])
    const w = reopen(rt, 'doc')
    otherDesktop()
    rt.flushLater()
    advanceClock(rt, 25000)
    w._activate() // before scripts hear of the switch
    fakeWorkspace._showDesktop(1)
    rt.flushLater()
    assert.equal(w.tile, quickRootOf(outputs[0]).tiles[0])
})

// ---- activities ------------------------------------------------------------------------------
// An app's windows on each activity are a group of their own, as on each desktop. Tiles and
// monitors are the same on every activity, so a window sent to another keeps its place.

// Two activities, `act-1` shown. Set after buildRuntime, which starts with one.
function withActivities(blob = '{}', config = {}) {
    const rt = buildRuntime(blob, { perDesktop: false, ...config })
    fakeWorkspace.activities = ['act-1', 'act-2']
    return rt
}
const at = (x, fields = {}) => ({ cls: 'app', caption: 'Doc', x, y: x, width: 800, height: 600, ...fields })
const opened = (rt, fields) => {
    const w = makeWindow(fields)
    rt.trackWindow(w)
    return w
}
const appGroups = (rt) => Object.values(rt.liveRef()).filter((g) => g.cls === 'app')

test('an app open on one activity is restored on another', () => {
    const rt = withActivities()
    opened(rt, at(10)).emitClosed()
    opened(rt, at(300, { caption: 'Other' }))
    fakeWorkspace._showActivity('act-2')
    const w = opened(rt, at(500))
    assert.deepEqual(frameOf(w), [10, 10, 800, 600])
})

test('a close on one activity is saved while the app is open on another', () => {
    const rt = withActivities()
    opened(rt, at(10, { caption: 'One' }))
    const two = opened(rt, at(300, { caption: 'Two', activity: 'act-2' }))
    two._setFrame({ x: 420, y: 330, width: 700, height: 500 })
    two.emitClosed()
    advanceClock(rt, 5000)
    rt.tick()
    assert.deepEqual(savedApp(rt, 'app').w.map((s) => [s.c, s.x]), [['Two', 420]])
})

test('a logout saves the app\'s windows on every activity', () => {
    const rt = withActivities('{}', { perActivity: false }) // one layout for both
    opened(rt, at(10, { caption: 'One' }))
    opened(rt, at(300, { caption: 'Two', activity: 'act-2' }))
    opened(rt, at(400, { caption: 'Everywhere', activity: 'all' }))
    rt.shutdown()
    assert.deepEqual(savedApp(rt, 'app').w.map((s) => s.c).sort(), ['Everywhere', 'One', 'Two'])
})

test('one activity: windows opened before and after the activity service are one app', () => {
    const rt = buildRuntime()
    opened(rt, at(10)).emitClosed()
    opened(rt, at(300, { caption: 'Early', activity: 'all' }))
    const later = opened(rt, at(500, { caption: 'Doc' }))
    assert.equal(appGroups(rt).length, 1)
    assert.equal(later._geometryWrites, 0, 'a window of a running app')
})

test('a window on several or all of the activities is in a group of its own', () => {
    const rt = withActivities()
    fakeWorkspace.activities = ['act-1', 'act-2', 'act-3']
    const w = opened(rt, at(10))
    opened(rt, at(20, { activity: 'all' }))
    assert.equal(appGroups(rt).length, 2)
    w._moveToActivity('act-1', 'act-2')
    assert.equal(appGroups(rt).length, 1)
})

test('the only window sent to another activity leaves the app not running on the first', () => {
    const rt = withActivities()
    opened(rt, at(10)).emitClosed()
    const w = opened(rt, at(300))
    assert.deepEqual(frameOf(w), [10, 10, 800, 600], 'precondition: restored')
    w._moveToActivity('act-2')
    assert.deepEqual(frameOf(w), [10, 10, 800, 600], 'not moved')
    assert.deepEqual(frameOf(opened(rt, at(500))), [10, 10, 800, 600])
    assert.equal(rt.trackedRef()[w.internalId].label, 'app (desktop 1, activity act-2)')
})

test('a window sent to another activity before its restore is not restored', () => {
    const rt = withActivities()
    const one = opened(rt, at(10, { caption: 'One' }))
    const two = opened(rt, at(900, { caption: 'Two', width: 700 }))
    closeAll(one, two)
    const w = opened(rt, at(300, { caption: 'Starting', width: 640 }))
    w._moveToActivity('act-2')
    w.caption = 'One'
    w._emit('captionChanged')
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    rt.tick()
    assert.equal(w._geometryWrites, 0)
})

test('a window maximized from a tile and sent to another activity goes back into its tile', () => {
    const rt = withActivities()
    const { w, left } = tiledLeft(rt)
    w.setMaximize(true, true)
    rt.flushLater()
    w._moveToActivity('act-2')
    rt.flushLater()
    w.setMaximize(false, false)
    rt.flushLater()
    assert.equal(w.tile, left)
})

test('a window waiting for its quick tile and sent to another activity still gets it', () => {
    const rt = withActivities()
    saveTiled(rt, 'doc', makeQuickRoot(outputs[0]).tiles[0])
    const w = reopen(rt, 'doc')
    assert.equal(w.tile, null, 'precondition: waiting for focus')
    w._moveToActivity('act-2')
    w._activate()
    assert.equal(w.tile, quickRootOf(outputs[0]).tiles[0])
})

test('a window waiting for its quick tile and sent to a hidden activity gets its time once that is shown', () => {
    const rt = withActivities()
    saveTiled(rt, 'doc', makeQuickRoot(outputs[0]).tiles[0])
    const w = reopen(rt, 'doc')
    advanceClock(rt, 2000)
    w._moveToActivity('act-2')
    rt.flushLater()
    advanceClock(rt, 15000)
    fakeWorkspace._showActivity('act-2')
    rt.flushLater()
    w._activate()
    assert.equal(w.tile, quickRootOf(outputs[0]).tiles[0])
})

test('a change of activities that leaves the window where it was leaves its restore alone', () => {
    const rt = withActivities()
    const one = opened(rt, at(10, { caption: 'One' }))
    const two = opened(rt, at(900, { caption: 'Two', width: 700 }))
    closeAll(one, two)
    const w = opened(rt, at(300, { caption: 'One', width: 640 }))
    w._emit('activitiesChanged')
    fakeWorkspace._setActivities('act-1', 'act-2', 'act-3')
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    rt.tick()
    assert.deepEqual(frameOf(w), [10, 10, 800, 600])
})

test('a window waiting to be shown and sent to the activity shown is restored', () => {
    const rt = withActivities()
    const w = dueWhile(rt, () => fakeWorkspace._showActivity('act-2'))
    rt.flushLater()
    assert.equal(w._geometryWrites, 0, 'precondition: waiting')
    w._moveToActivity('act-2')
    rt.flushLater()
    assert.deepEqual(frameOf(w), [10, 10, 800, 600])
})

test('an activity added while windows are open regroups them without placing them', () => {
    const rt = buildRuntime()
    opened(rt, at(10)).emitClosed()
    const one = opened(rt, at(10))
    const early = opened(rt, at(300, { activity: 'all' }))
    assert.equal(appGroups(rt).length, 1, 'precondition: one app')
    const writes = [one._geometryWrites, early._geometryWrites]
    fakeWorkspace._setActivities('act-1', 'act-2')
    rt.flushLater()
    assert.equal(appGroups(rt).length, 2)
    assert.deepEqual([one._geometryWrites, early._geometryWrites], writes)
    fakeWorkspace._setActivities('act-1')
    assert.equal(appGroups(rt).length, 1)
})

test('a startup prompt on one activity doesn\'t hand over to a window on another', () => {
    for (const [activity, undone] of [['act-1', true], ['act-2', false]]) {
        const rt = withActivities()
        opened(rt, at(10, { caption: 'Main' })).emitClosed()
        advanceClock(rt, 60000)
        const splash = opened(rt, at(10, { caption: 'Splash' }))
        splash.pid = 7
        splash.emitClosed()
        assert.equal(savedApp(rt, 'app').w[0].c, 'Splash', 'precondition: saved')
        const main = makeWindow(at(500, { caption: 'Main', activity }))
        main.pid = 7
        rt.trackWindow(main)
        assert.equal(rt.getLogs().some((l) => l.includes('handed over')), undone, activity)
    }
})

test('a window sent to an activity makes the app run there', () => {
    const rt = withActivities()
    opened(rt, at(10)).emitClosed()
    const w = opened(rt, at(300, { caption: 'Other' }))
    w._moveToActivity('act-2')
    assert.equal(opened(rt, at(500, { activity: 'act-2' }))._geometryWrites, 0)
})

test('a startup prompt the user sent to another activity is not one that handed over', () => {
    const rt = withActivities()
    opened(rt, at(10, { caption: 'Main' })).emitClosed()
    advanceClock(rt, 60000)
    const splash = opened(rt, at(40, { caption: 'Splash', desktop: 2 }))
    splash.pid = 7
    splash._moveToActivity('act-2')
    splash.emitClosed()
    const main = makeWindow(at(500, { caption: 'Main', activity: 'act-2', desktop: 2 }))
    main.pid = 7
    rt.trackWindow(main)
    assert.equal(rt.getLogs().some((l) => l.includes('handed over')), false)
})

test('a window on a fallback screen still goes to its own once sent to another activity, not to another desktop', () => {
    const left = makeOutput('DP-1', 'SER-1', 0, 0, 1920, 1080)
    const right = makeOutput('HDMI-A-1', 'SER-2', 1920, 0, 1920, 1080)
    for (const [send, x] of [[(w) => w._moveToActivity('act-2'), 2000], [(w) => w._moveToDesktop(2), 80]]) {
        withScreens([left, right], (setScreens) => {
            const rt = withActivities()
            const saved = makeWindow(at(2000, { y: 100 }))
            saved._output = right
            rt.trackWindow(saved)
            saved.emitClosed()
            setScreens([left])
            const w = makeWindow(at(500))
            w._output = left
            rt.trackWindow(w)
            assert.equal(w.x, 80, 'precondition: on the fallback screen')
            send(w)
            setScreens([left, right])
            rt.reapplyProvisional()
            assert.equal(w.x, x)
        })
    }
})

test('a window renamed while it waits for its old app\'s quick tile does not go into it', () => {
    const rt = buildRuntime()
    opened(rt, at(70, { cls: 'other.app' })).emitClosed()
    saveTiled(rt, 'doc', makeQuickRoot(outputs[0]).tiles[0])
    const w = reopen(rt, 'doc')
    w.desktopFileName = 'other.app'
    w._emit('desktopFileNameChanged')
    rt.flushLater()
    w._activate()
    assert.equal(w.tile, null)
    assert.deepEqual(frameOf(w), [70, 70, 800, 600], 'restored as the new app')
})

test('activity changes are let go of with the window', () => {
    const rt = withActivities()
    const w = opened(rt, at(10))
    assert.equal(w._connected('activitiesChanged'), 1)
    w.emitClosed()
    assert.equal(w._connected('activitiesChanged'), 0)
})

// ---- layouts kept per activity (perActivity, on by default) ------------------------------------
const UUIDS = ['3f2504e0-4f89-41d3-9a0c-0305e82c3301', '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d']
const twoActivities = (blob, config) => {
    const rt = withActivities(blob, config)
    fakeWorkspace.activities = UUIDS
    fakeWorkspace._showActivity(UUIDS[0])
    return rt
}
const keysOf = (rt, cls = 'app') => Object.keys(savedApp(rt, cls).d).sort()
const FAR = { x: 900, y: 350, width: 700, height: 500 }

test('per activity: closed on one, later on the other, each reopens in its own place', () => {
    const rt = twoActivities()
    const one = opened(rt, at(10, { activity: UUIDS[0] }))
    const two = opened(rt, at(10, { ...FAR, activity: UUIDS[1] }))
    two._setFrame(FAR)
    two.emitClosed()
    advanceClock(rt, 60000)
    one.emitClosed()
    assert.deepEqual(frameOf(opened(rt, at(300, { activity: UUIDS[1] }))), [900, 350, 700, 500])
    assert.deepEqual(frameOf(opened(rt, at(300, { activity: UUIDS[0] }))), [10, 10, 800, 600])
})

test('per activity: alike windows saved at a logout each come back in their own place, whichever opens first', () => {
    let rt = twoActivities()
    opened(rt, at(10, { activity: UUIDS[0] }))
    opened(rt, at(700, { activity: UUIDS[1] }))
    rt.shutdown()
    rt = twoActivities(rt.blobRef())
    assert.equal(opened(rt, at(300, { activity: UUIDS[1] })).x, 700)
    assert.equal(opened(rt, at(300, { activity: UUIDS[0] })).x, 10)
})

test('per activity: an activity without a layout borrows the latest, and its close leaves the shared one alone', () => {
    const saves = [{ c: 'Doc', x: 100, y: 50, w: 900, h: 700, o: null }]
    const rt = twoActivities(JSON.stringify({ version: 2, apps: { app: { t: 1000000000, w: saves, d: { shared: { t: 1000000000, w: saves } } } } }))
    const w = opened(rt, at(300, { activity: UUIDS[1] }))
    assert.deepEqual(frameOf(w), [100, 50, 900, 700])
    advanceClock(rt, 60000)
    w._setFrame(FAR)
    w.emitClosed()
    const d = savedApp(rt, 'app').d
    assert.deepEqual(Object.keys(d).filter((k) => k.includes('@')), ['shared@' + UUIDS[1].slice(0, 23)])
    assert.equal(d.shared.w[0].x, 100)
})

test('per activity: an app 1.4.0 kept under its class still restores once from that', () => {
    for (const perDesktop of [false, true]) {
        const saves = [{ c: 'WhatsApp', x: 100, y: 50, w: 900, h: 700, o: null }]
        const rt = twoActivities(JSON.stringify({ version: 2, apps: { [CHROME]: { t: 1000000000, w: saves, d: { 'desk-uuid-1': { t: 1000000000, w: saves } } } } }), { perDesktop })
        const w = makeWindow(at(300, { cls: CHROME, caption: 'WhatsApp', activity: UUIDS[1] }))
        w.desktopFileName = WHATSAPP
        rt.trackWindow(w)
        assert.deepEqual(frameOf(w), [100, 50, 900, 700])
    }
})

test('per activity: the shared layout is still the all-activities windows\' own after a login', () => {
    let rt = twoActivities()
    const all = opened(rt, at(10, { activity: 'all' }))
    all.emitClosed()
    advanceClock(rt, 60000)
    opened(rt, at(700, { activity: UUIDS[1] })).emitClosed()
    rt = twoActivities(rt.blobRef())
    assert.equal(opened(rt, at(300, { activity: 'all' })).x, 10)
})

test('per activity off: an app comes back as it was last left, on any activity', () => {
    const rt = twoActivities('{}', { perActivity: false })
    opened(rt, at(10, { activity: UUIDS[0] })).emitClosed()
    advanceClock(rt, 60000)
    const two = opened(rt, at(300, { activity: UUIDS[1] }))
    assert.equal(two.x, 10)
    two._setFrame(FAR)
    two.emitClosed()
    assert.deepEqual(keysOf(rt), ['shared'])
    assert.equal(opened(rt, at(300, { activity: UUIDS[0] })).x, 900)
})

test('per activity switched off: the latest layout, from any activity, is the shared one', () => {
    let rt = twoActivities()
    opened(rt, at(10, { activity: 'all' })).emitClosed()
    advanceClock(rt, 60000)
    const two = opened(rt, at(10, { activity: UUIDS[1] }))
    two._setFrame(FAR)
    two.emitClosed()
    rt = twoActivities(rt.blobRef(), { perActivity: false })
    assert.equal(opened(rt, at(300, { activity: UUIDS[0] })).x, 900)
})

test('one activity: the saved keys are the ones of earlier versions', () => {
    for (const [perDesktop, key] of [[false, 'shared'], [true, 'desk-uuid-1']]) {
        const rt = buildRuntime('{}', { perDesktop })
        opened(rt, at(10)).emitClosed()
        assert.deepEqual(keysOf(rt), [key])
    }
})

test('per desktop and per activity: a layout for each, kept across a login', () => {
    let rt = twoActivities('{}', { perDesktop: true })
    const places = [[1, 0, 10], [1, 1, 110], [2, 0, 210], [2, 1, 310]]
    for (const [desktop, n, x] of places) opened(rt, at(x, { desktop, activity: UUIDS[n] }))
    rt.shutdown()
    assert.equal(keysOf(rt).length, 4)
    rt = twoActivities(rt.blobRef(), { perDesktop: true })
    assert.ok(rt.getLogs().some((l) => l.includes('loaded 4 saved window(s)')))
    for (const [desktop, n, x] of places.reverse()) assert.equal(opened(rt, at(500, { desktop, activity: UUIDS[n] })).x, x)
})

test('per desktop and per activity, upgraded: each desktop\'s own layout is borrowed, not the latest from another', () => {
    const layout = (x, t) => ({ t, w: [{ c: 'Doc', x, y: 50, w: 900, h: 700, o: null }] })
    const blob = JSON.stringify({ version: 2, apps: { app: { ...layout(700, 1000000000),
        d: { 'desk-uuid-1': layout(100, 999000000), 'desk-uuid-2': layout(700, 1000000000) } } } })
    for (const [desktop, x] of [[1, 100], [2, 700], [3, 700]]) {
        const rt = twoActivities(blob, { perDesktop: true })
        const w = opened(rt, at(300, { desktop, activity: UUIDS[0] }))
        assert.equal(w.x, x, 'desktop ' + desktop)
        advanceClock(rt, 60000)
        w.emitClosed()
        const d = savedApp(rt, 'app').d
        assert.equal(d['desk-uuid-1'].w[0].x, 100, 'read only')
        assert.equal(d['desk-uuid-2'].w[0].x, 700, 'read only')
    }
})

test('per desktop and per activity: a new activity borrows the desktop\'s layout used last, from any activity', () => {
    const rt = twoActivities('{}', { perDesktop: true })
    fakeWorkspace.activities = [...UUIDS, 'act-3']
    opened(rt, at(10, { activity: 'all' })).emitClosed()
    advanceClock(rt, 60000)
    const two = opened(rt, at(300, { activity: UUIDS[1] })) // borrows the first's place
    two._setFrame({ x: 700, y: 700, width: 800, height: 600 })
    two.emitClosed()
    advanceClock(rt, 60000)
    const elsewhere = opened(rt, at(10, { desktop: 2, activity: UUIDS[0] }))
    elsewhere._setFrame(FAR)
    elsewhere.emitClosed()
    assert.equal(opened(rt, at(300, { activity: 'act-3' })).x, 700)
})

test('the windows loaded are counted per activity too', () => {
    let rt = twoActivities()
    opened(rt, at(10, { activity: UUIDS[0] }))
    opened(rt, at(700, { activity: UUIDS[1] }))
    rt.shutdown()
    rt = twoActivities(rt.blobRef())
    assert.ok(rt.getLogs().some((l) => l.includes('loaded 2 saved window(s)')), rt.getLogs()[0])
})

// ---- KWin's window placement set to Maximized --------------------------------------------------
// KWin maximizes every new window then, as if the app had asked for it.
const PLACES_MAXIMIZED = { 'Windows/Placement': 'Maximizing' }
// The app's window as KWin opens it, saved as `save` at its last close.
function opensMaximized(save, { kwinrc = PLACES_MAXIMIZED, mode = 3, adopted = false } = {}) {
    const blob = savedLayouts({ app: [{ c: 'Doc', x: 100, y: 50, w: 900, h: 700, o: null, ...save }] })
    const rt = buildRuntime(blob, {}, null, kwinrc)
    const w = makeWindow({ cls: 'app', caption: 'Doc', x: 0, y: 0, width: 1920, height: 1080 })
    w.maximizeMode = mode
    rt.trackWindow(w, adopted)
    return { rt, w }
}

test('placed maximized by KWin: a window saved floating is restored', () => {
    const { rt, w } = opensMaximized({})
    assert.equal(w.maximizeMode, 0)
    assert.deepEqual(frameOf(w), [100, 50, 900, 700])
    assert.ok(rt.rulesFiles.length && rt.rulesFiles.every((f) => f.destroyed), 'KWin\'s config was read, then let go')
})

test('placed maximized by KWin: restored also when the app takes the un-maximize later (Wayland)', () => {
    const blob = savedLayouts({ app: [{ c: 'Doc', x: 100, y: 50, w: 900, h: 700, o: null }] })
    const rt = buildRuntime(blob, {}, null, PLACES_MAXIMIZED)
    const w = makeWindow({ cls: 'app', caption: 'Doc', x: 0, y: 0, width: 1920, height: 1080 })
    w.maximizeMode = 3
    w._async = true
    w._asyncMaximize = true
    rt.trackWindow(w)
    rt.tick()
    assert.equal(w.maximizeMode, 3, 'precondition: not followed yet')
    w._confirmPending()
    w._commit()
    rt.tick()
    assert.equal(w.maximizeMode, 0)
    assert.deepEqual(frameOf(w), [100, 50, 900, 700])
})

test('placed maximized by KWin: a tiled window goes back into its tile', () => {
    const rt = buildRuntime('{}', {}, null, PLACES_MAXIMIZED)
    const layout = makeCustomRoot(outputs[0])
    fakeWorkspace._customRoots.set(outputs[0], layout)
    saveTiled(rt, 'doc', layout.tiles[1].tiles[0])
    const w = makeWindow({ cls: 'doc', caption: 'Doc', x: 0, y: 0, width: 1920, height: 1080 })
    w.maximizeMode = 3
    rt.trackWindow(w)
    assert.equal(w.tile, layout.tiles[1].tiles[0])
    assert.equal(w.maximizeMode, 0)
})

test('placed maximized by KWin: a window saved maximized stays so, with its normal size to return to', () => {
    const { w } = opensMaximized({ max: 3 })
    assert.equal(w.maximizeMode, 3)
    assert.deepEqual(w._maxRestore, { x: 100, y: 50, width: 900, height: 700 })
})

test('opened maximized otherwise (by the app, with another placement or none set; one way; before the script): left so', () => {
    for (const opening of [{ kwinrc: null }, { kwinrc: {} }, { kwinrc: { 'Windows/Placement': 'Centered' } }, { mode: 1 }, { adopted: true }]) {
        const { w } = opensMaximized({}, opening)
        assert.equal(w.maximizeMode, opening.mode || 3, JSON.stringify(opening))
        assert.equal(w._geometryWrites, 0, JSON.stringify(opening))
    }
})

test('placed maximized by KWin: one the user maximized again meanwhile stays maximized', () => {
    // Two saved alike: the window waits for its restore.
    const blob = savedLayouts({ app: [{ c: 'One', x: 100, y: 50, w: 900, h: 700, o: null }, { c: 'Two', x: 900, y: 50, w: 900, h: 700, o: null }] })
    const rt = buildRuntime(blob, {}, null, PLACES_MAXIMIZED)
    const w = makeWindow({ cls: 'app', caption: 'Loading', x: 0, y: 0, width: 1920, height: 1080 })
    w.maximizeMode = 3
    rt.trackWindow(w)
    w.setMaximize(false, false)
    w.setMaximize(true, true)
    w.caption = 'One'
    w._emit('captionChanged')
    rt.flushLater()
    advanceClock(rt, Engine.RESTORE_TIMEOUT_MS + 1)
    rt.tick()
    assert.equal(w.maximizeMode, 3)
})

test('placed maximized by KWin: renamed to an app with nothing saved, it is maximized again, as KWin opened it', () => {
    const rt = buildRuntime(savedLayouts({ [CHROME]: [{ c: 'Google Chrome', x: 40, y: 40, w: 945, h: 693, o: null }] }), {}, null, PLACES_MAXIMIZED)
    const app = makeWindow({ cls: CHROME, caption: 'Google Chrome', x: 0, y: 0, width: 1920, height: 1080 })
    app.maximizeMode = 3
    rt.trackWindow(app)
    assert.equal(app.maximizeMode, 0, 'precondition: restored as the browser')
    renameTo(app, 'com.google.Chrome.chrome-wah-new', 'New web app')
    assert.equal(app.maximizeMode, 3)
})

test('placed maximized by KWin: renamed to an app saved floating, it is restored as that app', () => {
    const rt = buildRuntime(savedLayouts({
        [CHROME]: [{ c: 'Google Chrome', x: 40, y: 40, w: 945, h: 693, o: null }],
        [WHATSAPP]: [{ c: 'WhatsApp', x: 300, y: 200, w: 900, h: 700, o: null }]
    }), {}, null, PLACES_MAXIMIZED)
    const app = makeWindow({ cls: CHROME, caption: 'Google Chrome', x: 0, y: 0, width: 1920, height: 1080 })
    app.maximizeMode = 3
    rt.trackWindow(app)
    renameTo(app, WHATSAPP, 'WhatsApp')
    assert.equal(app.maximizeMode, 0)
    assert.deepEqual(frameOf(app), [300, 200, 900, 700])
})

test('a maximized window passing through another save\'s title waits: a maximized save left may be its own', () => {
    const rt = buildRuntime()
    const loading = onMonitor(rt, 'firefox', 0, { x: 100, y: 100, width: 960, height: 700 }, 'Sign in — Mozilla Firefox')
    const inbox = onMonitor(rt, 'firefox', 1, { x: 2000, y: 100, width: 1300, height: 800 }, 'Inbox — Mozilla Firefox')
    inbox.setMaximize(true, true)
    loading.emitClosed()
    inbox.emitClosed()
    advanceClock(rt, 4000)
    const w = makeWindow({ cls: 'firefox', caption: 'Mozilla Firefox', x: 0, y: 0, width: 1920, height: 1080 })
    w.maximizeMode = 3
    rt.trackWindow(w)
    retitle(w, 'Sign in — Mozilla Firefox')
    assert.equal(rt.trackedRef()[w.internalId].assigned, false, 'not by the title on the way')
    assert.equal(w._geometryWrites, 0, 'nor placed meanwhile: that save isn\'t maximized')
    retitle(w, 'Inbox — Mozilla Firefox')
    assert.equal(rt.trackedRef()[w.internalId].restoredFrom.save.caption, 'Inbox — Mozilla Firefox')
})

// Two browser windows, both closed maximized: "Sign in" on DP-1, then "Inbox" on HDMI-A-1.
function quitMaximized(rt) {
    const signIn = onMonitor(rt, 'firefox', 0, { x: 100, y: 100, width: 960, height: 700 }, 'Sign in — Mozilla Firefox')
    const inbox = onMonitor(rt, 'firefox', 1, { x: 2000, y: 100, width: 1200, height: 800 }, 'Inbox — Mozilla Firefox')
    for (const w of [signIn, inbox]) w.setMaximize(true, true)
    signIn.emitClosed()
    inbox.emitClosed()
    advanceClock(rt, 4000)
}
const openMaximized = (rt) => {
    const w = makeWindow({ cls: 'firefox', caption: 'Mozilla Firefox', x: 0, y: 0, width: 1920, height: 1080 })
    w.maximizeMode = 3
    rt.trackWindow(w)
    return w
}
// Where it was last maximized from: the normal geometry of a save (the fake window keeps its monitor).
const placedAt = (w) => w._maxRestore && w._maxRestore.x
const deadline = (rt) => { advanceClock(rt, 11000); rt.onTick() }

test('a maximized window titled like a maximized save goes there at once, though another maximized save is left', () => {
    const rt = buildRuntime()
    quitMaximized(rt)
    const w = openMaximized(rt)
    retitle(w, 'Inbox — Mozilla Firefox')
    assert.deepEqual([placedAt(w), w.maximizeMode], [2000, 3], 'on HDMI-A-1, maximized')
    const writes = w._geometryWrites
    deadline(rt)
    assert.equal(w._geometryWrites, writes, 'confirmed at the deadline, not placed again')
    assert.equal(rt.trackedRef()[w.internalId].assigned, true)
    assert.equal(groupOf(rt, 'firefox').session, null)
})

test('a maximized window placed by a title on the way moves on to the save of its own title', () => {
    const rt = buildRuntime()
    quitMaximized(rt)
    const w = openMaximized(rt)
    retitle(w, 'Sign in — Mozilla Firefox')
    assert.equal(placedAt(w), 100)
    retitle(w, 'Inbox — Mozilla Firefox')
    assert.deepEqual([placedAt(w), w.maximizeMode], [2000, 3])
    deadline(rt)
    w._output = outputs[1] // KWin follows the move
    w.emitClosed()
    const saved = savedApp(rt, 'firefox').d['desk-uuid-1'].w
    assert.deepEqual(saved.map((s) => [s.c, s.o.n, s.max, s.w]).sort(),
        [['Inbox — Mozilla Firefox', 'HDMI-A-1', 3, 1200], ['Sign in — Mozilla Firefox', 'DP-1', 3, 960]])
})

test('a maximized window placed by its title stays when the user browses on to a page no save has', () => {
    const rt = buildRuntime()
    quitMaximized(rt)
    const w = openMaximized(rt)
    retitle(w, 'Inbox — Mozilla Firefox')
    const writes = w._geometryWrites
    retitle(w, 'Sign-in — Mozilla Firefox') // alike, not the save's own title
    deadline(rt)
    assert.deepEqual([placedAt(w), w._geometryWrites], [2000, writes])
})

test('a maximized window placed by its title and un-maximized by the user is left alone', () => {
    const rt = buildRuntime()
    quitMaximized(rt)
    const w = openMaximized(rt)
    retitle(w, 'Inbox — Mozilla Firefox')
    w.setMaximize(false, false)
    const writes = w._geometryWrites
    retitle(w, 'Sign in — Mozilla Firefox')
    deadline(rt)
    assert.deepEqual([w.maximizeMode, w._geometryWrites], [0, writes])
})

test('two maximized windows opening together, one passing through the other\'s title, each go to their own save', () => {
    const rt = buildRuntime()
    quitMaximized(rt)
    const inbox = openMaximized(rt)
    retitle(inbox, 'Sign in — Mozilla Firefox')
    const signIn = openMaximized(rt)
    retitle(signIn, 'Sign in — Mozilla Firefox')
    retitle(inbox, 'Inbox — Mozilla Firefox')
    deadline(rt)
    assert.deepEqual([placedAt(inbox), placedAt(signIn)], [2000, 100])
    assert.deepEqual([inbox, signIn].map((w) => rt.trackedRef()[w.internalId].restoredFrom.save.caption.split(' —')[0]), ['Inbox', 'Sign in'])
})

test('a maximized window that gets its title while hidden waits, as any restore', () => {
    const rt = buildRuntime()
    quitMaximized(rt)
    const w = openMaximized(rt)
    w.minimized = true
    retitle(w, 'Inbox — Mozilla Firefox')
    assert.equal(w._geometryWrites, 0)
    deadline(rt)
    assert.equal(rt.trackedRef()[w.internalId].held.caption, 'Inbox — Mozilla Firefox')
})

test('a maximized window placed by its title gives way to a window that is that save\'s by title and size', () => {
    const rt = buildRuntime()
    quitMaximized(rt)
    const w = openMaximized(rt)
    retitle(w, 'Inbox — Mozilla Firefox')
    const own = onMonitor(rt, 'firefox', 1, { x: 2050, y: 150, width: 1200, height: 800 }, 'Inbox — Mozilla Firefox')
    deadline(rt)
    assert.deepEqual([placedAt(own), placedAt(w)], [2000, 100], 'each on a save of its own')
})

test('a maximized window placed by its title and then renamed to another app keeps nothing of that placement', () => {
    const rt = buildRuntime()
    quitMaximized(rt)
    const w = openMaximized(rt)
    retitle(w, 'Inbox — Mozilla Firefox')
    assert.equal(rt.trackedRef()[w.internalId].likely.caption, 'Inbox — Mozilla Firefox')
    w.desktopFileName = 'webapp'
    w.resourceClass = 'webapp'
    w._emit('desktopFileNameChanged')
    assert.equal(rt.trackedRef()[w.internalId].likely, null)
})

test('a maximized window placed by its title and un-maximized stays put when another window takes that save', () => {
    const rt = buildRuntime()
    quitMaximized(rt)
    const w = openMaximized(rt)
    retitle(w, 'Inbox — Mozilla Firefox')
    w.setMaximize(false, false)
    const writes = w._geometryWrites
    onMonitor(rt, 'firefox', 1, { x: 2050, y: 150, width: 1200, height: 800 }, 'Inbox — Mozilla Firefox')
    deadline(rt)
    assert.deepEqual([w.maximizeMode, w._geometryWrites], [0, writes])
})

test('a maximized window placed by its title and dragged elsewhere takes its save along, as any restored window', () => {
    const rt = buildRuntime()
    quitMaximized(rt)
    const w = openMaximized(rt)
    retitle(w, 'Inbox — Mozilla Firefox')
    w._output = outputs[1]
    w._dragOutOfMaximize(300, 200)
    w._output = outputs[0]
    w.emitMoveResizeFinished()
    retitle(w, 'Sign in — Mozilla Firefox')
    deadline(rt)
    assert.equal(w.maximizeMode, 0)
    w.emitClosed()
    const saved = savedApp(rt, 'firefox').d['desk-uuid-1'].w
    assert.deepEqual(saved.map((s) => s.o.n), ['DP-1'], 'nothing left on the monitor it was dragged from')
})

test('a maximized window whose un-maximize isn\'t confirmed yet isn\'t maximized again by its title', () => {
    const rt = buildRuntime()
    quitMaximized(rt)
    const w = openMaximized(rt)
    w._asyncMaximize = true
    w.setMaximize(false, false)
    retitle(w, 'Inbox — Mozilla Firefox')
    assert.equal(w._geometryWrites, 0)
    assert.equal(w._pendingMaximize, 0)
})

test('a maximized window titled like a save on a missing monitor, or one maximized one way, waits', () => {
    for (const how of ['missing', 'one way']) {
        const rt = buildRuntime()
        quitMaximized(rt)
        const w = openMaximized(rt)
        const save = groupOf(rt, 'firefox').session.saves.find((s) => s.caption.startsWith('Inbox'))
        if (how === 'missing') save.output = { ...save.output, serial: 'gone', name: 'gone' }
        else save.maximized = 1
        retitle(w, 'Inbox — Mozilla Firefox')
        assert.equal(w._geometryWrites, 0, how)
    }
})

test('a window KWin\'s placement maximized isn\'t placed by its title before its restore is settled', () => {
    const rt = buildRuntime('{}', {}, null, PLACES_MAXIMIZED)
    quitMaximized(rt)
    const w = openMaximized(rt)
    retitle(w, 'Inbox — Mozilla Firefox')
    assert.equal(w._geometryWrites, 0)
    deadline(rt)
    assert.deepEqual([placedAt(w), w.maximizeMode], [2000, 3])
})

test('the save a maximized window was placed by is its own once the user takes the window, free if the app was another', () => {
    const steps = {
        dragged: (w) => w.emitMoveResizeStarted(),
        'sent to desktop 2': (w) => { w.desktops = [fakeWorkspace.desktops[1]]; w._emit('desktopsChanged') },
        renamed: (w) => { w.desktopFileName = w.resourceClass = 'webapp'; w._emit('desktopFileNameChanged') }
    }
    for (const [how, step] of Object.entries(steps)) {
        for (const othersNow of [false, true]) {
            const rt = buildRuntime()
            quitMaximized(rt)
            const w = openMaximized(rt)
            const waiting = openMaximized(rt) // keeps the session
            retitle(w, 'Inbox — Mozilla Firefox')
            const { session } = groupOf(rt, 'firefox')
            const entry = rt.trackedRef()[w.internalId]
            const index = session.saves.indexOf(entry.likely)
            assert.notEqual(index, -1, how)
            if (othersNow) { session.taken[index] = true; session.remaining-- }
            step(w)
            const kept = how !== 'renamed'
            assert.equal(!!session.taken[index], kept || othersNow, how)
            assert.equal(session.remaining, kept || othersNow ? 1 : 2, how)
            assert.equal(entry.placedFrom, kept && !othersNow ? session.saves[index] : null, how)
            assert.deepEqual([entry.likely, session.pending], [null, [waiting.internalId]], how)
        }
    }
})

test('a window KWin\'s placement maximized waits through another save\'s title: any save left may be its own', () => {
    const rt = buildRuntime('{}', {}, null, PLACES_MAXIMIZED)
    const signIn = onMonitor(rt, 'firefox', 0, { x: 100, y: 100, width: 960, height: 700 }, 'Sign in — Mozilla Firefox')
    const inbox = onMonitor(rt, 'firefox', 1, { x: 2000, y: 100, width: 1200, height: 800 }, 'Inbox — Mozilla Firefox')
    signIn.emitClosed()
    inbox.emitClosed()
    advanceClock(rt, 4000)
    const w = openMaximized(rt)
    retitle(w, 'Sign in — Mozilla Firefox')
    assert.equal(w._geometryWrites, 0)
    retitle(w, 'Inbox — Mozilla Firefox')
    deadline(rt)
    assert.deepEqual([w.x, w.y, w.maximizeMode], [2000, 100, 0])
})

test('a maximized window left without a save at the deadline keeps no claim on the one another window took', () => {
    const rt = buildRuntime()
    const windows = [
        onMonitor(rt, 'firefox', 0, { x: 50, y: 50, width: 700, height: 500 }, 'Calendar — Mozilla Firefox'),
        onMonitor(rt, 'firefox', 0, { x: 100, y: 100, width: 960, height: 700 }, 'Sign in — Mozilla Firefox'),
        onMonitor(rt, 'firefox', 1, { x: 2000, y: 100, width: 1200, height: 800 }, 'Inbox — Mozilla Firefox')
    ]
    windows[1].setMaximize(true, true)
    windows[2].setMaximize(true, true)
    for (const closed of windows) closed.emitClosed()
    advanceClock(rt, 4000)
    const w = openMaximized(rt)
    retitle(w, 'Inbox — Mozilla Firefox')
    const entry = rt.trackedRef()[w.internalId]
    assert.ok(entry.likely, 'precondition')
    const own = onMonitor(rt, 'firefox', 1, { x: 2050, y: 150, width: 1200, height: 800 }, 'Inbox — Mozilla Firefox')
    deadline(rt)
    assert.ok(rt.trackedRef()[own.internalId].placedFrom)
    assert.deepEqual([entry.likely, entry.placedFrom], [null, null])
})

test('a maximized window placed by its title that can\'t be placed again for now (full screen) keeps that save', () => {
    const rt = buildRuntime()
    quitMaximized(rt)
    const w = openMaximized(rt)
    retitle(w, 'Sign in — Mozilla Firefox')
    const entry = rt.trackedRef()[w.internalId]
    w.fullScreen = true
    retitle(w, 'Inbox — Mozilla Firefox')
    assert.equal(entry.likely, entry.placedFrom)
    assert.equal(entry.likely.caption, 'Sign in — Mozilla Firefox')
})

test('the user taking the last window placed by its title ends the restore', () => {
    const rt = buildRuntime()
    quitMaximized(rt)
    const [a, b] = [openMaximized(rt), openMaximized(rt)]
    retitle(a, 'Inbox — Mozilla Firefox')
    retitle(b, 'Sign in — Mozilla Firefox')
    for (const w of [a, b]) w.emitMoveResizeStarted()
    rt.onTick()
    assert.equal(groupOf(rt, 'firefox').session, null)
})

test('an app\'s only window, restored maximized and then renamed to another app, is un-maximized without an error', () => {
    const rt = buildRuntime()
    const first = onMonitor(rt, 'browser', 0, { x: 100, y: 100, width: 960, height: 700 }, 'Page')
    first.setMaximize(true, true)
    first.emitClosed()
    advanceClock(rt, 4000)
    const w = onMonitor(rt, 'browser', 0, { x: 300, y: 200, width: 800, height: 600 }, 'Page')
    assert.equal(w.maximizeMode, 3, 'precondition')
    w.desktopFileName = w.resourceClass = 'webapp'
    w._emit('desktopFileNameChanged')
    assert.equal(w.maximizeMode, 0)
    assert.deepEqual(rt.getLogs().filter((l) => l.includes('failed')), [])
})

test('a maximized window placed by its title and then on another page gives way to the one with that title now', () => {
    const rt = buildRuntime()
    quitMaximized(rt)
    const first = openMaximized(rt)
    retitle(first, 'Inbox — Mozilla Firefox')
    retitle(first, 'News — Mozilla Firefox')
    const second = openMaximized(rt)
    retitle(second, 'Inbox — Mozilla Firefox')
    deadline(rt)
    const saveOf = (w) => rt.trackedRef()[w.internalId].restoredFrom.save.caption
    assert.deepEqual([first, second].map(saveOf), ['Sign in — Mozilla Firefox', 'Inbox — Mozilla Firefox'])
})

test('a maximized window placed by its title and sent to another monitor isn\'t moved by its title any more', () => {
    const rt = buildRuntime()
    quitMaximized(rt)
    const w = openMaximized(rt)
    retitle(w, 'Inbox — Mozilla Firefox')
    const entry = rt.trackedRef()[w.internalId]
    w._output = outputs[1]
    w._emit('outputChanged')
    assert.ok(entry.likely, 'its own placement isn\'t the user\'s')
    w._output = outputs[0] // KWin's "Window to next screen": no move started, still maximized
    w._emit('outputChanged')
    const writes = w._geometryWrites
    retitle(w, 'Sign in — Mozilla Firefox')
    deadline(rt)
    assert.equal(w._geometryWrites, writes)
    assert.equal(entry.placedFrom.caption, 'Inbox — Mozilla Firefox')
})

test('KWin\'s window placement is read once per window opening maximized, however many wait and change title', () => {
    const rt = buildRuntime('{}', {}, null, PLACES_MAXIMIZED)
    quitMaximized(rt)
    const reads = rt.rulesFiles.length
    const windows = Array.from({ length: 6 }, () => openMaximized(rt))
    for (const title of ['News', 'Weather', 'Maps']) for (const w of windows) retitle(w, title + ' — Mozilla Firefox')
    assert.equal(rt.rulesFiles.length - reads, windows.length)
})
