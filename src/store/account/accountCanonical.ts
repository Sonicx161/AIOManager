import { threeWayMergeCanonical, type CanonicalAddon } from '@/lib/canonical-merge'
import { addTombstones, filterResurrected, mergeAddonDeletionState, normUrl, restoreAddonDeletions } from '@/lib/addon-tombstones'
import { getCanonicalBaseEntry, setCanonicalBases } from '@/lib/canonical-base'
import { fetchCanonical, type CanonicalFetchResult } from '@/api/hydra-providers'
import { learnServerCredentialedAccounts } from '../syncStore'
import { markFoldedHub } from '@/lib/folded-hubs'
import {
    getAccountById,
    persistAccounts,
    acquireSyncMutex,
} from '../accountStore'
import type { AccountStore } from '../accountStore'
import type { AddonDescriptor } from '@/types/addon'
import { captureSyncOwnership, getSyncApiPath, SyncOwnershipLostError, syncRuntime, type SyncOwnership } from '../sync-store-helpers'
import { bindOwnershipScope } from '@/lib/scope-bound-ownership'
import { createScopedSingleFlight } from '@/lib/scoped-single-flight'
import { subscribeWorkspaceChanges } from '@/lib/workspace-persistence'
import { applyAccountPatches } from '@/lib/account-update-batch'

type StoreRef = { getState: () => AccountStore; setState: (partial: Partial<AccountStore> | ((state: AccountStore) => Partial<AccountStore>)) => void }

// Concurrent sync rounds at login each asked the server for the same canonical store;
// sharing the one in-flight promise turns that burst into a single request. Only
// rounds of the same server, identity, workspace and sync generation share it: a
// response fetched for one session must never be folded into another.
const canonicalFetch = createScopedSingleFlight<CanonicalFetchResult>()
subscribeWorkspaceChanges(() => canonicalFetch.clear())

function fetchCanonicalShared(ownership: SyncOwnership, sync: { serverUrl?: string; auth: { id: string } }): Promise<CanonicalFetchResult> {
    const scope = [getSyncApiPath(sync.serverUrl), sync.auth.id, ownership.workspace, ownership.seq].join('|')
    return canonicalFetch.run(scope, fetchCanonical)
}

async function getStore(): Promise<StoreRef> {
    const { useAccountStore } = await import('../accountStore')
    return useAccountStore
}

// The walk yields to the main thread between slices; a large workspace reconciles
// without freezing the UI behind the "Syncing" badge.
const RECONCILE_SLICE_ACCOUNTS = 25
const yieldToMain = () => new Promise<void>(resolve => setTimeout(resolve, 0))

/**
 * Fold inbound canonical-store writes (e.g. AIOStreams) into all accounts via the
 * tested three-way merge, BEFORE the client's blob push so the push reflects the merge.
 * The client is the single merger.
 *
 * Incremental: a hub whose server hash equals the base hash (the server still holds
 * exactly what this client's last confirmed push put there) is proven to merge to
 * `{ addons: local, changed: false }` — threeWayMergeCanonical(base, local, base)
 * keeps every local key and drops every remote-only key, all of which are base keys —
 * so the expensive manifest-deep merge is skipped for unchanged hubs.
 *
 * Loop-safety: this is invoked from inside syncToRemote. It mutates account.addons under
 * the per-account sync mutex and propagates a changed Hub to native connections via
 * pushToConnections (which only hits triggerReconciliation + connectionStore, NO
 * triggerSync), but it never calls backgroundSync/triggerSync itself. The in-flight blob
 * push carries the rest.
 *
 * @returns true if any Hub changed (the caller may want to ensure a push follows).
 */
export async function reconcileInboundCanonical(sessionOwnership: SyncOwnership = captureSyncOwnership(), refreshAccountId?: string): Promise<boolean> {
    const store = await getStore()
    sessionOwnership.assert()
    const accounts = store.getState().accounts
    const targets = refreshAccountId ? accounts.filter(account => account.id === refreshAccountId) : accounts
    if (targets.length === 0) return false

    const { useSyncStore } = await import('../syncStore')
    sessionOwnership.assert()
    if (refreshAccountId && !useSyncStore.getState().auth.isAuthenticated) return false
    const requireReadableList = (id: string) => {
        if (refreshAccountId && getCanonicalBaseEntry(id)) {
            throw new Error('Could not verify your saved addon list. Refresh again when the server is available.')
        }
    }
    // A server switch keeps workspace and pull generation, so the endpoint and
    // identity are part of this reconcile's ownership too.
    const syncScope = () => {
        const { serverUrl, auth } = useSyncStore.getState()
        return `${getSyncApiPath(serverUrl)}|${auth.id}`
    }
    const ownership = bindOwnershipScope(sessionOwnership, syncScope, () =>
        new SyncOwnershipLostError(sessionOwnership.workspace, sessionOwnership.seq, sessionOwnership.workspace, syncRuntime.pullSeq))
    let remote: Record<string, { addons: AddonDescriptor[]; updatedAt: number; hash?: string }>
    try {
        const result = await fetchCanonicalShared(ownership, useSyncStore.getState())
        ownership.assert()
        remote = result.canonical
        learnServerCredentialedAccounts(result.serverStremioCredentialedAccounts, result.serverCredentialedPlatforms)
    } catch {
        ownership.assert()
        if (refreshAccountId) requireReadableList(refreshAccountId)
        return false
    }

    let anyChanged = false
    let walked = 0
    // State writes happen per account INSIDE its sync mutex, so a stale snapshot can
    // never clobber concurrent writes. Persistence is deferred to one ownership-fenced flush.
    let wroteState = false
    const flushPersist = () => {
        if (!wroteState) return
        if (!ownership.current()) return
        persistAccounts(store.getState().accounts, ownership)
    }

    try {
        for (const account of targets) {
            if (walked > 0 && walked % RECONCILE_SLICE_ACCOUNTS === 0) {
                await yieldToMain()
            }
            walked++
            const remoteEntry = remote[account.id]
            // A hub omitted from the response is unknown, never empty: an incomplete
            // read must not imply a removal (and must not advance the base).
            if (!remoteEntry || !Array.isArray(remoteEntry.addons)
                || !remoteEntry.addons.every(row => typeof row?.transportUrl === 'string' && row.transportUrl.trim())) {
                requireReadableList(account.id)
                continue
            }
            const remoteAddons = remoteEntry.addons as unknown as CanonicalAddon[]

            const releaseMutex = await acquireSyncMutex(account.id)
            let didChange = false
            let mergedForPush: AddonDescriptor[] | undefined
            let mergedCount = -1
            try {
                ownership.assert()
                const current = getAccountById(store.getState().accounts, account.id)
                if (!current) continue
                const baseEntry = getCanonicalBaseEntry(account.id)
                const base = (baseEntry?.addons ?? null) as unknown as CanonicalAddon[] | null
                const remoteMatchesBase = !!(baseEntry?.hash && remoteEntry?.hash && baseEntry.hash === remoteEntry.hash)
                let deletionState = mergeAddonDeletionState(current.deletedAddons, undefined, current.restoredAddons, undefined)
                const canonicalDeletions = { ...current.canonicalDeletions }
                // A later shared install can supersede the exact shared deletion we saw.
                // A provider read or a newer deletion made here can never do that.
                const versionedChange = !remoteMatchesBase && !!remoteEntry.hash && !!base
                if (versionedChange && current.canonicalDeletions) {
                    const prior = new Set(base.map(row => normUrl(row.transportUrl)))
                    const reinstalls = remoteAddons.filter(row => {
                        const url = normUrl(row.transportUrl)
                        const version = canonicalDeletions[url]
                        return version !== undefined && version === deletionState.deletedAddons[url] && !prior.has(url)
                    })
                    if (reinstalls.length) {
                        deletionState = restoreAddonDeletions(deletionState.deletedAddons, deletionState.restoredAddons, reinstalls)
                    }
                }
                const local = filterResurrected((current.addons || []) as unknown as CanonicalAddon[], [], deletionState.deletedAddons)
                const survivingRemote = remoteMatchesBase
                    ? []
                    : filterResurrected(remoteAddons, [], deletionState.deletedAddons)
                const { addons: merged, changed } = remoteMatchesBase
                    ? { addons: local, changed: false }
                    : threeWayMergeCanonical(base, local, survivingRemote, { tombstones: deletionState.deletedAddons, inboundDeletesShrink: versionedChange ? 'unmodified' : false })
                mergedCount = merged.length
                const localSuppressed = local.length !== (current.addons || []).length
                // The hub moved on the server (another device or a Hydra save). After this
                // reconcile local contains the remote fold, so the remote revision is the
                // new common ancestor and the next push's revision check can pass. A stale
                // base would otherwise reject that push forever.
                const remoteRevision = !remoteMatchesBase && typeof remoteEntry?.hash === 'string' ? remoteEntry.hash : null
                if (!changed && !localSuppressed) {
                    if (remoteRevision) setCanonicalBases({ [account.id]: { addons: remoteAddons as unknown as AddonDescriptor[], hash: remoteRevision } })
                    continue
                }
                if (versionedChange && changed) {
                    // Discovery is additive. Remember only adopted removals so a delayed
                    // provider cannot re-import them on this or a later refresh.
                    const kept = new Set(merged.map(row => normUrl(row.transportUrl)))
                    const removed = local.map(row => row.transportUrl).filter(url => !kept.has(normUrl(url)))
                    if (removed.length) {
                        deletionState.deletedAddons = addTombstones(deletionState.deletedAddons, removed, Date.now(), deletionState.restoredAddons)
                        for (const url of removed) canonicalDeletions[normUrl(url)] = deletionState.deletedAddons[normUrl(url)]
                    }
                }
                for (const [url, version] of Object.entries(canonicalDeletions)) {
                    if (version !== deletionState.deletedAddons[url]) delete canonicalDeletions[url]
                }
                if (merged.length > 0 && local.length === 0) markFoldedHub(account.id)
                const mergedAddons = merged as unknown as AddonDescriptor[]
                // Merge only the canonical fields this reconcile owns onto the
                // LATEST entry: connections, newer timestamps and any other
                // concurrent write survive untouched. lastSync never regresses.
                store.setState(s => ({
                    accounts: applyAccountPatches(s.accounts, [{
                        id: account.id,
                        fields: (() => {
                            const latest = getAccountById(s.accounts, account.id)
                            if (!latest) return {}
                            const latestSync = latest.lastSync ? new Date(latest.lastSync).getTime() : 0
                            return {
                                addons: mergedAddons,
                                ...deletionState,
                                canonicalDeletions: Object.keys(canonicalDeletions).length ? canonicalDeletions : undefined,
                                profiles: latest.profiles
                                    ? latest.profiles.map(profile => profile.id === (latest.activeProfileId || 'default')
                                        ? { ...profile, addons: structuredClone(mergedAddons) }
                                        : profile)
                                    : latest.profiles,
                                lastSync: new Date(Math.max(latestSync, Date.now())),
                            }
                        })(),
                    }], () => ownership.current()),
                }))
                wroteState = true
                if (remoteRevision) setCanonicalBases({ [account.id]: { addons: remoteAddons as unknown as AddonDescriptor[], hash: remoteRevision } })
                mergedForPush = mergedAddons
                anyChanged = true
                didChange = true
            } finally {
                releaseMutex()
            }
            console.info(`[Fold] ${account.id}: remote=${remoteAddons.length} local→merged=${mergedCount} changed=${didChange}`)

            // Manual refresh performs its own provider write after this fold.
            if (didChange && !refreshAccountId) {
                const addons = mergedForPush
                import('./accountAddonOps')
                    .then(({ pushToConnections }) => {
                        if (ownership.current()) return pushToConnections(account.id, { ownership, addons })
                    })
                    .catch(() => { })
            }
        }
    } finally {
        flushPersist()
    }

    return anyChanged
}
