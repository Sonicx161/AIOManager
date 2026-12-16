import type { SyncOwnership } from './sync-store-helpers'

export interface HydrationRunnerDeps {
    isSyncReady: () => boolean
    isAccountsReady: () => boolean
    captureOwnership: () => Pick<SyncOwnership, 'current'>
    sessionId: () => string
    subscribeSync: (listener: () => void) => () => void
    subscribeAccounts: (listener: () => void) => () => void
    subscribeAccountsHydration: (listener: () => void) => () => void
    schedule: (fn: () => void) => void
}

export interface HydrationRunOptions {
    requireAccounts?: boolean
    key?: string
}

// Deferred post-hydration work must never outlive its session or pile up on
// retries: ownership and account id gate every run, and a key supersedes.
export function createHydrationRunner(deps: HydrationRunnerDeps) {
    const pending = new Map<string, () => void>()
    return (fn: () => void, opts?: HydrationRunOptions): void => {
        const ownership = deps.captureOwnership()
        const accountId = deps.sessionId()
        const ready = () => deps.isSyncReady() && (!opts?.requireAccounts || deps.isAccountsReady())
        if (ready()) {
            deps.schedule(fn)
            return
        }
        let done = false
        const unsubs: Array<() => void> = []
        const finish = (fire: boolean) => {
            if (done) return
            done = true
            for (const unsub of unsubs) unsub()
            if (opts?.key && pending.get(opts.key) === cancel) pending.delete(opts.key)
            if (fire) deps.schedule(fn)
        }
        const cancel = () => finish(false)
        const check = () => {
            if (!ownership.current() || deps.sessionId() !== accountId) finish(false)
            else if (ready()) finish(true)
        }
        if (opts?.key) {
            pending.get(opts.key)?.()
            pending.set(opts.key, cancel)
        }
        unsubs.push(deps.subscribeSync(check))
        if (opts?.requireAccounts) {
            unsubs.push(deps.subscribeAccounts(check))
            unsubs.push(deps.subscribeAccountsHydration(check))
        }
        check()
    }
}
