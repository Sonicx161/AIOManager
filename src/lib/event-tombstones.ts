// Per-identity tombstones. A tombstone hides events at or before its deletion; a newer
// event_ts supersedes it (genuine re-watch). Timestamp-less events count as stale.

// Only a safe positive integer stamp is a tombstone; poison values are dropped, never coerced.
export function validTombstoneTs(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

// Drops every poison entry so a corrupted persisted map self-heals on load.
export function sanitizeTombstoneMap(map: Record<string, unknown> | null | undefined): Record<string, number> {
    const out: Record<string, number> = {}
    for (const [k, raw] of Object.entries(map || {})) {
        const ts = validTombstoneTs(raw)
        if (ts !== undefined) out[k] = ts
    }
    return out
}

export function isIdentityDeleted(identityKey: string, tombstones: Record<string, number>, eventTs?: number): boolean {
    const deletedAt = validTombstoneTs(tombstones[identityKey])
    if (deletedAt === undefined) return false
    // Undated events can't prove a newer re-watch, so their tombstone is absolute.
    return eventTs === undefined || !Number.isFinite(eventTs) || eventTs <= deletedAt
}

// Max-wins union used by BOTH sync directions: the pull path folds cloud tombstones into
// local state, and the push path folds local tombstones into the last-pulled cloud map so
// serialising the local map wholesale can never overwrite fresher cloud deletes.
export function mergeDeletedEventMaps(local: Record<string, number>, remote: Record<string, number>): Record<string, number> {
    const merged: Record<string, number> = {}
    for (const src of [remote, local]) {
        for (const [key, raw] of Object.entries(src || {})) {
            const ts = validTombstoneTs(raw)
            if (ts !== undefined && (!(key in merged) || ts > merged[key])) merged[key] = ts
        }
    }
    return merged
}

export function isSyntheticBackfillEvent(event: { id?: unknown; backfill?: unknown; time_watched?: unknown; time_watched_delta?: unknown; duration?: unknown }): boolean {
    return typeof event.id === 'string' && event.id.startsWith('bf:')
        && event.backfill === true && event.time_watched === 0 && event.duration === 0
        && (event.time_watched_delta === undefined || event.time_watched_delta === null || event.time_watched_delta === 0)
}

// Same-id copies combine field-wise with associative max rules, so arrival order can
// never lower watch time, duration, event_ts or the episode identity fields.
function finiteNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function canonicalValue(value: unknown): string {
    if (value === undefined) return ''
    try {
        return JSON.stringify(value, (_key, nested) => {
            if (!nested || typeof nested !== 'object' || Array.isArray(nested)) return nested
            const sorted: Record<string, unknown> = {}
            for (const key of Object.keys(nested).sort()) sorted[key] = (nested as Record<string, unknown>)[key]
            return sorted
        }) ?? ''
    } catch {
        return String(value)
    }
}

// Numeric max; a finite number always beats a missing or non-numeric value.
function maxNumber(a: unknown, b: unknown): unknown {
    const na = finiteNumber(a), nb = finiteNumber(b)
    if (na !== null && nb !== null) return Math.max(na, nb)
    if (na !== null) return na
    if (nb !== null) return nb
    return undefined
}

// Episode identity follows the newer event; equal timestamps break on the larger value.
function maxByEventTs(before: Record<string, unknown>, after: Record<string, unknown>, field: string): unknown {
    const ta = finiteNumber(before.event_ts) ?? Number.NEGATIVE_INFINITY
    const tb = finiteNumber(after.event_ts) ?? Number.NEGATIVE_INFINITY
    const a = before[field], b = after[field]
    if (ta !== tb) return ta > tb ? a : b
    const ca = canonicalValue(a), cb = canonicalValue(b)
    return ca >= cb ? a : b
}

export function mergeBackfillEvent<T extends object>(previous: T, next: T): T {
    const before = previous as Record<string, unknown>
    const after = next as Record<string, unknown>
    if (typeof before.id !== 'string' || typeof after.id !== 'string' || before.id !== after.id) return next
    const merged: Record<string, unknown> = {}
    // Sorted union: the merged key order must not depend on arrival order.
    const fields = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()
    for (const field of fields) {
        const a = before[field], b = after[field]
        let value: unknown
        if (field === 'id') value = before.id
        else if (field === 'backfill') {
            value = a === false || b === false ? false : a === true || b === true ? true : undefined
        } else if (field === 'event_ts' || field === 'time_watched' || field === 'time_watched_delta' || field === 'duration' || field === 'bfConfirmedAt') {
            value = maxNumber(a, b)
        } else if (field === 'season' || field === 'episode') {
            value = maxByEventTs(before, after, field)
        } else if (a === undefined) value = b
        else if (b === undefined) value = a
        else value = canonicalValue(a) >= canonicalValue(b) ? a : b
        if (value !== undefined) merged[field] = value
    }
    return merged as T
}

export function mergeWatchEventsById<T extends object>(events: readonly T[]): T[] {
    const merged = new Map<string, T>()
    for (const event of events) {
        const id = (event as { id?: unknown }).id
        if (typeof id !== 'string') continue
        const previous = merged.get(id)
        merged.set(id, previous ? mergeBackfillEvent(previous, event) : event)
    }
    // Stable id order: the merge result must not depend on arrival order.
    return Array.from(merged.entries()).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, event]) => event)
}

export interface WatchPullMerge<T extends object> {
    events: T[]
    deletedEventKeys: Record<string, number>
    snapshot: Record<string, unknown>
}

// Await the local IndexedDB load before reading local events, so a pull that
// lands first can never merge (and then persist) without local-only events.
export async function mergeRemoteWatchPull<T extends object>(input: {
    loadLocal: () => Promise<void>
    getLocal: () => { events: readonly T[]; deletedEventKeys: Record<string, number>; snapshot: Record<string, unknown> }
    remoteEvents: readonly T[]
    remoteDeleted: Record<string, number>
    remoteSnapshot?: Record<string, unknown>
}): Promise<WatchPullMerge<T>> {
    await input.loadLocal()
    const local = input.getLocal()
    const events = mergeWatchEventsById([...input.remoteEvents, ...local.events])
        .sort((a, b) => (Number((b as { event_ts?: unknown }).event_ts) || 0) - (Number((a as { event_ts?: unknown }).event_ts) || 0))
    return {
        events,
        deletedEventKeys: mergeDeletedEventMaps(local.deletedEventKeys, input.remoteDeleted),
        snapshot: { ...(input.remoteSnapshot ?? {}), ...local.snapshot },
    }
}

// The merge half of the import classification above, shared by importAccounts:
// incoming events that are not objects (null, primitives) are skipped - the diff
// already counts them invalid - while object events fold by id (non-string ids
// under their own key, as before) so a backup holding [null, validEvent] merges
// instead of crashing mid-import.
export function mergeIncomingWatchEvents<T extends object>(current: readonly T[], incoming: readonly unknown[]): T[] {
    const currentIds = new Set<unknown>()
    for (const event of current) currentIds.add((event as { id?: unknown } | null)?.id)
    const newEvents = incoming.filter((event): event is T => {
        if (!event || typeof event !== 'object') return false
        const id = (event as { id?: unknown }).id
        return !currentIds.has(id) || (typeof id === 'string' && id.startsWith('bf:'))
    })
    const byId = new Map<unknown, T>()
    for (const event of [...current, ...newEvents]) {
        if (!event || typeof event !== 'object') continue
        const id = (event as { id?: unknown }).id
        const previous = byId.get(id)
        byId.set(id, previous ? mergeBackfillEvent(previous, event) : event)
    }
    return Array.from(byId.values()).sort((a, b) => ((b as Record<string, unknown>).event_ts as number) - ((a as Record<string, unknown>).event_ts as number))
}

export interface WatchHistoryImportDiff {
    newEvents: number
    backfillMerges: number
    alreadyPresent: number
    invalidIdEvents: number
    newTombstoneStamps: number
    snapshotWillReplace: boolean
}

// Single classification shared by the import preview and the actual merge, so
// displayed counts cannot drift from what importAccounts does: dedupe key is
// string id only (bf: ids already present merge field-wise; non-bf duplicates
// are kept as-is), in-file duplicates collapse to one, non-string ids are
// invalid, and tombstones only add stamps (hiding happens at read time).
export function diffWatchHistoryImport(
    local: { events: readonly { id?: unknown }[]; deletedEventKeys: Record<string, number> },
    incomingEvents: unknown,
    incomingDeleted: unknown,
    incomingSnapshot: unknown,
): WatchHistoryImportDiff {
    const localIds = new Set<string>()
    for (const event of local.events) if (typeof event?.id === 'string') localIds.add(event.id)
    let newEvents = 0
    let backfillMerges = 0
    let alreadyPresent = 0
    let invalidIdEvents = 0
    const seen = new Set<string>()
    if (Array.isArray(incomingEvents)) {
        for (const raw of incomingEvents) {
            const id = raw && typeof raw === 'object' ? (raw as { id?: unknown }).id : undefined
            if (typeof id !== 'string') { invalidIdEvents++; continue }
            if (seen.has(id)) continue
            seen.add(id)
            if (!localIds.has(id)) newEvents++
            else if (id.startsWith('bf:')) backfillMerges++
            else alreadyPresent++
        }
    }
    const localValid = sanitizeTombstoneMap(local.deletedEventKeys)
    let newTombstoneStamps = 0
    if (incomingDeleted && typeof incomingDeleted === 'object') {
        for (const [key, raw] of Object.entries(incomingDeleted as Record<string, unknown>)) {
            const ts = validTombstoneTs(raw)
            if (ts !== undefined && (!(key in localValid) || ts > localValid[key])) newTombstoneStamps++
        }
    }
    const snapshotWillReplace = (newEvents + backfillMerges + invalidIdEvents > 0 || newTombstoneStamps > 0) && !!incomingSnapshot
    return { newEvents, backfillMerges, alreadyPresent, invalidIdEvents, newTombstoneStamps, snapshotWillReplace }
}

export function mergeBackfillDuplicates<T extends { id: string }>(events: T[]): T[] {
    const positions = new Map<string, number>()
    let merged: T[] | undefined
    for (const [index, event] of events.entries()) {
        if (!event.id.startsWith('bf:')) { merged?.push(event); continue }
        const previous = positions.get(event.id)
        if (previous === undefined) {
            positions.set(event.id, merged ? merged.length : index)
            merged?.push(event)
        } else {
            if (!merged) merged = events.slice(0, index)
            merged[previous] = mergeBackfillEvent(merged[previous], event)
        }
    }
    return merged ?? events
}
