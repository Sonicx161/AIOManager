import { autopilotDb as db, withWriteMeta } from '../write-tripwire.js'
import { encrypt } from '../../crypto.js'
import { sealListText } from '../../lib/compressed-seal.js'
import { PRIMARY_KEY } from '../../keys.js'
import { stableStringify } from '../../lib/stable-stringify.js'

export { stableStringify }

// Compares plaintext (never encrypted blobs: the random IV makes those always differ).
// A null key has nothing to compare against, so the next list is not stringified.
export const addonListChanged = (storedKey, nextList) => storedKey == null || storedKey !== stableStringify(nextList ?? null)

// One statement per chunk instead of one per rule; the per-row optimistic guard and
// version bump still decide each row, exactly like the old zero-changes result.
async function runFullRuleUpdateBatch(conn, updates) {
    if (!updates || updates.length === 0) return []
    // The tripwire's guarded transaction connection exposes only query/get/run, so the
    // engine's database type (not the connection's) selects the dialect.
    const postgres = db.type === 'postgres'
    const rows = []
    const params = []
    updates.forEach((update, i) => {
        const [activeUrl, addonList, now, ruleId, readVersion] = update.ruleParams
        const b = i * 5
        rows.push(postgres
            ? `($${b + 1}::text, $${b + 2}::text, $${b + 3}::bigint, $${b + 4}::text, $${b + 5}::bigint)`
            : `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5})`)
        params.push(activeUrl ?? null, addonList ?? null, now, ruleId, readVersion ?? 0)
    })
    const bump = postgres
        ? 'GREATEST(COALESCE(r.updated_at, 0) + 1, v.now)'
        : 'MAX(COALESCE(r.updated_at, 0) + 1, v.now)'
    return withWriteMeta({ kind: 'mutation', ruleIds: updates.map(u => u.ruleParams?.[3]) }, () => conn.query(`
        WITH v(active_url, addon_list, now, id, read_version) AS (VALUES ${rows.join(',')})
        UPDATE autopilot_rules AS r
        SET active_url = COALESCE(v.active_url, r.active_url),
            addon_list = COALESCE(v.addon_list, r.addon_list),
            updated_at = ${bump}
        FROM v
        WHERE r.id = v.id AND COALESCE(r.updated_at, 0) = v.read_version
        RETURNING ${postgres ? 'r.id' : 'id'}
    `, params))
}

export function createCommit({ nowMs, setRuleRuntimeState, getRuleRuntimeState, onTransitionError, RULE_HEARTBEAT_MS, insertFailoverHistoryTx = null }) {
    // Publishes the runtime state and returns the pending write (or null when nothing is due).
    const planCommit = ({ rule, stabilization, needsSync, syncSucceeded, hasChanged, decryptedActiveUrl, targetActiveUrl, reconciledList, updatedAddonList, storedAddonListKey, shouldUpdateNotificationTime }) => {
        const previous = getRuleRuntimeState(rule.id)
        const now = nowMs()
        // Counters live per target in memory; the stored snapshot is written only with a decision.
        const needsStatsUpdate = hasChanged && syncSucceeded
        const needsColdUpdate = needsSync && syncSucceeded
        const lastNotificationToSave = shouldUpdateNotificationTime ? now : (rule.last_notification || 0)

        setRuleRuntimeState(rule.id, {
            accountId: rule.account_id,
            lastCheck: now,
            lastNotification: lastNotificationToSave,
            stabilization,
            persistedStabilization: previous?.persistedStabilization,
            activeUrl: needsSync && !syncSucceeded ? decryptedActiveUrl : targetActiveUrl,
        })

        if (!needsColdUpdate && !needsStatsUpdate) {
            const steadyHeartbeatDue = rule.last_check == null || now - rule.last_check >= RULE_HEARTBEAT_MS
            if (!steadyHeartbeatDue) return null
        }

        if (needsColdUpdate) {
            // Re-encrypt the TOAST stabilization blob only when the value is known to be
            // persisted; a planned but uncommitted value must never suppress the retry.
            const stabilizationJson = JSON.stringify(stabilization)
            const stabilizationToSave = previous && JSON.stringify(previous.persistedStabilization) === stabilizationJson
                ? null
                : encrypt(stabilizationJson, PRIMARY_KEY)
            const activeUrlToSave = (hasChanged || !decryptedActiveUrl) ? encrypt(targetActiveUrl, PRIMARY_KEY) : null
            const nextAddonList = reconciledList ?? updatedAddonList
            const addonListToSave = addonListChanged(storedAddonListKey, nextAddonList)
                ? sealListText(JSON.stringify(nextAddonList))
                : null

            return {
                type: 'full',
                // Neither active url nor addon list changed: skip the pointless rule-row
                // rewrite (new tuple, index entries, WAL); the stats row carries the heartbeat.
                ruleNoop: activeUrlToSave == null && addonListToSave == null,
                accountId: rule.account_id,
                ruleParams: [activeUrlToSave, addonListToSave, now, rule.id, rule.updated_at],
                statsParams: [rule.id, stabilizationToSave, now, lastNotificationToSave, now],
                // Only a value actually written by the stats upsert may count as persisted.
                stabilizationToPersist: stabilizationToSave ? stabilization : null
            }
        } else {
            // Heartbeats pass null so the upsert keeps the stored encrypted blob instead of rewriting it
            return {
                type: 'heartbeat',
                statsParams: [rule.id, null, now, lastNotificationToSave, now]
            }
        }
    }

    const RULE_UPDATE_CHUNK_SIZE = 100
    // Yield only outside transactions: yielding inside a SQLite db.tx lets reads see uncommitted rows.
    const yieldToLoop = () => new Promise(resolve => setImmediate(resolve))
    const flushUpdates = async (dirtyUpdates, options = {}) => {
        if (dirtyUpdates.length === 0) return
        // Per-chunk fencing: losing worker-lock ownership (or a dead cycle generation)
        // must stop later rule/stats chunks from writing. Defaults to always-continue so
        // direct callers/tests without a lock keep the legacy behaviour.
        const fence = typeof options === 'function'
            ? options
            : (options?.fence ?? options?.canContinue ?? (() => Promise.resolve(true)))
        const fullUpdates = dirtyUpdates.filter(u => u.type === 'full')
        const heartbeatUpdates = dirtyUpdates.filter(u => u.type === 'heartbeat')
        // A lost fence aborts the whole rule transaction: a partial chunk must
        // never commit alongside history or notifications for only some rows.
        const fenceLost = () => Object.assign(new Error('Autopilot worker lock is no longer held'), { code: 'worker_fence_lost_tx_abort' })
        let committed = []
        try {
            committed = fullUpdates.length > 0 ? await db.tx(async (conn) => {
                const committedIds = new Set()
                const dirtyRules = []
                for (const update of fullUpdates) {
                    if (update.ruleNoop) committedIds.add(update.ruleParams[3])
                    else dirtyRules.push(update)
                }
                for (let i = 0; i < dirtyRules.length; i += RULE_UPDATE_CHUNK_SIZE) {
                    if (!(await fence())) throw fenceLost()
                    const rows = await runFullRuleUpdateBatch(conn, dirtyRules.slice(i, i + RULE_UPDATE_CHUNK_SIZE))
                    for (const row of rows || []) committedIds.add(row.id)
                }
                const committedRows = []
                for (const update of fullUpdates) {
                    // A row the optimistic guard skipped keeps its runtime state: the next cycle
                    // retries it with the decrypt failures and check state it already had.
                    if (committedIds.has(update.ruleParams[3])) committedRows.push(update)
                }
                if (insertFailoverHistoryTx && committedRows.some(u => u.historyRecord)) {
                    // Recheck ownership/generation before history: losing it here
                    // rolls back the rule chunks too, so no stale history commits.
                    if (!(await fence())) throw fenceLost()
                    for (const update of committedRows) {
                        if (update.historyRecord) await insertFailoverHistoryTx(conn, update.historyRecord)
                    }
                }
                return committedRows
            }) : []
        } catch (err) {
            if (err?.code === 'worker_fence_lost_tx_abort') return []
            throw err
        }
        if (fullUpdates.length > 0) await yieldToLoop()
        await Promise.all(committed.map(async (update) => {
            if (!update.transitionEffect) return
            // Recheck ownership/generation immediately before post-commit
            // effects: a stale cycle must not notify or annotate history.
            if (!(await fence())) return
            try {
                if (await update.transitionEffect()) {
                    const timestamp = nowMs()
                    update.statsParams[3] = timestamp
                    const runtime = getRuleRuntimeState?.(update.ruleParams[3])
                    if (runtime) setRuleRuntimeState(update.ruleParams[3], { ...runtime, lastNotification: timestamp })
                }
            } catch (err) {
                onTransitionError?.(err, update.ruleParams[3])
            }
        }))
        const statGroups = [
            { kind: 'mutation', updates: committed },
            { kind: 'heartbeat', updates: heartbeatUpdates },
        ].filter(g => g.updates.length > 0)
        const statChunks = []
        for (const group of statGroups) {
            for (let si = 0; si < group.updates.length; si += 100) {
                statChunks.push({ kind: group.kind, chunk: group.updates.slice(si, si + 100) })
            }
        }
        for (let ci = 0; ci < statChunks.length; ci++) {
            // Fence BEFORE each stats chunk (full and heartbeat alike): losing the lock
            // after chunk 1 means chunk 2 never writes nor marks stabilization persisted.
            if (!(await fence())) break
            const { kind, chunk: statChunk } = statChunks[ci]
            await db.tx(async (conn) => {
                const statRows = statChunk.map((_, j) => `($${j * 5 + 1}, $${j * 5 + 2}, $${j * 5 + 3}, $${j * 5 + 4}, $${j * 5 + 5})`).join(',')
                const statParams = statChunk.flatMap(u => u.statsParams)
                // Pure heartbeat chunks carry a possibly stale last_notification snapshot:
                // timestamp-only upsert so they can never regress a newer notification time.
                const conflictClause = kind === 'heartbeat'
                    ? `ON CONFLICT (rule_id) DO UPDATE SET
                        last_check = EXCLUDED.last_check,
                        updated_at = EXCLUDED.updated_at`
                    : `ON CONFLICT (rule_id) DO UPDATE SET
                        stabilization = COALESCE(EXCLUDED.stabilization, autopilot_rule_stats.stabilization),
                        last_check = EXCLUDED.last_check,
                        last_notification = EXCLUDED.last_notification,
                        updated_at = EXCLUDED.updated_at`
                await withWriteMeta({ kind, ruleIds: statChunk.map(u => u.statsParams[0]) }, () => conn.run(`
                    INSERT INTO autopilot_rule_stats (rule_id, stabilization, last_check, last_notification, updated_at)
                    VALUES ${statRows}
                    ${conflictClause}
                `, statParams))
            })
            // Mark this chunk's persisted stabilization right after its transaction commits.
            for (const update of statChunk) {
                if (!update.stabilizationToPersist) continue
                const ruleId = update.statsParams[0]
                const runtime = getRuleRuntimeState?.(ruleId)
                if (runtime) setRuleRuntimeState(ruleId, { ...runtime, persistedStabilization: update.stabilizationToPersist })
            }
            if (ci + 1 < statChunks.length) await yieldToLoop()
        }
        return committed
    }

    return { planCommit, flushUpdates }
}
