// Pure relative-time formatting and the smart subscription that keeps the last
// minute of labels ticking per second (React-free, directly testable under node --test).

/** Age window (in ms) in which a label is precise enough to show seconds. */
export const RELATIVE_SECONDS_WINDOW_MS = 60_000

/** Relative label for a past timestamp: seconds below a minute (never a rounded
 * "0m ago"), "just now" for future/clock-skewed times, then m/h/d/mo/y. */
export function formatRelative(input: number | Date | null | undefined, now = Date.now()): string | null {
    if (input === null || input === undefined) return null
    const ts = typeof input === 'number' ? input : input.getTime()
    if (!Number.isFinite(ts)) return null
    const diffMs = now - ts
    if (diffMs < 0) return 'just now'
    const sec = Math.floor(diffMs / 1000)
    if (sec < 5) return 'just now'
    if (sec < 60) return `${sec}s ago`
    const min = Math.floor(sec / 60)
    if (min < 60) return `${min}m ago`
    const hr = Math.floor(min / 60)
    if (hr < 24) return `${hr}h ago`
    const day = Math.floor(hr / 24)
    if (day < 30) return `${day}d ago`
    const mo = Math.floor(day / 30)
    if (mo < 12) return `${mo}mo ago`
    const yr = Math.floor(mo / 12)
    return `${yr}y ago`
}

/** The minimum ticker surface the smart subscription needs. */
export interface RelativeTicker {
    subscribe: (fn: () => void) => () => void
}

export interface RelativeSubscriberEnv {
    /** Shared minute ticker: keeps older labels current. */
    minute: RelativeTicker
    /** Shared second ticker: only runs while a subscriber is inside the window. */
    second: RelativeTicker
    now: () => number
}

/** Subscribe one timestamp to the minute ticker, plus the second ticker only while
 * it is inside the <60s window, so a long feed never wakes every card once per second. */
export function createRelativeSubscriber({ minute, second, now }: RelativeSubscriberEnv) {
    return (timestamp: number, onChange: () => void): (() => void) => {
        let offSecond: (() => void) | null = null
        const tick = () => {
            onChange()
            sync()
        }
        const sync = () => {
            const age = now() - timestamp
            const needsSeconds = age > -RELATIVE_SECONDS_WINDOW_MS && age < RELATIVE_SECONDS_WINDOW_MS
            if (needsSeconds) {
                if (!offSecond) offSecond = second.subscribe(tick)
            } else if (offSecond) {
                offSecond()
                offSecond = null
            }
        }
        const offMinute = minute.subscribe(tick)
        sync()
        return () => {
            offMinute()
            offSecond?.()
            offSecond = null
        }
    }
}
