// Credential sync is identity, not telemetry - it runs even with the activity engine off.

export interface NativeCredentialUpload {
    connectionId: string
    platform: string
    credentialType: string
    generation?: string
    bundle: Record<string, unknown>
}

interface CredentialHealAccount {
    id: string
    hasClientStremioKey: boolean
    // Other platforms whose credentials this client holds (Nuvio, Hydra, ...).
    clientPlatforms?: string[]
    // Per-connection uploads for those platforms.
    nativeUploads?: NativeCredentialUpload[]
}

function heldPlatforms(account: CredentialHealAccount): string[] {
    const platforms = new Set(account.clientPlatforms || [])
    if (account.hasClientStremioKey) platforms.add('stremio')
    return [...platforms]
}

function serverPlatformSet(
    accountId: string,
    serverCredentialedIds: string[] | null,
    serverPlatforms: Record<string, string[]> | null,
): Set<string> {
    return new Set([
        ...(serverCredentialedIds?.includes(accountId) ? ['stremio'] : []),
        ...(serverPlatforms?.[accountId] || []),
    ])
}

// True when an account holds a client-side credential the server set misses. No
// summary keeps the Stremio-only check; a summary compares every held platform.
export function needsCredentialHeal(
    serverCredentialedIds: string[] | null,
    accounts: CredentialHealAccount[],
    serverPlatforms?: Record<string, string[]> | null,
): boolean {
    if (accounts.length === 0) return false
    if (serverPlatforms && typeof serverPlatforms === 'object') {
        return accounts.some(account => {
            const server = serverPlatformSet(account.id, serverCredentialedIds, serverPlatforms)
            return heldPlatforms(account).some(platform => !server.has(platform))
        })
    }
    if (serverCredentialedIds === null) return accounts.some(a => a.hasClientStremioKey)
    const credentialed = new Set(serverCredentialedIds)
    return accounts.some(a => a.hasClientStremioKey && !credentialed.has(a.id))
}

// Stable signature of missing server credentials so an unhealable set is tried
// once while any newly missing account/platform changes the signature and heals.
export function credentialHealSignature(
    serverCredentialedIds: string[] | null,
    serverPlatforms: Record<string, string[]> | null,
    accounts: CredentialHealAccount[],
): string | null {
    const missing: string[] = []
    for (const account of accounts) {
        const server = serverPlatformSet(account.id, serverCredentialedIds, serverPlatforms)
        for (const platform of heldPlatforms(account)) {
            if (!server.has(platform)) missing.push(`${account.id}\u0000${platform}`)
        }
    }
    if (missing.length === 0) return null
    return missing.sort().join('\u0001')
}

interface CredentialHealOutcome {
    stremioRequested: boolean
    nativeUploaded: Array<{ accountId: string; platform: string }>
}

// Uploads exactly the client-held credentials the server summary is missing, once
// per platform. Callers feed the outcome back into the summary so the heal clears.
export async function healMissingCredentials(
    serverCredentialedIds: string[] | null,
    serverPlatforms: Record<string, string[]> | null,
    accounts: CredentialHealAccount[],
    upload: {
        stremio: () => Promise<unknown>
        native: (accountId: string, entry: NativeCredentialUpload) => Promise<unknown>
    },
): Promise<CredentialHealOutcome> {
    const outcome: CredentialHealOutcome = { stremioRequested: false, nativeUploaded: [] }
    const needsStremio = accounts.some(account =>
        account.hasClientStremioKey && !serverPlatformSet(account.id, serverCredentialedIds, serverPlatforms).has('stremio'))
    if (needsStremio) {
        outcome.stremioRequested = true
        await upload.stremio()
    }
    // Native rows are only comparable once the server reports a platform summary.
    if (!serverPlatforms || typeof serverPlatforms !== 'object') return outcome
    for (const account of accounts) {
        const server = serverPlatformSet(account.id, serverCredentialedIds, serverPlatforms)
        const uploaded = new Set<string>()
        for (const entry of account.nativeUploads || []) {
            if (server.has(entry.platform) || uploaded.has(entry.platform)) continue
            await upload.native(account.id, entry)
            uploaded.add(entry.platform)
            outcome.nativeUploaded.push({ accountId: account.id, platform: entry.platform })
        }
    }
    return outcome
}
