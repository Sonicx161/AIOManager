// Nuvio event ids are insert-ordered, not commit-ordered, so deltas always keep a periodic full read.

export const FULL_READ_BACKSTOP_MS = 15 * 60 * 1000
export const DELTA_PAGE_SIZE = 500
export const DELTA_MAX_PAGES = 100

export type NuvioDeltaKind = 'watch_progress' | 'watched_items' | 'library'

export interface NuvioDeltaState {
    cursorEventId: number
    lastFullReadAt: number
    generation: number
}

export type NuvioDeltaPlan =
    | { kind: 'full'; reason: 'forced' | 'cold' | 'generation' | 'backstop' | 'unsupported' }
    | { kind: 'delta'; sinceEventId: number }

export interface NuvioDeltaPlanInput {
    state?: NuvioDeltaState | null
    generation: number
    now: number
    forceFull?: boolean
    capability?: boolean
}

export function planNuvioDelta(input: NuvioDeltaPlanInput): NuvioDeltaPlan {
    if (input.forceFull) return { kind: 'full', reason: 'forced' }
    const state = input.state
    if (!state || !Number.isFinite(state.cursorEventId) || state.cursorEventId < 0) return { kind: 'full', reason: 'cold' }
    if (state.generation !== input.generation) return { kind: 'full', reason: 'generation' }
    if (!Number.isFinite(state.lastFullReadAt) || input.now - state.lastFullReadAt >= FULL_READ_BACKSTOP_MS) {
        return { kind: 'full', reason: 'backstop' }
    }
    if (input.capability === false) return { kind: 'full', reason: 'unsupported' }
    return { kind: 'delta', sinceEventId: state.cursorEventId }
}

export class NuvioDeltaError extends Error {
    readonly code = 'invalid_delta'
    constructor(message: string) {
        super(message)
        this.name = 'NuvioDeltaError'
    }
}

export class NuvioDeltaUnsupportedError extends Error {
    readonly code = 'delta_unsupported'
    constructor(message = 'Nuvio delta sync is not available on this backend') {
        super(message)
        this.name = 'NuvioDeltaUnsupportedError'
    }
}

export function isDeltaUnsupportedError(error: unknown): boolean {
    const err = error as { status?: number; data?: { code?: string; error_code?: string }; message?: string; code?: string } | null
    if (!err) return false
    if (err.code === 'delta_unsupported') return true
    if (err.status === 404) return true
    const code = err.data?.code || err.data?.error_code
    if (code === 'PGRST202') return true
    return /PGRST202/.test(String(err.message || ''))
}

const unsupportedOrigins = new Set<string>()

export function normalizeDeltaOrigin(baseUrl?: string | null): string {
    const raw = String(baseUrl || '').trim()
    if (!raw) return ''
    try { return new URL(raw).origin } catch { return raw.replace(/\/+$/, '') }
}

// A 404 or PGRST202 proves this origin lacks the delta RPCs; every later read skips the try.
export function markDeltaUnsupported(origin?: string | null) {
    unsupportedOrigins.add(normalizeDeltaOrigin(origin))
}

export function isDeltaSupported(origin?: string | null): boolean {
    return !unsupportedOrigins.has(normalizeDeltaOrigin(origin))
}

export function resetDeltaCapabilityCache() {
    unsupportedOrigins.clear()
}

export function deltaStateKey(origin: string | null | undefined, connectionId: string, profileId: string | number | null | undefined, kind: NuvioDeltaKind): string {
    return `${normalizeDeltaOrigin(origin)}|${connectionId}|${profileId ?? ''}|${kind}`
}

export function deltaRowCacheKey(origin: string | null | undefined, connectionId: string, profileId: string | number | null | undefined): string {
    return `${normalizeDeltaOrigin(origin)}|${connectionId}|${profileId ?? ''}`
}

type DeltaStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

const STORAGE_KEY = 'nuvio.delta.state.v1'
const MAX_STORED_STATES = 128

function defaultStorage(): DeltaStorage | null {
    try { return typeof localStorage === 'undefined' ? null : localStorage } catch { return null }
}

function isDeltaState(value: unknown): value is NuvioDeltaState {
    const state = value as NuvioDeltaState | null
    return !!state && Number.isFinite(state.cursorEventId) && Number.isFinite(state.lastFullReadAt) && Number.isFinite(state.generation)
}

function readStateMap(storage: DeltaStorage): Record<string, NuvioDeltaState> {
    try {
        const parsed = JSON.parse(storage.getItem(STORAGE_KEY) || '{}')
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    } catch { return {} }
}

export function loadDeltaState(key: string, storage: DeltaStorage | null = defaultStorage()): NuvioDeltaState | null {
    if (!storage) return null
    const state = readStateMap(storage)[key]
    return isDeltaState(state) ? state : null
}

export function saveDeltaState(key: string, state: NuvioDeltaState, storage: DeltaStorage | null = defaultStorage()) {
    if (!storage || !isDeltaState(state)) return
    const all = readStateMap(storage)
    delete all[key]
    all[key] = state
    const keys = Object.keys(all)
    while (keys.length > MAX_STORED_STATES) delete all[keys.shift() as string]
    storage.setItem(STORAGE_KEY, JSON.stringify(all))
}

export function clearDeltaStates(storage: DeltaStorage | null = defaultStorage()) {
    storage?.removeItem(STORAGE_KEY)
}

export interface NuvioDeltaRows {
    watch_progress: Array<Record<string, unknown>>
    watched_items: Array<Record<string, unknown>>
    library: Array<Record<string, unknown>>
}

const deltaRows = new Map<string, NuvioDeltaRows>()

export function getDeltaRows(key: string): NuvioDeltaRows | null {
    return deltaRows.get(key) ?? null
}

export function setDeltaRows(key: string, rows: NuvioDeltaRows) {
    deltaRows.set(key, rows)
}

export function clearDeltaRows() {
    deltaRows.clear()
}

export interface DeltaApplyResult<T> {
    rows: T[]
    cursorEventId: number
    hasMore: boolean
}

type DeltaRow = Record<string, unknown>

function operationOf(row: DeltaRow): 'upsert' | 'delete' {
    const op = String(row.operation ?? '').toLowerCase()
    if (op === 'upsert' || op === 'insert' || op === 'update') return 'upsert'
    if (op === 'delete') return 'delete'
    throw new NuvioDeltaError('Nuvio delta row has an unknown operation; refusing a partial apply')
}

const specificityFields = ['season', 'episode', 'video_id', 'progress_key'] as const

// A partial delete must pin every identity field the cached row pins.
function lessSpecificThan(partial: DeltaRow, cached: DeltaRow): boolean {
    return specificityFields.some(field => cached[field] != null && partial[field] == null)
}

function identityMatches(row: DeltaRow, cached: DeltaRow, fields: readonly string[]): boolean {
    if (row.content_id == null || cached.content_id == null) return false
    if (String(row.content_id) !== String(cached.content_id)) return false
    for (const field of fields) {
        const want = row[field]
        if (want === undefined || want === null) continue
        const got = cached[field]
        // A field the delete names but the cached row lacks cannot be proven equal.
        if (got === undefined || got === null || String(want) !== String(got)) return false
    }
    return true
}

function applyDelta<T extends DeltaRow>(
    cached: readonly T[],
    page: unknown,
    options: { afterEventId: number, limit: number, keyOf: (row: DeltaRow) => string, identityFields: readonly string[] },
): DeltaApplyResult<T> {
    if (!Array.isArray(page)) throw new NuvioDeltaError('Nuvio delta page is not a list; refusing a partial apply')
    if (page.length > options.limit) throw new NuvioDeltaError('Nuvio delta page is larger than requested; refusing a partial apply')
    const rows = new Map<string, T>()
    for (const row of cached) rows.set(options.keyOf(row), row)
    let cursorEventId = options.afterEventId
    for (const value of page) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new NuvioDeltaError('Nuvio delta page has a malformed row; refusing a partial apply')
        const row = value as DeltaRow
        const eventId = Number(row.event_id)
        if (!Number.isInteger(eventId) || eventId <= cursorEventId) throw new NuvioDeltaError('Nuvio delta page is out of order; refusing a partial apply')
        const key = options.keyOf(row)
        if (!key) throw new NuvioDeltaError('Nuvio delta row has no identity; refusing a partial apply')
        cursorEventId = eventId
        if (operationOf(row) === 'upsert') { rows.set(key, row as T); continue }
        // Delete: exact key first, then a partial row resolves through its identity fields.
        // An unresolvable delete is rejected so the caller does a full read instead of leaving a ghost.
        if (rows.has(key)) { rows.delete(key); continue }
        // No usable content id and no exact key: the delete names nothing resolvable.
        if (row.content_id == null) throw new NuvioDeltaError('Nuvio delta delete has no identity; refusing a partial apply')
        const matches: string[] = []
        for (const [cachedKey, cachedRow] of rows) {
            if (identityMatches(row, cachedRow, options.identityFields)) matches.push(cachedKey)
        }
        if (matches.length === 1) {
            // A delete that omits a field the sole match pins cannot prove which row it
            // means: fail closed instead of evicting the wrong episode.
            if (lessSpecificThan(row, rows.get(matches[0]) as DeltaRow)) {
                throw new NuvioDeltaError('Nuvio delta delete does not match a cached episode; refusing a partial apply')
            }
            rows.delete(matches[0])
            continue
        }
        if (matches.length > 1) throw new NuvioDeltaError('Nuvio delta delete is ambiguous; refusing a partial apply')
        const sameContent = row.content_id == null
            ? false
            : [...rows.values()].some(cachedRow => cachedRow.content_id != null && String(cachedRow.content_id) === String(row.content_id))
        if (sameContent) throw new NuvioDeltaError('Nuvio delta delete does not match a cached row; refusing a partial apply')
        // Nothing refers to it: an idempotent delete of an absent row.
    }
    return { rows: [...rows.values()], cursorEventId, hasMore: page.length >= options.limit }
}

function progressKey(row: DeltaRow): string {
    if (typeof row.progress_key === 'string' && row.progress_key) return row.progress_key
    if (row.content_id == null) return ''
    return JSON.stringify([row.content_id, row.season ?? null, row.episode ?? null, row.video_id ?? null])
}

function watchedKey(row: DeltaRow): string {
    return row.content_id == null ? '' : JSON.stringify([row.content_id, row.season ?? null, row.episode ?? null])
}

function libraryKey(row: DeltaRow): string {
    return row.content_id == null ? '' : JSON.stringify([row.content_id, row.content_type ?? null])
}

export function applyWatchProgressDelta<T extends DeltaRow>(cached: readonly T[], page: unknown, afterEventId: number, limit = DELTA_PAGE_SIZE): DeltaApplyResult<T> {
    return applyDelta(cached, page, { afterEventId, limit, keyOf: progressKey, identityFields: ['progress_key', 'season', 'episode', 'video_id'] })
}

export function applyWatchedItemsDelta<T extends DeltaRow>(cached: readonly T[], page: unknown, afterEventId: number, limit = DELTA_PAGE_SIZE): DeltaApplyResult<T> {
    return applyDelta(cached, page, { afterEventId, limit, keyOf: watchedKey, identityFields: ['season', 'episode'] })
}

export function applyLibraryDelta<T extends DeltaRow>(cached: readonly T[], page: unknown, afterEventId: number, limit = DELTA_PAGE_SIZE): DeltaApplyResult<T> {
    return applyDelta(cached, page, { afterEventId, limit, keyOf: libraryKey, identityFields: ['content_type'] })
}

// Reads pages from the stored cursor; any malformed page throws so the caller can fall back.
export async function pullNuvioDeltaPages<T extends DeltaRow>(options: {
    sinceEventId: number
    cached: readonly T[]
    limit?: number
    pullPage: (sinceEventId: number, limit: number) => Promise<unknown>
    apply: (cached: readonly T[], page: unknown, afterEventId: number, limit: number) => DeltaApplyResult<T>
}): Promise<{ rows: T[]; cursorEventId: number }> {
    const limit = options.limit ?? DELTA_PAGE_SIZE
    let rows = [...options.cached]
    let cursorEventId = options.sinceEventId
    for (let page = 0; page < DELTA_MAX_PAGES; page++) {
        const result = options.apply(rows, await options.pullPage(cursorEventId, limit), cursorEventId, limit)
        rows = result.rows
        cursorEventId = result.cursorEventId
        if (!result.hasMore) return { rows, cursorEventId }
    }
    throw new NuvioDeltaError('Nuvio delta read exceeded the page budget; falling back to a full read')
}
