import { getServerAddonReview } from '@/lib/canonical-review'
import { triggerSync } from '@/lib/sync-trigger'
import {
    fetchAddonManifest as apiFetchAddonManifest,
    getAddons,
} from '@/api/addons'
import { getAddonVersionKey, normalizeAddonUrl, mergeAddons } from '@/lib/utils'
import { addTombstones, restoreAddonDeletions, filterResurrected, tombstoneActive } from '@/lib/addon-tombstones'
import { queueAddonActionDeletes, addonDeleteAcks, InstallAbortedError, makeInstallGuard, liftBlockedByInstance, acquireInstallMutex } from './addonActions'
import { effectiveAddonsFor, normalizeDestinations } from '@/lib/addon-destinations'
import { AddonDescriptor } from '@/types/addon'
import { dedupeAddonsByUrl, createInstallSlotFinder } from '@/lib/addon-dedupe'
import { resolveRemovalIndex, type RemoveAddonByIndexResult } from '@/lib/addon-removal'
import { mapConcurrent } from '@/lib/concurrency'
import { accountStateGeneration } from '@/lib/account-state-batch'
import { mergeConnectionLiveStates, planConnectionStatusBatch, type ConnectionStatusOutcome } from '@/lib/connection-status-batch'
import { classifyConnectionPush, normalizeFailedConnectionState } from '@/lib/sync/push-outcome'
import { syncManager } from '@/lib/sync/syncManager'
import { autopilotManager } from '@/lib/autopilot/autopilotManager'
import { getEffectiveManifest } from '@/lib/addon-utils'
import { nuvioWireAddons, sameNuvioAddons } from '@/lib/nuvio-wire'
import { getCachedManifest, setCachedManifest } from '@/lib/manifest-cache'
import { isPlaceholderManifest } from '@/lib/manifest-placeholder'
import { captureOriginalDetails, planDetailReset, applyDetailReset } from '@/lib/addon-original-details'
import { trace, briefAddons } from '@/lib/trace'
import { toast } from '@/hooks/use-toast'
import {
    getCachedAuthKey,
    getEncryptionKey,
    sanitizeAddonManifest,
    getAccountById,
    persistAccounts,
    acquireSyncMutex,
    isAuthError,
    getStremioAuthKey,
    setAccountLoading,
    clearAccountLoading,
    hasPlatformConnection,
    refreshAuthKeyFromStoredPassword,
} from '../accountStore'
import type { AccountStore, ReplaceTransportUrlResult } from '../accountStore'
import type { Account, AccountProfile } from '@/types/account'
import { type Connection, isSyncEligibleConnection } from '@/types/connection'
import { captureSyncOwnership, SyncOwnershipLostError, type SyncOwnership } from '../sync-store-helpers'
import { getActiveWorkspaceId } from '@/lib/workspace-persistence'
import { resolveReinstallAuthKey } from './reinstall-auth'
import { backgroundPushTargets } from '@/lib/account-credential-state'

type StoreRef = { getState: () => AccountStore; setState: (partial: Partial<AccountStore> | ((state: AccountStore) => Partial<AccountStore>)) => void }

async function getStore(): Promise<StoreRef> {
    const { useAccountStore } = await import('../accountStore')
    return useAccountStore
}

// Index + URL targeting (a caller-captured index is only a hint. When
// both are supplied, validate the row at the index against the expected URL
// and fall back to the URL-matched row (same rule as resolveRemovalIndex);
// -1 means no row matches and the op must no-op rather than write to a
// different addon. Returns null for the legacy URL-only mode (target every
// row whose URL matches).
function resolveAddonTargetIndex(
    addons: ReadonlyArray<{ transportUrl: string }>,
    transportUrl: string,
    targetIndex: number | undefined,
): number | null {
    if (targetIndex === undefined) return null
    if (!transportUrl) return addons[targetIndex] ? targetIndex : -1
    return resolveRemovalIndex(addons, targetIndex, transportUrl)
}

export { InstallAbortedError }

export interface InstallAddonOptions {
    guard?: () => void
    skipIfBusy?: boolean
}

// Provider writes are independent across connections, so they run together; the
// bound keeps a many-login account from opening every remote write at once.
const PUSH_CONCURRENCY = 3

// A queued edit belongs to the workspace and vault in which it was requested.
function captureAddonOwner(): () => boolean {
    const workspaceId = getActiveWorkspaceId()
    const encryptionKey = getEncryptionKey()
    return () => getActiveWorkspaceId() === workspaceId && getEncryptionKey() === encryptionKey
}

async function reconcileInstallBase(account: Account): Promise<AddonDescriptor[]> {
    const accountAuthKey = getStremioAuthKey(account)
    if (!accountAuthKey) return account.addons
    try {
        const { mergeRemoteIntoHub } = await import('./accountSync')
        const decryptedKey = await getCachedAuthKey(accountAuthKey, getEncryptionKey())
        const remoteAddons = await getAddons(decryptedKey, account.id)
        return mergeRemoteIntoHub(account, remoteAddons)
    } catch (err) {
        if (isAuthError(err)) throw err
        if (import.meta.env.DEV) console.warn('[Install] Live reconcile failed; falling back to hub state:', err)
        return account.addons
    }
}

const pluginUrlKey = (url?: string): string => (url ? url.trim().replace(/\/+$/, '').toLowerCase() : '')

// Stop points of a connection push: lost sync ownership, or a cancelled deploy batch.
function assertLive(ownership?: SyncOwnership, signal?: AbortSignal) {
    ownership?.assert()
    if (signal?.aborted) throw Object.assign(new Error('Deploy batch cancelled'), { name: 'AbortError' })
}

async function pushNuvio(conn: Connection, addons: AddonDescriptor[], accountId: string, activeProfileId?: string, ownership?: SyncOwnership, signal?: AbortSignal) {
    const creds = (conn.credentials || {}) as Record<string, string>
    const { nuvioDriverFor } = await import('@/lib/drivers/factory')
    assertLive(ownership, signal)
    const driver = nuvioDriverFor(conn)
    const { fetchConnectionToken, hashRejectedToken } = await import('@/api/connection')
    assertLive(ownership, signal)
    let token = await fetchConnectionToken(accountId, conn.id, 'nuvio')
    assertLive(ownership, signal)
    const { setCachedNuvioToken } = await import('@/lib/nuvio-token-cache')
    assertLive(ownership, signal)
    const tokenScope = { accountId, baseUrl: creds.baseUrl }
    setCachedNuvioToken(conn.id, token, tokenScope)
    const { resolveNuvioPushProfile } = await import('@/lib/nuvio-profile-resolve')
    assertLive(ownership, signal)
    let profileId = resolveNuvioPushProfile(conn, activeProfileId, token.profileId ?? creds.profileIndex ?? creds.profileId)
    // The provider wire carries projected provider data only - internal
    // destination policy is stripped before the driver. The plugin mirror below is
    // a separate per-connection list and never carries addon policy.
    // A rejected session heals only through a server-side forced revalidation: one retry, never more.
    try {
        await driver.writeAddons(token.accessToken, nuvioWireAddons(addons), profileId)
    } catch (err) {
        if (!isAuthError(err)) throw err
        assertLive(ownership, signal)
        token = await fetchConnectionToken(accountId, conn.id, 'nuvio', undefined, { rejectedTokenHash: await hashRejectedToken(token.accessToken) })
        assertLive(ownership, signal)
        setCachedNuvioToken(conn.id, token, tokenScope)
        profileId = resolveNuvioPushProfile(conn, activeProfileId, token.profileId ?? creds.profileIndex ?? creds.profileId)
        await driver.writeAddons(token.accessToken, nuvioWireAddons(addons), profileId)
    }
    ownership?.assert()

    // The addon write has landed; a cancelled batch only skips the separate plugin write.
    const canonicalPlugins = conn.pluginList || []
    if (canonicalPlugins.length > 0 && !signal?.aborted) {
        try {
            const platformPlugins = await driver.readPlugins(token.accessToken, profileId)
            ownership?.assert()
            const canonicalUrls = new Set(canonicalPlugins.map(p => pluginUrlKey(p.url)))
            const platformUrls = new Set((platformPlugins || []).map((p: { url?: string }) => pluginUrlKey(p.url)))
            const needsPush = platformUrls.size !== canonicalUrls.size
                || [...canonicalUrls].some(u => !platformUrls.has(u))
                || [...platformUrls].some(u => !canonicalUrls.has(u))
            if (needsPush && !signal?.aborted) await driver.writePlugins(token.accessToken, canonicalPlugins, profileId)
        } catch (err) {
            if (isAuthError(err)) throw err
        }
    }
}

// Hydra (CORS-fragile against arbitrary servers) + any client-side failure fall back to the server.
async function serverReconcile(accountId: string, account: Account, connections: Connection[], options: { addons?: AddonDescriptor[]; allowCollectionShrink?: boolean; ownership?: SyncOwnership; signal?: AbortSignal } = {}) {
    try {
        const { triggerReconciliation } = await import('@/api/connection')
        assertLive(options.ownership, options.signal)
        const addons = options.addons ?? account.addons
        const result = await triggerReconciliation(accountId, account.primaryConnectionId, connections, addons, { allowCollectionShrink: options.allowCollectionShrink })
        options.ownership?.assert()
        const states = { ...(result.connectionStates || {}) }
        // The sync envelope is HTTP 200 even when individual connections failed, and a
        // first failure below the reconciler's backoff threshold still reports status
        // "active": one shared normalization (also used by user Sync) keeps those
        // connections visibly errored with the platform's message.
        const failures: string[] = []
        const changedPlatforms = new Set((result.changes ?? []).map(ch => ch.platform))
        const confirmedIds = new Set<string>()
        for (const conn of connections) {
            const outcome = classifyConnectionPush(accountId, conn.id, states, Date.now(), result.connectionOutcomes, changedPlatforms, conn.platform)
            if (outcome.kind === 'confirmed') confirmedIds.add(conn.id)
            const failed = normalizeFailedConnectionState(result.connectionOutcomes?.[conn.id], states[conn.id])
            if (!failed) continue
            failures.push(failed.message)
            states[conn.id] = failed.state
        }
        if (Object.keys(states).length > 0) {
            const { useConnectionStore } = await import('@/store/connectionStore')
            options.ownership?.assert()
            useConnectionStore.setState(s => ({
                connectionStates: {
                    ...s.connectionStates,
                    // Guarded merge: skipped active/null states never retire a
                    // live error, and older failures never mask newer health.
                    [accountId]: mergeConnectionLiveStates(s.connectionStates[accountId], states, { confirmedIds, clearEvidenceAt: Date.now() }),
                },
            }))
            // The live entry is only the session view: mirror confirmed outcomes
            // into the persisted connection records too, or a stale error/streak
            // resurfaces as soon as no live entry exists. An active server state
            // clears only for a login confirmed this pass (per-login outcome);
            // a default or key-rotation state is not a confirmed success.
            options.ownership?.assert()
            const store = await getStore()
            const latestAccounts = store.getState().accounts
            let persistedChanged = false
            const nextAccounts = latestAccounts.map(acc => {
                if (acc.id !== accountId) return acc
                const nextConnections = (acc.connections || []).map(c => {
                    const st = states[c.id]
                    if (!st?.status) return c
                    const failureState = !!st.lastError || st.status === 'error' || st.status === 'expired'
                    if (!failureState) {
                        if (!confirmedIds.has(c.id)) return c
                        const evidenceAt = Math.max(st.lastSync || 0, st.lastErrorAt || 0)
                        if (evidenceAt > 0 && (c.lastErrorAt ?? 0) > evidenceAt && c.lastError) return c
                        persistedChanged = true
                        return { ...c, status: 'active' as const, lastSync: Math.max(c.lastSync || 0, st.lastSync || 0), lastError: undefined, lastErrorAt: undefined, consecutiveFailures: 0 }
                    }
                    const evidenceAt = st.lastErrorAt || 0
                    if (evidenceAt > 0 && (c.lastErrorAt ?? 0) > evidenceAt && c.lastError && c.lastError !== st.lastError) return c
                    persistedChanged = true
                    return {
                        ...c,
                        status: st.status,
                        lastError: st.lastError !== undefined ? (st.lastError ?? undefined) : c.lastError,
                        lastErrorAt: st.lastError ? (st.lastErrorAt ?? Date.now()) : (st.lastError !== undefined ? undefined : c.lastErrorAt),
                        consecutiveFailures: st.consecutiveFailures !== undefined ? st.consecutiveFailures : c.consecutiveFailures,
                        lastSync: st.lastSync ? Math.max(c.lastSync || 0, st.lastSync) : c.lastSync,
                    }
                })
                return persistedChanged ? { ...acc, connections: nextConnections } : acc
            })
            if (persistedChanged && ((options.ownership && !options.ownership.current()) || options.signal?.aborted)) { /* ownership lost: skip the persist */ }
            else if (persistedChanged) {
                options.ownership?.assert()
                store.setState({ accounts: nextAccounts })
                persistAccounts(nextAccounts, options.ownership)
            }
        }
        if (failures.length > 0) {
            const shown = failures.slice(0, 2).join(' | ')
            toast({
                title: 'Connection sync failed',
                description: failures.length > 2 ? `${shown} (+${failures.length - 2} more)` : shown,
                variant: 'destructive',
                href: `/account/${encodeURIComponent(accountId)}`,
            })
        }
    } catch (e) {
        if ((options.ownership && !options.ownership.current()) || options.signal?.aborted) return
        toast({
            title: 'Connection sync failed',
            description: e instanceof Error ? e.message : 'One or more connections could not be updated.',
            variant: 'destructive',
            href: `/account/${encodeURIComponent(accountId)}`,
        })
    }
}

export async function pushToConnections(accountId: string, options: { addons?: AddonDescriptor[]; allowCollectionShrink?: boolean; ownership?: SyncOwnership; skipPlatforms?: string[]; signal?: AbortSignal; beforeEdit?: Account } = {}) {
    const ownership = options.ownership
    // A cancelled deploy batch stops the fan-out at the same points a lost ownership does.
    const stopped = () => !!options.signal?.aborted
    const store = await getStore()
    if (stopped() || getServerAddonReview(accountId) || (ownership && !ownership.current())) return
    const account = getAccountById(store.getState().accounts, accountId)
    const skipPlatforms = options.skipPlatforms
    const eligible = (account?.connections || []).filter(c => c.enabled && isSyncEligibleConnection(c) && !skipPlatforms?.includes(c.platform))
    if (!account || eligible.length === 0) return

    const sourceAddons = options.addons ?? account.addons ?? []
    const enabledAddons = sourceAddons.filter(a => a?.flags?.enabled !== false)
    // Per-connection destination projection: each eligible connection receives its
    // own effective list (hub minus that login's exclusions). The hub stays the
    // superset; a row excluded for one target is simply absent from that target's
    // write - including an EMPTY write when every row is excluded there (policy-
    // authorized clear, R2). The global empty-guard below still applies to the
    // whole hub: a fully-empty canonical list is only pushed with explicit
    // allowCollectionShrink, never because of policy. The payload is exactly what
    // the hub shows; nothing is held back.
    const effectiveFor = (conn: Connection) => effectiveAddonsFor(enabledAddons, { platform: conn.platform, connectionId: conn.id })
    trace('push', 'connections-start', { accountId, eligible: eligible.map(c => c.platform), source: sourceAddons.length, enabled: enabledAddons.length, allowCollectionShrink: !!options.allowCollectionShrink })
    if (enabledAddons.length === 0 && !options.allowCollectionShrink) {
        trace('push', 'connections-skip-empty', { accountId })
        return
    }

    const { useConnectionStore } = await import('@/store/connectionStore')
    if (stopped() || (ownership && !ownership.current())) return
    const ownershipLost = () => !!ownership && !ownership.current()
    // Bookkeeping for writes that already happened: a cancelled batch does not skip it.
    // One batch means one connection-store write, one account map and one persist.
    const applyStatusBatch = (outcomes: ConnectionStatusOutcome[]) => {
        if (outcomes.length === 0 || ownershipLost()) return
        // Capture the completion time here, not before the pushes started.
        const now = Date.now()
        const plan = planConnectionStatusBatch(useConnectionStore.getState().connectionStates[accountId], outcomes, now)
        if (!plan.changed) return
        useConnectionStore.setState(s => ({
            connectionStates: {
                ...s.connectionStates,
                [accountId]: { ...(s.connectionStates[accountId] || {}), ...plan.entries },
            },
        }))
        const entries = plan.entries
        const latestAccounts = store.getState().accounts
        let accountChanged = false
        const nextAccounts = latestAccounts.map(acc => {
            if (acc.id !== accountId) return acc
            let connectionsChanged = false
            const connections = acc.connections?.map(c => {
                const entry = entries[c.id]
                if (!entry) return c
                connectionsChanged = true
                return {
                    ...c,
                    status: entry.status,
                    lastSync: entry.lastSync,
                    consecutiveFailures: entry.consecutiveFailures,
                    lastError: entry.lastError ?? undefined,
                    lastErrorAt: entry.lastErrorAt ?? undefined,
                }
            })
            if (!connectionsChanged) return acc
            accountChanged = true
            return { ...acc, connections }
        })
        if (!accountChanged) return
        store.setState({ accounts: nextAccounts })
        if (!ownershipLost()) persistAccounts(nextAccounts, ownership)
    }

    const nuvioConnections = eligible.filter(conn => conn.platform === 'nuvio')
    const before = options.beforeEdit
    const previousEnabled = before && before.id === accountId && before.activeProfileId === account.activeProfileId
        ? before.addons.filter(a => a?.flags?.enabled !== false)
        : undefined
    const outcomes = await mapConcurrent(nuvioConnections, PUSH_CONCURRENCY, async (conn): Promise<ConnectionStatusOutcome | null> => {
        if (stopped() || (ownership && !ownership.current())) {
            return null
        }
        const payload = effectiveFor(conn)
        // Only a local edit can prove its own projection was unchanged. Explicit sync still repairs remote drift.
        if (previousEnabled && before?.connections?.includes(conn) && conn.connectionType === 'native'
            && conn.status === 'active' && conn.lastSync > 0 && !conn.consecutiveFailures && !conn.lastError
            && !conn.pluginList?.length && !options.allowCollectionShrink) {
            const previous = effectiveAddonsFor(previousEnabled, { platform: conn.platform, connectionId: conn.id })
            if (sameNuvioAddons(previous, payload)) return null
        }
        try {
            await pushNuvio(conn, payload, accountId, account.activeProfileId, ownership, options.signal)
            return { connectionId: conn.id, status: 'active', error: null, remote: true }
        } catch (err) {
            if (ownershipLost()) {
                return null
            }
            if (stopped()) {
                // The remote write may or may not have landed; only successes above
                // are settled, so a cancelled failure is not recorded as a failure.
                return null
            }
            const msg = err instanceof Error ? err.message : 'Connection sync failed'
            trace('push', 'connection-error', { accountId, platform: conn.platform, connId: conn.id, auth: isAuthError(err), error: msg })
            return { connectionId: conn.id, status: isAuthError(err) ? 'expired' : 'error', error: msg, remote: true }
        }
    })
    if (ownershipLost()) return

    const settled = outcomes.filter((outcome): outcome is ConnectionStatusOutcome => outcome !== null)
    // A failed provider write falls back to the server reconciler; the rest are non-nuvio.
    const failedNuvio = new Set(settled.filter(outcome => outcome.status === 'error').map(outcome => outcome.connectionId))
    const serverConnections: Connection[] = eligible.filter(conn => conn.platform !== 'nuvio' || failedNuvio.has(conn.id))
    const authFailures = settled.filter(outcome => outcome.status === 'expired').length
    // Sibling pushes that already completed are recorded even when the batch was cancelled.
    applyStatusBatch(settled)

    if (stopped() || ownershipLost()) return
    if (authFailures > 0) {
        toast({
            title: 'Connection re-authentication needed',
            description: `${authFailures} connection(s) need to be re-authenticated. Check the Connections tab.`,
            variant: 'destructive',
            href: `/account/${encodeURIComponent(accountId)}`,
        })
    }

    if (serverConnections.length > 0) {
        // The server reconciler projects each connection's destination policy itself (twin module).
        if (stopped()) return
        await serverReconcile(accountId, account, serverConnections, { addons: sourceAddons, allowCollectionShrink: options.allowCollectionShrink, ownership, signal: options.signal })
    }
}

export interface BackgroundSyncResult {
    /** Primary Stremio login that still rejects its session after one stored-password refresh. */
    primaryAuthFailure?: unknown
}

async function backgroundSync(
    accountId: string,
    account: Account,
    updatedAddons: AddonDescriptor[],
    options?: { allowCollectionShrink?: boolean; beforeEdit?: Account },
    trigger = 'unknown',
    behavior: { deferPrimaryAuthError?: boolean } = {},
): Promise<BackgroundSyncResult> {
    const result: BackgroundSyncResult = {}
    if (getServerAddonReview(accountId)) {
        triggerSync()
        return result
    }
    if (!hasPlatformConnection(account)) {
        return result
    }
    const promises: Promise<void>[] = []

    // One push target per connection: the canonical Stremio login and every
    // enabled native addon connection are gated independently.
    const pushTargets = backgroundPushTargets(account)
    trace('backgroundSync', 'enter', { accountId, hasAuthKey: pushTargets.stremio, stremioPushEnabled: pushTargets.stremio, nativeTargets: pushTargets.native.length, count: updatedAddons.length, allowCollectionShrink: !!options?.allowCollectionShrink, trigger, addons: briefAddons(updatedAddons) })
    if (pushTargets.stremio) {
        promises.push(
            (async () => {
                // Fan out to every enabled Stremio login (canonical first); each login
                // writes with its own sealed key so secondaries never ride the
                // canonical session.
                const owner = captureAddonOwner()
                const { pushAddonsToStremioConnections } = await import('@/lib/account-compat')
                const { pushStremioWithStoredPasswordRecovery } = await import('@/lib/stremio-push-recovery')
                const push = (target: Account) => pushAddonsToStremioConnections(target, updatedAddons, {
                    allowCollectionShrink: options?.allowCollectionShrink,
                    previousCollection: target.addons,
                })
                let current = account
                // The saved session may simply have rotated: one stored-password refresh,
                // under the same vault/workspace owner, then exactly one retry.
                const recovery = await pushStremioWithStoredPasswordRecovery({
                    push: () => push(current),
                    isAuthError,
                    refresh: async () => {
                        let refreshed: Awaited<ReturnType<typeof refreshAuthKeyFromStoredPassword>> = null
                        try {
                            refreshed = await refreshAuthKeyFromStoredPassword(current, getEncryptionKey())
                        } catch { refreshed = null }
                        if (!refreshed || !owner()) return false
                        const store = await getStore()
                        const accounts = store.getState().accounts.map(acc => acc.id === accountId ? refreshed!.account : acc)
                        store.setState({ accounts })
                        persistAccounts(accounts)
                        current = refreshed.account
                        return true
                    },
                })
                if (recovery.primaryAuthFailure) result.primaryAuthFailure = recovery.primaryAuthFailure
                // A login this fan-out actually wrote is a confirmed recovery for
                // THAT login: retire its persisted/live error and streak. A newer
                // error recorded after the write completed is never cleared.
                const writtenCompletedAt = Date.now()
                const writtenIds = recovery.pushed.written.filter(connId => owner() && !recovery.pushed.failed.some(f => f.connectionId === connId))
                if (writtenIds.length > 0) {
                    try {
                        const store = await getStore()
                        if (owner()) {
                            let changed = false
                            const accounts = store.getState().accounts.map(acc => {
                                if (acc.id !== accountId) return acc
                                const connections = (acc.connections || []).map(c => {
                                    if (!writtenIds.includes(c.id)) return c
                                    if ((c.lastErrorAt ?? 0) > writtenCompletedAt && c.lastError) return c
                                    changed = true
                                    return { ...c, status: 'active' as const, lastSync: Math.max(c.lastSync || 0, writtenCompletedAt), lastError: undefined, lastErrorAt: undefined, consecutiveFailures: 0 }
                                })
                                return changed ? { ...acc, connections } : acc
                            })
                            if (changed && owner()) {
                                store.setState({ accounts })
                                persistAccounts(accounts)
                                const { useConnectionStore } = await import('@/store/connectionStore')
                                if (owner()) {
                                    useConnectionStore.setState(s => {
                                        const currentStates = s.connectionStates[accountId] || {}
                                        const next = { ...currentStates }
                                        let liveChanged = false
                                        for (const connId of writtenIds) {
                                            const existing = next[connId]
                                            if (existing && (existing.lastErrorAt ?? 0) > writtenCompletedAt) continue
                                            next[connId] = { consecutiveFailures: 0, lastError: null, lastErrorAt: null, lastSync: Math.max(existing?.lastSync || 0, writtenCompletedAt), status: 'active' as const, skipCyclesRemaining: 0 }
                                            liveChanged = true
                                        }
                                        return liveChanged ? { connectionStates: { ...s.connectionStates, [accountId]: next } } : s
                                    })
                                }
                            }
                        }
                    } catch { /* toasts below still report the failures */ }
                }
                for (const failure of recovery.pushed.failed) {
                    if (failure.isPrimary && isAuthError(failure.error) && behavior.deferPrimaryAuthError) continue
                    if (isAuthError(failure.error)) {
                        toast({
                            title: 'Session expired',
                            description: failure.isPrimary
                                ? 'Session expired. Re-authenticate your connection.'
                                : 'A secondary Stremio login expired. Re-authenticate it from its connection card.',
                            variant: 'destructive',
                            href: `/account/${encodeURIComponent(accountId)}`,
                        })
                    } else {
                        toast({
                            title: failure.isPrimary ? 'Sync failed' : 'Secondary Stremio sync failed',
                            description: failure.error instanceof Error ? failure.error.message : 'Unknown error',
                            variant: 'destructive',
                            href: `/account/${encodeURIComponent(accountId)}`,
                        })
                    }
                }
            })()
        )
    }

    if (pushTargets.native.length > 0) {
        promises.push(pushToConnections(accountId, { addons: updatedAddons, ...options }).catch(err => { console.error('Failed to push to connections:', err) }))
    }

    try {
        await Promise.all(promises)
    } finally {
        triggerSync()
        getStore().then(store => {
            store.getState().syncAutopilotRules(accountId)
        }).catch(() => { })
    }
    return result
}

function updateActiveProfile(account: Account, updatedAddons: AddonDescriptor[]): Account {
    if (!account.activeProfileId || !account.profiles) return account
    return {
        ...account,
        profiles: account.profiles.map((p: AccountProfile) =>
            p.id === account.activeProfileId ? { ...p, addons: updatedAddons } : p
        ),
    }
}

function commitAddonEdit(store: StoreRef, accountId: string, account: Account, updatedAddons: AddonDescriptor[], changedCount: number): number {
    const accounts = store.getState().accounts.map((acc) =>
        acc.id === accountId ? updateActiveProfile({ ...acc, addons: updatedAddons }, updatedAddons) : acc
    )
    store.setState({ accounts })
    persistAccounts(accounts)
    backgroundSync(accountId, account, updatedAddons, { beforeEdit: account })
    return changedCount
}

/** One changelog row for an add-on lifecycle event. */
function logAddonChangelog(store: StoreRef, accountId: string, addon: AddonDescriptor, action: 'installed' | 'updated') {
    return store.getState().addChangelogEntry({
        accountId,
        addonId: addon.manifest.id,
        addonUrl: addon.transportUrl,
        addonName: addon.metadata?.customName || addon.manifest.name,
        addonLogo: addon.metadata?.customLogo || addon.manifest.logo,
        action,
    })
}

/** Owner-checked mutex prologue shared by the bulk add-on edits; the callback runs under the lock. */
async function withBulkAddonEdit(accountId: string, edit: (store: StoreRef, account: Account) => Promise<number>): Promise<number> {
    const ownerIsCurrent = captureAddonOwner()
    const store = await getStore()
    const releaseMutex = await acquireSyncMutex(accountId)
    try {
        if (!ownerIsCurrent()) return 0
        const account = getAccountById(store.getState().accounts, accountId)
        if (!account) return 0
        return await edit(store, account)
    } finally {
        releaseMutex()
    }
}

/** Copy an add-on with its hide-configure metadata set or cleared; other metadata is untouched. */
function applyHideConfigure(addon: AddonDescriptor, hideConfigure: boolean): AddonDescriptor {
    const newMetadata = { ...addon.metadata }
    if (hideConfigure) newMetadata.hideConfigure = true
    else delete newMetadata.hideConfigure
    return { ...addon, metadata: newMetadata }
}

export async function installAddonToAccount(accountId: string, addonUrl: string, savedMetadata?: AddonDescriptor['metadata'], options?: InstallAddonOptions) {
    const opGeneration = accountStateGeneration()
    const store = await getStore()
    const ownership = captureSyncOwnership()
    const guarded = makeInstallGuard(options, ownership)
    store.setState({ error: null })
    setAccountLoading(accountId)
    let releaseMutex: (() => void) | null = null
    try {
        releaseMutex = await acquireInstallMutex(accountId, options)
        guarded()
        const account = getAccountById(store.getState().accounts, accountId)
        if (!account) throw new Error('Account not found')

        const fetchedAddon = await apiFetchAddonManifest(addonUrl, account.id)
        guarded()
        if (!fetchedAddon) throw new Error('Failed to fetch addon manifest')

        const normalizedAddon: AddonDescriptor = {
            ...fetchedAddon,
            transportUrl: addonUrl,
            manifest: sanitizeAddonManifest(fetchedAddon.manifest, addonUrl),
            metadata: {
                ...fetchedAddon.metadata,
                ...savedMetadata,
                lastUpdated: Date.now(),
            },
        }

        const baseAddons = await reconcileInstallBase(account)
        guarded()
        // A sweep lift never replaces a newer config the hub already holds.
        if (options?.guard && liftBlockedByInstance(baseAddons, normalizedAddon)) {
            throw new InstallAbortedError(new Error('the hub already holds this instance under another url'))
        }
        const mergedAddons = mergeAddons(baseAddons, [normalizedAddon], { keepMissingLocal: true, instanceMatch: 'adopt-remote-url' })
        const finalAddons = dedupeAddonsByUrl(mergedAddons).map(addon => ({
            ...addon,
            manifest: getEffectiveManifest(addon)
        }))

        const deletionState = restoreAddonDeletions(account.deletedAddons, account.restoredAddons, [{ transportUrl: addonUrl }])
        let updatedAccount: Account = { ...account, addons: finalAddons, ...deletionState, lastSync: new Date() }
        updatedAccount = updateActiveProfile(updatedAccount, finalAddons)
        guarded()
        const accounts = store.getState().accounts.map((acc) => (acc.id === accountId ? updatedAccount : acc))
        store.setState({ accounts })
        persistAccounts(accounts)

        // An install is a plain user push: the hub row lands on every destination (rule 1).
        backgroundSync(accountId, updatedAccount, finalAddons)

        const { useAddonStore } = await import('@/store/addonStore')
        await useAddonStore.getState().syncAccountState(accountId, finalAddons, undefined, opGeneration).catch(e => { if (import.meta.env.DEV) console.error(e) })

        const installedAddon = finalAddons.find(a => normalizeAddonUrl(a.transportUrl) === normalizeAddonUrl(addonUrl))
        if (installedAddon) await logAddonChangelog(store, accountId, installedAddon, 'installed')
    } catch (error) {
        if (!(error instanceof InstallAbortedError || error instanceof SyncOwnershipLostError)) {
            const message = error instanceof Error ? error.message : 'Failed to install addon'
            store.setState({ error: message })
        }
        throw error
    } finally {
        releaseMutex?.()
        clearAccountLoading(accountId)
    }
}

export async function installAddonsToAccount(accountId: string, addonUrls: string[], concurrency = 4) {
    const opGeneration = accountStateGeneration()
    const store = await getStore()
    if (addonUrls.length === 0) return { successCount: 0, failCount: 0 }
    store.setState({ error: null })
    setAccountLoading(accountId)
    const releaseMutex = await acquireSyncMutex(accountId)
    try {
        const account = getAccountById(store.getState().accounts, accountId)
        if (!account) throw new Error('Account not found')

        const manifestResults = await mapConcurrent(addonUrls, concurrency, async (addonUrl) => {
            try {
                return { addonUrl, addon: await apiFetchAddonManifest(addonUrl, account.id) }
            } catch (error) {
                if (import.meta.env.DEV) console.error(`Failed to fetch addon ${addonUrl}:`, error)
                return { addonUrl, addon: null }
            }
        })

        const fetchedAddons: AddonDescriptor[] = []
        manifestResults.forEach(result => {
            if (result.addon) fetchedAddons.push(result.addon)
        })

        if (fetchedAddons.length === 0) {
            return { successCount: 0, failCount: addonUrls.length }
        }

        const now = Date.now()

        const updatedAddons = [...await reconcileInstallBase(account)]
        const preExisting = updatedAddons.length
        const taken = new Set<number>()
        const slots = createInstallSlotFinder(updatedAddons, preExisting)
        fetchedAddons.forEach((newAddon) => {
            const normalized: AddonDescriptor = {
                ...newAddon,
                manifest: sanitizeAddonManifest(newAddon.manifest, newAddon.transportUrl),
                metadata: { ...newAddon.metadata, lastUpdated: now },
            }
            const existingIndex = slots.find(newAddon, taken)
            if (existingIndex >= 0) {
                taken.add(existingIndex)
                const existing = updatedAddons[existingIndex]
                updatedAddons[existingIndex] = {
                    ...normalized,
                    flags: { ...existing.flags, ...normalized.flags },
                    metadata: { ...existing.metadata, ...normalized.metadata },
                    catalogOverrides: existing.catalogOverrides,
                    // A fresh manifest fetch carries no destination policy; the
                    // hub row's stored policy survives every reinstall (R1).
                    destinations: existing.destinations ?? normalized.destinations,
                }
                slots.replace(existingIndex, updatedAddons[existingIndex])
            } else {
                updatedAddons.push(normalized)
                slots.append(normalized)
            }
        })

        const finalAddons = dedupeAddonsByUrl(updatedAddons).map(addon => ({
            ...addon,
            manifest: getEffectiveManifest(addon)
        }))

        const deletionState = restoreAddonDeletions(account.deletedAddons, account.restoredAddons, fetchedAddons)
        let updatedAccount: Account = { ...account, addons: finalAddons, ...deletionState, lastSync: new Date() }
        updatedAccount = updateActiveProfile(updatedAccount, finalAddons)
        const accounts = store.getState().accounts.map((acc) => (
            acc.id === accountId ? updatedAccount : acc
        ))
        store.setState({ accounts })
        persistAccounts(accounts)

        // A batch install is a plain user push of the new hub rows (rule 1).
        backgroundSync(accountId, updatedAccount, finalAddons)

        const { useAddonStore } = await import('@/store/addonStore')
        await useAddonStore.getState().syncAccountState(accountId, finalAddons, undefined, opGeneration).catch(e => { if (import.meta.env.DEV) console.error(e) })

        for (const fetchedAddon of fetchedAddons) {
            const installedAddon = finalAddons.find(a => normalizeAddonUrl(a.transportUrl) === normalizeAddonUrl(fetchedAddon.transportUrl))
            if (installedAddon) await logAddonChangelog(store, accountId, installedAddon, 'installed')
        }

        return { successCount: fetchedAddons.length, failCount: addonUrls.length - fetchedAddons.length }
    } catch (error) {
        const message = error instanceof Error ? error.message : 'Failed to install addons'
        store.setState({ error: message })
        throw error
    } finally {
        releaseMutex()
        clearAccountLoading(accountId)
    }
}

export async function removeAddonFromAccount(accountId: string, transportUrl: string) {
    const store = await getStore()
    store.setState({ error: null })
    setAccountLoading(accountId)
    const releaseMutex = await acquireSyncMutex(accountId)
    try {
        const account = getAccountById(store.getState().accounts, accountId)
        if (!account) throw new Error('Account not found')

        const removedAddon = account.addons.find(a => normalizeAddonUrl(a.transportUrl) === normalizeAddonUrl(transportUrl))

        if (removedAddon?.flags?.protected) {
            throw new Error(
                `Addon "${removedAddon.manifest.name}" is protected and cannot be removed.`
            )
        }

        syncManager.addPendingRemoval(accountId, transportUrl)

        try {
            const { useFailoverStore } = await import('@/store/failoverStore')
            await useFailoverStore.getState().removeUrlFromRules(accountId, transportUrl)
        } catch (e) {
            if (import.meta.env.DEV) console.warn('[RemoveAddon] Failover chain cleanup failed:', e)
        }
        const updatedAddons = account.addons.filter(
            (a) => normalizeAddonUrl(a.transportUrl) !== normalizeAddonUrl(transportUrl)
        )

        let updatedAccount: Account = { ...account, addons: updatedAddons, deletedAddons: addTombstones(account.deletedAddons, [transportUrl], Date.now(), account.restoredAddons), lastSync: new Date() }
        updatedAccount = updateActiveProfile(updatedAccount, updatedAddons)
        const accounts = store.getState().accounts.map((acc) => (acc.id === accountId ? updatedAccount : acc))
        store.setState({ accounts })
        persistAccounts(accounts)
        queueAddonActionDeletes(accountId, addonDeleteAcks(updatedAccount.deletedAddons, [transportUrl]), captureSyncOwnership())

        backgroundSync(accountId, updatedAccount, updatedAddons, { allowCollectionShrink: true }, 'remove')

        const removedAddonName = removedAddon?.metadata?.customName || removedAddon?.manifest.name || 'Unknown Addon'
        const removedAddonLogo = removedAddon?.metadata?.customLogo || removedAddon?.manifest.logo

        await store.getState().addChangelogEntry({
            accountId,
            addonId: transportUrl,
            addonUrl: transportUrl,
            addonName: removedAddonName,
            addonLogo: removedAddonLogo,
            action: 'removed'
        })
    } catch (error) {
        const message = error instanceof Error ? error.message : 'Failed to remove addon'
        store.setState({ error: message })
        throw error
    } finally {
        releaseMutex()
        clearAccountLoading(accountId)
        setTimeout(() => syncManager.removePendingRemoval(accountId, transportUrl), 5000)
    }
}

export type { RemoveAddonByIndexResult }

export async function removeAddonByIndexFromAccount(accountId: string, index: number, expectedTransportUrl?: string): Promise<RemoveAddonByIndexResult> {
    const store = await getStore()
    store.setState({ error: null })
    setAccountLoading(accountId)
    let transportUrl = ''
    const releaseMutex = await acquireSyncMutex(accountId)
    try {
        const account = getAccountById(store.getState().accounts, accountId)
        if (!account) throw new Error('Account not found')

        const resolvedIndex = resolveRemovalIndex(account.addons, index, expectedTransportUrl)
        if (resolvedIndex < 0) {
            if (expectedTransportUrl) return 'already-gone'
            throw new Error('Addon not found at index')
        }
        const addonToRemove = account.addons[resolvedIndex]

        transportUrl = addonToRemove.transportUrl

        if (addonToRemove.flags?.protected) {
            throw new Error(
                `Addon "${addonToRemove.manifest.name}" is protected and cannot be removed.`
            )
        }

        syncManager.addPendingRemoval(accountId, transportUrl)

        const updatedAddons = [...account.addons]
        updatedAddons.splice(resolvedIndex, 1)
        // Duplicate-URL survivor: removing one occurrence must not emit a
        // URL-wide tombstone or strip the survivor's failover rules.
        const hasSurvivor = updatedAddons.some(a => normalizeAddonUrl(a.transportUrl) === normalizeAddonUrl(transportUrl))
        const destructiveUrls = hasSurvivor ? [] : [transportUrl]

        if (!hasSurvivor) {
            try {
                const { useFailoverStore } = await import('@/store/failoverStore')
                await useFailoverStore.getState().removeUrlFromRules(accountId, transportUrl)
            } catch (e) {
                if (import.meta.env.DEV) console.warn('[RemoveByIndex] Failover chain cleanup failed:', e)
            }
        }

        let updatedAccount: Account = { ...account, addons: updatedAddons, deletedAddons: addTombstones(account.deletedAddons, destructiveUrls, Date.now(), account.restoredAddons), lastSync: new Date() }
        updatedAccount = updateActiveProfile(updatedAccount, updatedAddons)
        const accounts = store.getState().accounts.map((acc) => (acc.id === accountId ? updatedAccount : acc))
        store.setState({ accounts })
        persistAccounts(accounts)
        queueAddonActionDeletes(accountId, addonDeleteAcks(updatedAccount.deletedAddons, destructiveUrls), captureSyncOwnership())

        await store.getState().addChangelogEntry({
            accountId,
            addonId: transportUrl,
            addonUrl: transportUrl,
            addonName: addonToRemove.metadata?.customName || addonToRemove.manifest.name,
            addonLogo: addonToRemove.metadata?.customLogo || addonToRemove.manifest.logo,
            action: 'removed'
        })

        backgroundSync(accountId, updatedAccount, updatedAddons, { allowCollectionShrink: true }, 'remove-index')
        return 'removed'
    } catch (error) {
        const message = error instanceof Error ? error.message : 'Failed to remove addon'
        store.setState({ error: message })
        throw error
    } finally {
        releaseMutex()
        clearAccountLoading(accountId)
        setTimeout(() => syncManager.removePendingRemoval(accountId, transportUrl), 5000)
    }
}

export async function reorderAddons(accountId: string, newOrder: AddonDescriptor[], options: { explicitInstallUrls?: string[] } = {}) {
    const store = await getStore()
    // Duplicate transportUrls are legitimate distinct rows (callers select by
    // url::index), so every occurrence the caller lists is kept as its own
    // row; the mutex reconciliation below matches them occurrence-by-
    // occurrence (FIFO per normalized URL) instead of merging duplicates.
    const timestampedOrder = newOrder.map(addon => ({
        ...addon,
        metadata: {
            ...addon.metadata,
            lastUpdated: Date.now()
        }
    }))

    store.setState({ error: null })
    setAccountLoading(accountId)
    const releaseMutex = await acquireSyncMutex(accountId)
    try {
        const account = getAccountById(store.getState().accounts, accountId)
        if (!account) throw new Error('Account not found')

        // Collection clones explicitly install their source URLs. Ordinary reorders
        // pass no install intent, so stale list membership cannot cancel a deletion.
        const explicitUrls = new Set((options.explicitInstallUrls || []).map(normalizeAddonUrl))
        const explicitAddons = timestampedOrder.filter(addon => explicitUrls.has(normalizeAddonUrl(addon.transportUrl)))
        const deletionState = restoreAddonDeletions(account.deletedAddons, account.restoredAddons, explicitAddons)
        let finalOrder: AddonDescriptor[] = filterResurrected(timestampedOrder, [], deletionState.deletedAddons)
        if (options.explicitInstallUrls !== undefined) {
            // Explicit collection replacement (clone/clear-all): the caller
            // deliberately replaces the account collection, so live rows it
            // drops are tombstoned exactly as before.
            const keptUrls = new Set(finalOrder.map(addon => normalizeAddonUrl(addon.transportUrl)))
            const removedUrls = account.addons
                .filter(addon => !keptUrls.has(normalizeAddonUrl(addon.transportUrl)))
                .map(addon => addon.transportUrl)
            deletionState.deletedAddons = addTombstones(deletionState.deletedAddons, removedUrls, Date.now(), deletionState.restoredAddons)
            queueAddonActionDeletes(accountId, addonDeleteAcks(deletionState.deletedAddons, removedUrls), captureSyncOwnership())
        } else {
            // Ordinary reorder: the caller's list is a snapshot taken before
            // the mutex. Reconcile against the live account so an addon added
            // concurrently is never silently dropped (and pushed upstream as
            // a shrink), and a snapshot row removed concurrently is not
            // resurrected.
            // Occurrence-aware (multiset) reconciliation: bucket the live
            // rows into FIFO queues per normalized URL. Each snapshotted
            // occurrence consumes the next live row of its URL, so duplicate
            // rows are neither collapsed nor lost, a concurrently removed
            // occurrence is skipped cleanly, and every unconsumed live row
            // (a concurrently added URL, or an extra occurrence of a
            // snapshotted URL) survives appended in live order.
            const liveQueues = new Map<string, AddonDescriptor[]>()
            for (const addon of account.addons) {
                const key = normalizeAddonUrl(addon.transportUrl)
                const queue = liveQueues.get(key)
                if (queue) queue.push(addon)
                else liveQueues.set(key, [addon])
            }
            const consumedLive = new Set<AddonDescriptor>()
            const mentioned: AddonDescriptor[] = []
            for (const addon of finalOrder) {
                const key = normalizeAddonUrl(addon.transportUrl)
                const queue = liveQueues.get(key)
                const liveRow = queue && queue.length > 0 ? queue.shift() : undefined
                if (liveRow) {
                    consumedLive.add(liveRow)
                    mentioned.push(addon)
                } else if (!key) {
                    mentioned.push(addon)
                }
                // Otherwise the row was removed concurrently: skip it rather
                // than resurrecting it from the stale snapshot.
            }
            const preserved = account.addons.filter(addon =>
                !consumedLive.has(addon) && !tombstoneActive(deletionState.deletedAddons, addon.transportUrl))
            finalOrder = [...mentioned, ...preserved]
        }
        let updatedAccount: Account = { ...account, addons: finalOrder, ...deletionState, lastSync: new Date() }
        updatedAccount = updateActiveProfile(updatedAccount, finalOrder)
        const accounts = store.getState().accounts.map((acc) => (acc.id === accountId ? updatedAccount : acc))
        store.setState({ accounts })
        persistAccounts(accounts)

        // A collection import is a plain user push of its rows (rule 1); the tombstones
        // above already guard the removals it replaced.
        backgroundSync(accountId, updatedAccount, finalOrder, { allowCollectionShrink: true }, 'reorder')
    } catch (error) {
        const message = error instanceof Error ? error.message : 'Failed to reorder addons'
        store.setState({ error: message })
        throw error
    } finally {
        releaseMutex()
        clearAccountLoading(accountId)
    }
}

export async function bulkDeleteAddons(accountId: string, keptAddons: AddonDescriptor[], removedUrls: string[]) {
    const store = await getStore()
    store.setState({ error: null })
    setAccountLoading(accountId)
    const releaseMutex = await acquireSyncMutex(accountId)
    try {
        const account = getAccountById(store.getState().accounts, accountId)
        if (!account) throw new Error('Account not found')

        // (tombstone/ack/failover derivations below are computed from the final
        // live collection, after occurrence reconciliation)
        // Reconcile against the live account: kept rows removed concurrently
        // are not resurrected, and rows the caller never mentioned (neither
        // kept nor removed) survive at the end carrying their current account
        // row data instead of being silently dropped by the kept-snapshot
        // wholesale replace. Occurrence-aware (multiset) reconciliation:
        // bucket the live rows into FIFO queues per normalized URL. Each kept
        // occurrence consumes the next live row of its URL, then each removed
        // occurrence consumes and drops the next live row of its URL. Every
        // unconsumed live row survives, including the survivor when only 1
        // of 2 duplicate rows was deleted.
        const liveQueues = new Map<string, AddonDescriptor[]>()
        for (const addon of account.addons) {
            const key = normalizeAddonUrl(addon.transportUrl)
            const queue = liveQueues.get(key)
            if (queue) queue.push(addon)
            else liveQueues.set(key, [addon])
        }
        const consumedLive = new Set<AddonDescriptor>()
        const consumeNextLive = (key: string): boolean => {
            const queue = liveQueues.get(key)
            const liveRow = queue && queue.length > 0 ? queue.shift() : undefined
            if (!liveRow) return false
            consumedLive.add(liveRow)
            return true
        }
        const liveKept: AddonDescriptor[] = []
        for (const addon of keptAddons) {
            const key = normalizeAddonUrl(addon.transportUrl)
            if (consumeNextLive(key) || !key) liveKept.push(addon)
            // Otherwise the kept row was removed concurrently: do not
            // resurrect it from the stale snapshot.
        }
        for (const url of removedUrls) {
            consumeNextLive(normalizeAddonUrl(url))
        }
        const preserved = account.addons.filter(addon => !consumedLive.has(addon))
        const timestamped = [...liveKept, ...preserved].map(addon => ({ ...addon, metadata: { ...addon.metadata, lastUpdated: Date.now() } }))
        // URL-wide destructive actions (tombstones, delete acks, failover
        // cleanup) may only fire for URLs with no occurrence left in the
        // final live collection. Deleting 1 of 2 duplicate-URL rows leaves
        // a survivor: emitting a URL-wide tombstone would resurrect-fight
        // that survivor on sync and strip its failover rules locally.
        const finalLiveKeys = new Set(timestamped.map(addon => normalizeAddonUrl(addon.transportUrl)))
        const destructiveUrls: string[] = []
        const destructiveSeen = new Set<string>()
        for (const url of removedUrls) {
            const key = normalizeAddonUrl(url)
            if (!key || finalLiveKeys.has(key) || destructiveSeen.has(key)) continue
            destructiveSeen.add(key)
            destructiveUrls.push(url)
        }
        let updatedAccount: Account = { ...account, addons: timestamped, deletedAddons: addTombstones(account.deletedAddons, destructiveUrls, Date.now(), account.restoredAddons), lastSync: new Date() }
        updatedAccount = updateActiveProfile(updatedAccount, timestamped)
        const accounts = store.getState().accounts.map((acc) => (acc.id === accountId ? updatedAccount : acc))
        store.setState({ accounts })
        persistAccounts(accounts)
        queueAddonActionDeletes(accountId, addonDeleteAcks(updatedAccount.deletedAddons, destructiveUrls), captureSyncOwnership())

        try {
            const { useFailoverStore } = await import('@/store/failoverStore')
            for (const url of destructiveUrls) {
                await useFailoverStore.getState().removeUrlFromRules(accountId, url)
            }
        } catch (e) {
            if (import.meta.env.DEV) console.warn('[BulkDelete] Failover chain cleanup failed:', e)
        }

        backgroundSync(accountId, updatedAccount, timestamped, { allowCollectionShrink: true }, 'bulk-delete')
    } catch (error) {
        const message = error instanceof Error ? error.message : 'Failed to delete addons'
        store.setState({ error: message })
        throw error
    } finally {
        releaseMutex()
        clearAccountLoading(accountId)
    }
}

export async function toggleAddonProtection(accountId: string, transportUrl: string, isProtected: boolean, targetIndex?: number) {
    const store = await getStore()
    const releaseMutex = await acquireSyncMutex(accountId)
    const account = getAccountById(store.getState().accounts, accountId)
    if (!account) { releaseMutex(); return }
    const prevAccounts = store.getState().accounts
    try {
        const resolvedIndex = resolveAddonTargetIndex(account.addons, transportUrl, targetIndex)
        if (resolvedIndex !== null && resolvedIndex < 0) return
        const updatedAddons = account.addons.map((addon, index) =>
            (resolvedIndex !== null ? index === resolvedIndex : normalizeAddonUrl(addon.transportUrl) === normalizeAddonUrl(transportUrl))
                ? { ...addon, flags: { ...addon.flags, protected: isProtected } }
                : addon
        )
        const updatedAccount = updateActiveProfile({ ...account, addons: updatedAddons }, updatedAddons)
        const accounts = store.getState().accounts.map((acc) =>
            acc.id === accountId ? updatedAccount : acc
        )
        store.setState({ accounts })
        persistAccounts(accounts)
        backgroundSync(accountId, updatedAccount, updatedAddons, { beforeEdit: account })
    } catch (e) {
        store.setState({ accounts: prevAccounts })
        persistAccounts(prevAccounts)
        throw e
    } finally {
        releaseMutex()
    }
}

export async function toggleAddonEnabled(accountId: string, transportUrl: string, isEnabled: boolean, silent = false, targetIndex?: number, isAutopilot = false) {
    const store = await getStore()
    const releaseMutex = await acquireSyncMutex(accountId)
    try {
        const account = getAccountById(store.getState().accounts, accountId)
        if (!account) return
        const resolvedIndex = resolveAddonTargetIndex(account.addons, transportUrl, targetIndex)
        if (resolvedIndex !== null && resolvedIndex < 0) return
        const updatedAddons = account.addons.map((addon, index) =>
            (resolvedIndex !== null ? index === resolvedIndex : normalizeAddonUrl(addon.transportUrl) === normalizeAddonUrl(transportUrl))
                ? {
                    ...addon,
                    flags: { ...addon.flags, enabled: isEnabled },
                    metadata: { ...addon.metadata, lastUpdated: Date.now() }
                }
                : addon
        )

        const updatedAccount = updateActiveProfile({ ...account, addons: updatedAddons }, updatedAddons)
        store.setState(state => ({
            accounts: state.accounts.map(acc => acc.id === accountId ? updatedAccount : acc)
        }))
        persistAccounts(store.getState().accounts)

        if (!silent) {
            backgroundSync(accountId, updatedAccount, updatedAddons)
        }

        if (!isAutopilot) {
            autopilotManager.handleManualToggle(accountId, transportUrl)
        }
    } finally {
        releaseMutex()
    }
}

export async function bulkToggleAddonEnabled(accountId: string, addonUrls: string[], isEnabled: boolean) {
    const store = await getStore()
    const releaseMutex = await acquireSyncMutex(accountId)
    try {
        const account = getAccountById(store.getState().accounts, accountId)
        if (!account) return
        const targetUrls = new Set(addonUrls.map(u => normalizeAddonUrl(u)))

        const updatedAddons = account.addons.map((addon) =>
            targetUrls.has(normalizeAddonUrl(addon.transportUrl))
                ? {
                    ...addon,
                    flags: { ...addon.flags, enabled: isEnabled },
                    metadata: { ...addon.metadata, lastUpdated: Date.now() }
                }
                : addon
        )

        const updatedAccount = updateActiveProfile({ ...account, addons: updatedAddons }, updatedAddons)
        const accounts = store.getState().accounts.map((acc) =>
            acc.id === accountId ? updatedAccount : acc
        )
        store.setState({ accounts })
        persistAccounts(accounts)

        backgroundSync(accountId, updatedAccount, updatedAddons, { allowCollectionShrink: !isEnabled }, 'toggle-bulk')

        addonUrls.forEach(url => {
            autopilotManager.handleManualToggle(accountId, url)
        })
    } finally {
        releaseMutex()
    }
}

export async function reinstallAddon(accountId: string, transportUrl: string) {
    const opGeneration = accountStateGeneration()
    const store = await getStore()
    store.setState({ error: null })
    setAccountLoading(accountId)

    const timeoutId = setTimeout(() => {
        if (store.getState().loadingAccounts.has(accountId)) {
            clearAccountLoading(accountId)
            store.setState({ error: 'Addon reinstall timed out. It may still complete in the background.' })
        }
    }, 30000)

    const releaseMutex = await acquireSyncMutex(accountId)
    let mutexReleased = false
    const releaseMutexOnce = () => {
        if (mutexReleased) return
        mutexReleased = true
        releaseMutex()
    }
    try {
        const account = getAccountById(store.getState().accounts, accountId)
        if (!account) throw new Error('Account not found')

        const { reinstallAddon: apiReinstallAddon } = await import('@/api/addons')
        // Only Stremio needs a decrypted auth key: native accounts (Nuvio, etc.)
        // reinstall through their platform driver in backgroundSync below.
        const authKey = await resolveReinstallAuthKey(
            getStremioAuthKey(account),
            key => getCachedAuthKey(key, getEncryptionKey()),
        )

        const { updatedAddon } = await apiReinstallAddon(authKey, transportUrl, accountId)

        const updatedAddons = account.addons.map((addon) => {
            if (normalizeAddonUrl(addon.transportUrl) === normalizeAddonUrl(transportUrl)) {
                return {
                    ...addon,
                    catalogOverrides: undefined,
                    manifest: getEffectiveManifest({
                        ...addon,
                        catalogOverrides: undefined,
                        manifest: updatedAddon?.manifest || addon.manifest
                    }),
                    metadata: { ...addon.metadata, lastUpdated: Date.now() }
                }
            }
            return addon
        })

        let updatedAccount: Account = { ...account, addons: updatedAddons, lastSync: new Date() }
        updatedAccount = updateActiveProfile(updatedAccount, updatedAddons)
        const accounts = store.getState().accounts.map((acc) =>
            acc.id === accountId ? updatedAccount : acc
        )
        store.setState({ accounts })
        persistAccounts(accounts)

        // Never toast success while the canonical Stremio push is still rejected:
        // an unrecovered primary auth failure surfaces as this operation's error.
        // The mutex is released first so a slow upstream push cannot block other
        // account operations; this call still awaits its outcome before returning.
        releaseMutexOnce()
        const pushed = await backgroundSync(accountId, updatedAccount, updatedAddons, undefined, 'reinstall', { deferPrimaryAuthError: true })
        if (pushed.primaryAuthFailure) {
            throw new Error('Session expired. Re-authenticate this Stremio connection, then reinstall the addon again.')
        }

        const { useAddonStore } = await import('@/store/addonStore')
        await useAddonStore.getState().syncAccountState(accountId, updatedAddons, undefined, opGeneration).catch(e => { if (import.meta.env.DEV) console.error(e) })

        if (updatedAddon?.manifest?.id && updatedAddon?.manifest?.version) {
            const { useAddonStore: addonStoreForVersions } = await import('@/store/addonStore')
            addonStoreForVersions.getState().updateLatestVersions({
                [updatedAddon.manifest.id]: updatedAddon.manifest.version,
                [getAddonVersionKey({
                    transportUrl,
                    manifest: updatedAddon.manifest,
                })]: updatedAddon.manifest.version,
            }, () => opGeneration === accountStateGeneration())
        }

        if (updatedAddon) {
            const addonStore = useAddonStore.getState()
            const normUrl = normalizeAddonUrl(transportUrl)

            const savedAddonId = Object.keys(addonStore.library).find(
                id => normalizeAddonUrl(addonStore.library[id].installUrl) === normUrl
            )

            if (savedAddonId) {
                const savedAddon = addonStore.library[savedAddonId]
                const freshManifest = updatedAddon.manifest
                await addonStore.updateSavedAddon(savedAddonId, {
                    manifest: getEffectiveManifest({ ...savedAddon, manifest: freshManifest }),
                })
            }
        }

        if (updatedAddon) await logAddonChangelog(store, accountId, updatedAddon, 'updated')
    } catch (error) {
        const message = error instanceof Error ? error.message : 'Failed to reinstall addon'
        store.setState({ error: message })
        throw error
    } finally {
        releaseMutexOnce()
        clearTimeout(timeoutId)
        clearAccountLoading(accountId)
    }
}

export async function reinstallAddons(accountId: string, transportUrls: string[], concurrency = 4, onProgress?: (current: number, total: number) => void) {
    const opGeneration = accountStateGeneration()
    const store = await getStore()
    if (transportUrls.length === 0) return { successCount: 0, failCount: 0 }
    store.setState({ error: null })
    setAccountLoading(accountId)
    const releaseMutex = await acquireSyncMutex(accountId)
    try {
        const account = getAccountById(store.getState().accounts, accountId)
        if (!account) throw new Error('Account not found')

        let completedCount = 0
        const manifestResults = await mapConcurrent(transportUrls, concurrency, async (transportUrl) => {
            try {
                return { transportUrl, addon: await apiFetchAddonManifest(transportUrl, accountId, true) }
            } catch (error) {
                if (import.meta.env.DEV) console.warn(`Failed to reinstall addon ${transportUrl}:`, error)
                return { transportUrl, addon: null }
            } finally {
                completedCount++
                if (onProgress) onProgress(completedCount, transportUrls.length)
            }
        })

        const freshByUrl = new Map<string, AddonDescriptor>()
        manifestResults.forEach(result => {
            if (result.addon) {
                freshByUrl.set(normalizeAddonUrl(result.transportUrl), result.addon)
            }
        })

        if (freshByUrl.size === 0) {
            return { successCount: 0, failCount: transportUrls.length }
        }

        const now = Date.now()
        const latestVersions: Record<string, string> = {}
        const updatedAddons = account.addons.map((addon) => {
            const updatedAddon = freshByUrl.get(normalizeAddonUrl(addon.transportUrl))
            if (!updatedAddon) return addon

            if (updatedAddon.manifest?.id && updatedAddon.manifest?.version) {
                latestVersions[updatedAddon.manifest.id] = updatedAddon.manifest.version
                latestVersions[getAddonVersionKey({
                    transportUrl: addon.transportUrl,
                    manifest: updatedAddon.manifest,
                })] = updatedAddon.manifest.version
            }

            return {
                ...addon,
                manifest: getEffectiveManifest({
                    ...addon,
                    manifest: updatedAddon.manifest || addon.manifest
                }),
                metadata: { ...addon.metadata, lastUpdated: now }
            }
        })

        let updatedAccount: Account = { ...account, addons: updatedAddons, lastSync: new Date() }
        updatedAccount = updateActiveProfile(updatedAccount, updatedAddons)
        const accounts = store.getState().accounts.map((acc) =>
            acc.id === accountId ? updatedAccount : acc
        )
        store.setState({ accounts })
        persistAccounts(accounts)

        backgroundSync(accountId, account, updatedAddons)

        const { useAddonStore } = await import('@/store/addonStore')
        const addonStore = useAddonStore.getState()
        await addonStore.syncAccountState(accountId, updatedAddons, undefined, opGeneration).catch(e => { if (import.meta.env.DEV) console.error(e) })

        if (Object.keys(latestVersions).length > 0) {
            addonStore.updateLatestVersions(latestVersions, () => opGeneration === accountStateGeneration())
        }

        for (const [normUrl, updatedAddon] of freshByUrl) {
            const latestAddonStore = useAddonStore.getState()
            const savedAddonId = Object.keys(latestAddonStore.library).find(
                id => normalizeAddonUrl(latestAddonStore.library[id].installUrl) === normUrl
            )

            if (savedAddonId) {
                const savedAddon = latestAddonStore.library[savedAddonId]
                await latestAddonStore.updateSavedAddon(savedAddonId, {
                    manifest: getEffectiveManifest({ ...savedAddon, manifest: updatedAddon.manifest }),
                })
            }

            await logAddonChangelog(store, accountId, updatedAddon, 'updated')
        }

        return { successCount: freshByUrl.size, failCount: transportUrls.length - freshByUrl.size }
    } catch (error) {
        const message = error instanceof Error ? error.message : 'Failed to reinstall addons'
        store.setState({ error: message })
        throw error
    } finally {
        releaseMutex()
        clearAccountLoading(accountId)
    }
}

export async function updateAddonSettings(
    accountId: string,
    transportUrl: string,
    settings: {
        metadata?: { customName?: string; customLogo?: string; customDescription?: string; syncToLibrary?: boolean; hideConfigure?: boolean },
        catalogOverrides?: AddonDescriptor['catalogOverrides'],
        manifest?: AddonDescriptor['manifest'],
        note?: string,
        destinations?: AddonDescriptor['destinations'] | null,
    },
    targetIndex?: number
) {
    const ownerIsCurrent = captureAddonOwner()
    const store = await getStore()
    // Read AFTER the mutex: a sync that publishes while this op waits on the
    // lock must not be clobbered by a pre-await snapshot of account.addons.
    const releaseMutex = await acquireSyncMutex(accountId)
    try {
        if (!ownerIsCurrent()) return
        const account = getAccountById(store.getState().accounts, accountId)
        if (!account) return
        const resolvedIndex = resolveAddonTargetIndex(account.addons, transportUrl, targetIndex)
        if (resolvedIndex !== null && resolvedIndex < 0) return
        const updatedAddons = await Promise.all(account.addons.map(async (addon, index) => {
            if (resolvedIndex !== null ? index === resolvedIndex : normalizeAddonUrl(addon.transportUrl) === normalizeAddonUrl(transportUrl)) {
                const newAddon = { ...addon }

                if ('note' in settings) {
                    newAddon.note = settings.note || undefined
                }

                if ('destinations' in settings) {
                    // Absent/empty/cleared policy collapses to "sync everywhere" -
                    // the field disappears rather than lingering as an empty object.
                    const normalized = normalizeDestinations(settings.destinations)
                    if (normalized) newAddon.destinations = normalized
                    else delete newAddon.destinations
                }

                const clearedFields: string[] = []
                if (settings.metadata) {
                    const cleanMetadata = { ...(addon.metadata || {}) } as Record<string, unknown>
                    const settingsMetadata = settings.metadata as Record<string, unknown>
                    Object.keys(settingsMetadata).forEach((k) => {
                        if (settingsMetadata[k] === undefined) {
                            delete cleanMetadata[k]
                            clearedFields.push(k)
                        }
                        else cleanMetadata[k] = settingsMetadata[k]
                    })
                    newAddon.metadata = cleanMetadata

                    const customFields = addon.metadata as Partial<Record<'customName' | 'customLogo' | 'customDescription', string>> | undefined
                    let storedOriginal = addon.metadata?.originalManifest
                    if (!isPlaceholderManifest(addon.manifest)) {
                        storedOriginal = captureOriginalDetails(addon.manifest, customFields, storedOriginal, settingsMetadata)
                    }

                    const plan = planDetailReset(clearedFields, customFields, storedOriginal)
                    if (plan.resetFields.length > 0) {
                        let remoteOriginal: AddonDescriptor['manifest'] | null = null
                        if (plan.needsRemote) {
                            remoteOriginal = getCachedManifest(addon.transportUrl)
                            if (!remoteOriginal) {
                                try {
                                    const fetched = await apiFetchAddonManifest(addon.transportUrl, accountId, true)
                                    remoteOriginal = fetched.manifest
                                    setCachedManifest(addon.transportUrl, remoteOriginal)
                                } catch (e) {
                                    if (import.meta.env.DEV) console.warn('[Reset] Could not fetch original manifest:', e)
                                }
                            }
                            if (!remoteOriginal) {
                                throw new Error('Could not restore the original details because the addon host is unreachable. Nothing was changed; try again when it is online.')
                            }
                        }
                        const reset = applyDetailReset(newAddon.manifest, plan.resetFields, storedOriginal, remoteOriginal)
                        newAddon.manifest = reset.manifest
                        storedOriginal = reset.stored
                    }
                    const nextMetadata = { ...cleanMetadata } as NonNullable<AddonDescriptor['metadata']>
                    if (storedOriginal && Object.keys(storedOriginal).length > 0) nextMetadata.originalManifest = storedOriginal
                    else delete nextMetadata.originalManifest
                    newAddon.metadata = nextMetadata

                    newAddon.manifest = getEffectiveManifest(newAddon)
                }

                if (settings.catalogOverrides) {
                    newAddon.catalogOverrides = settings.catalogOverrides
                    newAddon.manifest = getEffectiveManifest(newAddon)
                }

                if (settings.manifest) {
                    newAddon.manifest = settings.manifest
                    newAddon.catalogOverrides = undefined
                    if (newAddon.metadata) {
                        const { customName: _cn, customLogo: _cl, customDescription: _cd, ...restMeta } = newAddon.metadata
                        newAddon.metadata = restMeta as typeof newAddon.metadata
                    }
                    if (newAddon.metadata?.cinemetaConfig) {
                        newAddon.manifest = getEffectiveManifest(newAddon)
                    }
                }

                return newAddon
            }
            return addon
        }))
        if (!ownerIsCurrent()) return
        const accounts = store.getState().accounts.map((acc) =>
            acc.id === accountId ? updateActiveProfile({ ...acc, addons: updatedAddons }, updatedAddons) : acc
        )
        store.setState({ accounts })
        persistAccounts(accounts)
        backgroundSync(accountId, account, updatedAddons, { beforeEdit: account })
    } finally {
        releaseMutex()
    }
}

export async function bulkProtectAddons(accountId: string, isProtected: boolean) {
    return withBulkAddonEdit(accountId, async (store, account) => {
        const changedCount = account.addons.filter((addon) => Boolean(addon.flags?.protected) !== isProtected).length
        if (changedCount === 0) return 0
        const updatedAddons = account.addons.map((a) => ({
            ...a,
            flags: { ...a.flags, protected: isProtected },
        }))
        return commitAddonEdit(store, accountId, account, updatedAddons, changedCount)
    })
}

export async function bulkProtectSelectedAddons(accountId: string, transportUrls: string[], isProtected: boolean) {
    return withBulkAddonEdit(accountId, async (store, account) => {
        const normalizedTargets = new Set(transportUrls.map((u) => normalizeAddonUrl(u)))
        const changedCount = account.addons.filter((a) =>
            normalizedTargets.has(normalizeAddonUrl(a.transportUrl)) &&
            Boolean(a.flags?.protected) !== isProtected
        ).length
        if (changedCount === 0) return 0
        const updatedAddons = account.addons.map((a) =>
            normalizedTargets.has(normalizeAddonUrl(a.transportUrl))
                ? { ...a, flags: { ...a.flags, protected: isProtected } }
                : a
        )
        return commitAddonEdit(store, accountId, account, updatedAddons, changedCount)
    })
}

export async function removeLocalAddons(accountId: string, idsOrUrls: string[]) {
    const store = await getStore()
    const releaseMutex = await acquireSyncMutex(accountId)
    try {
        const account = getAccountById(store.getState().accounts, accountId)
        if (!account) return

        const removedUrls: string[] = []
        const updatedAddons = account.addons.filter((addon) => {
            const normA = normalizeAddonUrl(addon.transportUrl)
            const shouldRemove = idsOrUrls.some((target) => {
                const normTarget = normalizeAddonUrl(target)
                return addon.manifest.id === target || normA === normTarget
            })
            if (shouldRemove) {
                removedUrls.push(addon.transportUrl)
            }
            return !shouldRemove
        })

        const updatedAccount = updateActiveProfile({ ...account, addons: updatedAddons, deletedAddons: addTombstones(account.deletedAddons, [...removedUrls], Date.now(), account.restoredAddons) }, updatedAddons)
        const accounts = store.getState().accounts.map((acc) =>
            acc.id === accountId ? updatedAccount : acc
        )
        store.setState({ accounts })
        persistAccounts(accounts)
        queueAddonActionDeletes(accountId, addonDeleteAcks(updatedAccount.deletedAddons, removedUrls), captureSyncOwnership())

        try {
            const { useFailoverStore } = await import('@/store/failoverStore')
            for (const url of removedUrls) {
                await useFailoverStore.getState().removeUrlFromRules(accountId, url)
            }
        } catch (e) {
            if (import.meta.env.DEV) console.warn('[LocalRemove] Failover chain cleanup failed:', e)
        }

        backgroundSync(accountId, account, updatedAddons, { allowCollectionShrink: true }, 'local-remove')
    } finally {
        releaseMutex()
    }
}

// A function merges into the copy's metadata as read under the account mutex.
export type ReplaceMetadata = AddonDescriptor['metadata'] | ((current: AddonDescriptor['metadata']) => AddonDescriptor['metadata'])

export async function replaceTransportUrl(oldUrl: string, newUrl: string, accountId?: string, freshManifest?: AddonDescriptor['manifest'], metadata?: ReplaceMetadata) {
    const ownerIsCurrent = captureAddonOwner()
    const store = await getStore()
    const normOld = normalizeAddonUrl(oldUrl)
    const normNew = normalizeAddonUrl(newUrl)

    // Candidate ids from the CURRENT state are advisory only: the authoritative
    // read happens under each account's mutex below, so a replacement that
    // waited behind a long in-flight sync rebases onto that sync's result
    // instead of clobbering it with a pre-await snapshot (and vice versa).
    const candidateIds = store.getState().accounts
        .filter(account => (!accountId || account.id === accountId)
            && account.addons.some(a => normalizeAddonUrl(a.transportUrl) === normOld))
        .map(account => account.id)

    // Each account is replaced under its own mutex and ONLY that mutex: no task
    // ever holds one account's lock while awaiting another's, so a global
    // replacement cannot deadlock against syncs or other multi-account ops, and
    // an unlocked account is replaced immediately even while another account's
    // sync is still mid-network. backgroundSync, persistAccounts and
    // addChangelogEntry never take the mutex, so nothing called under the lock
    // re-enters it.
    const outcomes = await Promise.all(candidateIds.map(async (candidateId): Promise<string | null> => {
        const releaseMutex = await acquireSyncMutex(candidateId)
        try {
            if (!ownerIsCurrent()) return null
            const account = getAccountById(store.getState().accounts, candidateId)
            // The account may have been removed (or its whole store swapped for a
            // workspace/vault flip) while this replacement waited on the mutex:
            // re-check against fresh state, never resurrect the stale snapshot.
            if (!account) return null
            // A serialized predecessor (sync, removal, another replacement) may
            // already have removed or replaced the old URL - follow existing
            // semantics and skip rather than force anything.
            if (!account.addons.some(a => normalizeAddonUrl(a.transportUrl) === normOld)) return null

            const previousAddons = account.addons
            const updatedAddons = account.addons.map(addon => {
                if (normalizeAddonUrl(addon.transportUrl) === normOld) {
                    return {
                        ...addon,
                        transportUrl: newUrl,
                        manifest: freshManifest || addon.manifest,
                        metadata: { ...(typeof metadata === 'function' ? metadata(addon.metadata) : (metadata || addon.metadata)), lastUpdated: Date.now() }
                    }
                }
                return addon
            })

            const deletionState = normOld !== normNew
                ? restoreAddonDeletions(account.deletedAddons, account.restoredAddons, [{ transportUrl: newUrl }])
                : {}
            const updatedAccount = updateActiveProfile({ ...account, addons: updatedAddons, ...deletionState, lastSync: new Date() }, updatedAddons)
            const accounts = store.getState().accounts.map((acc) =>
                acc.id === candidateId ? updatedAccount : acc
            )
            store.setState({ accounts })
            persistAccounts(accounts)

            backgroundSync(candidateId, updatedAccount, updatedAccount.addons)

            if (normOld !== normNew) {
                const previousAddon = previousAddons.find(
                    (addon) => normalizeAddonUrl(addon.transportUrl) === normOld
                )
                const replacementAddon = updatedAddons.find(
                    (addon) => normalizeAddonUrl(addon.transportUrl) === normNew
                )
                await store.getState().addChangelogEntry({
                    accountId: candidateId,
                    addonId: replacementAddon?.manifest.id || previousAddon?.manifest.id || newUrl,
                    addonUrl: newUrl,
                    oldAddonUrl: previousAddon?.transportUrl || oldUrl,
                    newAddonUrl: newUrl,
                    addonName: replacementAddon?.metadata?.customName || replacementAddon?.manifest.name || previousAddon?.metadata?.customName || previousAddon?.manifest.name || 'Unknown Addon',
                    addonLogo: replacementAddon?.metadata?.customLogo || replacementAddon?.manifest.logo || previousAddon?.metadata?.customLogo || previousAddon?.manifest.logo,
                    action: 'replaced'
                })
            }
            return candidateId
        } finally {
            releaseMutex()
        }
    }))

    return { updatedAccountIds: outcomes.filter((id): id is string => id !== null), failedAccounts: [] } as ReplaceTransportUrlResult
}

export async function bulkSetHideConfigure(accountId: string, hideConfigure: boolean) {
    return withBulkAddonEdit(accountId, async (store, account) => {
        const changedCount = account.addons.filter((a) => Boolean(a.metadata?.hideConfigure) !== hideConfigure).length
        if (changedCount === 0) return 0
        const updatedAddons = account.addons.map((a) => applyHideConfigure(a, hideConfigure))
        return commitAddonEdit(store, accountId, account, updatedAddons, changedCount)
    })
}

export async function bulkSetHideConfigureSelected(accountId: string, transportUrls: string[], hideConfigure: boolean) {
    return withBulkAddonEdit(accountId, async (store, account) => {
        const normalizedTargets = new Set(transportUrls.map((u) => normalizeAddonUrl(u)))
        const changedCount = account.addons.filter((a) =>
            normalizedTargets.has(normalizeAddonUrl(a.transportUrl)) &&
            Boolean(a.metadata?.hideConfigure) !== hideConfigure
        ).length
        if (changedCount === 0) return 0
        const updatedAddons = account.addons.map((a) =>
            normalizedTargets.has(normalizeAddonUrl(a.transportUrl)) ? applyHideConfigure(a, hideConfigure) : a
        )
        return commitAddonEdit(store, accountId, account, updatedAddons, changedCount)
    })
}
