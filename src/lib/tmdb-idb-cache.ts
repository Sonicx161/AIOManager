// Persistent bounded cache for public TMDB metadata only (no user data or secrets).
export const TMDB_IDB_MAX_ENTRIES = 150
export const TMDB_IDB_TTL_MS = 24 * 60 * 60 * 1000
export const SCHEMA_VERSION = 1

const DB_NAME = 'aiomanager-tmdb-cache'
const STORE_NAME = 'details'

interface TmdbIdbRecord {
    key: string
    value: unknown
    expires: number
    insertedAt: number
    lastUsed: number
    schemaVersion: number
}

let dbPromise: Promise<IDBDatabase | null> | null = null

function invalidateDb(): void {
    dbPromise = null
}

function openDb(): Promise<IDBDatabase | null> {
    if (dbPromise) return dbPromise
    dbPromise = new Promise<IDBDatabase | null>(resolve => {
        if (typeof indexedDB === 'undefined') { resolve(null); return }
        try {
            const request = indexedDB.open(DB_NAME, 1)
            request.onupgradeneeded = () => {
                const db = request.result
                if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME, { keyPath: 'key' })
            }
            request.onsuccess = () => {
                const db = request.result
                db.onclose = () => invalidateDb()
                db.onversionchange = () => {
                    try { db.close() } catch { /* already closing */ }
                    invalidateDb()
                }
                resolve(db)
            }
            request.onerror = () => { invalidateDb(); resolve(null) }
            request.onblocked = () => { invalidateDb(); resolve(null) }
        } catch {
            invalidateDb()
            resolve(null)
        }
    })
    return dbPromise
}

function requestAsPromise<T>(request: IDBRequest<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error ?? new Error('IDB request failed'))
    })
}

function txAsPromise(tx: IDBTransaction): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error ?? new Error('IDB transaction failed'))
        tx.onabort = () => reject(tx.error ?? new Error('IDB transaction aborted'))
    })
}

// Reads stay pure readonly: no touch, no delete; eviction happens on write.
export async function getTmdbIdb<T>(key: string): Promise<T | null> {
    try {
        const db = await openDb()
        if (!db) return null
        const record = await requestAsPromise(db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).get(key) as IDBRequest<TmdbIdbRecord | undefined>)
        if (!record) return null
        if (record.schemaVersion !== SCHEMA_VERSION) return null
        if (record.expires <= Date.now()) return null
        return (record.value ?? null) as T | null
    } catch {
        invalidateDb()
        return null
    }
}

export async function putTmdbIdb(key: string, value: unknown): Promise<void> {
    if (value === null || value === undefined) return
    try {
        const db = await openDb()
        if (!db) return
        // Phase 1 (readonly): snapshot keys/expiry so no readwrite tx spans an await.
        const records = await requestAsPromise(
            db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).getAll() as IDBRequest<TmdbIdbRecord[]>,
        )
        const now = Date.now()
        const stale = records.filter(record => record.expires <= now || record.schemaVersion !== SCHEMA_VERSION)
        const live = records.filter(record => record.expires > now && record.schemaVersion === SCHEMA_VERSION)
        const isNew = !live.some(record => record.key === key)
        let projected = live.length + (isNew ? 1 : 0)
        const evict = new Set(stale.map(record => record.key))
        const oldestFirst = [...live].sort((a, b) => (a.insertedAt ?? a.lastUsed ?? 0) - (b.insertedAt ?? b.lastUsed ?? 0))
        for (const record of oldestFirst) {
            if (projected <= TMDB_IDB_MAX_ENTRIES) break
            if (record.key === key) continue
            evict.add(record.key)
            projected--
        }
        // Phase 2 (readwrite): issue every write synchronously, then await completion only.
        const tx = db.transaction(STORE_NAME, 'readwrite')
        const store = tx.objectStore(STORE_NAME)
        for (const evictKey of evict) store.delete(evictKey)
        store.put({
            key, value, expires: now + TMDB_IDB_TTL_MS, insertedAt: now, lastUsed: now, schemaVersion: SCHEMA_VERSION,
        } satisfies TmdbIdbRecord)
        await txAsPromise(tx)
    } catch {
        invalidateDb()
        /* persistence is best-effort */
    }
}

export async function clearTmdbIdbCache(): Promise<void> {
    try {
        const db = await openDb()
        if (!db) return
        await requestAsPromise(db.transaction(STORE_NAME, 'readwrite').objectStore(STORE_NAME).clear())
    } catch {
        invalidateDb()
        /* best-effort */
    }
}
