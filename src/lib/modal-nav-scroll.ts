/**
 * Pure in-modal navigation scroll decisions (see R1-FINDER-SPEC Bug-1).
 * Push resets to top; Back/Forward restore the per-entry saved scrollTop;
 * tab switches inside an entry (person filmography tabs) preserve scroll
 * because the entry key deliberately excludes the active tab.
 */

export interface NavScrollEntryLike {
    kind: 'item' | 'person' | 'account' | 'episode'
    item?: { itemId: string }
    name?: string
    accountId?: string
    seriesItemId?: string
    seasonNumber?: number
    episodeNumber?: number
    activeTab?: string
    scrollTop?: number
}

export function navEntryKey(entry: NavScrollEntryLike): string {
    switch (entry.kind) {
        case 'item':
            return `item:${entry.item?.itemId ?? ''}`
        case 'person':
            return `person:${entry.name ?? ''}`
        case 'account':
            return `account:${entry.accountId ?? ''}`
        case 'episode':
            return `episode:${entry.seriesItemId ?? ''}:${entry.seasonNumber ?? ''}:${entry.episodeNumber ?? ''}`
    }
}

export function clampScrollTop(top: number, scrollHeight: number, clientHeight: number): number {
    if (!Number.isFinite(top) || !Number.isFinite(scrollHeight) || !Number.isFinite(clientHeight)) return 0
    const max = Math.max(0, scrollHeight - clientHeight)
    return Math.min(Math.max(0, top), max)
}

export interface ScrollPlacement {
    key: string
    /** 0 for a fresh push, the saved scrollTop for Back/Forward restore. */
    top: number
}

/**
 * Decide placement for a navigation transition. Returns null when the entry
 * identity is unchanged (tab switch / in-place hydration) so scroll is preserved.
 */
export function decidePlacement(
    prevKey: string | null,
    nextEntry: NavScrollEntryLike,
    mode: 'push' | 'restore',
): ScrollPlacement | null {
    const key = navEntryKey(nextEntry)
    if (prevKey !== null && prevKey === key) return null
    return { key, top: mode === 'push' ? 0 : (nextEntry.scrollTop ?? 0) }
}

/**
 * Cancel a deferred restore (top > 0 placement for a still-loading person)
 * when the user scrolls manually before hydration. Returns the placement
 * unchanged when there is nothing to cancel, or null once cancelled.
 * A scroll event that leaves scrollTop at the baseline captured when the
 * deferral began (e.g. our own writes, or no movement) does not cancel;
 * an explicit user gesture (wheel/touchstart) cancels immediately.
 */
export function cancelDeferredPlacementOnManualScroll(
    placement: ScrollPlacement | null,
    navKey: string | null,
    scrollTop: number,
    baselineScrollTop: number,
    userInitiated = false,
): ScrollPlacement | null {
    if (!placement || !navKey || placement.key !== navKey || placement.top <= 0) return placement
    if (userInitiated) return null
    return scrollTop === baselineScrollTop ? placement : null
}

export function withScrollTop<T extends NavScrollEntryLike>(entry: T, top: number | undefined): T {
    if (top === undefined || !Number.isFinite(top)) return entry
    return { ...entry, scrollTop: top }
}

/** Apply a placement top to a scroller-shaped object, clamped to its range. */
export function placeScroll(
    el: { scrollTop: number; scrollHeight: number; clientHeight: number },
    top: number,
): number {
    el.scrollTop = clampScrollTop(top, el.scrollHeight, el.clientHeight)
    return el.scrollTop
}
