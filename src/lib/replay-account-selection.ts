export const REPLAY_ALL_ACCOUNTS = 'all'

/** An account URL param is only meaningful when it names a specific account. */
export function replayAccountSelection(param: string | null | undefined): string {
    return param && param !== REPLAY_ALL_ACCOUNTS ? param : REPLAY_ALL_ACCOUNTS
}

/** Keep a known ?account= id, otherwise fall back to All Accounts. */
export function resolveReplayAccount(param: string | null | undefined, availableIds: Iterable<string>): string {
    const id = replayAccountSelection(param)
    if (id === REPLAY_ALL_ACCOUNTS) return REPLAY_ALL_ACCOUNTS
    for (const available of availableIds) {
        if (available === id) return id
    }
    return REPLAY_ALL_ACCOUNTS
}

/** The URL after selecting an account: ?account=<id>, or no account param for All Accounts. */
export function replayAccountParams(current: URLSearchParams, id: string): URLSearchParams {
    const next = new URLSearchParams(current)
    if (id === REPLAY_ALL_ACCOUNTS) next.delete('account')
    else next.set('account', id)
    return next
}

export interface ReplayAccountState {
    /** The account the page should show right now. */
    accountId: string
    /** Whether the ?account= value should be removed from the URL. */
    cleanUrl: boolean
}

/** Resolve ?account= synchronously from the full account list: keep it while accounts and history load, then fall back to All Accounts for unknown ids (and normalize ?account=all away). A real account stays selected even with zero rows. */
export function resolveReplayAccountState(input: {
    param: string | null
    accountIds: Iterable<string>
    hasAccounts: boolean
    historySettled: boolean
}): ReplayAccountState {
    if (!input.hasAccounts && !input.historySettled) {
        return { accountId: replayAccountSelection(input.param), cleanUrl: false }
    }
    const accountId = resolveReplayAccount(input.param, input.accountIds)
    const cleanUrl = input.param !== null && (input.param === REPLAY_ALL_ACCOUNTS || input.param !== accountId)
    return { accountId, cleanUrl }
}
