const sanitizedPosterCache = new Map<string, string | undefined>()
const SANITIZED_POSTER_CACHE_MAX = 4096
// C0 controls (including NUL), DEL and the C1 range must never reach an img src.
// eslint-disable-next-line no-control-regex
const UNSAFE_CHARS = /[\u0000-\u001F\u007F-\u009F]/

export function sanitizePosterUrl(url: string | undefined): string | undefined {
    if (!url || typeof url !== 'string') return url
    if (UNSAFE_CHARS.test(url)) return undefined
    // Direct poster hosts have no wrapper parameters to unwrap. Keep every
    // other URL on the parser path, including queried URLs on these hosts.
    if ((url.startsWith('https://images.metahub.space/') || url.startsWith('https://image.tmdb.org/')) && !url.includes('?')) return url
    if (sanitizedPosterCache.has(url)) return sanitizedPosterCache.get(url)
    const value = parsePosterUrl(url)
    if (sanitizedPosterCache.size >= SANITIZED_POSTER_CACHE_MAX) sanitizedPosterCache.clear()
    sanitizedPosterCache.set(url, value)
    return value
}

/** Absolute http(s) URL with a host, or a same-origin relative path (`/api/...`). */
function isSafePosterUrl(value: string): boolean {
    if (!value || UNSAFE_CHARS.test(value)) return false
    if (value.startsWith('/')) {
        // `//host` and `/\host` are protocol-relative / authority overrides, not paths.
        return !/^\/[/\\]/.test(value)
    }
    try {
        const parsed = new URL(value)
        return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname.length > 0
    } catch {
        return false
    }
}

export function clearSanitizedPosterCache(): void {
    sanitizedPosterCache.clear()
}

function parsePosterUrl(url: string): string | undefined {
    try {
        const parsed = new URL(url)
        const fb = parsed.searchParams.get('fallback')
        if (fb && isSafePosterUrl(fb)) return fb
        const alt = parsed.searchParams.get('url')
        if (alt && isSafePosterUrl(alt) && !alt.includes(parsed.hostname)) return alt
        if (parsed.hostname.includes('ratingposterdb')) return undefined
    } catch {}
    // The wrapper path (or a relative path) still has to be a safe URL itself.
    return isSafePosterUrl(url) ? url : undefined
}
