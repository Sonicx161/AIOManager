export const NUVIO_PAGE_SIZE = 1_000
export const NUVIO_MAX_PAGES = 100
export const NUVIO_SNAPSHOT_LIMIT = 100_000
// One row more than the pages can hold, so a list at the cap reads as incomplete, never as whole.
export const NUVIO_READ_LIMIT = NUVIO_MAX_PAGES * NUVIO_PAGE_SIZE + 1

// A history read that could not be proven complete. Callers keep the last good copy and never
// write after it.
export class NuvioIncompleteReadError extends Error {
    readonly code = 'incomplete_read'
    constructor(message: string) {
        super(message)
        this.name = 'NuvioIncompleteReadError'
    }
}

// Pages follow each row's permanent id ("rows after id K"), never a row count, so rows added or
// removed elsewhere cannot shift a row out of the read.
export interface NuvioPageRequest {
    after: string | null
    limit: number
    // Offset from the ordered set start; only for fan-out after page 1 proves the total.
    // Assembled pages still pass the strict id-order, duplicate and total checks.
    offset?: number
}

export interface NuvioPageResult {
    rows: unknown
    total: number | null
}

export interface NuvioPagedRows {
    rows: Array<Record<string, unknown>>
    complete: boolean
}

type NuvioRow = Record<string, unknown>

function isRecord(value: unknown): value is NuvioRow {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// JSON can carry a lone surrogate, which encodeURIComponent rejects; replace it instead.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g

function toWellFormed(value: string): string {
    const s = String(value)
    const native = (s as { toWellFormed?: () => string }).toWellFormed
    return typeof native === 'function' ? native.call(s) : s.replace(LONE_SURROGATE, '\uFFFD')
}

export function nuvioPageQuery(page: NuvioPageRequest): string {
    return `order=id.asc${page.after ? `&id=gt.${encodeURIComponent(toWellFormed(page.after))}` : ''}${page.offset ? `&offset=${page.offset}` : ''}&limit=${page.limit}`
}

export function contentRangeTotal(value: string | null | undefined): number | null {
    const match = /\/(\d+)\s*$/.exec(value ?? '')
    if (!match) return null
    const total = Number(match[1])
    return Number.isSafeInteger(total) && total >= 0 ? total : null
}

export function progressRowKey(row: NuvioRow): string {
    return typeof row.progress_key === 'string' && row.progress_key ? row.progress_key : JSON.stringify([row.content_id ?? null, row.season ?? null, row.episode ?? null, row.video_id ?? null])
}

export function watchedRowKey(row: NuvioRow): string {
    return JSON.stringify([row.content_id ?? null, row.season ?? null, row.episode ?? null])
}

// Same order as Nuvio's pull functions (newest first), with ties broken by row key so two reads
// of the same rows come out identical.
export function newestFirst<T extends object>(rows: T[], field: string, keyOf: (row: NuvioRow) => string): T[] {
    const time = (row: T) => {
        const value = Number((row as NuvioRow)[field])
        return Number.isFinite(value) ? value : 0
    }
    const key = (row: T) => keyOf(row as NuvioRow)
    return rows.slice().sort((a, b) => time(b) - time(a) || (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0))
}

const NUVIO_FANOUT_WAVE = 4

function isRateLimitError(error: unknown): boolean {
    if (typeof error !== 'object' || error === null) return false
    const status = (error as { status?: unknown }).status
    if (status === 429) return true
    const message = error instanceof Error ? error.message : ''
    return /\b429\b/.test(message) || /rate[-\s]?limit/i.test(message)
}

// Pages by row id; a count that does not add up, a repeated row or an id out of order makes the read incomplete.
// When page 1 proves a total inside the snapshot bound, pages 2..N fan out by offset in bounded waves
// (ingested in page order under the same checks); a 429 aborts remaining waves into the shared cooldown.
export async function pullNuvioPages(
    readPage: (page: NuvioPageRequest) => Promise<NuvioPageResult>,
    options: { keyOf: (row: NuvioRow) => string; maxPages?: number; pageSize?: number },
): Promise<NuvioPagedRows> {
    const maxPages = options.maxPages ?? NUVIO_MAX_PAGES
    const pageSize = options.pageSize ?? NUVIO_PAGE_SIZE
    const rows: NuvioRow[] = []
    const keys = new Set<string>()
    let after: string | null = null
    let expectedRemaining: number | null | undefined
    type Ingest = 'complete' | 'incomplete' | 'continue'
    const ingest = (result: NuvioPageResult): Ingest => {
        if (!Array.isArray(result.rows)) throw new NuvioIncompleteReadError('Nuvio returned an unexpected response shape; nothing was interpreted as data.')
        if (expectedRemaining !== undefined && result.total !== expectedRemaining) return 'incomplete'
        for (const row of result.rows) {
            if (!isRecord(row)) throw new NuvioIncompleteReadError('Nuvio returned a malformed row; refusing an incomplete snapshot.')
            const id = row.id
            if (typeof id !== 'string' || !id || (after !== null && id <= after)) return 'incomplete'
            const key = options.keyOf(row)
            if (keys.has(key)) return 'incomplete'
            keys.add(key)
            rows.push(row)
            after = id
        }
        if (result.rows.length === 0) return (result.total === null || result.total === 0) ? 'complete' : 'incomplete'
        if (rows.length > maxPages * pageSize) return 'incomplete'
        // A count reaching zero on a short page is the end. A full page, or no count, needs an empty
        // page after the last id to prove it (or, in fan-out, the exact proven total).
        if (result.total !== null) {
            expectedRemaining = result.total - result.rows.length
            if (expectedRemaining < 0) return 'incomplete'
            if (expectedRemaining === 0 && result.rows.length < pageSize) return 'complete'
        } else {
            expectedRemaining = null
        }
        return 'continue'
    }

    // A full last page needs a trailing cursor probe: synthesized totals can hide extra rows.
    const trailingWalk = async (): Promise<NuvioPagedRows> => {
        for (let page = 0; page <= maxPages; page++) {
            let result: NuvioPageResult
            try {
                result = await readPage({ after, limit: pageSize })
            } catch (error) {
                if (isRateLimitError(error)) return { rows, complete: false }
                throw error
            }
            if (!Array.isArray(result.rows)) throw new NuvioIncompleteReadError('Nuvio returned an unexpected response shape; nothing was interpreted as data.')
            if (result.rows.length === 0) return { rows, complete: true }
            for (const row of result.rows) {
                if (!isRecord(row)) throw new NuvioIncompleteReadError('Nuvio returned a malformed row; refusing an incomplete snapshot.')
                const id = row.id
                if (typeof id !== 'string' || !id || (after !== null && id <= after)) return { rows, complete: false }
                const key = options.keyOf(row)
                if (keys.has(key)) return { rows, complete: false }
                keys.add(key)
                rows.push(row)
                after = id
            }
            if (rows.length > maxPages * pageSize) return { rows, complete: false }
        }
        return { rows, complete: false }
    }

    const first = await readPage({ after: null, limit: pageSize })
    const firstTotal = first.total
    const firstLength = Array.isArray(first.rows) ? first.rows.length : -1
    const firstIngest = ingest(first)
    if (firstIngest === 'complete') return { rows, complete: true }
    if (firstIngest === 'incomplete') return { rows, complete: false }

    // Fan out only on a proven total, a full first page (an unclamped limit) and a total inside the
    // snapshot bound; everything else keeps the serial cursor walk below.
    const plannedPages = firstTotal !== null && firstTotal > 0 ? Math.ceil(firstTotal / pageSize) : 0
    if (plannedPages >= 1 && firstLength === pageSize && firstTotal !== null && firstTotal <= maxPages * pageSize) {
        if (expectedRemaining === 0) return trailingWalk()
        for (let pageIndex = 1; pageIndex < plannedPages; pageIndex += NUVIO_FANOUT_WAVE) {
            const wavePages = Array.from({ length: Math.min(NUVIO_FANOUT_WAVE, plannedPages - pageIndex) }, (_, k) => pageIndex + k)
            const settled = await Promise.allSettled(wavePages.map(p => readPage({ after: null, offset: p * pageSize, limit: pageSize })))
            for (const outcome of settled) {
                if (outcome.status === 'rejected') {
                    if (isRateLimitError(outcome.reason)) return { rows, complete: false }
                    throw outcome.reason
                }
                const step = ingest(outcome.value)
                if (step === 'incomplete') return { rows, complete: false }
                if (step === 'complete') return { rows, complete: true }
            }
        }
        return (expectedRemaining === 0 && rows.length === firstTotal) ? trailingWalk() : { rows, complete: false }
    }

    for (let page = 1; page <= maxPages; page++) {
        const result = await readPage({ after, limit: pageSize })
        const step = ingest(result)
        if (step === 'complete') return { rows, complete: true }
        if (step === 'incomplete') return { rows, complete: false }
    }
    return { rows, complete: false }
}
