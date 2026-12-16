// Chunked library-cache persistence: an encrypted manifest plus one chunk per
// account, so a refresh rewrites only the changed account and fails closed.
import type { ActivityItem } from '@/types/activity'

export interface LibraryCacheKV {
    getItem<T = unknown>(key: string): Promise<T | null>
    setItem(key: string, value: unknown): Promise<unknown>
    removeItem(key: string): Promise<void>
    keys?(): Promise<string[]>
}

export interface LibraryCacheCipher {
    encrypt(plaintext: string, key: CryptoKey): Promise<string>
    decrypt(ciphertext: string, key: CryptoKey): Promise<string>
}

export interface LibraryCacheData {
    projectionVersion?: number
    items: ActivityItem[]
    lastFetched: number
    lastMtimeByAccount: Record<string, string>
    metaMtimesByAccount?: Record<string, Record<string, number>>
    activityCountByCtx?: Record<string, number>
    fullReadAtByAccount?: Record<string, number>
    fullReadGenerationByAccount?: Record<string, number>
}

export interface LibraryCacheLoad {
    data: LibraryCacheData
    migrated: boolean
}

export interface LibraryCacheManifest {
    v: number
    projectionVersion: number
    lastFetched: number
    accountIds: string[]
    chunkHashes: Record<string, string>
    lastMtimeByAccount: Record<string, string>
}

// The active workspace, read at the start of a write and again before each key
// operation so a switch mid-save aborts instead of writing into the new one.
export type LibraryCacheScope = () => string

export interface LibraryCacheReadOptions {
    kv: LibraryCacheKV
    key: CryptoKey
    cipher: LibraryCacheCipher
    scope?: LibraryCacheScope
}

export interface LibraryCacheWriteOptions extends LibraryCacheReadOptions {
    data: LibraryCacheData
}

export interface LibraryCacheClearOptions {
    scope?: LibraryCacheScope
    key?: CryptoKey
    cipher?: LibraryCacheCipher
}

export const LIBRARY_CACHE_PREFIX = 'aio_library_cache_v2'
export const LIBRARY_CACHE_MANIFEST_KEY = `${LIBRARY_CACHE_PREFIX}:manifest`
export const LIBRARY_CACHE_CHUNK_PREFIX = `${LIBRARY_CACHE_PREFIX}:acct:`
export const LEGACY_LIBRARY_CACHE_KEYS = ['aio_library_cache_v4', 'aio_library_cache_v3', 'aio_library_cache'] as const
const CACHE_VERSION = 2
const UNASSIGNED_BUCKET = '_unassigned'

interface LibraryChunkPayload {
    v: number
    accountId: string
    items: ActivityItem[]
    order: number[]
    metaMtimes: Record<string, Record<string, number>>
    activityCounts: Record<string, number>
    fullReadAt: Record<string, number>
    fullReadGeneration: Record<string, number>
}

interface LibraryChunk extends LibraryChunkPayload {
    hash: string
}

interface Bucket {
    entries: Array<{ index: number; item: ActivityItem }>
    metaMtimes: Record<string, Record<string, number>>
    activityCounts: Record<string, number>
    fullReadAt: Record<string, number>
    fullReadGeneration: Record<string, number>
}

// Chunks whose stored copy is known bad or absent: the next save rewrites them
// even when the manifest hash says the content is unchanged.
const dirtyChunks = new Map<string, Set<string> | true>()

const scopeOf = (scope?: LibraryCacheScope): string => {
    try {
        return scope?.() ?? ''
    } catch {
        return ''
    }
}

const markChunkDirty = (scope: string, accountId?: string): void => {
    if (accountId === undefined) {
        dirtyChunks.set(scope, true)
        return
    }
    const current = dirtyChunks.get(scope)
    if (current === true) return
    const set = current ?? new Set<string>()
    set.add(accountId)
    dirtyChunks.set(scope, set)
}

const chunkIsDirty = (scope: string, accountId: string): boolean => {
    const dirty = dirtyChunks.get(scope)
    return dirty === true || (dirty instanceof Set && dirty.has(accountId))
}

// Deterministic 64-bit-ish content hash: enough to detect a changed bucket,
// cheap enough to run over every bucket on a refresh.
export function contentHash(text: string): string {
    let h1 = 0xdeadbeef ^ text.length
    let h2 = 0x41c6ce57 ^ text.length
    for (let i = 0; i < text.length; i++) {
        const ch = text.charCodeAt(i)
        h1 = Math.imul(h1 ^ ch, 2654435761)
        h2 = Math.imul(h2 ^ ch, 1597334677)
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
    return `${(h2 >>> 0).toString(36)}${(h1 >>> 0).toString(36)}${text.length.toString(36)}`
}

const chunkKey = (accountId: string) => LIBRARY_CACHE_CHUNK_PREFIX + encodeURIComponent(accountId)

const bucketOfContext = (contextKey: string): string => {
    const separator = contextKey.indexOf('::')
    return separator > 0 ? contextKey.slice(0, separator) : contextKey
}

function isManifest(value: unknown): value is LibraryCacheManifest {
    if (!value || typeof value !== 'object') return false
    const manifest = value as LibraryCacheManifest
    return manifest.v === CACHE_VERSION
        && typeof manifest.lastFetched === 'number'
        && Array.isArray(manifest.accountIds) && manifest.accountIds.every(id => typeof id === 'string')
        && !!manifest.chunkHashes && typeof manifest.chunkHashes === 'object'
        && !!manifest.lastMtimeByAccount && typeof manifest.lastMtimeByAccount === 'object'
}

function isChunk(value: unknown): value is LibraryChunk {
    if (!value || typeof value !== 'object') return false
    const chunk = value as LibraryChunk
    return chunk.v === CACHE_VERSION
        && typeof chunk.accountId === 'string'
        && typeof chunk.hash === 'string'
        && Array.isArray(chunk.items)
        && Array.isArray(chunk.order) && chunk.order.length === chunk.items.length
}

function isCacheData(value: unknown): value is LibraryCacheData {
    if (!value || typeof value !== 'object') return false
    const data = value as LibraryCacheData
    return Array.isArray(data.items) && typeof data.lastFetched === 'number'
}

async function readManifest(options: { kv: LibraryCacheKV; key: CryptoKey; cipher: LibraryCacheCipher }): Promise<LibraryCacheManifest | null> {
    const raw = await options.kv.getItem<string>(LIBRARY_CACHE_MANIFEST_KEY)
    if (!raw) return null
    try {
        const parsed: unknown = JSON.parse(await options.cipher.decrypt(raw, options.key))
        return isManifest(parsed) ? parsed : null
    } catch {
        return null
    }
}

// The O(1) cold check: freshness and coverage from the manifest alone.
export const readLibraryCacheManifest = readManifest

export async function loadLibraryCache(options: LibraryCacheReadOptions): Promise<LibraryCacheLoad | null> {
    const { kv, key, cipher } = options
    const scope = scopeOf(options.scope)
    const rawManifest = await kv.getItem<string>(LIBRARY_CACHE_MANIFEST_KEY)
    if (rawManifest) {
        // A present-but-unreadable manifest is corruption: fail closed instead of
        // falling through to a stale legacy blob.
        const manifest = await readManifest(options)
        if (!manifest) {
            markChunkDirty(scope)
            return null
        }
        const raws = await Promise.all(manifest.accountIds.map(id => kv.getItem<string>(chunkKey(id))))
        const chunks: LibraryChunk[] = []
        for (let i = 0; i < manifest.accountIds.length; i++) {
            const id = manifest.accountIds[i]
            const raw = raws[i]
            if (!raw) {
                // Remember the hole: the next save must rewrite this chunk even
                // though its data hash still matches the manifest.
                markChunkDirty(scope, id)
                return null
            }
            let chunk: unknown
            try {
                chunk = JSON.parse(await cipher.decrypt(raw, key))
            } catch {
                markChunkDirty(scope, id)
                return null
            }
            if (!isChunk(chunk) || chunk.accountId !== id || manifest.chunkHashes[id] !== chunk.hash) {
                markChunkDirty(scope, id)
                return null
            }
            chunks.push(chunk)
        }
        const byIndex = new Map<number, ActivityItem>()
        const data: LibraryCacheData = {
            projectionVersion: manifest.projectionVersion,
            items: [],
            lastFetched: manifest.lastFetched,
            lastMtimeByAccount: manifest.lastMtimeByAccount,
            metaMtimesByAccount: {},
            activityCountByCtx: {},
            fullReadAtByAccount: {},
            fullReadGenerationByAccount: {},
        }
        for (const chunk of chunks) {
            chunk.items.forEach((item, i) => byIndex.set(chunk.order[i], item))
            Object.assign(data.metaMtimesByAccount!, chunk.metaMtimes)
            Object.assign(data.activityCountByCtx!, chunk.activityCounts)
            Object.assign(data.fullReadAtByAccount!, chunk.fullReadAt)
            Object.assign(data.fullReadGenerationByAccount!, chunk.fullReadGeneration)
        }
        data.items = [...byIndex.keys()].sort((a, b) => a - b).map(index => byIndex.get(index)!).filter(Boolean)
        // Everything read cleanly: any earlier suspicion is settled.
        dirtyChunks.delete(scope)
        return { data, migrated: false }
    }
    // Seamless upgrade: read the old monolithic blob until the first v2 save.
    for (const legacyKey of LEGACY_LIBRARY_CACHE_KEYS) {
        const raw = await kv.getItem<string>(legacyKey)
        if (!raw) continue
        try {
            const parsed: unknown = JSON.parse(await cipher.decrypt(raw, key))
            if (isCacheData(parsed)) return { data: parsed, migrated: true }
        } catch {
            // Unreadable legacy blob: try the next one, never serve partial data.
        }
    }
    return null
}

export async function saveLibraryCache(options: LibraryCacheWriteOptions): Promise<void> {
    const { kv, key, cipher, data, scope: scopeFn } = options
    const scope = scopeOf(scopeFn)
    const stillOurs = () => !scopeFn || scopeOf(scopeFn) === scope
    const previous = await readManifest(options)
    const previousHashes = previous?.chunkHashes ?? {}
    // When the backend can list keys, a missing chunk is healed even if no load
    // ever noticed the hole (for example after a partial clear).
    const existingKeys = kv.keys ? new Set(await kv.keys()) : null

    const buckets = new Map<string, Bucket>()
    const bucketFor = (accountId: string): Bucket => {
        let bucket = buckets.get(accountId)
        if (!bucket) {
            bucket = { entries: [], metaMtimes: {}, activityCounts: {}, fullReadAt: {}, fullReadGeneration: {} }
            buckets.set(accountId, bucket)
        }
        return bucket
    }
    data.items.forEach((item, index) => bucketFor(item.accountId || UNASSIGNED_BUCKET).entries.push({ index, item }))
    for (const [context, value] of Object.entries(data.metaMtimesByAccount ?? {})) bucketFor(bucketOfContext(context)).metaMtimes[context] = value
    for (const [context, value] of Object.entries(data.activityCountByCtx ?? {})) bucketFor(bucketOfContext(context)).activityCounts[context] = value
    for (const [context, value] of Object.entries(data.fullReadAtByAccount ?? {})) bucketFor(bucketOfContext(context)).fullReadAt[context] = value
    for (const [context, value] of Object.entries(data.fullReadGenerationByAccount ?? {})) bucketFor(bucketOfContext(context)).fullReadGeneration[context] = value

    const chunkHashes: Record<string, string> = {}
    for (const [accountId, bucket] of buckets) {
        const payload: LibraryChunkPayload = {
            v: CACHE_VERSION,
            accountId,
            items: bucket.entries.map(entry => entry.item),
            order: bucket.entries.map(entry => entry.index),
            metaMtimes: bucket.metaMtimes,
            activityCounts: bucket.activityCounts,
            fullReadAt: bucket.fullReadAt,
            fullReadGeneration: bucket.fullReadGeneration,
        }
        const hash = contentHash(JSON.stringify(payload))
        chunkHashes[accountId] = hash
        const needsWrite = previousHashes[accountId] !== hash
            || chunkIsDirty(scope, accountId)
            || (existingKeys !== null && !existingKeys.has(chunkKey(accountId)))
        if (!needsWrite) continue
        if (!stillOurs()) return
        const chunk: LibraryChunk = { ...payload, hash }
        await kv.setItem(chunkKey(accountId), await cipher.encrypt(JSON.stringify(chunk), key))
    }

    const nextManifest: LibraryCacheManifest = {
        v: CACHE_VERSION,
        projectionVersion: data.projectionVersion ?? 0,
        lastFetched: data.lastFetched,
        accountIds: [...buckets.keys()].sort(),
        chunkHashes,
        lastMtimeByAccount: data.lastMtimeByAccount,
    }
    const nextContent = JSON.stringify(nextManifest)
    if (!previous || JSON.stringify(previous) !== nextContent) {
        if (!stillOurs()) return
        await kv.setItem(LIBRARY_CACHE_MANIFEST_KEY, await cipher.encrypt(nextContent, key))
    }
    // Only keys the previous manifest owned are removed: a concurrent tab's
    // freshly written chunks are never guessed at from a key listing.
    for (const accountId of Object.keys(previousHashes)) {
        if (accountId in chunkHashes) continue
        if (!stillOurs()) return
        await kv.removeItem(chunkKey(accountId)).catch(() => { /* cleared later */ })
    }
    for (const legacyKey of LEGACY_LIBRARY_CACHE_KEYS) {
        if (!stillOurs()) return
        await kv.removeItem(legacyKey).catch(() => { /* v2 manifest is authoritative */ })
    }
    dirtyChunks.delete(scope)
}

export async function clearLibraryCache(kv: LibraryCacheKV, options: LibraryCacheClearOptions = {}): Promise<void> {
    const scope = scopeOf(options.scope)
    const stillOurs = () => !options.scope || scopeOf(options.scope) === scope
    // Read the manifest before deleting it: without a key listing it is the only
    // record of which chunk keys exist.
    const manifest = options.key && options.cipher
        ? await readManifest({ kv, key: options.key, cipher: options.cipher })
        : null
    for (const legacyKey of LEGACY_LIBRARY_CACHE_KEYS) {
        if (!stillOurs()) return
        await kv.removeItem(legacyKey).catch(() => {})
    }
    if (!stillOurs()) return
    await kv.removeItem(LIBRARY_CACHE_MANIFEST_KEY).catch(() => {})
    if (kv.keys) {
        for (const key of await kv.keys()) {
            if (!key.startsWith(LIBRARY_CACHE_CHUNK_PREFIX)) continue
            if (!stillOurs()) return
            await kv.removeItem(key).catch(() => {})
        }
    } else {
        for (const accountId of manifest?.accountIds ?? []) {
            if (!stillOurs()) return
            await kv.removeItem(chunkKey(accountId)).catch(() => {})
        }
    }
    dirtyChunks.delete(scope)
}
