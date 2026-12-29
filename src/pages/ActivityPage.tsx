import { triggerSync } from '@/lib/sync-trigger'
import { resetRouteScroll } from '@/lib/route-scroll'
import { getActiveWorkspaceId } from '@/lib/workspace-persistence'
import { ActivityFeed } from '@/components/activity/ActivityFeed'
import { MediaReadBanner } from '@/components/activity/MediaReadBanner'
import { lazyChunk } from '@/lib/lazy-chunk'
import { ContentRail, ContentRailSkeleton } from '@/components/ui/content-rail'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { AccountSwitcher } from '@/components/common/AccountSwitcher'
import { ActivityItem, LibraryItem } from '@/types/activity'
import { useAccountStore, getStremioAuthKey, getStremioConnection, getStremioConnections, getAccountEmail, hasPlatformConnection } from '@/store/accountStore'
import { useDiscoveryPrefs, useDiscoveryStore, CONTINUE_WATCHING_CONTEXT } from '@/store/discoveryStore'
import { useLibraryCache } from '@/store/libraryCache'
import { useWatchHistory } from '@/hooks/useWatchHistory'
import { isReadOnlyMediaActivity } from '@/lib/jellyfin/activity'
import { deleteJellyfinWatchItems, mediaDeleteTargets } from '@/lib/jellyfin/delete-history'
import { refreshJellyfinMedia } from '@/components/providers/useJellyfinMedia'
import { stremioClient } from '@/api/stremio-client'
import { decrypt } from '@/lib/crypto'
import { useAuthStore } from '@/store/authStore'
import { useSyncStore } from '@/store/syncStore'
import { useWatchEventStore } from '@/store/watchEventStore'
import { useUIStore } from '@/store/uiStore'
import { ActivityItemSkeleton, Skeleton } from '@/components/ui/skeleton'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { getCachedCinemetaName, watchContextKey, peerLoginLabel, canonicalStremioConnections, historyEntryToActivityItem } from '@/lib/activity-utils'
import { continueWatchingPosterFor, continueWatchingPosterIndex } from '@/lib/activity-cw-poster'
import { activitySearchHaystack, activityItemTimeMs } from '@/lib/activity-search-cache'
import { continueWatchingRail } from '@/lib/activity-continue-watching'
import { rollupMinutes } from '@/lib/activity-hours'
import { useSettledOnce } from '@/hooks/useSettledSignal'
import { useActivityMetadata } from '@/hooks/useActivityMetadata'
import { activityHistoryRows } from '@/lib/activity-history-rows'
import { needsEpisodeCatalog, planEpisodeBitfieldDelete, verifyEpisodeDeleteReadback } from '@/lib/episode-bitfield-delete'
import { isEpisodeScopedDelete, hasPendingRemoteDelete } from '@/lib/activity-delete-routing'
import { clearStremioRowHistory } from '@/lib/stremio-history-delete'
import { UNSAFE_EPISODE_LIST } from '@/lib/stremio-bitfield-guard'
import { resolveFreshSeriesVideos } from '@/lib/stremio-series-resolver'
import { watchFingerprint } from '@/lib/watch-state/records'
import type { Account } from '@/types/account'

import { FloatingActionBar } from '@/components/ui/floating-action-bar'
import { Grid, List, Search, Check, X } from 'lucide-react'
import { AnimatedRefreshIcon, AnimatedTrashIcon } from '@/components/ui/AnimatedIcons'
import { Suspense, useEffect, useState, useMemo, useRef, useCallback } from 'react'
import { useSearchParams } from 'react-router-dom'
import { toast } from '@/hooks/use-toast'
import { useDocumentTitle } from '@/hooks/use-document-title'
import { cn, maskNameLevel, maskEmailLevel } from '@/lib/utils'
import { SYNCED_SETTINGS_EVENT, type ActivitySettings } from '@/lib/synced-settings'
import { scheduleUndoable, usePendingUndoIds } from '@/lib/undo-action'
import { ConfirmationDialog } from '@/components/ui/confirmation-dialog'
import { OperationProgress } from '@/components/ui/operation-progress'
import { ToolbarShell } from '@/components/ui/toolbar-shell'
import { Tooltip } from '@/components/ui/tooltip'
import { UpNextCard } from '@/components/activity/UpNextCard'
import { AccountAvatar } from '@/components/accounts/AccountAvatar'
import { mapConcurrent } from '@/lib/concurrency'
import { getPlatformEntry } from '@/lib/platform-registry'
import { resolveStremioDeleteRoute, type StremioDeleteKeptReason } from '@/lib/activity-delete-target'
import { trace } from '@/lib/trace'

const ACTIVITY_ACCOUNT_DELETE_CONCURRENCY = 4
const CONTINUE_WATCHING_LIMIT = 24
const ACTIVITY_ITEM_DELETE_CONCURRENCY = 5

const ActivityDetailModal = lazyChunk(() => import('@/components/activity/ActivityDetailModal').then(m => ({ default: m.ActivityDetailModal })))
const ForYouPage = lazyChunk(() => import('@/components/for-you/ForYouPage').then(m => ({ default: m.ForYouPage })))
const AccountDetailPage = lazyChunk(() => import('@/components/for-you/AccountDetailPage').then(m => ({ default: m.AccountDetailPage })))

function ForYouFallback() {
    return (
        <div className="space-y-4" aria-busy="true">
            <div data-theme-part="skeleton" className="h-[clamp(280px,42vh,420px)] w-full animate-pulse rounded-3xl bg-muted/40" />
            <ContentRailSkeleton count={4} />
            <ContentRailSkeleton count={4} />
        </div>
    )
}

/** First-open placeholder while the lazy detail modal chunk loads: the sheet is already there, just empty. */
function ActivityDetailFallback({ open, onClose }: { open: boolean; onClose: () => void }) {
    return (
        <Dialog open={open} onOpenChange={next => { if (!next) onClose() }}>
            <DialogContent
                aria-busy="true"
                aria-label="Loading details"
                className="!grid-cols-none !gap-0 !p-0 flex flex-col overflow-hidden !h-[92vh] !max-h-[92vh] rounded-t-3xl sm:!max-w-6xl sm:!max-h-[92vh] sm:!h-auto text-card-foreground"
            >
                <DialogTitle className="sr-only">Loading details</DialogTitle>
                <div data-theme-part="skeleton" className="space-y-4 p-4">
                    <div className="flex items-center gap-3">
                        <Skeleton className="h-11 w-11 shrink-0 rounded-xl" />
                        <div className="min-w-0 flex-1 space-y-2">
                            <Skeleton className="h-4 w-2/3" />
                            <Skeleton className="h-3 w-1/3" />
                        </div>
                    </div>
                    <Skeleton className="h-[clamp(200px,34vh,320px)] w-full rounded-2xl" />
                    <div className="space-y-2">
                        <Skeleton className="h-3 w-1/2" />
                        <Skeleton className="h-3 w-5/6" />
                        <Skeleton className="h-3 w-2/3" />
                    </div>
                </div>
            </DialogContent>
        </Dialog>
    )
}

/**
 * The sealed Stremio key + request context a delete/writeback must use for one item:
 * the EXACT connection the watch came from when the item carries attribution, the
 * single stored login (or legacy account key) otherwise. A secondary whose
 * connection no longer exists, a foreign platform, or an unattributed row on an
 * account with several Stremio logins resolves to nothing - rows are never routed
 * through another login's key.
 */
function resolveStremioDeleteTarget(account: Account, origin: { source?: string; sourceConnectionId?: string; id?: string }): { sealedKey?: string; ctx: string; keptReason?: StremioDeleteKeptReason } {
    const connections = getStremioConnections(account)
    const route = resolveStremioDeleteRoute(
        origin,
        connections.map(connection => ({ id: connection.id, sealedKey: connection.credentials?.authKey || undefined, enabled: connection.enabled })),
        getStremioAuthKey(account) || undefined,
    )
    // Canonical-attributed rows live under the bare account scope everywhere else
    // (library reads, snapshots, tombstones), so their delete context folds to it too;
    // only a non-canonical login scopes as accountId::connectionId. The synthesized
    // legacy id is not a stored canonical login, so it never folds.
    const canonicalId = connections.length > 0 ? getStremioConnection(account)?.id : undefined
    const ctx = origin.sourceConnectionId && origin.sourceConnectionId !== canonicalId
        ? watchContextKey(account.id, origin.sourceConnectionId)
        : account.id
    return { sealedKey: route.sealedKey, keptReason: route.keptReason, ctx }
}

// platformsPhrase retired in favor of originTargetsSummary: bulk-delete copy names the
// exact logins, not just the platforms, so grouped same-platform users see their targets.

function includesWholeShowSeriesDelete(items: ActivityItem[]): boolean {
    return items.some(item => !isReadOnlyMediaActivity(item) && item.source !== 'jellyfin' && item.source !== 'nuvio' && item.source !== 'realstream'
        && (item.type === 'series' || item.type === 'anime')
        && (item.season == null || item.episode == null))
}

/** Masked summary of the exact logins a bulk delete will touch, so grouped users see the targets. */
function originTargetsSummary(items: ActivityItem[], accountById: Map<string, Account>, privacyLevel: number, emailPrivacyLevel: number): { text: string; count: number } | null {
    const labels = new Map<string, string>()
    for (const item of items) {
        const account = accountById.get(item.accountId)
        const unlinked = item.sourceConnectionId && !account?.connections?.some(connection => connection.id === item.sourceConnectionId)
        const raw = (unlinked ? 'Unlinked connection' : peerLoginLabel(account, item.sourceConnectionId))
            ?? (account ? (account.name && !account.name.includes('@') ? account.name : getAccountEmail(account)) : undefined)
            ?? (item.source ? (getPlatformEntry(item.source)?.name ?? item.source) : 'Stremio')
        const masked = raw.includes('@') ? (maskEmailLevel(raw, emailPrivacyLevel) || raw) : maskNameLevel(raw, privacyLevel)
        labels.set(`${watchContextKey(item.accountId, item.sourceConnectionId)}|${masked}`, masked)
    }
    if (labels.size === 0) return null
    const list = Array.from(labels.values())
    return { text: list.length <= 3 ? list.join(', ') : `${list.slice(0, 3).join(', ')} +${list.length - 3} more`, count: list.length }
}

async function deleteNuvioWatchItems(account: Account, items: ActivityItem[]): Promise<{ ok: boolean; keptItems: ActivityItem[] }> {
    const nuvioConns = (account.connections || []).filter(c => c.enabled && c.platform === 'nuvio')
    if (nuvioConns.length === 0) return { ok: false, keptItems: items }
    const [{ fetchConnectionToken }, { nuvioDriverFor }, { getCachedNuvioToken, setCachedNuvioToken, invalidateNuvioToken }] = await Promise.all([
        import('@/api/connection'),
        import('@/lib/drivers/factory'),
        import('@/lib/nuvio-token-cache'),
    ])

    // Route by EXACT origin: an attributed item is deleted only through the login it came
    // from — never broadcast to sibling logins (a broad loop would erase the same title
    // across every Nuvio account bound here). Unattributed (legacy) items route through
    // the single unambiguous login; with several logins and no attribution they are kept.
    const groups = new Map<string, { conn?: typeof nuvioConns[number]; items: ActivityItem[] }>()
    const keptItems: ActivityItem[] = []
    for (const item of items) {
        if (!item.sourceConnectionId) {
            if (nuvioConns.length !== 1) { keptItems.push(item); continue }
            const group = groups.get('') ?? { conn: nuvioConns[0], items: [] }
            group.items.push(item)
            groups.set('', group)
            continue
        }
        const conn = nuvioConns.find(c => c.id === item.sourceConnectionId)
        if (!conn) { keptItems.push(item); continue }
        const group = groups.get(conn.id) ?? { conn, items: [] }
        group.items.push(item)
        groups.set(conn.id, group)
    }

    let ok = true
    for (const group of groups.values()) {
        if (!group.conn || group.items.length === 0) continue
        const historyKeys = group.items.map(i => {
            const k: { content_id: string; season?: number; episode?: number } = { content_id: i.itemId }
            if (i.episode != null) { k.season = i.season ?? 1; k.episode = i.episode }
            return k
        })
        try {
            const scope = { accountId: account.id, baseUrl: group.conn.credentials?.baseUrl }
            let token = getCachedNuvioToken(group.conn.id, scope)
            if (!token) {
                token = await fetchConnectionToken(account.id, group.conn.id, 'nuvio')
                setCachedNuvioToken(group.conn.id, token, scope)
            }
            const driver = nuvioDriverFor(group.conn)
            const profileId = token.profileId ?? group.conn.credentials?.profileId
            const remaining = await driver.deleteWatchItems(token.accessToken, historyKeys, profileId)
            const unconfirmed = group.items.filter((_, index) => remaining[index])
            if (unconfirmed.length > 0) {
                ok = false
                keptItems.push(...unconfirmed)
            }
            trace('activityDelete', 'nuvio.connection.readback', { accountId: account.id, connectionId: group.conn.id, requested: historyKeys.length, kept: unconfirmed.length })
        } catch (e) {
            if (import.meta.env.DEV) console.error('[Activity] Nuvio delete failed:', e)
            trace('activityDelete', 'nuvio.connection.error', { accountId: account.id, connectionId: group.conn.id, status: (e as { status?: number })?.status, error: (e as Error)?.message })
            invalidateNuvioToken(group.conn.id)
            ok = false
            keptItems.push(...group.items)
        }
    }
    return { ok, keptItems }
}

// Minimal ActivityItem for deep links (?detail=<id>): the watch-history
// object is preferred when available, but on a cold load (or for films only
// reachable via filmography/person URLs) we open with just the id and let the
// modal's metadata fetch fill in name/poster/genres.
function detailItemFromUrlParams(itemId: string, type: string | null): ActivityItem {
    return {
        id: `url:${itemId}`,
        accountId: '',
        accountName: '',
        accountColorIndex: 0,
        itemId,
        uniqueItemId: itemId,
        name: '',
        type: type || 'movie',
        poster: '',
        timestamp: new Date(0),
        duration: 0,
        watched: 0,
        progress: 0,
        isInProgress: false,
    }
}

const NO_SESSION_POLL = { sessions: false } as const

export function ActivityPage() {
    useDocumentTitle('Activity')
    const accounts = useAccountStore(s => s.accounts)
    const ensureLoaded = useLibraryCache(s => s.ensureLoaded)
    const loading = useLibraryCache(s => s.loading)
    const loadingProgress = useLibraryCache(s => s.loadingProgress)
    const revalidate = useLibraryCache(s => s.revalidate)
    const removeItems = useLibraryCache(s => s.removeItems)
    const syncIsAuthenticated = useSyncStore(s => s.auth.isAuthenticated)
    const syncId = useSyncStore(s => s.auth.id)
    const syncPassword = useSyncStore(s => s.auth.password)
    const isRefreshingFromCloud = useSyncStore(s => s.isRefreshingFromCloud)
    const refreshFromCloud = useSyncStore(s => s.refreshFromCloud)
    const watchEventsInitialized = useWatchEventStore(s => s.initialized)
    const liveActivity = useUIStore(s => s.liveActivity)
    const isPrivacyModeEnabled = useUIStore(s => s.isPrivacyModeEnabled)
    const privacyLevelNames = useUIStore(s => s.privacyLevelNames)
    const privacyLevelEmail = useUIStore(s => s.privacyLevelEmail)
    const privacyLevel = isPrivacyModeEnabled ? privacyLevelNames : 0
    const emailPrivacyLevel = isPrivacyModeEnabled ? privacyLevelEmail : 0
    const { dismissedItems: dismissedContinueWatching } = useDiscoveryPrefs(CONTINUE_WATCHING_CONTEXT)

    const [activeView, setActiveView] = useState<'feed' | 'foryou'>('feed')
    const { history: watchHistory, undatedSeriesTime, inProgress, refreshMedia, mediaIssues, mediaSettling } = useWatchHistory(undefined, true, activeView === 'foryou' ? NO_SESSION_POLL : undefined)
    const [forYouAccountId, setForYouAccountId] = useState<string | null>(null)

    // Convert to ActivityItem[] for existing feed components. Backfilled episodes (recovered from the
    // watched-bitfield) have no real per-episode time, so they are kept out of the chronological feed
    // -- they still power Replay totals/discoveries and the per-show "seen" state. The one exception
    // is imported SAVED state (bitfield-aggregate series, flagged-only movies): those rows carry no
    // watch dates at all, so they are kept for the dedicated imported group below instead of leaking
    // into the dated chronology as a phantom watch on the import date.
    // Raw watch rows for header hours (hoursSource) are the same rows and runtime source Metrics uses.
    const { sourceHistory, hoursSource: datedHoursSource } = useMemo(() => activityHistoryRows(watchHistory), [watchHistory])
    const history = useActivityMetadata(sourceHistory)

    // Split for presentation only: the dated chronology and day metrics see genuinely dated
    // watches, while imported saved state (no watch dates) renders in its own group. Deletion,
    // deep links and bulk flows keep operating on the full `history` list with unchanged ids.
    const datedHistory = useMemo(() => history.filter(item => !item.importedSavedState), [history])
    const importedSummaries = useMemo(() => history.filter(item => item.importedSavedState), [history])

    // Map useLibraryCache functions to original names for UI compatibility
    const fetchActivity = useCallback(async (silent = false) => {
        if (!silent) {
            refreshMedia()
            revalidate()
            await ensureLoaded(accounts)
        }
    }, [accounts, ensureLoaded, revalidate, refreshMedia])

    const [searchInput, setSearchInput] = useState('')
    const [searchTerm, setSearchTerm] = useState('')
    const searchInputRef = useRef<HTMLInputElement>(null)
    const searchTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)

    const handleSearchChange = useCallback((val: string) => {
        setSearchInput(val)
        if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current)
        if (!val) {
            setSearchTerm('')
            return
        }
        searchTimeoutRef.current = setTimeout(() => {
            setSearchTerm(val)
        }, 150)
    }, [])

    useEffect(() => {
        return () => {
            if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current)
        }
    }, [])

    useEffect(() => {
        if (!liveActivity) return
        let active = true
        const tick = () => {
            if (!active || document.visibilityState !== 'visible') return
            useLibraryCache.setState({ isStale: true })
            ensureLoaded(accounts)
        }
        const scheduleNext = () => {
            const jitter = Math.floor(Math.random() * 30000)
            return setTimeout(() => {
                tick()
                timerId = scheduleNext()
            }, 60000 + jitter)
        }
        let timerId = scheduleNext()
        const onVisibility = () => { if (document.visibilityState === 'visible') tick() }
        document.addEventListener('visibilitychange', onVisibility)
        return () => {
            active = false
            clearTimeout(timerId)
            document.removeEventListener('visibilitychange', onVisibility)
        }
    }, [liveActivity, accounts, ensureLoaded])

    // Returning to the page or focusing the tab re-checks the cache: ensureLoaded
    // honours the existing TTL and coverage gates (a fresh cache is a cache hit and
    // reads nothing), with no forced invalidation behind it (Sol R1 F6/F7).
    useEffect(() => {
        const refreshIfStale = () => {
            if (document.visibilityState !== 'visible') return
            void ensureLoaded(useAccountStore.getState().accounts)
        }
        refreshIfStale()
        document.addEventListener('visibilitychange', refreshIfStale)
        window.addEventListener('focus', refreshIfStale)
        return () => {
            document.removeEventListener('visibilitychange', refreshIfStale)
            window.removeEventListener('focus', refreshIfStale)
        }
    }, [ensureLoaded])

    const [userFilter, setUserFilter] = useState(() => {
        try { return localStorage.getItem('aio-activity-user-filter') || 'all' } catch { return 'all' }
    })
    const scopedMediaIssues = mediaIssues.filter(issue => userFilter === 'all' || issue.accountId === userFilter)
    const mediaReadWarnings = scopedMediaIssues.filter(issue => issue.kind !== 'limit' && issue.kind !== 'source-count')
    const mediaHistoryLimits = scopedMediaIssues.filter(issue => issue.kind === 'limit')
    const [timeFilter, setTimeFilter] = useState(() => {
        try { return localStorage.getItem('activity-time-filter') || 'all' } catch { return 'all' }
    })
    const [customStartDate, setCustomStartDate] = useState<string>(() => {
        try { return localStorage.getItem('activity-since-date') || '' } catch { return '' }
    })
    const [viewMode, setViewMode] = useState<'grid' | 'list'>(() => {
        try {
            const saved = localStorage.getItem('activity-view-mode')
            return saved === 'list' ? 'list' : 'grid'
        } catch { return 'grid' }
    })
    const [selectedItems, setSelectedItems] = useState<Set<string>>(new Set())
    const pendingUndoIds = usePendingUndoIds('activity')
    const runDeleteRef = useRef<(items: ActivityItem[], ids: string[], success: { title: string; description: string }) => Promise<void>>(async () => {})
    const [pendingWholeShow, setPendingWholeShow] = useState<Array<{ accountId: string; itemId: string; id: string; source?: string; sourceConnectionId?: string }> | null>(null)
    const [isDeletingWholeShow, setIsDeletingWholeShow] = useState(false)
    const [isBulkMode, setIsBulkMode] = useState(false)
    const [detailItem, setDetailItem] = useState<ActivityItem | null>(null)
    const [detailModalSeen, setDetailModalSeen] = useState(false)
    useEffect(() => { if (detailItem) setDetailModalSeen(true) }, [detailItem])
    const cloudRefreshAttemptedRef = useRef(false)

    useEffect(() => {
        const handleSyncedSettings = (event: Event) => {
            const activity = (event as CustomEvent<{ activity?: ActivitySettings }>).detail?.activity
            if (!activity) return
            if (activity.timeFilter && ['all', '24h', '7d', '30d', 'since'].includes(activity.timeFilter)) {
                setTimeFilter(activity.timeFilter)
            }
            if (typeof activity.sinceDate === 'string') {
                setCustomStartDate(activity.sinceDate)
            }
            if (activity.viewMode === 'grid' || activity.viewMode === 'list') {
                setViewMode(activity.viewMode)
            }
        }

        window.addEventListener(SYNCED_SETTINGS_EVENT, handleSyncedSettings)
        return () => window.removeEventListener(SYNCED_SETTINGS_EVENT, handleSyncedSettings)
    }, [])

    useEffect(() => {
        if (accounts.length === 0) return

        // refreshFromCloud only latches watchEventsInitialized on a *successful* pull. Gate the
        // attempt to once per mount so a persistent pull failure can't re-fire this effect forever.
        const shouldRefreshEvents = Boolean(
            syncIsAuthenticated && syncId && syncPassword &&
            !watchEventsInitialized && !cloudRefreshAttemptedRef.current
        )

        let cancelled = false
        const loadActivity = async () => {
            if (shouldRefreshEvents) {
                cloudRefreshAttemptedRef.current = true
                await refreshFromCloud().catch(e => {
                    if (import.meta.env.DEV) console.error('[Activity] Failed to refresh watch history from cloud:', e)
                })
                if (cancelled) return

                const latestAccounts = useAccountStore.getState().accounts
                await ensureLoaded(latestAccounts.length > 0 ? latestAccounts : accounts)
                return
            }

            await ensureLoaded(accounts)
        }

        loadActivity().catch(e => {
            if (import.meta.env.DEV) console.error('[Activity] Failed to load watch history:', e)
        })

        return () => {
            cancelled = true
        }
    }, [accounts, ensureLoaded, refreshFromCloud, syncIsAuthenticated, syncId, syncPassword, watchEventsInitialized])

    const accountById = useMemo(() => new Map(accounts.map(account => [account.id, account])), [accounts])
    const mediaAccountName = useCallback((accountId: string) => {
        const account = accountById.get(accountId)
        if (!account) return 'Unknown account'
        const raw = account.name && !account.name.includes('@') ? account.name : getAccountEmail(account) || account.name || 'Account'
        return raw.includes('@') ? (maskEmailLevel(raw, emailPrivacyLevel) || raw) : maskNameLevel(raw, privacyLevel)
    }, [accountById, privacyLevel, emailPrivacyLevel])
    const canonicalConnections = useMemo(() => canonicalStremioConnections(accounts), [accounts])

    const accountOptions = useMemo(() => accounts.map((account, index) => ({
        id: account.id,
        name: account.name || getAccountEmail(account)?.split('@')[0] || account.id || 'Unknown',
        colorIndex: index % 10,
        emoji: account.emoji,
        avatar: account.avatar,
    })), [accounts])

    const searchNeedle = useMemo(() => searchTerm.toLowerCase(), [searchTerm])
    const matchesAccountAndSearch = useCallback((item: ActivityItem) => {
        if (userFilter !== 'all' && item.accountId !== userFilter) return false
        if (!searchTerm.trim()) return true
        return activitySearchHaystack(item, getCachedCinemetaName).includes(searchNeedle)
    }, [userFilter, searchTerm, searchNeedle])

    // One account/search scan of dated history feeds both the visible feed
    // (further narrowed by undo and time filters) and the hours scope below.
    const accountSearchMatchedHistory = useMemo(
        () => datedHistory.filter(matchesAccountAndSearch),
        [datedHistory, matchesAccountAndSearch],
    )

    const filteredHistory = useMemo(() => {
        const now = new Date().getTime()
        const oneDay = 24 * 60 * 60 * 1000
        const sevenDays = 7 * oneDay
        const thirtyDays = 30 * oneDay

        return accountSearchMatchedHistory.filter(item => {
            if (pendingUndoIds.has(item.id)) return false
            const itemTime = activityItemTimeMs(item)
            if (timeFilter === '24h' && now - itemTime > oneDay) return false
            if (timeFilter === '7d' && now - itemTime > sevenDays) return false
            if (timeFilter === '30d' && now - itemTime > thirtyDays) return false
            if (timeFilter === 'since' && customStartDate) {
                const sinceTime = new Date(customStartDate).getTime()
                if (itemTime < sinceTime) return false
            }

            return true
        })
    }, [accountSearchMatchedHistory, timeFilter, customStartDate, pendingUndoIds])

    // The imported group follows the same account/search filters, but never the time filters:
    // those describe watch dates, and saved state deliberately has none.
    const importedSummaryItems = useMemo(() => {
        if (timeFilter !== 'all') return []
        return importedSummaries.filter(item => !pendingUndoIds.has(item.id) && matchesAccountAndSearch(item))
    }, [importedSummaries, matchesAccountAndSearch, timeFilter, pendingUndoIds])

    const handleUserFilterChange = useCallback((id: string) => {
        setUserFilter(id)
        try { localStorage.setItem('aio-activity-user-filter', id) } catch {}
    }, [])

    useEffect(() => {
        if (userFilter !== 'all' && !accountOptions.some(o => o.id === userFilter)) {
            handleUserFilterChange('all')
        }
    }, [accountOptions, userFilter, handleUserFilterChange])

    const undatedHoursRows = useMemo(
        () => timeFilter === 'all' ? undatedSeriesTime.map(historyEntryToActivityItem) : [],
        [timeFilter, undatedSeriesTime],
    )
    const hoursSource = useMemo(
        () => undatedHoursRows.length ? [...datedHoursSource, ...undatedHoursRows] : datedHoursSource,
        [datedHoursSource, undatedHoursRows],
    )
    const visibleUndatedHours = useMemo(() => undatedHoursRows.filter(matchesAccountAndSearch), [undatedHoursRows, matchesAccountAndSearch])
    const hoursScope = useMemo(
        () => userFilter === 'all' && !searchTerm.trim() ? undefined : new Set([
            ...accountSearchMatchedHistory.map(item => item.id),
            ...visibleUndatedHours.map(item => item.id),
        ]),
        [accountSearchMatchedHistory, userFilter, searchTerm, visibleUndatedHours],
    )

    const rollups = useWatchEventStore(s => s.rollups)
    const headerRollupMinutes = useMemo(
        () => (timeFilter === 'all' && !searchTerm.trim() ? rollupMinutes(rollups, userFilter) : 0),
        [rollups, userFilter, timeFilter, searchTerm],
    )

    // Per-origin dismissal: the key carries the connection scope so removing
    // one login's copy never hides a sibling's copy of the same title.
    const railInProgress = useMemo(() => continueWatchingRail(inProgress, userFilter,
        item => dismissedContinueWatching.includes(`${watchContextKey(item.accountId, item.sourceConnectionId)}:${item.itemId}`)),
        [inProgress, userFilter, dismissedContinueWatching])
    const cwPosterIndex = useMemo(
        () => continueWatchingPosterIndex(railInProgress.slice(0, CONTINUE_WATCHING_LIMIT)),
        [railInProgress],
    )

    const handleViewModeChange = useCallback((mode: 'grid' | 'list') => {
        setViewMode(mode)
        try { localStorage.setItem('activity-view-mode', mode) } catch {}
        triggerSync()
    }, [])


    // Refs keep the feed callbacks stable so memoized rows skip metadata commits.
    const historyRef = useRef(history)
    historyRef.current = history
    const selectedItemsRef = useRef(selectedItems)
    selectedItemsRef.current = selectedItems

    const handleToggleSelect = useCallback((itemId: string | string[]) => {
        const mutable = new Set(historyRef.current.filter(item => !isReadOnlyMediaActivity(item)).map(item => item.id))
        const ids = (Array.isArray(itemId) ? itemId : [itemId]).filter(id => mutable.has(id))
        setSelectedItems(prev => {
            const newSet = new Set(prev)
            const allSelected = ids.every(id => newSet.has(id))
            if (allSelected) {
                ids.forEach(id => newSet.delete(id))
            } else {
                ids.forEach(id => newSet.add(id))
            }
            return newSet
        })
    }, [])

    const handleSelectAll = useCallback(() => {
        setSelectedItems(new Set(filteredHistory.filter(item => !isReadOnlyMediaActivity(item)).map((item: ActivityItem) => item.id)))
    }, [filteredHistory])

    const handleDeselectAll = useCallback(() => {
        setSelectedItems(new Set())
        setIsBulkMode(false)
    }, [])

    const handleFeedToggleSelect = useCallback((id: string | string[]) => {
        handleToggleSelect(id)
        setIsBulkMode(true)
    }, [handleToggleSelect])

    const scheduleActivityDelete = useCallback((ids: string[], bulk: boolean) => {
        const idSet = new Set(ids)
        const items = historyRef.current.filter(item => idSet.has(item.id))
        if (items.length === 0) return
        const count = items.length
        const previousSelection = bulk ? new Set(selectedItemsRef.current) : null
        const summary = originTargetsSummary(items, accountById, privacyLevel, emailPrivacyLevel)
        const mediaTargets = new Set(items.flatMap(item => (item.mediaTargets || []).map(target => `${item.accountId}|${target.connectionId}|${target.itemId}`))).size
        const notes = [
            summary ? `From ${summary.text}${summary.count > 1 ? ` (${summary.count} logins)` : ''}.` : '',
            mediaTargets > 0 ? `Also clears watched state on ${mediaTargets} media-server ${mediaTargets === 1 ? 'target' : 'targets'}.` : '',
            includesWholeShowSeriesDelete(items) ? 'Series deletes remove the whole show history.' : '',
        ].filter(Boolean)
        scheduleUndoable({
            scope: 'activity',
            ids,
            title: count > 1 ? `Deleting ${count} items` : 'Deleting 1 item',
            description: notes.join(' ') || undefined,
            commit: () => runDeleteRef.current(items, ids, bulk
                ? { title: 'Items Deleted', description: `${count} item(s) removed from history.` }
                : { title: count > 1 ? 'Episodes Deleted' : 'Item Deleted', description: 'Removed from activity history.' }),
            onUndo: () => { if (previousSelection) setSelectedItems(previousSelection) },
        })
    }, [accountById, privacyLevel, emailPrivacyLevel])

    const handleFeedDelete = useCallback((id: string | string[]) => {
        const ids = Array.isArray(id) ? id : [id]
        const mutable = new Set(historyRef.current.filter(item => !isReadOnlyMediaActivity(item)).map(item => item.id))
        const allowed = ids.filter(itemId => mutable.has(itemId))
        if (allowed.length) scheduleActivityDelete(allowed, false)
    }, [scheduleActivityDelete])

    const handleOpenDetail = useCallback((item: ActivityItem) => {
        setDetailItem(item)
    }, [])

    // Deep-link sync with the detail modal's URL params. Opening the modal
    // pushes ?detail=… (handled inside ActivityDetailModal); this covers the
    // other direction: entering /activity with ?detail=… opens the modal
    // (deep link / refresh), and browser Back removing the params closes it.
    // While the modal is open we never swap detailItem from here — in-modal
    // navigation (person/episode/filmography) belongs to the modal's navStack.
    // If two accounts watched the same itemId the first history match wins,
    // and a cold-load fallback item is not retro-upgraded once history loads.
    const [searchParams] = useSearchParams()
    const detailParamId = searchParams.get('detail')

    // The modal writes ?detail= a couple of async effect rounds after the tap.
    // Identity-only re-runs in that window (history refresh, unrelated param
    // churn) still see no param; nulling detailItem there flipped open off
    // mid-entrance and the sheet remounted with a second entrance animation.
    // Only a real set -> null transition (browser Back removing ?detail) closes.
    const prevDetailParamRef = useRef<string | null>(null)
    useEffect(() => {
        const hadParam = prevDetailParamRef.current
        prevDetailParamRef.current = detailParamId
        if (!detailParamId) {
            if (hadParam !== null) setDetailItem(null)
            return
        }
        setDetailItem(prev => {
            if (prev) return prev
            return history.find(h => h.itemId === detailParamId) ?? detailItemFromUrlParams(detailParamId, searchParams.get('type'))
        })
    }, [detailParamId, history, searchParams])

    const deletePlatformItems = useCallback(async (items: ActivityItem[]): Promise<{ failed: boolean; keptIds: Set<string>; keptReasons: Map<string, number>; noVideos: Array<{ accountId: string; itemId: string; id: string; source?: string; sourceConnectionId?: string }> }> => {
        const deleteWorkspace = getActiveWorkspaceId()
        if (items.length === 0) return { failed: false, keptIds: new Set<string>(), keptReasons: new Map<string, number>(), noVideos: [] }
        const byAccount: Record<string, ActivityItem[]> = {}
        for (const item of items) {
            if (isReadOnlyMediaActivity(item)) continue
            (byAccount[item.accountId] ||= []).push(item)
        }
        const keptIds = new Set<string>(items.filter(isReadOnlyMediaActivity).map(item => item.id))
        const keptReasons = new Map<string, number>()
        if (keptIds.size) keptReasons.set('This source does not support deleting history.', keptIds.size)
        const noVideos: Array<{ accountId: string; itemId: string; id: string; source?: string; sourceConnectionId?: string }> = []
        const countKeep = (reason: string, n: number = 1) => keptReasons.set(reason, (keptReasons.get(reason) || 0) + n)
        let failed = false
        await mapConcurrent(Object.entries(byAccount), ACTIVITY_ACCOUNT_DELETE_CONCURRENCY, async ([accountId, accItems]) => {
            const account = accountById.get(accountId)
            if (!account) {
                for (const item of accItems) keptIds.add(item.id)
                countKeep('account-error', accItems.length)
                failed = true
                return
            }

            const mediaItems = accItems.filter(item => item.source === 'jellyfin' || item.mediaTargets?.length)
            if (mediaItems.length) {
                const key = useAuthStore.getState().encryptionKey
                const mediaKept = key
                    ? await deleteJellyfinWatchItems(account, mediaItems, value => decrypt(value, key))
                    : new Set(mediaItems.map(item => item.id))
                if (mediaKept.size) {
                    for (const id of mediaKept) keptIds.add(id)
                    countKeep('media-error', mediaKept.size)
                    failed = true
                }
            }
            if (!hasPlatformConnection(account)) return

            const nuvioItems = accItems.filter(i => !keptIds.has(i.id) && i.source === 'nuvio')
            const stremioItems = accItems.filter(i => !keptIds.has(i.id) && !isReadOnlyMediaActivity(i) && i.source !== 'jellyfin' && i.source !== 'nuvio' && i.source !== 'realstream')

            if (stremioItems.length > 0) {
                const { encryptionKey } = useAuthStore.getState()
                // Group by exact remote origin: attributed items resolve their own
                // connection's sealed key; unattributed (legacy) rows keep the canonical
                // route. A secondary whose connection is gone is KEPT, never re-routed
                // through the canonical login's key (that would delete the wrong user's copy).
                const groups = new Map<string, { connectionId?: string; sealedKey?: string; ctx: string; items: ActivityItem[] }>()
                for (const item of stremioItems) {
                    const target = resolveStremioDeleteTarget(account, item)
                    if (!target.sealedKey) {
                        const reason = target.keptReason ?? (item.sourceConnectionId ? 'missing-connection' : 'no-auth-key')
                        keptIds.add(item.id)
                        countKeep(reason)
                        failed = true
                        trace('activityDelete', 'stremio.item.kept', { accountId, itemId: item.itemId, connectionId: item.sourceConnectionId, reason })
                        continue
                    }
                    const groupKey = item.sourceConnectionId ?? ''
                    const existing = groups.get(groupKey)
                    if (existing) existing.items.push(item)
                    else groups.set(groupKey, { connectionId: item.sourceConnectionId, sealedKey: target.sealedKey, ctx: target.ctx, items: [item] })
                }
                for (const group of groups.values()) {
                    const gAuthKey = encryptionKey ? await decrypt(group.sealedKey!, encryptionKey).catch(() => null) : null
                    if (!encryptionKey || !gAuthKey) {
                        trace('activityDelete', 'stremio.account.skipped', { accountId, connectionId: group.connectionId, items: group.items.length, reason: encryptionKey ? 'no-auth-key' : 'locked' })
                        for (const item of group.items) keptIds.add(item.id)
                        countKeep('account-error', group.items.length)
                        failed = true
                        continue
                    }
                    try {
                        const authKey = gAuthKey
                        const ctx = group.ctx

                        const episodeItems = group.items.filter(i => isEpisodeScopedDelete(i))
                        const rowsById = new Map<string, LibraryItem>()
                        let rowsFetchFailed = false
                        if (episodeItems.length > 0) {
                            const rowIds = Array.from(new Set(episodeItems.map(i => i.itemId)))
                            try {
                                for (const row of await stremioClient.getLibraryItemsByIds(authKey, rowIds, ctx, true)) {
                                    rowsById.set(row._id, row)
                                }
                            } catch (e) {
                                // A failed rows fetch must not degrade into destructive per-item fallbacks.
                                rowsFetchFailed = true
                                trace('activityDelete', 'stremio.rows.error', { accountId, connectionId: group.connectionId, rows: rowIds.length, error: (e as Error)?.message })
                                for (const item of episodeItems) keptIds.add(item.id)
                                countKeep('rows-unavailable', episodeItems.length)
                                failed = true
                            }
                        }

                        const showLocks = new Map<string, Promise<unknown>>()
                        const touchedShows = new Set<string>()
                        const uncertainShows = new Set<string>()
                        const withShowLock = (itemId: string, fn: () => Promise<void>): Promise<void> => {
                            const prev = showLocks.get(itemId) ?? Promise.resolve()
                            const next = prev.catch(() => {}).then(fn)
                            showLocks.set(itemId, next)
                            return next
                        }

                        await mapConcurrent(group.items, ACTIVITY_ITEM_DELETE_CONCURRENCY, async (item) => {
                            const wholeShowDelete = async () => {
                                await clearStremioRowHistory(item.itemId, () => stremioClient.getLibraryItemsByIds(authKey, [item.itemId], ctx, true), row => stremioClient.pushLibraryItems(authKey, [row], ctx))
                                trace('activityDelete', 'stremio.item.ok', { accountId, connectionId: group.connectionId, itemId: item.itemId, mode: 'whole-show' })
                            }
                            try {
                                if (!isEpisodeScopedDelete(item)) {
                                    await withShowLock(item.itemId, wholeShowDelete)
                                    return
                                }
                                if (rowsFetchFailed) return
                                const target = { uniqueItemId: item.uniqueItemId, season: item.season ?? null, episode: item.episode ?? null }
                                await withShowLock(item.itemId, async () => {
                                    if (uncertainShows.has(item.itemId)) throw new Error('The previous deletion could not be verified')
                                    const checksStarted = Date.now()
                                    const prior = rowsById.get(item.itemId)
                                    const resolved = await needsEpisodeCatalog(prior)
                                        ? await resolveFreshSeriesVideos(authKey, ctx, prior?.type || item.type, item.itemId)
                                        : null
                                    const videos = resolved?.kind === 'list' && resolved.writeGrade && Date.now() >= resolved.fetchedAt && Date.now() - resolved.fetchedAt <= 300_000 ? resolved.videos : null
                                    const freshRows = await stremioClient.getLibraryItemsByIds(authKey, [item.itemId], ctx, true)
                                    if (freshRows.length > 1 || (freshRows[0] && freshRows[0]._id !== item.itemId)) throw new Error('The item could not be verified')
                                    const row = freshRows[0]
                                    if (row && row.type !== (prior?.type || item.type)) throw new Error(UNSAFE_EPISODE_LIST)
                                    const plan = await planEpisodeBitfieldDelete({
                                        itemId: item.itemId,
                                        row,
                                        videos,
                                        safeList: videos !== null,
                                        target,
                                    })
                                    if (plan.kind === 'fail') {
                                        // Transient/structural failures must never escalate to whole-show deletion.
                                        keptIds.add(item.id)
                                        countKeep(plan.reason === 'unsafe-list' || plan.reason === 'non-tt' ? UNSAFE_EPISODE_LIST : plan.reason)
                                        failed = true
                                        if (plan.reason === 'no-videos') noVideos.push({ accountId, itemId: item.itemId, id: item.id, source: item.source, sourceConnectionId: group.connectionId })
                                        trace('activityDelete', 'stremio.item.kept', { accountId, connectionId: group.connectionId, itemId: item.itemId, reason: plan.reason })
                                        return
                                    }
                                    if (plan.kind === 'skip') {
                                        trace('activityDelete', 'stremio.item.skip', { accountId, connectionId: group.connectionId, itemId: item.itemId, reason: 'nothing-remote' })
                                        return
                                    }
                                    const requiresCatalog = plan.kind === 'rewrite' || plan.requiresCatalog
                                    const initialHash = requiresCatalog && videos ? await watchFingerprint(videos.map(video => video.id)) : null
                                    const assertFresh = requiresCatalog ? async () => {
                                        if (Date.now() < checksStarted || Date.now() - checksStarted > 60_000 || initialHash === null || resolved?.kind !== 'list' || Date.now() < resolved.fetchedAt || Date.now() - resolved.fetchedAt > 300_000) throw new Error(UNSAFE_EPISODE_LIST)
                                        const latest = await resolveFreshSeriesVideos(authKey, ctx, prior?.type || item.type, item.itemId)
                                        if (latest.kind !== 'list' || !latest.writeGrade || latest.source !== resolved.source || await watchFingerprint(latest.videos.map(video => video.id)) !== initialHash || Date.now() < checksStarted || Date.now() - checksStarted > 60_000) throw new Error(UNSAFE_EPISODE_LIST)
                                    } : undefined
                                    if (Date.now() < checksStarted || Date.now() - checksStarted > 60_000) {
                                        keptIds.add(item.id)
                                        countKeep(UNSAFE_EPISODE_LIST)
                                        failed = true
                                        return
                                    }
                                    try {
                                        if (plan.kind === 'clear-resume') {
                                            await stremioClient.pushLibraryItems(authKey, [plan.rewritten], ctx, assertFresh, { knownRows: row ? [row] : undefined })
                                        } else {
                                            await stremioClient.upsertLibraryItem(authKey, plan.rewritten, ctx, assertFresh)
                                        }
                                        const saved = await verifyEpisodeDeleteReadback(item.itemId, plan.rewritten, () => stremioClient.getLibraryItemsByIds(authKey, [item.itemId], ctx, true), plan.kind === 'clear-resume')
                                        if (!saved) {
                                            rowsById.delete(item.itemId)
                                            return
                                        }
                                        rowsById.set(item.itemId, saved)
                                    } catch (error) {
                                        uncertainShows.add(item.itemId)
                                        throw error
                                    }
                                    touchedShows.add(item.itemId)
                                    if (getActiveWorkspaceId() !== deleteWorkspace) return
                                    // The rewrite preserves the row mtime, so the watcher inference
                                    // would otherwise read the repointed anchor as a fresh watch.
                                    useWatchEventStore.getState().patchSnapshot(accountId, item.itemId, {
                                        mtime: new Date(plan.rewritten._mtime || '').getTime() || 0,
                                        video_id: plan.rewritten.state?.video_id,
                                        season: plan.rewritten.state?.season,
                                        episode: plan.rewritten.state?.episode,
                                    }, group.connectionId ? { contextKey: ctx } : undefined)
                                    trace('activityDelete', 'stremio.item.ok', { accountId, connectionId: group.connectionId, itemId: item.itemId, mode: 'per-episode', season: item.season, episode: item.episode, remaining: plan.rewritten.state?.timesWatched })
                                })
                            } catch (e) {
                                if (import.meta.env.DEV) console.error(`Failed to remove ${item.itemId}:`, e)
                                trace('activityDelete', 'stremio.item.error', { accountId, connectionId: group.connectionId, itemId: item.itemId, error: (e as Error)?.message })
                                keptIds.add(item.id)
                                countKeep(e instanceof Error && e.message === UNSAFE_EPISODE_LIST ? UNSAFE_EPISODE_LIST : 'item-error')
                                failed = true
                            }
                        })
                        if (touchedShows.size > 0) {
                            useLibraryCache.getState().dropMetaRows(ctx, Array.from(touchedShows))
                        }
                        trace('activityDelete', 'stremio.account.done', { accountId, connectionId: group.connectionId, items: group.items.length })
                    } catch (e) {
                        if (import.meta.env.DEV) console.error(`Failed to process deletions for account ${accountId}:`, e)
                        trace('activityDelete', 'stremio.account.error', { accountId, connectionId: group.connectionId, items: group.items.length, error: (e as Error)?.message })
                        for (const item of group.items) keptIds.add(item.id)
                        countKeep('account-error', group.items.length)
                        failed = true
                    }
                }
            }

            if (nuvioItems.length > 0) {
                trace('activityDelete', 'nuvio.account.start', { accountId, items: nuvioItems.length })
                const outcome = await deleteNuvioWatchItems(account, nuvioItems)
                trace('activityDelete', 'nuvio.account.done', { accountId, items: nuvioItems.length, ok: outcome.ok, kept: outcome.keptItems.length })
                if (!outcome.ok || outcome.keptItems.length > 0) {
                    failed = failed || !outcome.ok
                    countKeep(outcome.ok ? 'ambiguous-origin' : 'platform-error', outcome.keptItems.length)
                    for (const item of outcome.keptItems) keptIds.add(item.id)
                }
            }


        })
        return { failed, keptIds, keptReasons, noVideos }
    }, [accountById])

    const KEEP_REASON_LABELS: Record<string, string> = {
        'no-videos': 'episode list unavailable',
        'no-bitfield': 'no per-episode data to edit',
        'anchor-mismatch': "the show's episode data changed since watching",
        'non-tt': 'anime titles can only be deleted as a whole show',
        'rows-unavailable': 'watch history rows unavailable',
        'account-error': 'account sync error',
        'item-error': 'Stremio API error',
        'missing-connection': 'the login this watch came from was removed; reconnect it to delete its history',
        'connection-disabled': 'the login this watch came from is disabled; re-enable it to delete its history',
        'no-auth-key': 'the Stremio login for this watch has no usable sign-in key; sign in again to delete its history',
        'ambiguous-login': 'several Stremio logins are linked and this watch has no login attribution',
        'foreign-source': 'this watch belongs to another platform, not Stremio',
        'platform-error': 'platform sync error',
        'media-error': 'media-server watched state or progress could not be cleared; check the connection and retry',
    }

    const keptReasonSummary = (keptReasons: Map<string, number>): string => {
        if (keptReasons.size === 0) return ''
        const parts = Array.from(keptReasons.entries())
            .map(([reason, n]) => reason === UNSAFE_EPISODE_LIST ? reason : `${n} ${KEEP_REASON_LABELS[reason] || reason}${n > 1 ? 's' : ''}`)
        return ` (${parts.join(', ')})`
    }

    const purgeLocalActivity = useCallback((items: ActivityItem[], feedIds: string[]) => {
        const liveIds = new Set<string>(feedIds)
        // Canonical-origin items carry attribution for exact-key deletes, but their
        // events/snapshot live under the LEGACY bare scope — strip the connection from
        // the local-drop payload so tombstones hit the identities those events use.
        const normalized = items.map(i => {
            if (!i.sourceConnectionId) return i
            const owner = accountById.get(i.accountId)
            const canonicalId = owner ? getStremioConnection(owner)?.id : undefined
            return canonicalId && i.sourceConnectionId === canonicalId ? { ...i, sourceConnectionId: undefined } : i
        })
        for (const i of normalized) {
            const cacheId = i.sourceConnectionId
                ? `${i.accountId}:${i.source || 'stremio'}:${i.sourceConnectionId}:${i.uniqueItemId}`
                : i.source === 'nuvio' ? `${i.accountId}:nuvio:${i.uniqueItemId}`
                : i.source === 'realstream' ? `${i.accountId}:realstream:${i.uniqueItemId}`
                : `${i.accountId}:${i.uniqueItemId}`
            liveIds.add(cacheId)
        }
        removeItems(Array.from(liveIds))
        useWatchEventStore.getState().removeEvents(normalized)
        for (const target of mediaDeleteTargets(items)) refreshJellyfinMedia(target.accountId, target.connectionId)
    }, [accountById, removeItems])

    const runActivityDelete = async (items: ActivityItem[], ids: string[], success: { title: string; description: string }) => {
        const workspace = getActiveWorkspaceId()
        const { failed, keptIds, keptReasons, noVideos } = await deletePlatformItems(items)
        if (getActiveWorkspaceId() !== workspace) return
        purgeLocalActivity(items.filter(item => !keptIds.has(item.id)), ids.filter(id => !keptIds.has(id)))

        if (noVideos.length > 0) {
            setPendingWholeShow(noVideos)
            return
        }

        if (hasPendingRemoteDelete({ failed, keptIds })) {
            toast({ variant: 'destructive', title: 'Partial Deletion', description: `Some items could not be removed from their source platforms and are still in your history. Select them and delete again to retry.${keptReasonSummary(keptReasons)}` })
        } else {
            toast(success)
        }
    }

    useEffect(() => {
        runDeleteRef.current = runActivityDelete
    })

    const handleDeleteSelected = () => {
        if (selectedItems.size === 0) return
        const ids = Array.from(selectedItems)
        setSelectedItems(new Set())
        scheduleActivityDelete(ids, true)
    }

    const handleDeleteWholeShows = async () => {
        if (!pendingWholeShow || pendingWholeShow.length === 0) {
            setPendingWholeShow(null)
            return
        }
        setIsDeletingWholeShow(true)
        const workspace = getActiveWorkspaceId()
        try {
            const { encryptionKey } = useAuthStore.getState()
            const deleted: Array<{ accountId: string; itemId: string; id: string; source?: string; sourceConnectionId?: string }> = []
            const byAccount: Record<string, typeof pendingWholeShow> = {}
            for (const entry of pendingWholeShow) {
                (byAccount[entry.accountId] ||= []).push(entry)
            }
            await mapConcurrent(Object.entries(byAccount), ACTIVITY_ACCOUNT_DELETE_CONCURRENCY, async ([accountId, entries]) => {
                const account = accountById.get(accountId)
                if (!account || !encryptionKey) return
                // Whole-show deletes resolve the same per-origin keys as item deletes: the
                // entry's own connection when attributed, the canonical login otherwise.
                for (const entry of entries) {
                    // Re-resolve against the CURRENT account at confirm time: a login
                    // removed/disabled since the prompt was queued must not be written
                    // through, and the entry's captured source keeps foreign rows out.
                    const target = resolveStremioDeleteTarget(account, entry)
                    if (!target.sealedKey) continue
                    try {
                        const authKey = await decrypt(target.sealedKey, encryptionKey)
                        const ctx = target.ctx
                        await clearStremioRowHistory(entry.itemId, () => stremioClient.getLibraryItemsByIds(authKey, [entry.itemId], ctx, true), row => stremioClient.pushLibraryItems(authKey, [row], ctx))
                        deleted.push(entry)
                    } catch {
                        // A failed whole-show removal leaves the entry in history for a retry.
                    }
                }
            })
            if (getActiveWorkspaceId() !== workspace) return
            if (deleted.length > 0) {
                purgeLocalActivity(deleted.map(entry => history.find(h => h.id === entry.id)).filter((h): h is ActivityItem => !!h), deleted.map(entry => entry.id))
                toast({ title: 'Show History Cleared', description: `Watch history cleared for ${deleted.length} show(s) in Stremio and AIOManager. The shows stay in your Stremio library.` })
            } else {
                toast({ variant: 'destructive', title: 'Delete failed', description: 'The show history could not be cleared in Stremio. Try again later.' })
            }
            setPendingWholeShow(null)
        } finally {
            setIsDeletingWholeShow(false)
        }
    }

    const isSelecting = selectedItems.size > 0 || isBulkMode
    const isLoading = loading || isRefreshingFromCloud
    const historySettled = useSettledOnce(watchHistory, isLoading || mediaSettling || !watchEventsInitialized, { maxWaitMs: 20000 })
    // Refresh the current feed in place. These are the live, scoped hook
    // results, so removals and account changes still take effect immediately.
    const showFeedSkeleton = isLoading && history.length === 0 && inProgress.length === 0

    useEffect(() => {
        const handler = (e: KeyboardEvent) => {
            const el = document.activeElement as HTMLElement
            const isInput = el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable)
            if (e.key === '/' && !isSelecting && !isInput && !e.ctrlKey && !e.metaKey && !e.altKey && !e.isComposing && !document.querySelector('[role="dialog"][data-state="open"]')) {
                e.preventDefault()
                searchInputRef.current?.focus()
            }
            if (e.key === 'Escape' && isSelecting && !isInput) {
                handleDeselectAll()
            }
        }
        document.addEventListener('keydown', handler)
        return () => document.removeEventListener('keydown', handler)
    }, [isSelecting, handleDeselectAll])

    return (
        <div className="space-y-6 overflow-x-hidden">
            <Tabs value={activeView} onValueChange={(v) => { setActiveView(v as 'feed' | 'foryou'); setForYouAccountId(null); resetRouteScroll() }}>
                {!forYouAccountId && <h1 className="sr-only">Activity</h1>}
                <TabsList>
                    <TabsTrigger value="feed" className="phone-target h-8 max-md:h-11 px-4 text-xs">
                        Activity Feed
                    </TabsTrigger>
                    <TabsTrigger value="foryou" className="phone-target h-8 max-md:h-11 px-4 text-xs" onMouseEnter={() => { void ForYouPage.preload() }} onFocus={() => { void ForYouPage.preload() }}>
                        For You
                    </TabsTrigger>
                </TabsList>
            </Tabs>
            {activeView === 'foryou' && (
                <Suspense fallback={<ForYouFallback />}>
                    <div className={forYouAccountId ? 'hidden' : undefined}>
                        <ForYouPage onAccountClick={(id: string) => { setForYouAccountId(id); resetRouteScroll() }} active={!forYouAccountId} />
                    </div>
                    {forYouAccountId && (
                        <AccountDetailPage
                            accountId={forYouAccountId}
                            onBack={() => { setForYouAccountId(null); resetRouteScroll() }}
                        />
                    )}
                </Suspense>
            )}
            {activeView === 'feed' && (
            <>
            {/* Single unified toolbar */}
            <ToolbarShell contentClassName="gap-2 sm:gap-3">
                {/* Search */}
                <div className="relative w-full sm:w-80 shrink-0 min-w-0">
                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
                    <Input
                        ref={searchInputRef}
                        placeholder="Search history..."
                        value={searchInput}
                        onChange={(e) => handleSearchChange(e.target.value)}
                        onKeyDown={(e) => {
                            if (e.key === 'Escape' && searchInput) {
                                e.preventDefault()
                                e.stopPropagation()
                                handleSearchChange('')
                                searchInputRef.current?.focus()
                            }
                        }}
                        className="phone-target pl-9 pr-11 h-8 py-0 text-xs w-full"
                        data-search-focus
                    />
                    {searchInput && (
                        <button
                            data-theme-part="button"
                            onClick={() => { handleSearchChange(''); searchInputRef.current?.focus() }}
                            className="absolute right-0 top-1/2 flex h-11 w-11 -translate-y-1/2 items-center justify-center hover:bg-accent rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            aria-label="Clear search"
                        >
                            <X className="h-3.5 w-3.5 text-muted-foreground" />
                        </button>
                    )}
                </div>

                {/* Filters - Left aligned to match search */}
                <div className={cn(
                    "grid w-full gap-2 sm:flex sm:flex-1 sm:flex-wrap sm:items-center sm:min-w-0",
                    accountOptions.length > 1 ? "grid-cols-2 [&>*:last-child:nth-child(odd)]:col-span-2" : "grid-cols-1"
                )}>
                    {accountOptions.length > 1 && (
                        <AccountSwitcher
                            mode="filter"
                            accounts={accountOptions}
                            selectedId={userFilter}
                            onSelect={handleUserFilterChange}
                            allLabel="All Users"
                            placeholder="Search users..."
                            buttonClassName="surface-raised hover:brightness-110 transition-[filter,background-color] phone-target inline-flex h-8 w-full items-center justify-center gap-1.5 whitespace-nowrap rounded-xl px-3 text-xs font-medium text-foreground"
                        />
                    )}

                    <Select value={timeFilter} onValueChange={(val) => {
                        setTimeFilter(val)
                        try { localStorage.setItem('activity-time-filter', val) } catch {}
                        triggerSync()
                    }}>
                        <SelectTrigger className="phone-target h-8 w-full text-xs font-medium sm:w-[120px]">
                            <SelectValue placeholder="All Time" />
                        </SelectTrigger>
                        <SelectContent>
                            <SelectItem value="all">All Time</SelectItem>
                            <SelectItem value="24h">Last 24 Hours</SelectItem>
                            <SelectItem value="7d">Last 7 Days</SelectItem>
                            <SelectItem value="30d">Last 30 Days</SelectItem>
                            <SelectItem value="since">Since…</SelectItem>
                        </SelectContent>
                    </Select>

                    {timeFilter === 'since' && (
                        <Input
                            type="date"
                            value={customStartDate}
                            onChange={(e) => {
                                setCustomStartDate(e.target.value)
                                try { localStorage.setItem('activity-since-date', e.target.value) } catch {}
                                triggerSync()
                            }}
                            className="phone-target col-span-full h-8 w-full sm:w-[150px] text-xs font-medium"
                        />
                    )}
                </div>

                {/* Actions - pushed to right */}
                <div className="grid w-full grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-2 sm:ml-auto sm:flex sm:w-auto sm:justify-end shrink-0">
                    <Button
                    variant="outline"
                    size="sm"
                    onClick={() => fetchActivity()}
                        disabled={isLoading}
                        className="phone-target w-full min-w-0 gap-1.5 text-xs font-medium max-sm:px-2 sm:w-auto"
                    >
                        <AnimatedRefreshIcon className="h-3.5 w-3.5 shrink-0 max-sm:hidden" isAnimating={isLoading} />
                        <span className="min-w-0 truncate">Refresh</span>
                    </Button>

                    <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                        if (isBulkMode || selectedItems.size > 0) handleDeselectAll()
                        else setIsBulkMode(true)
                        }}
                        className="phone-target w-full min-w-0 gap-1.5 text-xs font-medium max-sm:px-2 sm:w-auto"
                    >
                        {isSelecting ? <X className="h-3.5 w-3.5 shrink-0 max-sm:hidden" /> : <Check className="h-3.5 w-3.5 shrink-0 max-sm:hidden" />}
                        <span className="min-w-0 truncate">{isSelecting ? 'Cancel' : 'Select'}</span>
                    </Button>

                    {/* Grid / List toggle */}
                    <div data-theme-part="tabs-list" className="surface-well flex items-center rounded-full p-0.5 gap-0.5 shrink-0">
                        <Tooltip content="Grid view" side="bottom">
                        <Button
                            variant="ghost"
                            size="sm"
                            data-theme-part="tab"
                            data-state={viewMode === 'grid' ? 'active' : 'inactive'}
                            onClick={() => handleViewModeChange('grid')}
                            className={cn(
                                'phone-target phone-target-square h-8 w-8 rounded-full p-0',
                                viewMode === 'grid'
                                    ? 'surface-raised text-foreground'
                                    : 'text-muted-foreground hover:text-foreground'
                            )}
                            aria-label="Grid view"
                        >
                            <Grid className="h-3.5 w-3.5" />
                        </Button>
                        </Tooltip>
                        <Tooltip content="List view" side="bottom">
                        <Button
                            variant="ghost"
                            size="sm"
                            data-theme-part="tab"
                            data-state={viewMode === 'list' ? 'active' : 'inactive'}
                            onClick={() => handleViewModeChange('list')}
                            className={cn(
                                'phone-target phone-target-square h-8 w-8 rounded-full p-0',
                                viewMode === 'list'
                                    ? 'surface-raised text-foreground'
                                    : 'text-muted-foreground hover:text-foreground'
                            )}
                            aria-label="List view"
                        >
                            <List className="h-3.5 w-3.5" />
                        </Button>
                        </Tooltip>
                    </div>
                </div>
            </ToolbarShell>
            {isLoading && (
                <OperationProgress
                    status="running"
                    current={loadingProgress.current}
                    total={loadingProgress.total}
                    label={loadingProgress.current > 0
                        ? `Syncing ${loadingProgress.current} of ${loadingProgress.total} accounts`
                        : 'Connecting...'}
                    detail={loadingProgress.current > 0
                        ? `${loadingProgress.total - loadingProgress.current} remaining`
                        : 'Fetching watch history'}
                    className="mt-2"
                />
            )}

            {/* Continue Watching Rail */}
            <MediaReadBanner issues={mediaReadWarnings} accountName={mediaAccountName} onRetry={refreshMedia} />
            {[
                { title: 'Activity history limits', issues: mediaHistoryLimits },
            ].filter(group => group.issues.length > 0).map(group => (
                <details key={group.title} data-theme-part="panel" className="rounded-xl border border-border/40 bg-card p-3 text-xs text-muted-foreground">
                    <summary className="cursor-pointer font-medium">{group.title}</summary>
                    <ul className="mt-2 space-y-1.5">
                        {group.issues.map(issue => (
                            <li key={`${issue.accountId}:${issue.connectionId}:${issue.label}`}><span className="font-medium text-foreground">{issue.productName} · {issue.label}:</span> {issue.message}</li>
                        ))}
                    </ul>
                </details>
            ))}
            {(() => {
              if (railInProgress.length === 0 || searchTerm) return null
              const filterAccount = userFilter !== 'all' ? accountById.get(userFilter) : undefined
              return (
                <ContentRail
                    title="Continue Watching"
                    titleAccessory={filterAccount && (
                        <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-muted-foreground">
                            <span aria-hidden>·</span>
                            <AccountAvatar account={filterAccount} size="xs" showStatus={false} className="h-6 w-6 md:h-7 md:w-7" />
                            <span className="truncate">{mediaAccountName(filterAccount.id)}</span>
                        </span>
                    )}
                    subtitle="Latest saved progress and reported playback from connected platforms."
                    scrollAmount={512}
                    count={Math.min(railInProgress.length, CONTINUE_WATCHING_LIMIT)}
                    countLabel={railInProgress.length > CONTINUE_WATCHING_LIMIT ? `of ${railInProgress.length} in progress` : 'in progress'}
                >
                            {railInProgress.slice(0, CONTINUE_WATCHING_LIMIT).map((item, i) => {
                                const account = accountById.get(item.accountId)
                                const rawPeer = account ? peerLoginLabel(account, item.sourceConnectionId) : null
                                return (
                                    <UpNextCard
                                        key={item.id}
                                        item={item}
                                        account={account}
                                        index={i}
                                        preferredPoster={continueWatchingPosterFor(cwPosterIndex, item.itemId)}
                                        watcherName={account ? mediaAccountName(account.id) : undefined}
                                        peerLabel={rawPeer ? (rawPeer.includes('@') ? maskEmailLevel(rawPeer, emailPrivacyLevel) : maskNameLevel(rawPeer, privacyLevel)) : null}
                                        onOpen={() => setDetailItem(item)}
                                        onDismiss={() => useDiscoveryStore.getState().dismissItem(CONTINUE_WATCHING_CONTEXT, `${watchContextKey(item.accountId, item.sourceConnectionId)}:${item.itemId}`)}
                                    />
                                )
                            })}
                </ContentRail>
              )
            })()}

            {showFeedSkeleton ? (
                <div className="space-y-3">
                    {Array.from({ length: 6 }).map((_, i) => (
                        <ActivityItemSkeleton key={i} />
                    ))}
                </div>
            ) : (
                <ActivityFeed
                    history={filteredHistory}
                    allHistory={history}
                    hoursSource={hoursSource}
                    undatedHoursRows={visibleUndatedHours}
                    rollupMinutes={headerRollupMinutes}
                    importedSummaries={importedSummaryItems}
                    settling={!historySettled}
                    refreshing={isLoading}
                    filterKey={`${userFilter}|${timeFilter}|${customStartDate}|${searchTerm}`}
                    canonicalConnections={canonicalConnections}
                    cwPosterIndex={cwPosterIndex}
                    currentActivity={inProgress}
                    viewMode={viewMode}
                    hoursScope={hoursScope}
                    selectedItems={selectedItems}
                    isBulkMode={isBulkMode}
                    onToggleSelect={handleFeedToggleSelect}
                    onDelete={handleFeedDelete}
                    onOpenDetail={handleOpenDetail}
                />
            )}

            {detailModalSeen && (
            <Suspense fallback={<ActivityDetailFallback open={detailItem !== null} onClose={() => setDetailItem(null)} />}>
            <ActivityDetailModal
                open={detailItem !== null}
                onOpenChange={(open: boolean) => { if (!open) setDetailItem(null) }}
                item={detailItem}
                cwPosterIndex={cwPosterIndex}
                watchHistory={watchHistory}
            />
            </Suspense>
            )}

            <ConfirmationDialog
                open={!!pendingWholeShow}
                onOpenChange={(open) => { if (!open && !isDeletingWholeShow) setPendingWholeShow(null) }}
                title="Clear whole-show history instead?"
                description={`${pendingWholeShow?.length ?? 0} item(s) could not be deleted per-episode because their show's episode list is unavailable. Clear the watch history of the ENTIRE show instead? The history of every episode is cleared in Stremio and AIOManager, and the shows stay in your Stremio library. This cannot be undone.`}
                confirmText="Clear whole-show history"
                isDestructive
                isLoading={isDeletingWholeShow}
                onConfirm={() => { void handleDeleteWholeShows() }}
            />

            {/* Floating Action Bar for Bulk Deletion */}
            <FloatingActionBar
                open={selectedItems.size > 0}
                selectedCount={selectedItems.size}
                totalCount={filteredHistory.length}
                onClearSelection={handleDeselectAll}
                actions={[
                    {
                        label: 'Select All',
                        onClick: handleSelectAll,
                        variant: 'outline',
                        icon: <Check className="h-4 w-4" />,
                        disabled: selectedItems.size === filteredHistory.length,
                        tooltip: 'Select all items',
                    },
                    {
                        label: 'Delete History',
                        onClick: handleDeleteSelected,
                        variant: 'destructive',
                        icon: <AnimatedTrashIcon className="h-4 w-4" />,
                        tooltip: 'Delete selected items',
                    },
                ]}
            />

            </>
            )}
        </div >
    )
}
