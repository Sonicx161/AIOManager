// Bounded retry for transient TMDB upstream failures (never definitive answers).
export const TMDB_RETRY_MAX_DELAY_MS = 2_000
export const TMDB_RETRY_BASE_DELAY_MS = 400
export const TMDB_RETRY_JITTER_MS = 400

export function isRetryableTmdbStatus(status: number): boolean {
    return status === 429 || status >= 500
}

export function tmdbRetryDelayMs(
    retryAfter: string | null | undefined,
    jitter = Math.random(),
    now = Date.now(),
): number {
    if (retryAfter) {
        const seconds = Number(retryAfter)
        if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, TMDB_RETRY_MAX_DELAY_MS)
        const at = Date.parse(retryAfter)
        if (Number.isFinite(at)) return Math.min(Math.max(0, at - now), TMDB_RETRY_MAX_DELAY_MS)
    }
    return TMDB_RETRY_BASE_DELAY_MS + Math.floor(jitter * TMDB_RETRY_JITTER_MS)
}

export function isAbortError(error: unknown): boolean {
    return typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AbortError'
}

const waitFor = (ms: number, signal?: AbortSignal) => new Promise<void>(resolve => {
    if (signal?.aborted) return resolve()
    const done = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', done)
        resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
})

export interface TmdbRetryOptions {
    signal?: AbortSignal
    /** Test seam: defaults to a real timer. */
    wait?: (ms: number, signal?: AbortSignal) => Promise<void>
}

/** Runs a TMDB request with one retry for 429, 5xx, or network failure. */
export async function fetchWithTmdbRetry(
    fetchOnce: () => Promise<Response>,
    options?: TmdbRetryOptions,
): Promise<Response | null> {
    for (let attempt = 0; ; attempt++) {
        if (options?.signal?.aborted) return null
        let response: Response
        try {
            response = await fetchOnce()
        } catch (error) {
            if (isAbortError(error) || options?.signal?.aborted) return null
            if (attempt > 0) return null
            await (options?.wait ?? waitFor)(tmdbRetryDelayMs(null), options?.signal)
            continue
        }
        if (response.ok || !isRetryableTmdbStatus(response.status) || attempt > 0) return response
        await (options?.wait ?? waitFor)(tmdbRetryDelayMs(response.headers.get('retry-after')), options?.signal)
    }
}
