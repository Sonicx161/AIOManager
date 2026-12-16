// Shared Nuvio watch-state reads: ID-cursor pagination when the transport can page by row id,
// with the server-side cursor loop kept as the fallback for transports that cannot.
import { NUVIO_MAX_PAGES, NUVIO_PAGE_SIZE, NUVIO_READ_LIMIT, NUVIO_SNAPSHOT_LIMIT, progressRowKey, pullNuvioPages, watchedRowKey } from '../nuvio-pagination.ts'
import type { NuvioPageRequest, NuvioPageResult } from '../nuvio-pagination.ts'
import { sourceTime } from './records.ts'

export type NuvioPullName = 'sync_pull_watched_items' | 'sync_pull_watch_progress'
export type NuvioPullFn = (fn: NuvioPullName, body: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>
export type NuvioPageFn = (fn: NuvioPullName, body: Record<string, unknown>, page: NuvioPageRequest, signal: AbortSignal) => Promise<NuvioPageResult>

export interface NuvioRawRows {
    rows: Record<string, unknown>[]
    complete: boolean
}

export interface NuvioRawPull {
    watched: NuvioRawRows
    progress: NuvioRawRows
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function resultRows(result: unknown, fn: string): unknown[] {
    if (Array.isArray(result)) return result
    if (isRecord(result)) {
        for (const key of ['items', 'rows', 'entries', 'list', 'data', 'results']) {
            const value = result[key]
            if (Array.isArray(value)) return value
        }
    }
    throw new Error(`Nuvio ${fn} returned an unexpected response shape; nothing was interpreted as data.`)
}

function asRows(result: unknown, fn: string): Record<string, unknown>[] {
    return resultRows(result, fn).map(row => {
        if (!isRecord(row)) throw new Error(`Nuvio ${fn} returned a malformed row; refusing to guess.`)
        return row
    })
}

// PostgREST counts only the first page; later pages reconstruct the remaining count from it.
async function pagedRows(fn: NuvioPullName, body: Record<string, unknown>, rpcPage: NuvioPageFn, keyOf: (row: Record<string, unknown>) => string, signal: AbortSignal): Promise<NuvioRawRows> {
    let firstTotal: number | null | undefined
    let rowsRead = 0
    const readPage = async (page: NuvioPageRequest): Promise<NuvioPageResult> => {
        const result = await rpcPage(fn, body, page, signal)
        if (firstTotal === undefined) firstTotal = result.total
        // Offset fan-out pages run concurrently: derive their remaining count from the page offset.
        const total = page.offset
            ? Math.max(0, (firstTotal ?? 0) - page.offset)
            : page.after === null || firstTotal === null || firstTotal === undefined ? result.total : Math.max(0, firstTotal - rowsRead)
        rowsRead += Array.isArray(result.rows) ? result.rows.length : 0
        return { rows: result.rows, total }
    }
    const { rows, complete } = await pullNuvioPages(readPage, { keyOf })
    return { rows: asRows(rows, fn), complete }
}

// Offset pages, guarded by a repeated-page key and a hard row ceiling.
async function watchedFallback(rpc: NuvioPullFn, profileIndex: number, signal: AbortSignal): Promise<NuvioRawRows> {
    const rows: Record<string, unknown>[] = []
    let complete = true
    let previousPageKey: string | null = null
    let seen = 0
    for (let page = 1; page <= NUVIO_MAX_PAGES; page++) {
        signal.throwIfAborted()
        const result = await rpc('sync_pull_watched_items', { p_profile_id: profileIndex, p_page: page, p_page_size: NUVIO_PAGE_SIZE }, signal)
        const pageRows = asRows(result, 'sync_pull_watched_items')
        if (pageRows.length === 0) break
        const pageKey = pageRows.length > 0 ? pageRows.map(watchedRowKey).join('|') : null
        if (pageKey !== null && previousPageKey !== null && pageKey === previousPageKey) {
            complete = false
            break
        }
        if (pageKey !== null) previousPageKey = pageKey
        rows.push(...pageRows)
        seen += pageRows.length
        if (pageRows.length < NUVIO_PAGE_SIZE) break
        if (seen >= NUVIO_SNAPSHOT_LIMIT) { complete = false; break }
    }
    return { rows, complete }
}

// Strict '>' cursor pages, guarded by a non-advancing cursor, a repeated page and a hard row ceiling.
async function progressFallback(rpc: NuvioPullFn, profileIndex: number, signal: AbortSignal): Promise<NuvioRawRows> {
    const rows: Record<string, unknown>[] = []
    let complete = true
    let cursor: number | null = null
    let seen = 0
    let previousPageKey: string | null = null
    for (let page = 1; page <= NUVIO_MAX_PAGES; page++) {
        signal.throwIfAborted()
        const result = await rpc('sync_pull_watch_progress', { p_profile_id: profileIndex, p_since_last_watched: cursor, p_limit: NUVIO_PAGE_SIZE }, signal)
        const pageRows = asRows(result, 'sync_pull_watch_progress')
        if (pageRows.length === 0) break
        const pageKey = pageRows.map(progressRowKey).join('|')
        if (previousPageKey !== null && pageKey === previousPageKey) { complete = false; break }
        previousPageKey = pageKey
        let pageMax: number | null = null
        for (const row of pageRows) {
            const time = sourceTime(row.last_watched)
            if (time !== null && (pageMax === null || time > pageMax)) pageMax = time
        }
        rows.push(...pageRows)
        seen += pageRows.length
        if (pageMax !== null && cursor !== null && pageMax <= cursor) { complete = false; break }
        // p_since_last_watched is a strict '>' cursor, so a full page can always hide a tied row.
        if (pageRows.length >= NUVIO_PAGE_SIZE) complete = false
        if (pageRows.length < NUVIO_PAGE_SIZE) break
        if (seen >= NUVIO_SNAPSHOT_LIMIT) { complete = false; break }
        if (pageMax !== null) cursor = pageMax
    }
    return { rows, complete }
}

export async function pullNuvioRawRows(profileIndex: number, rpc: NuvioPullFn, signal: AbortSignal, rpcPage?: NuvioPageFn): Promise<NuvioRawPull> {
    const [watched, progress] = await Promise.all([
        rpcPage
            ? pagedRows('sync_pull_watched_items', { p_profile_id: profileIndex, p_page: 1, p_page_size: NUVIO_READ_LIMIT }, rpcPage, watchedRowKey, signal)
            : watchedFallback(rpc, profileIndex, signal),
        rpcPage
            ? pagedRows('sync_pull_watch_progress', { p_profile_id: profileIndex, p_since_last_watched: null, p_limit: NUVIO_READ_LIMIT }, rpcPage, progressRowKey, signal)
            : progressFallback(rpc, profileIndex, signal),
    ])
    return { watched, progress }
}
