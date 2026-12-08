import { useEffect, useState } from 'react'
import { createSharedTicker } from '@/lib/shared-ticker'
import { createRelativeSubscriber, formatRelative } from '@/lib/relative-time'

export { formatRelative }

/** Shared 60s ticker so every relative-time label re-renders off one interval, not N. */
const ticker = createSharedTicker(60_000)
/** Shared 1s ticker, started only while at least one label is inside the <60s window. */
const secondTicker = createSharedTicker(1_000)
const subscribeRelative = createRelativeSubscriber({ minute: ticker, second: secondTicker, now: () => Date.now() })

export function useRelativeTime(): (input: number | Date | null | undefined) => string | null {
    const [, setTick] = useState(0)

    useEffect(() => ticker.subscribe(() => setTick(t => (t + 1) % 1_000_000)), [])

    return formatRelative
}

/** Live relative label: derived during render so a recycled card shows the exact
 * new time on frame 0; the smart subscriber only forces re-renders as time passes. */
export function useRelativeTimeValue(input: number | Date | null | undefined): string | null {
    const ts = input === null || input === undefined ? null : typeof input === 'number' ? input : input.getTime()
    const valid = ts !== null && Number.isFinite(ts)
    const [, setTick] = useState(0)

    useEffect(() => {
        if (!valid || ts === null) return
        return subscribeRelative(ts, () => setTick(t => (t + 1) % 1_000_000))
    }, [ts, valid])

    return valid && ts !== null ? formatRelative(ts) : null
}

/** Current time, refreshed on the shared minute ticker so time-derived UI never freezes. */
export function useNow(): number {
    const [now, setNow] = useState(() => Date.now())

    useEffect(() => {
        setNow(Date.now())
        return ticker.subscribe(() => setNow(Date.now()))
    }, [])

    return now
}
