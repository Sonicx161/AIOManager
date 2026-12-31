// Chunked record persistence: an ordered index plus one record per item. Each save
// commits a new index generation only after its records are durable.

// Atomic multi-key write. Resolves true only when every write landed together;
// resolves false only when the backend is unavailable (or the guard no longer
// holds), so the caller may fall back to serial writes. Genuine failures must
// reject instead: the batch aborted its transaction, and retrying serially
// could commit a prefix of the writes.
export type ChunkBatch = (writes: Array<[string, unknown]>, deletes: string[], guard?: () => boolean) => Promise<boolean>

export interface ChunkStorageKV {
    getItem<T = unknown>(key: string): Promise<T | null>
    setItem(key: string, value: unknown): Promise<unknown>
    removeItem(key: string): Promise<void>
    keys?(): Promise<string[]>
    batch?: ChunkBatch
}

// Cross-tab serializer. Defaults to navigator.locks, then an in-process chain.
export type ChunkStorageLock = <T>(name: string, fn: () => Promise<T>) => Promise<T>

interface ChunkIndex {
    version?: number
    // Shape written by the first chunked release; still accepted so an index made
    // before the generation/hash commit point can be upgraded on the next save.
    v?: number
    iid: string
    gen?: string
    ids: string[]
    hashes?: Record<string, string>
}

// A tiny commit record beside the index. Reading it costs one small clone, so an
// unchanged save never has to touch the id monolith.
interface ChunkHead {
    v: number
    iid: string
    gen: string
    count: number
    rev?: unknown
}

interface ChunkedLoad<T> {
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
    // A token that only changes when the values change. An unchanged save then
    // reads the head record and writes nothing.
    revision?: unknown
    // Atomic commit for the full-save path (records + index + head in one
    // transaction). Supplied per save by callers that own the backend (the
    // accounts layer); absent means the serial ordered path runs.
    batch?: ChunkBatch
    // Ids whose values changed. When the id order did not move, only these
    // records are serialized and written and the id index is left alone.
    dirtyIds?: ReadonlySet<string>
    // The id set or its order changed (add, remove, move): the full path runs.
    structureChanged?: boolean
}

export interface ChunkedRecords<T> {
    load(): Promise<T[] | null>
    loadWithStatus(): Promise<ChunkedLoad<T>>
    save(values: T[], options?: ChunkWriteOptions<T>): Promise<void>
    // True only when the clear ran to completion; false when a fence stopped it.
    clear(options?: Pick<ChunkWriteOptions<T>, 'scope' | 'authorized'>): Promise<boolean>
}

interface ChunkedRecordsOptions<T> {
    kv: ChunkStorageKV
    indexKey: string
    itemPrefix: string
    legacyKey?: string
    version: number
    idOf: (value: T) => string
    revive?: (raw: unknown) => T | null
    parseLegacy?: (raw: unknown) => T[] | null
    // Cross-tab lock name and override. The default serializes saves and clears
    // per index key with navigator.locks (in-process chain when unavailable).
    lockName?: string
    lock?: ChunkStorageLock
}

interface CacheEntry<T> {
    value: T
    // Null when prepare transformed the record: the raw object is not a reliable
    // key for "already prepared", so the next save runs prepare again.
    rawHash: string | null
    preparedHash: string
    // Records written before co-located hashes have no envelope: a v2 index must
    // rewrite them before it may drop the hash monolith.
    enveloped: boolean
}

const HEAD_VERSION = 2

interface ChunkRecordEnvelope<T> {
    __aiomChunkedV2: true
    h: string
    v: T
}

function isEnvelope(value: unknown): value is ChunkRecordEnvelope<unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false
    const record = value as { __aiomChunkedV2?: unknown; h?: unknown; v?: unknown }
    return record.__aiomChunkedV2 === true && typeof record.h === 'string' && 'v' in record
}

function envelope<T>(hash: string, value: T): ChunkRecordEnvelope<T> {
    return { __aiomChunkedV2: true, h: hash, v: value }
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

function isChunkHead(value: unknown): value is ChunkHead {
    if (!value || typeof value !== 'object') return false
    const head = value as ChunkHead
    return head.v === HEAD_VERSION
        && typeof head.iid === 'string' && head.iid.length > 0
        && typeof head.gen === 'string'
        && typeof head.count === 'number'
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

// In-process lock chain, used when navigator.locks is unavailable (tests, old browsers).
const inProcessLockTails = new Map<string, Promise<void>>()
function withInProcessLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const previous = inProcessLockTails.get(name) ?? Promise.resolve()
    const result = previous.then(fn, fn)
    const tail = result.then(() => undefined, () => undefined)
    inProcessLockTails.set(name, tail)
    return result
}

// Deterministic FNV-style content hash with the length mixed in: cheap enough to
// run over every record on every save, strong enough to catch an in-place edit.
function hashContent(text: string): string {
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
    const headKey = `${indexKey}:head`
    const lockName = options.lockName ?? `${indexKey}:lock`
    const withLock: ChunkStorageLock = (name, fn) => {
        if (options.lock) return options.lock(name, fn)
        const locks = (globalThis.navigator as { locks?: { request: (name: string, fn: () => Promise<unknown>) => Promise<unknown> } } | undefined)?.locks
        if (locks?.request) return locks.request(name, fn) as Promise<never>
        return withInProcessLock(name, fn)
    }
    const serialize = (value: T): string => JSON.stringify(value) ?? ''
    // A caller revision is only comparable inside the instance that minted it:
    // two tabs with the same counter value must never agree by accident.
    const instanceSalt = randomInstanceId()

    let cachedIid: string | null = null
    let cachedGen: string | null = null
    let cacheValid = false
    let cachedValues = new Map<string, CacheEntry<T>>()
    let cachedIds: string[] | null = null
    let cachedIdSet: Set<string> | null = null
    let cachedKeys: Set<string> | null = null
    let cachedTransformed = 0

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
        cachedIds = null
        cachedIdSet = null
        cachedKeys = null
        cachedTransformed = 0
    }

    const readIndex = async (): Promise<ChunkIndex | null> => {
        const raw = await kv.getItem<unknown>(indexKey)
        return isChunkIndex(raw, version) ? raw : null
    }

    const readHead = async (): Promise<ChunkHead | null> => {
        const raw = await kv.getItem<unknown>(headKey)
        return isChunkHead(raw) ? raw : null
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

    const headRecord = (iid: string, gen: string, count: number, rev: unknown): ChunkHead => {
        const head: ChunkHead = { v: HEAD_VERSION, iid, gen, count }
        if (rev !== undefined) head.rev = rev
        return head
    }

    const revToken = (revision: unknown): unknown =>
        revision === undefined ? undefined : `${instanceSalt}:${String(revision)}`

    const loadWithStatus = async (): Promise<ChunkedLoad<T>> => {
        const index = await readIndex()
        if (!index) {
            // A legacy or absent index teaches the cache nothing: the next save
            // must hash and rewrite every record instead of trusting references.
            invalidate()
            const legacy = await readLegacy()
            return { values: legacy, corrupt: false, legacy: legacy !== null }
        }
        // A duplicated id means the index was tampered with or half-written: fail
        // closed rather than returning the same record twice.
        if (new Set(index.ids).size !== index.ids.length) {
            invalidate()
            const legacy = await readLegacy()
            return { values: legacy, corrupt: true, legacy: legacy !== null }
        }
        const hashes = indexHashes(index)
        const head = await readHead()
        const raws = await Promise.all(index.ids.map(id => kv.getItem(itemKey(id))))
        const values: T[] = []
        const entries = new Map<string, CacheEntry<T>>()
        let verifiable = true
        for (let i = 0; i < index.ids.length; i++) {
            const id = index.ids[i]
            const raw = raws[i]
            const enveloped = isEnvelope(raw)
            const payload = enveloped ? (raw as ChunkRecordEnvelope<unknown>).v : raw
            const value = payload == null ? null : (revive ? revive(payload) : payload as T)
            const recordHash = enveloped ? (raw as ChunkRecordEnvelope<unknown>).h : hashes?.[id] ?? null
            if (recordHash === null) verifiable = false
            // A missing record, unreadable one, id/key mismatch or hash mismatch
            // is corruption: never a shorter list.
            const valid = value != null
                && idOf(value) === id
                && (recordHash === null || recordHash === hashContent(serialize(value)))
            if (!valid) {
                invalidate()
                const legacy = await readLegacy()
                return { values: legacy, corrupt: true, legacy: legacy !== null }
            }
            // A verified record's stored hash is its raw hash: reuse it, don't re-hash.
            const rawHash = recordHash ?? hashContent(serialize(value))
            values.push(value)
            entries.set(id, { value, rawHash, preparedHash: recordHash ?? rawHash, enveloped })
        }
        cachedIid = index.iid
        cachedValues = entries
        cachedTransformed = 0
        cachedKeys = null
        if (head) {
            // A head that disagrees with the index is a half-committed or
            // cross-tab write: read the data, but make the next save reconcile.
            const agrees = head.iid === index.iid && head.gen === index.gen && head.count === index.ids.length
            cachedGen = agrees ? head.gen : (index.gen ?? null)
            cacheValid = agrees && verifiable
        } else {
            cachedGen = index.gen ?? null
            cacheValid = hashes !== null
        }
        cachedIds = index.ids
        cachedIdSet = new Set(index.ids)
        return { values, corrupt: false, legacy: false }
    }

    const load = async (): Promise<T[] | null> => (await loadWithStatus()).values

    // Writes only the dirty records and advances the head. Returns false, before
    // any write, when the hint cannot be trusted and the full path must run.
    const saveDirty = async (
        values: T[],
        dirtyIds: ReadonlySet<string>,
        head: ChunkHead,
        writeOptions: ChunkWriteOptions<T> | undefined,
        stillOurs: () => boolean,
    ): Promise<boolean> => {
        const ids = cachedIds
        const idSet = cachedIdSet
        if (!ids || !idSet) return false
        // The id order must still match the cached index: a reorder or a swapped
        // id is structural even when the length is unchanged and the dirty hint
        // names a valid record. O(n) id comparisons, no serialization.
        if (values.length !== ids.length) return false
        for (let i = 0; i < values.length; i++) if (idOf(values[i]) !== ids[i]) return false
        // A dirty save never advances the head revision: it wrote only part of
        // the snapshot, so it must not let a later full save skip as unchanged.
        if (dirtyIds.size === 0) return true
        for (const id of dirtyIds) if (!idSet.has(id)) return false
        const byId = new Map<string, T>()
        for (const value of values) {
            const id = idOf(value)
            if (dirtyIds.has(id)) byId.set(id, value)
        }
        if (byId.size !== dirtyIds.size) return false
        const prepared: Array<[string, T, CacheEntry<T>]> = []
        for (const [id, value] of byId) {
            const next = writeOptions?.prepare ? writeOptions.prepare(value) : value
            if (idOf(next) !== id) return false
            const rawHash = hashContent(serialize(value))
            const preparedHash = hashContent(serialize(next))
            prepared.push([id, next, {
                value: next,
                rawHash: next === value ? rawHash : null,
                preparedHash,
                enveloped: true,
            }])
        }
        for (const [id, next, entry] of prepared) {
            const cached = cachedValues.get(id)
            const itemExists = !cachedKeys || cachedKeys.has(itemKey(id))
            if (cached && cached.preparedHash === entry.preparedHash && cached.rawHash === entry.rawHash && itemExists) continue
            if (!stillOurs()) return true
            await kv.setItem(itemKey(id), envelope(entry.preparedHash, next))
            cachedKeys?.add(itemKey(id))
        }
        const nextGen = nextGeneration()
        if (!stillOurs()) return true
        await kv.setItem(headKey, headRecord(head.iid, nextGen, values.length, head.rev))
        for (const [id, , entry] of prepared) {
            const cached = cachedValues.get(id)
            if (cached?.rawHash === null) cachedTransformed--
            if (entry.rawHash === null) cachedTransformed++
            cachedValues.set(id, entry)
        }
        cachedGen = nextGen
        return true
    }

    const saveLocked = async (values: T[], writeOptions?: ChunkWriteOptions<T>): Promise<void> => {
        const stillOurs = fence(writeOptions)
        if (!stillOurs()) return
        const head = await readHead()
        if (!stillOurs()) return
        const revision = revToken(writeOptions?.revision)
        const dirtyIds = writeOptions?.dirtyIds

        // Nothing changed: the head proves it and the id monolith is never read.
        if (revision !== undefined && head && cacheValid && cachedTransformed === 0
            && (dirtyIds?.size ?? 0) === 0 && !writeOptions?.structureChanged
            && head.iid === cachedIid && head.gen === cachedGen
            && head.rev === revision && head.count === values.length) {
            return
        }

        // One or a few records changed and the id order did not: write them and
        // move the head, O(changed) instead of O(all).
        if (dirtyIds && !writeOptions?.structureChanged && head && cacheValid && cachedTransformed === 0
            && head.iid === cachedIid && head.gen === cachedGen && head.count === values.length
            && cachedIds !== null && values.length === cachedIds.length) {
            if (await saveDirty(values, dirtyIds, head, writeOptions, stillOurs)) return
        }

        const index = await readIndex()
        if (!stillOurs()) return
        const diskHashes = indexHashes(index)
        const previousIds = index?.ids ?? []
        // The head is the authoritative generation once it exists; the index only
        // owns the id order.
        const genMatches = cacheValid && !!index && (head
            ? head.iid === cachedIid && head.gen === cachedGen
            : index.gen === cachedGen && index.iid === cachedIid)
        const cached = genMatches ? cachedValues : new Map<string, CacheEntry<T>>()
        let existingKeys: Set<string> | null
        if (genMatches && cachedKeys) existingKeys = cachedKeys
        else existingKeys = kv.keys && stillOurs() ? new Set(await kv.keys()) : null
        const nextIds = values.map(idOf)
        const nextIdSet = new Set(nextIds)
        const nextCache = new Map<string, CacheEntry<T>>()
        const writes: Array<[string, T, string]> = []
        let contentChanged = !genMatches
        let nextTransformed = 0

        for (const value of values) {
            const id = idOf(value)
            const rawHash = hashContent(serialize(value))
            const itemExists = existingKeys === null || existingKeys.has(itemKey(id))
            const entry = cached.get(id)
            if (entry && entry.enveloped && entry.rawHash === rawHash && itemExists && genMatches
                && (!diskHashes || diskHashes[id] === entry.preparedHash)) {
                nextCache.set(id, entry)
                if (entry.rawHash === null) nextTransformed++
                continue
            }
            const prepared = writeOptions?.prepare ? writeOptions.prepare(value) : value
            const preparedHash = hashContent(serialize(prepared))
            const nextEntry: CacheEntry<T> = {
                value: prepared,
                rawHash: prepared === value ? rawHash : null,
                preparedHash,
                enveloped: true,
            }
            nextCache.set(id, nextEntry)
            if (nextEntry.rawHash === null) nextTransformed++
            const diskOk = itemExists && (diskHashes ? diskHashes[id] === preparedHash : genMatches)
            if (diskOk && entry?.enveloped && entry.preparedHash === preparedHash) continue
            writes.push([itemKey(id), prepared, preparedHash])
            contentChanged = true
        }

        const idsUnchanged = nextIds.length === previousIds.length && nextIds.every((id, i) => id === previousIds[i])
        const nextIid = index?.iid ?? randomInstanceId()
        if (!contentChanged && idsUnchanged && index && head) {
            // The index and every record already describe these values: only the
            // caller revision moved, so skip the monolith rewrite.
            if (revision !== undefined && head.rev !== revision) {
                if (!stillOurs()) return
                await kv.setItem(headKey, headRecord(nextIid, head.gen, nextIds.length, revision))
            }
            cachedValues = nextCache
            cachedTransformed = nextTransformed
            cachedIds = previousIds
            cachedIdSet = new Set(previousIds)
            cachedKeys = existingKeys
            return
        }

        const nextGen = nextGeneration()
        if (!stillOurs()) return
        // The commit point: only now does the index describe the records above.
        // With an atomic batch, records, index and head land in one transaction;
        // without one, records stay durable first and the index commits after them.
        const nextIndex = { version, iid: nextIid, gen: nextGen, ids: nextIds } satisfies ChunkIndex
        const nextHead = headRecord(nextIid, nextGen, nextIds.length, revision)
        const batchFn = writeOptions?.batch
        // A rejected batch is a genuine failure (its transaction aborted, so
        // nothing landed): propagate it like a failed serial write instead of
        // retrying serially and committing a prefix. The serial path below
        // runs only when no batch was supplied or it reported unavailable.
        const committed = batchFn ? await batchFn([
            ...writes.map(([key, value, hash]): [string, unknown] => [key, envelope(hash, value)]),
            [indexKey, nextIndex],
            [headKey, nextHead],
        ], [], stillOurs) : false
        if (committed) {
            for (const [key] of writes) existingKeys?.add(key)
        } else {
            for (const [key, value, hash] of writes) {
                if (!stillOurs()) return
                await kv.setItem(key, envelope(hash, value))
                existingKeys?.add(key)
            }
            if (!stillOurs()) return
            await kv.setItem(indexKey, nextIndex)
            if (!stillOurs()) return
            await kv.setItem(headKey, nextHead)
        }
        cachedIid = nextIid
        cachedGen = nextGen
        cacheValid = true
        cachedValues = nextCache
        cachedIds = nextIds
        cachedIdSet = nextIdSet
        cachedKeys = existingKeys
        cachedTransformed = nextTransformed

        // Defense in depth for stores without Web Locks: re-read the committed
        // index right before pruning and never delete an id it still references.
        const liveIds = new Set((await readIndex())?.ids ?? [])
        for (const id of previousIds) {
            if (nextIdSet.has(id) || liveIds.has(id)) continue
            if (!stillOurs()) return
            await kv.removeItem(itemKey(id)).catch(() => { /* reclaimed on the next save */ })
            existingKeys?.delete(itemKey(id))
        }
        // Only after the v2 index is authoritative may the old monolith go.
        if (legacyKey) {
            if (!stillOurs()) return
            await kv.removeItem(legacyKey).catch(() => { /* v2 index is authoritative */ })
        }
    }

    const save = (values: T[], writeOptions?: ChunkWriteOptions<T>): Promise<void> =>
        enqueue(() => withLock(lockName, () => saveLocked(values, writeOptions)))

    const clearLocked = async (clearOptions?: Pick<ChunkWriteOptions<T>, 'scope' | 'authorized'>): Promise<boolean> => {
        const stillOurs = fence(clearOptions)
        if (!stillOurs()) return false
        const index = await readIndex()
        // Legacy first: a crash mid-clear must never leave the old monolith as a fallback.
        if (legacyKey) {
            if (!stillOurs()) return false
            await kv.removeItem(legacyKey).catch(() => {})
        }
        if (!stillOurs()) return false
        await kv.removeItem(indexKey).catch(() => {})
        if (!stillOurs()) return false
        await kv.removeItem(headKey).catch(() => {})
        invalidate()
        if (kv.keys) {
            for (const key of await kv.keys()) {
                if (!key.startsWith(itemPrefix)) continue
                if (!stillOurs()) return false
                await kv.removeItem(key).catch(() => {})
            }
        } else {
            for (const id of index?.ids ?? []) {
                if (!stillOurs()) return false
                await kv.removeItem(itemKey(id)).catch(() => {})
            }
        }
        return true
    }

    const clear = (clearOptions?: Pick<ChunkWriteOptions<T>, 'scope' | 'authorized'>): Promise<boolean> =>
        enqueue(() => withLock(lockName, () => clearLocked(clearOptions)))

    return { load, loadWithStatus, save, clear }
}
