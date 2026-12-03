// Profile Quick-Add orchestrator (spec docs/profile-quick-add-spec.md).
//
// Client-only. Turns Nuvio profiles / Stremio profiles into
// first-class AIOManager accounts.
//
// Hard rules enforced here:
// 1. A FRESH Nuvio session is authenticated per profile via /api/providers/
//    nuvio/auth. Source-connection tokens are never copied between accounts:
//    Nuvio refresh-token rotation would invalidate every sibling.
// 2. profileId is always the numeric profile_index as a string. Resolving a
//    string id upstream silently falls back to profile 1 = cross-profile data
//    bleed, so the numeric index travels end to end.
// 3. One account per profile, never a second same-platform connection on one
//    account: every profile creates its own account row.
// 4. Stored expiresAt jitters backwards by 0-30 minutes per connection so
//    batch-created siblings do not refresh against Supabase in lockstep.
// 5. A claim-guard rerun skips profiles another live account already picked up.

import { useAccountStore, persistAccounts, getCachedAuthKey, StremioAuthKeyAlreadyAddedError } from '../accountStore'
import { useConnectionStore } from '../connectionStore'
import { captureSyncOwnership, type SyncOwnership } from '../sync-store-helpers'
import { acquireSyncMutex } from '../syncMutex'
import { nuvioAuth } from '@/api/hydra-providers'
import { triggerSync } from '@/lib/sync-trigger'
import { getProfileClaims, profileClaimKey, loginScope } from '@/lib/profile-claims'
import { resolvePrimaryStremio } from '@/lib/connection-identity'
import { useAuthStore } from '@/store/authStore'

export const PROFILE_EXPIRY_JITTER_MAX_MS = 30 * 60 * 1000

export interface ProfileQuickAddEntry {
    /** Numeric Nuvio profile slot (hard rule 2) — never a resolved string id. */
    profileIndex: number
    name: string
    /** Inherited from the platform profile where available. */
    avatarColorHex?: string
}

export interface ProfileQuickAddResult {
    entry: ProfileQuickAddEntry
    accountId: string | null
    ok: boolean
    skipped: boolean
    error?: string
}

export interface ProfileQuickAddOutcome {
    results: ProfileQuickAddResult[]
    succeeded: number
    failed: number
}

/** Subtracts a random 0..30min offset so sibling sessions desync their refreshes. */
export function jitterExpiresAt(expiresAt: number, rng: () => number = Math.random): number {
    const jittered = expiresAt - Math.floor(rng() * (PROFILE_EXPIRY_JITTER_MAX_MS + 1))
    return Math.max(jittered, Date.now())
}

const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i

export function parseAccentColorHex(value?: string): string | undefined {
    if (!value) return undefined
    const trimmed = value.trim()
    if (!HEX_COLOR_RE.test(trimmed)) return undefined
    return trimmed
}

function findSourceNuvioConnection(sourceAccountId: string, sourceConnectionId?: string) {
    const source = useAccountStore.getState().accounts.find(a => a.id === sourceAccountId)
    // Multiple Nuvio logins may be bound to one account: sibling profiles are created
    // through the connection the roster was opened on, never silently through the first.
    const nuvioConnections = (source?.connections || []).filter(c => c.platform === 'nuvio')
    const connection = sourceConnectionId
        ? nuvioConnections.find(c => c.id === sourceConnectionId)
        : nuvioConnections[0]
    if (!source || !connection) throw new Error('Could not find the Nuvio login for this account.')
    return connection
}

async function claimExistingStremioProfile(authKey: string, profileId: string, ownership: SyncOwnership): Promise<void> {
    const encKey = useAuthStore.getState().encryptionKey
    if (!encKey) throw new Error('Unlock your workspace and try again.')
    for (const account of useAccountStore.getState().accounts) {
        const connection = resolvePrimaryStremio(account.connections, account.primaryConnectionId)
        const encrypted = connection?.credentials?.authKey
        if (!connection || !encrypted) continue
        const stored = await getCachedAuthKey(encrypted, encKey).catch(() => null)
        ownership.assert()
        if (stored !== authKey) continue
        const release = await acquireSyncMutex(account.id)
        try {
            ownership.assert()
            const { accounts } = useAccountStore.getState()
            const current = accounts.find(row => row.id === account.id)
            const canonical = current && resolvePrimaryStremio(current.connections, current.primaryConnectionId)
            const credentials = canonical?.credentials
            if (!canonical || canonical.id !== connection.id || credentials?.authKey !== encrypted) break
            if (credentials.stremioProfileId === profileId) return
            if (credentials.stremioProfileId) throw new Error('This Stremio connection is already linked to another profile.')
            const updated = accounts.map(row => row.id === account.id ? {
                ...row,
                connections: row.connections?.map(conn => conn.id === canonical.id ? {
                    ...conn, credentials: { ...credentials, stremioProfileId: profileId },
                } : conn),
            } : row)
            useAccountStore.setState({ accounts: updated })
            persistAccounts(updated)
        } finally {
            release()
        }
        triggerSync()
        return
    }
    throw new Error('The existing Stremio connection changed. Open Profiles and try again.')
}

/**
 * Adds each selected Nuvio profile as its own fully managed account.
 * Runs strictly sequentially (auth rate limit + honest progress), continues
 * past individual failures, then triggers exactly one sync.
 */
export async function addNuvioProfiles(
    sourceAccountId: string,
    email: string,
    password: string,
    entries: ProfileQuickAddEntry[],
    options: { sourceConnectionId?: string } = {},
): Promise<ProfileQuickAddOutcome> {
    if (!email || !password) throw new Error('Nuvio email and password are required to add profiles.')
    const connection = findSourceNuvioConnection(sourceAccountId, options.sourceConnectionId)
    // Backend identity comes from the source login's stored credentials:
    // every sibling profile lands on the same backend.
    const baseUrl = connection.credentials?.baseUrl || undefined
    const publishableKey = connection.credentials?.publishableKey || undefined
    const { readNuvioProfiles } = await import('@/lib/nuvio-data')
    let profiles: Awaited<ReturnType<typeof readNuvioProfiles>>
    try { profiles = await readNuvioProfiles(sourceAccountId, connection) }
    catch (error) {
        return { succeeded: 0, failed: entries.length, results: entries.map(entry => ({ entry, accountId: null, ok: false, skipped: false,
            error: error instanceof Error ? error.message : 'Could not verify the current profile list.' })) }
    }
    const snapshot = { baseUrl, loginId: loginScope(connection.credentials), profiles: profiles.map(profile => ({ id: profile.id, index: profile.profile_index })) }

    const results: ProfileQuickAddResult[] = []

    for (const entry of entries) {
        try {
            // Hard rule 2: numeric index only, coerced at the last responsible moment.
            const profileIndex = Number(entry.profileIndex)
            if (!Number.isInteger(profileIndex) || profileIndex < 0) {
                throw new Error('Profile has no usable slot index')
            }

            // Decision 4 claim guard: a same-device rerun must not double-add.
            const claims = getProfileClaims(useAccountStore.getState().accounts, snapshot)
            if (claims.has(profileClaimKey({ platform: 'nuvio', profileId: String(profileIndex), baseUrl, loginId: loginScope(connection.credentials) }))) {
                results.push({ entry, accountId: null, ok: false, skipped: true, error: 'Already added' })
                continue
            }

            // Hard rule 1: fresh session per profile, auth endpoint only.
            const { tokens } = await nuvioAuth(email, password, publishableKey, baseUrl)

            // Pattern mirrors AccountStore.addLocalAccount (accountStore.ts:740).
            const accountId = await useAccountStore.getState().addLocalAccount(
                entry.name,
                parseAccentColorHex(entry.avatarColorHex),
            )

            try {
                await useConnectionStore.getState().addConnection(accountId, {
                    platform: 'nuvio',
                    connectionType: 'native',
                    enabled: true,
                    status: 'active',
                    capabilities: ['addons', 'plugins', 'profiles'],
                    credentials: {
                        accessToken: tokens.accessToken,
                        refreshToken: tokens.refreshToken,
                        expiresAt: String(jitterExpiresAt(tokens.expiresAt)),
                        // Hard rule 2, always: numeric index preserved as string.
                        profileId: String(profileIndex),
                        ...(baseUrl ? { baseUrl } : {}),
                        ...(publishableKey ? { publishableKey } : {}),
                        ...(email ? { email } : {}),
                    },
                })
            } catch (connError) {
                // A bare local account with no connection is an orphan the claim
                // guard cannot see; remove it so a retry starts clean.
                await useAccountStore.getState().removeAccount(accountId).catch(() => {})
                throw connError
            }

            results.push({ entry, accountId, ok: true, skipped: false })
        } catch (error) {
            results.push({
                entry,
                accountId: null,
                ok: false,
                skipped: false,
                error: error instanceof Error ? error.message : 'Could not add this profile.',
            })
        }
    }

    persistAccounts(useAccountStore.getState().accounts)
    triggerSync()

    return {
        results,
        succeeded: results.filter(r => r.ok).length,
        failed: results.filter(r => !r.ok && !r.skipped).length,
    }
}

/**
 * Wraps AccountStore.addAccountByAuthKey for Stremio profiles.
 * Returns whether the verified key was already managed.
 */
export async function addStremioProfileAccount(
    authKey: string,
    name: string,
    profileId: string,
    accentColor?: string,
): Promise<{ skipped: boolean }> {
    const ownership = captureSyncOwnership()
    try {
        await useAccountStore.getState().addAccountByAuthKey(authKey, name, accentColor, undefined, undefined, { expectedStremioProfileId: profileId })
    } catch (error) {
        if (!(error instanceof StremioAuthKeyAlreadyAddedError)) throw error
        ownership.assert()
        await claimExistingStremioProfile(authKey, profileId, ownership)
        return { skipped: true }
    }
    return { skipped: false }
}
