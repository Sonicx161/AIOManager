import type { FailoverRule } from '../store/failoverStore'
import { orderManagedGroups, type OrderableAddonRow } from '../../server/utils/addon-order.js'
import { normalizeAddonUrlForMatch as key } from './addon-url.ts'

export type AutopilotOrderRule = Pick<FailoverRule,
    'id' | 'priorityChain' | 'activeUrl' | 'isActive' | 'isAutomatic' | 'skipReason' | 'lastError' | 'missingConnectionId'>

// Use the complete saved list for priority, even if this login excludes a primary.
// An ambiguous or held chain keeps its existing order.
export function orderAutopilotAddons<T extends OrderableAddonRow>(
    output: T[],
    saved: readonly OrderableAddonRow[],
    rules: readonly AutopilotOrderRule[],
): T[] {
    if (!output.length || !saved.length || !rules.length) return output

    const ambiguous = new Set<string>()
    const enabled = new Set<string>()
    for (const rows of [saved, output]) {
        const seen = new Set<string>()
        for (const row of rows) {
            const url = key(row.transportUrl || row.url || '')
            if (seen.has(url)) ambiguous.add(url)
            seen.add(url)
            if (rows === output && (row.flags?.enabled ?? row.enabled) !== false) enabled.add(url)
        }
    }

    // Include inactive rules in overlap detection so an active rule cannot
    // claim priority for another rule's backup.
    const claimed = new Set<string>()
    const candidates = rules.map(rule => {
        const urls = Array.isArray(rule.priorityChain) ? rule.priorityChain.map(key) : []
        for (const url of urls) {
            if (claimed.has(url)) ambiguous.add(url)
            claimed.add(url)
        }
        return { rule, urls }
    })
    const chains = candidates.filter(({ rule, urls }) =>
        rule.isActive && rule.isAutomatic !== false && !rule.skipReason && !rule.missingConnectionId &&
        rule.lastError?.code !== 'contested_by_other_writer' &&
        urls.length >= 2 && urls.every(url => url && !ambiguous.has(url)) &&
        urls.filter(url => enabled.has(url)).length === 1
    )
    return chains.length ? orderManagedGroups(output, saved, chains, key) : output
}
