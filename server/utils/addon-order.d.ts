export interface OrderableAddonRow {
    transportUrl?: string
    url?: string
    flags?: { enabled?: boolean }
    enabled?: boolean
}

export interface ManagedAddonChain {
    urls: string[]
    target?: string
}

/**
 * Reorders enabled rows so every managed chain ranks at its primary's saved slot.
 * Disabled rows keep their positions, and the input rows/objects are never mutated.
 * Chains without a saved anchor are ignored.
 */
export function orderManagedGroups<T extends OrderableAddonRow>(
    rows: readonly T[],
    saved: readonly OrderableAddonRow[],
    chains: readonly ManagedAddonChain[],
    normalize?: (url: string) => string,
): T[]
