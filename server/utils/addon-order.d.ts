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

export function orderManagedGroups<T extends OrderableAddonRow>(
    rows: readonly T[],
    saved: readonly OrderableAddonRow[],
    chains: readonly ManagedAddonChain[],
    normalize?: (url: string) => string,
): T[]
