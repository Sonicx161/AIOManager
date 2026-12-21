// Chunked watch-event persistence: a manifest plus event segments and per-scope snapshot
// chunks, so a flush only rewrites changed segments; the manifest is swapped last.
//
// Multi-tab safety: every newly written key embeds a random per-instance writer id plus a
// monotonic counter, so two tabs can never collide on a segment key. Saves, clears and
// orphan cleanup are serialized per workspace database (navigator.locks when available,
// an in-process chain otherwise) and each operation re-reads the live manifest inside
// the lock before writing or deleting anything, so cleanup can never delete keys that a
// newer manifest from another tab still references. A read that throws is distinguished
// from a missing key: the load aborts as `unreadable` instead of persisting truncation.

import type { WatchEvent, SnapshotItem } from '../types/activity'
import type { EventRollups } from './watch-event-rollups'

export const LEGACY_WATCH_STORAGE_KEY = 'aio_watch_events_v2'
export const WATCH_STORAGE_PREFIX = 'aio_watch_events_v3'
const MANIFEST_KEY = `${WATCH_STORAGE_PREFIX}:manifest`
const MANIFEST_VERSION = 3
export const WATCH_STORAGE_TARGET_CHUNK = 512
const WATCH_STORAGE_MAX_CHUNK = 1024
// Tail-append policy: an append of at most SHORT events writes only the new events,
// and the accumulated short run is compacted once it reaches SHORT_RUN segments.
const SHORT_APPEND = 32
const SHORT_RUN = 8

export interface WatchStorageKV {
    getItem<T = unknown>(key: string): Promise<T | null>
    setItem(key: string, value: unknown): Promise<unknown>
    removeItem(key: string): Promise<void>
    keys(): Promise<string[]>
}

// Optional atomic writer for writes and deletes; false means the backing store
// cannot honour it, so the ordered (segments, then manifest) write is used.
export type WatchStorageBatch = (writes: Array<[string, unknown]>, deletes: string[]) => Promise<boolean>

// Cross-tab serializer. Defaults to navigator.locks, then an in-process chain.
export type WatchStorageLock = <T>(name: string, fn: () => Promise<T>) => Promise<T>

export interface WatchStorageState {
    events: WatchEvent[]
    snapshot: Record<string, Record<string, SnapshotItem>>
    snapshotOwners: Record<string, string>
    rollups: EventRollups
    backfillProcessed?: Record<string, string>
    verifiedBackfills?: unknown[]
    backfillRetries?: unknown[]
}

export interface WatchStorageLoad {
    state: WatchStorageState | null
    migrated: boolean
    repaired: boolean
    // A backing-store read threw (as opposed to a key simply being absent). Callers
    // must not persist anything derived from this load: no manifest rewrite, no
    // orphan cleanup, no truncated state.
    unreadable?: boolean
}

interface WatchSegmentRef {
    k: string
    n: number
}

interface WatchMetaChunk {
    snapshotOwners: Record<string, string>
    backfillProcessed: Record<string, string>
    verifiedBackfills: unknown[]
    backfillRetries: unknown[]
}

interface WatchManifest {
    v: number
    generation: number
    segments: WatchSegmentRef[]
    eventCount: number
    snapshotChunks: Record<string, string>
    rollupsKey: string
    metaKey: string
}

interface WatchSegment {
    key: string
    events: WatchEvent[]
}

function isManifest(value: unknown): value is WatchManifest {
    if (!value || typeof value !== 'object') return false
    const m = value as WatchManifest
    return m.v === MANIFEST_VERSION
        && Number.isInteger(m.generation) && m.generation >= 0
        && Array.isArray(m.segments) && m.segments.every(s => s && typeof s.k === 'string' && Number.isInteger(s.n) && s.n >= 0)
        && Number.isInteger(m.eventCount) && m.eventCount >= 0
        && !!m.snapshotChunks && typeof m.snapshotChunks === 'object'
        && typeof m.rollupsKey === 'string'
        && typeof m.metaKey === 'string'
}

function isLegacyState(value: unknown): value is WatchStorageState {
    if (!value || typeof value !== 'object') return false
    const state = value as WatchStorageState
    return Array.isArray(state.events) && !!state.snapshot && typeof state.snapshot === 'object'
}

function sameRecord(left: Record<string, string>, right: Record<string, string>): boolean {
    const leftKeys = Object.keys(left)
    if (leftKeys.length !== Object.keys(right).length) return false
    for (const key of leftKeys) if (left[key] !== right[key]) return false
    return true
}

function sameEntries(left: unknown[], right: unknown[]): boolean {
    if (left.length !== right.length) return false
    for (let i = 0; i < left.length; i++) {
        const a = left[i]
        const b = right[i]
        if (a === b) continue
        if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
        for (let j = 0; j < a.length; j++) if (a[j] !== b[j]) return false
    }
    return true
}

function sameMeta(left: WatchMetaChunk, right: WatchMetaChunk): boolean {
    return left.snapshotOwners === right.snapshotOwners
        && sameRecord(left.backfillProcessed, right.backfillProcessed)
        && sameEntries(left.verifiedBackfills, right.verifiedBackfills)
        && sameEntries(left.backfillRetries, right.backfillRetries)
}

// Crisp segment sizes: ceil(len / TARGET) pieces of near-equal length.
function splitSegment(events: WatchEvent[]): WatchEvent[][] {
    if (events.length === 0) return []
    const count = Math.max(1, Math.ceil(events.length / WATCH_STORAGE_TARGET_CHUNK))
    if (count === 1 && events.length <= WATCH_STORAGE_MAX_CHUNK) return [events]
    const size = Math.ceil(events.length / count)
    const pieces: WatchEvent[][] = []
    for (let start = 0; start < events.length; start += size) pieces.push(events.slice(start, start + size))
    return pieces
}

// Tail compaction keeps full target-sized segments and at most one short remainder,
// so the tail region stays bounded and the next appends start from a clean segment.
function splitTailSegment(events: WatchEvent[]): WatchEvent[][] {
    const pieces: WatchEvent[][] = []
    for (let start = 0; start < events.length; start += WATCH_STORAGE_TARGET_CHUNK) {
        pieces.push(events.slice(start, start + WATCH_STORAGE_TARGET_CHUNK))
    }
    return pieces
}

function randomWriterId(): string {
    const cryptoObj = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
    if (cryptoObj?.randomUUID) return cryptoObj.randomUUID()
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

// Everything a manifest references, excluding the generation counter (which is a
// per-instance fence, not content).
function sameManifestContent(left: WatchManifest, right: WatchManifest): boolean {
    if (left.eventCount !== right.eventCount
        || left.rollupsKey !== right.rollupsKey || left.metaKey !== right.metaKey) return false
    if (left.segments.length !== right.segments.length) return false
    for (let i = 0; i < left.segments.length; i++) {
        if (left.segments[i].k !== right.segments[i].k || left.segments[i].n !== right.segments[i].n) return false
    }
    return sameRecord(left.snapshotChunks, right.snapshotChunks)
}

function sameManifest(left: WatchManifest | null, right: WatchManifest | null): boolean {
    if (left === right) return true
    if (!left || !right) return false
    return left.generation === right.generation && sameManifestContent(left, right)
}

function referencedKeys(m: WatchManifest | null): string[] {
    if (!m) return []
    return [
        ...m.segments.map(segment => segment.k),
        ...Object.values(m.snapshotChunks),
        ...(m.rollupsKey ? [m.rollupsKey] : []),
        ...(m.metaKey ? [m.metaKey] : []),
    ]
}

// In-process lock chain, used when navigator.locks is unavailable (tests, old browsers).
// Keyed by lock name so distinct workspace databases never block each other.
const inProcessLockTails = new Map<string, Promise<void>>()
function withInProcessLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const previous = inProcessLockTails.get(name) ?? Promise.resolve()
    const result = previous.then(fn, fn)
    const tail = result.then(() => undefined, () => undefined)
    inProcessLockTails.set(name, tail)
    return result
}

type ReadResult<T> = { ok: true; value: T | null } | { ok: false }

// Read only the saved snapshot's scope names from a workspace's own persisted
// watch storage (the current manifest or the legacy snapshot key). This is
// hint input for old-chain recovery: it never reads event rows or snapshot item
// values, never writes or repairs storage, and returns [] when unreadable.
export async function readSavedWatchSnapshotScopeNames(kv: WatchStorageKV): Promise<string[]> {
    try {
        const manifestRead = await kv.getItem<unknown>(MANIFEST_KEY)
        if (isManifest(manifestRead) && !Array.isArray(manifestRead.snapshotChunks)) {
            return Object.keys(manifestRead.snapshotChunks)
                .filter(scope => scope.length > 0)
        }
        const legacyRead = await kv.getItem<unknown>(LEGACY_WATCH_STORAGE_KEY)
        if (isLegacyState(legacyRead) && !Array.isArray(legacyRead.snapshot)) {
            return Object.keys(legacyRead.snapshot)
                .filter(scope => scope.length > 0)
        }
    } catch { /* unreadable saved snapshot supplies no hints */ }
    return []
}

export function createWatchEventStorage(kv: WatchStorageKV, options: { batch?: WatchStorageBatch; lockName?: string; lock?: WatchStorageLock } = {}) {
    const batch = options.batch
    const lockName = options.lockName ?? `${WATCH_STORAGE_PREFIX}:lock`
    const writerId = randomWriterId()
    let manifest: WatchManifest | null = null
    let segments: WatchSegment[] = []
    let lastEvents: WatchEvent[] = []
    let lastSnapshot: Record<string, Record<string, SnapshotItem>> = {}
    let lastRollups: EventRollups | null = null
    let lastMeta: WatchMetaChunk | null = null
    let nextKeyId = 0
    // Trailing append segments since the last compaction: in-memory bookkeeping
    // that bounds the short run (a reload resets it), never used for correctness.
    let tailRun = 0

    const chunkKey = (kind: string) => `${WATCH_STORAGE_PREFIX}:${kind}:${nextKeyId++}:${writerId}`

    const withLock: WatchStorageLock = (name, fn) => {
        if (options.lock) return options.lock(name, fn)
        const locks = (globalThis.navigator as { locks?: { request: (name: string, fn: () => Promise<unknown>) => Promise<unknown> } } | undefined)?.locks
        if (locks?.request) return locks.request(name, fn) as Promise<never>
        return withInProcessLock(name, fn)
    }

    // A throwing read is NOT a missing key: ok:false aborts the whole operation.
    const tryGet = async <T = unknown>(key: string): Promise<ReadResult<T>> => {
        try {
            const value = await kv.getItem<T>(key)
            return { ok: true, value: value ?? null }
        } catch {
            return { ok: false }
        }
    }

    const cleanupOrphansInternal = async (): Promise<void> => {
        await withLock(lockName, async () => {
            // Re-read the live manifest inside the lock: only keys it does not
            // reference may be deleted. A stale local manifest must never be
            // used to decide what another tab still needs.
            const liveRead = await tryGet<WatchManifest>(MANIFEST_KEY)
            if (!liveRead.ok) return
            const live = isManifest(liveRead.value) ? liveRead.value : null
            const referenced = new Set<string>([MANIFEST_KEY, ...referencedKeys(live ?? manifest)])
            let keys: string[]
            try {
                keys = await kv.keys()
            } catch {
                return
            }
            for (const key of keys) {
                if (!key.startsWith(`${WATCH_STORAGE_PREFIX}:`) || referenced.has(key)) continue
                try { await kv.removeItem(key) } catch { /* retried on a later load */ }
            }
        }).catch(() => { /* orphan cleanup is best-effort */ })
    }

    const loadInternal = async (attempt = 0): Promise<WatchStorageLoad> => {
        const stored = await tryGet<WatchManifest>(MANIFEST_KEY)
        if (!stored.ok) return { state: null, migrated: false, repaired: false, unreadable: true }
        if (isManifest(stored.value)) {
            const current = stored.value
            let repaired = false
            const eventReads = await Promise.all(current.segments.map(segment => tryGet<WatchEvent[]>(segment.k)))
            if (eventReads.some(read => !read.ok)) return { state: null, migrated: false, repaired: false, unreadable: true }
            const eventChunks = eventReads.map(read => (read.ok ? read.value : null))
            const events: WatchEvent[] = []
            const loadedSegments: WatchSegment[] = []
            eventChunks.forEach((chunk, index) => {
                if (!Array.isArray(chunk)) { repaired = true; return }
                loadedSegments.push({ key: current.segments[index].k, events: chunk })
                for (const event of chunk) events.push(event)
            })
            const scopeEntries = Object.entries(current.snapshotChunks)
            const scopeReads = await Promise.all(scopeEntries.map(([, key]) => tryGet<Record<string, SnapshotItem>>(key)))
            if (scopeReads.some(read => !read.ok)) return { state: null, migrated: false, repaired: false, unreadable: true }
            const scopeChunks = scopeReads.map(read => (read.ok ? read.value : null))
            const snapshot: Record<string, Record<string, SnapshotItem>> = {}
            scopeEntries.forEach(([scope], index) => {
                const chunk = scopeChunks[index]
                if (!chunk || typeof chunk !== 'object') { repaired = true; return }
                snapshot[scope] = chunk
            })
            const [rollupsRead, metaRead] = await Promise.all([
                tryGet<EventRollups>(current.rollupsKey),
                tryGet<WatchMetaChunk>(current.metaKey),
            ])
            if (!rollupsRead.ok || !metaRead.ok) return { state: null, migrated: false, repaired: false, unreadable: true }
            const rollups = rollupsRead.value
            const meta = metaRead.value
            if (!rollups) repaired = true
            if (!meta) repaired = true
            if (repaired) {
                // Re-check manifest before trusting missing chunks: a concurrent tab may have
                // swapped the manifest and retired old segments mid-read.
                const latest = await tryGet<WatchManifest>(MANIFEST_KEY)
                if (!latest.ok) return { state: null, migrated: false, repaired: false, unreadable: true }
                if (isManifest(latest.value) && JSON.stringify(latest.value) !== JSON.stringify(current)) {
                    if (attempt < 2) return loadInternal(attempt + 1)
                    return { state: null, migrated: false, repaired: false, unreadable: true }
                }
            }
            const state: WatchStorageState = {
                events,
                snapshot,
                snapshotOwners: meta?.snapshotOwners ?? {},
                rollups: rollups ?? ({} as EventRollups),
                backfillProcessed: meta?.backfillProcessed ?? {},
                verifiedBackfills: meta?.verifiedBackfills ?? [],
                backfillRetries: meta?.backfillRetries ?? [],
            }
            manifest = current
            segments = loadedSegments
            tailRun = 0
            lastEvents = state.events
            lastSnapshot = state.snapshot
            lastRollups = state.rollups
            lastMeta = {
                snapshotOwners: state.snapshotOwners,
                backfillProcessed: state.backfillProcessed ?? {},
                verifiedBackfills: state.verifiedBackfills ?? [],
                backfillRetries: state.backfillRetries ?? [],
            }
            if (repaired) {
                // Drop dangling references so a repair save cannot resurrect a
                // manifest entry whose chunk failed to read. Only a *missing*
                // chunk reaches here; a thrown read aborted above untouched.
                manifest.segments = manifest.segments.filter((_, index) => Array.isArray(eventChunks[index]))
                manifest.eventCount = events.length
                scopeEntries.forEach(([scope], index) => {
                    if (!scopeChunks[index]) delete manifest!.snapshotChunks[scope]
                })
            }
            await cleanupOrphansInternal()
            return { state, migrated: false, repaired }
        }
        const legacyRead = await tryGet<WatchStorageState>(LEGACY_WATCH_STORAGE_KEY)
        if (!legacyRead.ok) return { state: null, migrated: false, repaired: false, unreadable: true }
        const legacy = legacyRead.value
        if (!isLegacyState(legacy)) return { state: null, migrated: false, repaired: false }
        // Migrate before dropping the monolith: a failed migration keeps the legacy
        // record, and the manifest commit is the point of no return.
        try {
            await saveInternal(legacy)
            await kv.removeItem(LEGACY_WATCH_STORAGE_KEY)
            return { state: legacy, migrated: true, repaired: false }
        } catch {
            return { state: legacy, migrated: false, repaired: false }
        }
    }

    const saveInternal = async (state: WatchStorageState): Promise<void> => {
        await withLock(lockName, async () => {
            // Re-read the live manifest inside the lock. If another tab (or a
            // clear) moved it since our last operation, the incremental diff
            // against our stale caches is unsafe: rebuild every chunk under
            // fresh unique keys and retire exactly the keys the live manifest
            // referenced at lock time.
            const liveRead = await tryGet<WatchManifest>(MANIFEST_KEY)
            if (!liveRead.ok) throw new Error('watch storage manifest unreadable')
            const live = isManifest(liveRead.value) ? liveRead.value : null
            const forceFull = !sameManifest(live, manifest)
            const base: WatchManifest = forceFull || !manifest ? {
                v: MANIFEST_VERSION,
                generation: 0,
                segments: [],
                eventCount: 0,
                snapshotChunks: {},
                rollupsKey: '',
                metaKey: '',
            } : manifest
            const writes: Array<[string, unknown]> = []
            const deletes: string[] = [...referencedKeys(forceFull ? live : null)]

            const previous = forceFull ? [] as WatchEvent[] : lastEvents
            const next = state.events
            let nextSegments = forceFull ? [] as WatchSegment[] : segments
            if (forceFull || previous !== next) {
                const minLength = Math.min(previous.length, next.length)
                let prefix = 0
                while (prefix < minLength && previous[prefix] === next[prefix]) prefix++
                let suffix = 0
                while (suffix < minLength - prefix && previous[previous.length - 1 - suffix] === next[next.length - 1 - suffix]) suffix++
                const previousEnd = previous.length - suffix
                const nextEnd = next.length - suffix
                if (forceFull || prefix !== previousEnd || prefix !== nextEnd) {
                    const delta = next.length - previous.length
                    if (!forceFull && delta > 0 && delta <= SHORT_APPEND && prefix === previous.length) {
                        // Pure append: grow the active short tail while it fits, else
                        // start a new segment, and compact the run at SHORT_RUN.
                        const appended = next.slice(prefix)
                        const active = tailRun > 0 ? nextSegments[nextSegments.length - 1] : undefined
                        const grow = !!active && active.events.length + delta <= SHORT_APPEND
                        if (tailRun + (grow ? 0 : 1) >= SHORT_RUN) {
                            const first = Math.max(0, nextSegments.length - tailRun - 1)
                            let rebuildStart = 0
                            for (let index = 0; index < first; index++) rebuildStart += nextSegments[index].events.length
                            const rebuilt = splitTailSegment(next.slice(rebuildStart)).map(events => {
                                const key = chunkKey('e')
                                writes.push([key, events])
                                return { key, events }
                            })
                            for (let index = first; index < nextSegments.length; index++) deletes.push(nextSegments[index].key)
                            nextSegments = [...nextSegments.slice(0, first), ...rebuilt]
                            tailRun = 0
                        } else if (grow) {
                            const key = chunkKey('e')
                            const grown = active.events.concat(appended)
                            writes.push([key, grown])
                            deletes.push(active.key)
                            nextSegments = [...nextSegments.slice(0, -1), { key, events: grown }]
                        } else {
                            const key = chunkKey('e')
                            writes.push([key, appended])
                            nextSegments = [...nextSegments, { key, events: appended }]
                            tailRun++
                        }
                    } else {
                        const pendingTail = tailRun
                        tailRun = 0
                        // Segment range of the previous array that overlaps the change.
                        let first = segments.length
                        let last = -1
                        let offset = 0
                        for (let index = 0; index < segments.length; index++) {
                            const start = offset
                            const end = offset + segments[index].events.length
                            offset = end
                            if (end > prefix && start < Math.max(previousEnd, prefix + 1)) {
                                if (first === segments.length) first = index
                                last = index
                            }
                        }
                        if (last === -1) {
                            // Appending past the end (or saving an empty array).
                            if (segments.length === 0) {
                                first = 0
                                last = -1
                            } else {
                                first = segments.length - 1
                                last = first
                            }
                        }
                        // Absorb any pending short tail run so it can never linger
                        // as extra segments after this rebuild.
                        if (pendingTail > 0) {
                            first = Math.min(first, Math.max(0, segments.length - pendingTail - 1))
                            last = Math.max(last, segments.length - 1)
                        }
                        let newStart = 0
                        for (let index = 0; index < first && index < segments.length; index++) newStart += segments[index].events.length
                        let newEnd = newStart
                        if (last >= first) {
                            for (let index = first; index <= last; index++) newEnd += segments[index].events.length
                        }
                        newEnd += next.length - previous.length
                        newStart = Math.max(0, Math.min(newStart, next.length))
                        newEnd = Math.max(newStart, Math.min(newEnd, next.length))
                        if (forceFull) {
                            newStart = 0
                            newEnd = next.length
                            first = 0
                            last = segments.length - 1
                            if (segments.length === 0) last = -1
                        }
                        const replaced = forceFull ? [] : segments.slice(first, last + 1)
                        const rebuilt = splitSegment(next.slice(newStart, newEnd)).map(events => {
                            const key = chunkKey('e')
                            writes.push([key, events])
                            return { key, events }
                        })
                        for (const segment of replaced) deletes.push(segment.key)
                        nextSegments = forceFull
                            ? rebuilt
                            : [...segments.slice(0, first), ...rebuilt, ...segments.slice(last + 1)]
                    }
                }
            }

            const snapshotChunks = { ...base.snapshotChunks }
            if (!forceFull) {
                for (const scope of Object.keys(lastSnapshot)) {
                    if (state.snapshot[scope] === undefined) {
                        deletes.push(snapshotChunks[scope])
                        delete snapshotChunks[scope]
                    }
                }
            }
            const previousSnapshot = forceFull ? {} as Record<string, Record<string, SnapshotItem>> : lastSnapshot
            for (const [scope, items] of Object.entries(state.snapshot)) {
                if (previousSnapshot[scope] === items) continue
                const key = chunkKey('s')
                writes.push([key, items])
                if (snapshotChunks[scope]) deletes.push(snapshotChunks[scope])
                snapshotChunks[scope] = key
            }

            let rollupsKey = base.rollupsKey
            if (forceFull || lastRollups !== state.rollups) {
                rollupsKey = chunkKey('r')
                writes.push([rollupsKey, state.rollups])
                if (base.rollupsKey) deletes.push(base.rollupsKey)
            }

            const meta: WatchMetaChunk = {
                snapshotOwners: state.snapshotOwners,
                backfillProcessed: state.backfillProcessed ?? {},
                verifiedBackfills: state.verifiedBackfills ?? [],
                backfillRetries: state.backfillRetries ?? [],
            }
            let metaKey = base.metaKey
            if (forceFull || !lastMeta || !sameMeta(lastMeta, meta)) {
                metaKey = chunkKey('m')
                writes.push([metaKey, meta])
                if (base.metaKey) deletes.push(base.metaKey)
            }

            const nextManifest: WatchManifest = {
                v: MANIFEST_VERSION,
                generation: nextKeyId,
                segments: nextSegments.map(segment => ({ k: segment.key, n: segment.events.length })),
                eventCount: next.length,
                snapshotChunks,
                rollupsKey,
                metaKey,
            }
            // Live manifest still matches (checked above) and nothing changed: a no-op
            // save must not rewrite the stored bytes.
            if (writes.length === 0 && deletes.length === 0 && manifest && sameManifestContent(nextManifest, manifest)) return
            // A batch commits segments and manifest together; otherwise segments are
            // durable before the manifest swap and stale keys are removed after it.
            const batched = writes.length > 0 && batch ? await batch([...writes, [MANIFEST_KEY, nextManifest]], deletes) : false
            if (!batched) {
                for (const [key, value] of writes) await kv.setItem(key, value)
                await kv.setItem(MANIFEST_KEY, nextManifest)
                for (const key of deletes) {
                    try { await kv.removeItem(key) } catch { /* reclaimed by the next load */ }
                }
            }
            manifest = nextManifest
            segments = nextSegments
            lastEvents = next
            lastSnapshot = state.snapshot
            lastRollups = state.rollups
            lastMeta = meta
        })
    }

    const clearInternal = async (): Promise<void> => {
        // Serialized behind any in-flight save on this instance (the public
        // queue) and against other tabs' saves (the workspace lock), so a
        // save that started before Clear Activity can never land after it
        // and repopulate the store.
        await withLock(lockName, async () => {
            manifest = null
            segments = []
            tailRun = 0
            lastEvents = []
            lastSnapshot = {}
            lastRollups = null
            lastMeta = null
            try {
                for (const key of await kv.keys()) {
                    if (key === LEGACY_WATCH_STORAGE_KEY || key.startsWith(`${WATCH_STORAGE_PREFIX}:`)) await kv.removeItem(key)
                }
            } catch {
                // Reset stays best-effort like the legacy removeItem call it replaces.
            }
        }).catch(() => { /* reset stays best-effort */ })
    }

    // One operation at a time per instance: save/clear/load never interleave,
    // and a clear queued behind an in-flight save still runs last.
    let queue: Promise<unknown> = Promise.resolve()
    const enqueue = <T>(op: () => Promise<T>): Promise<T> => {
        const result = queue.then(op, op)
        queue = result.then(() => undefined, () => undefined)
        return result
    }

    return {
        load: () => enqueue(loadInternal),
        save: (state: WatchStorageState) => enqueue(() => saveInternal(state)),
        clear: () => enqueue(clearInternal),
    }
}
