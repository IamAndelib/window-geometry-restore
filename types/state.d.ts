// The script's data: what it saves, and what it keeps while windows are open. Engine.js builds
// and reads the saved part, main.qml the rest. Saves come in two shapes that must not be mixed:
// Encoded* is the compact form on disk (c, w, h, o, t, f), Save the long form in memory
// (caption, width, height, output, tile, free).

// ---- saved data, in memory ----------------------------------------------------------------

/** A screen as a save remembers it: the window's position on it, and how to find it again. */
interface SavedScreen { x: number; y: number; serial: string; name: string }
/** A monitor to compare (sameMonitor): a saved screen, or a connected one by name and serial. */
interface MonitorRef { name: string; serial: string }
/** Fractions of the screen: a tile's relativeGeometry. */
interface Rel { x: number; y: number; width: number; height: number }

interface QuickTileRef { kind: 'quick'; index: number; rel: Rel | null }
interface CustomTileRef { kind: 'custom'; path: number[]; rel: Rel }
type TileRef = QuickTileRef | CustomTileRef

/** A global rect and its place on its screen. */
interface Geometry { x: number; y: number; width: number; height: number; output: SavedScreen | null }

/** A remembered window (Engine.makeSave). Never mutated. */
interface Save extends Geometry {
    caption: string
    tile: TileRef | null
    /** The floating geometry from before the window was tiled. */
    free: Geometry | null
    /** KWin's maximize mode at close (0 none, 1 vertical, 2 horizontal, 3 both); x/y/width/height
     *  are then the normal geometry to return to. */
    maximized: number
    /** The tile it was in before it was maximized (saved as mt); null when it wasn't tiled. */
    maxTile: TileRef | null
    /** When the window closed (ms, strictly increasing per close: close order). 0 for saves from
     *  older versions. */
    closedAt: number
    /** Whether KWin drew a title bar on it, seen while not maximized; null if unknown (older
     *  versions, or never seen unmaximized). */
    framed: boolean | null
    /** The desktop and activity it closed on (main.qml placeKeyOf), while the script runs; '' for saves
     *  read from disk. Not saved. */
    closedOn: string
}

/** What Engine.makeSave is built from. */
type SaveFields = Geometry & { caption?: string; tile?: TileRef | null; free?: Geometry | null; maximized?: number; maxTile?: TileRef | null; closedAt?: number; framed?: boolean | null; closedOn?: string }

/** An app's windows on one desktop. `saves` are in close order, the save closed last at the end:
 *  finalizeMonitor appends the closing monitor's part after the others' (kept in their order).
 *  Saves with close times are ranked by them (Engine.closeRanks); saves without (older versions)
 *  by this order, so keep it. */
interface Layout { lastAccess: number; saves: Save[] }

/** What Engine.recordLayout replaces for an app on one desktop (Engine.layoutBefore). */
interface LayoutBefore { layout: Layout | null; saves: Save[]; lastAccess: number }

/** How an app's windows open before KWin names them: as app `cls`, titled `caption`. */
interface Opening { cls: string; caption: string }

interface App {
    lastAccess: number
    /** The latest layout from any desktop, for versions without desktops. */
    saves: Save[]
    /** By desktop id, '*' for windows on all or several desktops, or Engine.SHARED_KEY for the
     *  layout all desktops share; each also per activity (Engine.activityLayoutKey). Without a
     *  prototype. */
    desktops: Record<string, Layout>
    opens?: Opening[]
}

/** Without a prototype: app ids are app-chosen. */
interface State { apps: Record<string, App> }

interface DecodeResult { state: State; error: string | null; version: number }

// ---- saved data, on disk (compact) --------------------------------------------------------

interface EncodedOutput { x: number; y: number; s: string; n: string }
interface EncodedRect { x: number; y: number; w: number; h: number }
type EncodedTile = { k: 'q'; i: number; g?: EncodedRect } | { k: 'c'; p: number[]; g?: EncodedRect }
interface EncodedSave {
    c: string; x: number; y: number; w: number; h: number; o: EncodedOutput | null
    t?: EncodedTile
    f?: EncodedRect & { o: EncodedOutput | null }
    max?: number
    mt?: EncodedTile
    /** Close time (optional; older versions ignore it). */
    ct?: number
    /** 1 framed by KWin (a title bar), 0 not (optional; older versions ignore it). */
    fr?: number
}
interface EncodedApp {
    t: number
    w?: EncodedSave[]
    d?: Record<string, { t: number; w: EncodedSave[] }>
    o?: { k: string; c: string }[]
}
interface EncodedState { version: number; apps: Record<string, EncodedApp> }

// ---- matching, rules, the exclusion list --------------------------------------------------

interface Match {
    index: number
    /** 1 caption 100% and size, 2 caption 100%, 3 size, 4 caption alike, 5 the only save left. */
    tier: number
    /** Dimensions that match (0-2). */
    dims: number
    score: number
    /** The save's close rank (Engine.closeRanks): equal matches go to the lower. */
    rank: number
    /** Set by main.qml matchFor: waiting can't change it (Engine.isDecided). */
    decided?: boolean
    /** Set by main.qml matchFor: not decided, but nearly always its own (Engine.isLikely). */
    likely?: boolean
}

/** What bestMatch compares a window by. */
interface LiveWindow {
    caption: string
    width: number
    height: number
    framed?: boolean | null
    /** Maximized: its size says nothing about its normal size (Engine.couldTake). */
    maximized?: boolean
    /** KWin's placement maximized it, as every window: its save needn't be maximized. */
    placedMaximized?: boolean
}

/** What Engine.isDialog judges a window by. */
interface DialogSize {
    /** The frame, as saves are. */
    width: number
    height: number
    /** Without decoration borders, as KWin's minSize is. */
    clientWidth: number
    minWidth: number
}

/** The exclusion list: exact names, and wildcard patterns split at their stars. */
interface ExclusionList { exact: string[]; patterns: string[][] }

interface RuleCondition { test(value: string): boolean; unreadable?: boolean }

/** A KWin window rule that places, sizes or maximizes windows. */
interface Rule {
    id: string
    description: string
    geometry: string[]
    wmclass: RuleCondition
    wmclasscomplete: boolean
    title: RuleCondition
    types: string
    unreadable: 'wmclass' | 'title' | null
}

/** What a rule is matched against. */
interface RuleWindow { resourceClass: string; resourceName: string; caption: string }

/** A value from the rules file as QSettings reads it: a string, or a list for comma values. */
type RuleValue = string | ArrayLike<string> | undefined | null

// ---- runtime (main.qml) -------------------------------------------------------------------

/** A target rect for a window: global, in whole pixels. */
interface PixelRect { x: number; y: number; w: number; h: number }

/** Where a save puts a window (targetFor). `provisional`: its screen is missing, `output` is a
 *  fallback screen. */
interface Target { rect: PixelRect; provisional: boolean; output: KOutput | null }

/** A restore of an app's layout on one desktop (and, if `monitor`, one monitor). */
interface Session {
    saves: Save[]
    /** Engine.closeRanks(saves), computed once: the saves don't change while the session runs. */
    ranks: number[]
    monitor: MonitorRef | null
    /** By save index. */
    taken: boolean[]
    remaining: number
    /** Window ids waiting for their save. */
    pending: string[]
    deadline: number
    /** A web app restoring once from its browser's layout: only matching captions count. */
    captionOnly: boolean
}

/** A window's close, waiting until the app has no window left on its monitor. */
interface Close {
    closeTime: number
    snap: Save
    monitor: SavedScreen | null
    /** The save the script placed the window at: replaced by this close (issue #8). */
    from: Save | null
    /** Set when the window closed as the script left it (Engine.keepsPlacement); a possible
     *  hand-off (main.qml handOff) if it is its monitor's only close (finalizeMonitor). */
    handoff: HandoffSource | null
}

/** A closed window that may have handed over: its window class, process (0 unknown), and
 *  whether it couldn't be resized. */
interface HandoffSource { resourceClass: string; pid: number; fixedSize: boolean }

/** A layout saved from a window that may have been a splash screen or startup prompt: undone if
 *  the window it handed over to opens by `until` (main.qml handOff). */
interface Handoff {
    from: HandoffSource
    cls: string
    /** The desktop and activity a window takes it over on (main.qml placeKeyOf). */
    placeKey: string
    /** Where the layout is kept (Group.layoutKey). */
    layoutKey: string
    caption: string
    until: number
    recorded: Layout
    before: LayoutBefore
}

/** An app's open windows on one desktop and activity. */
interface Group {
    key: string
    cls: string
    /** Its desktop and activity (main.qml placeKeyOf). */
    placeKey: string
    /** Where its layout is kept: the desktop key, or Engine.SHARED_KEY (main.qml layoutKeyOf). */
    layoutKey: string
    /** The app's latest layout, when it restored from that, having none under layoutKey. */
    borrowed: Layout | null
    label: string
    /** The window class, when the app is keyed by another name (a desktop file name). */
    legacyCls: string | null
    open: string[]
    buffer: Close[]
    session: Session | null
    /** The app is running here: later windows are restored only on a monitor it has none on. */
    settled: boolean
}

/** A quick tile waiting for its window to become active. */
interface PendingTile {
    index: number
    rel: Rel | null
    output: KOutput
    /** The pre-tile geometry, written just before tiling. */
    free: PixelRect | null
    /** The maximize mode to give the window once tiled (saved maximized from this tile), or 0. */
    maximize?: number
    until: number
    handler: KHandler | null
}

/** How to tile a window (planTile): a tile to manage now, or a quick tile once it is active.
 *  `free`: the pre-tile geometry applySave wrote, if any. `maximize`: the maximize mode to give
 *  the window once tiled (a save maximized from this tile, applySave), if any. */
type Tiling =
    | { tile: KTile; quick?: undefined; rel?: Rel | null; free?: PixelRect | null; maximize?: number }
    | { tile?: undefined; quick: number; rel: Rel | null; output: KOutput; free?: PixelRect | null; maximize?: number }

/** A window's geometry on its own monitor, or the save a provisional placement came from. */
type Home = Geometry & { maximized?: number; tile?: TileRef | null; free?: Geometry | null }

/** The save an app's restore gave a window, and the window as it was before (undoRestore). */
interface RestoredFrom {
    session: Session
    index: number
    save: Save
    before: PixelRect & { maximized: number; tile: KTile | null }
}

/** A tracked window. */
interface Entry {
    id: string
    w: KWindow
    /** Its app key (Engine.appKeyFor), or the app it is taken for (prediction). */
    cls: string
    resourceClass: string
    desktopKey: string
    /** The activity it is on, '*' for all, several or the only one (main.qml activityKeyOf). */
    activityKey: string
    /** KWin's placement maximized it as it opened (main.qml placesMaximized), and no maximize or
     *  un-maximize was asked for since. */
    placedMaximized: boolean
    /** KWin's placement had maximized it, and its restore undid that (main.qml unmaximizePlaced). */
    unmaximizedPlaced: boolean
    groupKey: string
    label: string
    /** Its restore is decided: done, declined, or not for it. */
    assigned: boolean
    userPlaced: boolean
    provisional: { save: Save; until: number } | null
    openedAt: number
    /** Where it opened; null if adopted or sent to another desktop (Engine.keepsPlacement). */
    opened: PixelRect | null
    restoredFrom: RestoredFrom | null
    placedFrom: Save | null
    /** A window set aside: a dialog without a parent (Engine.isDialog), with the saves it was
     *  judged against (noteGeometry looks again), or one framed unlike the app's saves
     *  (Engine.isFramedUnlike: a splash or welcome screen; no saves). */
    dialog: { saves: Save[]; framedUnlike: boolean } | null
    /** Whether KWin draws a title bar on it, last seen unmaximized; null until then. */
    framed: boolean | null
    unmaximizedUntil: number
    openedKey: string
    openingCaption: string
    learnedAs: string | null
    learnings: number
    prediction: { from: string; until: number } | null
    home: Home | null
    tile: TileRef | null
    free: Geometry | null
    pendingTile: PendingTile | null
    /** While it is tracked for the first time, in KWin's windowAdded: KWin hasn't suspended the app. */
    opening: boolean
    /** Assigned to the window while it was hidden: restored once it is shown (assignSave, restoreShown). */
    held: Save | null
    /** The save it was placed by while its restore isn't settled (placeLikely). */
    likely: Save | null
    /** The tile it was maximized from, while maximized (main.qml onMaximizeAboutToChange). */
    maxTile: MaxTile | null
    /** The tile it was maximized from, set aside while the user's drag or resize took it out of
     *  the maximize (main.qml setMaxTileAside): back if the drag ends with it maximized again. */
    draggedMaxTile: MaxTile | null
    /** The script is changing KWin's restore target (swapRestoreTarget): not the user's maximize. */
    swapping: boolean
    /** The maximize mode KWin last requested (maximizedAboutToChange); maximizeMode is only what
     *  the app confirmed. */
    requestedMode: number
    /** Maximized with no tile to go back to while KWin's restore target is still the tile's area:
     *  the target becomes this floating geometry once KWin confirmed the maximize (main.qml
     *  swapToFloating). */
    floatingTarget: Geometry | null
    captionHandler: KHandler | null
    moveHandler: KHandler | null
    geometryHandler: KHandler | null
    tileHandler: KHandler | null
    desktopsHandler: KHandler | null
    activitiesHandler: KHandler | null
    outputHandler: KHandler | null
    desktopFileHandler: KHandler | null
    minimizedHandler: KHandler | null
    maximizeHandler: KHandler | null
    maximizedHandler: KHandler | null
    moveFinishedHandler: KHandler | null
}

/** The tile a window was maximized from, noted as KWin was about to maximize it. */
interface MaxTile {
    tile: KTile
    ref: TileRef | null
    output: KOutput
    desktopKey: string
    /** The tile's window area (main.qml tileAreaOf), taken before KWin's quick-split reset;
     *  null if unreadable. */
    area: PixelRect | null
    rel: Rel | null
    /** The maximize mode, as last requested. */
    mode: number
    /** KWin's restore target is `area` (swapRestoreTarget), not the floating geometry. */
    swapped: boolean
    /** Connected to the tile's absoluteGeometryChanged while noted (main.qml watchMaxTile). */
    geometryHandler: KHandler | null
    /** The tile's parent, whose childTilesChanged is connected to `parentHandler` while noted:
     *  a custom tile removed from the layout is `gone` (main.qml watchMaxTile). */
    parent: KTile | null
    parentHandler: KHandler | null
    gone: boolean
    /** The floating geometry as the user's last drag started, if KWin's restore target was the
     *  tile's area then (`swapped`): KWin gives that target to a maximize that ends the drag
     *  (main.qml onMoveResizeFinished), where its own would have been this geometry. */
    targetAtDrag: Geometry | null
}

/** A drag of a window maximized from a tile, waiting for the swap back to `free` (main.qml
 *  startSwapBack). */
interface SwapBack { id: string; free: Geometry }

/** A restored window's place: written again until the window is seen in it, and for a moment
 *  after if its app resizes it. `seen`: when it was first seen there, and on which monitor. */
interface Retry { id: string; target: PixelRect; tries: number; born: number; seen: { at: number; output: KOutput | null } | null }
