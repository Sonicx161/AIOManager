import db from '../db.js'

export const METADATA_SWR_MAX_ROWS = 5000
export const DETAIL_FRESH_TTL_MS = 24 * 60 * 60 * 1000
export const DETAIL_STALE_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const REVIEWS_FRESH_TTL_MS = 6 * 60 * 60 * 1000
export const REVIEWS_STALE_TTL_MS = 7 * 24 * 60 * 60 * 1000

const inFlight = new Map()

export function isUsableSwrPayload(payload) {
    if (payload === null || payload === undefined) return false
    if (typeof payload === 'string') {
        const trimmed = payload.trim()
        if (!trimmed) return false
        try { return isUsableSwrPayload(JSON.parse(trimmed)) } catch { return true }
    }
    if (Array.isArray(payload)) return payload.length > 0
    if (typeof payload === 'object') {
        if (payload.error) return false
        if (payload.ok === false) return false
        return Object.keys(payload).length > 0
    }
    return true
}

function parsePayload(raw) {
    if (typeof raw !== 'string') return raw ?? null
    try { return JSON.parse(raw) } catch { return null }
}

function normalizeRow(row, now) {
    if (!row) return { status: 'miss', payload: null, fetchedAt: null }
    const payload = parsePayload(row.payload_json)
    if (!isUsableSwrPayload(payload)) return { status: 'miss', payload: null, fetchedAt: Number(row.fetched_at) || null }
    const fetchedAt = Number(row.fetched_at) || null
    if (now < Number(row.expires_at)) return { status: 'fresh', payload, fetchedAt }
    if (now < Number(row.stale_until)) return { status: 'stale', payload, fetchedAt }
    return { status: 'miss', payload: null, fetchedAt, expired: true }
}

export function createMetadataSwrCache(database = db, { maxRows = METADATA_SWR_MAX_ROWS, now = () => Date.now() } = {}) {
    async function getCached(key, at = now()) {
        if (!key) return { status: 'miss', payload: null, fetchedAt: null }
        try {
            const row = await database.get(
                'SELECT payload_json, fetched_at, expires_at, stale_until, updated_at FROM metadata_detail_cache WHERE cache_key = $1',
                [key],
            )
            return normalizeRow(row, Number(at))
        } catch {
            return { status: 'miss', payload: null, fetchedAt: null }
        }
    }

    // Raw peek regardless of expiry: the last-resort payload for a failed fresh=1 refresh.
    async function peekCached(key) {
        if (!key) return null
        try {
            const row = await database.get(
                'SELECT payload_json, fetched_at, expires_at, stale_until, updated_at FROM metadata_detail_cache WHERE cache_key = $1',
                [key],
            )
            if (!row) return null
            const payload = parsePayload(row.payload_json)
            if (!isUsableSwrPayload(payload)) return null
            return { payload, fetchedAt: Number(row.fetched_at) || null }
        } catch {
            return null
        }
    }

    async function prune(at = now(), cap = maxRows) {
        const limit = Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : METADATA_SWR_MAX_ROWS
        try {
            await database.run('DELETE FROM metadata_detail_cache WHERE stale_until <= $1', [Number(at)])
        } catch { /* bounded best effort */ }
        try {
            const row = await database.get('SELECT COUNT(*) AS c FROM metadata_detail_cache')
            const excess = Number(row?.c || 0) - limit
            if (excess > 0) {
                const safeExcess = Math.floor(excess)
                if (database.type === 'postgres') {
                    await database.run(
                        `DELETE FROM metadata_detail_cache WHERE cache_key IN (SELECT cache_key FROM metadata_detail_cache ORDER BY updated_at ASC, cache_key ASC LIMIT ${safeExcess})`,
                    )
                } else {
                    await database.run(
                        `DELETE FROM metadata_detail_cache WHERE cache_key IN (SELECT cache_key FROM metadata_detail_cache ORDER BY updated_at ASC, cache_key ASC LIMIT ${safeExcess})`,
                    )
                }
            }
        } catch { /* bounded best effort */ }
    }

    async function setCached(key, kind, payload, { freshTtlMs = DETAIL_FRESH_TTL_MS, staleTtlMs = DETAIL_STALE_TTL_MS, at = now(), maxRows: cap } = {}) {
        // Invariant: never overwrite a valid cached payload with an empty/error response.
        if (!key || !isUsableSwrPayload(payload)) return false
        const stamp = Number(at)
        const expiresAt = stamp + Math.max(0, Number(freshTtlMs) || 0)
        const staleUntil = stamp + Math.max(Number(freshTtlMs) || 0, Number(staleTtlMs) || 0)
        const json = typeof payload === 'string' ? payload : JSON.stringify(payload)
        try {
            if (database.type === 'postgres') {
                await database.run(
                    `INSERT INTO metadata_detail_cache (cache_key, kind, payload_json, fetched_at, expires_at, stale_until, updated_at)
                     VALUES ($1, $2, $3, $4, $5, $6, $7)
                     ON CONFLICT (cache_key) DO UPDATE SET kind = EXCLUDED.kind, payload_json = EXCLUDED.payload_json,
                       fetched_at = EXCLUDED.fetched_at, expires_at = EXCLUDED.expires_at,
                       stale_until = EXCLUDED.stale_until, updated_at = EXCLUDED.updated_at`,
                    [key, kind, json, stamp, expiresAt, staleUntil, stamp],
                )
            } else {
                await database.run(
                    `INSERT INTO metadata_detail_cache (cache_key, kind, payload_json, fetched_at, expires_at, stale_until, updated_at)
                     VALUES ($1, $2, $3, $4, $5, $6, $7)
                     ON CONFLICT(cache_key) DO UPDATE SET kind = excluded.kind, payload_json = excluded.payload_json,
                       fetched_at = excluded.fetched_at, expires_at = excluded.expires_at,
                       stale_until = excluded.stale_until, updated_at = excluded.updated_at`,
                    [key, kind, json, stamp, expiresAt, staleUntil, stamp],
                )
            }
        } catch {
            return false
        }
        await prune(stamp, cap)
        return true
    }

    async function runCoalesced(key, fn) {
        const existing = inFlight.get(key)
        if (existing) return existing
        const promise = (async () => fn())()
        inFlight.set(key, promise)
        try {
            return await promise
        } finally {
            if (inFlight.get(key) === promise) inFlight.delete(key)
        }
    }

    // Fire-and-forget background refresh: deduped in-flight, never an unhandled rejection.
    function refreshInBackground(key, fn) {
        if (inFlight.has(key)) return false
        const promise = runCoalesced(key, fn).catch(() => {})
        void promise
        return true
    }

    return { getCached, peekCached, setCached, prune, runCoalesced, refreshInBackground, inFlight }
}

const defaultCache = createMetadataSwrCache()
export const getCached = defaultCache.getCached
export const peekCached = defaultCache.peekCached
export const setCached = defaultCache.setCached
export const pruneMetadataSwrCache = defaultCache.prune
export const runCoalesced = defaultCache.runCoalesced
export const refreshInBackground = defaultCache.refreshInBackground
export const metadataSwrCache = defaultCache
export default defaultCache
