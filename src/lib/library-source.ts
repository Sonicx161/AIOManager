// Platform-neutral identity helpers for the library read pipeline: every native
// connection is a login, and one login per platform owns the bare account scope.

interface LibraryConnectionLike {
    id: string
    platform: string
    enabled?: boolean
    connectionType?: string | null
    credentials?: { authKey?: string } | null
}

interface LibraryAccountLike {
    id: string
    connections?: LibraryConnectionLike[]
    primaryConnectionId?: string
}

interface LibraryItemLike {
    accountId: string
    source?: string
    sourceConnectionId?: string
    itemId: string
    /** Episode-aware identity for non-Stremio rows (e.g. `tt123:1:5`); equals itemId for movies. */
    uniqueItemId?: string
}

/** A row with a real upstream watch time: not a bitfield/import recovery or an observation stamp. */
export function hasRealWatchTime(item: {
    timestamp?: Date | number
    backfill?: boolean
    importedSavedState?: boolean
    timeApproximate?: boolean
}): boolean {
    if (item.backfill || item.importedSavedState || item.timeApproximate) return false
    const ts = item.timestamp instanceof Date ? item.timestamp.getTime() : Number(item.timestamp)
    return Number.isFinite(ts) && ts > 0
}

// Restore-mtime identity: Stremio keeps its historical base key; every other
// platform is keyed per episode so a sibling episode cannot restore a deletion.
export function mtimeItemId(item: LibraryItemLike): string {
    const source = item.source || 'stremio'
    return source === 'stremio' ? item.itemId : (item.uniqueItemId || item.itemId)
}

const isNativeConnection = (connection: LibraryConnectionLike) =>
    connection.connectionType == null || connection.connectionType === 'native'

/** Native connections only: an outbound push target is never a history source. */
function nativeConnectionsOf<T extends LibraryConnectionLike>(
    account: { connections?: T[] },
    platform?: string,
): T[] {
    return (account.connections || []).filter(c => isNativeConnection(c) && (!platform || c.platform === platform))
}

export function enabledConnectionsOf<T extends LibraryConnectionLike>(
    account: { connections?: T[] },
    platform?: string,
): T[] {
    return nativeConnectionsOf(account, platform).filter(c => c.enabled !== false)
}

/** The one login per platform that owns the bare account scope (primary, else first stored). */
export function canonicalConnectionIdOf<T extends LibraryConnectionLike>(
    account: { connections?: T[]; primaryConnectionId?: string },
    platform?: string,
): string | undefined {
    const connections = nativeConnectionsOf(account, platform)
    return connections.find(c => c.id === account.primaryConnectionId)?.id ?? connections[0]?.id
}

/** A connection contributes rows only when its own credential is present. */
function readableConnection(connection: LibraryConnectionLike): boolean {
    if (connection.platform === 'stremio') return !!connection.credentials?.authKey
    return true
}

/** Same scope format as activity-utils' watchContextKey: bare account for the canonical login. */
export function libraryScopeKey(accountId: string, sourceConnectionId?: string): string {
    return sourceConnectionId ? `${accountId}::${sourceConnectionId}` : accountId
}

// Platforms the library read pipeline can actually fetch. Coverage keys exist only
// for these: requiring a key no reader ever writes would loop ensureLoaded forever.
export const LIBRARY_READ_PLATFORMS: ReadonlySet<string> = new Set(['stremio', 'nuvio'])

// Cache coverage keys: bare account scope plus each enabled non-canonical login.
// With at most one connection no secondary key can exist (a lone login is either
// not enabled/native/readable, or it is the canonical login itself), so the common
// single-login account needs only its bare key and no platform resolution at all.
// Multi-login accounts keep the original resolution below. Stops at the first
// key visit returns false for.
function forEachRequiredCoverageKey(
    accounts: LibraryAccountLike[],
    visit: (key: string) => boolean,
): boolean {
    for (const account of accounts) {
        if (!visit(account.id)) return false
        const connections = account.connections || []
        if (connections.length <= 1) continue
        const platforms = new Set(enabledConnectionsOf(account)
            .map(c => c.platform)
            .filter(platform => LIBRARY_READ_PLATFORMS.has(platform)))
        for (const platform of platforms) {
            const canonicalId = canonicalConnectionIdOf(account, platform)
            for (const connection of enabledConnectionsOf(account, platform)) {
                if (connection.id === canonicalId || !readableConnection(connection)) continue
                if (!visit(libraryScopeKey(account.id, connection.id))) return false
            }
        }
    }
    return true
}

export function requiredCoverageKeys(accounts: LibraryAccountLike[]): string[] {
    const keys: string[] = []
    forEachRequiredCoverageKey(accounts, key => { keys.push(key); return true })
    return keys
}

/** True when every required coverage key satisfies hasKey; stops at the first missing key. */
export function hasRequiredCoverage(
    accounts: LibraryAccountLike[],
    hasKey: (key: string) => boolean,
): boolean {
    return forEachRequiredCoverageKey(accounts, hasKey)
}

// Source-qualified mtime key: an external id never borrows a Stremio row's mtime.
export function libraryMtimeKey(source: string | undefined, accountId: string, sourceConnectionId: string | undefined, itemId: string): string {
    return `${source || 'stremio'}:${libraryScopeKey(accountId, sourceConnectionId)}:${itemId}`
}

function legacyStremioMtimeKey(accountId: string, sourceConnectionId: string | undefined, itemId: string): string {
    return `${libraryScopeKey(accountId, sourceConnectionId)}:${itemId}`
}

/** Newest known mtime for an item across platforms, with the legacy Stremio fallback. */
export function resolveItemMtime(allMtimes: ReadonlyMap<string, number>, item: LibraryItemLike): number {
    const source = item.source || 'stremio'
    const qualified = allMtimes.get(libraryMtimeKey(source, item.accountId, item.sourceConnectionId, mtimeItemId(item)))
    if (qualified !== undefined) return qualified
    return source === 'stremio'
        ? (allMtimes.get(legacyStremioMtimeKey(item.accountId, item.sourceConnectionId, item.itemId)) || 0)
        : 0
}
