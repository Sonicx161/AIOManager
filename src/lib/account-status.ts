// One account status model shared by the account card and the account list row.
// Pure and dependency-free (apart from the existing error classifiers) so the
// card, the row and node --test all read the same decisions instead of drifting
// copies. Addon availability/restoration deliberately does NOT live here: those
// are different meanings (see addonHealthStatus in addon-card-helpers).
import type { Account, AccountStatus } from '../types/account'
import {
    attributeAccountError,
    classifySyncError,
    type AccountErrorAttribution,
    type SyncErrorKind,
} from './sync-error-copy.ts'

export type AccountStatusTone = 'success' | 'warning' | 'destructive'

export interface AccountStatusModel {
    status: AccountStatus
    /** Higher needs attention sooner: active < refreshing < expired < error. */
    rank: number
    tone: AccountStatusTone
    /** Short status name shared by row badges and card copy. */
    label: string
    /** True when the status asks the person to do something.
     *  A refresh never sets this: error and expiry stay at full strength. */
    needsAttention: boolean
    isError: boolean
    isExpired: boolean
    /** True only when this account is refreshing and nothing outranks it. */
    refreshing: boolean
}

const STATUS_MODEL: Record<AccountStatus, Omit<AccountStatusModel, 'status' | 'isError' | 'isExpired' | 'refreshing'>> = {
    active: { rank: 0, tone: 'success', label: 'Active', needsAttention: false },
    expired: { rank: 2, tone: 'warning', label: 'Session expired', needsAttention: true },
    error: { rank: 3, tone: 'destructive', label: 'Sync failed', needsAttention: true },
}

export function accountStatusRank(status: AccountStatus | null | undefined): number {
    return (status && STATUS_MODEL[status]?.rank) || 0
}

export interface AccountStatusInput {
    status: AccountStatus
    /**
     * Per-account sync evidence (the account id is in loadingAccounts), never
     * the global sync/cloud-refresh flag: a global refresh must not mark every
     * row as refreshing.
     */
    refreshing?: boolean
}

export function accountStatusModel({ status, refreshing = false }: AccountStatusInput): AccountStatusModel {
    const base = STATUS_MODEL[status] ?? STATUS_MODEL.active
    const isError = status === 'error'
    const isExpired = status === 'expired'
    if (refreshing && !base.needsAttention) {
        return {
            status,
            rank: 1,
            tone: 'success',
            label: 'Syncing…',
            needsAttention: false,
            isError,
            isExpired,
            refreshing: true,
        }
    }
    return { status, ...base, isError, isExpired, refreshing: false }
}

export interface StatusConnection {
    id: string
    platform: string
    enabled?: boolean
    status?: string
    lastError?: string | null
}

/** The first enabled connection whose own session expired (null when none). */
export function accountExpiredConnection(connections: readonly StatusConnection[] | undefined): StatusConnection | null {
    return connections?.find(connection => connection.enabled !== false && connection.status === 'expired') ?? null
}

export interface AccountErrorFacts {
    kind: SyncErrorKind | null
    attribution: AccountErrorAttribution
    /** Platform id the error should be named after, or null when attribution is uncertain. */
    platformId: string | null
    /** A sign-in failure that cannot be tied to a platform: copy must stay platform-neutral. */
    unattributedSignIn: boolean
}

const NO_ERROR_FACTS: AccountErrorFacts = {
    kind: null,
    attribution: {},
    platformId: null,
    unattributedSignIn: false,
}

// The first enabled connection may be entirely healthy. Only identify a
// platform when the failure can be attributed to it.
export function accountErrorFacts(
    account: Pick<Account, 'status' | 'lastError' | 'connections'>,
    opts: { rootStremioAuthKey?: boolean } = {},
): AccountErrorFacts {
    if (account.status !== 'error') return NO_ERROR_FACTS
    const attribution = attributeAccountError(account.lastError, account.connections, opts)
    const kind = classifySyncError(account.lastError)
    return {
        kind,
        attribution,
        platformId: attribution.platformId ?? null,
        unattributedSignIn: (kind === 'signin-lost' || kind === 'signin-expired') && !attribution.platformId,
    }
}
