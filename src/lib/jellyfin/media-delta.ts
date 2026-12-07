// Pure helpers for incremental Activity reconciliation: one-row head deltas, archive fingerprints and in-flight walk coalescing.

import type { JellyfinItem, JellyfinItemResult } from './types.ts'

export type ArchiveRefreshPlan =
    | { kind: 'head' }
    | { kind: 'insert'; item: JellyfinItem }
    | { kind: 'remove'; id: string }
    | { kind: 'walk' }

function userDataSignature(item: JellyfinItem): string {
    const data = item.UserData
    if (!data) return ''
    return [
        data.Played === undefined ? '' : data.Played ? '1' : '0',
        data.PlayCount ?? '',
        data.LastPlayedDate ?? '',
        data.PlaybackPositionTicks ?? '',
    ].join('\u0000')
}

function stableRecord(value: Record<string, string> | undefined): string {
    if (!value) return ''
    return Object.keys(value).sort().map(key => `${key}=${value[key]}`).join(',')
}

function providerSignature(item: JellyfinItem): string {
    return stableRecord(item.ProviderIds)
}

function seriesSignature(item: JellyfinItem): string {
    return stableRecord(item.SeriesProviderIds)
}

/** Descriptive fields a restored consumer can read without a live re-read. */
function metadataSignature(item: JellyfinItem): string {
    return [
        item.Name ?? '',
        item.Type ?? '',
        item.RunTimeTicks ?? '',
    ].join('\u0000')
}

/** Content signature of one row for delta replay equality, including resolved series provider ids. */
export function archiveItemSignature(item: JellyfinItem): string {
    return `${item.Id}\u0002${userDataSignature(item)}\u0002${providerSignature(item)}\u0002${seriesSignature(item)}\u0002${metadataSignature(item)}`
}

/** Core signature: the same row without its optional series enrichment. */
function archiveCoreItemSignature(item: JellyfinItem): string {
    return `${item.Id}\u0002${userDataSignature(item)}\u0002${providerSignature(item)}\u0002${metadataSignature(item)}`
}

/** True when any row carries resolved parent-series provider ids. */
export function hasSeriesProviderIds(result: JellyfinItemResult): boolean {
    return result.items.some(item => seriesSignature(item) !== '')
}

function hash64(value: string): [number, number] {
    let low = 0x811c9dc5
    let high = 0x9e3779b9
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i)
        low = Math.imul(low ^ code, 0x01000193) >>> 0
        high = Math.imul(high ^ code, 0x85ebca6b) >>> 0
    }
    return [low, high]
}

function hex(value: number): string {
    return (value >>> 0).toString(16).padStart(8, '0')
}

/** Order-insensitive multiset fingerprint of an archive observation; any changed row or flag changes it. */
export function archiveFingerprint(result: JellyfinItemResult): string {
    return fingerprintWith(result, archiveItemSignature)
}

/** Fingerprint ignoring resolved parent-series provider ids, so richer stored ciphertext is kept when only enrichment differs. */
export function archiveCoreFingerprint(result: JellyfinItemResult): string {
    return fingerprintWith(result, archiveCoreItemSignature)
}

function fingerprintWith(result: JellyfinItemResult, signature: (item: JellyfinItem) => string, tag = 'a1'): string {
    let xorLow = 0
    let xorHigh = 0
    let sum = 0
    for (const item of result.items) {
        const [low, high] = hash64(signature(item))
        xorLow = (xorLow ^ low) >>> 0
        xorHigh = (xorHigh ^ high) >>> 0
        sum = (sum + low + high) >>> 0
    }
    const header = [
        tag,
        result.items.length,
        result.total ?? 'x',
        result.complete ? 'c' : '-',
        result.paginationComplete ? 'p' : '-',
        result.limited ? 'l' : '-',
        result.limit,
    ].join(':')
    return `${hex(xorLow)}${hex(xorHigh)}${hex(sum)}:${hex(hash64(header)[0])}`
}

function sameItems(actual: JellyfinItem[], expected: JellyfinItem[]): boolean {
    if (actual.length !== expected.length) return false
    for (let i = 0; i < actual.length; i++) {
        if (archiveItemSignature(actual[i]) !== archiveItemSignature(expected[i])) return false
    }
    return true
}

function hasUniqueIds(items: JellyfinItem[]): boolean {
    const ids = new Set<string>()
    for (const item of items) {
        if (!item.Id || ids.has(item.Id)) return false
        ids.add(item.Id)
    }
    return true
}

function sameCountIdSet(reference: JellyfinItem[], candidate: JellyfinItem[]): boolean {
    const candidateIds = new Set(candidate.map(item => item.Id))
    if (candidateIds.size !== candidate.length) return false
    const referenceIds = new Set(reference.map(item => item.Id))
    if (referenceIds.size !== reference.length) return false
    if (referenceIds.size !== candidateIds.size) return false
    for (const id of referenceIds) if (!candidateIds.has(id)) return false
    return true
}

/** Decides whether a fresh head proves the retained archive moved by one row; a same-count head always plans a walk. */
export function planArchiveRefresh(base: JellyfinItemResult, head: JellyfinItemResult): ArchiveRefreshPlan {
    if (!hasUniqueIds(head.items) || !hasUniqueIds(base.items)) return { kind: 'walk' }
    if (head.total === null || base.total === null) return { kind: 'walk' }
    if (head.items.length === 0 && head.total > 0) return { kind: 'walk' }
    // A complete head is the whole listing: no tail exists to go stale.
    if (head.complete) {
        return sameCountIdSet(base.items, head.items) && base.total === head.total ? { kind: 'head' } : { kind: 'walk' }
    }
    if (!base.complete) return { kind: 'walk' }
    // Only a cleanly bounded head tiles the listing prefix exactly; an anomalous head may have skipped a row.
    if (head.limited !== true) return { kind: 'walk' }
    if (head.total === base.total) return { kind: 'walk' }
    if (head.total === base.total + 1) {
        const baseIds = new Set(base.items.map(item => item.Id))
        const added = head.items.filter(item => !baseIds.has(item.Id))
        if (added.length !== 1) return { kind: 'walk' }
        // Verify both directions: a concurrent removal or mutation shifts the prefix and must force a full walk.
        const withoutAdded = head.items.filter(item => item.Id !== added[0].Id)
        if (!sameItems(withoutAdded, base.items.slice(0, withoutAdded.length))) return { kind: 'walk' }
        return { kind: 'insert', item: added[0] }
    }
    if (head.total === base.total - 1) {
        const headIds = new Set(head.items.map(item => item.Id))
        // Reinsert the missing row and require the exact head; a concurrent insert or mutation forces a full walk.
        const baseHead = base.items.slice(0, head.items.length + 1)
        const missing = baseHead.filter(item => !headIds.has(item.Id))
        if (missing.length !== 1) return { kind: 'walk' }
        const restored = baseHead.filter(item => item.Id !== missing[0].Id)
        if (!sameItems(head.items, restored)) return { kind: 'walk' }
        return { kind: 'remove', id: missing[0].Id }
    }
    return { kind: 'walk' }
}

/** Applies an insert/remove/complete-head plan to the retained archive, returning null when it cannot be proven exact. */
export function applyArchiveRefresh(base: JellyfinItemResult, head: JellyfinItemResult, plan: ArchiveRefreshPlan): JellyfinItemResult | null {
    if (plan.kind === 'head') {
        return { ...head, items: [...head.items] }
    }
    if (plan.kind !== 'insert' && plan.kind !== 'remove') return null
    if (head.total === null) return null
    const headIds = new Set(head.items.map(item => item.Id))
    const removed = plan.kind === 'remove' ? new Set([plan.id]) : undefined
    const items: JellyfinItem[] = [...head.items]
    for (const item of base.items) {
        if (headIds.has(item.Id) || removed?.has(item.Id)) continue
        items.push(item)
    }
    if (!hasUniqueIds(items)) return null
    // When the retained archive was a provably exact listing, the applied
    // listing must still account for every row the head claims.
    if (base.complete && base.paginationComplete && base.total !== null
        && base.items.length === base.total && items.length !== head.total) return null
    return {
        items,
        total: head.total,
        complete: base.complete,
        ...(base.paginationComplete ? { paginationComplete: true as const } : {}),
        limit: base.limit,
    }
}

// In-flight walk coalescing: one archive traversal per subject while any observer needs it.

interface WalkSubscriber<T> {
    signal?: AbortSignal
    onProgress?: (snapshot: T) => void | Promise<void>
}

interface WalkEntry<T> {
    controller: AbortController
    promise: Promise<T>
    subscribers: Set<WalkSubscriber<T>>
    settled: boolean
}

const walkEntries = new Map<string, WalkEntry<unknown>>()

function aborted(): DOMException {
    return new DOMException('The archive walk was aborted', 'AbortError')
}

/** Runs `start` once per key while any subscriber is interested; the shared walk aborts with the last one. */
export function coalesceArchiveWalk<T>(
    key: string,
    start: (signal: AbortSignal, onProgress: (snapshot: T) => Promise<void>) => Promise<T>,
    subscriber: WalkSubscriber<T>,
): Promise<T> {
    let entry = walkEntries.get(key) as WalkEntry<T> | undefined
    if (entry && (entry.settled || entry.controller.signal.aborted)) entry = undefined
    if (!entry) {
        const controller = new AbortController()
        const subscribers = new Set<WalkSubscriber<T>>()
        const onProgress = async (snapshot: T) => {
            const live = [...subscribers]
            await Promise.all(live.map(async target => {
                try { await target.onProgress?.(snapshot) } catch { /* progress publication is best-effort */ }
            }))
        }
        const created: WalkEntry<T> = { controller, subscribers, settled: false, promise: Promise.resolve(undefined as T) }
        created.promise = start(controller.signal, onProgress).finally(() => {
            created.settled = true
            if (walkEntries.get(key) === created) walkEntries.delete(key)
        })
        entry = created
        walkEntries.set(key, created as WalkEntry<unknown>)
    }
    const shared = entry
    shared.subscribers.add(subscriber)
    if (subscriber.signal?.aborted) {
        shared.subscribers.delete(subscriber)
        if (shared.subscribers.size === 0 && !shared.settled) {
            shared.controller.abort()
            walkEntries.delete(key)
        }
        return Promise.reject(aborted())
    }
    return new Promise<T>((resolve, reject) => {
        const detach = () => {
            shared.subscribers.delete(subscriber)
            if (shared.subscribers.size === 0 && !shared.settled) {
                shared.controller.abort()
                walkEntries.delete(key)
            }
            reject(aborted())
        }
        subscriber.signal?.addEventListener('abort', detach, { once: true })
        shared.promise.then(
            value => {
                subscriber.signal?.removeEventListener('abort', detach)
                resolve(value)
            },
            error => {
                subscriber.signal?.removeEventListener('abort', detach)
                reject(error)
            },
        )
    })
}

/** Test/reset hook: aborts every tracked walk without touching providers. */
export function resetArchiveWalks(): void {
    for (const entry of walkEntries.values()) {
        if (!entry.settled) entry.controller.abort()
    }
    walkEntries.clear()
}
