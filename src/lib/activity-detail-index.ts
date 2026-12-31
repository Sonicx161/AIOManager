// Single-pass index derivation for the activity detail modal: one pass over
// precomputed identity keys and an accountsById map. Output matches the old scans.

import { buildEpisodeWatcherIndex, type EpisodeWatcherIndex } from './episode-watchers.ts'
import { crossLinkWatcherIndex, normalizeWatcherTitle, pushWatcherOnce, ttIdOf, type WatcherItemIdentity } from './watcher-identity.ts'

interface ActivityDetailHistoryRow {
    itemId: string
    name?: string | null
    type?: string | null
    accountId: string
    timestamp: Date
    season?: number
    episode?: number
    sourceConnectionId?: string | null
    backfill?: boolean
    flaggedWatched?: number
    duration: number
    progress: number
    poster?: string | null
}

interface ActivityDetailAccountLike {
    id: string
    name?: string
    email?: string
    emoji?: string
    avatar?: string
    hideLastWatched?: boolean
}

interface ActivityDetailItemLike {
    itemId?: string | null
    name?: string | null
    type?: string | null
    accountId?: string | null
    sourceConnectionId?: string | null
}

interface ActivityDetailRailWatcher {
    id: string
    name: string
    emoji?: string
    avatar?: string
}

interface ActivityDetailFilm {
    id: string
    title: string
    poster?: string
    type: string
    lastWatched: Date
}

interface ActivityDetailIndex {
    otherWatchers: Array<ActivityDetailRailWatcher & { lastWatched: Date }>
    watchersByItemId: Map<string, ActivityDetailRailWatcher[]>
    seriesWatchedEpisodes: Array<{ season: number; episode: number }> | undefined
    seriesEpisodeWatchers: EpisodeWatcherIndex | undefined
    accountFilms: {
        movies: ActivityDetailFilm[]
        series: ActivityDetailFilm[]
        anime: ActivityDetailFilm[]
        all: ActivityDetailFilm[]
        count: number
    } | null
}

const seriesLikeType = (t?: string | null) => t === 'series' || t === 'anime' || t === 'episode'

export interface ActivityDetailBase {
    watchersByItemId: Map<string, ActivityDetailRailWatcher[]>
}

// The history+accounts half (the bulk at 50k rows): memoized once by the modal, while only
// the target-dependent remainder is re-derived per navigation step.
export function buildActivityDetailBase(options: {
    history: readonly ActivityDetailHistoryRow[]
    accounts: readonly ActivityDetailAccountLike[]
}): ActivityDetailBase {
    const { history, accounts } = options
    const accountsById = new Map(accounts.map(a => [a.id, a]))
    const watchersByItemId = new Map<string, ActivityDetailRailWatcher[]>()
    const identityByKey = new Map<string, WatcherItemIdentity>()
    // Temporary id sets for long per-title lists only; discarded when the base returns.
    const seenByItemId = new Map<string, Set<string>>()
    for (const h of history) {
        if (!h.itemId) continue
        const acc = accountsById.get(h.accountId)
        if (!acc || acc.hideLastWatched) continue
        const watcher: ActivityDetailRailWatcher = { id: acc.id, name: acc.name || 'Account', emoji: acc.emoji, avatar: acc.avatar }
        const list = watchersByItemId.get(h.itemId)
        if (list) {
            const seen = pushWatcherOnce(list, watcher, seenByItemId.get(h.itemId))
            if (seen && !seenByItemId.has(h.itemId)) seenByItemId.set(h.itemId, seen)
        } else {
            watchersByItemId.set(h.itemId, [watcher])
            identityByKey.set(h.itemId, { itemId: h.itemId, name: h.name, type: h.type })
        }
    }
    crossLinkWatcherIndex(watchersByItemId, identityByKey)
    return { watchersByItemId }
}

export function buildActivityDetailIndex(options: {
    history: readonly ActivityDetailHistoryRow[]
    accounts: readonly ActivityDetailAccountLike[]
    item: ActivityDetailItemLike | null | undefined
    accountEntryId?: string | null
    privacyLevelNames?: number
    base?: ActivityDetailBase
}): ActivityDetailIndex {
    const { history, accounts, item, accountEntryId = null, privacyLevelNames = 0 } = options
    const accountsById = new Map(accounts.map(a => [a.id, a]))
    const { watchersByItemId } = options.base ?? buildActivityDetailBase({ history, accounts })

    const targetItemId = item?.itemId || null
    const targetAccountId = item?.accountId || null
    const targetType = item?.type ?? null
    const showTt = ttIdOf(targetItemId)
    const showNorm = normalizeWatcherTitle(item?.name)
    const showSeries = seriesLikeType(targetType)
    const targetSeriesLike = seriesLikeType(targetType)
    const wantedConnection = item?.sourceConnectionId ?? undefined

    const otherSeen = new Map<string, ActivityDetailRailWatcher & { lastWatched: Date }>()
    const watchedEpisodes: Array<{ season: number; episode: number }> = []
    const episodeRows: ActivityDetailHistoryRow[] = []
    const films = new Map<string, ActivityDetailFilm>()

    for (const h of history) {
        if (targetItemId) {
            let matches = false
            if (h.itemId === targetItemId) matches = true
            else {
                const ttH = ttIdOf(h.itemId)
                if (ttH && showTt) matches = ttH === showTt
                else if (seriesLikeType(h.type) === showSeries) {
                    const nameH = normalizeWatcherTitle(h.name)
                    matches = nameH.length > 0 && nameH === showNorm
                }
            }
            if (matches && h.accountId !== targetAccountId) {
                const acc = accountsById.get(h.accountId)
                if (acc && !acc.hideLastWatched) {
                    const prev = otherSeen.get(h.accountId)
                    if (!prev || h.timestamp > prev.lastWatched) {
                        otherSeen.set(h.accountId, { id: acc.id, name: acc.name || 'Account', emoji: acc.emoji, avatar: acc.avatar, lastWatched: h.timestamp })
                    }
                }
            }

            if (targetSeriesLike && h.itemId === targetItemId) {
                episodeRows.push(h)
                if (h.season != null && h.episode != null && Number.isInteger(h.season) && Number.isInteger(h.episode) && h.episode >= 1
                    && (!targetAccountId || h.accountId === targetAccountId)
                    && (h.sourceConnectionId ?? undefined) === wantedConnection) {
                    const confirmed = h.backfill === true
                        || (h.flaggedWatched ?? 0) > 0
                        || (h.duration > 0 && h.progress >= 95)
                    if (confirmed) watchedEpisodes.push({ season: h.season, episode: h.episode })
                }
            }
        }

        if (accountEntryId && h.accountId === accountEntryId) {
            const type = h.type === 'episode' ? 'series' : (h.type || 'movie')
            const existing = films.get(h.itemId)
            if (!existing || h.timestamp > existing.lastWatched) {
                films.set(h.itemId, { id: h.itemId, title: h.name || 'Unknown', poster: h.poster || undefined, type, lastWatched: h.timestamp })
            }
        }
    }

    const isSeriesTarget = !!targetItemId && targetSeriesLike
    const allFilms = [...films.values()].sort((a, b) => b.lastWatched.getTime() - a.lastWatched.getTime())
    return {
        otherWatchers: [...otherSeen.values()].sort((a, b) => b.lastWatched.getTime() - a.lastWatched.getTime()),
        watchersByItemId,
        seriesWatchedEpisodes: isSeriesTarget && watchedEpisodes.length > 0 ? watchedEpisodes : undefined,
        seriesEpisodeWatchers: isSeriesTarget
            ? buildEpisodeWatcherIndex({ itemId: targetItemId, history: episodeRows, accounts, privacyLevelNames })
            : undefined,
        accountFilms: accountEntryId
            ? {
                movies: allFilms.filter(f => f.type === 'movie'),
                series: allFilms.filter(f => f.type === 'series'),
                anime: allFilms.filter(f => f.type === 'anime'),
                all: allFilms,
                count: allFilms.length,
            }
            : null,
    }
}
