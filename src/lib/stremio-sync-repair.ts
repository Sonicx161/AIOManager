// Guarded client-side repair for the split-brain Stremio credential warning: the API
// key works for external Hydra writes, but the server holds no Stremio credential for
// this account, so those writes can only land in the server store until some
// AIOManager client pushes the credential. The existing post-push auto-heal
// (syncStore, needsCredentialHeal) already covers the silent path; this helper is the
// explicit, user-triggered path behind the warning's "Repair Stremio sync" action.
//
// Honesty contract — deliberately stricter than the upload's aggregate count:
//   * Success is ONLY the account's id appearing in the authoritative
//     serverStremioCredentialedAccounts readback AFTER the upload attempt. The
//     upload's return value is an aggregate across accounts: a nonzero number is NOT
//     per-account evidence, and a zero return with a confirming readback (e.g. a
//     racing push healed the account first) still counts.
//   * A locked vault, a signed-out session, a warning that no longer applies, a
//     disabled canonical login, or an account/workspace/auth/vault-key change DURING
//     the await must never report success — the readback alone is not trusted across
//     a moved context.
//
// Per-account identity is an exact Stremio credential fingerprint (primary pointer,
// canonical login, every native login's id/enabled/sealed key/userId, the legacy
// account-level key mirror, and the API key VALUE): booleans cannot distinguish a
// re-pointed primary, a re-logged-in credential, or a rotated API key, and all three
// must withhold success. Sealed values are compared as stored — identity only; the
// fingerprint never decrypts anything. This mirrors, per account, the ownership stamp
// the upload core itself checks (activity-server stremioIdentityStamp); that core
// guard remains in force unchanged.
//
// Import-light and dependency-injected on purpose so `node --test` can exercise every
// guard without pulling the store graph; the store wiring lives in
// useStremioSyncRepair, which owns the same guards' real-data sources.

import { serverHasPlatformCredential } from './canonical-visibility.ts'

export type StremioSyncRepairFailureReason =
    | 'signed-out'
    | 'vault-locked'
    | 'precondition'
    | 'disabled'
    | 'context-switched'
    | 'not-confirmed'

export type StremioSyncRepairResult =
    | { status: 'repaired' }
    | { status: 'failed'; reason: StremioSyncRepairFailureReason }

/** Ownership fingerprint of the world the repair asserts about, captured twice:
 *  once before the upload await and once after. Reference equality on vaultKeyRef
 *  mirrors the activity-server guard: a rotation swaps the key object. */
export interface StremioSyncRepairSession {
    workspaceId: string
    authId: string
    isAuthenticated: boolean
    serverUrl: string
    vaultKeyRef: unknown
}

/** One native Stremio login as stored: identity + enabled + SEALED credential values.
 *  Comparing sealed bytes is credential identity without ever decrypting. */
export interface StremioSyncLoginFacts {
    connectionId: string
    enabled: boolean
    authKey: string
    userId: string
}

/** Exact per-platform credential identity for a native connection. */
export interface NativeSyncLoginFacts {
    connectionId: string
    platform: string
    enabled: boolean
    credentialType: string
    generation: string
    bundleIdentity: string
}

/** Exact per-account Stremio credential identity; any byte change withholds success. */
export interface StremioCredentialFacts {
    /** Raw primary connection pointer; null when unset. */
    primaryConnectionId: string | null
    /** Effective canonical login id (the primary when it is Stremio, else the first
     *  stored login; the synthetic id for legacy authKey-only accounts). */
    canonicalConnectionId: string | null
    /** True unless the effective canonical login is explicitly disabled. Legacy
     *  authKey-only accounts have no enabled notion and stay true. */
    canonicalEnabled: boolean
    /** Legacy account-level Stremio key mirror (sealed value identity). */
    accountAuthKey: string
    /** Every stored native Stremio login, in stored order. */
    logins: StremioSyncLoginFacts[]
}

/** Preconditions that made the warning render: account, API key, uploadable credential. */
export interface StremioSyncRepairAccountState {
    exists: boolean
    apiKey: string
    /** null = no client-side Stremio credential at all. */
    stremio: StremioCredentialFacts | null
    native?: NativeSyncLoginFacts[]
    /** Platforms this client can upload (Stremio, Nuvio, Hydra outbound, ...). */
    heldPlatforms?: string[]
}

export interface StremioSyncRepairDeps {
    accountId: string
    getSession: () => StremioSyncRepairSession
    getAccountState: (accountId: string) => StremioSyncRepairAccountState
    /** The existing Stremio credential upload (activity-server syncCredentialsToServer). */
    syncCredentials: () => Promise<number>
    /** Re-registers every native credential held for the account. */
    syncNativeCredentials?: (accountId: string) => Promise<void>
    /** The authoritative learned server set: string[] | null (null = never learned). */
    getServerCredentialedAccounts: () => string[] | null
    /** Per-platform server summary; absent on older servers. */
    getServerCredentialedPlatforms?: () => Record<string, string[]> | null
}

function nativeFacts(state: StremioSyncRepairAccountState): NativeSyncLoginFacts[] {
    return state.native || []
}

function heldPlatformsOf(state: StremioSyncRepairAccountState): string[] {
    return state.heldPlatforms || []
}

function accountFactsHold(state: StremioSyncRepairAccountState): boolean {
    // An empty apiKey means the split-brain precondition (API key active) is gone.
    return state.exists && state.apiKey !== ''
        && (state.stremio !== null || nativeFacts(state).length > 0)
}

function sessionFactsHold(start: StremioSyncRepairSession, end: StremioSyncRepairSession): boolean {
    return start.workspaceId === end.workspaceId
        && start.authId === end.authId
        && start.isAuthenticated === end.isAuthenticated
        && start.serverUrl === end.serverUrl
        && start.vaultKeyRef === end.vaultKeyRef
}

function stremioFingerprint(facts: StremioCredentialFacts): string {
    // canonicalEnabled is derived from logins + canonical id and is not restated here;
    // every disable/enable flip changes a login's enabled flag below regardless.
    return JSON.stringify([
        facts.primaryConnectionId,
        facts.canonicalConnectionId,
        facts.accountAuthKey,
        facts.logins.map(l => [l.connectionId, l.enabled, l.authKey, l.userId]),
    ])
}

function accountFingerprint(state: StremioSyncRepairAccountState): string {
    return JSON.stringify([
        state.apiKey,
        state.stremio ? stremioFingerprint(state.stremio) : null,
        nativeFacts(state).map(l => [l.connectionId, l.platform, l.enabled, l.credentialType, l.generation, l.bundleIdentity]),
        [...heldPlatformsOf(state)].sort(),
    ])
}

export async function attemptStremioSyncRepair(deps: StremioSyncRepairDeps): Promise<StremioSyncRepairResult> {
    // Pre-flight guards, all synchronous before any await: an unauthenticated,
    // vault-locked, or disabled-canonical client must not even start the upload (a
    // disabled canonical upload would tell the server to DROP the credential row -
    // the opposite of repair).
    const startSession = deps.getSession()
    if (!startSession.isAuthenticated) return { status: 'failed', reason: 'signed-out' }
    if (startSession.vaultKeyRef === null || startSession.vaultKeyRef === undefined) {
        return { status: 'failed', reason: 'vault-locked' }
    }
    const startAccount = deps.getAccountState(deps.accountId)
    if (!accountFactsHold(startAccount)) return { status: 'failed', reason: 'precondition' }
    if (startAccount.stremio && !startAccount.stremio.canonicalEnabled) return { status: 'failed', reason: 'disabled' }
    const startFingerprint = accountFingerprint(startAccount)

    try {
        if (startAccount.stremio) await deps.syncCredentials()
        if (nativeFacts(startAccount).length > 0 && deps.syncNativeCredentials) {
            await deps.syncNativeCredentials(deps.accountId)
        }
    } catch {
        // The uploads swallow transport failures; the authoritative readback below
        // decides, never the throw.
    }

    // Post-await ownership re-check: everything the repair asserted about must still
    // describe the same world, or the readback below could be someone else's evidence.
    const endSession = deps.getSession()
    if (!sessionFactsHold(startSession, endSession)) return { status: 'failed', reason: 'context-switched' }
    const endAccount = deps.getAccountState(deps.accountId)
    if (!accountFactsHold(endAccount)) return { status: 'failed', reason: 'context-switched' }
    if (endAccount.stremio && !endAccount.stremio.canonicalEnabled) return { status: 'failed', reason: 'disabled' }
    if (accountFingerprint(endAccount) !== startFingerprint) {
        return { status: 'failed', reason: 'context-switched' }
    }

    const learned = deps.getServerCredentialedAccounts()
    const serverPlatforms = deps.getServerCredentialedPlatforms?.() ?? null
    const hasSummary = !!serverPlatforms && typeof serverPlatforms === 'object'
    // Every held platform must be confirmed, so a mixed account missing one row
    // fails instead of toasting success while its banner stays stuck.
    const held = heldPlatformsOf(endAccount)
    const confirmed = held.length > 0 && held.every(platform => {
        if (hasSummary) {
            return serverHasPlatformCredential(deps.accountId, platform, learned, endAccount.stremio !== null, serverPlatforms)
        }
        if (learned === null) return false
        return platform === 'stremio' && learned.includes(deps.accountId)
    })
    if (confirmed) return { status: 'repaired' }
    return { status: 'failed', reason: 'not-confirmed' }
}
