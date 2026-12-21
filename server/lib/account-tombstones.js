import db from '../db.js'
import { ACTIVITY_COUNT_EVENTS, ACTIVITY_COUNT_SNAPSHOTS, adjustActivityCount } from './activity-counts.js'

// Accounts whose server state an owner deleted. Rule and credential writes for them are
// refused until an explicit restore, so a stale device cannot recreate the rows.
export const ACCOUNT_DELETED_ERROR = 'This account was deleted. Restore it before saving rules or sign-ins.'

const lockTails = new Map()

function acquireLocal(key) {
    const previous = lockTails.get(key) || Promise.resolve()
    let release
    const current = new Promise(resolve => { release = resolve })
    const tail = previous.then(() => current)
    lockTails.set(key, tail)
    return previous.then(() => () => {
        release()
        if (lockTails.get(key) === tail) lockTails.delete(key)
    })
}

const clientConn = (client) => {
    const conn = {
        type: 'postgres',
        query: (sql, params) => client.query(sql, params).then(r => r.rows),
        get: (sql, params) => client.query(sql, params).then(r => r.rows[0]),
        run: (sql, params) => client.query(sql, params).then(r => ({ changes: r.rowCount })),
        exec: (sql) => client.query(sql).then(() => {}),
        tx: async (fn) => {
            await client.query('BEGIN')
            try {
                const result = await fn(conn)
                await client.query('COMMIT')
                return result
            } catch (err) {
                await client.query('ROLLBACK').catch(() => {})
                throw err
            }
        },
    }
    return conn
}

// One serialized section per owner+account: a tombstone check and the write it guards,
// or a server-state deletion, never interleave. Postgres also takes session advisory
// locks so separate server processes serialize on the same keys. fn receives the
// connection to use for every guarded query: on Postgres it is the client holding the
// locks, so the section never needs a second pool connection.
export async function withAccountWriteLock(owner, accountIds, fn) {
    const keys = [...new Set((accountIds || []).filter(id => typeof id === 'string' && id))].sort().map(id => JSON.stringify([owner, id]))
    const releases = []
    let client = null
    try {
        for (const key of keys) releases.push(await acquireLocal(key))
        if (db.type === 'postgres' && keys.length > 0) {
            client = await db.pool.connect()
            for (const key of keys) await client.query('SELECT pg_advisory_lock(hashtext($1))', [key])
        }
        return await fn(client ? clientConn(client) : db)
    } finally {
        if (client) {
            let broken = false
            try { await client.query('SELECT pg_advisory_unlock_all()') } catch { broken = true }
            client.release(broken)
        }
        for (const release of releases.reverse()) release()
    }
}

export async function recordAccountTombstone(tx, owner, accountId, now = Date.now()) {
    await tx.run(
        `INSERT INTO account_server_tombstones (sync_user, account_id, deleted_at) VALUES ($1, $2, $3)
         ON CONFLICT (sync_user, account_id) DO UPDATE SET deleted_at = excluded.deleted_at`,
        [owner, accountId, now]
    )
}

// A deleted account's watch history: the bare scope and every `accountId::connectionId`
// scope. The prefix is compared literally and case-sensitively (LIKE would treat _ and %
// inside an imported id as wildcards, and is case-insensitive on SQLite). An imported id
// may itself contain '::', so scopes that belong to another known account of the same
// owner (`acct::other` and its own scopes) are left alone.
const ACTIVITY_DELETE_SCOPES = 200

// Same test as `[...known].some(other => id === other || id.startsWith(other + '::'))`
// without rescanning the set: an owner is the id itself or one of its '::' prefixes.
function otherOwnerLookup(known) {
    return (id) => {
        if (known.has(id)) return true
        for (let i = id.indexOf('::'); i !== -1; i = id.indexOf('::', i + 2)) {
            if (known.has(id.slice(0, i))) return true
        }
        return false
    }
}

export async function deleteAccountActivity(tx, owner, accountId, liveAccountIds = []) {
    const scoped = `${accountId}::`
    const known = new Set([...liveAccountIds].map(String).filter(id => id !== accountId && id.startsWith(scoped)))
    const sources = [
        ['server_credentials', 'sync_user'],
        ['account_canonical_addons', 'sync_user'],
        ['account_addon_destinations', 'sync_user'],
        ['autopilot_rules', 'owner_sync_user'],
        ['account_server_tombstones', 'sync_user'],
    ]
    // One round trip for every source table: these rows protect the scopes they own.
    // Placeholders are distinct per select because the SQLite layer binds each one.
    const discovered = await tx.query(
        sources.map(([table, ownerColumn], i) =>
            `SELECT account_id FROM ${table} WHERE ${ownerColumn} = $${i * 3 + 1} AND substr(account_id, 1, length(CAST($${i * 3 + 2} AS TEXT))) = CAST($${i * 3 + 3} AS TEXT)`
        ).join(' UNION '),
        sources.flatMap(() => [owner, scoped, scoped])
    )
    for (const r of discovered || []) known.add(String(r.account_id))
    const ownedByOther = otherOwnerLookup(known)

    const targets = new Set([accountId])
    for (const table of ['activity_events', 'activity_snapshots']) {
        const scopes = await tx.query(
            `SELECT DISTINCT account_id FROM ${table} WHERE sync_user = $1 AND substr(account_id, 1, length(CAST($2 AS TEXT))) = CAST($3 AS TEXT)`,
            [owner, scoped, scoped]
        )
        for (const r of scopes || []) {
            const id = String(r.account_id)
            if (!ownedByOther(id)) targets.add(id)
        }
    }

    // Bounded id lists: one index scan per statement instead of one per scope, without
    // ever yielding inside the caller's transaction (SQLite shares one connection).
    const targetList = [...targets]
    for (const [table, kind] of [['activity_events', ACTIVITY_COUNT_EVENTS], ['activity_snapshots', ACTIVITY_COUNT_SNAPSHOTS]]) {
        let removed = 0
        for (let i = 0; i < targetList.length; i += ACTIVITY_DELETE_SCOPES) {
            const chunk = targetList.slice(i, i + ACTIVITY_DELETE_SCOPES)
            const inList = chunk.map((_, j) => `$${j + 2}`).join(', ')
            removed += Number((await tx.run(`DELETE FROM ${table} WHERE sync_user = $1 AND account_id IN (${inList})`, [owner, ...chunk]))?.changes ?? 0)
        }
        await adjustActivityCount(tx, owner, kind, -Math.max(0, removed))
    }
}

export async function liftAccountTombstone(owner, accountId) {
    const result = await db.run('DELETE FROM account_server_tombstones WHERE sync_user = $1 AND account_id = $2', [owner, accountId])
    return result?.changes || 0
}

// SQLite allows at most 32,766 bound variables per statement, so large id lists go in batches.
const TOMBSTONE_ID_CHUNK = 500

export async function tombstonedAccountIds(owner, accountIds, conn = db) {
    const ids = [...new Set((accountIds || []).filter(id => typeof id === 'string' && id))]
    if (!owner || ids.length === 0) return new Set()
    const tombstoned = new Set()
    for (let start = 0; start < ids.length; start += TOMBSTONE_ID_CHUNK) {
        const chunk = ids.slice(start, start + TOMBSTONE_ID_CHUNK)
        const rows = await conn.query(
            `SELECT account_id FROM account_server_tombstones WHERE sync_user = $1 AND account_id IN (${chunk.map((_, i) => `$${i + 2}`).join(',')})`,
            [owner, ...chunk]
        )
        for (const row of rows) tombstoned.add(row.account_id)
    }
    return tombstoned
}

export async function isAccountTombstoned(owner, accountId, conn = db) {
    return (await tombstonedAccountIds(owner, [accountId], conn)).has(accountId)
}
