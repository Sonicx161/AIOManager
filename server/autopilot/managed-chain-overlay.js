import { normalizeAddonUrl } from '../utils/addon-url.js'
import { applyOneActiveFlags } from './one-active.js'

export function applyManagedChainOverlay(clientAddons, matchedRules) {
    const clientList = (clientAddons || []).filter(Boolean)
    const clientDestinationsByUrl = new Map()
    for (const a of clientList) {
        if (a?.destinations) clientDestinationsByUrl.set(normalizeAddonUrl(a.transportUrl), a.destinations)
    }
    const claimed = new Map()
    for (const rule of matchedRules) {
        const derived = applyOneActiveFlags(rule.storedList, rule.chain, rule.activeUrl)
        const normalizedActive = normalizeAddonUrl(rule.activeUrl)
        for (const url of rule.chain) {
            const norm = normalizeAddonUrl(url)
            if (claimed.has(norm)) continue
            const member = derived.list.find(a => normalizeAddonUrl(a.transportUrl) === norm)
            const destinations = clientDestinationsByUrl.get(norm)
            claimed.set(norm, member
                ? (destinations ? { ...member, destinations } : member)
                : { transportUrl: url, ...(destinations ? { destinations } : {}), flags: { enabled: norm === normalizedActive } })
        }
    }
    const out = []
    const emitted = new Set()
    for (const addon of clientList) {
        const norm = normalizeAddonUrl(addon.transportUrl)
        if (!claimed.has(norm)) {
            out.push(addon)
            continue
        }
        if (emitted.has(norm)) continue
        emitted.add(norm)
        out.push(claimed.get(norm))
    }
    for (const [norm, member] of claimed) {
        if (!emitted.has(norm)) out.push(member)
    }
    return out
}
