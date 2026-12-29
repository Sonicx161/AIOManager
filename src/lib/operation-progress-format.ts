// Pure formatting helpers for OperationProgress so node --test can execute
// them directly without a DOM or React.

/** Clamp a percent value to a rounded integer in [0, 100]; non-finite becomes 0. */
export function clampProgressPercent(value: number | undefined | null): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return 0
    return Math.max(0, Math.min(100, Math.round(value)))
}

/** Format a step count for display: integers verbatim, fractions rounded, never float noise. */
export function formatProgressCount(value: number | undefined | null): string {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '0'
    return String(Math.round(value))
}

/**
 * Resolve the percent to display. An explicit caller percent wins over the
 * current/total ratio so weighted phases can smooth the bar while the
 * fraction stays on clean integer steps.
 */
export function resolveOperationPercent(current: number | undefined | null, total: number | undefined | null, percent?: number | null): number {
    if (typeof percent === 'number' && Number.isFinite(percent)) return clampProgressPercent(percent)
    if (typeof current === 'number' && Number.isFinite(current) && typeof total === 'number' && Number.isFinite(total) && total > 0) {
        return clampProgressPercent((current / total) * 100)
    }
    return 0
}

/** Weighted percent for a multi-phase operation: completed phases plus a fraction of the active phase. */
export function weightedPhasePercent(completedPhases: number, activePhaseCount: number, activePhaseTotal: number, phaseTotal: number): number {
    if (!(phaseTotal > 0)) return 0
    const activeFraction = activePhaseTotal > 0 ? Math.max(0, Math.min(1, activePhaseCount / activePhaseTotal)) : 0
    return clampProgressPercent(((completedPhases + activeFraction) / phaseTotal) * 100)
}
