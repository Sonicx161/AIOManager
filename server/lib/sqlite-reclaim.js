// Bounded freelist reclaim for SQLite: incremental_vacuum frees a capped
// number of pages per run and never touches live rows, unlike full VACUUM.

async function freelistCount(db) {
    const rows = await db.pragma('freelist_count')
    const row = Array.isArray(rows) ? rows[0] : rows
    const value = row ? Number(row.freelist_count ?? row['freelist_count']) : NaN
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

// Skips immediately below the threshold; accepts the app db facade or a raw client.
export async function reclaimSqliteFreelist(db, { minFreelistPages = 512, maxPagesPerRun = 512 } = {}) {
    if (!db || (db.type && db.type !== 'sqlite')) {
        return { skipped: true, reason: db && db.type === 'postgres' ? 'postgres' : 'no-db', freelistPages: null, reclaimedPages: 0 }
    }
    const before = await freelistCount(db)
    if (before < minFreelistPages) {
        return { skipped: true, reason: 'below-threshold', freelistPages: before, reclaimedPages: 0 }
    }
    const cap = Number.isFinite(maxPagesPerRun) && maxPagesPerRun > 0 ? Math.floor(maxPagesPerRun) : 512
    await db.exec(`PRAGMA incremental_vacuum(${cap})`)
    const after = await freelistCount(db)
    return { skipped: false, reason: 'reclaimed', freelistPages: after, beforeFreelistPages: before, reclaimedPages: Math.max(0, before - after) }
}
