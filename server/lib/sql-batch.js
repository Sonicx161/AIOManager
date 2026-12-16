// Shared helpers for chunked multi-row statements: split a list and expand rows
// into one VALUES list with sequential $n placeholders (rewritten to ? on SQLite).

export function chunkList(items, size) {
    const list = Array.isArray(items) ? items : []
    const step = Math.max(1, Number(size) || 1)
    const out = []
    for (let i = 0; i < list.length; i += step) out.push(list.slice(i, i + step))
    return out
}

// Like chunkList, but no chunk repeats a key (Postgres rejects a multi-row upsert
// that touches the same conflict key twice); a repeated key starts the next chunk.
export function uniqueKeyChunks(items, size, keyOf = (item) => item) {
    const step = Math.max(1, Number(size) || 1)
    const chunks = []
    let current = []
    let keys = new Set()
    for (const item of items || []) {
        const key = keyOf(item)
        if (current.length >= step || keys.has(key)) {
            if (current.length) chunks.push(current)
            current = []
            keys = new Set()
        }
        current.push(item)
        keys.add(key)
    }
    if (current.length) chunks.push(current)
    return chunks
}

// rows: arrays of equal column count. Returns { sql: '($1, $2), ($3, $4)', params }.
export function valuesRows(rows, startIndex = 1) {
    const params = []
    let n = startIndex
    const tuples = rows.map((row) => {
        const cells = row.map((value) => {
            params.push(value)
            return `$${n++}`
        })
        return `(${cells.join(', ')})`
    })
    return { sql: tuples.join(', '), params }
}
