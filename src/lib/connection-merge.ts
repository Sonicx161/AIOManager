import type { Connection, MediaServerIdentity } from '../types/connection.ts'
import { isAddonConnection } from '../types/connection.ts'
import { MEDIA_SIGN_IN_REQUIRED } from './jellyfin/connection-data.ts'
import { normalizedBackendUrl, normalizedLoginEmail } from './connection-identity.ts'
import { isRemovedConnection, type PartialConnectionRemovalState } from './connection-removals.ts'

// Sync incoming connections carry metadata only (credentials live server-side), so local
// credentials must be preserved. Backup imports carry credentials, which take precedence.
// Media connections are the exception: they keep one browser-only sealed value under
// `jellyfin`, already validated/rewrapped by importJellyfinCredentials before this merge.
interface MergeConnectionOptions {
    /**
     * Keep a fresher local Stremio login on every sync pull (merge or mirror).
     * Only an explicit backup restore opts out, because it deliberately replaces
     * the local state with the backup's.
     */
    preserveFresherCredentials?: boolean
}

export function mergeConnections(
    local: Connection[] | undefined,
    incoming: Partial<Connection>[] | undefined,
    mode: 'merge' | 'mirror',
    removals?: PartialConnectionRemovalState,
    options?: MergeConnectionOptions,
): Connection[] | undefined {
    if (!incoming) return local
    const preserveFresher = options?.preserveFresherCredentials ?? mode === 'merge'
    const keptLocal = (local || []).filter(c => !isRemovedConnection(c.id, removals))
    const localById = new Map(keptLocal.map(c => [c.id, c]))
    // Filter invalid rows before dedupe so a bad copy cannot overwrite a valid one.
    const dedupedIncoming = [...new Map(incoming.filter(inc => inc.id && inc.platform).map(inc => [inc.id as string, inc])).values()]
    const merged: Connection[] = dedupedIncoming
        .filter(inc => inc.id && inc.platform && !isRemovedConnection(inc.id as string, removals))
        .map(inc => {
            const existing = localById.get(inc.id as string)
            const credentials = mergeConnectionCredentials(existing, inc)
            const record = {
                status: 'active',
                lastSync: 0,
                lastKnownAddonCount: 0,
                consecutiveFailures: 0,
                ...(existing || {}),
                ...inc,
                credentials,
            } as Connection
            if (preserveFresher && existing && keepsFresherStremioLogin(existing, inc)) {
                // A stale cloud copy must never undo a newer re-authentication made here:
                // the fresher local session stays, along with its status and timestamp.
                record.credentials = { ...credentials, authKey: existing.credentials.authKey }
                record.credentialsUpdatedAt = existing.credentialsUpdatedAt
                record.status = existing.status
                record.lastSync = existing.lastSync
                record.lastError = undefined
                record.lastErrorAt = undefined
            }
            clampFutureCredentialsStamp(record)
            return inc.platform === 'jellyfin' ? finalizeMediaRecord(record, credentials, existing) : record
        })
    if (mode === 'merge') {
        const incomingIds = new Set(merged.map(c => c.id))
        const mergedByPlatform = new Map<string, Connection[]>()
        for (const c of merged) mergedByPlatform.set(c.platform, [...(mergedByPlatform.get(c.platform) || []), c])
        for (const c of keptLocal) {
            if (incomingIds.has(c.id)) continue
            // Only the same platform AND login survives as one connection; media
            // connections are independent per server/user and always survive a merge.
            if (c.platform !== 'jellyfin' && replacesMergedLogin(mergedByPlatform.get(c.platform), c)) continue
            merged.push(c)
        }
    }
    return merged
}

// Whether a merged same-platform connection represents the SAME login as a
// local-only record. Login identity is platform plus email/profile/backend
// scope: two same-email Nuvio profiles (or the same profile on another backend,
// or another RealStream user) are distinct connections and survive a merge. A
// local record with no stored identity keeps the legacy one-per-platform
// collapse that retires stale duplicate ids from pre-identity re-signs.
function replacesMergedLogin(mergedSamePlatform: Connection[] | undefined, local: Connection): boolean {
    if (!mergedSamePlatform || mergedSamePlatform.length === 0) return false
    const localKey = mergeLoginKey(local)
    if (!localKey) return true
    return mergedSamePlatform.some(c => mergeLoginKey(c) === localKey)
}

const CREDENTIAL_CLOCK_SKEW_MS = 5 * 60 * 1000

// Only a finite positive stamp counts; anything else reads as no rotation time.
function saneCredentialsAt(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

// A future stamp never propagates: it would outrank every honest re-auth for years.
function clampFutureCredentialsStamp(record: Connection): void {
    const at = saneCredentialsAt(record.credentialsUpdatedAt)
    if (at > Date.now()) record.credentialsUpdatedAt = Date.now()
}

// Credential rotation time, not lastSync, decides which Stremio login is fresher:
// a device that re-authenticated later wins even if this device synced more recently.
function keepsFresherStremioLogin(existing: Connection, incoming: Partial<Connection>): boolean {
    if (existing.platform !== 'stremio') return false
    // A missing type is the legacy native login, exactly as in connection-identity.
    if (existing.connectionType != null && existing.connectionType !== 'native') return false
    const localKey = existing.credentials?.authKey
    const incomingKey = incoming.credentials?.authKey
    if (!localKey) return false
    const now = Date.now()
    const localAt = Math.min(saneCredentialsAt(existing.credentialsUpdatedAt), now)
    const incomingRaw = saneCredentialsAt(incoming.credentialsUpdatedAt)
    const incomingAt = Math.min(incomingRaw, now)
    // An empty/cleared incoming key never wipes a stamped local key, at any stamp.
    if (!incomingKey && localKey) return true
    // A stamp beyond now+skew is a skewed clock, not fresher evidence than a stamped local login.
    if (incomingRaw > now + CREDENTIAL_CLOCK_SKEW_MS && localAt > 0 && incomingKey && localKey !== incomingKey) return true
    if (incomingAt > localAt) return false
    // A stale cloud record (including an empty/cleared key) must never outrank a stamped local login.
    if (localAt > incomingAt) return true
    if (!incomingKey || localKey === incomingKey) return false
    // Legacy records (no rotation time) keep the old active/expired and lastSync rule.
    return (existing.status === 'active' && incoming.status === 'expired')
        || (incoming.lastSync ?? 0) < (existing.lastSync ?? 0)
}

function mergeLoginKey(c: Pick<Connection, 'platform' | 'credentials'>): string | null {
    const credentials = c.credentials || {}
    const email = normalizedLoginEmail(credentials.email)
    const baseUrl = normalizedBackendUrl(credentials.baseUrl)
    const userId = (credentials.userId || '').trim()
    if (c.platform === 'nuvio') {
        const profileId = (credentials.profileId || '').trim()
        return email || profileId ? `nuvio|${email}|${profileId}|${baseUrl}` : null
    }
    if (c.platform === 'realstream') {
        return email || userId ? `realstream|${email}|${userId}|${baseUrl}` : null
    }
    if (c.platform === 'stremio') {
        return email || userId ? `stremio|${email}|${userId}` : null
    }
    return email ? `${c.platform}|${email}` : null
}

function mergeConnectionCredentials(existing: Connection | undefined, inc: Partial<Connection>): Record<string, string> {
    if (inc.platform !== 'jellyfin') {
        return { ...(existing?.credentials || {}), ...(inc.credentials || {}) }
    }
    // A sealed value here was rewrapped under the destination key from validated portable
    // plaintext, so it replaces the local one. Only the `jellyfin` value is ever retained.
    if (typeof inc.credentials?.jellyfin === 'string' && inc.credentials.jellyfin) {
        return { jellyfin: inc.credentials.jellyfin }
    }
    // Metadata-only incoming: keep the local sealed credential only when the remote
    // user/server mapping is unchanged. A different or unverifiable mapping must not
    // inherit the local token; it requires a fresh sign-in instead.
    if (existing?.credentials?.jellyfin && sameMediaServerMapping(existing.mediaServer, inc.mediaServer)) {
        return { jellyfin: existing.credentials.jellyfin }
    }
    return {}
}

function sameMediaServerMapping(a: MediaServerIdentity | undefined, b: MediaServerIdentity | undefined): boolean {
    if (!a?.userId || !b?.userId || a.userId !== b.userId) return false
    if (a.serverId !== b.serverId) return false
    return true
}

// A media connection without a usable sealed credential is pending sign-in, never active.
// With a credential present it works on this device even when the exporter was pending.
function finalizeMediaRecord(record: Connection, credentials: Record<string, string>, existing: Connection | undefined): Connection {
    if (!credentials.jellyfin) {
        return { ...record, status: 'pending', lastError: record.lastError || MEDIA_SIGN_IN_REQUIRED }
    }
    if (record.status !== 'pending') return record
    const status = existing?.status && existing.status !== 'pending' ? existing.status : 'active'
    const lastError = record.lastError === MEDIA_SIGN_IN_REQUIRED ? undefined : record.lastError
    return { ...record, status, lastError }
}

// Media connections are never addon primaries. Repoint imports whose primary refers to a
// media or removed record at an eligible addon connection, or leave it unset.
export function resolvePrimaryConnectionId(
    connections: Connection[] | undefined,
    preferred: string | undefined,
): string | undefined {
    const list = connections || []
    if (preferred && list.some(c => c.id === preferred && isAddonConnection(c))) return preferred
    return list.find(c => isAddonConnection(c))?.id
}
