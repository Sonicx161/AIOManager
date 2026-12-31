import { create } from 'zustand'
import { persist } from 'zustand/middleware'

import { applyVerifiedCloudAccountNote, useAccountStore, getStremioAuthKey, getStremioConnections } from './accountStore'
import type { AddonDescriptor } from '@/types/addon'
import { useAddonStore } from './addonStore'
import { useProfileStore } from './profileStore'
import { useFailoverStore } from './failoverStore'
import { useAuthStore } from './authStore'
import { useVaultStore } from './vaultStore'
import { toast } from '@/hooks/use-toast'
import { deriveSyncToken } from '@/lib/crypto'
import { CLOUD_DATA_UNREADABLE_MESSAGE, tooManyAttemptsMessage } from '@/lib/login-errors'
import { getSyncPasswordHeader } from '@/lib/sync-auth'
import { resilientFetch, syncUploadTimeoutMs, SYNC_PULL_TIMEOUT_MS } from '@/lib/api-resilience'
import { compressSyncPayload, decompressSyncPayload } from '@/lib/sync-payload-codec'
import { dedupeCanonicalAddons } from '@/lib/canonical-addons-dedup'
import * as capability from '@/lib/canonical-v2-capability'
import { decodeSyncBlob, isValidAvatarPayload, isValidWatchPayload, type SyncBlobKeys } from '@/lib/sync-blob-decode'
import type { WatchDelta, WatchSyncPayload } from '@/lib/watch-sync-delta'
import { applySyncedSettings, markSyncedSettingsPushed, readSyncedSettings, snapshotSyncedSettingsValues } from '@/lib/synced-settings'
import { resolveRestoreSaltPolicy } from '@/lib/salt-policy'
import { canonicalMembershipChanged } from '@/lib/canonical-visibility'
import { clearServerAddonReviews, getServerAddonReview, reviewAccountCurrent, type ReviewSave } from '@/lib/canonical-review'
import { openCanonicalBaseView } from '@/lib/canonical-base'
import { normalizeAddonUrl } from '@/lib/addon-url'
import { needsCredentialHeal, healMissingCredentials, credentialHealSignature } from '@/lib/credential-heal'
import { clientCredentialPlatforms, nativeCredentialUploads } from '@/lib/account-credential-state'
import { mergeDeletedEventMaps, mergeRemoteWatchPull } from '@/lib/event-tombstones'
import { mergeNotesTrash, filterNotesByTrash } from '@/lib/notes-tombstones'
import { shouldSendPullEtag, shouldClearNeedsReauthOnNotModified, readServerSyncTimestamp, shouldMirrorAccountPull } from '@/lib/pull-restore'
import { setActiveWorkspace, getActiveWorkspaceId, getWorkspacePersistence, ANON_WORKSPACE_ID } from '@/lib/workspace-persistence'
import {
    readPendingPushMarker,
    writePendingPushMarker,
    pendingPushDue,
    noteConfirmedPush,
    noteConfirmedPushThrough,
    readLastConfirmedPushAt,
} from '@/lib/pending-push-marker'
import {
    bindRepublishHost,
    learnServerCredentialedAccounts,
    adoptPushResponseCredentials,
    consumeForceFlag,
    resetRepublishAttempts,
    clearRepublishState,
    noteCanonicalRejected,
    nextPushedHash,
    republishExhausted,
} from '@/lib/canonical-republish'

export { learnServerCredentialedAccounts }
import { createSafeStorage } from './safe-storage'
import { useSyncAuth } from './sync-auth-slice'
import { wipeAllData } from '@/lib/storage-reset'
import { resetAllStores } from '@/lib/store-coordinator'
import { trace } from '@/lib/trace'
import { registerNotePublisher } from '@/lib/sync-trigger'
import {
    computeHash,
    serializeStateForPush,
    normalizeStateForSkipHash,
    canReuseWatchDigest,
    acquireSyncLock,
    tryAcquireSyncLock,
    readIdentityProfile,
    writeIdentityProfile,
    getSyncApiPath,
    clearSyncCredentialCaches,
    isDeviceSessionActive,
    getActiveDeviceSyncKey,
    deviceUnlockFromSession,
    resetAccountsHydration,
    isAccountsHydrationComplete,
    subscribeAccountsHydration,
    LEGACY_SYNC_PASSWORD_KEY,
    syncRuntime,
    armSyncPushDebounce,
    flushSyncPushDebounce,
    pushDebounceDelayMs,
    SYNC_DEBOUNCE_BASE_MS,
    SYNC_IDLE_SMALL_BODY_BYTES,
    resolveCloudIdentity,
    scopedPersistedAvatar,
    captureSyncOwnership,
    type SyncOwnership,
} from './sync-store-helpers'
export { markAccountsHydrated, readIdentityProfile, getSyncApiPath } from './sync-store-helpers'
import {
    endSessionAuthKey,
    getSessionGeneration,
    getSessionSyncCredential,
    saveSessionSyncToken,
} from '@/lib/session-sync-token'
import { exportAvatarValue } from '@/lib/avatar-export'
import type { useWatchEventStore } from '@/store/watchEventStore'
import { createSyncChangeListener } from './sync-change-listener'
import { accountNoteProjection, singleAccountNoteChange } from './sync-account-note'
import { parseSectionedEnvelope, decryptSectionedEnvelope, parseSectionDeltaEnvelope, mergeSectionDelta, sectionHashesHeader, buildSectionReuseEnvelope, sealSections, sectionPlaintexts, sectionPlaintextsFromParts, sha256Hex, changedSections, SECTION_NAMES, type SectionName } from '@/lib/sync-sections'
import { directNoteEnabled, isCheckpointRevision, primaryPublishEnabled, PRIMARY_CACHE_LIMIT, publishEditedPrimary, type AccountNoteEdit, type SavedPrimary } from './sync-primary-publish'
import { readCommittedNote, readNoteNotice } from './sync-direct-note'
import { committedNoteAccepted, createSyncLock } from './sync-note-guard'
import { createHydrationRunner } from './hydration-runner'
import { getWatchRevision } from '@/lib/watch-state-revision'

let queuedAutoPush: { accountId: string; workspace: string } | null = null
// Bounded repair for a pull that fails closed because server section rows
// are missing: at most one repair push per minute, scheduled after the
// pull unwinds (the pull holds the syncing flag a push would bounce off).
let sectionMissingRepairInFlight = false
let lastSectionMissingRepairAt = 0

// Each operation that owns isSyncing advances this claim. A stale operation may
// release only the flag it claimed, never a newer session's sync, and still
// clears its own flag when auth or workspace changes out from under it.
let syncFlagSeq = 0
let syncFlagOwner = 0
function claimSyncFlag(): number {
    syncFlagOwner = ++syncFlagSeq
    return syncFlagOwner
}
function releaseSyncFlag(claim: number): boolean {
    if (!claim || syncFlagOwner !== claim) return false
    syncFlagOwner = 0
    return true
}
// Post-pull housekeeping waits for completed hydration (and hydrated accounts
// for server cleanup) instead of the old fixed 1.5-4 s timers, then yields.
const runWhenHydrated = createHydrationRunner({
    isSyncReady: () => useSyncStore.getState().isInitialSyncCompleted,
    isAccountsReady: () => isAccountsHydrationComplete(),
    captureOwnership: () => captureSyncOwnership(),
    sessionId: () => useSyncStore.getState().auth.id,
    subscribeSync: (listener) => useSyncStore.subscribe(listener),
    subscribeAccounts: (listener) => useAccountStore.subscribe(listener),
    subscribeAccountsHydration: (listener) => subscribeAccountsHydration(listener),
    schedule: (fn) => {
        // Yield past the render that hydration just enabled: these are
        // background follow-ups, never something the first screen waits on.
        if (typeof requestIdleCallback === 'function') requestIdleCallback(() => fn(), { timeout: 1000 })
        else setTimeout(fn, 0)
    },
})
type WatchExport = ReturnType<ReturnType<typeof useWatchEventStore.getState>['export']>
type FastRetainedPush = { startedAt: number; originalDeadline: number }
type PullContext = { kind: 'notification' } | { kind: 'recovery'; ownership: SyncOwnership; priorWorkspace: string }
const WATCH_REPLY_MAX_BYTES = 4 * 1024 * 1024
// Delta chain bounds: the client stops appending before the server caps, and a
// rejected/full chain simply falls back to a full watch snapshot.
const WATCH_DELTA_CLIENT_MAX_ENTRIES = 48
const WATCH_DELTA_CLIENT_MAX_BYTES = 128 * 1024
let certifiedWatchReply: { scope: string; salt: string; blob: string; digest: string } | null = null
let watchDeltaChain: { count: number; target: string } | null = null
let savedPrimary: SavedPrimary | null = null
type NoteProjection = NonNullable<Awaited<ReturnType<typeof accountNoteProjection>>>
let certifiedNoteBase: {
    scope: string
    salt: string
    etag: string
    avatar: string | undefined
    hasWatchBlob: boolean
    projection: NoteProjection
    accounts: ReturnType<typeof useAccountStore.getState>['accounts']
    localSlices: readonly unknown[]
} | null = null

let syncWatchStore: typeof useWatchEventStore | undefined

async function loadSyncWatchStore() {
    const { useWatchEventStore } = await import('@/store/watchEventStore')
    if (!syncWatchStore) {
        useWatchEventStore.subscribe((state, previous) => {
            if (!state.initialized && state.events !== previous.events) clearWatchSyncRuntime()
        })
    }
    syncWatchStore = useWatchEventStore
    return useWatchEventStore
}

async function captureNotePullSlices() {
    const [{ useNotesStore }, watchStore] = await Promise.all([
        import('@/store/notesStore'), syncWatchStore ?? loadSyncWatchStore(),
    ])
    const account = useAccountStore.getState()
    const addon = useAddonStore.getState()
    const failover = useFailoverStore.getState()
    const vault = useVaultStore.getState()
    const notes = useNotesStore.getState()
    const watch = watchStore.getState()
    return [
        useAuthStore.getState().encryptionKey,
        account.deletedAccounts, account.restoredAccounts, account.changelog,
        addon.library, addon.accountStates, failover.rules, failover.webhook,
        useProfileStore.getState().profiles, vault.keys, vault.tombstones,
        notes.notes, notes.trash, watch.events, watch.snapshot, watch.snapshotOwners,
        watch.deletedEventKeys, watch.rollups, JSON.stringify(readSyncedSettings()),
        localStorage.getItem('aio-custom-themes'), localStorage.getItem('aio-discover-favorites'),
        localStorage.getItem('aio-discover-prefs'),
    ]
}

function sameNotePullSlices(before: readonly unknown[], after: readonly unknown[]) {
    return before.every((item, index) => Object.is(item, after[index]))
}

async function capturePrimarySlices() {
    const local = await captureNotePullSlices()
    const { auth, lastSeenVersion } = useSyncStore.getState()
    return [
        ...local, auth.name, auth.avatar, auth.password, lastSeenVersion,
        JSON.stringify(readIdentityProfile()),
        syncRuntime.lastPulledCloudAvatar, syncRuntime.lastPulledVaultTombstones,
        syncRuntime.lastPulledDeletedWatchEvents,
    ]
}

/** Account names for hubs the server refused to write; raw hub UUIDs never reach the log. */
function skippedHubMessage(hubIds: string[], accounts: { id: string; name: string }[], reasons?: unknown): string {
    const names = new Map(accounts.map(account => [account.id, account.name]))
    const reasonMap = reasons && typeof reasons === 'object' && !Array.isArray(reasons) ? reasons as Record<string, unknown> : null
    const reasonOf = (id: string) => {
        const value = reasonMap?.[id]
        return typeof value === 'string' && value ? value : 'unknown'
    }
    const describe = (reason: string) => {
        switch (reason) {
            case 'other-workspace': return 'linked to another sync workspace'
            case 'stale-revision': return 'cloud list changed, refresh to sync'
            case 'unreadable': return 'cloud list unreadable, refresh to sync'
            case 'review-hold': return 'waiting on addon review'
            case 'not-applied': return 'refresh to sync'
            default: return 'skipped by the server'
        }
    }
    // Group by the server's own reason: a rejected hub is only "managed elsewhere"
    // when the server explicitly said so, never for a stale or unreadable row.
    const groups = new Map<string, string[]>()
    for (const id of hubIds) {
        const reason = reasonOf(id)
        groups.set(reason, [...(groups.get(reason) || []), id])
    }
    return [...groups.entries()].map(([reason, ids]) => {
        const labels = ids.map(id => names.get(id) || id.slice(0, 8))
        const shown = labels.slice(0, 3).join(', ')
        const rest = labels.length - Math.min(labels.length, 3)
        return `Cloud addon list skipped for ${ids.length} ${ids.length === 1 ? 'account' : 'accounts'} (${describe(reason)}): ${shown}${rest > 0 ? ` + ${rest} more` : ''}.`
    }).join(' ')
}

function notifyBrowserTabs() {
    try {
        const channel = new BroadcastChannel('aio-sync')
        channel.postMessage({ type: 'sync-complete', timestamp: Date.now() })
        channel.close()
    } catch (e) { if (import.meta.env.DEV) console.error(e) }
}

async function applyCommittedNote(value: unknown, signal: AbortSignal): Promise<boolean> {
    const notice = readNoteNotice(value)
    const base = certifiedNoteBase
    const start = Date.now()
    const live = useSyncStore.getState()
    if (!notice || !base || !live.auth.isAuthenticated || live.isSyncing || !live.isInitialSyncCompleted
        || live.pendingConflictAccountId || syncRuntime.syncDebounceTimer !== null || signal.aborted
        || notice.base !== live.lastSyncedCloudEtag || base.etag !== notice.base
        || base.salt !== live.syncSaltB64 || base.accounts !== useAccountStore.getState().accounts
        || !syncRuntime.vaultImportReady || syncRuntime.vaultImportAccount !== live.auth.id
        || syncRuntime.vaultImportWorkspace !== getActiveWorkspaceId()) return false

    const owner = captureSyncOwnership()
    const scope = (state: typeof live) => JSON.stringify([getSyncApiPath(state.serverUrl), state.auth.id, getActiveWorkspaceId()])
    if (base.scope !== scope(live)) return false
    const currentSession = () => owner.current() && scope(useSyncStore.getState()) === base.scope
        && useSyncStore.getState().auth.isAuthenticated
    const ownership = {
        ...owner,
        current: () => currentSession() && !signal.aborted && !useAuthStore.getState().isLocked,
        assert: () => {
            if (!ownership.current()) throw new Error('Note delivery session changed')
        },
    }
    let noteSyncClaim = 0
    const lock = createSyncLock(
        () => useSyncStore.getState().isSyncing,
        value => {
            if (value) {
                noteSyncClaim = claimSyncFlag()
                useSyncStore.setState({ isSyncing: true })
            } else if (releaseSyncFlag(noteSyncClaim)) {
                useSyncStore.setState({ isSyncing: false })
            }
        },
    )
    if (!lock.acquire()) return false
    try {
        const { deriveSyncEncryptionKey, importSyncKey } = await import('@/lib/crypto')
        const savedKey = getSessionSyncCredential(live.auth.id)?.syncKey
        const key = await getActiveDeviceSyncKey() ?? (savedKey
            ? await importSyncKey(Uint8Array.from(atob(savedKey), c => c.charCodeAt(0)))
            : live.auth.password ? await deriveSyncEncryptionKey(live.auth.password, Uint8Array.from(atob(base.salt), c => c.charCodeAt(0))) : null)
        const change = key ? await readCommittedNote(notice.ciphertext, key) : null
        const slicesMatch = !!change && sameNotePullSlices(base.localSlices, await captureNotePullSlices())
        if (!committedNoteAccepted({
            change,
            workspace: live.auth.id,
            noticeBase: notice.base,
            liveEtag: useSyncStore.getState().lastSyncedCloudEtag,
            baseEtag: base.etag,
            baseFingerprint: base.projection.fingerprint,
            baseRows: base.projection.rows,
            slicesMatch,
        })) return false
        if (!change) return false
        ownership.assert()
        if (!await applyVerifiedCloudAccountNote({ accounts: base.accounts, ...change, ownership })) return false
        if (!sameNotePullSlices(base.localSlices, await captureNotePullSlices())) return false
        ownership.assert()
        if (useSyncStore.getState().lastSyncedCloudEtag !== notice.base) return false

        certifiedNoteBase = {
            ...base, etag: notice.revision, accounts: useAccountStore.getState().accounts,
            projection: {
                ...base.projection,
                rows: base.projection.rows.map(row => row.id === change.id ? { ...row, note: change.note } : row),
            },
        }
        useSyncStore.setState({
            lastSyncedCloudEtag: notice.revision,
            lastSyncedAccountIdsEtag: notice.revision,
            lastSyncedAt: notice.syncedAt,
            lastSyncCheckedAt: new Date().toISOString(),
        })
        trace('sync', 'pull.delivered-account-note', { accountId: live.auth.id, timing: Date.now() - start })
        return true
    } catch {
        return false
    } finally {
        // Always clear the flag this call set, even after a mid-apply session switch.
        lock.release()
    }
}
let retainedWatch: {
    scope: string
    salt: string
    revision: string
    digest: string
    credentialProof: string
    watch: WatchExport
    // The exact canonical payload (merged remoteDeleted included) whose hash is
    // `digest`: the only correct base for encoding the next delta. Retaining
    // the raw local export instead would encode against a different base than
    // the digest advertises.
    canonicalWatch: WatchSyncPayload
    remoteDeleted: typeof syncRuntime.lastPulledDeletedWatchEvents
    primaryBytes: number
    watchBytes: number
    // Keep lengths for the size guard and trace without retaining the serialized string.
    watchRevision: number
    watchJsonLength: number
    watchJsonBytes: number
} | null = null

type WatchDeltaEntry = { base: string; target: string; blob: string }
const WATCH_DIGEST = /^[a-f0-9]{64}$/

function readWatchDeltaEntries(raw: unknown): WatchDeltaEntry[] {
    if (!Array.isArray(raw)) return []
    const entries: WatchDeltaEntry[] = []
    for (const value of raw) {
        if (!value || typeof value !== 'object') return []
        const entry = value as Record<string, unknown>
        if (typeof entry.base !== 'string' || !WATCH_DIGEST.test(entry.base)
            || typeof entry.target !== 'string' || !WATCH_DIGEST.test(entry.target)
            || typeof entry.blob !== 'string' || !entry.blob) return []
        entries.push({ base: entry.base, target: entry.target, blob: entry.blob })
    }
    return entries
}

async function readSavedWatchScopeHints(
    workspace: string,
    authId: string,
    isCurrent: () => boolean,
): Promise<string[]> {
    // Saved scope names are hints only from the active authenticated workspace's
    // own persisted watch snapshot. Local events and snapshot values are never
    // consulted, and a workspace switch or lost session supplies none.
    if (!workspace || workspace !== authId || getActiveWorkspaceId() !== workspace || !isCurrent()) return []
    try {
        const { readSavedWatchSnapshotScopeNames } = await import('@/lib/watch-event-storage')
        if (getActiveWorkspaceId() !== workspace || !isCurrent()) return []
        const hints = await readSavedWatchSnapshotScopeNames(getWorkspacePersistence(workspace))
        if (getActiveWorkspaceId() !== workspace || !isCurrent()) return []
        return hints
    } catch {
        return []
    }
}

// Replays the delta chain a newer device appended on top of the base watch blob.
// Returns null on any decode failure or a chain that misses its advertised target.
// A chain written by an older beta client can be recovered only from explicit
// old-format empty-scope evidence, cloud-authoritative scope names, or scope
// names from the active authenticated workspace's saved watch snapshot, and only
// when the recovered canonical payload hashes to the exact advertised target.
// Local events and snapshot values never serve as recovery evidence.
async function applyPulledWatchDeltas(
    baseJson: string,
    entries: WatchDeltaEntry[],
    keys: SyncBlobKeys,
    cloudExport?: unknown,
    savedScopeHints?: () => Promise<readonly string[]>,
): Promise<{ json: string; target: string; recovered: boolean; recoveryMethod?: string; recoveredScopes?: string[] } | null> {
    const { applyWatchDeltaChain, canonicalWatchJson, parseWatchPayload } = await import('@/lib/watch-sync-delta')
    const base = parseWatchPayload(baseJson)
    if (!base) return null
    const canonicalBase = canonicalWatchJson(base)
    let head = await computeHash(canonicalBase)
    const deltas: WatchDelta[] = []
    for (const entry of entries) {
        if (entry.base !== head) return null
        const decoded = await decodeSyncBlob(entry.blob, keys)
        if (!decoded) return null
        let delta: WatchDelta
        try { delta = JSON.parse(decoded) as WatchDelta } catch { return null }
        if (!delta || delta.v !== 1 || delta.base !== entry.base || delta.target !== entry.target) return null
        deltas.push(delta)
        head = entry.target
    }
    const json = applyWatchDeltaChain(canonicalBase, deltas)
    if (json && await computeHash(json) === head) return { json, target: head, recovered: false }
    const { collectCloudWatchScopes, recoverWatchDeltaTarget } = await import('@/lib/watch-sync-recovery')
    const recovered = await recoverWatchDeltaTarget({
        baseJson: canonicalBase,
        deltas,
        expectedTarget: head,
        cloudScopes: collectCloudWatchScopes(cloudExport),
        savedScopeHints: savedScopeHints ? await savedScopeHints() : undefined,
    })
    if (!recovered || await computeHash(recovered.json) !== head) return null
    return {
        json: recovered.json,
        target: head,
        recovered: true,
        recoveryMethod: recovered.method,
        recoveredScopes: recovered.addedScopes,
    }
}

// Random per-session identity for retained-watch reuse. It is never derived
// from the password, so no password verifier is held in memory.
let credentialProofNonce: string | null = null
function currentCredentialProof(): string {
    if (!credentialProofNonce) credentialProofNonce = crypto.randomUUID()
    return credentialProofNonce
}

function sameWatchInputs(left: WatchExport, right: WatchExport): boolean {
    return left.events === right.events && left.snapshot === right.snapshot
        && left.deletedEvents === right.deletedEvents && left.rollups === right.rollups
}

let watchResetGeneration = 0

function clearWatchSyncRuntime() {
    watchResetGeneration++
    retainedWatch = null
    watchDeltaChain = null
    savedPrimary = null
    certifiedWatchReply = null
    certifiedNoteBase = null
}

// Fingerprint of the key source plus salt that sealed the cached sections.
// Sync keys are non-extractable, so device keys fingerprint by object identity.
const sectionKeyObjectIds = new WeakMap<object, string>()
let sectionKeyObjectSeq = 0
async function sectionKeyIdentity(
    source: { password?: string | null; sessionSyncKeyB64?: string | null; deviceKey?: CryptoKey | null },
    saltB64: string | null | undefined,
): Promise<string> {
    const salt = saltB64 ?? ''
    if (source.password) return sha256Hex(`section-key:pw:${source.password}:${salt}`)
    if (source.sessionSyncKeyB64) return sha256Hex(`section-key:session:${source.sessionSyncKeyB64}:${salt}`)
    if (source.deviceKey) {
        let id = sectionKeyObjectIds.get(source.deviceKey)
        if (!id) {
            id = `device-${++sectionKeyObjectSeq}`
            sectionKeyObjectIds.set(source.deviceKey, id)
        }
        return sha256Hex(`section-key:${id}:${salt}`)
    }
    return sha256Hex(`section-key:none:${salt}`)
}

function clearVaultSyncRuntime() {
    clearWatchSyncRuntime()
    queuedAutoPush = null
    credentialProofNonce = null
    syncRuntime.lastPulledVaultTombstones = null
    syncRuntime.vaultImportAccount = null
    syncRuntime.vaultImportWorkspace = null
    syncRuntime.vaultImportReady = false
    syncRuntime.vaultCloudKnownEmpty = false
    syncRuntime.pendingVaultRetry = false
    syncRuntime.pendingRetry = false
    syncRuntime.lastSyncedSectionHashes = null
    syncRuntime.lastSyncedSectionSkipHashes = null
    syncRuntime.lastSyncedSectionCiphertexts = null
    syncRuntime.lastSyncedSectionKeyIdentity = null
    syncRuntime.serverSupportsSectioned = false
    // A new identity/workspace gets a fresh heal attempt.
    syncRuntime.lastCredentialHealSignature = null
}

// Suppress toasts during initial boot to prevent React "state update on unmounted component" warnings
setTimeout(() => { syncRuntime.appReady = true }, 3000)

// A health probe decides whether pushes may use the deduplicated canonicalAddons
// form. Servers that do not advertise the acknowledging protocol keep receiving the
// legacy inline field.
async function probeServerCanonicalAddonsV2(apiPath: string): Promise<capability.CanonicalV2Probe> {
    try {
        const res = await resilientFetch(`${apiPath}/health`, { timeout: 5000 })
        if (!res.ok) return 'unknown'
        return capability.readCanonicalV2Probe(await res.json().catch(() => null))
    } catch {
        return 'unknown'
    }
}

// A wrong-key AES-GCM decrypt throws an OperationError with an empty message; the push log and toast must never show a blank reason.
export function pushErrorMessage(error: unknown): string {
    const err = error as Error
    if (err.message) return err.message
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
        return 'The sync request was aborted before the server answered; the connection may be too slow or interrupted. Try again on a stronger network.'
    }
    return `${err.name || 'Unknown error'}: could not unlock saved data (an account may need signing in)`
}

// Identity profile lives outside the churnable auth object: session resets, 401 wipes and
// expiry paths must never erase the user's chosen name or avatar. The id stamp scopes the
// local fallback to the owning account so identities never bleed across accounts.
export interface SyncHistoryEntry {
    id: string
    timestamp: string
    type: 'push' | 'pull' | 'force-push' | 'force-mirror'
    status: 'success' | 'error'
    message: string
    isAuto: boolean
}

interface SyncState {
    auth: {
        id: string
        password: string
        name: string
        avatar: string | null
        isAuthenticated: boolean
    }
    serverUrl: string
    lastSyncedAt: string | null
    pendingConflictAccountId: string | null
    lastSyncCheckedAt: string | null
    isSyncing: boolean
    isRefreshingFromCloud: boolean  // true only during the post-unlock pull - separate from write syncs
    isInitialSyncCompleted: boolean // Safety flag to prevent stale devices from pushing before they've pulled
    lastActionTimestamp: number
    lastSeenVersion: string | null
    syncSaltB64: string | null
    lastSyncedCloudEtag: string | null
    // Note count the last applied pull carried. Persisted so the 304 shortcut can
    // tell "cloud genuinely empty" apart from "local index was wiped underneath us".
    lastSyncedNotesCount: number | null
    lastAppliedAccountCount: number | null
    lastSyncedAccountIds: string[] | null
    /** The cloud ETag lastSyncedAccountIds was recorded with; cleanup trusts the ids only for this ETag. */
    lastSyncedAccountIdsEtag: string | null
    lastAppliedAddonCount: number | null
    serverStremioCredentialedAccounts: string[] | null
    serverCredentialedPlatforms: Record<string, string[]> | null
    // True only when an authenticated+unlocked session has NO usable server credential
    // (no in-memory password, no active device session): pushes are impossible and the
    // dashboard must banner it instead of skipping silently. Session-only; never persisted.
    needsReauth: boolean
    history: SyncHistoryEntry[]
    setLastSeenVersion: (version: string) => void
    addLogEntry: (data: Omit<SyncHistoryEntry, 'id' | 'timestamp'>) => void
    register: (password: string, name?: string) => Promise<void>
    login: (id: string, password: string, isSilent?: boolean, bypassGuard?: boolean, deviceUnlock?: { syncKey: CryptoKey }, context?: PullContext) => Promise<void>
    logout: () => Promise<void>
    syncToRemote: (isAuto?: boolean, isDebounced?: boolean, fullSync?: boolean | ReviewSave, forcePush?: boolean,
        fastRetained?: FastRetainedPush, noteEdit?: AccountNoteEdit) => Promise<boolean>
    syncFromRemote: (isSilent?: boolean, context?: { kind: 'notification' }) => Promise<void>
    refreshFromCloud: () => Promise<void>
    forcePushState: () => Promise<void>
    forceMirrorState: () => Promise<void>
    setServerUrl: (url: string) => void
    setDisplayName: (name: string) => void
    setAvatar: (avatar: string | null) => void
    deleteRemoteAccount: () => Promise<void>
    reset: () => void
}

// Generation-guarded lazy cache clears: a fast re-login invalidates pending clears.
let sessionCacheClearGen = 0
function invalidatePendingSessionCacheClears(): void {
    sessionCacheClearGen++
}
function clearSessionCachesOnLogout(): void {
    const gen = ++sessionCacheClearGen
    const stillCurrent = () => gen === sessionCacheClearGen
    import('@/components/activity/UniversalPlayButton').then(({ clearPlayDeviceCache }) => { if (stillCurrent()) clearPlayDeviceCache() }).catch(() => {})
    import('@/lib/tmdb-idb-cache').then(({ clearTmdbIdbCache }) => { if (stillCurrent()) clearTmdbIdbCache() }).catch(() => {})
    import('@/components/activity/detail/JellyfinFavoriteControl').then(({ clearJellyfinFavoriteCache }) => { if (stillCurrent()) clearJellyfinFavoriteCache() }).catch(() => {})
}

export const useSyncStore = create<SyncState>()(
    persist(
        (set, get) => ({
            auth: {
                id: '',
                password: '',
                name: readIdentityProfile().name,
                avatar: readIdentityProfile().avatar,
                isAuthenticated: false
            },
            serverUrl: '',
            lastSyncedAt: null,
            pendingConflictAccountId: null,
            lastSyncCheckedAt: null,
            isSyncing: false,
            isRefreshingFromCloud: false,
            isInitialSyncCompleted: false,
            lastActionTimestamp: 0,
            lastSeenVersion: null,
            syncSaltB64: null,
            lastSyncedCloudEtag: null,
            lastSyncedNotesCount: null,
            lastAppliedAccountCount: null,
            lastSyncedAccountIds: null,
            lastSyncedAccountIdsEtag: null,
            lastAppliedAddonCount: null,
            serverStremioCredentialedAccounts: null,
            serverCredentialedPlatforms: null,
            needsReauth: false,
            history: [],

            setLastSeenVersion: (version: string) => {
                set({ lastSeenVersion: version })
            },

            addLogEntry: (data: Omit<SyncHistoryEntry, 'id' | 'timestamp'>) => {
                const entry: SyncHistoryEntry = {
                    ...data,
                    id: crypto.randomUUID(),
                    timestamp: new Date().toISOString()
                }
                set(state => ({
                    history: [entry, ...state.history].slice(0, 50)
                }))
            },

            setServerUrl: (url) => {
                if (get().serverUrl !== url) clearServerAddonReviews()
                set({ serverUrl: url })
            },

            setDisplayName: (name) => {
                set((state) => ({
                    auth: { ...state.auth, name }
                }))
                writeIdentityProfile(get().auth.id, name, get().auth.avatar ?? null)
                get().syncToRemote(true).catch(e => { if (import.meta.env.DEV) console.error(e) })
            },

            setAvatar: (avatar) => {
                set((state) => ({
                    auth: { ...state.auth, avatar }
                }))
                writeIdentityProfile(get().auth.id, get().auth.name, avatar)
                if (avatar === null) syncRuntime.lastPulledCloudAvatar = null
                get().syncToRemote(true).catch(e => { if (import.meta.env.DEV) console.error(e) })
            },

            syncFromRemote: async (isSilent: boolean = true, context) => {
                const { auth } = get()
                if (!auth.isAuthenticated) return
                if (!auth.password && !(await isDeviceSessionActive())) return
                await get().login(auth.id, auth.password, isSilent, undefined, await deviceUnlockFromSession(), context)
            },

            /**
             * Post-unlock pull: fetches latest cloud state unconditionally.
             * Unlike syncFromRemote(), this bypasses the isSyncing guard because
             * isSyncing protects write/push operations, not read pulls.
             * Sets isRefreshingFromCloud for UI feedback.
             */
            refreshFromCloud: async () => {
                const { auth, isSyncing } = get()
                if (!auth.isAuthenticated || !auth.id) return
                if (!auth.password && !getSessionSyncCredential(auth.id) && !(await isDeviceSessionActive())) return
                if (isSyncing) return

                const releaseSyncLock = await acquireSyncLock()

                set({ isRefreshingFromCloud: true })
                try {
                    // Only the pull may open the push gate after every required slice has applied.
                    await get().login(auth.id, auth.password, true, true, await deviceUnlockFromSession())
                } catch (e) {
                    // A superseded pull fails silently by design: another session owns
                    // the screen and already surfaced its own state.
                    if ((e as Error)?.name === 'SyncOwnershipLostError') return
                    if (import.meta.env.DEV) console.error('[Sync] Post-unlock cloud refresh failed:', e)
                    const message = e instanceof Error ? e.message : 'Unknown sync error'
                    if ((e as { corruptPayload?: boolean; cloudUnreadable?: boolean })?.corruptPayload || (e as { cloudUnreadable?: boolean })?.cloudUnreadable || message.toLowerCase().includes('decrypt') || message.toLowerCase().includes('password')) {
                        toast({
                            variant: 'destructive',
                            title: 'Sync Error',
                            description: message
                        })
                    } else {
                        toast({
                            variant: 'destructive',
                            title: 'Refresh Failed',
                            description: 'Could not reach sync server. Using local data.'
                        })
                    }
                } finally {
                    set({ isRefreshingFromCloud: false })
                    releaseSyncLock()
                }
            },

            register: async (password: string, name: string = '') => {
                invalidatePendingSessionCacheClears()
                if (password.length < 8) {
                    throw new Error('Password must be at least 8 characters.')
                }

                const newId = crypto.randomUUID()
                const { serverUrl } = get()

                try {
                    const apiPath = getSyncApiPath(serverUrl)
                    const { generateSalt } = await import('@/lib/crypto')
                    const salt = generateSalt()
                    const saltBase64 = btoa(String.fromCharCode(...salt))
                    const syncSalt = crypto.getRandomValues(new Uint8Array(16))
                    const syncSaltB64 = btoa(String.fromCharCode(...syncSalt))

                    const emptyState = {
                        accounts: [],
                        addons: { version: '1.0', savedAddons: [] },
                        profiles: [],
                        failover: [],
                        vault: [],
                        vaultTombstones: [],
                        notes: [],
                        notesTrash: [],
                        watchEvents: [],
                        watchSnapshot: {},
                        watchEventRollups: { byMonth: {}, daysByAccount: {}, foldedThrough: {} },
                        deletedWatchEvents: {},
                        salt: saltBase64,
                        syncedAt: new Date().toISOString()
                    }
                    const syncToken = await deriveSyncToken(password)

                    const registrationBody = JSON.stringify(emptyState)
                    const res = await resilientFetch(`${apiPath}/sync/${newId}`, {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'x-sync-password': syncToken
                        },
                        body: registrationBody,
                        timeout: syncUploadTimeoutMs(registrationBody.length),
                    })

                    if (!res.ok) throw new Error("Failed to register account on server.")
                    const registration = await res.json() as { syncedAt?: unknown; contentHash?: unknown }

                    // Parity Fix: Also initialize the local Master Password using the same password.
                    // If this fails, do not continue into an authenticated-but-unusable session.
                    try {
                        await useAuthStore.getState().setupMasterPassword(password, salt, { resetSyncStore: false })
                    } catch (setupError) {
                        try {
                            const cleanupRes = await resilientFetch(`${apiPath}/sync/${newId}`, {
                                method: 'DELETE',
                                headers: { 'x-sync-password': syncToken }
                            })
                            if (!cleanupRes.ok) throw new Error(`cleanup failed (${cleanupRes.status})`)
                        } catch (cleanupError) {
                            if (import.meta.env.DEV) console.error("Failed to clean up incomplete sync registration:", cleanupError)
                            throw new Error(`Local session setup failed after account reservation. Save this UUID before retrying: ${newId}`)
                        }
                        throw setupError
                    }

                    const [{ useNotesStore }, { useWatchEventStore }] = await Promise.all([import('@/store/notesStore'), import('@/store/watchEventStore')])
                    // A locked session can still hold the previous workspace in memory; none of it may reach this one.
                    syncRuntime.lastPulledNotes = null
                    syncRuntime.lastPulledNotesTrash = null
                    syncRuntime.lastPulledDeletedWatchEvents = null
                    syncRuntime.lastPulledCloudAvatar = null
                    useNotesStore.getState().resetLocal()
                    useWatchEventStore.getState().reset({ memoryOnly: true })

                    // A fresh workspace starts in a fresh namespace; the wipe
                    // above already cleared the signed-out one.
                    clearVaultSyncRuntime()
                    setActiveWorkspace(newId)
                    await useVaultStore.getState().initialize()
                    syncRuntime.vaultImportAccount = newId
                    syncRuntime.vaultImportWorkspace = getActiveWorkspaceId()
                    syncRuntime.vaultImportReady = true
                    syncRuntime.vaultCloudKnownEmpty = true
                    writeIdentityProfile(newId, name, null)
                    try { localStorage.setItem('aiom_show_sync_id_reminder', newId) } catch { /* the reminder is best-effort */ }
                    set({
                        auth: { id: newId, password, name, avatar: null, isAuthenticated: true },
                        lastSeenVersion: __BUILD_VERSION__,
                        lastSyncedAt: readServerSyncTimestamp(registration.syncedAt),
                        lastSyncedCloudEtag: typeof registration.contentHash === 'string' ? registration.contentHash : null,
                        pendingConflictAccountId: null,
                        isInitialSyncCompleted: true,
                        syncSaltB64,
                        needsReauth: false,
                    })

                    // Bug #52: persist the derived session credential so a page refresh
                    // keeps platform calls and pushes authenticated without the raw password.
                    try {
                        const { exportSyncKeyRaw } = await import('@/lib/crypto')
                        const syncKeyRaw = await exportSyncKeyRaw(password, syncSalt)
                        saveSessionSyncToken(newId, syncToken, btoa(String.fromCharCode(...syncKeyRaw)))
                    } catch { /* best-effort: this session still has the password in memory */ }

                    await get().syncToRemote(false)

                    toast({ title: "Account Created", description: "Welcome to AIOManager." })
                } catch (e) {
                    toast({ variant: "destructive", title: "Registration Failed", description: (e as Error).message })
                    throw e
                }
            },

            login: async function login(
                id: string,
                password: string,
                isSilent: boolean = false,
                bypassGuard: boolean = false,
                deviceUnlock?: { syncKey: CryptoKey },
                context?: PullContext,
            ) {
                // Serialize against a still-running sign-out cleanup: the departing
                // workspace cleanup must finish before this login switches queues.
                if (syncRuntime.pendingLogout) {
                    try { await syncRuntime.pendingLogout } catch { /* cleanup errors must not block sign-in */ }
                }
                invalidatePendingSessionCacheClears()
                const recovery = context?.kind === 'recovery' ? context : undefined
                if (recovery) recovery.ownership.assert()
                else if (get().isSyncing && !bypassGuard) return
                // Select the target persistence namespace before importing any state.
                const priorWorkspace = recovery?.priorWorkspace ?? getActiveWorkspaceId()
                setActiveWorkspace(id)
                if (syncRuntime.vaultImportAccount !== id || syncRuntime.vaultImportWorkspace !== getActiveWorkspaceId()) {
                    const pendingSameAccount = priorWorkspace === id && get().auth.id === id && syncRuntime.pendingVaultRetry
                    clearVaultSyncRuntime()
                    if (pendingSameAccount) {
                        syncRuntime.pendingRetry = true
                        syncRuntime.pendingVaultRetry = true
                    }
                }
                // A newer pull or session transition invalidates this continuation.
                const pullToken = recovery?.ownership.seq ?? ++syncRuntime.pullSeq
                if (!recovery) syncRuntime.adoptedSeq = null

                const ownership = recovery?.ownership ?? captureSyncOwnership(pullToken)
                const syncClaim = claimSyncFlag()
                set({ isSyncing: true })
                const { serverUrl } = get()
                const apiPath = getSyncApiPath(serverUrl)
                const pullStart = Date.now()
                trace('sync', 'pull.start', { accountId: id, isSilent })

                try {
                    // A refreshed password session has no raw password but keeps its
                    // derived wire credential: the pull authenticates and decrypts with
                    // it instead of deriving garbage from the empty password.
                    const sessionPullCred = password ? null : getSessionSyncCredential(id)
                    const syncToken = password ? await deriveSyncToken(password) : (sessionPullCred?.token ?? await deriveSyncToken(password))
                    const pullHeaders: Record<string, string> = { 'x-sync-password': syncToken }
                    // Bug #52: keep the derived wire credential (+ sync key) in sessionStorage so
                    // the post-refresh session - which never sees the raw password again - stays
                    // authenticated on platform calls and pushes. Skipped when the stored entry
                    // already matches (token equality implies the same password and key).
                    const persistSessionCredential = async () => {
                        if (!password) return
                        if (getSessionSyncCredential(id)?.token === syncToken) return
                        try {
                            const { exportSyncKeyRaw } = await import('@/lib/crypto')
                            ownership.assert()
                            const saltB64 = get().syncSaltB64
                            const keySalt = saltB64 ? Uint8Array.from(atob(saltB64), c => c.charCodeAt(0)) : undefined
                            const syncKeyRaw = await exportSyncKeyRaw(password, keySalt)
                            ownership.assert()
                            saveSessionSyncToken(id, syncToken, btoa(String.fromCharCode(...syncKeyRaw)))
                        } catch { /* best-effort: this session still has the password in memory */ }
                    }
                    // Runs only on a certified pull: a full apply passes the blob's account ids, and a
                    // trusted 304 passes the ids recorded with the unchanged ETag.
                    const scheduleAccountServerCleanup = (blobAccountIds: string[] | null) => {
                        runWhenHydrated(() => {
                            import('@/lib/account-server-cleanup').then(async m => {
                                if (!ownership.current()) return
                                const { auth } = get()
                                if (!auth.isAuthenticated) return
                                const accountsState = useAccountStore.getState()
                                if (!accountsState.hydrated || !Array.isArray(accountsState.accounts) || !accountsState.deletedAccounts) return
                                const syncToken = await getSyncPasswordHeader(auth)
                                const call: Parameters<typeof m.reconcileAccountServerCleanup>[0]['call'] = (path, init) => fetch(`${apiPath}${path}`, { ...init, headers: { 'x-sync-password': syncToken, 'x-sync-user': auth.id } })
                                await m.drainPendingAccountTombstoneLifts(call)
                                await m.reconcileAccountServerCleanup({
                                    call,
                                    presentIds: accountsState.accounts.map(a => a.id),
                                    blobAccountIds,
                                    deletedAccounts: accountsState.deletedAccounts,
                                    restoredAccounts: accountsState.restoredAccounts ?? {},
                                    serverUrl: get().serverUrl,
                                    owner: auth.id,
                                })
                                await m.drainPendingStremioCredentialCleanup({
                                    call,
                                    presentIds: accountsState.accounts.map(a => a.id),
                                    stremioAccountIds: accountsState.accounts.filter(a => getStremioConnections(a).length > 0 || !!getStremioAuthKey(a)).map(a => a.id),
                                })
                                await m.drainPendingConnectionServerCleanup({
                                    call,
                                    presentAccountIds: () => useAccountStore.getState().accounts.map(a => a.id),
                                    presentConnections: () => useAccountStore.getState().accounts.flatMap(a => (a.connections || []).map(c => `${a.id}:${c.id}`)),
                                })
                            }).catch(() => {})
                        }, { requireAccounts: true })
                    }
                    const storedEtag = get().lastSyncedCloudEtag
                    const sessionUnlocked = !!useAuthStore.getState().encryptionKey
                    // An evicted local store needs a full response despite an unchanged cloud ETag.
                    let localNotesEmpty = false
                    if (storedEtag && sessionUnlocked && (get().lastSyncedNotesCount ?? 0) > 0) {
                        try {
                            const { isLocalNotesStoreEmpty } = await import('@/store/notesStore')
                            localNotesEmpty = await isLocalNotesStoreEmpty()
                        } catch { localNotesEmpty = false }
                    }
                    const vaultPullTrusted = syncRuntime.vaultImportReady
                        && syncRuntime.vaultImportAccount === id
                        && syncRuntime.vaultImportWorkspace === getActiveWorkspaceId()
                    const sendPullEtag = vaultPullTrusted && get().pendingConflictAccountId !== id && shouldSendPullEtag({
                        storedEtag,
                        sessionUnlocked,
                        lastSyncedNotesCount: get().lastSyncedNotesCount,
                        localNotesEmpty,
                        lastAppliedAccountCount: get().lastAppliedAccountCount,
                        localAccountCount: useAccountStore.getState().accounts.length,
                        lastAppliedAddonCount: get().lastAppliedAddonCount,
                        localAddonCount: Object.keys(useAddonStore.getState().library).length,
                    })
                    if (storedEtag && sessionUnlocked && !sendPullEtag) {
                        trace('sync', 'pull.force-full-empty-local', { accountId: id, isSilent })
                    }
                    if (sendPullEtag && storedEtag) pullHeaders['If-None-Match'] = storedEtag
                    const captureWatchReply = import.meta.env.VITE_HILLCLIMB_RETAINED_REPLY !== '0'
                    const watchReplyScope = JSON.stringify([apiPath, id, ownership.workspace])
                    const knownWatch = captureWatchReply && sendPullEtag
                        && certifiedWatchReply?.scope === watchReplyScope
                        && certifiedWatchReply.salt === get().syncSaltB64 ? certifiedWatchReply : null
                    if (knownWatch) pullHeaders['x-sync-known-watch'] = knownWatch.digest
                    // Delta opt-in: cached hashes only under the identity that sealed them.
                    let deltaHeaderSent: string | null = null
                    {
                        const cachedHashes = syncRuntime.lastSyncedSectionHashes
                        const cachedCiphertexts = syncRuntime.lastSyncedSectionCiphertexts
                        const keySource = deviceUnlock ? { deviceKey: deviceUnlock.syncKey }
                            : sessionPullCred ? { sessionSyncKeyB64: sessionPullCred.syncKey }
                            : password ? { password }
                            : null
                        if (cachedHashes && cachedCiphertexts && syncRuntime.lastSyncedSectionKeyIdentity && keySource) {
                            const activeIdentity = await sectionKeyIdentity(keySource, get().syncSaltB64)
                            ownership.assert()
                            if (activeIdentity === syncRuntime.lastSyncedSectionKeyIdentity) {
                                deltaHeaderSent = sectionHashesHeader(cachedHashes, cachedCiphertexts)
                            }
                        }
                        if (deltaHeaderSent) pullHeaders['x-sync-section-hashes'] = deltaHeaderSent
                    }
                    // Avatar out-of-band blob: captured from the response at parse time,
                    // restored after the inner state applies (function-scope on purpose).
                    let avatarBlobWire: string | undefined
                    let watchBlobWire: string | undefined
                    let watchDeltasWire: unknown[] | null = null
                    let watchBlobSalt: string | null = null
                    let projection: NoteProjection | null = null
                    let retainedWatchOnWire = false
                    let preDecodedDelta: Awaited<ReturnType<typeof decryptSectionedEnvelope>> | null = null
                    // Seed and backfill only after this pull certifies its session.
                    let pendingFollowUpPush = false
                    const fireFollowUpPush = () => {
                        runWhenHydrated(() => {
                            if (ownership.current() && get().auth.id === id && get().auth.isAuthenticated && get().isInitialSyncCompleted) {
                                get().syncToRemote(true).catch(() => {})
                            }
                        }, { key: `follow-up-push:${id}` })
                    }
                    const requestFollowUpPush = () => {
                        if (get().isInitialSyncCompleted) fireFollowUpPush()
                        else pendingFollowUpPush = true
                    }

                    const res = await resilientFetch(`${apiPath}/sync/${id}`, {
                        headers: pullHeaders,
                        cache: 'no-store',
                        timeout: SYNC_PULL_TIMEOUT_MS,
                    })

                    if (res.status === 304) {
                        // Discard superseded responses before changing session state.
                        if (!ownership.current()) return
                        const hydration = syncRuntime.hydration
                        // A newer same-account 304 may adopt pending pull hydration, but never mirror work.
                        const pendingAdopted = !!hydration
                            && hydration.status === 'pending'
                            && hydration.kind !== 'mirror'
                            && hydration.id === id
                            && pullToken > hydration.seq
                            && syncRuntime.pullSeq === pullToken
                        if (pendingAdopted) syncRuntime.adoptedSeq = hydration.seq
                        // Trust a 304 only after complete hydration, or when restoring a persisted applied ETag.
                        const unchangedTrusted = hydration
                            ? hydration.status === 'ok' && hydration.id === id
                            : !!storedEtag && sessionUnlocked
                        // Re-read encryptionKey fresh: a lock() during the flight must not falsely clear needsReauth.
                        const clearNeedsReauth = shouldClearNeedsReauthOnNotModified({ unchangedTrusted, sessionUnlockedNow: !!useAuthStore.getState().encryptionKey })
                        set({ lastSyncCheckedAt: new Date().toISOString(), ...(unchangedTrusted ? { isInitialSyncCompleted: true, ...(clearNeedsReauth ? { needsReauth: false } : {}) } : {}) })
                        // An unchanged cloud copy still carries deleted-account residue; its account ids are the ones recorded with this ETag.
                        // Registration or an account-less pull can move the ETag without new ids; those never match.
                        if (unchangedTrusted && storedEtag && get().lastSyncedAccountIdsEtag === storedEtag) scheduleAccountServerCleanup(get().lastSyncedAccountIds)
                        if (!unchangedTrusted && !pendingAdopted) {
                            get().addLogEntry({
                                type: 'pull',
                                status: 'error',
                                message: 'Cloud is unchanged, but the local copy is not verified complete; pushes stay paused. Pull again to re-apply.',
                                isAuto: isSilent
                            })
                            trace('sync', 'pull.not-modified-unverified', { accountId: id, isSilent })
                        }
                        await persistSessionCredential()
                        if (!useAccountStore.getState().hydrated) {
                            await useAccountStore.getState().initialize()
                        }
                        const { useWatchEventStore } = await import('@/store/watchEventStore')
                        if (!useWatchEventStore.getState().initialized) {
                            await useWatchEventStore.getState().load()
                        }
                        runWhenHydrated(() => {
                            if (!ownership.current() || get().auth.id !== id) return
                            import('@/lib/activity-server').then(m => {
                                m.pushCredentialsToServer().catch(() => {})
                                m.fetchAndMergeServerEvents().catch(() => {})
                            }).catch(() => {})
                        }, { key: `activity-server:${id}` })
                        runWhenHydrated(() => {
                            import('@/store/account/accountCanonical')
                                .then(({ reconcileInboundCanonical }) => {
                                    if (ownership.current()) return reconcileInboundCanonical(ownership)
                                })
                                .then(changed => { if (changed && ownership.current()) get().syncToRemote(true).catch(() => {}) })
                                .catch(() => {})
                        }, { key: `canonical-reconcile:${id}` })
                        get().addLogEntry({
                            type: 'pull',
                            status: 'success',
                            message: 'Cloud already up to date.',
                            isAuto: isSilent
                        })
                        trace('sync', 'pull.not_modified', { accountId: id, isSilent, timing: Date.now() - pullStart })
                        return
                    }

                    if (res.status === 401) {
                        let reason = ''
                        try {
                            const body = await res.json() as { reason?: unknown }
                            if (body && typeof body.reason === 'string') reason = body.reason
                        } catch {}
                        // Honest recovery when silent self-heal could not recover:
                        // an authenticated pull whose credential is dead (terminal
                        // device reason, stale session credential, or no usable
                        // credential at all) must not strand the tab authenticated
                        // but silently unsyncable. Drop the dead credential so the
                        // session no longer reads as usable, and surface re-auth
                        // in place. The terminal throws below still run, so the
                        // device-unlock caller keeps its existing handling (it
                        // signs the tab out, which hides the banner by design).
                        const terminalDeviceReason = reason === 'revoked' || reason === 'expired' || reason === 'generation' || reason === 'unknown'
                        if (get().auth.isAuthenticated && get().auth.id === id
                            && (terminalDeviceReason || sessionPullCred || !password)) {
                            // Dead-device cleanup is one generation-scoped operation
                            // that runs only while this pull still owns the session;
                            // it removes only the rejected remembered credential
                            // and asks for in-place re-auth, retaining local data.
                            if (ownership.current()) {
                                clearSyncCredentialCaches()
                                const fence = { generation: getSessionGeneration(), workspace: ownership.workspace, accountId: id }
                                import('@/lib/device-session').then(async ({ handleRejectedDeviceCredential, getActiveDeviceId }) => {
                                    await handleRejectedDeviceCredential({ accountUUID: id, deviceId: getActiveDeviceId() ?? '' }, fence)
                                }).catch(() => {})
                                set({ needsReauth: true })
                            }
                            trace('sync', 'pull.reauth-required', { accountId: id, reason: reason || undefined })
                        }
                        if (deviceUnlock && (reason === 'revoked' || reason === 'expired' || reason === 'generation')) {
                            throw Object.assign(new Error('Your remembered sign-in ended. Sign in again to continue.'), { reason })
                        }
                        if (deviceUnlock && reason === 'unknown') {
                            throw Object.assign(new Error('This device is no longer recognized. Sign in again to continue.'), { reason })
                        }
                        if (!password && sessionPullCred) {
                            throw new Error('Your saved sign-in ended. Sign in again to continue.')
                        }
                        throw new Error("Incorrect Password. If you've forgotten it, you may need to reset your account.")
                    }
                    if (res.status === 404) throw new Error("Cloud Account not found. Check the ID or Register a new one.")
                    if (res.status === 429) throw new Error(tooManyAttemptsMessage(res.headers.get('retry-after')))
                    if (res.status === 409) {
                        let code = ''
                        try {
                            const body = await res.clone().json() as { code?: unknown }
                            if (body && typeof body.code === 'string') code = body.code
                        } catch {}
                        if (code === 'SYNC_SECTION_MISSING') {
                            // The server fails closed when stored section rows are
                            // gone. Local data is never touched by a pull failure.
                            // Recovery is an automatic full upload with ordinary
                            // conflict and empty-account protection (never a manual
                            // force-push), bound to this pull's ownership fence and
                            // the cloud revision last verified by this session. A
                            // verified local snapshot means hydration completed and
                            // a last-synced revision exists; without either, local
                            // state is preserved for explicit user recovery.
                            const expectedRevision = get().lastSyncedCloudEtag
                            const verifiedLocalSnapshot = get().isInitialSyncCompleted
                                && useAccountStore.getState().hydrated
                                && !!expectedRevision
                                && syncRuntime.vaultImportReady
                            const canRepair = get().auth.isAuthenticated && get().auth.id === id
                                && verifiedLocalSnapshot && !sectionMissingRepairInFlight
                                && Date.now() - lastSectionMissingRepairAt > 60_000
                            if (canRepair) {
                                lastSectionMissingRepairAt = Date.now()
                                sectionMissingRepairInFlight = true
                                const repairOwnership = ownership
                                const repairAccountId = id
                                const repairApiPath = apiPath
                                trace('sync', 'pull.section-missing-repair', { accountId: id, isSilent })
                                get().addLogEntry({ type: 'pull', status: 'error', message: 'Server sync sections are missing. Repairing cloud data with a full upload; your local data is unchanged.', isAuto: isSilent })
                                setTimeout(() => {
                                    const stillCurrent = repairOwnership.current()
                                        && get().auth.isAuthenticated && get().auth.id === repairAccountId
                                        && getSyncApiPath(get().serverUrl) === repairApiPath
                                        && get().lastSyncedCloudEtag === expectedRevision
                                    if (!stillCurrent) {
                                        sectionMissingRepairInFlight = false
                                        return
                                    }
                                    void get().syncToRemote(true, false, true, false)
                                        .catch(() => {})
                                        .finally(() => { sectionMissingRepairInFlight = false })
                                }, 0)
                            } else {
                                trace('sync', 'pull.section-missing', { accountId: id, isSilent })
                            }
                            throw new Error('Cloud sync data is incomplete on the server (missing sections). Your local data is safe and unchanged.')
                        }
                    }
                    if (!res.ok) throw new Error(`Cloud Sync Server error (${res.status}). Try again later.`)

                    let text = await res.text()
                    let responseEtag = res.headers.get('etag')
                    // Delta reassembly: merge only after hash and key-identity checks
                    // plus a full decrypt. Any failure retries once as a full pull.
                    if (deltaHeaderSent && text) {
                        let peek: Record<string, unknown> | null = null
                        try { peek = JSON.parse(text) as Record<string, unknown> } catch { peek = null }
                        if (peek && peek.sectionDelta === true) {
                            let mergedEnvelope: ReturnType<typeof parseSectionedEnvelope> = null
                            let decodedDelta: Awaited<ReturnType<typeof decryptSectionedEnvelope>> | null = null
                            try {
                                const parsedDelta = parseSectionDeltaEnvelope(peek.data, peek.sectionHashes)
                                const envelopeSaltB64 = typeof peek.syncSalt === 'string' ? peek.syncSalt : null
                                const identitySource = deviceUnlock ? { deviceKey: deviceUnlock.syncKey }
                                    : sessionPullCred ? { sessionSyncKeyB64: sessionPullCred.syncKey }
                                    : password ? { password }
                                    : null
                                const activeIdentity = identitySource
                                    ? await sectionKeyIdentity(identitySource, envelopeSaltB64 ?? get().syncSaltB64)
                                    : null
                                ownership.assert()
                                if (parsedDelta && activeIdentity && activeIdentity === syncRuntime.lastSyncedSectionKeyIdentity) {
                                    mergedEnvelope = mergeSectionDelta(syncRuntime.lastSyncedSectionCiphertexts, syncRuntime.lastSyncedSectionHashes, parsedDelta)
                                }
                                if (mergedEnvelope) {
                                    const peekSalt = envelopeSaltB64 ? Uint8Array.from(atob(envelopeSaltB64), c => c.charCodeAt(0)) : undefined
                                    const { deriveSyncEncryptionKey, importSyncKey } = await import('@/lib/crypto')
                                    const sectionKey = deviceUnlock ? deviceUnlock.syncKey
                                        : sessionPullCred ? await importSyncKey(Uint8Array.from(atob(sessionPullCred.syncKey), c => c.charCodeAt(0)))
                                        : await deriveSyncEncryptionKey(password, peekSalt)
                                    decodedDelta = await decryptSectionedEnvelope(mergedEnvelope, sectionKey, envelopeSaltB64 ?? get().syncSaltB64)
                                    ownership.assert()
                                }
                            } catch (deltaErr) {
                                if ((deltaErr as Error)?.name === 'SyncOwnershipLostError') throw deltaErr
                                mergedEnvelope = null
                                decodedDelta = null
                            }
                            if (mergedEnvelope && decodedDelta) {
                                preDecodedDelta = decodedDelta
                                peek.data = JSON.stringify(mergedEnvelope)
                                delete peek.sectionDelta
                                delete peek.sectionHashes
                                text = JSON.stringify(peek)
                            } else {
                                const retryRes = await resilientFetch(`${apiPath}/sync/${id}`, {
                                    headers: { 'x-sync-password': syncToken },
                                    cache: 'no-store',
                                    timeout: SYNC_PULL_TIMEOUT_MS,
                                })
                                ownership.assert()
                                if (retryRes.status === 429) throw new Error(tooManyAttemptsMessage(retryRes.headers.get('retry-after')))
                                if (retryRes.status === 304 || !retryRes.ok) throw new Error(`Cloud Sync Server error (${retryRes.status}). Try again later.`)
                                text = await retryRes.text()
                                ownership.assert()
                                const retryEtag = retryRes.headers.get('etag')
                                if (retryEtag) responseEtag = retryEtag
                                deltaHeaderSent = null
                            }
                        }
                    }
                    if (!text || text.trim() === "") {
                        throw new Error("Server returned an empty response. Your data might not be initialized yet.")
                    }

                    if (text.includes('[object Object]')) {
                        if (import.meta.env.DEV) console.warn("[Sync] Server returned '[object Object]'. Treating as corrupted/empty.")
                        throw new Error("Server returned corrupted data ([object Object]). Reset your account.")
                    }

                    // Close push trust and clear the old ETag before applying cloud state.
                    // Network failures above this point leave the prior local state certified.
                    set({ isInitialSyncCompleted: false, lastSyncedCloudEtag: null })
                    // This pull is about to apply cloud state: until its hydration
                    // settles, an unchanged (304) verdict cannot certify this session.
                    syncRuntime.hydration = { seq: pullToken, id, status: 'pending', kind: 'pull' }

                    let data: unknown
                    let rawEncryptedCloudState = false
                    let responseSyncedAt: string | null = null
                    // The salt this response was sealed under, hoisted so the blob
                    // decode and salt adoption below share one value.
                    let remoteSyncSalt: Uint8Array | undefined
                    try {
                        const raw = JSON.parse(text) as Record<string, unknown>
                        responseSyncedAt = readServerSyncTimestamp(raw.syncedAt)
                        avatarBlobWire = typeof raw.avatarBlob === 'string' ? raw.avatarBlob : undefined
                        watchBlobWire = typeof raw.watchBlob === 'string' ? raw.watchBlob : undefined
                        watchDeltasWire = Array.isArray(raw.watchDeltas) ? raw.watchDeltas : null
                        watchBlobSalt = typeof raw.syncSalt === 'string' ? raw.syncSalt : null
                        if (raw.retainedWatchBlob !== undefined) {
                            if (!knownWatch || raw.retainedWatchBlob !== knownWatch.digest || raw.isEncrypted !== true
                                || watchBlobWire || watchBlobSalt !== knownWatch.salt) {
                                throw new Error('The saved watch snapshot did not match the cloud response. Pull again to reload it.')
                            }
                            watchBlobWire = knownWatch.blob
                            retainedWatchOnWire = true
                        }
                        let sectionedPayloadStr: string | null = null
                        const sectionedEnvelope = raw.isEncrypted && typeof raw.data === 'string' ? parseSectionedEnvelope(raw.data) : null
                        if (sectionedEnvelope) {
                            const envelopeSaltB64 = typeof raw.syncSalt === 'string' ? raw.syncSalt : null
                            if (envelopeSaltB64) remoteSyncSalt = Uint8Array.from(atob(envelopeSaltB64), c => c.charCodeAt(0))
                            const { deriveSyncEncryptionKey, importSyncKey } = await import('@/lib/crypto')
                            const sectionKey = deviceUnlock ? deviceUnlock.syncKey
                                : sessionPullCred ? await importSyncKey(Uint8Array.from(atob(sessionPullCred.syncKey), c => c.charCodeAt(0)))
                                : await deriveSyncEncryptionKey(password, remoteSyncSalt)
                            const decoded = preDecodedDelta ?? await decryptSectionedEnvelope(sectionedEnvelope, sectionKey, envelopeSaltB64 ?? get().syncSaltB64)
                            ownership.assert()
                            if (envelopeSaltB64 && envelopeSaltB64 !== get().syncSaltB64) set({ syncSaltB64: envelopeSaltB64 })
                            const skipPlaintexts = sectionPlaintexts(normalizeStateForSkipHash(decoded.state))
                            const skipHashes = Object.fromEntries(await Promise.all(SECTION_NAMES.map(async name => [name, await sha256Hex(skipPlaintexts[name])] as const)))
                            if (!ownership.current()) throw new Error('Sync ownership lost')
                            sectionedPayloadStr = JSON.stringify(decoded.state)
                            syncRuntime.lastSyncedSectionHashes = decoded.hashes
                            syncRuntime.lastSyncedSectionSkipHashes = skipHashes as Record<string, string>
                            syncRuntime.lastSyncedSectionCiphertexts = decoded.sections
                            syncRuntime.lastSyncedSectionKeyIdentity = await sectionKeyIdentity(
                                deviceUnlock ? { deviceKey: deviceUnlock.syncKey }
                                    : sessionPullCred ? { sessionSyncKeyB64: sessionPullCred.syncKey }
                                    : { password },
                                envelopeSaltB64 ?? get().syncSaltB64)
                            ownership.assert()
                            syncRuntime.serverSupportsSectioned = true
                        }
                        if (raw.isEncrypted && raw.data) {
                            const { decryptSyncPayload } = await import('@/lib/crypto')
                            let decryptedStr = ''
                            if (raw.syncSalt && typeof raw.syncSalt === 'string') {
                                remoteSyncSalt = Uint8Array.from(atob(raw.syncSalt), c => c.charCodeAt(0))
                                if (!get().syncSaltB64) set({ syncSaltB64: raw.syncSalt })
                            }
                            try {
                                if (sectionedPayloadStr !== null) {
                                    // Sectioned envelope already decoded above.
                                } else if (deviceUnlock) {
                                    decryptedStr = await import('@/lib/crypto').then(m => m.decryptSyncPayloadWithKey(raw.data as string, deviceUnlock.syncKey))
                                } else if (sessionPullCred) {
                                    decryptedStr = await import('@/lib/crypto').then(async (m) => {
                                        const sessionSyncKey = await m.importSyncKey(Uint8Array.from(atob(sessionPullCred.syncKey), c => c.charCodeAt(0)))
                                        return m.decryptSyncPayloadWithKey(raw.data as string, sessionSyncKey)
                                    })
                                } else {
                                    decryptedStr = await decryptSyncPayload(raw.data as string, password, remoteSyncSalt)
                                    // The payload decoded under THIS salt: it is the account's
                                    // sync salt. Adopt it over a stale stored one so the session
                                    // key export and future derivations stay on the proven value.
                                    if (typeof raw.syncSalt === 'string' && raw.syncSalt !== get().syncSaltB64) set({ syncSaltB64: raw.syncSalt })
                                }
                            } catch {
                                const err = new Error(CLOUD_DATA_UNREADABLE_MESSAGE)
                                ;(err as Error & { cloudUnreadable?: boolean }).cloudUnreadable = true
                                throw err
                            }

                            let payloadStr: string
                            if (sectionedPayloadStr !== null) {
                                payloadStr = sectionedPayloadStr
                            } else if (ownership.current()) {
                                syncRuntime.lastSyncedSectionHashes = null
                                syncRuntime.lastSyncedSectionSkipHashes = null
                                syncRuntime.lastSyncedSectionCiphertexts = null
                                syncRuntime.lastSyncedSectionKeyIdentity = null
                                syncRuntime.serverSupportsSectioned = false
                            }
                            try {
                                payloadStr = sectionedPayloadStr ?? (raw.compressed ? await decompressSyncPayload(decryptedStr) : decryptedStr)
                            } catch (decompressErr) {
                                if (import.meta.env.DEV) console.error('[Sync] Payload decompression failed - cloud copy is corrupt:', decompressErr)
                                const err = new Error('Cloud data is corrupted (stored payload cannot be decompressed). Sign in on a device that still has your data loaded and sync from there to repair the cloud copy.')
                                ;(err as Error & { corruptPayload?: boolean }).corruptPayload = true
                                throw err
                            }

                            try {
                                data = JSON.parse(payloadStr)
                                rawEncryptedCloudState = !!data && typeof data === 'object' && !Array.isArray(data)
                                if (import.meta.env.VITE_HILLCLIMB_NOTE_APPLY !== '0' && payloadStr.length <= 256 * 1024) {
                                    projection = await accountNoteProjection(data)
                                    ownership.assert()
                                }

                                // Post-Parse Check: If it PARSED into a literal string "[object Object]", then it's bad.
                                // But if it's a valid object that happens to CONTAIN that string somewhere, we keep it.
                                if (data === '[object Object]') {
                                    if (import.meta.env.DEV) console.warn('[Sync] Decrypted data IS "[object Object]". Discarding.')
                                    data = {}
                                }
                            } catch (parseErr) {
                                if (import.meta.env.DEV) console.error('[Sync] Decrypted payload failed to parse - cloud copy is corrupt. Length:', decryptedStr.length)
                                const err = new Error('Cloud data is corrupted (stored payload is undecodable). Sign in on a device that still has your data loaded and sync from there to repair the cloud copy.')
                                ;(err as Error & { corruptPayload?: boolean }).corruptPayload = true
                                throw err
                            }
                        } else {
                            // Legacy: Plain text
                            data = raw
                        }
                        if (raw.syncedAt && data && typeof data === 'object' && !Array.isArray(data)) {
                            (data as Record<string, unknown>).syncedAt = raw.syncedAt
                        }

                        const d = (data || {}) as Record<string, unknown>
                        const dSettings = (d.settings || {}) as Record<string, unknown>
                        data = {
                            accounts: d.accounts,
                            deletedAccounts: d.deletedAccounts,
                            restoredAccounts: d.restoredAccounts,
                            addons: d.addons || { version: '1.0', savedAddons: [] },
                            profiles: Array.isArray(d.profiles) ? d.profiles : [],
                            failover: d.failover || [],
                            vault: d.vault,
                            vaultTombstones: Array.isArray(d.vaultTombstones) ? d.vaultTombstones : [],
                            notes: Array.isArray(d.notes) ? d.notes : [],
                            notesTrash: Array.isArray(d.notesTrash) ? d.notesTrash : [],
                            salt: d.salt,
                            name: d.name,
                            avatar: d.avatar,
                            syncedAt: d.syncedAt,
                            lastSeenVersion: d.lastSeenVersion || null,
                            settings: d.settings ? {
                                ...dSettings,
                                changelog: dSettings.changelog || []
                            } : { changelog: [] },
                            changelog: Array.isArray(d.changelog) ? d.changelog : [],
                            customThemes: Array.isArray(d.customThemes) ? d.customThemes : [],
                            watchEvents: Array.isArray(d.watchEvents) ? d.watchEvents : [],
                            watchSnapshot: d.watchSnapshot || {},
                            watchEventRollups: (d.watchEventRollups && typeof d.watchEventRollups === 'object') ? d.watchEventRollups : undefined,
                            deletedWatchEvents: (d.deletedWatchEvents && typeof d.deletedWatchEvents === 'object') ? d.deletedWatchEvents : {},
                            apiKeys: d.apiKeys,
                            accountStates: d.accountStates,
                            // The credential sidecar and the deduped manifest map must survive the
                            // login projection exactly as they survive a file import: dropping them
                            // here leaves portable secrets and sync-blob manifests unusable at login.
                            portableConnectionCredentials: (d.portableConnectionCredentials && typeof d.portableConnectionCredentials === 'object')
                                ? d.portableConnectionCredentials
                                : undefined,
                            manifests: (d.manifests && typeof d.manifests === 'object') ? d.manifests : undefined,
                            discoverFavorites: d.discoverFavorites,
                            discoverPrefs: d.discoverPrefs,
                        }

                    } catch (e) {
                        if (import.meta.env.DEV) console.error("[Sync] Decryption/Parsing Error:", e)
                        if ((e as Error & { corruptPayload?: boolean; cloudUnreadable?: boolean })?.corruptPayload || (e as Error & { cloudUnreadable?: boolean })?.cloudUnreadable) {
                            throw e
                        }
                        if ((e as Error)?.name === 'SyncOwnershipLostError') {
                            throw e
                        }
                        // If it's a JSON parse error (likely from getting HTML instead of JSON), show a better message
                        if (e instanceof SyntaxError) {
                            throw new Error("Invalid server response. Make sure the backend is running correctly.")
                        }
                        const err = new Error(CLOUD_DATA_UNREADABLE_MESSAGE)
                        ;(err as Error & { cloudUnreadable?: boolean }).cloudUnreadable = true
                        throw err
                    }

                    const noteBase = certifiedNoteBase
                    if (context?.kind === 'notification' && projection && responseEtag && responseSyncedAt && sendPullEtag && watchBlobSalt
                        && !(watchDeltasWire?.length)
                        && noteBase?.scope === watchReplyScope && noteBase.etag === storedEtag
                        && noteBase.salt === watchBlobSalt && noteBase.avatar === avatarBlobWire
                        && (noteBase.hasWatchBlob ? retainedWatchOnWire : !watchBlobWire)) {
                        const change = singleAccountNoteChange(noteBase.projection, projection)
                        const local = change ? await captureNotePullSlices() : null
                        ownership.assert()
                        if (change && local && sameNotePullSlices(noteBase.localSlices, local)
                            && await applyVerifiedCloudAccountNote({ accounts: noteBase.accounts, ...change, ownership }).catch(() => false)
                            && sameNotePullSlices(local, await captureNotePullSlices())) {
                            ownership.assert()
                            certifiedNoteBase = { ...noteBase, etag: responseEtag, projection, accounts: useAccountStore.getState().accounts }
                            syncRuntime.hydration = { seq: pullToken, id, status: 'ok', kind: 'pull' }
                            scheduleAccountServerCleanup(get().lastSyncedAccountIds)
                            set({
                                isInitialSyncCompleted: true,
                                lastSyncedCloudEtag: responseEtag,
                                lastSyncedAccountIdsEtag: responseEtag,
                                lastSyncedAt: responseSyncedAt,
                                lastSyncCheckedAt: new Date().toISOString(),
                            })
                            trace('sync', 'pull.applied-account-note', { accountId: id, timing: Date.now() - pullStart })
                            return
                        }
                        trace('sync', 'pull.note-fallback', { accountId: id, hasNoteChange: !!change, localMatch: local ? sameNotePullSlices(noteBase.localSlices, local) : null })
                    }

                    // Identity restore must precede the vault unlock: an unlock failure can never skip it.
                    {
                        const pre = resolveCloudIdentity(data as Record<string, unknown>, id, get().auth)
                        if (pre.name !== get().auth.name || pre.avatar !== get().auth.avatar || readIdentityProfile().id !== id) {
                            writeIdentityProfile(id, pre.name, pre.avatar)
                            set({ auth: { ...get().auth, name: pre.name, avatar: pre.avatar } })
                        }
                    }

                    // This ensures we can still decrypt local account authKeys for reconciliation
                    // even if the cloud salt differs from the local salt.
                    let preUnlockEncryptionKey = useAuthStore.getState().encryptionKey

                    const cloudSalt = (data as Record<string, unknown>)?.salt as string | undefined
                    let localSaltBase64: string | undefined
                    {
                        const { loadSalt } = await import('@/lib/crypto')
                        const localSalt = loadSalt()
                        if (localSalt) localSaltBase64 = btoa(String.fromCharCode(...localSalt))
                    }
                    // When the salts match, the key unlockFromSync derives decrypts local authKeys
                    // too - deriving a second one here doubled every full login for nothing.
                    const saltsAligned = !!cloudSalt && !!localSaltBase64 && cloudSalt === localSaltBase64

                    // When salts differ, retain the existing local key for credential reconciliation.
                    if (!preUnlockEncryptionKey && !deviceUnlock && !saltsAligned) {
                        const { loadSalt, deriveKey } = await import('@/lib/crypto')
                        const localSalt = loadSalt()
                        if (localSalt) {
                            try {
                                preUnlockEncryptionKey = await deriveKey(password, localSalt)
                                if (import.meta.env.DEV) console.log('[Sync] Derived pre-unlock key from local salt for reconciliation')
                            } catch (e) {
                                if (import.meta.env.DEV) console.warn('[Sync] Could not derive pre-unlock key from local salt:', e)
                            }
                        }
                    }

                    const norm = data as Record<string, unknown>
                    const hasEncryptedData =
                        (Array.isArray(norm.accounts) && norm.accounts.length > 0) ||
                        (Array.isArray(norm.vault) && norm.vault.length > 0)
                    const saltPolicy = resolveRestoreSaltPolicy({ cloudSalt, localSalt: localSaltBase64, hasEncryptedData })

                    if (saltPolicy.refuse) {
                        if (bypassGuard) {
                            console.warn('[Sync] No encryption salt recoverable. Generating fresh salt for cloud recovery.')
                        } else {
                            throw new Error("Encryption metadata is missing from this account's cloud backup. Sign in once from the device or browser where you created it to finish setup.")
                        }
                    }

                    let unlockOk = false
                    if (deviceUnlock) {
                        // A remembered session must already have unlocked its vault.
                        unlockOk = !!useAuthStore.getState().encryptionKey
                        if (!unlockOk && !isSilent) {
                            throw new Error('Remembered sign-in could not unlock the vault. Sign in again.')
                        }
                    } else if (!password && useAuthStore.getState().encryptionKey) {
                        // Keep the unlocked vault key; deriving from an empty session password would replace it.
                        unlockOk = true
                    } else {
                        ownership.assert()
                        try {
                            const allowGen = saltPolicy.allowGenerate || (saltPolicy.refuse && bypassGuard)
                            await useAuthStore.getState().unlockFromSync(password, saltPolicy.saltToUse, {
                                allowGenerate: allowGen,
                                keepEqualKey: priorWorkspace === id && get().auth.isAuthenticated && get().auth.id === id,
                                keySource: rawEncryptedCloudState ? { workspaceId: id, token: syncToken } : undefined,
                            })
                            unlockOk = true
                        } catch (e) {
                            if (import.meta.env.DEV) console.error("Failed to restore session from sync:", e)
                            if (!isSilent) {
                                throw new Error("Could not sign in with this password. (Encryption Mismatch)")
                            }
                            // Silent path: don't attempt data import without an encryption key
                        }
                    }

                    // Guard: skip all encrypted store operations if unlock failed
                    if (!unlockOk) {
                        // Restore the prior namespace when unlock fails.
                        if (getActiveWorkspaceId() === id) setActiveWorkspace(priorWorkspace)
                        if (import.meta.env.DEV) console.warn('[Sync] Skipping data import - encryption key not available.')
                        return
                    }

                    if (!preUnlockEncryptionKey && saltsAligned) {
                        preUnlockEncryptionKey = useAuthStore.getState().encryptionKey
                    }
                    const syncData = data as Record<string, unknown>
                    // Prime before any import runs: a mid-import failure must not leave the post-login push free to erase the cloud avatar.
                    syncRuntime.lastPulledCloudAvatar = (typeof syncData.avatar === 'string' && syncData.avatar) ? syncData.avatar : null
                    const localLastSync = get().lastSyncedAt
                    const remoteLastSync = responseSyncedAt ?? readServerSyncTimestamp(syncData.syncedAt)

                    const remoteTime = remoteLastSync ? new Date(remoteLastSync).getTime() : 0
                    const localTime = localLastSync ? new Date(localLastSync).getTime() : 0

                    const isLocalNewer = localTime > remoteTime
                    const isRemoteNewer = remoteTime > localTime
                    const isEqual = remoteTime === localTime

                    let decision = 'passive merge'
                    const postConflictPull = get().pendingConflictAccountId === id
                    let blobAccountIds: string[] | null = null

                    if (syncData.accounts !== undefined) {
                        const remoteAccounts = Array.isArray(syncData.accounts) ? syncData.accounts : (syncData.accounts as Record<string, unknown> | null)?.accounts
                        if (!Array.isArray(remoteAccounts)) throw new Error('Cloud accounts must be an array')
                        const mirror = shouldMirrorAccountPull({ isRemoteNewer, hasRemoteData: remoteAccounts.length > 0, postConflict: postConflictPull })
                        decision = mirror ? 'Adopt Remote (preserve unsynced accounts; apply explicit deletions)' : 'Merge (preserve unsaved changes; apply explicit deletions)'
                        syncRuntime.followUpPushRequested = false
                        await useAccountStore.getState().importAccounts(syncData, true, mirror ? 'mirror' : 'merge', preUnlockEncryptionKey, ownership, 'sync')
                        ownership.assert()
                        if (syncRuntime.followUpPushRequested) {
                            // The import kept this device's fresher Stremio re-auth over the
                            // stale cloud copy; push it back now instead of waiting.
                            syncRuntime.followUpPushRequested = false
                            requestFollowUpPush()
                        }
                        syncRuntime.lastSyncedAccountCount = remoteAccounts.length
                        blobAccountIds = remoteAccounts.map(a => a.id as string)
                        set({ lastSyncedAccountIds: blobAccountIds, lastSyncedAccountIdsEtag: responseEtag ?? null })
                        const localIds = new Set(useAccountStore.getState().accounts.map(a => a.id))
                        if (localIds.size !== remoteAccounts.length || remoteAccounts.some(a => !localIds.has(a.id as string))) requestFollowUpPush()
                    }

                    // Render after accounts load; keep pushes disabled until deferred slices finish.

                    // Fence every deferred import and publication against session replacement.
                    const pullCurrent = ownership.current
                    const fence = ownership.assert
                    // Decode deferred blobs with the same key context as the response.
                    const responseKey = deviceUnlock
                        ? { deviceSyncKey: deviceUnlock.syncKey }
                        : sessionPullCred
                            ? { sessionSyncKeyB64: sessionPullCred.syncKey }
                            : { password, salt: remoteSyncSalt }
                    // Open push trust only after both auth installation and hydration succeed.
                    let authInstalled = false
                    let hydrationOk = false
                    let pullCompleted = false
                    let nextWatchReply: typeof certifiedWatchReply = null
                    let noteLocalSlices: readonly unknown[] | null = null
                    syncRuntime.vaultImportReady = false
                    syncRuntime.vaultCloudKnownEmpty = false
                    // Avatar decode failure keeps push trust closed.
                    let avatarIncomplete: string | null = null
                    const setHydration = (status: 'ok' | 'failed') => {
                        // A newer pull owns the record slot by then; never overwrite it.
                        if (syncRuntime.hydration?.seq === pullToken) syncRuntime.hydration = { seq: pullToken, id, status, kind: 'pull' }
                    }
                    // Purge server-side residue (rules, credentials, canonical rows) of accounts this
                    // certified pull proves are gone. Runs from completePull, so only after hydration
                    // and the avatar check succeeded.
                    const completePull = () => {
                        if (pullCompleted || !authInstalled || !hydrationOk || avatarIncomplete
                            || !pullCurrent() || get().auth.id !== id || !get().auth.isAuthenticated) return
                        pullCompleted = true
                        if (captureWatchReply) certifiedWatchReply = nextWatchReply
                        certifiedNoteBase = responseEtag && watchBlobSalt && projection && noteLocalSlices ? {
                            scope: watchReplyScope, salt: watchBlobSalt, etag: responseEtag, avatar: avatarBlobWire,
                            hasWatchBlob: !!watchBlobWire, projection, accounts: useAccountStore.getState().accounts,
                            localSlices: noteLocalSlices,
                        } : null
                        scheduleAccountServerCleanup(blobAccountIds)
                        // Publish the ETag only after every response slice has applied.
                        set({
                            isInitialSyncCompleted: true,
                            lastSyncedCloudEtag: responseEtag ?? null,
                            lastAppliedAccountCount: useAccountStore.getState().accounts.length,
                            lastAppliedAddonCount: Object.keys(useAddonStore.getState().library).length,
                        })
                        if (postConflictPull) {
                            // Keep recovery durable until the merged work is confirmed
                            // pushed, including reloads between hydration and republish.
                            pendingFollowUpPush = true
                        }
                        // A deferred follow-up push fires only now that the session is certified.
                        if (pendingFollowUpPush) {
                            pendingFollowUpPush = false
                            fireFollowUpPush()
                        }
                        if (!isSilent) toast({ title: "Login Successful", description: "Data loaded." })
                    }

                    const applySecondarySlices = async () => {
                    fence()
                    // Prefer the deferred watch blob; legacy responses keep history in the inner state.
                    let secondary = syncData
                    // If the watch blob fails, preserve previously pulled deletion markers.
                    let watchBlobBroken = false
                    // An unreadable expected blob leaves this pull incomplete for writes.
                    let pullIncomplete: string | null = null
                    if (watchBlobWire) {
                        const decoded = await decodeSyncBlob(watchBlobWire, responseKey)
                        fence()
                        if (decoded === null) {
                            watchBlobBroken = true
                            pullIncomplete = 'Cloud watch history could not be decoded (wrong key or corrupt blob); this pull is incomplete.'
                            if (import.meta.env.DEV) console.warn('[Sync] Watch blob restore failed; falling back to inner state.')
                        } else {
                            try {
                                let parsed = JSON.parse(decoded) as unknown
                                // Wrong-shaped watch data is an incomplete cloud slice.
                                if (!isValidWatchPayload(parsed)) {
                                    watchBlobBroken = true
                                    pullIncomplete = 'Cloud watch history decoded but was not the expected structure; this pull is incomplete.'
                                    if (import.meta.env.DEV) console.warn('[Sync] Watch blob content was not the expected structure; falling back to inner state.')
                                } else {
                                    const deltaEntries = readWatchDeltaEntries(watchDeltasWire)
                                    if (watchDeltasWire && watchDeltasWire.length > 0 && deltaEntries.length !== watchDeltasWire.length) {
                                        watchBlobBroken = true
                                        pullIncomplete = 'Cloud watch history carried an unreadable delta chain; this pull is incomplete.'
                                    } else if (deltaEntries.length > 0) {
                                        const replayed = await applyPulledWatchDeltas(decoded, deltaEntries, responseKey, syncData, async () => {
                                            const current = () => ownership.current()
                                                && get().auth.id === id && get().auth.isAuthenticated
                                            return readSavedWatchScopeHints(ownership.workspace, id, current)
                                        })
                                        fence()
                                        if (!replayed) {
                                            watchBlobBroken = true
                                            pullIncomplete = 'Cloud watch history delta chain did not verify; this pull is incomplete.'
                                        } else {
                                            parsed = JSON.parse(replayed.json) as unknown
                                            // A recovered old chain is not a live delta base: clear the
                                            // chain state so the next eligible save rewrites the cloud
                                            // with a full watch blob on top of this recovered revision.
                                            watchDeltaChain = replayed.recovered ? null : { count: deltaEntries.length, target: replayed.target }
                                            if (replayed.recovered) {
                                                retainedWatch = null
                                                trace('sync', 'pull.watch-delta-recovered', {
                                                    accountId: id, method: replayed.recoveryMethod,
                                                    recoveredScopeCount: replayed.recoveredScopes?.length ?? 0, deltas: deltaEntries.length,
                                                })
                                            }
                                        }
                                    } else {
                                        watchDeltaChain = null
                                    }
                                    if (!watchBlobBroken) secondary = { ...syncData, ...(parsed as Record<string, unknown>) }
                                }
                            } catch (e) {
                                watchBlobBroken = true
                                pullIncomplete = 'Cloud watch history decoded but was not valid JSON; this pull is incomplete.'
                                if (import.meta.env.DEV) console.warn('[Sync] Watch blob content was not valid JSON; falling back to inner state.', e)
                            }
                        }
                    }
                    fence()
                    if (secondary.addons) {
                        const localAddons = Object.keys(useAddonStore.getState().library).length
                        const remoteAddons = Array.isArray(secondary.addons) ? secondary.addons : ((secondary.addons as Record<string, unknown>)?.savedAddons || []) as unknown[]

                        if ((!remoteAddons || remoteAddons.length === 0) && localAddons > 0) {
                            if (import.meta.env.DEV) console.warn(`[Sync] Remote has 0 addons (Safety net triggered). Switching to MERGE + PUSH.`)
                            await useAddonStore.getState().importLibrary(syncData, true, false, true, ownership)
                            requestFollowUpPush()
                        } else if (isLocalNewer) {
                            if (import.meta.env.DEV) console.log("[Sync] Local addons are fresher. Merging & Pushing.")
                            await useAddonStore.getState().importLibrary(syncData, true, false, true, ownership)
                            requestFollowUpPush()
                        } else if (isEqual) {
                            if (import.meta.env.DEV) console.log("[Sync] Addons synchronized. Passive import.")
                            await useAddonStore.getState().importLibrary(syncData, true, true, true, ownership)
                        } else {
                            await useAddonStore.getState().importLibrary(syncData, postConflictPull, true, true, ownership)
                        }
                        await useAddonStore.getState().initialize(ownership)
                    }
                    fence()
                    if (secondary.profiles && Array.isArray(secondary.profiles)) {
                        await useProfileStore.getState().importProfiles(secondary.profiles, ownership)
                    }
                    if (secondary.failover) {
                        const fo = secondary.failover as Record<string, unknown>
                        if (Array.isArray(secondary.failover)) {
                            await useFailoverStore.getState().importRules(secondary.failover, 'merge', true, ownership)
                        } else if (typeof secondary.failover === 'object') {
                            if (fo.rules) await useFailoverStore.getState().importRules(fo.rules, 'merge', true, ownership)
                            if (fo.webhook) {
                                await useFailoverStore.getState().importWebhook(fo.webhook as import('./failoverStore').WebhookConfig, true, ownership)
                            }
                        }
                    }
                    fence()

                    if (secondary.notes && Array.isArray(secondary.notes)) {
                        const { useNotesStore } = await import('@/store/notesStore')
                        await useNotesStore.getState().importNotes(secondary.notes, ownership)
                        fence()
                        syncRuntime.lastPulledNotes = secondary.notes as import('./notesStore').Note[]
                        set({ lastSyncedNotesCount: secondary.notes.length })
                        if (Array.isArray(secondary.notesTrash)) {
                            syncRuntime.lastPulledNotesTrash = secondary.notesTrash
                            await useNotesStore.getState().importTrash(secondary.notesTrash, ownership)
                        }
                    } else if (Array.isArray(secondary.notesTrash)) {
                        syncRuntime.lastPulledNotesTrash = secondary.notesTrash
                        const { useNotesStore } = await import('@/store/notesStore')
                        await useNotesStore.getState().importTrash(secondary.notesTrash, ownership)
                    }
                    fence()
                    if (Array.isArray(secondary.vault)) {
                        const { useVaultStore } = await import('./vaultStore')
                        const pulledVault = (secondary.vault || []) as import('@/types/vault').VaultKey[]
                        const pulledVaultTombstones = (Array.isArray(secondary.vaultTombstones) ? secondary.vaultTombstones : []) as import('./vaultStore').VaultTombstone[]
                        syncRuntime.vaultImportAccount = id
                        syncRuntime.vaultImportWorkspace = ownership.workspace
                        syncRuntime.vaultImportReady = false
                        syncRuntime.vaultCloudKnownEmpty = pulledVault.length === 0 && pulledVaultTombstones.length === 0
                        await useVaultStore.getState().initialize(ownership)
                        // Initialization may return after losing ownership; fence before publishing markers.
                        fence()
                        syncRuntime.lastPulledVaultTombstones = pulledVaultTombstones
                        await useVaultStore.getState().importVault(pulledVault, pulledVaultTombstones, ownership)
                        fence()
                        syncRuntime.vaultImportReady = true
                    } else {
                        pullIncomplete = 'Cloud vault is missing or malformed; a complete pull is required.'
                    }
                    fence()

                    if (secondary.settings) {
                        // Protect unsynced local edits: lastSyncedAt cannot see a setting changed
                        // after a failed push, so "remote newer" must not adopt the cloud value over it.
                        applySyncedSettings(secondary.settings as Record<string, unknown>, !isLocalNewer, { protectLocalEdits: true })
                    }

                    fence()
                    {
                        const { useWatchEventStore } = await import('@/store/watchEventStore')
                        fence()
                        const remoteEvents: Record<string, unknown>[] = Array.isArray(secondary.watchEvents) ? secondary.watchEvents as Record<string, unknown>[] : []
                        const remoteDeleted = (secondary.deletedWatchEvents && typeof secondary.deletedWatchEvents === 'object') ? secondary.deletedWatchEvents as Record<string, number> : {}
                        const merged = await mergeRemoteWatchPull({
                            loadLocal: () => useWatchEventStore.getState().load(),
                            getLocal: () => { const s = useWatchEventStore.getState(); return { events: s.events as unknown as Record<string, unknown>[], deletedEventKeys: s.deletedEventKeys, snapshot: s.snapshot as unknown as Record<string, unknown> } },
                            remoteEvents,
                            remoteDeleted,
                            remoteSnapshot: (secondary.watchSnapshot || {}) as Record<string, unknown>,
                        })
                        fence()
                        // Preserve cloud deletion markers when the deferred watch blob is unreadable.
                        if (!watchBlobBroken) syncRuntime.lastPulledDeletedWatchEvents = remoteDeleted
                        const remoteRollups = (secondary.watchEventRollups && typeof secondary.watchEventRollups === 'object')
                            ? secondary.watchEventRollups as import('@/lib/watch-event-rollups').EventRollups
                            : undefined
                        useWatchEventStore.getState().initialize(merged.events as unknown as import('@/types/activity').WatchEvent[], merged.snapshot as Record<string, Record<string, import('@/types/activity').SnapshotItem>>, merged.deletedEventKeys, remoteRollups)
                        // A pull rewrites the watch inputs: any confirmed digest is stale.
                        retainedWatch = null
                    }

                    fence()
                    if (Array.isArray(secondary.customThemes) && secondary.customThemes.length > 0) {
                        applySyncedSettings({ customThemes: secondary.customThemes }, true, { protectLocalEdits: true })
                    }

                    if (Array.isArray(secondary.discoverFavorites)) {
                        try { localStorage.setItem('aio-discover-favorites', JSON.stringify(secondary.discoverFavorites)) } catch {}
                    }

                    if (secondary.discoverPrefs && typeof secondary.discoverPrefs === 'object') {
                        try { localStorage.setItem('aio-discover-prefs', JSON.stringify(secondary.discoverPrefs)) } catch {}
                    }

                    // Unreadable expected blobs keep the pull incomplete and pushes disabled.
                    if (pullIncomplete) throw new Error(pullIncomplete)
                    if (captureWatchReply && watchBlobWire && watchBlobSalt && watchBlobWire.length <= WATCH_REPLY_MAX_BYTES) {
                        const digest = knownWatch?.blob === watchBlobWire ? knownWatch.digest : await computeHash(watchBlobWire)
                        fence()
                        nextWatchReply = { scope: watchReplyScope, salt: watchBlobSalt, blob: watchBlobWire, digest }
                    }
                    if (projection) {
                        noteLocalSlices = await captureNotePullSlices().catch(() => null)
                        fence()
                    }
                    } // end applySecondarySlices
                    // Deferred hydration controls push trust; a partial restore must never overwrite cloud state.
                    applySecondarySlices()
                        .then(() => {

                            if (avatarIncomplete) return
                            setHydration('ok')
                            hydrationOk = true
                            // Either completion order is valid: auth installation also
                            // calls this gate after the avatar has been decoded.
                            completePull()
                        })
                        .catch(err => {
                            setHydration('failed')
                            trace('sync', 'pull.hydration-failed', { accountId: id, isSilent, error: (err as Error).message })
                            // Superseded work logs nothing into the session that replaced it.
                            if (!pullCurrent()) return
                            console.warn('[Sync] deferred hydration failed:', err)
                            get().addLogEntry({ type: 'pull', status: 'error', message: `Deferred hydration failed: ${(err as Error).message}`, isAuto: isSilent })
                            // The eager path can no longer announce "Data loaded": the user
                            // needs to know the load is partial and syncing is paused. The
                            // push gate below stays closed until a pull fully succeeds.
                            if (!isSilent) {
                                toast({ variant: "destructive", title: "Data Load Incomplete", description: "Some cloud data failed to load and syncing is paused. Your cloud copy is safe - sign in again or press Sync to retry.", href: "/settings" })
                            }
                        })

                    // Identity is upgrade-only on pull: an empty name/avatar in the cloud
                    // (a stale push from another device) can never erase what this device has.
                    const identity = resolveCloudIdentity(syncData, id, get().auth)
                    const restoredName = identity.name
                    // Legacy responses retain upgrade-only avatar handling.
                    let restoredAvatar = identity.avatar
                    {
                        const avatarBlob = avatarBlobWire
                        if (typeof avatarBlob === 'string' && avatarBlob) {
                            const decoded = await decodeSyncBlob(avatarBlob, responseKey)
                            if (decoded !== null) {
                                try {
                                    const parsed = JSON.parse(decoded) as unknown
                                    // An invalid avatar payload leaves the pull incomplete.
                                    if (isValidAvatarPayload(parsed)) restoredAvatar = parsed
                                    else {
                                        avatarIncomplete = 'Cloud avatar blob decoded but was not the expected JSON; this pull is incomplete.'
                                        if (import.meta.env.DEV) console.warn('[Sync] Avatar blob content was not the expected JSON string; keeping local avatar for display.')
                                    }
                                } catch (e) {
                                    avatarIncomplete = 'Cloud avatar blob decoded but was not the expected JSON; this pull is incomplete.'
                                    if (import.meta.env.DEV) console.warn('[Sync] Avatar blob content was not valid JSON; keeping local avatar for display.', e)
                                }
                            } else {
                                avatarIncomplete = 'Cloud avatar could not be decoded (wrong key or corrupt blob); this pull is incomplete.'
                                if (import.meta.env.DEV) console.warn('[Sync] Avatar blob restore failed; keeping local avatar for display.')
                            }
                        }
                    }
                    if (avatarIncomplete) {
                        // Downgrade hydration on avatar failure, even if other slices already finished.
                        if (syncRuntime.hydration?.seq === pullToken) syncRuntime.hydration = { seq: pullToken, id, status: 'failed', kind: 'pull' }
                        if (pullCurrent()) {
                            console.warn('[Sync]', avatarIncomplete)
                            get().addLogEntry({ type: 'pull', status: 'error', message: `Deferred hydration failed: ${avatarIncomplete}`, isAuto: isSilent })
                            // Same contract as a deferred slice failure: warn instead of
                            // letting the earlier login flow imply the load completed.
                            if (!isSilent) {
                                toast({ variant: "destructive", title: "Data Load Incomplete", description: "Your avatar could not be loaded from the cloud and syncing is paused. Your cloud copy is safe - sign in again or press Sync to retry.", href: "/settings" })
                            }
                        }
                    }
                    // Do not reinstall identity after a logout or superseding session.
                    if (!pullCurrent()) return
                    writeIdentityProfile(id, restoredName, restoredAvatar)
                    set({
                        auth: {
                            id,
                            password,
                            name: restoredName,
                            avatar: restoredAvatar,
                            isAuthenticated: true
                        },
                        lastSyncedAt: responseSyncedAt ?? get().lastSyncedAt,
                        lastSyncCheckedAt: new Date().toISOString(),
                        lastSeenVersion: (syncData.lastSeenVersion as string | null) || get().lastSeenVersion,
                        // Push trust requires completed hydration and a readable avatar blob.
                        isInitialSyncCompleted: hydrationOk && !avatarIncomplete,
                        needsReauth: false
                    })
                    authInstalled = true
                    if (hydrationOk && !avatarIncomplete) completePull()
                    // After the set: syncSaltB64 may have just been adopted from the cloud,
                    // and the sync key must be exported under that same salt.
                    await persistSessionCredential()

                    // Heal a salt-less cloud record only with a definitively-correct salt (a freshly
                    // minted one for an empty account). A device-local fallback for a record that has
                    // data is left for a normal sync to push, so a foreign salt can't corrupt the record.
                    if (saltPolicy.backfill) {
                        requestFollowUpPush()
                    }

                    get().addLogEntry({
                        type: 'pull',
                        status: 'success',
                        message: `Fetched cloud state. Decision: ${decision}`,
                        isAuto: isSilent
                    })
                    trace('sync', 'pull.success', { accountId: id, isSilent, decision, timing: Date.now() - pullStart })

                    // The success toast is deferred: it fires from the hydration
                    // completion path above, only after every required slice has
                    // applied, so a partial restore can never read as "Data loaded.".

                    runWhenHydrated(() => {
                        if (!ownership.current() || get().auth.id !== id) return
                        import('@/lib/activity-server').then(async m => {
                            try { await m.pushCredentialsToServer() } catch (e) {
                                const msg = (e as Error).message
                                get().addLogEntry({ type: 'push', status: 'error', message: `Credential push failed: ${msg}`, isAuto: true })
                                console.warn('[Sync] Credential push failed:', e)
                            }
                            m.fetchAndMergeServerEvents().catch(e => {
                                const msg = (e as Error).message
                                get().addLogEntry({ type: 'pull', status: 'error', message: `Server event fetch failed: ${msg}`, isAuto: true })
                                console.warn('[Sync] Server event fetch failed:', e)
                            })
                        }).catch(e => {
                            const msg = (e as Error).message
                            get().addLogEntry({ type: 'push', status: 'error', message: `Activity server import failed: ${msg}`, isAuto: true })
                            console.warn('[Sync] Activity server import failed:', e)
                        })
                    }, { key: `activity-server:${id}` })

                    // App-open: fold in any inbound canonical writes (AIOStreams) that landed
                    // while this client was away, then push if a Hub actually changed. Without
                    // a local change to trigger a push, this is what reflects inbound writes.
                    runWhenHydrated(() => {
                        import('@/store/account/accountCanonical')
                            .then(({ reconcileInboundCanonical }) => {
                                if (ownership.current()) return reconcileInboundCanonical(ownership)
                            })
                            .then(changed => { if (changed && ownership.current()) get().syncToRemote(true) })
                            .catch(() => {})
                    }, { key: `canonical-reconcile:${id}` })

                } catch (e) {
                    // Superseded failures must not retry, roll back, or notify the replacement session.
                    if (!ownership.current()) throw e
                    if ((e as Error & { corruptPayload?: boolean })?.corruptPayload && !syncRuntime.corruptRestoreInFlight) {
                        try {
                            const restoreRes = await resilientFetch(`${apiPath}/sync/${id}/restore`, {
                                method: 'POST',
                                headers: { 'x-sync-password': password ? await deriveSyncToken(password) : await getSyncPasswordHeader({ id, password }) },
                                timeout: 15000,
                            })
                            ownership.assert()
                            if (restoreRes.ok) {
                                trace('sync', 'pull.corrupt-restored', { accountId: id })
                                // Recovery continues this login attempt under the same ownership.
                                syncRuntime.corruptRestoreInFlight = true
                                try {
                                    return await login(id, password, isSilent, bypassGuard, deviceUnlock, { kind: 'recovery', ownership, priorWorkspace })
                                } finally {
                                    syncRuntime.corruptRestoreInFlight = false
                                }
                            }
                        } catch (restoreErr) {
                            if (!ownership.current()) throw restoreErr
                            if (import.meta.env.DEV) console.warn('[Sync] Cloud restore attempt failed:', restoreErr)
                        }
                    }
                    // Restore the prior namespace unless recovery already selected another one.
                    if (getActiveWorkspaceId() === id) setActiveWorkspace(priorWorkspace)
                    const msg = (e as Error).message
                        ; get().addLogEntry({
                            type: 'pull',
                            status: 'error',
                            message: `Pull Failed: ${msg}`,
                            isAuto: isSilent
                        })
                    trace('sync', 'pull.error', { accountId: id, isSilent, error: msg, timing: Date.now() - pullStart })
                    if (!isSilent) {
                        toast({ variant: "destructive", title: "Login Failed", description: msg })
                    }
                    throw e
                } finally {
                    // Always release the flag this pull claimed, even after a mid-pull
                    // session switch; a superseded pull never clears a newer owner.
                    if (releaseSyncFlag(syncClaim)) set({ isSyncing: false })
                }
            },

            logout: async () => {
                // Chain overlapping logouts onto the in-flight cleanup: never
                // overwrite an unfinished pendingLogout, and never start a
                // second cleanup (it would re-capture whatever workspace a
                // fast re-login has since selected and wipe the new session).
                if (syncRuntime.pendingLogout) {
                    try { await syncRuntime.pendingLogout } catch { /* cleanup errors must not stick */ }
                    return
                }
                // Bound to the departing workspace and session generation: a
                // fast re-login awaits this promise, and every async cleanup
                // step re-verifies both before acting.
                const departingWorkspace = getActiveWorkspaceId()
                let departingGen = getSessionGeneration()
                const logoutAccountId = get().auth.id
                let resolvePendingLogout: () => void = () => {}
                const pendingLogoutPromise = new Promise<void>(resolve => { resolvePendingLogout = resolve })
                syncRuntime.pendingLogout = pendingLogoutPromise
                syncRuntime.pendingLogoutWorkspace = departingWorkspace
                syncRuntime.pendingLogoutAccountId = logoutAccountId
                const logoutStillDeparting = () =>
                    getActiveWorkspaceId() === departingWorkspace && getSessionGeneration() === departingGen
                try {
                if (get().auth.isAuthenticated && get().isInitialSyncCompleted) {
                    // An in-flight push IS pushing the latest state; wiping while it runs
                    // races the serializer against the store reset. Wait it out first.
                    const syncDeadline = Date.now() + 20000
                    while (get().isSyncing && Date.now() < syncDeadline) {
                        await new Promise(r => setTimeout(r, 200))
                        if (!logoutStillDeparting()) return
                    }
                    let pushOk: boolean | undefined
                    try {
                        pushOk = await Promise.race([
                            get().syncToRemote(false, false),
                            new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), 20000))
                        ])
                    } catch {}
                    if (!logoutStillDeparting()) return
                    if (pushOk === false || pushOk === undefined) {
                        toast({
                            variant: 'destructive',
                            title: 'Sign-out cancelled',
                            description: 'Your latest data could not be confirmed pushed to the cloud (a sync may still be running), and signing out erases the local copy. Retry in a moment, or export a backup from Settings → Data & Sync first.'
                        })
                        get().addLogEntry({
                            type: 'push',
                            status: 'error',
                            message: 'Sign-out aborted: pre-logout push did not complete (local data preserved).',
                            isAuto: false
                        })
                        return
                    }
                }

                syncRuntime.lastPushedHash = null
                syncRuntime.lastPulledNotes = null
                clearVaultSyncRuntime()
                syncRuntime.serverCanonicalAddonsV2 = null
                resetAccountsHydration()
                // Invalidate in-flight work before resetting session state.
                syncRuntime.pullSeq++
                syncRuntime.adoptedSeq = null
                syncRuntime.hydration = null
                set({ pendingConflictAccountId: null })
                if (syncRuntime.syncDebounceTimer) { clearTimeout(syncRuntime.syncDebounceTimer); syncRuntime.syncDebounceTimer = null }
                syncRuntime.syncDebounceFirstAt = null
                if (syncRuntime.onlineHandler) { window.removeEventListener('online', syncRuntime.onlineHandler); syncRuntime.onlineHandler = null }
                if (syncRuntime.syncBC) { syncRuntime.syncBC.close(); syncRuntime.syncBC = null }
                if (!logoutStillDeparting()) return
                endSessionAuthKey()
                clearSyncCredentialCaches()
                // Our own invalidation above bumps the generation; rebase the
                // fence so only a later bump (a newer session) aborts cleanup.
                departingGen = getSessionGeneration()
                clearSessionCachesOnLogout()
                import('@/lib/device-session').then(({ deactivateDeviceAuth }) => deactivateDeviceAuth()).catch(() => {})
                clearServerAddonReviews()
                import('@/lib/canonical-base').then(({ clearCanonicalBases }) => clearCanonicalBases()).catch(() => {})
                import('@/lib/pmdb-list-publisher').then(({ _invalidateAuthCache }) => _invalidateAuthCache()).catch(() => {})
                import('@/api/hydra-providers').then(({ _clearCanonicalCache }) => _clearCanonicalCache()).catch(() => {})
                set({
                    // Profile (name + avatar) survives sign-out on purpose: the login screen's
                    // Continue strip and avatar are driven from it, like every keep-me-signed-in app.
                    auth: { id: '', password: '', name: get().auth.name, avatar: get().auth.avatar, isAuthenticated: false },
                    syncSaltB64: null,
                    lastSyncedAt: null,
                    lastSyncCheckedAt: null,
                    isSyncing: false,
                    isInitialSyncCompleted: false,
                    lastSyncedCloudEtag: null,
                    lastSyncedNotesCount: null,
                    lastAppliedAccountCount: null,
                    lastSyncedAccountIds: null,
                    lastSyncedAccountIdsEtag: null,
                    lastAppliedAddonCount: null,
                    serverStremioCredentialedAccounts: null,
                    serverCredentialedPlatforms: null,
                    needsReauth: false
                })
                syncRuntime.lastSyncedAccountCount = null
                clearRepublishState()

                if (logoutStillDeparting()) {
                    const { useWatchEventStore } = await import('@/store/watchEventStore')
                    if (!logoutStillDeparting()) return
                    await useWatchEventStore.getState().reset()
                    if (!logoutStillDeparting()) return
                    await wipeAllData()
                    if (!logoutStillDeparting()) return
                    await resetAllStores({ includeSync: false })
                    if (!logoutStillDeparting()) return
                    // Reset note metadata alongside disk state so future imports can restore it.
                    await import('@/store/notesStore').then(({ useNotesStore }) => useNotesStore.getState().resetLocal())
                    if (!logoutStillDeparting()) return

                    setActiveWorkspace(ANON_WORKSPACE_ID)

                    toast({ title: "Logged Out", description: "See you next time." })
                }
                } finally {
                    if (syncRuntime.pendingLogout === pendingLogoutPromise) {
                        syncRuntime.pendingLogout = null
                        syncRuntime.pendingLogoutWorkspace = null
                        syncRuntime.pendingLogoutAccountId = null
                    }
                    resolvePendingLogout()
                }
            },

            syncToRemote: async (isAuto: boolean = false, isDebounced: boolean = false, fullSync: boolean | ReviewSave = false,
                forcePush: boolean = false, fastRetained?: FastRetainedPush, noteEdit?: AccountNoteEdit): Promise<boolean> => {
                const markSender = (name: string) => {
                    if (noteEdit && import.meta.env.DEV) performance.mark(`hillclimb:${name}`)
                }
                markSender('sync-entry')
                const ownership = captureSyncOwnership()
                if (!useAccountStore.getState().hydrated) {
                    await useAccountStore.getState().initialize()
                }
                if (!ownership.current()) return false
                const { auth, serverUrl, isInitialSyncCompleted } = get()
                const forceFull = !!fullSync
                const resolving = typeof fullSync === 'object' ? fullSync : undefined
                const resolvingHub = resolving?.original.id
                const sessionCurrent = () => ownership.current() && get().auth.isAuthenticated && get().auth.id === auth.id
                const pushCurrent = () => sessionCurrent()
                    && (!resolving || reviewAccountCurrent(resolving, useAccountStore.getState().accounts))
                const { isLocked } = useAuthStore.getState()
                // Bug #52: a password-session that refreshed keeps its derived session credential,
                // so pushes resume instead of silently skipping ("no in-session credentials").
                const sessionCred = auth.isAuthenticated ? getSessionSyncCredential(auth.id) : null
                const hasSessionCredentials = !!auth.password || !!sessionCred || (await isDeviceSessionActive())
                if (!ownership.current()) return false
                const syncInProgress = get().isSyncing
                if ((isAuto || isDebounced) && syncInProgress && auth.isAuthenticated && isInitialSyncCompleted && hasSessionCredentials && !isLocked) {
                    queuedAutoPush = { accountId: auth.id, workspace: ownership.workspace }
                    return false
                }
                if (!auth.isAuthenticated || syncInProgress || isLocked || !useAccountStore.getState().hydrated || !hasSessionCredentials || !isInitialSyncCompleted) {
                    const reason = !auth.isAuthenticated ? 'not signed in' : syncInProgress ? 'a sync is in progress' : isLocked ? 'vault is locked' : !hasSessionCredentials ? 'no in-session credentials' : !isInitialSyncCompleted ? 'initial pull still applying' : 'account state not hydrated'
                    // An auto/debounced push rejected by the
                    // locked / no-creds / initial-pull guards records retry state so
                    // unlock/reconnect drains it exactly once. Gated on authenticated
                    // + ownership-current so it is inert under teardown;
                    // never armed for 'not signed in'.
                    if ((isAuto || isDebounced) && auth.isAuthenticated && ownership.current()
                        && (reason === 'vault is locked' || reason === 'no in-session credentials' || reason === 'initial pull still applying')) {
                        syncRuntime.pendingRetry = true
                        syncRuntime.pendingVaultRetry = true
                    }
                    // Credentialless-but-otherwise-operational is the corpse state of the refresh
                    // bug: skipping silently kept it invisible. Raise the re-auth state so the
                    // dashboard banners the stopped sync (live bug #51, part 2).
                    if (!hasSessionCredentials && auth.isAuthenticated && !isLocked && useAccountStore.getState().hydrated && !get().needsReauth) {
                        set({ needsReauth: true })
                        trace('sync', 'push.reauth-required', { accountId: auth.id, isAuto })
                    }
                    if (!isAuto) {
                        get().addLogEntry({ type: 'push', status: 'error', message: `Push skipped: ${reason}.`, isAuto: false })
                        trace('sync', 'push.guard-reject', { accountId: auth.id, reason })
                    }
                    return false
                }

                if (!useAccountStore.getState().hydrated) {
                    if (import.meta.env.DEV) console.log("[Sync] Skipping push: account store not hydrated yet")
                    return false
                }

                // A vault push is safe only after this identity's local vault has
                // unlocked and the last certified pull has finished importing it.
                // A newly registered account is the explicit empty-cloud exception.
                let vaultState = useVaultStore.getState()
                if (vaultState.isLocked && useAuthStore.getState().encryptionKey && !vaultState.error) {
                    await vaultState.initialize(ownership)
                    if (!pushCurrent()) return false
                    vaultState = useVaultStore.getState()
                }
                const vaultIdentityMatches = syncRuntime.vaultImportAccount === auth.id
                    && syncRuntime.vaultImportWorkspace === ownership.workspace
                const vaultReady = !!useAuthStore.getState().encryptionKey
                    && !vaultState.isLocked
                    && !vaultState.loading
                    && !vaultState.error
                    && vaultIdentityMatches
                    && (syncRuntime.vaultImportReady || syncRuntime.vaultCloudKnownEmpty)
                if (!vaultReady) {
                    syncRuntime.pendingRetry = true
                    syncRuntime.pendingVaultRetry = true
                    const reason = vaultState.error
                        ? 'Sync paused: vault could not be unlocked, sign in again'
                        : vaultState.isLocked
                            ? 'Sync paused: vault is locked'
                            : vaultState.loading
                                ? 'Sync paused: vault is still loading'
                                : !vaultIdentityMatches
                                    ? 'Sync paused: vault identity is not current'
                                    : 'Sync paused: vault pull is still applying'
                    get().addLogEntry({ type: 'push', status: 'error', message: `${isAuto ? '' : 'Push skipped: '}${reason}.`, isAuto })
                    trace('sync', 'push.guard-reject', { accountId: auth.id, reason: reason.replace(/^Sync paused: /, '') })
                    return false
                }

                markSender('sync-vault-ready')
                const useWatchEventStore = syncWatchStore ?? await loadSyncWatchStore()
                if (!pushCurrent()) return false
                if (!useWatchEventStore.getState().initialized) {
                    await useWatchEventStore.getState().load()
                    if (!pushCurrent()) return false
                    if (!useWatchEventStore.getState().initialized) {
                        if (isAuto) {
                            if (import.meta.env.DEV) console.log("[Sync] Skipping auto-push: Waiting for watch history hydration")
                            return false
                        }
                        await get().refreshFromCloud()
                        if (!pushCurrent()) return false
                        if (!useWatchEventStore.getState().initialized) {
                            if (!isAuto) get().addLogEntry({ type: 'push', status: 'error', message: 'Push skipped: watch history could not be loaded.', isAuto: false })
                            trace('sync', 'push.guard-reject', { accountId: auth.id, reason: 'watch-store-unhydrated' })
                            return false
                        }
                    }
                }

                // SAFETY LOCK: If we haven't successfully synced FROM the cloud yet,
                // we are NOT allowed to sync TO the cloud. This prevents stale clients
                // from overwriting the source of truth with their old local state.
                if (isAuto && (!isAccountsHydrationComplete() || !isInitialSyncCompleted)) {
                    if (import.meta.env.DEV) console.log("[Sync] Skipping auto-push: Waiting for hydration and initial pull")
                    return false
                }

                const base = savedPrimary
                markSender('sync-watch-ready')
                const editedBefore = primaryPublishEnabled && noteEdit ? noteEdit.before.find(account => account.id === noteEdit.id) : null
                const primaryScope = JSON.stringify([getSyncApiPath(serverUrl), auth.id, ownership.workspace])
                const primarySessionCurrent = () => pushCurrent()
                    && getSyncApiPath(get().serverUrl) === getSyncApiPath(serverUrl)
                const mayPublishPrimary = () => !!base && !!noteEdit
                    && primarySessionCurrent()
                    && base.scope === primaryScope && base.revision === get().lastSyncedCloudEtag
                    && base.salt === get().syncSaltB64 && base.accounts === noteEdit.before
                    && noteEdit.after === useAccountStore.getState().accounts
                    && !get().pendingConflictAccountId && !consumeForceFlag()
                if (primaryPublishEnabled && isAuto && !forceFull && !forcePush && base && noteEdit
                    && editedBefore && editedBefore.note !== noteEdit.note
                    && mayPublishPrimary() && !syncRuntime.pendingRetry && !syncRuntime.pendingVaultRetry
                    && syncRuntime.syncDebounceTimer === null
                    && Date.now() - get().lastActionTimestamp >= SYNC_DEBOUNCE_BASE_MS) {
                    const primaryStarted = Date.now()
                    const primaryClaim = claimSyncFlag()
                    set({ isSyncing: true })
                    markSender('sync-lock-wait')
                    const release = tryAcquireSyncLock() ?? await acquireSyncLock()
                    try {
                        markSender('sync-lock-acquired')
                        const stillCurrent = async () => {
                            markSender('sync-slice-capture-start')
                            const slices = await capturePrimarySlices()
                            markSender('sync-slice-capture-end')
                            return mayPublishPrimary() && sameNotePullSlices(base.slices, slices)
                        }
                        if (await stillCurrent()) {
                            const { deriveSyncEncryptionKey, importSyncKey } = await import('@/lib/crypto')
                            const salt = Uint8Array.from(atob(base.salt), c => c.charCodeAt(0))
                            const key = auth.password ? await deriveSyncEncryptionKey(auth.password, salt)
                                : sessionCred ? await importSyncKey(Uint8Array.from(atob(sessionCred.syncKey), c => c.charCodeAt(0)))
                                    : await getActiveDeviceSyncKey()
                            const receipt = key ? await publishEditedPrimary({
                                apiPath: getSyncApiPath(serverUrl), user: auth.id, token: await getSyncPasswordHeader(auth),
                                key, saved: base, edit: noteEdit, stillCurrent,
                            }) : null
                            if (!primarySessionCurrent()) return false
                            if (receipt) {
                                const current = await stillCurrent().catch(() => false)
                                if (!primarySessionCurrent()) return false
                                if (base.revision !== get().lastSyncedCloudEtag) return false
                                syncRuntime.lastPushedHash = null
                                savedPrimary = current ? { ...base, revision: receipt.revision, payload: receipt.payload, accounts: noteEdit.after } : null
                                if (retainedWatch?.revision === base.revision) retainedWatch = { ...retainedWatch, revision: receipt.revision }
                                set({
                                    lastActionTimestamp: primaryStarted,
                                    lastSyncedCloudEtag: receipt.revision,
                                    lastSyncedAccountIdsEtag: receipt.revision,
                                    lastSyncedAt: readServerSyncTimestamp(receipt.syncedAt) ?? get().lastSyncedAt,
                                })
                                if (current) noteConfirmedPush(ownership.workspace)
                                else queuedAutoPush = { accountId: auth.id, workspace: ownership.workspace }
                                get().addLogEntry({ type: 'push', status: 'success', message: 'Sync successful', isAuto: true })
                                trace('sync', 'push.primary-confirmed', { accountId: auth.id, bytes: receipt.bytes, timing: Date.now() - primaryStarted })
                                notifyBrowserTabs()
                                return true
                            }
                        }
                    } catch {
                        // The existing full push handles auth, conflicts and retry.
                    } finally {
                        release()
                        if (releaseSyncFlag(primaryClaim)) set({ isSyncing: false })
                    }
                    if (!primarySessionCurrent()) return false
                    savedPrimary = null
                    trace('sync', 'push.primary-fallback', { accountId: auth.id })
                }

                // Server Protection: Strict Debounce check for auto-syncs
                // Instead of dropping, we defer the sync so the *last* change always pushes.
                // The window scales with the last measured envelope (SYNC-PERF #3) and the
                // max-wait cap inside armSyncPushDebounce bounds the hold; explicit syncs
                // (isAuto=false) push immediately, unchanged.
                if (isAuto) {
                    const now = Date.now()
                    const { lastActionTimestamp, lastSyncedCloudEtag, syncSaltB64 } = get()
                    const previous = retainedWatch
                    const scope = JSON.stringify([getSyncApiPath(serverUrl), auth.id, ownership.workspace])
                    const corroborated = lastActionTimestamp > 0 && now - lastActionTimestamp >= SYNC_DEBOUNCE_BASE_MS
                        && syncRuntime.syncDebounceFirstAt === null && previous?.scope === scope
                        && previous.salt === syncSaltB64 && previous.revision === lastSyncedCloudEtag
                        && previous.remoteDeleted === syncRuntime.lastPulledDeletedWatchEvents
                        && previous.primaryBytes <= SYNC_IDLE_SMALL_BODY_BYTES
                        && sameWatchInputs(previous.watch, useWatchEventStore.getState().export())
                    const probe = corroborated ? {
                        startedAt: now,
                        originalDeadline: now + pushDebounceDelayMs(syncRuntime.lastPushedEnvelopeBytes, now, null),
                    } : undefined
                    armSyncPushDebounce(syncRuntime, () => {
                        if (pushCurrent()) void get().syncToRemote(false, true, false, false, probe)
                    }, now, lastActionTimestamp, probe && previous ? previous.primaryBytes : syncRuntime.lastPushedEnvelopeBytes)
                    return false
                }

                // Preparation above can yield to another push. Claim the flag
                // only once, and release it even if the review becomes stale.
                if (resolving && (get().isSyncing || !pushCurrent())) return false
                const apiPath = getSyncApiPath(serverUrl)
                let releaseSyncLock: (() => void) | undefined
                let pushStart = Date.now()
                let forceCanonicalRepublish = false

                const syncClaim = claimSyncFlag()
                set({ isSyncing: true, lastActionTimestamp: Date.now() })
                // Scope-local permanent-failure tag, set only
                // at the throw sites below (413, blocked-empty, local size ceiling,
                // non-429 4xx) - never by matching error.message in the catch.
                let failurePermanent = false
                try {
                    // Fold other hubs before exporting. A failed fold remains
                    // best-effort, but lost ownership must stop publication.
                    try {
                        const { reconcileInboundCanonical } = await import('@/store/account/accountCanonical')
                        if (!pushCurrent()) return false
                        await reconcileInboundCanonical(ownership, undefined, { skipAccountId: resolvingHub })
                    } catch (e) { if (import.meta.env.DEV) console.error('[Sync] Inbound canonical reconcile failed:', e) }
                    if (!pushCurrent()) return false
                    releaseSyncLock = await acquireSyncLock()
                    if (!pushCurrent()) return false

                    pushStart = Date.now()
                    trace('sync', 'push.start', { accountId: auth.id, isAuto })
                    const publishAccounts = useAccountStore.getState().accounts
                    const publishSlices = primaryPublishEnabled ? await capturePrimarySlices().catch(() => null) : null
                    const { loadSalt } = await import('@/lib/crypto')
                    ownership.assert()
                    const salt = loadSalt()
                    const saltBase64 = salt ? btoa(String.fromCharCode(...salt)) : undefined

                    const { exportAccountsForSyncWithLocked } = await import('@/store/account/accountImportExport')
                    const reviewedAccounts = resolving ? publishAccounts.map(a => a.id === resolvingHub ? resolving.account : a) : undefined
                    const { data: exportedAccounts, lockedAccounts } = await exportAccountsForSyncWithLocked(reviewedAccounts)
                    ownership.assert()
                    const rawAddons = useAddonStore.getState().exportLibrary(true)
                    const addonCount = Object.keys(useAddonStore.getState().library).length

                    const safeParse = (val: unknown): Record<string, unknown> => {
                        if (!val) return {}
                        if (typeof val === 'object') return val as Record<string, unknown>
                        if (typeof val === 'string') {
                            if ((val as string).includes('[object Object]')) {
                                if (import.meta.env.DEV) console.warn(`[Sync] Discarding corrupted data checking for [object Object]`)
                                return {}
                            }
                            try {
                                return JSON.parse(val as string) as Record<string, unknown>
                            } catch (e) {
                                if (import.meta.env.DEV) console.error(`[Sync] Failed to parse exported data:`, val.substring(0, 50))
                                return {}
                            }
                        }
                        return {}
                    }

                    const accountCount = Array.isArray(exportedAccounts.accounts) ? exportedAccounts.accounts.length : 0
                    const { shouldBlockEmptyAccountPush } = await import('@/lib/sync-guards')
                    ownership.assert()
                    if (shouldBlockEmptyAccountPush({
                        currentAccountCount: accountCount,
                        lastSyncedAccountCount: syncRuntime.lastSyncedAccountCount ?? get().lastSyncedAccountIds?.length ?? get().lastAppliedAccountCount,
                        lastSyncedAccountIds: get().lastSyncedAccountIds,
                        deletedAccountIds: Object.keys(useAccountStore.getState().deletedAccounts),
                        isManualPush: !isAuto && !isDebounced,
                    })) {
                        trace('sync', 'push.blocked-empty-accounts', { accountId: auth.id, lastSyncedAccountCount: syncRuntime.lastSyncedAccountCount })
                        console.warn('[Sync] Blocked automatic push of 0 accounts (data-loss guard, issue #34). If you intentionally deleted all accounts, use a manual sync to force it.')
                        failurePermanent = true
                        throw new Error('Blocked push of 0 accounts: local state contradicts the last synced cloud copy. Restore accounts or trigger a manual sync to force-push.')
                    }
                    if (useVaultStore.getState().isLocked && useAuthStore.getState().encryptionKey) {
                        await useVaultStore.getState().initialize()
                    }
                    ownership.assert()
                    // Merge local tombstones with the last-pulled cloud sets so a stale push
                    // can never wipe another device's deletion and resurrect data
                    const vaultState = useVaultStore.getState()
                    const { mergeTombstones } = await import('./vaultStore')
                    ownership.assert()
                    const mergedVaultTombstones = mergeTombstones(vaultState.tombstones, syncRuntime.lastPulledVaultTombstones ?? [])
                    const vaultTombById = new Map(mergedVaultTombstones.map(t => [t.id, t.deletedAt]))
                    const notesState = (await import('@/store/notesStore')).useNotesStore.getState()
                    ownership.assert()
                    const localNotes = await notesState.getAllNotesWithContent()
                    ownership.assert()
                    const notesBaseline = syncRuntime.lastPulledNotes
                    const notesTrashBaseline = syncRuntime.lastPulledNotesTrash
                    const mergedNotesTrash = mergeNotesTrash(notesState.trash, notesTrashBaseline ?? [])
                    const identityFallback = readIdentityProfile()
                    const identityAvatarFallback = identityFallback.id === auth.id ? identityFallback.avatar : null

                    const watchExport = useWatchEventStore.getState().export()
                    const watchRevision = getWatchRevision()
                    const resetGeneration = watchResetGeneration
                    const remoteDeleted = syncRuntime.lastPulledDeletedWatchEvents
                    const rawAvatarValue = auth.avatar ?? identityAvatarFallback ?? syncRuntime.lastPulledCloudAvatar ?? null
                    // Hard ceiling: an oversized avatar data URI must not ride (or block) the push.
                    const avatarExport = exportAvatarValue(rawAvatarValue)
                    if (avatarExport.dropped) trace('sync', 'push.avatar-ceiling', { accountId: auth.id })
                    const avatarValue = avatarExport.value
                    // Cloud-guard fallback: an empty local store with a known non-empty cloud
                    // set pushes the cloud set, so a wiped device can't erase the cloud notes.
                    const notesToPush = filterNotesByTrash(
                        localNotes.length === 0 && notesBaseline?.length ? notesBaseline : localNotes,
                        mergedNotesTrash,
                    )
                    const state = {
                        ...exportedAccounts,
                        addons: safeParse(rawAddons),
                        failover: {
                            rules: useFailoverStore.getState().rules,
                            webhook: useFailoverStore.getState().webhook
                        },
                        vault: vaultState.keys.filter(k => {
                            const trashedAt = vaultTombById.get(k.id)
                            return !trashedAt || trashedAt < (k.updatedAt || 0)
                        }),
                        vaultTombstones: mergedVaultTombstones,
                        notes: notesToPush,
                        notesTrash: mergedNotesTrash,
                        // Keep writes readable by clients predating deferred blob support.
                        watchEvents: watchExport.events,
                        watchSnapshot: watchExport.snapshot,
                        watchEventRollups: watchExport.rollups,
                        deletedWatchEvents: mergeDeletedEventMaps(watchExport.deletedEvents, remoteDeleted ?? {}),
                        salt: saltBase64,
                        name: auth.name,

                        avatar: avatarValue,
                        lastSeenVersion: get().lastSeenVersion,
                        customThemes: (() => { try { return JSON.parse(localStorage.getItem('aio-custom-themes') || '[]') } catch { return [] } })(),
                        discoverFavorites: (() => { try { return JSON.parse(localStorage.getItem('aio-discover-favorites') || '[]') } catch { return [] } })(),
                        discoverPrefs: (() => { try { return JSON.parse(localStorage.getItem('aio-discover-prefs') || '{}') } catch { return {} } })(),
                        profiles: useProfileStore.getState().profiles,
                        settings: readSyncedSettings(),
                    }
                    // What this push actually sends; an edit after this point must stay unsynced.
                    const sentSettingsValues = snapshotSyncedSettingsValues(state.settings)

                    const { encryptSyncPayload } = await import('@/lib/crypto')
                    ownership.assert()
                    const { syncSaltB64 } = get()
                    const splitSalt = import.meta.env.VITE_HILLCLIMB_RETAINED_WATCH !== '0'
                        && watchExport.events.length >= 2000 ? syncSaltB64 : null
                    const watchDeltaMod = splitSalt ? await import('@/lib/watch-sync-delta') : null
                    const splitInput = splitSalt && watchDeltaMod ? (() => {
                        const { watchEvents, watchSnapshot, watchEventRollups, deletedWatchEvents, ...primary } = state
                        return { primary, watch: { watchEvents, watchSnapshot, watchEventRollups, deletedWatchEvents } }
                    })() : null
                    const { full: serializedPrimary, skipInput, parts: primaryParts, skipParts } = serializeStateForPush(splitInput?.primary ?? state)
                    const snapshotConfirmedThrough = Date.now()
                    const limit = 100 * 1024 * 1024
                    const scope = JSON.stringify([apiPath, auth.id, ownership.workspace])
                    const credentialProof = splitSalt && (auth.password || sessionCred)
                        ? currentCredentialProof()
                        : null
                    const previousWatch = retainedWatch
                    // Build canonical watch JSON at most once, and only when the confirmed
                    // digest cannot be reused: a hit skips both serialization and its hash.
                    let watchJsonNow: string | null = null
                    const watchJsonOf = () => watchJsonNow ??= watchDeltaMod!.canonicalWatchJson(splitInput!.watch)
                    const reuseWatchDigest = !!splitInput && canReuseWatchDigest(previousWatch, {
                        watchRevision,
                        remoteDeleted,
                        scope,
                        salt: splitSalt ?? '',
                        credentialProof,
                        revision: get().lastSyncedCloudEtag,
                        force: forcePush || forceFull || !!resolving,
                        conflict: get().pendingConflictAccountId === auth.id,
                        watchInputsMatch: !!previousWatch && sameWatchInputs(previousWatch.watch, watchExport),
                        nearSizeLimit: !!previousWatch && (serializedPrimary.length + previousWatch.watchJsonLength) * 3 > limit,
                    })
                    const watchChars = reuseWatchDigest ? previousWatch!.watchJsonLength : splitInput ? watchJsonOf().length : 0
                    let watchBytesNow = reuseWatchDigest ? previousWatch!.watchJsonBytes : undefined
                    const watchByteLength = () => watchBytesNow ??= new TextEncoder().encode(watchJsonOf()).length
                    // Joining two JSON objects with a comma drops one interior brace byte.
                    const logicalByteLength = () => {
                        const encoder = new TextEncoder()
                        const primaryBytes = encoder.encode(serializedPrimary).length
                        return splitInput ? primaryBytes + watchByteLength() - 1 : primaryBytes
                    }
                    const maxPayloadBytes = (serializedPrimary.length + watchChars) * 3
                    const payloadBytes = maxPayloadBytes > limit ? logicalByteLength() : 0
                    if (payloadBytes > limit) {
                        const mb = (payloadBytes / 1024 / 1024).toFixed(1)
                        console.error(`[Sync] Payload is ${mb}MB - exceeds safe threshold (100MB). Aborting push.`)
                        failurePermanent = true
                        throw new Error(`Sync payload too large (${mb}MB). Remove some accounts or data.`)
                    }

                    forceCanonicalRepublish = consumeForceFlag()
                    // Skip hash over the normalized state: volatile observation stamps
                    // (accountStates lastSync, rule lastCheck) must not defeat it.
                    const watchDigest = splitInput ? (reuseWatchDigest ? previousWatch!.digest : await computeHash(watchJsonOf())) : null
                    const stateHash = await computeHash(watchDigest ? `split-watch-v1:${watchDigest}:${skipInput}` : skipInput)
                    ownership.assert()
                    const followUpPending = (!!queuedAutoPush && queuedAutoPush.workspace === ownership.workspace
                        && queuedAutoPush.accountId === auth.id)
                        || syncRuntime.syncDebounceTimer !== null || syncRuntime.followUpPushRequested
                    if (!forceCanonicalRepublish && !forceFull && get().pendingConflictAccountId !== auth.id && syncRuntime.lastPushedHash !== null && stateHash === syncRuntime.lastPushedHash) {
                        trace('sync', 'push.skip-unchanged', { accountId: auth.id, isAuto })
                        if (!isAuto && !isDebounced) {
                            get().addLogEntry({ type: 'push', status: 'success', message: 'No local changes to push - checking cloud.', isAuto: false })
                            setTimeout(() => { if (pushCurrent()) get().syncFromRemote(true).catch(() => {}) }, 0)
                        }
                        // The server already confirmed this exact state: any pending-push
                        // marker for this workspace is delivered.
                        if (!followUpPending) noteConfirmedPushThrough(ownership.workspace, snapshotConfirmedThrough)
                        return true
                    }

                    const sectionedEnabled = import.meta.env.VITE_HILLCLIMB_SECTIONED_SYNC !== '0'
                    // Real plaintexts are sealed; skip-normalized hashes only gate change detection.
                    let sectionPlaintextsNow: Record<SectionName, string> | null = null
                    let sectionSkipHashesNow: Record<SectionName, string> | null = null
                    let sectionChangedNow: SectionName[] = []
                    const resolveSectionKey = async (): Promise<CryptoKey | null> => {
                        const saltB64Now = get().syncSaltB64
                        const saltBytes = saltB64Now ? Uint8Array.from(atob(saltB64Now), c => c.charCodeAt(0)) : undefined
                        if (auth.password) {
                            const { deriveSyncEncryptionKey } = await import('@/lib/crypto')
                            return deriveSyncEncryptionKey(auth.password, saltBytes)
                        }
                        if (sessionCred) {
                            const { importSyncKey } = await import('@/lib/crypto')
                            return importSyncKey(Uint8Array.from(atob(sessionCred.syncKey), c => c.charCodeAt(0)))
                        }
                        return getActiveDeviceSyncKey()
                    }
                    if (sectionedEnabled) {
                        sectionPlaintextsNow = sectionPlaintextsFromParts(primaryParts)
                        const skipPlaintexts = sectionPlaintextsFromParts(skipParts)
                        const hashEntries = await Promise.all(SECTION_NAMES.map(async name => [name, await sha256Hex(skipPlaintexts[name])] as const))
                        sectionSkipHashesNow = Object.fromEntries(hashEntries) as Record<SectionName, string>
                        sectionChangedNow = changedSections(sectionSkipHashesNow, syncRuntime.lastSyncedSectionSkipHashes)
                    }
                    const sectionPatchEligible = sectionedEnabled && !splitInput && !forcePush && !forceFull && !resolving
                        && get().pendingConflictAccountId !== auth.id
                        && syncRuntime.serverSupportsSectioned && !!syncRuntime.lastSyncedSectionHashes
                        && !!syncRuntime.lastSyncedSectionCiphertexts && !!get().lastSyncedCloudEtag
                        && sectionChangedNow.length >= 1 && sectionChangedNow.length <= 3
                        && !sectionChangedNow.includes('accounts')
                    if (sectionPatchEligible && sectionPlaintextsNow && sectionSkipHashesNow) {
                        try {
                            const sectionKey = await resolveSectionKey()
                            if (sectionKey) {
                                // Carried sections keep their old hashes, so a rotated key/salt must reseal all.
                                const patchKeyIdentity = await sectionKeyIdentity(
                                    auth.password ? { password: auth.password }
                                        : sessionCred ? { sessionSyncKeyB64: sessionCred.syncKey }
                                        : { deviceKey: sectionKey },
                                    get().syncSaltB64)
                                if (patchKeyIdentity !== syncRuntime.lastSyncedSectionKeyIdentity) throw new Error('Section key changed')
                                ownership.assert()
                                const patches = await sealSections(sectionPlaintextsNow, sectionKey, sectionChangedNow, get().syncSaltB64)
                                const mergedForHashes = { ...syncRuntime.lastSyncedSectionCiphertexts, ...patches }
                                const patchBody = JSON.stringify({
                                    sectionPatches: patches,
                                    sectionHashes: Object.fromEntries(SECTION_NAMES.map(name => [name, mergedForHashes[name]?.hash])),
                                    syncSalt: get().syncSaltB64, baseContentHash: get().lastSyncedCloudEtag,
                                })
                                const patchToken = sessionCred?.token ?? await deriveSyncToken(auth.password)
                                ownership.assert()
                                const patchRes = await resilientFetch(`${apiPath}/sync/${encodeURIComponent(auth.id)}/checkpoint-primary`, {
                                    method: 'POST',
                                    headers: { 'Content-Type': 'application/json', 'x-sync-password': patchToken },
                                    body: patchBody,
                                    timeout: syncUploadTimeoutMs(patchBody.length),
                                    retries: 0,
                                })
                                if (patchRes.ok) {
                                    const receipt = await patchRes.json().catch(() => null) as Record<string, unknown> | null
                                    if (receipt?.success && typeof receipt.contentHash === 'string' && !receipt.conflict) {
                                        const mergedCiphertexts = { ...syncRuntime.lastSyncedSectionCiphertexts }
                                        for (const name of sectionChangedNow) {
                                            const sealed = patches[name]
                                            if (sealed) mergedCiphertexts[name] = sealed
                                        }
                                        if (!ownership.current()) return false
                                        syncRuntime.lastSyncedSectionCiphertexts = mergedCiphertexts as typeof mergedCiphertexts
                                        syncRuntime.lastSyncedSectionKeyIdentity = patchKeyIdentity
                                        syncRuntime.lastSyncedSectionHashes = Object.fromEntries(SECTION_NAMES.map(name => [name, mergedCiphertexts[name]?.hash])) as Record<string, string>
                                        syncRuntime.lastSyncedSectionSkipHashes = sectionSkipHashesNow
                                        syncRuntime.lastPushedHash = stateHash
                                        markSyncedSettingsPushed(sentSettingsValues)
                                        if (syncRuntime.lastPulledNotes === notesBaseline && syncRuntime.lastPulledNotesTrash === notesTrashBaseline) {
                                            syncRuntime.lastPulledNotes = notesToPush
                                            syncRuntime.lastPulledNotesTrash = mergedNotesTrash
                                        }
                                        savedPrimary = null
                                        if (retainedWatch && retainedWatch.revision === get().lastSyncedCloudEtag) {
                                            retainedWatch = { ...retainedWatch, revision: receipt.contentHash as string }
                                        }
                                        set({
                                            lastSyncedCloudEtag: receipt.contentHash as string,
                                            lastSyncedAccountIdsEtag: receipt.contentHash as string,
                                            lastSyncedAt: readServerSyncTimestamp(receipt.syncedAt as string) ?? get().lastSyncedAt,
                                            lastAppliedAccountCount: accountCount, lastAppliedAddonCount: addonCount, lastSyncedNotesCount: notesToPush.length,
                                        })
                                        syncRuntime.pendingRetry = false
                                        syncRuntime.pendingVaultRetry = false
                                        if (!followUpPending) noteConfirmedPushThrough(ownership.workspace, snapshotConfirmedThrough)
                                        get().addLogEntry({ type: 'push', status: 'success', message: 'Sync successful', isAuto })
                                        trace('sync', 'push.sectioned-patch', { accountId: auth.id, sections: sectionChangedNow.join(','), bytes: patchBody.length, timing: Date.now() - pushStart })
                                        notifyBrowserTabs()
                                        return true
                                    }
                                }
                            }
                        } catch {
                            // Fall through to the full push below.
                        }
                        if (!pushCurrent()) return false
                    }

                    const syncedAt = new Date().toISOString()
                    const syncedAtJson = JSON.stringify(syncedAt)
                    const stampFullState = (json: string) => json === '{}'
                        ? `{"syncedAt":${syncedAtJson}}`
                        : `${json.slice(0, -1)},"syncedAt":${syncedAtJson}}`

                    const syncSalt = syncSaltB64 ? Uint8Array.from(atob(syncSaltB64), c => c.charCodeAt(0)) : undefined
                    const seal = async (payload: string) => {
                        let compressed = false
                        if (payload.length > 51200) {
                            try {
                                payload = await compressSyncPayload(payload)
                                compressed = true
                            } catch {}
                        }
                        if (auth.password) {
                            return { data: await encryptSyncPayload(payload, auth.password, syncSalt), compressed }
                        }
                        const { importSyncKey, encryptSyncPayloadWithKey } = await import('@/lib/crypto')
                        const key = sessionCred
                            ? await importSyncKey(Uint8Array.from(atob(sessionCred.syncKey), c => c.charCodeAt(0)))
                            : await getActiveDeviceSyncKey()
                        if (!key) throw new Error('Remembered session lost its sync key. Sign in again.')
                        return { data: await encryptSyncPayloadWithKey(payload, key), compressed }
                    }
                    let splitWatch: { digest: string; body: { watchBlob: string } | { retainWatchBlob: true } | { watchDelta: WatchDeltaEntry } } | null = null
                    let sectionedFull: { hashes: Record<SectionName, string>; skipHashes: Record<SectionName, string>; sections: Record<SectionName, { ct: string; hash: string; compressed?: boolean }>; seeding: boolean; keyIdentity: string } | null = null
                    let reuseEncrypted: { data: string; compressed: boolean } | null = null
                    let pushReuseDisabled = false
                    let encrypted: { data: string; compressed: boolean }
                    // Split-watch primaries exclude watch keys, so their watch section
                    // seals as {} and the watch blob rides beside the envelope instead.
                    const buildSectionedPrimary = async () => {
                        const plaintexts = sectionPlaintextsNow ?? sectionPlaintexts(splitInput?.primary ?? state)
                        let skipHashes = sectionSkipHashesNow
                        if (!skipHashes) {
                            const skipPlaintexts = sectionPlaintexts(normalizeStateForSkipHash(splitInput?.primary ?? state))
                            skipHashes = Object.fromEntries(await Promise.all(SECTION_NAMES.map(async name => [name, await sha256Hex(skipPlaintexts[name])] as const))) as Record<SectionName, string>
                        }
                        const sectionKey = await resolveSectionKey()
                        if (!sectionKey) throw new Error('Remembered session lost its sync key. Sign in again.')
                        ownership.assert()
                        // Cached ciphertext is reusable only under the key/salt identity that sealed it.
                        const keyIdentity = await sectionKeyIdentity(
                            auth.password ? { password: auth.password }
                                : sessionCred ? { sessionSyncKeyB64: sessionCred.syncKey }
                                : { deviceKey: sectionKey },
                            get().syncSaltB64)
                        ownership.assert()
                        const cachedSections = syncRuntime.lastSyncedSectionCiphertexts
                        const reuseCachedSections = !!cachedSections
                            && syncRuntime.lastSyncedSectionKeyIdentity === keyIdentity
                        const toSeal = !reuseCachedSections ? [...SECTION_NAMES]
                            : SECTION_NAMES.filter(name => skipHashes[name] !== syncRuntime.lastSyncedSectionSkipHashes?.[name]
                                || !cachedSections?.[name])
                        const sealedNow = await sealSections(plaintexts, sectionKey, toSeal, get().syncSaltB64)
                        const sectionsOut = Object.fromEntries(SECTION_NAMES.map(name => [name,
                            toSeal.includes(name) ? sealedNow[name] : cachedSections![name]])) as Record<SectionName, { ct: string; hash: string; compressed?: boolean }>
                        const hashes = Object.fromEntries(SECTION_NAMES.map(name => [name, sectionsOut[name].hash])) as Record<SectionName, string>
                        // Opt-in reuse: only under the identity that sealed the
                        // certified cache, and only when the server is known sectioned.
                        let reuseEncrypted: { data: string; compressed: boolean } | null = null
                        if (syncRuntime.serverSupportsSectioned && reuseCachedSections) {
                            const reuseEnv = buildSectionReuseEnvelope(sectionsOut, syncRuntime.lastSyncedSectionHashes)
                            if (reuseEnv) reuseEncrypted = { data: JSON.stringify(reuseEnv), compressed: false }
                        }
                        return {
                            encrypted: { data: JSON.stringify({ v: 3, format: 'sectioned', sections: sectionsOut }), compressed: false },
                            reuseEncrypted,
                            full: { hashes, skipHashes, sections: sectionsOut, seeding: !syncRuntime.serverSupportsSectioned, keyIdentity },
                        }
                    }
                    if (splitInput && watchDigest) {
                        const previous = previousWatch
                        const baseUsable = !forcePush && !!credentialProof && !!previous
                            && previous.credentialProof === credentialProof
                            && previous.scope === scope && previous.salt === splitSalt
                            && previous.revision === get().lastSyncedCloudEtag
                        const reuse = baseUsable && previous.digest === watchDigest
                        if (sectionedEnabled) {
                            const built = await buildSectionedPrimary()
                            sectionedFull = built.full
                            reuseEncrypted = built.reuseEncrypted
                            encrypted = built.encrypted
                        } else {
                            encrypted = await seal(stampFullState(serializedPrimary))
                        }
                        if (reuse) {
                            splitWatch = { digest: watchDigest, body: { retainWatchBlob: true } }
                        } else {
                            if (baseUsable && previous
                                && (watchDeltaChain ? watchDeltaChain.target === previous.digest : true)
                                && (watchDeltaChain?.count ?? 0) < WATCH_DELTA_CLIENT_MAX_ENTRIES) {
                                const patch = watchDeltaMod?.encodeWatchDelta(previous.canonicalWatch, splitInput.watch) ?? null
                                if (patch) {
                                    const deltaJson = JSON.stringify({ ...patch, base: previous.digest, target: watchDigest })
                                    if (deltaJson.length <= WATCH_DELTA_CLIENT_MAX_BYTES && deltaJson.length * 4 < watchJsonOf().length) {
                                        const sealedDelta = await seal(deltaJson)
                                        splitWatch = { digest: watchDigest, body: { watchDelta: { base: previous.digest, target: watchDigest, blob: sealedDelta.data } } }
                                    }
                                }
                            }
                            if (!splitWatch) splitWatch = { digest: watchDigest, body: { watchBlob: (await seal(watchJsonOf())).data } }
                        }
                    } else if (sectionedEnabled) {
                        const built = await buildSectionedPrimary()
                        sectionedFull = built.full
                        reuseEncrypted = built.reuseEncrypted
                        encrypted = built.encrypted
                    } else {
                        encrypted = await seal(stampFullState(serializedPrimary))
                    }

                    // Publish the saved hub list for EVERY account. The server treats
                    // the stored row as the authority, so withholding a Stremio-credentialed
                    // hub (the old rule) left that row stale and let it override the list
                    // the user actually saved - for a mixed Stremio+native account and for a
                    // pure Stremio one alike. A provider missing a pending addition is not
                    // evidence of a deletion; the route keeps its empty-list shrink guard.
                    const { isFoldedHub, clearFoldedHub } = await import('@/lib/folded-hubs')
                    ownership.assert()
                    const emptiedHubs: string[] = []
                    const canonicalPayload = (reviewedAccounts ?? useAccountStore.getState().accounts).reduce<Record<string, AddonDescriptor[]>>((map, a) => {
                        if (getServerAddonReview(a.id) && a.id !== resolvingHub) return map
                        map[a.id] = a.addons || []
                        if (map[a.id].length === 0 && (a.id === resolvingHub || isFoldedHub(a.id))) emptiedHubs.push(a.id)
                        return map
                    }, {})
                    // Per-hub revision this device last saw confirmed by the server. The
                    // route rejects a write whose stored hub moved (another device, or a
                    // Hydra save). An empty map distinguishes an incomplete first
                    // read from a legacy client that does not track revisions.
                    // One base read shared by the lookups below.
                    const canonicalBaseView = openCanonicalBaseView()
                    const canonicalBaseVersions = Object.keys(canonicalPayload).reduce<Record<string, string>>((map, accountId) => {
                        const hash = resolving && accountId === resolvingHub ? resolving.review.hash : canonicalBaseView.hash(accountId)
                        if (hash) map[accountId] = hash
                        return map
                    }, {})
                    const destinationPolicies = (reviewedAccounts ?? useAccountStore.getState().accounts).reduce<Record<string, Record<string, NonNullable<AddonDescriptor['destinations']>>>>((map, a) => {
                        if (getServerAddonReview(a.id) && a.id !== resolvingHub) return map
                        const policy: Record<string, NonNullable<AddonDescriptor['destinations']>> = {}
                        for (const addon of a.addons || []) {
                            const url = normalizeAddonUrl(addon?.transportUrl || '').toLowerCase()
                            if (url && addon?.destinations) policy[url] = addon.destinations
                        }
                        map[a.id] = policy
                        return map
                    }, {})

                    // Omit hubs whose addons still equal the server-confirmed base:
                    // the server only writes submitted hubs, so omission preserves them.
                    if (!resolving && !forceCanonicalRepublish && !forceFull) {
                        for (const hubId of Object.keys(canonicalPayload)) {
                            if (getServerAddonReview(hubId)) continue
                            if (canonicalBaseView.hash(hubId) && canonicalBaseView.addonsEqual(hubId, canonicalPayload[hubId])) {
                                delete canonicalPayload[hubId]
                                delete destinationPolicies[hubId]
                                delete canonicalBaseVersions[hubId]
                            }
                        }
                        for (let i = emptiedHubs.length - 1; i >= 0; i--) {
                            if (!(emptiedHubs[i] in canonicalPayload) && canonicalBaseView.hash(emptiedHubs[i])) emptiedHubs.splice(i, 1)
                        }
                    }

                    const syncToken = sessionCred?.token ?? await deriveSyncToken(auth.password)
                    ownership.assert()
                    const hasCanonicalEntries = Object.keys(canonicalPayload).length > 0
                    const canonicalV2Scope = capability.canonicalV2Scope(apiPath, auth.id)
                    if (hasCanonicalEntries && capability.canonicalV2Decision(syncRuntime.serverCanonicalAddonsV2, canonicalV2Scope, Date.now()) === 'probe') {
                        const probe = await probeServerCanonicalAddonsV2(apiPath)
                        ownership.assert()
                        syncRuntime.serverCanonicalAddonsV2 = capability.latchAfterProbe(syncRuntime.serverCanonicalAddonsV2, canonicalV2Scope, probe, Date.now())
                    }
                    const useCanonicalV2 = hasCanonicalEntries && capability.canonicalV2Decision(syncRuntime.serverCanonicalAddonsV2, canonicalV2Scope, Date.now()) === 'v2'
                    const buildPushBody = async (canonicalV2: boolean, revision: { baseContentHash?: string; syncedAt?: string | null; contentHint?: string }) => JSON.stringify({
                        ...(!pushReuseDisabled && reuseEncrypted ? reuseEncrypted : encrypted),
                        ...splitWatch?.body,
                        isEncrypted: true,
                        syncSalt: syncSaltB64,
                        syncedAt: revision.syncedAt,
                        baseContentHash: revision.baseContentHash,
                        force: forcePush,
                        // Hash of the logical state (pre-syncedAt); lets the server skip the
                        // archive/rewrite/apiKeys churn when the content is byte-identical
                        // to what it already holds, since the envelope hash is IV-random.
                        contentHint: revision.contentHint,
                        apiKeys: useAccountStore.getState().accounts.reduce<Record<string, string>>((map, a) => {
                            if (a.apiKey) map[a.id] = a.apiKey
                            return map
                        }, {}),
                        // The deduplicated, deflated form travels only when the server
                        // advertised support; the legacy inline field is byte-identical
                        // to what older servers and rolled-back tabs have always sent.
                        ...(canonicalV2
                            ? { canonicalAddonsV2: { version: 2, compressed: true, data: await compressSyncPayload(JSON.stringify(dedupeCanonicalAddons(canonicalPayload))) } }
                            : { canonicalAddons: canonicalPayload }),
                        canonicalBaseVersions,
                        ...(resolving ? { canonicalReview: { accountId: resolvingHub, id: resolving.review.id } } : {}),
                        destinationPolicies,
                        emptiedHubs,
                    })
                    const sendPush = async (pushBody: string): Promise<Record<string, unknown> | null> => {
                        if (!pushCurrent()) return null
                        // Capture the rejected-credential fence before dispatch so a
                        // delayed push 401 can only ever clean up this push's device.
                        const pushFence = { generation: getSessionGeneration(), workspace: ownership.workspace, accountId: auth.id }
                        let pushDeviceId = ''
                        try {
                            const ds = await import('@/lib/device-session')
                            pushDeviceId = ds.getActiveDeviceId() ?? ''
                        } catch {}
                        if (!pushCurrent()) return null
                        // Size the debounce for a full upload unless the retained write is corroborated.
                        const omittedWatchBytes = splitWatch && 'retainWatchBlob' in splitWatch.body
                            ? retainedWatch?.watchBytes ?? 0 : 0
                        syncRuntime.lastPushedEnvelopeBytes = pushBody.length + omittedWatchBytes
                        const res = await resilientFetch(`${apiPath}/sync/${auth.id}${splitWatch ? '/retained-watch' : ''}`, {
                            method: 'POST',
                            headers: {
                                'Content-Type': 'application/json',
                                'x-sync-password': syncToken,
                                ...(publishSlices && serializedPrimary.length <= PRIMARY_CACHE_LIMIT
                                    && !lockedAccounts.length && !forcePush && !forceFull ? { 'x-sync-capture-primary': '1' } : {}),
                            },
                            body: pushBody,
                            // Multi-MB envelopes need minutes, not the 10 s default, on a slow uplink.
                            timeout: syncUploadTimeoutMs(pushBody.length),
                            shouldRetry: pushCurrent,
                        })
                        if (!pushCurrent()) return null
                        if (splitWatch && res.status === 404) return { splitWatchUnavailable: true }

                        if (res.status === 401) {
                            // Dead-device cleanup is the same generation-scoped operation
                            // as the pull path: remove only the rejected remembered
                            // credential and ask for in-place re-auth, retaining local
                            // data and the signed-in session instead of signing out.
                            if (ownership.current() && pushCurrent()) {
                                // Run the generation fenced cleanup first: clearing the
                                // session credential bumps the generation, which would
                                // make this push's own fence stale before cleanup ran.
                                try {
                                    const { handleRejectedDeviceCredential } = await import('@/lib/device-session')
                                    await handleRejectedDeviceCredential({ accountUUID: auth.id, deviceId: pushDeviceId }, pushFence)
                                } catch {}
                                if (pushFence.generation === getSessionGeneration()) {
                                    clearSyncCredentialCaches()
                                    set({ needsReauth: true })
                                }
                            }
                            throw new Error('Sync session expired')
                        }

                        if (res.status === 413) {
                            failurePermanent = true
                            throw new Error('Sync data was too large for the server to accept (413). If AIOManager sits behind nginx, raise client_max_body_size in its config. Your data is safe locally and will push once the limit is raised.')
                        }

                        if (!res.ok) {
                            const errorData = await res.text().then(t => { try { return JSON.parse(t) } catch { return {} } }).catch(() => ({}))
                            // Only a genuine delta-chain rejection (the server's
                            // watchDeltaRejected/code flag, or a 400) falls back to
                            // a full snapshot. A bare 409 (e.g. "no watch snapshot
                            // to retain" for a deleted account) must NOT retry as a
                            // full push: that would resurrect the server row.
                            if (!pushReuseDisabled && reuseEncrypted && res.status === 409
                                && (errorData.code === 'MISSING_SECTIONS' || errorData.error === 'missing_sections')) {
                                return { missingSections: true }
                            }
                            const genuineDeltaRejection = errorData.watchDeltaRejected === true
                                || (typeof errorData.code === 'string' && errorData.code.startsWith('watch-delta-'))
                            if (splitWatch && 'watchDelta' in splitWatch.body
                                && (genuineDeltaRejection || res.status === 400)) {
                                return { watchDeltaRejected: true }
                            }
                            if (res.status >= 400 && res.status < 500 && res.status !== 429) failurePermanent = true
                            throw new Error(errorData.message || `Server Error: ${res.status}`)
                        }

                        const parsed = await res.text().then(t => { try { return JSON.parse(t) } catch { return {} } })
                        if (!pushCurrent()) return null
                        return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {}
                    }

                    const revision = {
                        syncedAt: get().lastSyncedAt,
                        baseContentHash: get().lastSyncedCloudEtag ?? undefined,
                        contentHint: (forceCanonicalRepublish || forceFull || sectionedFull?.seeding) ? undefined : stateHash,
                    }
                    const restoreOriginalPacing = (probe: FastRetainedPush) => {
                        if (!pushCurrent()) return
                        syncRuntime.syncDebounceFirstAt = probe.startedAt
                        syncRuntime.syncDebounceTimer = setTimeout(() => {
                            syncRuntime.syncDebounceTimer = null
                            syncRuntime.syncDebounceFirstAt = null
                            if (pushCurrent()) void get().syncToRemote(false, true)
                        }, Math.max(0, probe.originalDeadline - Date.now()))
                    }
                    let pushBody = await buildPushBody(useCanonicalV2, revision)
                    if (fastRetained && !(splitWatch && 'retainWatchBlob' in splitWatch.body
                        && new TextEncoder().encode(pushBody).byteLength <= SYNC_IDLE_SMALL_BODY_BYTES)) {
                        // Preserve the original pacing if an intervening edit invalidated our estimate.
                        restoreOriginalPacing(fastRetained)
                        return false
                    }
                    let resData = await sendPush(pushBody)
                    if (resData?.missingSections === true && reuseEncrypted && !pushReuseDisabled) {
                        // Fail-closed reuse rejection: one transparent full retry.
                        pushReuseDisabled = true
                        trace('sync', 'push.section-reuse-missing-retry', { accountId: auth.id })
                        pushBody = await buildPushBody(useCanonicalV2, revision)
                        resData = await sendPush(pushBody)
                    }
                    if (resData?.splitWatchUnavailable === true) {
                        splitWatch = null
                        sectionedFull = null
                        reuseEncrypted = null
                        pushReuseDisabled = true
                        retainedWatch = null
                        if (fastRetained) {
                            restoreOriginalPacing(fastRetained)
                            return false
                        }
                        const fallback = serializeStateForPush(state)
                        revision.contentHint = (forceCanonicalRepublish || forceFull)
                            ? undefined : await computeHash(fallback.skipInput)
                        encrypted = await seal(stampFullState(fallback.full))
                        pushBody = await buildPushBody(useCanonicalV2, revision)
                        resData = await sendPush(pushBody)
                    }
                    if (!resData) return false
                    if (resData.watchDeltaRejected === true && splitInput && watchDigest) {
                        // Fall back to a full watch snapshot for THIS push only: a
                        // full blob resets the server chain, so deltas stay enabled
                        // for subsequent edits (a chain-full rejection is benign).
                        splitWatch = { digest: watchDigest, body: { watchBlob: (await seal(watchJsonOf())).data } }
                        pushBody = await buildPushBody(useCanonicalV2, revision)
                        resData = await sendPush(pushBody)
                        if (!resData) return false
                    }
                    if (capability.canonicalV2PushOutcome(useCanonicalV2, resData) === 'retry-legacy') {
                        // The blob landed but the server ignored the V2 canonical field (a
                        // rollback or a server that predates the acknowledgment). Hold
                        // legacy-only for this scope and resend inline on top of the blob
                        // it just stored, without the content hint so the unchanged-content
                        // skip cannot suppress the canonical write.
                        syncRuntime.serverCanonicalAddonsV2 = capability.latchAfterMissingAck(canonicalV2Scope, Date.now())
                        trace('sync', 'push.canonical-v2-unacknowledged', { accountId: auth.id })
                        resData = await sendPush(await buildPushBody(false, {
                            syncedAt: typeof resData.syncedAt === 'string' ? resData.syncedAt : get().lastSyncedAt,
                            baseContentHash: typeof resData.contentHash === 'string' ? resData.contentHash : get().lastSyncedCloudEtag ?? undefined,
                        }))
                        if (!resData) return false
                    }

                    if (resData.conflict) {
                        if (import.meta.env.DEV) console.log('[Sync] Server reported conflict. Triggering pull.')
                        set({ pendingConflictAccountId: auth.id })
                        import('@/hooks/use-toast').then(({ toast }) => {
                            if (!pushCurrent()) return
                            toast({
                                id: 'cloud-changed',
                                variant: 'warning',
                                title: 'Cloud changed',
                                description: 'The cloud copy changed before this save completed. Pulling the latest state and preserving your unsaved changes.',
                            })
                        }).catch(() => {})
                        // Release this push's lock before starting its conflict refresh.
                        setTimeout(() => {
                            if (!pushCurrent()) return
                            get().refreshFromCloud().catch(e => { if (import.meta.env.DEV) console.error(e) })
                        }, 0)
                        return false
                    }

                    // Recheck push ownership after loading completion helpers.
                    const canonicalBase = await import('@/lib/canonical-base').catch(() => null)
                    if (!pushCurrent()) return false
                    const canonicalReceipts = resData.canonical
                    if (resolving) {
                        const receipt = (canonicalReceipts as Record<string, unknown> | undefined)?.[resolving.original.id]
                        if (resData.canonicalReviewResolved !== resolving.review.id || (receipt !== 'applied' && receipt !== 'unchanged')) {
                            throw new Error('The server did not confirm the addon review.')
                        }
                    }
                    syncRuntime.lastSyncedAccountCount = accountCount
                    // The pushed settings are the cloud copy now: local edits stop counting as unsynced.
                    markSyncedSettingsPushed(sentSettingsValues)
                    // Advance confirmed notes unless a purge changed the fallback during this push.
                    if (syncRuntime.lastPulledNotes === notesBaseline && syncRuntime.lastPulledNotesTrash === notesTrashBaseline) {
                        syncRuntime.lastPulledNotes = notesToPush
                        syncRuntime.lastPulledNotesTrash = mergedNotesTrash
                    }
                    set({
                        lastSyncedAccountIds: (exportedAccounts.accounts as { id: string }[]).map(a => a.id),
                        lastSyncedAccountIdsEtag: typeof resData.contentHash === 'string' ? resData.contentHash : null,
                    })
                    if (typeof resData.contentHash === 'string') {
                        set({ lastSyncedCloudEtag: resData.contentHash })
                        // A response sent before Clear Activity must not restore the old watch data.
                        if (resetGeneration === watchResetGeneration && splitWatch && splitInput && splitSalt && credentialProof && resData.skipped !== true) {
                            const sentWatchBytes = 'watchBlob' in splitWatch.body ? splitWatch.body.watchBlob.length
                                : 'watchDelta' in splitWatch.body ? splitWatch.body.watchDelta.blob.length : 0
                            retainedWatch = {
                                scope, salt: splitSalt, revision: resData.contentHash, digest: splitWatch.digest,
                                credentialProof, watch: watchExport, canonicalWatch: splitInput.watch, remoteDeleted,
                                primaryBytes: pushBody.length - sentWatchBytes,
                                watchBytes: sentWatchBytes || retainedWatch?.watchBytes || 0,
                                watchRevision, watchJsonLength: watchChars, watchJsonBytes: watchByteLength(),
                            }
                            if ('watchDelta' in splitWatch.body) {
                                watchDeltaChain = { count: (watchDeltaChain?.count ?? 0) + 1, target: splitWatch.digest }
                            } else if ('watchBlob' in splitWatch.body) {
                                watchDeltaChain = null
                            }
                        } else if (resetGeneration === watchResetGeneration && splitWatch && splitInput && retainedWatch && resData.skipped === true) {
                            // The logical state was already stored: the chain head already
                            // equals this target, so do not count a delta that never landed.
                            retainedWatch = {
                                ...retainedWatch, digest: splitWatch.digest, watch: watchExport, canonicalWatch: splitInput.watch,
                                remoteDeleted, watchRevision, watchJsonLength: watchChars, watchJsonBytes: watchByteLength(),
                            }
                        }
                    }
                    adoptPushResponseCredentials(forceCanonicalRepublish, resData.serverStremioCredentialedAccounts, resData.serverCredentialedPlatforms)
                    for (const hubId of emptiedHubs) clearFoldedHub(hubId)

                    // Credential auto-heal: the response's serverStremioCredentialedAccounts
                    // is the authoritative server-side credential set. Uploading only when an
                    // account with a client-side Stremio key is missing from it keeps healed
                    // steady-state pushes free of the extra round trip.
                    const serverCredentialedIds = Array.isArray(resData.serverStremioCredentialedAccounts)
                        ? resData.serverStremioCredentialedAccounts as string[]
                        : null
                    const serverPlatforms = resData.serverCredentialedPlatforms && typeof resData.serverCredentialedPlatforms === 'object' && !Array.isArray(resData.serverCredentialedPlatforms)
                        ? resData.serverCredentialedPlatforms as Record<string, string[]>
                        : null
                    const healAccounts = useAccountStore.getState().accounts.map(a => ({
                        id: a.id,
                        hasClientStremioKey: !!getStremioAuthKey(a),
                        clientPlatforms: clientCredentialPlatforms(a),
                        nativeUploads: nativeCredentialUploads(a),
                    }))
                    if (needsCredentialHeal(serverCredentialedIds, healAccounts, serverPlatforms)) {
                        // Same missing set as the last attempt (e.g. rows owned by another
                        // workspace that will never appear here): do not hammer the server.
                        const healSignature = `${getActiveWorkspaceId()}\u0001${credentialHealSignature(serverCredentialedIds, serverPlatforms, healAccounts) ?? ''}`
                        if (healSignature !== syncRuntime.lastCredentialHealSignature) {
                            syncRuntime.lastCredentialHealSignature = healSignature
                            healMissingCredentials(serverCredentialedIds, serverPlatforms, healAccounts, {
                                stremio: () => import('@/lib/activity-server').then(m => m.syncCredentialsToServer()),
                                native: async (accountId, entry) => {
                                    const { storeConnectionCredential } = await import('@/api/hydra-providers')
                                    await storeConnectionCredential(accountId, entry.connectionId, entry.bundle, entry.credentialType, entry.generation, { createOnly: true })
                                },
                            }).then(async outcome => {
                                if (!pushCurrent() || outcome.nativeUploaded.length === 0) return
                                const { fetchCanonical } = await import('@/api/hydra-providers')
                                const refreshed = await fetchCanonical(false, true).catch(() => null)
                                if (!pushCurrent() || !refreshed?.serverCredentialedPlatforms) return
                                useSyncStore.setState({ serverCredentialedPlatforms: refreshed.serverCredentialedPlatforms })
                            }).catch(() => {
                                if (syncRuntime.lastCredentialHealSignature === healSignature) {
                                    syncRuntime.lastCredentialHealSignature = null
                                }
                            })
                        }
                    } else {
                        syncRuntime.lastCredentialHealSignature = null
                    }

                    // Advance the merge base only on a confirmed push: base is what the server
                    // confirmed, never what we sent. A rejected hub keeps it and retries via a forced push.
                    let rejectedHubs: string[] = []
                    if (canonicalBase) {
                        // Server-reported per-hub stored-plaintext hashes ride the base so
                        // the next reconcile can skip hubs the server still holds exactly
                        // as pushed.
                        const canonicalVersions = resData.canonicalVersions && typeof resData.canonicalVersions === 'object'
                            ? resData.canonicalVersions as Record<string, unknown>
                            : null
                        const canonicalEntries: Record<string, import('@/lib/canonical-base').CanonicalBaseEntry> = {}
                        for (const [hubId, addons] of Object.entries(canonicalPayload)) {
                            const hash = canonicalVersions?.[hubId]
                            canonicalEntries[hubId] = typeof hash === 'string' && hash ? { addons, hash } : { addons }
                        }
                        canonicalBase.setCanonicalBases(canonicalBase.confirmedCanonicalEntries(canonicalEntries, canonicalReceipts))
                        rejectedHubs = canonicalBase.rejectedCanonicalEntries(canonicalEntries, canonicalReceipts)
                    }
                    if (rejectedHubs.length > 0) trace('sync', 'push.canonical-rejected', { accountId: auth.id, hubs: rejectedHubs.join(',') })
                    // A rejected canonical hub is not certified: keep the previous hash and
                    // force the next push past the skip gate so the canonical write retries.
                    if (sectionedFull && ownership.current()) {
                        syncRuntime.lastSyncedSectionHashes = sectionedFull.hashes
                        syncRuntime.lastSyncedSectionSkipHashes = sectionedFull.skipHashes
                        syncRuntime.lastSyncedSectionCiphertexts = sectionedFull.sections
                        syncRuntime.lastSyncedSectionKeyIdentity = sectionedFull.keyIdentity
                        syncRuntime.serverSupportsSectioned = true
                    }
                    if (rejectedHubs.length > 0) noteCanonicalRejected(rejectedHubs)
                    syncRuntime.lastPushedHash = nextPushedHash(syncRuntime.lastPushedHash, stateHash, rejectedHubs)

                    if (get().pendingConflictAccountId === auth.id) set({ pendingConflictAccountId: null })
                    set({ lastSyncedAt: readServerSyncTimestamp(resData.syncedAt) ?? get().lastSyncedAt, needsReauth: false, lastAppliedAccountCount: accountCount, lastAppliedAddonCount: addonCount, lastSyncedNotesCount: notesToPush.length })
                    if (primaryPublishEnabled) {
                        savedPrimary = null
                        if (publishSlices && publishAccounts === useAccountStore.getState().accounts
                            && syncSaltB64 && !forcePush && !forceFull && !sectionedFull && !lockedAccounts.length && !rejectedHubs.length
                            && serializedPrimary.length <= PRIMARY_CACHE_LIMIT
                            && isCheckpointRevision(resData.contentHash) && isCheckpointRevision(resData.checkpointDependencies)) {
                            const current = await capturePrimarySlices().catch(() => null)
                            if (!pushCurrent()) return false
                            if (current && sameNotePullSlices(publishSlices, current) && publishAccounts === useAccountStore.getState().accounts) {
                                savedPrimary = {
                                    scope, salt: syncSaltB64, revision: resData.contentHash, dependencies: resData.checkpointDependencies,
                                    payload: encrypted, accounts: publishAccounts, slices: current,
                                }
                            }
                        }
                    }

                    get().addLogEntry({
                        type: 'push',
                        status: 'success',
                        // Rejected hubs ride the same success entry the locked-account
                        // note uses; no separate surface exists for per-hub outcomes.
                        message: [
                            lockedAccounts.length > 0
                                ? `Sync successful. Sign-in needed on this device: ${lockedAccounts.map(a => a.name).join(', ')}`
                                : 'Sync successful',
                            rejectedHubs.length > 0 ? skippedHubMessage(rejectedHubs, useAccountStore.getState().accounts, resData.canonicalReasons) : '',
                        ].filter(Boolean).join(' '),
                        isAuto
                    })
                    trace('sync', 'push.success', { accountId: auth.id, isAuto, bytes: logicalByteLength(), compressed: encrypted.compressed, timing: Date.now() - pushStart })
                    // Server-rejected canonical hubs are not confirmed delivery: keep the durable
                    // marker for the boot retry (transient case) unless the retry budget is spent
                    // (permanent case, already certified by nextPushedHash). pendingRetry mirrors
                    // this so an 'online' flap can retry in-session; bounded by exhaustion.
                    const canonicalSettled = rejectedHubs.length === 0 || republishExhausted(rejectedHubs)
                    syncRuntime.pendingRetry = canonicalSettled ? false : true
                    syncRuntime.pendingVaultRetry = false
                    if (rejectedHubs.length === 0) resetRepublishAttempts()
                    if (canonicalSettled && !followUpPending) {
                        noteConfirmedPushThrough(ownership.workspace, snapshotConfirmedThrough)
                    }

                    notifyBrowserTabs()
                    return true
                } catch (e) {
                    if (!pushCurrent()) return false
                    const message = pushErrorMessage(e)
                    if (import.meta.env.DEV) console.error("Sync error:", apiPath, e)
                    // Arm retry for auto/debounced origins on
                    // transient failures only. The pushCurrent() early return above
                    // precedes any arming (401/ownership-loss/lock-mid-flight never
                    // arm); permanent classes are tagged at their throw sites.
                    if ((isAuto || isDebounced) && !failurePermanent) syncRuntime.pendingRetry = true
                    get().addLogEntry({
                            type: 'push',
                            status: 'error',
                            message: `Push Failed: ${message}`,
                            isAuto
                        })
                    trace('sync', 'push.error', { accountId: auth.id, isAuto, error: message, timing: Date.now() - pushStart })
                    if (!isAuto && !isDebounced && syncRuntime.appReady) {
                        toast({ variant: "destructive", title: "Save Failed", description: message })
                    }
                    return false
                } finally {
                    releaseSyncLock?.()
                    if (releaseSyncFlag(syncClaim)) set({ isSyncing: false })
                }
            },

            forcePushState: async () => {
                const ownership = captureSyncOwnership()
                const { auth } = get()
                if (!auth.isAuthenticated) {
                    get().addLogEntry({ type: 'force-push', status: 'error', message: 'Force push failed: not signed in.', isAuto: false })
                    return
                }

                const deadline = Date.now() + 20000
                while (get().isSyncing && Date.now() < deadline) {
                    await new Promise(r => setTimeout(r, 200))
                    if (!ownership.current()) return
                }
                if (get().isSyncing) {
                    get().addLogEntry({ type: 'force-push', status: 'error', message: 'Force push cancelled: another sync stayed in progress for 20s.', isAuto: false })
                    return
                }

                const ok = await get().syncToRemote(false, false, true, true)
                if (!ownership.current()) return
                get().addLogEntry({
                    type: 'force-push',
                    status: ok ? 'success' : 'error',
                    message: ok ? 'Force push completed.' : 'Force push failed - check the push error entry above for the reason.',
                    isAuto: false
                })
            },

            forceMirrorState: async () => {
                const { auth, serverUrl } = get()
                if (!auth.isAuthenticated) return
                // Validate credentials before allocating a mirror generation, so a no-op cannot
                // supersede pending work. Recheck session identity after the credential await.
                const sessionCred = getSessionSyncCredential(auth.id)
                if (!auth.password && !sessionCred) {
                    const readAuth = auth
                    const readWorkspace = getActiveWorkspaceId()
                    const readSeq = syncRuntime.pullSeq
                    if (!(await isDeviceSessionActive())) return
                    if (get().auth !== readAuth || getActiveWorkspaceId() !== readWorkspace || syncRuntime.pullSeq !== readSeq) return
                }
                // Mirrors share the pull generation counter and invalidate any adopted pull.
                syncRuntime.adoptedSeq = null
                const mirrorToken = ++syncRuntime.pullSeq
                const ownership = captureSyncOwnership(mirrorToken)
                const fence = ownership.assert
                if (get().pendingConflictAccountId === auth.id) set({ pendingConflictAccountId: null })
                const mirrorClaim = claimSyncFlag()
                set({ isSyncing: true })

                const apiPath = getSyncApiPath(serverUrl)

                // A failure after this boundary leaves local state uncertified.
                let applicationStarted = false

                try {
                    const res = await resilientFetch(`${apiPath}/sync/${auth.id}`, {
                        headers: { 'x-sync-password': sessionCred?.token ?? await deriveSyncToken(auth.password) },
                        timeout: SYNC_PULL_TIMEOUT_MS,
                    })

                    // Discard a mirror response after its session ends.
                    fence()

                    if (!res.ok) throw new Error(`Cloud Sync Server error (${res.status})`)

                    const text = await res.text()
                    const responseEtag = res.headers.get('etag')
                    let data: Record<string, unknown>
                    const raw = JSON.parse(text) as Record<string, unknown>
                    const responseSyncedAt = readServerSyncTimestamp(raw.syncedAt)
                    fence()
                    const avatarBlobWire = typeof raw.avatarBlob === 'string' ? raw.avatarBlob : undefined
                    const watchBlobWire = typeof raw.watchBlob === 'string' ? raw.watchBlob : undefined
                    const watchDeltasWire = Array.isArray(raw.watchDeltas) ? raw.watchDeltas : null
                    const remoteSyncSalt = raw.syncSalt && typeof raw.syncSalt === 'string'
                        ? Uint8Array.from(atob(raw.syncSalt), c => c.charCodeAt(0))
                        : undefined

                    // Decode mirror blobs with the key that decrypted the inner payload.
                    let mirrorBlobKeys: import('@/lib/sync-blob-decode').SyncBlobKeys = {}
                    let mirrorSectionedPayload: string | null = null
                    const mirrorEnvelope = raw.isEncrypted && typeof raw.data === 'string' ? parseSectionedEnvelope(raw.data) : null
                    if (mirrorEnvelope) {
                        const { deriveSyncEncryptionKey, importSyncKey } = await import('@/lib/crypto')
                        const sectionKey = auth.password ? await deriveSyncEncryptionKey(auth.password, remoteSyncSalt)
                            : sessionCred ? await importSyncKey(Uint8Array.from(atob(sessionCred.syncKey), c => c.charCodeAt(0)))
                            : await getActiveDeviceSyncKey()
                        if (!sectionKey) throw new Error('Remembered session lost its sync key. Sign in again.')
                        const decoded = await decryptSectionedEnvelope(mirrorEnvelope, sectionKey, typeof raw.syncSalt === 'string' ? raw.syncSalt : get().syncSaltB64)
                        fence()
                        const mirrorSkipPlaintexts = sectionPlaintexts(normalizeStateForSkipHash(decoded.state))
                        const mirrorSkipHashes = Object.fromEntries(await Promise.all(SECTION_NAMES.map(async name => [name, await sha256Hex(mirrorSkipPlaintexts[name])] as const)))
                        fence()
                        mirrorSectionedPayload = JSON.stringify(decoded.state)
                        syncRuntime.lastSyncedSectionHashes = decoded.hashes
                        syncRuntime.lastSyncedSectionSkipHashes = mirrorSkipHashes as Record<string, string>
                        syncRuntime.lastSyncedSectionCiphertexts = decoded.sections
                        syncRuntime.lastSyncedSectionKeyIdentity = await sectionKeyIdentity(
                            auth.password ? { password: auth.password }
                                : sessionCred ? { sessionSyncKeyB64: sessionCred.syncKey }
                                : { deviceKey: sectionKey },
                            typeof raw.syncSalt === 'string' ? raw.syncSalt : get().syncSaltB64)
                        fence()
                        syncRuntime.serverSupportsSectioned = true
                        mirrorBlobKeys = auth.password ? { password: auth.password, salt: remoteSyncSalt }
                            : sessionCred ? { sessionSyncKeyB64: sessionCred.syncKey } : { deviceSyncKey: sectionKey }
                    }
                    if (mirrorSectionedPayload !== null) {
                        data = JSON.parse(mirrorSectionedPayload) as Record<string, unknown>
                    } else if (raw.isEncrypted && raw.data) {
                        const { decryptSyncPayload: decryptPayload } = await import('@/lib/crypto')
                        let decryptedStr: string
                        let innerKey: import('@/lib/sync-blob-decode').SyncBlobKeys
                        if (auth.password) {
                            decryptedStr = await decryptPayload(raw.data as string, auth.password, remoteSyncSalt)
                            innerKey = { password: auth.password, salt: remoteSyncSalt }
                        } else if (sessionCred) {
                            const { importSyncKey, decryptSyncPayloadWithKey } = await import('@/lib/crypto')
                            const sessionSyncKey = await importSyncKey(Uint8Array.from(atob(sessionCred.syncKey), c => c.charCodeAt(0)))
                            decryptedStr = await decryptSyncPayloadWithKey(raw.data as string, sessionSyncKey)
                            innerKey = { sessionSyncKeyB64: sessionCred.syncKey }
                        } else {
                            const deviceSyncKey = await getActiveDeviceSyncKey()
                            if (!deviceSyncKey) throw new Error('Remembered session lost its sync key. Sign in again.')
                            decryptedStr = await import('@/lib/crypto').then(m => m.decryptSyncPayloadWithKey(raw.data as string, deviceSyncKey))
                            innerKey = { deviceSyncKey }
                        }
                        fence()
                        syncRuntime.lastSyncedSectionHashes = null
                        syncRuntime.lastSyncedSectionSkipHashes = null
                        syncRuntime.lastSyncedSectionCiphertexts = null
                        syncRuntime.lastSyncedSectionKeyIdentity = null
                        syncRuntime.serverSupportsSectioned = false
                        const payloadStr = raw.compressed ? await decompressSyncPayload(decryptedStr) : decryptedStr
                        fence()
                        data = JSON.parse(payloadStr) as Record<string, unknown>
                        mirrorBlobKeys = innerKey
                    } else {
                        data = raw
                    }

                    // Clear push trust and the old ETag before a mirror applies any slice.
                    applicationStarted = true
                    fence()
                    set({ isInitialSyncCompleted: false, lastSyncedCloudEtag: null })
                    syncRuntime.vaultImportReady = false
                    syncRuntime.vaultCloudKnownEmpty = false
                    syncRuntime.hydration = { seq: mirrorToken, id: auth.id, status: 'pending', kind: 'mirror' }

                    // Restore deferred avatar and watch blobs as part of the mirror.
                    const mirrorIncomplete: string[] = []
                    let secondary = data
                    let watchBlobBroken = false
                    if (watchBlobWire) {
                        const decoded = await decodeSyncBlob(watchBlobWire, mirrorBlobKeys)
                        fence()
                        if (decoded === null) {
                            watchBlobBroken = true
                            mirrorIncomplete.push('cloud watch history')
                            if (import.meta.env.DEV) console.warn('[Sync] Mirror: watch blob restore failed; falling back to inner state.')
                        } else {
                            try {
                                let parsed = JSON.parse(decoded) as unknown
                                // Wrong-shaped watch data is an incomplete cloud slice.
                                if (!isValidWatchPayload(parsed)) {
                                    watchBlobBroken = true
                                    mirrorIncomplete.push('cloud watch history')
                                    if (import.meta.env.DEV) console.warn('[Sync] Mirror: watch blob content was not the expected structure; falling back to inner state.')
                                } else {
                                    const deltaEntries = readWatchDeltaEntries(watchDeltasWire)
                                    if (watchDeltasWire && watchDeltasWire.length > 0 && deltaEntries.length !== watchDeltasWire.length) {
                                        watchBlobBroken = true
                                        mirrorIncomplete.push('cloud watch history')
                                    } else if (deltaEntries.length > 0) {
                                        const replayed = await applyPulledWatchDeltas(decoded, deltaEntries, mirrorBlobKeys, data, async () => {
                                            const current = () => ownership.current()
                                                && get().auth.id === auth.id && get().auth.isAuthenticated
                                            return readSavedWatchScopeHints(ownership.workspace, auth.id, current)
                                        })
                                        fence()
                                        if (!replayed) {
                                            watchBlobBroken = true
                                            mirrorIncomplete.push('cloud watch history')
                                        } else {
                                            parsed = JSON.parse(replayed.json) as unknown
                                            if (replayed.recovered) {
                                                watchDeltaChain = null
                                                retainedWatch = null
                                                trace('sync', 'mirror.watch-delta-recovered', {
                                                    accountId: auth.id, method: replayed.recoveryMethod,
                                                    recoveredScopeCount: replayed.recoveredScopes?.length ?? 0, deltas: deltaEntries.length,
                                                })
                                            }
                                        }
                                    }
                                    if (!watchBlobBroken) secondary = { ...data, ...(parsed as Record<string, unknown>) }
                                }
                            } catch (e) {
                                watchBlobBroken = true
                                mirrorIncomplete.push('cloud watch history')
                                if (import.meta.env.DEV) console.warn('[Sync] Mirror: watch blob content was not valid JSON; falling back to inner state.', e)
                            }
                        }
                    }
                    let mirroredAvatar = data.avatar
                    if (avatarBlobWire) {
                        const decoded = await decodeSyncBlob(avatarBlobWire, mirrorBlobKeys)
                        fence()
                        if (decoded !== null) {
                            try {
                                const parsed = JSON.parse(decoded) as unknown
                                if (isValidAvatarPayload(parsed)) mirroredAvatar = parsed
                                else {
                                    // Invalid JSON leaves the mirror incomplete.
                                    mirrorIncomplete.push('cloud avatar')
                                    if (import.meta.env.DEV) console.warn('[Sync] Mirror: avatar blob content was not the expected JSON string; keeping local avatar for display.')
                                }
                            } catch (e) {
                                mirrorIncomplete.push('cloud avatar')
                                if (import.meta.env.DEV) console.warn('[Sync] Mirror: avatar blob content was not valid JSON; keeping local avatar for display.', e)
                            }
                        } else {
                            mirrorIncomplete.push('cloud avatar')
                            if (import.meta.env.DEV) console.warn('[Sync] Mirror: avatar blob restore failed; keeping local avatar for display.')
                        }
                    }

                    if (data.accounts !== undefined) {
                        fence()
                        // Import can remap a cloud account onto a matching local id, so the cleanup
                        // baseline is the blob's own ids, never the merged local list.
                        const blobAccounts = Array.isArray(data.accounts) ? data.accounts : (data.accounts as Record<string, unknown> | null)?.accounts
                        if (!Array.isArray(blobAccounts)) throw new Error('Cloud accounts must be an array')
                        const ids = blobAccounts.map(a => (a as { id: string }).id)
                        await useAccountStore.getState().importAccounts(data, true, 'mirror', undefined, ownership, 'restore')
                        fence()
                        syncRuntime.lastSyncedAccountCount = ids.length
                        set({ lastSyncedAccountIds: ids, lastSyncedAccountIdsEtag: responseEtag ?? null })
                    } else {
                        throw new Error('Cloud data is missing accounts; nothing was replaced')
                    }
                    fence()
                    {
                        const identity = resolveCloudIdentity({ ...data, avatar: mirroredAvatar }, auth.id, get().auth)
                        if (identity.name !== get().auth.name || identity.avatar !== get().auth.avatar) {
                            writeIdentityProfile(auth.id, identity.name, identity.avatar)
                            set({ auth: { ...get().auth, name: identity.name, avatar: identity.avatar } })
                        }
                    }
                    if (data.addons) {
                        fence()
                        await useAddonStore.getState().importLibrary(data, false, true, true, ownership)
                        await useAddonStore.getState().initialize(ownership)
                    }
                    if (data.profiles && Array.isArray(data.profiles)) {
                        fence()
                        await useProfileStore.getState().importProfiles(data.profiles, ownership)
                    }
                    if (data.failover) {
                        fence()
                        const strategy = 'mirror'
                        if (Array.isArray(data.failover)) {
                            await useFailoverStore.getState().importRules(data.failover, strategy, true, ownership)
                        } else if (typeof data.failover === 'object') {
                            const fo = data.failover as Record<string, unknown>
                            if (fo.rules) await useFailoverStore.getState().importRules(fo.rules, strategy, true, ownership)
                            if (fo.webhook) await useFailoverStore.getState().importWebhook(fo.webhook as import('./failoverStore').WebhookConfig, true, ownership)
                        }
                    }
                    if (data.settings) {
                        fence()
                        applySyncedSettings(data.settings as Record<string, unknown>, true, { protectLocalEdits: true })
                    }
                    if (data.notes && Array.isArray(data.notes)) {
                        fence()
                        const { useNotesStore } = await import('@/store/notesStore')
                        await useNotesStore.getState().importNotes(data.notes, ownership)
                        fence()
                        syncRuntime.lastPulledNotes = data.notes as import('./notesStore').Note[]
                        set({ lastSyncedNotesCount: data.notes.length })
                    }
                    if (Array.isArray(data.vault)) {
                        const tombstones = (Array.isArray(data.vaultTombstones) ? data.vaultTombstones : []) as import('./vaultStore').VaultTombstone[]
                        fence()
                        await useVaultStore.getState().initialize(ownership)
                        fence()
                        syncRuntime.lastPulledVaultTombstones = tombstones
                        await useVaultStore.getState().importVault(data.vault as import('@/types/vault').VaultKey[], tombstones, ownership)
                        fence()
                        syncRuntime.vaultImportAccount = auth.id
                        syncRuntime.vaultImportWorkspace = ownership.workspace
                        syncRuntime.vaultCloudKnownEmpty = data.vault.length === 0 && tombstones.length === 0
                        syncRuntime.vaultImportReady = true
                    } else {
                        mirrorIncomplete.push('cloud vault')
                    }
                    fence()
                    if (Array.isArray(secondary.watchEvents)) {
                        const { useWatchEventStore } = await import('@/store/watchEventStore')
                        fence()
                        const remoteDeleted = (secondary.deletedWatchEvents && typeof secondary.deletedWatchEvents === 'object') ? secondary.deletedWatchEvents as Record<string, number> : {}
                        const merged = await mergeRemoteWatchPull({
                            loadLocal: () => useWatchEventStore.getState().load(),
                            getLocal: () => { const s = useWatchEventStore.getState(); return { events: s.events as unknown as Record<string, unknown>[], deletedEventKeys: s.deletedEventKeys, snapshot: s.snapshot as unknown as Record<string, unknown> } },
                            remoteEvents: secondary.watchEvents as Record<string, unknown>[],
                            remoteDeleted,
                            remoteSnapshot: (secondary.watchSnapshot || {}) as Record<string, unknown>,
                        })
                        fence()
                        // Preserve previous deletion markers if the watch blob is unreadable.
                        if (!watchBlobBroken) syncRuntime.lastPulledDeletedWatchEvents = remoteDeleted
                        const remoteRollups = (secondary.watchEventRollups && typeof secondary.watchEventRollups === 'object')
                            ? secondary.watchEventRollups as import('@/lib/watch-event-rollups').EventRollups
                            : undefined
                        useWatchEventStore.getState().initialize(merged.events as unknown as import('@/types/activity').WatchEvent[], merged.snapshot as Record<string, Record<string, import('@/types/activity').SnapshotItem>>, merged.deletedEventKeys, remoteRollups)
                        // A mirror rewrites the watch inputs: any confirmed digest is stale.
                        retainedWatch = null
                    }
                    fence()
                    if (Array.isArray(data.customThemes) && data.customThemes.length > 0) {
                        applySyncedSettings({ customThemes: data.customThemes }, true, { protectLocalEdits: true })
                    }
                    if (Array.isArray(data.discoverFavorites)) {
                        try { localStorage.setItem('aio-discover-favorites', JSON.stringify(data.discoverFavorites)) } catch {}
                    }
                    if (data.discoverPrefs && typeof data.discoverPrefs === 'object') {
                        try { localStorage.setItem('aio-discover-prefs', JSON.stringify(data.discoverPrefs)) } catch {}
                    }
                    if (Array.isArray(data.notesTrash)) {
                        fence()
                        syncRuntime.lastPulledNotesTrash = data.notesTrash
                        const { useNotesStore } = await import('@/store/notesStore')
                        await useNotesStore.getState().importTrash(data.notesTrash, ownership)
                    }
                    fence()
                    if (data.lastSeenVersion) {
                        set({ lastSeenVersion: data.lastSeenVersion as string | null })
                    }
                    syncRuntime.lastPulledCloudAvatar = (typeof mirroredAvatar === 'string' && mirroredAvatar) ? mirroredAvatar : null

                    set({ lastSyncedAt: responseSyncedAt ?? get().lastSyncedAt })

                    // Incomplete mirrors keep pushes disabled and require a full refresh.
                    const recordOurs = syncRuntime.hydration?.seq === mirrorToken
                    if (mirrorIncomplete.length > 0) {
                        syncRuntime.vaultImportReady = false
                        syncRuntime.vaultCloudKnownEmpty = false
                        if (recordOurs) syncRuntime.hydration = { seq: mirrorToken, id: auth.id, status: 'failed', kind: 'mirror' }
                        get().addLogEntry({
                            type: 'force-mirror',
                            status: 'error',
                            message: `Mirror incomplete: ${mirrorIncomplete.join(' and ')} could not be decoded. Check credentials on this device and retry.`,
                            isAuto: false
                        })
                        toast({ variant: 'destructive', title: 'Mirror Incomplete', description: 'Part of the cloud state could not be decoded. Retry once credentials are consistent.' })
                    } else {
                        if (recordOurs) syncRuntime.hydration = { seq: mirrorToken, id: auth.id, status: 'ok', kind: 'mirror' }
                        set({
                            isInitialSyncCompleted: true,
                            lastSyncedCloudEtag: responseEtag ?? null,
                            lastAppliedAccountCount: useAccountStore.getState().accounts.length,
                            lastAppliedAddonCount: Object.keys(useAddonStore.getState().library).length,
                        })
                        get().addLogEntry({
                            type: 'force-mirror',
                            status: 'success',
                            message: 'Cloud state applied with addon deletion protection',
                            isAuto: false
                        })

                        toast({ title: "Mirror Complete", description: "Local state replaced by cloud data." })
                    }
                } catch (e) {

                    if (!ownership.current()) return
                    const msg = (e as Error).message
                    // Keep partially applied mirrors uncertified; earlier network/decrypt failures preserve prior trust.
                    if (applicationStarted && syncRuntime.hydration?.seq === mirrorToken) {
                        syncRuntime.hydration = { seq: mirrorToken, id: auth.id, status: 'failed', kind: 'mirror' }
                    }
                    toast({ variant: "destructive", title: "Mirror Failed", description: msg })
                        ; get().addLogEntry({
                            type: 'force-mirror',
                            status: 'error',
                            message: `Mirror Failed: ${msg}`,
                            isAuto: false
                        })
                } finally {
                    // Release only the flag this mirror claimed; a newer owner keeps its own.
                    if (releaseSyncFlag(mirrorClaim)) set({ isSyncing: false })
                }
            },

            deleteRemoteAccount: async () => {
                const { auth, serverUrl } = get()
                if (!auth.isAuthenticated) return
                const apiPath = getSyncApiPath(serverUrl)
                const start = Date.now()
                trace('sync', 'delete.start', { accountId: auth.id })

                try {
                    const res = await resilientFetch(`${apiPath}/sync/${auth.id}`, {
                        method: 'DELETE',
                        headers: { 'x-sync-password': await getSyncPasswordHeader(auth) }
                    })

                    if (!res.ok) throw new Error("Failed to delete account from server")
                    trace('sync', 'delete.success', { accountId: auth.id, timing: Date.now() - start })
                    get().logout()
                } catch (e) {
                    trace('sync', 'delete.error', { accountId: auth.id, error: (e as Error)?.message, timing: Date.now() - start })
                    throw e
                }
            },

            reset: () => {
                resetAccountsHydration()
                clearSessionCachesOnLogout()
                clearVaultSyncRuntime()
                syncRuntime.pullSeq++
                syncRuntime.adoptedSeq = null
                syncRuntime.hydration = null
                set({ pendingConflictAccountId: null })
                setActiveWorkspace(ANON_WORKSPACE_ID)
                set({
                    auth: { id: '', password: '', name: '', avatar: null, isAuthenticated: false },
                    syncSaltB64: null,
                    serverUrl: '',
                    lastSyncedAt: null,
                    lastSyncCheckedAt: null,
                    isSyncing: false,
                    isRefreshingFromCloud: false,
                    lastActionTimestamp: 0,
                    isInitialSyncCompleted: false,
                    lastSyncedCloudEtag: null,
                    lastSyncedNotesCount: null,
                    lastAppliedAccountCount: null,
                    lastSyncedAccountIds: null,
                    lastSyncedAccountIdsEtag: null,
                    lastAppliedAddonCount: null,
                    serverStremioCredentialedAccounts: null,
                    serverCredentialedPlatforms: null,
                    needsReauth: false
                })
                clearRepublishState()
            }
        }),
        {
            name: 'aioman-sync',
            storage: createSafeStorage(),
            partialize: (state) => ({
                auth: {
                    id: state.auth.id,
                    name: state.auth.name,
                    // The avatar lives once in aio-identity-v1 (merged below);
                    // persisting it here duplicated ~231 KB on every write.
                    isAuthenticated: state.auth.isAuthenticated,
                    password: '',
                },
                lastSyncedAt: state.lastSyncedAt,
                // Survives a reload while conflict recovery is offline or incomplete.
                pendingConflictAccountId: state.pendingConflictAccountId,
                serverUrl: state.serverUrl,
                lastActionTimestamp: state.lastActionTimestamp,
                lastSeenVersion: state.lastSeenVersion,
                syncSaltB64: state.syncSaltB64,
                lastSyncedCloudEtag: state.lastSyncedCloudEtag,
                lastSyncedNotesCount: state.lastSyncedNotesCount,
                lastAppliedAccountCount: state.lastAppliedAccountCount,
                lastSyncedAccountIds: state.lastSyncedAccountIds,
                lastSyncedAccountIdsEtag: state.lastSyncedAccountIdsEtag,
                lastAppliedAddonCount: state.lastAppliedAddonCount,
                serverStremioCredentialedAccounts: state.serverStremioCredentialedAccounts,
                serverCredentialedPlatforms: state.serverCredentialedPlatforms,
            }),
            merge: (persistedState, currentState) => {
                const persisted = persistedState as Partial<SyncState> | undefined
                const persistedAuth = persisted?.auth
                return {
                    ...currentState,
                    ...persisted,
                    // Keep the identity-profile avatar when an older/newer
                    // persisted payload omits it from auth.
                    auth: {
                        ...currentState.auth,
                        ...(persistedAuth ?? {}),
                        avatar: scopedPersistedAvatar(persistedAuth, readIdentityProfile(), currentState.auth.avatar),
                    },
                    isSyncing: false,
                    isRefreshingFromCloud: false,
                    isInitialSyncCompleted: false,
                }
            },
        }
    )
)

// The login gate mirrors auth without importing this engine; keep the mirror
// current for hydration, login, unlock and logout while the engine is loaded.
useSyncAuth.setState({ auth: useSyncStore.getState().auth })
useSyncStore.subscribe((state, prev) => {
    // Sync churn (isSyncing, timestamps) changes the store but not auth; mirroring it would
    // allocate a wrapper object and wake whole-store subscribers for nothing.
    if (state.auth !== prev.auth) useSyncAuth.setState({ auth: state.auth })
})

// Retry a rejected push once both the session and its vault are ready.
let vaultRetryScheduled = false
function retryPendingVaultPush() {
    if (!syncRuntime.pendingVaultRetry || vaultRetryScheduled) return
    const sync = useSyncStore.getState()
    const vault = useVaultStore.getState()
    if (!sync.auth.isAuthenticated || sync.isSyncing || !sync.isInitialSyncCompleted
        || !useAuthStore.getState().encryptionKey || vault.isLocked || vault.loading || vault.error
        || !syncRuntime.vaultImportReady || syncRuntime.vaultImportAccount !== sync.auth.id
        || syncRuntime.vaultImportWorkspace !== getActiveWorkspaceId()) return
    vaultRetryScheduled = true
    setTimeout(() => {
        vaultRetryScheduled = false
        const current = useSyncStore.getState()
        const currentVault = useVaultStore.getState()
        if (!syncRuntime.pendingVaultRetry || current.isSyncing || !current.isInitialSyncCompleted
            || !current.auth.isAuthenticated || current.auth.id !== sync.auth.id
            || !useAuthStore.getState().encryptionKey || currentVault.isLocked || currentVault.loading || currentVault.error
            || !syncRuntime.vaultImportReady || syncRuntime.vaultImportAccount !== current.auth.id
            || syncRuntime.vaultImportWorkspace !== getActiveWorkspaceId()) return
        syncRuntime.pendingVaultRetry = false
        syncRuntime.pendingRetry = true
        current.syncToRemote(true).catch(() => {})
    }, 0)
}
if (primaryPublishEnabled) {
    registerNotePublisher(edit => useSyncStore.getState().syncToRemote(true, false, false, false, undefined, edit))
}
useVaultStore.subscribe(retryPendingVaultPush)
useSyncStore.subscribe(retryPendingVaultPush)
useSyncStore.subscribe((state, previous) => {
    if (!previous.isSyncing || state.isSyncing || !queuedAutoPush) return
    const queued = queuedAutoPush
    queuedAutoPush = null
    if (state.auth.id === queued.accountId && getActiveWorkspaceId() === queued.workspace) {
        state.syncToRemote(true).catch(() => {})
    }
})

if (typeof window !== 'undefined') {
    if (import.meta.env.VITE_HILLCLIMB_AUTO_SYNC !== '0') {
        const listen = createSyncChangeListener({
            workspace: () => {
                const { auth, needsReauth, serverUrl } = useSyncStore.getState()
                if (!auth.isAuthenticated || needsReauth || useAuthStore.getState().isLocked
                    || getActiveWorkspaceId() !== auth.id || document.hidden) return null
                return { id: auth.id, apiPath: getSyncApiPath(serverUrl) }
            },
            revision: () => {
                const sync = useSyncStore.getState()
                if (!sync.isInitialSyncCompleted || sync.isSyncing || syncRuntime.syncDebounceTimer !== null) return null
                return sync.lastSyncedCloudEtag
            },
            headers: async () => (await import('@/lib/device-session')).getDeviceAwareAuthHeaders(),
            directNote: directNoteEnabled,
            pull: async (note, signal) => {
                if (directNoteEnabled && await applyCommittedNote(note, signal)) return
                if (!signal.aborted) await useSyncStore.getState().syncFromRemote(true, { kind: 'notification' })
            },
        })
        useSyncStore.subscribe(listen)
        useAuthStore.subscribe(listen)
        document.addEventListener('visibilitychange', listen)
        listen()
    }
    // Migration: stop storing the raw password (pre-remembered-device sessions).
    try { sessionStorage.removeItem(LEGACY_SYNC_PASSWORD_KEY) } catch {}
    try { localStorage.removeItem('aio-pending-sync') } catch {}

    import('@/lib/device-session').then(({ reactivateDeviceSessionIfNeeded }) => reactivateDeviceSessionIfNeeded()).catch(() => {})

    syncRuntime.onlineHandler = () => {
        if (syncRuntime.pendingRetry) {
            syncRuntime.pendingRetry = false
            useSyncStore.getState().syncToRemote(true).catch(() => {})
        }
    }
    window.addEventListener('online', syncRuntime.onlineHandler)

    // A hidden/closing page must not drop a deferred change. The async push may still
    // complete, but iOS can suspend the page before it reaches the server, so the hide
    // path also writes a durable pending-push marker (workspace id + timestamp only) and
    // the next valid session retries one normal push. The local account
    // persist flush rides the same events in accountStore.
    const flushPendingPushForHide = () => {
        const flushed = flushSyncPushDebounce(syncRuntime, () => { useSyncStore.getState().syncToRemote(false, true).catch(() => {}) })
        const inFlight = useSyncStore.getState().isSyncing
        // A pendingRetry left by a failed debounced push
        // also implies unsynced edits, so the hide marker covers it. The catch
        // itself never writes the marker (fresh Date.now() per failure would
        // defeat attemptKey dedupe and loop within one boot).
        if (flushed || inFlight || syncRuntime.pendingRetry) writePendingPushMarker(getActiveWorkspaceId())
    }
    window.addEventListener('pagehide', flushPendingPushForHide)
    window.addEventListener('beforeunload', flushPendingPushForHide)
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') flushPendingPushForHide()
    })

    // Boot retry: once a session is valid again (signed in, initial sync applied, no
    // re-auth pending, nothing in flight), a due marker for this workspace runs one
    // normal push. Marker and confirmed state are per workspace, so only the active
    // workspace's entry is compared here. The confirmed response clears it; one
    // attempt per marker per boot, and a different workspace's marker is never
    // pushed from here.
    const retryPendingPushIfDue = () => {
        const state = useSyncStore.getState()
        if (!state.auth.isAuthenticated || !state.isInitialSyncCompleted || state.needsReauth || state.isSyncing) return
        const marker = readPendingPushMarker(getActiveWorkspaceId())
        if (!marker || !pendingPushDue(marker, { workspaceId: getActiveWorkspaceId(), lastConfirmedPushAt: readLastConfirmedPushAt(getActiveWorkspaceId()) })) return
        const attemptKey = `${marker.workspaceId}:${marker.markedAt}`
        if (syncRuntime.pendingPushMarkerAttemptKey === attemptKey) return
        syncRuntime.pendingPushMarkerAttemptKey = attemptKey
        trace('sync', 'push.pending-marker-retry', { accountId: state.auth.id, workspaceId: marker.workspaceId, markedAt: marker.markedAt })
        state.syncToRemote(false, true).catch(() => {})
    }
    useSyncStore.subscribe(retryPendingPushIfDue)
    retryPendingPushIfDue()

    try {
        syncRuntime.syncBC = new BroadcastChannel('aio-sync')
        syncRuntime.syncBC.onmessage = (event) => {
            if (event.data?.type === 'sync-complete') {
                const state = useSyncStore.getState()
                if (!state.auth.isAuthenticated) return
                const lastSync = state.lastSyncedAt
                if (lastSync && Date.now() - new Date(lastSync).getTime() < 30_000) return
                state.syncFromRemote(true).catch(e => { if (import.meta.env.DEV) console.error(e) })
            }
        }
    } catch (e) { if (import.meta.env.DEV) console.error(e) }
}

bindRepublishHost({
    isAuthenticated: () => useSyncStore.getState().auth.isAuthenticated,
    runRepublish: () => useSyncStore.getState().syncToRemote(false, true),
    getPrevSet: () => useSyncStore.getState().serverStremioCredentialedAccounts,
    setPrevSet: next => useSyncStore.setState({ serverStremioCredentialedAccounts: next }),
    getPrevPlatforms: () => useSyncStore.getState().serverCredentialedPlatforms,
    setPrevPlatforms: next => useSyncStore.setState({ serverCredentialedPlatforms: next }),
    membershipChanged: (prev, next) => canonicalMembershipChanged(useAccountStore.getState().accounts, a => !!getStremioAuthKey(a), prev, next),
    schedule: (fn, delayMs) => setTimeout(fn, delayMs),
    cancel: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
})
