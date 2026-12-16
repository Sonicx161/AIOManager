// Chunked record persistence: an ordered index plus one record per item. Each save
// commits a new index generation only after its records are durable.

export interface ChunkStorageKV {
    getItem<T = unknown>(key: string): Promise<T | null>
    setItem(key: string, value: unknown): Promise<unknown>
    removeItem(key: string): Promise<void>
    keys?(): Promise<string[]>
}

export interface ChunkIndex {
    version?: number
    // Shape written by the first chunked release; still accepted so an index made
    // before the generation/hash commit point can be upgraded on the next save.
    v?: number
    iid: string
    gen?: string
    ids: string[]
    hashes?: Record<string, string>
}

export interface ChunkedLoad<T> {
    values: T[] | null
    corrupt: boolean
    legacy: boolean
}

export interface ChunkWriteOptions<T> {
    prepare?: (value: T) => T
    // The workspace this write belongs to, checked before every storage call so a
    // switch mid-save aborts without writing into the new workspace.
    scope?: () => string
    authorized?: () => boolean
}

export interface ChunkedRecords<T> {
    load(): Promise<T[] | null>
    loadWithStatus(): Promise<ChunkedLoad<T>>
    save(values: T[], options?: ChunkWriteOptions<T>): Promise<void>
    clear(options?: Pick<ChunkWriteOptions<T>, 'scope' | 'authorized'>): Promise<void>
}

export interface ChunkedRecordsOptions<T> {
    kv: ChunkStorageKV
    indexKey: string
    itemPrefix: string
    legacyKey?: string
    version: number
    idOf: (value: T) => string
    revive?: (raw: unknown) => T | null
    parseLegacy?: (raw: unknown) => T[] | null
}

interface CacheEntry<T> {
    value: T
    // Null when prepare transformed the record: the raw object is not a reliable
    // key for "already prepared", so the next save runs prepare again.
    rawHash: string | null
    preparedHash: string
}

function indexVersion(index: ChunkIndex): number | undefined {
    return index.version ?? index.v
}

function indexHashes(index: ChunkIndex | null): Record<string, string> | null {
    const hashes = index?.hashes
    if (!hashes || typeof hashes !== 'object') return null
    return hashes
}

function isChunkIndex(value: unknown, version: number): value is ChunkIndex {
    if (!value || typeof value !== 'object') return false
    const index = value as ChunkIndex
    return indexVersion(index) === version
        && typeof index.iid === 'string' && index.iid.length > 0
        && Array.isArray(index.ids) && index.ids.every(id => typeof id === 'string')
}

function randomInstanceId(): string {
    const cryptoObj = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
    if (cryptoObj?.randomUUID) return cryptoObj.randomUUID()
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

let generationCounter = 0
function nextGeneration(): string {
    generationCounter = (generationCounter + 1) % 0x7fffffff
    return `${Date.now().toString(36)}-${generationCounter.toString(36)}`
}

// Deterministic FNV-style content hash with the length mixed in: cheap enough to
// run over every record on every save, strong enough to catch an in-place edit.
export function hashContent(text: string): string {
    let h1 = 0x811c9dc5 ^ text.length
    let h2 = 0x9e3779b9 ^ text.length
    for (let i = 0; i < text.length; i++) {
        const ch = text.charCodeAt(i)
        h1 = Math.imul(h1 ^ ch, 0x01000193)
        h2 = Math.imul(h2 ^ ch, 0x85ebca6b)
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 0x7feb352d)
    h2 = Math.imul(h2 ^ (h2 >>> 15), 0x846ca68b)
    return `${(h1 >>> 0).toString(36)}${(h2 >>> 0).toString(36)}${text.length.toString(36)}`
}

export function createChunkedRecords<T>(options: ChunkedRecordsOptions<T>): ChunkedRecords<T> {
    const { kv, indexKey, itemPrefix, legacyKey, version, idOf, revive, parseLegacy } = options
    const itemKey = (id: string) => itemPrefix + encodeURIComponent(id)
    const serialize = (value: T): string => JSON.stringify(value) ?? ''

    let cachedIid: string | null = null
    let cachedGen: string | null = null
    let cacheValid = false
    let cachedValues = new Map<string, CacheEntry<T>>()

    // One writer per store: two saves never interleave their chunk writes or their
    // index commits, whatever the caller's timing.
    let queue: Promise<unknown> = Promise.resolve()
    const enqueue = <R>(task: () => Promise<R>): Promise<R> => {
        const run = queue.then(task, task)
        queue = run.then(() => undefined, () => undefined)
        return run
    }

    const invalidate = (): void => {
        cachedIid = null
        cachedGen = null
        cacheValid = false
        cachedValues = new Map()
    }

    const readIndex = async (): Promise<ChunkIndex | null> => {
        const raw = await kv.getItem<unknown>(indexKey)
        return isChunkIndex(raw, version) ? raw : null
    }

    const readLegacy = async (): Promise<T[] | null> => {
        if (!legacyKey) return null
        const raw = await kv.getItem(legacyKey)
        if (raw == null) return null
        return parseLegacy ? parseLegacy(raw) : (Array.isArray(raw) ? raw as T[] : null)
    }

    const fence = (writeOptions?: Pick<ChunkWriteOptions<T>, 'scope' | 'authorized'>): (() => boolean) => {
        const scope = writeOptions?.scope?.() ?? null
        return () => {
            if (scope !== null && writeOptions?.scope?.() !== scope) return false
            if (writeOptions?.authorized && !writeOptions.authorized()) return false
            return true
        }
    }

    const loadWithStatus = async (): Promise<ChunkedLoad<T>> => {
        const index = await readIndex()
        if (!index) {
            // A legacy or absent index teaches the cache nothing: the next save
            // must hash and rewrite every record instead of trusting references.
            invalidate()
            const legacy = await readLegacy()
            return { values: legacy, corrupt: false, legacy: legacy !== null }
        }
        const hashes = indexHashes(index)
        const raws = await Promise.all(index.ids.map(id => kv.getItem(itemKey(id))))
        const values: T[] = []
        for (let i = 0; i < index.ids.length; i++) {
            const id = index.ids[i]
            const raw = raws[i]
            const value = raw == null ? null : (revive ? revive(raw) : raw as T)
            // A missing record, unreadable one, id/key mismatch or hash mismatch
            // is corruption: never a shorter list.
            const valid = value != null
                && idOf(value) === id
                && (!hashes || hashes[id] === hashContent(serialize(value)))
            if (!valid) {
                invalidate()
                const legacy = await readLegacy()
                return { values: legacy, corrupt: true, legacy: legacy !== null }
            }
            values.push(value)
        }
        cachedIid = index.iid
        cachedGen = index.gen ?? null
        cacheValid = hashes !== null
        cachedValues = new Map(values.map(value => {
            const id = idOf(value)
            const rawHash = hashContent(serialize(value))
            return [id, { value, rawHash, preparedHash: hashes?.[id] ?? rawHash }]
        }))
        return { values, corrupt: false, legacy: false }
    }

    const load = async (): Promise<T[] | null> => (await loadWithStatus()).values

    const save = async (values: T[], writeOptions?: ChunkWriteOptions<T>): Promise<void> => enqueue(async () => {
        const stillOurs = fence(writeOptions)
        const index = await readIndex()
        const diskHashes = indexHashes(index)
        // A key listing heals a record no load ever noticed missing; trust it
        // only while the workspace fence still holds.
        const existingKeys = kv.keys && stillOurs() ? new Set(await kv.keys()) : null
        // Another tab wrote or deleted since our cache was filled: its hashes (and
        // its ids) win, so every record is prepared and rewritten cleanly.
        const genMatches = cacheValid && !!index && index.gen === cachedGen && index.iid === cachedIid
        const cached = genMatches ? cachedValues : new Map<string, CacheEntry<T>>()
        const previousIds = index?.ids ?? []
        const nextIds = values.map(idOf)
        const nextIdSet = new Set(nextIds)
        const nextCache = new Map<string, CacheEntry<T>>()
        const nextHashes: Record<string, string> = {}
        const writes: Array<[string, T]> = []

        for (const value of values) {
            const id = idOf(value)
            const rawHash = hashContent(serialize(value))
            const itemExists = existingKeys === null || existingKeys.has(itemKey(id))
            const entry = cached.get(id)
            if (entry && entry.rawHash === rawHash && diskHashes?.[id] === entry.preparedHash && itemExists) {
                nextCache.set(id, entry)
                nextHashes[id] = entry.preparedHash
                continue
            }
            const prepared = writeOptions?.prepare ? writeOptions.prepare(value) : value
            const preparedHash = hashContent(serialize(prepared))
            nextCache.set(id, { value: prepared, rawHash: prepared === value ? rawHash : null, preparedHash })
            nextHashes[id] = preparedHash
            if (genMatches && diskHashes?.[id] === preparedHash && itemExists) continue
            writes.push([itemKey(id), prepared])
        }

        for (const [key, value] of writes) {
            if (!stillOurs()) return
            await kv.setItem(key, value)
        }

        const nextIid = index?.iid ?? randomInstanceId()
        const nextGen = nextGeneration()
        if (!stillOurs()) return
        // The commit point: only now does the index describe the records above.
        await kv.setItem(indexKey, { version, iid: nextIid, gen: nextGen, ids: nextIds, hashes: nextHashes } satisfies ChunkIndex)
        cachedIid = nextIid
        cachedGen = nextGen
        cacheValid = true
        cachedValues = nextCache

        for (const id of previousIds) {
            if (nextIdSet.has(id)) continue
            if (!stillOurs()) return
            await kv.removeItem(itemKey(id)).catch(() => { /* reclaimed on the next save */ })
        }
        // Only after the v2 index is authoritative may the old monolith go.
        if (legacyKey) {
            if (!stillOurs()) return
            await kv.removeItem(legacyKey).catch(() => { /* v2 index is authoritative */ })
        }
    })

    const clear = async (clearOptions?: Pick<ChunkWriteOptions<T>, 'scope' | 'authorized'>): Promise<void> => enqueue(async () => {
        const stillOurs = fence(clearOptions)
        const index = await readIndex()
        // Legacy first: a crash mid-clear must never leave the old monolith as a fallback.
        if (legacyKey) {
            if (!stillOurs()) return
            await kv.removeItem(legacyKey).catch(() => {})
        }
        if (!stillOurs()) return
        await kv.removeItem(indexKey).catch(() => {})
        invalidate()
        if (kv.keys) {
            for (const key of await kv.keys()) {
                if (!key.startsWith(itemPrefix)) continue
                if (!stillOurs()) return
                await kv.removeItem(key).catch(() => {})
            }
        } else {
            for (const id of index?.ids ?? []) {
                if (!stillOurs()) return
                await kv.removeItem(itemKey(id)).catch(() => {})
            }
        }
    })

    return { load, loadWithStatus, save, clear }
}
