import type { MigrationProgress, WatchStateRecord, WatchStateSnapshot, WatchStateSource } from './types.ts'
import { canonicalWatchIdentity, sourceTime, watchFingerprint } from './records.ts'
import { pullNuvioRawRows } from './nuvio-read.ts'
import type { NuvioPageFn, NuvioPullFn } from './nuvio-read.ts'
import { mapConcurrent } from '../concurrency.ts'

export type NuvioPullRpc = NuvioPullFn

export interface NuvioWatchSourceTransport {
    rpc: NuvioPullRpc
    /** ID-cursor paged reads; when absent the server-side cursor loop is used with a hard ceiling. */
    rpcPage?: NuvioPageFn
    profileIndex: number
}

export interface NuvioWatchSourceOptions {
    connectionId: string
    label: string
    subject: string
    scope: string
    open(signal: AbortSignal): Promise<NuvioWatchSourceTransport>
}

const CONTENT_ID = /^(?:tt\d{5,}|tmdb:\d+)$/
const FINGERPRINT_CONCURRENCY = 16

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

function epochMs(value: unknown): number | null {
    const time = sourceTime(value)
    return time !== null && time >= 100_000_000_000 ? time : null
}

function firstString(...values: Array<unknown>): string | null {
    for (const value of values) if (typeof value === 'string' && value) return value
    return null
}

interface RowTarget {
    identity: string
    contentId: string
    type: 'movie' | 'episode'
    season?: number
    episode?: number
}

interface UnmappedRow {
    id: string
    row: Record<string, unknown>
    note: string
}

function parseRowTarget(entry: Record<string, unknown>, fn: string, index: number): { target: RowTarget | null; unmapped: UnmappedRow | null } {
    const contentId = entry.content_id
    const fallbackId = `nuvio:${fn}:${index}`
    if (typeof contentId !== 'string' || !CONTENT_ID.test(contentId)) {
        return { target: null, unmapped: { id: typeof contentId === 'string' && contentId ? `nuvio:${contentId}` : fallbackId, row: entry, note: 'This Nuvio entry has no recognizable movie or episode identifier, so it is listed as unmatched.' } }
    }
    const contentType = entry.content_type === 'movie' ? 'movie' : entry.content_type === 'series' ? 'series' : null
    if (!contentType) {
        return { target: null, unmapped: { id: `nuvio:${contentId}`, row: entry, note: 'This Nuvio entry has no recognizable movie or episode identifier, so it is listed as unmatched.' } }
    }
    if (contentType === 'movie') {
        const identity = canonicalWatchIdentity('movie', contentId)
        return identity
            ? { target: { identity, contentId, type: 'movie' }, unmapped: null }
            : { target: null, unmapped: { id: `nuvio:${contentId}`, row: entry, note: 'This Nuvio entry has no recognizable movie or episode identifier, so it is listed as unmatched.' } }
    }
    const season = intOrUndefined(entry.season)
    const episode = intOrUndefined(entry.episode)
    const identity = canonicalWatchIdentity('episode', contentId, season, episode)
    if (!identity) {
        return { target: null, unmapped: { id: `nuvio:${contentId}:${season ?? ''}:${episode ?? ''}`, row: entry, note: 'This Nuvio series entry has no season and episode, so it cannot be matched to an episode and is listed as unmatched.' } }
    }
    return { target: { identity, contentId, type: 'episode', season, episode }, unmapped: null }
}

interface IndexedRow {
    target: RowTarget
    row: Record<string, unknown>
}

function indexWatched(rows: Record<string, unknown>[], unmapped: Map<string, UnmappedRow>): Map<string, IndexedRow> {
    const byIdentity = new Map<string, IndexedRow>()
    for (const [index, entry] of rows.entries()) {
        const parsed = parseRowTarget(entry, 'sync_pull_watched_items', index)
        if (parsed.unmapped) {
            unmapped.set(parsed.unmapped.id, parsed.unmapped)
            continue
        }
        if (!parsed.target) continue
        const existing = byIdentity.get(parsed.target.identity)
        if (!existing || (epochMs(entry.watched_at) ?? -1) >= (epochMs(existing.row.watched_at) ?? -1)) byIdentity.set(parsed.target.identity, { target: parsed.target, row: entry })
    }
    return byIdentity
}

function indexProgress(rows: Record<string, unknown>[], unmapped: Map<string, UnmappedRow>): Map<string, IndexedRow> {
    const byIdentity = new Map<string, IndexedRow>()
    for (const [index, entry] of rows.entries()) {
        const parsed = parseRowTarget(entry, 'sync_pull_watch_progress', index)
        if (parsed.unmapped) {
            unmapped.set(parsed.unmapped.id, parsed.unmapped)
            continue
        }
        if (!parsed.target) continue
        const time = epochMs(entry.last_watched)
        const existing = byIdentity.get(parsed.target.identity)
        const existingTime = existing ? epochMs(existing.row.last_watched) : null
        if (!existing || (time !== null && (existingTime === null || time >= existingTime))) byIdentity.set(parsed.target.identity, { target: parsed.target, row: entry })
    }
    return byIdentity
}

export function createNuvioWatchSource(options: NuvioWatchSourceOptions): WatchStateSource {
    const { connectionId, label, subject, scope } = options
    const notes = [
        'This source is pinned to one Nuvio profile; other profiles of the account are not read.',
        'Nuvio stores completion and resume times independently; when a title has both, the original completion time is used as its watch date.',
    ]

    async function read(signal: AbortSignal, progress?: MigrationProgress): Promise<WatchStateSnapshot> {
        signal.throwIfAborted()
        const { rpc, rpcPage, profileIndex } = await options.open(signal)
        signal.throwIfAborted()
        const unmapped = new Map<string, UnmappedRow>()
        progress?.('Reading the Nuvio profile watch history…')
        const raw = await pullNuvioRawRows(profileIndex, rpc, signal, rpcPage)
        signal.throwIfAborted()
        const watched = indexWatched(raw.watched.rows, unmapped)
        const resume = indexProgress(raw.progress.rows, unmapped)
        const identities = new Set([...watched.keys(), ...resume.keys()])
        const builders: Array<() => Promise<WatchStateRecord>> = []
        for (const identity of identities) {
            builders.push(async () => {
                const historyHit = watched.get(identity) ?? null
                const progressHit = resume.get(identity) ?? null
                const target = (historyHit ?? progressHit) as IndexedRow
                const historyRow = historyHit?.row ?? null
                const progressRow = progressHit?.row ?? null
                const hasHistory = historyRow !== null
                const position = progressRow ? finiteNumber(progressRow.position) : null
                const positionMs = position !== null && position > 0 ? Math.round(position) : null
                const duration = progressRow ? positiveDuration(progressRow.duration) : null
                const watchedAt = historyRow ? epochMs(historyRow.watched_at) : null
                const lastWatched = progressRow ? epochMs(progressRow.last_watched) : null
                const videoId = progressRow && typeof progressRow.video_id === 'string' ? progressRow.video_id : null
                const record: WatchStateRecord = {
                    id: target.target.type === 'movie' ? `movie:${target.target.contentId}` : `episode:${target.target.contentId}:${target.target.season}:${target.target.episode}`,
                    title: firstString(historyRow?.title, progressRow?.title) ?? target.target.contentId,
                    type: target.target.type,
                    identities: [identity],
                    watched: hasHistory,
                    playedAt: hasHistory ? watchedAt : lastWatched,
                    ...(progressRow ? { resumePlayedAt: lastWatched } : {}),
                    fingerprint: await watchFingerprint({ scope, identity, watched: hasHistory, positionMs, durationMs: duration, watchedAt, lastWatched, videoId }),
                }
                if (target.target.type === 'episode') {
                    record.season = target.target.season
                    record.episode = target.target.episode
                }
                if (positionMs !== null) record.positionMs = positionMs
                if (duration !== null) record.durationMs = Math.round(duration)
                return record
            })
        }
        for (const row of unmapped.values()) {
            builders.push(async () => {
                const position = finiteNumber(row.row.position)
                const playedAt = epochMs(row.row.watched_at) ?? epochMs(row.row.last_watched)
                const record: WatchStateRecord = {
                    id: row.id,
                    title: firstString(row.row.title) ?? 'Nuvio entry',
                    type: 'unknown',
                    identities: [],
                    playedAt,
                    notes: [row.note],
                    fingerprint: await watchFingerprint({ scope, row: row.row }),
                }
                if (position !== null && position > 0) record.positionMs = Math.round(position)
                return record
            })
        }
        const records = await mapConcurrent(builders, FINGERPRINT_CONCURRENCY, build => build())
        records.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        const complete = raw.watched.complete && raw.progress.complete
        const snapshotNotes = [...notes]
        if (!complete) snapshotNotes.push('The Nuvio read is partial: rows past a pagination boundary may be missing, and absence is never assumed.')
        return { connectionId, label, subject, scope, records, complete, notes: snapshotNotes }
    }

    return { read }
}
