interface LibraryRowIdentity {
    _id: string
    _mtime?: unknown
}

export function newestLibraryRows<T>(rows: readonly T[], identityOf: (row: T) => LibraryRowIdentity): T[] {
    const unique = new Map<string, { row: T; modifiedAt: number }>()
    for (const row of rows) {
        const { _id: id, _mtime: mtime } = identityOf(row)
        if (typeof id !== 'string' || !id) throw new Error('Stremio returned a library row without an ID')
        const parsed = typeof mtime === 'string' ? Date.parse(mtime) : NaN
        const modifiedAt = Number.isFinite(parsed) ? parsed : -Infinity
        const previous = unique.get(id)
        if (!previous || modifiedAt > previous.modifiedAt) unique.set(id, { row, modifiedAt })
    }
    return [...unique.values()].map(entry => entry.row)
}
