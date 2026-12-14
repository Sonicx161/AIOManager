// Atomic multi-record writes into the active workspace IndexedDB. Only attempted when
// the database exists: opening a missing one would break localforage's later upgrade.

import { getActiveWorkspaceId, workspaceDbName } from './workspace-persistence'

const STORE_NAME = 'keyvaluepairs'

async function workspaceDatabaseExists(name: string): Promise<boolean> {
    const factory = indexedDB as IDBFactory & { databases?: () => Promise<Array<{ name?: string }>> }
    if (typeof factory.databases !== 'function') return false
    try {
        const databases = await factory.databases()
        return databases.some(database => database.name === name)
    } catch {
        return false
    }
}

function openDatabase(name: string): Promise<IDBDatabase | null> {
    return new Promise(resolve => {
        let request: IDBOpenDBRequest
        try {
            request = indexedDB.open(name)
        } catch {
            resolve(null)
            return
        }
        request.onsuccess = () => {
            const database = request.result
            if (!database.objectStoreNames.contains(STORE_NAME)) {
                database.close()
                resolve(null)
                return
            }
            resolve(database)
        }
        request.onerror = () => resolve(null)
        request.onblocked = () => resolve(null)
    })
}

// The database name is captured by the caller at enqueue time: a save begun for
// workspace A must keep writing to A's database even if the active workspace has
// since switched to B. The default (active workspace) exists only for callers
// that have no captured workspace of their own.
export async function writeWorkspaceEntriesAtomic(writes: Array<[string, unknown]>, deletes: string[], dbName?: string): Promise<boolean> {
    if (typeof indexedDB === 'undefined') return false
    const name = dbName ?? workspaceDbName(getActiveWorkspaceId())
    if (!await workspaceDatabaseExists(name)) return false
    const database = await openDatabase(name)
    if (!database) return false
    try {
        return await new Promise<boolean>(resolve => {
            let transaction: IDBTransaction
            try {
                transaction = database.transaction(STORE_NAME, 'readwrite')
            } catch {
                resolve(false)
                return
            }
            const store = transaction.objectStore(STORE_NAME)
            for (const [key, value] of writes) store.put(value, key)
            for (const key of deletes) store.delete(key)
            transaction.oncomplete = () => resolve(true)
            transaction.onerror = () => resolve(false)
            transaction.onabort = () => resolve(false)
        })
    } finally {
        database.close()
    }
}
