import { decrypt } from '../crypto.js'
import { FALLBACK_KEYS } from '../keys.js'
import { normalizeAddonUrl } from '../utils/addon-url.js'

function readPolicyJson(encrypted) {
    const decrypted = decrypt(encrypted, FALLBACK_KEYS)
    if (!decrypted) throw new Error('Could not read the stored destination rules')
    try {
        return JSON.parse(decrypted)
    } catch {
        throw new Error('Invalid stored destination rules')
    }
}

function policyMapFrom(addons) {
    if (!Array.isArray(addons)) throw new Error('Invalid stored addon collection')
    const byUrl = new Map()
    for (const addon of addons) {
        const url = normalizeAddonUrl(addon?.transportUrl || '').toLowerCase()
        if (url && addon?.destinations) byUrl.set(url, addon.destinations)
    }
    return byUrl
}

// null means neither row exists, so callers preserve held destinations instead of reading silence as a clear.
export async function loadAccountDestinations(db, accountId, syncUser) {
    const owner = syncUser || ''
    if (!syncUser) {
        const [ownedPolicy, ownedCanonical] = await Promise.all([
            db.get("SELECT sync_user FROM account_addon_destinations WHERE account_id = $1 AND COALESCE(sync_user, '') <> $2", [accountId, '']),
            db.get("SELECT sync_user FROM account_canonical_addons WHERE account_id = $1 AND COALESCE(sync_user, '') <> $2", [accountId, '']),
        ])
        if (ownedPolicy || ownedCanonical) throw new Error('A rule owner is required to verify destination rules')
    }

    const row = await db.get(
        'SELECT policy FROM account_addon_destinations WHERE account_id = $1 AND sync_user = $2',
        [accountId, owner],
    )
    if (row) {
        if (!row.policy) return new Map()
        const parsed = readPolicyJson(row.policy)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid stored destination rules')
        const byUrl = new Map()
        for (const [url, destinations] of Object.entries(parsed)) {
            const key = normalizeAddonUrl(url).toLowerCase()
            if (key && destinations && typeof destinations === 'object') byUrl.set(key, destinations)
        }
        return byUrl
    }

    const canonical = await db.get(
        'SELECT addon_list FROM account_canonical_addons WHERE account_id = $1 AND sync_user = $2',
        [accountId, owner],
    )
    if (!canonical?.addon_list) return null
    return policyMapFrom(readPolicyJson(canonical.addon_list))
}
