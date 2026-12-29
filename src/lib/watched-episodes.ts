// Maps a decoded WatchedBitField onto real episodes via the series' ordered Cinemeta video list,
// with a fail-closed anchor checksum so we never log an episode the user did not watch.
//
// stremio-core indexes the bitfield against the series' videos sorted by (season, episode,
// released) - Cinemeta returns them in arbitrary (and occasionally changing) order, so every
// list this module hands out is sorted ONCE at fetch (sortMetaVideos) and every consumer
// (anchor checks, index mapping, re-encode) sees the order stremio-core used.

import localforage from 'localforage'
import { deduped } from './request-dedupe.ts'
import { fetchCinemetaDetail } from './cinemeta-cache.ts'

export interface MetaVideo {
    id: string
    season?: number | null
    episode?: number | null
    released?: string | null
}


const META_TTL_MS = 6 * 60 * 60 * 1000
const META_CACHE_MAX = 1000
const metaCache = new Map<string, { videos: MetaVideo[]; ts: number }>()

// Mirrors stremio-core's LibraryItemState::watched_bitfield() ordering: (season, episode,
// released). Sorting at the fetch boundary means cache, IndexedDB persistence and every
// consumer agree on one index space - a raw-order list would mis-map every bit after the
// first out-of-order video.
export function sortMetaVideos(videos: MetaVideo[]): MetaVideo[] {
    // Total order: non-finite season/episode sanitize to 0 (preserves null->0),
    // and id is the final tie-break so duplicate (season, episode, released)
    // rows sort identically under every input permutation (positional bitfield
    // remap otherwise flipped with input order).
    const num = (v: number | null | undefined): number => Number.isFinite(v) ? (v as number) : 0
    return [...videos].sort((a, b) => {
        const seasonDelta = num(a.season) - num(b.season)
        if (seasonDelta !== 0) return seasonDelta
        const episodeDelta = num(a.episode) - num(b.episode)
        if (episodeDelta !== 0) return episodeDelta
        const releasedDelta = (a.released ?? '').localeCompare(b.released ?? '')
        if (releasedDelta !== 0) return releasedDelta
        return (a.id || '').localeCompare(b.id || '')
    })
}

const PERSIST_TTL_MS = 24 * 60 * 60 * 1000
const PERSIST_PREFIX = 'cinemeta:'

function persistAvailable(): boolean {
    return typeof indexedDB !== 'undefined'
}

async function readPersistedVideos(base: string): Promise<MetaVideo[] | null> {
    if (!persistAvailable()) return null
    try {
        const entry = await localforage.getItem<{ data: MetaVideo[]; ts: number }>(PERSIST_PREFIX + base)
        if (!entry || typeof entry.ts !== 'number') return null
        if (Date.now() - entry.ts >= PERSIST_TTL_MS) return null
        if (!Array.isArray(entry.data)) return null
        return entry.data
    } catch {
        return null
    }
}

function writePersistedVideos(base: string, data: MetaVideo[]): void {
    if (!persistAvailable()) return
    localforage.setItem(PERSIST_PREFIX + base, { data, ts: Date.now() }).catch(() => { })
}


// Cinemeta is CORS-open, so fetch directly. tt... only (kitsu/other namespaces are indexed against a
// different meta ordering and would mis-map; they fail closed). One retry after a short backoff so a
// transient Cinemeta blip does not brick a per-episode delete.
export async function fetchSeriesVideos(seriesId: string): Promise<MetaVideo[] | null> {
    const base = String(seriesId || '').split(':')[0]
    if (!base.startsWith('tt')) return null

    const cached = metaCache.get(base)
    if (cached && Date.now() - cached.ts < META_TTL_MS) return cached.videos

    const first = await deduped(`cinemeta:${base}`, () => fetchVideosOnce(base))
    if (first) return first

    await new Promise(resolve => setTimeout(resolve, 1500))
    return deduped(`cinemeta-retry:${base}`, () => fetchVideosOnce(base))
}

async function fetchVideosOnce(base: string): Promise<MetaVideo[] | null> {
    const persisted = await readPersistedVideos(base)
    if (persisted) {
        // Re-sort persisted lists too: entries written before the sort landed are in raw order.
        const videos = sortMetaVideos(persisted)
        metaCache.set(base, { videos, ts: Date.now() })
        return videos
    }

    try {
        // Shared Cinemeta cache: single-flight, durable rows and backoff for free.
        const meta = await fetchCinemetaDetail(base, 'series')
        const raw = meta?.videos
        if (!Array.isArray(raw)) return null
        const videos = sortMetaVideos(raw.map(v => ({
            id: typeof v.id === 'string' ? v.id : '',
            season: typeof v.season === 'number' ? v.season : null,
            episode: typeof v.episode === 'number' ? v.episode : null,
            released: typeof v.released === 'string' ? v.released : null,
        })).filter(v => v.id))

        if (metaCache.size >= META_CACHE_MAX) {
            const oldest = [...metaCache.entries()].sort((a, b) => a[1].ts - b[1].ts).slice(0, metaCache.size - META_CACHE_MAX + 1)
            for (const [k] of oldest) metaCache.delete(k)
        }
        metaCache.set(base, { videos, ts: Date.now() })
        writePersistedVideos(base, videos)
        return videos
    } catch {
        return null
    }
}
