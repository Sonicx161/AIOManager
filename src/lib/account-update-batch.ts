/** Apply many per-account replacements with one array walk. Prefer {@link applyAccountPatches} for partial fields. */
export function applyAccountUpdates<T extends { id: string }>(accounts: readonly T[], updates: readonly T[]): T[] {
    if (updates.length === 0) return accounts as T[]
    const byId = new Map(updates.map(update => [update.id, update]))
    return accounts.map(account => byId.get(account.id) ?? account)
}

/** Merge partial patches into the latest list; `isActive` fences the write (lost ownership returns the input untouched). */
export function applyAccountPatches<T extends { id: string }>(
    accounts: readonly T[],
    patches: readonly { id: string; fields: Partial<T> }[],
    isActive: () => boolean = () => true,
): T[] {
    if (patches.length === 0 || !isActive()) return accounts as T[]
    const byId = new Map<string, Partial<T>>()
    for (const patch of patches) {
        byId.set(patch.id, { ...(byId.get(patch.id) ?? {}), ...patch.fields })
    }
    return accounts.map(account => {
        const fields = byId.get(account.id)
        return fields ? { ...account, ...fields } : account
    })
}
