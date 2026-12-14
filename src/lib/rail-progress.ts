export interface RailProgressEvent {
    key: string
    timestamp: number | Date
    progress: number
    backfill?: boolean
}

export interface RailProgressItem {
    key: string
    timestamp: number | Date
    progress: number
    duration?: number
    source?: string
}

const toMs = (value: number | Date): number => (value instanceof Date ? value.getTime() : value)

const FINISHED_PROGRESS = 95

/** Newest non-backfill event per rail key; the map reconcileRailProgressFromLatest consumes. */
export function latestRailProgress(events: readonly RailProgressEvent[]): Map<string, RailProgressEvent> {
    const latestByKey = new Map<string, RailProgressEvent>()
    for (const event of events) {
        if (event.backfill) continue
        const current = latestByKey.get(event.key)
        if (!current || toMs(event.timestamp) > toMs(current.timestamp)) latestByKey.set(event.key, event)
    }
    return latestByKey
}

// Rail (live library state) and the activity feed (event log) compute progress differently;
// the event log wins unless the live item is newer (actively being watched) or the event is
// a synthetic backfill, so both surfaces never disagree for the same movie.
export function reconcileRailProgress<T extends RailProgressItem>(
    liveItems: readonly T[],
    events: readonly RailProgressEvent[]
): T[] {
    return reconcileRailProgressFromLatest(liveItems, latestRailProgress(events))
}

export function reconcileRailProgressFromLatest<T extends RailProgressItem>(
    liveItems: readonly T[],
    latestByKey: ReadonlyMap<string, RailProgressEvent>
): T[] {
    return liveItems.flatMap(item => {
        // A Stremio row with no known length has no percent to continue from.
        if ((!item.source || item.source === 'stremio') && !((item.duration ?? 0) > 0)) return []
        const event = latestByKey.get(item.key)
        if (event && toMs(event.timestamp) >= toMs(item.timestamp)) {
            // A first snapshot can have unknown historical viewing time (zero) while
            // the same remote row supplies a real resume point. That tied event does
            // not establish a reset of the saved position.
            if (toMs(event.timestamp) === toMs(item.timestamp) && event.progress === 0 && item.progress > 0) return [item]
            const progress = Math.min(100, Math.max(0, event.progress))
            // The feed counts this as watched, so it is no longer something to continue.
            if (progress >= FINISHED_PROGRESS) return []
            return [{ ...item, progress }]
        }
        return [item]
    })
}
