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
