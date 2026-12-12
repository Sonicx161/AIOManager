// One source-authority rule for the hub canonical addon row, shared by the Hydra
// inbound API and the Autopilot write planner.
//
// The stored `account_canonical_addons` row is authoritative on every platform:
// membership, order, flags and destination policy come from what AIOManager saved,
// and a valid [] is authoritative too. Live provider state never overrides it. A
// provider still holding a row the user deleted is not evidence to re-add it, and a
// provider missing a pending addition is not evidence to drop it, so the saved list
// is never blindly reverted to a live snapshot.
//
// Only when no saved row exists is live Stremio allowed to stand in as the best
// available order for the Hydra read. Autopilot deliberately does not use that
// fallback: a legacy rule already carries the full account order in its snapshot.
import { decrypt } from '../crypto.js'
import { FALLBACK_KEYS } from '../keys.js'
import { normalizeAddonUrl } from '../utils/addon-url.js'
import { loadAccountDestinations } from './addon-destination-store.js'
import { getLatestStremioCredential, resolveStremioConnectionIdentity } from './stremio-credentials.js'

const addonUrlKey = (addon) => normalizeAddonUrl(addon?.transportUrl || addon?.url || '').toLowerCase()

// Current policy is the destination overlay. null means the policy is unknown, so a
// held descriptor destination is preserved rather than read as an explicit clear.
const applyDestinationPolicy = (addons, policy) => {
    if (!policy) return addons
    return addons.map(addon => {
        const url = addonUrlKey(addon)
        const current = url ? policy.get(url) : undefined
        if (current) return { ...addon, destinations: current }
        if (!addon?.destinations) return addon
        const { destinations, ...rest } = addon
        return rest
    })
}

// The saved list wins whenever it is readable. `stored === null` is the legacy case
// (no row), where the live collection is the only available order. Rows are never
// reordered, resurrected or dropped by this function.
export function reconcileCanonicalAddons(stored, live, { policy = null } = {}) {
    const list = Array.isArray(stored) ? stored : (Array.isArray(live) ? live : [])
    return applyDestinationPolicy(list, policy)
}

// Resolve the current authority for one owner-scoped account.
//
// `stored` is the decoded stored row (or null when absent/unreadable); `readLiveStremio`
// receives the decrypted auth key and must throw when the collection cannot be read.
// A readable saved row is returned as-is (including []), without a network read: live
// data cannot improve an authoritative saved list and must never replace it.
export async function resolveCanonicalAuthority({ db, accountId, syncUser, stored = null, readLiveStremio, rememberAuthKey = null }) {
    if (Array.isArray(stored)) {
        const policy = await loadAccountDestinations(db, accountId, syncUser)
        return { addons: applyDestinationPolicy(stored, policy), source: 'stored', credential: 'saved', policyKnown: policy !== null }
    }

    const cred = await getLatestStremioCredential(accountId, syncUser)
    if (!cred?.auth_key) {
        return { addons: null, source: 'none', credential: 'none' }
    }

    const authKey = decrypt(cred.auth_key, FALLBACK_KEYS)
    if (!authKey) throw new Error('Failed to decrypt credentials')
    if (rememberAuthKey) rememberAuthKey(authKey)
    if (typeof readLiveStremio !== 'function') {
        throw new Error('A Stremio reader is required to resolve the canonical addon authority')
    }
    const live = await readLiveStremio(authKey)
    if (!Array.isArray(live)) throw new Error('Stremio read returned no collection')

    const policy = await loadAccountDestinations(db, accountId, syncUser)
    const identity = await resolveStremioConnectionIdentity(accountId, syncUser, authKey)
    return { addons: applyDestinationPolicy(live, policy), source: 'stremio-legacy', credential: 'readable', identity, policyKnown: policy !== null }
}
