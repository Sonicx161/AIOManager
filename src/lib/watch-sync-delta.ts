// Delta encoding for the deferred watch sync section: a push carries only changed
// events/scopes as its own sealed blob, replayed over the server's full base on pull.

import type { WatchEvent, SnapshotItem } from '../types/activity'

export interface WatchSyncPayload {
    watchEvents: WatchEvent[]
    watchSnapshot: Record<string, Record<string, SnapshotItem>>
    watchEventRollups?: unknown
    deletedWatchEvents?: Record<string, number>
}

export interface WatchDeltaEventPatch {
    upsert: WatchEvent[]
    remove: string[]
}

export interface WatchDeltaSnapshotPatch {
    set: Record<string, Record<string, SnapshotItem>>
    removeScopes?: string[]
    removeItems?: Record<string, string[]>
}

export interface WatchDeltaDeletedPatch {
    set: Record<string, number>
    remove: string[]
}

export interface WatchDelta {
    v: 1
    base: string
    target: string
    events?: WatchDeltaEventPatch
    snapshot?: WatchDeltaSnapshotPatch
    rollups?: unknown
    deleted?: WatchDeltaDeletedPatch
}

export type WatchDeltaPatch = Omit<WatchDelta, 'base' | 'target'>

function canonicalValue(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(canonicalValue)
    if (!value || typeof value !== 'object') return value
    const source = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(source).sort()) out[key] = canonicalValue(source[key])
    return out
}

function orderedEvents(events: WatchEvent[]): WatchEvent[] {
    for (let index = 1; index < events.length; index++) {
        const previous = events[index - 1]
        const current = events[index]
        if (previous.event_ts > current.event_ts) continue
        if (previous.event_ts === current.event_ts && previous.id <= current.id) continue
        return [...events].sort((a, b) => (b.event_ts - a.event_ts) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    }
    return events
}

// Stable serialization shared by push, pull and digest verification. Object
// keys are sorted so a JSON round-trip reproduces the exact same bytes.
export function canonicalWatchJson(payload: WatchSyncPayload): string {
    return JSON.stringify({
        watchEvents: orderedEvents(Array.isArray(payload.watchEvents) ? payload.watchEvents : []),
        watchSnapshot: canonicalValue(payload.watchSnapshot ?? {}),
        watchEventRollups: canonicalValue(payload.watchEventRollups ?? {}),
        deletedWatchEvents: canonicalValue(payload.deletedWatchEvents ?? {}),
    })
}

export function parseWatchPayload(json: string): WatchSyncPayload | null {
    try {
        const parsed = JSON.parse(json) as WatchSyncPayload
        if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.watchEvents)) return null
        return {
            watchEvents: parsed.watchEvents,
            watchSnapshot: parsed.watchSnapshot && typeof parsed.watchSnapshot === 'object' ? parsed.watchSnapshot : {},
            watchEventRollups: parsed.watchEventRollups,
            deletedWatchEvents: parsed.deletedWatchEvents && typeof parsed.deletedWatchEvents === 'object' ? parsed.deletedWatchEvents : {},
        }
    } catch {
        return null
    }
}

function sameJson(left: unknown, right: unknown): boolean {
    return left === right || JSON.stringify(left) === JSON.stringify(right)
}

// Reference equality first: unchanged events/items keep their object identity
// between pushes, so only genuinely touched entries pay a JSON compare.
export function encodeWatchDelta(base: WatchSyncPayload, target: WatchSyncPayload): WatchDeltaPatch | null {
    const patch: WatchDeltaPatch = { v: 1 }

    const baseById = new Map(base.watchEvents.map(event => [event.id, event]))
    const targetIds = new Set<string>()
    const upsert: WatchEvent[] = []
    for (const event of target.watchEvents) {
        targetIds.add(event.id)
        const previous = baseById.get(event.id)
        if (previous === event) continue
        if (previous && sameJson(previous, event)) continue
        upsert.push(event)
    }
    const remove: string[] = []
    for (const id of baseById.keys()) if (!targetIds.has(id)) remove.push(id)
    if (upsert.length > 0 || remove.length > 0) patch.events = { upsert, remove }

    const snapshotSet: Record<string, Record<string, SnapshotItem>> = {}
    const removeScopes: string[] = []
    const removeItems: Record<string, string[]> = {}
    const baseSnapshot = base.watchSnapshot ?? {}
    const targetSnapshot = target.watchSnapshot ?? {}
    for (const scope of Object.keys(baseSnapshot)) if (!targetSnapshot[scope]) removeScopes.push(scope)
    for (const [scope, items] of Object.entries(targetSnapshot)) {
        const previous = baseSnapshot[scope]
        if (previous === items) continue
        const changed: Record<string, SnapshotItem> = {}
        for (const [itemId, item] of Object.entries(items)) {
            const prior = previous?.[itemId]
            if (prior === item || (prior && sameJson(prior, item))) continue
            changed[itemId] = item
        }
        const removed = previous ? Object.keys(previous).filter(itemId => items[itemId] === undefined) : []
        // An empty scope is state, not an absent one: the reader drops a scope when
        // removeItems empties it, so set it explicitly to keep {} present.
        const explicitEmpty = Object.keys(items).length === 0 && (!previous || Object.keys(previous).length > 0)
        if (Object.keys(changed).length > 0 || explicitEmpty) snapshotSet[scope] = changed
        if (removed.length > 0) removeItems[scope] = removed
    }
    if (Object.keys(snapshotSet).length > 0 || removeScopes.length > 0 || Object.keys(removeItems).length > 0) {
        patch.snapshot = {
            set: snapshotSet,
            ...(removeScopes.length > 0 ? { removeScopes } : {}),
            ...(Object.keys(removeItems).length > 0 ? { removeItems } : {}),
        }
    }

    if (!sameJson(base.watchEventRollups ?? {}, target.watchEventRollups ?? {})) patch.rollups = target.watchEventRollups ?? {}

    const baseDeleted = base.deletedWatchEvents ?? {}
    const targetDeleted = target.deletedWatchEvents ?? {}
    const deletedSet: Record<string, number> = {}
    for (const [key, at] of Object.entries(targetDeleted)) if (baseDeleted[key] !== at) deletedSet[key] = at
    const deletedRemove = Object.keys(baseDeleted).filter(key => targetDeleted[key] === undefined)
    if (Object.keys(deletedSet).length > 0 || deletedRemove.length > 0) patch.deleted = { set: deletedSet, remove: deletedRemove }

    if (!patch.events && !patch.snapshot && patch.rollups === undefined && !patch.deleted) return null
    return patch
}

export function applyEventPatch(events: WatchEvent[], patch: WatchDeltaEventPatch): WatchEvent[] {
    const remove = patch.remove.length > 0 ? new Set(patch.remove) : null
    const kept = remove ? events.filter(event => !remove.has(event.id)) : events.slice()
    const positions = new Map<string, number>()
    for (let index = 0; index < kept.length; index++) positions.set(kept[index].id, index)
    for (const event of patch.upsert) {
        const at = positions.get(event.id)
        if (at === undefined) {
            positions.set(event.id, kept.length)
            kept.push(event)
        } else {
            kept[at] = event
        }
    }
    return kept
}

function applyPatchToSnapshot(
    snapshot: Record<string, Record<string, SnapshotItem>>,
    patch: WatchDeltaSnapshotPatch,
): Record<string, Record<string, SnapshotItem>> {
    const next: Record<string, Record<string, SnapshotItem>> = { ...snapshot }
    for (const scope of patch.removeScopes ?? []) delete next[scope]
    for (const [scope, itemIds] of Object.entries(patch.removeItems ?? {})) {
        const items = next[scope]
        if (!items) continue
        const copy = { ...items }
        for (const itemId of itemIds) delete copy[itemId]
        if (Object.keys(copy).length === 0) delete next[scope]
        else next[scope] = copy
    }
    for (const [scope, items] of Object.entries(patch.set)) {
        next[scope] = { ...(next[scope] ?? {}), ...items }
    }
    return next
}

// Applies the whole chain in memory and canonicalizes once, so a long chain
// pays one serialization, not one per step.
export function applyWatchDeltaChain(baseJson: string, deltas: WatchDelta[]): string | null {
    const base = parseWatchPayload(baseJson)
    if (!base) return null
    let events = base.watchEvents
    let snapshot = base.watchSnapshot
    let rollups: unknown = base.watchEventRollups ?? {}
    let deleted = base.deletedWatchEvents ?? {}
    for (const delta of deltas) {
        if (!delta || delta.v !== 1) return null
        if (delta.events) events = applyEventPatch(events, delta.events)
        if (delta.snapshot) snapshot = applyPatchToSnapshot(snapshot, delta.snapshot)
        if (delta.rollups !== undefined) rollups = delta.rollups
        if (delta.deleted) {
            deleted = { ...deleted }
            for (const key of delta.deleted.remove) delete deleted[key]
            Object.assign(deleted, delta.deleted.set)
        }
    }
    return canonicalWatchJson({ watchEvents: events, watchSnapshot: snapshot, watchEventRollups: rollups, deletedWatchEvents: deleted })
}
