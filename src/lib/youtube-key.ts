// Shared YouTube video-key hygiene (/Zero-import leaf so every
// producer and sink can validate keys the same way. Only keys matching this
// charset/length may reach a youtube.com embed/thumbnail URL or a trailer
// result; anything else (path traversal, query/fragment injection, spaced
// junk) is treated as "no trailer".
const YOUTUBE_KEY_RE = /^[A-Za-z0-9_-]{6,20}$/

export function validYouTubeKey(value: unknown): string | null {
    if (typeof value !== 'string') return null
    const trimmed = value.trim()
    return YOUTUBE_KEY_RE.test(trimmed) ? trimmed : null
}

export function youtubeEmbedUrl(key: unknown): string | null {
    const valid = validYouTubeKey(key)
    return valid === null ? null : `https://www.youtube.com/embed/${encodeURIComponent(valid)}?enablejsapi=1`
}

export function youtubeThumbUrl(key: unknown): string | null {
    const valid = validYouTubeKey(key)
    return valid === null ? null : `https://img.youtube.com/vi/${encodeURIComponent(valid)}/mqdefault.jpg`
}

/** First occurrence per key wins; input is assumed key-validated upstream. */
export function dedupeVideoKeys<T extends { key: string }>(videos: readonly T[]): T[] {
    const seen = new Set<string>()
    const result: T[] = []
    for (const video of videos) {
        const valid = validYouTubeKey(video.key)
        if (valid === null || seen.has(valid)) continue
        seen.add(valid)
        result.push({ ...video, key: valid })
    }
    return result
}
