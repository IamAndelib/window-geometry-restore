.pragma library

// Pure logic for main.qml (no KWin): the saved-data format, matching windows to saves, the
// exclusion list and KWin window rules, plus the timings main.qml runs on.
//
// Saved data, compact on purpose (it lives in a single KConfig entry):
//   root: { version: SCHEMA_VERSION, apps: { appKey: app } }  (appKeyFor: the desktop file
//         name, or the window class)
//   app:  { t: lastAccessTime, w: [saves], d: { desktopKey: { t, w: [saves] } },
//           o: [{ k: appKey, c: caption }] }  optional: how this app's windows open before KWin
//              names them (as app k, titled c; a web app named by a rule on its title)
//         d holds one layout per virtual desktop (key: the desktop's id, or '*' for windows on
//         all or several desktops), or SHARED_KEY: the one layout all desktops share (the
//         default setting). Each is kept per activity when there are several (activityLayoutKey):
//         '<key>@<start of the activity's id>'. w is the latest layout from any desktop: what a key without a layout
//         restores, and what versions without d read.
//   save: { c: caption, x: globalX, y: globalY, w: width, h: height,
//           o: { x, y, s: outputSerial, n: outputName }  output-relative position,
//           t: tile (only when tiled at close):
//              { k: 'q', i: quickTileIndex, g: { x, y, w, h } }  KWin's order: L, R, T, B, TL,
//                 TR, BL, BR; g is the tile's relativeGeometry (where the shared split was)
//              { k: 'c', p: [childIndexes], g: { x, y, w, h } }  custom tile, relativeGeometry
//           f: { x, y, w, h, o }  pre-tile (floating) geometry, same shape as the save's own,
//           max: KWin's maximize mode (1 vertical, 2 horizontal, 3 both; only when maximized
//                at close; x/y/w/h are then the normal geometry to return to),
//           mt: the tile it was in before it was maximized (only when maximized at close, from a
//               tile), same shape as t; the window goes back to it, not to the geometry,
//           ct: close time (ms, increasing in close order; closeRanks),
//           fr: 1 if KWin drew a title bar on it, 0 if not (unknown when missing; framedUnlike) }
// Runtime saves (makeSave) use long names, never mutated: caption, x, y, width, height,
// output { x, y, serial, name }, tile { kind, index | path, rel }, free, maximized (0-3), maxTile, closedAt,
// framed (true, false or null), closedOn (runtime only, not saved).
// v1 blobs (which also stored desktop/activities/state flags) decode fine; those fields are
// ignored.

// Saved data
var SCHEMA_VERSION = 2
var EXPIRY_MS = 30 * 24 * 60 * 60 * 1000
var MAX_APPS = 500
var MAX_DESKTOP_KEY = 64
// The layout key all desktops share when they aren't remembered separately (main.qml
// layoutKeyOf). Not '*', the windows on all desktops' own layout when they are.
var SHARED_KEY = 'shared'
// Between a layout's desktop part (a desktop's id, '*' or SHARED_KEY) and its activity's
// (activityLayoutKey): in neither of them.
var ACTIVITY_MARK = '@'
var MAX_TILE_DEPTH = 32

// Matching and timings (main.qml)
var CAPTION_FALLBACK = 80
var BURST_MS = 1500
var RESTORE_TIMEOUT_MS = 10000
// A window saved maximized waits this long for focus to go into its quick tile, then is maximized
// without it: KWin normally activates a new window in the same event, so this covers a slow one.
var MAXIMIZE_TILE_WAIT_MS = 1000
// A window renamed this soon after opening, untouched, teaches how its app opens (observed:
// ~0.8 s; a user navigating a browser tab takes longer). A predicted window that isn't renamed
// within PREDICTION_MS was mispredicted: then it is no longer fresh, so it only changes app.
var LEARN_MS = 3000
var PREDICTION_MS = RESTORE_TIMEOUT_MS
// A splash screen or startup prompt hands over to the app's window within this (main.qml
// handOff; LibreOffice's splash: ~0.8 s).
var HANDOFF_MS = 3000
var MAX_OPENINGS = 4
// Titles are app-controlled and may be huge: stored, matched and tested against rules only up
// to this length (matching is O(length) per pair, and saved titles are kept on disk).
var MAX_CAPTION = 256
var MAX_SAVES = 32
var RETRY_MAX_AGE_MS = 10000
var MAX_GEOMETRY_TRIES = 3
// An app may set a size of its own just after the restore (Firefox reopened after a crash: 0.1 to
// 0.3 s later). The window is put back if that happens within this of being seen in its place.
var IN_PLACE_MS = 2000
var TICK_MS = 250
var MAX_BUFFER = 64
// The latest time a Date can hold (ms).
var MAX_TIME = 8.64e15

// Tiles. KWin creates the quick tiles in this order; the actions quick-tile the active window.
/** @type {KQuickTileAction[]} */
var QUICK_TILE_ACTIONS = [
    'slotWindowQuickTileLeft', 'slotWindowQuickTileRight', 'slotWindowQuickTileTop', 'slotWindowQuickTileBottom',
    'slotWindowQuickTileTopLeft', 'slotWindowQuickTileTopRight', 'slotWindowQuickTileBottomLeft', 'slotWindowQuickTileBottomRight'
]
var QUICK_TILES = QUICK_TILE_ACTIONS.length
var TILE_TOLERANCE = 0.01

/**
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function numberOr(value, fallback) {
    var n = typeof value === 'number' ? value : parseFloat(/** @type {string} */ (value))
    return isFinite(n) ? n : fallback
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @param {string} text
 * @returns {ExclusionList}
 */
function parseList(text) {
    /** @type {ExclusionList} */
    var parsed = { exact: [], patterns: [] }
    if (!text) return parsed
    var lines = String(text).split(/\r?\n/)
    for (var i = 0; i < lines.length; i++) {
        var line = lines[i].trim().toLowerCase()
        if (!line) continue
        if (line.indexOf('*') === -1) parsed.exact.push(line)
        else parsed.patterns.push(line.split('*'))
    }
    return parsed
}

// The key an app's windows are grouped and saved under: its desktop file name when that names
// a different app than its window class, else the class. A Flatpak's windows all report the
// Flatpak's id as their class on Wayland, so a browser's web apps are told apart only by the
// desktop file name a KWin rule (or StartupWMClass) gives them. A difference in case alone
// keeps the class, so existing saves stay where they are.
/**
 * @param {unknown} resourceClass
 * @param {unknown} desktopFileName
 * @returns {string}
 */
function appKeyFor(resourceClass, desktopFileName) {
    var cls = String(resourceClass || '').trim()
    var df = String(desktopFileName || '').trim()
    return df && df.toLowerCase() !== cls.toLowerCase() ? df : cls
}

// Whether `key` names an app inside `cls`, as a Flatpak browser's web apps do: Flatpak only
// exports desktop files named after the Flatpak's id (com.google.Chrome.chrome-wah-...).
// Such an app shared its class's saved layout with the browser.
/**
 * @param {string} key
 * @param {string | null} cls
 * @returns {boolean}
 */
function isSubApp(key, cls) {
    return !!cls && String(key).toLowerCase().indexOf(String(cls).toLowerCase() + '.') === 0
}

// Case-insensitive: Wayland app ids keep their case, XWayland window classes come lowercased.
/**
 * @param {string | null | undefined} name
 * @param {ExclusionList} parsed
 * @returns {boolean}
 */
function isListed(name, parsed) {
    if (!name) return false
    name = String(name).toLowerCase()
    if (parsed.exact.indexOf(name) !== -1) return true
    for (var i = 0; i < parsed.patterns.length; i++)
        if (matchesWildcard(name, parsed.patterns[i])) return true
    return false
}

// `parts`: a pattern split at its wildcards. Linear in the name: an app id is app-controlled,
// and a backtracking regular expression over a long one could stall KWin.
/**
 * @param {string} name
 * @param {string[]} parts
 * @returns {boolean}
 */
function matchesWildcard(name, parts) {
    var first = parts[0], last = parts[parts.length - 1]
    if (name.length < first.length + last.length) return false
    if (name.slice(0, first.length) !== first || name.slice(name.length - last.length) !== last) return false
    var at = first.length
    var end = name.length - last.length
    for (var i = 1; i < parts.length - 1; i++) {
        var found = name.indexOf(parts[i], at)
        if (found === -1 || found + parts[i].length > end) return false
        at = found + parts[i].length
    }
    return true
}

/**
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function captionScore(a, b) {
    if (a === b) return 100
    if (!a || !b) return 0
    a = String(a).replace(/\d+/g, '')
    b = String(b).replace(/\d+/g, '')
    if (a === b) return 100
    if (!a.length || !b.length) return 0
    var lenA = a.length
    var lenB = b.length
    var min = Math.min(lenA, lenB)
    var max = Math.max(lenA, lenB)
    var forward = 0
    var reverse = 0
    for (var i = 0; i < min; i++) {
        if (a[i] === b[i]) forward++
        if (a[lenA - 1 - i] === b[lenB - 1 - i]) reverse++
    }
    return Math.max(Math.min((Math.max(forward, reverse) * 100 / max), 100), 0)
}

// Ranking shared by single-window matching and the deadline sweep:
// lower tier first, then more matching dimensions, then higher caption score, then the save's
// close rank (closeRanks): equal matches are alike windows, which only their saves' close times
// tell apart. Titles differing only in digits are alike: apps number new windows ("Untitled 1"),
// and a window reopened alone goes where one closed last (#14), not by its number.
/**
 * @param {Match} a
 * @param {Match} b
 * @returns {boolean}
 */
function isBetterMatch(a, b) {
    if (a.tier !== b.tier) return a.tier < b.tier
    if (a.dims !== b.dims) return a.dims > b.dims
    if (a.score !== b.score) return a.score > b.score
    return a.rank < b.rank
}

// The order in which equal matches take saves, by when they closed (`closedAt`): saves closed
// within BURST_MS of the next form one burst, as finalizeMonitor groups closes, but across
// monitors. The newest burst first: a window closed on its own later is where the app was left
// (#14: a single window reopens where it was closed last). Within a burst, the first closed
// first: windows closed together (a logout, the app quitting) reopen in the order they opened
// and keep their places. Saves without close times (from older versions) are the oldest burst,
// in the order they are listed. A strict order (no cycles), so the result doesn't depend on
// which save is looked at first. Returns each save's rank (0 first).
/**
 * @param {Save[]} saves
 * @returns {number[]}
 */
function closeRanks(saves) {
    var order = saves.map(function (s, i) { return i })
    order.sort(function (a, b) { return (saves[a].closedAt - saves[b].closedAt) || (a - b) })
    /** @type {number[]} */
    var burst = []
    for (var k = 0; k < order.length; k++) {
        var at = saves[order[k]].closedAt
        var previous = k ? saves[order[k - 1]].closedAt : NaN
        burst[order[k]] = k && at > 0 && previous > 0 && at - previous <= BURST_MS ? burst[order[k - 1]] : at
    }
    order.sort(function (a, b) {
        return (burst[b] - burst[a]) || (saves[a].closedAt - saves[b].closedAt) || (a - b)
    })
    /** @type {number[]} */
    var ranks = []
    for (var r = 0; r < order.length; r++) ranks[order[r]] = r
    return ranks
}

// Deterministic slot matching: pick the best save not yet taken for one live window.
// Tier 1: caption 100% (numbers stripped) and same size
// Tier 2: caption 100%: the window's own title; its size may be one the app reuses (KDE apps open
//         a window at the size of the last one closed)
// Tier 3: same size
// Tier 4: caption >= CAPTION_FALLBACK
// Tier 5: the only save left, whatever it is - the "app never remembers anything" case
// Equal matches (alike windows: the same title once digits are dropped, the same size) go by
// closeRanks. A save framed unlike the window (framedUnlike) is never its own.
// `scores` (optional): caption scores of this window against the saves, filled as computed, for
// callers that match the same window again.
/**
 * @param {Save[]} saves
 * @param {LiveWindow} live
 * @param {boolean[]} taken
 * @param {number[]} [scores]
 * @param {number[]} [ranks] closeRanks(saves), kept by a caller that matches against the same saves again
 * @returns {Match | null}
 */
function bestMatch(saves, live, taken, scores, ranks) {
    /** @param {number} i */
    var score = function (i) {
        if (!scores) return captionScore(saves[i].caption, live.caption)
        if (scores[i] === undefined) scores[i] = captionScore(saves[i].caption, live.caption)
        return scores[i]
    }
    ranks = ranks || closeRanks(saves)
    var best = null
    var free = -1
    var freeCount = 0
    for (var i = 0; i < saves.length; i++) {
        if (taken[i] || framedUnlike(saves[i], live.framed)) continue
        free = i
        freeCount++
        var caption = score(i)
        var tier = matchTier(saves[i], live, caption)
        if (!tier) continue
        var candidate = { index: i, tier: tier, dims: sameDims(saves[i], live), score: caption, rank: ranks[i] }
        if (!best || isBetterMatch(candidate, best)) best = candidate
    }
    if (!best && freeCount === 1) {
        return { index: free, tier: 5, dims: 0, score: score(free), rank: ranks[free] }
    }
    return best
}

/**
 * @param {Save} save
 * @param {LiveWindow} live
 * @returns {number}
 */
function sameDims(save, live) {
    return (save.width === live.width ? 1 : 0) + (save.height === live.height ? 1 : 0)
}

// The tier (1 to 4, see bestMatch) at which a window could take a save, or 0.
/**
 * @param {Save} save
 * @param {LiveWindow} live
 * @param {number} caption captionScore of the two
 * @returns {number}
 */
function matchTier(save, live, caption) {
    var dims = sameDims(save, live)
    if (caption === 100) return dims === 2 ? 1 : 2
    if (dims === 2) return 3
    return caption >= CAPTION_FALLBACK ? 4 : 0
}

// Whether a window could take a save by its title or size.
/**
 * @param {Save} save
 * @param {LiveWindow} live
 * @returns {boolean}
 */
function looksAlike(save, live) {
    return !framedUnlike(save, live.framed) && matchTier(save, live, captionScore(save.caption, live.caption)) > 0
}

// Whether a save may be the window's own. A maximized window's size isn't the normal size its
// save has, so it doesn't rule out a maximized save, nor any if KWin's placement maximized it.
/**
 * @param {Save} save
 * @param {LiveWindow} live
 * @returns {boolean}
 */
function couldTake(save, live) {
    return looksAlike(save, live) ||
        (!!live.maximized && (!!save.maximized || !!live.placedMaximized) && !framedUnlike(save, live.framed))
}

// Whether waiting (for the window's title, for the app's other windows) can't give the window
// another save than `match`: its title and size exactly, the last save left, or a save by its
// title that only it could take. Not by size alone (apps open a window at the size of the one
// closed last), nor by the title it opened with (Firefox's, "Mozilla Firefox", a save can have).
/**
 * @param {Save[]} saves
 * @param {boolean[]} taken
 * @param {Match} match the window's bestMatch
 * @param {LiveWindow} live
 * @param {LiveWindow[]} others the other windows waiting for a save
 * @param {boolean} retitled the window's title isn't the one it opened with
 * @returns {boolean}
 */
function isDecided(saves, taken, match, live, others, retitled) {
    if (match.tier === 1 || saves.filter(function (s, i) { return !taken[i] }).length === 1) return true
    return match.tier === 2 && retitled && isOnlyFit(saves, taken, match.index, live, others, couldTake)
}

// Whether a maximized window's title gives it a maximized save that only other maximized saves
// (or windows) keep from being decided: nearly always its own, so main.qml places it there
// meanwhile (placeLikely), and moves it on if its title turns out to be another save's.
/**
 * @param {Save[]} saves
 * @param {boolean[]} taken
 * @param {Match} match the window's bestMatch
 * @param {LiveWindow} live
 * @param {LiveWindow[]} others the other windows waiting for a save
 * @param {boolean} retitled the window's title isn't the one it opened with
 * @returns {boolean}
 */
function isLikely(saves, taken, match, live, others, retitled) {
    return match.tier === 2 && retitled && !!live.maximized && saves[match.index].maximized === 3 &&
        isOnlyFit(saves, taken, match.index, live, others, looksAlike)
}

// Whether a window fits no other save left, and no other waiting window fits its save.
/**
 * @param {Save[]} saves
 * @param {boolean[]} taken
 * @param {number} index
 * @param {LiveWindow} live
 * @param {LiveWindow[]} others
 * @param {(save: Save, live: LiveWindow) => boolean} fits
 * @returns {boolean}
 */
function isOnlyFit(saves, taken, index, live, others, fits) {
    return !saves.some(function (s, i) { return i !== index && !taken[i] && fits(s, live) }) &&
        !others.some(function (o) { return fits(saves[index], o) })
}

// A window less than half a save's width and height.
/**
 * @param {number} width
 * @param {number} height
 * @param {Save} save
 * @returns {boolean}
 */
function isDialogSized(width, height, save) {
    return width < save.width / 2 && height < save.height / 2
}

// A dialog the app shows without a parent (a password prompt or profile chooser at startup):
// on Wayland KWin can't tell it from the app's window (issue #3). Taken for one: a window at its
// minimum width (sized to its content, as dialogs open; an app's window opens at its default
// size) and under half the size of every save it could take. `win`: { width, height (the
// frame, as saves are), clientWidth, minWidth (KWin's minSize is the client's: no borders) }.
var DIALOG_MIN_WIDTH_SLACK = 32
/**
 * @param {DialogSize} win
 * @param {Save[]} saves
 * @param {boolean[]} taken
 * @returns {boolean}
 */
function isDialog(win, saves, taken) {
    if (!(win.minWidth > 0) || win.clientWidth > win.minWidth + DIALOG_MIN_WIDTH_SLACK) return false
    var free = 0
    for (var i = 0; i < saves.length; i++) {
        if (taken[i]) continue
        if (!isDialogSized(win.width, win.height, saves[i])) return false
        free++
    }
    return free > 0
}

// Whether a window and a save were framed differently: KWin draws a title bar on one and not on
// the other (each known only when recorded, see Save.framed). Never the same window: a splash or
// welcome screen without a title bar (QGIS's, Kdenlive's) isn't the app's framed window, whatever
// its title or size. An app that draws its own title bar has KWin draw none on any of its windows.
/**
 * @param {Save} save
 * @param {boolean | null | undefined} framed
 * @returns {boolean}
 */
function framedUnlike(save, framed) {
    return typeof framed === 'boolean' && typeof save.framed === 'boolean' && save.framed !== framed
}

// A save that doesn't record its title bar, larger both ways than a window (main.qml matchFor).
/**
 * @param {{ width: number, height: number }} size
 * @param {Save} save
 * @returns {boolean}
 */
function smallerUnframed(size, save) {
    return save.framed === null && size.width < save.width && size.height < save.height
}

// A window framed unlike every save it could take (framedUnlike): not one of the app's windows
// these saves came from, but one shown before or beside them (a splash or welcome screen).
/**
 * @param {boolean | null} framed
 * @param {Save[]} saves
 * @param {boolean[]} taken
 * @returns {boolean}
 */
function isFramedUnlike(framed, saves, taken) {
    var free = 0
    for (var i = 0; i < saves.length; i++) {
        if (taken[i]) continue
        if (!framedUnlike(saves[i], framed)) return false
        free++
    }
    return free > 0
}

/**
 * @param {SaveFields} fields
 * @returns {Save}
 */
function makeSave(fields) {
    return {
        caption: String(fields.caption || ''),
        x: fields.x,
        y: fields.y,
        width: fields.width,
        height: fields.height,
        output: fields.output || null,
        tile: fields.tile || null,
        free: fields.free || null,
        maximized: fields.maximized || 0,
        maxTile: fields.maxTile || null,
        closedAt: fields.closedAt || 0,
        framed: typeof fields.framed === 'boolean' ? fields.framed : null,
        closedOn: fields.closedOn || ''
    }
}

// Maps keyed by names apps choose (app ids, desktop ids) have no prototype: an app id like
// "__proto__" or "constructor" must not reach Object.prototype, which every script in KWin's
// QML engine shares.
/**
 * @template T
 * @returns {Record<string, T>}
 */
function newMap() {
    return Object.create(null)
}

/**
 * @returns {State}
 */
function newState() {
    return { apps: newMap() }
}

/**
 * @param {SavedScreen | null} output
 * @returns {EncodedOutput | null}
 */
function encodeOutput(output) {
    return output ? { x: output.x, y: output.y, s: output.serial, n: output.name } : null
}

/**
 * @param {unknown} o
 * @returns {SavedScreen | null}
 */
function decodeOutput(o) {
    if (!isObject(o)) return null
    return {
        x: numberOr(o.x, 0),
        y: numberOr(o.y, 0),
        serial: typeof o.s === 'string' ? o.s : '',
        name: typeof o.n === 'string' ? o.n : ''
    }
}

// A rect with a usable size, or null.
/**
 * @param {unknown} g
 * @returns {Geometry | null}
 */
function decodeGeometry(g) {
    if (!isObject(g)) return null
    var width = numberOr(g.w, NaN)
    var height = numberOr(g.h, NaN)
    if (!(width >= 1) || !(height >= 1)) return null
    return { x: numberOr(g.x, 0), y: numberOr(g.y, 0), width: width, height: height, output: decodeOutput(g.o) }
}

/**
 * @param {unknown} value
 * @param {number} limit
 * @returns {value is number}
 */
function isIndex(value, limit) {
    return typeof value === 'number' && value >= 0 && value < limit && Math.floor(value) === value
}

/**
 * @param {TileRef} tile
 * @returns {EncodedTile}
 */
function encodeTile(tile) {
    var g = tile.rel ? { x: tile.rel.x, y: tile.rel.y, w: tile.rel.width, h: tile.rel.height } : undefined
    if (tile.kind === 'quick') return g ? { k: 'q', i: tile.index, g: g } : { k: 'q', i: tile.index }
    return { k: 'c', p: tile.path, g: g }
}

// A tile's relativeGeometry: fractions of the screen, inside it.
/**
 * @param {unknown} g
 * @returns {Rel | null}
 */
function decodeRel(g) {
    if (!isObject(g)) return null
    var rel = { x: g.x, y: g.y, width: g.w, height: g.h }
    /** @type {Record<string, unknown>} */
    var values = rel
    for (var key in values) {
        var value = values[key]
        if (typeof value !== 'number' || !isFinite(value)) return null
    }
    var slack = 0.001
    if (rel.x < 0 || rel.y < 0 || !(rel.width > 0) || !(rel.height > 0) ||
            rel.x + rel.width > 1 + slack || rel.y + rel.height > 1 + slack) return null
    return rel
}

// Anything unexpected is rejected: the save then restores as plain geometry. A quick tile
// without a usable size (older saves) still restores into the tile, at KWin's current size.
/**
 * @param {unknown} t
 * @returns {TileRef | null}
 */
function decodeTile(t) {
    if (!isObject(t)) return null
    if (t.k === 'q') return isIndex(t.i, QUICK_TILES) ? { kind: 'quick', index: t.i, rel: decodeRel(t.g) } : null
    if (t.k !== 'c' || !Array.isArray(t.p) || t.p.length > MAX_TILE_DEPTH) return null
    for (var i = 0; i < t.p.length; i++) {
        if (!isIndex(t.p[i], Infinity)) return null
    }
    var rel = decodeRel(t.g)
    return rel ? { kind: 'custom', path: t.p.slice(), rel: rel } : null
}

/**
 * @param {Save} s
 * @returns {EncodedSave}
 */
function encodeSave(s) {
    /** @type {EncodedSave} */
    var out = {
        c: s.caption,
        x: s.x,
        y: s.y,
        w: s.width,
        h: s.height,
        o: encodeOutput(s.output)
    }
    if (s.tile) out.t = encodeTile(s.tile)
    if (s.free) out.f = { x: s.free.x, y: s.free.y, w: s.free.width, h: s.free.height, o: encodeOutput(s.free.output) }
    if (s.maximized) out.max = s.maximized
    if (s.maxTile) out.mt = encodeTile(s.maxTile)
    if (s.closedAt) out.ct = s.closedAt
    if (s.framed !== null) out.fr = s.framed ? 1 : 0
    return out
}

/**
 * @param {any} s A save as JSON.parse read it: anything
 * @returns {Save | null}
 */
function decodeSave(s) {
    var geometry = decodeGeometry(s)
    if (!geometry) return null
    var tile = decodeTile(s.t)
    /** @type {SaveFields} */
    var fields = geometry
    fields.caption = typeof s.c === 'string' ? s.c.slice(0, MAX_CAPTION) : ''
    fields.tile = tile
    fields.free = tile ? decodeGeometry(s.f) : null
    fields.maximized = isIndex(s.max, 4) ? s.max : 0
    fields.maxTile = decodeTile(s.mt)
    // A time a Date can hold, so later closes still count up from it (main.qml followSavedCloses).
    var ct = numberOr(s.ct, 0)
    fields.closedAt = ct > 0 && ct <= MAX_TIME ? Math.floor(ct) : 0
    fields.framed = s.fr === 1 ? true : s.fr === 0 ? false : null
    return makeSave(fields)
}

/**
 * @param {unknown} list
 * @returns {Save[]}
 */
function decodeSaves(list) {
    /** @type {Save[]} */
    var saves = []
    if (!Array.isArray(list)) return saves
    for (var i = 0; i < list.length && saves.length < MAX_SAVES; i++) {
        var save = decodeSave(list[i])
        if (save) saves.push(save)
    }
    return saves
}

/**
 * @param {unknown} d
 * @param {number} fallbackTime
 * @returns {Record<string, Layout>}
 */
function decodeDesktops(d, fallbackTime) {
    var desktops = newMap()
    if (!isObject(d)) return desktops
    for (var key in d) {
        if (!key || key.length > MAX_DESKTOP_KEY || !isObject(d[key])) continue
        var saves = decodeSaves(d[key].w)
        if (saves.length) desktops[key] = { lastAccess: numberOr(d[key].t, fallbackTime), saves: saves }
    }
    return desktops
}

/**
 * @param {App | null | undefined} app
 * @returns {boolean}
 */
function hasLayouts(app) {
    return !!app && ((Array.isArray(app.saves) && app.saves.length > 0) ||
                     (isObject(app.desktops) && Object.keys(app.desktops).length > 0))
}

// Worth keeping: a layout, or how the app's windows open (learned before its first close).
/**
 * @param {App | null | undefined} app
 * @returns {boolean}
 */
function hasData(app) {
    return hasLayouts(app) || (!!app && Array.isArray(app.opens) && app.opens.length > 0)
}

// Never throws. Returns { state, error, version } - error is null when the blob was usable.
/**
 * @param {string} text
 * @returns {DecodeResult}
 */
function decodeState(text) {
    var state = newState()
    if (!text || !String(text).trim()) return { state: state, error: null, version: 0 }
    var raw
    try {
        raw = JSON.parse(text)
    } catch (e) {
        return { state: state, error: String(e), version: 0 }
    }
    if (!isObject(raw)) return { state: state, error: 'unexpected root', version: 0 }
    var version = numberOr(raw.version, 0)
    if (raw.apps === undefined) return { state: state, error: null, version: version }
    var apps = raw.apps
    if (!isObject(apps)) return { state: state, error: 'unexpected apps', version: version }
    for (var cls in apps) {
        var app = apps[cls]
        if (!isObject(app)) continue
        var lastAccess = numberOr(app.t, 0)
        var decoded = { lastAccess: lastAccess, saves: decodeSaves(app.w), desktops: decodeDesktops(app.d, lastAccess), opens: decodeOpenings(app.o) }
        if (hasData(decoded)) state.apps[cls] = decoded
    }
    return { state: state, error: null, version: version }
}

/**
 * @param {Save[]} saves
 * @returns {EncodedSave[]}
 */
function encodeSaves(saves) {
    var out = []
    for (var i = 0; i < saves.length; i++) out.push(encodeSave(saves[i]))
    return out
}

/**
 * @param {State} state
 * @returns {string}
 */
function encodeState(state) {
    /** @type {EncodedState} */
    var out = { version: SCHEMA_VERSION, apps: newMap() }
    if (!state || !state.apps) return JSON.stringify(out)
    for (var cls in state.apps) {
        var app = state.apps[cls]
        if (!hasData(app)) continue
        /** @type {EncodedApp} */
        var encoded = { t: numberOr(app.lastAccess, 0) }
        if (Array.isArray(app.saves) && app.saves.length) encoded.w = encodeSaves(app.saves)
        if (Array.isArray(app.opens) && app.opens.length) {
            encoded.o = app.opens.map(function (o) { return { k: o.cls, c: o.caption } })
        }
        var desktops = isObject(app.desktops) ? app.desktops : newMap()
        var keys = Object.keys(desktops)
        if (keys.length) {
            encoded.d = newMap()
            for (var i = 0; i < keys.length; i++) {
                var layout = desktops[keys[i]]
                encoded.d[keys[i]] = { t: numberOr(layout.lastAccess, 0), w: encodeSaves(layout.saves) }
            }
        }
        out.apps[cls] = encoded
    }
    return JSON.stringify(out)
}

/**
 * @param {unknown} list
 * @returns {Opening[]}
 */
function decodeOpenings(list) {
    /** @type {Opening[]} */
    var opens = []
    if (!Array.isArray(list)) return opens
    for (var i = 0; i < list.length && opens.length < MAX_OPENINGS; i++) {
        var o = list[i]
        if (!isObject(o) || typeof o.k !== 'string' || !o.k || typeof o.c !== 'string' || !o.c) continue
        opens.push({ cls: o.k, caption: o.c.slice(0, MAX_CAPTION) })
    }
    return opens
}

// A title as saves and openings keep it.
/**
 * @param {unknown} caption
 * @returns {string}
 */
function openingTitle(caption) {
    return String(caption || '').slice(0, MAX_CAPTION)
}

// Remembers that a window of app `cls` titled `caption` at open turned into app `key`.
/**
 * @param {State} state
 * @param {string} key
 * @param {string} cls
 * @param {string} caption
 * @param {number} now
 * @returns {boolean}
 */
function learnOpening(state, key, cls, caption, now) {
    caption = openingTitle(caption)
    if (!caption || !key || !cls || key === cls) return false
    var app = state.apps[key]
    if (!app) app = state.apps[key] = { lastAccess: now, saves: [], desktops: newMap() }
    var opens = (app.opens || []).filter(function (o) { return !(o.cls === cls && o.caption === caption) })
    opens.unshift({ cls: cls, caption: caption })
    app.opens = opens.slice(0, MAX_OPENINGS)
    return true
}

// Whether a window of app `cls` was saved with this title: then it is that app's own title,
// not a sign of another app.
/**
 * @param {State} state
 * @param {string} cls
 * @param {string} caption
 * @returns {boolean}
 */
function captionSavedFor(state, cls, caption) {
    var app = state.apps[cls]
    if (!app) return false
    var layouts = [app.saves || []]
    for (var key in app.desktops || {}) layouts.push(app.desktops[key].saves || [])
    return layouts.some(function (saves) { return saves.some(function (s) { return openingTitle(s.caption) === caption }) })
}

// Returns whether there was such an opening.
/**
 * @param {State} state
 * @param {string} key
 * @param {string} cls
 * @param {string} caption
 * @returns {boolean}
 */
function forgetOpening(state, key, cls, caption) {
    var app = state.apps[key]
    if (!app || !app.opens) return false
    var count = app.opens.length
    app.opens = app.opens.filter(function (o) { return !(o.cls === cls && o.caption === caption) })
    return app.opens.length < count
}

// The app a new window of app `cls` titled `caption` will turn into, as learned, or null. Null
// too when several apps opened that way (web apps sharing a placeholder title): a guess would be
// wrong every other time.
/**
 * @param {State} state
 * @param {string} cls
 * @param {string} caption
 * @returns {string | null}
 */
function predictedKey(state, cls, caption) {
    if (!caption) return null
    var found = null
    for (var key in state.apps) {
        var app = state.apps[key]
        if (!app.opens || key === cls) continue
        for (var i = 0; i < app.opens.length; i++) {
            if (app.opens[i].cls !== cls || app.opens[i].caption !== caption) continue
            if (found) return null
            found = key
            break
        }
    }
    return found
}

// The latest close time in the saved data (main.qml followSavedCloses).
/**
 * @param {State} state
 * @returns {number}
 */
function latestClose(state) {
    var latest = 0
    for (var key in state.apps) {
        var app = state.apps[key]
        for (var desk in app.desktops) {
            var saves = app.desktops[desk].saves
            for (var i = 0; i < saves.length; i++) latest = Math.max(latest, saves[i].closedAt || 0)
        }
    }
    return latest
}

// Whether a closing window is as the script left it: where, and in the maximize mode and tile,
// the save it was placed from put it, or where it `opened` if it wasn't placed. A window moved by
// any means, a shortcut or another script too, or resized by the app, isn't. `opened` is null
// when unknown (adopted) or when the window was sent to another desktop: then it isn't either.
/**
 * @param {Save} snap
 * @param {Save | null} from
 * @param {PixelRect | null} opened
 * @returns {boolean}
 */
function keepsPlacement(snap, from, opened) {
    var at = !opened ? null : from ? { x: from.x, y: from.y, w: from.width, h: from.height } : opened
    return !!at && snap.x === at.x && snap.y === at.y && snap.width === at.w && snap.height === at.h &&
        snap.maximized === (from ? from.maximized : 0) && sameTile(snap.tile, from ? from.tile : null)
}

/**
 * @param {TileRef | null} a
 * @param {TileRef | null} b
 * @returns {boolean}
 */
function sameTile(a, b) {
    if (!a || !b) return !a && !b
    if (a.kind === 'quick') return b.kind === 'quick' && a.index === b.index
    if (b.kind === 'quick') return false
    return a.path.length === b.path.length && a.path.every(function (step, i) { return step === b.path[i] })
}

// Whether a window's size is near a save's: within a fifth both ways (a frame grown with a theme's
// borders, a title bar), not another window's (a splash screen and the app's window).
/**
 * @param {{ width: number, height: number }} size
 * @param {Save} save
 * @returns {boolean}
 */
function nearSize(size, save) {
    return Math.abs(size.width - save.width) <= save.width / 5 && Math.abs(size.height - save.height) <= save.height / 5
}

// What recordLayout replaces for an app under one layout key, to put back with undoLayout.
/**
 * @param {State} state
 * @param {string} cls
 * @param {string} key
 * @returns {LayoutBefore}
 */
function layoutBefore(state, cls, key) {
    var app = state.apps[cls]
    return { layout: layoutFor(state, cls, key), saves: app ? app.saves : [], lastAccess: app ? app.lastAccess : 0 }
}

// Puts back what an app's layout under one key was before `recorded` was recorded, unless it has
// changed since. An app left without data is removed. Returns whether it was put back.
/**
 * @param {State} state
 * @param {string} cls
 * @param {string} key
 * @param {Layout} recorded
 * @param {LayoutBefore} before
 * @returns {boolean}
 */
function undoLayout(state, cls, key, recorded, before) {
    var app = state.apps[cls]
    if (!app || layoutFor(state, cls, key) !== recorded) return false
    if (before.layout) app.desktops[key] = before.layout
    else delete app.desktops[key]
    // The app's latest layout and use: only if no other key's close has set them since.
    if (app.saves === recorded.saves) app.saves = before.saves
    if (app.lastAccess === recorded.lastAccess && before.lastAccess) app.lastAccess = before.lastAccess
    if (!hasData(app)) delete state.apps[cls]
    return true
}

// The key of a layout kept for one activity: `key` (a desktop's id, '*' or SHARED_KEY) and the
// start of the activity's id, 80 of its 128 bits. Whole, two ids would be longer than
// MAX_DESKTOP_KEY, and 1.5.0 and older drop such layouts. `key` itself for '*' (main.qml
// activityKeyOf).
/**
 * @param {string} key
 * @param {string} activityKey
 * @returns {string}
 */
function activityLayoutKey(key, activityKey) {
    return activityKey === '*' ? key : key + ACTIVITY_MARK + activityKey.slice(0, 23)
}

/**
 * @param {string} key
 * @returns {boolean}
 */
function isActivityKey(key) {
    return key.indexOf(ACTIVITY_MARK) !== -1
}

// Whether layouts under `key` are restored from with these settings.
/**
 * @param {string} key
 * @param {boolean} perDesktop
 * @param {boolean} perActivity
 * @returns {boolean}
 */
function isKeyInUse(key, perDesktop, perActivity) {
    return (perActivity || !isActivityKey(key)) && (perDesktop || key.split(ACTIVITY_MARK)[0] === SHARED_KEY)
}

// Makes each app's latest layout, from any desktop (App.saves), its layout under `key`: the
// one layout all desktops share when they aren't remembered separately (main.qml layoutKeyOf).
// Every close keeps the latest layout, so a store saved per desktop is shared at once. With
// layouts kept per activity, not for an app that has some: the one under `key` is its windows'
// on all activities then. Returns the number of apps.
/**
 * @param {State} state
 * @param {string} key
 * @param {boolean} perActivity
 * @returns {number}
 */
function shareLatest(state, key, perActivity) {
    var shared = 0
    for (var cls in state.apps) {
        var app = state.apps[cls]
        if (!isObject(app.desktops) || !app.saves.length) continue
        if (perActivity && Object.keys(app.desktops).some(isActivityKey)) continue
        app.desktops[key] = { lastAccess: app.lastAccess, saves: app.saves }
        shared++
    }
    return shared
}

// An app's latest layout, from whichever desktop it last closed on (App.saves), or null: what a
// desktop it never closed on restores (main.qml startSession). Read only, not a layout in the store.
/**
 * @param {State} state
 * @param {string} cls
 * @returns {Layout | null}
 */
function latestLayout(state, cls) {
    var app = state.apps[cls]
    return app && app.saves.length ? { lastAccess: app.lastAccess, saves: app.saves } : null
}

// The layout an app left under one key (a desktop, or SHARED_KEY): { lastAccess, saves } or null.
/**
 * @param {State} state
 * @param {string} cls
 * @param {string} key
 * @returns {Layout | null}
 */
function layoutFor(state, cls, key) {
    var app = state.apps[cls]
    return app && isObject(app.desktops) && app.desktops[key] ? app.desktops[key] : null
}

// What an app restores from under a key without a layout (main.qml startSession), or null, read
// only. For one desktop on one activity: that desktop's layout used last, from any activity, or
// the one kept before activities were. Else, or without one: the app's latest.
/**
 * @param {State} state
 * @param {string} cls
 * @param {string} key
 * @returns {Layout | null}
 */
function layoutToBorrow(state, cls, key) {
    var app = state.apps[cls]
    var desktop = key.split(ACTIVITY_MARK)[0]
    /** @type {Layout | null} */
    var found = null
    if (desktop !== SHARED_KEY && app && isObject(app.desktops)) {
        for (var other in app.desktops) {
            var layout = app.desktops[other]
            if (other.split(ACTIVITY_MARK)[0] === desktop && (!found || layout.lastAccess > found.lastAccess)) found = layout
        }
    }
    return found ? { lastAccess: found.lastAccess, saves: found.saves } : latestLayout(state, cls)
}

// What an app saved under its window class by an earlier version restores from once: the class's
// layout under the same key, or the one those versions kept, which knew no activities.
/**
 * @param {State} state
 * @param {string} cls
 * @param {string} key
 * @returns {Layout | null}
 */
function legacyLayoutFor(state, cls, key) {
    return layoutFor(state, cls, key) || layoutFor(state, cls, key.split(ACTIVITY_MARK)[0])
}

/**
 * @param {State} state
 * @param {string} cls
 * @param {string} key
 * @param {Save[]} saves
 * @param {number} now
 * @returns {Layout}
 */
function recordLayout(state, cls, key, saves, now) {
    var app = state.apps[cls]
    if (!app) app = state.apps[cls] = { lastAccess: now, saves: [], desktops: newMap() }
    if (!isObject(app.desktops)) app.desktops = newMap()
    saves = saves.slice(-MAX_SAVES)
    var layout = app.desktops[key] = { lastAccess: now, saves: saves }
    app.saves = saves
    app.lastAccess = now
    return layout
}

/**
 * @param {State} state
 * @param {number} now
 * @returns {number}
 */
function pruneExpired(state, now) {
    var removed = 0
    var cutoff = now - EXPIRY_MS
    var keys = Object.keys(state.apps)
    for (var i = 0; i < keys.length; i++) {
        var app = state.apps[keys[i]]
        // Nothing left (a learned opening forgotten): nothing to keep either.
        if (app.lastAccess < cutoff || !hasData(app)) {
            delete state.apps[keys[i]]
            removed++
            continue
        }
        // A deleted desktop's layouts go the same way as an unused app's.
        for (var key in app.desktops || {}) {
            if (app.desktops[key].lastAccess < cutoff) delete app.desktops[key]
        }
    }
    var remaining = Object.keys(state.apps)
    if (remaining.length > MAX_APPS) {
        // Apps with only a learned opening go before apps with layouts, then the least used.
        remaining.sort(function (a, b) {
            var x = state.apps[a], y = state.apps[b]
            return (Number(hasLayouts(x)) - Number(hasLayouts(y))) || (x.lastAccess - y.lastAccess)
        })
        for (var j = 0; j < remaining.length - MAX_APPS; j++) {
            delete state.apps[remaining[j]]
            removed++
        }
    }
    return removed
}

// Re-adopt apps and desktop layouts that exist on disk but are missing from the in-memory
// state (written by another KWin instance, e.g. across a login). Memory wins for every app
// and desktop it already knows. Callers prune afterwards, so expired disk layouts still go.
/**
 * @param {State} state
 * @param {State} diskState
 * @returns {number}
 */
function mergeDiskApps(state, diskState) {
    var adopted = 0
    if (!diskState || !diskState.apps) return adopted
    for (var cls in diskState.apps) {
        var app = diskState.apps[cls]
        if (!hasData(app)) continue
        var known = state.apps[cls]
        if (!known) {
            state.apps[cls] = app
            adopted++
            continue
        }
        if (!isObject(known.desktops)) known.desktops = newMap()
        if (known.opens === undefined && app.opens && app.opens.length) known.opens = app.opens
        for (var key in app.desktops || {}) {
            if (!known.desktops[key]) {
                known.desktops[key] = app.desktops[key]
                adopted++
            }
        }
    }
    return adopted
}

// KWin window rules (kwinrulesrc) that place, size or maximize windows. KWin does not tell scripts which
// rules apply to a window, so the rules file is read and matched here, erring towards "a rule
// applies": the script then leaves that window to KWin.
// Rule kinds that last: Force (2), Apply initially (3), Remember (4), Force temporarily (6).
// Don't affect (1) and Apply now (5, a one-time change) leave new windows alone.
var RULE_GEOMETRY = ['position', 'size', 'screen', 'placement', 'maximizehoriz', 'maximizevert']
var RULE_KINDS = [2, 3, 4, 6]
var NORMAL_WINDOW_TYPE = 1

// QSettings returns a comma-separated value as a list: a JS array, or, through QML, a sequence
// object (indexable, with a length) that is no Array.
/**
 * @param {unknown} value
 * @returns {value is ArrayLike<string> & object}
 */
function isList(value) {
    return !!value && typeof value === 'object' && typeof /** @type {{ length?: unknown }} */ (value).length === 'number'
}

// The longest run of literal text in a pattern: escaped characters count as text, other
// regular-expression syntax and character classes (\\d, \\w...) end a run.
/**
 * @param {string} pattern
 * @returns {string}
 */
function literalOf(pattern) {
    var best = ''
    var run = ''
    for (var i = 0; i < pattern.length; i++) {
        var c = pattern[i]
        if (c === '\\' && i + 1 < pattern.length && !/[a-z0-9]/i.test(pattern[i + 1])) {
            run += pattern[++i]
            continue
        }
        if ('\\^$.*+?()[]{}|<>=!:'.indexOf(c) !== -1) {
            if (run.length > best.length) best = run
            run = ''
            if (c === '\\') i++
            continue
        }
        run += c
    }
    return run.length > best.length ? run : best
}

// A rule condition as a matcher. Regular expressions run case-insensitive (KWin's PCRE allows
// inline flags such as (?i), stripped here). One JS can't read falls back to a substring test
// of its literal text: erring towards KWin, without one odd rule covering every window.
/**
 * @param {string} pattern
 * @param {string} mode
 * @returns {RuleCondition}
 */
function ruleCondition(pattern, mode) {
    var kind = parseInt(mode, 10) || 0
    if (kind === 0) return { test: function () { return true } }
    var lower = pattern.toLowerCase()
    if (kind === 1) return { test: function (v) { return v === lower } }
    if (kind === 2) return { test: function (v) { return v.indexOf(lower) !== -1 } }
    // Not lowercased: that would turn \S, \D, \W, \B into \s, \d, \w, \b. The i flag is enough.
    try {
        var re = new RegExp(pattern.replace(/^\(\?[a-z]+\)/, ''), 'i')
        return { test: function (v) { return re.test(v) } }
    } catch (e) {
        var literal = literalOf(lower)
        return { unreadable: true, test: function (v) { return !!literal && v.indexOf(literal) !== -1 } }
    }
}

// `read(key)` returns a value from the rules file as QSettings reads it: [General] keys at
// the top level, rule groups as "group/key". Rule ids come from General/Order (KWin 6.8, which
// moves General/rules there), General/rules, or, in older files, the groups 1..count.
/**
 * @param {(key: string) => RuleValue} read
 * @returns {Rule[]}
 */
function parseRules(read) {
    var ids = ruleIds(read('Order'))
    if (!ids.length) ids = ruleIds(read('rules'))
    if (!ids.length) {
        ids = []
        var count = parseInt(String(read('count')), 10) || 0
        for (var n = 1; n <= count; n++) ids.push(String(n))
    }
    /** @type {Rule[]} */
    var rules = []
    for (var i = 0; i < ids.length; i++) {
        var id = String(ids[i]).trim()
        if (!id) continue
        if (String(read(id + '/Enabled')) === 'false') continue
        var geometry = []
        for (var j = 0; j < RULE_GEOMETRY.length; j++) {
            if (RULE_KINDS.indexOf(parseInt(String(read(id + '/' + RULE_GEOMETRY[j] + 'rule')), 10)) !== -1) geometry.push(RULE_GEOMETRY[j])
        }
        if (!geometry.length) continue
        /** @param {string} key */
        var text = function (key) {
            var v = read(id + '/' + key)
            if (isList(v)) return Array.prototype.slice.call(v).join(',')
            return v === undefined || v === null ? '' : String(v)
        }
        var wmclass = ruleCondition(normalizeRuleText(text('wmclass')), text('wmclassmatch'))
        var title = ruleCondition(normalizeRuleText(text('title')), text('titlematch'))
        rules.push({
            id: id, description: text('Description'), geometry: geometry,
            wmclass: wmclass, wmclasscomplete: text('wmclasscomplete') === 'true', title: title, types: text('types'),
            unreadable: wmclass.unreadable ? 'wmclass' : (title.unreadable ? 'title' : null)
        })
    }
    return rules
}

/**
 * @param {RuleValue} value
 * @returns {string[]}
 */
function ruleIds(value) {
    if (isList(value)) return Array.prototype.slice.call(value)
    return typeof value === 'string' && value.length ? value.split(',') : []
}

// QSettings trims the items of a value it split at commas, so spaces after commas don't count.
/**
 * @param {unknown} text
 * @returns {string}
 */
function normalizeRuleText(text) {
    return String(text).replace(/\s*,\s*/g, ',')
}

// The first rule that places or sizes this window, or null. `win`: { resourceClass,
// resourceName, caption }. Conditions the script can't check (window role, machine) are
// treated as met.
/**
 * @param {Rule[]} rules
 * @param {RuleWindow} win
 * @returns {Rule | null}
 */
function geometryRuleFor(rules, win) {
    for (var i = 0; i < rules.length; i++) {
        var r = rules[i]
        if (r.types !== '' && !(parseInt(r.types, 10) & NORMAL_WINDOW_TYPE)) continue
        var cls = r.wmclasscomplete ? win.resourceName + ' ' + win.resourceClass : win.resourceClass
        if (!r.wmclass.test(normalizeRuleText(cls).toLowerCase())) continue
        if (!r.title.test(normalizeRuleText(String(win.caption).slice(0, MAX_CAPTION * 4)).toLowerCase())) continue
        return r
    }
    return null
}
