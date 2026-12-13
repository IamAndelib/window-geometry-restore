// The part of KWin's scripting API this script uses, checked against KWin 6.8.2's source:
// src/window.h (Window), src/scripting/workspace_wrapper.h (Workspace), src/core/output.h
// (LogicalOutput), src/virtualdesktops.h, src/tiles/tile.h and customtile.h. A name missing here
// is one KWin doesn't give scripts (on Wayland it reads as undefined, silently): add it only after
// checking it in KWin's source for the version in the dev container.

interface KRect { x: number; y: number; width: number; height: number }
interface KPoint { x: number; y: number }
interface KSize { width: number; height: number }

type KHandler = (...args: any[]) => void
interface KSignal {
    connect(handler: KHandler): void
    disconnect(handler: KHandler): void
}

interface KVirtualDesktop {
    readonly id: string
    readonly x11DesktopNumber: number
}

interface KOutput {
    readonly name: string
    readonly serialNumber: string
    readonly geometry: KRect
    mapToGlobal(pos: KPoint): KPoint
    mapFromGlobal(pos: KPoint): KPoint
}

interface KTile {
    readonly tiles: KTile[]
    readonly parent: KTile | null
    relativeGeometry: KRect
    /** Global, without the padding: within the maximize area since KWin 6.7, the output's full
     *  geometry before (Tile::absoluteGeometry). */
    readonly absoluteGeometry: KRect
    /** Kept around a window in the tile: in full against the screen's edges, half between tiles.
     *  0 for quick tiles (QuickRootTile), the layout's (4 by default) for custom tiles. */
    readonly padding: number
    readonly windows: KWindow[]
    /** Custom (Meta+T) tiles only: quick tiles have none. */
    readonly layoutDirection?: number
    /** Tile::setRelativeGeometry emits it (a split moved, KWin's quick-split reset); in KWin
     *  6.4 to 6.8. */
    readonly absoluteGeometryChanged: KSignal
    /** The `tiles` list changed: Tile::removeChild emits it as a custom tile is removed
     *  (CustomTile::remove). A tile's `destroyed` isn't given to QML. */
    readonly childTilesChanged: KSignal
    manage(window: KWindow): boolean
    unmanage(window: KWindow): boolean
}

interface KTileManager {
    readonly rootTile: KTile | null
}

/** The window signals the script connects to. */
type KWindowSignal = 'interactiveMoveResizeStarted' | 'frameGeometryChanged' | 'tileChanged' |
    'desktopsChanged' | 'outputChanged' | 'desktopFileNameChanged' | 'captionChanged' | 'activeChanged' |
    'maximizedAboutToChange' | 'maximizedChanged' | 'interactiveMoveResizeFinished' | 'minimizedChanged' |
    'activitiesChanged'

interface KWindow {
    readonly internalId: string
    readonly deleted: boolean
    readonly normalWindow: boolean
    readonly popupWindow: boolean
    readonly skipTaskbar: boolean
    readonly modal: boolean
    readonly transient: boolean
    readonly splash: boolean
    /** The process that owns the window (Window::pid; on Wayland the client's, -1 unknown). */
    readonly pid: number
    readonly resourceClass: string
    readonly resourceName: string
    readonly desktopFileName: string
    readonly caption: string
    /** The caption without the " <2>" or " (Not Responding)" KWin adds: what rules match. */
    readonly captionNormal: string
    readonly active: boolean
    readonly desktops: KVirtualDesktop[]
    readonly onAllDesktops: boolean
    /** The ids of the activities it is on; none when it is on all. */
    readonly activities: string[]
    readonly minimized: boolean
    readonly output: KOutput | null
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
    /** Writable: a script write moves and resizes the window (Window::moveResize). */
    frameGeometry: KRect
    /** Without decoration borders (as minSize is). */
    readonly clientGeometry: KRect
    readonly minSize: KSize
    readonly maxSize: KSize
    readonly fullScreen: boolean
    /** KWin turned the decoration off (DecorationPolicy::None: a rule, "No titlebar", borderless
     *  maximized windows); not for a client drawing its own. */
    readonly noBorder: boolean
    /** KWin::MaximizeMode, as the app acknowledged it: 0 restored, 1 vertical, 2 horizontal, 3 both. */
    readonly maximizeMode: number
    readonly maximizable: boolean
    readonly moveable: boolean
    readonly resizeable: boolean
    readonly move: boolean
    readonly resize: boolean
    /** The requested tile (Window::requestedTile); writable, deprecated in favour of Tile.manage. */
    tile: KTile | null
    setMaximize(vertically: boolean, horizontally: boolean, restore?: KRect): void
    readonly interactiveMoveResizeStarted: KSignal
    readonly frameGeometryChanged: KSignal
    readonly tileChanged: KSignal
    readonly desktopsChanged: KSignal
    readonly activitiesChanged: KSignal
    readonly minimizedChanged: KSignal
    readonly outputChanged: KSignal
    readonly desktopFileNameChanged: KSignal
    readonly captionChanged: KSignal
    readonly activeChanged: KSignal
    /** Emitted by KWin's maximize() with the requested mode (a number), before it changes
     *  anything: a maximized window still has its tile then. Handler: (mode: number). */
    readonly maximizedAboutToChange: KSignal
    /** maximizeMode changed: the app confirmed (Wayland), or at once (X11). */
    readonly maximizedChanged: KSignal
    readonly interactiveMoveResizeFinished: KSignal
    /** QML's toString for a QObject (no Window class defines one): "<C++ class>(0x<address>)",
     *  "KWin::X11Window(0x...)" for an X11 (XWayland) window, "KWin::XdgToplevelWindow(0x...)" for a
     *  Wayland one. */
    toString(): string
}

/** KWin's quick-tile actions, in the order KWin creates the quick tiles (see Engine). */
type KQuickTileAction = 'slotWindowQuickTileLeft' | 'slotWindowQuickTileRight' | 'slotWindowQuickTileTop' |
    'slotWindowQuickTileBottom' | 'slotWindowQuickTileTopLeft' | 'slotWindowQuickTileTopRight' |
    'slotWindowQuickTileBottomLeft' | 'slotWindowQuickTileBottomRight'

type KWorkspace = {
    readonly screens: KOutput[]
    readonly stackingOrder: KWindow[]
    readonly activeWindow: KWindow | null
    readonly activeScreen: KOutput | null
    readonly currentDesktop: KVirtualDesktop
    /** Their ids. One null id while the activity service isn't running. */
    readonly activities: string[]
    /** The current activity's id; '' while the activity service isn't running. */
    readonly currentActivity: string
    readonly cursorPos: KPoint
    readonly virtualScreenGeometry: KRect
    clientArea(option: number, window: KWindow): KRect
    clientArea(option: number, output: KOutput | null, desktop: KVirtualDesktop): KRect
    screenAt(pos: KPoint): KOutput | null
    /** Since KWin 6.7. */
    currentDesktopForScreen?(output: KOutput): KVirtualDesktop
    /** Since KWin 6.4: the custom-tiling root of a screen and desktop. */
    rootTile?(output: KOutput, desktop: KVirtualDesktop): KTile | null
    tilingForScreen(output: KOutput): KTileManager
} & { [action in KQuickTileAction]: () => void }
