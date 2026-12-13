// Client-driven sync overlay for managed chains (spec F3). Pure: the route supplies
// the client's saved list and the account's active automatic rules.
import { normalizeAddonUrl } from '../utils/addon-url.js'
import { applyOneActiveFlags } from './one-active.js'

// Rules own the flags and metadata of their chain members; the client list owns the
// order. Destination policy home is the CLIENT's canonical row (stored rule lists may
// predate a policy edit), so the client row's destinations are grafted onto every
// re-derived member.
export function applyManagedChainOverlay(clientAddons, matchedRules) {
    const clientList = (clientAddons || []).filter(Boolean)
    const clientDestinationsByUrl = new Map()
    for (const a of clientList) {
        if (a?.destinations) clientDestinationsByUrl.set(normalizeAddonUrl(a.transportUrl), a.destinations)
    }
    // Union of chains across ALL matched rules; the first rule (stable id order)
    // to claim a URL wins a multi-rule overlap.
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
    // Replace each managed member IN PLACE so unrelated rows between rule members
    // keep their saved positions (a base-then-append rebuild would restore SQL id
    // order). A member the client list does not carry at all is appended in stable
    // rule order, preserving the missing-member protection.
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
