// Persistent bounded cache for public TMDB metadata only (no user data or secrets).
export const TMDB_IDB_MAX_ENTRIES = 150
export const TMDB_IDB_TTL_MS = 24 * 60 * 60 * 1000
export const SCHEMA_VERSION = 1

const DB_NAME = 'aiomanager-tmdb-cache'
const STORE_NAME = 'details'
const DB_VERSION = 2
// Eviction metadata is read through this index, so stored payloads stay unloaded.
const META_INDEX = 'meta'

interface TmdbIdbRecord {
    key: string
    value: unknown
    expires: number
    insertedAt: number
    lastUsed: number
    schemaVersion: number
}

type TmdbIdbMeta = Pick<TmdbIdbRecord, 'key' | 'expires' | 'insertedAt' | 'schemaVersion'>

let dbPromise: Promise<IDBDatabase | null> | null = null

function invalidateDb(): void {
    dbPromise = null
}

function openDb(): Promise<IDBDatabase | null> {
    if (dbPromise) return dbPromise
    dbPromise = new Promise<IDBDatabase | null>(resolve => {
        if (typeof indexedDB === 'undefined') { resolve(null); return }
        try {
            let blocked = false
            const request = indexedDB.open(DB_NAME, DB_VERSION)
            request.onupgradeneeded = () => {
                const db = request.result
                const store = db.objectStoreNames.contains(STORE_NAME)
                    ? request.transaction!.objectStore(STORE_NAME)
                    : db.createObjectStore(STORE_NAME, { keyPath: 'key' })
                if (!store.indexNames.contains(META_INDEX)) {
                    store.createIndex(META_INDEX, ['schemaVersion', 'expires', 'insertedAt'])
                }
            }
            request.onsuccess = () => {
                const db = request.result
                if (blocked) { db.close(); return }
                db.onclose = () => invalidateDb()
                db.onversionchange = () => {
                    try { db.close() } catch { /* already closing */ }
                    invalidateDb()
                }
                resolve(db)
            }
            request.onerror = () => { invalidateDb(); resolve(null) }
            request.onblocked = () => { blocked = true; invalidateDb(); resolve(null) }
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

async function readMeta(store: IDBObjectStore): Promise<TmdbIdbMeta[]> {
    const entries = await new Promise<TmdbIdbMeta[]>((resolve, reject) => {
        const collected: TmdbIdbMeta[] = []
        const request = store.index(META_INDEX).openKeyCursor()
        request.onsuccess = () => {
            const cursor = request.result
            if (!cursor) { resolve(collected); return }
            const [schemaVersion, expires, insertedAt] = cursor.key as [number, number, number]
            collected.push({ key: String(cursor.primaryKey), schemaVersion, expires, insertedAt })
            cursor.continue()
        }
        request.onerror = () => reject(request.error ?? new Error('IDB cursor failed'))
    })
    // Records missing an indexed field are invisible to the index; treat them as stale.
    const seen = new Set(entries.map(entry => entry.key))
    for (const key of await requestAsPromise(store.getAllKeys())) {
        if (!seen.has(String(key))) entries.push({ key: String(key), expires: 0, insertedAt: 0, schemaVersion: -1 })
    }
    return entries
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
        // Serialize eviction and insertion across tabs to enforce the cap.
        const tx = db.transaction(STORE_NAME, 'readwrite')
        const store = tx.objectStore(STORE_NAME)
        const entries = await readMeta(store)
        const now = Date.now()
        // A synchronous clone error must leave the old entries intact.
        store.put({
            key, value, expires: now + TMDB_IDB_TTL_MS, insertedAt: now, lastUsed: now, schemaVersion: SCHEMA_VERSION,
        } satisfies TmdbIdbRecord)
        const live: TmdbIdbMeta[] = []
        for (const entry of entries) {
            if (entry.key === key) continue
            if (entry.expires <= now || entry.schemaVersion !== SCHEMA_VERSION) store.delete(entry.key)
            else live.push(entry)
        }
        if (live.length >= TMDB_IDB_MAX_ENTRIES) {
            live.sort((a, b) => a.insertedAt - b.insertedAt || indexedDB.cmp(a.key, b.key))
            const excess = live.length + 1 - TMDB_IDB_MAX_ENTRIES
            for (let i = 0; i < excess; i++) store.delete(live[i].key)
        }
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
