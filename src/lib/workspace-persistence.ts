// Route localforage calls to a separate IndexedDB database for each workspace.

export const WORKSPACE_DB_PREFIX = 'aiom-ws-'
export const ANON_WORKSPACE_ID = 'anon'

// Keep the legacy database available for one-time migration.
export const LEGACY_DB_NAME = 'localforage'
export const LEGACY_MIGRATED_FLAG = 'aiom:legacy-storage-migrated'
const LEGACY_CHECKED_KEY = 'aiom:legacy-storage-checked'

const SYNC_STATE_KEY = 'aioman-sync'
const SYNC_STATE_LAST_GOOD_KEY = 'aioman-sync:last-good'

export interface AsyncKV {
    getItem<T = unknown>(key: string): Promise<T | null>
    setItem(key: string, value: unknown): Promise<void>
    removeItem(key: string): Promise<void>
    keys(): Promise<string[]>
    clear(): Promise<void>
    // Atomic multi-key write into this store's own database; resolves false
    // when the database is unavailable so callers fall back to serial writes,
    // and rejects on genuine transaction failure (nothing committed).
    batch?(writes: Array<[string, unknown]>, deletes: string[], guard?: () => boolean): Promise<boolean>
}

type LF = typeof import('localforage')

export function sanitizeWorkspaceId(id: unknown): string {
    if (typeof id !== 'string') return ANON_WORKSPACE_ID
    return id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || ANON_WORKSPACE_ID
}

export function workspaceDbName(id: string): string {
    return WORKSPACE_DB_PREFIX + sanitizeWorkspaceId(id)
}

// Read the workspace id before importing stores.
export function resolveWorkspaceIdFromSnapshot(...snapshots: Array<string | null | undefined>): string {
    for (const raw of snapshots) {
        if (!raw) continue
        try {
            const parsed = JSON.parse(raw) as { state?: { auth?: { id?: unknown } } }
            const id = parsed?.state?.auth?.id
            if (typeof id === 'string' && id) return sanitizeWorkspaceId(id)
        } catch { /* corrupt snapshot: try the next source */ }
    }
    return ANON_WORKSPACE_ID
}

function workspaceIdFromStorage(): string {
    if (typeof localStorage === 'undefined') return ANON_WORKSPACE_ID
    try {
        return resolveWorkspaceIdFromSnapshot(localStorage.getItem(SYNC_STATE_KEY), localStorage.getItem(SYNC_STATE_LAST_GOOD_KEY))
    } catch {
        return ANON_WORKSPACE_ID
    }
}

export function kvFromLocalforage(instance: LF): AsyncKV {
    return {
        getItem: key => instance.getItem(key),
        setItem: async (key, value) => { await instance.setItem(key, value) },
        removeItem: key => instance.removeItem(key),
        keys: () => instance.keys(),
        clear: () => instance.clear(),
    }
}

let localforagePromise: Promise<LF> | null = null
let forwardersInstalled = false

// No 'batch' forwarding: account paths use pinned per-workspace stores
// (see accountStore), so the singleton needs no batch entry point.
const FORWARDED_METHODS = ['getItem', 'setItem', 'removeItem', 'clear', 'keys'] as const

// Existing localforage consumers share these workspace-aware forwarders.
function installForwarders(instance: LF): void {
    if (forwardersInstalled) return
    forwardersInstalled = true
    for (const method of FORWARDED_METHODS) {
        const forwarder = (...args: unknown[]): unknown => {
            const target = getActivePersistence() as unknown as Record<string, (...callArgs: unknown[]) => unknown>
            // Resolve the active workspace synchronously at call time. The
            // method is invoked on its receiver to preserve binding.
            return target[method](...args)
        }
        ;(instance as unknown as Record<string, unknown>)[method] = forwarder
    }
}

// localforage is a boot-costly chunk: load it on the first real IDB call and
// route the shared singleton to the active workspace as soon as it lands.
export function getLocalforage(): Promise<LF> {
    localforagePromise ??= import('localforage').then(module => {
        // Types are `export =`; Vite interop exposes the singleton as default.
        const instance = (module as unknown as { default?: LF }).default ?? module
        installForwarders(instance)
        return instance
    })
    return localforagePromise
}

// Call before the stores that import localforage directly start reading.
export async function ensureWorkspaceStorageRouting(): Promise<void> {
    await getLocalforage()
}

export async function createLegacyStore(): Promise<LF> {
    const localforage = await getLocalforage()
    return localforage.createInstance({ name: LEGACY_DB_NAME, storeName: 'keyvaluepairs' })
}

type StoreFactory = (dbName: string) => AsyncKV
// Each workspace's AsyncKV resolves its localforage instance on first use, so
// importing this module (boot) never pulls localforage by itself.
const storeFactory: StoreFactory = dbName => {
    let instance: Promise<LF> | null = null
    const getInstance = () => (instance ??= getLocalforage().then(localforage => localforage.createInstance({ name: dbName, storeName: 'keyvaluepairs' })))
    return {
        getItem: async <T = unknown>(key: string) => (await getInstance()).getItem<T>(key),
        setItem: async (key, value) => { await (await getInstance()).setItem(key, value) },
        removeItem: async (key) => { await (await getInstance()).removeItem(key) },
        keys: async () => (await getInstance()).keys(),
        clear: async () => { await (await getInstance()).clear() },
        // Bound to this workspace's database at factory time. The atomic helper
        // writes raw IndexedDB, so it runs only when this store's instance
        // actually selected IndexedDB; on a fallback driver it would land in a
        // database localforage never reads, so report unavailable (false) and
        // let callers use serial localforage writes.
        batch: async (writes, deletes, guard) => {
            let inst: LF
            try {
                const lf = await getLocalforage()
                inst = await getInstance()
                await inst.ready()
                const indexedDbDriver = (lf as unknown as { INDEXEDDB?: string }).INDEXEDDB ?? 'asyncStorage'
                if (await inst.driver() !== indexedDbDriver) return false
            } catch {
                return false
            }
            const { writeWorkspaceEntriesAtomic } = await import('./workspace-idb')
            return writeWorkspaceEntriesAtomic(writes, deletes, dbName, guard, 'reject')
        },
    }
}

let activeWorkspaceId = ANON_WORKSPACE_ID
const workspaceStores = new Map<string, AsyncKV>()
const workspaceListeners = new Set<() => void>()

export function subscribeWorkspaceChanges(listener: () => void): () => void {
    workspaceListeners.add(listener)
    return () => { workspaceListeners.delete(listener) }
}

export function getActiveWorkspaceId(): string {
    return activeWorkspaceId
}

export function getActivePersistence(): AsyncKV {
    return workspaceStoreFor(activeWorkspaceId)
}

// The dedicated persistence instance for one workspace, regardless of which
// workspace is currently active. Long-running work captures this at enqueue
// time so a workspace switch mid-flight cannot redirect its writes.
export function getWorkspacePersistence(id: string): AsyncKV {
    return workspaceStoreFor(id)
}

function workspaceStoreFor(id: string): AsyncKV {
    const key = sanitizeWorkspaceId(id)
    let store = workspaceStores.get(key)
    if (!store) {
        store = storeFactory(workspaceDbName(key))
        workspaceStores.set(key, store)
    }
    return store
}

// Switch persistence before identity transitions dispatch any storage work.
export function setActiveWorkspace(id: string): void {
    const next = sanitizeWorkspaceId(id)
    if (next === activeWorkspaceId) return
    activeWorkspaceId = next
    workspaceStoreFor(next)
    workspaceListeners.forEach(listener => listener())
}

// Claim legacy data for one workspace before copying. Retry partial copies for that owner,
// preserving existing values; delete originals only after every key is covered.
// Returns true only when no legacy data is left to retry.
export async function migrateLegacyIntoWorkspace(legacy: AsyncKV, workspace: AsyncKV, workspaceId: string): Promise<boolean> {
    const claimed = await legacy.getItem<string>(LEGACY_MIGRATED_FLAG)
    const legacyKeys = (await legacy.keys()).filter(key => key !== LEGACY_MIGRATED_FLAG)
    if (claimed && claimed !== workspaceId) return legacyKeys.length === 0
    if (legacyKeys.length === 0) {
        await legacy.setItem(LEGACY_MIGRATED_FLAG, workspaceId)
        return true
    }
    if (!claimed) {
        await legacy.setItem(LEGACY_MIGRATED_FLAG, workspaceId)
    }

    const existing = new Set(await workspace.keys())
    let failed = 0
    for (const key of legacyKeys) {
        if (existing.has(key)) continue
        try {
            const value = await legacy.getItem(key)
            if (value === null || value === undefined) continue
            await workspace.setItem(key, value)
        } catch (error) {
            failed += 1
            console.warn(`[Workspace] Legacy key ${key} was not migrated:`, error)
        }
    }
    // Keep originals after a partial copy so the next boot can retry.
    if (failed === 0) {
        for (const key of legacyKeys) {
            try { await legacy.removeItem(key) } catch { failed += 1 }
        }
    }
    return failed === 0
}

// True when a legacy database may exist. Without indexedDB.databases() the only
// safe answer is "look", so an unknown platform takes the migration path once.
async function legacyDatabaseMayExist(): Promise<boolean> {
    if (typeof indexedDB === 'undefined') return false
    const factory = indexedDB as IDBFactory & { databases?: () => Promise<Array<{ name?: string }>> }
    if (!factory.databases) return true
    try {
        return (await factory.databases.call(indexedDB)).some(db => db.name === LEGACY_DB_NAME)
    } catch {
        return true
    }
}

function legacyChecked(): boolean {
    try { return localStorage.getItem(LEGACY_CHECKED_KEY) === '1' } catch { return false }
}

function markLegacyChecked(): void {
    try { localStorage.setItem(LEGACY_CHECKED_KEY, '1') } catch { /* storage blocked: retried next boot */ }
}

export async function initWorkspacePersistence(): Promise<void> {
    setActiveWorkspace(workspaceIdFromStorage())
    // Once the legacy DB has been checked, boot never loads localforage for it.
    if (legacyChecked()) return
    if (!(await legacyDatabaseMayExist())) { markLegacyChecked(); return }

    // Legacy key renames read the raw singleton, so they run before routing.
    try {
        const { migrateLocalforageKeys } = await import('./storage-migration')
        await migrateLocalforageKeys()
    } catch (error) {
        console.warn('[Workspace] Legacy key migration skipped:', error)
    }
    try {
        const legacy = kvFromLocalforage(await createLegacyStore())
        const completed = await migrateLegacyIntoWorkspace(legacy, getActivePersistence(), getActiveWorkspaceId())
        // A partial copy keeps its originals for retry, so only a full one is final.
        if (completed) markLegacyChecked()
    } catch (error) {
        console.warn('[Workspace] Legacy storage migration skipped:', error)
    }
}
