// Origin-grouped scheduling for cloning Nuvio plugins to several accounts: at
// most one write per backend origin, a few independent origins in parallel.

import { mapConcurrent } from './concurrency.ts'
import { DEFAULT_BASE_URL } from './drivers/nuvio.ts'

export interface NuvioCloneTarget {
    accountId: string
    connectionId: string
    baseUrl?: string
}

export interface NuvioCloneGroup<T extends NuvioCloneTarget> {
    origin: string
    targets: T[]
}

export function nuvioCloneOrigin(baseUrl?: string): string {
    const raw = (baseUrl || DEFAULT_BASE_URL).trim()
    try {
        return new URL(raw).origin
    } catch {
        return raw.replace(/\/+$/, '')
    }
}

// Stable grouping: targets keep their selected order inside each origin, and the
// origins keep the order in which they first appear.
export function groupNuvioCloneTargets<T extends NuvioCloneTarget>(targets: readonly T[]): NuvioCloneGroup<T>[] {
    const groups = new Map<string, T[]>()
    for (const target of targets) {
        const origin = nuvioCloneOrigin(target.baseUrl)
        const group = groups.get(origin)
        if (group) group.push(target)
        else groups.set(origin, [target])
    }
    return [...groups].map(([origin, grouped]) => ({ origin, targets: grouped }))
}

// Runs up to `limit` origin groups at once. A write that throws only fails its own
// target; the rest of its group and every other group still run.
export async function runNuvioCloneGroups<T extends NuvioCloneTarget>(
    groups: readonly NuvioCloneGroup<T>[],
    limit: number,
    write: (target: T) => Promise<void>,
): Promise<{ ok: number; failed: number }> {
    const results = await mapConcurrent(groups.slice(), limit, async group => {
        let ok = 0
        let failed = 0
        for (const target of group.targets) {
            try {
                await write(target)
                ok++
            } catch {
                failed++
            }
        }
        return { ok, failed }
    })
    return results.reduce((total, result) => ({ ok: total.ok + result.ok, failed: total.failed + result.failed }), { ok: 0, failed: 0 })
}
