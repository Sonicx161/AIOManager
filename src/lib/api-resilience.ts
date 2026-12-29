import { waitFor } from './abortable-wait.ts'

interface ResilientFetchOptions extends RequestInit {
    timeout?: number;
    retries?: number;
    retryDelay?: number;
    // Override for POST/PATCH that are safe to repeat (a read-shaped RPC, or one carrying an
    // idempotency key). By default only spec-idempotent methods are retried on ambiguous failures.
    idempotent?: boolean;
    // Checked before every retry; returning false stops retrying and returns the last response.
    shouldRetry?: () => boolean;
}

// Sync uploads carry multi-MB encrypted envelopes (avatars, backfill events); the 10 s
// default aborts every push on a slow uplink. Budget a conservative 128 KB/s on top of a
// generous base, capped so a stuck socket still fails within a few minutes.
export const SYNC_UPLOAD_FLOOR_MS = 30_000;
export const SYNC_UPLOAD_MAX_MS = 300_000;
const SYNC_UPLOAD_CHUNK_BYTES = 128 * 1024;

export function syncUploadTimeoutMs(bodyLength: number): number {
    const sizeMs = Math.ceil(Math.max(0, bodyLength) / SYNC_UPLOAD_CHUNK_BYTES) * 1000;
    return Math.min(SYNC_UPLOAD_FLOOR_MS + sizeMs, SYNC_UPLOAD_MAX_MS);
}

// Pull/mirror responses can be equally large with no up-front size hint, so budget a
// generous fixed floor.
export const SYNC_PULL_TIMEOUT_MS = 60_000;

export async function resilientFetch(
    url: string,
    options: ResilientFetchOptions = {}
): Promise<Response> {
    const {
        timeout = 10000,
        retries = 2,
        retryDelay = 1000,
        idempotent,
        shouldRetry,
        ...fetchOptions
    } = options;

    // 5xx/timeout/network are ambiguous: the write may have executed server-side, so retrying a
    // non-idempotent POST (AddonCollectionSet, DatastorePut, signup) can double-write. Only retry
    // those for idempotent methods (or when the caller explicitly opts in). 429 is different (the
    // server rejected the request before processing), so it stays retryable for any method below.
    const method = (fetchOptions.method || 'GET').toUpperCase();
    const isIdempotent = idempotent ?? ['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE'].includes(method);

    let lastError: Error | null = null;

    let lastResponse: Response | null = null;
    const cancelBody = (res: Response | null) => {
        try { void res?.body?.cancel().catch(() => {}); } catch { /* body mock/no-op */ }
    };
    for (let attempt = 0; attempt <= retries; attempt++) {
        if (attempt > 0 && shouldRetry && !shouldRetry()) {
            if (lastResponse) return lastResponse;
            throw lastError ?? new Error('Request retry cancelled');
        }
        // Retry is committed past this point: any stashed 429/5xx response is
        // being retried past, so cancel its body before the next fetch. The
        // shouldRetry()===false path above returns it still readable.
        if (lastResponse) { cancelBody(lastResponse); lastResponse = null; }
        const controller = new AbortController();
        const id = setTimeout(() => controller.abort(new DOMException(`Request timed out after ${Math.round(timeout / 1000)}s`, 'TimeoutError')), timeout);

        let combinedSignal: AbortSignal;
        let detachCallerAbort: (() => void) | null = null;
        if (fetchOptions.signal) {
            try {
                combinedSignal = AbortSignal.any([fetchOptions.signal, controller.signal]);
            } catch {
                const onCallerAbort = () => controller.abort();
                detachCallerAbort = () => fetchOptions.signal?.removeEventListener('abort', onCallerAbort);
                fetchOptions.signal.addEventListener('abort', onCallerAbort, { once: true });
                combinedSignal = controller.signal;
            }
        } else {
            combinedSignal = controller.signal;
        }

        try {
            const response = await fetch(url, {
                ...fetchOptions,
                signal: combinedSignal,
            });

            clearTimeout(id);

            if (response.status === 429 && attempt < retries) {
                lastResponse = response;
                const retryAfter = response.headers.get('Retry-After');
                let delay = retryDelay * Math.pow(2, attempt);
                if (retryAfter) {
                    const asSeconds = parseInt(retryAfter, 10);
                    if (Number.isFinite(asSeconds) && asSeconds > 0) {
                        delay = Math.min(asSeconds * 1000, 8000);
                    } else {
                        const asDate = Date.parse(retryAfter);
                        if (Number.isFinite(asDate)) {
                            delay = Math.min(Math.max(0, asDate - Date.now()), 8000);
                        }
                    }
                }
                if (import.meta.env?.DEV) console.warn(`[API] 429 Too Many Requests. Retrying in ${delay}ms...`);
                await waitFor(delay, fetchOptions.signal ?? undefined);
                if (fetchOptions.signal?.aborted) {
                    cancelBody(lastResponse); lastResponse = null;
                    return new Response(null, { status: 499, statusText: 'Client Closed Request' });
                }
                continue;
            }

            if (response.status >= 500 && attempt < retries && isIdempotent) {
                lastResponse = response;
                if (import.meta.env?.DEV) console.warn(`[API] Server Error ${response.status}. Retrying in ${retryDelay * Math.pow(2, attempt)}ms...`);
                await waitFor(retryDelay * Math.pow(2, attempt), fetchOptions.signal ?? undefined);
                if (fetchOptions.signal?.aborted) {
                    cancelBody(lastResponse); lastResponse = null;
                    return new Response(null, { status: 499, statusText: 'Client Closed Request' });
                }
                continue;
            }

            return response;
        } catch (err) {
            clearTimeout(id);
            lastError = err instanceof Error ? err : new Error(String(err));
            const errName = lastError.name;

            // Caller abort wins first, name-independent: the internal timeout signal
            // never aborts the caller's, so an aborted caller signal must never retry.
            if (fetchOptions.signal?.aborted) {
                cancelBody(lastResponse); lastResponse = null;
                return new Response(null, { status: 499, statusText: 'Client Closed Request' })
            }

            if (attempt < retries && isIdempotent) {
                const isTimeout = errName === 'AbortError' || errName === 'TimeoutError';
                const isNetworkError = lastError.message === 'Failed to fetch' || lastError.message.includes('fetch failed')
                    || lastError.message.includes('NetworkError when attempting to fetch resource')
                    || lastError.message.includes('Load failed');

                if (isTimeout || isNetworkError) {
                    if (import.meta.env?.DEV) console.warn(`[API] ${isTimeout ? 'Timeout' : 'Network Error'} on attempt ${attempt + 1}. Retrying...`);
                    await waitFor(retryDelay * Math.pow(2, attempt), fetchOptions.signal ?? undefined);
                    if (fetchOptions.signal?.aborted) {
                        cancelBody(lastResponse); lastResponse = null;
                        return new Response(null, { status: 499, statusText: 'Client Closed Request' });
                    }
                    continue;
                }
            }
            throw lastError;
        } finally {
            detachCallerAbort?.();
        }
    }

    throw lastError || new Error(`Failed to fetch ${url} after ${retries} retries`);
}
