export interface ResilientFetchOptions extends RequestInit {
    timeout?: number;
    retries?: number;
    retryDelay?: number;
    // Override for POST/PATCH that are safe to repeat (a read-shaped RPC, or one carrying an
    // idempotency key). By default only spec-idempotent methods are retried on ambiguous failures.
    idempotent?: boolean;
    // Optional fence evaluated after the backoff and before a retry is dispatched. Returning
    // false stops retrying and returns the last response (or throws the last transport error).
    shouldRetry?: () => boolean;
}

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

    for (let attempt = 0; attempt <= retries; attempt++) {
        const controller = new AbortController();
        const id = setTimeout(() => controller.abort(new DOMException('Request timed out', 'TimeoutError')), timeout);

        let combinedSignal: AbortSignal;
        if (fetchOptions.signal) {
            try {
                combinedSignal = AbortSignal.any([fetchOptions.signal, controller.signal]);
            } catch {
                fetchOptions.signal.addEventListener('abort', () => controller.abort(), { once: true });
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
                if (import.meta.env.DEV) console.warn(`[API] 429 Too Many Requests. Retrying in ${delay}ms...`);
                await new Promise(resolve => setTimeout(resolve, delay));
                if (shouldRetry && !shouldRetry()) return response;
                continue;
            }

            if (response.status >= 500 && attempt < retries && isIdempotent) {
                if (import.meta.env.DEV) console.warn(`[API] Server Error ${response.status}. Retrying in ${retryDelay * Math.pow(2, attempt)}ms...`);
                await new Promise(resolve => setTimeout(resolve, retryDelay * Math.pow(2, attempt)));
                if (shouldRetry && !shouldRetry()) return response;
                continue;
            }

            return response;
        } catch (err) {
            clearTimeout(id);
            lastError = err instanceof Error ? err : new Error(String(err));

            if (lastError.name === 'AbortError' && fetchOptions.signal?.aborted) {
                return new Response(null, { status: 499, statusText: 'Client Closed Request' })
            }

            if (attempt < retries && isIdempotent) {
                const isTimeout = lastError.name === 'AbortError';
                const isNetworkError = lastError.message === 'Failed to fetch';

                if (isTimeout || isNetworkError) {
                    if (import.meta.env.DEV) console.warn(`[API] ${isTimeout ? 'Timeout' : 'Network Error'} on attempt ${attempt + 1}. Retrying...`);
                    await new Promise(resolve => setTimeout(resolve, retryDelay * Math.pow(2, attempt)));
                    if (shouldRetry && !shouldRetry()) throw lastError;
                    continue;
                }
            }
            throw lastError;
        }
    }

    throw lastError || new Error(`Failed to fetch ${url} after ${retries} retries`);
}
