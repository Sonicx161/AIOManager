// Shared per-origin rate-limit coordination for Nuvio requests: one cooldown per
// origin, Retry-After honoured, and every caller waits it out before dispatching.

export const MAX_RATE_LIMIT_WAIT_MS = 30_000
const DEFAULT_COOLDOWN_MS = 1_000
const WAIT_SLICE_MS = 250

interface OriginState {
    until: number
}

const origins = new Map<string, OriginState>()

function evictExpired(now: number): void {
    for (const [origin, state] of origins) {
        if (state.until <= now) origins.delete(origin)
    }
}

function stateFor(origin: string): OriginState {
    let state = origins.get(origin)
    if (!state) {
        state = { until: 0 }
        origins.set(origin, state)
    }
    return state
}

// Retry-After is either delta-seconds or an HTTP date. Anything unparseable or
// in the past is "no hint" so the caller falls back to its own backoff.
export function parseRetryAfterMs(value: string | null | undefined, now = Date.now()): number | null {
    const raw = typeof value === 'string' ? value.trim() : ''
    if (!raw) return null
    if (/^\d+$/.test(raw)) {
        const ms = Number(raw) * 1000
        return Number.isFinite(ms) && ms > 0 ? ms : null
    }
    const at = Date.parse(raw)
    if (!Number.isFinite(at)) return null
    const ms = at - now
    return ms > 0 ? ms : null
}

export function cooldownRemaining(origin: string, now = Date.now()): number {
    evictExpired(now)
    const state = origins.get(origin)
    return state && state.until > now ? state.until - now : 0
}

// Extends the origin cooldown (never shortens it) and returns the remaining wait.
// Concurrent callers that all saw the same 429 share one cooldown window.
export function noteRateLimited(origin: string, retryAfterMs: number | null, now = Date.now()): number {
    evictExpired(now)
    const state = stateFor(origin)
    const wait = Math.min(Math.max(retryAfterMs ?? DEFAULT_COOLDOWN_MS, 0), MAX_RATE_LIMIT_WAIT_MS)
    state.until = Math.max(state.until, now + wait)
    return state.until - now
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (ms <= 0) return Promise.resolve()
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(new DOMException('Aborted', 'AbortError'))
            return
        }
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort)
            resolve()
        }, ms)
        const onAbort = () => {
            clearTimeout(timer)
            reject(new DOMException('Aborted', 'AbortError'))
        }
        signal?.addEventListener('abort', onAbort, { once: true })
    })
}

// Resolves once the origin is out of its cooldown. Sleeps in slices so a long
// Retry-After stays abortable and a shorter cooldown from another caller is seen.
export async function waitForOrigin(origin: string, signal?: AbortSignal): Promise<void> {
    for (;;) {
        const remaining = cooldownRemaining(origin)
        if (remaining <= 0) return
        await sleep(Math.min(remaining, WAIT_SLICE_MS), signal)
    }
}

export function resetNuvioRateLimits(): void {
    origins.clear()
}
