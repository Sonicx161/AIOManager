import type { Connection, WatchDateCorrection } from '../../types/connection.ts'
import type { JellyfinItem } from '../jellyfin/types.ts'
import { MIN_PLAUSIBLE_WATCH_MS } from '../watch-time.ts'
import { sameWatchIdentities } from './records.ts'
import { episodeWatchIdentities, movieWatchIdentities, reportedWatchDate } from './jellyfin-records.ts'

export function correctionScope(accountId: string, connection: Connection): string {
    const server = connection.mediaServer
    return JSON.stringify([accountId, connection.id, connection.generation, server?.product, server?.serverId || server?.serverName, server?.userId])
}

// Cross-device clocks disagree by seconds; tolerate one minute like the
// Jellyfin activity reads so one skewed entry cannot discard the batch.
const FUTURE_SKEW_MS = 60_000

export function dateCorrections(accountId: string, connection: Connection, now = Date.now()): Map<string, WatchDateCorrection> {
    const saved = connection.watchDateCorrections
    const items = new Map<string, WatchDateCorrection>()
    if (!saved || !saved.revision || !connection.mediaServer?.userId || saved.scope !== correctionScope(accountId, connection) || !Array.isArray(saved.items)) return items
    for (const entry of saved.items) {
        if (!entry || typeof entry.id !== 'string' || !entry.id || items.has(entry.id)
            || !Array.isArray(entry.identities) || !entry.identities.length || entry.identities.length > 3 || !entry.identities.every(id => typeof id === 'string')
            || !Number.isSafeInteger(entry.after) || entry.after < MIN_PLAUSIBLE_WATCH_MS || entry.after > now + FUTURE_SKEW_MS
            || (entry.before !== null && (!Number.isSafeInteger(entry.before) || entry.before <= entry.after))
            || (entry.playCount !== undefined && entry.playCount !== 0 && entry.playCount !== 1)) continue
        items.set(entry.id, entry)
    }
    return items
}

export function correctedDate(item: JellyfinItem, entry: WatchDateCorrection): number | undefined {
    const data = item.UserData
    if (data?.Played !== true || (data.PlayCount ?? undefined) !== entry.playCount || (data.PlaybackPositionTicks ?? 0) !== 0) return
    if (reportedWatchDate(data.LastPlayedDate) !== entry.before) return
    const ids = item.Type === 'Movie' ? movieWatchIdentities(item.ProviderIds)
        : item.Type === 'Episode' ? episodeWatchIdentities(item.SeriesProviderIds ?? (item.SeriesId ? { Imdb: item.SeriesId } : undefined), item.ParentIndexNumber, item.IndexNumber)
        : []
    if (sameWatchIdentities(ids, entry.identities)) return entry.after
}
