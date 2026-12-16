import { JellyfinError } from './client.ts'
import type { JellyfinItem } from './types.ts'

// These optional lookups share the server with playback, discovery and library reads.
const START_INTERVAL_MS = 1_000
const BACKOFF_MS = 60_000

function wait(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', cancel)
            resolve()
        }, ms)
        function cancel() {
            clearTimeout(timer)
            reject(signal.reason)
        }
        signal.addEventListener('abort', cancel, { once: true })
    })
}

export function createAiometadataSeriesReader() {
    const nextStart = new Map<string, number>()
    return async function read(origin: string, signal: AbortSignal, fetchParent: () => Promise<JellyfinItem>): Promise<JellyfinItem> {
        signal.throwIfAborted()
        // Recheck after every wakeup so simultaneous profiles and suspended tabs cannot burst.
        for (;;) {
            const now = performance.now()
            const delay = (nextStart.get(origin) ?? 0) - now
            if (delay <= 0) {
                for (const [host, until] of nextStart) if (until <= now) nextStart.delete(host)
                nextStart.set(origin, now + START_INTERVAL_MS)
                break
            }
            if (delay > START_INTERVAL_MS) throw new JellyfinError('server', 'Series lookups paused')
            await wait(Math.ceil(delay), signal)
            signal.throwIfAborted()
        }
        try {
            return await fetchParent()
        } catch (error) {
            if (error instanceof JellyfinError && (error.status === 403 || error.status === 429 ||
                (error.status ?? 0) >= 500 || error.kind === 'network' || error.kind === 'timeout')) {
                nextStart.set(origin, performance.now() + BACKOFF_MS)
            }
            throw error
        }
    }
}
