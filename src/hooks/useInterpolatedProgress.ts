// Visibility- and viewport-gated one-second progress ticker for live rows.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { interpolatePositionTicks, type ProgressSample } from '@/lib/jellyfin/progress-interpolation'

function documentVisible(): boolean {
    return typeof document === 'undefined' || document.visibilityState !== 'hidden'
}

// One shared visibilitychange listener for every mounted ticker.
const visibilityListeners = new Set<() => void>()
function notifyVisibility(): void {
    for (const listener of visibilityListeners) listener()
}
function subscribeVisibility(listener: () => void): () => void {
    if (typeof document === 'undefined') return () => {}
    visibilityListeners.add(listener)
    if (visibilityListeners.size === 1) document.addEventListener('visibilitychange', notifyVisibility)
    return () => {
        visibilityListeners.delete(listener)
        if (visibilityListeners.size === 0) document.removeEventListener('visibilitychange', notifyVisibility)
    }
}
const visibleSnapshot = documentVisible
const visibleServerSnapshot = () => true

/**
 * Smooths a live position between snapshots. Returns the interpolated ticks and
 * a ref to attach to the row: the ticker stops while the row is off-screen, the
 * tab is hidden, or playback is paused, and restarts from the new snapshot.
 */
export function useInterpolatedProgress(sample: ProgressSample | null): {
    positionTicks: number
    ref: (node: HTMLElement | null) => void
} {
    const [now, setNow] = useState(() => Date.now())
    const [inView, setInView] = useState(true)
    const visible = useSyncExternalStore(subscribeVisibility, visibleSnapshot, visibleServerSnapshot)
    const observer = useRef<IntersectionObserver | null>(null)
    const node = useRef<HTMLElement | null>(null)

    const ref = useCallback((next: HTMLElement | null) => {
        node.current = next
        observer.current?.disconnect()
        observer.current = null
        if (next === null || typeof IntersectionObserver === 'undefined') {
            setInView(true)
            return
        }
        const nextObserver = new IntersectionObserver(entries => {
            const entry = entries[entries.length - 1]
            setInView(entry ? entry.isIntersecting : true)
        })
        nextObserver.observe(next)
        observer.current = nextObserver
    }, [])

    useEffect(() => () => observer.current?.disconnect(), [])

    // A new snapshot restarts the clock so the bar never jumps backwards.
    useEffect(() => { setNow(Date.now()) }, [sample?.at, sample?.positionTicks, sample?.paused])

    const running = sample !== null && !sample.paused && inView && visible
    useEffect(() => {
        if (!running) return undefined
        const timer = setInterval(() => setNow(Date.now()), 1000)
        return () => clearInterval(timer)
    }, [running])

    return { positionTicks: sample ? interpolatePositionTicks(sample, now) : 0, ref }
}
