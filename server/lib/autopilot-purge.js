// Server-derived Autopilot purge preview and atomic reviewed deletion.
//
// The browser snapshot is never the authority for what exists on the server: a
// preview is built from the owner's rows (paused and active, including rules this
// device has never seen), and a confirm deletes only the exact ids/revisions the
// user reviewed. A row that changed, appeared or disappeared in between is never
// silently removed: the confirm is refused and the caller refreshes the preview.
import { createHash } from 'node:crypto'
import { recordRuleTombstones } from './autopilot-rule-tombstones.js'
import { chunkList, valuesRows } from './sql-batch.js'

const CHUNK = 500
const DELETE_CHUNK = 200

export class PurgeStaleError extends Error {
    constructor(ruleIds) {
        super('Autopilot rules changed since they were reviewed')
        this.name = 'PurgeStaleError'
        this.code = 'stale_preview'
        this.ruleIds = Array.isArray(ruleIds) ? ruleIds.filter(id => typeof id === 'string') : []
    }
}

const revisionOf = (row) => String(Number(row?.updated_at) || 0)

const digest = (entries) => createHash('sha256')
    .update([...entries].sort().join('\n'))
    .digest('hex')

export const previewDigest = (rules) => digest((rules || []).map(rule => `${rule.id}:${rule.revision}`))

const chunksOf = (items) => {
    const out = []
    for (let offset = 0; offset < items.length; offset += CHUNK) out.push(items.slice(offset, offset + CHUNK))
    return out
}

// A selection is either one rule, one account, or explicit all. A rule wins over
// an account so a caller can always narrow to a single row.
export function normalizePurgeSelection(input) {
    const raw = input && typeof input === 'object' ? input : {}
    const ruleId = typeof raw.ruleId === 'string' && raw.ruleId ? raw.ruleId : null
    const accountId = typeof raw.accountId === 'string' && raw.accountId ? raw.accountId : null
    if (ruleId) return { mode: 'rule', ruleId, accountId: null }
    if (accountId) return { mode: 'account', ruleId: null, accountId }
    return { mode: 'all', ruleId: null, accountId: null }
}

// [{ id, revision }] is canonical; [id, revision] pairs and updatedAt aliases are
// accepted so an older client shape still reaches the same validation.
export function normalizePurgeReview(reviewed) {
    if (!Array.isArray(reviewed)) return []
    const out = []
    for (const entry of reviewed) {
        let id
        let revision
        if (Array.isArray(entry)) {
            id = entry[0]
            revision = entry[1]
        } else if (entry && typeof entry === 'object') {
            id = entry.id
            revision = entry.revision ?? entry.updatedAt
        }
        if (typeof id !== 'string' || !id) continue
        out.push({ id, revision: String(Number(revision) || 0) })
    }
    return out
}

export function buildPurgePreview(rows, { selection, localRuleIds, now = Date.now() } = {}) {
    const local = Array.isArray(localRuleIds) ? new Set(localRuleIds.filter(id => typeof id === 'string')) : null
    const normalizedSelection = normalizePurgeSelection(selection)
    const rules = (rows || [])
        .map(row => {
            const revision = revisionOf(row)
            const isActive = Number(row.is_active) === 1
            return {
                id: row.id,
                accountId: row.account_id || null,
                name: row.name || null,
                isActive,
                paused: !isActive,
                serverOnly: local ? !local.has(row.id) : false,
                updatedAt: Number(row.updated_at) || 0,
                revision,
            }
        })
        .sort((a, b) => (a.accountId || '').localeCompare(b.accountId || '') || a.id.localeCompare(b.id))

    const accountMap = new Map()
    for (const rule of rules) {
        const key = rule.accountId || ''
        const entry = accountMap.get(key) || { accountId: rule.accountId, ruleCount: 0, activeCount: 0, pausedCount: 0, serverOnlyCount: 0 }
        entry.ruleCount++
        if (rule.isActive) entry.activeCount++
        else entry.pausedCount++
        if (rule.serverOnly) entry.serverOnlyCount++
        accountMap.set(key, entry)
    }
    const accounts = [...accountMap.values()].sort((a, b) => (a.accountId || '').localeCompare(b.accountId || ''))

    return {
        selection: normalizedSelection,
        generatedAt: now,
        revision: previewDigest(rules),
        rules,
        accounts,
        totals: {
            rules: rules.length,
            active: rules.filter(rule => rule.isActive).length,
            paused: rules.filter(rule => !rule.isActive).length,
            serverOnly: rules.filter(rule => rule.serverOnly).length,
        },
    }
}

const selectionWhere = (selection, params) => {
    const where = ['owner_sync_user = $1']
    if (selection.mode === 'rule') {
        params.push(selection.ruleId)
        where.push(`id = $${params.length}`)
    } else if (selection.mode === 'account') {
        params.push(selection.accountId)
        where.push(`account_id = $${params.length}`)
    }
    return where.join(' AND ')
}

export async function loadPurgePreview(conn, owner, selection, localRuleIds) {
    const normalized = normalizePurgeSelection(selection)
    const params = [owner]
    const rows = await conn.query(
        `SELECT id, account_id, name, is_active, COALESCE(updated_at, 0) AS updated_at
         FROM autopilot_rules WHERE ${selectionWhere(normalized, params)}
         ORDER BY account_id, id`,
        params
    )
    return buildPurgePreview(rows || [], { selection: normalized, localRuleIds })
}

// Rows the confirm must recheck: the exact reviewed ids, or the whole selection
// when the caller reviewed an explicit all.
export async function loadPurgeRowsForReview(conn, owner, { selection, ruleIds } = {}) {
    if (Array.isArray(ruleIds) && ruleIds.length > 0) {
        const rows = []
        for (const ids of chunksOf([...new Set(ruleIds.filter(id => typeof id === 'string'))])) {
            const placeholders = ids.map((_, i) => `$${i + 2}`).join(',')
            rows.push(...(await conn.query(
                `SELECT id, account_id, is_active, COALESCE(updated_at, 0) AS updated_at
                 FROM autopilot_rules WHERE owner_sync_user = $1 AND id IN (${placeholders})`,
                [owner, ...ids]
            ) || []))
        }
        return rows
    }
    const normalized = normalizePurgeSelection(selection)
    const params = [owner]
    return (await conn.query(
        `SELECT id, account_id, is_active, COALESCE(updated_at, 0) AS updated_at
         FROM autopilot_rules WHERE ${selectionWhere(normalized, params)}`,
        params
    )) || []
}

export function comparePurgeReview({ reviewed, currentRows, revision, expectAll = false } = {}) {
    const entries = normalizePurgeReview(reviewed)
    const current = new Map((currentRows || []).map(row => [row.id, revisionOf(row)]))
    const seen = new Set()
    const stale = new Set()
    for (const entry of entries) {
        if (seen.has(entry.id)) stale.add(entry.id)
        seen.add(entry.id)
        const currentRevision = current.get(entry.id)
        if (currentRevision === undefined || currentRevision !== entry.revision) stale.add(entry.id)
    }
    if (expectAll) {
        for (const id of current.keys()) if (!seen.has(id)) stale.add(id)
        for (const id of seen) if (!current.has(id)) stale.add(id)
        if (typeof revision === 'string' && revision) {
            const currentDigest = digest([...current.entries()].map(([id, rev]) => `${id}:${rev}`))
            if (currentDigest !== revision) for (const id of current.keys()) stale.add(id)
        }
    }
    return { ok: stale.size === 0 && entries.length > 0, entries, staleRuleIds: [...stale] }
}

// Matching stats and history go with the exact rules, before the rules are gone
// (a history delete that joins autopilot_rules afterwards would match nothing).
export async function cleanupRuleAuxiliary(tx, ruleIds) {
    let stats = 0
    let history = 0
    for (const ids of chunksOf([...new Set(ruleIds)])) {
        const placeholders = ids.map((_, i) => `$${i + 1}`).join(',')
        stats += (await tx.run(`DELETE FROM autopilot_rule_stats WHERE rule_id IN (${placeholders})`, ids))?.changes || 0
        history += (await tx.run(`DELETE FROM failover_history WHERE rule_id IN (${placeholders})`, ids))?.changes || 0
    }
    return { stats, history }
}

// Chunked owner+revision-checked delete: the chunk is rechecked, then removed with
// one statement. Rows come back in input order; a missing id is reported (strict).
async function deleteRowsChunked(tx, owner, rows, { accountId = null, strict = false } = {}) {
    const deleted = []
    const head = accountId === null ? [owner] : [owner, accountId]
    const headSql = accountId === null ? '' : ' AND account_id = $2'
    for (const chunk of chunkList(rows, DELETE_CHUNK)) {
        const inList = chunk.map((_, i) => `$${i + head.length + 1}`).join(', ')
        const current = await tx.query(
            `SELECT id, COALESCE(updated_at, 0) AS updated_at FROM autopilot_rules
             WHERE owner_sync_user = $1${headSql} AND id IN (${inList})`,
            [...head, ...chunk.map(row => row.id)]
        )
        const revisionById = new Map((current || []).map(row => [row.id, String(Number(row.updated_at) || 0)]))
        const claimed = new Set()
        const matched = []
        for (const row of chunk) {
            const revision = String(Number(row.revision) || 0)
            if (!claimed.has(row.id) && revisionById.get(row.id) === revision) {
                claimed.add(row.id)
                matched.push(row)
            } else if (strict) {
                throw new PurgeStaleError([row.id])
            }
        }
        if (matched.length === 0) continue
        const values = valuesRows(matched.map(row => [row.id, Number(row.revision) || 0]), head.length + 1)
        const returned = await tx.query(
            `DELETE FROM autopilot_rules WHERE owner_sync_user = $1${headSql}
             AND (id, COALESCE(updated_at, 0)) IN (${values.sql}) RETURNING id`,
            [...head, ...values.params]
        )
        const gone = new Set((returned || []).map(row => row.id))
        for (const row of matched) {
            if (gone.has(row.id)) deleted.push(row)
            else if (strict) throw new PurgeStaleError([row.id])
        }
    }
    return deleted
}

// Deletes exactly the reviewed rows, rechecking owner and revision in the same
// statement. A changed row rolls the whole transaction back via PurgeStaleError.
// Every deleted id gets a durable tombstone in this same transaction, so a stale
// device replaying /sync or /sync-batch cannot recreate it afterwards.
export async function deleteReviewedPurgeRules(tx, owner, reviewed, accountIdsById = new Map()) {
    const entries = normalizePurgeReview(reviewed)
    if (entries.length === 0) throw new PurgeStaleError([])
    const deletedRuleIds = (await deleteRowsChunked(tx, owner, entries, { strict: true })).map(row => row.id)
    const auxiliary = await cleanupRuleAuxiliary(tx, deletedRuleIds)
    const deletedRules = entries.map(entry => ({ id: entry.id, updated_at: Number(entry.revision) || 0 }))
    const tombstoned = await recordRuleTombstones(
        tx,
        owner,
        deletedRules.map(rule => ({ id: rule.id, accountId: accountIdsById?.get?.(rule.id) || null }))
    )
    return {
        deleted: deletedRuleIds.length,
        deletedRuleIds,
        deletedRules,
        tombstonedRuleIds: deletedRuleIds,
        tombstoned,
        ...auxiliary,
    }
}

// Compatibility path for clients that only know the account-wide DELETE: take a
// server-side snapshot inside the transaction and remove exactly that snapshot.
// A rule created after the snapshot (or changed while it runs) survives.
export async function deleteAccountRulesSnapshot(tx, owner, accountId) {
    const snapshot = (await tx.query(
        `SELECT id, COALESCE(updated_at, 0) AS updated_at FROM autopilot_rules
         WHERE account_id = $1 AND owner_sync_user = $2`,
        [accountId, owner]
    )) || []
    const deletedRows = await deleteRowsChunked(
        tx,
        owner,
        snapshot.map(row => ({ id: row.id, revision: row.updated_at })),
        { accountId }
    )
    const deletedRuleIds = deletedRows.map(row => row.id)
    const deletedRules = deletedRows.map(row => ({ id: row.id, updated_at: Number(row.revision) || 0 }))
    const auxiliary = await cleanupRuleAuxiliary(tx, deletedRuleIds)
    const tombstoned = await recordRuleTombstones(tx, owner, deletedRules.map(rule => ({ id: rule.id, accountId })))
    return {
        changes: deletedRuleIds.length,
        deletedRuleIds,
        deletedRules,
        tombstonedRuleIds: deletedRuleIds,
        tombstoned,
        ...auxiliary,
    }
}
