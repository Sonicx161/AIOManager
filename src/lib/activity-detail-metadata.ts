// Detail metadata is multi-source: Cinemeta and TMDB each fill what the other lacks.
import type { CinemetaDetailResult, CinemetaMeta } from './cinemeta-cache.ts'

/** Longest backoff this caller waits out; a longer outage falls back to basic info. */
export const DETAIL_METADATA_RETRY_MAX_WAIT_MS = 16_000
/** Short wait before an interactive detail modal retries a transient failure. */
export const DETAIL_METADATA_INTERACTIVE_RETRY_DELAY_MS = 1_500

export interface DetailMetadataRetryOptions {
    maxWaitMs?: number
    /** Test seam: defaults to a real timer. */
    wait?: (ms: number) => Promise<void>
    /** Stops the retry wait when another source delivered or the modal closed. */
    signal?: AbortSignal
    /** Clears this item's transient backoff right before the one interactive retry. */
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

const waitFor = (ms: number, signal?: AbortSignal) => new Promise<void>(resolve => {
    if (signal?.aborted) return resolve()
    const done = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', done)
        resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
})

/** Delay before the one allowed retry, or null when the result is final. */
export function retryableDetailMetadataDelay(
    result: CinemetaDetailResult,
    maxWaitMs = DETAIL_METADATA_RETRY_MAX_WAIT_MS,
): number | null {
    if (result.meta || !(result.transient || result.skipped)) return null
    if (result.skipped && result.retryAfterMs <= 0) return null
    if (result.retryAfterMs > maxWaitMs) return null
    return result.retryAfterMs
}

/** Runs the detail lookup, retrying once after the shared backoff when it was retryable. */
export async function resolveDetailMetadata(
    lookup: () => Promise<CinemetaDetailResult>,
    options?: DetailMetadataRetryOptions,
): Promise<CinemetaMeta | null> {
    if (options?.signal?.aborted) return null
    const first = await lookup()
    if (first.meta) return first.meta
    const delay = retryableDetailMetadataDelay(first, options?.maxWaitMs)
    if (delay === null) return null
    const waitMs = options?.onBeforeRetry && first.transient
        ? Math.min(delay, DETAIL_METADATA_INTERACTIVE_RETRY_DELAY_MS)
        : delay
    await (options?.wait ?? ((ms: number) => waitFor(ms, options?.signal)))(waitMs)
    if (options?.signal?.aborted) return null
    if (first.transient) options?.onBeforeRetry?.()
    return (await lookup()).meta
}
