import type { useWatchEventStore } from '@/store/watchEventStore'
import type { ActivityItem } from '@/types/activity'
import { tmdbAliasVersion } from '@/lib/activity-id-alias'
import {
    accountMetaOf,
    applyLiveWatchItems,
    createMergeOrderMemo,
    deriveCombinedWatchHistory,
    deriveWatchHistory,
    deriveWatchScope,
    hasCrossAccountCtxCollision,
    hasLiveCtxCollisionForAccount,
    mergeWatchScopes,
    planHistoricalWatchEvents,
    type HistoricalWatchPlan,
    type MergeOrderMemo,
    type ScopeSlice,
    type WatchScopePlan,
} from '@/lib/watch-history-derive'
import type { DerivedWatchHistory, WatchHistoryInput } from '@/lib/watch-history-derive'

type WatchEvents = ReturnType<typeof useWatchEventStore.getState>['events']
type SavedEpisodeIndex = Map<string, Array<{ season?: number; episode?: number }>>
type RollupMonths = Readonly<Record<string, { minutes: number }>>

const EMPTY_EVENTS: WatchEvents = []
const EMPTY_LIVE: ActivityItem[] = []
const EMPTY_ROLLUPS: RollupMonths = {}

interface CachedScope extends ScopeSlice {
    ctxSig: string
    deleted: Record<string, number>
    saved: SavedEpisodeIndex
    rollups: RollupMonths
    aliasVersion: number
}

function sameItems<T>(a: readonly T[], b: readonly T[]): boolean {
    if (a === b) return true
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
    return true
}

interface Deriver {
    derive(input: WatchHistoryInput): DerivedWatchHistory
    reset(): void
}

// Incremental wrapper over the shared derivation: cache one scope slice per account and
// re-merge. It owns invalidation, slicing and merging; business rules live in watch-history-derive.
export function createIncrementalWatchHistoryDeriver(maxAccounts = 64): Deriver {
    const cache = new Map<string, CachedScope>()
    // Caller-owned merge memo: it lets the merge replay an unchanged winner order.
    let mergeMemo: MergeOrderMemo | undefined
    let lastCollisionEvents: WatchEvents | null = null
    let lastCollisionLive: ActivityItem[] | null = null
    let lastCollisionAccounts: WatchHistoryInput['accounts'] | null = null
    let lastCollisionCtxOf: WatchHistoryInput['ctxOf'] | null = null
    let lastCollision = false
    type CachedPlan = {
        historical: HistoricalWatchPlan
        liveItems: ActivityItem[]
        plan: WatchScopePlan
    }
    let planInputs: Pick<WatchHistoryInput, 'events' | 'deletedEventKeys' | 'accounts' | 'ctxOf'> & { aliasVersion: number } | undefined
    let full: CachedPlan | undefined
    let filtered: (CachedPlan & { accountId: string }) | undefined

    const derive = (input: WatchHistoryInput): DerivedWatchHistory => {
        const { events, liveItems, accounts, ctxOf, accountId, deletedEventKeys, savedEpisodeEvents } = input
        const rollupMonths = input.rollupMonths ?? EMPTY_ROLLUPS
        const aliasVersion = tmdbAliasVersion()

        if (accountId === undefined) {
            if (events !== lastCollisionEvents || liveItems !== lastCollisionLive
                || accounts !== lastCollisionAccounts || ctxOf !== lastCollisionCtxOf) {
                lastCollision = hasCrossAccountCtxCollision(events, liveItems, accounts, ctxOf)
                lastCollisionEvents = events
                lastCollisionLive = liveItems
                lastCollisionAccounts = accounts
                lastCollisionCtxOf = ctxOf
            }
            if (lastCollision) {
                mergeMemo = undefined
                return deriveWatchHistory(input)
            }
        }

        if (!planInputs || events !== planInputs.events || deletedEventKeys !== planInputs.deletedEventKeys
            || aliasVersion !== planInputs.aliasVersion || accounts !== planInputs.accounts || ctxOf !== planInputs.ctxOf) {
            planInputs = { events, deletedEventKeys, aliasVersion, accounts, ctxOf }
            full = filtered = undefined
            mergeMemo = undefined
        }
        const cachedPlan = accountId === undefined ? full : filtered?.accountId === accountId ? filtered : undefined
        let plan: WatchScopePlan
        if (cachedPlan?.liveItems === liveItems) {
            plan = cachedPlan.plan
        } else {
            let historical = cachedPlan?.historical
            // Cross-account duplicate IDs must be resolved after filtering to the selected account.
            if (!historical && accountId !== undefined && full && !full.historical.hasCrossAccountDupId) {
                const all = full.historical
                const rows = all.eventsByAccount.get(accountId)
                const connections = all.eventConnectionsByAccount.get(accountId)
                historical = {
                    ...all,
                    eventsByAccount: rows ? new Map([[accountId, rows]]) : new Map(),
                    eventConnectionsByAccount: connections ? new Map([[accountId, connections]]) : new Map(),
                }
            }
            historical ??= planHistoricalWatchEvents(events, accountId, deletedEventKeys)
            plan = applyLiveWatchItems(historical, liveItems, accountId)
            if (accountId === undefined) full = { historical, liveItems, plan }
            else filtered = { historical, liveItems, plan, accountId }
        }
        if (accountId !== undefined
            && !(events === lastCollisionEvents && liveItems === lastCollisionLive
                && accounts === lastCollisionAccounts && ctxOf === lastCollisionCtxOf && !lastCollision)
            && hasLiveCtxCollisionForAccount(
                accountId,
                plan.eventsByAccount.get(accountId) ?? EMPTY_EVENTS,
                plan.liveByAccount.get(accountId) ?? EMPTY_LIVE,
                liveItems,
                ctxOf,
            )) {
            mergeMemo = undefined
            return deriveWatchHistory(input)
        }
        const accountMeta = accountMetaOf(accounts)
        const needRanks = plan.accountIds.length > 1
        const ctxSigByAccount = new Map<string, string>()
        for (const [id, connections] of plan.connectionsByAccount) {
            const values = new Set<string>()
            for (const connection of connections) values.add(ctxOf(id, connection))
            ctxSigByAccount.set(id, [...values].sort().join('\u0000'))
        }

        const slices: ScopeSlice[] = []
        for (const id of plan.accountIds) {
            const scopeEvents = plan.eventsByAccount.get(id) ?? EMPTY_EVENTS
            const scopeLive = plan.liveByAccount.get(id) ?? EMPTY_LIVE
            const ctxSig = ctxSigByAccount.get(id) ?? ''
            const meta = accountMeta.get(id)
            const cached = cache.get(id)
            if (cached && (!needRanks || cached.hasRanks)
                && cached.ctxSig === ctxSig
                && cached.metaName === meta?.name
                && cached.colorIndex === (meta?.colorIndex ?? 0)
                && cached.deleted === deletedEventKeys
                && cached.saved === savedEpisodeEvents
                && cached.rollups === rollupMonths
                && cached.aliasVersion === aliasVersion
                && sameItems(cached.events, scopeEvents)
                && sameItems(cached.liveItems, scopeLive)) {
                cache.delete(id)
                cache.set(id, cached)
                slices.push(cached)
                continue
            }
            const slice: CachedScope = {
                ...deriveWatchScope(id, scopeEvents, scopeLive, ctxOf, accountMeta, deletedEventKeys, savedEpisodeEvents, rollupMonths, undefined, true, needRanks),
                ctxSig,
                deleted: deletedEventKeys,
                saved: savedEpisodeEvents,
                rollups: rollupMonths,
                aliasVersion,
            }
            cache.set(id, slice)
            while (cache.size > maxAccounts) {
                const oldest = cache.keys().next().value
                if (oldest === undefined) break
                cache.delete(oldest)
            }
            slices.push(slice)
        }

        if (slices.length > 1 && slices.some(s => s.hasNaNTime)) {
            mergeMemo = undefined
            return deriveCombinedWatchHistory(input, plan, accountMeta)
        }
        // The permutation references every slice. Do not retain evicted accounts
        // or a previous multi-account result after narrowing to one account.
        if (slices.length > 1 && slices.length <= maxAccounts) mergeMemo ??= createMergeOrderMemo()
        else mergeMemo = undefined
        return mergeWatchScopes(slices, { events, liveItems, accounts, accountMeta, accountId, plan, ctxOf, orderMemo: mergeMemo })
    }

    return {
        derive,
        reset: () => {
            cache.clear()
            mergeMemo = undefined
            lastCollisionEvents = null
            lastCollisionLive = null
            lastCollisionAccounts = null
            lastCollisionCtxOf = null
            lastCollision = false
            planInputs = undefined
            full = filtered = undefined
        },
    }
}
