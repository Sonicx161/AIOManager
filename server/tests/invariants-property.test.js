import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { stripTypeScriptTypes } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const testsDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.join(testsDir, '..', '..')
const readSrc = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8')

let tsDir = null
const M = {}

// Deterministic PRNG: same seed, same cases, every run.
function mulberry32(seed) {
    return function () {
        seed |= 0; seed = seed + 0x6D2B79F5 | 0
        let t = Math.imul(seed ^ seed >>> 15, 1 | seed)
        t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t
        return ((t ^ t >>> 14) >>> 0) / 4294967296
    }
}
const rng = mulberry32(0xC0FFEE)
const ri = (n) => Math.floor(rng() * n)
const pick = (arr) => arr[ri(arr.length)]
const chance = (p) => rng() < p
const CASES = 120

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

async function writeAndImport(name, js) {
    const out = path.join(tsDir, name)
    fs.writeFileSync(out, js)
    return import(pathToFileURL(out).href)
}

async function loadRel(rel, name, rewrites = []) {
    let js = stripTypeScriptTypes(readSrc(rel), { mode: 'strip' })
    for (const [pattern, replacement] of rewrites) js = js.replace(pattern, replacement)
    return writeAndImport(name, js)
}

async function loadWithStubs(rel, name, stubs, rewrites = []) {
    let js = dropImports(stripTypeScriptTypes(readSrc(rel), { mode: 'strip' }))
    for (const [pattern, replacement] of rewrites) js = js.replace(pattern, replacement)
    return writeAndImport(name, stubs + '\n' + js)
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

const ID_ALIAS_STUBS = `
import { getEpisodeIdentity } from './activity-utils.mjs'
import { validTombstoneTs } from './event-tombstones.mjs'
const getCachedCinemetaTmdbId = () => undefined
const loadImdbTmdbCache = () => ({})
`

const JELLYFIN_ACTIVITY_STUBS = `
import { validTombstoneTs } from './event-tombstones.mjs'
const _noop = () => undefined
const BURST_MIN_ITEMS = 5
const IMPORT_BURST_GAP_MS = 0
const correctedDate = _noop
const dateCorrections = () => new Map()
const LEGACY_SOURCE = 'legacy'
const metahubPosterUrl = _noop
const jellyfinCanonicalId = _noop
const jellyfinImdbId = _noop
const jellyfinTmdbId = _noop
const createWorkspaceResetSubscription = _noop
const reuseActivityItems = _noop
const normalizeGuid = (v) => v
const activityNowStatus = _noop
const accountRecentActivity = _noop
const preferLiveRow = _noop
const RECENT_ACTIVITY_WINDOW_MS = 0
const liveObservationDeadline = _noop
const liveObservationFresh = () => true
const sessionCheckInMs = _noop
const useAuthStore = { subscribe: () => () => {}, getState: () => ({}) }
`

const EXPORTER_STUBS = `
import { validTombstoneTs } from './event-tombstones.mjs'
const _noop = () => undefined
const mergeBackfillEvent = _noop
const mergeDeletedEventMaps = _noop
const mergeAddons = _noop
const mergeAddonDeletionState = _noop
const filterResurrected = _noop
const normalizeDestinations = _noop
const exportAvatarValue = (v) => ({ value: v, dropped: false })
const trace = _noop
const deleteAccountIds = _noop
const mergeAccountMembership = _noop
const readAccountImport = _noop
const restoreAccountIds = _noop
const readSyncedSettings = () => ({})
const decrypt = _noop
const encrypt = _noop
const getHostnameIdentifier = () => ''
const exportJellyfinCredentials = _noop
const importJellyfinCredentials = _noop
const openJellyfinSecret = _noop
const sealJellyfinSecret = _noop
const recoverJellyfinConnection = _noop
const mergeConnections = _noop
const resolvePrimaryConnectionId = _noop
const importConnectionRemovalState = _noop
const restoredConnectionIds = _noop
const pruneConnectionRemovalState = () => ({})
const readConnectionRemovals = _noop
const readConnectionRestores = _noop
const legacyConnectionGeneration = _noop
const markerRemovedStremioLoginIds = _noop
const resolvePrimaryStremio = _noop
const stremioAuthKeyAfterMarkerRemovals = _noop
const stremioConnectionsOf = _noop
const SAVED_LOGIN_LOCKED = 'locked'
const isSavedCredentialFailure = () => false
const isAIOStreamsAddon = _noop
const parseAIOStreamsUrl = _noop
const isAIOMetadataAddon = _noop
const parseAIOMetadataUrl = _noop
const mergeConnectionPictures = _noop
const migrateConnectionPictures = () => undefined
const staleConnectionPictureRowIds = _noop
const CONNECTION_PICTURES_SCHEMA_VERSION = 1
const useProfileStore = { getState: () => ({ profiles: [] }) }
const localforage = { setItem: async () => {}, getItem: async () => null, removeItem: async () => {} }
const loadAccounts = _noop
const setAccountStorageCorruptRead = _noop
const triggerSync = _noop
const toast = _noop
const applySyncedSettings = _noop
const getEncryptionKey = _noop
const sanitizeAddonManifest = (m) => m
const safeUUID = _noop
const persistAccountMembership = _noop
const acquireSyncMutex = _noop
const ACCOUNT_MEMBERSHIP_MUTEX = 'mutex'
const CHANGELOG_KEY = 'changelog'
const BACKUP_KEY = 'backup'
const getStremioAuthKey = _noop
const persistAccounts = _noop
const setAccountLoading = _noop
const clearAllAccountLoading = _noop
const captureSyncOwnership = _noop
const syncRuntime = {}
const restoreKnownManifests = (a) => a
const reuseUnchanged = _noop
`

const ACTIVITY_STUBS = `
const _noop = () => undefined
const getAccountEmail = _noop
const sanitizePosterUrl = (u) => u
const isActuallyWatchedRow = _noop
const fetchCinemetaSlim = _noop
const nuvioSourceTime = _noop
const isSavedOnlySeriesRow = _noop
const isFlaggedOnlyMovieRow = _noop
const isDatelessSavedWatchState = _noop
const resolveWatchBadgePct = _noop
const summarizeSavedEpisodes = _noop
const formatSavedEpisodeRanges = _noop
const getWatchTimestamp = _noop
const isPlausibleWatchMs = _noop
const isResumeDismissal = _noop
const MIN_PLAUSIBLE_WATCH_MS = 0
`

before(async () => {
    tsDir = fs.mkdtempSync(path.join(testsDir, '.invariants-ts-'))
    M.addonUrl = await loadRel('src/lib/addon-url.ts', 'addon-url.mjs')
    M.addonTombstones = await loadRel('src/lib/addon-tombstones.ts', 'addon-tombstones.mjs')
    M.eventTombstones = await loadRel('src/lib/event-tombstones.ts', 'event-tombstones.mjs')
    M.addonDestinations = await loadRel('src/lib/addon-destinations.ts', 'addon-destinations.mjs', [
        [/import type \{ AddonDescriptor \} from '[^']*'\n/, ''],
        [/export type \{ AddonDestinations \} from '[^']*'\n/, ''],
        [/from '\.\/addon-url\.ts'/, `from './addon-url.mjs'`],
    ])
    M.canonical = await loadRel('src/lib/canonical-merge.ts', 'canonical-merge.mjs', [
        [/from '\.\/addon-destinations\.ts'/, `from './addon-destinations.mjs'`],
        [/from '\.\/addon-tombstones\.ts'/, `from './addon-tombstones.mjs'`],
        [/from '\.\/addon-url\.ts'/, `from './addon-url.mjs'`],
    ])
    M.cn = await loadRel('src/lib/cn.ts', 'cn.mjs')
    M.whatsNew = await loadRel('src/lib/whats-new-parser.ts', 'whats-new-parser.mjs')
    M.workspace = await loadRel('src/lib/addon-sync-workspace.ts', 'addon-sync-workspace.mjs')
    M.stable = await loadRel('src/lib/stable-stringify.ts', 'stable-stringify.mjs')
    M.discover = await loadRel('src/api/discover.ts', 'discover.mjs', [
        [/import type \{ AddonManifest \} from '[^']*'\n/, ''],
    ])
    M.youtubeKey = await loadRel('src/lib/youtube-key.ts', 'youtube-key.mjs')
    M.cinemeta = await loadRel('src/lib/cinemeta-cache.ts', 'cinemeta-cache.mjs', [
        [/from '\.\/youtube-key\.ts'/, `from './youtube-key.mjs'`],
        [/import \{ cinemetaMediaTypes \} from '[^']*'\n/, "const cinemetaMediaTypes = (t) => t === 'movie' ? ['movie'] : t === 'series' ? ['series'] : ['series', 'movie'];\n"],
        [/import \{ setBounded \} from '[^']*'\n/, "const setBounded = (map, k, v) => { map.set(k, v); };\n"],
        [/import type \{ SlimCinemeta, SlimLookup \} from '[^']*'\n/, ''],
        [/await import\('\.\/sync-auth\.ts'\)/, "await Promise.resolve({ getSyncAuthHeaders: async () => ({}) })"],
    ])
    M.derive = await loadWithStubs('src/lib/watch-history-derive.ts', 'watch-history-derive.mjs', DERIVE_STUBS)
    M.activity = await loadWithStubs('src/lib/activity-utils.ts', 'activity-utils.mjs', ACTIVITY_STUBS, [
        [/^export \{[^}]*\} from '[^']*'\n/gm, ''],
    ])
    M.sourceIdentity = await loadRel('src/lib/watch-state/source-identity.ts', 'source-identity.mjs')
    M.idAlias = await loadWithStubs('src/lib/activity-id-alias.ts', 'activity-id-alias.mjs', ID_ALIAS_STUBS)
    M.jellyfinActivity = await loadWithStubs('src/lib/jellyfin/activity.ts', 'jellyfin-activity.mjs', JELLYFIN_ACTIVITY_STUBS, [
        [/^export \{[^}]*\} from '[^']*'\n/gm, ''],
    ])
    M.exporter = await loadWithStubs('src/store/account/accountImportExport.ts', 'account-import-export.mjs', EXPORTER_STUBS, [
        [/async function buildExportData\(/, 'export async function buildExportData('],
        [/await import\('\.\.\/accountStore'\)/g, "await Promise.resolve({ useAccountStore: globalThis.__fakeAccountStore })"],
        [/await import\('@\/store\/watchEventStore'\)/g, "await Promise.resolve({ useWatchEventStore: globalThis.__fakeWatchStore })"],
    ])
    M.collapse = await loadWithStubs('src/lib/watch-history-collapse.ts', 'watch-history-collapse.mjs', `
import { getEpisodeIdentity, getLocalDayKey } from './activity-utils.mjs'
import { isExternalRow } from './source-identity.mjs'
const canonicalEpisodeIdentity = (itemId, videoId, season, episode, type) => getEpisodeIdentity(itemId, videoId, season, episode, type)
`)
    M.removals = await loadRel('src/lib/connection-removals.ts', 'connection-removals.mjs', [
        [/import type \{ AccountListImport \} from '[^']*'\n/, ''],
    ])
    M.connIdentity = await loadRel('src/lib/connection-identity.ts', 'connection-identity.mjs', [
        [/import type \{ Account \} from '[^']*'\n/, ''],
        [/import type \{ Connection \} from '[^']*'\n/, ''],
        [/from '\.\/connection-removals\.ts'/, `from './connection-removals.mjs'`],
    ])
    M.manifestPlaceholder = await loadRel('src/lib/manifest-placeholder.ts', 'manifest-placeholder.mjs', [
        [/import type \{ AddonManifest \} from '[^']*'\n/, ''],
    ])
    M.connectionMerge = await loadRel('src/lib/connection-merge.ts', 'connection-merge.mjs', [
        [/import type \{ Connection, MediaServerIdentity \} from '[^']*'\n/, ''],
        [/import \{ isAddonConnection \} from '[^']*'\n/, "const isAddonConnection = (c) => c.platform === 'stremio' || c.platform === 'nuvio' || c.connectionType === 'hydra-outbound' || c.capabilities?.includes('addons') === true;\n"],
        [/import \{ MEDIA_SIGN_IN_REQUIRED \} from '[^']*'\n/, "const MEDIA_SIGN_IN_REQUIRED = 'Sign in again to restore this media connection';\n"],
        [/from '\.\/connection-identity\.ts'/, `from './connection-identity.mjs'`],
        [/from '\.\/connection-removals\.ts'/, `from './connection-removals.mjs'`],
    ])
    M.utils = await loadRel('src/lib/utils.ts', 'utils-merge.mjs', [
        [/import \{ addonEndpointUrl \} from '[^']*'\n/, 'const addonEndpointUrl = () => "";\n'],
        [/import type \{ AddonDescriptor \} from '[^']*'\n/, ''],
        [/import \{ getHostnameIdentifier \} from '[^']*'\n/, "const getHostnameIdentifier = (u) => { try { return new URL(String(u)).hostname } catch { return '' } };\n"],
        [/import \{ normalizeAddonUrl as _normalizeAddonUrl \} from '[^']*'\n/, "import { normalizeAddonUrl as _normalizeAddonUrl } from './addon-url.mjs';\n"],
        [/import \{ mergeDestinationsPolicy \} from '[^']*'\n/, "import { mergeDestinationsPolicy } from './addon-destinations.mjs';\n"],
        [/import \{ trace \} from '[^']*'\n/, 'const trace = () => {};\n'],
        [/import \{ isPlaceholderManifest \} from '[^']*'\n/, "import { isPlaceholderManifest } from './manifest-placeholder.mjs';\n"],
        [/import \{ claimInstanceRemotes \} from '[^']*'\n/, 'const claimInstanceRemotes = () => new Map();\n'],
        [/import \{ stremioAppLink, stremioWebLink \} from '[^']*'\n/, 'const stremioAppLink = () => "";\nconst stremioWebLink = () => "";\n'],
        [/export \{ cn \} from '[^']*'\n/, "export { cn } from './cn.mjs';\n"],
        [/export \{ sanitizePosterUrl, clearSanitizedPosterCache \} from '[^']*'\n/, 'export const sanitizePosterUrl = (u) => u;\nexport const clearSanitizedPosterCache = () => {};\n'],
    ])
})

after(() => {
    if (tsDir) fs.rmSync(tsDir, { recursive: true, force: true })
})

const sortedEntries = (obj) => Object.entries(obj).sort(([a], [b]) => (a < b ? -1 : 1))

// 1. Tombstone merge algebra + poison resilience --------------------------------

test('property: tombstone maps merge commutatively, associatively, idempotently, poison-free', () => {
    const { mergeDeletedEventMaps, validTombstoneTs, isIdentityDeleted } = M.eventTombstones
    const keys = ['a:tt1', 'a:tt2', 'b:tmdb:5', 'c:kitsu:9', 'd:tt3:s1:e1']
    const stamps = [1000, 2000, 5000, 1, NaN, Infinity, -Infinity, null, 'abc', '100', -5, 0, 1e20, 2.5, undefined]
    const randMap = () => {
        const map = {}
        for (const k of keys) if (chance(0.6)) map[k] = pick(stamps)
        return map
    }
    const sanitized = (map) => {
        const out = {}
        for (const [k, v] of Object.entries(map)) { const t = validTombstoneTs(v); if (t !== undefined) out[k] = t }
        return out
    }
    for (let i = 0; i < CASES; i++) {
        const a = randMap(), b = randMap(), c = randMap()
        const ab = mergeDeletedEventMaps(a, b)
        assert.deepEqual(sortedEntries(ab), sortedEntries(mergeDeletedEventMaps(b, a)), `case ${i} commutative`)
        assert.deepEqual(sortedEntries(ab), sortedEntries(mergeDeletedEventMaps(sanitized(a), sanitized(b))), `case ${i} equals sanitized merge`)
        assert.deepEqual(sortedEntries(mergeDeletedEventMaps(ab, c)), sortedEntries(mergeDeletedEventMaps(a, mergeDeletedEventMaps(b, c))), `case ${i} associative`)
        assert.deepEqual(sortedEntries(mergeDeletedEventMaps(a, a)), sortedEntries(sanitized(a)), `case ${i} idempotent`)
        for (const [, v] of Object.entries(ab)) assert.equal(validTombstoneTs(v), v, `case ${i} poison survives`)
        // A later finite delete always heals a poisoned entry.
        const healed = mergeDeletedEventMaps({ k: pick(stamps) }, { k: 9000 })
        assert.equal(healed.k, 9000, `case ${i} finite delete wins`)
        assert.equal(isIdentityDeleted('k', { k: 'abc' }, 1), false, `case ${i} string tombstone inert`)
        assert.equal(isIdentityDeleted('k', { k: NaN }), false, `case ${i} NaN tombstone inert`)
    }
    // Addon tombstone twins share the same sanitizer.
    const { tombstoneActive, filterResurrected, addTombstones } = M.addonTombstones
    assert.equal(tombstoneActive({ 'https://h/a': 'abc' }, 'https://h/a'), false)
    assert.equal(tombstoneActive({ 'https://h/a': null }, 'https://h/a'), false)
    assert.equal(tombstoneActive({ 'https://h/a': 1000 }, 'https://h/a'), true)
    assert.equal(filterResurrected([{ transportUrl: 'https://h/a' }], [], { 'https://h/a': 'abc' }).length, 1)
    assert.equal(filterResurrected([{ transportUrl: 'https://h/a' }], [], { 'https://h/a': 1000 }).length, 0)
    assert.deepEqual(addTombstones({ 'https://h/a': 'abc' }, [], 5000), {})
})

// 2. removedShowDeleted prefix set == brute-force scan ---------------------------

test('property: deleted prefix set matches the linear scan exactly, colon ids included', () => {
    const { buildDeletedPrefixSet, deletedPrefixHas } = M.derive
    assert.equal(typeof buildDeletedPrefixSet, 'function')
    const ctxs = ['acc1', 'acc2', 'acc1::conn9']
    const ids = ['tt1234567', 'tt1234567:s1:e2', 'tmdb:550', 'tmdb:550:extra', 'kitsu:123:ep1', 'tt9999999:s2:e10', 'show1', 'tt123']
    const brute = (keys, ctx, itemId, canonicalId) => {
        const wanted = new Set([itemId, canonicalId])
        return keys.some((key) => [...wanted].some((id) => key === `${ctx}:${id}` || key.startsWith(`${ctx}:${id}:`)))
    }
    for (let i = 0; i < CASES; i++) {
        const keys = []
        const n = ri(12)
        for (let j = 0; j < n; j++) keys.push(`${pick(ctxs)}:${pick(ids)}`)
        const prefixes = buildDeletedPrefixSet(keys)
        for (let q = 0; q < 6; q++) {
            const ctx = pick(ctxs), id = pick(ids), canon = chance(0.5) ? id : pick(ids)
            assert.equal(deletedPrefixHas(prefixes, ctx, id, canon), brute(keys, ctx, id, canon), `case ${i} query ${q}: ${ctx} ${id} ${canon} keys=${keys.join('|')}`)
        }
    }
})

// 3. Watch-history derivation: live rows survive backfill-only events -------------

test('property: backfill events never suppress live rows; real events always do', () => {
    const { liveSuppressionKeys, eventRowTimestamp } = M.derive
    const ctxOf = (accountId) => accountId
    const canonicalOf = (itemId, videoId) => videoId || itemId
    const shuffled = (arr) => {
        const copy = [...arr]
        for (let i = copy.length - 1; i > 0; i--) { const j = ri(i + 1); [copy[i], copy[j]] = [copy[j], copy[i]] }
        return copy
    }
    for (let i = 0; i < CASES; i++) {
        const events = []
        const n = 1 + ri(4)
        for (let j = 0; j < n; j++) {
            events.push({
                id: `e${j}`, accountId: 'acc1', itemId: `show${j}`, video_id: `ep${j}`,
                name: `Show ${j}`, episode: j + 1, type: 'series',
                event_ts: 1000 + j, backfill: chance(0.5),
            })
        }
        const keys = liveSuppressionKeys(events, ctxOf, canonicalOf)
        const permuted = liveSuppressionKeys(shuffled(events), ctxOf, canonicalOf)
        assert.deepEqual([...keys.eventItemIds].sort(), [...permuted.eventItemIds].sort(), `case ${i} order-independent`)
        for (const ev of events) {
            if (ev.backfill) {
                assert.equal(keys.eventItemIds.has(`acc1:${ev.video_id}`), false, `case ${i} bf:${ev.id} must not suppress`)
            } else {
                assert.equal(keys.eventItemIds.has(`acc1:${ev.video_id}`), true, `case ${i} real:${ev.id} must suppress`)
            }
        }
        const today = Date.now(), yesterday = today - 86400000
        assert.equal(eventRowTimestamp(yesterday, chance(0.5), { isInProgress: true, timestamp: new Date(today) }) >= yesterday, true)
    }
})

// NaN-season identity + identity-less series rows in the collapse ----------------

test('property: NaN season shares identity with season 1; bare series rows never collapse', () => {
    const { getEpisodeIdentity } = M.activity
    for (let i = 0; i < CASES; i++) {
        const season = pick([NaN, undefined, null, Infinity, 1])
        assert.equal(
            getEpisodeIdentity('tt1', undefined, season, 2, 'series'),
            getEpisodeIdentity('tt1', undefined, 1, 2, 'series'),
            `case ${i} season=${String(season)}`,
        )
        assert.equal(getEpisodeIdentity('tt1', undefined, NaN, NaN, 'series'), 'tt1')
    }
    const ctxOf = (accountId) => accountId
    const base = { accountId: 'a', itemId: 'tt1', type: 'series', event_ts: 1700000000000, detected_ts: 1700000000000, time_watched: 1, duration: 10 }
    const nanSeason = M.collapse.collapseHistoryEvents([
        { ...base, id: 'e1', season: NaN, episode: 1 },
        { ...base, id: 'e2', season: 1, episode: 1, detected_ts: 1700000001000 },
    ], ctxOf)
    assert.equal(nanSeason.length, 1, 'NaN season and season 1 are one episode')
    const bare = M.collapse.collapseHistoryEvents([
        { ...base, id: 'b1' },
        { ...base, id: 'b2', detected_ts: 1700000001000 },
    ], ctxOf)
    assert.equal(bare.length, 2, 'identity-less series rows stay separate')
})

// 4. Canonical merge: URL spelling (H1) + flag preservation (H2) -----------------

test('property: canonical merge is spelling-insensitive and preserves absent remote flags', () => {
    const { threeWayMergeCanonical } = M.canonical
    const spellings = (u) => {
        const url = new URL(u)
        return [
            u,
            `${u}/manifest.json`,
            `${u}/manifest.json/manifest.json/`,
            `http://${url.host}${url.pathname}`,
            `https://${url.host.toUpperCase()}${url.pathname}`,
            `${u}/`,
        ]
    }
    for (let i = 0; i < CASES; i++) {
        const u = pick(['https://h.example/addon', 'https://EXAMPLE.org/a/b', 'https://kitsu.example/x'])
        const variants = spellings(u)
        const localSpelling = pick(variants), remoteSpelling = pick(variants)
        const merged = threeWayMergeCanonical(
            [{ transportUrl: u, v: 'base' }],
            [{ transportUrl: localSpelling, v: 'local-stale' }],
            [{ transportUrl: remoteSpelling, v: 'remote-new' }],
        )
        assert.equal(merged.addons.length, 1, `case ${i} one row for ${localSpelling} vs ${remoteSpelling}`)
        assert.equal(merged.addons[0].v, 'remote-new', `case ${i} remote update survives spelling ${remoteSpelling}`)
        // Local delete + respelled remote row must not resurrect.
        const deleted = threeWayMergeCanonical([{ transportUrl: u }], [], [{ transportUrl: remoteSpelling }])
        assert.equal(deleted.addons.length, 0, `case ${i} no resurrection via ${remoteSpelling}`)
    }
    const flagCombos = [
        { protected: true, enabled: false },
        { protected: true },
        { enabled: false },
        {},
    ]
    for (let i = 0; i < CASES; i++) {
        const localFlags = pick(flagCombos)
        const remoteFlags = pick([{}, { protected: undefined }, { enabled: true }, { protected: false }, { note: 'x' }])
        const base = [{ transportUrl: 'https://h/a', flags: { ...localFlags }, v: 'base' }]
        const local = [{ transportUrl: 'https://h/a', flags: { ...localFlags }, v: 'base' }]
        const remoteRow = { transportUrl: 'https://h/a', flags: { ...remoteFlags }, v: 'remote-new' }
        const merged = threeWayMergeCanonical(base, local, [remoteRow])
        const flags = merged.addons[0].flags || {}
        if (remoteFlags.protected === undefined) assert.equal(flags.protected, localFlags.protected, `case ${i} protected preserved`)
        if (remoteFlags.enabled === undefined) assert.equal(flags.enabled, localFlags.enabled, `case ${i} enabled preserved`)
        if (remoteFlags.enabled === true) assert.equal(flags.enabled, true, `case ${i} explicit remote enabled wins`)
    }
})

// F1/F4 canonical: full query is identity; junk flags never pollute ----------

test('property: canonical merge keeps distinct query addons, tombstones, and explicit remote flags', () => {
    const { threeWayMergeCanonical } = M.canonical
    // Manifest spelling still matches, with and without a query.
    const plain = threeWayMergeCanonical(
        [{ transportUrl: 'https://h/addon', v: 'base' }],
        [{ transportUrl: 'https://h/addon', v: 'local' }],
        [{ transportUrl: 'https://h/addon/manifest.json', v: 'remote' }],
    )
    assert.equal(plain.addons.length, 1)
    assert.equal(plain.addons[0].v, 'remote')
    const withQuery = threeWayMergeCanonical(
        [{ transportUrl: 'https://h/addon?apikey=AAA', v: 'base' }],
        [{ transportUrl: 'https://H/addon/?apikey=AAA', v: 'local' }],
        [{ transportUrl: 'https://h/addon/manifest.json?apikey=AAA', v: 'remote' }],
    )
    assert.equal(withQuery.addons.length, 1, 'manifest+query spelling is one addon')
    assert.equal(withQuery.addons[0].v, 'remote')
    // Distinct apikeys stay 100% distinct on every path: no collision, no loss.
    const both = [
        { transportUrl: 'https://h/a?apikey=AAA', v: 'aaa' },
        { transportUrl: 'https://h/a?apikey=BBB', v: 'bbb' },
    ]
    assert.equal(threeWayMergeCanonical(null, both, []).addons.length, 2, 'first-run local pair kept')
    assert.equal(threeWayMergeCanonical(null, [], both).addons.length, 2, 'first-run remote pair kept')
    assert.equal(threeWayMergeCanonical(both, both, both).addons.length, 2, 'base pair kept')
    const localDeleteA = threeWayMergeCanonical(both, [both[1]], both)
    assert.equal(localDeleteA.addons.length, 1, 'deleting AAA keeps BBB')
    assert.equal(localDeleteA.addons[0].v, 'bbb')
    // A tombstone for AAA suppresses only AAA, never BBB (both merge modes).
    for (const base of [null, []]) {
        const tomb = threeWayMergeCanonical(base, [], both, { tombstones: { 'https://h/a?apikey=AAA': 1000 } })
        assert.equal(tomb.addons.length, 1, `cross-tombstone base=${String(base)}`)
        assert.ok(String(tomb.addons[0].transportUrl).includes('apikey=BBB'))
    }
    const tombManifest = threeWayMergeCanonical([], [], both, { tombstones: { 'https://h/a/manifest.json?apikey=AAA': 1000 } })
    assert.equal(tombManifest.addons.length, 1, 'manifest-spelled tombstone still hits its own key only')
    // Junk remote flags cannot pollute with numeric keys; local intent survives.
    for (const junk of ['junk', 42, ['x']]) {
        const merged = threeWayMergeCanonical(
            [{ transportUrl: 'https://h/a', flags: { enabled: false, protected: true }, v: 'base' }],
            [{ transportUrl: 'https://h/a', flags: { enabled: false, protected: true }, v: 'base' }],
            [{ transportUrl: 'https://h/a', flags: junk, v: 'remote-new' }],
        )
        const flags = merged.addons[0].flags || {}
        assert.ok(!('0' in flags), `junk ${String(junk)} polluted flags`)
        assert.equal(flags.enabled, false, `junk ${String(junk)} enabled kept from local`)
        assert.equal(flags.protected, true, `junk ${String(junk)} protected kept from local`)
    }
    // Explicit remote false values overwrite local true values.
    const explicit = threeWayMergeCanonical(
        [{ transportUrl: 'https://h/a', flags: { enabled: true, protected: true }, v: 'base' }],
        [{ transportUrl: 'https://h/a', flags: { enabled: true, protected: true }, v: 'base' }],
        [{ transportUrl: 'https://h/a', flags: { enabled: false, protected: false }, v: 'remote-new' }],
    )
    assert.equal(explicit.addons[0].flags.enabled, false, 'explicit remote enabled:false wins')
    assert.equal(explicit.addons[0].flags.protected, false, 'explicit remote protected:false wins')
})

// F3 tombstone poison: sanitizers and raw readers never hide live rows ---------

test('property: poisoned tombstone values never hide rows at load or in raw readers', () => {
    const { sanitizeTombstoneMap, validTombstoneTs, isIdentityDeleted } = M.eventTombstones
    assert.equal(typeof sanitizeTombstoneMap, 'function')
    const poison = [NaN, Infinity, -Infinity, 'abc', '1000', null, undefined, -5, 0, 2.5, {}]
    for (let i = 0; i < CASES; i++) {
        const bad = pick(poison)
        assert.equal(validTombstoneTs(bad), undefined, `case ${i} validTombstoneTs(${String(bad)})`)
        assert.deepEqual(sanitizeTombstoneMap({ k: bad }), {}, `case ${i} sanitize poison`)
        assert.equal(isIdentityDeleted('k', { k: bad }, 1), false, `case ${i} reader poison`)
        const { aliasDeletedAt } = M.idAlias
        const key = 'acc1:tt1'
        assert.equal(aliasDeletedAt({ [key]: bad }, 'acc1', 'tt1', undefined, undefined, undefined, 'movie'), undefined, `case ${i} alias reader poison`)
    }
    assert.deepEqual(sanitizeTombstoneMap({ ok: 5000, bad: 'abc', nan: NaN, inf: Infinity }), { ok: 5000 })
    assert.equal(M.idAlias.aliasDeletedAt({ 'acc1:tt1': 5000 }, 'acc1', 'tt1', undefined, undefined, undefined, 'movie'), 5000)
    // mediaDeletedAt (Jellyfin history reader) must never let a poisoned tombstone hide a row.
    const { mediaDeletedAt } = M.jellyfinActivity
    assert.equal(typeof mediaDeletedAt, 'function')
    const legacyItem = { legacyItemId: 'old1', season: 2, episode: 3 }
    for (const bad of [NaN, Infinity, 'abc', -Infinity, -5, 0, 2.5, null, undefined]) {
        assert.equal(mediaDeletedAt({ 'acc1:tt1': bad }, 'acc1', 'tt1', {}), undefined, `mediaDeletedAt current poison ${String(bad)}`)
        assert.equal(mediaDeletedAt({ 'acc1:old1:s2:e3': bad }, 'acc1', 'tt1', legacyItem), undefined, `mediaDeletedAt legacy poison ${String(bad)}`)
        assert.equal(mediaDeletedAt({ 'acc1:tt1': bad, 'acc1:old1:s2:e3': 4000 }, 'acc1', 'tt1', legacyItem), 4000, `mediaDeletedAt poison current ${String(bad)} must not mask valid legacy`)
        assert.equal(mediaDeletedAt({ 'acc1:tt1': 5000, 'acc1:old1:s2:e3': bad }, 'acc1', 'tt1', legacyItem), 5000, `mediaDeletedAt poison legacy ${String(bad)} must not mask valid current`)
    }
    assert.equal(mediaDeletedAt({ 'acc1:tt1': 5000 }, 'acc1', 'tt1', {}), 5000)
    assert.equal(mediaDeletedAt({ 'acc1:old1:s2:e3': 4000 }, 'acc1', 'tt1', legacyItem), 4000)
    assert.equal(mediaDeletedAt({ 'acc1:tt1': 5000, 'acc1:old1:s2:e3': 9000 }, 'acc1', 'tt1', legacyItem), 9000)
    // Load-boundary and raw-reader wiring in the real store/hook sources.
    const storeSrc = readSrc('src/store/watchEventStore.ts')
    assert.ok(storeSrc.includes('sanitizeTombstoneMap(deletedEventKeys ?? get().deletedEventKeys)'), 'initialize sanitizes')
    assert.ok(storeSrc.includes('sanitizeTombstoneMap((inner'), 'IDB load sanitizes')
    assert.equal((storeSrc.match(/validTombstoneTs\(get\(\)\.deletedEventKeys\[/g) || []).length, 2, 'both raw store readers guarded')
    const hookSrc = readSrc('src/hooks/useWatchHistory.ts')
    assert.equal((hookSrc.match(/validTombstoneTs\(deletedEventKeys\[/g) || []).length, 2, 'both hook readers guarded')
    const aliasSrc = readSrc('src/lib/activity-id-alias.ts')
    assert.ok(aliasSrc.includes('validTombstoneTs(deleted[key])'), 'alias reader guarded')
    const jellySrc = readSrc('src/lib/jellyfin/activity.ts')
    assert.equal((jellySrc.match(/validTombstoneTs\(deleted\[/g) || []).length, 2, 'both mediaDeletedAt readers guarded')
})

// 5. Sync fold: remote-only disabled addons stay disabled (H3) --------------------

test('property: mergeAddons never force-enables a remote-only disabled addon', () => {
    const { mergeAddons } = M.utils
    for (let i = 0; i < CASES; i++) {
        const enabled = pick([false, true, undefined])
        const flags = { protected: chance(0.5) }
        if (enabled !== undefined) flags.enabled = enabled
        const merged = mergeAddons([], [{ transportUrl: 'https://h.example/a', flags }])
        assert.equal(merged.length, 1, `case ${i}`)
        assert.equal(merged[0].flags.enabled, enabled ?? true, `case ${i} enabled=${String(enabled)}`)
        assert.equal(merged[0].flags.protected, flags.protected, `case ${i} protected kept`)
    }
    // Junk enabled values are not booleans: they default cleanly to true.
    for (const junk of ['false', 0, '', null, 42, 'junk']) {
        const merged = mergeAddons([], [{ transportUrl: 'https://h.example/a', flags: { enabled: junk, protected: true } }])
        assert.equal(merged[0].flags.enabled, true, `junk enabled ${String(junk)} defaults true`)
        assert.equal(merged[0].flags.protected, true)
    }
    // A whole junk flags value never spreads numeric keys into the row.
    const junkFlags = mergeAddons([], [{ transportUrl: 'https://h.example/a', flags: 'junk' }])
    assert.equal(junkFlags[0].flags.enabled, true)
    assert.ok(!('0' in junkFlags[0].flags), 'junk flags string polluted row')
    assert.equal(mergeAddons([], [{ transportUrl: 'https://h.example/a', flags: { enabled: false } }])[0].flags.enabled, false, 'explicit false kept')
})

// 6. Connection merge: future-clock credentials cannot lock out local re-auth (H4)

test('property: skewed future credentialsUpdatedAt never outranks a stamped local login', () => {
    const { mergeConnections } = M.connectionMerge
    const now = Date.now()
    const local = {
        id: 'c1', platform: 'stremio', status: 'active', lastSync: now - 1000,
        credentials: { authKey: 'LOCAL' }, credentialsUpdatedAt: now - 60000,
    }
    const hostile = [now + 86400000, now + 10 * 365 * 86400000, Infinity, NaN, 'x', -5, 9999999999999]
    for (let i = 0; i < CASES; i++) {
        const incomingAt = pick(hostile)
        const inc = {
            id: 'c1', platform: 'stremio', status: 'active', lastSync: now - 999999,
            credentials: { authKey: 'STALE' }, credentialsUpdatedAt: incomingAt,
        }
        const merged = mergeConnections([local], [inc], 'merge')
        const row = merged.find((c) => c.id === 'c1')
        assert.equal(row.credentials.authKey, 'LOCAL', `case ${i} incomingAt=${String(incomingAt)}`)
        assert.ok(row.credentialsUpdatedAt <= Date.now(), `case ${i} stamp clamped`)
    }
    // An honestly fresher incoming rotation still wins.
    const fresher = mergeConnections([local], [{
        id: 'c1', platform: 'stremio', status: 'active', lastSync: now,
        credentials: { authKey: 'FRESH' }, credentialsUpdatedAt: now - 1000,
    }], 'merge')
    assert.equal(fresher.find((c) => c.id === 'c1').credentials.authKey, 'FRESH')
    // Duplicate incoming ids collapse to one row, last copy wins.
    const dup = mergeConnections([], [
        { id: 'c9', platform: 'nuvio', credentials: { authKey: 'FIRST' } },
        { id: 'c9', platform: 'nuvio', credentials: { authKey: 'SECOND' } },
        { id: 'c8', platform: 'nuvio', credentials: { authKey: 'OTHER' } },
    ], 'merge')
    assert.deepEqual(dup.map((c) => c.id).sort(), ['c8', 'c9'])
    assert.equal(dup.find((c) => c.id === 'c9').credentials.authKey, 'SECOND')
    // Invalid rows filter before dedupe: a platform-less copy cannot drop a valid one.
    for (const order of [0, 1]) {
        const copies = [
            { id: 'c9', platform: 'nuvio', credentials: { authKey: 'FIRST' } },
            { id: 'c9', credentials: { authKey: 'SECOND' } },
        ]
        if (order) copies.reverse()
        const kept = mergeConnections([], copies, 'merge')
        assert.equal(kept.length, 1, `invalid dup order ${order}`)
        assert.equal(kept.find((c) => c.id === 'c9').credentials.authKey, 'FIRST', `invalid dup order ${order} keeps valid copy`)
    }
    // An empty/cleared incoming key never wipes a stamped local key, at any stamp.
    for (const incomingAt of [now + 86400000, now + 10 * 365 * 86400000, Infinity, NaN, now - 1000, now, undefined]) {
        const mergedEmpty = mergeConnections([local], [{
            id: 'c1', platform: 'stremio', status: 'active', lastSync: now,
            credentials: { authKey: '' }, credentialsUpdatedAt: incomingAt,
        }], 'merge')
        assert.equal(mergedEmpty.find((c) => c.id === 'c1').credentials.authKey, 'LOCAL', `empty key incomingAt=${String(incomingAt)}`)
    }
    // Within-skew future stamp (+2 min) is honest evidence: it wins, stamp clamped.
    const withinSkew = mergeConnections([local], [{
        id: 'c1', platform: 'stremio', status: 'active', lastSync: now,
        credentials: { authKey: 'STALE' }, credentialsUpdatedAt: now + 2 * 60000,
    }], 'merge')
    assert.equal(withinSkew.find((c) => c.id === 'c1').credentials.authKey, 'STALE', 'within-skew fresher key wins')
    assert.ok(withinSkew.find((c) => c.id === 'c1').credentialsUpdatedAt <= Date.now(), 'within-skew stamp clamped')
    // Both-future: a far-future incoming stamp still cannot outrank the local login.
    const futureLocal = { ...local, credentialsUpdatedAt: now + 86400000 }
    const bothFuture = mergeConnections([futureLocal], [{
        id: 'c1', platform: 'stremio', status: 'active', lastSync: now,
        credentials: { authKey: 'STALE' }, credentialsUpdatedAt: now + 10 * 365 * 86400000,
    }], 'merge')
    assert.equal(bothFuture.find((c) => c.id === 'c1').credentials.authKey, 'LOCAL', 'both-future incoming cannot lock out local')
})

// 7. Backup section filter strips credentials sidecar ----------------------------

test('property: accounts-off backup filter strips deletedWatchEvents and credential sidecars', async () => {
    const settings = readSrc('src/lib/export-section-filter.ts')
    const start = settings.indexOf('function applySectionFilter')
    assert.ok(start >= 0)
    const end = settings.indexOf('\n}\n', start) + 3
    const fnText = settings.slice(start, end).replace(/^function applySectionFilter\([^)]*\)[^{]*\{/m, 'function applySectionFilter(data, sections) {')
    const applySectionFilter = new Function(`${fnText}; return applySectionFilter`)()
    const allKeys = ['accounts', 'deletedAccounts', 'restoredAccounts', 'manifests', 'apiKeys', 'watchEvents', 'watchSnapshot', 'deletedWatchEvents', 'portableConnectionCredentials', 'portableSecrets', 'addons', 'accountStates', 'profiles', 'vault', 'vaultTombstones', 'failover', 'settings', 'customThemes', 'changelog', 'identity', 'notes', 'notesTrash']
    const sections = ['accounts', 'library', 'vault', 'failover', 'settings', 'notes']
    for (let i = 0; i < CASES; i++) {
        const selected = new Set(sections.filter(() => chance(0.5)))
        const data = Object.fromEntries(allKeys.map((k) => [k, { secret: k }]))
        applySectionFilter(data, selected)
        if (!selected.has('accounts')) {
            for (const k of ['deletedWatchEvents', 'portableConnectionCredentials', 'portableSecrets', 'accounts', 'watchEvents']) {
                assert.ok(!(k in data), `case ${i} ${k} leaked with accounts off`)
            }
        } else {
            assert.ok('portableConnectionCredentials' in data, `case ${i} sidecar kept with accounts on`)
        }
        if (!selected.has('library')) assert.ok(!('addons' in data), `case ${i} addons leaked`)
        if (!selected.has('notes')) assert.ok(!('notes' in data), `case ${i} notes leaked`)
    }
    // The real buildExportData path: each section builds only its own slice;
    // deselected watch history never builds, and history-only never pulls accounts.
    globalThis.__fakeAccountStore = {
        getState: () => ({
            accounts: [], deletedAccounts: {}, restoredAccounts: {}, changelog: [],
        }),
    }
    globalThis.__fakeWatchStore = {
        getState: () => ({
            events: [{ id: 'e1' }], snapshot: {}, deletedEventKeys: { k: 1000 },
        }),
    }
    try {
        const { buildExportData } = M.exporter
        assert.equal(typeof buildExportData, 'function')
        const off = await buildExportData(false, false, undefined, [], new Set())
        for (const k of ['deletedWatchEvents', 'portableConnectionCredentials', 'portableSecrets', 'accounts', 'watchEvents', 'watchSnapshot']) {
            assert.ok(!(k in off), `buildExportData accounts-off leaked ${k}`)
        }
        const on = await buildExportData(false, false, undefined, [], new Set(['accounts']))
        for (const k of ['deletedWatchEvents', 'watchEvents', 'watchSnapshot']) {
            assert.ok(!(k in on), `buildExportData accounts-only leaked ${k}`)
        }
        const both = await buildExportData(false, false, undefined, [], new Set(['accounts', 'watchHistory']))
        assert.ok('watchEvents' in both && 'deletedWatchEvents' in both && 'watchSnapshot' in both, 'buildExportData accounts+watchHistory carries watch slice')
        assert.deepEqual(both.deletedWatchEvents, { k: 1000 })
        const watchOnly = await buildExportData(false, false, undefined, [], new Set(['watchHistory']))
        assert.ok('watchEvents' in watchOnly && 'deletedWatchEvents' in watchOnly && 'watchSnapshot' in watchOnly, 'buildExportData watchHistory-only carries watch slice')
        for (const k of ['accounts', 'portableConnectionCredentials', 'portableSecrets', 'apiKeys']) {
            assert.ok(!(k in watchOnly), `buildExportData watchHistory-only leaked ${k}`)
        }
        applySectionFilter(on, new Set(['library']))
        for (const k of ['deletedWatchEvents', 'portableConnectionCredentials', 'accounts', 'watchEvents']) {
            assert.ok(!(k in on), `filter after buildExportData leaked ${k}`)
        }
    } finally {
        delete globalThis.__fakeAccountStore
        delete globalThis.__fakeWatchStore
    }
})

// 8. cn() surface-preserving class algebra ----------------------------------------

test('property: cn surface recipe survives border/shadow and yields to bg', () => {
    const { cn } = M.cn
    const surfaces = ['surface-card', 'surface-dialog', 'surface-well', 'surface-lit']
    const tweaks = ['border-border/40', 'border-destructive', 'shadow-2xl', 'border', 'shadow-sm']
    const bgs = ['bg-destructive/10', 'bg-card', 'bg-primary']
    const tokens = (s) => s.split(/\s+/).filter(Boolean)
    for (let i = 0; i < CASES; i++) {
        const surface = pick(surfaces), tweak = pick(tweaks), bg = pick(bgs)
        const kept = tokens(cn(surface, tweak))
        assert.ok(kept.includes(surface), `case ${i} ${surface} lost to ${tweak}: ${kept.join(' ')}`)
        assert.ok(kept.includes(tweak), `case ${i} tweak dropped`)
        const replaced = tokens(cn(surface, bg))
        assert.ok(!replaced.includes(surface), `case ${i} ${surface} survived ${bg}`)
        assert.ok(replaced.includes(bg), `case ${i} bg dropped`)
        const surfaceWins = tokens(cn(bg, surface))
        assert.ok(surfaceWins.includes(surface) && !surfaceWins.includes(bg), `case ${i} later surface must win`)
        const once = cn(surface, tweak, bg)
        assert.equal(cn(once), once, `case ${i} idempotent`)
    }
})

// 9. sanitizeDiscoverUrl safety + idempotence -------------------------------------

test('property: sanitizeDiscoverUrl only ever emits http(s), idempotently', () => {
    const { sanitizeDiscoverUrl } = M.discover
    const dangerous = [
        'javascript:alert(1)', 'JaVaScRiPt:alert(1)', ' java\tscript:alert(1)', 'data:text/html,<script>1</script>',
        'vbscript:msgbox(1)', 'file:///etc/passwd', 'blob:https://x/1', 'ftp://x/y', 'stremio:alert(1)',
        'java\nscript:alert(1)', '', '   ',
    ]
    for (const bad of dangerous) assert.equal(sanitizeDiscoverUrl(bad), null, JSON.stringify(bad))
    assert.equal(sanitizeDiscoverUrl(undefined), null)
    assert.equal(sanitizeDiscoverUrl(42), null)
    const alphabet = 'abcXYZ019:/.?\t\n-_%'
    for (let i = 0; i < CASES; i++) {
        let raw = ''
        const len = ri(28)
        for (let j = 0; j < len; j++) raw += alphabet[ri(alphabet.length)]
        const out = sanitizeDiscoverUrl(raw)
        if (out !== null) {
            assert.ok(out.startsWith('http://') || out.startsWith('https://'), `case ${i} emitted ${out}`)
            assert.equal(sanitizeDiscoverUrl(out), out, `case ${i} not idempotent for ${out}`)
        }
        const schemeful = `https://example.com/${raw.replace(/[\s?#]/g, 'x')}`
        assert.equal(sanitizeDiscoverUrl(schemeful), new URL(schemeful).href, `case ${i} https roundtrip`)
        const stremio = sanitizeDiscoverUrl(`stremio://example.com/${raw.replace(/[\s?#]/g, 'x')}`)
        assert.ok(stremio === null || stremio.startsWith('https://'), `case ${i} stremio rewrite`)
    }
})

// 10. Cinemeta id validity invariant ------------------------------------------------

test('property: only tt + 5..10 digits may reach the cinemeta transport', async () => {
    const { fetchCinemetaDetailResult, fetchCinemetaSlimResult } = M.cinemeta
    let calls = 0
    const realFetch = globalThis.fetch
    globalThis.fetch = async (_url, options) => {
        calls++
        let metas = []
        try { metas = JSON.parse(options?.body ?? '{}').metas || [] } catch { metas = [] }
        return {
            ok: true, status: 200, headers: { get: () => null },
            json: async () => ({ metas: metas.map((m) => ({ id: m.id, type: m.type, status: 200, meta: { id: m.id, name: 'Stub', type: m.type } })) }),
        }
    }
    try {
        // Unique ids per case: the module caches misses and backs off after failures.
        for (let i = 0; i < 48; i++) {
            calls = 0
            const digits = String(1000000 + i * 123457 + ri(999))
            const id = chance(0.5) ? `tt${digits}` : pick([`tt${digits}x`, `TT${digits}`, `tt${digits.slice(0, 3)}`, '', 'tt', `tm${digits}`])
            const valid = /^tt\d{5,10}$/.test(id)
            const detail = await fetchCinemetaDetailResult(id, 'movie', { interactive: true })
            if (valid) {
                assert.ok(calls >= 1, `case ${i} valid ${id} should reach transport`)
            } else {
                assert.equal(calls, 0, `case ${i} invalid ${id} reached transport`)
                assert.deepEqual(detail, { meta: null, transient: false, retryAfterMs: 0 }, `case ${i} ${id}`)
            }
            calls = 0
            const slim = await fetchCinemetaSlimResult(id, 'series')
            if (!valid) assert.deepEqual(slim, { slim: null, transient: false }, `case ${i} slim ${id}`)
        }
    } finally {
        globalThis.fetch = realFetch
    }
})

// 11. Whats-new parser XSS resilience -----------------------------------------------

test('property: whats-new formatting never emits raw markup or scriptable hrefs', () => {
    const { parseReleaseBody, applyInlineFormatting, safeHttpsUrl } = M.whatsNew
    const fragments = ['<script>alert(1)</script>', '<img src=x onerror=alert(1)>', '[x](javascript:alert(1))', '**bold**', '`code`', '[ok](https://example.com/a)', 'https://example.com/bare', '<a href="javascript:1">x</a>', '"><svg onload=1>', 'plain text']
    for (let i = 0; i < CASES; i++) {
        const raw = Array.from({ length: 1 + ri(4) }, () => pick(fragments)).join(' ')
        const out = applyInlineFormatting(raw)
        assert.ok(!/<script/i.test(out), `case ${i} script leaked: ${out}`)
        assert.ok(!/<img/i.test(out), `case ${i} img leaked: ${out}`)
        assert.ok(!/href="\s*javascript:/i.test(out), `case ${i} js href leaked: ${out}`)
        assert.ok(!/<svg/i.test(out), `case ${i} svg leaked: ${out}`)
        const url = safeHttpsUrl(raw)
        assert.ok(url === '' || /^https:\/\//i.test(url), `case ${i} safeHttpsUrl emitted ${url}`)
        const sections = parseReleaseBody(`## T${i}\n- ${raw}\n> ${raw}`)
        assert.ok(Array.isArray(sections), `case ${i} parser threw`)
    }
    assert.ok(applyInlineFormatting('**b** `c` [x](https://e.example)').includes('<strong'))
    assert.ok(applyInlineFormatting('**b** `c` [x](https://e.example)').includes('<code'))
})

// 12. configsDiffer equivalence vs canonical JSON -----------------------------------

test('property: configsDiffer equals canonical-JSON inequality over random values', () => {
    const { configsDiffer } = M.workspace
    const canonical = (value) => {
        if (value === undefined) return null
        if (typeof value === 'number' && Number.isNaN(value)) return null
        if (Array.isArray(value)) return value.map((v) => (v === undefined ? null : canonical(v)))
        if (value && typeof value === 'object') {
            const out = {}
            for (const k of Object.keys(value).sort()) {
                if (value[k] !== undefined) out[k] = canonical(value[k])
            }
            return out
        }
        return value
    }
    const randValue = (depth) => {
        const r = rng()
        if (depth <= 0 || r < 0.35) return pick([1, 'a', true, null, 0, -0, NaN, 2.5, ''])
        if (r < 0.65) return Array.from({ length: ri(4) }, () => randValue(depth - 1))
        const obj = {}
        for (let j = 0; j < ri(4); j++) obj[pick(['a', 'b', 'k1', 'k2'])] = randValue(depth - 1)
        if (chance(0.2)) obj.extra = undefined
        return obj
    }
    for (let i = 0; i < CASES; i++) {
        const a = randValue(3)
        const b = chance(0.4) ? JSON.parse(JSON.stringify(a, (k, v) => (typeof v === 'number' && Number.isNaN(v) ? null : v))) : randValue(3)
        const expected = JSON.stringify(canonical(a)) !== JSON.stringify(canonical(b))
        assert.equal(configsDiffer(a, b), expected, `case ${i}: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`)
        assert.equal(configsDiffer(a, a), false, `case ${i} self-equal`)
        if (a && typeof a === 'object' && !Array.isArray(a)) {
            const shuffled = {}
            for (const k of Object.keys(a).reverse()) shuffled[k] = a[k]
            assert.equal(configsDiffer(a, shuffled), false, `case ${i} key order`)
        }
    }
})

// Server destination policy twin: malformed stored policy must never throw ---------

test('property: server pickDestination matches the client mirror and never throws on junk', () => {
    const syncSrc = readSrc('server/routes/sync.js')
    const start = syncSrc.indexOf('function cleanDestinationList')
    const end = syncSrc.indexOf('function mergeDestinationPolicy', start)
    assert.ok(start >= 0 && end > start)
    const { pickDestination } = new Function(`${syncSrc.slice(start, end)}; return { pickDestination }`)()
    const revisions = [2.9, 2.1, '3', -1, NaN, 1e20, 0, undefined, 5]
    const lists = [undefined, null, 'nuvio', 42, ['a', ' b ', ''], ['x'], []]
    const randPolicy = () => {
        const p = {}
        if (chance(0.8)) p.excludedPlatforms = pick(lists)
        if (chance(0.6)) p.excludedConnections = pick(lists)
        if (chance(0.8)) p.revision = pick(revisions)
        return p
    }
    for (let i = 0; i < CASES; i++) {
        const a = randPolicy(), b = randPolicy()
        let serverWinner
        assert.doesNotThrow(() => { serverWinner = pickDestination(a, b) }, `case ${i} threw on ${JSON.stringify(a)} ${JSON.stringify(b)}`)
        const clientWinner = M.addonDestinations.mergeDestinationsPolicy(a, b)
        assert.deepEqual(serverWinner ?? undefined, clientWinner, `case ${i} winner mismatch`)
    }
    const { nextPolicyRevision, normalizeDestinations } = M.addonDestinations
    for (const r of [0, 1, 1000, Number.MAX_SAFE_INTEGER - 1]) {
        const next = nextPolicyRevision(r)
        assert.ok(next > r && next <= Number.MAX_SAFE_INTEGER, `nextPolicyRevision(${r})=${next}`)
    }
    assert.equal(normalizeDestinations({ excludedPlatforms: 'nuvio' }), undefined)
    assert.equal(normalizeDestinations({ revision: 2.9 }).revision, 2)
})
