import { normalizeAddonUrl } from './addon-url.js'

export const orderRowEnabled = row => (row?.flags?.enabled ?? row?.enabled) !== false

function groupRanks(saved, chains, key) {
    const positions = new Map()
    for (const [i, row] of (Array.isArray(saved) ? saved : []).entries()) {
        const url = key(row)
        if (url && !positions.has(url)) positions.set(url, i)
    }
    const ranks = new Map()
    for (const chain of Array.isArray(chains) ? chains : []) {
        const members = (Array.isArray(chain?.urls) ? chain.urls : []).map(url => key({ transportUrl: url }))
        const primary = positions.get(members[0])
        const rank = primary ?? Math.min(...members.map(url => positions.get(url) ?? Infinity))
        if (!Number.isFinite(rank)) continue
        for (const url of members) if (!ranks.has(url)) ranks.set(url, rank)
    }
    return { positions, ranks }
}

export function orderManagedGroups(rows, saved, chains, normalize = normalizeAddonUrl) {
    const key = row => normalize(typeof row?.transportUrl === 'string' ? row.transportUrl : typeof row?.url === 'string' ? row.url : '')
    const { positions, ranks } = groupRanks(saved, chains, key)
    if (!ranks.size) return rows
    const active = []
    for (const row of Array.isArray(rows) ? rows : []) {
        if (!orderRowEnabled(row)) continue
        const url = key(row)
        active.push({ row, rank: ranks.get(url) ?? positions.get(url) ?? Infinity })
    }
    active.sort((a, b) => a.rank - b.rank)
    let i = 0
    return (Array.isArray(rows) ? rows : []).map(row => orderRowEnabled(row) ? active[i++].row : row)
}

export function planNuvioRows(input = {}) {
    const { normalize = normalizeAddonUrl } = input || {}
    const out = Array.isArray(input?.out) ? input.out : []
    const live = Array.isArray(input?.live) ? input.live : []
    const savedReference = Array.isArray(input?.savedReference) ? input.savedReference : []
    const chains = Array.isArray(input?.chains) ? input.chains.filter(chain => chain && Array.isArray(chain.urls)) : []
    const excludedUrls = input?.excludedUrls
    if (!chains.length) return out
    const key = row => normalize(typeof row?.transportUrl === 'string' ? row.transportUrl : typeof row?.url === 'string' ? row.url : '')
    const present = new Set(live.map(key))
    const managed = new Set(chains.flatMap(chain => chain.urls.map(url => key({ transportUrl: url }))))
    const excluded = new Set(Array.from(excludedUrls && typeof excludedUrls[Symbol.iterator] === 'function' ? excludedUrls : [], url => key({ transportUrl: url })))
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
    ordered.push(...pending.values())
    return orderManagedGroups(ordered, savedReference, chains, normalize)
}
