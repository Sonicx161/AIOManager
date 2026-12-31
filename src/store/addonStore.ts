import { triggerSync } from '@/lib/sync-trigger'
import { fetchAddonManifest } from '@/api/addons'
import { identifyAddon } from '@/lib/addon-identifier'
import { checkAllAddonsHealth } from '@/lib/addon-health'
import { getAddonVersionKey, normalizeAddonUrl } from '@/lib/utils'
import {
  loadAccountAddonStates,
  loadAddonLibraryWithStatus,
  clearAddonLibrary,
  saveAccountAddonStates,
  saveAddonLibrary,
  cancelAddonLibrarySave,
  hasPendingAddonLibrarySave,
  scheduleAddonLibrarySave,
  setAddonStorageScope,
  setAddonLibraryRevisionSource,
  setAddonLibraryCorruptRead,
  discardAccountAddonStates,
  settleAccountAddonWrites,
} from '@/lib/addon-storage'
import { registerAccountStateApplier, resetAccountStateBatch } from '@/lib/account-state-batch'
import { getActiveWorkspaceId } from '@/lib/workspace-persistence'
import { normalizeTagName } from '@/lib/addon-validator'

import { useAccountStore, type ReplaceTransportUrlResult } from '@/store/accountStore'
import { AddonManifest, AddonDescriptor } from '@/types/addon'
import type { Account } from '@/types/account'
import { getEffectiveManifest } from '@/lib/addon-utils'
import { isPlaceholderManifest, getKnownManifest } from '@/lib/manifest-placeholder'
import {
  AccountAddonState,
  BulkResult,
  MergeResult,
  SavedAddon,
  SavedAddonManifestChangeSummary,
  SavedAddonManifestUpdateResult,
} from '@/types/saved-addon'
import { create } from 'zustand'
import localforage from 'localforage'
import { restorationManager } from '@/lib/autopilot/restorationManager'
import type { CloneMode } from '@/lib/clone-mode'
import { captureSyncOwnership, type SyncOwnership } from './sync-store-helpers'
import { getSessionGeneration } from '@/lib/session-sync-token'

import { SAVED_ADDON_ACCOUNT_CONCURRENCY } from './addon/deployment-constants'
import { guardedImport } from '@/lib/lazy-chunk'

// Deployment code stays out of the boot chunk; a failed chunk load (deploy
// window, transient network error) reloads the tab once instead of surfacing
// every deploy action as a bare rejection.
const loadAddonDeployment = guardedImport(() => import('./addon/addonDeployment'))
import { updateSavedAddonManifest } from './addon/addonManifest'
import { mapConcurrent } from '@/lib/concurrency'

export const _outboundSyncInProgress = new Set<string>()

// Every addon-library write is fenced to the workspace it started in.
setAddonStorageScope(getActiveWorkspaceId)

// Linked copies that run their own URL (for example a person's own config). Keep in sync
// leaves that URL and its manifest alone but still sends them the library's name, logo
// and description.
function linkedOwnUrlCopies(saved: SavedAddon, accountStates: Record<string, AccountAddonState>): Array<{ accountId: string; url: string }> {
  const scope = Array.isArray(saved.syncAccountIds) ? new Set(saved.syncAccountIds) : null
  const libraryUrl = normalizeAddonUrl(saved.installUrl)
  const copies: Array<{ accountId: string; url: string }> = []
  for (const [accountId, state] of Object.entries(accountStates)) {
    if (scope && !scope.has(accountId)) continue
    for (const installed of state?.installedAddons || []) {
      if (installed.savedAddonId === saved.id && normalizeAddonUrl(installed.installUrl) !== libraryUrl) {
        copies.push({ accountId, url: installed.installUrl })
      }
    }
  }
  return copies
}

const LIBRARY_DISPLAY_KEYS = ['customName', 'customLogo', 'customDescription'] as const

async function pushMetadataToOwnUrlCopies(saved: SavedAddon, accountStates: Record<string, AccountAddonState>, metadata: SavedAddon['metadata']) {
  await mapConcurrent(linkedOwnUrlCopies(saved, accountStates), SAVED_ADDON_ACCOUNT_CONCURRENCY, async ({ accountId, url }) => {
    try {
      const mergeDisplay = (current: AddonDescriptor['metadata']) => {
        const merged: Record<string, unknown> = { ...(current || {}) }
        for (const key of LIBRARY_DISPLAY_KEYS) {
          const value = metadata?.[key]
          if (value === undefined) delete merged[key]
          else merged[key] = value
        }
        return merged as AddonDescriptor['metadata']
      }
      await useAccountStore.getState().replaceTransportUrl(url, url, accountId, undefined, mergeDisplay)
    } catch (error) {
      if (import.meta.env.DEV) console.error(`[AddonStore] Metadata sync failed for account ${accountId}:`, error)
    }
  })
}

function anyTargetAccountHasUrl(url: string, targetAccountIds: string[] | null): boolean {
  const norm = normalizeAddonUrl(url)
  return useAccountStore.getState().accounts.some(account =>
    (targetAccountIds === null || targetAccountIds.includes(account.id)) &&
    account.addons.some(addon => normalizeAddonUrl(addon.transportUrl) === norm)
  )
}

async function persistPendingUrlSync(id: string, fromUrl: string, toUrl: string, failedAccountIds: string[]) {
  const entry = useAddonStore.getState().library[id]
  if (!entry) return
  const library = {
    ...useAddonStore.getState().library,
    [id]: { ...entry, pendingUrlSync: { fromUrl, toUrl, failedAccountIds } },
  }
  useAddonStore.setState({ library })
  await saveAddonLibrary(library)
}

const BACKOFF_STORAGE_KEY = 'aio:self-repair-backoff'
const SELF_REPAIR_COOLDOWN_MS = 60 * 60 * 1000

const selfRepairBackoff = {
  _cache: new Map<string, number>(),
  _load() {
    try {
      const raw = sessionStorage.getItem(BACKOFF_STORAGE_KEY)
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, number>
        const now = Date.now()
        for (const [k, v] of Object.entries(parsed)) {
          if (now - v < SELF_REPAIR_COOLDOWN_MS) this._cache.set(k, v)
        }
        this._flush()
      }
    } catch {
      return
    }
  },
  _flush() {
    try {
      const obj: Record<string, number> = {}
      for (const [k, v] of this._cache) obj[k] = v
      sessionStorage.setItem(BACKOFF_STORAGE_KEY, JSON.stringify(obj))
    } catch {
      return
    }
  },
  get(key: string): number | undefined { return this._cache.get(key) },
  set(key: string, ts: number) { this._cache.set(key, ts); this._flush() },
  delete(key: string) { this._cache.delete(key); this._flush() },
}
selfRepairBackoff._load()

let _libraryOwnership: SyncOwnership | null = null

// Revisions are bound to the exact library snapshot that was published, so a
// stale snapshot can never claim a newer revision.
let libraryRevisionCounter = 0
const libraryRevisions = new WeakMap<object, number>()

export const _saveLibraryDebounced = (getState: () => AddonStore) => {
  scheduleAddonLibrarySave(() => getState().library, {
    fence: () => !_libraryOwnership || _libraryOwnership.current(),
  })
}

// Version-map writes are coalesced too: a bulk reinstall updates the map once
// per batch, and unload flushes whatever is still pending.
let _latestVersionsTimer: ReturnType<typeof setTimeout> | null = null
let _pendingLatestVersions: Record<string, string> | null = null
let _pendingLatestVersionsFence: (() => boolean) | null = null

function scheduleLatestVersionsSave(versions: Record<string, string>, fence?: () => boolean): void {
  const workspace = getActiveWorkspaceId()
  _pendingLatestVersions = versions
  _pendingLatestVersionsFence = () => {
    if (getActiveWorkspaceId() !== workspace) return false
    return !fence || fence()
  }
  if (_latestVersionsTimer) clearTimeout(_latestVersionsTimer)
  _latestVersionsTimer = setTimeout(flushLatestVersionsSave, 300)
}

export function flushLatestVersionsSave(): void {
  if (_latestVersionsTimer) {
    clearTimeout(_latestVersionsTimer)
    _latestVersionsTimer = null
  }
  const pending = _pendingLatestVersions
  const fence = _pendingLatestVersionsFence
  _pendingLatestVersions = null
  _pendingLatestVersionsFence = null
  if (pending && (!fence || fence())) localforage.setItem('aioman:latest-versions', pending).catch(e => { if (import.meta.env.DEV) console.error(e) })
}

function discardLatestVersionsSave(): void {
  if (_latestVersionsTimer) {
    clearTimeout(_latestVersionsTimer)
    _latestVersionsTimer = null
  }
  _pendingLatestVersions = null
  _pendingLatestVersionsFence = null
}

export interface AddonStore {
  library: Record<string, SavedAddon>
  latestVersions: Record<string, string>
  manifestChangeHints: Record<string, SavedAddonManifestChangeSummary>
  accountStates: Record<string, AccountAddonState>
  loading: boolean
  isUpdatingAddon: boolean
  error: string | null
  checkingHealth: boolean

  initialize: (ownership?: SyncOwnership) => Promise<void>

  updateLatestVersions: (versions: Record<string, string>, fence?: () => boolean) => void
  updateManifestChangeHints: (hints: Record<string, SavedAddonManifestChangeSummary>) => void

  createSavedAddon: (
    name: string,
    installUrl: string,
    tags?: string[],
    profileId?: string,
    existingManifest?: AddonManifest,
    metadata?: SavedAddon['metadata'],
    catalogOverrides?: SavedAddon['catalogOverrides']
  ) => Promise<string>
  updateSavedAddon: (
    id: string,
    updates: Partial<Pick<SavedAddon, 'name' | 'tags' | 'installUrl' | 'syncWithInstalled' | 'syncAccountIds' | 'manifest'>> & { profileId?: string | null; metadata?: SavedAddon['metadata'] }
  ) => Promise<void>
  updateSavedAddonMetadata: (
    id: string,
    metadata: Record<string, unknown>,
    skipOutbound?: boolean
  ) => Promise<void>
  bulkUpdateSavedAddons: (
    ids: string[],
    updates: Partial<Pick<SavedAddon, 'tags' | 'profileId' | 'syncWithInstalled'>> & { tagsRemove?: string[] }
  ) => Promise<void>
  bulkDeleteSavedAddons: (ids: string[]) => Promise<void>
  updateSavedAddonManifest: (id: string) => Promise<SavedAddonManifestUpdateResult>
  reorderSavedAddons: (orderedIds: string[]) => Promise<void>
  deleteSavedAddon: (id: string) => Promise<void>
  deleteSavedAddonsByProfile: (profileId: string) => Promise<void>

  getSavedAddonsByTag: (tag: string) => SavedAddon[]
  getAllTags: () => string[]
  renameTag: (oldTag: string, newTag: string) => Promise<void>

  applySavedAddonToAccount: (
    savedAddonId: string,
    accountId: string,
    accountAuthKey: string
  ) => Promise<MergeResult>
  applySavedAddonToAccounts: (
    savedAddonId: string,
    accountIds: Array<{ id: string; authKey: string }>
  ) => Promise<BulkResult>

  applyTagToAccount: (
    tag: string,
    accountId: string,
    accountAuthKey: string
  ) => Promise<MergeResult>
  applyTagToAccounts: (
    tag: string,
    accountIds: Array<{ id: string; authKey: string }>
  ) => Promise<BulkResult>
  importAccountStates: (states: Record<string, AccountAddonState>, ownership?: SyncOwnership) => Promise<void>

  bulkApplySavedAddons: (
    savedAddonIds: string[],
    accountIds: Array<{ id: string; authKey: string }>,
    allowProtected?: boolean,
    options?: { batch?: AbortController }
  ) => Promise<BulkResult>
  bulkApplyTag: (
    tag: string,
    accountIds: Array<{ id: string; authKey: string }>
  ) => Promise<BulkResult>
  bulkRemoveAddons: (
    addonIds: string[],
    accountIds: Array<{ id: string; authKey: string }>,
    allowProtected?: boolean
  ) => Promise<BulkResult>
  bulkRemoveByTag: (
    tag: string,
    accountIds: Array<{ id: string; authKey: string }>,
    allowProtected?: boolean
  ) => Promise<BulkResult>
  bulkReinstallAddons: (
    addonIds: string[],
    accountIds: Array<{ id: string; authKey: string }>,
    allowProtected?: boolean,
    onProgress?: (current: number, total: number) => void,
    options?: { skipConnectionPlatforms?: string[] }
  ) => Promise<BulkResult>
  bulkInstallFromUrls: (
    urls: string[],
    accountIds: Array<{ id: string; authKey: string }>,
    allowProtected?: boolean
  ) => Promise<BulkResult>
  bulkReplaceUrl: (
    find: string,
    replace: string,
    accountIds: Array<{ id: string; authKey: string }>
  ) => Promise<BulkResult>
  bulkCloneAccount: (
    sourceAccount: { id: string; authKey: string },
    targetAccountIds: Array<{ id: string; authKey: string }>,
    overwrite?: boolean,
    cloneMode?: CloneMode
  ) => Promise<BulkResult>
  bulkSyncOrder: (
    sourceAccountId: string,
    targetAccountIds: Array<{ id: string; authKey: string }>
  ) => Promise<BulkResult>
  bulkReinstallAllOnAccount: (accountId: string, accountAuthKey: string) => Promise<BulkResult>

  syncAccountState: (accountId: string, accountAuthKeyOrAddons?: string | AddonDescriptor[], addons?: AddonDescriptor[], expectedGeneration?: number) => Promise<void>
  syncAllAccountStates: (accounts: Account[]) => Promise<void>
  lastHealthCheck?: number

  exportLibrary: (forSync?: boolean) => string | Record<string, unknown>
  importLibrary: (json: string | Record<string, unknown>, merge: boolean, isSilent?: boolean, isImmediate?: boolean, ownership?: SyncOwnership) => Promise<void>

  checkAllHealth: (deferUntilQuiet?: boolean) => Promise<void>
  updateHealthStatus: (statuses: Array<{ id: string; isOnline: boolean }>) => Promise<void>

  clearError: () => void
  reset: () => Promise<void>
  deleteAccountState: (accountId: string) => Promise<void>
  replaceTransportUrlUniversally: (savedAddonId: string | null, oldUrl: string, newUrl: string, accountId?: string, descriptor?: AddonDescriptor) => Promise<ReplaceTransportUrlResult>
}

// Health probes wait out the page's own download window so the grid paints first.
// The run flag spans the deferral too, so a second caller cannot double-start the batch.
let healthRunInFlight = false
// Bulk-sweep resume state, owned here (the only bulk caller) so reset() can
// clear it with the workspace it belongs to: a numeric cursor into the
// library order plus the endpoint throttle deadline it stopped at.
let healthResumeIndex = 0
let healthRetryAt = 0
// Bumped by reset() so a sweep that started before the reset (including an
// A-B-A workspace round trip through the same workspace id) can never apply
// to, restore into, or commit cursor state for the post-reset library.
let healthLibraryEpoch = 0
// Bumped by reset() alongside healthLibraryEpoch. Health sweeps fence on this
// plus session generation and workspace key, never on sync-pull generations:
// a routine same-workspace sync mirror must not discard a valid sweep or its
// 429 backoff state, while a session/workspace switch or a reset must.
let addonResetEpoch = 0
// Monotonic sweep ids: reset() clears healthRunInFlight so the next workspace
// can launch a fresh sweep immediately, which means a pre-reset sweep may
// still be in flight. Only the sweep whose id is active may mutate sweep
// state (cursor, backoff, checkingHealth, the in-flight flag) anywhere,
// including its finally block; a stale sweep's exit is side-effect-free.
let healthSweepCounter = 0
let activeHealthSweepId = 0

function waitForPageQuiet(quietMs = 1800, maxWaitMs = 5000): Promise<void> {  return new Promise(resolve => {
    if (typeof window === 'undefined' || typeof requestAnimationFrame !== 'function' || !performance?.getEntriesByType) {
      setTimeout(resolve, quietMs)
      return
    }
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const startedAt = performance.now()
      const poll = () => {
        const entries = performance.getEntriesByType('resource') as PerformanceResourceTiming[]
        let lastEnd = 0
        for (let i = Math.max(0, entries.length - 60); i < entries.length; i++) {
          lastEnd = Math.max(lastEnd, entries[i].startTime + entries[i].duration)
        }
        const now = performance.now()
        if (now - Math.max(lastEnd, startedAt) >= quietMs || now - startedAt >= maxWaitMs) resolve()
        else setTimeout(poll, 200)
      }
      poll()
    }))
  })
}

export const useAddonStore = create<AddonStore>((set, get) => ({
  library: {},
  latestVersions: {},
  manifestChangeHints: {},
  accountStates: {},
  loading: false,
  isUpdatingAddon: false,
  error: null,
  checkingHealth: false,
  lastHealthCheck: undefined,

  deleteAccountState: async (accountId) => {
    const accountStates = { ...get().accountStates }
    if (accountStates[accountId]) {
      delete accountStates[accountId]
      set({ accountStates })
      await saveAccountAddonStates(accountStates)
    }
  },

  initialize: async (ownership?: SyncOwnership) => {
    const own = ownership ?? captureSyncOwnership()
    _libraryOwnership = own
    try {
      const [{ library, corruptRead }, accountStates, latestVersions] = await Promise.all([
        loadAddonLibraryWithStatus(),
        loadAccountAddonStates(),
        localforage.getItem<Record<string, string>>('aioman:latest-versions'),
      ])

      // Recheck ownership before publishing hydrated state.
      own.assert()
      if (corruptRead) {
        // The chunked library exists but could not be read and no legacy copy
        // rescued it: publishing {} and saving would overwrite the real library.
        setAddonLibraryCorruptRead(true)
        console.error('[AddonStore] Addon library is corrupt; refusing to treat it as empty')
        set({ accountStates, latestVersions: latestVersions || {}, error: 'Failed to load addon library' })
        return
      }
      setAddonLibraryCorruptRead(false)
      set({
        library,
        accountStates,
        latestVersions: latestVersions || {},
      })

      void (async () => {
        const broken = Object.values(library).filter(addon =>
          !addon.manifest ||
          (addon.manifest as unknown as Record<string, unknown>).error === true ||
          addon.manifest.id?.startsWith('pending-sync-') ||
          !addon.manifest.name ||
          !addon.manifest.resources ||
          addon.manifest.version === '0.0.0'
        )
        if (broken.length === 0) return

        if (import.meta.env.DEV) console.log(`[AddonStore] Self-repair: ${broken.length} addons with missing/broken manifests`)
        let repaired = 0
        for (let i = 0; i < broken.length; i += 3) {
          // Fence detached repairs before publishing, updating cooldowns, or saving.
          if (!own.current()) return
          await Promise.allSettled(broken.slice(i, i + 3).map(async (addon) => {
            const lastFailure = selfRepairBackoff.get(addon.installUrl)
            if (lastFailure && (Date.now() - lastFailure < SELF_REPAIR_COOLDOWN_MS)) return
            try {
              const descriptor = await fetchAddonManifest(addon.installUrl, 'Self-Repair')
              if (!own.current()) return
              const freshManifest = identifyAddon(addon.installUrl, descriptor.manifest)
              set(state => ({
                library: {
                  ...state.library,
                  [addon.id]: {
                    ...state.library[addon.id],
                    manifest: getEffectiveManifest({ ...state.library[addon.id], manifest: freshManifest }),
                    updatedAt: new Date(),
                  },
                },
              }))
              selfRepairBackoff.delete(addon.installUrl)
              repaired++
            } catch (e) {
              if (!own.current()) return
              selfRepairBackoff.set(addon.installUrl, Date.now())
              if (import.meta.env.DEV) console.warn(`[Self-Repair] Failed for ${addon.name || addon.installUrl}:`, e)
            }
          }))
        }
        if (repaired > 0) {
          if (!own.current()) return
          await saveAddonLibrary(get().library)
          if (import.meta.env.DEV) console.log(`[AddonStore] Self-repair complete: ${repaired} manifests fixed`)
        }
      })()
    } catch (error) {
      if (import.meta.env.DEV) console.error('Failed to initialize addon store:', error)
      // A superseded initialization publishes no error state either.
      if (own.current()) set({ error: 'Failed to load addon data' })
    }
  },



  updateLatestVersions: (versions, fence) => {
    // A sweep from a previous session must not repopulate the new one.
    if (fence && !fence()) return
    const merged = { ...get().latestVersions, ...versions }

    const { accounts } = useAccountStore.getState()
    const library = get().library

    const liveIds = new Set<string>()
    for (const account of accounts) {
      for (const addon of account.addons) {
        if (addon.manifest?.id) {
          liveIds.add(addon.manifest.id)
          liveIds.add(getAddonVersionKey(addon))
        }
      }
    }
    for (const savedAddon of Object.values(library)) {
      if (savedAddon.manifest?.id) {
        liveIds.add(savedAddon.manifest.id)
        liveIds.add(getAddonVersionKey({
          transportUrl: savedAddon.installUrl,
          manifest: savedAddon.manifest,
        }))
      }
    }

    const pruned: Record<string, string> = {}
    for (const [id, version] of Object.entries(merged)) {
      if (liveIds.has(id)) pruned[id] = version
    }

    set({ latestVersions: pruned })
    scheduleLatestVersionsSave(pruned, fence)
  },

  updateManifestChangeHints: (hints) => {
    set({ manifestChangeHints: hints })
  },


  createSavedAddon: async (name, installUrl, tags = [], profileId, existingManifest, metadata, catalogOverrides) => {
    set({ loading: true, error: null })
    try {
      let manifest = (existingManifest as unknown as Record<string, unknown> & { manifest?: AddonManifest })?.manifest || existingManifest

      if (manifest && isPlaceholderManifest(manifest)) manifest = getKnownManifest(installUrl) ?? manifest

      if (!manifest) {
        const addonDescriptor = await fetchAddonManifest(installUrl, 'System-Check')
        manifest = getEffectiveManifest({ ...addonDescriptor, catalogOverrides })
      }

      const normalizedTags = tags.map(normalizeTagName).filter(Boolean)

      let addonName = name.trim()
      if (!addonName || addonName === 'Unknown Addon') {
        const identified = identifyAddon(installUrl, manifest || undefined)
        addonName = identified.name
        if (!manifest) manifest = identified
      }

      const normUrl = normalizeAddonUrl(installUrl)
      const existingAddon = Object.values(get().library).find(
        (addon) => normalizeAddonUrl(addon.installUrl) === normUrl
      )

      if (existingAddon) {
        if (existingAddon.profileId === profileId) {
          return existingAddon.id
        }
      }

      const savedAddon: SavedAddon = {
        id: crypto.randomUUID(),
        name: addonName,
        installUrl,
        manifest,
        originalManifest: manifest,
        tags: normalizedTags,
        profileId,
        metadata,
        catalogOverrides,
        autoRestore: false,
        syncWithInstalled: false,
        createdAt: new Date(),
        updatedAt: new Date(),
        sourceType: 'manual',
      }

      const library = { ...get().library, [savedAddon.id]: savedAddon }
      set({ library })
      _saveLibraryDebounced(get)

      triggerSync()

      return savedAddon.id
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to create saved addon'
      set({ error: message })
      throw error
    } finally {
      set({ loading: false })
    }
  },

  updateSavedAddon: async (id, updates) => {
    set({ isUpdatingAddon: true, error: null })
    try {
      const savedAddon = get().library[id]
      if (!savedAddon) {
        throw new Error('Saved addon not found')
      }

      const updatedSavedAddon = { ...savedAddon }

      if (updates.name !== undefined) {
        updatedSavedAddon.name = updates.name.trim()
        updatedSavedAddon.metadata = {
          ...(updatedSavedAddon.metadata || {}),
          customName: updatedSavedAddon.name
        }
      }
      if (updates.tags !== undefined) {
        updatedSavedAddon.tags = updates.tags.map(normalizeTagName).filter(Boolean)
      }
      if (updates.profileId !== undefined) {
        updatedSavedAddon.profileId = updates.profileId || undefined
      }
      if (updates.syncWithInstalled !== undefined) {
        updatedSavedAddon.syncWithInstalled = updates.syncWithInstalled
      }
      if (updates.syncAccountIds !== undefined) {
        updatedSavedAddon.syncAccountIds = updates.syncAccountIds
      }

      const syncTargets = (target: SavedAddon) => {
        const ids = target.syncAccountIds
        // Tri-state: an explicit [] means "sync to NO accounts" (routed to the '__none__' branch
        // below); null/undefined means "no explicit targeting" = ALL accounts. Do NOT change this
        // to a `length > 0` check - that would silently convert "sync to nobody" into "sync to everyone".
        return Array.isArray(ids) ? ids : null
      }

      if (updates.manifest !== undefined) {
        updatedSavedAddon.manifest = updates.manifest
      }

      if (updates.metadata !== undefined) {
        updatedSavedAddon.metadata = { ...updatedSavedAddon.metadata, ...updates.metadata }
        if (updates.metadata.customName) {
          updatedSavedAddon.name = updates.metadata.customName
        }
      }

      const syncEnabled = updates.syncWithInstalled ?? savedAddon.syncWithInstalled
      const urlChanged = Boolean(updates.installUrl) && updates.installUrl !== savedAddon.installUrl
      let retryFromUrl: string | null = null
      if (updates.installUrl && !urlChanged && savedAddon.pendingUrlSync && savedAddon.pendingUrlSync.toUrl === updates.installUrl) {
        if (anyTargetAccountHasUrl(savedAddon.pendingUrlSync.fromUrl, syncTargets(updatedSavedAddon))) {
          retryFromUrl = savedAddon.pendingUrlSync.fromUrl
        } else {
          delete updatedSavedAddon.pendingUrlSync
        }
      }

      if (updates.installUrl && syncEnabled && (urlChanged || retryFromUrl !== null)) {
        const fromUrl = urlChanged ? savedAddon.installUrl : (retryFromUrl as string)
        const newUrl = updates.installUrl

        const descriptor = await fetchAddonManifest(newUrl, 'System-Check')

        updatedSavedAddon.installUrl = newUrl
        updatedSavedAddon.updatedAt = new Date()
        delete updatedSavedAddon.pendingUrlSync
        const library = { ...get().library, [id]: updatedSavedAddon }
        set({ library })
        if (updates.syncWithInstalled !== undefined && !hasPendingAddonLibrarySave()) {
          await saveAddonLibrary(library, undefined, { dirtyIds: new Set([id]) })
        } else {
          _saveLibraryDebounced(get)
        }
        triggerSync()

        const targets = syncTargets(updatedSavedAddon)
        const failedTargets: Array<{ accountId: string; error: string }> = []

        if (targets && targets.length > 0) {
          await mapConcurrent(targets, SAVED_ADDON_ACCOUNT_CONCURRENCY, async (targetAccountId) => {
            try {
              await get().replaceTransportUrlUniversally(id, fromUrl, newUrl, targetAccountId, descriptor)
            } catch (error) {
              failedTargets.push({ accountId: targetAccountId, error: error instanceof Error ? error.message : 'Unknown error' })
            }
          })
        } else if (targets) {
          await get().replaceTransportUrlUniversally(id, fromUrl, newUrl, '__none__', descriptor)
        } else {
          try {
            await get().replaceTransportUrlUniversally(id, fromUrl, newUrl, undefined, descriptor)
          } catch (error) {
            await persistPendingUrlSync(id, fromUrl, newUrl, [])
            throw error
          }
        }

        if (failedTargets.length > 0) {
          await persistPendingUrlSync(id, fromUrl, newUrl, failedTargets.map(failed => failed.accountId))
          const accountName = (accountId: string) => useAccountStore.getState().accounts.find(a => a.id === accountId)?.name || accountId
          const failedSummary = failedTargets.map(failed => `${accountName(failed.accountId)}: ${failed.error}`).join(', ')
          throw new Error(`New URL applied to ${targets ? targets.length - failedTargets.length : 0} of ${targets ? targets.length : 0} sync targets. Failed (${failedTargets.length}) — ${failedSummary}. Save the same URL again to retry the failed accounts.`)
        }

        return
      }

      if (updates.installUrl) updatedSavedAddon.installUrl = updates.installUrl
      updatedSavedAddon.updatedAt = new Date()

      const hasMetadataChanges = updates.metadata !== undefined || (updates.name !== undefined && updates.name !== savedAddon.name)
      if ((updates.syncWithInstalled ?? savedAddon.syncWithInstalled) && hasMetadataChanges) {
        _outboundSyncInProgress.add(id)
        try {
          const { useAccountStore } = await import('./accountStore')
          const targets = updatedSavedAddon.syncAccountIds
          if (Array.isArray(targets) && targets.length > 0) {
            await mapConcurrent(targets, SAVED_ADDON_ACCOUNT_CONCURRENCY, async (targetAccountId) => {
              try {
                await useAccountStore.getState().replaceTransportUrl(
                  updatedSavedAddon.installUrl,
                  updatedSavedAddon.installUrl,
                  targetAccountId,
                  updatedSavedAddon.manifest,
                  updatedSavedAddon.metadata
                )
              } catch (error) {
                if (import.meta.env.DEV) console.error(`[AddonStore] Metadata sync failed for account ${targetAccountId}:`, error)
              }
            })
          } else if (!Array.isArray(targets)) {
            await useAccountStore.getState().replaceTransportUrl(
              updatedSavedAddon.installUrl,
              updatedSavedAddon.installUrl,
              undefined,
              updatedSavedAddon.manifest,
              updatedSavedAddon.metadata
            )
          }
          await pushMetadataToOwnUrlCopies(updatedSavedAddon, get().accountStates, updatedSavedAddon.metadata)
        } finally {
          _outboundSyncInProgress.delete(id)
        }
      }

      const library = { ...get().library, [id]: updatedSavedAddon }
      set({ library })
      if (updates.syncWithInstalled !== undefined) {
        await saveAddonLibrary(library)
      } else {
        _saveLibraryDebounced(get)
      }
      triggerSync()
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to update saved addon'
      set({ error: message })
      throw error
    } finally {
      set({ isUpdatingAddon: false })
    }
  },

  updateSavedAddonMetadata: async (id, metadata, skipOutbound = false) => {
    try {
      set({ isUpdatingAddon: true, error: null })
      const savedAddon = get().library[id]
      if (!savedAddon) throw new Error('Saved addon not found')

      const cleanMetadata = { ...savedAddon.metadata }
      Object.keys(metadata).forEach(key => {
        const val = (metadata as Record<string, unknown>)[key]
        if (val === undefined) {
          delete (cleanMetadata as Record<string, unknown>)[key]
        } else {
          (cleanMetadata as Record<string, unknown>)[key] = val
        }
      })

      const updatedSavedAddon = {
        ...savedAddon,
        metadata: cleanMetadata,
        name: cleanMetadata.customName || savedAddon.manifest.name,
        updatedAt: new Date()
      }

      const library = { ...get().library, [id]: updatedSavedAddon }
      set({ library })
      _saveLibraryDebounced(get)

      const hasChanged = JSON.stringify(savedAddon.metadata) !== JSON.stringify(cleanMetadata)

      if (updatedSavedAddon.syncWithInstalled && !skipOutbound && hasChanged) {
        _outboundSyncInProgress.add(id)
        try {
          const { useAccountStore } = await import('./accountStore')
          const targets = updatedSavedAddon.syncAccountIds
          if (Array.isArray(targets) && targets.length > 0) {
            await mapConcurrent(targets, SAVED_ADDON_ACCOUNT_CONCURRENCY, async (targetAccountId) => {
              try {
                await useAccountStore.getState().replaceTransportUrl(
                  savedAddon.installUrl,
                  savedAddon.installUrl,
                  targetAccountId,
                  savedAddon.manifest,
                  cleanMetadata
                )
              } catch (error) {
                if (import.meta.env.DEV) console.error(`[AddonStore] Metadata sync failed for account ${targetAccountId}:`, error)
              }
            })
          } else if (!Array.isArray(targets)) {
            await useAccountStore.getState().replaceTransportUrl(
              savedAddon.installUrl,
              savedAddon.installUrl,
              undefined,
              savedAddon.manifest,
              cleanMetadata
            )
          }
          await pushMetadataToOwnUrlCopies(updatedSavedAddon, get().accountStates, cleanMetadata)
        } finally {
          _outboundSyncInProgress.delete(id)
        }
      }

      triggerSync()
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to update metadata'
      set({ error: message })
      throw error
    } finally {
      set({ isUpdatingAddon: false })
    }
  },

  updateSavedAddonManifest: async (id) => {
    return updateSavedAddonManifest(id)
  },

  reorderSavedAddons: async (orderedIds) => {
    const { library } = get()
    const known = orderedIds.filter(id => library[id])
    if (known.length < 2) return

    const updates: Record<string, SavedAddon> = {}
    known.forEach((id, i) => {
      if (library[id].sortOrder !== i) updates[id] = { ...library[id], sortOrder: i }
    })
    if (Object.keys(updates).length === 0) return

    const next = { ...library, ...updates }
    set({ library: next })
    await saveAddonLibrary(next)
  },

  deleteSavedAddonsByProfile: async (profileId) => {
    const library = { ...get().library }
    let hasChanges = false

    for (const id in library) {
      if (library[id].profileId === profileId) {
        delete library[id]
        hasChanges = true
      }
    }

    if (hasChanges) {
      set({ library })
      await saveAddonLibrary(library)
      triggerSync()
    }
  },


  deleteSavedAddon: async (id) => {
    const library = { ...get().library }
    delete library[id]
    set({ library })
    await saveAddonLibrary(library)
    triggerSync()
  },

  bulkDeleteSavedAddons: async (ids) => {
    const library = { ...get().library }
    let hasChanges = false
    ids.forEach((id) => {
      if (library[id]) {
        delete library[id]
        hasChanges = true
      }
    })

    if (hasChanges) {
      set({ library })
      await saveAddonLibrary(library)
      triggerSync()
    }
  },

  bulkUpdateSavedAddons: async (ids, updates) => {
    const { tagsRemove: _tagsRemove, tags: _tags, ...rest } = updates
    const { library } = get()
    const updatedLibrary = { ...library }

    let hasChanges = false
    ids.forEach((id) => {
      const addon = updatedLibrary[id]
      if (addon) {
        // stored tags are kept in canonical form (normalizeTagName,
        // empties dropped, deduped by normalized identity) so bulk add/remove
        // can never create duplicate case/whitespace tag identities, and
        // legacy raw-stored tags stay removable via their normalized form.
        const existingTags = new Set<string>()
        for (const t of Array.isArray(addon.tags) ? addon.tags : []) {
          if (typeof t !== 'string') continue
          const normalized = normalizeTagName(t)
          if (normalized) existingTags.add(normalized)
        }

        if (updates.tags) {
          for (const t of updates.tags as unknown[]) {
            if (typeof t !== 'string') continue
            const normalized = normalizeTagName(t)
            if (normalized) existingTags.add(normalized)
          }
        }

        if ('tagsRemove' in updates && (updates as Record<string, unknown>).tagsRemove) {
          const rawRemove = (updates as Record<string, unknown>).tagsRemove as unknown[]
          for (const t of Array.isArray(rawRemove) ? rawRemove : []) {
            if (typeof t !== 'string') continue
            existingTags.delete(normalizeTagName(t))
          }
        }

        const newTags = Array.from(existingTags)

        updatedLibrary[id] = {
          ...addon,
          ...rest,
          tags: newTags,
          updatedAt: new Date(),
        }
        hasChanges = true
      }
    })

    if (hasChanges) {
      set({ library: updatedLibrary })
      await saveAddonLibrary(updatedLibrary)
      triggerSync()
    }
  },


  getSavedAddonsByTag: (tag) => {
    const normalizedTag = normalizeTagName(tag)
    return Object.values(get().library).filter((savedAddon) =>
      savedAddon.tags.some((t) => normalizeTagName(t) === normalizedTag)
    )
  },

  getAllTags: () => {
    const seen = new Map<string, string>()
    Object.values(get().library).forEach((savedAddon) => {
      // (defense in depth): a poisoned legacy entry with non-string
      // tags must not crash every library render.
      const tags = Array.isArray(savedAddon.tags) ? savedAddon.tags : []
      tags.forEach((tag) => {
        if (typeof tag !== 'string') return
        const key = tag.toLowerCase().trim()
        if (key && !seen.has(key)) seen.set(key, tag)
      })
    })
    return Array.from(seen.values()).sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))
  },

  renameTag: async (oldTag, newTag) => {
    const normalizedOld = normalizeTagName(oldTag)
    const normalizedNew = normalizeTagName(newTag)

    if (!normalizedNew) {
      throw new Error('Invalid new tag name')
    }

    const library = { ...get().library }
    let hasChanges = false

    for (const savedAddon of Object.values(library)) {
      const mapped = savedAddon.tags.map((t) => (normalizeTagName(t) === normalizedOld ? normalizedNew : t))
      const seen = new Set<string>()
      const tags = mapped.filter((t) => {
        const key = normalizeTagName(t)
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
      if (tags.join('\0') !== savedAddon.tags.join('\0')) {
        library[savedAddon.id] = { ...savedAddon, tags, updatedAt: new Date() }
        hasChanges = true
      }
    }

    if (hasChanges) {
      set({ library })
      await saveAddonLibrary(library)
      triggerSync()
    }
  },

  applySavedAddonToAccount: async (savedAddonId, accountId, accountAuthKey) => {
    const deployment = await loadAddonDeployment()
    return deployment.applySavedAddonToAccount(savedAddonId, accountId, accountAuthKey)
  },

  applySavedAddonToAccounts: async (savedAddonId, accountIds) => {
    const deployment = await loadAddonDeployment()
    return deployment.applySavedAddonToAccounts(savedAddonId, accountIds)
  },

  applyTagToAccount: async (tag, accountId, accountAuthKey) => {
    const deployment = await loadAddonDeployment()
    return deployment.applyTagToAccount(tag, accountId, accountAuthKey)
  },

  applyTagToAccounts: async (tag, accountIds) => {
    const deployment = await loadAddonDeployment()
    return deployment.applyTagToAccounts(tag, accountIds)
  },

  importAccountStates: async (states: Record<string, AccountAddonState>, ownership?: SyncOwnership) => {
    // Fence state publication and persistence dispatches.
    ownership?.assert()
    const currentStates = { ...get().accountStates, ...states }
    set({ accountStates: currentStates })
    ownership?.assert()
    await localforage.setItem('aioman:account-addons', currentStates)
  },

  bulkApplySavedAddons: async (savedAddonIds, accountIds, allowProtected?, options?) => {
    const deployment = await loadAddonDeployment()
    return deployment.bulkApplySavedAddons(savedAddonIds, accountIds, allowProtected, options)
  },

  bulkApplyTag: async (tag, accountIds) => {
    const deployment = await loadAddonDeployment()
    return deployment.bulkApplyTag(tag, accountIds)
  },

  bulkRemoveAddons: async (addonIds, accountIds, allowProtected?) => {
    const deployment = await loadAddonDeployment()
    return deployment.bulkRemoveAddons(addonIds, accountIds, allowProtected)
  },

  bulkRemoveByTag: async (tag, accountIds, allowProtected?) => {
    const deployment = await loadAddonDeployment()
    return deployment.bulkRemoveByTag(tag, accountIds, allowProtected)
  },

      bulkReinstallAddons: async (addonIds, accountIds, allowProtected?, onProgress?, options?) => {
            const deployment = await loadAddonDeployment()
            return deployment.bulkReinstallAddons(addonIds, accountIds, allowProtected, onProgress, options)
  },

  bulkInstallFromUrls: async (urls, accountIds, allowProtected?) => {
    const deployment = await loadAddonDeployment()
    return deployment.bulkInstallFromUrls(urls, accountIds, allowProtected)
  },

  bulkReplaceUrl: async (find, replace, accountIds) => {
    const deployment = await loadAddonDeployment()
    return deployment.bulkReplaceUrl(find, replace, accountIds)
  },

  bulkCloneAccount: async (sourceAccount, targetAccountIds, overwrite?, cloneMode?) => {
    const deployment = await loadAddonDeployment()
    return deployment.bulkCloneAccount(sourceAccount, targetAccountIds, { overwrite, cloneMode })
  },

  bulkSyncOrder: async (sourceAccountId, targetAccountIds) => {
    const deployment = await loadAddonDeployment()
    return deployment.bulkSyncOrder(sourceAccountId, targetAccountIds)
  },

  bulkReinstallAllOnAccount: async (accountId, accountAuthKey) => {
    const deployment = await loadAddonDeployment()
    return deployment.bulkReinstallAllOnAccount(accountId, accountAuthKey)
  },

  syncAccountState: async (accountId, accountAuthKey, addons?, expectedGeneration?) => {
    const deployment = await loadAddonDeployment()
    return deployment.syncAccountState(accountId, accountAuthKey, addons, expectedGeneration)
  },

  syncAllAccountStates: async (accounts) => {
    const deployment = await loadAddonDeployment()
    return deployment.syncAllAccountStates(accounts)
  },

  exportLibrary: (forSync = false) => {
    const library = get().library
    const savedAddons = Object.values(library).map(({ originalManifest: _originalManifest, ...rest }) => rest)
    if (forSync) return { version: '1.0', savedAddons }
    return JSON.stringify(
      {
        version: '1.0',
        exportedAt: new Date().toISOString(),
        savedAddons,
      },
      null,
      2
    )
  },

  importLibrary: async (json, merge, isSilent = false, isImmediate = false, ownership?: SyncOwnership) => {
    const own = ownership ?? captureSyncOwnership()
    set({ loading: true, error: null })
    if (import.meta.env.DEV) console.log("%c[AddonStore] Importing library with SECURE HARDENING", "color: green; font-weight: bold;")
    try {
      let data: Record<string, unknown>
      if (!json) {
        data = {}
      } else if (typeof json === 'object') {
        data = json
      } else if (typeof json === 'string') {
        if (json.includes('[object Object]')) {
          console.error('Critical: Received "[object Object]" string in importLibrary. Aborting to prevent data loss.')
          throw new Error('Remote library data is corrupted (Double-encoded object). Aborting sync.')
        } else {
          try {
            data = JSON.parse(json)
          } catch (e) {
            if (import.meta.env.DEV) console.error('Failed to parse library JSON:', json ? json.substring(0, 100) : 'null')
            throw new Error('Failed to parse library data. Aborting to prevent data loss.')
          }
        }
      } else {
        data = {}
      }

      if (!data || (typeof data === 'object' && Object.keys(data).length === 0)) {
        if (!merge) {
          // An explicit import/reset resolves a corrupt read.
          setAddonLibraryCorruptRead(false)
          set({ library: {} })
          await saveAddonLibrary({})
        }
        return
      }

      const dataRec = data as Record<string, unknown>
      let scavengedData = dataRec.savedAddons ||
        dataRec['stremio-manager:addon-library'] ||
        dataRec.templates ||
        (dataRec.addons as Record<string, unknown> | undefined)?.savedAddons ||
        (Array.isArray(data) ? data : null)

      if (scavengedData && !Array.isArray(scavengedData) && typeof scavengedData === 'object') {
        scavengedData = Object.values(scavengedData as Record<string, unknown>)
      }

      const savedAddons = scavengedData as unknown[] || []

      const manifestMap = (dataRec.manifests || (dataRec.addons as Record<string, unknown> | undefined)?.manifests || {}) as Record<string, unknown>

      if (!savedAddons || !Array.isArray(savedAddons)) {
        if (import.meta.env.DEV) console.warn('[AddonStore] No valid addon data found in import object.')
      }

      const currentLibrary: Record<string, SavedAddon> = merge ? { ...get().library } : {}

      for (const item of savedAddons) {
        // one null/non-object entry must never abort the whole import.
        if (!item || typeof item !== 'object') {
          if (import.meta.env.DEV) console.warn('Skipping invalid library import entry (not an object):', item)
          continue
        }
        const newItem = item as Record<string, unknown>
        if (!newItem.id || !newItem.installUrl) {
          if (import.meta.env.DEV) console.warn('Skipping invalid item (Missing ID or URL):', newItem)
          continue
        }

        try {
          const parsed = new URL(newItem.installUrl as string)
            if (!['http:', 'https:'].includes(parsed.protocol)) {
              if (import.meta.env.DEV) console.warn('Skipping addon with invalid URL scheme:', newItem.installUrl)
              continue
            }
        } catch {
            if (import.meta.env.DEV) console.warn('Skipping addon with invalid URL:', newItem.installUrl)
          continue
        }

        if (!newItem.manifest && newItem.manifestId && manifestMap[newItem.manifestId as string]) {
          newItem.manifest = manifestMap[newItem.manifestId as string]
        }

        if (newItem.manifest && (newItem.manifest as unknown as Record<string, unknown>).manifest) {
          newItem.manifest = (newItem.manifest as unknown as Record<string, unknown> & { manifest: AddonManifest }).manifest
        }

        if (!newItem.manifest || isPlaceholderManifest(newItem.manifest as AddonManifest)) {
          const known = getKnownManifest(newItem.installUrl as string)
          if (known) newItem.manifest = known
        }

        if (!newItem.manifest) {
          if (import.meta.env.DEV) console.warn(`[AddonStore] Item ${newItem.name || newItem.id} is missing a manifest.Attempting recovery...`)

          if (newItem.installUrl) {
             newItem.manifest = {
              id: 'pending-sync-' + (newItem.id as string),
              name: (newItem.name as string) || 'Recovering Addon...',
              version: '0.0.0',
              description: 'Manifest is being recovered from the source URL.',
              types: [],
              resources: [],
              catalogs: []
            } as AddonManifest
          } else {
            if (import.meta.env.DEV) console.error(`[AddonStore] Skipping item ${newItem.id} - No manifest and no installUrl for recovery.`)
            continue
          }
        }

        const metadata = newItem.metadata && typeof newItem.metadata === 'object'
          ? (() => {
            const md = newItem.metadata as Record<string, unknown>
            return {
              ...(typeof md.customName === 'string' && { customName: md.customName }),
              ...(typeof md.customLogo === 'string' && { customLogo: md.customLogo }),
              ...(typeof md.customDescription === 'string' && { customDescription: md.customDescription }),
            }
          })()
          : undefined
        const catalogOverrides = newItem.catalogOverrides && typeof newItem.catalogOverrides === 'object'
          ? (() => {
            const co = newItem.catalogOverrides as Record<string, unknown>
            return {
              removed: Array.isArray(co.removed)
                ? (co.removed as unknown[]).filter((item: unknown): item is string => typeof item === 'string')
                : [],
              ...(Array.isArray(co.catalogs) && {
                catalogs: (co.catalogs as unknown[]).filter((item: unknown) =>
                  item && typeof item === 'object' &&
                  typeof (item as Record<string, unknown>).id === 'string' &&
                  typeof (item as Record<string, unknown>).type === 'string'
                ) as import('@/types/addon').Catalog[],
              }),
            }
          })()
          : undefined
        const lastUsed = newItem.lastUsed ? new Date(newItem.lastUsed as string | number) : undefined

        const sanitizedItem = {
          id: String(newItem.id),
          name: String(newItem.name || ''),
          installUrl: String(newItem.installUrl || ''),
          sourceType: (newItem.sourceType as SavedAddon['sourceType']) || 'manual',
          ...(typeof newItem.sourceAccountId === 'string' && { sourceAccountId: newItem.sourceAccountId }),
          manifest: newItem.manifest as AddonManifest,
          createdAt: newItem.createdAt ? new Date(newItem.createdAt as string | number) : new Date(),
          updatedAt: new Date(),
          ...(lastUsed && !Number.isNaN(lastUsed.getTime()) && { lastUsed }),
          // strings only -> normalizeTagName -> drop empties -> dedupe
          // (first-seen order), same canonical form as create/update.
          tags: Array.isArray(newItem.tags)
            ? [...new Set(
              (newItem.tags as unknown[])
                .filter((t): t is string => typeof t === 'string')
                .map(normalizeTagName)
                .filter(Boolean)
            )]
            : [],
          profileId: newItem.profileId as string | undefined,
          ...(typeof newItem.sortOrder === 'number' && { sortOrder: newItem.sortOrder }),
          ...(metadata && { metadata }),
          ...(catalogOverrides && { catalogOverrides }),
          ...(typeof newItem.autoRestore === 'boolean' && { autoRestore: newItem.autoRestore }),
          ...(typeof newItem.syncWithInstalled === 'boolean' && { syncWithInstalled: newItem.syncWithInstalled }),
          ...(Array.isArray(newItem.syncAccountIds) && { syncAccountIds: newItem.syncAccountIds.map(String) }),
          note: typeof newItem.note === 'string' ? newItem.note.slice(0, 10000) : undefined,
        }
        const existing = currentLibrary[newItem.id as string]
        if (existing) {
          currentLibrary[existing.id] = {
            ...existing,
            ...sanitizedItem,
            createdAt: existing.createdAt || sanitizedItem.createdAt,
          }
        } else {
          currentLibrary[newItem.id as string] = sanitizedItem
        }
      }

      // Fence hydration before publishing into shared state.
      own.assert()
      // A successful sync/import resolves a corrupt read and may persist again.
      setAddonLibraryCorruptRead(false)
      set({ library: currentLibrary })

      if (isImmediate) {
        own.assert()
        await saveAddonLibrary(currentLibrary)
      } else {
        _saveLibraryDebounced(get)
      }

      if (!isSilent) {
        triggerSync()
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to import library'
      set({ error: message })
      throw error
    } finally {
      set({ loading: false })
    }
  },

  checkAllHealth: async (deferUntilQuiet?: boolean) => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return

    const { lastHealthCheck } = get()
    if (healthRunInFlight) return

    const COOLDOWN = 3 * 60 * 1000
    // A throttled partial sweep may resume as soon as its endpoint window
    // passes, inside the normal cooldown; lastHealthCheck stays truthful.
    const resumeDue = healthRetryAt > 0 && Date.now() >= healthRetryAt
    if (lastHealthCheck && (Date.now() - lastHealthCheck < COOLDOWN) && !resumeDue) {
      if (import.meta.env.DEV) console.log(`[Health] Skipping checkAllHealth(Cooldown: ${Math.round((COOLDOWN - (Date.now() - lastHealthCheck)) / 1000)}s remaining)`)
      return
    }

    healthRunInFlight = true
    const sweepId = ++healthSweepCounter
    activeHealthSweepId = sweepId
    // Captured before any await: a reset, logout, or workspace switch during
    // the quiet wait or the sweep fences every later apply/restore/commit.
    // A newer sweep can only start after reset() cleared the in-flight flag,
    // and reset() also clears activeHealthSweepId, so this sweep stops being
    // current the moment a successor exists.
    const startSessionGen = getSessionGeneration()
    const startWorkspaceKey = getActiveWorkspaceId()
    const startResetEpoch = addonResetEpoch
    const epochAtStart = healthLibraryEpoch
    const isSweepCurrent = () => activeHealthSweepId === sweepId
      && addonResetEpoch === startResetEpoch
      && getSessionGeneration() === startSessionGen
      && getActiveWorkspaceId() === startWorkspaceKey
      && epochAtStart === healthLibraryEpoch
    const fenceValid = isSweepCurrent
    try {
      if (deferUntilQuiet) {
        await waitForPageQuiet()
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
        if (!fenceValid()) return
      }
      set({ checkingHealth: true })
      const { library } = get()
      const addons = Object.values(library)
      // Results are index-aligned with this snapshot array. Identity marks a
      // fresh verdict: the sweep returns the exact snapshot object for
      // entries it never examined (throttled inside the rate window, stopped
      // by the budget, or not dispatched). Those keep their prior/unknown
      // health here and below: no offline flip and no auto-restore. A health
      // object replaced during the sweep (manual edit) also wins over the
      // sweep verdict, checked below by identity against the snapshot health
      // before anything is applied or restored.
      const startIndex = healthResumeIndex
      const throttledUntil = healthRetryAt
      healthResumeIndex = 0
      healthRetryAt = 0
      // The cursor commit is deferred in locals until the fence re-checks
      // after the sweep: a reset during the sweep must not see its cleared
      // cursor written back by this stale sweep's completion report.
      let pendingResume = -1
      let pendingRetryAt = 0
      // Per-index health object restoration may trust: the one this sweep
      // applied, or the untouched snapshot object when it already matched
      // the verdict. Anything else is a newer manual change.
      const trustedHealth: Array<SavedAddon['health']> = []
      const results = await checkAllAddonsHealth(addons, undefined, {
        startIndex,
        throttledUntil,
        onStopped: (resumeIndex, until) => {
          pendingResume = resumeIndex
          pendingRetryAt = until
        },
      })

      if (!isSweepCurrent()) return
      healthResumeIndex = pendingResume < 0 ? 0 : pendingResume
      healthRetryAt = pendingRetryAt

      const current = get().library
      let updatedLibrary: Record<string, SavedAddon> | null = null

      for (let i = 0; i < results.length; i++) {
        const result = results[i]
        if (result === addons[i] || !result.health) continue
        const addon = current[result.id]
        if (!addon || addon.installUrl !== result.installUrl) continue
        // Newer manual health (object replaced since the snapshot) is never
        // overwritten by this sweep's older verdict for the same addon.
        if (addon.health !== addons[i].health) continue

        const isOnline = result.health.isOnline
        if (addon.health?.isOnline === isOnline) {
          trustedHealth[i] = addon.health
          continue
        }

        const health = { isOnline, lastChecked: Date.now() }
        updatedLibrary ??= { ...current }
        updatedLibrary[result.id] = {
          ...addon,
          health,
          updatedAt: new Date(),
        }
        trustedHealth[i] = health
      }

      if (updatedLibrary) {
        set({ library: updatedLibrary, lastHealthCheck: Date.now() })
        saveAddonLibrary(updatedLibrary)
      } else {
        set({ lastHealthCheck: Date.now() })
      }

      for (let i = 0; i < results.length; i++) {
        // A switch landing mid-restoration stops further attempts at once.
        // No cursor/backoff writes here: a successor sweep may own them now.
        if (!isSweepCurrent()) break
        const result = results[i]
        if (result === addons[i] || !result.health) continue
        const addon = get().library[result.id]
        if (!addon || addon.installUrl !== result.installUrl) continue

        const isOnline = result.health.isOnline
        // Restoration trusts only the health this sweep applied (or found
        // already matching); a manual change since wins.
        if (!trustedHealth[i] || addon.health !== trustedHealth[i]) continue

        if (!isOnline && addon.autoRestore) {
          if (restorationManager.canAttemptRestore(addon.installUrl, true)) {
            if (import.meta.env.DEV) console.log(`[Restoration] Attempting recovery for: ${addon.name} `)
            restorationManager.recordAttempt(addon.installUrl)

            try {
              await get().updateSavedAddonManifest(addon.id)
              restorationManager.recordSuccess(addon.installUrl)
              if (import.meta.env.DEV) console.log(`[Restoration] Successfully recovered: ${addon.name} `)
            } catch (err) {
              restorationManager.recordFailure(addon.installUrl)
              if (import.meta.env.DEV) console.warn(`[Restoration] Recovery failed for ${addon.name}: `, err)
            }
          }
        } else if (isOnline && addon.autoRestore) {
          restorationManager.recordSuccess(addon.installUrl)
        }
      }
    } catch (error) {
      if (isSweepCurrent() && import.meta.env.DEV) console.error('Health check failed:', error)
    } finally {
      // Cleanup is owned by sweep id, not by result currency: a sweep that
      // went stale by session/workspace change alone (no reset, no successor)
      // still owns the flag and must clear it below, while a pre-reset sweep
      // whose successor is active must touch nothing at all.
      if (activeHealthSweepId === sweepId) {
        activeHealthSweepId = 0
        healthRunInFlight = false
        set({ checkingHealth: false })
      }
    }
  },

  updateHealthStatus: async (statuses: Array<{ id: string; isOnline: boolean }>) => {
    const library = { ...get().library }
    let hasChanges = false

    statuses.forEach(({ id, isOnline }) => {
      if (library[id]) {
        if (library[id].health?.isOnline !== isOnline) {
          library[id] = {
            ...library[id],
            health: {
              isOnline,
              lastChecked: Date.now(),
            },
          }
          hasChanges = true
        } else {
          library[id] = {
            ...library[id],
            health: {
              isOnline,
              lastChecked: Date.now(),
            },
          }
        }
      }
    })

    if (hasChanges) {
      set({ library })
      _saveLibraryDebounced(get)
    }
  },

  clearError: () => set({ error: null }),

  reset: async () => {
    // A timer armed before the reset must never write the old library after it.
    cancelAddonLibrarySave()
    discardAccountAddonStates()
    discardLatestVersionsSave()
    resetAccountStateBatch()
    _libraryOwnership = null
    // Resume state belongs to the library being discarded, never the next.
    healthResumeIndex = 0
    healthRetryAt = 0
    healthRunInFlight = false
    // Fence any still-in-flight pre-reset sweep: its id is no longer active,
    // so its completion and finally block can never touch the next sweep.
    activeHealthSweepId = 0
    healthLibraryEpoch++
    addonResetEpoch++
    set({
      library: {},
      latestVersions: {},
      manifestChangeHints: {},
      accountStates: {},
      error: null,
      loading: false,
      checkingHealth: false,
      // Back to the initial empty value: a departed workspace's sweep time
      // must not suppress the next workspace's first health sweep.
      lastHealthCheck: undefined,
    })
    // A write that started before the reset must finish before the delete, or it
    // would restore the old session's data after the new one started.
    await settleAccountAddonWrites()
    const [cleared] = await Promise.all([
      clearAddonLibrary(),
      localforage.removeItem('aioman:account-addons'),
    ])
    // An explicit reset may replace a corrupt library, but only after the clear
    // actually ran: a fenced-out clear must keep saves blocked.
    if (cleared) setAddonLibraryCorruptRead(false)
  },
  replaceTransportUrlUniversally: async (savedAddonId, oldUrl, newUrl, accountId, descriptor) => {
    const deployment = await loadAddonDeployment()
    return deployment.replaceTransportUrlUniversally(savedAddonId, oldUrl, newUrl, accountId, descriptor)
  },
}))

libraryRevisions.set(useAddonStore.getState().library, ++libraryRevisionCounter)
useAddonStore.subscribe((state) => {
  libraryRevisions.set(state.library, ++libraryRevisionCounter)
})
setAddonLibraryRevisionSource((library) => libraryRevisions.get(library))

// The batch applier owns the single store commit for a sweep and the one
// coalesced storage write that follows it.
registerAccountStateApplier(async (pending, dirty, isCurrent) => {
  // A reset while the batch was in flight owns the new state; this commit is stale.
  if (!isCurrent()) return
  const accountStates = { ...useAddonStore.getState().accountStates }
  for (const [accountId, state] of pending) accountStates[accountId] = state
  useAddonStore.setState({ accountStates })
  if (dirty) await saveAccountAddonStates(accountStates, isCurrent)
})

// Flush a pending debounced library save on unload or mobile suspension,
// respecting the same ownership fence as the scheduled write.
function flushPendingAddonLibrarySave(): void {
  if (!hasPendingAddonLibrarySave()) return
  cancelAddonLibrarySave()
  if (_libraryOwnership && !_libraryOwnership.current()) return
  const state = useAddonStore.getState()
  if (Object.keys(state.library).length > 0) {
    saveAddonLibrary(state.library).catch(() => {})
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', flushPendingAddonLibrarySave)
  window.addEventListener('pagehide', flushPendingAddonLibrarySave)
  window.addEventListener('beforeunload', flushLatestVersionsSave)
  window.addEventListener('pagehide', flushLatestVersionsSave)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      flushPendingAddonLibrarySave()
      flushLatestVersionsSave()
    }
  })
}
