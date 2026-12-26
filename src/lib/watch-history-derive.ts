import { filterTombstonedEvents, type useWatchEventStore } from '@/store/watchEventStore'
import type { useAccountStore } from '@/store/accountStore'
import type { ActivityItem } from '@/types/activity'
import type { HistoryEntry } from '@/hooks/useWatchHistory'
import { getEpisodeIdentity, getLocalDayKey } from '@/lib/activity-utils'
import { isStremioSeriesAdvance } from '@/lib/pointer-in-watched-list'
import { summarizeSavedEpisodes } from '@/lib/imported-watch-state'
import { reconcileRailProgressFromLatest, type RailProgressEvent } from '@/lib/rail-progress'
import { trace } from '@/lib/trace'
import { hasSeriesEventIdentity } from '@/lib/watch-event-cap'
import { isUnresolvedActivityName } from '@/lib/activity-metadata-overlay'
import { collapseHistoryEvents } from '@/lib/watch-history-collapse'
import { newestLiveOverlayEventIds, liveOverlayIdentityMatches } from '@/lib/watch-history-live-overlay'
import { canonicalEpisodeIdentity, aliasDeletedAt } from '@/lib/activity-id-alias'
import { dedupWatchEntryWinners } from '@/lib/watch-history-final-dedup'
import { removedAccountLabels } from '@/lib/removed-account-label'
import { isSyntheticBackfillEvent } from '@/lib/event-tombstones'
import { LEGACY_SOURCE, isExternalRow, isStremioSource, resolveEventSource } from '@/lib/watch-state/source-identity'

type WatchEvents = ReturnType<typeof useWatchEventStore.getState>['events']
type WatchEvent = WatchEvents[number]
type ScopeOf = (accountId: string, sourceConnectionId?: string) => string
type SavedEpisodeIndex = Map<string, Array<{ season?: number; episode?: number }>>
type RollupMonths = Readonly<Record<string, { minutes: number }>>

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

export interface AccountMeta { name: string; colorIndex: number }

export function accountMetaOf(accounts: WatchHistoryInput['accounts']): Map<string, AccountMeta> {
    return new Map(accounts.map((a, i) => [
        a.id,
        {
            name: a.name || a.email?.split('@')[0] || a.id || 'Unknown',
            colorIndex: i % 10,
        },
    ]))
}

export const isSeriesType = (t: string) => t === 'series' || t === 'anime' || t === 'episode'

/** Every colon-delimited prefix of every key, plus each key itself. */
export function buildDeletedPrefixSet(deletedKeys: Iterable<string>): Set<string> {
    const prefixes = new Set<string>()
    for (const key of deletedKeys) {
        prefixes.add(key)
        for (let i = key.indexOf(':'); i >= 0; i = key.indexOf(':', i + 1)) prefixes.add(key.slice(0, i))
    }
    return prefixes
}

/** True when a scope:itemId prefix equals a tombstone key or precedes one at a colon. */
export function deletedPrefixHas(prefixes: Set<string>, ctx: string, itemId: string, canonicalId: string): boolean {
    return prefixes.has(`${ctx}:${itemId}`) || prefixes.has(`${ctx}:${canonicalId}`)
}

const railMs = (value: number | Date): number => (value instanceof Date ? value.getTime() : value)

// One scope-local row before the global chronological merge.
interface ScopeRow {
    entry: HistoryEntry
    time: number
    kind: 0 | 1
    rankId?: string
    item?: ActivityItem
    localOrder: number
    series: boolean
    winnerEntry: HistoryEntry | null
    unresolved: boolean
    marked: boolean
    markedWatched: number
    rank: number
    liveIndex: number
}

interface UnknownEventRank {
    accountId: string
    rankId: string
    series: boolean
    localOrder: number
}

// Everything one account scope contributes: sorted winner rows, rail state and undated time.
export interface ScopeSlice {
    accountId: string
    events: WatchEvents
    liveItems: ActivityItem[]
    metaName: string | undefined
    colorIndex: number
    winnerRows: ScopeRow[]
    /** Winner rows of kind 1 (live), in the same order as the full winner list. */
    liveWinnerRows: ScopeRow[]
    unknownEvents: UnknownEventRank[]
    hasNaNTime: boolean
    hasUnresolved: boolean
    hasRanks: boolean
    railLatest: Map<string, RailProgressEvent>
    undated: Array<{ item: ActivityItem; entry: HistoryEntry }>
}

export interface WatchScopePlan {
    eventsByAccount: Map<string, WatchEvents>
    liveByAccount: Map<string, ActivityItem[]>
    connectionsByAccount: Map<string, Set<string | undefined>>
    accountIds: string[]
    rankById: Map<string, number>
    eventCount: number
    hasCrossAccountDupId: boolean
}

function normalizeNameOf(s: string): string {
    return s.normalize('NFC').toLowerCase().replace(/[^a-z0-9]/g, '')
}

// Live-only suppression keys come from real dated plays only: an undated backfill
// recovery must never hide a live row that is still in progress today.
export function liveSuppressionKeys(
    events: WatchEvent[],
    ctxOf: ScopeOf,
    canonicalOf: (itemId: string, videoId: string | undefined, season: number | undefined, episode: number | undefined, type: string) => string,
): { eventItemIds: Set<string>; eventIdentityKeys: Set<string> } {
    const eventItemIds = new Set<string>()
    const eventIdentityKeys = new Set<string>()
    for (let i = 0; i < events.length; i++) {
        const entry = events[i]
        if (entry.backfill || !(entry.event_ts > 0)) continue
        const ctx = ctxOf(entry.accountId, entry.sourceConnectionId)
        eventItemIds.add(`${ctx}:${canonicalOf(entry.itemId, entry.video_id, entry.season, entry.episode, entry.type)}`)
        const episode = entry.episode
        if (episode != null && entry.name) {
            const name = normalizeNameOf(entry.name)
            if (name) eventIdentityKeys.add(`${ctx}:${name}:${episode}`)
        }
    }
    return { eventItemIds, eventIdentityKeys }
}

// A live overlay still in progress re-dates its event row to now, so the episode
// stays in Today instead of being stranded on the stale event day.
export function eventRowTimestamp(
    eventTs: number,
    backfill: boolean | undefined,
    liveOverlay: { isInProgress?: boolean; timestamp: Date } | undefined,
): number {
    if (!backfill && liveOverlay?.isInProgress && liveOverlay.timestamp.getTime() > eventTs) {
        return liveOverlay.timestamp.getTime()
    }
    return eventTs
}

export interface HistoricalWatchPlan {
    eventsByAccount: Map<string, WatchEvents>
    eventConnectionsByAccount: Map<string, Set<string | undefined>>
    rankById: Map<string, number>
    eventCount: number
    hasCrossAccountDupId: boolean
}

// Stable historical-event planning: tombstones and non-identity rows dropped first, then
// one row per event id (newest detection wins), grouped by account.
export function planHistoricalWatchEvents(
    events: WatchEvents,
    accountId: string | undefined,
    deletedEventKeys: Record<string, number>,
): HistoricalWatchPlan {
    const hasTombstones = Object.keys(deletedEventKeys).length > 0

    const sourceEvents = hasTombstones
        ? filterTombstonedEvents(accountId ? events.filter(e => e.accountId === accountId) : events, deletedEventKeys)
        : events

    const indexById = new Map<string, number>()
    const deduped: WatchEvent[] = []
    let hasCrossAccountDupId = false
    for (let i = 0; i < sourceEvents.length; i++) {
        const event = sourceEvents[i]
        if (!hasTombstones && accountId !== undefined && event.accountId !== accountId) continue
        if (!hasSeriesEventIdentity(event)) continue
        const existing = indexById.get(event.id)
        if (existing === undefined) {
            indexById.set(event.id, deduped.length)
            deduped.push(event)
        } else {
            if (deduped[existing].accountId !== event.accountId) hasCrossAccountDupId = true
            if (event.detected_ts > deduped[existing].detected_ts) deduped[existing] = event
        }
    }

    const eventsByAccount = new Map<string, WatchEvents>()
    const eventConnectionsByAccount = new Map<string, Set<string | undefined>>()
    for (let i = 0; i < deduped.length; i++) {
        const event = deduped[i]
        const rows = eventsByAccount.get(event.accountId)
        if (rows) rows.push(event)
        else eventsByAccount.set(event.accountId, [event])
        const connections = eventConnectionsByAccount.get(event.accountId)
        if (connections) connections.add(event.sourceConnectionId)
        else eventConnectionsByAccount.set(event.accountId, new Set([event.sourceConnectionId]))
    }

    return {
        eventsByAccount,
        eventConnectionsByAccount,
        rankById: indexById,
        eventCount: deduped.length,
        hasCrossAccountDupId,
    }
}

// Overlay current live playback items on a historical plan without rescanning event groups.
export function applyLiveWatchItems(
    historical: HistoricalWatchPlan,
    liveItems: ActivityItem[],
    accountId: string | undefined,
): WatchScopePlan {
    const connectionsByAccount = new Map<string, Set<string | undefined>>()
    for (const [id, connections] of historical.eventConnectionsByAccount) {
        connectionsByAccount.set(id, new Set(connections))
    }
    const liveByAccount = new Map<string, ActivityItem[]>()
    for (let i = 0; i < liveItems.length; i++) {
        const item = liveItems[i]
        if (accountId !== undefined && item.accountId !== accountId) continue
        const rows = liveByAccount.get(item.accountId)
        if (rows) rows.push(item)
        else liveByAccount.set(item.accountId, [item])
        const connections = connectionsByAccount.get(item.accountId)
        if (connections) connections.add(item.sourceConnectionId)
        else connectionsByAccount.set(item.accountId, new Set([item.sourceConnectionId]))
    }

    const accountIds = Array.from(historical.eventsByAccount.keys())
    for (const id of liveByAccount.keys()) if (!historical.eventsByAccount.has(id)) accountIds.push(id)

    return {
        eventsByAccount: historical.eventsByAccount,
        liveByAccount,
        connectionsByAccount,
        accountIds,
        rankById: historical.rankById,
        eventCount: historical.eventCount,
        hasCrossAccountDupId: historical.hasCrossAccountDupId,
    }
}

// Split the log into per-account scopes exactly as the cold pipeline sees it.
function planWatchScopes(
    events: WatchEvents,
    liveItems: ActivityItem[],
    accountId: string | undefined,
    deletedEventKeys: Record<string, number>,
): WatchScopePlan {
    return applyLiveWatchItems(planHistoricalWatchEvents(events, accountId, deletedEventKeys), liveItems, accountId)
}

// Classify a checked film from the time measured on that observation.
// Stremio's playback completion threshold is 70% of a known runtime. An explicit
// provider verdict is trusted for every platform; the threshold heuristic is
// Stremio's, applied only to Stremio and legacy rows that predate the source field.
function isMarkedFilm(e: HistoryEntry): boolean {
    if (e.type !== 'movie') return false
    if (e.marked !== undefined) return e.marked
    if (!isStremioSource(e.source)) return false
    if (!((e.timesWatched ?? 0) > 0 || (e.flaggedWatched ?? 0) > 0)) return false
    const measured = e.isFromEventLog ? e.timeWatched ?? 0 : Math.max(e.overallTimeWatched ?? 0, e.timeWatched ?? 0)
    return !(e.duration > 0 && measured >= 0.7 * e.duration)
}

// Two accounts sharing one scope key make ctx-keyed indexes ambiguous, so callers must
// fall back to a single combined scope pass.
export function hasCrossAccountCtxCollision(
    events: WatchEvents,
    liveItems: ActivityItem[],
    accounts: WatchHistoryInput['accounts'],
    ctxOf: ScopeOf,
): boolean {
    const owner = new Map<string, string>()
    const seenByAccount = new Map<string, Set<string | undefined>>()
    let lastAccount: string | undefined
    let lastConnection: string | undefined
    let hasLast = false
    const add = (accountId: string, connectionId: string | undefined): boolean => {
        if (hasLast && accountId === lastAccount && connectionId === lastConnection) return false
        let seen = seenByAccount.get(accountId)
        if (seen?.has(connectionId)) {
            lastAccount = accountId
            lastConnection = connectionId
            hasLast = true
            return false
        }
        const ctx = ctxOf(accountId, connectionId)
        const previous = owner.get(ctx)
        if (previous !== undefined && previous !== accountId) return true
        owner.set(ctx, accountId)
        if (seen) seen.add(connectionId)
        else {
            seen = new Set([connectionId])
            seenByAccount.set(accountId, seen)
        }
        lastAccount = accountId
        lastConnection = connectionId
        hasLast = true
        return false
    }
    for (const account of accounts) {
        if (add(account.id, undefined)) return true
        for (const connection of account.connections ?? []) if (add(account.id, connection.id)) return true
    }
    for (let i = 0; i < events.length; i++) {
        const event = events[i]
        if (add(event.accountId, event.sourceConnectionId)) return true
    }
    for (let i = 0; i < liveItems.length; i++) {
        const item = liveItems[i]
        if (add(item.accountId, item.sourceConnectionId)) return true
    }
    return false
}

// Filtered single-account views only read foreign liveItems via ctx-keyed overlays, so
// scanning foreign events is unnecessary; check only whether another account's live ctx collides.
export function hasLiveCtxCollisionForAccount(
    accountId: string,
    scopeEvents: WatchEvents,
    scopeLive: ActivityItem[],
    liveItems: ActivityItem[],
    ctxOf: ScopeOf,
): boolean {
    const targetCtxs = new Set<string>()
    const seenTarget = new Set<string | undefined>()
    let hasLastTarget = false
    let lastTargetConn: string | undefined
    const addTarget = (conn: string | undefined) => {
        if (hasLastTarget && conn === lastTargetConn) return
        lastTargetConn = conn
        hasLastTarget = true
        if (!seenTarget.has(conn)) {
            seenTarget.add(conn)
            targetCtxs.add(ctxOf(accountId, conn))
        }
    }
    for (let i = 0; i < scopeEvents.length; i++) addTarget(scopeEvents[i].sourceConnectionId)
    for (let i = 0; i < scopeLive.length; i++) addTarget(scopeLive[i].sourceConnectionId)
    if (targetCtxs.size === 0) return false
    const seenForeign = new Map<string, string | undefined | Set<string | undefined>>()
    let hasLastForeign = false
    let lastForeignAcc = ''
    let lastForeignConn: string | undefined
    for (let i = 0; i < liveItems.length; i++) {
        const item = liveItems[i]
        const foreignId = item.accountId
        if (foreignId === accountId) continue
        const conn = item.sourceConnectionId
        if (hasLastForeign && foreignId === lastForeignAcc && conn === lastForeignConn) continue
        lastForeignAcc = foreignId
        lastForeignConn = conn
        hasLastForeign = true
        const existing = seenForeign.get(foreignId)
        if (existing instanceof Set) {
            if (existing.has(conn)) continue
            if (targetCtxs.has(ctxOf(foreignId, conn))) return true
            existing.add(conn)
        } else if (seenForeign.has(foreignId)) {
            if (existing === conn) continue
            if (targetCtxs.has(ctxOf(foreignId, conn))) return true
            seenForeign.set(foreignId, new Set([existing, conn]))
        } else {
            if (targetCtxs.has(ctxOf(foreignId, conn))) return true
            seenForeign.set(foreignId, conn)
        }
    }
    return false
}

// The single per-scope derivation used by both the cold path and the incremental cache.
export function deriveWatchScope(
    accountId: string,
    events: WatchEvents,
    liveItems: ActivityItem[],
    ctxOf: ScopeOf,
    accountMeta: ReadonlyMap<string, AccountMeta>,
    deletedEventKeys: Record<string, number>,
    savedEpisodeEvents: SavedEpisodeIndex,
    rollupMonths: RollupMonths,
    overlayLiveItems: ActivityItem[] = liveItems,
    preFiltered = false,
    computeRanks = true,
): ScopeSlice {
    const scopeMeta = accountMeta.get(accountId)
    const normalizeCache = new Map<string, string>()
    const normalizeName = (s: string): string => {
        let value = normalizeCache.get(s)
        if (value === undefined) {
            value = normalizeNameOf(s)
            normalizeCache.set(s, value)
        }
        return value
    }

    const liveByAccountItem = new Map<string, ActivityItem>()
    const seriesOverallTime = new Map<string, number>()
    for (let i = 0; i < overlayLiveItems.length; i++) {
        const item = overlayLiveItems[i]
        const ctx = ctxOf(item.accountId, item.sourceConnectionId)
        liveByAccountItem.set(`${ctx}:${item.uniqueItemId || item.itemId}`, item)
        if (item.episode !== undefined) {
            liveByAccountItem.set(
                `${ctx}:${getEpisodeIdentity(item.itemId, item.uniqueItemId, item.season, item.episode, item.type)}`,
                item
            )
        }
        if (item.overallTimeWatched && item.overallTimeWatched > 0) {
            const key = `${ctx}:${item.itemId}`
            const existing = seriesOverallTime.get(key)
            if (!existing || item.overallTimeWatched > existing) seriesOverallTime.set(key, item.overallTimeWatched)
        }
    }

    let dedupedEvents: WatchEvent[]
    if (preFiltered) {
        dedupedEvents = events
    } else {
        const filteredEvents = filterTombstonedEvents(events, deletedEventKeys).filter(hasSeriesEventIdentity)
        dedupedEvents = []
        const indexById = new Map<string, number>()
        for (const event of filteredEvents) {
            const existing = indexById.get(event.id)
            if (existing === undefined) {
                indexById.set(event.id, dedupedEvents.length)
                dedupedEvents.push(event)
            } else if (event.detected_ts > dedupedEvents[existing].detected_ts) {
                dedupedEvents[existing] = event
            }
        }
    }

    let hasSynth = false
    for (let i = 0; i < dedupedEvents.length; i++) {
        if (isSyntheticBackfillEvent(dedupedEvents[i])) {
            hasSynth = true
            break
        }
    }
    let collapseInput = dedupedEvents
    if (hasSynth) {
        const episodeKey = (e: WatchEvent) => `${ctxOf(e.accountId, e.sourceConnectionId)}:${canonicalEpisodeIdentity(e.itemId, e.video_id, e.season, e.episode, e.type)}`
        const playedEpisodes = new Set<string>()
        for (let i = 0; i < dedupedEvents.length; i++) {
            const e = dedupedEvents[i]
            if (!isSyntheticBackfillEvent(e)) playedEpisodes.add(episodeKey(e))
        }
        collapseInput = dedupedEvents.filter(e => !isSyntheticBackfillEvent(e) || !playedEpisodes.has(episodeKey(e)))
    }
    const seriesDedupedEvents = collapseHistoryEvents(collapseInput, ctxOf)

    // First-seen session (non-series) or episode group (series) per play, so the global merge
    // can rebuild collapse order from the first event id of each.
    const sessionMinOf = computeRanks ? new Map<string, string>() : null
    const groupMinOf = computeRanks ? new Map<string, string>() : null
    const dayKeyByTs = computeRanks ? new Map<number, string>() : null
    const dayKeyOf = (ts: number): string => {
        let key = dayKeyByTs!.get(ts)
        if (key === undefined) {
            key = getLocalDayKey(ts)
            dayKeyByTs!.set(ts, key)
        }
        return key
    }
    if (computeRanks) {
        const minIndex = new Map<string, number>()
        for (let i = 0; i < collapseInput.length; i++) {
            const event = collapseInput[i]
            const identity = canonicalEpisodeIdentity(event.itemId, event.video_id, event.season, event.episode, event.type)
            const ctx = ctxOf(event.accountId, event.sourceConnectionId)
            const sessionKey = `s:${ctx}:${identity}:${dayKeyOf(event.event_ts)}`
            if (!minIndex.has(sessionKey)) {
                minIndex.set(sessionKey, i)
                sessionMinOf!.set(sessionKey.slice(2), event.id)
            }
            if (isSeriesType(event.type)) {
                const groupKey = `g:${ctx}:${identity}`
                if (!minIndex.has(groupKey)) {
                    minIndex.set(groupKey, i)
                    groupMinOf!.set(groupKey.slice(2), event.id)
                }
            }
        }
    }

    const newestLiveEventIds = liveByAccountItem.size > 0
        ? newestLiveOverlayEventIds(seriesDedupedEvents, ctxOf)
        : EMPTY_IDS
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
        const resolvedSource = resolveEventSource(event)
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
            accountName: meta?.name ?? '',
            accountColorIndex: meta?.colorIndex ?? 0,
            name: event.name,
            type: event.type,
            poster: live?.poster || event.poster,
            season: event.season,
            episode: event.episode,
            timestamp: new Date(eventRowTimestamp(event.event_ts, event.backfill, liveOverlay)),
            firstWatched: live?.firstWatched,
            detectedAt: new Date(event.detected_ts),
            duration,
            watched,
            progress,
            timeWatched: watchedProgress,
            overallTimeWatched,
            timesWatched: event.timesWatched ?? liveWatchState?.timesWatched,
            flaggedWatched: event.flaggedWatched ?? liveWatchState?.flaggedWatched,
            marked: event.marked,
            isInProgress: live?.isInProgress ?? false,
            isFromEventLog: true,
            source: resolvedSource.source ?? live?.source,
            sourceConnectionId: event.sourceConnectionId ?? live?.sourceConnectionId,
            backfill: event.backfill,
            genres: undefined,
            liveProgress: liveOverlay?.progress,
            liveWatched: liveOverlay?.watched,
            liveEpisode: liveOverlay?.uniqueItemId,
            pointerInWatchedList: liveOverlay?.pointerInWatchedList,
        }
    })

    const undated: Array<{ item: ActivityItem; entry: HistoryEntry }> = []
    let liveOnlyItems: ActivityItem[] = EMPTY_LIVE
    if (liveItems.length > 0) {
        const { eventItemIds, eventIdentityKeys } = liveSuppressionKeys(seriesDedupedEvents, ctxOf, canonicalEpisodeIdentity)

        const deletedKeys = Object.keys(deletedEventKeys)
        const hasTombstones = deletedKeys.length > 0
        // Lazy prefix set: exact equivalent of the old per-key scan, built on first use.
        let deletedPrefixes: Set<string> | undefined
        const removedShowDeleted = (ctx: string, itemId: string) => {
            if (!hasTombstones) return false
            deletedPrefixes ??= buildDeletedPrefixSet(deletedKeys)
            return deletedPrefixHas(deletedPrefixes, ctx, itemId, canonicalEpisodeIdentity(itemId, undefined, undefined, undefined, 'movie'))
        }
        let titlesWithArchivedTime: Set<string> | undefined
        const hasArchivedTime = (item: ActivityItem) => {
            titlesWithArchivedTime ??= new Set(Object.entries(rollupMonths)
                .filter(([, entry]) => entry?.minutes > 0)
                .map(([key]) => key.slice(0, key.lastIndexOf(':'))))
            return titlesWithArchivedTime.has(`${item.accountId}:${item.itemId}`)
        }

        liveOnlyItems = liveItems.filter(item => {
            const ctx = ctxOf(item.accountId, item.sourceConnectionId)
            if (hasTombstones) {
                const deletedTs = aliasDeletedAt(deletedEventKeys, ctx, item.itemId, item.uniqueItemId, item.season, item.episode, item.type)
                if (item.removedFromLibrary && removedShowDeleted(ctx, item.itemId)) return false
                if (deletedTs !== undefined && item.timestamp.getTime() <= deletedTs) {
                    trace('useWatchHistory', 'liveonly.tombstoned', { accountId: item.accountId, itemId: item.itemId, source: item.source, name: item.name, ts: item.timestamp.getTime(), deletedTs })
                    return false
                }
            }
            if (isExternalRow(item)) return true
            if (isStremioSeriesAdvance(item.type, item.liveResume ?? item.watched)) {
                const total = item.overallTimeWatched
                if (total && Number.isFinite(total) && total > 0 && !showsWithPlayEvents.has(`${ctx}:${item.itemId}`)
                    && !removedShowDeleted(ctx, item.itemId) && !hasArchivedTime(item)) {
                    undated.push({
                        item,
                        entry: {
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
                            source: item.source ?? LEGACY_SOURCE,
                            sourceConnectionId: item.sourceConnectionId,
                        },
                    })
                }
                return false
            }
            if (eventItemIds.has(
                `${ctx}:${canonicalEpisodeIdentity(item.itemId, item.uniqueItemId, item.season, item.episode, item.type)}`
            )) return false
            if (item.episode != null && item.name) {
                const name = normalizeName(item.name)
                if (name && eventIdentityKeys.has(`${ctx}:${name}:${item.episode}`)) return false
            }
            return true
        })
    }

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
        // Imported saved state has no real watch dates: exclude it from the dated
        // chronology like the backfill recoveries it summarizes, keeping the import time.
        ...(item.importedSavedState ? {
            importedSavedState: true,
            backfill: true,
            savedEpisodes: summarizeSavedEpisodes(
                savedEpisodeEvents.get(`${ctxOf(item.accountId, item.sourceConnectionId)}:${item.itemId}`) ?? [],
            ),
        } : {}),
    }))

    const railLatest = new Map<string, RailProgressEvent>()
    const eventRows: ScopeRow[] = []
    const unknownEvents: UnknownEventRank[] = []
    const seenUnknown = new Set<string>()
    for (let i = 0; i < seriesDedupedEvents.length; i++) {
        const event = seriesDedupedEvents[i]
        const entry = eventEntries[i]
        const entryTs = entry.timestamp.getTime()
        if (!entry.backfill) {
            const key = `${ctxOf(event.accountId, event.sourceConnectionId)}:${getEpisodeIdentity(event.itemId, event.video_id, event.season, event.episode, event.type)}`
            const current = railLatest.get(key)
            if (current === undefined || entryTs > railMs(current.timestamp)) {
                railLatest.set(key, { key, timestamp: entryTs, progress: entry.progress })
            }
        }
        const series = isSeriesType(event.type)
        let rankId = event.id
        if (computeRanks) {
            const identity = canonicalEpisodeIdentity(event.itemId, event.video_id, event.season, event.episode, event.type)
            const ctx = ctxOf(event.accountId, event.sourceConnectionId)
            if (series) {
                const groupMin = groupMinOf!.get(`${ctx}:${identity}`)
                if (groupMin !== undefined) rankId = groupMin
            } else {
                const sessionMin = sessionMinOf!.get(`${ctx}:${identity}:${dayKeyOf(event.event_ts)}`)
                if (sessionMin !== undefined) rankId = sessionMin
            }
        }
        if (!accountMeta.has(event.accountId) && !seenUnknown.has(event.accountId)) {
            seenUnknown.add(event.accountId)
            unknownEvents.push({ accountId: event.accountId, rankId, series, localOrder: i })
        }
        eventRows.push({
            entry,
            time: entryTs,
            kind: 0,
            rankId,
            localOrder: i,
            series,
            winnerEntry: null,
            unresolved: false,
            marked: false,
            markedWatched: 0,
            rank: 0,
            liveIndex: 0,
        })
    }

    const rows: ScopeRow[] = eventRows.slice()
    for (let i = 0; i < liveOnlyEntries.length; i++) {
        const entry = liveOnlyEntries[i]
        rows.push({
            entry,
            time: entry.timestamp.getTime(),
            kind: 1,
            item: liveOnlyItems[i],
            localOrder: eventRows.length + i,
            series: false,
            winnerEntry: null,
            unresolved: false,
            marked: false,
            markedWatched: 0,
            rank: 0,
            liveIndex: 0,
        })
    }
    rows.sort((a, b) => b.time - a.time || a.localOrder - b.localOrder)
    const rowByEntry = new Map<HistoryEntry, ScopeRow>()
    for (let i = 0; i < rows.length; i++) rowByEntry.set(rows[i].entry, rows[i])
    for (const winner of dedupWatchEntryWinners(rows.map(row => row.entry), ctxOf)) {
        const row = rowByEntry.get(winner.first) as ScopeRow
        row.winnerEntry = winner.entry
        row.unresolved = isUnresolvedActivityName(winner.entry.name)
        row.marked = isMarkedFilm(winner.entry)
        if (row.marked) row.markedWatched = winner.entry.isFromEventLog ? winner.entry.watched : Math.max(winner.entry.overallTimeWatched ?? 0, winner.entry.timeWatched ?? 0)
    }

    const winnerRows: ScopeRow[] = []
    const liveWinnerRows: ScopeRow[] = []
    let hasNaNTime = false
    let hasUnresolved = false
    for (let i = 0; i < rows.length; i++) {
        const row = rows[i]
        if (Number.isNaN(row.time)) hasNaNTime = true
        if (!row.winnerEntry) continue
        winnerRows.push(row)
        if (row.kind === 1) liveWinnerRows.push(row)
        if (row.unresolved) hasUnresolved = true
    }

    return {
        accountId,
        events,
        liveItems,
        metaName: scopeMeta?.name,
        colorIndex: scopeMeta?.colorIndex ?? 0,
        winnerRows,
        liveWinnerRows,
        unknownEvents,
        hasNaNTime,
        hasUnresolved,
        hasRanks: computeRanks,
        railLatest,
        undated,
    }
}

function compareMergedRows(a: ScopeRow, b: ScopeRow): number {
    if (a.time !== b.time) return b.time - a.time
    if (a.kind !== b.kind) return a.kind - b.kind
    if (a.kind === 0) return a.rank - b.rank || a.localOrder - b.localOrder
    return a.liveIndex - b.liveIndex
}

// K-way binary min-heap merge of pre-sorted per-scope winner arrays into exact cold order.
function kWayMergeWinnerRows(
    slices: readonly ScopeSlice[],
    memo?: MergeOrderMemo,
): ScopeRow[] {
    let total = 0
    const heap: Array<{ list: ScopeRow[]; idx: number; row: ScopeRow; slice: number }> = []
    for (let i = 0; i < slices.length; i++) {
        const list = slices[i].winnerRows
        if (list.length === 0) continue
        total += list.length
        heap.push({ list, idx: 0, row: list[0], slice: i })
    }
    const siftDown = (start: number) => {
        let i = start
        const n = heap.length
        const item = heap[i]
        let left = (i << 1) + 1
        while (left < n) {
            const right = left + 1
            let best = left
            if (right < n && compareMergedRows(heap[right].row, heap[left].row) < 0) best = right
            if (compareMergedRows(item.row, heap[best].row) <= 0) break
            heap[i] = heap[best]
            i = best
            left = (i << 1) + 1
        }
        heap[i] = item
    }
    for (let i = (heap.length >> 1) - 1; i >= 0; i--) siftDown(i)
    // Each list is consumed in order. The source slice alone identifies the
    // next row, so the default 64-account cache needs one byte per winner.
    const order = memo && (slices.length <= 256 ? new Uint8Array(total) : new Uint32Array(total))
    if (memo) memo.order = order
    const out: ScopeRow[] = new Array(total)
    let pos = 0
    while (heap.length > 0) {
        const top = heap[0]
        if (order) order[pos] = top.slice
        out[pos++] = top.row
        top.idx++
        if (top.idx < top.list.length) {
            top.row = top.list[top.idx]
            siftDown(0)
        } else {
            const last = heap.pop()!
            if (heap.length > 0) {
                heap[0] = last
                siftDown(0)
            }
        }
    }
    return out
}

interface MergeInput {
    events: WatchEvents
    liveItems: ActivityItem[]
    accounts: WatchHistoryInput['accounts']
    accountMeta?: ReadonlyMap<string, AccountMeta>
    accountId?: string
    plan: WatchScopePlan
    ctxOf: ScopeOf
    /** Optional caller-owned memo enabling the unchanged-order fast path. */
    orderMemo?: MergeOrderMemo
}

/**
 * Explicit, caller-owned memory for mergeWatchScopes. It only ever lets the merge skip
 * recomputing an order it can prove identical; entries are always re-read from the new rows.
 */
export interface MergeOrderMemo {
    slices: readonly ScopeSlice[]
    rankById: Map<string, number>
    eventCount: number
    order?: Uint8Array | Uint32Array
}

export function createMergeOrderMemo(): MergeOrderMemo {
    return {
        slices: [],
        rankById: new Map(),
        eventCount: -1,
    }
}

// Exact per-row comparison of everything compareMergedRows reads, in list order.
function sameRowOrder(a: readonly ScopeRow[], b: readonly ScopeRow[]): boolean {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
        const x = a[i]
        const y = b[i]
        if (x.time !== y.time || x.kind !== y.kind || x.localOrder !== y.localOrder || x.rank !== y.rank) return false
        if (x.kind === 0) {
            if (x.rankId !== y.rankId || x.series !== y.series) return false
        } else if (x.liveIndex !== y.liveIndex) return false
    }
    return true
}

// Global merge of scope slices: rebuild the exact cold ordering (stable time sort over
// collapse order, then live order), emit one winner per dedup key and enrich the rest.
export function mergeWatchScopes(slices: readonly ScopeSlice[], input: MergeInput): DerivedWatchHistory {
    const { events, liveItems, accounts, plan } = input
    const accountMeta = input.accountMeta ?? accountMetaOf(accounts)

    let ordered: ScopeRow[]
    let railLatest: Map<string, RailProgressEvent>
    let undatedEntries: HistoryEntry[]
    let unknown: string[]

    if (slices.length === 0) {
        ordered = []
        railLatest = new Map()
        undatedEntries = []
        unknown = []
    } else if (slices.length === 1) {
        const only = slices[0]
        ordered = only.winnerRows
        railLatest = only.railLatest
        undatedEntries = only.undated.map(output => output.entry)
        unknown = only.unknownEvents.map(u => u.accountId)
    } else {
        let needLiveIndex = false
        for (let i = 0; i < slices.length; i++) {
            const slice = slices[i]
            if (slice.liveWinnerRows.length > 0 || slice.undated.length > 0) needLiveIndex = true
        }
        const liveIndex = needLiveIndex ? new Map<ActivityItem, number>() : null
        if (liveIndex) for (let i = 0; i < liveItems.length; i++) liveIndex.set(liveItems[i], i)

        const memo = input.orderMemo
        const rankMapSame = memo !== undefined && memo.rankById === plan.rankById && memo.eventCount === plan.eventCount
        let liveRowsChanged = false

        railLatest = new Map<string, RailProgressEvent>()
        const undated: Array<{ index: number; entry: HistoryEntry }> = []
        const unknownRanked: Array<{ accountId: string; rank: number; localOrder: number }> = []

        for (let i = 0; i < slices.length; i++) {
            const slice = slices[i]
            const winners = slice.winnerRows
            // Live rows are the only order keys that can move while a slice is cached: the
            // live array is rebuilt each update. Check exactly those against the new index.
            let sliceLiveStable = true
            if (slice.liveWinnerRows.length > 0 && memo?.slices[i] === slice) {
                const liveRows = slice.liveWinnerRows
                for (let j = 0; j < liveRows.length; j++) {
                    const row = liveRows[j]
                    if ((liveIndex!.get(row.item as ActivityItem) ?? Number.MAX_SAFE_INTEGER) !== row.liveIndex) {
                        sliceLiveStable = false
                        liveRowsChanged = true
                        break
                    }
                }
            }
            // Ranks are only order keys and never leave the merge; a cached slice with an
            // unchanged rank map (and stable live indexes) already carries valid ones.
            const ranksValid = rankMapSame && memo.slices[i] === slice && sliceLiveStable
            if (!ranksValid) {
                for (let j = 0; j < winners.length; j++) {
                    const row = winners[j]
                    if (row.kind === 0) {
                        row.rank = (plan.rankById.get(row.rankId as string) ?? 0) + (row.series ? plan.eventCount : 0)
                    } else {
                        row.liveIndex = liveIndex!.get(row.item as ActivityItem) ?? Number.MAX_SAFE_INTEGER
                    }
                }
            }
            for (let j = 0; j < slice.unknownEvents.length; j++) {
                const u = slice.unknownEvents[j]
                unknownRanked.push({
                    accountId: u.accountId,
                    rank: (plan.rankById.get(u.rankId) ?? 0) + (u.series ? plan.eventCount : 0),
                    localOrder: u.localOrder,
                })
            }
            for (const [key, rail] of slice.railLatest) {
                const current = railLatest.get(key)
                const currentTs = current === undefined ? undefined : railMs(current.timestamp)
                if (currentTs === undefined || railMs(rail.timestamp) > currentTs) railLatest.set(key, rail)
            }
            for (let j = 0; j < slice.undated.length; j++) {
                const output = slice.undated[j]
                undated.push({ index: liveIndex!.get(output.item) ?? Number.MAX_SAFE_INTEGER, entry: output.entry })
            }
        }

        // Replay the last merge's permutation only when every list's order keys are provably
        // unchanged; entries themselves are always read fresh from the current rows.
        let canReplay = false
        if (memo !== undefined && rankMapSame && !liveRowsChanged && memo.slices.length === slices.length) {
            canReplay = true
            for (let i = 0; i < slices.length; i++) {
                const slice = slices[i]
                if (memo.slices[i] === slice) continue
                if (memo.slices[i].accountId !== slice.accountId
                    || !sameRowOrder(memo.slices[i].winnerRows, slice.winnerRows)) {
                    canReplay = false
                    break
                }
            }
        }
        if (canReplay && memo?.order) {
            const next = new Uint32Array(slices.length)
            ordered = new Array(memo.order.length)
            for (let p = 0; p < memo.order.length; p++) {
                const i = memo.order[p]
                ordered[p] = slices[i].winnerRows[next[i]++]
            }
        } else {
            ordered = kWayMergeWinnerRows(slices, memo)
        }
        if (memo !== undefined) {
            memo.slices = slices
            memo.rankById = plan.rankById
            memo.eventCount = plan.eventCount
        }

        unknownRanked.sort((a, b) => a.rank - b.rank || a.localOrder - b.localOrder)
        unknown = unknownRanked.map(u => u.accountId)
        undated.sort((a, b) => a.index - b.index)
        undatedEntries = undated.map(row => row.entry)
    }

    let anyUnresolved = false
    for (let i = 0; i < slices.length; i++) {
        if (slices[i].hasUnresolved) {
            anyUnresolved = true
            break
        }
    }

    const dedupedList: HistoryEntry[] = new Array(ordered.length)
    const bestNamesByItemId = anyUnresolved ? new Map<string, { name: string; poster?: string }>() : null
    const unresolved: Array<{ index: number; itemId: string }> = []
    const markedRows: Array<{ index: number; watched: number }> = []
    for (let i = 0; i < ordered.length; i++) {
        const row = ordered[i]
        const entry = row.winnerEntry as HistoryEntry
        dedupedList[i] = entry
        if (row.marked) markedRows.push({ index: i, watched: row.markedWatched })
        if (!bestNamesByItemId) continue
        if (row.unresolved) {
            unresolved.push({ index: i, itemId: entry.itemId })
            continue
        }
        const existing = bestNamesByItemId.get(entry.itemId)
        if (!existing || entry.name.length > existing.name.length) {
            bestNamesByItemId.set(entry.itemId, { name: entry.name, poster: entry.poster || undefined })
        }
    }

    if (unknown.length > 0) {
        const removedNames = removedAccountLabels(unknown, id => accountMeta.has(id))
        if (removedNames.size > 0) {
            for (let i = 0; i < dedupedList.length; i++) {
                const entry = dedupedList[i]
                if (!entry.isFromEventLog || accountMeta.has(entry.accountId)) continue
                dedupedList[i] = {
                    ...entry,
                    accountName: removedNames.get(entry.accountId) ?? 'Removed account',
                    accountColorIndex: 0,
                }
            }
        }
    }

    if (bestNamesByItemId) {
        for (const row of unresolved) {
            const best = bestNamesByItemId.get(row.itemId)
            if (best) {
                const current = dedupedList[row.index]
                dedupedList[row.index] = { ...current, name: best.name, poster: current.poster || best.poster || current.poster }
            }
        }
    }
    for (const row of markedRows) dedupedList[row.index] = { ...dedupedList[row.index], marked: true, watched: row.watched }

    const inProgressLive: ActivityItem[] = []
    for (let i = 0; i < liveItems.length; i++) {
        const item = liveItems[i]
        if (!item.isInProgress) continue
        if (input.accountId !== undefined && item.accountId !== input.accountId) continue
        inProgressLive.push(item)
    }
    const keyed = inProgressLive.map(item => ({
        ...item,
        key: `${input.ctxOf(item.accountId, item.sourceConnectionId)}:${getEpisodeIdentity(item.itemId, item.uniqueItemId, item.season, item.episode, item.type)}`,
    }))
    // The rest spread makes every returned row a fresh copy, never a library-cache reference.
    const inProgress = reconcileRailProgressFromLatest(keyed, railLatest).map(({ key: _key, ...item }) => item)

    return {
        history: dedupedList,
        undatedSeriesTime: undatedEntries,
        inProgress,
        hasEventLog: events.length > 0,
    }
}

export function deriveCombinedWatchHistory(
    { events, liveItems, accounts, ctxOf, accountId, deletedEventKeys, savedEpisodeEvents, rollupMonths = {} }: WatchHistoryInput,
    plan: WatchScopePlan,
    accountMeta: ReadonlyMap<string, AccountMeta>,
): DerivedWatchHistory {
    const orderedEvents = accountId ? events.filter(e => e.accountId === accountId) : events
    const orderedLive = accountId ? liveItems.filter(i => i.accountId === accountId) : liveItems
    const combined = deriveWatchScope(
        accountId ?? '',
        orderedEvents,
        orderedLive,
        ctxOf,
        accountMeta,
        deletedEventKeys,
        savedEpisodeEvents,
        rollupMonths,
        liveItems,
        false,
        false,
    )
    return mergeWatchScopes([combined], { events, liveItems, accounts, accountMeta, accountId, plan, ctxOf })
}

export function deriveWatchHistory(input: WatchHistoryInput): DerivedWatchHistory {
    const { events, liveItems, accounts, ctxOf, accountId, deletedEventKeys, savedEpisodeEvents, rollupMonths = {} } = input
    const plan = planWatchScopes(events, liveItems, accountId, deletedEventKeys)
    const accountMeta = accountMetaOf(accounts)
    const collided = accountId !== undefined
        ? hasLiveCtxCollisionForAccount(
            accountId,
            plan.eventsByAccount.get(accountId) ?? EMPTY_EVENTS,
            plan.liveByAccount.get(accountId) ?? EMPTY_LIVE,
            liveItems,
            ctxOf,
        )
        : hasCrossAccountCtxCollision(events, liveItems, accounts, ctxOf)
    if (collided) return deriveCombinedWatchHistory(input, plan, accountMeta)
    const single = plan.accountIds.length <= 1
    const slices = plan.accountIds.map(id => deriveWatchScope(
        id,
        plan.eventsByAccount.get(id) ?? EMPTY_EVENTS,
        plan.liveByAccount.get(id) ?? EMPTY_LIVE,
        ctxOf,
        accountMeta,
        deletedEventKeys,
        savedEpisodeEvents,
        rollupMonths,
        undefined,
        true,
        !single,
    ))
    if (slices.length > 1 && slices.some(s => s.hasNaNTime)) return deriveCombinedWatchHistory(input, plan, accountMeta)
    return mergeWatchScopes(slices, { events, liveItems, accounts, accountMeta, accountId, plan, ctxOf })
}

const EMPTY_EVENTS: WatchEvents = []
const EMPTY_LIVE: ActivityItem[] = []
const EMPTY_IDS: Set<string> = new Set()
