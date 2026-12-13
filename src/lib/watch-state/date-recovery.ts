import { sameWatchTitle } from './records.ts'
import { parseWatchIdentity } from './jellyfin-records.ts'
import { bulkDates, plausibleDate } from './import-timestamps.ts'
import type { WatchStateRecord, WatchStateSnapshot } from './types.ts'

export interface DateRecoveryCandidate {
    source: WatchStateRecord
    target: WatchStateRecord
    playedAt: number
}

interface ReportWatchRecord extends WatchStateRecord {
    reportDestinationId?: string
    reportVerifiedPlayedAt?: number
}

interface UsableRecord {
    record: WatchStateRecord
    identities: string[]
}

const REPORT_SCOPE = 'report'
const MAX_REPORT_ROWS = 100_000
const MAX_REPORT_IDENTITIES = 64

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function counts(values: readonly string[]): Map<string, number> {
    const result = new Map<string, number>()
    for (const value of values) result.set(value, (result.get(value) ?? 0) + 1)
    return result
}

function canonicalIdentities(record: WatchStateRecord): string[] | null {
    if (record.type !== 'movie' && record.type !== 'episode') return null
    if (!record.identities.length) return null
    const identities: string[] = []
    for (const identity of record.identities) {
        const parsed = parseWatchIdentity(identity)
        if (parsed === null || parsed.type !== record.type) return null
        if (record.type === 'episode') {
            if (!Number.isSafeInteger(record.season) || !Number.isSafeInteger(record.episode)) return null
            if (parsed.season !== record.season || parsed.episode !== record.episode) return null
        } else if (parsed.season !== undefined || parsed.episode !== undefined) return null
        if (!identities.includes(identity)) identities.push(identity)
    }
    return identities
}

function usableRecords(records: readonly WatchStateRecord[]): UsableRecord[] {
    const canonical: UsableRecord[] = []
    for (const record of records) {
        const identities = canonicalIdentities(record)
        if (identities !== null) canonical.push({ record, identities })
    }
    const idCounts = counts(records.map(record => record.id))
    const identityCounts = counts(canonical.flatMap(entry => entry.identities))
    return canonical.filter(({ record, identities }) => record.id && idCounts.get(record.id) === 1
        && identities.every(identity => identityCounts.get(identity) === 1))
}

function resumeInProgress(record: WatchStateRecord): boolean {
    if (record.resumeSlot === true) return true
    const position = record.positionMs
    if (position === undefined || position <= 0) return false
    return record.durationMs === undefined || position < record.durationMs
}

function compatible(source: WatchStateRecord, target: WatchStateRecord): boolean {
    if (!sameWatchTitle(source, target)) return false
    return source.type !== 'episode' || (source.season === target.season && source.episode === target.episode)
}

function sourceEligible(record: WatchStateRecord, bulk: ReadonlySet<number>): boolean {
    if (record.watched !== true || record.invalidWatchState || record.dateConfidence === 'estimated' || resumeInProgress(record)) return false
    if (!plausibleDate(record.playedAt)) return false
    return !bulk.has(record.playedAt)
}

function targetEligible(source: WatchStateRecord, target: WatchStateRecord, bulk: ReadonlySet<number>, report: boolean): boolean {
    if (target.watched !== true || target.resumeSlot || (target.positionMs ?? 0) !== 0 || target.invalidWatchState) return false
    if (target.playCount !== undefined && target.playCount !== 0 && target.playCount !== 1) return false
    const playedAt = source.playedAt
    if (!plausibleDate(playedAt)) return false
    if (report) {
        const recorded = (source as ReportWatchRecord).reportVerifiedPlayedAt
        if (recorded === undefined || target.playedAt !== recorded) return false
        return playedAt <= recorded
    }
    if (target.playedAt === null) return true
    if (!plausibleDate(target.playedAt) || playedAt >= target.playedAt) return false
    return bulk.has(target.playedAt)
}

export function readDateReport(raw: unknown): WatchStateSnapshot {
    if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.rows)) throw new Error('This is not a supported migration report.')
    if (raw.rows.length > MAX_REPORT_ROWS) throw new Error('This migration report is too large to read safely.')
    const records: WatchStateRecord[] = []
    for (const row of raw.rows) {
        if (!isRecord(row) || !isRecord(row.requested) || row.requested.watched !== true) continue
        const result = row.result
        if (!isRecord(result) || result.status !== 'applied') continue
        const verified = result.verified
        if (!isRecord(verified) || verified.watched !== true) continue
        if (row.dateConfidence !== 'exact') continue
        const type = row.type === 'movie' || row.type === 'episode' ? row.type : null
        if (type === null) continue
        const sourceItemId = typeof row.sourceItemId === 'string' && row.sourceItemId !== '' ? row.sourceItemId : null
        if (sourceItemId === null) continue
        const destinationItemId = typeof row.destinationItemId === 'string' && row.destinationItemId !== '' ? row.destinationItemId : undefined
        if (!destinationItemId || !Array.isArray(row.identities) || !row.identities.length || row.identities.length > MAX_REPORT_IDENTITIES
            || !row.identities.every((value): value is string => typeof value === 'string')) continue
        const identities = [...row.identities]
        const season = Number.isSafeInteger(row.season) && (row.season as number) >= 0 ? row.season as number : undefined
        const episode = Number.isSafeInteger(row.episode) && (row.episode as number) >= 1 ? row.episode as number : undefined
        if (type === 'episode' && (season === undefined || episode === undefined)) continue
        const playedAt = typeof row.sourceWatchDate === 'string' ? Date.parse(row.sourceWatchDate) : NaN
        if (!plausibleDate(playedAt) || new Date(playedAt).toISOString() !== row.sourceWatchDate) continue
        if (!plausibleDate(verified.playedAt) || (verified.positionMs ?? 0) !== 0) continue
        const record: ReportWatchRecord = {
            id: sourceItemId,
            title: typeof row.title === 'string' ? row.title : sourceItemId,
            seriesTitle: typeof row.seriesTitle === 'string' ? row.seriesTitle : undefined,
            episodeTitle: typeof row.episodeTitle === 'string' ? row.episodeTitle : undefined,
            type,
            identities,
            season: type === 'episode' ? season : undefined,
            episode: type === 'episode' ? episode : undefined,
            watched: true,
            playedAt,
            dateConfidence: 'exact',
            fingerprint: `report:${sourceItemId}:${destinationItemId ?? ''}:${playedAt}`,
            reportDestinationId: destinationItemId,
            reportVerifiedPlayedAt: verified.playedAt,
        }
        records.push(record)
    }
    return { connectionId: REPORT_SCOPE, label: 'Migration report', subject: 'Migration report', scope: REPORT_SCOPE, records, complete: true, notes: [] }
}

export function planDateRecovery(source: WatchStateSnapshot, destination: WatchStateSnapshot): DateRecoveryCandidate[] {
    if (source.scope === destination.scope || !source.complete || !destination.complete) return []
    const report = source.scope === REPORT_SCOPE && source.connectionId === REPORT_SCOPE
    const sources = usableRecords(source.records)
    const targets = usableRecords(destination.records)
    const targetById = new Map<string, WatchStateRecord>()
    const targetByIdentity = new Map<string, WatchStateRecord>()
    for (const { record, identities } of targets) {
        targetById.set(record.id, record)
        for (const identity of identities) targetByIdentity.set(identity, record)
    }
    const sourceBulk = bulkDates(source.records)
    const targetBulk = report ? new Set<number>() : bulkDates(destination.records)
    const candidates: DateRecoveryCandidate[] = []
    for (const { record: sourceRecord, identities } of sources) {
        if (!sourceEligible(sourceRecord, sourceBulk)) continue
        const matches = new Map<string, WatchStateRecord>()
        const reportDestinationId = (sourceRecord as ReportWatchRecord).reportDestinationId
        if (report) {
            if (!reportDestinationId) continue
            const target = targetById.get(reportDestinationId)
            if (target !== undefined && compatible(sourceRecord, target)) matches.set(target.id, target)
        } else {
            for (const identity of identities) {
                const target = targetByIdentity.get(identity)
                if (target && compatible(sourceRecord, target)) matches.set(target.id, target)
            }
        }
        if (matches.size !== 1) continue
        const target = [...matches.values()][0]
        if (!targetEligible(sourceRecord, target, targetBulk, report)) continue
        const playedAt = sourceRecord.playedAt
        if (playedAt === null || playedAt === target.playedAt) continue
        candidates.push({
            source: report ? { ...sourceRecord, title: target.title, seriesTitle: target.seriesTitle, episodeTitle: target.episodeTitle } : sourceRecord,
            target,
            playedAt,
        })
    }
    const targetCounts = counts(candidates.map(candidate => candidate.target.id))
    return candidates
        .filter(candidate => targetCounts.get(candidate.target.id) === 1)
        .sort((left, right) => left.source.id.localeCompare(right.source.id))
}
