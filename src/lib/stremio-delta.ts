// Pure planning for the Stremio "fetch only what changed" read: datastoreMeta lists
// [id, mtime], a delta reads only moved ids, and full-read backstops keep it safe.

import { dedupeMetaRows, isWholeLibraryRow, mtimeMsOf } from './stremio-rows.ts'

export interface MetaDiff {
    /** Ids that are new or whose mtime moved. */
    changedIds: string[]
    addedIds: string[]
    /** Cached ids the fresh meta answer no longer lists (never pruned locally). */
    missingIds: string[]
    unchangedIds: string[]
}

export function diffMeta(
    cached: Record<string, number> | undefined,
    meta: Array<[string, number]> | null | undefined
): MetaDiff {
    const cachedMap = cached || {}
    const fresh = new Map(dedupeMetaRows(meta || []))
    const changedIds: string[] = []
    const addedIds: string[] = []
    const unchangedIds: string[] = []
    for (const [id, mtime] of fresh) {
        if (!Object.prototype.hasOwnProperty.call(cachedMap, id)) {
            addedIds.push(id)
            changedIds.push(id)
        } else if (cachedMap[id] !== mtime) {
            changedIds.push(id)
        } else {
            unchangedIds.push(id)
        }
    }
    const missingIds = Object.keys(cachedMap).filter(id => !fresh.has(id))
    return { changedIds, addedIds, missingIds, unchangedIds }
}

export const DEFAULT_FULL_READ_INTERVAL_MS = 10 * 60 * 1000
export const DEFAULT_DIFF_RATIO_THRESHOLD = 0.35

export type FullReadReason = 'no-meta' | 'empty-meta' | 'periodic' | 'large-diff' | 'generation'

export interface DeltaPlanInput {
    cachedMeta: Record<string, number> | undefined
    meta: Array<[string, number]> | null | undefined
    lastFullReadAt?: number
    lastFullReadGeneration?: number
    generation?: number
    now: number
    fullReadIntervalMs?: number
    diffRatioThreshold?: number
}

export type DeltaPlan =
    | { kind: 'skip'; diff: MetaDiff }
    | { kind: 'delta'; diff: MetaDiff }
    | { kind: 'full'; reason: FullReadReason; diff?: MetaDiff }

export function planMetaDelta(input: DeltaPlanInput): DeltaPlan {
    const { cachedMeta, meta } = input
    if (!cachedMeta || !meta) return { kind: 'full', reason: 'no-meta' }
    const diff = diffMeta(cachedMeta, meta)
    // An empty answer is indistinguishable from a broken/partial one: never trust
    // it over cached rows (the empty-library case takes one full read).
    if (meta.length === 0) return { kind: 'full', reason: 'empty-meta', diff }

    // Backstops run BEFORE the unchanged shortcut: Stremio accepts writes that keep
    // an old _mtime, so an identical meta answer can still hide changed content.
    if (input.lastFullReadGeneration !== undefined && input.generation !== undefined
        && input.lastFullReadGeneration !== input.generation) {
        return { kind: 'full', reason: 'generation', diff }
    }
    const interval = input.fullReadIntervalMs ?? DEFAULT_FULL_READ_INTERVAL_MS
    if (input.lastFullReadAt === undefined || input.now - input.lastFullReadAt >= interval) {
        return { kind: 'full', reason: 'periodic', diff }
    }

    if (diff.changedIds.length === 0 && diff.missingIds.length === 0) return { kind: 'skip', diff }

    const total = Math.max(1, Object.keys(cachedMeta).length)
    if (diff.changedIds.length / total > (input.diffRatioThreshold ?? DEFAULT_DIFF_RATIO_THRESHOLD)) {
        return { kind: 'full', reason: 'large-diff', diff }
    }
    return { kind: 'delta', diff }
}

export interface ByIdRow {
    _id?: string
    _mtime?: string | number
    name?: unknown
    type?: unknown
    state?: unknown
}

export type ByIdValidationReason = 'missing' | 'duplicate' | 'id-mismatch' | 'mtime-mismatch' | 'malformed'

export type ByIdValidation =
    | { ok: true; rows: ByIdRow[] }
    | { ok: false; reason: ByIdValidationReason; id?: string }

/** Every requested id must return exactly once as a whole row with the meta _mtime; anything else forces a full read. */
export function validateByIdRows(
    requestedIds: string[],
    expectedMtimeMs: Record<string, number>,
    rows: ByIdRow[]
): ByIdValidation {
    const requested = new Set(requestedIds)
    const byId = new Map<string, ByIdRow>()
    for (const row of rows) {
        if (!row || typeof row._id !== 'string' || row._id === '') return { ok: false, reason: 'malformed' }
        if (!requested.has(row._id)) return { ok: false, reason: 'id-mismatch', id: row._id }
        if (byId.has(row._id)) return { ok: false, reason: 'duplicate', id: row._id }
        byId.set(row._id, row)
    }
    for (const id of requestedIds) {
        const row = byId.get(id)
        if (!row) return { ok: false, reason: 'missing', id }
        // Meta carries epoch milliseconds; rows carry ISO (`.000Z`) or ms. Compare
        // after normalizing both, and fall back on any mismatch or unusable value.
        const ms = mtimeMsOf(row._mtime)
        const expected = expectedMtimeMs[id]
        if (ms === null || expected === undefined || !Number.isFinite(expected) || ms !== expected) {
            return { ok: false, reason: 'mtime-mismatch', id }
        }
        if (!isWholeLibraryRow(row as Record<string, unknown>)) {
            return { ok: false, reason: 'malformed', id }
        }
    }
    return { ok: true, rows: requestedIds.map(id => byId.get(id) as ByIdRow) }
}
