import { autopilotDb as db, autopilotTripwire, withWriteMeta } from '../write-tripwire.js'
import { globalHealthCache, serverState } from '../../state.js'
import { HEALTH_CACHE_TTL_MS } from '../health-checks.js'
import { scrubUrls } from './url-ref.js'
import { CHECK_INTERVAL_MS } from './failover-decision.js'
import { accountBlockedInSnapshot } from '../../admin/account-state.js'
import { runInCycleGeneration } from './cycle-cache.js'
import { cooldownMsOf } from './notify.js'

export function createScheduler({ fastify, nowMs, cycleTargets, ruleCache, shouldSkipRuleCheck, prefetchSiblingRows, siblingKey, processAutopilotRule, flushUpdates, AUTOPILOT_SCAN_CHUNK_SIZE, AUTOPILOT_MAX_RULES_PER_CYCLE, AUTOPILOT_CYCLE_BUDGET_MS, RULE_RECHECK_MS, AUTOPILOT_CYCLE_WATCHDOG_MS = Math.max(3 * AUTOPILOT_CYCLE_BUDGET_MS, 300000), AUTOPILOT_RULE_CONCURRENCY = 32, probeCycle = null, workerLock = null, cycleCache = null, dirtyIndex = null, dirtyContext = null, AUTOPILOT_AUDIT_MS = 900000, RULE_HEARTBEAT_MS = 300000 }) {
    const { ruleCacheGet, ruleCacheSet, ruleCacheStats } = ruleCache

    // Watchdog (memory only): a cycle still running past its wall-clock deadline is abandoned. It schedules no
    // further batches, its in-flight rules stay excluded until they settle, and the next cycle starts now.
    let cycleGeneration = 0
    let cycleStartedAt = 0
    let cycleReadToken = null
    const inFlightRules = new Set()
    serverState.autopilotWatchdog = { trips: 0, lastTripAt: null, deadlineMs: AUTOPILOT_CYCLE_WATCHDOG_MS }
    const tripWatchdogIfStalled = () => {
        if (!serverState.isWorkerRunning || !cycleStartedAt) return false
        const runningMs = nowMs() - cycleStartedAt
        if (runningMs < AUTOPILOT_CYCLE_WATCHDOG_MS) return false
        cycleGeneration++
        ruleCache.endRead?.(cycleReadToken)
        cycleReadToken = null
        cycleStartedAt = 0
        serverState.autopilotWatchdog.trips++
        serverState.autopilotWatchdog.lastTripAt = nowMs()
        serverState.isWorkerRunning = false
        fastify.log.error({ category: 'Autopilot' }, `Autonomous Engine: cycle stalled for ${Math.round(runningMs / 1000)}s (deadline ${Math.round(AUTOPILOT_CYCLE_WATCHDOG_MS / 1000)}s). Abandoned it and starting a fresh cycle; ${inFlightRules.size} in-flight rule(s) are held out until they finish.`)
        return true
    }

    // Rules whose awaits are all already settled chain as microtasks, so the pool hands the loop back between rules once it has held it this long.
    const LOOP_HOLD_MS = 8
    let loopHeldSince = nowMs()
    const yieldIfDue = async () => {
        if (nowMs() - loopHeldSince < LOOP_HOLD_MS) return
        await new Promise(resolve => setImmediate(resolve))
        loopHeldSince = nowMs()
    }

    const runAutopilot = async () => {
        if (workerLock && !(await workerLock.ensure())) return
        // Write safe mode skips the whole cycle until restart; the tripwire logs the reminder.
        if (autopilotTripwire.isSafeMode()) {
            autopilotTripwire.remind()
            return
        }
        tripWatchdogIfStalled()
        if (serverState.isWorkerRunning) {
            fastify.log.warn({ category: 'Autopilot' }, 'Autonomous Engine: Previous run still in progress. Skipping cycle.')
            return
        }

        serverState.isWorkerRunning = true
        const generation = ++cycleGeneration
        const live = () => generation === cycleGeneration
        let cycleGen
        let probeBegun = false
        let readToken
        try {
            cycleTargets.clear()
            cycleGen = cycleCache?.begin()
            // Warm dirty mode probes tracked targets each cycle even though no rule reads them this cycle.
            if (dirtyIndex?.enabled() && dirtyIndex.warm()) probeCycle?.activate?.(dirtyIndex.targetKeys?.() ?? [])
            if (probeCycle?.begin) {
                probeCycle.begin()
                probeBegun = true
            }
            serverState.lastWorkerRun = nowMs()
            cycleStartedAt = serverState.lastWorkerRun

            fastify.log.debug({ category: 'Autopilot' }, `Autonomous Engine: Starting budgeted scaling-aware scan.`)

            readToken = ruleCache.beginRead?.()
            cycleReadToken = readToken
        } catch (err) {
            try {
                if (readToken !== undefined) { try { ruleCache.endRead?.(readToken) } catch { /* best effort */ } }
                if (cycleGen !== undefined) { try { cycleCache?.end(cycleGen) } catch { /* best effort */ } }
                if (probeBegun) { try { probeCycle?.end?.() } catch { /* best effort */ } }
                try { cycleTargets.clear() } catch { /* best effort */ }
                cycleReadToken = null
            } finally {
                cycleStartedAt = 0
                serverState.isWorkerRunning = false
            }
            throw err
        }
        const run = async () => {
        try {
            const CHUNK_SIZE = AUTOPILOT_SCAN_CHUNK_SIZE
            const startCursor = serverState.autopilotScanCursor || ''
            let lastId = startCursor
            // Each rule is processed at most once per cycle, even when the cursor wraps.
            const seenThisCycle = new Set()
            let totalProcessed = 0
            let hasMore = true
            let wrappedScan = false
            const cycleStart = nowMs()
            const staleCutoff = cycleStart - RULE_RECHECK_MS
            const scanDeadline = cycleStart + AUTOPILOT_CYCLE_BUDGET_MS
            const dirtyEnabled = !!dirtyIndex?.enabled()
            const aggregate = () => db.get('SELECT COUNT(*) AS n, COALESCE(MAX(updated_at), 0) AS m, COALESCE(SUM(updated_at % 1000003), 0) AS s FROM autopilot_rules')
            let useDirty = false
            let ruleCount = 0

            // Next wake for a rule: retry backoff, conflict hold, notification cooldown, or a bounded
            // retry when it has no targets indexed or is skipping. Steady rules wake on the audit.
            const settleRule = (rule) => {
                if (!dirtyEnabled) return
                const ctx = dirtyContext?.(rule.id) || {}
                const now = nowMs()
                const times = []
                if (Number.isFinite(ctx.retry?.nextAt)) times.push(ctx.retry.nextAt)
                if (Number.isFinite(ctx.hold?.retryAt)) times.push(ctx.hold.retryAt)
                const lastNotification = ctx.runtime?.lastNotification ?? rule.last_notification
                if (lastNotification) times.push(lastNotification + cooldownMsOf(rule))
                if (!dirtyIndex.hasTargets(rule.id) || ctx.runtime?.skipReason) times.push((ctx.runtime?.lastCheck ?? rule.last_check ?? 0) + RULE_RECHECK_MS)
                const due = times.length > 0 ? Math.max(now + 1000, Math.min(...times)) : null
                dirtyIndex.settle(rule.id, {
                    version: rule.updated_at ?? null,
                    lastCheck: ctx.runtime?.lastCheck ?? now,
                    lastNotification,
                    cooldownMs: cooldownMsOf(rule),
                    due,
                })
            }

            if (dirtyEnabled) {
                const agg = await aggregate()
                ruleCount = Number(agg?.n || 0)
                useDirty = dirtyIndex.warm() && dirtyIndex.guard(agg)
                if (!dirtyIndex.warm()) dirtyIndex.setGuard(agg)
                if (useDirty) {
                    // Rotating full audit: one keyset slice per cycle, wrapping at the end.
                    const auditLimit = Math.min(AUTOPILOT_MAX_RULES_PER_CYCLE, Math.max(200, Math.ceil((ruleCount * CHECK_INTERVAL_MS) / AUTOPILOT_AUDIT_MS)))
                    const auditRows = await db.query(
                        `SELECT r.id, r.updated_at, r.is_active, r.is_automatic, (p.sync_user IS NOT NULL) AS paused,
                                EXISTS (SELECT 1 FROM account_admin_state aas WHERE aas.sync_user = r.owner_sync_user AND (aas.disabled_at IS NOT NULL OR aas.deleted_at IS NOT NULL)) AS blocked
                         FROM autopilot_rules r LEFT JOIN autopilot_pauses p ON p.sync_user = r.owner_sync_user
                         WHERE r.id > $1 ORDER BY r.id ASC LIMIT $2`,
                        [dirtyIndex.cursor(), auditLimit],
                    )
                    dirtyIndex.audit(auditRows)
                    dirtyIndex.setCursor(auditRows.length === auditLimit ? auditRows[auditRows.length - 1].id : '')
                }
            }

            while (live() && hasMore && totalProcessed < AUTOPILOT_MAX_RULES_PER_CYCLE && nowMs() < scanDeadline && !autopilotTripwire.isSafeMode()) {
                const candidateLimit = Math.min(CHUNK_SIZE, AUTOPILOT_MAX_RULES_PER_CYCLE - totalProcessed)
                let candidateRules
                let freshCandidates
                let reachedStart = false
                let chunkStartCursor = lastId
                if (useDirty) {
                    // Land this cycle's launched probes first, so a health step dirties its rules this tick.
                    await probeCycle?.settle?.(Math.max(0, scanDeadline - nowMs()))
                    if (!live()) break
                    const ids = dirtyIndex.next(nowMs(), candidateLimit)
                    if (ids.length === 0) {
                        hasMore = false
                        break
                    }
                    const placeholders = ids.map((_, index) => `$${index + 1}`).join(',')
                    const rows = await db.query(
                        `SELECT r.id, r.account_id, r.is_automatic, r.updated_at, r.platform, r.is_active,
                                (r.auth_key IS NOT NULL OR r.connection_id IS NOT NULL) AS has_auth,
                                (p.sync_user IS NOT NULL) AS paused,
                                COALESCE(s.last_check, r.last_check) AS last_check,
                                r.owner_sync_user, COALESCE(s.last_notification, r.last_notification) AS last_notification, r.cooldown_ms
                         FROM autopilot_rules r
                         LEFT JOIN autopilot_rule_stats s ON s.rule_id = r.id
                         LEFT JOIN autopilot_pauses p ON p.sync_user = r.owner_sync_user
                         WHERE r.id IN (${placeholders})
                         ORDER BY r.id ASC`,
                        ids,
                    )
                    candidateRules = rows
                    freshCandidates = []
                    for (const rule of rows) {
                        const blocked = accountBlockedInSnapshot(rule.owner_sync_user)
                        const eligible = !!(rule.is_active && !rule.paused && rule.has_auth && rule.is_automatic && !blocked)
                        // A skipped rule keeps its old version, so the audit still forces it once eligible/fresh.
                        const forcedNow = eligible && !seenThisCycle.has(rule.id) && dirtyIndex.isForced(rule.id)
                        const evaluateNow = eligible && !seenThisCycle.has(rule.id)
                            && (forcedNow || !(rule.last_check != null && rule.last_check >= staleCutoff))
                        dirtyIndex.noteRow({
                            ruleId: rule.id, version: evaluateNow ? rule.updated_at : null, lastCheck: rule.last_check, lastNotification: rule.last_notification,
                            cooldownMs: rule.cooldown_ms, active: rule.is_active, paused: rule.paused, automatic: rule.is_automatic, blocked,
                        })
                        if (!eligible || seenThisCycle.has(rule.id)) continue
                        if (!evaluateNow) {
                            dirtyIndex.schedule(rule.id, rule.last_check + RULE_RECHECK_MS)
                            continue
                        }
                        dirtyIndex.clearForced(rule.id)
                        seenThisCycle.add(rule.id)
                        freshCandidates.push(rule)
                    }
                    if (freshCandidates.length === 0) {
                        if (totalProcessed >= AUTOPILOT_MAX_RULES_PER_CYCLE || nowMs() >= scanDeadline) break
                        continue
                    }
                } else {
                    candidateRules = await db.query(
                        `SELECT r.id, r.account_id, r.is_automatic, r.updated_at, r.platform,
                                COALESCE(s.last_check, r.last_check) AS last_check
                         FROM autopilot_rules r
                         LEFT JOIN autopilot_rule_stats s ON s.rule_id = r.id
                         WHERE r.is_active = 1
                         AND NOT EXISTS (SELECT 1 FROM autopilot_pauses p WHERE p.sync_user = r.owner_sync_user)
                         AND (r.auth_key IS NOT NULL OR r.connection_id IS NOT NULL)
                         AND r.is_automatic = 1
                         AND r.id > $1
                         AND (COALESCE(s.last_check, r.last_check) IS NULL OR COALESCE(s.last_check, r.last_check) < $2)
                         AND NOT EXISTS (SELECT 1 FROM account_admin_state aas WHERE aas.sync_user = r.owner_sync_user AND (aas.disabled_at IS NOT NULL OR aas.deleted_at IS NOT NULL))
                         ORDER BY r.id ASC
                         LIMIT $3`,
                        [lastId, staleCutoff, candidateLimit]
                    )
                    // No version here: settleRule records it only for rules actually evaluated.
                    if (dirtyEnabled) for (const rule of candidateRules) dirtyIndex.noteRow({ ruleId: rule.id, lastCheck: rule.last_check })

                    freshCandidates = candidateRules.filter(rule => !seenThisCycle.has(rule.id))
                    // After the wrap, reaching a rule this cycle already saw means the pass is complete.
                    reachedStart = wrappedScan && freshCandidates.length < candidateRules.length
                }

                if (!useDirty && (candidateRules.length === 0 || (reachedStart && freshCandidates.length === 0))) {
                    // A pass that started at the beginning already covered every rule; only a mid-table start wraps.
                    if (lastId && !wrappedScan && startCursor) {
                        lastId = ''
                        serverState.autopilotScanCursor = ''
                        wrappedScan = true
                        continue
                    } else {
                        hasMore = false
                        serverState.autopilotScanCursor = ''
                        // One complete sweep has indexed every rule: later cycles may use the dirty set.
                        dirtyIndex?.setWarm(true)
                        break
                    }
                }

                totalProcessed += freshCandidates.length
                if (!useDirty) {
                    chunkStartCursor = lastId
                    lastId = candidateRules[candidateRules.length - 1].id
                    serverState.autopilotScanCursor = lastId
                    for (const rule of freshCandidates) seenThisCycle.add(rule.id)
                    if (reachedStart) hasMore = false
                }

                const dueRules = []
                for (const rule of freshCandidates) {
                    if (inFlightRules.has(rule.id)) {
                        if (dirtyEnabled) dirtyIndex.schedule(rule.id, nowMs() + 5000)
                        continue
                    }
                    if (shouldSkipRuleCheck(rule.id, staleCutoff)) {
                        if (dirtyEnabled) dirtyIndex.schedule(rule.id, nowMs() + RULE_RECHECK_MS)
                        continue
                    }
                    dueRules.push(rule)
                }

                if (dueRules.length === 0) {
                    if (totalProcessed >= AUTOPILOT_MAX_RULES_PER_CYCLE || nowMs() >= scanDeadline) break
                    continue
                }

                const hitRows = []
                const missIds = []
                for (const candidate of dueRules) {
                    const cached = ruleCacheGet(candidate.id, candidate.updated_at, candidate.platform)
                    if (cached) hitRows.push({ id: candidate.id, row: cached.row, bytes: cached.bytes })
                    else missIds.push(candidate.id)
                }

                const rules = []

                if (missIds.length > 0) {
                    const placeholders = missIds.map((_, index) => `$${index + 1}`).join(',')
                    const missRows = await db.query(
                        `SELECT r.id, r.account_id, r.auth_key, r.priority_chain, r.addon_list, r.active_url, r.webhook_url, r.notify_enabled,
                                COALESCE(s.stabilization, r.stabilization) AS stabilization,
                                r.is_active, r.is_automatic,
                                COALESCE(s.last_check, r.last_check) AS last_check,
                                COALESCE(s.last_notification, r.last_notification) AS last_notification,
                                r.name, r.cooldown_ms, r.message_template, r.owner_sync_user,
                                r.platform, r.connection_id, r.updated_at, r.custom_check_urls
                         FROM autopilot_rules r
                         LEFT JOIN autopilot_rule_stats s ON s.rule_id = r.id
                         WHERE r.id IN (${placeholders})
                         ORDER BY r.id ASC`,
                        missIds
                    )
                    for (const row of missRows) {
                        ruleCacheSet(row.id, row.updated_at, row)
                        ruleCacheStats.misses++
                        rules.push(row)
                    }
                }

                if (hitRows.length > 0) {
                    const hitIds = hitRows.map(h => h.id)
                    const placeholders = hitIds.map((_, index) => `$${index + 1}`).join(',')
                    const volatileRows = await db.query(
                        `SELECT r.id,
                                COALESCE(s.stabilization, r.stabilization) AS stabilization,
                                COALESCE(s.last_check, r.last_check) AS last_check,
                                COALESCE(s.last_notification, r.last_notification) AS last_notification
                         FROM autopilot_rules r
                         LEFT JOIN autopilot_rule_stats s ON s.rule_id = r.id
                         WHERE r.id IN (${placeholders})
                         ORDER BY r.id ASC`,
                        hitIds
                    )
                    const volatileById = new Map(volatileRows.map(v => [v.id, v]))
                    for (const hit of hitRows) {
                        const volatile = volatileById.get(hit.id)
                        if (!volatile) continue
                        rules.push({ ...hit.row, ...volatile })
                        ruleCacheStats.hits++
                        ruleCacheStats.bytesSaved += hit.bytes
                    }
                }

                if (rules.length === 0) {
                    if (totalProcessed >= AUTOPILOT_MAX_RULES_PER_CYCLE || nowMs() >= scanDeadline) break
                    continue
                }

                const siblingRowsByKey = await prefetchSiblingRows(rules)

                const dirtyUpdates = []
                // Worker pool: up to AUTOPILOT_RULE_CONCURRENCY accounts in flight, each finishing on its own
                // (no wait-for-the-slowest batch). An account's rules stay sequential in chunk order.
                const groups = []
                const groupByAccount = new Map()
                for (const rule of rules) {
                    const key = rule.account_id || '_none'
                    let group = groupByAccount.get(key)
                    if (!group) { groupByAccount.set(key, group = []); groups.push(group) }
                    group.push(rule)
                }
                const started = new Set()
                let deadlineHit = false
                const mayStart = () => {
                    if (!live()) return false
                    if (nowMs() >= scanDeadline) deadlineHit = true
                    return !deadlineHit
                }
                const processRule = async (rule) => {
                    inFlightRules.add(rule.id)
                    try {
                        const result = await processAutopilotRule(rule, siblingRowsByKey?.get(siblingKey(rule.owner_sync_user, rule.account_id)))
                        if (result) dirtyUpdates.push(result)
                    } catch (err) {
                        fastify.log.error({ category: 'Autopilot' }, `Rule ${rule.id} error: ${scrubUrls(err.message)}`)
                    } finally {
                        inFlightRules.delete(rule.id)
                        settleRule(rule)
                    }
                }
                const runGroup = async (accountRules) => {
                    if (!mayStart()) return
                    for (const rule of accountRules) {
                        if (workerLock?.isStandby?.()) return
                        if (!mayStart()) return
                        started.add(rule.id)
                        await processRule(rule)
                        await yieldIfDue()
                    }
                }
                let nextGroup = 0
                const worker = async () => {
                    while (nextGroup < groups.length && mayStart()) await runGroup(groups[nextGroup++])
                }
                await Promise.all(Array.from({ length: Math.min(AUTOPILOT_RULE_CONCURRENCY, groups.length) }, worker))

                // Deadline: rules not started keep their stale last_check and the cursor rewinds to just before
                // the first of them, so the next cycle starts there and every rule is reached across cycles.
                const deferred = new Set(rules.filter(r => !started.has(r.id)).map(r => r.id))
                if (live() && deferred.size > 0) {
                    totalProcessed -= deferred.size
                    if (useDirty) {
                        for (const id of deferred) dirtyIndex.schedule(id, nowMs() + 5000)
                    } else {
                        const firstDeferred = candidateRules.findIndex(r => deferred.has(r.id))
                        lastId = firstDeferred > 0 ? candidateRules[firstDeferred - 1].id : chunkStartCursor
                        serverState.autopilotScanCursor = lastId
                        for (const id of deferred) seenThisCycle.delete(id)
                    }
                }

                // Dirty updates carry their owner: a block landing between processing
                // and the flush drops the commit (snapshot check, zero DB reads).
                // An abandoned cycle (watchdog tripped) flushes nothing: its stale observations could overwrite the replacement cycle's newer commit.
                if (live()) {
                    const flushable = dirtyUpdates.filter((u) => !u.ownerSyncUser || !accountBlockedInSnapshot(u.ownerSyncUser))
                    if (flushable.length === 0) {
                        // nothing to flush
                    } else if (!workerLock || typeof workerLock.fence !== 'function' || (!workerLock.isStandby?.() && await workerLock.fence())) {
                        // Per-chunk fence for the evaluated flush: the live generation and
                        // lock ownership are rechecked before every chunk inside flushUpdates,
                        // so losing the lock after heartbeat chunk 1 stops chunk 2 writing.
                        const fence = async () => live() && (!workerLock || typeof workerLock.fence !== 'function' || (!workerLock.isStandby?.() && await workerLock.fence())) && live()
                        const committed = await flushUpdates(flushable, { fence })
                        if (committed?.length) cycleCache?.afterRuleCommit(new Set(committed.map(u => u.accountId)))
                    }
                }

                // Hand the loop back between chunks: prefetch, rule work and flush are long
                // synchronous stretches on SQLite.
                await yieldIfDue()

                if (totalProcessed >= AUTOPILOT_MAX_RULES_PER_CYCLE || nowMs() >= scanDeadline) break
            }

            if (!live()) return
            // Steady rules keep their persisted heartbeat fresh without an evaluation.
            if (useDirty && live() && (!workerLock || typeof workerLock.fence !== 'function' || (!workerLock.isStandby?.() && await workerLock.fence()))) {
                const beats = dirtyIndex.heartbeatDue(nowMs())
                if (beats.length > 0) {
                    const beatNow = nowMs()
                    for (let i = 0; i < beats.length; i += 100) {
                        if (!live()) break
                        // Ownership is fenced per chunk: losing the lock after chunk 1 must stop
                        // chunk 2 from being written or acknowledged.
                        if (workerLock && typeof workerLock.fence === 'function') {
                            if (workerLock.isStandby?.() || !(await workerLock.fence())) break
                            if (!live()) break
                        }
                        const chunk = beats.slice(i, i + 100)
                        const statRows = chunk.map((_, j) => `($${j * 5 + 1}, $${j * 5 + 2}, $${j * 5 + 3}, $${j * 5 + 4}, $${j * 5 + 5})`).join(',')
                        const statParams = chunk.flatMap(b => [b.id, null, beatNow, b.lastNotification, beatNow])
                        await withWriteMeta({ kind: 'heartbeat', ruleIds: chunk.map(b => b.id) }, () => db.run(`
                            INSERT INTO autopilot_rule_stats (rule_id, stabilization, last_check, last_notification, updated_at)
                            VALUES ${statRows}
                            ON CONFLICT (rule_id) DO UPDATE SET
                                last_check = EXCLUDED.last_check,
                                updated_at = EXCLUDED.updated_at
                        `, statParams))
                        dirtyIndex.noteHeartbeats(chunk, beatNow)
                    }
                }
            }
            const budgetHit = totalProcessed >= AUTOPILOT_MAX_RULES_PER_CYCLE || nowMs() >= scanDeadline
            serverState.autopilotLastCycleEndedAt = nowMs()
            serverState.autopilotLastCycleStats = {
                scanned: totalProcessed,
                cursor: serverState.autopilotScanCursor || '',
                budgetHit,
                dirty: useDirty,
                dirtySize: dirtyIndex?.size?.() ?? 0,
                durationMs: nowMs() - cycleStart
            }

            if (totalProcessed > 0) {
                const cycleDuration = ((nowMs() - cycleStart) / 1000).toFixed(1)
                const suffix = budgetHit ? ` Budget held at ${totalProcessed}/${AUTOPILOT_MAX_RULES_PER_CYCLE}.` : ''
                fastify.log.info({ category: 'Autopilot' }, `Check Summary: Periodic health scan covered ${totalProcessed} candidate rules in ${cycleDuration}s.${suffix}`)
            }

            if (globalHealthCache.size > 10000) {
                const now = nowMs()
                for (const [key, val] of globalHealthCache.entries()) {
                    if (now - val.timestamp > HEALTH_CACHE_TTL_MS) globalHealthCache.delete(key)
                }
            }

            ruleCache.logStatsWindows()

        } finally {
            ruleCache.endRead?.(readToken)
            // Re-baseline the guard after this cycle's writes so they are not read as external drift.
            if (dirtyIndex?.enabled() && live()) {
                try {
                    dirtyIndex.setGuard(await db.get('SELECT COUNT(*) AS n, COALESCE(MAX(updated_at), 0) AS m, COALESCE(SUM(updated_at % 1000003), 0) AS s FROM autopilot_rules'))
                } catch { /* guard stays on its last value; the next cycle rescans */ }
            }
            // Always release our generation: end(gen) is a no-op when a watchdog already
            // replaced this cycle, so an abandoned cycle can never clear the new one's cache.
            cycleCache?.end(cycleGen)
            // An abandoned cycle leaves the shared cycle state to the cycle that replaced it.
            if (live()) {
                cycleReadToken = null
                probeCycle?.end?.()
                cycleTargets.clear()
                cycleStartedAt = 0
                serverState.isWorkerRunning = false
            }
        }
        }
        return ruleCache.withRead ? ruleCache.withRead(readToken, () => runInCycleGeneration(cycleGen, run)) : runInCycleGeneration(cycleGen, run)
    }

    const startAutopilotWorker = () => {
        if (serverState.autopilotInterval) return
        fastify.log.info({ category: 'Autopilot' }, 'Autonomous Engine started. 🚀')

        runAutopilot().catch(err => fastify.log.error({ category: 'Autopilot' }, `Startup Error: ${err.message}`))

        serverState.autopilotInterval = setInterval(() => {
            runAutopilot().catch(err => fastify.log.error({ category: 'Autopilot' }, `Worker Error: ${err.message}`))
        }, CHECK_INTERVAL_MS)
    }

    const stopAutopilotWorker = () => {
        if (serverState.autopilotInterval) {
            clearInterval(serverState.autopilotInterval)
            serverState.autopilotInterval = null
        }
        return Promise.resolve(workerLock?.release?.()).catch(() => {})
    }

    return { runAutopilot, startAutopilotWorker, stopAutopilotWorker }
}
