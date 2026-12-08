// Short-lived owner-scoped cache of decrypted connection credential bundles.
//
// The token route re-read and re-decrypted the AES-256-GCM bundle on every call even
// when nothing was rotated; this cache holds the parsed bundle briefly so a valid vend
// skips both reads. Purging is wired into reconciler's invalidateConnectionCache,
// which every credential write already calls (credential sync, re-auth, profile
// switch, rotated token persistence), so a changed credential is never served stale.
// The route's ownership check stays uncached. A read that started before an
// invalidation never repopulates the cache with the bundle it read.

const TTL_MS = 30 * 1000
const MAX_ENTRIES = 500

/** @type {Map<string, {bundle: object, at: number, syncUser: string}>} */
const entries = new Map()
let generation = 0


function cacheKey(credentialType, connectionId, accountId, syncUser) {
    return JSON.stringify([credentialType, connectionId, accountId ?? null, syncUser ?? null])
}



export function invalidateCredentialBundleCache(syncUser = null) {
    generation++
    if (!syncUser) {
        entries.clear()
        return
    }
    for (const [key, entry] of entries) {
        if (entry.syncUser === syncUser) entries.delete(key)
    }
}
