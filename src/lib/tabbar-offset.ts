// Leaf helper for the mobile tab-bar offset: no DOM access, so node --test
// can execute it directly.

/**
 * Bottom offset (in the same fixed coordinate system as the portalled
 * MobileSheet) that parks a sheet flush above the tab bar: the distance from
 * the bar's top edge down to the fixed viewport bottom. Both edges come from
 * getBoundingClientRect() in the same call, so the difference is immune to
 * the iOS standalone mismatch where documentElement.clientHeight is smaller
 * than the fixed bottom edge. Falls back to the bar height when the measured
 * offset cannot be right, so a sheet is never parked behind the bar.
 */
export function tabbarBottomOffset(rectTop: number, rectHeight: number, fixedBottom: number): number {
    if (!Number.isFinite(rectHeight) || rectHeight <= 0) return 0
    const offset = fixedBottom - rectTop
    return Number.isFinite(offset) && offset >= rectHeight - 1 ? offset : rectHeight
}
