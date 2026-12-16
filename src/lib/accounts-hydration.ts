export interface AccountsHydrationDeps {
    initialize: () => Promise<void>
    isHydrated: () => boolean
    onHydrated: () => void
}

// One-shot account hydration: concurrent callers share a run, a reset (logout)
// starts a fresh generation, and a superseded run can never certify the new one.
export function createAccountsHydration(deps: AccountsHydrationDeps) {
    let pending: Promise<void> | null = null
    let generation = 0
    const start = (): Promise<void> => {
        if (pending) return pending
        const runGeneration = generation
        const run = deps.initialize().then(() => {
            if (runGeneration !== generation || !deps.isHydrated()) return
            deps.onHydrated()
        }).finally(() => {
            if (pending === run && runGeneration === generation && !deps.isHydrated()) pending = null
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
