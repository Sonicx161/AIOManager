// Profile Quick-Add orchestrator (spec docs/profile-quick-add-spec.md).
//
// Client-only. Turns Nuvio profiles / Stremio profiles into
// first-class AIOManager accounts.
//
// Hard rules enforced here:
// 1. Every profile gets its OWN Nuvio session from a password sign-in.
//    The session from the caller's password check goes to the first account
//    created; every later one signs in afresh. No session is ever given to two
//    accounts, and source-connection tokens are never copied: Nuvio
//    refresh-token rotation would invalidate every sibling.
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
import type { NuvioTokens } from '@/api/nuvio-password-auth'
import { triggerSync } from '@/lib/sync-trigger'
import { getProfileClaims, profileClaimKey, loginScope } from '@/lib/profile-claims'
import { resolvePrimaryStremio } from '@/lib/connection-identity'
import { useAuthStore } from '@/store/authStore'
import { stremioClient } from '@/api/stremio-client'
import { encrypt } from '@/lib/crypto'
import type { Account } from '@/types/account'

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

interface ProfileQuickAddOutcome {
    results: ProfileQuickAddResult[]
    succeeded: number
    failed: number
}

/** Subtracts a random 0..30min offset so sibling sessions desync their refreshes. */
function jitterExpiresAt(expiresAt: number, rng: () => number = Math.random): number {
    const jittered = expiresAt - Math.floor(rng() * (PROFILE_EXPIRY_JITTER_MAX_MS + 1))
    return Math.max(jittered, Date.now())
}

const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i

function parseAccentColorHex(value?: string): string | undefined {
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

async function claimExistingStremioProfile(authKey: string, profileId: string, ownership: SyncOwnership, assertSourceCurrent?: () => void): Promise<void> {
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
            assertSourceCurrent?.()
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
                    ...conn, credentials: { ...credentials, userId: profileId, stremioProfileId: profileId },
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

let stremioProfileLinkQueue: Promise<void> = Promise.resolve()

async function withStremioProfileLinkLock<T>(operation: () => Promise<T>): Promise<T> {
    const previous = stremioProfileLinkQueue
    let release!: () => void
    stremioProfileLinkQueue = new Promise<void>(resolve => { release = resolve })
    await previous
    try { return await operation() }
    finally { release() }
}

function accountClaimsStremioProfile(accounts: Account[], profileId: string): Account | undefined {
    return accounts.find(account => (account.connections || []).some(connection =>
        connection.platform === 'stremio' && connection.credentials?.stremioProfileId === profileId))
}

/**
 * Adds an already-authenticated Stremio profile as a secondary connection on an
 * existing AIOManager account. Authentication and optional provider PIN handling
 * belong to the caller; this function verifies the session's actual user identity.
 */
export async function addStremioProfileConnection({
    accountId,
    authKey,
    profileId,
    name,
    assertSourceCurrent,
}: {
    accountId: string
    authKey: string
    profileId: string
    name: string
    assertSourceCurrent?: () => void
}): Promise<{ skipped: boolean }> {
    const ownership = captureSyncOwnership()
    const encryptionKey = useAuthStore.getState().encryptionKey
    if (!encryptionKey) throw new Error('Unlock your workspace and try again.')
    if (!authKey.trim()) throw new Error('Stremio session is missing. Reopen Profiles and try again.')
    if (!profileId.trim()) throw new Error('Choose a Stremio profile and try again.')

    const assertCurrent = () => {
        ownership.assert()
        assertSourceCurrent?.()
        if (useAuthStore.getState().encryptionKey !== encryptionKey) {
            throw new Error('Your vault changed while linking this profile. Unlock it and try again.')
        }
    }

    assertCurrent()
    const user = await stremioClient.getUser(authKey)
    assertCurrent()
    if (user._id !== profileId) throw new Error('This Stremio session belongs to a different profile.')
    const encryptedAuthKey = await encrypt(authKey, encryptionKey)
    assertCurrent()

    return withStremioProfileLinkLock(async () => {
        assertCurrent()
        const accounts = useAccountStore.getState().accounts
        const target = accounts.find(account => account.id === accountId)
        if (!target) throw new Error('This AIOManager account no longer exists. Reload and try again.')

        const claimant = accountClaimsStremioProfile(accounts, profileId)
        if (claimant) {
            if (claimant.id === accountId) return { skipped: true }
            throw new Error(`This Stremio profile is already connected to ${claimant.name}.`)
        }

        const identityOwner = accounts.find(account => (account.connections || []).some(connection =>
            connection.platform === 'stremio' && connection.credentials?.userId === profileId))
        if (identityOwner) {
            if (identityOwner.id === accountId) return { skipped: true }
            throw new Error(`This Stremio profile is already connected to ${identityOwner.name}.`)
        }

        // Same provider identity already connected without a profile marker (or
        // retained only in the legacy account authKey) must not be duplicated.
        for (const account of accounts) {
            const connections = (account.connections || []).filter(connection => connection.platform === 'stremio')
            const keyBlobs = connections.map(connection => connection.credentials?.authKey).filter((value): value is string => Boolean(value))
            if (account.authKey) keyBlobs.push(account.authKey)
            for (const keyBlob of keyBlobs) {
                const storedKey = keyBlob === authKey ? authKey : await getCachedAuthKey(keyBlob, encryptionKey).catch(() => null)
                assertCurrent()
                if (storedKey !== authKey) continue
                if (account.id === accountId) return { skipped: true }
                const knownUserId = connections.find(connection => connection.credentials?.authKey === keyBlob)?.credentials?.userId
                if (!knownUserId || knownUserId === profileId) {
                    throw new Error(`This Stremio profile is already connected to ${account.name}.`)
                }
            }
        }

        await useConnectionStore.getState().addConnection(accountId, {
            platform: 'stremio',
            connectionType: 'native',
            enabled: true,
            status: 'active',
            capabilities: ['addons'],
            credentials: {
                authKey: encryptedAuthKey,
                ...(user.email ? { email: user.email } : {}),
                userId: user._id,
                stremioProfileId: profileId,
            },
            displayName: name.trim() || undefined,
        }, {
            assertCurrent: () => {
                assertCurrent()
                if (!useAccountStore.getState().accounts.some(account => account.id === accountId)) {
                    throw new Error('This AIOManager account no longer exists. Reload and try again.')
                }
                const latestAccounts = useAccountStore.getState().accounts
                const latestClaim = accountClaimsStremioProfile(latestAccounts, profileId)
                const ownSavedConnection = latestClaim?.id === accountId && latestClaim.connections?.some(connection =>
                    connection.platform === 'stremio' && connection.credentials?.stremioProfileId === profileId
                    && connection.credentials.authKey === encryptedAuthKey)
                if (latestClaim && !ownSavedConnection) throw new Error(`This Stremio profile is already connected to ${latestClaim.name}.`)
                const latestIdentityOwner = latestAccounts.find(account =>
                    (account.connections || []).some(connection => connection.platform === 'stremio' && connection.credentials?.userId === profileId))
                if (latestIdentityOwner && !ownSavedConnection) throw new Error(`This Stremio profile is already connected to ${latestIdentityOwner.name}.`)
            },
        })
        return { skipped: false }
    })
}

/**
 * Adds each selected Nuvio profile as its own fully managed account.
 * Runs strictly sequentially (auth rate limit + honest progress), continues
 * past individual failures, then triggers exactly one sync. A rate-limited
 * sign-in (429) fails every remaining profile without signing in again.
 */
export async function addNuvioProfiles(
    sourceAccountId: string,
    email: string,
    password: string,
    entries: ProfileQuickAddEntry[],
    options: { sourceConnectionId?: string; checkedTokens?: NuvioTokens } = {},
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
    let unusedTokens = options.checkedTokens
    let rateLimitError: unknown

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

            // Hard rule 1: one session per profile.
            if (!unusedTokens) {
                if (rateLimitError) throw rateLimitError
                try {
                    unusedTokens = (await nuvioAuth(email, password, publishableKey, baseUrl)).tokens
                } catch (error) {
                    if ((error as { status?: number }).status === 429) rateLimitError = error
                    throw error
                }
            }

            // Pattern mirrors AccountStore.addLocalAccount (accountStore.ts:740).
            const accountId = await useAccountStore.getState().addLocalAccount(
                entry.name,
                parseAccentColorHex(entry.avatarColorHex),
            )

            // A failed addConnection may already have stored the session server-side.
            const tokens = unusedTokens
            unusedTokens = undefined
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
    assertSourceCurrent?: () => void,
): Promise<{ skipped: boolean }> {
    const ownership = captureSyncOwnership()
    const assertCurrent = () => {
        ownership.assert()
        assertSourceCurrent?.()
    }
    assertCurrent()
    return withStremioProfileLinkLock(async () => {
        assertCurrent()
        if (accountClaimsStremioProfile(useAccountStore.getState().accounts, profileId)) return { skipped: true }
        try {
            await useAccountStore.getState().addAccountByAuthKey(authKey, name, accentColor, undefined, undefined, {
                expectedStremioProfileId: profileId,
                assertCurrent,
            })
        } catch (error) {
            if (!(error instanceof StremioAuthKeyAlreadyAddedError)) throw error
            assertCurrent()
            await claimExistingStremioProfile(authKey, profileId, ownership, assertCurrent)
            return { skipped: true }
        }
        return { skipped: false }
    })
}
