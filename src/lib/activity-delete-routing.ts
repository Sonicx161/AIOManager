// Routing predicates for Activity deletions: which entries may attempt a surgical
// per-episode Stremio delete, and which must remove the whole library row instead.
import type { ActivityItem } from '../types/activity.ts'

export function isEpisodeScopedDelete(item: Pick<ActivityItem, 'type' | 'itemId' | 'uniqueItemId' | 'season' | 'episode'>): boolean {
    if (item.uniqueItemId && item.uniqueItemId !== item.itemId) return true
    const isSeries = item.type === 'series' || item.type === 'anime' || item.type === 'episode'
    return isSeries && item.season != null && item.episode != null
}


// The retry prompt is only honest while an entry is still kept because its remote delete failed.
export function hasPendingRemoteDelete(outcome: { failed: boolean; keptIds: ReadonlySet<string> }): boolean {
    return outcome.failed && outcome.keptIds.size > 0
}
