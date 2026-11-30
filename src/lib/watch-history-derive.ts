import { filterTombstonedEvents, type useWatchEventStore } from '@/store/watchEventStore'
import type { useAccountStore } from '@/store/accountStore'
import type { ActivityItem } from '@/types/activity'
import type { HistoryEntry } from '@/hooks/useWatchHistory'
import { getEpisodeIdentity } from '@/lib/activity-utils'
import { isStremioSeriesAdvance } from '@/lib/pointer-in-watched-list'
import { summarizeSavedEpisodes } from '@/lib/imported-watch-state'
import { reconcileRailProgress } from '@/lib/rail-progress'
import { trace } from '@/lib/trace'
import { hasSeriesEventIdentity } from '@/lib/watch-event-cap'
import { isUnresolvedActivityName } from '@/lib/activity-metadata-overlay'
import { collapseHistoryEvents } from '@/lib/watch-history-collapse'
import { newestLiveOverlayEventIds, liveOverlayIdentityMatches } from '@/lib/watch-history-live-overlay'
import { canonicalEpisodeIdentity, aliasDeletedAt } from '@/lib/activity-id-alias'
import { dedupWatchEntries } from '@/lib/watch-history-final-dedup'
import { removedAccountLabels } from '@/lib/removed-account-label'
import { isSyntheticBackfillEvent } from '@/lib/event-tombstones'

type WatchEvents = ReturnType<typeof useWatchEventStore.getState>['events']

export interface WatchHistoryInput {
    events: WatchEvents
    liveItems: ActivityItem[]
    accounts: ReturnType<typeof useAccountStore.getState>['accounts']
    ctxOf: (accountId: string, sourceConnectionId?: string) => string
    accountId?: string
    deletedEventKeys: Record<string, number>
    savedEpisodeEvents: Map<string, Array<{ season?: number; episode?: number }>>
    rollupMonths?: Readonly<Record<string, { minutes: number }>>
}

export interface DerivedWatchHistory {
    history: HistoryEntry[]
    undatedSeriesTime: HistoryEntry[]
    inProgress: ActivityItem[]
    hasEventLog: boolean
}

// The history rows Activity, Metrics and Replay share, as a plain function of its inputs.
export function deriveWatchHistory({ events, liveItems, accounts, ctxOf, accountId, deletedEventKeys, savedEpisodeEvents, rollupMonths = {} }: WatchHistoryInput): DerivedWatchHistory {
    const normalizeName = (s: string) => s.normalize('NFC').toLowerCase().replace(/[^a-z0-9]/g, '')

    const liveByAccountItem = new Map<string, ActivityItem>()
    for (const item of liveItems) {
        const ctx = ctxOf(item.accountId, item.sourceConnectionId)
        liveByAccountItem.set(`${ctx}:${item.uniqueItemId || item.itemId}`, item)
        if (item.episode !== undefined) {
            liveByAccountItem.set(
                `${ctx}:${getEpisodeIdentity(item.itemId, item.uniqueItemId, item.season, item.episode, item.type)}`,
                item
            )
        }
    }

    const seriesOverallTime = new Map<string, number>()
    for (const item of liveItems) {
        if (item.overallTimeWatched && item.overallTimeWatched > 0) {
            const key = `${ctxOf(item.accountId, item.sourceConnectionId)}:${item.itemId}`
            const existing = seriesOverallTime.get(key)
            if (!existing || item.overallTimeWatched > existing) {
                seriesOverallTime.set(key, item.overallTimeWatched)
            }
        }
    }

    const accountMeta = new Map(accounts.map((a, i) => [
        a.id,
        {
            name: a.name || a.email?.split('@')[0] || a.id || 'Unknown',
            colorIndex: i % 10,
        }
    ]))

    // Tombstones apply again at render: an alias learned after the delete still hides the sibling.
    const filteredEvents = filterTombstonedEvents(accountId
        ? events.filter(e => e.accountId === accountId)
        : events, deletedEventKeys
    ).filter(hasSeriesEventIdentity)

    const dedupedEvents = Array.from(
        filteredEvents.reduce((map, e) => {
            const existing = map.get(e.id)
            if (!existing || e.detected_ts > existing.detected_ts) {
                map.set(e.id, e)
            }
            return map
        }, new Map<string, typeof filteredEvents[0]>()).values()
    )

    // A real play of an episode replaces its recovered copy, whatever date each carries.
    const episodeKey = (e: typeof dedupedEvents[0]) => `${ctxOf(e.accountId, e.sourceConnectionId)}:${canonicalEpisodeIdentity(e.itemId, e.video_id, e.season, e.episode, e.type)}`
    const playedEpisodes = new Set(dedupedEvents.filter(e => !isSyntheticBackfillEvent(e)).map(episodeKey))
    const seriesDedupedEvents = collapseHistoryEvents(dedupedEvents.filter(e => !isSyntheticBackfillEvent(e) || !playedEpisodes.has(episodeKey(e))), ctxOf)

    // The live overlay mirrors the library's CURRENT row, so only the newest event of
    // that exact play identity may borrow it (#85/F-01); historical rows keep their
    // own event progress.
    const newestLiveEventIds = newestLiveOverlayEventIds(seriesDedupedEvents, ctxOf)
    const removedNames = removedAccountLabels(seriesDedupedEvents.map(e => e.accountId), id => accountMeta.has(id))
    const showsWithPlayEvents = new Set<string>()

    const eventEntries: HistoryEntry[] = seriesDedupedEvents.map(event => {
        const ctx = ctxOf(event.accountId, event.sourceConnectionId)
        const seriesTimeKey = `${ctx}:${event.itemId}`
        const overallTimeWatched = seriesOverallTime.get(seriesTimeKey)
        if (!event.backfill && overallTimeWatched !== undefined) showsWithPlayEvents.add(seriesTimeKey)
        const live = liveByAccountItem.get(
            `${ctx}:${getEpisodeIdentity(event.itemId, event.video_id, event.season, event.episode, event.type)}`
        )
        const liveOverlay = live !== undefined && newestLiveEventIds.has(event.id) && liveOverlayIdentityMatches(event, live)
            ? live
            : undefined
        const liveWatchState = event.type === 'movie' && liveOverlay?.timestamp.getTime() !== event.event_ts ? undefined : liveOverlay
        const meta = accountMeta.get(event.accountId)
        const duration = event.duration || live?.duration || 0
        const watchedProgress = event.time_watched || 0
        const watched = event.type === 'movie' && event.time_watched_delta === 0
            ? watchedProgress : event.time_watched_delta ?? watchedProgress
        const progress = duration > 0
            ? Math.min(100, Math.max(0, (watchedProgress / duration) * 100))
            : Math.min(live?.progress ?? 0, 100)

        return {
            id: event.id,
            itemId: event.itemId,
            video_id: event.video_id,
            accountId: event.accountId,
            accountName: meta?.name ?? removedNames.get(event.accountId) ?? 'Removed account',
            accountColorIndex: meta?.colorIndex ?? 0,
            name: event.name,
            type: event.type,
            poster: live?.poster || event.poster,
            season: event.season,
            episode: event.episode,
            timestamp: new Date(event.event_ts),
            firstWatched: live?.firstWatched,
            detectedAt: new Date(event.detected_ts),
            duration,
            watched,
            progress,
            timeWatched: watchedProgress,
            overallTimeWatched,
            timesWatched: event.timesWatched ?? liveWatchState?.timesWatched,
            // Per-episode confirmation stamped on the event wins; the live overlay
            // (Stremio's own flaggedWatched marker, e.g. marked-watched movies) stays
            // the fallback when the event itself carries no flag.
            flaggedWatched: event.flaggedWatched ?? liveWatchState?.flaggedWatched,
            marked: event.marked,
            isInProgress: live?.isInProgress ?? false,
            isFromEventLog: true,
            source: event.source || live?.source || 'stremio',
            sourceConnectionId: event.sourceConnectionId ?? live?.sourceConnectionId,
            backfill: event.backfill,
            genres: undefined,
            liveProgress: liveOverlay?.progress,
            liveWatched: liveOverlay?.watched,
            liveEpisode: liveOverlay?.uniqueItemId,
            pointerInWatchedList: liveOverlay?.pointerInWatchedList,
        }
    })

    // Find live items not represented in the event log yet
    // (new items added since last diff, or first-run before any events)
    const eventItemIds = new Set(seriesDedupedEvents.map(e =>
        `${ctxOf(e.accountId, e.sourceConnectionId)}:${canonicalEpisodeIdentity(e.itemId, e.video_id, e.season, e.episode, e.type)}`
    ))
    const eventIdentityKeys = new Set<string>()
    for (const entry of seriesDedupedEvents) {
        const name = normalizeName(entry.name || '')
        const episode = entry.episode
        if (name && episode != null) {
            eventIdentityKeys.add(`${ctxOf(entry.accountId, entry.sourceConnectionId)}:${name}:${episode}`)
        }
    }
    const deletedKeys = Object.keys(deletedEventKeys)
    const removedShowDeleted = (ctx: string, itemId: string) => {
        const ids = new Set([itemId, canonicalEpisodeIdentity(itemId, undefined, undefined, undefined, 'movie')])
        return deletedKeys.some(key => [...ids].some(id => key === `${ctx}:${id}` || key.startsWith(`${ctx}:${id}:`)))
    }
    let titlesWithArchivedTime: Set<string> | undefined
    const hasArchivedTime = (item: ActivityItem) => {
        titlesWithArchivedTime ??= new Set(Object.entries(rollupMonths)
            .filter(([, entry]) => entry?.minutes > 0)
            .map(([key]) => key.slice(0, key.lastIndexOf(':'))))
        return titlesWithArchivedTime.has(`${item.accountId}:${item.itemId}`)
    }
    const undatedSeriesTime: HistoryEntry[] = []
    const liveOnlyItems = (accountId
        ? liveItems.filter(i => i.accountId === accountId)
        : liveItems
    ).filter(item => {
        const ctx = ctxOf(item.accountId, item.sourceConnectionId)
        const deletedTs = aliasDeletedAt(deletedEventKeys, ctx, item.itemId, item.uniqueItemId, item.season, item.episode, item.type)
        // A removed title under any deletion of its show stays hidden, whatever its date.
        if (item.removedFromLibrary && removedShowDeleted(ctx, item.itemId)) return false
        if (deletedTs !== undefined && item.timestamp.getTime() <= deletedTs) {
            trace('useWatchHistory', 'liveonly.tombstoned', { accountId: item.accountId, itemId: item.itemId, source: item.source, name: item.name, ts: item.timestamp.getTime(), deletedTs })
            return false
        }
        if (item.source && item.source !== 'stremio') return true
        if (isStremioSeriesAdvance(item.type, item.liveResume ?? item.watched)) {
            const total = item.overallTimeWatched
            // Once a play exists, its history already carries the series counter. A cold
            // read can keep that same time in all-time stats without dating the next episode.
            if (total && Number.isFinite(total) && total > 0 && !showsWithPlayEvents.has(`${ctx}:${item.itemId}`)
                && !removedShowDeleted(ctx, item.itemId) && !hasArchivedTime(item)) {
                undatedSeriesTime.push({
                    id: `${item.id}:undated-series-time`,
                    itemId: item.itemId,
                    video_id: item.itemId,
                    accountId: item.accountId,
                    accountName: item.accountName,
                    accountColorIndex: item.accountColorIndex,
                    name: item.name,
                    type: item.type,
                    poster: item.poster,
                    timestamp: new Date(NaN),
                    duration: 0,
                    watched: total,
                    progress: 0,
                    overallTimeWatched: total,
                    isInProgress: false,
                    isFromEventLog: false,
                    marked: true,
                    source: 'stremio',
                    sourceConnectionId: item.sourceConnectionId,
                })
            }
            return false
        }
        if (eventItemIds.has(
            `${ctx}:${canonicalEpisodeIdentity(item.itemId, item.uniqueItemId, item.season, item.episode, item.type)}`
        )) return false
        const name = normalizeName(item.name || '')
        if (name && item.episode != null && eventIdentityKeys.has(`${ctx}:${name}:${item.episode}`)) return false
        return true
    })

    const liveOnlyEntries: HistoryEntry[] = liveOnlyItems.map(item => ({
        id: item.id,
        itemId: item.itemId,
        video_id: item.uniqueItemId,
        accountId: item.accountId,
        accountName: item.accountName,
        accountColorIndex: item.accountColorIndex,
        name: item.name,
        type: item.type,
        poster: item.poster,
        season: item.season,
        episode: item.episode,
        timestamp: item.timestamp,
        firstWatched: item.firstWatched,
        duration: item.duration,
        watched: item.watched,
        progress: Math.min(item.progress, 100),
        overallTimeWatched: item.overallTimeWatched,
        timeWatched: item.timeWatched,
        timesWatched: item.timesWatched,
        flaggedWatched: item.flaggedWatched,
        isInProgress: item.isInProgress,
        isFromEventLog: false,
        source: item.source,
        sourceConnectionId: item.sourceConnectionId,
        liveProgress: item.progress,
        liveWatched: item.watched,
        liveEpisode: item.uniqueItemId,
        pointerInWatchedList: item.pointerInWatchedList,
        // Imported saved watch state (bitfield-aggregate series / flagged-only movie):
        // no real watch dates, so it is excluded from the dated chronology and time-based
        // stats exactly like the per-episode backfill recoveries it summarizes. The
        // timestamp stays the honest import/observation time for ordering and labels only.
        ...(item.importedSavedState ? {
            importedSavedState: true,
            backfill: true,
            savedEpisodes: summarizeSavedEpisodes(
                savedEpisodeEvents.get(`${ctxOf(item.accountId, item.sourceConnectionId)}:${item.itemId}`) ?? [],
            ),
        } : {}),
    }))

    // Merge: event log entries first (richer history), then live-only
    const allEntries = [...eventEntries, ...liveOnlyEntries]
        .sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime())

    const dedupedList = dedupWatchEntries(allEntries, ctxOf)

    const bestNamesByItemId = new Map<string, { name: string; poster?: string }>()
    for (const entry of dedupedList) {
        if (isUnresolvedActivityName(entry.name)) continue
        const existing = bestNamesByItemId.get(entry.itemId)
        if (!existing || entry.name.length > existing.name.length) {
            bestNamesByItemId.set(entry.itemId, { name: entry.name, poster: entry.poster || undefined })
        }
    }

    const enrichedHistory = bestNamesByItemId.size > 0
        ? dedupedList.map(entry => {
            if (!isUnresolvedActivityName(entry.name)) return entry
            const best = bestNamesByItemId.get(entry.itemId)
            if (!best) return entry
            return { ...entry, name: best.name, poster: entry.poster || best.poster || entry.poster }
        })
        : dedupedList

    // Classify a checked film from the time measured on that observation.
    // Stremio's playback completion threshold is 70% of a known runtime.
    const markedFilm = (e: HistoryEntry) => {
        if ((e.source ?? 'stremio') !== 'stremio' || e.type !== 'movie') return false
        if (e.marked !== undefined) return e.marked
        if (!((e.timesWatched ?? 0) > 0 || (e.flaggedWatched ?? 0) > 0)) return false
        const measured = e.isFromEventLog ? e.timeWatched ?? 0 : Math.max(e.overallTimeWatched ?? 0, e.timeWatched ?? 0)
        return !(e.duration > 0 && measured >= 0.7 * e.duration)
    }
    const markedHistory = enrichedHistory.map(entry => {
        if (!markedFilm(entry)) return entry
        const watched = entry.isFromEventLog ? entry.watched : Math.max(entry.overallTimeWatched ?? 0, entry.timeWatched ?? 0)
        return { ...entry, marked: true, watched }
    })

    const railEvents = eventEntries
        .filter(entry => !entry.backfill)
        .map(entry => ({
            key: `${ctxOf(entry.accountId, entry.sourceConnectionId)}:${getEpisodeIdentity(entry.itemId, entry.video_id, entry.season, entry.episode, entry.type)}`,
            timestamp: entry.timestamp.getTime(),
            progress: entry.progress,
        }))

    const inProgress = reconcileRailProgress(
        (accountId
            ? liveItems.filter(i => i.accountId === accountId)
            : liveItems
        ).filter(i => i.isInProgress)
            .map(item => ({
                ...item,
                key: `${ctxOf(item.accountId, item.sourceConnectionId)}:${getEpisodeIdentity(item.itemId, item.uniqueItemId, item.season, item.episode, item.type)}`,
            })),
        railEvents
    ).map(({ key: _key, ...item }) => item)

    return {
        history: markedHistory,
        undatedSeriesTime,
        inProgress,
        hasEventLog: events.length > 0,
    }
}
