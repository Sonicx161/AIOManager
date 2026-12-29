export const CLIENT_WRITE_WINDOW_MS = 20000
// Hard backstop (bounds the map - and therefore the full-scan prune
// cost below - independent of timestamps or clock steps.
export const CLIENT_COLLECTION_WRITES_MAX_ENTRIES = 10000
const SHARED_CONTEXTS = new Set(['Bulk Op', 'Profile Swap', 'Clear All'])
const writes = new Map()

const keyOf = (owner, context) => `${owner || ''}\u0000${context}`

export function clientCollectionWritesSize() {
    return writes.size
}

export function recordClientCollectionWrite(owner, context, now = Date.now()) {
    // Full scan, never break at the head: insertion order need not be
    // timestamp order. A backwards clock step can leave a future-dated head
    // entry that the old head-break prune treated as "live" forever,
    // making every later entry unreachable no matter how stale it became.
    // The 10k cap keeps this scan bounded.
    for (const [key, entry] of writes) {
        if (now - entry.at >= CLIENT_WRITE_WINDOW_MS) writes.delete(key)
    }
    const key = keyOf(owner, String(context))
    writes.delete(key)
    writes.set(key, { context: String(context), at: now })
    while (writes.size > CLIENT_COLLECTION_WRITES_MAX_ENTRIES) {
        writes.delete(writes.keys().next().value)
    }
}

export function hasRecentClientCollectionWrite(owner, accountId, now = Date.now()) {
    const live = (entry) => !!entry && now - entry.at < CLIENT_WRITE_WINDOW_MS
    if (!owner) {
        // An ownerless legacy rule cannot be matched to a workspace, so any live pause that could cover it holds it.
        for (const entry of writes.values()) {
            if (live(entry) && (entry.context === accountId || SHARED_CONTEXTS.has(entry.context))) return true
        }
        return false
    }
    if (live(writes.get(keyOf(owner, accountId)))) return true
    for (const context of SHARED_CONTEXTS) if (live(writes.get(keyOf(owner, context)))) return true
    return false
}
