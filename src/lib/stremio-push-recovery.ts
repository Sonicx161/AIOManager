// One stored-password recovery for a rejected PRIMARY Stremio push, kept free of
// stores and network so the retry policy stays testable in isolation.

export interface StremioPushFailure {
    connectionId: string
    isPrimary: boolean
    error: unknown
}

export interface StremioPushResult {
    written: string[]
    failed: StremioPushFailure[]
}

export interface StremioPushRecoveryResult {
    pushed: StremioPushResult
    /** True when a stored-password refresh ran and the push was retried once. */
    refreshed: boolean
    /** The primary login still rejects its session after the retry, if any. */
    primaryAuthFailure?: unknown
}

export async function pushStremioWithStoredPasswordRecovery(args: {
    push: () => Promise<StremioPushResult>
    /** Refreshes the canonical login; returns false when no stored password or vault key is usable. */
    refresh: () => Promise<boolean>
    isAuthError: (error: unknown) => boolean
}): Promise<StremioPushRecoveryResult> {
    let pushed = await args.push()
    let primary = pushed.failed.find(failure => failure.isPrimary)
    let refreshed = false
    if (primary && args.isAuthError(primary.error)) {
        refreshed = await args.refresh()
        if (refreshed) {
            pushed = await args.push()
            primary = pushed.failed.find(failure => failure.isPrimary)
        }
    }
    const unrecovered = primary && args.isAuthError(primary.error) ? primary.error : undefined
    return { pushed, refreshed, ...(unrecovered ? { primaryAuthFailure: unrecovered } : {}) }
}
