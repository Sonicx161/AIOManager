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

// Same trailing-year split as activity-artwork.splitTitleAndYear, inlined so
// this module keeps its single cache-module dependency surface.
function splitPrefetchTitle(raw: string, explicitYear?: number): { title: string; year?: number } {
    const valid = (v?: number) => typeof v === 'number' && Number.isInteger(v) && v >= 1888 && v <= 2100 ? v : undefined
    const explicit = valid(explicitYear)
    const match = /\s*\((\d{4})\)\s*$/.exec(raw)
    if (match) {
        const parsed = valid(Number.parseInt(match[1], 10))
        const stripped = raw.slice(0, match.index).trim()
        if (parsed !== undefined && stripped) return { title: stripped, year: explicit ?? parsed }
    }
    return explicit !== undefined ? { title: raw, year: explicit } : { title: raw }
}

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
    sources?: { cinemeta: boolean; tmdb: boolean }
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
        id: bundle.imdbId ?? undefined,
        imdbId: bundle.imdbId ?? undefined,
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
        tmdbRating: typeof bundle.ratings?.tmdb === 'number' && Number.isFinite(bundle.ratings.tmdb) && bundle.ratings.tmdb > 0
            ? bundle.ratings.tmdb.toFixed(1)
            : undefined,
        tmdbId: bundle.tmdbId ?? undefined,
        cast: Array.isArray(bundle.cast) ? bundle.cast.map(c => ({ name: c.name, character: c.character, photo: c.profilePath || undefined })) : undefined,
        director: Array.isArray(bundle.directors) && bundle.directors.length ? bundle.directors : undefined,
        trailers: bundle.trailer?.key ? [{ source: bundle.trailer.key, type: 'Trailer' }] : undefined,
        videoList: bundle.trailer?.key ? [{ key: bundle.trailer.key, name: bundle.trailer.name || 'Trailer', type: 'Trailer' }] : undefined,
    }
    // A bare name-only bundle is a stub, not detail: it must never poison the
    // modal cache or short-circuit the live TMDB/Cinemeta paths. A rating
    // alone (IMDb or TMDB) is substantive, matching the server bundle check.
    return hasUsableDetailMeta(meta) && isUsableCachedDetail({ meta }) ? meta : null
}

// Inline copy of activity-detail-metadata.hasUsableDetailMeta so this module
// keeps its single cache-module dependency surface (the server test harness
// loads it stripped with only the cache import rewritten).
function hasUsableDetailMeta(meta: Partial<CinemetaMeta> | null | undefined): boolean {
    if (!meta) return false
    const hasText = (value: unknown) => typeof value === 'string' && value.trim().length > 0
    return hasText(meta.description) || hasText(meta.poster) || hasText(meta.background) || hasText(meta.imdbRating) || hasText(meta.tmdbRating)
        || (Array.isArray(meta.cast) && meta.cast.length > 0)
}

export type ServerDetailFetcher = (item: PrefetchItem, opts: { fresh?: boolean; signal?: AbortSignal }) => Promise<ActivityDetailBundle | null>

export async function fetchServerActivityDetail(
    item: PrefetchItem,
    opts: { fresh?: boolean; signal?: AbortSignal } = {},
): Promise<ActivityDetailBundle | null> {
    const type = item.type === 'series' || item.type === 'anime' || item.type === 'episode' || item.type === 'tv' ? 'series' : 'movie'
    const params = new URLSearchParams({ type, id: item.itemId })
    const split = splitPrefetchTitle(item.name || item.title || '', item.year)
    if (split.title) params.set('title', split.title)
    if (split.year) params.set('year', String(split.year))
    if (opts.fresh) params.set('fresh', '1')
    try {
        const res = await authedFetch(`/api/metadata/detail?${params.toString()}`, { signal: opts.signal })
        if (!res.ok) return null
        const body = await res.json()
        const data = (body?.data ?? body) as ActivityDetailBundle | null
        const converted = bundleToCinemetaMeta(data)
        if (!data || !converted) return null
        // Identity validation lives in the cache layer: putDetailToCache rejects
        // (and evicts) a bundle whose comparable provider ids disagree with the
        // key it would be stored under, so a mismatched upstream answer is
        // never painted from cache or persisted.
        if (typeof item.tmdbId === 'number' && data.tmdbId != null && data.tmdbId !== item.tmdbId) return null
        return data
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
        const cached = getDetailFromCache(key)
        return Promise.resolve(cached && hasUsableDetailMeta(cached.value.meta) ? cached : null)
    }
    const promise = (async (): Promise<CachedActivityDetail | null> => {
        await acquireSlot()
        try {
            const cached = await getActivityDetailCached(key)
            // A legacy name-only stub is not fresh detail: never short-circuit
            // on it. Fall through to the server so live paths can recover;
            // only a substantive cached entry may be served from cache alone.
            const cachedUsable = cached && hasUsableDetailMeta(cached.value.meta) ? cached : null
            if (cachedUsable && cachedUsable.status === 'fresh' && !opts.fresh) return cachedUsable
            const fetcher = opts.fetchDetail ?? fetchServerActivityDetail
            const bundle = await fetcher(item, { fresh: opts.fresh, signal: opts.signal }).catch(() => null)
            const meta = bundleToCinemetaMeta(bundle)
            if (meta && bundle) {
                const sources = bundle.sources && (typeof bundle.sources.cinemeta === 'boolean' || typeof bundle.sources.tmdb === 'boolean')
                    ? { cinemeta: bundle.sources.cinemeta === true, tmdb: bundle.sources.tmdb === true }
                    : undefined
                const stored = await putDetailToCache(key, { meta, bundle, sources })
                if (!stored) return null
                return getDetailFromCache(key)
            }
            return cachedUsable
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
