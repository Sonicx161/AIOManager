import type { useWatchEventStore } from '@/store/watchEventStore'
import type { ActivityItem } from '@/types/activity'
import { tmdbAliasVersion } from '@/lib/activity-id-alias'
import {
    accountMetaOf,
    deriveCombinedWatchHistory,
    deriveWatchHistory,
    deriveWatchScope,
    hasCrossAccountCtxCollision,
    hasLiveCtxCollisionForAccount,
    mergeWatchScopes,
    planWatchScopes,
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
    let lastCollisionEvents: WatchEvents | null = null
    let lastCollisionLive: ActivityItem[] | null = null
    let lastCollisionAccounts: WatchHistoryInput['accounts'] | null = null
    let lastCollisionCtxOf: WatchHistoryInput['ctxOf'] | null = null
    let lastCollision = false
    let lastPlanEvents: WatchEvents | null = null
    let lastPlanLive: ActivityItem[] | null = null
    let lastPlanDeleted: Record<string, number> | null = null
    let lastPlanAccountId: string | undefined
    let lastPlanAliasVersion = -1
    let lastPlan: WatchScopePlan | null = null
    let lastFullPlanEvents: WatchEvents | null = null
    let lastFullPlanLive: ActivityItem[] | null = null
    let lastFullPlanDeleted: Record<string, number> | null = null
    let lastFullPlanAliasVersion = -1
    let lastFullPlan: WatchScopePlan | null = null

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
            if (lastCollision) return deriveWatchHistory(input)
        }

        let plan: WatchScopePlan
        if (lastPlan && events === lastPlanEvents && liveItems === lastPlanLive
            && deletedEventKeys === lastPlanDeleted && accountId === lastPlanAccountId
            && aliasVersion === lastPlanAliasVersion) {
            plan = lastPlan
        } else if (accountId !== undefined && lastFullPlan && !lastFullPlan.hasCrossAccountDupId
            && events === lastFullPlanEvents && liveItems === lastFullPlanLive
            && deletedEventKeys === lastFullPlanDeleted && aliasVersion === lastFullPlanAliasVersion) {
            const scopeEvents = lastFullPlan.eventsByAccount.get(accountId)
            const scopeLive = lastFullPlan.liveByAccount.get(accountId)
            const scopeConnections = lastFullPlan.connectionsByAccount.get(accountId)
            plan = {
                eventsByAccount: scopeEvents ? new Map([[accountId, scopeEvents]]) : new Map(),
                liveByAccount: scopeLive ? new Map([[accountId, scopeLive]]) : new Map(),
                connectionsByAccount: scopeConnections ? new Map([[accountId, scopeConnections]]) : new Map(),
                accountIds: scopeEvents || scopeLive ? [accountId] : [],
                rankById: lastFullPlan.rankById,
                eventCount: lastFullPlan.eventCount,
                hasCrossAccountDupId: false,
            }
            lastPlan = plan
            lastPlanEvents = events
            lastPlanLive = liveItems
            lastPlanDeleted = deletedEventKeys
            lastPlanAccountId = accountId
            lastPlanAliasVersion = aliasVersion
        } else {
            plan = planWatchScopes(events, liveItems, accountId, deletedEventKeys)
            lastPlan = plan
            lastPlanEvents = events
            lastPlanLive = liveItems
            lastPlanDeleted = deletedEventKeys
            lastPlanAccountId = accountId
            lastPlanAliasVersion = aliasVersion
            if (accountId === undefined) {
                lastFullPlan = plan
                lastFullPlanEvents = events
                lastFullPlanLive = liveItems
                lastFullPlanDeleted = deletedEventKeys
                lastFullPlanAliasVersion = aliasVersion
            }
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
            return deriveCombinedWatchHistory(input, plan, accountMeta)
        }
        return mergeWatchScopes(slices, { events, liveItems, accounts, accountMeta, accountId, plan, ctxOf })
    }

    return {
        derive,
        reset: () => {
            cache.clear()
            lastCollisionEvents = null
            lastCollisionLive = null
            lastCollisionAccounts = null
            lastCollisionCtxOf = null
            lastCollision = false
            lastPlanEvents = null
            lastPlanLive = null
            lastPlanDeleted = null
            lastPlanAccountId = undefined
            lastPlanAliasVersion = -1
            lastPlan = null
            lastFullPlanEvents = null
            lastFullPlanLive = null
            lastFullPlanDeleted = null
            lastFullPlanAliasVersion = -1
            lastFullPlan = null
        },
    }
}
