// Live-reconciliation pruning for connection-only Autopilot rules.
//
// A connection-only rule stores the ACCOUNT's whole addon list, so the snapshot can
// carry an addon the user has since removed from this non-Stremio provider (Nuvio and
// friends). When the provider returned a NON-EMPTY live collection, an enabled,
// unmanaged, non-excluded entry that is absent from it (by normalized URL or manifest
// id) is a real removal and must not be written back. Entries that are legitimately
// absent stay: disabled entries, managed/sibling chain members, preserved (contested)
// URLs and destination-policy exclusions. An empty or failed live read proves nothing,
// so it never prunes.
import { normalizeAddonUrl } from './addon-url.js'

export function pruneUnmanagedLive(canonical, live, { chainUrls = [], preserveUrls = [], excludedUrls = null, normalize = normalizeAddonUrl } = {}) {
    const list = Array.isArray(canonical) ? canonical : []
    const liveRows = Array.isArray(live) ? live : []
    if (liveRows.length === 0) return { list, pruned: [] }

    const urlOf = (row) => normalize(row?.transportUrl || row?.url || '')
    const retain = new Set([...(chainUrls || []), ...(preserveUrls || [])].map(normalize).filter(Boolean))
    // Accept any non-string iterable (arrays included, like the sibling lists);
    // junk iterables fail open to an empty set rather than throwing here.
    let excluded = new Set()
    if (excludedUrls && typeof excludedUrls !== 'string' && typeof excludedUrls[Symbol.iterator] === 'function') {
        try {
            excluded = new Set([...excludedUrls].map(normalize).filter(Boolean))
        } catch {
            excluded = new Set()
        }
    }
    const liveUrls = new Set(liveRows.map(urlOf).filter(Boolean))
    const liveIds = new Set(liveRows.map(row => row?.manifest?.id).filter(Boolean))

    const pruned = []
    const kept = list.filter(row => {
        const url = urlOf(row)
        if (!url || liveUrls.has(url)) return true
        const id = row?.manifest?.id
        if (id && liveIds.has(id)) return true
        if (row?.flags?.enabled === false || row?.enabled === false) return true
        if (retain.has(url)) return true
        if (excluded.has(url)) return true
        pruned.push(url)
        return false
    })
    return { list: kept, pruned }
}
