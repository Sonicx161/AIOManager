const keyCounts = new WeakMap<object, number>()

/** Object key count, cached per record identity so a selector returns a stable number. */
export function keyCount(record: Record<string, unknown>): number {
    const cached = keyCounts.get(record)
    if (cached !== undefined) return cached
    const count = Object.keys(record).length
    keyCounts.set(record, count)
    return count
}

/** One string that changes only when a row's identity or label changes. */
// Rows are length-prefixed, so a control character in a name can never fake the framing.
export function directoryKey(rows: readonly string[]): string {
    return rows.map(row => `${row.length}:${row}`).join('')
}

// Keep only IDs and labels for this mount. Sync status changes can reuse the directory key.
export function createAccountDirectorySelector<A extends { id: string; name?: string }>(
    displayOf: (account: A) => string | undefined,
): (accounts: readonly A[]) => string {
    let previous: Array<readonly [string, string]> | null = null
    let previousKey = ''
    const display = (account: A): string => account.name || displayOf(account) || ''
    return (accounts) => {
        if (previous && previous.length === accounts.length) {
            let same = true
            for (let index = 0; index < accounts.length; index++) {
                if (accounts[index].id !== previous[index][0] || display(accounts[index]) !== previous[index][1]) {
                    same = false
                    break
                }
            }
            if (same) return previousKey
        }
        const rows: Array<readonly [string, string]> = accounts.map(account => [account.id, display(account)])
        previous = rows
        previousKey = directoryKey(rows.map(([id, label]) => `${id}\u0000${label}`))
        return previousKey
    }
}

export function parseDirectory(key: string): Array<[string, string]> {
    if (!key) return []
    const rows: string[] = []
    let index = 0
    while (index < key.length) {
        const colon = key.indexOf(':', index)
        if (colon < 0) break
        const length = Number(key.slice(index, colon))
        if (!Number.isInteger(length) || length < 0) break
        const start = colon + 1
        rows.push(key.slice(start, start + length))
        index = start + length
    }
    return rows.map(row => {
        const split = row.indexOf('\u0000')
        return split < 0 ? [row, ''] : [row.slice(0, split), row.slice(split + 1)]
    })
}
