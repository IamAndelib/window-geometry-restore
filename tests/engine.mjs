import { readFileSync } from 'node:fs'
import test from 'node:test'
import assert from 'node:assert/strict'
import engine from './load-engine.mjs'

function save(overrides = {}) {
    return engine.makeSave({
        caption: 'Window',
        x: 100, y: 50, width: 800, height: 600,
        output: { x: 10, y: 20, serial: 'SER1', name: 'DP-1' },
        ...overrides
    })
}

function live(overrides = {}) {
    return { caption: 'Window', width: 800, height: 600, ...overrides }
}

test('captionScore: exact, numeric drift, prefix/suffix drift, unrelated', () => {
    assert.equal(engine.captionScore('Same', 'Same'), 100)
    assert.equal(engine.captionScore('Inbox (12) - Mail', 'Inbox (3) - Mail'), 100)
    const drifted = engine.captionScore('text editor - main.py', 'text editor - utils.py')
    assert.ok(drifted > 50 && drifted < 100, `drift score ${drifted}`)
    assert.ok(drifted < engine.CAPTION_FALLBACK, 'different files must stay below tier-3 threshold')
    assert.ok(engine.captionScore('Firefox', 'Totally Different') < 30)
    assert.equal(engine.captionScore('', 'x'), 0)
    assert.equal(engine.captionScore(null, 'x'), 0)
})

test('appKeyFor: the desktop file name when it names another app, else the class', () => {
    assert.equal(engine.appKeyFor('org.kde.dolphin', 'org.kde.dolphin'), 'org.kde.dolphin')
    assert.equal(engine.appKeyFor('com.google.Chrome', 'com.google.Chrome.chrome-wah-abc'), 'com.google.Chrome.chrome-wah-abc')
    assert.equal(engine.appKeyFor('discord', 'Discord'), 'discord', 'case alone keeps the class')
    assert.equal(engine.appKeyFor('app', ''), 'app')
    assert.equal(engine.appKeyFor('app', undefined), 'app')
    assert.equal(engine.appKeyFor('app', null), 'app')
    assert.equal(engine.appKeyFor('app', '  other  '), 'other')
    assert.equal(engine.appKeyFor('app', '   '), 'app')
})

test('isSubApp: a desktop file name inside the class, as a Flatpak browser\'s web apps have', () => {
    assert.equal(engine.isSubApp('com.google.Chrome.chrome-wah-abc', 'com.google.Chrome'), true)
    assert.equal(engine.isSubApp('com.google.chrome.x', 'com.google.Chrome'), true, 'case-insensitive')
    assert.equal(engine.isSubApp('com.spotify.Client', 'spotify'), false)
    assert.equal(engine.isSubApp('com.google.ChromeBeta', 'com.google.Chrome'), false, 'a whole name, not a prefix')
    assert.equal(engine.isSubApp('a.b', null), false)
})

test('bestMatch scores each save\'s caption once when given a cache', () => {
    const saves = [{ caption: 'One', width: 1, height: 1 }, { caption: 'Two', width: 2, height: 2 }]
    const scores = []
    const first = engine.bestMatch(saves, { caption: 'Two', width: 9, height: 9 }, [], scores)
    assert.equal(first.index, 1)
    assert.deepEqual(scores.length, 2, 'filled')
    scores[0] = 100 // a cached score is used as is
    assert.equal(engine.bestMatch(saves, { caption: 'Two', width: 9, height: 9 }, [false, true], scores).index, 0)
})

test('wildcards match in linear time, without a regular expression', () => {
    const parsed = engine.parseList('steam*\n*proton*\na*b*c\n*')
    assert.equal(engine.isListed('steam_app_1', parsed), true)
    assert.equal(engine.isListed('com.valve.proton.x', parsed), true)
    assert.equal(engine.isListed('axxbxxc', parsed), true)
    assert.equal(engine.matchesWildcard('ac', ['a', 'b', 'c']), false)
    assert.equal(engine.matchesWildcard('abc', ['ab', 'bc']), false, 'parts may not overlap')
    assert.equal(engine.matchesWildcard('abbc', ['ab', 'bc']), true)
    const long = 'a'.repeat(200000)
    const start = Date.now()
    assert.equal(engine.matchesWildcard(long, ['', 'a', 'b', 'c', '']), false)
    assert.ok(Date.now() - start < 50, 'a long hostile app id is matched quickly')
})

test('regular-expression rules keep \\S, \\D, \\W and \\B (not lowercased)', () => {
    const rule = (title) => engine.parseRules(rulesFile({ r: { wmclass: 'kate', wmclassmatch: '1', title, titlematch: '3', positionrule: '2' } }))
    const win = (caption) => ({ resourceClass: 'kate', resourceName: 'kate', caption })
    assert.ok(engine.geometryRuleFor(rule('^\\S+ - Kate$'), win('notes.txt - Kate')))
    assert.equal(engine.geometryRuleFor(rule('^\\S+ - Kate$'), win('my notes - Kate')), null)
    assert.ok(engine.geometryRuleFor(rule('^\\D+$'), win('Notes')))
})

test('app ids and desktop ids never reach Object.prototype', () => {
    const state = engine.newState()
    for (const key of ['__proto__', 'constructor', 'prototype']) {
        engine.recordLayout(state, key, '__proto__', [engine.makeSave({ caption: 'x', x: 1, y: 1, width: 10, height: 10 })], 1)
        engine.learnOpening(state, key, 'other', 'title', 1)
    }
    assert.equal(({}).saves, undefined)
    assert.equal(({}).desktops, undefined)
    const back = engine.decodeState(engine.encodeState(state)).state
    assert.deepEqual(Object.keys(back.apps).sort(), ['__proto__', 'constructor', 'prototype'])
    assert.equal(back.apps.__proto__.desktops.__proto__.saves[0].caption, 'x')
})

test('saved data is bounded: titles and saves per layout', () => {
    const save = { c: 'x'.repeat(10000), x: 1, y: 1, w: 10, h: 10 }
    const back = engine.decodeState(JSON.stringify({ version: 2, apps: { a: { t: 1, d: { k: { t: 1, w: Array(100).fill(save) } } } } })).state
    assert.equal(back.apps.a.desktops.k.saves.length, engine.MAX_SAVES)
    assert.equal(back.apps.a.desktops.k.saves[0].caption.length, engine.MAX_CAPTION)
})

test('learned-only and empty apps are pruned before apps with layouts', () => {
    const state = engine.newState()
    engine.recordLayout(state, 'real', 'k', [engine.makeSave({ caption: 'x', x: 1, y: 1, width: 10, height: 10 })], 1)
    for (let i = 0; i < engine.MAX_APPS; i++) engine.learnOpening(state, 'web' + i, 'browser', 'title' + i, 2)
    engine.learnOpening(state, 'empty', 'browser', 'gone', 2)
    engine.forgetOpening(state, 'empty', 'browser', 'gone')
    engine.pruneExpired(state, 3)
    assert.ok(state.apps.real, 'the oldest app with a layout is kept')
    assert.equal(state.apps.empty, undefined)
    assert.equal(Object.keys(state.apps).length, engine.MAX_APPS)
})

test('isDialogSized: under half the save in both directions', () => {
    const save = { width: 1000, height: 650 }
    assert.equal(engine.isDialogSized(426, 183, save), true, 'Thunderbird\'s password prompt')
    assert.equal(engine.isDialogSized(600, 400, save), false)
    assert.equal(engine.isDialogSized(426, 400, save), false, 'one direction is not enough')
    assert.equal(engine.isDialogSized(499, 324, save), true)
    assert.equal(engine.isDialogSized(500, 325, save), false)
})

test('isDialog: at its minimum width and under half of every save it could take', () => {
    const saves = [{ width: 1000, height: 650 }, { width: 1200, height: 800 }]
    const win = (width, height, minWidth, clientWidth = width) => ({ width, height, clientWidth, minWidth })
    assert.equal(engine.isDialog(win(426, 183, 425), saves, []), true, 'Thunderbird\'s password prompt')
    assert.equal(engine.isDialog(win(440, 300, 440), saves, []), true, 'its profile chooser')
    assert.equal(engine.isDialog(win(486, 220, 425, 426), saves, []), true, 'with wide decoration borders: the client width counts')
    assert.equal(engine.isDialog(win(426, 183, 200), saves, []), false, 'above its minimum: an app\'s window')
    assert.equal(engine.isDialog(win(426, 183, 0), saves, []), false, 'no minimum known')
    assert.equal(engine.isDialog(win(426, 183, 425), [{ width: 600, height: 300 }], []), false, 'a small save')
    assert.equal(engine.isDialog(win(426, 183, 425), [{ width: 600, height: 300 }, saves[0]], [true]), true, 'only free saves count')
    assert.equal(engine.isDialog(win(426, 183, 425), saves, [true, true]), false, 'none free')
})

test('framedUnlike / isFramedUnlike: a title bar on one and not the other, both known', () => {
    const framed = save({ framed: true })
    assert.equal(engine.framedUnlike(framed, false), true, 'no title bar against one')
    assert.equal(engine.framedUnlike(framed, true), false)
    assert.equal(engine.framedUnlike(save({ framed: false }), false), false, 'both drawn by the app')
    assert.equal(engine.framedUnlike(save(), false), false, 'an older save: unknown')
    assert.equal(engine.framedUnlike(framed, null), false, 'the window maximized: unknown')
    assert.equal(engine.isFramedUnlike(false, [framed, save({ framed: true })], []), true)
    assert.equal(engine.isFramedUnlike(false, [framed, save({ framed: false })], []), false, 'against every save')
    assert.equal(engine.isFramedUnlike(false, [framed, save({ framed: false })], [false, true]), true, 'only free saves count')
    assert.equal(engine.isFramedUnlike(false, [framed], [true]), false, 'none free')
})

test('bestMatch: a save framed unlike the window is never its own, not even as the only save left', () => {
    const main = save({ caption: 'Untitled Project — QGIS', width: 911, height: 741, framed: true })
    assert.equal(engine.bestMatch([main], live({ caption: 'QGIS3', width: 640, height: 306, framed: false }), []), null)
    assert.equal(engine.bestMatch([main], live({ caption: 'Untitled Project — QGIS', width: 911, height: 741, framed: false }), []), null, 'whatever its title and size')
    assert.equal(engine.bestMatch([main], live({ caption: 'QGIS3', width: 640, height: 306, framed: true }), []).tier, 5, 'framed alike: the only save left')
    assert.equal(engine.bestMatch([save({ framed: true }), save({ caption: 'Splash', framed: false })], live({ caption: 'Window', framed: false }), []).index, 1)
})

test('parseList/isListed: exact, wildcard, no false positives', () => {
    const parsed = engine.parseList('org.kde.spectacle\n\nsteam*\nmid*game\nChrome-ABC-Default')
    assert.equal(engine.isListed('org.kde.spectacle', parsed), true)
    assert.equal(engine.isListed('steam', parsed), true)
    assert.equal(engine.isListed('steam_app_440', parsed), true)
    assert.equal(engine.isListed('steamdeck', parsed), true)
    assert.equal(engine.isListed('middle game', parsed), true)
    assert.equal(engine.isListed('xsteam', parsed), false)
    assert.equal(engine.isListed('other', parsed), false)
    assert.equal(engine.isListed('', parsed), false)
    assert.equal(engine.isListed('Steam', parsed), true, 'case-insensitive wildcard')
    assert.equal(engine.isListed('chrome-abc-default', parsed), true, 'case-insensitive exact')
    assert.equal(engine.isListed('ORG.KDE.SPECTACLE', parsed), true)
    const special = engine.parseList('a.b(c)')
    assert.equal(engine.isListed('a.b(c)', special), true)
    assert.equal(engine.isListed('aXbXc', special), false)
})

test('bestMatch: tier 1 caption+size, tier 2 caption, tier 3 size, tier 4 caption alike, no match', () => {
    const saves = [save(), save({ caption: 'Second window', width: 800, height: 600 })]
    assert.equal(engine.bestMatch(saves, live(), []).tier, 1)
    assert.equal(engine.bestMatch(saves, live({ width: 1280, height: 720 }), []).tier, 2)
    assert.equal(engine.bestMatch(saves, live({ caption: 'Totally Other' }), []).tier, 3)
    assert.equal(engine.bestMatch(saves, live({ caption: 'Windows', width: 1280, height: 720 }), []).tier, 4)
    assert.equal(engine.bestMatch(saves, live({ caption: 'Unrelated', width: 1280, height: 720 }), []), null,
        'no match with several unmatched saves and neither caption nor size fitting')
})

test('bestMatch: skips taken saves without mutating them', () => {
    const saves = [save(), save({ caption: 'Second', width: 800, height: 600 })]
    const before = JSON.stringify(saves)
    const m = engine.bestMatch(saves, live(), [true])
    assert.equal(JSON.stringify(saves), before)
    assert.equal(m.index, 1)
    assert.equal(m.tier, 3)
})

test('bestMatch: prefers higher tier, then dims, then score; the window\'s own title over a size it may reuse', () => {
    const saves = [
        save({ caption: 'Unrelated', width: 800, height: 600 }),
        save({ caption: 'Window', width: 799, height: 599 })
    ]
    const m = engine.bestMatch(saves, live(), [])
    assert.equal(m.index, 1, 'its title, 1 px off')
    assert.equal(m.tier, 2)
    const loose = [save({ caption: 'Unrelated', width: 800, height: 600 }), save({ caption: 'Window 2b', width: 799, height: 599 })]
    assert.equal(engine.bestMatch(loose, live(), []).index, 0, 'a title only alike: the size wins')
})

test('bestMatch: titles differing only in digits are alike, and the close rank picks between them', () => {
    // Apps number new windows: "Untitled 1" reopened alone goes where one closed last (#14).
    const saves = [save({ caption: 'Untitled 1 — Writer', closedAt: 10000 }), save({ caption: 'Untitled 2 — Writer', closedAt: 20000 })]
    assert.equal(engine.bestMatch(saves, live({ caption: 'Untitled 1 — Writer' }), []).index, 1)
})

test('closeRanks: the newest burst first, the first closed first within a burst, as a strict order', () => {
    const at = (...times) => times.map((t) => save({ closedAt: t }))
    assert.deepEqual(engine.closeRanks(at(10000, 20000)), [1, 0], 'closed apart: the later first (#14)')
    assert.deepEqual(engine.closeRanks(at(10000, 10500)), [0, 1], 'closed together: in close order')
    assert.deepEqual(engine.closeRanks(at(10000, 11000, 12000)), [0, 1, 2], 'a burst chains (each within BURST_MS of the next)')
    assert.deepEqual(engine.closeRanks(at(10002, 10001, 10003)), [1, 0, 2], 'listed out of order (another monitor first): by time')
    assert.deepEqual(engine.closeRanks(at(10000, 10001, 30000, 30001)), [2, 3, 0, 1], 'two bursts: the newer one first, each in close order')
    assert.deepEqual(engine.closeRanks(at(0, 0, 50000)), [1, 2, 0], 'older saves without close times: the oldest burst, in list order')
    assert.deepEqual(engine.closeRanks([]), [])
})

test('alike windows taking saves one after another follow the close ranks, without cycles', () => {
    // The review's case: one chained burst at 10, 11 and 12 s. Pairwise "within BURST_MS" ranked
    // these in a cycle and handed out C, A, B.
    const saves = [save({ closedAt: 10000 }), save({ closedAt: 11000 }), save({ closedAt: 12000 })]
    const taken = []
    const got = []
    for (let n = 0; n < 3; n++) {
        const m = engine.bestMatch(saves, live(), taken)
        got.push(m.index)
        taken[m.index] = true
    }
    assert.deepEqual(got, [0, 1, 2])
})

test('bestMatch: equal matches go to a save closed clearly later, else to the one listed first', () => {
    const other = save({ caption: 'Other', width: 1, height: 1 })
    const apart = [save({ closedAt: 10000 }), save({ closedAt: 20000 }), other]
    assert.equal(engine.bestMatch(apart, live(), []).index, 1, 'closed on its own, later (#14)')
    assert.equal(engine.bestMatch(apart, live(), [false, true]).index, 0, 'then the one closed before')
    const together = [save({ closedAt: 10000 }), save({ closedAt: 10000 + engine.BURST_MS }), other]
    assert.equal(engine.bestMatch(together, live(), []).index, 0, 'closed together (a logout): close order')
    const crossed = [save({ caption: 'B', closedAt: 10002 }), save({ caption: 'A', closedAt: 10001 })]
    assert.equal(engine.bestMatch(crossed, live({ caption: 'A' }), []).index, 1, 'precondition: caption decides')
    assert.equal(engine.bestMatch([save({ closedAt: 10002 }), save({ closedAt: 10001 })], live(), []).index, 1,
        'closed together but listed out of order (another monitor\'s part first): the one closed first')
    const older = [save(), save()]
    assert.equal(engine.bestMatch(older, live(), []).index, 0, 'saves from before close times: as before')
    assert.equal(engine.bestMatch([save({ closedAt: 1 }), save({ caption: 'Window two', closedAt: 99999 })], live(), []).index, 0,
        'only between equal matches: a better caption wins, closed earlier or not')
})

test('isBetterMatch: tier, then dims, then score, then the close rank', () => {
    assert.equal(engine.isBetterMatch({ tier: 1, dims: 0, score: 0, rank: 1 }, { tier: 2, dims: 2, score: 100, rank: 0 }), true)
    assert.equal(engine.isBetterMatch({ tier: 3, dims: 1, score: 80, rank: 1 }, { tier: 3, dims: 0, score: 99, rank: 0 }), true)
    assert.equal(engine.isBetterMatch({ tier: 3, dims: 1, score: 81 }, { tier: 3, dims: 1, score: 80, rank: 1 }), true)
    assert.equal(engine.isBetterMatch({ tier: 3, dims: 1, score: 80, rank: 1 }, { tier: 3, dims: 1, score: 80, rank: 1 }), false)
    assert.equal(engine.isBetterMatch({ tier: 1, dims: 2, score: 100, rank: 0 }, { tier: 1, dims: 2, score: 100, rank: 1 }), true, 'then the close rank')
    assert.equal(engine.isBetterMatch({ tier: 1, dims: 2, score: 100, rank: 1 }, { tier: 1, dims: 2, score: 100, rank: 0 }), false)
})

test('isDecided: its title and size, the last save left, or a save by its new title only it could take', () => {
    const saves = [save({ caption: 'Weather', width: 640 }), save({ caption: 'Notes', width: 960 })]
    const decided = (w, { among = saves, taken = [], others = [], retitled = true } = {}) =>
        engine.isDecided(among, taken, engine.bestMatch(among, w, taken), w, others, retitled)
    const weather = live({ caption: 'Weather', width: 1200 })
    assert.equal(decided(weather), true, 'its title')
    assert.equal(decided(weather, { retitled: false }), false, 'the title it opened with')
    assert.equal(decided(live({ caption: 'Firefox', width: 640 })), false, 'its size alone')
    assert.equal(decided(live({ caption: 'Weather!', width: 1200 })), false, 'a title only alike')
    assert.equal(decided(live({ caption: 'Weather', width: 960 })), false, 'sized like the other save')
    assert.equal(decided(live({ caption: 'Weather', width: 960 }), { taken: [false, true] }), true, 'the last save left')
    assert.equal(decided(weather, { others: [live({ caption: 'Firefox', width: 640 })] }), false, 'another window has its size')
    assert.equal(decided(weather, { others: [live({ caption: 'Firefox', width: 1200 })] }), true)
    assert.equal(decided(live({ caption: 'Weather', width: 640 }), { others: [live({ caption: 'Weather', width: 640 })], retitled: false }), true,
        'its title and size, even the one it opened with')
    const numbered = [save({ caption: 'Untitled 1', width: 640 }), save({ caption: 'Untitled 2', width: 960 })]
    assert.equal(decided(live({ caption: 'Untitled 1', width: 1200 }), { among: numbered }), false, 'titles alike but for digits')
    const splash = [save({ caption: 'Main', width: 640, framed: true }), save({ caption: 'Splash', framed: false })]
    assert.equal(decided(live({ caption: 'Main', framed: true }), { among: splash }), true, 'a save framed unlike it is none it could take')
})

test('isDecided and isLikely: a maximized window\'s size doesn\'t tell maximized saves apart', () => {
    const maxed = (caption, fields = {}) => save({ caption, width: 900, height: 600, maximized: 3, ...fields })
    const window = live({ caption: 'Inbox', width: 1920, height: 1080, maximized: true })
    const judge = (saves, w = window, { others = [], retitled = true } = {}) => {
        const match = engine.bestMatch(saves, w, [])
        return [engine.isDecided(saves, [], match, w, others, retitled), engine.isLikely(saves, [], match, w, others, retitled)]
    }
    const floating = save({ caption: 'Sign in', width: 700, height: 500 })
    assert.deepEqual(judge([maxed('Inbox'), floating]), [true, true], 'the only maximized save')
    assert.deepEqual(judge([maxed('Inbox'), maxed('Sign in')]), [false, true], 'another maximized save left')
    assert.deepEqual(judge([maxed('Inbox'), maxed('Sign in')], window, { retitled: false }), [false, false], 'the title it opened with')
    assert.deepEqual(judge([maxed('Inbox'), maxed('Sign in')], { ...window, maximized: false }), [true, false], 'not maximized: its size tells')
    assert.deepEqual(judge([save({ caption: 'Inbox', width: 700 }), maxed('Sign in')]), [false, false], 'titled like a floating save')
    assert.deepEqual(judge([maxed('Inbox', { maximized: 1 }), maxed('Sign in')]), [false, false], 'a save maximized one way')
    assert.deepEqual(judge([maxed('Inbox'), maxed('Inbox 2')]), [false, false], 'two saves with its title')
    assert.deepEqual(judge([maxed('Inbox'), floating], window, { others: [{ ...window, caption: 'Firefox' }] }), [false, true],
        'another maximized window waiting')
    assert.deepEqual(judge([maxed('Inbox'), floating], window, { others: [window] }), [false, false], 'another window titled the same')
    assert.deepEqual(judge([maxed('Inbox'), floating], { ...window, placedMaximized: true }), [false, true],
        'maximized by KWin\'s placement: a floating save may be its own')
})

test('single-save fallback: the lone save always applies to the next window (tier 5)', () => {
    const saves = [save({ caption: 'Unrelated', width: 640, height: 480 })]
    const m = engine.bestMatch(saves, live({ caption: 'WhatsApp', width: 1200, height: 900 }), [])
    assert.equal(m.tier, 5)
    assert.equal(m.index, 0)
    assert.equal(engine.bestMatch(saves, live(), [true]), null, 'no fallback once the single save is taken')
    const two = [save({ caption: 'A', width: 1, height: 1 }), save({ caption: 'B', width: 2, height: 2 })]
    assert.equal(engine.bestMatch(two, live(), [false, true]).index, 0, 'fallback applies to the last free save')
})

test('decodeState: rejects garbage without throwing, returns empty state', () => {
    const cases = { '': false, '   ': false, '{}': false, 'not json': true, '[]': true, 'null': true, '{"apps": 5}': true,
                    '{"apps": {"a": {"w": "nope"}}}': false }
    for (const [garbage, isError] of Object.entries(cases)) {
        const r = engine.decodeState(garbage)
        assert.equal(typeof r.error === 'string', isError, `error for ${JSON.stringify(garbage)}`)
        assert.deepEqual(Object.keys(r.state.apps), [], `no apps for ${JSON.stringify(garbage)}`)
    }
})

test('encode/decode round-trip preserves geometry fields, drops runtime flags', () => {
    const state = engine.newState()
    state.apps['firefox'] = {
        lastAccess: 1234,
        saves: [
            save({ caption: 'One', output: { x: 30, y: 40, serial: 'SER9', name: 'HDMI-1' }, closedOn: 'desk-1' }),
            save({ caption: 'Two', output: null })
        ]
    }
    const decoded = engine.decodeState(engine.encodeState(state))
    assert.equal(decoded.error, null)
    const app = decoded.state.apps['firefox']
    assert.equal(app.lastAccess, 1234)
    assert.equal(app.saves.length, 2)
    const [a, b] = app.saves
    assert.equal(a.caption, 'One')
    assert.equal(a.x, 100)
    assert.equal(a.width, 800)
    assert.deepEqual(a.output, { x: 30, y: 40, serial: 'SER9', name: 'HDMI-1' })
    assert.equal(b.output, null)
    assert.deepEqual(Object.keys(a).sort(), ['caption', 'closedAt', 'closedOn', 'framed', 'free', 'height', 'maxTile', 'maximized', 'output', 'tile', 'width', 'x', 'y'])
    assert.equal(a.closedOn, '', 'the desktop a save closed on is runtime only')
    assert.equal(a.tile, null)
    assert.equal(a.free, null)
    const blob = JSON.parse(engine.encodeState(state))
    assert.equal(blob.version, 2)
    assert.equal(blob.apps['firefox'].w[0].d, undefined)
    assert.equal(blob.apps['firefox'].w[0].m, undefined)
    assert.ok(!('t' in blob.apps['firefox'].w[0]) && !('f' in blob.apps['firefox'].w[0]), 'untiled saves stay compact')
})

function roundTrip(saves) {
    const state = engine.newState()
    state.apps['app'] = { lastAccess: 1, saves }
    return engine.decodeState(engine.encodeState(state)).state.apps['app'].saves
}

function decodeOne(raw) {
    const r = engine.decodeState(JSON.stringify({ version: 2, apps: { app: { t: 1, w: [raw] } } }))
    assert.equal(r.error, null)
    return r.state.apps['app'] ? r.state.apps['app'].saves[0] : null
}

test('tiled saves round-trip their tile and pre-tile geometry', () => {
    const free = { x: 300, y: 200, width: 1000, height: 700, output: { x: 300, y: 200, serial: 'SER1', name: 'DP-1' } }
    const [quick, custom] = roundTrip([
        save({ tile: { kind: 'quick', index: 4, rel: { x: 0, y: 0, width: 0.68, height: 0.5 } }, free }),
        save({ tile: { kind: 'custom', path: [1, 0], rel: { x: 0.5, y: 0, width: 0.5, height: 0.5 } }, free: { ...free, output: null } })
    ])
    assert.deepEqual(quick.tile, { kind: 'quick', index: 4, rel: { x: 0, y: 0, width: 0.68, height: 0.5 } })
    assert.deepEqual(quick.free, free)
    assert.deepEqual(custom.tile, { kind: 'custom', path: [1, 0], rel: { x: 0.5, y: 0, width: 0.5, height: 0.5 } })
    assert.equal(custom.free.output, null)
    assert.equal(custom.free.width, 1000)
})

test('a quick tile without a recorded size keeps its index (older saves)', () => {
    assert.deepEqual(decodeOne({ c: '', x: 0, y: 0, w: 800, h: 600, t: { k: 'q', i: 3 } }).tile, { kind: 'quick', index: 3, rel: null })
    for (const g of ['x', { x: 0, y: 0, w: 0, h: 1 }, { x: 0.8, y: 0, w: 0.5, h: 1 }]) {
        assert.deepEqual(decodeOne({ c: '', x: 0, y: 0, w: 800, h: 600, t: { k: 'q', i: 3, g } }).tile, { kind: 'quick', index: 3, rel: null }, JSON.stringify(g))
    }
})

test('a tiled save without a known pre-tile geometry keeps its tile', () => {
    const [s] = roundTrip([save({ tile: { kind: 'quick', index: 0, rel: null } })])
    assert.deepEqual(s.tile, { kind: 'quick', index: 0, rel: null })
    assert.equal(s.free, null)
})

test('malformed tile or pre-tile data is dropped, the plain geometry still restores', () => {
    const base = { c: 'Win', x: 1, y: 2, w: 800, h: 600, o: null }
    const badTiles = [
        'q', 7, [], { k: 'x', i: 0 },
        { k: 'q' }, { k: 'q', i: -1 }, { k: 'q', i: 8 }, { k: 'q', i: 1.5 }, { k: 'q', i: '2' },
        { k: 'c', g: { x: 0, y: 0, w: 1, h: 1 } },
        { k: 'c', p: 'nope', g: { x: 0, y: 0, w: 1, h: 1 } },
        { k: 'c', p: [0, -1], g: { x: 0, y: 0, w: 1, h: 1 } },
        { k: 'c', p: [0.5], g: { x: 0, y: 0, w: 1, h: 1 } },
        { k: 'c', p: new Array(33).fill(0), g: { x: 0, y: 0, w: 1, h: 1 } },
        { k: 'c', p: [0] },
        { k: 'c', p: [0], g: { x: 0, y: 0, w: 0, h: 1 } },
        { k: 'c', p: [0], g: { x: 0.6, y: 0, w: 0.6, h: 1 } },
        { k: 'c', p: [0], g: { x: -0.1, y: 0, w: 0.5, h: 1 } },
        { k: 'c', p: [0], g: { x: 'a', y: 0, w: 0.5, h: 1 } }
    ]
    for (const t of badTiles) {
        const s = decodeOne({ ...base, t, f: { x: 5, y: 5, w: 900, h: 700, o: null } })
        assert.ok(s, `save kept for tile ${JSON.stringify(t)}`)
        assert.equal(s.tile, null, `tile rejected: ${JSON.stringify(t)}`)
        assert.equal(s.width, 800)
    }
    for (const f of ['x', [], { x: 1, y: 1, w: 0, h: 500 }, { x: 1, y: 1, w: 500 }]) {
        const s = decodeOne({ ...base, t: { k: 'q', i: 1 }, f })
        assert.deepEqual(s.tile, { kind: 'quick', index: 1, rel: null })
        assert.equal(s.free, null, `pre-tile geometry rejected: ${JSON.stringify(f)}`)
    }
})

test('an empty custom path (a layout with no splits) is a valid tile', () => {
    const s = decodeOne({ c: '', x: 0, y: 0, w: 800, h: 600, t: { k: 'c', p: [], g: { x: 0, y: 0, w: 1, h: 1 } } })
    assert.deepEqual(s.tile, { kind: 'custom', path: [], rel: { x: 0, y: 0, width: 1, height: 1 } })
})

test('v1 blobs (with desktop/activities/state fields) decode cleanly - fields ignored', () => {
    const v1 = JSON.stringify({
        version: 1,
        apps: {
            app: {
                t: 42,
                w: [{ c: 'old', x: 5, y: 6, w: 700, h: 500, d: -1, a: ['act'], m: 1, v: 1, b: 1, o: { x: 7, y: 8, s: 'S1', n: 'DP-1' } }]
            }
        }
    })
    const r = engine.decodeState(v1)
    assert.equal(r.error, null)
    const save = r.state.apps['app'].saves[0]
    assert.equal(save.caption, 'old')
    assert.equal(save.x, 5)
    assert.equal(save.width, 700)
    assert.deepEqual(save.output, { x: 7, y: 8, serial: 'S1', name: 'DP-1' })
    const reencoded = JSON.parse(engine.encodeState(r.state))
    assert.equal(reencoded.version, 2)
    assert.equal(reencoded.apps['app'].w[0].d, undefined, 'v1 fields are not carried forward')
})

test('decodeState: drops malformed saves, keeps valid ones', () => {
    const blob = JSON.stringify({
        version: 1,
        apps: {
            app: {
                t: 1,
                w: [
                    { c: 'good', x: 1, y: 2, w: 100, h: 50, d: 2, a: ['x'], m: 1, v: 1, b: 0, o: { x: 3, y: 4, s: 'S', n: 'N' } },
                    { c: 'bad-size', x: 1, y: 2 },
                    null,
                    { c: 5, w: 10, h: 10 },
                    { c: 'zero', w: 0, h: 10 },
                    { c: 'negative', w: 10, h: -5 },
                    'string'
                ]
            },
            empty: { t: 1, w: [] }
        }
    })
    const r = engine.decodeState(blob)
    assert.equal(r.error, null)
    assert.equal(r.state.apps['app'].saves.length, 2)
    assert.equal(r.state.apps['empty'], undefined)
    const good = r.state.apps['app'].saves[0]
    assert.deepEqual(good.output, { x: 3, y: 4, serial: 'S', name: 'N' })
})

test('pruneExpired: removes stale apps, enforces MAX_APPS, keeps fresh', () => {
    const state = engine.newState()
    const now = 1_000_000_000
    state.apps['fresh'] = { lastAccess: now, saves: [save()] }
    state.apps['stale'] = { lastAccess: now - engine.EXPIRY_MS - 1, saves: [save()] }
    state.apps['ok'] = { lastAccess: now - engine.EXPIRY_MS + 1000, saves: [save()] }
    assert.equal(engine.pruneExpired(state, now), 1)
    assert.equal(state.apps['stale'], undefined)
    assert.ok(state.apps['fresh'])
    assert.ok(state.apps['ok'])

    const big = engine.newState()
    for (let i = 0; i < engine.MAX_APPS + 10; i++) {
        big.apps['app' + i] = { lastAccess: i, saves: [save()] }
    }
    assert.equal(engine.pruneExpired(big, now), 10)
    assert.equal(Object.keys(big.apps).length, engine.MAX_APPS)
})

test('burst window and retry constants are sane', () => {
    assert.ok(engine.BURST_MS >= 1000 && engine.BURST_MS <= 3000)
    assert.ok(engine.RESTORE_TIMEOUT_MS >= 5000 && engine.RESTORE_TIMEOUT_MS <= 15000)
    assert.ok(engine.MAX_GEOMETRY_TRIES >= 2 && engine.MAX_GEOMETRY_TRIES <= 5)
})

test('mergeDiskApps: adopts disk-only apps, memory wins for known apps', () => {
    const memory = engine.newState()
    memory.apps['known'] = { lastAccess: 5, saves: [save()] }
    const disk = engine.newState()
    disk.apps['known'] = { lastAccess: 1, saves: [save({ caption: 'stale on disk' })] }
    disk.apps['lost'] = { lastAccess: 2, saves: [save({ caption: 'lost' })] }
    disk.apps['broken'] = null

    const adopted = engine.mergeDiskApps(memory, disk)
    assert.equal(adopted, 1)
    assert.equal(memory.apps['known'].saves[0].caption, 'Window', 'memory wins for known apps')
    assert.equal(memory.apps['lost'].saves[0].caption, 'lost', 'disk-only app re-adopted')
})

function desktopState() {
    const state = engine.newState()
    engine.recordLayout(state, 'konsole', 'uuid-desk-1', [save({ caption: 'On one' })], 100)
    engine.recordLayout(state, 'konsole', '*', [save({ caption: 'Everywhere' })], 200)
    engine.recordLayout(state, 'konsole', 'uuid-desk-2', [save({ caption: 'On two' }), save({ caption: 'Also two' })], 300)
    return state
}

test('recordLayout keeps one layout per desktop, and the latest one for older versions', () => {
    const state = desktopState()
    const app = state.apps['konsole']
    assert.equal(app.lastAccess, 300)
    assert.deepEqual(app.saves.map((s) => s.caption), ['On two', 'Also two'], 'w: the latest layout, any desktop')
    assert.deepEqual(engine.layoutFor(state, 'konsole', 'uuid-desk-1').saves.map((s) => s.caption), ['On one'])
    assert.equal(engine.layoutFor(state, 'konsole', 'uuid-desk-1').lastAccess, 100)
    assert.deepEqual(engine.layoutFor(state, 'konsole', '*').saves.map((s) => s.caption), ['Everywhere'])
    assert.equal(engine.layoutFor(state, 'konsole', 'uuid-desk-3'), null)
    assert.equal(engine.layoutFor(state, 'dolphin', 'uuid-desk-1'), null)
})

test('per-desktop layouts round-trip; older versions still read w', () => {
    const blob = JSON.parse(engine.encodeState(desktopState()))
    assert.equal(blob.version, 2, 'additive: no version bump')
    const app = blob.apps['konsole']
    assert.deepEqual(app.w.map((s) => s.c), ['On two', 'Also two'])
    assert.deepEqual(Object.keys(app.d).sort(), ['*', 'uuid-desk-1', 'uuid-desk-2'])
    assert.equal(app.d['uuid-desk-1'].t, 100)

    const decoded = engine.decodeState(JSON.stringify(blob))
    assert.equal(decoded.error, null)
    assert.deepEqual(engine.layoutFor(decoded.state, 'konsole', 'uuid-desk-2').saves.map((s) => s.caption), ['On two', 'Also two'])
    assert.equal(engine.layoutFor(decoded.state, 'konsole', '*').lastAccess, 200)
})

test('data from older versions has no per-desktop layout, so it restores nothing', () => {
    const r = engine.decodeState(JSON.stringify({ version: 2, apps: { konsole: { t: 5, w: [{ c: 'Old', x: 1, y: 2, w: 800, h: 600 }] } } }))
    assert.equal(r.error, null)
    assert.equal(r.state.apps['konsole'].saves.length, 1, 'kept, and written back for older versions')
    assert.equal(engine.layoutFor(r.state, 'konsole', 'uuid-desk-1'), null)
    assert.equal(engine.layoutFor(r.state, 'konsole', '*'), null)
    assert.ok(!('d' in JSON.parse(engine.encodeState(r.state)).apps['konsole']), 'no empty d written')
})

test('malformed per-desktop data is dropped, valid layouts are kept', () => {
    const good = { c: 'Win', x: 1, y: 2, w: 800, h: 600 }
    const blob = JSON.stringify({ version: 2, apps: {
        a: { t: 1, w: [good], d: 'nope' },
        b: { t: 1, w: [good], d: { '': { t: 1, w: [good] }, ['x'.repeat(engine.MAX_DESKTOP_KEY + 1)]: { t: 1, w: [good] },
                                   bad: 7, empty: { t: 1, w: [] }, junk: { t: 1, w: [{ c: 'no size' }] }, ok: { t: 'x', w: [good] } } },
        onlyDesktops: { t: 9, d: { 'uuid-desk-1': { t: 9, w: [good] } } },
        nothing: { t: 9, d: { 'uuid-desk-1': { t: 9, w: [] } } }
    } })
    const r = engine.decodeState(blob)
    assert.equal(r.error, null)
    assert.equal(engine.layoutFor(r.state, 'a', 'nope'), null)
    assert.deepEqual(Object.keys(r.state.apps['b'].desktops), ['ok'])
    assert.equal(engine.layoutFor(r.state, 'b', 'ok').lastAccess, 1, 'no valid time: the app\'s')
    assert.equal(engine.layoutFor(r.state, 'onlyDesktops', 'uuid-desk-1').saves.length, 1, 'an app with only per-desktop layouts is kept')
    assert.equal(r.state.apps['onlyDesktops'].saves.length, 0)
    assert.equal(r.state.apps['nothing'], undefined)
    const reencoded = JSON.parse(engine.encodeState(r.state))
    assert.equal(reencoded.apps['onlyDesktops'].w, undefined, 'no empty w written')
})

test('pruneExpired drops stale desktop layouts and keeps fresh ones', () => {
    const now = 1_000_000_000
    const state = engine.newState()
    engine.recordLayout(state, 'konsole', 'gone-desktop', [save()], now - engine.EXPIRY_MS - 1)
    engine.recordLayout(state, 'konsole', 'uuid-desk-1', [save()], now - 1000)
    engine.recordLayout(state, 'old', 'uuid-desk-1', [save()], now - engine.EXPIRY_MS - 1)

    assert.equal(engine.pruneExpired(state, now), 1, 'counts removed apps')
    assert.equal(state.apps['old'], undefined)
    assert.equal(engine.layoutFor(state, 'konsole', 'gone-desktop'), null)
    assert.ok(engine.layoutFor(state, 'konsole', 'uuid-desk-1'))
})

test('mergeDiskApps adopts desktop layouts missing from memory; memory wins per desktop', () => {
    const memory = engine.newState()
    engine.recordLayout(memory, 'konsole', 'uuid-desk-1', [save({ caption: 'memory' })], 50)
    const disk = engine.newState()
    engine.recordLayout(disk, 'konsole', 'uuid-desk-1', [save({ caption: 'stale on disk' })], 10)
    engine.recordLayout(disk, 'konsole', 'uuid-desk-2', [save({ caption: 'other instance' })], 20)

    assert.equal(engine.mergeDiskApps(memory, disk), 1)
    assert.equal(engine.layoutFor(memory, 'konsole', 'uuid-desk-1').saves[0].caption, 'memory')
    assert.equal(engine.layoutFor(memory, 'konsole', 'uuid-desk-2').saves[0].caption, 'other instance')
    assert.equal(memory.apps['konsole'].saves[0].caption, 'memory', 'w stays the in-memory latest')
})

// A kwinrulesrc as QSettings reads it: [General] keys at the top level, groups as prefixes.
function rulesFile(groups, general = null) {
    const values = {}
    const ids = Object.keys(groups)
    if (general) Object.assign(values, general)
    else values.rules = ids.join(',')
    for (const id of ids) for (const [k, v] of Object.entries(groups[id])) values[id + '/' + k] = v
    return (key) => values[key]
}

const konsole = { resourceClass: 'org.kde.konsole', resourceName: 'org.kde.konsole', caption: 'Shell - Konsole' }

test('parseRules keeps only rules that place or size windows, in the ways that last', () => {
    const rules = engine.parseRules(rulesFile({
        pos: { Description: 'pos', wmclass: 'org.kde.konsole', wmclassmatch: '1', position: '1,1', positionrule: '3' },
        size: { wmclass: 'a', wmclassmatch: '1', sizerule: '2' },
        screen: { wmclass: 'a', wmclassmatch: '1', screenrule: '4' },
        place: { wmclass: 'a', wmclassmatch: '1', placementrule: '6' },
        dontAffect: { wmclass: 'a', wmclassmatch: '1', positionrule: '1' },
        applyNow: { wmclass: 'a', wmclassmatch: '1', positionrule: '5' },
        other: { wmclass: 'a', wmclassmatch: '1', desktopsrule: '2', opacityactiverule: '2' }
    }))
    assert.deepEqual(rules.map((r) => r.id), ['pos', 'size', 'screen', 'place'])
    assert.deepEqual(rules[0].geometry, ['position'])
    assert.equal(rules[0].description, 'pos')
})

test('parseRules reads both the list of rule ids and the older numbered groups', () => {
    assert.equal(engine.parseRules(rulesFile({ a: { positionrule: '2' } }, { rules: ['a'] })).length, 1, 'QSettings may give a list')
    const numbered = engine.parseRules(rulesFile({ 1: { positionrule: '2' }, 2: { sizerule: '3' } }, { count: '2' }))
    assert.deepEqual(numbered.map((r) => r.id), ['1', '2'])
    assert.deepEqual(engine.parseRules(() => undefined), [], 'no rules file content')
})

test('parseRules reads KWin 6.8\'s Order first, and skips disabled rules', () => {
    const groups = { a: { positionrule: '2' }, b: { sizerule: '3' }, c: { sizerule: '3', Enabled: 'false' } }
    assert.deepEqual(engine.parseRules(rulesFile(groups, { Order: 'b,a,c' })).map((r) => r.id), ['b', 'a'], 'Order as a string, in its order')
    assert.deepEqual(engine.parseRules(rulesFile(groups, { Order: sequence('a', 'b') })).map((r) => r.id), ['a', 'b'], 'Order as a sequence')
    assert.deepEqual(engine.parseRules(rulesFile(groups, { Order: 'b', rules: 'a' })).map((r) => r.id), ['b'], 'Order wins over the older list')
    assert.deepEqual(engine.parseRules(rulesFile(groups, { Order: '', rules: 'a' })).map((r) => r.id), ['a'], 'an empty Order falls back')
    assert.deepEqual(engine.parseRules(rulesFile({ a: { positionrule: '2', Enabled: 'true' } })).map((r) => r.id), ['a'])
})

test('learned openings: saved, read back, bounded, predicted, forgotten', () => {
    const state = engine.newState()
    assert.equal(engine.learnOpening(state, 'web', 'browser', 'web.app_/', 5), true)
    assert.equal(engine.learnOpening(state, 'web', 'web', 'x', 5), false, 'not from itself')
    assert.equal(engine.learnOpening(state, 'web', 'browser', '', 5), false, 'not from an empty title')
    for (let i = 0; i < 6; i++) engine.learnOpening(state, 'web', 'browser', 't' + i, 5)
    assert.equal(state.apps.web.opens.length, engine.MAX_OPENINGS)
    engine.learnOpening(state, 'web', 'browser', 'web.app_/', 6)
    assert.deepEqual(state.apps.web.opens[0], { cls: 'browser', caption: 'web.app_/' }, 'relearned goes first, no duplicate')
    const back = engine.decodeState(engine.encodeState(state)).state
    assert.deepEqual(back.apps.web.opens, state.apps.web.opens, 'kept without any layout')
    assert.equal(engine.hasLayouts(back.apps.web), false)
    assert.equal(engine.predictedKey(back, 'browser', 'web.app_/'), 'web')
    assert.equal(engine.predictedKey(back, 'browser', 'Other'), null)
    assert.equal(engine.predictedKey(back, 'other', 'web.app_/'), null, 'only from the app it opens as')
    assert.equal(engine.predictedKey(back, 'browser', ''), null)
    engine.forgetOpening(back, 'web', 'browser', 'web.app_/')
    assert.equal(engine.predictedKey(back, 'browser', 'web.app_/'), null)
    const odd = engine.decodeState(JSON.stringify({ version: 2, apps: { a: { t: 1, o: [{ k: 1, c: 'x' }, 'bad', { k: 'b', c: '' }] } } })).state
    assert.equal(odd.apps.a, undefined, 'unreadable openings are dropped, and with them an app that has nothing else')
})

test('a rule that only sets the desktop file name is not a geometry rule', () => {
    assert.deepEqual(engine.parseRules(rulesFile({ r: { wmclass: 'a', wmclassmatch: '1', desktopfile: 'a.webapp', desktopfilerule: '2' } })), [])
})

test('geometryRuleFor matches the app the way KWin does: exact, substring or regular expression', () => {
    const rule = (wmclass, wmclassmatch, extra = {}) => engine.parseRules(rulesFile({ r: { wmclass, wmclassmatch, positionrule: '3', ...extra } }))
    assert.ok(engine.geometryRuleFor(rule('org.kde.konsole', '1'), konsole))
    assert.ok(engine.geometryRuleFor(rule('ORG.KDE.Konsole', '1'), konsole), 'case does not matter')
    assert.equal(engine.geometryRuleFor(rule('org.kde.kons', '1'), konsole), null)
    assert.ok(engine.geometryRuleFor(rule('konsole', '2'), konsole))
    assert.ok(engine.geometryRuleFor(rule('^org\\.kde\\.k', '3'), konsole))
    assert.equal(engine.geometryRuleFor(rule('^dolphin', '3'), konsole), null)
    assert.equal(engine.geometryRuleFor(rule('([', '3'), konsole), null, 'an unreadable pattern without literal text matches nothing')
    assert.ok(engine.geometryRuleFor(rule('', '0'), konsole), 'no app condition: the rule is for every window')
    assert.ok(engine.geometryRuleFor(rule('org.kde.konsole org.kde.konsole', '1', { wmclasscomplete: 'true' }), konsole), 'whole class')
})

test('geometryRuleFor honours title conditions and window types', () => {
    const rules = (extra) => engine.parseRules(rulesFile({ r: { wmclass: 'konsole', wmclassmatch: '2', positionrule: '2', ...extra } }))
    assert.ok(engine.geometryRuleFor(rules({ title: 'Shell', titlematch: '2' }), konsole))
    assert.equal(engine.geometryRuleFor(rules({ title: 'Other', titlematch: '1' }), konsole), null)
    assert.ok(engine.geometryRuleFor(rules({ types: '1' }), konsole), 'normal windows')
    assert.equal(engine.geometryRuleFor(rules({ types: '32' }), konsole), null, 'dialogs only')
    assert.ok(engine.geometryRuleFor(rules({ types: '' }), konsole))
})

// QML hands a QStringList to JS as a sequence object: indexable, with a length, but no Array.
const sequence = (...items) => Object.assign(Object.create({}), items, { length: items.length })

test('parseRules reads the list of rule ids as QML gives it (a sequence, not an Array)', () => {
    const rules = engine.parseRules(rulesFile({ a: { positionrule: '2' }, b: { sizerule: '3' } }, { rules: sequence('a', 'b'), count: '2' }))
    assert.deepEqual(rules.map((r) => r.id), ['a', 'b'])
})

test('rule values QSettings split at commas are joined back', () => {
    const rules = engine.parseRules(rulesFile({ r: { wmclass: 'konsole', wmclassmatch: '2', title: sequence('Shell', 'Konsole'), titlematch: '1', positionrule: '2' } }))
    assert.ok(engine.geometryRuleFor(rules, { ...konsole, caption: 'Shell, Konsole' }), 'exact title with a comma')
    assert.equal(engine.geometryRuleFor(rules, { ...konsole, caption: 'Shell Konsole' }), null)
})

test('regular expressions: inline flags are understood, unreadable ones fall back to their literal text', () => {
    const rule = (pattern) => engine.parseRules(rulesFile({ r: { wmclass: pattern, wmclassmatch: '3', positionrule: '2' } }))
    const dolphin = { resourceClass: 'org.kde.dolphin', resourceName: 'org.kde.dolphin', caption: 'Home' }
    assert.ok(engine.geometryRuleFor(rule('(?i)KONSOLE'), konsole), '(?i) as KWin users write it')
    assert.equal(engine.geometryRuleFor(rule('(?i)KONSOLE'), dolphin), null, 'and only for that app')
    const atomic = rule('(?>konsole)+') // PCRE only
    assert.equal(atomic[0].unreadable, 'wmclass')
    assert.ok(engine.geometryRuleFor(atomic, konsole), 'its literal text still matches konsole')
    assert.equal(engine.geometryRuleFor(atomic, dolphin), null, 'one unreadable rule does not cover every app')
})

test('a maximized save round-trips its maximize mode; bad values are dropped', () => {
    const [full, vertical, plain] = roundTrip([save({ maximized: 3 }), save({ maximized: 1 }), save()])
    assert.equal(full.maximized, 3)
    assert.equal(vertical.maximized, 1)
    assert.equal(plain.maximized, 0)
    assert.ok(!('max' in JSON.parse(engine.encodeState({ apps: { a: { lastAccess: 1, saves: [save()] } } })).apps.a.w[0]), 'not written when not maximized')
    for (const max of [0, 4, -1, 1.5, '3', null]) {
        assert.equal(decodeOne({ c: '', x: 0, y: 0, w: 800, h: 600, max }).maximized, 0, JSON.stringify(max))
    }
})

test('a save maximized over a tile keeps that tile (mt) through encode and decode', () => {
    const maxTile = { kind: 'quick', index: 0, rel: { x: 0, y: 0, width: 0.7, height: 1 } }
    const [s] = roundTrip([save({ maximized: 3, maxTile })])
    assert.deepEqual(s.maxTile, maxTile)
    assert.equal(s.maximized, 3)
})

test('older saves have no maxTile', () => {
    assert.equal(decodeOne({ c: 'A', x: 1, y: 1, w: 10, h: 10 }).maxTile, null)
})

test('a maximize rule counts as a rule that sizes the window', () => {
    const rules = engine.parseRules(rulesFile({ r: { wmclass: 'konsole', wmclassmatch: '2', maximizevert: 'true', maximizevertrule: '3' } }))
    assert.deepEqual(rules[0].geometry, ['maximizevert'])
})

test('default exclusion list is identical in main.qml and config/main.xml', () => {
    const qml = readFileSync(new URL('../src/contents/ui/main.qml', import.meta.url), 'utf8')
    const xml = readFileSync(new URL('../src/contents/config/main.xml', import.meta.url), 'utf8')
    const qmlBlock = qml.match(/defaultExcluded: \[([\s\S]*?)\]\.join/)[1]
    const fromQml = [...qmlBlock.matchAll(/'([^']+)'/g)].map((m) => m[1])
    const fromXml = xml.match(/<entry name="blacklist"[\s\S]*?<default>([\s\S]*?)<\/default>/)[1].split('\n').map((l) => l.trim()).filter(Boolean)
    assert.ok(fromQml.length > 0)
    assert.deepEqual(fromQml, fromXml)
})

test('System Settings is not excluded by default: it is an ordinary app window', () => {
    const qml = readFileSync(new URL('../src/contents/ui/main.qml', import.meta.url), 'utf8')
    const list = qml.match(/defaultExcluded: \[([\s\S]*?)\]\.join/)[1]
    assert.ok(!engine.isListed('systemsettings', engine.parseList(list.replace(/['\s]/g, '').split(',').join('\n'))))
})

test('keepsPlacement: where, and as, the save a window was placed from put it, or where it opened', () => {
    const quick = (index) => ({ kind: 'quick', index, rel: null })
    const custom = (...path) => ({ kind: 'custom', path, rel: { x: 0, y: 0, width: 1, height: 1 } })
    const at = { x: 100, y: 50, w: 800, h: 600 }
    assert.equal(engine.keepsPlacement(save(), null, at), true, 'not placed, where it opened')
    assert.equal(engine.keepsPlacement(save({ x: 140 }), null, at), false, 'moved since, by any means')
    assert.equal(engine.keepsPlacement(save({ width: 900 }), null, at), false, 'resized since')
    assert.equal(engine.keepsPlacement(save(), null, null), false, 'where it opened unknown')
    assert.equal(engine.keepsPlacement(save({ maximized: 3 }), null, at), false, 'maximized since')
    assert.equal(engine.keepsPlacement(save({ tile: quick(0) }), null, at), false, 'tiled since')
    assert.equal(engine.keepsPlacement(save({ maximized: 3 }), save({ maximized: 3 }), at), true, 'maximized as restored')
    assert.equal(engine.keepsPlacement(save(), save({ maximized: 3 }), at), false, 'unmaximized since')
    assert.equal(engine.keepsPlacement(save({ x: 5 }), save(), at), false, 'moved from the save')
    assert.equal(engine.keepsPlacement(save({ tile: quick(1) }), save({ tile: quick(1) }), at), true, 'in its quick tile')
    assert.equal(engine.keepsPlacement(save({ tile: quick(0) }), save({ tile: quick(1) }), at), false, 'another quick tile')
    assert.equal(engine.keepsPlacement(save({ tile: custom(0, 1) }), save({ tile: custom(0, 1) }), at), true, 'in its custom tile')
    assert.equal(engine.keepsPlacement(save({ tile: custom(0, 1) }), save({ tile: custom(0, 2) }), at), false, 'another custom tile')
    assert.equal(engine.keepsPlacement(save({ tile: custom(0) }), save({ tile: custom(0, 1) }), at), false, 'a parent tile')
    assert.equal(engine.keepsPlacement(save({ tile: custom(0) }), save({ tile: quick(0) }), at), false, 'another kind')
    assert.equal(engine.keepsPlacement(save(), save(), null), false, 'placed, then sent to another desktop')
})

test('decodeState drops close times a Date can\'t hold', () => {
    const blob = (ct) => JSON.stringify({ version: 2, apps: { a: { t: 1, w: [], d: { k: { t: 1, w: [{ c: 'A', x: 0, y: 0, w: 10, h: 10, o: null, ct }] } } } } })
    const closedAt = (ct) => engine.decodeState(blob(ct)).state.apps.a.desktops.k.saves[0].closedAt
    assert.equal(closedAt(1234.5), 1234)
    assert.equal(closedAt(1e300), 0)
    assert.equal(closedAt(-5), 0)
    assert.equal(closedAt('soon'), 0)
})

test('nearSize: within a fifth both ways', () => {
    assert.equal(engine.nearSize({ width: 660, height: 250 }, save({ width: 644, height: 235 })), true, 'a theme\'s borders')
    assert.equal(engine.nearSize({ width: 644, height: 235 }, save({ width: 1324, height: 750 })), false, 'a splash and the app')
    assert.equal(engine.nearSize({ width: 644, height: 600 }, save({ width: 644, height: 235 })), false, 'one way is enough')
})

test('undoLayout puts back what recordLayout replaced, unless the layout changed since', () => {
    const state = engine.newState()
    const first = engine.layoutBefore(state, 'app', 'desk')
    engine.recordLayout(state, 'app', 'desk', [save({ caption: 'Splash' })], 5)
    const recorded = engine.layoutFor(state, 'app', 'desk')
    assert.equal(engine.undoLayout(state, 'app', 'desk', recorded, first), true)
    assert.equal(state.apps.app, undefined, 'nothing was saved before: the app is gone')

    engine.recordLayout(state, 'app', 'desk', [save({ caption: 'Main' })], 5)
    engine.recordLayout(state, 'app', 'other', [save({ caption: 'Elsewhere' })], 6)
    const main = engine.layoutFor(state, 'app', 'desk')
    const before = engine.layoutBefore(state, 'app', 'desk')
    engine.recordLayout(state, 'app', 'desk', [save({ caption: 'Splash' })], 7)
    assert.equal(engine.undoLayout(state, 'app', 'desk', engine.layoutFor(state, 'app', 'desk'), before), true)
    assert.equal(engine.layoutFor(state, 'app', 'desk'), main, 'the layout from before')
    assert.equal(state.apps.app.saves[0].caption, 'Elsewhere', 'and the latest layout for older versions')
    assert.equal(state.apps.app.lastAccess, 6)
    assert.equal(engine.layoutFor(state, 'app', 'other').saves[0].caption, 'Elsewhere', 'other desktops untouched')

    const stale = engine.layoutBefore(state, 'app', 'desk')
    engine.recordLayout(state, 'app', 'desk', [save({ caption: 'Splash' })], 8)
    const splash = engine.layoutFor(state, 'app', 'desk')
    engine.recordLayout(state, 'app', 'desk', [save({ caption: 'Later' })], 9)
    assert.equal(engine.undoLayout(state, 'app', 'desk', splash, stale), false, 'saved again since: left')
    assert.equal(engine.layoutFor(state, 'app', 'desk').saves[0].caption, 'Later')

    // Another desktop saved after: its latest layout and use stay.
    const beforeSplash = engine.layoutBefore(state, 'app', 'desk')
    const splashed = engine.recordLayout(state, 'app', 'desk', [save({ caption: 'Splash' })], 10)
    engine.recordLayout(state, 'app', 'other', [save({ caption: 'Other desktop' })], 11)
    assert.equal(engine.undoLayout(state, 'app', 'desk', splashed, beforeSplash), true)
    assert.equal(engine.layoutFor(state, 'app', 'desk').saves[0].caption, 'Later')
    assert.equal(state.apps.app.saves[0].caption, 'Other desktop')
    assert.equal(state.apps.app.lastAccess, 11)
})

test('shareLatest: every app\'s latest layout becomes its layout under the shared key', () => {
    const state = engine.newState()
    engine.recordLayout(state, 'a', 'desk-1', [save({ caption: 'One' })], 5)
    engine.recordLayout(state, 'a', 'desk-2', [save({ caption: 'Two' })], 6)
    engine.recordLayout(state, 'b', engine.SHARED_KEY, [save({ caption: 'Old shared' })], 1)
    engine.recordLayout(state, 'b', 'desk-1', [save({ caption: 'Newer' })], 7)
    assert.equal(engine.shareLatest(state, engine.SHARED_KEY), 2)
    assert.equal(engine.layoutFor(state, 'a', engine.SHARED_KEY).saves[0].caption, 'Two', 'the latest close')
    assert.equal(engine.layoutFor(state, 'b', engine.SHARED_KEY).saves[0].caption, 'Newer', 'replaces an older shared layout')
    assert.equal(engine.layoutFor(state, 'a', engine.SHARED_KEY).lastAccess, 6)
})

const A1 = '3f2504e0-4f89-41d3-9a0c-0305e82c3301'
const A2 = '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d'
const D1 = '6ba7b810-9dad-11d1-80b4-00c04fd430c8'

test('activityLayoutKey: a key per activity, the plain one for a window on all of them', () => {
    assert.equal(engine.activityLayoutKey(engine.SHARED_KEY, '*'), 'shared')
    assert.equal(engine.activityLayoutKey(D1, '*'), D1)
    assert.notEqual(engine.activityLayoutKey(D1, A1), engine.activityLayoutKey(D1, A2))
    assert.notEqual(engine.activityLayoutKey(engine.SHARED_KEY, A1), engine.activityLayoutKey(D1, A1))
})

test('activityLayoutKey: short enough for every version to keep it, and read back', () => {
    const key = engine.activityLayoutKey(D1, A1)
    assert.equal(key.length, 60)
    const state = engine.newState()
    engine.recordLayout(state, 'a', key, [save({ caption: 'Kept' })], 5)
    const back = engine.decodeState(engine.encodeState(state)).state
    assert.equal(engine.layoutFor(back, 'a', key).saves[0].caption, 'Kept')
})

test('shareLatest, with layouts kept per activity: an app that has them keeps its shared one', () => {
    const state = engine.newState()
    engine.recordLayout(state, 'a', engine.SHARED_KEY, [save({ caption: 'On all activities' })], 1)
    engine.recordLayout(state, 'a', engine.activityLayoutKey(engine.SHARED_KEY, A1), [save({ caption: 'On one' })], 2)
    // Per activity only: no shared one, its latest layout is borrowed (main.qml startSession).
    engine.recordLayout(state, 'b', engine.activityLayoutKey(engine.SHARED_KEY, A1), [save({ caption: 'Only one' })], 3)
    engine.recordLayout(state, 'c', D1, [save({ caption: 'Per desktop' })], 4)
    assert.equal(engine.shareLatest(state, engine.SHARED_KEY, true), 1)
    assert.equal(engine.layoutFor(state, 'a', engine.SHARED_KEY).saves[0].caption, 'On all activities')
    assert.equal(engine.layoutFor(state, 'b', engine.SHARED_KEY), null)
    assert.equal(engine.layoutFor(state, 'c', engine.SHARED_KEY).saves[0].caption, 'Per desktop')
    assert.equal(engine.shareLatest(state, engine.SHARED_KEY, false), 3)
    assert.equal(engine.layoutFor(state, 'a', engine.SHARED_KEY).saves[0].caption, 'On one', 'not per activity: the latest, as always')
})

test('isKeyInUse: the layouts restored from, per setting', () => {
    const keys = [engine.SHARED_KEY, D1, engine.activityLayoutKey(engine.SHARED_KEY, A1), engine.activityLayoutKey(D1, A1)]
    const used = (perDesktop, perActivity) => keys.map((key) => engine.isKeyInUse(key, perDesktop, perActivity))
    assert.deepEqual(used(false, false), [true, false, false, false])
    assert.deepEqual(used(false, true), [true, false, true, false])
    assert.deepEqual(used(true, false), [true, true, false, false])
    assert.deepEqual(used(true, true), [true, true, true, true])
})

test('layoutToBorrow: the desktop\'s layout used last, from any activity; else, and for shared layouts, the latest', () => {
    const state = engine.newState()
    const caption = (key) => engine.layoutToBorrow(state, 'a', key)?.saves[0].caption
    assert.equal(engine.layoutToBorrow(state, 'a', 'shared@' + A2.slice(0, 23)), null, 'nothing saved')
    engine.recordLayout(state, 'a', engine.activityLayoutKey(engine.SHARED_KEY, A1), [save({ caption: 'Shared' })], 1)
    engine.recordLayout(state, 'a', D1, [save({ caption: 'Before activities' })], 2)
    engine.recordLayout(state, 'a', engine.activityLayoutKey(D1, A1), [save({ caption: 'Last on the desktop' })], 3)
    engine.recordLayout(state, 'a', 'desk-2', [save({ caption: 'Latest' })], 4)
    assert.equal(caption(engine.activityLayoutKey(D1, A2)), 'Last on the desktop')
    assert.equal(caption('desk-3'), 'Latest')
    assert.equal(caption(engine.activityLayoutKey(engine.SHARED_KEY, A2)), 'Latest')
})
