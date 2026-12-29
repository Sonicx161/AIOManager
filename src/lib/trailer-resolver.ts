import { tmdbAdapter } from '../api/metadata/adapters/tmdb.ts'
import { validYouTubeKey } from './youtube-key.ts'

export interface TrailerResult {
    youTubeId: string
    source: 'cinemeta' | 'tmdb'
}

interface TrailerResolverInput {
    cinemetaTrailers?: Array<{ source?: string }> | null
    imdbId?: string
    type?: string
    tmdbDetails?: { trailerYouTubeId?: string | null } | null
}

function resolveTrailer(input: TrailerResolverInput): TrailerResult | null {
    const trailers = Array.isArray(input?.cinemetaTrailers) ? input.cinemetaTrailers : null
    if (trailers && trailers.length > 0) {
        for (const trailer of trailers) {
            const valid = validYouTubeKey(trailer?.source)
            if (valid !== null) return { youTubeId: valid, source: 'cinemeta' }
        }
    }
    const tmdbTrailer = validYouTubeKey(input?.tmdbDetails?.trailerYouTubeId)
    if (tmdbTrailer !== null) {
        return { youTubeId: tmdbTrailer, source: 'tmdb' }
    }
    return null
}

export async function resolveTrailerAsync(params: {
    imdbId: string
    type?: string
    cinemetaMeta?: { trailers?: Array<{ source?: string }> } | null
    /** The modal's own TMDB enrich request (videos included), reused instead of a second call. */
    tmdbDetails?: Promise<{ trailerYouTubeId?: string | null } | null> | { trailerYouTubeId?: string | null } | null
}): Promise<TrailerResult | null> {
    const cinemetaResult = resolveTrailer({ cinemetaTrailers: params?.cinemetaMeta?.trailers ?? null })
    if (cinemetaResult) return cinemetaResult

    const sharedDetails = await Promise.resolve(params?.tmdbDetails).catch(() => null)
    const sharedResult = resolveTrailer({ tmdbDetails: sharedDetails })
    if (sharedResult) return sharedResult

    const imdbId = params?.imdbId
    if (!imdbId || !imdbId.trim()) return null

    try {
        if (!tmdbAdapter.getDetails) return null
        const details = await tmdbAdapter.getDetails(
            { imdb: imdbId, slug: imdbId },
            AbortSignal.timeout(8000)
        )
        if (!details) return null
        return resolveTrailer({ tmdbDetails: details })
    } catch {
        return null
    }
}
