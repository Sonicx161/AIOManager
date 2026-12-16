import { parseWatchIdentity } from './jellyfin-records.ts'
import type { ParsedWatchIdentity, WatchProvider } from './jellyfin-records.ts'

const AIOSTREAMS_NONE16 = 0xffff
const AIOSTREAMS_MAX48 = 2 ** 48 - 1
const AIOSTREAMS_KIND = { movie: 1, series: 2, episode: 4 }
const AIOSTREAMS_PROVIDER: Record<WatchProvider, number> = { imdb: 1, tmdb: 2, tvdb: 3 }
const AIOSTREAMS_MEDIA = { movie: 1, series: 2 }

// AIOStreams leaves the codec-version byte zero; AIOMetadata stamps it 1.
const AIOSTREAMS_CODEC_VERSION = 0
const AIOMETADATA_CODEC_VERSION = 1

function numericId(provider: WatchProvider, value: string, codecVersion: number): number | null {
    const digits = provider === 'imdb' ? value.replace(/^tt/i, '') : value
    if (!/^\d+$/.test(digits)) return null
    // AIOMetadata reads canonical IMDb ids only: packing a short `tt12345`
    // zero-pads it into `tt0012345`, which is a different title.
    if (codecVersion === AIOMETADATA_CODEC_VERSION && provider === 'imdb' && !/^tt\d{7,}$/i.test(value)) return null
    const numeric = Number(digits)
    return Number.isSafeInteger(numeric) && numeric <= AIOSTREAMS_MAX48 ? numeric : null
}

function packedItemId(parsed: ParsedWatchIdentity, form: 'leaf' | 'series', codecVersion: number): string | null {
    const numeric = numericId(parsed.provider, parsed.value, codecVersion)
    if (numeric === null) return null
    const kind = form === 'series' ? AIOSTREAMS_KIND.series : AIOSTREAMS_KIND[parsed.type]
    const media = parsed.type === 'movie' ? AIOSTREAMS_MEDIA.movie : AIOSTREAMS_MEDIA.series
    let season = AIOSTREAMS_NONE16
    let episode = AIOSTREAMS_NONE16
    if (form === 'leaf' && parsed.type === 'episode') {
        if (parsed.season === undefined || parsed.episode === undefined) return null
        if (!Number.isSafeInteger(parsed.season) || parsed.season < 0 || parsed.season >= AIOSTREAMS_NONE16) return null
        if (!Number.isSafeInteger(parsed.episode) || parsed.episode < 0 || parsed.episode >= AIOSTREAMS_NONE16) return null
        season = parsed.season
        episode = parsed.episode
    }
    const byte1 = ((kind << 4) | AIOSTREAMS_PROVIDER[parsed.provider]).toString(16).padStart(2, '0')
    return `a1${byte1}${media.toString(16).padStart(2, '0')}${numeric.toString(16).padStart(12, '0')}${season.toString(16).padStart(4, '0')}${episode.toString(16).padStart(4, '0')}${codecVersion.toString(16).padStart(2, '0')}0000`
}

export function aiostreamsLeafItemId(identity: string): string | null {
    const parsed = parseWatchIdentity(identity)
    return parsed === null ? null : packedItemId(parsed, 'leaf', AIOSTREAMS_CODEC_VERSION)
}

export function aiostreamsSeriesItemId(identity: string): string | null {
    const parsed = parseWatchIdentity(identity)
    return parsed === null || parsed.type !== 'episode' ? null : packedItemId(parsed, 'series', AIOSTREAMS_CODEC_VERSION)
}

/** AIOMetadata's own packed-id codec, read directly by its /Items/{id} route. */
export function aiometadataLeafItemId(identity: string): string | null {
    const parsed = parseWatchIdentity(identity)
    return parsed === null ? null : packedItemId(parsed, 'leaf', AIOMETADATA_CODEC_VERSION)
}

export function aiometadataSeriesItemId(identity: string): string | null {
    const parsed = parseWatchIdentity(identity)
    return parsed === null || parsed.type !== 'episode' ? null : packedItemId(parsed, 'series', AIOMETADATA_CODEC_VERSION)
}

/** Accept only the exact v1 series encoding, never a movie, episode or another provider's ID. */
export function aiometadataSeriesImdbId(seriesId: string): string | null {
    if (!/^[0-9a-f]{32}$/i.test(seriesId)) return null
    const number = Number.parseInt(seriesId.slice(6, 18), 16)
    if (!number) return null
    const imdb = `tt${String(number).padStart(7, '0')}`
    return aiometadataSeriesItemId(`episode:imdb:${imdb}`) === seriesId.toLowerCase() ? imdb : null
}
