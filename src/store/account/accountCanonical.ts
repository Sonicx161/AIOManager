import { threeWayMergeCanonical, type CanonicalAddon } from '@/lib/canonical-merge'
import { addTombstones, filterResurrected, mergeAddonDeletionState, normUrl, restoreAddonDeletions } from '@/lib/addon-tombstones'
import { firstSyncEvidence, reviewCandidates, clearServerAddonReviews, getServerAddonReview, reviewAccountCurrent, ReviewSyncBusyError, ReviewInitialSyncIncompleteError, ReviewInitialSyncFailedError, type ServerAddonReview, type ReviewSave } from '@/lib/canonical-review'
import { addonDeleteAcks, queueAddonActionDeletes } from './addonActions'
import { getCanonicalBaseEntry, hasCanonicalBase, setCanonicalBases } from '@/lib/canonical-base'
import { fetchCanonical, registerCanonicalReview, type CanonicalFetchResult } from '@/api/hydra-providers'
import { learnServerCredentialedAccounts } from '../syncStore'
import { triggerSync } from '@/lib/sync-trigger'
import { markFoldedHub } from '@/lib/folded-hubs'
import { getAddonInstanceKey } from '@/lib/addon-instance-identity'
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
subscribeWorkspaceChanges(() => {
    canonicalFetch.clear()
    clearServerAddonReviews()
})

function fetchCanonicalShared(ownership: SyncOwnership, sync: { serverUrl?: string; auth: { id: string } }, actions: boolean): Promise<CanonicalFetchResult> {
    const scope = [getSyncApiPath(sync.serverUrl), sync.auth.id, ownership.workspace, ownership.seq, actions].join('|')
    return canonicalFetch.run(scope, () => fetchCanonical(actions))
}

async function getStore(): Promise<StoreRef> {
    const { useAccountStore } = await import('../accountStore')
    return useAccountStore
}

// The walk yields to the main thread between slices; a large workspace reconciles
// without freezing the UI behind the "Syncing" badge.
const RECONCILE_SLICE_ACCOUNTS = 25
const yieldToMain = () => new Promise<void>(resolve => setTimeout(resolve, 0))

export async function prepareAddonDiscovery() {
    const ownership = captureSyncOwnership()
    try {
        const changed = await reconcileInboundCanonical(ownership, undefined, { firstSyncOnly: true })
        ownership.assert()
        if (changed) triggerSync()
        return true
    } catch {
        return false
    }
}

type ReviewChoice = { review: ServerAddonReview; selected: Set<number>; save?: ReviewSave; removed?: string[] }

export async function resolveServerAddonReview(id: string, review: ServerAddonReview, indexes: number[]) {
    if (getServerAddonReview(id) === review && !review.current()) {
        await reconcileInboundCanonical(captureSyncOwnership(), id)
        throw new Error('Review expired.')
    }
    const selected = new Set(indexes)
    if (selected.size !== indexes.length || indexes.some(i => !Number.isInteger(i) || i < 0 || i >= review.names.length)
        || getServerAddonReview(id) !== review || !review.current()) throw new Error('Review expired.')
    const ownership = captureSyncOwnership()
    const choice: ReviewChoice = { review, selected }
    await reconcileInboundCanonical(ownership, id, { choice })
    const save = choice.save
    if (!save || !review.current()) throw new Error('Review expired.')
    const { useSyncStore } = await import('../syncStore')
    const store = await getStore()
    ownership.assert()
    if (!await useSyncStore.getState().syncToRemote(false, false, save)) {
        ownership.assert()
        const syncState = useSyncStore.getState()
        if (!syncState.isInitialSyncCompleted) {
            // A login releases isSyncing before deferred hydration finishes. Only
            // report the initial pull as ongoing while that work is actually live;
            // a failed or paused pull needs the retry message instead.
            const deferredPull = syncRuntime.hydration?.status === 'pending'
                && syncRuntime.hydration.id === syncState.auth.id
            if (syncState.isSyncing || (syncState.auth.isAuthenticated && deferredPull)) {
                throw new ReviewInitialSyncIncompleteError()
            }
            throw new ReviewInitialSyncFailedError()
        }
        if (syncState.isSyncing) throw new ReviewSyncBusyError()
        throw new Error('Sync failed.')
    }
    ownership.assert()
    const current = store.getState().accounts
    if (!reviewAccountCurrent(save, current)) throw new Error('Review expired.')
    const accounts = current.map(a => a.id === id ? save.account : a)
    store.setState({ accounts })
    persistAccounts(accounts, ownership)
    clearServerAddonReviews(id)
    queueAddonActionDeletes(id, addonDeleteAcks(save.account.deletedAddons, choice.removed ?? []), ownership)
    const { syncAccount } = await import('./accountSync')
    ownership.assert()
    await syncAccount(id, true, 'user')
}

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
export async function reconcileInboundCanonical(
    sessionOwnership: SyncOwnership = captureSyncOwnership(),
    refreshAccountId?: string,
    { choice, firstSyncOnly, skipAccountId }: { choice?: ReviewChoice; firstSyncOnly?: boolean; skipAccountId?: string } = {},
): Promise<boolean> {
    const store = await getStore()
    sessionOwnership.assert()
    const accounts = store.getState().accounts
    const targets = firstSyncOnly
        ? accounts.filter(account => !hasCanonicalBase(account.id) && !getServerAddonReview(account.id))
        : refreshAccountId ? accounts.filter(account => account.id === refreshAccountId) : accounts
    if (targets.length === 0) return false

    const { useSyncStore } = await import('../syncStore')
    sessionOwnership.assert()
    if ((refreshAccountId || firstSyncOnly) && !useSyncStore.getState().auth.isAuthenticated) return false
    const requireReadableList = (id: string) => {
        if (choice || firstSyncOnly || (refreshAccountId && (hasCanonicalBase(id) || getServerAddonReview(id)))) {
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
    let remote: CanonicalFetchResult['canonical']
    try {
        const result = choice ? await fetchCanonical(true, true)
            : await fetchCanonicalShared(ownership, useSyncStore.getState(), targets.some(a => !hasCanonicalBase(a.id)))
        ownership.assert()
        remote = result.canonical
        learnServerCredentialedAccounts(result.serverStremioCredentialedAccounts, result.serverCredentialedPlatforms)
    } catch {
        ownership.assert()
        if (firstSyncOnly || refreshAccountId) throw new Error('Could not verify saved addons before refresh.')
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
            if (account.id === skipAccountId) continue
            if (walked > 0 && walked % RECONCILE_SLICE_ACCOUNTS === 0) {
                await yieldToMain()
            }
            walked++
            const remoteEntry = remote[account.id]
            // A hub omitted from the response is unknown, never empty: an incomplete
            // read must not imply a removal (and must not advance the base).
            if (!remoteEntry && firstSyncOnly) continue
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
                if (firstSyncOnly && baseEntry) continue
                const base = (baseEntry?.addons ?? null) as unknown as CanonicalAddon[] | null
                const remoteMatchesBase = !choice && !!(baseEntry?.hash && remoteEntry?.hash && baseEntry.hash === remoteEntry.hash)
                const evidence = base ? undefined : firstSyncEvidence(remoteEntry)
                let deletionState = mergeAddonDeletionState(current.deletedAddons, evidence?.deletes, current.restoredAddons, undefined)
                const recovered = Object.keys(evidence?.deletes ?? {}).some(key =>
                    deletionState.deletedAddons[key] && deletionState.deletedAddons[key] !== current.deletedAddons?.[key])
                let held = false
                if (evidence || remoteEntry.review || choice) {
                    const known = new Set([...(evidence?.installs ?? []), ...Object.keys(deletionState.deletedAddons)])
                    for (const row of (base ? remoteAddons : current.addons || [])) known.add(normUrl(row.transportUrl))
                    const candidates = (entry: typeof remoteEntry) => reviewCandidates(account.id, current.activeProfileId, entry, new Set(known), ownership.current, current.addons || [])
                    let { rows, review } = candidates(remoteEntry)
                    if (review && !review.id && remoteEntry.hash) {
                        const registered = await registerCanonicalReview(account.id, remoteEntry.hash, [...review.positions]).catch(() => null)
                        ownership.assert()
                        if (getAccountById(store.getState().accounts, account.id) !== current) throw new Error('Account changed during review.')
                        if (registered) {
                            const confirmed = candidates({ ...remoteEntry, review: registered })
                            rows = confirmed.rows
                            review = confirmed.review
                        }
                    }
                    if (choice) {
                        if (review !== choice.review || !review.current() || !review.hash || !review.id) throw new Error('Review expired.')
                        const kept = rows.filter((_, i) => choice.selected.has(i))
                        deletionState = restoreAddonDeletions(deletionState.deletedAddons, deletionState.restoredAddons, kept)
                        const rejected = rows.filter((_, i) => !choice.selected.has(i))
                        // A re-saved AIOStreams config changes the encrypted URL segment but not the
                        // instance key. Removing the reviewed URL must remove and tombstone the other
                        // local URLs of that same instance, or the stale link returns from the provider
                        // on the next refresh. Never widen past one instance: the key carries origin,
                        // manifest id and stable path, so different configs, origins or unanchored
                        // instances keep distinct keys. Every row the user explicitly kept is spared.
                        const keptUrls = new Set(kept.map(row => normUrl(row.transportUrl)))
                        const rejectedKeys = new Set(rejected.map(row => getAddonInstanceKey(row)))
                        const shadowed = (current.addons || [])
                            .filter(addon => !keptUrls.has(normUrl(addon.transportUrl)) && rejectedKeys.has(getAddonInstanceKey(addon)))
                            .map(addon => addon.transportUrl)
                        const removedByKey = new Map<string, string>()
                        for (const url of [...rejected.map(row => row.transportUrl), ...shadowed]) {
                            const key = normUrl(url)
                            // An explicitly kept row always wins, even if another
                            // reviewed row normalizes to the same URL.
                            if (!key || keptUrls.has(key) || removedByKey.has(key)) continue
                            removedByKey.set(key, url)
                        }
                        choice.removed = [...removedByKey.values()]
                        deletionState.deletedAddons = addTombstones(deletionState.deletedAddons, choice.removed, Date.now(), deletionState.restoredAddons)
                    } else held = !!review
                } else clearServerAddonReviews(account.id)
                if (held && base) continue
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
                const incoming = held ? remoteAddons.filter(row => evidence?.installs.has(normUrl(row.transportUrl))) : remoteAddons
                const survivingRemote = remoteMatchesBase ? [] : filterResurrected(incoming, [], deletionState.deletedAddons)
                const reviewed = choice && base ? new Set(choice.review.positions.map(i => normUrl(remoteAddons[i].transportUrl))) : null
                const mergeBase = reviewed ? base?.filter(row => !reviewed.has(normUrl(row.transportUrl))) : base
                const { addons: merged, changed } = remoteMatchesBase
                    ? { addons: local, changed: false }
                    : threeWayMergeCanonical(mergeBase, local, survivingRemote, { tombstones: deletionState.deletedAddons, inboundDeletesShrink: versionedChange ? 'unmodified' : false })
                mergedCount = merged.length
                const localSuppressed = local.length !== (current.addons || []).length
                // The hub moved on the server (another device or a Hydra save). After this
                // reconcile local contains the remote fold, so the remote revision is the
                // new common ancestor and the next push's revision check can pass. A stale
                // base would otherwise reject that push forever.
                const remoteRevision = !held && !remoteMatchesBase && typeof remoteEntry?.hash === 'string' ? remoteEntry.hash : null
                if (!changed && !localSuppressed && !choice && !recovered) {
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
                const mergedAddons = merged as unknown as AddonDescriptor[]
                const latest = getAccountById(store.getState().accounts, account.id)
                if (!latest) continue
                const fields = {
                    addons: mergedAddons,
                    ...deletionState,
                    canonicalDeletions: Object.keys(canonicalDeletions).length ? canonicalDeletions : undefined,
                    profiles: latest.profiles?.map(profile => profile.id === (latest.activeProfileId || 'default')
                        ? { ...profile, addons: structuredClone(mergedAddons) }
                        : profile),
                    lastSync: new Date(Math.max(latest.lastSync ? new Date(latest.lastSync).getTime() : 0, Date.now())),
                }
                if (choice) {
                    choice.save = { original: latest, account: { ...latest, ...fields }, review: choice.review }
                    continue
                }
                if ((merged.length > 0 && local.length === 0) || (!merged.length && recovered)) markFoldedHub(account.id)
                store.setState(s => ({
                    accounts: applyAccountPatches(s.accounts, [{ id: account.id, fields }], () => ownership.current()),
                }))
                wroteState = true
                if (remoteRevision) setCanonicalBases({ [account.id]: { addons: remoteAddons as unknown as AddonDescriptor[], hash: remoteRevision } })
                mergedForPush = mergedAddons
                anyChanged = true
                didChange = !held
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
