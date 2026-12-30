// Key-order-insensitive JSON stringify: object keys sorted recursively, array
// order preserved. Matches JSON.stringify semantics for values JSON cannot
// represent: object entries with undefined/function/symbol values are dropped,
// array entries (including holes) become null, and a top-level
// undefined/function/symbol serializes as the literal 'undefined'.
// Recursion is depth-bounded so absurdly deep server-parsed blobs fail with a
// clear Error instead of a stack-overflow RangeError.

const MAX_DEPTH = 100

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === 'object' && !Array.isArray(value)

function stringifyAtDepth(value: unknown, depth: number): string {
    if (depth > MAX_DEPTH) throw new Error('JSON value is nested too deeply to canonicalize.')
    if (Array.isArray(value)) {
        const parts: string[] = []
        for (let i = 0; i < value.length; i++) {
            const entry = value[i]
            parts.push(entry === undefined || typeof entry === 'function' || typeof entry === 'symbol' ? 'null' : stringifyAtDepth(entry, depth + 1))
        }
        return `[${parts.join(',')}]`
    }
    if (isPlainObject(value)) {
        const keys = Object.keys(value).sort().filter(k => {
            const v = value[k]
            return v !== undefined && typeof v !== 'function' && typeof v !== 'symbol'
        })
        return `{${keys.map(k => `${JSON.stringify(k)}:${stringifyAtDepth(value[k], depth + 1)}`).join(',')}}`
    }
    const serialized = JSON.stringify(value)
    return serialized === undefined ? 'undefined' : serialized
}

/** Key-order-insensitive JSON stringify: object keys sorted recursively, array order preserved. */
export function canonicalJsonStringify(value: unknown): string {
    return stringifyAtDepth(value, 0)
}
