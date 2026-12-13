// Nuvio watch-state destination (manual import): pure, transport-injected, UI-free.
//
// Interface for runtime integration (the parent owns factories/session wrappers):
//   createNuvioWatchDestination(options) -> WatchStateDestination
//   options: { connectionId, label, subject, scope, open(signal) }
//   options.open(signal) resolves AFTER re-verifying the connection and returns a
//   profile-pinned transport: { profileIndex, rpc(fn, body, signal, beforeDispatch?), rpcPage?, select? }
//   where rpcPage pages a pull RPC and select reads the profile tables for targeted readback.
//   This module owns matching, write decisions and readback verification; it never authenticates.
//
// Nuvio contracts used by this adapter:
//   - sync_push_watched_items { p_profile_id, p_items: [{ content_id, content_type 'movie'|'series',
//     title, watched_at epoch ms, season?, episode? }] } upserts on
//     (user_id, content_id, season, episode, profile_id), dedups by max watched_at and only
//     writes when a tracked field changed.
//   - sync_push_watch_progress { p_profile_id, p_entries: [{ content_id, content_type, video_id,
//     season, episode, position ms, duration ms, last_watched epoch ms }] } ignores stale pushes:
//     a position not newer than stored progress, or not newer than an existing completion unless
//     the position is >= 90% of the duration. Positions >= 90% of a duration >= 60 s also store a
//     watched row automatically.
//   - Completion (watched_at) and resume (last_watched) are independent fields with independent
//     original times: the watched push carries the patch completion date (patch.playedAt) and the
//     progress push carries the patch resume date (patch.resumePlayedAt when the source exposes
//     one, patch.playedAt otherwise; an explicit null means unknown and is never invented from
//     the completion time). Identity is content_id plus exact season/episode, and movies never
//     carry them.
import type { MigrationWriteResult, WatchStateDestination, WatchStatePatch, WatchStateRecord } from './types.ts'
import { canonicalWatchIdentity, hasSavedWatchState, sameWatchTitle, sourceTime, watchFingerprint } from './records.ts'
import { GlobalMatchFailure } from './failures.ts'
import { NUVIO_SCOPE_MATCH_MESSAGES } from './error-messages.ts'
import { assertFreshChecks, PREWRITE_FRESH_MS, StaleChecksError } from './prewrite-fresh.ts'
import { pullNuvioRawRows } from './nuvio-read.ts'
import type { NuvioPageFn } from './nuvio-read.ts'
import { NUVIO_PAGE_SIZE } from '../nuvio-pagination.ts'
import type { NuvioPageRequest, NuvioPageResult } from '../nuvio-pagination.ts'
import { mapConcurrent } from '../concurrency.ts'

export type NuvioWatchRpcName = 'sync_pull_watched_items' | 'sync_pull_watch_progress' | 'sync_push_watched_items' | 'sync_push_watch_progress'
export type NuvioWatchTable = 'watch_progress' | 'watched_items'

export interface NuvioSelectResult {
    rows: unknown
    total: number | null
}

export interface NuvioWatchDestinationTransport {
    /** Every RPC in this transport stays pinned to one Nuvio profile index. */
    profileIndex: number
    rpc(fn: NuvioWatchRpcName, body: Record<string, unknown>, signal: AbortSignal, beforeDispatch?: () => void): Promise<unknown>
    /** ID-cursor paged pull reads; when absent the server-side cursor loop is used with a hard ceiling. */
    rpcPage?(fn: 'sync_pull_watched_items' | 'sync_pull_watch_progress', body: Record<string, unknown>, page: NuvioPageRequest, signal: AbortSignal): Promise<NuvioPageResult>
    /** Filtered table reads for targeted readback, with the exact total when the server reports one. */
    select?(table: NuvioWatchTable, query: string, signal: AbortSignal): Promise<NuvioSelectResult>
}

export interface NuvioWatchDestinationOptions {
    connectionId: string
    label: string
    subject: string
    scope: string
    /** Returns a verified, profile-pinned transport; the runtime wrapper owns auth and identity re-checks. */
    open(signal: AbortSignal): Promise<NuvioWatchDestinationTransport>
    /** Runs once before the first write of an import run (fresh token and identity check). */
    beginRun?(signal: AbortSignal): Promise<void>
    /**
     * Off by default. When true, apply() may reuse the previous row's pull (its readback, or an early-exit pre-write pull
     * with no write since) as this row's pre-write state if it is younger than reuseWindowMs. The readback after a write is never skipped.
     */
    reuseRecentPull?: boolean
    reuseWindowMs?: number
    now?: () => number
}

const CONTENT_ID = /^(?:tt\d{5,}|tmdb:\d+)$/
const DEFAULT_REUSE_WINDOW_MS = 2_000
const READBACK_FAILED = 'The Nuvio write could not be verified by reading the profile back. Preview again to check whether it was saved.'
// Nuvio's own client pages library mutations at 500 rows; the watch RPCs take the same array.
const WRITE_BATCH_SIZE = 500
const MAX_WINDOW_REFRESHES = 3
const FINGERPRINT_CONCURRENCY = 16
const READBACK_URL_BUDGET = 1_500
const READBACK_TARGET_LIMIT = 5_000
const PROGRESS_COLUMNS = 'id,content_id,content_type,video_id,season,episode,position,duration,last_watched,profile_id'
const WATCHED_COLUMNS = 'id,content_id,content_type,title,season,episode,watched_at,profile_id'

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function finiteNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function intOrUndefined(value: unknown): number | undefined {
    return Number.isSafeInteger(value) ? (value as number) : undefined
}

function positiveDuration(value: unknown): number | null {
    const number = finiteNumber(value)
    return number !== null && number > 0 ? number : null
}

/** Millisecond epochs only; values before 1973 cannot be honest playback dates. */
function epochMs(value: unknown): number | null {
    const time = sourceTime(value)
    return time !== null && time >= 100_000_000_000 ? time : null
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

function firstString(...values: Array<unknown>): string | null {
    for (const value of values) if (typeof value === 'string' && value) return value
    return null
}

function checkPushResult(result: unknown, fn: string): void {
    if (isRecord(result)) {
        if (result.success === false) throw new Error(`Nuvio ${fn} rejected the update.`)
        if (result.error !== undefined && result.error !== null) throw new Error(`Nuvio ${fn} returned an application error.`)
    }
}

interface NuvioTarget {
    identity: string
    contentId: string
    type: 'movie' | 'episode'
    season?: number
    episode?: number
}

/** Maps a pulled row onto its canonical identity; unmappable rows are skipped, never guessed. */
function parseRowTarget(entry: unknown, fn: string): NuvioTarget | null {
    if (!isRecord(entry)) throw new Error(`Nuvio ${fn} returned a malformed row; refusing to guess.`)
    const contentId = entry.content_id
    if (typeof contentId !== 'string' || !CONTENT_ID.test(contentId)) return null
    const contentType = entry.content_type === 'movie' ? 'movie' : entry.content_type === 'series' ? 'series' : null
    if (!contentType) return null
    if (contentType === 'movie') {
        const identity = canonicalWatchIdentity('movie', contentId)
        return identity ? { identity, contentId, type: 'movie' } : null
    }
    const season = intOrUndefined(entry.season)
    const episode = intOrUndefined(entry.episode)
    const identity = canonicalWatchIdentity('episode', contentId, season, episode)
    return identity ? { identity, contentId, type: 'episode', season, episode } : null
}

/** Only imdb and tmdb identities are addressable by the Nuvio profile tables. */
function parseCanonicalTarget(identity: string): NuvioTarget | null {
    const parts = identity.split(':')
    if (parts.length < 3) return null
    const type = parts[0]
    if (type !== 'movie' && type !== 'episode') return null
    let contentId: string
    let seasonIndex: number
    if (parts[1] === 'imdb') {
        contentId = parts[2]
        seasonIndex = 3
    } else if (parts[1] === 'tmdb') {
        contentId = `tmdb:${parts[2]}`
        seasonIndex = 3
    } else return null
    if (!CONTENT_ID.test(contentId)) return null
    if (type === 'movie') return parts.length === 3 ? { identity, contentId, type: 'movie' } : null
    const season = Number(parts[seasonIndex])
    const episode = Number(parts[seasonIndex + 1])
    if (!Number.isSafeInteger(season) || !Number.isSafeInteger(episode)) return null
    return { identity, contentId, type: 'episode', season, episode }
}

interface NuvioRow {
    target: NuvioTarget
    row: Record<string, unknown>
}

interface NuvioPull {
    history: Map<string, NuvioRow>
    progress: Map<string, NuvioRow>
    complete: boolean
    /** False for a targeted readback: it holds only the touched ids, so it is never a reusable full pull. */
    full: boolean
}

function indexRows(rows: Record<string, unknown>[], fn: string, timeField: 'watched_at' | 'last_watched'): Map<string, NuvioRow> {
    const byIdentity = new Map<string, NuvioRow>()
    for (const entry of rows) {
        const parsed = parseRowTarget(entry, fn)
        if (!parsed) continue
        const existing = byIdentity.get(parsed.identity)
        if (!existing || (epochMs(entry[timeField]) ?? -1) >= (epochMs(existing.row[timeField]) ?? -1)) byIdentity.set(parsed.identity, { target: parsed, row: entry })
    }
    return byIdentity
}

async function pullAll(transport: NuvioWatchDestinationTransport, signal: AbortSignal): Promise<NuvioPull> {
    const raw = await pullNuvioRawRows(transport.profileIndex, transport.rpc, signal, transport.rpcPage as NuvioPageFn | undefined)
    return {
        history: indexRows(raw.watched.rows, 'sync_pull_watched_items', 'watched_at'),
        progress: indexRows(raw.progress.rows, 'sync_pull_watch_progress', 'last_watched'),
        complete: raw.watched.complete && raw.progress.complete,
        full: true,
    }
}

// A full pull costs one page per 1,000 rows of each table, so a targeted readback that needs
// more select chunks than that is slower and is skipped for the full pull.
function estimatePullPages(pull: NuvioPull): number {
    return Math.max(1, Math.ceil(pull.history.size / NUVIO_PAGE_SIZE)) + Math.max(1, Math.ceil(pull.progress.size / NUVIO_PAGE_SIZE))
}

// PostgREST in-lists are quoted values joined by commas; chunk by encoded length to stay under
// the URL budget the delete path already uses.
function contentIdChunks(ids: Iterable<string>): string[][] {
    const chunks: string[][] = []
    let values: string[] = []
    let size = 0
    for (const id of new Set(ids)) {
        const value = encodeURIComponent(JSON.stringify(id))
        if (size + value.length > READBACK_URL_BUDGET && values.length > 0) {
            chunks.push(values)
            values = []
            size = 0
        }
        values.push(value)
        size += value.length + 1
    }
    if (values.length) chunks.push(values)
    return chunks
}

// Reads only the touched content ids. Returns null when absence cannot be proven (a truncated
// page, a missing count or a failed read) or when the full pull is cheaper, so the caller falls back.
async function readTargets(transport: NuvioWatchDestinationTransport, targets: NuvioTarget[], signal: AbortSignal, fullPageEstimate?: number): Promise<NuvioPull | null> {
    const select = transport.select
    if (!select) return null
    const contentIds = new Set(targets.map(target => target.contentId))
    if (contentIds.size > READBACK_TARGET_LIMIT) return null
    const chunks = contentIdChunks(contentIds)
    if (fullPageEstimate !== undefined && chunks.length >= fullPageEstimate) return null
    const history = new Map<string, NuvioRow>()
    const progress = new Map<string, NuvioRow>()
    for (const chunk of chunks) {
        signal.throwIfAborted()
        const list = chunk.join(',')
        const [watched, resume] = await Promise.all([
            select('watched_items', `select=${WATCHED_COLUMNS}&profile_id=eq.${transport.profileIndex}&content_id=in.(${list})&order=watched_at.desc`, signal),
            select('watch_progress', `select=${PROGRESS_COLUMNS}&profile_id=eq.${transport.profileIndex}&content_id=in.(${list})&order=last_watched.desc`, signal),
        ])
        for (const [table, result, map, fn, timeField] of [
            ['watched_items', watched, history, 'sync_pull_watched_items', 'watched_at'],
            ['watch_progress', resume, progress, 'sync_pull_watch_progress', 'last_watched'],
        ] as const) {
            const rows = resultRows(result.rows, `targeted ${table}`).map(row => {
                if (!isRecord(row)) throw new Error('Nuvio returned a malformed row; refusing to guess.')
                return row
            })
            // A page cut short by the server row cap cannot prove that a row is absent.
            if (result.total === null || rows.length < result.total) return null
            for (const [identity, indexed] of indexRows(rows, fn, timeField)) if (!map.has(identity)) map.set(identity, indexed)
        }
    }
    return { history, progress, complete: true, full: false }
}

async function tryReadTargets(transport: NuvioWatchDestinationTransport, targets: NuvioTarget[], signal: AbortSignal, fullPageEstimate?: number): Promise<NuvioPull | null> {
    try {
        return await readTargets(transport, targets, signal, fullPageEstimate)
    } catch (error) {
        signal.throwIfAborted()
        return null
    }
}

async function mergedRecord(scope: string, target: NuvioTarget, historyRow: Record<string, unknown> | null, progressRow: Record<string, unknown> | null): Promise<WatchStateRecord> {
    const watched = historyRow !== null
    const position = progressRow ? finiteNumber(progressRow.position) : null
    const positionMs = position !== null && position > 0 ? Math.round(position) : null
    const duration = progressRow ? positiveDuration(progressRow.duration) : null
    const watchedAt = historyRow ? epochMs(historyRow.watched_at) : null
    const lastWatched = progressRow ? epochMs(progressRow.last_watched) : null
    const videoId = progressRow && typeof progressRow.video_id === 'string' ? progressRow.video_id : null
    const record: WatchStateRecord = {
        id: target.type === 'movie' ? `movie:${target.contentId}` : `episode:${target.contentId}:${target.season}:${target.episode}`,
        title: firstString(historyRow?.title, progressRow?.title) ?? target.contentId,
        type: target.type,
        identities: [target.identity],
        watched,
        // Mirror of the source merge: an existing history row makes the completion date the
        // watch date even when it is unknown; only an absent history row falls back to the
        // resume date, so a missing completion date is never silently replaced by it.
        playedAt: watched ? watchedAt : lastWatched,
        ...(progressRow ? { resumePlayedAt: lastWatched } : {}),
        fingerprint: await watchFingerprint({ scope, identity: target.identity, watched, positionMs, durationMs: duration, watchedAt, lastWatched, videoId }),
    }
    if (target.type === 'episode') {
        record.season = target.season
        record.episode = target.episode
    }
    if (positionMs !== null) record.positionMs = positionMs
    if (duration !== null) record.durationMs = Math.round(duration)
    return record
}

/** Exact confirmed absence: no invented time, no invented state, source duration carried for the write. */
async function placeholderRecord(scope: string, target: NuvioTarget, expected: WatchStateRecord): Promise<WatchStateRecord> {
    const durationMs = positiveDuration(expected.durationMs)
    const record: WatchStateRecord = {
        id: target.type === 'movie' ? `movie:${target.contentId}` : `episode:${target.contentId}:${target.season}:${target.episode}`,
        title: expected.title || target.contentId,
        type: target.type,
        identities: [target.identity],
        watched: false,
        positionMs: 0,
        playedAt: null,
        playCount: 0,
        unmodified: true,
        fingerprint: await watchFingerprint({ scope, absent: true, identity: target.identity, durationMs }),
    }
    if (target.type === 'episode') {
        record.season = target.season
        record.episode = target.episode
    }
    if (durationMs !== null) record.durationMs = durationMs
    return record
}

interface PreparedWrite {
    index: number
    target: NuvioTarget
    expected: WatchStateRecord
    patch: WatchStatePatch
    freshRecord: WatchStateRecord
    checkedAt: number
    wantsWatched: boolean
    wantsPosition: boolean
    positionMs: number | null
    doWatched: boolean
    doProgress: boolean
    progressEntry: Record<string, unknown> | null
    watchedItem: Record<string, unknown> | null
    completionTime: number
    resumeTime: number
    durationMs: number | null
    autoWatchExpected: boolean
    sentProgress?: boolean
    sentWatched?: boolean
}

type Decision = { result: MigrationWriteResult } | { write: PreparedWrite }

// The shared pre-write decision: everything apply() did between the fresh pull and the pushes.
async function decide(scope: string, index: number, expected: WatchStateRecord, patch: WatchStatePatch, target: NuvioTarget, pull: NuvioPull, checkedAt: number): Promise<Decision> {
    const wantsWatched = patch.watched === true
    const wantsPosition = typeof patch.positionMs === 'number'
    const historyRow = pull.history.get(target.identity)?.row ?? null
    const progressRow = pull.progress.get(target.identity)?.row ?? null
    let freshRecord: WatchStateRecord
    if (!historyRow && !progressRow) {
        if (!pull.complete) throw new Error('The Nuvio profile read was incomplete, so this title could not be verified. Preview again.')
        freshRecord = await placeholderRecord(scope, target, expected)
    } else {
        freshRecord = await mergedRecord(scope, target, historyRow, progressRow)
    }
    if (!sameWatchTitle(expected, freshRecord)) {
        return { result: { status: 'conflict', message: 'The destination item changed since the preview. It will be kept; preview again.', record: freshRecord } }
    }

    const freshWatchedAt = historyRow ? epochMs(historyRow.watched_at) : null
    const freshLastWatched = progressRow ? epochMs(progressRow.last_watched) : null
    // Completion and resume keep independent original times; an unknown resume date is never borrowed.
    const completionTime = epochMs(patch.playedAt)
    const resumeTime = patch.resumePlayedAt !== undefined ? epochMs(patch.resumePlayedAt) : completionTime
    const undatedCompletion = patch.playedAt === undefined
    const undatedResume = patch.resumePlayedAt === undefined && patch.playedAt === undefined
    const watchedSatisfied = !wantsWatched || (freshRecord.watched === true && (undatedCompletion || (completionTime !== null && freshWatchedAt === completionTime)))
    const positionSatisfied = !wantsPosition || (freshRecord.positionMs === patch.positionMs && (undatedResume || (resumeTime !== null && freshLastWatched === resumeTime)))
    if (watchedSatisfied && positionSatisfied) {
        return { result: { status: 'unchanged', message: 'The destination already has the selected state. Nothing was written.', record: freshRecord } }
    }
    if (wantsPosition && patch.resumePlayedAt === null) {
        return { result: { status: 'conflict', message: 'The source does not know the original resume time for this title. Nuvio keeps each field’s original time, so the resume point was skipped instead of being dated with the completion time.', record: freshRecord } }
    }
    if ((wantsWatched && completionTime === null) || (wantsPosition && resumeTime === null)) {
        return { result: { status: 'conflict', message: 'The source has no reliable watch time for this title. Nuvio keeps each field’s original time, so it was skipped instead of being stamped with the import time.', record: freshRecord } }
    }

    let durationMs: number | null = null
    if (wantsPosition) {
        const positionMs = patch.positionMs as number
        if (!Number.isFinite(positionMs) || positionMs <= 0) return { result: { status: 'conflict', message: 'The proposed resume point is invalid; nothing was written.', record: freshRecord } }
        durationMs = positiveDuration(patch.durationMs) ?? positiveDuration(expected.durationMs)
        if (durationMs === null) return { result: { status: 'conflict', message: 'This title has no meaningful duration, so a resume point was not written.', record: freshRecord } }
        if (positionMs > durationMs) return { result: { status: 'conflict', message: 'The proposed resume point is outside this title’s runtime; nothing was written.', record: freshRecord } }
    }
    const autoWatchExpected = durationMs !== null && durationMs >= 60_000 && (patch.positionMs as number) >= durationMs * 0.9
    // A resume at or above 90% of a long runtime makes Nuvio store a completion dated at the
    // resume time, and the watched upsert keeps the newest completion.
    if (autoWatchExpected && wantsWatched && (resumeTime as number) > (completionTime as number)) {
        return { result: { status: 'conflict', message: 'The original resume time is newer than the original completion time. Nuvio would keep the newer completion that a resume at or above 90% of the runtime stores, so the exact requested dates cannot be preserved; nothing was written.', record: freshRecord } }
    }
    // Position-only: the server still auto-creates or lifts a completion. Refuse unless the
    // destination already stores a completion the resume cannot lift.
    if (autoWatchExpected && !wantsWatched) {
        const keepsCompletion = freshRecord.watched === true && freshWatchedAt !== null && (resumeTime as number) <= freshWatchedAt
        if (!keepsCompletion) {
            return { result: { status: 'conflict', message: 'This resume point is at or above 90% of the runtime, so Nuvio would mark the title watched even though only a resume point was selected. Select the watched flag explicitly or import a lower resume point; nothing was written.', record: freshRecord } }
        }
    }

    let doWatched = wantsWatched && !(freshRecord.watched === true && freshWatchedAt === completionTime)
    let doProgress = wantsPosition && !(freshRecord.positionMs === patch.positionMs && freshLastWatched === resumeTime)
    if (freshRecord.fingerprint === expected.fingerprint) {
        if (hasSavedWatchState(freshRecord)) {
            return { result: { status: 'conflict', message: 'The destination item has watch state the preview did not show. It will be kept.', record: freshRecord } }
        }
    } else {
        // Recognize only our own half-landed write; every other destination edit is kept.
        const progressHalfExact = wantsPosition && freshRecord.positionMs === patch.positionMs && freshLastWatched === resumeTime
        const watchedHalfExact = wantsWatched && freshRecord.watched === true && freshWatchedAt === completionTime
        const autoWatchShadow = wantsWatched && autoWatchExpected && freshRecord.watched === true && freshWatchedAt === resumeTime
        if (progressHalfExact && (!wantsWatched || freshRecord.watched !== true || autoWatchShadow)) {
            doProgress = false
            if (wantsWatched && (freshRecord.watched !== true || autoWatchShadow)) doWatched = true
        } else if (watchedHalfExact && wantsPosition && freshRecord.positionMs === undefined) {
            doWatched = false
            if ((resumeTime as number) <= (freshWatchedAt as number) && !autoWatchExpected) {
                return { result: { status: 'conflict', message: 'The destination already stores this completion. Nuvio ignores a resume position that is not newer than it, so the resume point cannot be added; the completion is kept.', record: freshRecord } }
            }
        } else {
            return { result: { status: 'conflict', message: 'The destination item changed since the preview. It will be kept; preview again.', record: freshRecord } }
        }
    }
    if (!doWatched && !doProgress) {
        return { result: { status: 'unchanged', message: 'The destination already has the selected state. Nothing was written.', record: freshRecord } }
    }

    const contentType = target.type === 'movie' ? 'movie' : 'series'
    const progressEntry = doProgress ? {
        content_id: target.contentId,
        content_type: contentType,
        video_id: target.type === 'episode' ? `${target.contentId}:${target.season}:${target.episode}` : target.contentId,
        season: target.type === 'episode' ? target.season : null,
        episode: target.type === 'episode' ? target.episode : null,
        position: patch.positionMs,
        duration: durationMs,
        last_watched: resumeTime,
    } : null
    let watchedItem: Record<string, unknown> | null = null
    if (doWatched) {
        watchedItem = {
            content_id: target.contentId,
            content_type: contentType,
            title: firstString(expected.title, target.contentId) as string,
            watched_at: completionTime,
        }
        if (target.type === 'episode') {
            watchedItem.season = target.season
            watchedItem.episode = target.episode
        }
    }
    return {
        write: {
            index, target, expected, patch, freshRecord, checkedAt, wantsWatched, wantsPosition,
            positionMs: wantsPosition ? (patch.positionMs as number) : null,
            doWatched, doProgress, progressEntry, watchedItem,
            completionTime: completionTime as number, resumeTime: resumeTime as number, durationMs, autoWatchExpected,
        },
    }
}

// Verifies one prepared write against a readback of its target.
async function verifyWrite(scope: string, write: PreparedWrite, check: NuvioPull): Promise<MigrationWriteResult> {
    const checkHistory = check.history.get(write.target.identity)?.row ?? null
    const checkProgress = check.progress.get(write.target.identity)?.row ?? null
    if (!checkHistory && !checkProgress) throw new Error(READBACK_FAILED)
    const verified = await mergedRecord(scope, write.target, checkHistory, checkProgress)
    if (!sameWatchTitle(write.expected, verified)) throw new Error(READBACK_FAILED)
    const verifiedWatchedAt = checkHistory ? epochMs(checkHistory.watched_at) : null
    const verifiedLastWatched = checkProgress ? epochMs(checkProgress.last_watched) : null
    if (write.wantsWatched && !(verified.watched === true && verifiedWatchedAt === write.completionTime)) throw new Error(READBACK_FAILED)
    if (write.wantsPosition && !((verified.positionMs as number) === write.positionMs && verifiedLastWatched === write.resumeTime && verified.durationMs === write.durationMs)) throw new Error(READBACK_FAILED)
    if (write.autoWatchExpected && verified.watched !== true) throw new Error(READBACK_FAILED)
    return { status: 'applied', message: 'Saved and verified by an exact readback.', record: verified }
}

export function createNuvioWatchDestination(options: NuvioWatchDestinationOptions): WatchStateDestination {
    const { connectionId, label, subject, scope } = options
    const capabilities: WatchStateDestination['capabilities'] = {
        watched: true,
        resume: true,
        dates: true,
        counts: false,
        combined: true,
        separateResumeDates: true,
        requiresDates: true,
        requiresDuration: true,
        notes: [
            'All Nuvio reads and writes stay pinned to the one selected Nuvio profile; other profiles of the account are never touched.',
            'Nuvio sync pushes have no conditional writes: every write re-reads the profile before and after it, and newer destination edits win.',
            'Nuvio stores completion and resume times independently: a title with both keeps each field’s exact original time, and a resume time the source cannot date is never invented from the completion time.',
            'Watched flags and resume points are imported only when the source supplies the original time and, for resume points, a verified runtime; an unknown date or runtime is skipped instead of being stamped with the import time.',
            'Nuvio treats a pushed position at or above 90% of a runtime of one minute or more as completed playback and stores a watched row dated at the resume time.',
            'When such a high-progress resume is newer than the requested completion, Nuvio would keep the newer completion, so the exact pair cannot be preserved and the import is refused before anything is written.',
            'Nuvio ignores a resume position that is not newer than an existing completion, so a completed title cannot receive an older or same-time resume point.',
            'This destination never deletes or resets Nuvio history and never changes library or collection membership.',
            'Live playback cannot be detected from the Nuvio sync tables, so an in-progress destination stream is unknown; import while playback is stopped.',
        ],
    }

    // Preview-resolution cache: the exact pull behind this instance's last successful resolve()
    // chain. Only resolve() fills it; apply() always pulls live state and drops the cache.
    let previewPull: Promise<NuvioPull> | null = null
    const ensurePull = (signal: AbortSignal): Promise<NuvioPull> => {
        if (previewPull === null) {
            const built = (async () => {
                const transport = await options.open(signal)
                signal.throwIfAborted()
                try {
                    return await pullAll(transport, signal)
                } catch (error) {
                    signal.throwIfAborted()
                    if (error instanceof Error && NUVIO_SCOPE_MATCH_MESSAGES.includes(error.message)) throw error
                    throw new GlobalMatchFailure(nuvioPullFailureMessage(error))
                }
            })()
            previewPull = built
            built.catch(() => {
                if (previewPull === built) previewPull = null
            })
        }
        return previewPull
    }

    // Opt-in: the last pull of this run and when it finished. Cleared before any push and on begin.
    let recentPull: { pull: NuvioPull; profileIndex: number; at: number } | null = null
    const now = options.now ?? Date.now
    const reuseWindowMs = options.reuseWindowMs ?? DEFAULT_REUSE_WINDOW_MS

    async function resolve(record: WatchStateRecord, signal: AbortSignal): Promise<WatchStateRecord[]> {
        signal.throwIfAborted()
        if (!record.identities.length) return []
        const targets = record.identities.map(parseCanonicalTarget).filter((target): target is NuvioTarget => target !== null)
        if (!targets.length) return []
        const pull = await ensurePull(signal)
        const matches: WatchStateRecord[] = []
        const seen = new Set<string>()
        for (const target of targets) {
            if (seen.has(target.identity)) continue
            const history = pull.history.get(target.identity) ?? null
            const progress = pull.progress.get(target.identity) ?? null
            if (!history && !progress) continue
            seen.add(target.identity)
            matches.push(await mergedRecord(scope, target, history?.row ?? null, progress?.row ?? null))
        }
        if (matches.length > 0) return matches
        if (!pull.complete) throw new GlobalMatchFailure('The Nuvio profile could not be read completely, so matches cannot be verified safely. Try the preview again.')
        return [await placeholderRecord(scope, targets[0], record)]
    }

    async function apply(expected: WatchStateRecord, patch: WatchStatePatch, signal: AbortSignal): Promise<MigrationWriteResult> {
        signal.throwIfAborted()
        previewPull = null
        const target = parseCanonicalTarget(expected.identities[0] ?? '')
        if (!target || (target.type === 'episode') !== (expected.type === 'episode')) {
            return { status: 'conflict', message: 'This record is not addressable by the Nuvio profile tables; nothing was written.' }
        }
        const wantsPosition = typeof patch.positionMs === 'number'
        if (patch.watched !== true && !wantsPosition) return { status: 'unchanged', message: 'Nothing was selected to import for this title.' }

        const transport = await options.open(signal)
        signal.throwIfAborted()
        const candidate = recentPull
        recentPull = null
        const reusable = options.reuseRecentPull === true && candidate !== null && candidate.pull.full && candidate.profileIndex === transport.profileIndex && now() - candidate.at <= reuseWindowMs
        const pull = reusable ? candidate.pull : await pullAll(transport, signal)
        // A reused pull ran no new check just now, so its own finish time dates the checks.
        const checkedAt = reusable ? candidate.at : now()
        if (options.reuseRecentPull === true) recentPull = { pull, profileIndex: transport.profileIndex, at: reusable ? candidate.at : now() }
        const decision = await decide(scope, 0, expected, patch, target, pull, checkedAt)
        if ('result' in decision) return decision.result
        const write = decision.write

        recentPull = null
        if (write.doProgress && write.progressEntry) {
            assertFreshChecks(checkedAt, now())
            checkPushResult(await transport.rpc('sync_push_watch_progress', { p_profile_id: transport.profileIndex, p_entries: [write.progressEntry] }, signal, () => assertFreshChecks(checkedAt, now())), 'sync_push_watch_progress')
        }
        if (write.doWatched && write.watchedItem) {
            try {
                assertFreshChecks(checkedAt, now())
            } catch (error) {
                throw error instanceof StaleChecksError && write.doProgress ? new StaleChecksError(true) : error
            }
            const watchedFresh = () => {
                try {
                    assertFreshChecks(checkedAt, now())
                } catch (error) {
                    throw error instanceof StaleChecksError && write.doProgress ? new StaleChecksError(true) : error
                }
            }
            checkPushResult(await transport.rpc('sync_push_watched_items', { p_profile_id: transport.profileIndex, p_items: [write.watchedItem] }, signal, watchedFresh), 'sync_push_watched_items')
        }

        const check = await tryReadTargets(transport, [target], signal, estimatePullPages(pull)) ?? await pullAll(transport, signal)
        const result = await verifyWrite(scope, write, check)
        // Only a real full pull may be reused: a targeted readback holds just the touched ids.
        if (options.reuseRecentPull === true && check.full) recentPull = { pull: check, profileIndex: transport.profileIndex, at: now() }
        return result
    }

    // Batched import path: one shared pre-write pull, writes chunked at Nuvio's 500-row RPC size
    // inside bounded freshness windows, and a per-row result before the next row's.
    async function applyBatch(items: ReadonlyArray<{ expected: WatchStateRecord; patch: WatchStatePatch }>, signal: AbortSignal, onResult: (index: number, result: MigrationWriteResult) => void): Promise<void> {
        signal.throwIfAborted()
        previewPull = null
        recentPull = null
        const transport = await options.open(signal)
        signal.throwIfAborted()
        let pull = await pullAll(transport, signal)
        let checkedAt = now()
        const active: PreparedWrite[] = []
        for (const [index, item] of items.entries()) {
            signal.throwIfAborted()
            const target = parseCanonicalTarget(item.expected.identities[0] ?? '')
            if (!target || (target.type === 'episode') !== (item.expected.type === 'episode')) {
                onResult(index, { status: 'conflict', message: 'This record is not addressable by the Nuvio profile tables; nothing was written.' })
                continue
            }
            if (item.patch.watched !== true && typeof item.patch.positionMs !== 'number') {
                onResult(index, { status: 'unchanged', message: 'Nothing was selected to import for this title.' })
                continue
            }
            const decision = await decide(scope, index, item.expected, item.patch, target, pull, checkedAt)
            if ('result' in decision) onResult(index, decision.result)
            else active.push(decision.write)
        }

        // Two writes to one identity in a chunk make the Postgres upsert fail for the whole chunk.
        const byIdentity = new Map<string, PreparedWrite[]>()
        for (const write of active) byIdentity.set(write.target.identity, [...(byIdentity.get(write.target.identity) ?? []), write])
        const guarded: PreparedWrite[] = []
        for (const group of byIdentity.values()) {
            if (group.length === 1) { guarded.push(group[0]); continue }
            for (const write of group) onResult(write.index, { status: 'conflict', message: 'Multiple source records resolve to the same destination item. This item will be kept.' })
        }
        active.splice(0, active.length, ...guarded)
        if (!active.length) return

        // Every write whose push was dispatched, so a failed chunk can still report what landed.
        const dispatched = new Map<number, PreparedWrite>()
        let refreshes = 0
        const refresh = async (): Promise<void> => {
            pull = await pullAll(transport, signal)
            checkedAt = now()
        }
        // Re-decide every unsent write against fresh state: a write that landed is recognized, not resent.
        const redecide = async (): Promise<void> => {
            const remaining: PreparedWrite[] = []
            for (const write of active) {
                const decision = await decide(scope, write.index, write.expected, write.patch, write.target, pull, checkedAt)
                if ('result' in decision) onResult(write.index, decision.result)
                else remaining.push(decision.write)
            }
            active.splice(0, active.length, ...remaining)
        }
        const refreshWindow = async (): Promise<boolean> => {
            if (refreshes >= MAX_WINDOW_REFRESHES) return false
            refreshes += 1
            await refresh()
            await redecide()
            return true
        }
        // Best-effort readback before a fatal chunk error: never report a landed row as failed.
        const reportLanded = async (): Promise<void> => {
            if (!dispatched.size) return
            const targets = [...new Map([...dispatched.values()].map(write => [write.target.identity, write.target])).values()]
            let check: NuvioPull
            try {
                check = await tryReadTargets(transport, targets, signal, estimatePullPages(pull)) ?? await pullAll(transport, signal)
            } catch {
                return
            }
            const currentByIdentity = new Map(active.map(write => [write.target.identity, write]))
            for (const write of dispatched.values()) {
                const current = currentByIdentity.get(write.target.identity)
                if (!current) continue
                try {
                    onResult(current.index, await verifyWrite(scope, current, check))
                    const at = active.indexOf(current)
                    if (at >= 0) active.splice(at, 1)
                } catch {
                    // Unconfirmed rows stay unsettled so the migration reports them honestly.
                }
            }
        }

        while (active.length > 0) {
            if (now() - checkedAt >= PREWRITE_FRESH_MS && !(await refreshWindow())) throw new StaleChecksError()
            const progressChunk = active.filter(write => write.doProgress && write.progressEntry && !write.sentProgress).slice(0, WRITE_BATCH_SIZE)
            if (progressChunk.length > 0) {
                try {
                    assertFreshChecks(checkedAt, now())
                    checkPushResult(await transport.rpc('sync_push_watch_progress', { p_profile_id: transport.profileIndex, p_entries: progressChunk.map(write => write.progressEntry) }, signal, () => assertFreshChecks(checkedAt, now())), 'sync_push_watch_progress')
                } catch (error) {
                    for (const write of progressChunk) dispatched.set(write.index, write)
                    if (error instanceof StaleChecksError && !signal.aborted && await refreshWindow()) continue
                    await reportLanded()
                    throw error
                }
                for (const write of progressChunk) { dispatched.set(write.index, write); write.sentProgress = true }
                continue
            }
            const watchedChunk = active.filter(write => write.doWatched && write.watchedItem && !write.sentWatched).slice(0, WRITE_BATCH_SIZE)
            if (watchedChunk.length > 0) {
                try {
                    assertFreshChecks(checkedAt, now())
                    checkPushResult(await transport.rpc('sync_push_watched_items', { p_profile_id: transport.profileIndex, p_items: watchedChunk.map(write => write.watchedItem) }, signal, () => assertFreshChecks(checkedAt, now())), 'sync_push_watched_items')
                } catch (error) {
                    for (const write of watchedChunk) dispatched.set(write.index, write)
                    if (error instanceof StaleChecksError && !signal.aborted && await refreshWindow()) continue
                    await reportLanded()
                    throw error
                }
                for (const write of watchedChunk) { dispatched.set(write.index, write); write.sentWatched = true }
                continue
            }
            break
        }

        const check = await tryReadTargets(transport, active.map(write => write.target), signal, estimatePullPages(pull)) ?? await pullAll(transport, signal)
        let firstError: unknown = null
        for (let start = 0; start < active.length; start += FINGERPRINT_CONCURRENCY) {
            const chunk = active.slice(start, start + FINGERPRINT_CONCURRENCY)
            const outcomes = await mapConcurrent(chunk, FINGERPRINT_CONCURRENCY, async write => {
                try {
                    return { index: write.index, ok: true as const, result: await verifyWrite(scope, write, check) }
                } catch (error) {
                    return { index: write.index, ok: false as const, error }
                }
            })
            for (const outcome of outcomes) {
                if (outcome.ok) onResult(outcome.index, outcome.result)
                else if (firstError === null) firstError = outcome.error
            }
        }
        if (firstError !== null) throw firstError
    }

    async function beginRun(signal: AbortSignal): Promise<void> {
        recentPull = null
        await options.beginRun?.(signal)
    }

    return { connectionId, label, subject, scope, capabilities, resolve, apply, applyBatch, beginRun }
}

function nuvioPullFailureMessage(error: unknown): string {
    if (error instanceof Error && error.message.startsWith('The Nuvio profile could not be read')) return error.message
    const status = (error as { status?: unknown } | null)?.status
    const http = typeof status === 'number' && Number.isInteger(status) ? status
        : Number(/HTTP (\d{3})/.exec(error instanceof Error ? error.message : '')?.[1] ?? 0)
    return http > 0
        ? `The Nuvio profile could not be read (HTTP ${http}); matches cannot be verified safely. Test the connection, then preview again.`
        : 'The Nuvio profile could not be read; matches cannot be verified safely. Test the connection, then preview again.'
}
