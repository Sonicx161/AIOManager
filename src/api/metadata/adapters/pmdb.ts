import { proxyFetchJson } from './shared-fetch.ts'

interface PmdbRatingEntry {
    user_id?: string
    rating?: number
    rated_at?: string
}

interface PmdbRatingsResponse {
    ratings?: PmdbRatingEntry[]
    average_score?: number
}

async function pmdbFetch<T>(path: string, signal?: AbortSignal): Promise<T | null> {
    return proxyFetchJson<T>(`pmdb/${path}`, signal)
}

export async function getPmdbRating(
    tmdbId: number,
    signal?: AbortSignal,
    mediaType?: string
): Promise<{ rating: number; voteCount: number } | null> {
    const mt = mediaType ?? 'movie'
    const data = await pmdbFetch<PmdbRatingsResponse>(
        `ratings?tmdb_id=${tmdbId}&media_type=${mt}`,
        signal
    )
    if (!data) return null
    const score = typeof data.average_score === 'number' ? data.average_score : 0
    const voteCount = Array.isArray(data.ratings) ? data.ratings.length : 0
    if (score === 0 && voteCount === 0) return null
    return { rating: score, voteCount }
}
