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

import { uniqueKeyChunks, valuesRows } from './sql-batch.js'

const CHUNK = 500
// Four bound values per tombstone: 200 rows stays under SQLite's 999-variable floor.
const TOMBSTONE_BATCH = 200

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
    // One statement per unique-key chunk: Postgres rejects a multi-row upsert
    // that touches the same (owner, rule) key twice.
    for (const chunk of uniqueKeyChunks(normalized, TOMBSTONE_BATCH, (entry) => entry.id)) {
        const values = valuesRows(chunk.map(({ id, accountId }) => [owner, id, accountId, now]))
        const result = await conn.run(
            `INSERT INTO autopilot_rule_tombstones (owner_sync_user, rule_id, account_id, deleted_at)
             VALUES ${values.sql}
             ON CONFLICT (owner_sync_user, rule_id) DO UPDATE SET
                 account_id = COALESCE(EXCLUDED.account_id, autopilot_rule_tombstones.account_id),
                 deleted_at = EXCLUDED.deleted_at`,
            values.params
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
