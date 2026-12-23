import { createHash } from 'crypto'
import db from '../db.js'
import { decrypt } from '../crypto.js'
import { FALLBACK_KEYS } from '../keys.js'
import { STREMIO_API } from '../config.js'
import { enqueueProxyRequest } from '../proxy-queue.js'
import { acquireMetaUpstream, META_QUEUE_WAIT_MS } from '../lib/meta-upstream.js'
import { resilientFetch } from '../utils/api-resilience.js'
import { trace } from '../utils/trace.js'
import { createFailureBreaker } from './breaker.js'
import { runBudgetedScan } from './cycle-runner.js'
import { assertAccountActive, gateCode } from '../admin/account-state.js'
import { isAccountTombstoned, withAccountWriteLock } from '../lib/account-tombstones.js'
import { ACTIVITY_COUNT_EVENTS, ACTIVITY_COUNT_SNAPSHOTS, adjustActivityCount } from '../lib/activity-counts.js'

function envBool(name, fallback = false) {
    const value = process.env[name]
    if (value == null || value === '') return fallback
    return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase())
}

function envInt(name, fallback, min = 0) {
    const parsed = parseInt(process.env[name] || '', 10)
    if (!Number.isFinite(parsed)) return fallback
    return Math.max(min, parsed)
}

const ACTIVITY_ENGINE_ENABLED = envBool('ACTIVITY_ENGINE_ENABLED', false)
const ACTIVITY_SCAN_INTERVAL_MS = envInt('ACTIVITY_SCAN_INTERVAL_MS', 5 * 60 * 1000, 60 * 1000)
const ACTIVITY_SCAN_JITTER_MS = envInt('ACTIVITY_SCAN_JITTER_MS', 2 * 60 * 1000, 0)
const ACTIVITY_INITIAL_DELAY_MS = envInt('ACTIVITY_INITIAL_DELAY_MS', 30 * 1000, 5 * 1000)
const ACTIVITY_CYCLE_BUDGET_MS = envInt('ACTIVITY_CYCLE_BUDGET_MS', 120000, 10000)
const ACTIVITY_MAX_ACCOUNTS_PER_CYCLE = envInt('ACTIVITY_MAX_ACCOUNTS_PER_CYCLE', 50, 1)
const ACTIVITY_MAX_EVENTS_PER_CYCLE = envInt('ACTIVITY_MAX_EVENTS_PER_CYCLE', 1000, 1)
const ACTIVITY_MAX_SNAPSHOT_WRITES_PER_CYCLE = envInt('ACTIVITY_MAX_SNAPSHOT_WRITES_PER_CYCLE', 5000, 1)
const ACTIVITY_BATCH_SIZE = envInt('ACTIVITY_BATCH_SIZE', 200, 1)
const ACTIVITY_FETCH_TIMEOUT_MS = envInt('ACTIVITY_FETCH_TIMEOUT_MS', 10000, 1000)
const ACTIVITY_HASH_CACHE_TTL_MS = envInt('ACTIVITY_HASH_CACHE_TTL_MS', 24 * 60 * 60 * 1000, 60 * 1000)
const ACTIVITY_HASH_CACHE_MAX = envInt('ACTIVITY_HASH_CACHE_MAX', 5000, 100)
const ACTIVITY_SCAN_CONCURRENCY = envInt('ACTIVITY_SCAN_CONCURRENCY', 8, 1)
const ACTIVITY_BREAKER_THRESHOLD = envInt('ACTIVITY_BREAKER_THRESHOLD', 2, 1)
const ACTIVITY_BREAKER_BASE_MS = envInt('ACTIVITY_BREAKER_BASE_MS', 5 * 60 * 1000, 0)
const ACTIVITY_BREAKER_MAX_MS = envInt('ACTIVITY_BREAKER_MAX_MS', 60 * 60 * 1000, 0)
// The DatastoreMeta pre-check is a hint: any doubt (first scan, invalid rows,
// backstop interval) falls back to the full library pull.
const ACTIVITY_META_PRECHECK = envBool('ACTIVITY_META_PRECHECK', true)
const ACTIVITY_META_FULL_PULL_INTERVAL_MS = envInt('ACTIVITY_META_FULL_PULL_INTERVAL_MS', 10 * 60 * 1000, 60 * 1000)

const EVENT_COLUMNS = [
    'id', 'sync_user', 'account_id', 'account_name', 'item_id', 'unique_item_id', 'item_name', 'item_type',
    'poster', 'season', 'episode', 'video_id', 'event_type', 'event_ts', 'duration', 'progress', 'watched',
    'times_watched', 'is_in_progress', 'overall_time_watched', 'metadata'
]

const SNAPSHOT_COLUMNS = [
    'sync_user', 'account_id', 'item_id', 'unique_item_id', 'item_name', 'item_type', 'poster',
    'season', 'episode', 'video_id', 'duration', 'progress', 'watched', 'times_watched',
    'is_in_progress', 'overall_time_watched', 'mtime', 'time_watched'
]

// time_watched rides along with writes the compared columns already trigger; it never causes one.
const SNAPSHOT_COMPARE_COLUMNS = SNAPSHOT_COLUMNS.filter(col => !['sync_user', 'account_id', 'item_id', 'mtime', 'time_watched'].includes(col))

// The diff only ever reads these; sync_user/account_id are the WHERE keys, so
// they are not fetched for every library row.
const SNAPSHOT_READ_COLUMNS = SNAPSHOT_COLUMNS.filter(col => !['sync_user', 'account_id'].includes(col))

let scanTimer = null
let isStarted = false
let isScanning = false
let credentialCursor = null
let nonStremioSkipWarned = false
// Last finished cycle, in memory only, for the Dashboard.
let lastCycle = null
const accountStateHashes = new Map()
// Last COMPLETE library meta fingerprint per account scope. In memory only, so a
// restart simply forces one full pull before the pre-check can skip again.
const accountMetaState = new Map()

// Keep per-account fetch backoff across cycles until success or process restart.
const fetchBreaker = createFailureBreaker({
    threshold: ACTIVITY_BREAKER_THRESHOLD,
    baseMs: ACTIVITY_BREAKER_BASE_MS,
    maxMs: Math.max(ACTIVITY_BREAKER_MAX_MS, ACTIVITY_BREAKER_BASE_MS),
})

// Breaker keys are JSON [sync_user, account_id, connection_id]; an owner reset
// touches only that owner's entries. Zero DB writes.
const breakerKeyOwner = (key) => {
    try { return JSON.parse(key)[0] } catch { return null }
}

// Clears exactly the entries the dry run counts: this owner's connections whose
// backoff window is still open. Not-yet-tripped and expired entries stay.
export function resetBreakerForOwner(syncUser) {
    if (!syncUser) return 0
    const now = Date.now()
    return fetchBreaker.clearMatching((key, entry) => breakerKeyOwner(key) === syncUser && entry.until > now)
}

export function breakerSummaryForOwner(syncUser) {
    const now = Date.now()
    const owned = syncUser ? fetchBreaker.inspectMatching((key) => breakerKeyOwner(key) === syncUser) : []
    let inBackoff = 0
    let longestMs = 0
    for (const entry of owned) {
        if (entry.until > now) {
            inBackoff++
            longestMs = Math.max(longestMs, entry.until - now)
        }
    }
    return { entries: owned.length, inBackoff, longestBackoffMs: longestMs }
}

// Local (gitignored) integration tests drive one account at a time and need the
// in-memory caches to start empty between cases.
export const _scanAccountForTests = scanAccount
export const _batchUpsertSnapshotsForTests = batchUpsertSnapshots
export const _getRegisteredAccountsPageForTests = getRegisteredAccountsPage
export const _accountMetaStateForTests = accountMetaState
export function _resetActivityCachesForTests() {
    accountStateHashes.clear()
    accountMetaState.clear()
    credentialCursor = null
}

function deterministicEventId(syncUser, accountId, itemId, eventType, eventTs, season, episode) {
    const bucket = Math.floor(Number(eventTs || Date.now()) / 60000)
    const raw = `${syncUser}:${accountId}:${itemId}:${season ?? ''}:${episode ?? ''}:${eventType}:${bucket}`
    const hash = createHash('sha256').update(raw).digest('hex').slice(0, 32)
    return `evt_${hash}`
}

// watch_progress ids key on the watch itself (episode, resume position, accumulated time, flag,
// play count and lastWatched day), not the write time: a retry of the same watch hits
// ON CONFLICT DO NOTHING while a separate watch with the same measures stays distinct.
function watchOccurrenceEventId(syncUser, accountId, itemId, season, episode, item) {
    const lastWatched = parseEventTime(item.lastWatched)
    const day = lastWatched ? new Date(lastWatched).toISOString().slice(0, 10) : ''
    const occurrence = `p${asNumber(item.progress)}:o${asNumber(item.overallTimeWatched)}:w${asNumber(item.watched)}:t${asNumber(item.timesWatched)}:d${day}`
    const raw = `${syncUser}:${accountId}:${itemId}:${season ?? ''}:${episode ?? ''}:watch_progress:${occurrence}`
    return `evt_${createHash('sha256').update(raw).digest('hex').slice(0, 32)}`
}

function hashString(value) {
    return createHash('sha256').update(value).digest('hex')
}

function normalizeItem(raw) {
    const s = raw.state || {}
    const videoId = typeof s.video_id === 'string' && s.video_id ? s.video_id : typeof raw.video_id === 'string' ? raw.video_id : null
    return {
        id: raw._id || raw.id || '',
        _id: raw._id || raw.id || '',
        name: raw.name || '',
        type: raw.type || '',
        poster: raw.poster || '',
        removed: raw.removed || false,
        temp: raw.temp || false,
        _mtime: raw._mtime || 0,
        _ctime: raw._ctime || 0,
        lastWatched: s.lastWatched || raw.lastWatched || null,
        video_id: videoId,
        unique_id: videoId || (typeof raw.unique_id === 'string' ? raw.unique_id : null),
        duration: Math.min(Number(s.duration ?? raw.duration ?? 0), Number.MAX_SAFE_INTEGER),
        progress: Math.min(Number(s.timeOffset ?? raw.progress ?? 0), Number.MAX_SAFE_INTEGER),
        watched: Number(s.flaggedWatched ?? s.watched ?? raw.watched ?? 0),
        timesWatched: Number(s.timesWatched ?? raw.timesWatched ?? 0),
        timeOffset: Math.min(Number(s.timeOffset ?? raw.timeOffset ?? 0), Number.MAX_SAFE_INTEGER),
        overallTimeWatched: Math.min(Number(s.overallTimeWatched ?? raw.overallTimeWatched ?? 0), Number.MAX_SAFE_INTEGER),
        timeWatched: Math.min(Number(s.timeWatched ?? raw.timeWatched ?? 0), Number.MAX_SAFE_INTEGER),
        inProgress: !!(s.timeOffset && s.duration && (s.timeOffset / s.duration) < 0.9),
        season: s.season ?? raw.season ?? null,
        episode: s.episode ?? raw.episode ?? null,
    }
}

const MAX_PLAUSIBLE_SEASON = 100
function clampSeason(season) {
    return (season != null && Number.isFinite(season) && season >= 0 && season <= MAX_PLAUSIBLE_SEASON) ? season : null
}

function getSeasonEpisode(item) {
    if (!item) return { season: null, episode: null }
    const sm = String(item.id || '').match(/=s(\d+):?e(\d+)/i)
    if (sm) return { season: clampSeason(parseInt(sm[1], 10) || null), episode: parseInt(sm[2], 10) || null }
    const videoParts = String(item.video_id || item.unique_id || '').split(':').filter(Boolean)
    if (videoParts.length >= 3) {
        const season = Number(videoParts[videoParts.length - 2])
        const episode = Number(videoParts[videoParts.length - 1])
        if (Number.isFinite(season) && Number.isFinite(episode)) {
            return { season: clampSeason(season), episode }
        }
    }
    const episode = Number(item.episode)
    return {
        season: clampSeason(item.season != null ? Number(item.season) : null),
        // A malformed episode must not become NaN: it would reach the event id and the DB write.
        episode: item.episode != null && Number.isFinite(episode) ? episode : null
    }
}

function isSeriesItem(item) {
    return item.type === 'series' || item.type === 'anime' || item.type === 'episode'
}

function isAdvancedEpisodePointer(item) {
    return item.progress === 1 && isSeriesItem(item)
}

function isActuallyWatched(item) {
    if (!item) return false
    const isSeries = isSeriesItem(item)

    const progress = Number(item.progress ?? 0)
    const duration = Number(item.duration ?? 0)
    const watched = Number(item.watched ?? 0)
    const timesWatched = Number(item.timesWatched ?? 0)
    const timeOffset = Number(item.timeOffset ?? 0)

    if (timesWatched > 0) return true
    if (watched > 0) return true
    if (Number(item.timeWatched ?? 0) > 0 || Number(item.overallTimeWatched ?? 0) > 0) return true
    if (progress > 0 && duration > 0 && timeOffset > 0 && (timeOffset / duration) > 0.05) return true

    if (isSeries && item.video_id && item.video_id.trim() !== '' && progress > 0) return true
    return false
}

// Stremio uses placeholder dates such as 0001-01-01 for "never".
const MIN_PLAUSIBLE_EVENT_MS = Date.UTC(1995, 0, 1)

function parseEventTime(value) {
    if (!value) return 0
    const parsed = new Date(value).getTime()
    if (!Number.isFinite(parsed) || parsed < MIN_PLAUSIBLE_EVENT_MS) return 0
    return parsed > Date.now() + 5 * 60 * 1000 ? Date.now() : parsed
}

// A library item's _ctime is when it was added, not when it was watched.
function firstWatchTime(item, mtime) {
    const lastWatched = parseEventTime(item.lastWatched)
    if (lastWatched > 0) return lastWatched
    if (mtime > 0) return mtime
    return parseEventTime(item._ctime)
}

function computeLibraryHash(library) {
    const raw = library.map(item => [
        item.id,
        item.removed ? 1 : 0,
        item.type || '',
        item.video_id || '',
        item.duration || 0,
        item.progress || 0,
        item.watched || 0,
        item.timesWatched || 0,
        item.timeOffset || 0,
        item.overallTimeWatched || 0,
        item.timeWatched || 0,
        item._mtime || 0,
    ].join('|')).sort().join('\n')
    return hashString(raw)
}

// Keyset cursor on the collapsed login identity. It never changes mid-rotation the way
// updated_at does (re-login, token refresh), and unlike the winning row's id it does not
// move when a duplicate bump swaps which row wins.
function credentialCursorKey(row) {
    return { syncUser: row.sync_user, accountId: row.account_id, connectionId: row.connection_id ?? '' }
}

function credentialLoginId(row) {
    return `${row.sync_user}\u0000${row.account_id}\u0000${row.connection_id ?? ''}`
}

// Exact SQLite BINARY (UTF-8 byte) order of the login key, so a JS merge of two
// branches reproduces ORDER BY sync_user, account_id, COALESCE(connection_id, '').
function compareLoginKeys(a, b) {
    return Buffer.compare(Buffer.from(credentialLoginId(a), 'utf8'), Buffer.from(credentialLoginId(b), 'utf8'))
}

// One branch of the login page. `typeWhere` is an equality-shaped predicate
// (`credential_type = 'stremio'` or `credential_type IS NULL`) so SQLite walks
// idx_creds_login_page in GROUP BY order and stops at LIMIT instead of sorting
// every credential row into a temp B-tree on each page.
function loginPageSql(typeWhere, keyset) {
    return `SELECT sync_user, account_id, connection_id
         FROM server_credentials
         WHERE ${typeWhere}
           AND NOT EXISTS (SELECT 1 FROM account_admin_state aas WHERE aas.sync_user = server_credentials.sync_user)${keyset.where}
         GROUP BY sync_user, account_id, connection_id
         ORDER BY sync_user ASC, account_id ASC, connection_id ASC
         LIMIT ${keyset.limitParam}`
}

async function getRegisteredAccountsPage(limit, after = null) {
    // Stremio-only: Nuvio/RealStream auth_key rows are JSON token bundles, not Stremio authKeys.
    // Per-connection rows (secondary logins) are scanned too, each under its OWN scope —
    // two Stremio users on one account must never poll into one snapshot key. Duplicate
    // rows of the same login (account-level dupes or per-connection re-registrations)
    // collapse before pagination so duplicates cannot make a full page look like
    // the end of the table and prevent later accounts from ever being scanned.
    // Keyset paging (#43): OFFSET over updated_at let rows shift between pages, so a
    // login could be skipped or scanned twice for a whole rotation.
    // Page the collapsed login keys first, then rank only those groups for their winner:
    // same rows, order and keyset cursor, without a window over the whole table.
    // Params stay in text order: the db layer rewrites $n positionally for SQLite.
    const keyset = after
        ? {
            where: ` AND (sync_user, account_id, COALESCE(connection_id, '')) > ($1, $2, $3)`,
            limitParam: '$4',
            params: [after.syncUser, after.accountId, after.connectionId, limit],
        }
        : { where: '', limitParam: '$1', params: [limit] }
    let keys
    if (db.type === 'sqlite') {
        // The OR over credential_type defeats the index order (multi-index OR forces a
        // temp B-tree over every row), so each equality branch is paged separately and
        // the two sorted pages are merged back into the identical collapsed page.
        const stremioRows = await db.query(loginPageSql(`credential_type = 'stremio'`, keyset), keyset.params)
        const legacyRows = await db.query(loginPageSql('credential_type IS NULL', keyset), keyset.params)
        const byLogin = new Map()
        for (const row of [...stremioRows, ...legacyRows]) {
            const key = credentialLoginId(row)
            if (!byLogin.has(key)) byLogin.set(key, { sync_user: row.sync_user, account_id: row.account_id, connection_id: row.connection_id ?? '' })
        }
        keys = [...byLogin.values()].sort(compareLoginKeys).slice(0, limit)
    } else {
        keys = await db.query(
            `SELECT sync_user, account_id, COALESCE(connection_id, '') AS connection_id
             FROM server_credentials
             WHERE (credential_type = 'stremio' OR credential_type IS NULL)
               AND NOT EXISTS (SELECT 1 FROM account_admin_state aas WHERE aas.sync_user = server_credentials.sync_user)${keyset.where}
             GROUP BY sync_user, account_id, COALESCE(connection_id, '')
             ORDER BY sync_user ASC, account_id ASC, COALESCE(connection_id, '') ASC
             LIMIT ${keyset.limitParam}`,
            keyset.params
        )
    }
    if (keys.length === 0) return []
    if (db.type === 'sqlite') return sqliteLoginWinners(keys)
    const tuples = keys.map((_, i) => `($${i * 3 + 1}, $${i * 3 + 2}, $${i * 3 + 3})`).join(', ')
    return db.query(
        `SELECT sync_user, account_id, account_name, auth_key, connection_id
         FROM (
             SELECT sync_user, account_id, account_name, auth_key, connection_id,
                    ROW_NUMBER() OVER (
                        PARTITION BY sync_user, account_id, COALESCE(connection_id, '')
                        ORDER BY updated_at DESC, id ASC
                    ) AS login_rank
             FROM server_credentials
             WHERE (credential_type = 'stremio' OR credential_type IS NULL)
               AND NOT EXISTS (SELECT 1 FROM account_admin_state aas WHERE aas.sync_user = server_credentials.sync_user)
               AND (sync_user, account_id, COALESCE(connection_id, '')) IN (${tuples})
         ) ranked
         WHERE login_rank = 1
         ORDER BY sync_user ASC, account_id ASC, COALESCE(connection_id, '') ASC`,
        keys.flatMap(k => [k.sync_user, k.account_id, k.connection_id])
    )
}

function compareText(a, b) {
    const x = String(a ?? '')
    const y = String(b ?? '')
    return x === y ? 0 : Buffer.compare(Buffer.from(x, 'utf8'), Buffer.from(y, 'utf8'))
}

// SQLite's ORDER BY updated_at DESC, id ASC (DESC puts NULL last), BINARY id order.
function compareWinnerOrder(a, b) {
    const au = a.updated_at == null ? null : Number(a.updated_at)
    const bu = b.updated_at == null ? null : Number(b.updated_at)
    if (au !== bu) {
        if (au === null) return 1
        if (bu === null) return -1
        return bu - au
    }
    return compareText(a.id, b.id)
}

// Winner row per collapsed login for one already-paged key set. The page above is
// at most `limit` logins, so this reads only their (account_id, sync_user) ranges on
// idx_creds_account_sync_type. The previous ROW_NUMBER form re-scanned every
// credential row whenever the OR over credential_type defeated the tuple IN.
async function sqliteLoginWinners(keys) {
    const pairRows = await db.query(
        `SELECT sync_user, account_id, account_name, auth_key, connection_id, credential_type, updated_at, id
         FROM server_credentials
         WHERE (account_id, sync_user) IN (${keys.map(() => '(?, ?)').join(', ')})
           AND NOT EXISTS (SELECT 1 FROM account_admin_state aas WHERE aas.sync_user = server_credentials.sync_user)`,
        keys.flatMap(k => [k.account_id, k.sync_user])
    )
    const requested = new Set(keys.map(credentialLoginId))
    const byPair = new Map()
    for (const row of pairRows) {
        if (!(row.credential_type === 'stremio' || row.credential_type === null)) continue
        const pair = `${row.sync_user}\u0000${row.account_id}`
        const list = byPair.get(pair)
        if (list) list.push(row)
        else byPair.set(pair, [row])
    }
    const winners = new Map()
    for (const list of byPair.values()) {
        list.sort(compareWinnerOrder)
        for (const row of list) {
            const key = credentialLoginId(row)
            if (requested.has(key) && !winners.has(key)) {
                winners.set(key, {
                    sync_user: row.sync_user,
                    account_id: row.account_id,
                    account_name: row.account_name,
                    auth_key: row.auth_key,
                    connection_id: row.connection_id,
                })
            }
        }
    }
    return [...winners.values()].sort(compareLoginKeys)
}

async function getAccountsForCycle() {
    const limit = ACTIVITY_MAX_ACCOUNTS_PER_CYCLE
    let selected = await getRegisteredAccountsPage(limit, credentialCursor)

    if (selected.length === 0 && credentialCursor) {
        credentialCursor = null
        selected = await getRegisteredAccountsPage(limit, null)
    } else if (selected.length < limit && credentialCursor) {
        const seen = new Set(selected.map(credentialLoginId))
        const wrapped = await getRegisteredAccountsPage(limit - selected.length, null)
        selected = [...selected, ...wrapped.filter(row => !seen.has(credentialLoginId(row)))]
    }

    credentialCursor = selected.length < limit ? null : credentialCursorKey(selected[selected.length - 1])
    return selected
}

function getCachedLibraryHash(hashKey) {
    const entry = accountStateHashes.get(hashKey)
    if (!entry) return null
    if (Date.now() - entry.ts > ACTIVITY_HASH_CACHE_TTL_MS) {
        accountStateHashes.delete(hashKey)
        return null
    }
    return entry.hash
}

// Evict in insertion order to 90% of the cap: exact oldest-by-timestamp is not
// a correctness requirement, and sorting 5000 entries per insert was the cost.
function evictCacheOverflow(map) {
    if (map.size <= ACTIVITY_HASH_CACHE_MAX) return
    const target = Math.floor(ACTIVITY_HASH_CACHE_MAX * 0.9)
    for (const key of map.keys()) {
        if (map.size <= target) break
        map.delete(key)
    }
}

function setCachedLibraryHash(hashKey, libraryHash) {
    accountStateHashes.delete(hashKey)
    accountStateHashes.set(hashKey, { hash: libraryHash, ts: Date.now() })
    evictCacheOverflow(accountStateHashes)
}

// DatastoreMeta rows are [[itemId, mtimeMs], ...]. Same shape the proxy validates.
function isValidMetaRows(rows) {
    if (!Array.isArray(rows)) return false
    const ids = new Set()
    for (const row of rows) {
        if (!Array.isArray(row) || row.length !== 2) return false
        const [id, mtime] = row
        if (typeof id !== 'string' || id.length === 0 || ids.has(id)) return false
        if (!Number.isSafeInteger(mtime) || mtime < 0) return false
        ids.add(id)
    }
    return true
}

// One digest covers ids, mtimes and count: a changed mtime on any item, an added
// item or a removed item all change it.
function computeMetaSignature(rows) {
    const lines = new Array(rows.length)
    for (let i = 0; i < rows.length; i++) {
        const [id, mtime] = rows[i]
        lines[i] = `${id}\u0000${mtime}`
    }
    lines.sort()
    return { digest: hashString(lines.join('\n')), count: rows.length }
}

function metaMtimeMs(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, Math.trunc(value))
    if (typeof value === 'string' && value) {
        const asNumber = Number(value)
        if (Number.isFinite(asNumber)) return Math.max(0, Math.trunc(asNumber))
        const parsed = Date.parse(value)
        if (Number.isFinite(parsed)) return Math.max(0, Math.trunc(parsed))
    }
    return 0
}

function libraryMetaSignature(library) {
    return computeMetaSignature(library.map(item => [item.id || item._id || '', metaMtimeMs(item._mtime)]))
}

function getAccountMetaState(metaKey, credentialHash) {
    const entry = accountMetaState.get(metaKey)
    if (!entry) return null
    if (entry.credentialHash !== credentialHash) {
        accountMetaState.delete(metaKey)
        return null
    }
    return entry
}

function touchAccountMetaState(entry) {
    entry.ts = Date.now()
}

function setAccountMetaState(metaKey, signature, credentialHash) {
    accountMetaState.delete(metaKey)
    accountMetaState.set(metaKey, { ...signature, credentialHash, lastFullPullAt: Date.now(), ts: Date.now() })
    evictCacheOverflow(accountMetaState)
}

// Unlink, tombstone and credential rotation make a stored fingerprint unsafe to
// reuse. Account scopes are `accountId` or `accountId::connectionId`.
export function invalidateAccountMetaState(syncUser, accountIds) {
    if (!syncUser) return 0
    const ids = [...new Set(accountIds || [])].filter(Boolean).map(String)
    if (ids.length === 0) return 0
    const prefix = `${syncUser}:`
    let removed = 0
    for (const key of accountMetaState.keys()) {
        if (!key.startsWith(prefix)) continue
        const scope = key.slice(prefix.length)
        if (!ids.some(id => scope === id || scope.startsWith(`${id}::`))) continue
        accountMetaState.delete(key)
        removed++
    }
    return removed
}

async function fetchLibraryMeta(syncUser, authKey, deadline = 0, log = null) {
    if (deadline && Date.now() >= deadline) return null
    const accountIdHint = authKey ? authKey.substring(0, 4) + '***' : 'empty'
    // DatastoreMeta is lightweight, so it shares the bounded concurrent meta pool
    // instead of the serial 200 ms per-origin queue a full library pull needs.
    const release = await acquireMetaUpstream(String(syncUser || ''), AbortSignal.timeout(META_QUEUE_WAIT_MS))
    if (!release) {
        if (log) log.warn({ category: 'Activity' }, `Library meta queue busy for ${accountIdHint}`)
        return null
    }
    try {
        const remainingBudget = deadline ? Math.max(1000, deadline - Date.now()) : ACTIVITY_FETCH_TIMEOUT_MS
        const timeoutMs = Math.min(ACTIVITY_FETCH_TIMEOUT_MS, remainingBudget)
        const res = await resilientFetch(`${STREMIO_API}/datastoreMeta`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: 'DatastoreMeta', authKey, collection: 'libraryItem' }),
            idempotent: true,
            retries: 0,
            timeout: timeoutMs
        })
        if (!res.ok) {
            if (log) log.warn({ category: 'Activity' }, `Library meta fetch failed for ${accountIdHint}: HTTP ${res.status}`)
            return null
        }
        const json = await res.json()
        if (json?.error) {
            if (log) log.warn({ category: 'Activity' }, `Library meta fetch error for ${accountIdHint}: ${JSON.stringify(json.error).substring(0, 200)}`)
            return null
        }
        if (!isValidMetaRows(json?.result)) {
            if (log) log.warn({ category: 'Activity' }, `Library meta fetch returned invalid rows for ${accountIdHint}`)
            return null
        }
        return json.result
    } catch (e) {
        if (log) log.warn({ category: 'Activity' }, `Library meta fetch exception for ${accountIdHint}: ${e.message}`)
        return null
    } finally {
        release()
    }
}

async function fetchLibrary(authKey, deadline = 0, log = null) {
    if (deadline && Date.now() >= deadline) return null
    const accountIdHint = authKey ? authKey.substring(0, 4) + '***' : 'empty'
    try {
        const remainingBudget = deadline ? Math.max(1000, deadline - Date.now()) : ACTIVITY_FETCH_TIMEOUT_MS
        const timeoutMs = Math.min(ACTIVITY_FETCH_TIMEOUT_MS, remainingBudget)
        const res = await enqueueProxyRequest(STREMIO_API, () => resilientFetch(`${STREMIO_API}/datastoreGet`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: 'DatastoreGet', authKey, collection: 'libraryItem', all: true }),
            idempotent: true,
            retries: deadline ? 0 : 1,
            timeout: timeoutMs
        }))
        if (!res.ok) {
            if (log) log.warn({ category: 'Activity' }, `Library fetch failed for ${accountIdHint}: HTTP ${res.status}`)
            return null
        }
        const json = await res.json()
        if (json?.error) {
            if (log) log.warn({ category: 'Activity' }, `Library fetch error for ${accountIdHint}: ${JSON.stringify(json.error).substring(0, 200)}`)
            return null
        }
        const result = json?.result
        let items = null
        if (Array.isArray(result)) items = result
        else if (result?.library && Array.isArray(result.library)) items = result.library
        if (!items) {
            if (log) log.warn({ category: 'Activity' }, `Library fetch returned no items for ${accountIdHint} (result keys: ${result ? Object.keys(result).join(',') : 'null'})`)
            return null
        }
        // Rows with no usable id (null, non-object, empty _id) can never be attributed; skip them.
        // A read that contained any is not trusted as complete, so it never deletes snapshots.
        const usable = items.filter(raw => raw && typeof raw === 'object' && typeof (raw._id || raw.id) === 'string' && (raw._id || raw.id))
        if (usable.length === 0 && items.length > 0) {
            if (log) log.warn({ category: 'Activity' }, `Library fetch for ${accountIdHint} returned only entries without an id`)
            return null
        }
        const newest = new Map()
        for (const raw of usable) {
            const id = raw._id || raw.id
            const parsed = typeof raw._mtime === 'string' ? Date.parse(raw._mtime) : NaN
            const modifiedAt = Number.isFinite(parsed) ? parsed : -Infinity
            const prior = newest.get(id)
            if (!prior || modifiedAt > prior.modifiedAt) newest.set(id, { raw, modifiedAt })
        }
        const library = Array.from(newest.values(), ({ raw }) => normalizeItem(raw))
        if (usable.length < items.length) library.skippedRows = items.length - usable.length
        return library
    } catch (e) {
        if (log) log.warn({ category: 'Activity' }, `Library fetch exception for ${accountIdHint}: ${e.message}`)
        return null
    }
}

async function getSnapshot(syncUser, accountId) {
    return db.query(
        `SELECT ${SNAPSHOT_READ_COLUMNS.join(',')} FROM activity_snapshots WHERE sync_user = $1 AND account_id = $2`,
        [syncUser, accountId]
    )
}

function buildSnapshotMap(rows) {
    const map = new Map()
    for (const row of rows) map.set(row.item_id, row)
    return map
}

function asString(value) {
    return value == null ? '' : String(value)
}

function asNumber(value) {
    const num = Number(value ?? 0)
    return Number.isFinite(num) ? num : 0
}

function valuesDiffer(column, left, right) {
    if (['season', 'episode'].includes(column)) {
        const leftEmpty = left == null || left === ''
        const rightEmpty = right == null || right === ''
        if (leftEmpty && rightEmpty) return false
        return asNumber(left) !== asNumber(right)
    }
    if (['duration', 'progress', 'watched', 'times_watched', 'is_in_progress', 'overall_time_watched'].includes(column)) {
        return asNumber(left) !== asNumber(right)
    }
    return asString(left) !== asString(right)
}

function snapshotNeedsWrite(existing, next) {
    if (!existing) return true
    return SNAPSHOT_COMPARE_COLUMNS.some(column => valuesDiffer(column, existing[column], next[column]))
}

function buildSnapshot(syncUser, accountId, itemId, item, mtime) {
    const se = getSeasonEpisode(item)
    const uniqueId = item.unique_id || item.video_id || `${accountId}:${itemId}`
    return {
        sync_user: syncUser,
        account_id: accountId,
        item_id: itemId,
        unique_item_id: uniqueId,
        item_name: item.name || '',
        item_type: item.type || '',
        poster: item.poster || '',
        season: se.season,
        episode: se.episode,
        video_id: item.video_id || null,
        duration: item.duration || 0,
        progress: item.progress || 0,
        watched: item.watched || 0,
        times_watched: item.timesWatched || 0,
        is_in_progress: item.inProgress && !isAdvancedEpisodePointer(item) ? 1 : 0,
        overall_time_watched: item.overallTimeWatched || 0,
        mtime,
        time_watched: item.timeWatched || 0,
    }
}

function buildEvent(syncUser, accountId, accountName, item, eventType, eventTs = null, marked) {
    const se = getSeasonEpisode(item)
    const itemId = item.id || item._id || ''
    const uniqueId = item.unique_id || item.video_id || `${accountId}:${itemId}`
    const ts = eventTs || Date.now()
    return {
        id: eventType === 'watch_progress'
            ? watchOccurrenceEventId(syncUser, accountId, uniqueId, se.season, se.episode, item)
            : deterministicEventId(syncUser, accountId, uniqueId, eventType, ts, se.season, se.episode),
        sync_user: syncUser,
        account_id: accountId,
        account_name: accountName || '',
        item_id: itemId,
        unique_item_id: uniqueId,
        item_name: item.name || '',
        item_type: item.type || '',
        poster: item.poster || '',
        season: se.season,
        episode: se.episode,
        video_id: item.video_id || null,
        event_type: eventType,
        event_ts: ts,
        duration: item.duration || 0,
        progress: item.progress || 0,
        watched: item.watched || 0,
        times_watched: item.timesWatched || 0,
        is_in_progress: item.inProgress ? 1 : 0,
        overall_time_watched: item.overallTimeWatched || 0,
        metadata: marked === undefined ? null : JSON.stringify({ marked }),
    }
}

function snapshotToItem(itemId, snap, fallback = {}) {
    return {
        id: itemId,
        unique_id: snap.unique_item_id || snap.video_id || null,
        name: snap.item_name || fallback.name || '',
        type: snap.item_type || fallback.type || '',
        poster: snap.poster || fallback.poster || '',
        season: snap.season ?? null,
        episode: snap.episode ?? null,
        video_id: snap.video_id || null,
        duration: Number(snap.duration ?? fallback.duration ?? 0),
        progress: Number(snap.progress ?? 0),
        watched: Number(snap.watched ?? 0),
        timesWatched: Number(snap.times_watched ?? 0),
        overallTimeWatched: Number(snap.overall_time_watched ?? 0),
        inProgress: Number(snap.is_in_progress ?? 0) === 1,
    }
}

const WATCH_STATE_COLUMNS = ['video_id', 'season', 'episode', 'duration', 'progress', 'watched', 'times_watched', 'is_in_progress', 'overall_time_watched']

function hasWatchStateChange(item, snap, syncUser = '', accountId = '') {
    const current = buildSnapshot(syncUser, accountId, item.id || item._id || '', item, 0)
    return WATCH_STATE_COLUMNS.some(column => valuesDiffer(column, snap[column], current[column]))
}

/**
 * A same-episode change is a play only with evidence for that episode: its resume position
 * moved, or its own watch time grew while lastWatched advanced past the last recorded watch.
 * Stremio keeps video_id on the last played episode while others are marked watched (e.g.
 * synced from another app), bumping the count, the aggregate time and _mtime; those are not
 * plays. A baseline without per-episode time cannot prove one. For a movie the watched flag
 * is its own state, so marking it watched still counts.
 */
function isPlaybackChange(item, snap, snapMtime = 0, syncUser = '', accountId = '') {
    if (isAdvancedEpisodePointer(item)) return false
    const current = buildSnapshot(syncUser, accountId, item.id || item._id || '', item, 0)
    const sameEpisode = !['video_id', 'season', 'episode'].some(column => valuesDiffer(column, snap[column], current[column]))
    if (!sameEpisode || !isSeriesItem(item)) return true
    if (Number(snap.progress) === 1 && current.progress === 0) {
        return snap.time_watched != null && asNumber(current.time_watched) > asNumber(snap.time_watched)
    }
    if (valuesDiffer('progress', snap.progress, current.progress)) return true
    if (snap.time_watched == null) return false
    // An outside mark already advances lastWatched, so after one this reduces to "time_watched grew".
    return asNumber(current.time_watched) > asNumber(snap.time_watched) && parseEventTime(item.lastWatched) > snapMtime
}

function shouldPreserveSnapshotEpisode(itemId, item, snap, mtime, snapMtime) {
    const itemType = item.type || snap.item_type || ''
    if (itemType !== 'series' && itemType !== 'anime' && itemType !== 'episode') return false
    if (!snapMtime || Number(snap.progress) === 1) return false
    if (!asNumber(snap.progress) && !asNumber(snap.time_watched)) return false

    const se = getSeasonEpisode(item)
    const currentSeason = se.season
    const currentEpisode = se.episode

    if (snap.season != null || snap.episode != null) {
        return snap.season !== currentSeason || snap.episode !== currentEpisode
    }

    const snapVideoId = String(snap.video_id || '')
    if (!snapVideoId || snapVideoId === itemId) return false
    const currentVideoId = String(item.video_id || item.unique_id || '')
    return snapVideoId !== currentVideoId
}

function chunked(items, size = ACTIVITY_BATCH_SIZE) {
    const chunks = []
    for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size))
    return chunks
}

function buildPlaceholders(rowCount, columnCount) {
    let param = 1
    return Array.from({ length: rowCount }, () => {
        const row = Array.from({ length: columnCount }, () => `$${param++}`)
        return `(${row.join(',')})`
    }).join(',')
}

async function batchInsertEvents(events, tx) {
    if (events.length === 0) return 0
    const uniqueEvents = Array.from(new Map(events.map(event => [event.id, event])).values())
    const runner = tx || db
    let written = 0

    // Grouped per owner so the maintained total moves by the rows this owner actually
    // inserted (ON CONFLICT DO NOTHING / INSERT OR IGNORE report them in `changes`).
    const byOwner = new Map()
    for (const event of uniqueEvents) {
        if (!byOwner.has(event.sync_user)) byOwner.set(event.sync_user, [])
        byOwner.get(event.sync_user).push(event)
    }

    for (const [owner, ownerEvents] of byOwner) {
        let ownerWritten = 0
        for (const group of chunked(ownerEvents)) {
            const placeholders = buildPlaceholders(group.length, EVENT_COLUMNS.length)
            const params = group.flatMap(event => EVENT_COLUMNS.map(column => event[column]))
            const verb = db.type === 'postgres' ? 'INSERT INTO' : 'INSERT OR IGNORE INTO'
            const conflict = db.type === 'postgres' ? ' ON CONFLICT (id) DO NOTHING' : ''
            const result = await runner.run(
                `${verb} activity_events (${EVENT_COLUMNS.join(',')}) VALUES ${placeholders}${conflict}`,
                params
            )
            ownerWritten += Number(result?.changes || 0)
        }
        await adjustActivityCount(runner, owner, ACTIVITY_COUNT_EVENTS, ownerWritten)
        written += ownerWritten
    }

    return written
}

async function batchUpsertSnapshots(snapshots, tx) {
    if (snapshots.length === 0) return 0
    const uniqueSnapshots = Array.from(new Map(
        snapshots.map(snapshot => [`${snapshot.sync_user}:${snapshot.account_id}:${snapshot.item_id}`, snapshot])
    ).values())
    const updateColumnList = SNAPSHOT_COLUMNS
        .filter(column => !['sync_user', 'account_id', 'item_id'].includes(column))
    const updateColumns = updateColumnList
        .map(column => `${column}=EXCLUDED.${column}`)
        .join(',')
    // Equal rows are left alone (no tuple version, dead tuple or WAL): SQLite uses
    // the null-safe IS NOT, PostgreSQL IS DISTINCT FROM.
    const changedGuard = (db.type === 'postgres'
        ? updateColumnList.map(column => `activity_snapshots.${column} IS DISTINCT FROM EXCLUDED.${column}`)
        : updateColumnList.map(column => `activity_snapshots.${column} IS NOT EXCLUDED.${column}`)
    ).join(' OR ')
    const runner = tx || db
    let written = 0

    const byOwner = new Map()
    for (const snapshot of uniqueSnapshots) {
        if (!byOwner.has(snapshot.sync_user)) byOwner.set(snapshot.sync_user, [])
        byOwner.get(snapshot.sync_user).push(snapshot)
    }

    for (const [owner, ownerSnapshots] of byOwner) {
        let inserted = 0
        // Keyed per account so the existence probe below can use the snapshot PK prefix.
        const byAccount = new Map()
        for (const snapshot of ownerSnapshots) {
            if (!byAccount.has(snapshot.account_id)) byAccount.set(snapshot.account_id, [])
            byAccount.get(snapshot.account_id).push(snapshot)
        }
        for (const [accountId, accountSnapshots] of byAccount) {
            for (const group of chunked(accountSnapshots)) {
                // One index-only probe replaces the insert-only pass: a snapshot that
                // already exists can only be an update, so new rows = rows - existing.
                const existing = await runner.query(
                    `SELECT item_id FROM activity_snapshots
                     WHERE sync_user = $1 AND account_id = $2 AND item_id IN (${group.map((_, i) => `$${i + 3}`).join(',')})`,
                    [owner, accountId, ...group.map(snapshot => snapshot.item_id)]
                )
                inserted += group.length - existing.length
                const placeholders = buildPlaceholders(group.length, SNAPSHOT_COLUMNS.length)
                const params = group.flatMap(snapshot => SNAPSHOT_COLUMNS.map(column => snapshot[column]))
                const result = await runner.run(
                    `INSERT INTO activity_snapshots (${SNAPSHOT_COLUMNS.join(',')}) VALUES ${placeholders}
                     ON CONFLICT (sync_user, account_id, item_id) DO UPDATE SET ${updateColumns}
                     WHERE ${changedGuard}`,
                    params
                )
                written += Number(result?.changes || 0)
            }
        }
        await adjustActivityCount(runner, owner, ACTIVITY_COUNT_SNAPSHOTS, inserted)
    }

    return written
}

async function deleteSnapshots(keys, tx) {
    if (keys.length === 0) return 0
    const runner = tx || db
    const groups = new Map()
    for (const key of keys) {
        const groupKey = `${key.syncUser}\u0000${key.accountId}`
        if (!groups.has(groupKey)) {
            groups.set(groupKey, { syncUser: key.syncUser, accountId: key.accountId, itemIds: [] })
        }
        groups.get(groupKey).itemIds.push(key.itemId)
    }

    let deleted = 0
    for (const group of groups.values()) {
        const itemIds = Array.from(new Set(group.itemIds))
        let groupDeleted = 0
        for (const chunk of chunked(itemIds)) {
            const placeholders = chunk.map((_, idx) => `$${idx + 3}`).join(',')
            const result = await runner.run(
                `DELETE FROM activity_snapshots WHERE sync_user = $1 AND account_id = $2 AND item_id IN (${placeholders})`,
                [group.syncUser, group.accountId, ...chunk]
            )
            groupDeleted += Number(result?.changes || 0)
        }
        await adjustActivityCount(runner, group.syncUser, ACTIVITY_COUNT_SNAPSHOTS, -groupDeleted)
        deleted += groupDeleted
    }
    return deleted
}

// Events and snapshots for a SECONDARY login are stored under the scoped account id
// `${accountId}::${connectionId}` — the snapshot PK (sync_user, account_id, item_id)
// then isolates the two users' libraries, and deterministic event ids stay unique per
// login. The canonical/legacy login keeps the bare accountId exactly as before.
function scanScopeAccountId(accountId, connectionId) {
    return connectionId ? `${accountId}::${connectionId}` : accountId
}

// The scan's results are dropped when the workspace or the account was deleted while it ran.
// KEY SHARE holds off a concurrent workspace delete; a push on the same workspace waits briefly too.
async function accountGone(tx, syncUser, accountId) {
    const lock = tx.type === 'postgres' ? ' FOR KEY SHARE' : ''
    const workspace = await tx.get(`SELECT 1 AS live FROM kv_store WHERE key = $1 AND password IS NOT NULL${lock}`, [syncUser])
    return !workspace || isAccountTombstoned(syncUser, accountId, tx)
}

async function scanAccount(syncUser, accountId, accountName, authKey, limits, log = null, connectionId = null) {
    const scanStart = Date.now()
    trace('activity', 'scanAccount.start', { accountId, connectionId })
    // Deadline exhaustion halts the cycle without penalizing the account.
    if (limits.deadline && Date.now() >= limits.deadline) {
        trace('activity', 'scanAccount.complete', { accountId, connectionId, libraryItems: 0, skipped: true, reason: 'deadline-cut', timing: Date.now() - scanStart })
        return { eventsWritten: 0, snapshotWrites: 0, snapshotDeletes: 0, skippedByHash: false, complete: false, failed: false }
    }
    // Account state gate: a blocked owner is skipped without a platform call, a DB
    // write or a breaker failure; the cycle summary counts it as skipped.
    try {
        await assertAccountActive(syncUser)
    } catch (stateErr) {
        if (gateCode(stateErr)) {
            trace('activity', 'scanAccount.complete', { accountId, connectionId, libraryItems: 0, skipped: true, reason: 'owner-blocked', timing: Date.now() - scanStart })
            return { eventsWritten: 0, snapshotWrites: 0, snapshotDeletes: 0, skippedByHash: true, complete: true, failed: false }
        }
        throw stateErr
    }
    const scopeAccountId = scanScopeAccountId(accountId, connectionId)
    const hashKey = `${syncUser}:${scopeAccountId}`

    // DatastoreMeta is a compact [id, mtime] array: match it to skip the pull, the
    // parse and the diff. First scan, invalid meta or the backstop falls through.
    // The fingerprint is bound to the credential: a rotated token invalidates it.
    const credentialHash = hashString(authKey || '')
    const metaState = getAccountMetaState(hashKey, credentialHash)
    const backstopDue = !metaState || (Date.now() - metaState.lastFullPullAt) >= ACTIVITY_META_FULL_PULL_INTERVAL_MS
    if (ACTIVITY_META_PRECHECK && !backstopDue) {
        const metaRows = await fetchLibraryMeta(syncUser, authKey, limits.deadline, log)
        if (metaRows && computeMetaSignature(metaRows).digest === metaState.digest) {
            touchAccountMetaState(metaState)
            trace('activity', 'scanAccount.complete', { accountId, connectionId, libraryItems: metaState.count, skipped: true, reason: 'meta-match', timing: Date.now() - scanStart })
            return { eventsWritten: 0, snapshotWrites: 0, snapshotDeletes: 0, skippedByHash: true, skippedByMeta: true, complete: true }
        }
    }

    const library = await fetchLibrary(authKey, limits.deadline, log)
    if (!library || !Array.isArray(library)) {
        // An empty response after the deadline is a budget cut, not a fetch failure.
        const deadlineCut = Boolean(limits.deadline) && Date.now() >= limits.deadline
        trace('activity', 'scanAccount.complete', { accountId, connectionId, libraryItems: 0, skipped: true, reason: deadlineCut ? 'deadline-cut' : 'no-library', timing: Date.now() - scanStart })
        return { eventsWritten: 0, snapshotWrites: 0, snapshotDeletes: 0, skippedByHash: false, complete: !deadlineCut, failed: !deadlineCut }
    }

    const libraryHash = computeLibraryHash(library)
    if (getCachedLibraryHash(hashKey) === libraryHash) {
        if (!library.skippedRows) setAccountMetaState(hashKey, libraryMetaSignature(library), credentialHash)
        trace('activity', 'scanAccount.complete', { accountId, connectionId, libraryItems: library.length, skipped: true, reason: 'hash-match', timing: Date.now() - scanStart })
        return { eventsWritten: 0, snapshotWrites: 0, snapshotDeletes: 0, skippedByHash: true, complete: !library.skippedRows }
    }

    const existingSnapshots = await getSnapshot(syncUser, scopeAccountId)
    const snapMap = buildSnapshotMap(existingSnapshots)
    const events = []
    const snapshots = []
    const snapshotsToDelete = []
    const seenItemIds = new Set()
    let complete = !library.skippedRows

    // Callers that share one cycle budget pass synchronous claim functions; the plain
    // per-scan limits remain for direct/test callers.
    const maxEvents = Number.isFinite(limits.maxEvents) ? limits.maxEvents : Infinity
    const maxSnapshots = Number.isFinite(limits.maxSnapshots) ? limits.maxSnapshots : Infinity
    const claimEvent = limits.claimEvents || (() => (events.length < maxEvents ? 1 : 0))
    const claimSnapshot = limits.claimSnapshots || (() => (snapshots.length < maxSnapshots ? 1 : 0))

    const enqueueEvent = (event) => {
        if (!claimEvent(1)) {
            complete = false
            return false
        }
        events.push(event)
        return true
    }

    const enqueueSnapshot = (snapshot, existing) => {
        if (!snapshotNeedsWrite(existing, snapshot)) return true
        if (!claimSnapshot(1)) {
            complete = false
            return false
        }
        snapshots.push(snapshot)
        return true
    }

    for (const item of library) {
        if (Date.now() > limits.deadline) {
            complete = false
            break
        }

        const itemId = item.id || item._id || ''
        if (!itemId) continue
        seenItemIds.add(itemId)

        const mtime = parseEventTime(item._mtime)
        if (!mtime) continue

        const snap = snapMap.get(itemId)
        const videoId = item.video_id || item.unique_id || itemId

        if (item.removed) {
            const s = item.state || item
            const hasWatchData =
                (Number(s.timesWatched ?? 0) > 0) ||
                (Number(s.timeOffset ?? 0) > 0) ||
                (Number(s.timeWatched ?? 0) > 0) ||
                (Number(s.overallTimeWatched ?? 0) > 0) ||
                (s.video_id && String(s.video_id).trim() !== '') ||
                (Number(s.flaggedWatched ?? 0) > 0)
            if (!hasWatchData) {
                if (snap) snapshotsToDelete.push({ syncUser, accountId: scopeAccountId, itemId })
                continue
            }
        }

        if (!isActuallyWatched(item)) continue

        if (!snap) {
            const isSeries = isSeriesItem(item)
            if (!isAdvancedEpisodePointer(item) && (!isSeries || item.video_id)) {
                const eventTs = firstWatchTime(item, mtime)
                if (!enqueueEvent(buildEvent(syncUser, scopeAccountId, accountName, item, 'first_watch', eventTs))) break
            }
            if (!enqueueSnapshot(buildSnapshot(syncUser, scopeAccountId, itemId, item, mtime), null)) break
            continue
        }

        const snapMtime = Number(snap.mtime ?? 0)
        if (shouldPreserveSnapshotEpisode(itemId, item, snap, mtime, snapMtime)) {
            if (!enqueueEvent(buildEvent(syncUser, scopeAccountId, accountName, snapshotToItem(itemId, snap, item), 'snapshot_watch', snapMtime))) break
        }

        let snapshotMtime = mtime
        if (mtime > snapMtime && hasWatchStateChange({ ...item, video_id: videoId }, snap, syncUser, scopeAccountId)) {
            if (isPlaybackChange({ ...item, video_id: videoId }, snap, snapMtime, syncUser, scopeAccountId)) {
                let marked
                if (item.type === 'movie' && snap.time_watched != null && snap.overall_time_watched != null) {
                    const played = asNumber(item.timeWatched) > asNumber(snap.time_watched)
                        || asNumber(item.overallTimeWatched) > asNumber(snap.overall_time_watched)
                    marked = !played && (asNumber(item.watched) > 0 || asNumber(item.timesWatched) > 0)
                }
                if (!enqueueEvent(buildEvent(syncUser, scopeAccountId, accountName, item, 'watch_progress', mtime, marked))) break
            } else {
                // Not a play: keep the last real watch time so a later episode change does
                // not preserve this write as a watch.
                snapshotMtime = snapMtime
            }
        }

        if (!enqueueSnapshot(buildSnapshot(syncUser, scopeAccountId, itemId, item, snapshotMtime), snap)) break
    }

    if (complete) {
        for (const [itemId] of snapMap) {
            if (!seenItemIds.has(itemId)) snapshotsToDelete.push({ syncUser, accountId: scopeAccountId, itemId })
        }
    }

    // Nothing to persist: skip the write lock and transaction entirely so an idle
    // account never takes the advisory lock an Autopilot edit may want.
    if (events.length === 0 && snapshots.length === 0 && snapshotsToDelete.length === 0) {
        if (complete) {
            setCachedLibraryHash(hashKey, libraryHash)
            setAccountMetaState(hashKey, libraryMetaSignature(library), credentialHash)
        }
        trace('activity', 'scanAccount.complete', { accountId, connectionId, libraryItems: library.length, eventsWritten: 0, snapshotWrites: 0, snapshotDeletes: 0, complete, reason: 'no-writes', timing: Date.now() - scanStart })
        return { eventsWritten: 0, snapshotWrites: 0, snapshotDeletes: 0, skippedByHash: false, complete }
    }

    const written = await withAccountWriteLock(syncUser, [accountId], (conn) => conn.tx(async (tx) => {
        if (await accountGone(tx, syncUser, accountId)) return null
        const ew = await batchInsertEvents(events, tx)
        const sw = await batchUpsertSnapshots(snapshots, tx)
        const sd = await deleteSnapshots(snapshotsToDelete, tx)
        return [ew, sw, sd]
    }))
    if (!written) {
        trace('activity', 'scanAccount.complete', { accountId, connectionId, libraryItems: library.length, skipped: true, reason: 'account-deleted', timing: Date.now() - scanStart })
        return { eventsWritten: 0, snapshotWrites: 0, snapshotDeletes: 0, skippedByHash: true, complete: true, failed: false }
    }
    const [eventsWritten, snapshotWrites, snapshotDeletes] = written

    if (complete) {
        setCachedLibraryHash(hashKey, libraryHash)
        setAccountMetaState(hashKey, libraryMetaSignature(library), credentialHash)
    }

    trace('activity', 'scanAccount.complete', { accountId, connectionId, libraryItems: library.length, eventsWritten, snapshotWrites, snapshotDeletes, complete, timing: Date.now() - scanStart })
    return { eventsWritten, snapshotWrites, snapshotDeletes, skippedByHash: false, complete }
}

async function runActivityCycle(fastify) {
    if (isScanning) {
        trace('activity', 'runActivityCycle.skipped', { reason: 'scan_in_progress' })
        return { skipped: true, reason: 'scan_in_progress' }
    }
    if (!ACTIVITY_ENGINE_ENABLED) {
        trace('activity', 'runActivityCycle.skipped', { reason: 'activity_engine_disabled' })
        return { skipped: true, reason: 'activity_engine_disabled' }
    }

    const cycleStart = Date.now()
    trace('activity', 'runActivityCycle.start', {})

    isScanning = true
    const startTime = Date.now()
    const deadline = startTime + ACTIVITY_CYCLE_BUDGET_MS
    const summary = {
        skipped: false,
        accountsScanned: 0,
        accountsSkippedByHash: 0,
        accountsSkippedByMeta: 0,
        accountsSkippedByBreaker: 0,
        eventsWritten: 0,
        snapshotWrites: 0,
        snapshotDeletes: 0,
        budgetExhausted: false,
    }

    try {
        const cycleCredentials = await getAccountsForCycle()
        if (cycleCredentials.length === 0) return summary

        if (!nonStremioSkipWarned) {
            const nonStremio = await db.query(
                "SELECT 1 FROM server_credentials WHERE credential_type IS NOT NULL AND credential_type != 'stremio' LIMIT 1"
            ).catch(() => [])
            if (nonStremio.length > 0) {
                nonStremioSkipWarned = true
                fastify.log.warn({ category: 'Activity' }, 'Non-Stremio accounts (Nuvio/Hydra) are present but not tracked by the activity scanner; only Stremio credentials are scanned.')
            }
        }

        // Skip accounts with repeated fetch failures until their backoff expires. The
        // breaker key carries the connection id: a failing secondary login backs off
        // itself without silencing the canonical login's scans (and vice versa).
        const eligibleCreds = []
        for (const cred of cycleCredentials) {
            const breakerKey = JSON.stringify([cred.sync_user, cred.account_id, cred.connection_id ?? null])
            const breakerState = fetchBreaker.shouldSkip(breakerKey)
            if (breakerState?.skip) {
                summary.accountsSkippedByBreaker++
                trace('activity', 'cycle.breaker-skip', { accountId: cred.account_id, connectionId: cred.connection_id ?? null, failures: breakerState.failures })
                continue
            }
            eligibleCreds.push(cred)
        }

        const scanSummary = await runBudgetedScan({
            items: eligibleCreds,
            concurrency: ACTIVITY_SCAN_CONCURRENCY,
            deadline,
            maxEvents: ACTIVITY_MAX_EVENTS_PER_CYCLE,
            maxSnapshots: ACTIVITY_MAX_SNAPSHOT_WRITES_PER_CYCLE,
            scanItem: async (cred, limits) => {
                const authKey = decrypt(cred.auth_key, FALLBACK_KEYS)
                if (!authKey) return null
                try {
                    const result = await scanAccount(cred.sync_user, cred.account_id, cred.account_name, authKey, {
                        deadline: limits.deadline,
                        maxEvents: limits.maxEvents,
                        maxSnapshots: limits.maxSnapshots,
                        claimEvents: limits.claimEvents,
                        claimSnapshots: limits.claimSnapshots,
                    }, fastify.log, cred.connection_id ?? null)
                    const breakerKey = JSON.stringify([cred.sync_user, cred.account_id, cred.connection_id ?? null])
                    if (result.failed) fetchBreaker.recordFailure(breakerKey)
                    else if (result.failed !== false) fetchBreaker.recordSuccess(breakerKey)
                    if (result.skippedByMeta) summary.accountsSkippedByMeta++
                    else if (result.skippedByHash) summary.accountsSkippedByHash++
                    return result
                } catch (err) {
                    // Only platform fetch failures affect the breaker.
                    fastify.log.warn({ category: 'Activity' }, `Scan failed for account ${cred.account_id}${cred.connection_id ? ` (connection ${cred.connection_id})` : ''}: ${err.message}`)
                    return null
                }
            },
        })

        summary.accountsScanned = scanSummary.scanned
        summary.eventsWritten = scanSummary.eventsWritten
        summary.snapshotWrites = scanSummary.snapshotWrites
        summary.snapshotDeletes = scanSummary.snapshotDeletes
        summary.budgetExhausted = scanSummary.budgetExhausted

        fastify.log.info(
            { category: 'Activity' },
            `Activity scan complete: ${summary.accountsScanned} accounts scanned (${summary.accountsSkippedByHash} hash-skipped, ${summary.accountsSkippedByMeta} meta-skipped, ${summary.accountsSkippedByBreaker} breaker-skipped), ${summary.eventsWritten} events, ${summary.snapshotWrites} snapshot writes, ${summary.snapshotDeletes} snapshot deletes in ${Date.now() - startTime}ms${summary.budgetExhausted ? ' (budget exhausted)' : ''}`
        )
        trace('activity', 'runActivityCycle.complete', { accountsScanned: summary.accountsScanned, accountsSkippedByHash: summary.accountsSkippedByHash, accountsSkippedByBreaker: summary.accountsSkippedByBreaker, eventsWritten: summary.eventsWritten, snapshotWrites: summary.snapshotWrites, snapshotDeletes: summary.snapshotDeletes, budgetExhausted: summary.budgetExhausted, timing: Date.now() - cycleStart })

        lastCycle = { ...summary, startedAt: cycleStart, durationMs: Date.now() - cycleStart }
        return summary
    } catch (err) {
        lastCycle = { ...summary, error: 'scan_failed', startedAt: cycleStart, durationMs: Date.now() - cycleStart }
        fastify.log.error({ category: 'Activity' }, `Activity scan error: ${err.message}`)
        trace('activity', 'runActivityCycle.error', { error: err.message, timing: Date.now() - cycleStart })
        return { ...summary, error: 'scan_failed' }
    } finally {
        isScanning = false
    }
}

function jitteredDelay(baseDelay) {
    if (ACTIVITY_SCAN_JITTER_MS <= 0) return baseDelay
    return baseDelay + Math.floor(Math.random() * ACTIVITY_SCAN_JITTER_MS)
}

export function createActivityEngine(fastify) {
    const scheduleNext = (initial = false) => {
        if (!isStarted || !ACTIVITY_ENGINE_ENABLED) return
        const delay = jitteredDelay(initial ? ACTIVITY_INITIAL_DELAY_MS : ACTIVITY_SCAN_INTERVAL_MS)
        scanTimer = setTimeout(async () => {
            scanTimer = null
            await runActivityCycle(fastify)
            scheduleNext(false)
        }, delay)
    }

    return {
        start() {
            if (!ACTIVITY_ENGINE_ENABLED) {
                fastify.log.info({ category: 'Activity' }, 'Activity engine disabled. Set ACTIVITY_ENGINE_ENABLED=true to enable background polling.')
                return
            }
            if (isStarted) return
            isStarted = true
            scheduleNext(true)
            fastify.log.info({ category: 'Activity' }, `Activity engine started (interval: ${ACTIVITY_SCAN_INTERVAL_MS / 60000}min, jitter: ${ACTIVITY_SCAN_JITTER_MS / 1000}s)`)
        },
        stop() {
            isStarted = false
            if (scanTimer) {
                clearTimeout(scanTimer)
                scanTimer = null
            }
            fastify.log.info({ category: 'Activity' }, 'Activity engine stopped.')
        },
        async triggerScan() {
            if (!ACTIVITY_ENGINE_ENABLED) return { triggered: false, reason: 'activity_engine_disabled' }
            if (isScanning) return { triggered: false, reason: 'scan_in_progress' }
            const summary = await runActivityCycle(fastify)
            return { triggered: !summary.skipped, ...summary }
        },
        isRunning() {
            return isScanning
        },
        isEnabled() {
            return ACTIVITY_ENGINE_ENABLED
        },
        invalidateMetaState(syncUser, accountIds) {
            return invalidateAccountMetaState(syncUser, accountIds)
        },
        getStatus() {
            return { enabled: ACTIVITY_ENGINE_ENABLED, running: isScanning, started: isStarted, lastCycle: lastCycle ? { ...lastCycle } : null, breakerEntries: fetchBreaker.size() }
        },
        getConfig() {
            return {
                enabled: ACTIVITY_ENGINE_ENABLED,
                intervalMs: ACTIVITY_SCAN_INTERVAL_MS,
                jitterMs: ACTIVITY_SCAN_JITTER_MS,
                maxAccountsPerCycle: ACTIVITY_MAX_ACCOUNTS_PER_CYCLE,
                maxEventsPerCycle: ACTIVITY_MAX_EVENTS_PER_CYCLE,
                maxSnapshotWritesPerCycle: ACTIVITY_MAX_SNAPSHOT_WRITES_PER_CYCLE,
                fetchTimeoutMs: ACTIVITY_FETCH_TIMEOUT_MS,
                batchSize: ACTIVITY_BATCH_SIZE,
                scanConcurrency: ACTIVITY_SCAN_CONCURRENCY,
                breaker: {
                    threshold: ACTIVITY_BREAKER_THRESHOLD,
                    baseMs: ACTIVITY_BREAKER_BASE_MS,
                    maxMs: Math.max(ACTIVITY_BREAKER_MAX_MS, ACTIVITY_BREAKER_BASE_MS),
                },
                retention: 'permanent',
            }
        }
    }
}
