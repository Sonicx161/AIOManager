import { autopilotDb as db } from '../write-tripwire.js'
import { resolveStremioConnectionIdentity } from '../../lib/stremio-credentials.js'
import { normalizeAddonUrl } from '../../utils/addon-url.js'
import { isExcludedFromDestinations } from '../../utils/addon-destinations.js'
import { loadAccountDestinations } from '../../lib/addon-destination-store.js'

// Read owner-scoped policy per write; null means no stored policy, so callers preserve what they hold.
export const loadCanonicalDestinations = async (accountId, syncUser) => {
    return loadAccountDestinations(db, accountId, syncUser)
}

export const withCurrentDestinations = async (addons, accountId, syncUser) => {
    const policy = await loadCanonicalDestinations(accountId, syncUser)
    if (!policy) return addons
    return (addons || []).map(addon => {
        const current = policy.get(normalizeAddonUrl(addon?.transportUrl || '').toLowerCase())
        if (current) return { ...addon, destinations: current }
        if (!addon?.destinations) return addon
        const { destinations, ...rest } = addon
        return rest
    })
}

export const resolveStremioConnectionId = async (accountId, syncUser, authKey, connectionId) => {
    const identity = await resolveStremioConnectionIdentity(accountId, syncUser, authKey, connectionId)
    return identity.ambiguous || identity.legacy ? undefined : identity.connectionId
}

export const stremioExcludedUrlsFromPolicy = (byUrl, connectionId) => {
    const out = new Set()
    for (const [url, destinations] of (byUrl || new Map())) {
        if (!connectionId && destinations?.excludedConnections?.length) throw new Error('Could not identify the Stremio login for its destination rules')
        if (isExcludedFromDestinations(destinations, { platform: 'stremio', connectionId })) out.add(url)
    }
    return out
}
