import type { ProviderRating, RatingSource } from '@/components/activity/detail/RatingBadge'
import { authedFetch } from '@/api/metadata/adapters/shared-fetch'

/** Only finite numbers (or numeric strings) produce a badge; every other shape is skipped, never stringified. 0 is treated as "no rating" for every source. */
function numericRatingValue(value: unknown): number | null {
    if (typeof value === 'number') return Number.isFinite(value) && value !== 0 ? value : null
    if (typeof value === 'string' && value.trim() !== '') {
        const parsed = Number(value)
        return Number.isFinite(parsed) && parsed !== 0 ? parsed : null
    }
    return null
}

export function parseMdblistRatings(data: unknown): ProviderRating[] {
    const results: ProviderRating[] = []
    const has = (src: RatingSource) => results.some(x => x.source === src)
    const ratings = (data && typeof data === 'object' && Array.isArray((data as { ratings?: unknown }).ratings))
        ? (data as { ratings: unknown[] }).ratings
        : []
    for (const entry of ratings) {
        if (!entry || typeof entry !== 'object') continue
        const r = entry as { source?: unknown; value?: unknown }
        const source = typeof r.source === 'string' ? r.source : ''
        const value = numericRatingValue(r.value)
        if (value === null) continue
        if (source === 'tomatoes' && !has('tomatoes')) {
            results.push({ source: 'tomatoes', value: `${value}%` })
        } else if (source === 'tomatoesaudience' && !has('popcorn')) {
            results.push({ source: 'popcorn', value: `${value}%` })
        } else if (source === 'metacritic' && !has('metacritic')) {
            results.push({ source: 'metacritic', value: String(value) })
        } else if (source === 'trakt' && !has('trakt')) {
            results.push({ source: 'trakt', value: value > 10 ? (value / 10).toFixed(1) : value.toFixed(1) })
        } else if (source === 'letterboxd' && !has('letterboxd')) {
            results.push({ source: 'letterboxd', value: value.toFixed(1) })
        } else if (source === 'simkl' && !has('simkl')) {
            results.push({ source: 'simkl', value: value > 10 ? (value / 10).toFixed(1) : value.toFixed(1) })
        }
    }
    return results
}

export async function fetchAdditionalRatings(imdbId: string): Promise<ProviderRating[]> {
    const results: ProviderRating[] = []
    const DEV = import.meta.env?.DEV

    if (!imdbId.startsWith('tt')) return results

    const mdblistRes = await authedFetch(`/api/metadata/mdblist/i/${encodeURIComponent(imdbId)}`)

    try {
        if (DEV) console.log('[trace] mdblist: status=%d ok=%s', mdblistRes.status, mdblistRes.ok)
        if (mdblistRes.ok) {
            const data = await mdblistRes.json()
            const before = results.length
            results.push(...parseMdblistRatings(data))
            if (DEV) console.log('[trace] mdblist: +%d ratings (%s)', results.length - before, results.slice(before).map(r => r.source).join(', ') || 'none')
        }
    } catch (e) { if (DEV) console.warn('[trace] mdblist: FAILED', e) }

    if (DEV) console.log('[trace] fetchAdditionalRatings: total=%d sources=[%s]', results.length, results.map(r => r.source).join(', '))
    return results
}

export function mergeRatingsKeepExisting(prev: ProviderRating[], incoming: ProviderRating[]): ProviderRating[] {
    const combined = [...prev]
    for (const item of incoming) {
        if (!combined.some(x => x.source === item.source)) combined.push(item)
    }
    return combined
}
