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

export interface ConnectionStatusPlan {
    entries: Record<string, ConnectionStatusEntry>
    activated: string[]
    changed: boolean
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
