// Pure geometry for the Metrics Activity Calendar grid, shared by the
// ContributionGraph renderer and its tests.

export const CALENDAR_CELL = 13
export const CALENDAR_GAP = 3

// A week column stacks 7 cells with GAP between them (cells carry no margins),
// so its intrinsic height is 7*CELL + 6*GAP. Used for content-visibility size
// reservation: off-screen columns must reserve their exact real height or the
// grid shifts when they render.
export function weekColumnIntrinsicSize(cell: number, gap: number): { width: number; height: number } {
    return { width: cell, height: 7 * cell + 6 * gap }
}

// Week columns to mount for a horizontally scrolled calendar: only the
// visible span plus overscan on each side. scrollLeft is measured against
// the full-width content (label column included by the caller adjusting
// as needed); bounds are clamped to [0, totalWeeks].
// The single day that carries tabIndex={0} among the mounted weeks. When
// the focused day has been scrolled (or arrow-keyed) out of the mounted
// window, clamp deterministically to the nearest mounted edge day so the
// calendar always keeps exactly one Tab stop. Returns -1 when there are
// no days at all.
export function calendarTabStopIndex(
    activeIndex: number,
    totalDays: number,
    windowStart: number,
    windowEnd: number,
): number {
    if (totalDays <= 0 || windowEnd <= windowStart) return -1
    const mountedStart = Math.max(0, windowStart * 7)
    const mountedEnd = Math.min(windowEnd * 7, totalDays)
    if (mountedEnd <= mountedStart) return -1
    if (activeIndex < mountedStart) return mountedStart
    if (activeIndex >= mountedEnd) return mountedEnd - 1
    return activeIndex
}

export function visibleWeekWindow(
    scrollLeft: number,
    clientWidth: number,
    weekWidth: number,
    totalWeeks: number,
    overscanWeeks = 6,
): { start: number; end: number } {
    if (totalWeeks <= 0) return { start: 0, end: 0 }
    const safeWeekWidth = weekWidth > 0 ? weekWidth : 1
    const firstVisible = Math.floor(Math.max(0, scrollLeft) / safeWeekWidth)
    const visibleCount = Math.max(1, Math.ceil(Math.max(0, clientWidth) / safeWeekWidth))
    const start = Math.max(0, firstVisible - overscanWeeks)
    const end = Math.min(totalWeeks, firstVisible + visibleCount + overscanWeeks)
    return { start, end: Math.max(end, start) }
}
