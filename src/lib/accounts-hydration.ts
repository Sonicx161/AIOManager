interface AccountsHydrationDeps {
    initialize: () => Promise<void>
    isHydrated: () => boolean
    onHydrated: () => void
}

// One-shot account hydration: concurrent callers share a run, a reset (logout)
// starts a fresh generation, and a superseded run can never certify the new one.
// When retries are exhausted without hydration the run rejects (and clears its
// pending slot) so callers surface a retryable initialization error instead of
// waiting forever on a loader that will never flip.
export function createAccountsHydration(deps: AccountsHydrationDeps) {
    let pending: Promise<void> | null = null
    let generation = 0
    const start = (): Promise<void> => {
        if (pending) return pending
        const runGeneration = generation
        let failed = false
        const run = (async () => {
            await deps.initialize()
            if (runGeneration !== generation) return
            if (!deps.isHydrated()) {
                await deps.initialize()
                if (runGeneration !== generation) return
                if (!deps.isHydrated()) {
                    failed = true
                    throw new Error('Account hydration failed after retry. Your saved accounts could not be loaded.')
                }
            }
            deps.onHydrated()
        })().finally(() => {
            if (pending === run && runGeneration === generation && (failed || !deps.isHydrated())) pending = null
        })
        pending = run
        return run
    }
    const reset = () => {
        generation++
        pending = null
    }
    return { start, reset }
}
