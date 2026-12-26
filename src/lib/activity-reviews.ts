// Typed multi-source reviews fetch with memory + IDB caching. Phase 2 UI
// wiring consumes this helper; the server endpoint owns SWR for upstreams.
import { authedFetch } from '@/api/metadata/adapters/shared-fetch'

export type ReviewSource = 'tmdb' | 'trakt' | 'mal' | 'anilist'

export interface NormalizedReview {
    id: string
    source: ReviewSource
    author: string
    avatarUrl: string | null
    rating: number | null
    createdAt: string
    text: string
    spoiler: boolean
    likes: number | null
    url: string | null
}

export interface ActivityReviewsResult {
    ok: boolean
    cached?: string
    stale?: boolean
    refreshFailed?: boolean
    sources: Record<ReviewSource, string>
    links: { letterboxd: string | null; reddit: string | null }
    reviews: NormalizedReview[]
}

export interface FetchActivityReviewsParams {
    type: 'movie' | 'series'
    id: string
    tmdbId?: number | string
    malId?: number | string
    title?: string
    year?: number | string
    genres?: string[]
    anime?: boolean
    fresh?: boolean
}

export const ACTIVITY_REVIEWS_FRESH_MS = 6 * 60 * 60 * 1000
export const ACTIVITY_REVIEWS_STALE_MS = 7 * 24 * 60 * 60 * 1000
export const ACTIVITY_REVIEWS_MAX_ENTRIES = 200

const DB_NAME = 'aiomanager-activity-reviews'
const STORE_NAME = 'reviews'
const DB_VERSION = 1

interface ReviewsRecord {
    key: string
    value: ActivityReviewsResult
    fetchedAt: number
    staleUntil: number
}

const memory = new Map<string, ReviewsRecord>()
let dbPromise: Promise<IDBDatabase | null> | null = null

export function activityReviewsKey(params: FetchActivityReviewsParams): string {
    return `reviews:${params.type}:${params.id}:${params.tmdbId ?? ''}:${params.malId ?? ''}`
}

function isUsableReviews(value: unknown): value is ActivityReviewsResult {
    return !!value && typeof value === 'object' && Array.isArray((value as ActivityReviewsResult).reviews)
}

export function getCachedActivityReviews(params: FetchActivityReviewsParams, now = Date.now()): ActivityReviewsResult | null {
    const record = memory.get(activityReviewsKey(params))
    if (!record || now >= record.staleUntil) return null
    return record.value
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

async function readIdbReviews(key: string, now: number): Promise<ActivityReviewsResult | null> {
    try {
        const db = await openDb()
        if (!db) return null
        const record = await requestAsPromise(
            db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).get(key) as IDBRequest<ReviewsRecord | undefined>,
        )
        if (!record || now >= record.staleUntil || !isUsableReviews(record.value)) return null
        memory.set(key, record)
        return record.value
    } catch {
        invalidateDb()
        return null
    }
}

async function writeIdbReviews(record: ReviewsRecord): Promise<void> {
    try {
        const db = await openDb()
        if (!db) return
        const tx = db.transaction(STORE_NAME, 'readwrite')
        const store = tx.objectStore(STORE_NAME)
        store.put(record)
        const all = await requestAsPromise(store.getAll() as IDBRequest<ReviewsRecord[]>)
        const live = all.filter(r => r && r.staleUntil > record.fetchedAt).sort((a, b) => a.fetchedAt - b.fetchedAt)
        const excess = live.length - ACTIVITY_REVIEWS_MAX_ENTRIES
        for (let i = 0; i < excess; i++) store.delete(live[i].key)
        await txAsPromise(tx)
    } catch {
        invalidateDb()
    }
}

function rememberReviews(key: string, value: ActivityReviewsResult, now = Date.now()): ActivityReviewsResult {
    if (!isUsableReviews(value)) return value
    const record: ReviewsRecord = { key, value, fetchedAt: now, staleUntil: now + ACTIVITY_REVIEWS_STALE_MS }
    memory.delete(key)
    memory.set(key, record)
    while (memory.size > ACTIVITY_REVIEWS_MAX_ENTRIES) {
        const oldest = memory.keys().next().value
        if (oldest === undefined) break
        memory.delete(oldest)
    }
    void writeIdbReviews(record).catch(() => {})
    return value
}

export type ReviewsFetcher = (params: FetchActivityReviewsParams, signal?: AbortSignal) => Promise<ActivityReviewsResult | null>

export async function fetchActivityReviews(
    params: FetchActivityReviewsParams,
    opts: { signal?: AbortSignal; fetcher?: ReviewsFetcher } = {},
): Promise<ActivityReviewsResult | null> {
    const key = activityReviewsKey(params)
    const now = Date.now()
    if (!params.fresh) {
        const mem = memory.get(key)
        if (mem && now < mem.fetchedAt + ACTIVITY_REVIEWS_FRESH_MS) return mem.value
        const idb = await readIdbReviews(key, now)
        if (idb) {
            const rec = memory.get(key)
            if (rec && now < rec.fetchedAt + ACTIVITY_REVIEWS_FRESH_MS) return idb
            if (!params.fresh && !(rec && now >= rec.fetchedAt + ACTIVITY_REVIEWS_FRESH_MS)) return idb
        }
    }
    let result: ActivityReviewsResult | null = null
    if (opts.fetcher) {
        result = await opts.fetcher(params, opts.signal).catch(() => null)
    } else {
        const search = new URLSearchParams({ type: params.type, id: params.id })
        if (params.tmdbId != null) search.set('tmdbId', String(params.tmdbId))
        if (params.malId != null) search.set('malId', String(params.malId))
        if (params.title) search.set('title', params.title)
        if (params.year != null) search.set('year', String(params.year))
        if (params.genres && params.genres.length > 0) search.set('genres', params.genres.join(','))
        if (params.anime) search.set('anime', '1')
        if (params.fresh) search.set('fresh', '1')
        try {
            const res = await authedFetch(`/api/metadata/reviews?${search.toString()}`, { signal: opts.signal })
            if (!res.ok) return getCachedActivityReviews(params, now)
            result = await res.json() as ActivityReviewsResult
        } catch {
            return getCachedActivityReviews(params, now) || (await readIdbReviews(key, now))
        }
    }
    if (result && isUsableReviews(result) && result.ok !== false) {
        // A refreshed-but-empty answer never overwrites a cached non-empty one.
        const existing = memory.get(key)?.value
        if (result.reviews.length === 0 && existing && existing.reviews.length > 0 && !result.refreshFailed) {
            return existing
        }
        if (result.reviews.length === 0 && result.refreshFailed) return getCachedActivityReviews(params, now) || result
        return rememberReviews(key, result, now)
    }
    return getCachedActivityReviews(params, now) || (await readIdbReviews(key, now))
}

export function clearActivityReviewsForTest(): void {
    memory.clear()
    dbPromise = null
}
