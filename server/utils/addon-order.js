// Nuvio assigns sort_order from the payload index. Keep the saved positions
// for disabled members, but rank each active fallback at its primary's slot.
import { normalizeAddonUrl } from './addon-url.js'

export const orderRowEnabled = row => (row?.flags?.enabled ?? row?.enabled) !== false

function groupRanks(saved, chains, key) {
    const positions = new Map()
    saved.forEach((row, i) => {
        const url = key(row)
        if (url && !positions.has(url)) positions.set(url, i)
    })
    const ranks = new Map()
    for (const chain of chains || []) {
        const members = chain.urls.map(url => key({ transportUrl: url }))
        const primary = positions.get(members[0])
        const rank = primary ?? Math.min(...members.map(url => positions.get(url) ?? Infinity))
        if (!Number.isFinite(rank)) continue
        for (const url of members) if (!ranks.has(url)) ranks.set(url, rank)
    }
    return { positions, ranks }
}

export function orderManagedGroups(rows, saved, chains, normalize = normalizeAddonUrl) {
    const key = row => normalize(row.transportUrl || row.url)
    const { positions, ranks } = groupRanks(saved, chains, key)
    if (!ranks.size) return rows
    const active = []
    for (const row of rows) {
        if (!orderRowEnabled(row)) continue
        const url = key(row)
        active.push({ row, rank: ranks.get(url) ?? positions.get(url) ?? Infinity })
    }
    active.sort((a, b) => a.rank - b.rank)
    let i = 0
    return rows.map(row => orderRowEnabled(row) ? active[i++].row : row)
}

// Membership comes from the guarded write, never from ordering. Retain a
// disabled backup only when it exists in BOTH the saved and live lists.
export function planNuvioRows({ out, live, savedReference, chains, excludedUrls, normalize = normalizeAddonUrl }) {
    if (!chains?.length) return out
    const key = row => normalize(row.transportUrl || row.url)
    const present = new Set(live.map(key))
    const managed = new Set(chains.flatMap(chain => chain.urls.map(normalize)))
    const excluded = new Set(Array.from(excludedUrls || [], normalize))
    const pending = new Map()
    for (const row of out) {
        const url = key(row)
        if (excluded.has(url) || pending.has(url)) continue
        if (orderRowEnabled(row) || present.has(url)) pending.set(url, row)
    }
    const ordered = []
    const seen = new Set()
    for (const saved of savedReference) {
        const url = key(saved)
        if (seen.has(url) || excluded.has(url)) continue
        seen.add(url)
        if (pending.has(url)) {
            ordered.push(pending.get(url))
            pending.delete(url)
        } else if (!orderRowEnabled(saved) && managed.has(url) && present.has(url)) {
            ordered.push(saved)
        }
    }
    // Legacy recoveries can be missing from the saved snapshot.
    ordered.push(...pending.values())
    return orderManagedGroups(ordered, savedReference, chains, normalize)
}
