// Local one-second progress interpolation: smooth Now Playing bars at zero
// network cost, clamped to the item runtime and frozen while paused.

/** Jellyfin ticks are 100 ns: 10,000 per millisecond, 10,000,000 per second. */
export const TICKS_PER_SECOND = 10_000_000
export const TICKS_PER_MILLISECOND = 10_000

export interface ProgressSample {
    /** Last reported position in Jellyfin ticks. */
    positionTicks: number
    /** Wall-clock time the position was observed. */
    at: number
    paused?: boolean
    /** Item runtime in ticks; 0 or absent means unknown. */
    runtimeTicks?: number
}

function finiteNonNegative(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/** Position at `now`: paused stays flat, playing advances one tick per 100 ns, clamped to runtime. */
export function interpolatePositionTicks(sample: ProgressSample, now: number): number {
    const position = Math.max(0, finiteNonNegative(sample.positionTicks))
    const runtime = finiteNonNegative(sample.runtimeTicks)
    let next = position
    if (!sample.paused) {
        const elapsed = Math.max(0, now - sample.at)
        next = position + elapsed * TICKS_PER_MILLISECOND
    }
    return runtime > 0 ? Math.min(runtime, next) : next
}

/** Interpolation anchors on local receipt: a server clock minutes off must never freeze or jump a bar. */
export function progressAnchorMs(observation: { checkedAt: number; reportedAt?: number }): number {
    return observation.checkedAt
}

/** 0-100 completion for a bar, rounded only at the edges. */
export function progressPercent(positionTicks: number, runtimeTicks: number): number {
    const runtime = finiteNonNegative(runtimeTicks)
    if (runtime <= 0) return 0
    const position = Math.max(0, finiteNonNegative(positionTicks))
    return Math.min(100, position / runtime * 100)
}

/** True when the sample can still move (playing, with time left). */
export function progressIsAdvancing(sample: ProgressSample, now: number): boolean {
    if (sample.paused) return false
    const runtime = finiteNonNegative(sample.runtimeTicks)
    return runtime <= 0 || interpolatePositionTicks(sample, now) < runtime
}
