// Unified fast detail resolver: IDB SWR first, then the server SWR endpoint.
// Hover/focus intent is debounced (~120ms), deduped in-flight, capped in
// concurrency, and skipped on Save-Data connections.
import type { CinemetaMeta } from './cinemeta-cache.ts'
import {
    buildActivityDetailKey,
    getActivityDetailCached,
    getDetailFromCache,
    isUsableCachedDetail,
    putDetailToCache,
    type CachedActivityDetail,
} from './activity-detail-cache.ts'
import { authedFetch } from '@/api/metadata/adapters/shared-fetch'

export const HOVER_INTENT_DELAY_MS = 120
export const MAX_PREFETCH_CONCURRENCY = 3

export interface ActivityDetailBundle {
    type?: string
    title?: string
    year?: number | null
    overview?: string
    genres?: string[]
    runtime?: string | null
    poster?: string | null
    backdrop?: string | null
    certification?: string | null
    studio?: string[]
    networks?: string[]
    imdbId?: string | null
    tmdbId?: number | null
    malId?: number | null
    ratings?: {
        imdb?: number | null
        tmdb?: number | null
        rottenTomatoes?: number | string | null
        metacritic?: number | null
        letterboxd?: { score?: number | null; votes?: number | null }
    }
    trailer?: { key: string; name?: string; site?: string; url?: string } | null
    nextEpisode?: { season?: number | null; episode?: number | null; name?: string; airDate?: string | null } | null
    cast?: Array<{ name: string; character?: string; profilePath?: string | null; id?: number | null }>
    directors?: string[]
    creators?: string[]
    externalLinks?: Record<string, string | null>
}

export interface PrefetchItem {
    itemId: string
    type?: string
    name?: string
    title?: string
    year?: number
    tmdbId?: number
}

export function prefetchKeyFor(item: PrefetchItem): string {
    return buildActivityDetailKey({ itemId: item.itemId, type: item.type })
}

export function shouldSkipPrefetch(connection: { saveData?: boolean } | undefined): boolean {
    return !!connection?.saveData
}

function defaultConnection(): { saveData?: boolean } | undefined {
    if (typeof navigator === 'undefined') return undefined
    return (navigator as Navigator & { connection?: { saveData?: boolean } }).connection
}

export function bundleToCinemetaMeta(bundle: ActivityDetailBundle | null | undefined): CinemetaMeta | null {
    if (!bundle || typeof bundle !== 'object') return null
    const meta: CinemetaMeta = {
        name: bundle.title || undefined,
        description: bundle.overview || undefined,
        poster: bundle.poster || undefined,
        background: bundle.backdrop || undefined,
        genre: Array.isArray(bundle.genres) && bundle.genres.length ? bundle.genres.join(', ') : undefined,
        runtime: bundle.runtime || undefined,
        year: bundle.year ? String(bundle.year) : undefined,
        certification: bundle.certification || undefined,
        networks: Array.isArray(bundle.networks) && bundle.networks.length ? bundle.networks : undefined,
        productionCompanies: Array.isArray(bundle.studio) && bundle.studio.length ? bundle.studio : undefined,
        imdbRating: bundle.ratings?.imdb != null ? String(bundle.ratings.imdb) : undefined,
        tmdbId: bundle.tmdbId ?? undefined,
        cast: Array.isArray(bundle.cast) ? bundle.cast.map(c => ({ name: c.name, character: c.character, photo: c.profilePath || undefined })) : undefined,
        director: Array.isArray(bundle.directors) && bundle.directors.length ? bundle.directors : undefined,
        trailers: bundle.trailer?.key ? [{ source: bundle.trailer.key, type: 'Trailer' }] : undefined,
        videoList: bundle.trailer?.key ? [{ key: bundle.trailer.key, name: bundle.trailer.name || 'Trailer', type: 'Trailer' }] : undefined,
    }
    return isUsableCachedDetail({ meta }) ? meta : null
}

export type ServerDetailFetcher = (item: PrefetchItem, opts: { fresh?: boolean; signal?: AbortSignal }) => Promise<ActivityDetailBundle | null>

export async function fetchServerActivityDetail(
    item: PrefetchItem,
    opts: { fresh?: boolean; signal?: AbortSignal } = {},
): Promise<ActivityDetailBundle | null> {
    const type = item.type === 'series' || item.type === 'anime' || item.type === 'episode' || item.type === 'tv' ? 'series' : 'movie'
    const params = new URLSearchParams({ type, id: item.itemId })
    const title = item.name || item.title
    if (title) params.set('title', title)
    if (item.year) params.set('year', String(item.year))
    if (opts.fresh) params.set('fresh', '1')
    try {
        const res = await authedFetch(`/api/metadata/detail?${params.toString()}`, { signal: opts.signal })
        if (!res.ok) return null
        const body = await res.json()
        const data = (body?.data ?? body) as ActivityDetailBundle | null
        return data && bundleToCinemetaMeta(data) ? data : null
    } catch {
        return null
    }
}

const inFlight = new Map<string, Promise<CachedActivityDetail | null>>()
let activeCount = 0
const waitQueue: Array<() => void> = []

async function acquireSlot(): Promise<void> {
    if (activeCount < MAX_PREFETCH_CONCURRENCY) { activeCount++; return }
    await new Promise<void>(resolve => waitQueue.push(resolve))
    activeCount++
}

function releaseSlot(): void {
    activeCount--
    const next = waitQueue.shift()
    if (next) next()
}

export interface PrefetchActivityDetailOptions {
    fresh?: boolean
    signal?: AbortSignal
    fetchDetail?: ServerDetailFetcher
    connection?: () => { saveData?: boolean } | undefined
}

/**
 * Resolves a detail bundle into the IDB SWR cache. Fresh cache hits return
 * without network; stale hits revalidate in the same call but the caller can
 * paint the stale entry first via getDetailFromCache. Failures preserve any
 * existing cached entry.
 */
export function prefetchActivityDetail(item: PrefetchItem, opts: PrefetchActivityDetailOptions = {}): Promise<CachedActivityDetail | null> {
    const key = prefetchKeyFor(item)
    const existing = inFlight.get(key)
    if (existing) return existing
    const connection = opts.connection ? opts.connection() : defaultConnection()
    if (!opts.fresh && shouldSkipPrefetch(connection)) {
        return Promise.resolve(getDetailFromCache(key))
    }
    const promise = (async (): Promise<CachedActivityDetail | null> => {
        await acquireSlot()
        try {
            const cached = await getActivityDetailCached(key)
            if (cached && cached.status === 'fresh' && !opts.fresh) return cached
            const fetcher = opts.fetchDetail ?? fetchServerActivityDetail
            const bundle = await fetcher(item, { fresh: opts.fresh, signal: opts.signal }).catch(() => null)
            const meta = bundleToCinemetaMeta(bundle)
            if (meta && bundle) {
                await putDetailToCache(key, { meta, bundle })
                return getDetailFromCache(key)
            }
            return cached
        } finally {
            releaseSlot()
        }
    })()
    inFlight.set(key, promise)
    void promise.then(() => { if (inFlight.get(key) === promise) inFlight.delete(key) }, () => { if (inFlight.get(key) === promise) inFlight.delete(key) })
    return promise
}

const hoverTimers = new Map<string, ReturnType<typeof setTimeout>>()

/** Arms the ~120ms hover-intent timer; cancel before it fires to abort the prefetch. */
export function scheduleHoverPrefetch(
    item: PrefetchItem,
    opts: { delayMs?: number; run?: () => unknown; setTimer?: typeof setTimeout; clearTimer?: typeof clearTimeout } = {},
): () => void {
    const key = prefetchKeyFor(item)
    cancelHoverPrefetch(key)
    const setTimer = opts.setTimer ?? setTimeout
    const timer = setTimer(() => {
        hoverTimers.delete(key)
        try { void Promise.resolve(opts.run ? opts.run() : prefetchActivityDetail(item)).catch(() => {}) } catch { /* best effort */ }
    }, opts.delayMs ?? HOVER_INTENT_DELAY_MS)
    hoverTimers.set(key, timer)
    return () => cancelHoverPrefetch(key)
}

export function cancelHoverPrefetch(keyOrItem: string | PrefetchItem): void {
    const key = typeof keyOrItem === 'string' ? keyOrItem : prefetchKeyFor(keyOrItem)
    const timer = hoverTimers.get(key)
    if (timer !== undefined) {
        clearTimeout(timer)
        hoverTimers.delete(key)
    }
}

export { getDetailFromCache }
