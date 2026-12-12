// Durable owner+rule deletion markers ("tombstones") for Autopilot rules.
//
// A purge physically removes a rule row, so a stale device that still has the
// rule locally could re-POST it to /api/autopilot/sync or /sync-batch and
// resurrect it. A tombstone is written in the SAME transaction as the delete
// and is never removed by a normal rule write, so the replayed id is refused.
//
// Response contract (implemented by the Autopilot routes, consumed by clients):
//   single /sync      -> 409 { success:false, purged:true, ruleId, code:'rule_purged', error }
//   /sync-batch       -> 200 { results:[{ id, ok:false, purged:true, code:'rule_purged', error }] }
//                        (other entries in the batch are still processed normally)
// A client that wants the rule back must create it with a NEW id; ids that were
// never purged (including brand-new ids in the same batch) keep working.
import db from '../db.js'

const CHUNK = 500

export const RULE_PURGED_ERROR = 'This Autopilot rule was deleted. Create a new rule instead.'

// One shape for both routes so the client can branch on `purged`/`code`.
export const rulePurgedResult = (id) => ({
    id,
    ok: false,
    purged: true,
    code: 'rule_purged',
    error: RULE_PURGED_ERROR,
})

const chunksOf = (items) => {
    const out = []
    for (let offset = 0; offset < items.length; offset += CHUNK) out.push(items.slice(offset, offset + CHUNK))
    return out
}

const normalizeEntries = (entries) => {
    const out = []
    for (const entry of entries || []) {
        if (typeof entry === 'string' && entry) out.push({ id: entry, accountId: null })
        else if (entry && typeof entry.id === 'string' && entry.id) {
            out.push({ id: entry.id, accountId: typeof entry.accountId === 'string' && entry.accountId ? entry.accountId : null })
        }
    }
    return [...new Map(out.map(entry => [entry.id, entry])).values()]
}

// Idempotent: a second delete of the same id keeps the earliest marker meaning
// (the id stays blocked) and only refreshes its timestamp/account metadata.
export async function recordRuleTombstones(conn, owner, entries, now = Date.now()) {
    if (!owner || typeof owner !== 'string') return 0
    const normalized = normalizeEntries(entries)
    let recorded = 0
    for (const { id, accountId } of normalized) {
        const result = await conn.run(
            `INSERT INTO autopilot_rule_tombstones (owner_sync_user, rule_id, account_id, deleted_at)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (owner_sync_user, rule_id) DO UPDATE SET
                 account_id = COALESCE(EXCLUDED.account_id, autopilot_rule_tombstones.account_id),
                 deleted_at = EXCLUDED.deleted_at`,
            [owner, id, accountId, now]
        )
        recorded += result?.changes || 0
    }
    return recorded
}

export async function purgedRuleIds(conn, owner, ruleIds) {
    const ids = [...new Set((ruleIds || []).filter(id => typeof id === 'string' && id))]
    const purged = new Set()
    if (!owner || ids.length === 0) return purged
    for (const chunk of chunksOf(ids)) {
        const placeholders = chunk.map((_, i) => `$${i + 2}`).join(',')
        const rows = await conn.query(
            `SELECT rule_id FROM autopilot_rule_tombstones WHERE owner_sync_user = $1 AND rule_id IN (${placeholders})`,
            [owner, ...chunk]
        )
        for (const row of rows || []) purged.add(row.rule_id)
    }
    return purged
}

export async function isRulePurged(conn, owner, ruleId) {
    return (await purgedRuleIds(conn, owner, [ruleId])).has(ruleId)
}

// ---------------------------------------------------------------------------
// Owner-scoped write lock
//
// SQLite already serializes write transactions in-process; Postgres needs an
// advisory lock so the purge transaction and a replaying sync transaction can
// never interleave their tombstone check and rule write. Keys are plain strings
// (for example `rule:<id>` and `account:<id>`) and are always acquired sorted.
// ---------------------------------------------------------------------------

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

export async function withAutopilotWriteLock(owner, keys, fn) {
    const lockKeys = [...new Set((keys || []).filter(key => typeof key === 'string' && key))]
        .sort()
        .map(key => JSON.stringify([owner || '', key]))
    const releases = []
    let client = null
    try {
        for (const key of lockKeys) releases.push(await acquireLocal(key))
        if (db.type === 'postgres' && lockKeys.length > 0) {
            client = await db.pool.connect()
            for (const key of lockKeys) await client.query('SELECT pg_advisory_lock(hashtext($1))', [key])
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
