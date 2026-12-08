import { autopilotDb as db } from '../write-tripwire.js'
import { resolveStremioConnectionIdentity } from '../../lib/stremio-credentials.js'
import { normalizeAddonUrl } from '../../utils/addon-url.js'
import { isExcludedFromDestinations } from '../../utils/addon-destinations.js'
import { loadAccountDestinations } from '../../lib/addon-destination-store.js'

// Read owner-scoped policy per write; null means no stored policy, so callers preserve what they hold.
// cache (the cycle cache) memoizes the read for one Autopilot cycle; outside a cycle it is a pass-through.
const fromCache = (cache, name, key, loader) => (cache?.getOrLoad ? cache.getOrLoad(name, key, loader) : loader())

export const loadCanonicalDestinations = async (accountId, syncUser, cache = null) => {
    return fromCache(cache, 'destinations', `${accountId}\0${syncUser || ''}`, () => loadAccountDestinations(db, accountId, syncUser))
}

export const withCurrentDestinations = async (addons, accountId, syncUser, cache = null) => {
    const policy = await loadCanonicalDestinations(accountId, syncUser, cache)
    if (!policy) return addons
    return (addons || []).map(addon => {
        const current = policy.get(normalizeAddonUrl(addon?.transportUrl || '').toLowerCase())
        if (current) return { ...addon, destinations: current }
        if (!addon?.destinations) return addon
        const { destinations, ...rest } = addon
        return rest
    })
}

export const resolveStremioConnectionId = async (accountId, syncUser, authKey, connectionId, cache = null) => {
    const identity = await fromCache(cache, 'connectionIdentity', `${accountId}\0${syncUser || ''}\0${authKey || ''}\0${connectionId || ''}`, () => resolveStremioConnectionIdentity(accountId, syncUser, authKey, connectionId))
    return identity.ambiguous || identity.legacy ? undefined : identity.connectionId
}

// Per-target identity: a native connection carries its stable id; a Stremio target
// resolves its login (explicit connection id or the legacy `${accountId}:stremio`).
export const resolveConnectionDestinationId = async (accountId, syncUser, connection, cache = null) => {
    const platform = connection?.platform || 'stremio'
    if (platform !== 'stremio') return connection?.id
    return resolveStremioConnectionId(accountId, syncUser, connection?.credentials?.authKey, connection?.id, cache)
}

// The URLs one target connection's policy removes (platform-wide or exact login id).
// A connection-scoped exclusion with no identity is a data error for that target only.
export const excludedUrlsForConnection = (byUrl, connection) => {
    const platform = connection?.platform || 'stremio'
    const connectionId = connection?.id
    // The legacy Stremio login id is the only identity an unresolved target can claim.
    const legacyId = connection?.legacyId
    const out = new Set()
    for (const [url, destinations] of (byUrl || new Map())) {
        // An unresolved login only fails closed when an exclusion can target it: a
        // platform entry for THIS platform or a connection entry naming its legacy id.
        if (!connectionId) {
            const platformTargeted = (destinations?.excludedPlatforms || [])
                .some(p => String(p || '').trim().toLowerCase() === String(platform).toLowerCase())
            const connectionTargeted = !!legacyId && (destinations?.excludedConnections || []).includes(legacyId)
            if (platformTargeted || connectionTargeted) {
                const label = platform === 'stremio' ? 'Stremio' : platform
                throw new Error(`Could not identify the ${label} login for its destination rules`)
            }
        }
        if (isExcludedFromDestinations(destinations, { platform, connectionId })) out.add(url)
    }
    return out
}

// Backwards-compatible Stremio wrapper: legacy callers only hold a connection id.
export const stremioExcludedUrlsFromPolicy = (byUrl, connectionId) => excludedUrlsForConnection(byUrl, { platform: 'stremio', id: connectionId })
