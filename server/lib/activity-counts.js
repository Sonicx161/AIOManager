import db from '../db.js'

// Per-user activity totals, maintained in the same transaction as every write that
// changes the row counts; an unseeded row is reconciled once against COUNT(*).
export const ACTIVITY_COUNT_EVENTS = 'events'
export const ACTIVITY_COUNT_SNAPSHOTS = 'snapshots'

export async function adjustActivityCount(conn, syncUser, kind, delta) {
    if (!syncUser || !delta) return
    await conn.run(
        `INSERT INTO activity_counts (sync_user, kind, total, seeded) VALUES ($1, $2, $3, 0)
         ON CONFLICT (sync_user, kind) DO UPDATE SET total = activity_counts.total + excluded.total`,
        [syncUser, kind, delta]
    )
}

async function readWithin(tx, syncUser, kind, countSql) {
    await tx.run(
        `INSERT INTO activity_counts (sync_user, kind, total, seeded) VALUES ($1, $2, 0, 0)
         ON CONFLICT (sync_user, kind) DO NOTHING`,
        [syncUser, kind]
    )
    // The row lock serializes the recount against writers: one either committed first
    // (COUNT sees it, exact replaces provisional) or waits and its delta lands after.
    const lock = tx.type === 'postgres' ? ' FOR UPDATE' : ''
    const row = await tx.get(
        `SELECT total, seeded FROM activity_counts WHERE sync_user = $1 AND kind = $2${lock}`,
        [syncUser, kind]
    )
    if (row && Number(row.seeded) === 1) return Number(row.total) || 0
    const exactRow = await tx.get(countSql, [syncUser])
    const exact = Number(exactRow?.count ?? exactRow?.total ?? 0) || 0
    await tx.run(
        'UPDATE activity_counts SET total = $1, seeded = 1 WHERE sync_user = $2 AND kind = $3',
        [exact, syncUser, kind]
    )
    return exact
}

// Exact per-user total: the maintained counter once seeded, otherwise a one-time
// COUNT(*) that also seeds it. Falls back to a plain COUNT on a read-only database.
export async function readActivityCount(syncUser, kind, countSql, conn = db) {
    // Fast path: a seeded row is already exact, so a single indexed lookup serves the poll.
    const cached = await conn.get(
        'SELECT total, seeded FROM activity_counts WHERE sync_user = $1 AND kind = $2',
        [syncUser, kind]
    ).catch(() => null)
    if (cached && Number(cached.seeded) === 1) return Number(cached.total) || 0
    try {
        return await conn.tx((tx) => readWithin(tx, syncUser, kind, countSql))
    } catch (txErr) {
        let row
        try {
            row = await conn.get(countSql, [syncUser])
        } catch {
            throw txErr
        }
        if (row == null) throw txErr
        return Number(row?.count ?? row?.total ?? 0) || 0
    }
}
