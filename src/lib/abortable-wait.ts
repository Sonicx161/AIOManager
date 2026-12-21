/** setTimeout that resolves early (without rejecting) when the signal aborts. */
export const waitFor = (ms: number, signal?: AbortSignal) => new Promise<void>(resolve => {
    if (signal?.aborted) return resolve()
    const done = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', done)
        resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
})
