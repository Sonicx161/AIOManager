import { useSyncExternalStore } from 'react'

// Matches the primary pointer only: a touch laptop with a mouse stays fine,
// while a phone or a finger-driven tablet reports coarse.
const COARSE_POINTER_QUERY = '(pointer: coarse)'

function coarsePointerMedia(): MediaQueryList | null {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return null
    return window.matchMedia(COARSE_POINTER_QUERY)
}

/** Subscribe to primary-pointer changes so the UI reacts when a device is docked or undocked. */
function subscribeCoarsePointer(onChange: () => void): () => void {
    const media = coarsePointerMedia()
    if (!media) return () => {}
    // Legacy MediaQueryList (Safari < 14 / old WKWebView) only exposes
    // addListener/removeListener; subscribing must never throw there.
    if (typeof media.addEventListener === 'function') {
        media.addEventListener('change', onChange)
        return () => media.removeEventListener?.('change', onChange)
    }
    if (typeof media.addListener === 'function') {
        media.addListener(onChange)
        return () => media.removeListener?.(onChange)
    }
    return () => {}
}

function coarsePointerSnapshot(): boolean {
    return coarsePointerMedia()?.matches ?? false
}

const serverSnapshot = () => false

export function useCoarsePointer(): boolean {
    return useSyncExternalStore(subscribeCoarsePointer, coarsePointerSnapshot, serverSnapshot)
}
