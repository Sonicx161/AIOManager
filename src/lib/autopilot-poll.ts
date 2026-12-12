export const POLL_BASE_MS = 60_000
export const POLL_MAX_MS = 300_000
export const POLL_STABLE_THRESHOLD = 3
export const STATE_PULL_MAX_AGE_MS = 270_000

export interface PollCadence {
    intervalMs: () => number
    recordCycle: (switched: boolean) => void
    reset: () => void
}

/** Adaptive poll interval: backs off while nothing changes, snaps back to the base cadence on reset. */
export function createPollCadence(): PollCadence {
    let interval = POLL_BASE_MS
    let stable = 0
    return {
        intervalMs: () => interval,
        recordCycle: switched => {
            if (switched) {
                stable = 0
                interval = POLL_BASE_MS
                return
            }
            stable++
            if (stable >= POLL_STABLE_THRESHOLD) {
                interval = Math.min(interval * 2, POLL_MAX_MS)
                stable = 0
            }
        },
        reset: () => {
            interval = POLL_BASE_MS
            stable = 0
        },
    }
}

/** A heartbeat that never advances (stopped worker) must still refresh rule state periodically. */
export function isStatePullDue(lastPullAt: number, now: number): boolean {
    return now - lastPullAt >= STATE_PULL_MAX_AGE_MS
}

/**
 * The worker heartbeat as epoch milliseconds, or null when it is not a usable time.
 * Current servers send epoch ms (a number); older ones sent an ISO string, so both
 * shapes are read instead of silently dropping the heartbeat.
 */
export function readHeartbeatAt(value: unknown): number | null {
    if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null
    if (typeof value !== 'string' || !value) return null
    const asNumber = Number(value)
    if (Number.isFinite(asNumber) && asNumber > 0) return asNumber
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : null
}

/**
 * A server count is trusted only when it is a finite, non-negative number. Anything
 * else (older server omitting the field, a string, NaN, a negative) is "not reported"
 * so callers can fall back instead of believing a fabricated zero.
 */
export function readReportedCount(value: unknown): number | null {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
    return Math.floor(value)
}

export interface AutopilotPullDecision {
    /** Total owner rules reported by the pulse (active + inactive); null on older servers. */
    ruleCount: number | null
    /** Active-only count, the only presence signal older servers report. */
    activeRuleCount: number | null
    /** Rules this client already holds. */
    localRuleCount: number
    /** The pulse stateVersion differs from the last acknowledged one. */
    versionChanged: boolean
    /** The server worker heartbeat advanced (servers without a stateVersion). */
    heartbeatAdvanced: boolean
    /** The maximum state age elapsed, so a stopped worker still refreshes. */
    pullDue: boolean
    /** The server reports the opaque stateVersion. */
    hasStateVersion: boolean
}

/**
 * Whether a pulse says a states pull is worth doing.
 *
 * New servers report the total owner rule count: an inactive-only owner still has
 * rules the overlap guard counts, so an empty client must pull once instead of
 * treating the unknown total as zero. Older servers only report active rules, so one
 * bounded due/version pull still discovers an inactive-only owner.
 * A remote no-rule transition (ruleCount 0) still pulls when local rules exist and the
 * version moved, so stale local rules can be reconciled.
 */
export function shouldPullAutopilotState(input: AutopilotPullDecision): boolean {
    const serverHasRules = input.ruleCount !== null
        ? input.ruleCount > 0
        : (input.activeRuleCount ?? 0) > 0 || input.versionChanged || input.pullDue
    const hasSomethingToPull = serverHasRules || (input.localRuleCount > 0 && input.versionChanged)
    const stateIsStale = input.hasStateVersion
        ? input.versionChanged || input.pullDue
        : input.heartbeatAdvanced || input.pullDue
    return hasSomethingToPull && stateIsStale
}
