// Pure Stremio wire helpers shared by the client and its unit tests: dead-session
// detection (HTTP 200 + error.code 1) and stable newest-_mtime row dedupe.

interface MtimeRow {
    _id?: string
    _mtime?: string
}

const STREMIO_AUTH_ERROR_CODE = 1

export class StremioAuthError extends Error {
    readonly stremioAuth = true
    constructor(message = 'Stremio session is no longer valid') {
        super(message)
        this.name = 'StremioAuthError'
    }
}

export function isAuthErrorCode(value: unknown): boolean {
    if (value === STREMIO_AUTH_ERROR_CODE) return true
    return typeof value === 'string' && value.trim() === String(STREMIO_AUTH_ERROR_CODE)
}

export function authErrorFromPayload(errorVal: unknown): StremioAuthError | null {
    if (errorVal && typeof errorVal === 'object' && isAuthErrorCode((errorVal as Record<string, unknown>).code)) {
        return new StremioAuthError()
    }
    return null
}

/** True for a revoked/expired Stremio session, whatever layer surfaced it. */
export function isStremioAuthError(error: unknown): boolean {
    // AIOManager's own proxy/session auth, and a reverse-proxy/WAF block in front of
    // /api/stremio-proxy, are not a Stremio login, even at HTTP 401/403.
    if ((error as { isProxyAuthError?: boolean })?.isProxyAuthError === true) return false
    if ((error as { isProxyBlockedError?: boolean })?.isProxyBlockedError === true) return false
    if (error instanceof StremioAuthError) return true
    if (!(error instanceof Error)) return false
    const marked = error as Error & { stremioAuth?: boolean; isAuthError?: boolean; status?: number; code?: unknown }
    if (marked.stremioAuth || marked.isAuthError) return true
    // HTTP 403 from the proxy path is a WAF/reverse-proxy block, never a Stremio
    // auth error: a dead Stremio session is HTTP 200 { error: { code: 1 } }.
    if (marked.status === 401) return true
    return isAuthErrorCode(marked.code)
}

export function rowMtimeMs(row: MtimeRow | null | undefined): number {
    return mtimeMsOf(row?._mtime) ?? 0
}

/** Normalizes a Stremio timestamp (ISO string, numeric string or ms number) to epoch ms; null when unusable. */
export function mtimeMsOf(value: unknown): number | null {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null
    if (typeof value !== 'string' || value === '') return null
    const trimmed = value.trim()
    if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
        const asNumber = Number(trimmed)
        return Number.isFinite(asNumber) ? asNumber : null
    }
    const ms = new Date(trimmed).getTime()
    return Number.isFinite(ms) ? ms : null
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A whole library row (id, name, type, state object); partial by-id answers must never merge as complete. */
export function isWholeLibraryRow(row: Record<string, unknown> | null | undefined): boolean {
    return !!row
        && typeof row._id === 'string' && row._id !== ''
        && typeof row.name === 'string' && row.name !== ''
        && typeof row.type === 'string' && row.type !== ''
        && isPlainObject(row.state)
}

function filledFields<T extends Record<string, unknown>>(row: T): Partial<T> {
    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(row)) {
        if (value === undefined || value === '') continue
        if (key === 'state' && (!isPlainObject(value) || Object.keys(value).length === 0)) continue
        out[key] = value
    }
    return out as Partial<T>
}

/** Merges a by-id read over a caller row without letting an empty/partial read erase richer caller metadata. */
export function mergeLibraryRemovalRow<T extends Record<string, unknown>>(read: T, caller: T): T {
    return { ...read, ...filledFields(caller) } as T
}

/** Picks the safe removal row: a whole read (merged with caller fields), else the caller, else throws. */
export function chooseRemovalRow<T extends Record<string, unknown>>(
    readRows: T[],
    id: string,
    caller?: T | null,
): T {
    const read = readRows.find(row => row && row._id === id)
    if (read && isWholeLibraryRow(read)) return caller ? mergeLibraryRemovalRow(read, caller) : read
    if (caller) return read ? mergeLibraryRemovalRow(read, caller) : caller
    throw new Error('cannot safely remove library item: the by-id read was incomplete')
}

/** DatastorePut row for an add: null for a live row, else a restored tombstone (or new row) keeping watch state. */
export function buildAddLibraryRow<T extends Record<string, unknown>>(
    existing: T | undefined,
    item: { id: string; name: string; type: string; poster?: string },
    now: string,
): T | null {
    if (existing && existing.removed !== true) return null
    if (existing) {
        return {
            ...existing,
            name: item.name || existing.name,
            type: item.type || existing.type,
            poster: item.poster || existing.poster || '',
            removed: false,
            temp: false,
            _mtime: now,
        } as T
    }
    return {
        _id: item.id,
        name: item.name,
        type: item.type,
        poster: item.poster || '',
        removed: false,
        temp: false,
        _ctime: now,
        _mtime: now,
        state: {},
    } as unknown as T
}

interface WatchStateLike {
    timesWatched?: number
    flaggedWatched?: number
    video_id?: string
    timeOffset?: number
    timeWatched?: number
    overallTimeWatched?: number
}

// Stremio sets removed:true on temp plays and un-pinned titles; liveness and Activity deletion are handled separately.
export function isActuallyWatchedRow(item: { removed?: boolean; state?: WatchStateLike | null }): boolean {
    const s = item.state || {}
    if ((s.timesWatched ?? 0) > 0) return true
    if ((s.flaggedWatched ?? 0) > 0) return true
    if (s.video_id && s.video_id.trim() !== '') return true
    if ((s.timeOffset ?? 0) > 0) return true
    if ((s.timeWatched ?? 0) > 0 || (s.overallTimeWatched ?? 0) > 0) return true
    return false
}

/** One row per _id, newest _mtime wins, at the position the id first appeared. */
export function dedupeLibraryRows<T>(rows: T[]): T[] {
    const positions = new Map<string, number>()
    const out: T[] = []
    for (const row of rows) {
        const key = row as MtimeRow
        if (!key || typeof key._id !== 'string' || key._id === '') {
            out.push(row)
            continue
        }
        const position = positions.get(key._id)
        if (position === undefined) {
            positions.set(key._id, out.length)
            out.push(row)
        } else if (rowMtimeMs(key) >= rowMtimeMs(out[position] as MtimeRow)) {
            out[position] = row
        }
    }
    return out
}

/** One [id, mtime] pair per id, newest mtime wins. */
export function dedupeMetaRows(rows: Array<[string, number]>): Array<[string, number]> {
    const byId = new Map<string, [string, number]>()
    for (const row of rows) {
        if (!Array.isArray(row) || typeof row[0] !== 'string') continue
        const previous = byId.get(row[0])
        if (!previous || row[1] >= previous[1]) byId.set(row[0], row)
    }
    return Array.from(byId.values())
}

export type LibraryRemoveMode = 'remove' | 'clear-watch-state'

/** Full-row DatastorePut change for a delete; 'clear-watch-state' empties state and keeps the title saved. */
export function buildLibraryRemovalChange<T extends object>(existing: T, mode: LibraryRemoveMode, now: string): T {
    if (mode === 'clear-watch-state') return { ...existing, state: {}, _mtime: now }
    return { ...existing, removed: true, _mtime: now }
}

function canonicalJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
    if (value && typeof value === 'object') {
        const record = value as Record<string, unknown>
        return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`
    }
    return JSON.stringify(value ?? null)
}

/** Field-order-independent equality for whole library rows. */
export function libraryRowsEqual(a: unknown, b: unknown): boolean {
    return canonicalJson(a) === canonicalJson(b)
}
