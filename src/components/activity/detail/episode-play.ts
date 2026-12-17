import type { UniversalPlayItem } from '@/components/activity/UniversalPlayButton'
import { isAppDeepLinkId, splitEpisodeId } from '@/lib/play-targets'

export function seriesBaseItemId(itemId: string | null | undefined): string | undefined {
    const value = itemId?.trim()
    if (!value) return undefined
    return splitEpisodeId(value).showId || undefined
}

export interface EpisodePlayContext {
    /** The series row's id (may itself be an episode id). */
    seriesItemId?: string | null
    /** The series' IMDb id, when known. */
    seriesImdbId?: string | null
    /** The series' TMDB id, when known. */
    seriesTmdbId?: number | null
    seasonNumber: number
    episodeNumber: number
    episodeName?: string
    seriesName?: string
}

// Never inherit the series row's native target or resume position for a selected episode.
export function buildEpisodePlayItem(context: EpisodePlayContext): UniversalPlayItem | null {
    const { seasonNumber, episodeNumber } = context
    if (!Number.isInteger(seasonNumber) || seasonNumber < 0) return null
    if (!Number.isInteger(episodeNumber) || episodeNumber < 1) return null

    const itemBase = seriesBaseItemId(context.seriesItemId)?.replace(/^imdb[:.](?=tt\d+$)/i, '')
    const imdbId = seriesBaseItemId(context.seriesImdbId)
    const tmdbId = typeof context.seriesTmdbId === 'number'
        && Number.isInteger(context.seriesTmdbId)
        && context.seriesTmdbId > 0
        ? context.seriesTmdbId
        : undefined

    const showId = (itemBase && isAppDeepLinkId(itemBase) ? itemBase : undefined)
        ?? (imdbId && /^tt\d{5,}$/i.test(imdbId) ? imdbId : undefined)
        ?? (tmdbId !== undefined ? `tmdb:${tmdbId}` : undefined)
    if (!showId) return null

    const itemId = `${showId}:${seasonNumber}:${episodeNumber}`
    const name = [
        context.seriesName?.trim(),
        `S${seasonNumber} E${episodeNumber}`,
        context.episodeName?.trim(),
    ].filter(Boolean).join(' · ')

    return {
        itemId,
        type: 'episode',
        name,
        season: seasonNumber,
        episode: episodeNumber,
        ...(tmdbId !== undefined ? { tmdbId } : {}),
    }
}
