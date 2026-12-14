import type { HistoryEntry } from '@/hooks/useWatchHistory'

interface DedupMemo {
    normalizedName: string
    watchDay: string
    isSeries: boolean
    score: number
}

// Entries are immutable rows reused across warm derivations, so their normalized
// key parts and score are memoized once. The WeakMap lets discarded rows collect.
const dedupMemo = new WeakMap<HistoryEntry, DedupMemo>()
const normalizedNames = new Map<string, string>()
const NORMALIZED_NAMES_MAX = 8192

function normalizeName(s: string): string {
    let value = normalizedNames.get(s)
    if (value !== undefined) return value
    value = s.normalize('NFC').toLowerCase().replace(/[^a-z0-9]/g, '')
    if (normalizedNames.size >= NORMALIZED_NAMES_MAX) normalizedNames.clear()
    normalizedNames.set(s, value)
    return value
}

export interface DedupWinner {
    /** The row kept for this key. */
    entry: HistoryEntry
    /** The first row seen for this key; it fixes the key's position in the output. */
    first: HistoryEntry
}

/**
 * Final display merge: one card per account, watch day, normalized name and episode.
 * Entries arrive newest first; when two feeds (event log, live library row) describe
 * the same watch, the richer row wins (progress, poster, duration, completion state).
 */
export function dedupWatchEntries(
    entries: readonly HistoryEntry[],
    ctxOf: (accountId: string, sourceConnectionId?: string) => string,
): HistoryEntry[] {
    return dedupWatchEntryWinners(entries, ctxOf).map(winner => winner.entry)
}

export function dedupWatchEntryWinners(
    entries: readonly HistoryEntry[],
    ctxOf: (accountId: string, sourceConnectionId?: string) => string,
): DedupWinner[] {
    const ctxByKey = new Map<string, string>()
    const ctxFor = (entry: HistoryEntry): string => {
        const key = `${entry.accountId}\u0000${entry.sourceConnectionId ?? ''}`
        let ctx = ctxByKey.get(key)
        if (ctx === undefined) {
            ctx = ctxOf(entry.accountId, entry.sourceConnectionId)
            ctxByKey.set(key, ctx)
        }
        return ctx
    }
    const byKey = new Map<string, DedupWinner>()
    for (const entry of entries) {
        let memo = dedupMemo.get(entry)
        if (!memo) {
            memo = {
                normalizedName: normalizeName(entry.name || ''),
                watchDay: entry.timestamp.toDateString(),
                isSeries: entry.type === 'series' || entry.type === 'anime' || entry.type === 'episode',
                score: (entry.progress || 0)
                    + (entry.poster ? 50 : 0)
                    + (entry.duration ? 50 : 0)
                    + ((entry.flaggedWatched ?? 0) > 0 ? 150 : 0)
                    + ((entry.timesWatched ?? 0) > 0 ? 50 : 0),
            }
            dedupMemo.set(entry, memo)
        }
        const entryCtx = ctxFor(entry)
        // Correlate platform duplicates within a watch day, preserving earlier watches.
        const episodeKey = memo.isSeries && entry.episode != null
            ? `${entryCtx}:${memo.watchDay}:${memo.normalizedName}:${entry.season ?? 1}:${entry.episode}`
            : `${entryCtx}:${memo.watchDay}:${memo.normalizedName}`

        const existing = byKey.get(episodeKey)
        if (!existing) byKey.set(episodeKey, { entry, first: entry })
        else if (memo.score > (dedupMemo.get(existing.entry) as DedupMemo).score) existing.entry = entry
    }
    return [...byKey.values()]
}
