// Right-sized TMDB image URLs: hero backdrops w1280, compact w780, ambient blur w92/w300.
// Episode stills w300, cast photos w185, gallery thumbs w500; lightbox upgrades to w1280.
export const TMDB_IMAGE_BASE_URL = 'https://image.tmdb.org/t/p'

export type TmdbImageSize =
    | 'w92' | 'w154' | 'w185' | 'w300' | 'w342' | 'w500' | 'w780' | 'w1280' | 'original'

export const TMDB_HERO_BACKDROP_SIZE: TmdbImageSize = 'w1280'
export const TMDB_COMPACT_BACKDROP_SIZE: TmdbImageSize = 'w780'
export const TMDB_AMBIENT_BLUR_SIZE: TmdbImageSize = 'w92'
export const TMDB_AMBIENT_MID_SIZE: TmdbImageSize = 'w300'
export const TMDB_EPISODE_STILL_SIZE: TmdbImageSize = 'w300'
export const TMDB_CAST_PHOTO_SIZE: TmdbImageSize = 'w185'
export const TMDB_GALLERY_THUMB_SIZE: TmdbImageSize = 'w500'
export const TMDB_GALLERY_FULL_SIZE: TmdbImageSize = 'w1280'
export const TMDB_POSTER_SIZE: TmdbImageSize = 'w500'

const TMDB_SIZED_RE = /^(https:\/\/image\.tmdb\.org\/t\/p\/)(?:original|w\d+)(\/.*)$/
const TMDB_BARE_PATH_RE = /^\/[^/]+\.(?:jpg|jpeg|png|webp|svg)(?:\?.*)?$/i
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i

function isPassThroughUrl(value: string): boolean {
    return value.startsWith('//') || value.startsWith('/api/') || URL_SCHEME_RE.test(value)
}

export function tmdbImageUrl(path: string | null | undefined, size: TmdbImageSize): string | undefined {
    if (!path) return undefined
    if (TMDB_SIZED_RE.test(path)) return retargetTmdbImageUrl(path, size) ?? path
    if (isPassThroughUrl(path)) return path
    if (TMDB_BARE_PATH_RE.test(path)) return `${TMDB_IMAGE_BASE_URL}/${size}${path}`
    return path
}

export function retargetTmdbImageUrl(url: string | null | undefined, size: TmdbImageSize): string | undefined {
    if (!url) return undefined
    return url.replace(TMDB_SIZED_RE, `$1${size}$2`)
}

export function tmdbBackdropUrl(
    path: string | null | undefined,
    options?: { compact?: boolean },
): string | undefined {
    return tmdbImageUrl(path, options?.compact ? TMDB_COMPACT_BACKDROP_SIZE : TMDB_HERO_BACKDROP_SIZE)
}

export function tmdbAmbientBlurUrl(path: string | null | undefined): string | undefined {
    return tmdbImageUrl(path, TMDB_AMBIENT_BLUR_SIZE)
}

export function tmdbAmbientMidUrl(path: string | null | undefined): string | undefined {
    return tmdbImageUrl(path, TMDB_AMBIENT_MID_SIZE)
}

export function tmdbEpisodeStillUrl(path: string | null | undefined): string | undefined {
    return tmdbImageUrl(path, TMDB_EPISODE_STILL_SIZE)
}

export function tmdbCastPhotoUrl(path: string | null | undefined): string | undefined {
    return tmdbImageUrl(path, TMDB_CAST_PHOTO_SIZE)
}

export function tmdbGalleryThumbUrl(path: string | null | undefined): string | undefined {
    return tmdbImageUrl(path, TMDB_GALLERY_THUMB_SIZE)
}

export function tmdbGalleryFullUrl(urlOrPath: string | null | undefined): string | undefined {
    if (!urlOrPath) return undefined
    return urlOrPath.startsWith('http')
        ? retargetTmdbImageUrl(urlOrPath, TMDB_GALLERY_FULL_SIZE) ?? urlOrPath
        : tmdbImageUrl(urlOrPath, TMDB_GALLERY_FULL_SIZE)
}

export function tmdbPosterUrl(path: string | null | undefined): string | undefined {
    return tmdbImageUrl(path, TMDB_POSTER_SIZE)
}

/** Re-size any TMDB URL (or bare path) for a small slot; non-TMDB URLs pass through unchanged. */
export function sizedForDisplay(url: string | null | undefined, size: TmdbImageSize): string | undefined {
    if (!url) return undefined
    if (TMDB_SIZED_RE.test(url)) return retargetTmdbImageUrl(url, size) ?? url
    if (isPassThroughUrl(url)) return url
    if (TMDB_BARE_PATH_RE.test(url)) return tmdbImageUrl(url, size)
    return url
}
