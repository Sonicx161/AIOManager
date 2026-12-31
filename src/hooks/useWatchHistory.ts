import { useMemo, useState, useEffect, useDeferredValue, useRef } from 'react'
import { useWatchEventStore } from '@/store/watchEventStore'
import { useLibraryCache } from '@/store/libraryCache'
import { useAccountStore } from '@/store/accountStore'
import { ActivityItem, SavedEpisodesSummary } from '@/types/activity'
import { getEpisodeIdentity, historyEntryToActivityItem } from '@/lib/activity-utils'
import { fetchCinemetaSlimResult } from '@/lib/cinemeta-cache'
import { resolveUnrecordedEpisodes } from '@/lib/episode-resolution'
import { useJellyfinActivity, type MediaReadIssue } from '@/hooks/useJellyfinActivity'
import { activityNowStatus, collapseImportedCopies, mergeMediaHistory, mergeMediaItems } from '@/lib/jellyfin/activity'
import { usePacedValue } from '@/hooks/usePacedValue'
import { tmdbAliasVersion } from '@/lib/activity-id-alias'
import { stremioConnectionsOf, stremioScopeResolver } from '@/lib/connection-identity'
import { createWorkspaceResetSubscription } from '@/lib/workspace-reset-subscription'
import type { DerivedWatchHistory } from '@/lib/watch-history-derive'
import { createIncrementalWatchHistoryDeriver } from '@/lib/watch-history-incremental'
import { sortByDescendingKey } from '@/lib/sort-keys'
import { validTombstoneTs } from '@/lib/event-tombstones'

const GENRE_CACHE_STORAGE_KEY = 'aio-genre-map-v1'
let _genreCache: Map<string, string[]> | null = null

// Cold-load derivation pacing: per-account watch-event diffs publish in a burst
// while the library loads, and every intermediate publication used to trigger a
// full history derivation. While a library load is active the
// events input to the big derivation is re-derived at most this often; the
// trailing edge always carries the newest events and the load ending delivers
// the final state immediately, so partial results stay usable and incremental
// single-change publications outside a load are unaffected.
const HISTORY_LOAD_PACE_MS = 1200
const GENRE_RETRY_BASE_MS = 30_000
const GENRE_RETRY_MAX_MS = 300_000
const GENRE_GIVE_UP_AFTER = 4
const GENRE_SKIPPED_RETRY_MS = 60_000
// Exhausted titles get one visible probe per window so a mounted history can recover.
const GENRE_EXHAUSTED_PROBE_MS = 10 * 60_000
const NO_WATCH_EVENTS: ReturnType<typeof useWatchEventStore.getState>['events'] = []
const NO_LIBRARY_ITEMS: ReturnType<typeof useLibraryCache.getState>['items'] = []
const NO_HISTORY_ACCOUNTS: ReturnType<typeof useAccountStore.getState>['accounts'] = []
const NO_DELETED_EVENT_KEYS: ReturnType<typeof useWatchEventStore.getState>['deletedEventKeys'] = {}
const NO_MEDIA_HISTORY: ActivityItem[] = []
const NO_SAVED_EPISODES: SavedEpisodeIndex = new Map()

type WatchEvents = ReturnType<typeof useWatchEventStore.getState>['events']
type HistoryAccounts = ReturnType<typeof useAccountStore.getState>['accounts']
type ScopeOf = (accountId: string, sourceConnectionId?: string) => string
type SavedEpisodeIndex = Map<string, Array<{ season?: number; episode?: number }>>
interface HistoryIdentity { accounts: HistoryAccounts; ctxOf: ScopeOf }

const NO_HISTORY_IDENTITY: HistoryIdentity = { accounts: NO_HISTORY_ACCOUNTS, ctxOf: stremioScopeResolver(NO_HISTORY_ACCOUNTS) }

let historyIdentityCache: { accounts: HistoryAccounts; key: string; value: HistoryIdentity } | null = null
let savedEpisodeIndexCache: { events: WatchEvents; key: string; ctxOf: ScopeOf; value: SavedEpisodeIndex } | null = null
let derivedHistoryCache: { deps: unknown[]; value: DerivedWatchHistory } | null = null
let combinedHistoryCache: { deps: unknown[]; genreMap: Map<string, string[]>; value: HistoryEntry[] } | null = null
const incrementalDeriver = createIncrementalWatchHistoryDeriver()

export function resetWatchHistoryCaches(): void {
    historyIdentityCache = null
    savedEpisodeIndexCache = null
    derivedHistoryCache = null
    combinedHistoryCache = null
    incrementalDeriver.reset()
    workspaceSubscription.release()
}

const workspaceSubscription = createWorkspaceResetSubscription(resetWatchHistoryCaches, import.meta.hot)

function historyIdentityOf(accounts: HistoryAccounts): HistoryIdentity {
    const cached = historyIdentityCache
    if (cached?.accounts === accounts) return cached.value
    const key = JSON.stringify(accounts.map(a => [a.id, a.name, a.email, a.primaryConnectionId, stremioConnectionsOf(a.connections).map(c => c.id)]))
    const value = cached?.key === key ? cached.value : { accounts, ctxOf: stremioScopeResolver(accounts) }
    historyIdentityCache = { accounts, key, value }
    workspaceSubscription.ensure()
    return value
}

// An episode counts as confirmed-watched when it is a bitfield recovery, carries the
// positive per-episode flag (recordBackfillEpisodes stamps it onto real events the
// verified bitfield covers), or measurably completed a known duration (>= 95%). Mere
// watch time or aggregate counts never qualify: a 20% partial is not a completion.
const isConfirmedSavedEpisode = (e: WatchEvents[number]): boolean => {
    if (e.backfill) return true
    if ((e.flaggedWatched ?? 0) > 0) return true
    return e.duration > 0 && (e.time_watched || 0) >= 0.95 * e.duration
}
const hasValidEpisodeAnchor = (e: { season?: number; episode?: number }): boolean =>
    e.season != null && e.episode != null
    && Number.isInteger(e.season) && Number.isInteger(e.episode)
    && e.episode > 0

// Content key over every field the index derives from: identity plus WHY an event
// counts (backfill detection, stamped flag, measured completion). Annotations land
// without touching detected_ts, so the flag token is what forces the rebuild; plain
// progress wiggle below the completion threshold never churns the key.
function savedEpisodeContentKey(events: WatchEvents): string {
    let k = ''
    for (const e of events) {
        if (!hasValidEpisodeAnchor(e)) continue
        const id = `${e.id}|${e.accountId}|${e.sourceConnectionId ?? ''}|${e.itemId}|${e.season}|${e.episode}`
        if (e.backfill) { k += `${id}:b:${e.detected_ts};`; continue }
        if ((e.flaggedWatched ?? 0) > 0) { k += `${id}:f;`; continue }
        if (e.duration > 0 && (e.time_watched || 0) >= 0.95 * e.duration) k += `${id}:m;`
    }
    return k
}

function savedEpisodeIndexOf(events: WatchEvents, ctxOf: ScopeOf): SavedEpisodeIndex {
    const cached = savedEpisodeIndexCache
    if (cached && cached.events === events && cached.ctxOf === ctxOf) return cached.value
    const key = savedEpisodeContentKey(events)
    let value = cached && cached.key === key && cached.ctxOf === ctxOf ? cached.value : null
    if (!value) {
        value = new Map()
        for (const e of events) {
            if (!hasValidEpisodeAnchor(e) || !isConfirmedSavedEpisode(e)) continue
            const scopeKey = `${ctxOf(e.accountId, e.sourceConnectionId)}:${e.itemId}`
            const arr = value.get(scopeKey)
            if (arr) arr.push({ season: e.season, episode: e.episode })
            else value.set(scopeKey, [{ season: e.season, episode: e.episode }])
        }
    }
    savedEpisodeIndexCache = { events, key, ctxOf, value }
    workspaceSubscription.ensure()
    return value
}

function withGenres(entries: HistoryEntry[], genreMap: ReadonlyMap<string, string[]>): HistoryEntry[] {
    return entries.map(entry => {
        if (!entry.isFromEventLog) return entry
        const genres = genreMap.get(entry.itemId)
        return genres === entry.genres ? entry : { ...entry, genres }
    })
}

/** Reference equality over a deps tuple (for the interrupted-render caches below). */
function depsEqual(a: unknown[], b: unknown[]): boolean {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
    return true
}

/**
 * Continue Watching order: actively playing sessions, then paused live sessions and
 * recently active progress, then everything else. Newest first within a tier; full
 * ties (tier, timestamp) break on id so the order is deterministic across loads.
 * Ordering only, nothing is dropped.
 */
export function orderContinueWatching(items: readonly ActivityItem[], now = Date.now()): ActivityItem[] {
    const byId = (a: ActivityItem, b: ActivityItem) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    const ranked = items.map(item => {
        const status = activityNowStatus(item, now)
        const tier = status === 'playing' ? 0 : status ? 1 : 2
        const time = item.timestamp.getTime()
        return { item, tier, time: Number.isFinite(time) ? time : 0 }
    })
    ranked.sort((a, b) => a.tier - b.tier || b.time - a.time || byId(a.item, b.item))
    return ranked.map(entry => entry.item)
}

function loadGenreCache(): Map<string, string[]> {
    if (_genreCache) return _genreCache
    try {
        const raw = localStorage.getItem(GENRE_CACHE_STORAGE_KEY)
        _genreCache = raw ? new Map(JSON.parse(raw) as Array<[string, string[]]>) : new Map()
    } catch {
        _genreCache = new Map()
    }
    return _genreCache
}

function saveGenreCache(map: Map<string, string[]>) {
    _genreCache = map
    try { localStorage.setItem(GENRE_CACHE_STORAGE_KEY, JSON.stringify([...map])) } catch {}
}

/**
 * A unified watch history entry combining the richness of WatchEvents
 * (real timestamps, per-episode history) with live ActivityItem state
 * (current progress, poster, account metadata).
 */
export interface HistoryEntry {
    id: string
    itemId: string
    video_id: string      // episode-aware ID (distinct from the base itemId)
    accountId: string
    accountName: string
    accountColorIndex: number

    name: string
    type: string
    poster: string
    season?: number
    episode?: number

    timestamp: Date
    firstWatched?: Date    // maps to Stremio's _ctime
    detectedAt?: Date

    duration: number
    watched: number        // ms watched this session
    progress: number
    overallTimeWatched?: number
    timeWatched?: number
    timesWatched?: number
    flaggedWatched?: number

    isInProgress: boolean
    isFromEventLog: boolean
    source?: string
    /** Exact remote login this entry came from (same-platform multiplicity); absent = canonical/legacy. */
    sourceConnectionId?: ActivityItem['sourceConnectionId']
    readOnly?: ActivityItem['readOnly']
    mediaObservation?: ActivityItem['mediaObservation']
    mediaSources?: string[]
    mediaTargets?: ActivityItem['mediaTargets']
    backfill?: boolean     // recovered from the watched-bitfield (synthetic timestamp)
    /** Imported saved watch state: no real watch dates; presented as saved state, never a dated watch. */
    importedSavedState?: boolean
    marked?: boolean
    timeApproximate?: boolean
    /** Verified saved-episode summary recovered from the watched bitfield (series aggregates). */
    savedEpisodes?: SavedEpisodesSummary
    genres?: string[]

    // Live overlay (only on the newest event of this play identity when it is also in the
    // current library; live-only entries always carry it)
    liveProgress?: number
    liveWatched?: number
    liveEpisode?: string
    pointerInWatchedList?: boolean | null
}

function sameRefList(a: readonly unknown[] | undefined, b: readonly unknown[] | undefined): boolean {
    if (a === b) return true
    if (!a || !b || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
    return true
}

// collapseImportedCopies can only change rows when a non-Stremio copy or an import
// burst is present (settleBursts is the identity without either); this probe is a
// superset of its copy condition, so any doubt still runs the full helper.
function hasImportedCopyCandidate(items: readonly ActivityItem[]): boolean {
    for (const item of items) {
        if ((item.source !== undefined && item.source !== 'stremio') || (item as { importBurst?: unknown }).importBurst) return true
    }
    return false
}

// resolveUnrecordedEpisodes returns its input unchanged when no orphan-shaped row
// exists; the probe mirrors its orphan condition exactly.
function hasUnrecordedEpisodeCandidate(items: readonly ActivityItem[]): boolean {
    for (const item of items) {
        if ((item.type === 'series' || item.type === 'anime' || item.type === 'episode')
            && item.importedSavedState !== true
            && !(Number.isInteger(item.episode) && (item.episode as number) > 0)) return true
    }
    return false
}

/**
 * Merge derived history with media-server rows: tombstone filter, media merge,
 * imported-copy collapse, unrecorded-episode resolution, then reattach to the
 * derived entries. Unchanged entries keep their object identity so downstream
 * same-index row reuse (mapHistoryRows) survives the combine; no state is
 * retained here beyond the call, so workspace resets need no extra invalidation.
 */
export function combineWatchHistory(
    history: HistoryEntry[],
    mediaHistory: ActivityItem[],
    deletedEventKeys: Record<string, number>,
    ctxOf: ScopeOf,
    genreMap: ReadonlyMap<string, string[]>,
): HistoryEntry[] {
    const byId = new Map(history.map(entry => [entry.id, entry]))
    const notDeleted = (item: ActivityItem) => {
        const deletedAt = validTombstoneTs(deletedEventKeys[`${ctxOf(item.accountId, item.sourceConnectionId)}:${getEpisodeIdentity(item.itemId, item.uniqueItemId, item.season, item.episode, item.type)}`])
        return deletedAt === undefined || item.timestamp.getTime() > deletedAt
    }
    const filteredMedia = mediaHistory.filter(notDeleted)
    const preMap = history.map(historyEntryToActivityItem)
    // mergeMediaHistory with no incoming rows is an array copy of its input, which
    // the following read-only helpers never mutate.
    const merged = filteredMedia.length === 0 ? preMap : mergeMediaHistory(preMap, filteredMedia)
    const collapsed = hasImportedCopyCandidate(merged) ? collapseImportedCopies(merged) : merged
    const resolved = hasUnrecordedEpisodeCandidate(collapsed) ? resolveUnrecordedEpisodes(collapsed) : collapsed
    const reused = new Set<HistoryEntry>()
    const entries: HistoryEntry[] = resolved.map(item => {
        const existing = byId.get(item.id)
        if (!existing) return { ...item, video_id: item.uniqueItemId, isFromEventLog: false }
        const poster = item.poster || existing.poster
        if (poster === existing.poster
            && sameRefList(item.mediaSources, existing.mediaSources)
            && sameRefList(item.mediaTargets, existing.mediaTargets)
            && !reused.has(existing)) {
            // The spread would be shallow-equal; returning the entry itself keeps
            // downstream identity reuse. The set keeps duplicate ids from sharing
            // one object twice in a single output.
            reused.add(existing)
            return existing
        }
        return { ...existing, poster, mediaSources: item.mediaSources, mediaTargets: item.mediaTargets }
    })
    // A stable descending sort of a non-increasing sequence is the identity.
    let descending = true
    let previous = Infinity
    for (const entry of entries) {
        const time = entry.timestamp.getTime()
        if (!(time <= previous)) { descending = false; break }
        previous = time
    }
    const sorted = descending ? entries : sortByDescendingKey(entries, entry => entry.timestamp.getTime())
    return withGenres(sorted, genreMap)
}

export interface WatchHistoryResult {
    refreshMedia: () => void
    mediaIssues: MediaReadIssue[]
    /** True while Jellyfin media reads (head, archive, sessions) or their identity enrichment are in flight. */
    mediaSettling: boolean
    history: HistoryEntry[]
    /** Measured counters that can contribute to all-time hours without a dated history row. */
    undatedSeriesTime: HistoryEntry[]
    // Items currently in progress (timeOffset > 0, progress < 90) from live state
    inProgress: ActivityItem[]
    hasEventLog: boolean
    loading: boolean
}

export interface WatchHistoryOptions {
    /** Resolve missing genres from Cinemeta in the background. Default true; pages that never render genres opt out. */
    genres?: boolean
    /** Poll Jellyfin live sessions. Default true; pages that never show live playback opt out. */
    sessions?: boolean
    /** Jellyfin media reads (head, archive walks, sessions). Views that filter Jellyfin rows out opt out entirely. */
    media?: boolean
    /** Keep measured Stremio series time without a dated play in all-time statistics. */
    includeUndatedSeriesTime?: boolean
}

/** Cinemeta ids whose genres still need fetching; empty when the crawl is opted out. */
export function genreCrawlTargets(
    events: ReadonlyArray<{ itemId?: string; type?: string }> | undefined,
    genreMap: ReadonlyMap<string, string[]>,
    genresEnabled: boolean,
): { seen: Set<string>; needs: string[]; typeByItemId: Map<string, string | undefined> } {
    const seen = new Set<string>()
    const typeByItemId = new Map<string, string | undefined>()
    if (!genresEnabled || !events || events.length === 0) return { seen, needs: [], typeByItemId }
    for (const e of events) {
        const id = e.itemId
        if (id && id.startsWith('tt') && !seen.has(id)) {
            seen.add(id)
            typeByItemId.set(id, e.type)
        }
    }
    return { seen, needs: [...seen].filter(id => !genreMap.has(id)), typeByItemId }
}

const NO_SESSION_POLL = { sessions: false } as const
const DEFAULT_MEDIA_OPTIONS = {} as const

export function useWatchHistory(accountId?: string, enabled = true, options?: WatchHistoryOptions): WatchHistoryResult {
    const genresEnabled = options?.genres !== false
    const media = useJellyfinActivity(accountId, enabled && options?.media !== false, options?.sessions === false ? NO_SESSION_POLL : DEFAULT_MEDIA_OPTIONS)
    const rawEvents = useWatchEventStore(s => enabled ? s.events : NO_WATCH_EVENTS)
    const rawLiveItems = useLibraryCache(s => enabled ? s.items : NO_LIBRARY_ITEMS)
    const loading = useLibraryCache(s => enabled && s.loading)
    const accounts = useAccountStore(s => enabled ? s.accounts : NO_HISTORY_ACCOUNTS)
    const deletedEventKeys = useWatchEventStore(s => enabled ? s.deletedEventKeys : NO_DELETED_EVENT_KEYS)
    const rollupMonths = useWatchEventStore(s => enabled ? s.rollups.byMonth : undefined)
    // Ownership, canonical-login changes and deletions invalidate a paced snapshot
    // immediately. A delayed event array must never outlive its identity context.
    const historyIdentity = useMemo(() => enabled ? historyIdentityOf(accounts) : NO_HISTORY_IDENTITY, [enabled, accounts])
    const pacingScope = useMemo(() => [historyIdentity, accountId, deletedEventKeys], [historyIdentity, accountId, deletedEventKeys])
    const pacedEvents = usePacedValue(rawEvents, HISTORY_LOAD_PACE_MS, loading, pacingScope)
    const historyInput = useMemo(() => ({ events: pacedEvents, liveItems: rawLiveItems, scope: pacingScope }), [pacedEvents, rawLiveItems, pacingScope])
    const deferredInput = useDeferredValue(historyInput)
    const { events, liveItems } = deferredInput.scope === pacingScope
        ? deferredInput
        : { events: rawEvents, liveItems: rawLiveItems }
    const [genreMap, setGenreMap] = useState<Map<string, string[]>>(loadGenreCache)
    const [genreRetryTick, setGenreRetryTick] = useState(0)
    const genreFailuresRef = useRef(new Map<string, { count: number; nextAt: number }>())

    // Canonical-aware origin context: the CURRENT canonical login's items/events share the
    // bare account scope with legacy and server-merged canonical rows (so one watch never
    // shows twice), while every other login keeps its `accountId::connectionId` scope.
    // Post-promotion, the demoted login's frozen scopeKeys (rewritten by the migration)
    // agree with this computation. The legacy `${accountId}:stremio` marker is the
    // attribution of a possibly removed login and never folds onto a stored connection.
    const ctxOf = historyIdentity.ctxOf

    const baseDerivationRef = useRef<{ deps: unknown[]; value: DerivedWatchHistory } | null>(null)

    // Verified saved-episode recoveries per series scope. Derived from the RAW event stream
    // (not the paced/deferred input): the aggregate live items arrive as soon as the library
    // loads, while the paced events snapshot can lag a beat, so deriving the index from the
    // paced input would blank the counts on every load. The cache is keyed by backfill
    // content, so publications that don't touch backfill events reuse the same Map and never
    // re-run the big derivation below.
    const savedEpisodeEvents = useMemo(() => enabled ? savedEpisodeIndexOf(rawEvents, ctxOf) : NO_SAVED_EPISODES, [enabled, rawEvents, ctxOf])
    const { history, undatedSeriesTime, inProgress, hasEventLog } = useMemo(() => {
        // Interrupted-render cache: concurrent React restarts in-progress deferred
        // renders when higher-priority store publications arrive mid-derivation,
        // discarding the memoized result and re-executing this full-history pass.
        // Keying the result by its input references in a ref makes every restart a
        // reference comparison instead of a second O(events + live items) derivation.
        // The body is a pure derivation of the deps, so an abandoned attempt's value
        // is exactly what the committed attempt produces for the same inputs.
        const deps = [events, liveItems, historyIdentity, accountId, deletedEventKeys, savedEpisodeEvents, rollupMonths, tmdbAliasVersion()]
        const cached = [baseDerivationRef.current, derivedHistoryCache].find(entry => entry && depsEqual(entry.deps, deps))
        if (cached) {
            baseDerivationRef.current = cached
            return cached.value
        }
        const value = incrementalDeriver.derive({ events, liveItems, accounts: historyIdentity.accounts, ctxOf, accountId, deletedEventKeys, savedEpisodeEvents, rollupMonths })
        baseDerivationRef.current = { deps, value }
        if (enabled) derivedHistoryCache = baseDerivationRef.current
        return value
    }, [enabled, events, liveItems, historyIdentity, accountId, deletedEventKeys, savedEpisodeEvents, rollupMonths, ctxOf])

    useEffect(() => {
        const { seen, needs: allNeeds, typeByItemId } = genreCrawlTargets(events, genreMap, genresEnabled)
        const failures = genreFailuresRef.current
        const startedAt = Date.now()
        const visible = typeof document === 'undefined' || !document.hidden
        const needsGenres: string[] = []
        // Event publications may restart this effect while a retry is due in a
        // hidden tab. New titles still follow discovery behaviour below.
        for (const id of allNeeds) {
            const failure = failures.get(id)
            if (!failure) {
                needsGenres.push(id)
            } else if (visible && failure.nextAt <= startedAt) {
                needsGenres.push(id)
            }
        }
        let cancelled = false
        let retryTimer: ReturnType<typeof setTimeout> | undefined
        let onVisible: (() => void) | undefined
        const armRetry = () => {
            let nextAt = Infinity
            for (const id of allNeeds) {
                const failure = failures.get(id)
                if (failure) nextAt = Math.min(nextAt, failure.nextAt)
            }
            if (nextAt === Infinity) return
            const fire = () => {
                if (cancelled) return
                if (typeof document !== 'undefined' && document.hidden) {
                    onVisible = () => {
                        if (document.hidden) return
                        document.removeEventListener('visibilitychange', onVisible!)
                        onVisible = undefined
                        fire()
                    }
                    document.addEventListener('visibilitychange', onVisible)
                    return
                }
                setGenreRetryTick(t => t + 1)
            }
            retryTimer = setTimeout(fire, Math.max(0, nextAt - Date.now()))
        }
        if (needsGenres.length === 0) {
            armRetry()
            return () => {
                cancelled = true
                if (retryTimer) clearTimeout(retryTimer)
                if (onVisible) document.removeEventListener('visibilitychange', onVisible)
            }
        }
        const BATCH = 100
        const results = new Map<string, string[]>()
        const failed = new Set<string>()
        const transientIds = new Set<string>()
        // A shared fallback pause can suppress work without representing a failed
        // request. Keep it on the retry schedule without spending the failure budget.
        const skippedIds = new Set<string>()
        ;(async () => {
            if (import.meta.env?.DEV) console.log('[GenreResolve] processing', needsGenres.length, 'items,', seen.size, 'tt items found')
            // Up to 4 genre slices crawl at once; the shared Cinemeta batch cap
            // (4 concurrent POSTs) is the real upstream bound.
            const slices: string[][] = []
            for (let i = 0; i < needsGenres.length; i += BATCH) slices.push(needsGenres.slice(i, i + BATCH))
            let nextSlice = 0
            await Promise.all(Array.from({ length: Math.min(4, slices.length) }, async () => {
                while (nextSlice < slices.length) {
                    if (cancelled) return
                    const batch = slices[nextSlice++]
                    await Promise.all(batch.map(async id => {
                        const { slim: meta, transient, skipped } = await fetchCinemetaSlimResult(id, typeByItemId.get(id))
                        if (meta?.genres?.length) results.set(id, meta.genres)
                        else if (skipped) skippedIds.add(id)
                        else if (transient) transientIds.add(id)
                        else failed.add(id)
                    }))
                }
            }))
            if (cancelled) return
            if (!cancelled) {
                if (import.meta.env?.DEV) console.log('[GenreResolve] resolved', results.size, 'failed', failed.size, 'of', needsGenres.length)
                const merged = new Map(genreMap)
                let changed = false
                for (const [id, g] of results) { merged.set(id, g); changed = true; failures.delete(id) }
                for (const id of failed) { failures.delete(id); if (!merged.has(id)) { merged.set(id, []); changed = true } }
                for (const id of merged.keys()) {
                    if (!seen.has(id)) { merged.delete(id); changed = true }
                }
                const finishedAt = Date.now()
                for (const id of transientIds) {
                    const count = (failures.get(id)?.count ?? 0) + 1
                    const delay = count >= GENRE_GIVE_UP_AFTER
                        ? GENRE_EXHAUSTED_PROBE_MS
                        : Math.min(GENRE_RETRY_BASE_MS * 2 ** (count - 1), GENRE_RETRY_MAX_MS)
                    failures.set(id, { count, nextAt: finishedAt + delay })
                }
                for (const id of skippedIds) {
                    const count = failures.get(id)?.count ?? 0
                    failures.set(id, { count, nextAt: finishedAt + GENRE_SKIPPED_RETRY_MS })
                }
                // Publishing an unchanged map re-runs this effect, which would spin while transient ids sit in backoff.
                if (changed) {
                    saveGenreCache(merged)
                    setGenreMap(merged)
                }
                armRetry()
            }
        })()
        return () => {
            cancelled = true
            if (retryTimer) clearTimeout(retryTimer)
            if (onVisible) document.removeEventListener('visibilitychange', onVisible)
        }
    }, [events, genreMap, genresEnabled, genreRetryTick])

    const combinedHistoryCacheRef = useRef<{ deps: unknown[]; genreMap: Map<string, string[]>; value: HistoryEntry[] } | null>(null)
    const mediaHistory = media.history.length > 0 ? media.history : NO_MEDIA_HISTORY
    const combinedHistory = useMemo(() => {
        // Same interrupted-render cache as the base derivation: the merge below walks
        // every history + media row and restarts pay full price without it.
        const deps = [history, mediaHistory, deletedEventKeys, ctxOf]
        const candidates = [combinedHistoryCacheRef.current, combinedHistoryCache].filter(entry => entry && depsEqual(entry.deps, deps))
        const cached = candidates.find(entry => entry?.genreMap === genreMap) ?? candidates[0]
        if (cached) {
            combinedHistoryCacheRef.current = cached.genreMap === genreMap ? cached : { deps, genreMap, value: withGenres(cached.value, genreMap) }
            if (enabled) combinedHistoryCache = combinedHistoryCacheRef.current
            return combinedHistoryCacheRef.current.value
        }
        combinedHistoryCacheRef.current = { deps, genreMap, value: combineWatchHistory(history, mediaHistory, deletedEventKeys, ctxOf, genreMap) }
        if (enabled) combinedHistoryCache = combinedHistoryCacheRef.current
        return combinedHistoryCacheRef.current.value
    }, [enabled, history, mediaHistory, deletedEventKeys, ctxOf, genreMap])
    const combinedInProgress = useMemo(() => {
        const notDeleted = (item: ActivityItem) => {
            const deletedAt = validTombstoneTs(deletedEventKeys[`${ctxOf(item.accountId, item.sourceConnectionId)}:${getEpisodeIdentity(item.itemId, item.uniqueItemId, item.season, item.episode, item.type)}`])
            return deletedAt === undefined || item.timestamp.getTime() > deletedAt
        }
        return orderContinueWatching(mergeMediaItems(inProgress, media.inProgress.filter(notDeleted)))
    }, [inProgress, media.inProgress, deletedEventKeys, ctxOf])
    const includeUndatedSeriesTime = options?.includeUndatedSeriesTime === true
    const selectedHistory = useMemo(() => includeUndatedSeriesTime && undatedSeriesTime.length > 0
        ? [...combinedHistory, ...undatedSeriesTime]
        : combinedHistory, [includeUndatedSeriesTime, combinedHistory, undatedSeriesTime])
    return { history: selectedHistory, undatedSeriesTime, inProgress: combinedInProgress, hasEventLog, loading: loading || media.initialLoading, mediaSettling: media.mediaSettling, refreshMedia: media.refresh, mediaIssues: media.readIssues }
}
