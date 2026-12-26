// Detail metadata is multi-source: Cinemeta and TMDB each fill what the other lacks.
import type { CinemetaDetailResult, CinemetaMeta } from './cinemeta-cache.ts'
import { waitFor } from './abortable-wait.ts'

/** Total retry budget for an interactive detail lookup before basic info shows. */
export const DETAIL_METADATA_RETRY_MAX_WAIT_MS = 45_000
/** Short wait before an interactive detail modal retries a transient failure. */
export const DETAIL_METADATA_INTERACTIVE_RETRY_DELAY_MS = 1_500
/** Bounded fresh retries after the first attempt for a transient detail failure. */
export const DETAIL_METADATA_RETRY_MAX_ATTEMPTS = 3
const DETAIL_METADATA_RETRY_MIN_DELAY_MS = 1_500
const DETAIL_METADATA_RETRY_MAX_STEP_MS = 10_000

interface DetailMetadataRetryOptions {
    maxWaitMs?: number
    /** Test seam: defaults to a real timer. */
    wait?: (ms: number) => Promise<void>
    /** Stops the retry wait when another source delivered or the modal closed. */
    signal?: AbortSignal
    /** Clears this item's transient backoff right before each interactive retry. */
    onBeforeRetry?: () => void
}

const hasText = (value: unknown): boolean => typeof value === 'string' && value.trim().length > 0

const hasValue = (value: unknown): boolean => {
    if (value === null || value === undefined) return false
    if (typeof value === 'string') return value.trim().length > 0
    if (Array.isArray(value)) return value.length > 0
    return true
}

/** Real detail content, not an empty object or a reviews-only shell. */
export function hasUsableDetailMeta(meta: Partial<CinemetaMeta> | null | undefined): boolean {
    if (!meta) return false
    if (hasText(meta.name) || hasText(meta.description) || hasText(meta.poster) || hasText(meta.background)) return true
    return Array.isArray(meta.cast) && meta.cast.length > 0
}

type DetailMeta = Partial<CinemetaMeta>

function fillMissing(base: DetailMeta, extra: DetailMeta | null | undefined): DetailMeta {
    if (!extra) return base
    const merged: DetailMeta = { ...base }
    for (const [key, value] of Object.entries(extra)) {
        if (hasValue(value) && !hasValue(merged[key as keyof DetailMeta])) {
            (merged as Record<string, unknown>)[key] = value
        }
    }
    return merged
}

/** Cinemeta only fills gaps: a richer TMDB answer is never overwritten. */
export function mergeDetailMetaFromCinemeta(prev: CinemetaMeta | null, cinemeta: CinemetaMeta | null | undefined): CinemetaMeta | null {
    if (!cinemeta) return prev
    return fillMissing(prev ?? {}, cinemeta) as CinemetaMeta
}

/** Detail item id split into its provider identity; an episode suffix is dropped. */
export type ParsedDetailItemId =
    | { kind: 'imdb'; imdbId: string }
    | { kind: 'tmdb'; tmdbId: number }
    | { kind: 'tvdb'; tvdbId: number }
    | { kind: 'other' }

/** Activity ids can look like `tt1234567:1:14`, `tmdb:1234:1:14` or `tvdb:1234:1:14`. */
export function parseDetailItemId(itemId: string): ParsedDetailItemId {
    const value = typeof itemId === 'string' ? itemId.trim() : ''
    const imdb = value.match(/^(tt\d+)(?::\d+(?::\d+)?)?$/i)
    if (imdb) return { kind: 'imdb', imdbId: imdb[1].toLowerCase() }
    const tmdb = value.match(/^tmdb:(\d+)(?::\d+(?::\d+)?)?$/i)
    if (tmdb) {
        const id = Number(tmdb[1])
        if (Number.isSafeInteger(id) && id > 0) return { kind: 'tmdb', tmdbId: id }
    }
    const tvdb = value.match(/^tvdb:(\d+)(?::\d+(?::\d+)?)?$/i)
    if (tvdb) {
        const id = Number(tvdb[1])
        if (Number.isSafeInteger(id) && id > 0) return { kind: 'tvdb', tvdbId: id }
    }
    return { kind: 'other' }
}

interface CinemetaSearchCandidate {
    id?: unknown
    name?: string
    type?: string
    year?: string | number
    releaseInfo?: string
}

const normalizeTitle = (name: string): string => name.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')

const startsWithYear = (candidate: CinemetaSearchCandidate, year: number): boolean => {
    const wanted = String(year)
    const fields = [candidate.year, candidate.releaseInfo]
    return fields.some(field => typeof field !== 'undefined' && String(field).trim().startsWith(wanted))
}

/**
 * Exact-title Cinemeta match. Several same-name shows stay unresolved unless the
 * row year narrows them to exactly one; a wrong show is never guessed.
 */
export function pickCinemetaSearchMatch<T extends CinemetaSearchCandidate>(
    metas: T[] | null | undefined,
    name: string,
    searchType: string,
    year?: number,
): T | undefined {
    if (!Array.isArray(metas) || !name) return undefined
    const wanted = normalizeTitle(name)
    if (!wanted) return undefined
    const matches = metas.filter(meta => meta
        && meta.type === searchType
        && typeof meta.name === 'string'
        && normalizeTitle(meta.name) === wanted)
    const unique = [...new Map(matches.map(meta => [String(meta.id), meta])).values()]
    if (unique.length === 1) return unique[0]
    if (unique.length > 1 && typeof year === 'number' && Number.isInteger(year) && year >= 1000 && year <= 9999) {
        const byYear = [...new Map(unique.filter(meta => startsWithYear(meta, year)).map(meta => [String(meta.id), meta])).values()]
        if (byYear.length === 1) return byYear[0]
    }
    return undefined
}

// TMDB owns the richer versions of these; the rest of its answer only fills gaps.
const TMDB_RICH_FIELDS: ReadonlyArray<keyof CinemetaMeta> = [
    'cast', 'crew', 'director', 'certification', 'videoList',
    'relatedList', 'reviewsList', 'watchProviders', 'galleryBackdrops',
]

/** TMDB keeps its rich fields and fills missing baseline fields. */
export function mergeDetailMetaFromTmdb(prev: CinemetaMeta | null, tmdb: DetailMeta | null | undefined): CinemetaMeta | null {
    if (!tmdb || !Object.values(tmdb).some(hasValue)) return prev
    const merged = fillMissing(prev ?? {}, tmdb)
    for (const field of TMDB_RICH_FIELDS) {
        if (hasValue(tmdb[field])) (merged as Record<string, unknown>)[field] = tmdb[field]
    }
    return merged as CinemetaMeta
}

/** Clamped delay before a retry, or null when the result is final. */
export function retryableDetailMetadataDelay(
    result: CinemetaDetailResult,
    maxWaitMs = DETAIL_METADATA_RETRY_MAX_WAIT_MS,
): number | null {
    if (result.meta || !(result.transient || result.skipped)) return null
    if (result.skipped && result.retryAfterMs <= 0) return null
    const cap = Number.isFinite(maxWaitMs) && maxWaitMs > 0
        ? Math.min(maxWaitMs, DETAIL_METADATA_RETRY_MAX_STEP_MS)
        : DETAIL_METADATA_RETRY_MAX_STEP_MS
    const wanted = Number.isFinite(result.retryAfterMs) && result.retryAfterMs > 0
        ? result.retryAfterMs
        : DETAIL_METADATA_RETRY_MIN_DELAY_MS
    return Math.min(Math.max(wanted, Math.min(DETAIL_METADATA_RETRY_MIN_DELAY_MS, cap)), cap)
}

/** Runs the detail lookup, retrying transient results in bounded clamped steps. */
export async function resolveDetailMetadata(
    lookup: () => Promise<CinemetaDetailResult>,
    options?: DetailMetadataRetryOptions,
): Promise<CinemetaMeta | null> {
    if (options?.signal?.aborted) return null
    const budgetMs = Number.isFinite(options?.maxWaitMs) && (options?.maxWaitMs ?? 0) > 0
        ? options?.maxWaitMs as number
        : DETAIL_METADATA_RETRY_MAX_WAIT_MS
    let result = await lookup()
    let waitedMs = 0
    for (let retry = 0; retry < DETAIL_METADATA_RETRY_MAX_ATTEMPTS; retry++) {
        if (result.meta) return result.meta
        const delay = retryableDetailMetadataDelay(result, budgetMs)
        if (delay === null) return null
        const stepMs = options?.onBeforeRetry && result.transient
            ? Math.min(delay, DETAIL_METADATA_INTERACTIVE_RETRY_DELAY_MS)
            : delay
        if (waitedMs + stepMs > budgetMs) return null
        await (options?.wait ?? ((ms: number) => waitFor(ms, options?.signal)))(stepMs)
        if (options?.signal?.aborted) return null
        if (result.transient) options?.onBeforeRetry?.()
        waitedMs += stepMs
        result = await lookup()
    }
    return result.meta
}

/** Picked TMDB identity from a find-by-external-id result. */
export interface DetailTmdbPick {
    tmdbId: number
    mediaType: 'movie' | 'tv'
}

/** Callbacks for the IMDb item TMDB chain: row details, find, then title. */
export interface ImdbTmdbDetailDeps {
    rowTmdbId?: number
    rowMediaType: 'movie' | 'tv'
    find: (fresh: boolean) => Promise<DetailTmdbPick | null>
    fetchDetails: (tmdbId: number, mediaType: 'movie' | 'tv', fresh: boolean) => Promise<boolean>
    recoverByTitle?: () => Promise<boolean>
    isActive?: () => boolean
}

/** Row TMDB first, then find (fresh on a null or empty first find), then title. */
export async function resolveImdbTmdbDetail(deps: ImdbTmdbDetailDeps): Promise<boolean> {
    const active = (): boolean => deps.isActive?.() !== false
    const tryDetails = async (pick: DetailTmdbPick): Promise<boolean> => {
        if (await deps.fetchDetails(pick.tmdbId, pick.mediaType, false)) return true
        if (!active()) return false
        return deps.fetchDetails(pick.tmdbId, pick.mediaType, true)
    }
    if (deps.rowTmdbId) {
        if (await tryDetails({ tmdbId: deps.rowTmdbId, mediaType: deps.rowMediaType })) return true
        if (!active()) return false
    }
    let pick = await deps.find(false)
    if (!active()) return false
    if (!pick) pick = await deps.find(true)
    if (!active()) return false
    if (pick && await tryDetails(pick)) return true
    if (!active()) return false
    return deps.recoverByTitle ? deps.recoverByTitle() : false
}
