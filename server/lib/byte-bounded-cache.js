// A Map with a hard byte budget next to an optional entry cap. Eviction is
// oldest-first and the byte total tracks every replace, delete, evict and clear.
export function createByteBoundedCache({ maxBytes = Infinity, maxEntries = Infinity, sizeOf = () => 0 } = {}) {
    const entries = new Map()
    let bytes = 0

    const drop = (key) => {
        const entry = entries.get(key)
        if (!entry) return false
        entries.delete(key)
        bytes -= entry.bytes
        return true
    }

    return {
        get: (key) => entries.get(key)?.value,
        has: (key) => entries.has(key),
        set(key, value) {
            const size = Math.max(0, Number(sizeOf(value)) || 0)
            // A value that cannot be stored must not evict the entry already there.
            if (maxBytes <= 0 || maxEntries <= 0 || size > maxBytes) return false
            drop(key)
            entries.set(key, { value, bytes: size })
            bytes += size
            while (entries.size > 0 && (bytes > maxBytes || entries.size > maxEntries)) {
                drop(entries.keys().next().value)
            }
            return entries.has(key)
        },
        delete: drop,
        clear() {
            entries.clear()
            bytes = 0
        },
        // Drops entries from the oldest end while the predicate holds; Map order
        // is insertion order, so this is O(number dropped) for TTL-style sweeps.
        evictWhile(predicate) {
            for (const [key, entry] of entries) {
                if (!predicate(entry.value, key)) break
                drop(key)
            }
        },
        get size() { return entries.size },
        get bytes() { return bytes },
        get maxBytes() { return maxBytes },
        keys: () => entries.keys(),
        values: () => entries.values(),
        entries: () => entries.entries(),
        [Symbol.iterator]: () => entries.entries(),
    }
}
