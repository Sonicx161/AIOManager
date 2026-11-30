import type { ActivityItem, LibraryItem } from '@/types/activity'
import { isSeriesType } from '@/lib/imported-watch-state'

export function isStremioSeriesAdvance(type: string | undefined, offset: number | undefined): boolean {
    return offset === 1 && isSeriesType(type)
}

// A show Stremio moved on (position exactly 1) keeps its watched list on its Activity row, so whether that list
// holds the pointer episode is decided from the list and the episode list alone, on any load and any device.
export function pointerListOf(row: LibraryItem): ActivityItem['pointerList'] {
    const state = row.state
    if (!state || !isStremioSeriesAdvance(row.type, state.timeOffset)) return undefined
    return typeof state.watched === 'string' && state.watched && typeof state.video_id === 'string' && state.video_id
        ? { watched: state.watched, video: state.video_id }
        : undefined
}
