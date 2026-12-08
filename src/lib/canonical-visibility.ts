// Which accounts the server can read itself, per platform. Legacy payloads carried
// only the Stremio list, so every predicate degrades to that without a summary.

export type ServerCredentialedPlatforms = Record<string, string[]> | null | undefined

function sameList(a: string[], b: string[]): boolean {
    return a.length === b.length && a.every((value, i) => value === b[i])
}

function sortedUnique(values: Iterable<string>): string[] {
    return [...new Set(values)].filter(Boolean).sort()
}

function legacyStremioPlatforms(
    accountId: string,
    serverStremioCredentials: string[] | null,
    hasClientStremioKey: boolean
): string[] {
    if (serverStremioCredentials === null) return hasClientStremioKey ? ['stremio'] : []
    return serverStremioCredentials.includes(accountId) ? ['stremio'] : []
}

/** Platforms the server can read this account with: summary first, then the legacy
 * Stremio list (and its client-key assumption) for older servers. */
export function serverCredentialedPlatformsFor(
    accountId: string,
    serverStremioCredentials: string[] | null,
    hasClientStremioKey: boolean,
    serverPlatforms?: ServerCredentialedPlatforms
): string[] {
    if (serverPlatforms && typeof serverPlatforms === 'object') {
        const fromSummary = (serverPlatforms[accountId] || []).filter(p => typeof p === 'string' && p) as string[]
        const fromLegacy = serverStremioCredentials !== null && serverStremioCredentials.includes(accountId) ? ['stremio'] : []
        return sortedUnique([...fromSummary, ...fromLegacy])
    }
    return sortedUnique(legacyStremioPlatforms(accountId, serverStremioCredentials, hasClientStremioKey))
}

export function serverHasPlatformCredential(
    accountId: string,
    platform: string,
    serverStremioCredentials: string[] | null,
    hasClientStremioKey: boolean,
    serverPlatforms?: ServerCredentialedPlatforms
): boolean {
    return serverCredentialedPlatformsFor(accountId, serverStremioCredentials, hasClientStremioKey, serverPlatforms)
        .includes(platform)
}

// Kept for Stremio-shaped callers; the optional summary lets new callers see
// native-only accounts without changing legacy results.
export function serverHasStremioCredential(
    accountId: string,
    serverStremioCredentials: string[] | null,
    hasClientStremioKey: boolean,
    serverPlatforms?: ServerCredentialedPlatforms
): boolean {
    if (serverPlatforms !== undefined) {
        return serverHasPlatformCredential(accountId, 'stremio', serverStremioCredentials, hasClientStremioKey, serverPlatforms)
    }
    if (serverStremioCredentials === null) return hasClientStremioKey
    return serverStremioCredentials.includes(accountId)
}

export function isSplitBrainAccount(
    account: { id: string; apiKey?: string },
    hasClientStremioKey: boolean,
    serverStremioCredentials: string[] | null,
    serverPlatforms?: ServerCredentialedPlatforms
): boolean {
    if (!hasClientStremioKey || !account.apiKey) return false
    // Same predicate as serverHasPlatformCredential so the two can never disagree.
    return !serverCredentialedPlatformsFor(account.id, serverStremioCredentials, hasClientStremioKey, serverPlatforms)
        .includes('stremio')
}

export function canonicalMembershipChanged<T extends { id: string }>(
    accounts: T[],
    hasClientStremioKey: (a: T) => boolean,
    prev: string[] | null,
    next: string[] | null,
    prevPlatforms?: ServerCredentialedPlatforms,
    nextPlatforms?: ServerCredentialedPlatforms
): boolean {
    const hasSummary = (prevPlatforms && typeof prevPlatforms === 'object')
        || (nextPlatforms && typeof nextPlatforms === 'object')
    if (prev === null && next === null && !hasSummary) return false
    if (prev !== null && next !== null && sameList(prev, next) && !hasSummary) return false
    return accounts.some(a => {
        const before = serverCredentialedPlatformsFor(a.id, prev, hasClientStremioKey(a), prevPlatforms)
        const after = serverCredentialedPlatformsFor(a.id, next, hasClientStremioKey(a), nextPlatforms)
        return !sameList(before, after)
    })
}
