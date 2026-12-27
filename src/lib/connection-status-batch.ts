import type { ConnectionStatus } from '@/types/connection'

export interface ConnectionStatusEntry {
    consecutiveFailures: number
    lastError: string | null
    lastErrorAt: number | null
    lastSync: number
    status: ConnectionStatus
    skipCyclesRemaining: number
}

export interface ConnectionStatusOutcome {
    connectionId: string
    status: ConnectionStatus
    error: string | null
    /** True when a real remote write ran: it always refreshes timestamps/failure counters. */
    remote?: boolean
}

interface ConnectionStatusPlan {
    entries: Record<string, ConnectionStatusEntry>
    activated: string[]
    changed: boolean
}

const liveEvidenceAt = (e: ConnectionStatusEntry) => Math.max(e.lastSync || 0, e.lastErrorAt || 0)
const liveFailing = (e: ConnectionStatusEntry) => !!e.lastError || e.status === 'error' || e.status === 'expired'

/**
 * Merge incoming (server) live states into the current ones without losing
 * either side's newer evidence. Guarded in BOTH directions:
 * - an older server failure never masks newer local health, and an older
 *   server clear never masks a newer local failure;
 * - an active/null (clear-looking) incoming state retires a local failure only
 *   for a login confirmed this pass (`confirmedIds`) — skipped, backoff and
 *   key-rotation states keep the local error — or, on the refresh path (no
 *   confirmed set), only when its evidence is at least as new as the failure's;
 * - a clear never overwrites a local error recorded after `clearEvidenceAt`.
 * Local entries the incoming map does not mention are kept as-is.
 */
export function mergeConnectionLiveStates(
    current: Record<string, ConnectionStatusEntry> | undefined,
    incoming: Record<string, ConnectionStatusEntry>,
    opts: { confirmedIds?: ReadonlySet<string>; clearEvidenceAt?: number } = {},
): Record<string, ConnectionStatusEntry> {
    const merged: Record<string, ConnectionStatusEntry> = { ...(current ?? {}) }
    for (const [connId, inc] of Object.entries(incoming)) {
        const cur = merged[connId]
        if (!cur) { merged[connId] = inc; continue }
        const incFailing = liveFailing(inc)
        const curFailing = liveFailing(cur)
        if (incFailing && !curFailing) {
            // Newer local health outranks older failure evidence.
            if (liveEvidenceAt(cur) > liveEvidenceAt(inc)) continue
            merged[connId] = inc
            continue
        }
        if (!incFailing && curFailing) {
            // Streak-only active noise (skipped/below-backoff) never clears.
            if (inc.status === 'active' && (inc.consecutiveFailures ?? 0) > 0) continue
            if (opts.confirmedIds) {
                if (!opts.confirmedIds.has(connId)) continue
                if (opts.clearEvidenceAt !== undefined && (cur.lastErrorAt || 0) > opts.clearEvidenceAt) continue
            } else if (liveEvidenceAt(inc) < liveEvidenceAt(cur)) {
                continue
            }
            merged[connId] = inc
            continue
        }
        // Same health class: the newer evidence wins, ties go to incoming.
        merged[connId] = liveEvidenceAt(inc) >= liveEvidenceAt(cur) ? inc : cur
    }
    return merged
}

/** Fold push outcomes into changed entries only; a real remote push always advances its timestamps. */
export function planConnectionStatusBatch(
    current: Record<string, ConnectionStatusEntry> | undefined,
    outcomes: readonly ConnectionStatusOutcome[],
    now: number,
): ConnectionStatusPlan {
    const base = current ?? {}
    const entries: Record<string, ConnectionStatusEntry> = {}
    const activated = new Set<string>()
    for (const outcome of outcomes) {
        const previous = entries[outcome.connectionId] ?? base[outcome.connectionId]
        const sameStatus = !!previous && previous.status === outcome.status && (previous.lastError ?? null) === outcome.error
        if (sameStatus && !outcome.remote) continue
        const failed = outcome.status !== 'active'
        entries[outcome.connectionId] = {
            consecutiveFailures: failed ? (previous?.consecutiveFailures ?? 0) + 1 : 0,
            skipCyclesRemaining: 0,
            lastError: outcome.error,
            lastErrorAt: outcome.error ? now : null,
            lastSync: outcome.status === 'active' ? now : (previous?.lastSync || 0),
            status: outcome.status,
        }
        if (outcome.status === 'active') activated.add(outcome.connectionId)
        else activated.delete(outcome.connectionId)
    }
    return { entries, activated: [...activated], changed: Object.keys(entries).length > 0 }
}
