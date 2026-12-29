// Persistent SWR cache for resolved activity detail bundles.
// IDB-first with an in-memory mirror; the synchronous reader answers from the
// mirror so a modal can paint instantly after the first async IDB read.
import type { CinemetaMeta } from './cinemeta-cache.ts'

export const ACTIVITY_DETAIL_FRESH_TTL_MS = 24 * 60 * 60 * 1000
export const ACTIVITY_DETAIL_STALE_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const ACTIVITY_DETAIL_MAX_ENTRIES = 500

const DB_NAME = 'aiomanager-activity-detail-cache'
const STORE_NAME = 'details'
const DB_VERSION = 1

export interface ActivityDetailCacheValue {
    meta: CinemetaMeta
    bundle?: unknown
    sources?: { cinemeta: boolean; tmdb: boolean }
}

export interface CachedActivityDetail {
    value: ActivityDetailCacheValue
    status: 'fresh' | 'stale'
    fetchedAt: number
}

interface DetailRecord {
    key: string
    value: ActivityDetailCacheValue
    fetchedAt: number
    expiresAt: number
    staleUntil: number
}

const memory = new Map<string, DetailRecord>()
let dbPromise: Promise<IDBDatabase | null> | null = null

function comparableIdsFromDetailKey(key: string): { imdbId?: string; tmdbId?: number } {
    const parts = key.split(':')
    const expected: { imdbId?: string; tmdbId?: number } = {}
    const imdb = parts.find(part => /^tt\d+$/i.test(part))
    if (imdb) expected.imdbId = imdb.toLowerCase()
    const tmdbIndex = parts.findIndex(part => part === 'tmdb')
    if (tmdbIndex >= 0 && parts[tmdbIndex + 1] && /^\d+$/.test(parts[tmdbIndex + 1])) {
        expected.tmdbId = Number(parts[tmdbIndex + 1])
    }
    return expected
}

function normalizedImdbId(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined
    const match = value.trim().match(/^(tt\d+)$/i)
    return match ? match[1].toLowerCase() : undefined
}

function normalizedTmdbId(value: unknown): number | undefined {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.trunc(value)
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim())
    return undefined
}

/** True when cached meta carries a comparable provider id that disagrees with the key it sits under. */
export function detailMetaIdentityMismatch(key: string, value: unknown): boolean {
    if (!value || typeof value !== 'object') return false
    const expected = comparableIdsFromDetailKey(key)
    if (!expected.imdbId && expected.tmdbId === undefined) return false
    const record = value as ActivityDetailCacheValue & { bundle?: { imdbId?: unknown; tmdbId?: unknown; id?: unknown }; meta?: CinemetaMeta & { imdbId?: unknown } }
    const meta = record.meta && typeof record.meta === 'object' ? record.meta : undefined
    const candidates: Array<{ imdbId?: string; tmdbId?: number }> = []
    // Every comparable provider id is its own candidate: a matching meta.id
    // must never mask a conflicting meta.imdbId or meta.tmdbId.
    if (meta) {
        candidates.push({ imdbId: normalizedImdbId(meta.id) })
        candidates.push({ imdbId: normalizedImdbId(meta.imdbId), tmdbId: normalizedTmdbId(meta.tmdbId) })
        const metaIdTmdbId = normalizedTmdbId(meta.id)
        if (metaIdTmdbId !== undefined) candidates.push({ tmdbId: metaIdTmdbId })
    }
    if (record.bundle) {
        candidates.push({ imdbId: normalizedImdbId(record.bundle.imdbId), tmdbId: normalizedTmdbId(record.bundle.tmdbId) })
        candidates.push({ imdbId: normalizedImdbId(record.bundle.id) })
        const bundleIdTmdbId = normalizedTmdbId(record.bundle.id)
        if (bundleIdTmdbId !== undefined) candidates.push({ tmdbId: bundleIdTmdbId })
    }
    return candidates.some(candidate =>
        (expected.imdbId !== undefined && candidate.imdbId !== undefined && candidate.imdbId !== expected.imdbId)
        || (expected.tmdbId !== undefined && candidate.tmdbId !== undefined && candidate.tmdbId !== expected.tmdbId))
}

export function isUsableCachedDetail(value: unknown): value is ActivityDetailCacheValue {
    if (!value || typeof value !== 'object') return false
    const meta = (value as ActivityDetailCacheValue).meta
    if (!meta || typeof meta !== 'object') return false
    const hasText = (v: unknown) => typeof v === 'string' && v.trim().length > 0
    return hasText(meta.name) || hasText(meta.description) || hasText(meta.poster) || hasText(meta.background)
        || hasText(meta.imdbRating) || hasText(meta.tmdbRating)
        || (Array.isArray(meta.cast) && meta.cast.length > 0)
}

export function buildActivityDetailKey(input: { itemId?: string; id?: string; type?: string } | string): string {
    const raw = typeof input === 'string' ? input : (input.itemId || input.id || '')
    const typeRaw = typeof input === 'string' ? '' : (input.type || '')
    const kind = typeRaw === 'series' || typeRaw === 'anime' || typeRaw === 'episode' || typeRaw === 'tv' ? 'series' : 'movie'
    const value = raw.trim()
    const imdb = value.match(/^(tt\d+)(?::\d+(?::\d+)?)?$/i)
    if (imdb) return `detail:${kind}:${imdb[1].toLowerCase()}`
    const tmdb = value.match(/^tmdb:(\d+)(?::\d+(?::\d+)?)?$/i)
    if (tmdb) return `detail:${kind}:tmdb:${tmdb[1]}`
    const bare = value.match(/^(\d+)$/)
    if (bare) return `detail:${kind}:tmdb:${bare[1]}`
    return `detail:${kind}:${value}`
}

function statusOf(record: DetailRecord, now = Date.now()): 'fresh' | 'stale' | 'miss' {
    if (now < record.expiresAt) return 'fresh'
    if (now < record.staleUntil) return 'stale'
    return 'miss'
}

function toCached(record: DetailRecord): CachedActivityDetail | null {
    const status = statusOf(record)
    if (status === 'miss' || !isUsableCachedDetail(record.value)) return null
    if (detailMetaIdentityMismatch(record.key, record.value)) return null
    return { value: record.value, status, fetchedAt: record.fetchedAt }
}

async function deleteDetailFromIdb(key: string): Promise<void> {
    try {
        const db = await openDb()
        if (!db) return
        await requestAsPromise(db.transaction(STORE_NAME, 'readwrite').objectStore(STORE_NAME).delete(key))
    } catch {
        invalidateDb()
    }
}

/** Evicts a poisoned entry from the memory mirror and IndexedDB so the next read refetches. */
export function evictDetailFromCache(key: string): void {
    memory.delete(key)
    void deleteDetailFromIdb(key)
}

/** Synchronous instant-paint read from the in-memory mirror (<10ms). */
export function getDetailFromCache(key: string): CachedActivityDetail | null {
    const record = memory.get(key)
    if (!record) return null
    if (detailMetaIdentityMismatch(key, record.value)) {
        evictDetailFromCache(key)
        return null
    }
    memory.delete(key)
    memory.set(key, record)
    return toCached(record)
}

function invalidateDb(): void { dbPromise = null }

function openDb(): Promise<IDBDatabase | null> {
    if (dbPromise) return dbPromise
    dbPromise = new Promise<IDBDatabase | null>(resolve => {
        if (typeof indexedDB === 'undefined') { resolve(null); return }
        try {
            const request = indexedDB.open(DB_NAME, DB_VERSION)
            request.onupgradeneeded = () => {
                const db = request.result
                if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME, { keyPath: 'key' })
            }
            request.onsuccess = () => {
                const db = request.result
                db.onclose = () => invalidateDb()
                db.onversionchange = () => { try { db.close() } catch { /* closing */ } invalidateDb() }
                resolve(db)
            }
            request.onerror = () => { invalidateDb(); resolve(null) }
            request.onblocked = () => { invalidateDb(); resolve(null) }
        } catch {
            invalidateDb()
            resolve(null)
        }
    })
    return dbPromise
}

function requestAsPromise<T>(request: IDBRequest<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error ?? new Error('IDB request failed'))
    })
}

function txAsPromise(tx: IDBTransaction): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error ?? new Error('IDB transaction failed'))
        tx.onabort = () => reject(tx.error ?? new Error('IDB transaction aborted'))
    })
}

/** Async IDB read; populates the synchronous mirror. Falls back to memory when IDB is unavailable. */
export async function getActivityDetailCached(key: string): Promise<CachedActivityDetail | null> {
    const memHit = getDetailFromCache(key)
    if (memHit) return memHit
    try {
        const db = await openDb()
        if (!db) return null
        const record = await requestAsPromise(
            db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).get(key) as IDBRequest<DetailRecord | undefined>,
        )
        if (!record) return null
        if (detailMetaIdentityMismatch(key, record.value)) {
            evictDetailFromCache(key)
            return null
        }
        const cached = toCached(record)
        if (!cached) {
            memory.delete(key)
            return null
        }
        memory.set(key, record)
        while (memory.size > ACTIVITY_DETAIL_MAX_ENTRIES) {
            const oldest = memory.keys().next().value
            if (oldest === undefined) break
            memory.delete(oldest)
        }
        return cached
    } catch {
        invalidateDb()
        return null
    }
}

/** Stores a usable detail; empty or failed results never overwrite a good entry. */
export async function putDetailToCache(key: string, value: ActivityDetailCacheValue, now = Date.now()): Promise<boolean> {
    if (!key || !isUsableCachedDetail(value)) return false
    if (detailMetaIdentityMismatch(key, value)) {
        evictDetailFromCache(key)
        return false
    }
    const record: DetailRecord = {
        key,
        value,
        fetchedAt: now,
        expiresAt: now + ACTIVITY_DETAIL_FRESH_TTL_MS,
        staleUntil: now + ACTIVITY_DETAIL_STALE_TTL_MS,
    }
    memory.delete(key)
    memory.set(key, record)
    while (memory.size > ACTIVITY_DETAIL_MAX_ENTRIES) {
        const oldest = memory.keys().next().value
        if (oldest === undefined) break
        memory.delete(oldest)
    }
    try {
        const db = await openDb()
        if (!db) return true
        const tx = db.transaction(STORE_NAME, 'readwrite')
        const store = tx.objectStore(STORE_NAME)
        store.put(record)
        const all = await requestAsPromise(store.getAll() as IDBRequest<DetailRecord[]>)
        const live = all.filter(r => r && r.staleUntil > now).sort((a, b) => a.fetchedAt - b.fetchedAt)
        for (const stale of all) {
            if (stale && stale.staleUntil <= now && stale.key !== key) store.delete(stale.key)
        }
        const excess = live.length - ACTIVITY_DETAIL_MAX_ENTRIES
        for (let i = 0; i < excess; i++) {
            if (live[i].key !== key) store.delete(live[i].key)
        }
        await txAsPromise(tx)
    } catch {
        invalidateDb()
        /* memory mirror still holds the entry */
    }
    return true
}

export async function clearActivityDetailCache(): Promise<void> {
    memory.clear()
    try {
        const db = await openDb()
        if (!db) return
        await requestAsPromise(db.transaction(STORE_NAME, 'readwrite').objectStore(STORE_NAME).clear())
    } catch {
        invalidateDb()
    }
}

/** Test seam: resets the in-memory mirror without touching IDB availability. */
export function clearActivityDetailMemoryForTest(): void {
    memory.clear()
    dbPromise = null
}
