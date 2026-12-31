import { triggerSync } from '@/lib/sync-trigger'
import { create } from 'zustand'
import { VaultKey, VaultState } from '@/types/vault'
import { encrypt, decrypt } from '@/lib/crypto'
import { useAuthStore } from '@/store/authStore'
import localforage from 'localforage'
import { captureSyncOwnership, type SyncOwnership } from './sync-store-helpers'
import { subscribeWorkspaceChanges } from '@/lib/workspace-persistence'

const STORAGE_KEY = 'aioman:key-vault'
const TOMBSTONE_KEY = `${STORAGE_KEY}:tombstones`

let _vaultQueue: Promise<void> = Promise.resolve()
let _vaultRuntimeGeneration = 0
// Generation of the initialize call that owns the store's loading flag.
let _initSeq = 0

export interface VaultTombstone {
    id: string
    deletedAt: number
}

interface VaultStore extends VaultState {
    tombstones: VaultTombstone[]
    initialize: (ownership?: SyncOwnership) => Promise<void>
    addKey: (key: Omit<VaultKey, 'id' | 'updatedAt'>) => Promise<void>
    removeKey: (id: string) => Promise<void>
    updateKey: (id: string, key: Partial<VaultKey>) => Promise<void>
    clearVault: () => Promise<void>
    resetRuntime: () => void
    importVault: (keys: VaultKey[], tombstones?: VaultTombstone[], ownership?: SyncOwnership) => Promise<void>
    saveFailed: boolean
}

function normalizeTombstones(tombstones: unknown): VaultTombstone[] {
    if (!Array.isArray(tombstones)) return []
    const merged = new Map<string, VaultTombstone>()
    for (const item of tombstones) {
        if (!item || typeof item !== 'object') continue
        const raw = item as Record<string, unknown>
        if (typeof raw.id !== 'string') continue
        const deletedAt = typeof raw.deletedAt === 'number' ? raw.deletedAt : Number(raw.deletedAt)
        if (!Number.isFinite(deletedAt)) continue
        const existing = merged.get(raw.id)
        if (!existing || deletedAt > existing.deletedAt) {
            merged.set(raw.id, { id: raw.id, deletedAt })
        }
    }
    return Array.from(merged.values())
}

export function mergeTombstones(...sets: VaultTombstone[][]): VaultTombstone[] {
    return normalizeTombstones(sets.flat())
}

function canonicalVaultKey(key: VaultKey): string {
    const sorted: Record<string, unknown> = {}
    for (const field of Object.keys(key).sort()) {
        sorted[field] = (key as unknown as Record<string, unknown>)[field]
    }
    return JSON.stringify(sorted)
}

async function persistTombstones(tombstones: VaultTombstone[], ownership?: SyncOwnership) {
    // Fence each vault persistence dispatch after awaiting earlier writes.
    ownership?.assert()
    await localforage.setItem(TOMBSTONE_KEY, tombstones)
}

export const useVaultStore = create<VaultStore>((set, get) => ({
    keys: [],
    tombstones: [],
    isLocked: true,
    loading: false,
    error: null,
    saveFailed: false,

    initialize: async (ownership?: SyncOwnership) => {
        // Capture ownership before the first read, including non-hydration callers.
        const own = ownership ?? captureSyncOwnership()
        const generation = _vaultRuntimeGeneration
        const { encryptionKey } = useAuthStore.getState()
        if (!encryptionKey) {
            own.assert()
            set({ isLocked: true })
            return
        }

        // Serialize initialization with the mutators on the same queue. An unqueued
        // initialize can read the OLD persisted vault while a queued addKey is still
        // encrypting, then publish its stale snapshot after the add completed - erasing
        // the saved key from memory, which the next queued import persists durably. The
        // queued body must not wait on the queue again (its callers already do).
        const op = _vaultQueue.then(async () => {
            own.assert()
            const initSeq = ++_initSeq
            set({ loading: true, error: null })
            // Publish only while ownership-current and still the latest initialize.
            const mine = () => own.current() && generation === _vaultRuntimeGeneration && _initSeq === initSeq
            try {
                const tombstones = normalizeTombstones(await localforage.getItem<VaultTombstone[]>(TOMBSTONE_KEY))
                own.assert()
                const encryptedData = await localforage.getItem<string>(STORAGE_KEY)
                own.assert()
                if (!encryptedData) {
                    if (mine()) set({ keys: [], tombstones, isLocked: false, loading: false })
                    return
                }

                const decryptedData = await decrypt(encryptedData, encryptionKey)
                const parsed: unknown = JSON.parse(decryptedData)
                if (!Array.isArray(parsed) || !parsed.every(e => e !== null && typeof e === 'object' && typeof (e as { id?: unknown }).id === 'string' && typeof (e as { value?: unknown }).value === 'string')) {
                    throw new Error('Vault payload has unexpected shape')
                }
                const parsedKeys = parsed as VaultKey[]
                const tombstoneById = new Map(tombstones.map(t => [t.id, t.deletedAt]))
                const keys = parsedKeys.filter(k => (tombstoneById.get(k.id) ?? -1) < (k.updatedAt || 0))
                // Recheck ownership before publishing hydrated state.
                own.assert()
                if (mine()) set({ keys, tombstones, isLocked: false, loading: false })
            } catch (error) {
                if (import.meta.env.DEV) console.error('Failed to initialize vault:', error)

                if (mine()) set({ isLocked: true, error: 'Vault could not be unlocked. Sign in again to restore syncing.' })
            } finally {
                // The latest initialize owns the store: clear loading, or on ownership
                // loss clear keys too; keeping isLocked true makes the next push
                // re-initialize instead of exporting an empty vault.
                if (_initSeq === initSeq) {
                    if (own.current() && generation === _vaultRuntimeGeneration) set({ loading: false })
                    else set({ keys: [], isLocked: true, error: null, loading: false })
                }
            }
        })
        _vaultQueue = op.catch(() => { })
        return op
    },

    addKey: (newKey) => {
        const generation = _vaultRuntimeGeneration
        // The queue survives a failed op, but the caller still gets the real outcome.
        const op = _vaultQueue.then(async () => {
            if (generation !== _vaultRuntimeGeneration) return
            const { encryptionKey } = useAuthStore.getState()
            if (!encryptionKey) throw new Error('Session expired. Sign in again to continue.')
            if (get().isLocked && !get().loading) throw new Error('Session expired. Sign in again to continue.')

            const key: VaultKey = {
                ...newKey,
                id: crypto.randomUUID(),
                updatedAt: Date.now(),
            }

            const updatedKeys = [...get().keys, key]
            try {
                const encryptedData = await encrypt(JSON.stringify(updatedKeys), encryptionKey)
                if (generation !== _vaultRuntimeGeneration) return
                await localforage.setItem(STORAGE_KEY, encryptedData)
            } catch (err) {
                if (import.meta.env.DEV) console.error('[VaultStore] Failed to persist addKey:', err)
                throw new Error('Failed to save key to vault. Please try again.')
            }

            if (generation !== _vaultRuntimeGeneration) return
            set({ keys: updatedKeys, tombstones: get().tombstones.filter(t => t.id !== key.id), saveFailed: false })
            triggerSync()
        })
        _vaultQueue = op.catch(() => {
            if (generation === _vaultRuntimeGeneration) set({ saveFailed: true })
        })
        return op
    },

    removeKey: (id) => {
        const generation = _vaultRuntimeGeneration
        const op = _vaultQueue.then(async () => {
            if (generation !== _vaultRuntimeGeneration) return
            const { encryptionKey } = useAuthStore.getState()
            if (!encryptionKey) throw new Error('Session expired. Sign in again to continue.')
            if (get().isLocked && !get().loading) throw new Error('Session expired. Sign in again to continue.')

            const updatedKeys = get().keys.filter((k) => k.id !== id)
            const tombstones = mergeTombstones(get().tombstones, [{ id, deletedAt: Date.now() }])
            try {
                const encryptedData = await encrypt(JSON.stringify(updatedKeys), encryptionKey)
                if (generation !== _vaultRuntimeGeneration) return
                // Write-ahead tombstone : persist the tombstone before the
                // key payload, so a payload-write failure cannot resurrect the
                // removed key on the next pull - the durable tombstone filters it.
                await persistTombstones(tombstones)
                if (generation !== _vaultRuntimeGeneration) return
                await localforage.setItem(STORAGE_KEY, encryptedData)
            } catch (err) {
                if (import.meta.env.DEV) console.error('[VaultStore] Failed to persist removeKey:', err)
                throw new Error('Failed to remove key from vault. Please try again.')
            }

            if (generation !== _vaultRuntimeGeneration) return
            set({ keys: updatedKeys, tombstones, saveFailed: false })
            triggerSync()
        })
        _vaultQueue = op.catch(() => {
            if (generation === _vaultRuntimeGeneration) set({ saveFailed: true })
        })
        return op
    },

    updateKey: (id, updates) => {
        const generation = _vaultRuntimeGeneration
        const op = _vaultQueue.then(async () => {
            if (generation !== _vaultRuntimeGeneration) return
            const { encryptionKey } = useAuthStore.getState()
            if (!encryptionKey) throw new Error('Session expired. Sign in again to continue.')
            if (get().isLocked && !get().loading) throw new Error('Session expired. Sign in again to continue.')

            const updatedKeys = get().keys.map((k) =>
                k.id === id ? { ...k, ...updates, updatedAt: Date.now() } : k
            )
            try {
                const encryptedData = await encrypt(JSON.stringify(updatedKeys), encryptionKey)
                if (generation !== _vaultRuntimeGeneration) return
                await localforage.setItem(STORAGE_KEY, encryptedData)
            } catch (err) {
                if (import.meta.env.DEV) console.error('[VaultStore] Failed to persist updateKey:', err)
                throw new Error('Failed to update key in vault. Please try again.')
            }

            if (generation !== _vaultRuntimeGeneration) return
            set({ keys: updatedKeys, saveFailed: false })
            triggerSync()
        })
        _vaultQueue = op.catch(() => {
            if (generation === _vaultRuntimeGeneration) set({ saveFailed: true })
        })
        return op
    },

    clearVault: () => {
        const generation = _vaultRuntimeGeneration
        const op = _vaultQueue.then(async () => {
            // Tombstones are captured at execution time (inside the queue), so a
            // key added while this clear was queued is tombstoned too, not resurrected.
            const tombstones = mergeTombstones(
                get().tombstones,
                get().keys.map(key => ({ id: key.id, deletedAt: Date.now() }))
            )
            try {
                // Write-ahead tombstones : persist tombstones before removing
                // the key payload, so a remove failure cannot leave cleared keys
                // without durable tombstones to filter them on the next pull.
                await persistTombstones(tombstones)
                if (generation !== _vaultRuntimeGeneration) return
                await localforage.removeItem(STORAGE_KEY)
            } catch (err) {
                if (import.meta.env.DEV) console.error('[VaultStore] Failed to clear vault:', err)
                throw new Error('Failed to clear vault. Please try again.')
            }
            if (generation !== _vaultRuntimeGeneration) return
            const { encryptionKey } = useAuthStore.getState()
            set({ keys: [], tombstones, isLocked: !encryptionKey })
            triggerSync()
        })
        _vaultQueue = op.catch(() => {
            if (generation === _vaultRuntimeGeneration) set({ saveFailed: true })
        })
        return op
    },

    resetRuntime: () => {
        _vaultRuntimeGeneration += 1
        set({ keys: [], tombstones: [], isLocked: true, loading: false, error: null, saveFailed: false })
    },

    importVault: (keys, tombstones = [], ownership?: SyncOwnership) => {
        const own = ownership ?? captureSyncOwnership()
        const generation = _vaultRuntimeGeneration
        // Runs on the same queue as the mutators so it merges against their latest state.
        const op = _vaultQueue.then(() => importVaultInner(keys, tombstones, own, generation))
        _vaultQueue = op.catch(() => { })
        return op
    }
}))

async function importVaultInner(keys: VaultKey[], tombstones: VaultTombstone[], own: SyncOwnership, generation: number): Promise<void> {
    if (import.meta.env.DEV) console.log('[VaultStore] Attempting to import vault keys. Count:', keys?.length)
    const { encryptionKey } = useAuthStore.getState()
    if (!encryptionKey) {
        if (import.meta.env.DEV) console.warn('[VaultStore] Cannot import vault while locked. Keys will be ignored.')
        return
    }

    if (generation !== _vaultRuntimeGeneration) return

    if (!keys || !Array.isArray(keys)) {
        if (import.meta.env.DEV) console.warn('[VaultStore] Invalid keys format for import:', keys)
        return
    }

    const currentKeys = useVaultStore.getState().keys
    const mergedTombstones = mergeTombstones(useVaultStore.getState().tombstones, tombstones)
    const hasIncomingTombstones = normalizeTombstones(tombstones).length > 0
    if (keys.length === 0 && !hasIncomingTombstones && currentKeys.length > 0) {
        if (import.meta.env.DEV) console.warn('[VaultStore] Anti-wipe: refusing to import empty vault over existing keys.')
        return
    }

    const tombstoneById = new Map(mergedTombstones.map(t => [t.id, t]))
    const mergedById = new Map(currentKeys.map(k => [k.id, k]))
    for (const key of keys) {
        if (!key?.id) continue
        const deletedAt = tombstoneById.get(key.id)?.deletedAt ?? 0
        const keyUpdatedAt = typeof key.updatedAt === 'number' ? key.updatedAt : Number(key.updatedAt || 0)
        if (deletedAt >= keyUpdatedAt) continue

        const existing = mergedById.get(key.id)
        const existingUpdatedAt = existing?.updatedAt ?? 0
        if (!existing || keyUpdatedAt > existingUpdatedAt) {
            mergedById.set(key.id, key)
        } else if (keyUpdatedAt === existingUpdatedAt && canonicalVaultKey(key) > canonicalVaultKey(existing)) {
            mergedById.set(key.id, key)
        }
    }

    for (const tombstone of mergedTombstones) {
        const existing = mergedById.get(tombstone.id)
        if (existing && tombstone.deletedAt >= (existing.updatedAt || 0)) {
            mergedById.delete(tombstone.id)
        }
    }

    const mergedKeys = Array.from(mergedById.values())
    const encryptedData = await encrypt(JSON.stringify(mergedKeys), encryptionKey)
    // Tombstones persist before keys (crash window cannot resurrect), each
    // write fenced separately, then state publication is fenced.
    if (generation !== _vaultRuntimeGeneration) return
    own.assert()
    await persistTombstones(mergedTombstones, own)
    if (generation !== _vaultRuntimeGeneration) return
    own.assert()
    await localforage.setItem(STORAGE_KEY, encryptedData)
    if (generation !== _vaultRuntimeGeneration) return
    own.assert()

    useVaultStore.setState({ keys: mergedKeys, tombstones: mergedTombstones, isLocked: false })
    if (import.meta.env.DEV) console.log('[VaultStore] Vault import successful (merged', keys.length, 'keys into', mergedKeys.length, 'total).')
}

useAuthStore.subscribe((state, prevState) => {
    if (state.encryptionKey && !prevState.encryptionKey) {
        // Fire-and-forget: a superseded initialize rejects with ownership
        // lost, which must never surface as an unhandled rejection.
        useVaultStore.getState().initialize().then(() => {
            import('@/store/providerStore').then(({ useProviderStore }) => {
                useProviderStore.getState().hydrateAndRefresh()
            }).catch(() => {})
        }).catch(() => {})
    } else if (!state.encryptionKey && prevState.encryptionKey) {
        useVaultStore.getState().resetRuntime()
    }
})

subscribeWorkspaceChanges(() => {
    useVaultStore.getState().resetRuntime()
})

if (useAuthStore.getState().encryptionKey) {
    useVaultStore.getState().initialize().then(() => {
        import('@/store/providerStore').then(({ useProviderStore }) => {
            useProviderStore.getState().hydrateAndRefresh()
        }).catch(() => {})
    }).catch(() => {})
}
