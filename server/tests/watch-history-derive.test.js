import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { stripTypeScriptTypes } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const testsDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.join(testsDir, '..', '..')
let tsDir = null
let deriveMod = null
let storeMod = null

function dropImports(js) {
    const lines = js.split('\n')
    const kept = []
    let skipping = false
    for (const line of lines) {
        if (skipping) {
            if (/from\s+'[^']+'/.test(line)) skipping = false
            continue
        }
        if (/^import\s/.test(line)) {
            if (!/from\s+'[^']+'/.test(line) && !/^import\s+'[^']+'/.test(line)) skipping = true
            continue
        }
        kept.push(line)
    }
    return kept.join('\n')
}

const DERIVE_STUBS = `
const _noop = () => undefined
const filterTombstonedEvents = _noop
const getEpisodeIdentity = _noop
const getLocalDayKey = _noop
const isStremioSeriesAdvance = _noop
const summarizeSavedEpisodes = _noop
const reconcileRailProgressFromLatest = _noop
const trace = _noop
const hasSeriesEventIdentity = _noop
const isUnresolvedActivityName = _noop
const collapseHistoryEvents = _noop
const newestLiveOverlayEventIds = _noop
const liveOverlayIdentityMatches = _noop
const canonicalEpisodeIdentity = _noop
const aliasDeletedAt = _noop
const dedupWatchEntryWinners = _noop
const removedAccountLabels = _noop
const isSyntheticBackfillEvent = _noop
const LEGACY_SOURCE = 'legacy'
const isExternalRow = _noop
const isStremioSource = _noop
const resolveEventSource = _noop
`

const STORE_STUBS = `
const _noop = () => undefined
const create = () => { const useBound = () => ({}); useBound.getState = () => ({}); useBound.setState = () => {}; useBound.subscribe = () => () => {}; useBound.destroy = () => {}; return useBound }
const getSeasonEpisode = _noop
const isActuallyWatched = _noop
const isDatelessSavedWatchState = _noop
const isResumeDismissal = _noop
const getLocalDayKey = _noop
const getEpisodeIdentity = _noop
const watchContextKey = _noop
const parseScopedAccountId = _noop
const tombstoneReplayProven = _noop
const scopeIndexesFor = _noop
const reuseScopePartitionedIndexes = _noop
const stremioTimeOf = _noop
const isPlausibleWatchMs = _noop
const plausibleWatchEventTs = _noop
const MIN_EVENTS_GLOBAL = 1000
const hasSeriesEventIdentity = _noop
const hasNoWatchedBits = _noop
const isWellFormedWatchedField = _noop
const resolveWatchedEpisodeIndices = _noop
const isStremioSeriesAdvance = _noop
const mapConcurrent = _noop
const getCachedResolvedSeriesVideos = _noop
const resolveSeriesVideos = _noop
const evictLegacyExternalEvents = _noop
const emptyRollups = _noop
const capWatchEventsWithRollups = _noop
const mergeRollups = _noop
const isIdentityDeleted = _noop
const isSyntheticBackfillEvent = _noop
const mergeBackfillDuplicates = _noop
const mergeBackfillEvent = _noop
const mergeWatchEventsById = _noop
const aliasIdentityKeys = _noop
const aliasDeletedAt = _noop
const canonicalEpisodeIdentity = _noop
const createBackfillProcessed = () => ({ export: () => [] })
const getActiveWorkspaceId = _noop
const getWorkspacePersistence = _noop
const workspaceDbName = _noop
const createWatchEventStorage = _noop
const LEGACY_WATCH_STORAGE_KEY = 'legacy-watch'
const writeWorkspaceEntriesAtomic = _noop
const bumpWatchRevision = _noop
`

function loadStripped(relPath, name, stubs) {
    const src = fs.readFileSync(path.join(repoRoot, relPath), 'utf8')
    const js = stubs + '\n' + dropImports(stripTypeScriptTypes(src, { mode: 'strip' }))
    const out = path.join(tsDir, name)
    fs.writeFileSync(out, js)
    return import(pathToFileURL(out).href)
}

before(async () => {
    tsDir = fs.mkdtempSync(path.join(testsDir, '.watch-history-ts-'))
    deriveMod = await loadStripped('src/lib/watch-history-derive.ts', 'watch-history-derive.mjs', DERIVE_STUBS)
    storeMod = await loadStripped('src/store/watchEventStore.ts', 'watch-event-store.mjs', STORE_STUBS)
})

after(() => {
    if (tsDir) fs.rmSync(tsDir, { recursive: true, force: true })
})

const ctxOf = (accountId) => accountId
const canonicalOf = (itemId, videoId) => videoId || itemId

test('backfill-only event never suppresses a live in-progress row', () => {
    assert.equal(typeof deriveMod.liveSuppressionKeys, 'function')
    const bfEvent = {
        id: 'bf:acc1:ep1', accountId: 'acc1', itemId: 'show1', video_id: 'ep1',
        name: 'Example Show', episode: 5, type: 'series', event_ts: 0, backfill: true,
    }
    const keys = deriveMod.liveSuppressionKeys([bfEvent], ctxOf, canonicalOf)
    assert.equal(keys.eventItemIds.has('acc1:ep1'), false)
    assert.equal(keys.eventIdentityKeys.has('acc1:exampleshow:5'), false)
    const realEvent = { ...bfEvent, id: 'acc1:ep1:1', event_ts: Date.now() - 1000, backfill: false }
    const realKeys = deriveMod.liveSuppressionKeys([realEvent], ctxOf, canonicalOf)
    assert.equal(realKeys.eventItemIds.has('acc1:ep1'), true)
    assert.equal(realKeys.eventIdentityKeys.has('acc1:exampleshow:5'), true)
})

test('live in-progress overlay dates its event row today, not yesterday', () => {
    assert.equal(typeof deriveMod.eventRowTimestamp, 'function')
    const today = Date.now()
    const yesterday = today - 24 * 60 * 60 * 1000
    const live = { isInProgress: true, timestamp: new Date(today) }
    assert.equal(deriveMod.eventRowTimestamp(yesterday, false, live), today)
    assert.equal(deriveMod.eventRowTimestamp(yesterday, false, { isInProgress: false, timestamp: new Date(today) }), yesterday)
    assert.equal(deriveMod.eventRowTimestamp(yesterday, true, live), yesterday)
    assert.equal(deriveMod.eventRowTimestamp(yesterday, false, undefined), yesterday)
})

test('fromServer notAPlay scan preserves prior progress instead of deadlocking at zero delta', () => {
    assert.equal(typeof storeMod.snapshotProgressAfterScan, 'function')
    const prior = { overallTimeWatched: 100, timeWatched: 80, timeOffset: 50 }
    const state = { overallTimeWatched: 200, timeWatched: 160, timeOffset: 90 }
    assert.deepEqual(storeMod.snapshotProgressAfterScan(prior, state, true), prior)
    assert.deepEqual(storeMod.snapshotProgressAfterScan(prior, state, false), state)
})
