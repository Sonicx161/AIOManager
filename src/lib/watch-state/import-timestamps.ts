import { IMPORT_BURST_GAP_MS, IMPORT_BURST_MIN_ITEMS, MIN_PLAUSIBLE_WATCH_MS } from '../watch-time.ts'
import type { WatchStateRecord } from './types.ts'

export function plausibleDate(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value)
        && value >= MIN_PLAUSIBLE_WATCH_MS && value <= Date.now()
}

export function bulkDates(records: readonly WatchStateRecord[]): Set<number> {
    const times = records.filter(record => record.watched === true).map(record => record.playedAt).filter(plausibleDate).sort((left, right) => left - right)
    const dates = new Set<number>()
    let start = 0
    for (let index = 1; index <= times.length; index++) {
        if (index < times.length && times[index] - times[index - 1] < IMPORT_BURST_GAP_MS) continue
        if (index - start >= IMPORT_BURST_MIN_ITEMS) for (let mark = start; mark < index; mark++) dates.add(times[mark])
        start = index
    }
    return dates
}

export function assessImportDates(records: WatchStateRecord[]): WatchStateRecord[] {
    const bulk = bulkDates(records)
    return records.map(record => {
        const uncertain = record.invalidWatchState
            || (record.playedAt != null && (!plausibleDate(record.playedAt) || bulk.has(record.playedAt)))
            || (record.resumePlayedAt != null && !plausibleDate(record.resumePlayedAt))
        return uncertain ? { ...record, dateConfidence: 'estimated' } : record
    })
}

export function unchangedImportSource(preview: WatchStateRecord, current: WatchStateRecord): boolean {
    return preview.fingerprint === current.fingerprint
        && preview.playedAt === current.playedAt && preview.resumePlayedAt === current.resumePlayedAt
        && preview.dateConfidence === current.dateConfidence
}
