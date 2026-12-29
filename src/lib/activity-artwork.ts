// Leaf helpers shared by the Activity artwork chain: no network, no alias imports,
// so the node --test suite can execute them directly.

import { proxyImageUrl } from './image-proxy.ts'

const IMDB_ID = /^tt\d+$/i
const METAHUB_POSTER_TT = /metahub\.space\/poster\/[^/]+\/(tt\d+)(?:\/|$)/i

export type CinemetaMediaType = 'movie' | 'series'

/** Public, key-free poster by IMDb id; the same path the Poster component falls back to. */
export function metahubPosterUrl(imdbId: string, size: 'small' | 'medium' = 'medium'): string {
    return `https://live.metahub.space/poster/${size}/${imdbId}/img`
}

/** Public, key-free background by IMDb id for hero art rendered in a plain img. */
function metahubBackgroundUrl(imdbId: string): string {
    return `https://live.metahub.space/background/medium/${imdbId}/img`
}

export const isImdbId = (value: unknown): value is string => typeof value === 'string' && IMDB_ID.test(value)

/** The IMDb id a metahub poster URL is addressed by, if any. */
export function imdbIdFromPosterUrl(url: string | undefined): string | undefined {
    return url ? METAHUB_POSTER_TT.exec(url)?.[1].toLowerCase() : undefined
}

const PROXIED_ARTWORK_HOSTS = ['metahub.space', 'strem.io']

/** Hero artwork renders in a plain img, so metahub and strem.io hosts go through the image proxy. */
function proxiedArtworkUrl(url: string | undefined): string | undefined {
    if (!url) return undefined
    let host: string
    try { host = new URL(url).hostname } catch { return url }
    return PROXIED_ARTWORK_HOSTS.some(h => host === h || host.endsWith(`.${h}`)) ? proxyImageUrl(url) : url
}

interface DetailArtworkInput {
    itemId: string
    itemPoster?: string
    itemBackdrop?: string
    metaPoster?: string
    metaBackground?: string
    /** The IMDb id a Cinemeta resolution established for this row, when the row id is not one. */
    resolvedImdbId?: string
    /** The row's TMDB id (Jellyfin ProviderIds.Tmdb): last-resort artwork through the keyed TMDB proxy. */
    tmdbId?: number
}

interface DetailArtwork {
    posterSrc?: string
    posterItemId: string
    /** Row TMDB id backing Poster's last-resort TMDB image lookup. */
    posterTmdbId?: number
    /** Background candidates in try order; the hero hides its image once every entry has errored. */
    backgroundCandidates: string[]
}

/**
 * Artwork choice for the detail modal. Poster order is the row poster, then the
 * Cinemeta/metahub answer for the IMDb id (Poster derives that fallback from
 * posterItemId), then TMDB art from the row's TMDB id. A stub IMDb id without
 * artwork therefore still reaches the real title's TMDB images.
 */
export function detailArtwork(input: DetailArtworkInput): DetailArtwork {
    const imdbId = isImdbId(input.resolvedImdbId) ? input.resolvedImdbId : isImdbId(input.itemId) ? input.itemId : undefined
    const posterSrc = input.itemPoster || input.metaPoster || (imdbId ? metahubPosterUrl(imdbId) : undefined)
    // Real backgrounds first; the key-free metahub derivation is a last resort that
    // only applies when none exists, so a stub id never lingers behind real TMDB art.
    const rawBackgrounds = [input.metaBackground, input.itemBackdrop]
    if (rawBackgrounds.every(url => !url) && imdbId) rawBackgrounds.push(metahubBackgroundUrl(imdbId))
    const backgroundCandidates = [...new Set(rawBackgrounds.flatMap(url => (url ? [proxiedArtworkUrl(url)!] : [])))]
    return {
        ...(posterSrc ? { posterSrc } : {}),
        posterItemId: imdbId || input.itemId,
        ...(typeof input.tmdbId === 'number' && input.tmdbId > 0 ? { posterTmdbId: input.tmdbId } : {}),
        backgroundCandidates,
    }
}

/**
 * Splits a trailing parenthesized year off a row title ("Acapulco (2021)" ->
 * { title: "Acapulco", year: 2021 }). A bare year title ("1917") and titles that
 * merely start with digits ("2001: A Space Odyssey") stay whole. An explicit
 * valid year wins over the parsed one.
 */
export function splitTitleAndYear(rawName: string, explicitYear?: number): { title: string; year?: number } {
    const raw = typeof rawName === 'string' ? rawName.trim() : ''
    const validYear = (value: unknown): number | undefined =>
        typeof value === 'number' && Number.isInteger(value) && value >= 1888 && value <= 2100 ? value : undefined
    const explicit = validYear(explicitYear)
    const match = /\s*\((\d{4})\)\s*$/.exec(raw)
    if (match) {
        const parsed = validYear(Number.parseInt(match[1], 10))
        const stripped = raw.slice(0, match.index).trim()
        if (parsed !== undefined && stripped) {
            return { title: stripped, year: explicit ?? parsed }
        }
    }
    return explicit !== undefined ? { title: raw, year: explicit } : { title: raw }
}

export interface TmdbTitleCandidate {
    id?: number
    title?: string
    name?: string
    original_title?: string
    original_name?: string
    release_date?: string
    first_air_date?: string
    poster_path?: string | null
    backdrop_path?: string | null
    vote_count?: number
    vote_average?: number
    popularity?: number
}

export interface TmdbTitleMatch {
    tmdbId: number
    posterUrl?: string
    backdropUrl?: string
}

const TMDB_TITLE_IMAGE_BASE = 'https://image.tmdb.org/t/p'

/**
 * Strict last-resort title match: exactly one result may carry the row title
 * (case-insensitive after trimming) and, when the row year is known, that
 * release year. Zero results, several, a year mismatch or a near title stay
 * unresolved so a wrong poster is never shown.
 */
export function pickUniqueTmdbTitleMatch(
    rowName: string,
    year: number | undefined,
    results: TmdbTitleCandidate[] | null | undefined,
): TmdbTitleMatch | undefined {
    if (!Array.isArray(results)) return undefined
    const split = splitTitleAndYear(rowName, year)
    const wanted = split.title.trim().toLowerCase()
    const wantedYear = split.year
    if (!wanted) return undefined
    const matches = results.filter(result => {
        const titles = [result.title, result.name, result.original_title, result.original_name]
            .filter((value): value is string => typeof value === 'string')
            .map(value => value.trim().toLowerCase())
        if (!titles.includes(wanted)) return false
        if (typeof wantedYear === 'number' && wantedYear > 0) {
            const date = result.release_date ?? result.first_air_date
            const releaseYear = typeof date === 'string' && date.length >= 4 ? Number.parseInt(date.slice(0, 4), 10) : Number.NaN
            if (!Number.isFinite(releaseYear) || releaseYear !== wantedYear) return false
        }
        return true
    })
    let match = matches[0]
    if (matches.length !== 1) {
        // Year-less rows can face several exact-title hits (a flagship show plus
        // obscure same-name entries). Only an overwhelming vote-count lead with
        // art attached may win; anything closer stays unresolved.
        if (typeof wantedYear === 'number' && wantedYear > 0) return undefined
        // Vote dominance is judged across ALL exact-title matches first,
        // posterless competitors included; only a winner that strictly
        // dominates every peer may then be accepted, and only with art.
        const scored = matches
            .map(candidate => ({ candidate, votes: typeof candidate.vote_count === 'number' && candidate.vote_count > 0 ? candidate.vote_count : 0 }))
            .sort((a, b) => b.votes - a.votes)
        const [best, runnerUp] = scored
        if (!best || best.votes < 200) return undefined
        if (runnerUp && best.votes < runnerUp.votes * 5) return undefined
        if (!best.candidate.poster_path && !best.candidate.backdrop_path) return undefined
        match = best.candidate
    }
    if (typeof match?.id !== 'number' || match.id <= 0) return undefined
    return {
        tmdbId: match.id,
        posterUrl: match.poster_path ? `${TMDB_TITLE_IMAGE_BASE}/w500${match.poster_path}` : undefined,
        backdropUrl: match.backdrop_path ? `${TMDB_TITLE_IMAGE_BASE}/original${match.backdrop_path}` : undefined,
    }
}

/**
 * Cinemeta endpoints to try for a row type, in order. A known type queries only its own
 * endpoint (the other one is empty for that id); an unknown type tries both.
 */
export function cinemetaMediaTypes(type?: string | null): CinemetaMediaType[] {
    if (type === 'movie') return ['movie']
    if (type === 'series' || type === 'anime' || type === 'episode' || type === 'tv') return ['series']
    return ['series', 'movie']
}
