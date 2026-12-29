import { autopilotDb as db, withWriteMeta } from '../write-tripwire.js'
import { encrypt, decrypt, generateRandomKey } from '../../crypto.js'
import { PRIMARY_KEY } from '../../keys.js'
import { SWAP_WINDOW_MS } from './conflict-state.js'

export function newHistoryId() {
    return generateRandomKey().substring(0, 16)
}

export function createHistory({ fastify, nowMs }) {
    const recordFailoverHistory = async (rule, type, message, primaryUrl, activeUrl, metadata = null, latencyMs = null) => {
        try {
            const id = generateRandomKey().substring(0, 16)

            const encryptedPrimary = encrypt(primaryUrl, PRIMARY_KEY)
            const encryptedActive = encrypt(activeUrl, PRIMARY_KEY)
            const encryptedMsg = encrypt(message, PRIMARY_KEY)
            const encryptedMeta = metadata ? encrypt(JSON.stringify(metadata), PRIMARY_KEY) : null

            const mutationMeta = { kind: 'mutation', ruleIds: rule?.id != null ? [rule.id] : [] }
            await withWriteMeta(mutationMeta, () => db.run(`
                INSERT INTO failover_history (id, timestamp, type, rule_id, account_id, primary_name, backup_name, message, metadata, latency_ms)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
            `, [id, nowMs(), type, rule.id, rule.account_id, encryptedPrimary, encryptedActive, encryptedMsg, encryptedMeta, latencyMs]))

            // High-Scale Optimization: Keep only 10 records per account.
            // NOTE: $1 is used twice. For SQLite, the db layer converts $N to ?,
            // so we must pass every param twice in the params array.
            const owner = rule.owner_sync_user !== undefined
                ? rule.owner_sync_user
                : ((await db.get('SELECT owner_sync_user FROM autopilot_rules WHERE id = $1', [rule.id]))?.owner_sync_user ?? null)
            const ownerScope = owner ? 'rule_id IN (SELECT id FROM autopilot_rules WHERE owner_sync_user = $2)' : 'rule_id = $2'
            const ownerScopeInner = owner ? 'rule_id IN (SELECT id FROM autopilot_rules WHERE owner_sync_user = $4)' : 'rule_id = $4'
            const scopeKey = owner || rule.id
            await withWriteMeta(mutationMeta, () => db.run(`
                DELETE FROM failover_history
                WHERE account_id = $1 
                AND ${ownerScope}
                AND id NOT IN (
                    SELECT id FROM (
                        SELECT id FROM failover_history 
                        WHERE account_id = $3 
                        AND ${ownerScopeInner}
                        ORDER BY timestamp DESC 
                        LIMIT 10
                    ) AS x
                )
                AND NOT (type IN ('failover', 'recovery', 'contested') AND timestamp > $5)
            `, [rule.account_id, scopeKey, rule.account_id, scopeKey, nowMs() - SWAP_WINDOW_MS]))
        } catch (err) {
            fastify.log.error({ category: 'Autopilot' }, `History record failed: ${err.message}`)
        }
    }

    // Runs inside the rule-commit transaction: the history row and the
    // owner-isolated retention delete commit or roll back with the rule update.
    const insertFailoverHistoryTx = async (conn, record) => {
        const meta = { kind: 'mutation', ruleIds: record.ruleId != null ? [record.ruleId] : [] }
        const encryptedPrimary = encrypt(record.primaryUrl, PRIMARY_KEY)
        const encryptedActive = encrypt(record.targetActiveUrl, PRIMARY_KEY)
        const encryptedMsg = encrypt(record.msg, PRIMARY_KEY)
        const encryptedMeta = record.metadata ? encrypt(JSON.stringify(record.metadata), PRIMARY_KEY) : null
        await withWriteMeta(meta, () => conn.run(`
            INSERT INTO failover_history (id, timestamp, type, rule_id, account_id, primary_name, backup_name, message, metadata, latency_ms)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        `, [record.id, record.timestamp, record.type, record.ruleId, record.accountId, encryptedPrimary, encryptedActive, encryptedMsg, encryptedMeta, record.latencyMs ?? null]))

        const owner = record.ownerSyncUser !== undefined
            ? record.ownerSyncUser
            : ((await conn.get('SELECT owner_sync_user FROM autopilot_rules WHERE id = $1', [record.ruleId]))?.owner_sync_user ?? null)
        const ownerScope = owner ? 'rule_id IN (SELECT id FROM autopilot_rules WHERE owner_sync_user = $2)' : 'rule_id = $2'
        const ownerScopeInner = owner ? 'rule_id IN (SELECT id FROM autopilot_rules WHERE owner_sync_user = $4)' : 'rule_id = $4'
        const scopeKey = owner || record.ruleId
        await withWriteMeta(meta, () => conn.run(`
            DELETE FROM failover_history
            WHERE account_id = $1
            AND ${ownerScope}
            AND id NOT IN (
                SELECT id FROM (
                    SELECT id FROM failover_history
                    WHERE account_id = $3
                    AND ${ownerScopeInner}
                    ORDER BY timestamp DESC
                    LIMIT 10
                ) AS x
            )
            AND NOT (type IN ('failover', 'recovery', 'contested') AND timestamp > $5)
        `, [record.accountId, scopeKey, record.accountId, scopeKey, record.timestamp - SWAP_WINDOW_MS]))
    }

    // Post-commit annotation only: the notification outcome is merged into the
    // history row that already committed with the rule update.
    const annotateFailoverHistory = async (id, fields) => {
        try {
            const row = await db.get('SELECT rule_id, metadata FROM failover_history WHERE id = $1', [id])
            if (!row?.metadata) return
            let metadata
            try { metadata = JSON.parse(decrypt(row.metadata, PRIMARY_KEY)) } catch { return }
            if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return
            if ('notified' in fields) metadata.notified = fields.notified
            if ('notifiedOk' in fields) metadata.notifiedOk = fields.notifiedOk
            const meta = { kind: 'mutation', ruleIds: row.rule_id != null ? [row.rule_id] : [] }
            await withWriteMeta(meta, () => db.run('UPDATE failover_history SET metadata = $1 WHERE id = $2', [encrypt(JSON.stringify(metadata), PRIMARY_KEY), id]))
        } catch (err) {
            fastify.log.error({ category: 'Autopilot' }, `History annotate failed: ${err.message}`)
        }
    }

    return { recordFailoverHistory, insertFailoverHistoryTx, annotateFailoverHistory, newHistoryId }
}
