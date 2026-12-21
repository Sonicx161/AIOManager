/** Key-sorted JSON so key reordering does not read as a change; circular refs become "[Circular]". */
export function stableStringify(value: unknown): string {
    const normalize = (input: unknown, ancestors = new WeakSet<object>()): unknown => {
        if (input === undefined) return undefined
        if (input === null || typeof input !== 'object') return input
        const objectInput = input as object
        if (ancestors.has(objectInput)) return '[Circular]'
        ancestors.add(objectInput)
        try {
            if (Array.isArray(input)) {
                return input.map((item) => normalize(item, ancestors)).filter((item) => item !== undefined)
            }
            return Object.keys(input as Record<string, unknown>)
                .sort()
                .reduce<Record<string, unknown>>((acc, key) => {
                    const next = normalize((input as Record<string, unknown>)[key], ancestors)
                    if (next !== undefined) acc[key] = next
                    return acc
                }, {})
        } finally {
            ancestors.delete(objectInput)
        }
    }
    return JSON.stringify(normalize(value))
}
