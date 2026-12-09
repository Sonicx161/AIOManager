/** Stable descending sort with each key computed once (Schwartzian transform). */
export function sortByDescendingKey<T>(items: readonly T[], key: (item: T) => number): T[] {
    return items
        .map((item, index) => ({ item, index, key: key(item) }))
        .sort((a, b) => (b.key - a.key) || (a.index - b.index))
        .map(entry => entry.item)
}

/** First item with the largest key; equal keys keep the earliest item. */
export function maxByNumericKey<T>(items: readonly T[], key: (item: T) => number): T | undefined {
    let best: T | undefined
    let bestKey = 0
    let first = true
    for (const item of items) {
        const value = key(item)
        if (first || value > bestKey) {
            best = item
            bestKey = value
            first = false
        }
    }
    return best
}
