import type {
    CandidateSource,
    CanonicalId,
    CanonicalItem,
    ContentType,
    Episode,
    MetadataSource,
    ProviderCapability,
} from '../types.ts'
import type { CinemetaMeta } from '@/lib/activity-utils'
import { TMDB_IMAGE_BASE_URL, tmdbBackdropUrl, tmdbCastPhotoUrl, tmdbEpisodeStillUrl, tmdbGalleryThumbUrl, tmdbImageUrl, tmdbPosterUrl } from '@/lib/tmdb-image'
import { getTmdbIdb, putTmdbIdb } from '@/lib/tmdb-idb-cache'
import { fetchWithTmdbRetry, isAbortError } from './tmdb-retry.ts'
import { dedupeVideoKeys, validYouTubeKey } from '@/lib/youtube-key'

const TMDB_PROVIDER_ID = 'tmdb'

const TMDB_CAPABILITIES: ReadonlySet<ProviderCapability> = new Set<ProviderCapability>([
    'recommendations',
    'similar',
    'details',
    'episodes',
])

const TMDB_GENRES: Readonly<Record<number, string>> = {
    28: 'Action',
    12: 'Adventure',
    16: 'Animation',
    35: 'Comedy',
    80: 'Crime',
    99: 'Documentary',
    18: 'Drama',
    10751: 'Family',
    14: 'Fantasy',
    36: 'History',
    27: 'Horror',
    10402: 'Music',
    9648: 'Mystery',
    10749: 'Romance',
    878: 'Science Fiction',
    10770: 'TV Movie',
    53: 'Thriller',
    10752: 'War',
    37: 'Western',
    10759: 'Action & Adventure',
    10762: 'Kids',
    10763: 'News',
    10764: 'Reality',
    10765: 'Sci-Fi & Fantasy',
    10766: 'Soap',
    10767: 'Talk',
    10768: 'War & Politics',
}

const GENRE_NAME_TO_ID: Readonly<Record<string, number>> = (() => {
    const map: Record<string, number> = {}
    for (const [id, name] of Object.entries(TMDB_GENRES)) {
        const key = name.toLowerCase()
        if (!(key in map)) map[key] = Number(id)
    }
    return map
})()

const TV_GENRE_IDS = new Set([10759, 16, 35, 80, 99, 18, 10751, 10762, 9648, 10763, 10764, 10765, 10766, 10767, 10768])

const MOVIE_GENRE_IDS = new Set([28, 12, 16, 35, 80, 99, 18, 10751, 14, 36, 27, 10402, 9648, 10749, 878, 10770, 53, 10752, 37])

function genreNamesToIds(names: string[], mediaType: TmdbMediaType): number[] {
    const allowed = mediaType === 'tv' ? TV_GENRE_IDS : MOVIE_GENRE_IDS
    const ids: number[] = []
    for (const name of names) {
        const id = GENRE_NAME_TO_ID[name.toLowerCase().trim()]
        if (typeof id === 'number' && allowed.has(id)) ids.push(id)
    }
    return ids
}

export async function* discoverByGenre(
    genres: string[],
    mediaType: TmdbMediaType,
    signal?: AbortSignal
): AsyncIterable<CanonicalItem> {
    const genreIds = genreNamesToIds(genres, mediaType)
    if (genreIds.length === 0) return
    const withGenres = genreIds.slice(0, 3).join(',')
    const basePath = `discover/${mediaType}?with_genres=${withGenres}&sort_by=popularity.desc&vote_count.gte=50`
    yield* iterPaged(basePath, mediaType, signal)
}

export const TMDB_IMAGE_BASE = TMDB_IMAGE_BASE_URL

export const TMDB_CACHE_TTL_MS = 12 * 60 * 1000
export const TMDB_SEASON_CACHE_TTL_MS = 10 * 60 * 1000
const TMDB_FIND_NEGATIVE_TTL_MS = 60 * 1000

export class TmdbLruCache<T> {
    private readonly entries = new Map<string, { value: T; expires: number }>()
    private readonly max: number
    private readonly ttlMs: number | ((value: T) => number)
    private readonly now: () => number
    constructor(max: number, ttlMs: number | ((value: T) => number), now: () => number = () => Date.now()) {
        this.max = max
        this.ttlMs = ttlMs
        this.now = now
    }
    get size(): number { return this.entries.size }
    get(key: string): T | undefined {
        const hit = this.entries.get(key)
        if (!hit) return undefined
        if (hit.expires <= this.now()) { this.entries.delete(key); return undefined }
        this.entries.delete(key)
        this.entries.set(key, hit)
        return hit.value
    }
    set(key: string, value: T): void {
        this.entries.delete(key)
        const ttl = typeof this.ttlMs === 'number' ? this.ttlMs : this.ttlMs(value)
        this.entries.set(key, { value, expires: this.now() + ttl })
        while (this.entries.size > this.max) {
            const oldest = this.entries.keys().next().value
            if (oldest === undefined) break
            this.entries.delete(oldest)
        }
    }
    delete(key: string): boolean { return this.entries.delete(key) }
    clear(): void { this.entries.clear() }
}

export function tmdbCacheKey(...parts: Array<string | number | null | undefined>): string {
    return parts.map(part => (part === null || part === undefined ? '' : String(part))).join(':')
}

const tmdbInflight = new Map<string, Promise<unknown>>()
const tmdbInflightGens = new Map<string, number>()
let tmdbCacheGen = 0

function tmdbAbortError(): DOMException {
    return new DOMException('Aborted', 'AbortError')
}

function isTmdbAbortError(err: unknown): boolean {
    return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError'
}

// A hung upstream metadata server must not stall the UI: every request gets a
// default deadline, still honoring the caller's own cancellation.
const TMDB_REQUEST_TIMEOUT_MS = 15_000

export function withRequestTimeout(signal?: AbortSignal, timeoutMs = TMDB_REQUEST_TIMEOUT_MS): AbortSignal {
    const timeout = AbortSignal.timeout(timeoutMs)
    if (!signal) return timeout
    return typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : signal
}

function withCallerAbort<T>(shared: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return shared
    if (signal.aborted) return Promise.reject(tmdbAbortError())
    return new Promise<T>((resolve, reject) => {
        const onAbort = (): void => reject(tmdbAbortError())
        signal.addEventListener('abort', onAbort, { once: true })
        void shared.then(
            value => { signal.removeEventListener('abort', onAbort); resolve(value) },
            err => { signal.removeEventListener('abort', onAbort); reject(err) },
        )
    })
}

async function withAbortSentinel<T>(call: Promise<T>, sentinel: () => T): Promise<T> {
    try {
        return await call
    } catch (err) {
        if (isTmdbAbortError(err)) return sentinel()
        throw err
    }
}

async function checkTmdbAuthUser(): Promise<void> {
    let authId: string | null | undefined
    try {
        const { useSyncStore } = await import('@/store/syncStore')
        const auth = useSyncStore.getState().auth
        authId = auth?.isAuthenticated ? (auth.id ?? null) : null
    } catch {
        authId = undefined
    }
    if (authId !== undefined) noteTmdbAuthId(authId)
}

export async function cachedTmdbCall<T>(
    cache: TmdbLruCache<T>,
    key: string,
    loader: (signal?: AbortSignal) => Promise<T>,
    isCacheable: (value: T) => boolean,
    signal?: AbortSignal,
    opts?: { persistToIdb?: boolean; fresh?: boolean },
): Promise<T> {
    await checkTmdbAuthUser()
    // A fresh interactive call evicts any stale flight so it never joins it.
    if (opts?.fresh) {
        cache.delete(key)
        tmdbInflight.delete(key)
        tmdbInflightGens.set(key, (tmdbInflightGens.get(key) ?? 0) + 1)
        if (tmdbInflightGens.size > 10_000) tmdbInflightGens.delete(tmdbInflightGens.keys().next().value as string)
    }
    const hit = cache.get(key)
    if (hit !== undefined) return withCallerAbort(Promise.resolve(hit), signal)
    const pending = tmdbInflight.get(key) as Promise<T> | undefined
    if (pending) return withCallerAbort(pending, signal)
    const gen = tmdbCacheGen
    const keyGen = tmdbInflightGens.get(key) ?? 0
    const canCache = (): boolean => gen === tmdbCacheGen && keyGen === (tmdbInflightGens.get(key) ?? 0)
    const promise = (async (): Promise<T> => {
        // Lazy IDB hydration on a memory miss: a prior session's public metadata avoids the network.
        if (opts?.persistToIdb) {
            const stored = await getTmdbIdb<T>(key)
            if (stored !== null && stored !== undefined && isCacheable(stored)) {
                if (canCache()) cache.set(key, stored)
                return stored
            }
        }
        const value = await loader(undefined)
        if (canCache() && isCacheable(value)) {
            cache.set(key, value)
            if (opts?.persistToIdb) void putTmdbIdb(key, value)
        }
        return value
    })()
    tmdbInflight.set(key, promise)
    const settle = (): void => { if (tmdbInflight.get(key) === promise) tmdbInflight.delete(key) }
    void promise.then(settle, settle)
    return withCallerAbort(promise, signal)
}

interface TmdbGenre {
    id: number
    name: string
}

interface TmdbVideo {
    key: string
    site: string
    type: string
    name?: string
    official?: boolean
}

interface TmdbVideosPayload {
    results?: TmdbVideo[]
}

interface TmdbCastMember {
    id: number
    name?: string
    character?: string
    profile_path?: string | null
    order?: number
    roles?: Array<{ character?: string }>
    jobs?: Array<{ job?: string }>
    department?: string
}

interface TmdbCreditsPayload {
    cast?: TmdbCastMember[]
    crew?: Array<{ id: number; name?: string; job?: string; profile_path?: string | null; department?: string; jobs?: Array<{ job?: string }> }>
}

interface TmdbDetailsPayload {
    id: number
    title?: string
    name?: string
    poster_path?: string | null
    backdrop_path?: string | null
    overview?: string
    genres?: TmdbGenre[]
    runtime?: number
    episode_run_time?: number[]
    release_date?: string
    first_air_date?: string
    vote_average?: number
    vote_count?: number
    videos?: TmdbVideosPayload
    imdb_id?: string
    credits?: TmdbCreditsPayload
    seasons?: Array<{ season_number: number; name?: string; episode_count?: number; air_date?: string; poster_path?: string | null; overview?: string }>
}

interface TmdbListItem {
    id: number
    title?: string
    name?: string
    poster_path?: string | null
    backdrop_path?: string | null
    release_date?: string
    first_air_date?: string
    vote_average?: number
    vote_count?: number
    genre_ids?: number[]
    origin_country?: string[]
    original_language?: string
}

const ANIME_LANGUAGES = new Set(['ja', 'ko', 'zh'])
const ANIME_COUNTRIES = new Set(['JP', 'KR', 'CN'])

interface TmdbPagedPayload {
    page?: number
    total_pages?: number
    results?: TmdbListItem[]
}

interface TmdbEpisodePayload {
    episode_number: number
    name?: string
    overview?: string
    air_date?: string
    still_path?: string | null
}

interface TmdbSeasonPayload {
    episodes?: TmdbEpisodePayload[]
}

export interface TmdbFindPayload {
    movie_results?: TmdbListItem[]
    tv_results?: TmdbListItem[]
    // episode/season matches resolve to their parent series via show_id
    tv_episode_results?: Array<{ id: number; name?: string; show_id?: number; season_number?: number | null; episode_number?: number | null }>
    tv_season_results?: Array<{ id: number; name?: string; show_id?: number; season_number?: number | null }>
}

type TmdbMediaType = 'movie' | 'tv'

export function pickTmdbIdFromFind(
    find: TmdbFindPayload | null | undefined,
    preferTv?: boolean
): { tmdbId: number; mediaType: TmdbMediaType; via: 'movie' | 'tv' | 'episode' | 'season' } | null {
    const primary = (preferTv ? find?.tv_results : find?.movie_results)?.[0]
    if (primary && typeof primary.id === 'number' && primary.id > 0) {
        return { tmdbId: primary.id, mediaType: preferTv ? 'tv' : 'movie', via: preferTv ? 'tv' : 'movie' }
    }
    const secondary = (preferTv ? find?.movie_results : find?.tv_results)?.[0]
    if (secondary && typeof secondary.id === 'number' && secondary.id > 0) {
        return { tmdbId: secondary.id, mediaType: preferTv ? 'movie' : 'tv', via: preferTv ? 'movie' : 'tv' }
    }
    const episodeShowId = find?.tv_episode_results?.[0]?.show_id
    if (typeof episodeShowId === 'number' && episodeShowId > 0) {
        return { tmdbId: episodeShowId, mediaType: 'tv', via: 'episode' }
    }
    const seasonShowId = find?.tv_season_results?.[0]?.show_id
    if (typeof seasonShowId === 'number' && seasonShowId > 0) {
        return { tmdbId: seasonShowId, mediaType: 'tv', via: 'season' }
    }
    return null
}

let lastTmdbAuthId: string | null | undefined

function noteTmdbAuthId(authId: string | null): void {
    if (lastTmdbAuthId !== undefined && lastTmdbAuthId !== authId) clearTmdbCaches()
    lastTmdbAuthId = authId
}

async function getAuthHeaders(): Promise<Record<string, string>> {
    try {
        const { useSyncStore } = await import('@/store/syncStore')
        const { getSyncPasswordHeader } = await import('@/lib/sync-auth')
        const auth = useSyncStore.getState().auth
        const authId = auth?.isAuthenticated ? (auth.id ?? null) : null
        noteTmdbAuthId(authId)
        if (!auth?.isAuthenticated) {
            if (import.meta.env?.DEV) console.warn('[TMDB] No auth session found')
            return {}
        }
        return {
            'x-sync-user': auth.id,
            'x-sync-password': await getSyncPasswordHeader(auth),
        }
    } catch (err) {
        if (import.meta.env?.DEV) console.error('[TMDB] Failed to build auth headers:', err)
        return {}
    }
}

const MAX_CONCURRENT_TMDB = 8
let activeTmdb = 0
const tmdbQueue: Array<() => void> = []

function acquireTmdb(): Promise<void> {
    if (activeTmdb < MAX_CONCURRENT_TMDB) { activeTmdb++; return Promise.resolve() }
    return new Promise(resolve => { tmdbQueue.push(() => { activeTmdb++; resolve() }) })
}

function releaseTmdb() {
    activeTmdb--
    const next = tmdbQueue.shift()
    if (next) next()
}

export async function proxyFetch<T>(path: string, signal?: AbortSignal): Promise<T | null> {
    if (signal?.aborted) return null
    const headers = await getAuthHeaders()
    const requestSignal = withRequestTimeout(signal)
    const response = await fetchWithTmdbRetry(async () => {
        await acquireTmdb()
        try {
            if (requestSignal.aborted) throw new DOMException('Aborted', 'AbortError')
            return await fetch(`/api/metadata/tmdb/${path}`, { headers, signal: requestSignal })
        } catch (err) {
            if (!isAbortError(err) && import.meta.env?.DEV) {
                console.error('[TMDB proxyFetch] network error:', path, err)
            }
            throw err
        } finally {
            releaseTmdb()
        }
    }, { signal: requestSignal })
    if (!response) return null
    if (!response.ok) {
        if (import.meta.env?.DEV) console.warn(`[TMDB proxyFetch] ${response.status} for ${path}`)
        return null
    }
    try {
        return (await response.json()) as T
    } catch {
        return null
    }
}

export interface TmdbDetailsAsMetaResult {
    meta: Partial<CinemetaMeta>
    imdbId: string | null
    trailerYouTubeId: string | null
    /** Series seasons already present in the details payload, so the season browser need not re-fetch tv/{id}. */
    seasons?: SeasonInfo[]
}

const tmdbMetaCache = new TmdbLruCache<TmdbDetailsAsMetaResult>(150, TMDB_CACHE_TTL_MS)
const tmdbCanonicalCache = new TmdbLruCache<Partial<CanonicalItem> | null>(150, TMDB_CACHE_TTL_MS)
const tmdbSeasonCache = new TmdbLruCache<EpisodeInfo[]>(100, TMDB_SEASON_CACHE_TTL_MS)
const tmdbAdapterEpisodesCache = new TmdbLruCache<Episode[]>(100, TMDB_SEASON_CACHE_TTL_MS)
const tmdbSeasonsListCache = new TmdbLruCache<SeasonInfo[]>(100, TMDB_SEASON_CACHE_TTL_MS)
const tmdbEpisodeDetailCache = new TmdbLruCache<EpisodeDetail | null>(100, TMDB_SEASON_CACHE_TTL_MS)
const tmdbPeopleCache = new TmdbLruCache<{ id: number; name: string; profilePath: string | null } | null>(80, TMDB_CACHE_TTL_MS)
const tmdbImdbIdCache = new TmdbLruCache<string | null>(80, TMDB_CACHE_TTL_MS)
// Keep partial results out of the full details cache.
const tmdbHeroBackdropCache = new TmdbLruCache<string | null>(150, TMDB_CACHE_TTL_MS)
const tmdbFindCache = new TmdbLruCache<TmdbFindPayload | null>(2000, find =>
    pickTmdbIdFromFind(find) ? TMDB_CACHE_TTL_MS : TMDB_FIND_NEGATIVE_TTL_MS,
)

/** Clears every in-memory TMDB cache (call on auth/key change or logout). The IDB layer holds only public metadata and is cleared explicitly on logout. */
export function clearTmdbCaches(): void {
    tmdbCacheGen++
    tmdbMetaCache.clear()
    tmdbCanonicalCache.clear()
    tmdbSeasonCache.clear()
    tmdbAdapterEpisodesCache.clear()
    tmdbSeasonsListCache.clear()
    tmdbEpisodeDetailCache.clear()
    tmdbPeopleCache.clear()
    tmdbImdbIdCache.clear()
    tmdbHeroBackdropCache.clear()
    tmdbFindCache.clear()
    tmdbInflight.clear()
    tmdbInflightGens.clear()
}

/** Warms the details LRU (and coalesces with an in-flight open) for hover/focus intent. */
export async function prefetchTmdbDetails(tmdbId: number, mediaType: TmdbMediaType): Promise<void> {
    try { await fetchTmdbDetailsAsMeta(tmdbId, mediaType) } catch { /* prefetch is best-effort */ }
}

export async function searchTmdbPerson(
    name: string,
    signal?: AbortSignal
): Promise<{ id: number; name: string; profilePath: string | null } | null> {
    if (signal?.aborted) return null
    const key = tmdbCacheKey('person-search', name.trim().toLowerCase())
    return withAbortSentinel(
        cachedTmdbCall(tmdbPeopleCache, key, sharedSignal => loadSearchTmdbPerson(name, sharedSignal), value => value !== null, signal),
        () => null,
    )
}

async function loadSearchTmdbPerson(
    name: string,
    signal?: AbortSignal
): Promise<{ id: number; name: string; profilePath: string | null } | null> {
    try {
        const data = await proxyFetch<{ results?: Array<{ id: number; name?: string; profile_path?: string | null }> }>(
            `search/person?query=${encodeURIComponent(name)}&page=1`,
            signal
        )
        const result = data?.results?.[0]
        if (!result) return null
        return {
            id: result.id,
            name: result.name || name,
            profilePath: result.profile_path || null,
        }
    } catch {
        return null
    }
}

function extractYear(dateStr: string | undefined | null): number | undefined {
    if (!dateStr || dateStr.length < 4) return undefined
    const year = Number.parseInt(dateStr.slice(0, 4), 10)
    return Number.isFinite(year) ? year : undefined
}

function pickTrailerKey(videos: TmdbVideosPayload | undefined): string | undefined {
    const results = videos?.results
    if (!Array.isArray(results) || results.length === 0) return undefined
    const trailers = results.filter(v => v.type === 'Trailer' && v.site === 'YouTube' && validYouTubeKey(v.key) !== null)
    if (trailers.length === 0) return undefined
    const official = trailers.find(v => v.official === true)
    return validYouTubeKey((official ?? trailers[0]).key) ?? undefined
}

function genresFromIds(ids: number[] | undefined): string[] | undefined {
    if (!Array.isArray(ids) || ids.length === 0) return undefined
    const mapped = ids
        .map(id => TMDB_GENRES[id])
        .filter((g): g is string => typeof g === 'string')
    return mapped.length > 0 ? mapped : undefined
}

function mapDetailsToCanonical(data: TmdbDetailsPayload, mediaType: TmdbMediaType): Partial<CanonicalItem> {
    const releaseDate = data.release_date || data.first_air_date
    const genres = Array.isArray(data.genres) && data.genres.length > 0
        ? data.genres.map(g => g.name).filter((n): n is string => typeof n === 'string')
        : undefined
    const partial: Partial<CanonicalItem> = {
        title: data.title || data.name,
        type: mediaType === 'tv' ? 'series' : 'movie',
        poster: tmdbPosterUrl(data.poster_path),
        backdrop: tmdbBackdropUrl(data.backdrop_path),
        description: data.overview,
        genres,
        trailerYouTubeId: pickTrailerKey(data.videos),
        voteAverage: data.vote_average,
        voteCount: data.vote_count,
        releaseDate,
    }
    if (typeof data.runtime === 'number' && data.runtime > 0) {
        partial.runtime = data.runtime
    } else if (Array.isArray(data.episode_run_time) && data.episode_run_time.length > 0) {
        const first = data.episode_run_time[0]
        if (typeof first === 'number' && first > 0) partial.runtime = first
    }
    const year = extractYear(releaseDate)
    if (year !== undefined) partial.year = year
    return partial
}

function mapListItemToCanonical(item: TmdbListItem, mediaType: TmdbMediaType): CanonicalItem {
    const releaseDate = item.release_date || item.first_air_date
    const isAnime = mediaType === 'tv'
        && item.genre_ids?.includes(16)
        && (
            (Array.isArray(item.origin_country) && item.origin_country.some(c => ANIME_COUNTRIES.has(c)))
            || ANIME_LANGUAGES.has(item.original_language ?? '')
        )
    const canonical: CanonicalItem = {
        id: { tmdb: item.id, slug: String(item.id) },
        title: item.title || item.name || 'Unknown',
        type: isAnime ? 'anime' : (mediaType === 'tv' ? 'series' : 'movie'),
    }
    if (item.poster_path) canonical.poster = tmdbPosterUrl(item.poster_path)
    const year = extractYear(releaseDate)
    if (year !== undefined) canonical.year = year
    if (typeof item.vote_average === 'number') canonical.voteAverage = item.vote_average
    if (typeof item.vote_count === 'number') canonical.voteCount = item.vote_count
    if (Array.isArray(item.genre_ids)) canonical.genreIds = item.genre_ids
    const genres = genresFromIds(item.genre_ids)
    if (genres) canonical.genres = genres
    return canonical
}

// Keep only the first candidates used for type selection and parent artwork.
function compactFind(find: TmdbFindPayload | null): TmdbFindPayload | null {
    if (!find) return null
    const movie = find.movie_results?.[0]
    const tv = find.tv_results?.[0]
    const episode = find.tv_episode_results?.[0]
    const season = find.tv_season_results?.[0]
    if (![find.movie_results, find.tv_results, find.tv_episode_results, find.tv_season_results].some(Array.isArray)) return null
    const result: TmdbFindPayload = {}
    if (movie) result.movie_results = [{ id: movie.id, backdrop_path: movie.backdrop_path }]
    if (tv) result.tv_results = [{ id: tv.id, backdrop_path: tv.backdrop_path }]
    if (episode) result.tv_episode_results = [{ id: episode.id, show_id: episode.show_id }]
    if (season) result.tv_season_results = [{ id: season.id, show_id: season.show_id }]
    return result
}

/** Options for a find lookup; `fresh` ignores a cached negative so an explicit tap re-checks. */
export interface TmdbFindOptions {
    fresh?: boolean
}

export async function findTmdbByExternalId(
    externalId: string,
    source: 'imdb_id' | 'tvdb_id',
    signal?: AbortSignal,
    options?: TmdbFindOptions,
): Promise<TmdbFindPayload | null> {
    if (!externalId || signal?.aborted) return null
    const key = source === 'tvdb_id' ? tmdbCacheKey('find-tvdb', externalId) : tmdbCacheKey('find', externalId)
    const query = `external_source=${source}${options?.fresh ? '&fresh=1' : ''}`
    return withAbortSentinel(cachedTmdbCall(tmdbFindCache, key, async sharedSignal => {
        const path = `find/${encodeURIComponent(externalId)}?${query}`
        return compactFind(await proxyFetch<TmdbFindPayload>(path, sharedSignal))
    }, value => value !== null, signal, { fresh: options?.fresh }), () => null)
}

export async function findTmdbByImdb(imdbId: string, signal?: AbortSignal, options?: TmdbFindOptions): Promise<TmdbFindPayload | null> {
    return findTmdbByExternalId(imdbId, 'imdb_id', signal, options)
}

async function resolveTmdbIdFromCanonical(
    id: CanonicalId,
    typeHint?: ContentType
): Promise<{ tmdbId: number; mediaType: TmdbMediaType } | null> {
    if (typeof id.tmdb === 'number' && id.tmdb > 0) {
        const mediaType: TmdbMediaType = typeHint === 'series' || typeHint === 'anime' ? 'tv' : 'movie'
        return { tmdbId: id.tmdb, mediaType }
    }
    if (!id.imdb) return null
    const find = await findTmdbByImdb(id.imdb)
    if (!find) return null
    const picked = pickTmdbIdFromFind(find, typeHint === 'series' || typeHint === 'anime')
    return picked ? { tmdbId: picked.tmdbId, mediaType: picked.mediaType } : null
}

async function* iterPaged(
    basePath: string,
    mediaType: TmdbMediaType,
    signal?: AbortSignal,
    maxPages = 1
): AsyncIterable<CanonicalItem> {
    // Use '&' if basePath already contains a query string (e.g. discoverRich passes
    // 'discover/movie?with_genres=28&sort_by=...'). Prevents malformed double-? URLs.
    const sep = basePath.includes('?') ? '&' : '?'
    let page = 1
    while (page <= maxPages) {
        if (signal?.aborted) return
        const payload = await proxyFetch<TmdbPagedPayload>(`${basePath}${sep}page=${page}`, signal)
        if (!payload) return
        const results = Array.isArray(payload.results) ? payload.results : []
        for (const item of results) {
            if (signal?.aborted) return
            yield mapListItemToCanonical(item, mediaType)
        }
        const totalPages = typeof payload.total_pages === 'number' && payload.total_pages > 0
            ? payload.total_pages
            : 1
        if (page >= totalPages) return
        page += 1
    }
}

export const tmdbAdapter: CandidateSource & MetadataSource = {
    providerId: TMDB_PROVIDER_ID,
    capabilities: TMDB_CAPABILITIES,

    async getDetails(id: CanonicalId, signal?: AbortSignal): Promise<Partial<CanonicalItem> | null> {
        if (signal?.aborted) return null
        const resolved = await resolveTmdbIdFromCanonical(id)
        if (!resolved) return null
        const { tmdbId, mediaType } = resolved
        const key = tmdbCacheKey('details', mediaType, tmdbId)
        return withAbortSentinel(cachedTmdbCall(tmdbCanonicalCache, key, async sharedSignal => {
            const data = await proxyFetch<TmdbDetailsPayload>(
                `${mediaType}/${tmdbId}?append_to_response=videos,credits`,
                sharedSignal
            )
            if (!data) return null
            return mapDetailsToCanonical(data, mediaType)
        }, value => value !== null, signal), () => null)
    },

    async *getRecommendations(seed: CanonicalItem, signal?: AbortSignal): AsyncIterable<CanonicalItem> {
        const resolved = await resolveTmdbIdFromCanonical(seed.id, seed.type)
        if (!resolved) return
        let yielded = 0
        for await (const item of iterPaged(
            `${resolved.mediaType}/${resolved.tmdbId}/recommendations`,
            resolved.mediaType,
            signal
        )) {
            yield item
            yielded++
        }
        if (yielded === 0 && seed.genres && seed.genres.length > 0) {
            yield* discoverByGenre(seed.genres, resolved.mediaType, signal)
        }
    },

    async *getSimilar(seed: CanonicalItem, signal?: AbortSignal): AsyncIterable<CanonicalItem> {
        const resolved = await resolveTmdbIdFromCanonical(seed.id, seed.type)
        if (!resolved) return
        yield* iterPaged(
            `${resolved.mediaType}/${resolved.tmdbId}/similar`,
            resolved.mediaType,
            signal,
            2
        )
    },

    async getEpisodes(id: CanonicalId, season: number, signal?: AbortSignal): Promise<Episode[]> {
        if (signal?.aborted) return []
        const resolved = await resolveTmdbIdFromCanonical(id)
        if (!resolved || resolved.mediaType !== 'tv') return []
        const key = tmdbCacheKey('adapter-season', resolved.tmdbId, season)
        return withAbortSentinel(cachedTmdbCall(tmdbAdapterEpisodesCache, key, async sharedSignal => {
        const data = await proxyFetch<TmdbSeasonPayload>(
            `tv/${resolved.tmdbId}/season/${season}`,
            sharedSignal
        )
        if (!data || !Array.isArray(data.episodes)) return []
        return data.episodes.map(ep => {
            const episode: Episode = {
                id: String(ep.episode_number),
                season,
                episode: ep.episode_number,
            }
            if (typeof ep.name === 'string') episode.title = ep.name
            if (typeof ep.overview === 'string') episode.overview = ep.overview
            if (typeof ep.air_date === 'string') episode.airDate = ep.air_date
            if (ep.still_path) episode.thumbnail = tmdbEpisodeStillUrl(ep.still_path)
            return episode
        })
        }, value => value.length > 0, signal), () => [])
    },
}

export async function* getTrending(
    mediaType: 'movie' | 'tv',
    timeWindow: 'day' | 'week' = 'week',
    signal?: AbortSignal
): AsyncIterable<CanonicalItem> {
    yield* iterPaged(`trending/${mediaType}/${timeWindow}`, mediaType, signal)
}

export async function fetchTrendingBatch(
    mediaType: 'movie' | 'tv',
    signal?: AbortSignal,
    maxItems = 20
): Promise<CanonicalItem[]> {
    const items: CanonicalItem[] = []
    try {
        for await (const item of getTrending(mediaType, 'week', signal)) {
            items.push(item)
            if (items.length >= maxItems) break
        }
    } catch {}
    return items
}

export interface SeasonInfo {
    seasonNumber: number
    name: string
    episodeCount: number
    airDate?: string
    poster?: string
    overview?: string
}

export interface EpisodeInfo {
    episodeNumber: number
    name: string
    overview?: string
    airDate?: string
    runtime?: number
    still?: string
    voteAverage?: number
}

export async function fetchSeasonEpisodes(tmdbId: number, season: number, signal?: AbortSignal): Promise<EpisodeInfo[]> {
    if (signal?.aborted) return []
    const key = tmdbCacheKey('season', tmdbId, season)
    return withAbortSentinel(
        cachedTmdbCall(tmdbSeasonCache, key, sharedSignal => loadSeasonEpisodes(tmdbId, season, sharedSignal), value => value.length > 0, signal, { persistToIdb: true }),
        () => [],
    )
}

async function loadSeasonEpisodes(tmdbId: number, season: number, signal?: AbortSignal): Promise<EpisodeInfo[]> {
    const data = await proxyFetch<{ episodes?: Array<{ episode_number: number; name?: string; overview?: string; air_date?: string; runtime?: number; still_path?: string | null; vote_average?: number }> }>(
        `tv/${tmdbId}/season/${season}`,
        signal
    )
    if (!data?.episodes) return []
    return data.episodes
        .filter(ep => ep && typeof ep.episode_number === 'number')
        .map(ep => ({
            episodeNumber: ep.episode_number,
            name: ep.name || `Episode ${ep.episode_number}`,
            overview: ep.overview,
            airDate: ep.air_date,
            runtime: typeof ep.runtime === 'number' ? ep.runtime : undefined,
            still: tmdbEpisodeStillUrl(ep.still_path),
            voteAverage: typeof ep.vote_average === 'number' ? ep.vote_average : undefined,
        }))
}

export interface EpisodeCastMember {
    name: string
    character?: string
    photo?: string
    tmdbId?: number
}

export interface EpisodeCrewMember {
    name: string
    job?: string
    department?: string
    photo?: string
}

export interface EpisodeImage {
    url: string
    aspectRatio?: number
}

export interface EpisodeDetail {
    name: string
    overview?: string
    airDate?: string
    runtime?: number
    still?: string
    voteAverage?: number
    voteCount?: number
    productionCode?: string
    seasonNumber: number
    episodeNumber: number
    cast: EpisodeCastMember[]
    guestStars: EpisodeCastMember[]
    crew: EpisodeCrewMember[]
    images: EpisodeImage[]
    imdbId?: string
}

export async function fetchEpisodeDetail(tmdbId: number, season: number, episode: number, signal?: AbortSignal): Promise<EpisodeDetail | null> {
    if (signal?.aborted) return null
    const key = tmdbCacheKey('episode', tmdbId, season, episode)
    return withAbortSentinel(
        cachedTmdbCall(tmdbEpisodeDetailCache, key, sharedSignal => loadEpisodeDetail(tmdbId, season, episode, sharedSignal), value => value !== null, signal),
        () => null,
    )
}

async function loadEpisodeDetail(tmdbId: number, season: number, episode: number, signal?: AbortSignal): Promise<EpisodeDetail | null> {
    const data = await proxyFetch<{
        name?: string
        overview?: string
        air_date?: string
        runtime?: number
        still_path?: string | null
        vote_average?: number
        vote_count?: number
        production_code?: string
        season_number?: number
        episode_number?: number
        guest_stars?: Array<{ id?: number; name?: string; character?: string; profile_path?: string | null }>
        crew?: Array<{ id?: number; name?: string; job?: string; department?: string; profile_path?: string | null }>
        credits?: {
            cast?: Array<{ id?: number; name?: string; character?: string; profile_path?: string | null }>
            guest_stars?: Array<{ id?: number; name?: string; character?: string; profile_path?: string | null }>
            crew?: Array<{ id?: number; name?: string; job?: string; department?: string; profile_path?: string | null }>
        }
        images?: {
            stills?: Array<{ file_path?: string; aspect_ratio?: number }>
        }
        external_ids?: {
            imdb_id?: string | null
            tvdb_id?: number | null
        }
    }>(`tv/${tmdbId}/season/${season}/episode/${episode}?append_to_response=credits,images,external_ids`, signal)
    if (!data) return null

    const mapCast = (arr: Array<{ id?: number; name?: string; character?: string; profile_path?: string | null }> | undefined): EpisodeCastMember[] =>
        (arr || []).map(c => ({
            name: c.name || '',
            character: c.character,
            photo: c.profile_path ? `${TMDB_IMAGE_BASE}/w185${c.profile_path}` : undefined,
            tmdbId: c.id,
        })).filter(c => c.name)

    const mapCrew = (arr: Array<{ id?: number; name?: string; job?: string; department?: string; profile_path?: string | null }> | undefined): EpisodeCrewMember[] =>
        (arr || []).map(c => ({
            name: c.name || '',
            job: c.job,
            department: c.department,
            photo: c.profile_path ? `${TMDB_IMAGE_BASE}/w185${c.profile_path}` : undefined,
        })).filter(c => c.name)

    const credits = data.credits
    const fullCast = credits?.cast ? mapCast(credits.cast) : mapCast(data.guest_stars)
    const fullGuestStars = credits?.guest_stars ? mapCast(credits.guest_stars) : []
    const fullCrew = credits?.crew ? mapCrew(credits.crew) : mapCrew(data.crew)

    const dedup = (arr: EpisodeCastMember[]): EpisodeCastMember[] => {
        const seen = new Set<string>()
        return arr.filter(m => {
            const key = `${m.name}|${m.character ?? ''}`
            if (seen.has(key)) return false
            seen.add(key)
            return true
        })
    }

    const allCast = dedup([...fullCast, ...fullGuestStars])

    return {
        name: data.name || `Episode ${episode}`,
        overview: data.overview,
        airDate: data.air_date,
        runtime: typeof data.runtime === 'number' ? data.runtime : undefined,
        still: tmdbEpisodeStillUrl(data.still_path),
        voteAverage: typeof data.vote_average === 'number' ? data.vote_average : undefined,
        voteCount: typeof data.vote_count === 'number' ? data.vote_count : undefined,
        productionCode: data.production_code || undefined,
        seasonNumber: data.season_number ?? season,
        episodeNumber: data.episode_number ?? episode,
        cast: allCast,
        guestStars: fullGuestStars,
        crew: fullCrew,
        images: (data.images?.stills || [])
            .filter(s => s.file_path)
            .map(s => ({
                url: tmdbGalleryThumbUrl(s.file_path) ?? '',
                aspectRatio: s.aspect_ratio,
            })),
        imdbId: data.external_ids?.imdb_id || undefined,
    }
}

export async function fetchSeasonsList(tmdbId: number, signal?: AbortSignal): Promise<SeasonInfo[]> {
    if (signal?.aborted) return []
    // The consolidated details call already carries seasons[]; reuse it (or the request
    // already in flight) instead of asking TMDB for tv/{id} a second time.
    const detailsKey = tmdbCacheKey('meta', 'tv', tmdbId)
    const warmDetails = tmdbMetaCache.get(detailsKey)
    if (warmDetails?.seasons && warmDetails.seasons.length > 0) return warmDetails.seasons
    const pendingDetails = tmdbInflight.get(detailsKey) as Promise<TmdbDetailsAsMetaResult> | undefined
    if (pendingDetails) {
        const shared = await withCallerAbort(pendingDetails, signal).catch(() => null)
        if (shared?.seasons && shared.seasons.length > 0) return shared.seasons
    }
    const key = tmdbCacheKey('seasons', tmdbId)
    return withAbortSentinel(
        cachedTmdbCall(tmdbSeasonsListCache, key, sharedSignal => loadSeasonsList(tmdbId, sharedSignal), value => value.length > 0, signal),
        () => [],
    )
}

const mapTmdbSeasons = (rows: Array<{ season_number: number; name?: string; episode_count?: number; air_date?: string; poster_path?: string | null; overview?: string }> | undefined): SeasonInfo[] =>
    (rows ?? [])
        .filter(s => s && typeof s.season_number === 'number' && s.season_number >= 0)
        .map(s => ({
            seasonNumber: s.season_number,
            name: s.name || (s.season_number === 0 ? 'Specials' : `Season ${s.season_number}`),
            episodeCount: s.episode_count || 0,
            airDate: s.air_date,
            poster: tmdbImageUrl(s.poster_path, 'w342'),
            overview: s.overview,
        }))
        .sort((a, b) => b.seasonNumber - a.seasonNumber)

async function loadSeasonsList(tmdbId: number, signal?: AbortSignal): Promise<SeasonInfo[]> {
    const data = await proxyFetch<{ seasons?: Array<{ season_number: number; name?: string; episode_count?: number; air_date?: string; poster_path?: string | null; overview?: string }> }>(
        `tv/${tmdbId}`,
        signal
    )
    return mapTmdbSeasons(data?.seasons)
}


export interface SearchResult {
    id: string
    tmdbId: number
    type: 'movie' | 'series'
    name: string
    year?: string
    poster?: string
    backdrop?: string
    overview?: string
    voteAverage?: number
}

/** First 4-digit year from a Cinemeta year (number or string) or releaseInfo range ("2021-2025" variants). */
export function extractCinemetaSearchYear(meta: Record<string, unknown>): string | undefined {
    const firstYear = (value: unknown): string | undefined => {
        if (typeof value !== 'string' && typeof value !== 'number') return undefined
        return String(value).match(/\d{4}/)?.[0]
    }
    return firstYear(meta.year) ?? firstYear(meta.releaseInfo)
}

export async function searchCinemeta(query: string, signal?: AbortSignal, mediaType?: 'movie' | 'series'): Promise<SearchResult[]> {
    if (!query.trim() || signal?.aborted) return []
    const q = encodeURIComponent(query.trim())
    const requestSignal = withRequestTimeout(signal)
    const mapMeta = (m: Record<string, unknown>): SearchResult | null => {
        if (!m || (m.type !== 'movie' && m.type !== 'series')) return null
        return {
            id: String(m.id ?? m.imdb_id ?? ''),
            tmdbId: 0,
            type: m.type as 'movie' | 'series',
            name: String(m.name ?? 'Unknown'),
            year: extractCinemetaSearchYear(m),
            poster: typeof m.poster === 'string' && m.poster.trim() ? m.poster : undefined,
            overview: typeof m.description === 'string' ? m.description : undefined,
            voteAverage: typeof m.imdbRating === 'string' ? parseFloat(m.imdbRating) : undefined,
        }
    }
    try {
        const tryEndpoint = async (url: string): Promise<SearchResult[] | null> => {
            try {
                const res = await fetch(url, { signal: requestSignal })
                if (!res.ok) return null
                const data = await res.json()
                if (Array.isArray(data?.metas) && data.metas.length > 0) {
                    return data.metas.map(mapMeta).filter((x: SearchResult | null): x is SearchResult => x !== null).slice(0, 20)
                }
                return null
            } catch { return null }
        }
        if (mediaType) return (await tryEndpoint(`https://v3-cinemeta.strem.io/catalog/${mediaType}/top/search=${q}.json`)) ?? []
        const [movies, series] = await Promise.all([
            tryEndpoint(`https://v3-cinemeta.strem.io/catalog/movie/top/search=${q}.json`),
            tryEndpoint(`https://v3-cinemeta.strem.io/catalog/series/top/search=${q}.json`),
        ])
        return [...(movies ?? []), ...(series ?? [])]
    } catch {
        return []
    }
}

/** What the consolidated details call already knows about a title, without issuing a request. */
export function peekTmdbDetailsAsMeta(tmdbId: number, mediaType: TmdbMediaType): TmdbDetailsAsMetaResult | null {
    return tmdbMetaCache.get(tmdbCacheKey('meta', mediaType, tmdbId)) ?? null
}

export async function fetchTmdbImdbId(
    tmdbId: number,
    mediaType: TmdbMediaType,
    signal?: AbortSignal
): Promise<string | null> {
    if (signal?.aborted) return null
    // details appends external_ids, so its cache/in-flight request answers this for free.
    const detailsKey = tmdbCacheKey('meta', mediaType, tmdbId)
    const warmDetails = tmdbMetaCache.get(detailsKey)
    if (warmDetails?.imdbId) return warmDetails.imdbId
    const pendingDetails = tmdbInflight.get(detailsKey) as Promise<TmdbDetailsAsMetaResult> | undefined
    if (pendingDetails) {
        const shared = await withCallerAbort(pendingDetails, signal).catch(() => null)
        if (shared?.imdbId) return shared.imdbId
    }
    const key = tmdbCacheKey('imdb', mediaType, tmdbId)
    return withAbortSentinel(cachedTmdbCall(tmdbImdbIdCache, key, async sharedSignal => {
        const data = await proxyFetch<{ imdb_id?: string }>(`${mediaType}/${tmdbId}/external_ids`, sharedSignal)
        return data?.imdb_id ?? null
    }, value => value !== null, signal), () => null)
}

/** Options for a details lookup; `fresh` re-checks instead of joining a stale flight. */
export interface TmdbDetailsOptions {
    fresh?: boolean
}

export async function fetchTmdbDetailsAsMeta(
    tmdbId: number,
    mediaType: TmdbMediaType,
    signal?: AbortSignal,
    options?: TmdbDetailsOptions
): Promise<TmdbDetailsAsMetaResult> {
    if (signal?.aborted) return { meta: {}, imdbId: null, trailerYouTubeId: null }
    const key = tmdbCacheKey('meta', mediaType, tmdbId)
    return withAbortSentinel(cachedTmdbCall(
        tmdbMetaCache,
        key,
        sharedSignal => loadTmdbDetailsAsMeta(tmdbId, mediaType, sharedSignal, options?.fresh),
        value => value.meta?.name !== undefined || value.meta?.poster !== undefined || value.meta?.background !== undefined,
        signal,
        { persistToIdb: true, fresh: options?.fresh },
    ), () => ({ meta: {}, imdbId: null, trailerYouTubeId: null }))
}

async function fetchTmdbHeroBackdrop(
    tmdbId: number,
    mediaType: TmdbMediaType,
    signal?: AbortSignal
): Promise<string | undefined> {
    const key = tmdbCacheKey('hero-backdrop', mediaType, tmdbId)
    const value = await withAbortSentinel(cachedTmdbCall(tmdbHeroBackdropCache, key, async sharedSignal => {
        const metaKey = tmdbCacheKey('meta', mediaType, tmdbId)
        const generation = tmdbCacheGen
        const pending = tmdbInflight.get(metaKey) as Promise<TmdbDetailsAsMetaResult> | undefined
        const warm = tmdbMetaCache.get(metaKey) ?? await (pending ?? getTmdbIdb<TmdbDetailsAsMetaResult>(metaKey))
        if (generation !== tmdbCacheGen) return null
        if (warm?.meta?.background) return warm.meta.background
        if (warm?.meta?.name || warm?.meta?.poster) return null
        const data = await proxyFetch<{ backdrop_path?: string | null }>(`${mediaType}/${tmdbId}`, sharedSignal)
        return tmdbBackdropUrl(data?.backdrop_path) ?? null
    }, url => !!url, signal), () => null)
    return value ?? undefined
}

export async function resolveHeroBackdrop(
    itemId: string | undefined,
    type: string | undefined,
    signal?: AbortSignal
): Promise<string | undefined> {
    if (!itemId || signal?.aborted) return undefined
    const tmdbMatch = itemId.match(/^tmdb:(\d+)$/i)
    if (tmdbMatch) {
        const mediaType = type === 'series' || type === 'anime' ? 'tv' : 'movie'
        return fetchTmdbHeroBackdrop(Number(tmdbMatch[1]), mediaType, signal)
    }
    if (!itemId.startsWith('tt')) return undefined
    const find = await findTmdbByImdb(itemId, signal)
    if (!find || signal?.aborted) return undefined
    const picked = pickTmdbIdFromFind(find, type !== 'movie')
    if (!picked) return undefined
    // Episode and season matches need the parent show's artwork.
    const hit = picked.via === 'movie' ? find.movie_results?.[0] : picked.via === 'tv' ? find.tv_results?.[0] : undefined
    return tmdbBackdropUrl(hit?.backdrop_path) ?? fetchTmdbHeroBackdrop(picked.tmdbId, picked.mediaType, signal)
}

async function loadTmdbDetailsAsMeta(
    tmdbId: number,
    mediaType: TmdbMediaType,
    signal?: AbortSignal,
    fresh?: boolean
): Promise<TmdbDetailsAsMetaResult> {
    const appendParams = mediaType === 'movie'
        ? 'videos,credits,aggregate_credits,recommendations,reviews,release_dates,images,keywords,translations,similar,external_ids,watch/providers'
        : 'videos,credits,aggregate_credits,recommendations,reviews,content_ratings,images,keywords,translations,similar,external_ids,watch/providers'

    const data = await proxyFetch<TmdbDetailsPayload & {
        created_by?: Array<{ id: number; name?: string; profile_path?: string | null }>
        aggregate_credits?: { cast?: TmdbCastMember[]; crew?: Array<TmdbCastMember & { job?: string; department?: string }> }
        recommendations?: TmdbPagedPayload
        similar?: TmdbPagedPayload
        reviews?: { results?: Array<{ id?: string; author?: string; author_details?: { avatar_path?: string | null; rating?: number; username?: string }; content?: string; created_at?: string; url?: string }> }
        production_companies?: Array<{ name: string; logo_path?: string | null }>
        networks?: Array<{ name: string; logo_path?: string | null }>
        status?: string
        original_language?: string
        images?: { logos?: Array<{ file_path?: string; iso_639_1?: string; vote_average?: number }>; backdrops?: Array<{ file_path?: string; vote_average?: number }>; posters?: Array<{ file_path?: string; vote_average?: number }> }
        keywords?: { keywords?: Array<{ id: number; name?: string }>; results?: Array<{ id: number; name?: string }> }
        translations?: { translations?: Array<{ iso_639_1?: string; data?: { overview?: string; tagline?: string } }> }
        external_ids?: { imdb_id?: string; tvdb_id?: number }
        belongs_to_collection?: { id: number; name?: string; poster_path?: string | null; backdrop_path?: string | null }
        release_dates?: { results?: Array<{ iso_3166_1: string; release_dates?: Array<{ certification?: string }> }> }
        content_ratings?: { results?: Array<{ iso_3166_1: string; rating?: string }> }
        'watch/providers'?: { results?: Record<string, { flatrate?: Array<{ provider_name?: string; logo_path?: string | null; provider_id?: number }>; free?: Array<{ provider_name?: string; logo_path?: string | null; provider_id?: number }> }> }
    }>(
        `${mediaType}/${tmdbId}?append_to_response=${appendParams}${fresh ? '&fresh=1' : ''}`,
        signal
    )
    if (!data) return { meta: {}, imdbId: null, trailerYouTubeId: null }

    let certification: string | undefined = undefined
    if (mediaType === 'movie' && data.release_dates?.results) {
        const usRel = data.release_dates.results.find((r) => r.iso_3166_1 === 'US')
        if (usRel && Array.isArray(usRel.release_dates)) {
            const cert = usRel.release_dates.find((d) => d.certification && d.certification.trim())?.certification
            if (cert) certification = cert.trim()
        }
    } else if (mediaType === 'tv' && data.content_ratings?.results) {
        const usRating = data.content_ratings.results.find((r) => r.iso_3166_1 === 'US')
        if (usRating?.rating && usRating.rating.trim()) certification = usRating.rating.trim()
    }

    const genres = Array.isArray(data.genres) && data.genres.length > 0
        ? data.genres.map(g => g.name).filter((n): n is string => typeof n === 'string')
        : []

    const rawCastSources = [
        ...(Array.isArray(data.credits?.cast) ? data.credits.cast : []),
        ...(Array.isArray(data.aggregate_credits?.cast) ? data.aggregate_credits.cast : []),
    ]

    const castMap = new Map<string, { name: string; character?: string; photo?: string; order?: number }>()
    for (const c of rawCastSources) {
        if (!c || !c.name || !c.name.trim()) continue
        const key = c.name.trim().toLowerCase()
        const photo = c.profile_path ? tmdbCastPhotoUrl(c.profile_path) : undefined
        const character = c.character || (Array.isArray(c.roles) && c.roles[0]?.character ? c.roles[0].character : undefined)
        const order = typeof c.order === 'number' ? c.order : 999
        if (!castMap.has(key)) {
            castMap.set(key, { name: c.name.trim(), character, photo, order })
        } else {
            const existing = castMap.get(key)!
            if (photo && !existing.photo) castMap.set(key, { ...existing, photo })
            if (character && !existing.character) castMap.set(key, { ...castMap.get(key)!, character })
            if (order < (existing.order ?? 999)) castMap.set(key, { ...castMap.get(key)!, order })
        }
    }
    const cast = Array.from(castMap.values())
        .sort((a, b) => (a.order ?? 999) - (b.order ?? 999))
        .slice(0, 100)

    const directorMap = new Map<string, { name: string; photo?: string }>()
    const crewMap = new Map<string, { name: string; role: string; photo?: string }>()

    if (Array.isArray(data.created_by)) {
        for (const c of data.created_by) {
            if (c?.name) {
                const key = c.name.toLowerCase()
                directorMap.set(key, {
                    name: c.name,
                    photo: c.profile_path ? tmdbCastPhotoUrl(c.profile_path) : undefined,
                })
                crewMap.set(key, {
                    name: c.name,
                    role: 'Creator',
                    photo: c.profile_path ? tmdbCastPhotoUrl(c.profile_path) : undefined,
                })
            }
        }
    }

    const crewSources = [
        ...(Array.isArray(data.credits?.crew) ? data.credits.crew : []),
        ...(Array.isArray(data.aggregate_credits?.crew) ? data.aggregate_credits.crew : []),
    ]

    for (const c of crewSources) {
        if (!c?.name) continue
        const key = c.name.toLowerCase()

        const job = c.job || (Array.isArray(c.jobs) && c.jobs[0]?.job ? c.jobs[0].job : undefined)
        const dept = c.department

        const isDirector = job === 'Director' || dept === 'Directing' || (Array.isArray(c.jobs) && c.jobs.some((j: { job?: string }) => j.job === 'Director'))
        if (isDirector && !directorMap.has(key)) {
            directorMap.set(key, {
                name: c.name,
                photo: c.profile_path ? tmdbCastPhotoUrl(c.profile_path) : undefined,
            })
        }

        if (!crewMap.has(key)) {
            let role: string | null = null
            if (isDirector) role = 'Director'
            else if (job === 'Executive Producer' || job === 'Producer' || job === 'Co-Producer') role = job
            else if (job === 'Writer' || job === 'Screenplay' || job === 'Story' || dept === 'Writing') role = 'Writer'
            else if (job === 'Creator' || job === 'Novel') role = job
            else if (job === 'Original Music Composer' || job === 'Music') role = 'Composer'
            else if (job === 'Director of Photography' || job === 'Cinematography') role = 'Cinematographer'
            else if (job === 'Editor') role = 'Editor'

            if (role) {
                crewMap.set(key, {
                    name: c.name,
                    role,
                    photo: c.profile_path ? tmdbCastPhotoUrl(c.profile_path) : undefined,
                })
            }
        }
    }

    const directors = Array.from(directorMap.values())
    const crewList = Array.from(crewMap.values()).slice(0, 30)

    const rawVideos = Array.isArray(data.videos?.results) ? data.videos!.results : []
    const videoList = dedupeVideoKeys(rawVideos
        .filter((v) => v.site === 'YouTube' && validYouTubeKey(v.key) !== null)
        .map((v, idx) => {
            const rawName = typeof v.name === 'string' ? v.name.trim() : ''
            const isRawHash = !rawName || rawName === v.key || /^[A-Za-z0-9_-]{10,14}$/.test(rawName)
            const cleanTitle = !isRawHash
                ? rawName
                : `${v.type || 'Clip'} ${idx + 1}`
            return {
                key: v.key,
                name: cleanTitle,
                type: v.type || 'Trailer',
                official: !!v.official,
            }
        }))

    const trailerKey = pickTrailerKey(data.videos)
    const releaseDate = data.release_date || data.first_air_date
    const year = releaseDate ? releaseDate.slice(0, 4) : undefined

    const rawReviews = Array.isArray(data.reviews?.results) ? data.reviews!.results : []
    const reviewsList = rawReviews.slice(0, 15).map((rev) => ({
        id: rev.id,
        author: rev.author || rev.author_details?.username || 'TMDB Reviewer',
        avatar: rev.author_details?.avatar_path
            ? (rev.author_details.avatar_path.startsWith('http')
                ? rev.author_details.avatar_path
                : `https://image.tmdb.org/t/p/w185${rev.author_details.avatar_path}`)
            : undefined,
        rating: typeof rev.author_details?.rating === 'number' ? rev.author_details.rating : undefined,
        content: rev.content || '',
        createdAt: rev.created_at || '',
        url: rev.url || '',
        source: 'TMDB',
    }))

    const rawRelated = [
        ...(Array.isArray(data.recommendations?.results) ? data.recommendations.results : []),
        ...(Array.isArray(data.similar?.results) ? data.similar.results : []),
    ]
    const relatedMap = new Map<number, TmdbListItem>()
    for (const item of rawRelated) {
        if (item && item.id && !relatedMap.has(item.id)) {
            relatedMap.set(item.id, item)
        }
    }
    const relatedList = Array.from(relatedMap.values())
        .slice(0, 20)
        .map(r => {
            const relDate = r.release_date || r.first_air_date
            return {
                id: String(r.id),
                title: r.title || r.name || 'Untitled',
                type: mediaType === 'tv' ? 'series' : 'movie',
                poster: tmdbPosterUrl(r.poster_path),
                backdrop: tmdbBackdropUrl(r.backdrop_path, { compact: true }),
                year: relDate ? relDate.slice(0, 4) : undefined,
                voteAverage: typeof r.vote_average === 'number' ? Number(r.vote_average.toFixed(1)) : undefined,
            }
        })



    const rawLogos = Array.isArray(data.images?.logos) ? data.images.logos : []
    const bestLogo = rawLogos.find(l => l.iso_639_1 === 'en') ?? rawLogos[0]
    const logoUrl = tmdbImageUrl(bestLogo?.file_path, 'w500')

    const rawBackdrops = Array.isArray(data.images?.backdrops) ? data.images.backdrops : []
    const galleryBackdrops = rawBackdrops
        .sort((a, b) => (b.vote_average ?? 0) - (a.vote_average ?? 0))
        .slice(0, 12)
        .map(b => b.file_path)
        .filter((p): p is string => !!p)
        .map(p => tmdbGalleryThumbUrl(p) ?? '')

    const rawKeywords = data.keywords?.keywords ?? data.keywords?.results ?? []
    const keywordIds = rawKeywords.map(k => k.id).filter((id): id is number => typeof id === 'number')

    const collection = data.belongs_to_collection
        ? { id: data.belongs_to_collection.id, name: data.belongs_to_collection.name ?? '' }
        : undefined

    const wpResults = data['watch/providers']?.results ?? {}
    const wpRegion = wpResults['US'] ?? Object.values(wpResults)[0] as typeof wpResults[string] | undefined
    const watchProviders = [
        ...(wpRegion?.flatrate ?? []),
        ...(wpRegion?.free ?? []),
    ].slice(0, 10).map(p => ({
        name: p.provider_name ?? '',
        logo: tmdbImageUrl(p.logo_path, 'w92'),
    })).filter(p => p.name)

    const meta: Partial<CinemetaMeta> = {
        name: data.title || data.name,
        poster: tmdbPosterUrl(data.poster_path),
        background: tmdbBackdropUrl(data.backdrop_path),
        logo: logoUrl,
        description: data.overview,
        genre: genres.join(', ') || undefined,
        runtime: typeof data.runtime === 'number' && data.runtime > 0 ? `${data.runtime} min` : undefined,
        cast: cast.length > 0 ? cast : undefined,
        director: directors.map(d => d.name).filter((n): n is string => typeof n === 'string'),
        crew: crewList.length > 0 ? crewList : undefined,
        imdbRating: typeof data.vote_average === 'number' && data.vote_average > 0
            ? data.vote_average.toFixed(1)
            : undefined,
        released: releaseDate,
        year,
        certification,
        videoList: videoList.length > 0 ? videoList : undefined,
        relatedList: relatedList.length > 0 ? relatedList : undefined,
        reviewsList: reviewsList.length > 0 ? reviewsList : undefined,
        status: data.status,
        originalLanguage: data.original_language,
        productionCompanies: Array.isArray(data.production_companies)
            ? data.production_companies.map((c) => c.name).filter(Boolean)
            : undefined,
        networks: Array.isArray(data.networks)
            ? data.networks.map((n) => n.name).filter(Boolean)
            : undefined,
        keywords: keywordIds.length > 0 ? keywordIds : undefined,
        collection,
        galleryBackdrops: galleryBackdrops.length > 0 ? galleryBackdrops : undefined,
        watchProviders: watchProviders.length > 0 ? watchProviders : undefined,
        tmdbId,
    }

    return {
        meta,
        imdbId: data.external_ids?.imdb_id ?? data.imdb_id ?? null,
        trailerYouTubeId: trailerKey ?? null,
        ...(mediaType === 'tv' && data.seasons ? { seasons: mapTmdbSeasons(data.seasons) } : {}),
    }
}

