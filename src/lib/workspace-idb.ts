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
//
// Result contract: resolves true when the whole transaction committed, false
// when the backend is unavailable (no IndexedDB, database not created yet, or
// the caller's guard no longer holds) so callers may fall back to serial
// writes; their own fence rechecks then still gate every write. A synchronous
// put/delete throw aborts the transaction (nothing lands) and always rejects,
// matching the original executor-throw behavior. Async transaction failures
// (error/abort events) reject only with failureMode 'reject' (strict callers
// such as accounts, which must not retry serially and commit a prefix); the
// default 'unavailable' mode resolves false, preserving the historical
// contract watch storage relies on.
export async function writeWorkspaceEntriesAtomic(
    writes: Array<[string, unknown]>,
    deletes: string[],
    dbName?: string,
    guard?: () => boolean,
    failureMode: 'reject' | 'unavailable' = 'unavailable',
): Promise<boolean> {
    const fail = (resolve: (v: boolean) => void, reject: (e: unknown) => void, error: unknown) => {
        if (failureMode === 'reject') reject(error instanceof Error ? error : new Error(String(error)))
        else resolve(false)
    }
    const rejectSync = (reject: (e: unknown) => void, error: unknown) => {
        reject(error instanceof Error ? error : new Error(String(error)))
    }
    if (typeof indexedDB === 'undefined') return false
    const name = dbName ?? workspaceDbName(getActiveWorkspaceId())
    if (!await workspaceDatabaseExists(name)) return false
    const database = await openDatabase(name)
    if (!database) return false
    try {
        return await new Promise<boolean>((resolve, reject) => {
            let transaction: IDBTransaction
            try {
                transaction = database.transaction(STORE_NAME, 'readwrite')
            } catch {
                resolve(false)
                return
            }
            // Rechecked synchronously here, after the existence/open awaits and
            // immediately before any put is enqueued: no other task can run
            // between this check and the put loop below.
            if (guard && !guard()) {
                transaction.abort()
                resolve(false)
                return
            }
            const store = transaction.objectStore(STORE_NAME)
            try {
                for (const [key, value] of writes) store.put(value, key)
                for (const key of deletes) store.delete(key)
            } catch (error) {
                // A synchronous put failure (e.g. uncloneable value) must abort
                // the whole transaction, not commit the prefix already queued,
                // and rejects in both modes (original executor-throw behavior).
                transaction.abort()
                rejectSync(reject, error)
                return
            }
            transaction.oncomplete = () => resolve(true)
            transaction.onerror = () => fail(resolve, reject, transaction.error ?? new Error('IndexedDB transaction failed'))
            transaction.onabort = () => fail(resolve, reject, transaction.error ?? new Error('IndexedDB transaction aborted'))
        })
    } finally {
        database.close()
    }
}
