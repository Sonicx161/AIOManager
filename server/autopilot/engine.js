import { createStremioDriver } from '../providers/stremio-driver.js'
import { createHealthChecker } from './health-checks.js'
import { normalizeAddonUrl } from '../utils/addon-url.js'
import { createRuleCache } from './v1/rule-cache.js'
import { createRuntimeState } from './v1/runtime-state.js'
import { createManifests } from './v1/manifests.js'
import { createMerge } from './v1/merge.js'
import { loadCanonicalDestinations, resolveConnectionDestinationId, excludedUrlsForConnection } from './v1/destinations.js'
import { createSiblings } from './v1/siblings.js'
import { createNotify, guardedWebhookFetch } from './v1/notify.js'
import { createWorkerLock } from './worker-lock.js'
import { autopilotWorkerEnabled } from '../lib/autopilot-worker.js'
import { createHistory } from './v1/history.js'
import { createWriters } from './v1/writers.js'
import { createCommit } from './v1/commit.js'
import { createProcessRule } from './v1/process-rule.js'
import { createScheduler } from './v1/scheduler.js'
import { createDirtyIndex } from './v1/dirty-index.js'
import { createConnectionRetry } from './v1/connection-retry.js'
import { createCycleCache } from './v1/cycle-cache.js'
import { scrubUrls } from './v1/url-ref.js'
import { autopilotTripwire, guardFetch, guardProvider } from './write-tripwire.js'
import { resolveHeartbeatMs } from '../lib/env-schema.js'

export { stableStringify, addonListChanged } from './v1/commit.js'
export { RULE_SKIP_REASONS, evaluateRuleSkip, resolveRuleSkipReason } from './v1/failover-evaluate.js'

const envMs = (name, fallback, min) => Math.max(min, parseInt(globalThis.process?.env?.[name] || String(fallback), 10) || fallback)

// Read-only provider methods; every other method is refused while the write tripwire holds safe mode.
const STREMIO_READS = ['readAddons']
const RECONCILER_READS = ['resolveConnections', 'getConnectionStates', 'getState']

export function createAutopilotEngine(fastify, rawReconciler = null, deps = {}) {
    const nowMs = deps.now ?? (() => Date.now())
    // Webhooks default to the connect-time guarded transport; an injected deps.fetch (golden harness) replaces it.
    const fetchImpl = guardFetch(deps.fetch ?? guardedWebhookFetch)
    autopilotTripwire.attachLogger(fastify.log)

    const stremioDriver = guardProvider(deps.stremioDriver ?? createStremioDriver(), STREMIO_READS)
    const reconciler = guardProvider(rawReconciler, RECONCILER_READS)

    const RULE_RUNTIME_TTL_MS = 24 * 60 * 60 * 1000
    const MAX_RULE_RUNTIME_ENTRIES = 100000
    const AUTOPILOT_SCAN_CHUNK_SIZE = envMs('AUTOPILOT_SCAN_CHUNK_SIZE', 500, 100)
    const AUTOPILOT_MAX_RULES_PER_CYCLE = Math.max(AUTOPILOT_SCAN_CHUNK_SIZE, parseInt(globalThis.process?.env?.AUTOPILOT_MAX_RULES_PER_CYCLE || '10000', 10) || 10000)
    const AUTOPILOT_CYCLE_BUDGET_MS = envMs('AUTOPILOT_CYCLE_BUDGET_MS', 120000, 5000)
    // A cycle still running this long after it started is treated as hung (see the scheduler watchdog).
    const AUTOPILOT_CYCLE_WATCHDOG_MS = envMs('AUTOPILOT_CYCLE_WATCHDOG_MS', Math.max(3 * AUTOPILOT_CYCLE_BUDGET_MS, 300000), 1000)
    // Accounts checked in parallel by the scheduler's worker pool.
    const AUTOPILOT_RULE_CONCURRENCY = envMs('AUTOPILOT_RULE_CONCURRENCY', 32, 1)
    const RULE_RECHECK_MS = envMs('AUTOPILOT_RULE_RECHECK_MS', 30000, 10000)
    // Steady-rule heartbeat cadence; keeps persisted last_check fresh well under the client's 15-min staleness threshold
    const RULE_HEARTBEAT_MS = resolveHeartbeatMs(globalThis.process?.env?.AUTOPILOT_HEARTBEAT_MS)
    // Rotating audit: every rule is revisited at least this often even without a modeled change.
    const AUTOPILOT_AUDIT_MS = envMs('AUTOPILOT_AUDIT_MS', 15 * 60 * 1000, 60_000)
    // Dirty-rule index (AUTOPILOT_DIRTY_INDEX=0 is the kill switch back to the full sweep).
    const dirtyIndex = createDirtyIndex({ nowMs, auditMs: AUTOPILOT_AUDIT_MS, heartbeatMs: RULE_HEARTBEAT_MS })
    const runtimeState = createRuntimeState({ nowMs, RULE_RUNTIME_TTL_MS, MAX_RULE_RUNTIME_ENTRIES })
    // Cycle-scoped read caches (sibling prefetch, live Stremio read, manifests, policy reads).
    // Cleared at every cycle boundary and on every rule commit, so nothing survives a cycle.
    const cycleCache = createCycleCache()
    const { getRuleRuntimeState, clearRuleRuntimeState, clearAccountRuleRuntimeState, shouldSkipRuleCheck, setRuleRuntimeState } = runtimeState

    const RULE_CACHE_MAX_BYTES = Math.max(0, parseInt(globalThis.process?.env?.AUTOPILOT_RULE_CACHE_MAX_BYTES || String(256 * 1024 * 1024), 10) || 0)
    // Freshness is the (id, updated_at) version key, which every writer bumps; the TTL only bounds idle memory.
    const RULE_CACHE_TTL_MS = envMs('AUTOPILOT_RULE_CACHE_TTL_MS', 86400000, 60000)
    const ruleCache = createRuleCache({ fastify, nowMs, RULE_CACHE_MAX_BYTES, RULE_CACHE_TTL_MS, READER_MAX_AGE_MS: Math.max(900000, 2 * AUTOPILOT_CYCLE_BUDGET_MS) })
    const { decryptRuleField } = ruleCache

    // Probes default to the connect-time guarded transport; an injected deps.fetch (golden harness) replaces it.
    // Pings get two thirds of the recheck interval; an overdue ping defers to the next cycle.
    const healthPingBudgetMs = deps.healthPingBudgetMs ?? Math.min(Math.floor(RULE_RECHECK_MS * 2 / 3), AUTOPILOT_CYCLE_BUDGET_MS)
    const { checkAddonHealthInternal, checkAddonHealthDetailedInternal, getHealthLatency, memberStatus, beginProbeCycle, endProbeCycle, activateProbeTargets, settleProbeCycle } = (deps.createHealthChecker ?? createHealthChecker)(fastify, {
        fetch: deps.fetch, now: nowMs, pingBudgetMs: healthPingBudgetMs,
        onTargetChange: dirtyIndex.observeTarget,
        ...(deps.healthRetryDelayMs != null ? { retryDelayMs: deps.healthRetryDelayMs } : {}),
    })

    const { isSubstantial, fetchManifestRaw, areCollectionsDifferent, prepareAddonsForStremio, fetchAndRefreshManifest } = createManifests({ fastify, nowMs, fetchImpl: deps.fetch, cycleCache })
    const { recordFailoverHistory, insertFailoverHistoryTx, annotateFailoverHistory } = createHistory({ fastify, nowMs })
    const workerLock = deps.workerLock !== undefined ? deps.workerLock
        : (autopilotWorkerEnabled() && !['1', 'true', 'yes', 'on'].includes(String(globalThis.process?.env?.READ_ONLY_REPLICA || '').toLowerCase()) ? createWorkerLock({ log: fastify.log, now: nowMs }) : null)
    const workerFence = workerLock?.fence ? () => workerLock.fence() : null
    runtimeState.conflicts.setRecorder?.(recordFailoverHistory)
    const cycleTargets = runtimeState.cycleTargets
    const { siblingKey, prefetchSiblingRows, siblingChainPlans } = createSiblings({ fastify, decryptRuleField, cycleTargets, conflicts: runtimeState.conflicts, cycleCache })
    // One destination projection per target connection: the Stremio adapter resolves its
    // login identity, every native target already carries its stable connection id.
    const loadExcludedUrls = async (accountId, syncUser, connection) => {
        const policyByUrl = await loadCanonicalDestinations(accountId, syncUser, cycleCache)
        const targetId = await resolveConnectionDestinationId(accountId, syncUser, connection, cycleCache)
        const platform = connection?.platform || 'stremio'
        return excludedUrlsForConnection(policyByUrl, {
            platform,
            id: targetId,
            // An unresolved Stremio target can still be attributed to its legacy login id.
            legacyId: platform === 'stremio' ? `${accountId}:stremio` : undefined,
        })
    }
    const { buildReconciledList } = createMerge({ fastify, stremioDriver, checkAddonHealthInternal, recordFailoverHistory, isSubstantial, fetchManifestRaw, siblingChainPlans, runtimeState, loadExcludedUrls, cycleCache })

    const { writeStremioCollection, enforceConnectionOnly, syncStremioLive } = createWriters({
        fastify, nowMs, reconciler, stremioDriver, siblingChainPlans, buildReconciledList,
        fetchAndRefreshManifest, prepareAddonsForStremio, areCollectionsDifferent, runtimeState, workerFence, cycleCache,
    })

    const { sendNotification, notifyTransition } = createNotify({ fastify, nowMs, fetchImpl, decryptRuleField })

    const { planCommit, flushUpdates } = createCommit({ nowMs, setRuleRuntimeState, getRuleRuntimeState, clearRuleRuntimeState, insertFailoverHistoryTx, onTransitionError: (err, id) => fastify.log.error({ category: 'Autopilot' }, `Transition effects failed for rule ${id}: ${scrubUrls(err?.message || String(err))}`), RULE_HEARTBEAT_MS })
    const connectionRetry = createConnectionRetry({ nowMs })
    const { processAutopilotRule: processRuleUnguarded } = createProcessRule({
        fastify, nowMs, reconciler, decryptRuleField, runtimeState, cycleTargets, siblingChainPlans,
        memberStatus, getHealthLatency, isSubstantial, fetchManifestRaw,
        buildReconciledList, writeStremioCollection, enforceConnectionOnly, syncStremioLive,
        recordFailoverHistory, annotateFailoverHistory, notifyTransition, planCommit,
        ruleSnapshots: { get: ruleCache.ruleSnapshotGet, set: ruleCache.ruleSnapshotSet, getList: ruleCache.ruleListGet, holdList: ruleCache.ruleListHold, releaseList: ruleCache.ruleListRelease },
        connectionRetry, workerFence, cycleCache,
        onRuleChain: ({ ruleId, accountId, chain, customUrls }) => dirtyIndex.registerRule(ruleId, { chain, customUrls, accountId }),
    })
    // Safe mode stops new rules mid-cycle. Evaluated rules are NOT registered here: only actual
    // mutation writes attribute their rule ids (see withWriteMeta call sites), so steady rules
    // that write nothing cannot inflate the mutation budget.
    // A check that throws (proxy queue saturated) still records the attempt and its error, in memory only.
    const processAutopilotRule = async (rule, siblingRows = null) => {
        if (autopilotTripwire.isSafeMode()) return
        try {
            return await processRuleUnguarded(rule, siblingRows)
        } catch (err) {
            const queueFull = /queue saturated|too many pending/i.test(String(err?.message || ''))
            runtimeState.setRuleCheckError(rule?.id, rule?.account_id, queueFull ? 'probe_queue_full' : err?.code, err?.message)
            throw err
        }
    }
    const dirtyContext = (ruleId) => ({
        retry: connectionRetry.get(ruleId),
        hold: runtimeState.conflicts.getHold(ruleId),
        runtime: getRuleRuntimeState(ruleId),
    })
    const { runAutopilot, startAutopilotWorker, stopAutopilotWorker } = createScheduler({
        fastify, nowMs, cycleTargets, ruleCache, shouldSkipRuleCheck, prefetchSiblingRows, siblingKey,
        processAutopilotRule, flushUpdates, AUTOPILOT_SCAN_CHUNK_SIZE, AUTOPILOT_MAX_RULES_PER_CYCLE,
        AUTOPILOT_CYCLE_BUDGET_MS, RULE_RECHECK_MS, AUTOPILOT_CYCLE_WATCHDOG_MS, AUTOPILOT_RULE_CONCURRENCY,
        probeCycle: { begin: beginProbeCycle, end: endProbeCycle, activate: activateProbeTargets, settle: settleProbeCycle }, workerLock, cycleCache,
        dirtyIndex, dirtyContext, AUTOPILOT_AUDIT_MS, RULE_HEARTBEAT_MS,
    })

    return {
        normalizeAddonUrl,
        checkAddonHealthInternal,
        checkAddonHealthDetailedInternal,
        getHealthLatency,
        decryptRuleField,
        beginRuleCacheRead: ruleCache.beginRead,
        withRuleCacheRead: ruleCache.withRead,
        endRuleCacheRead: ruleCache.endRead,
        invalidateRuleCaches: (ruleIds, opts) => { dirtyIndex.invalidateRules(ruleIds); return ruleCache.dropRuleCaches(ruleIds, opts) },
        retireRuleCaches: (ruleIds) => { dirtyIndex.removeRules(ruleIds); return ruleCache.retireRuleCaches(ruleIds) },
        retireRuleSecrets: ruleCache.retireRuleSecrets,
        syncStremioLive: async (...args) => {
            if (workerLock && !(await workerLock.ensure())) return null
            const echoArgs = [...args]
            echoArgs[8] = { ...args[8], echo: true }
            const token = ruleCache.beginRead()
            try {
                const result = await ruleCache.withRead(token, () => syncStremioLive(...echoArgs))
                if (workerFence && !(await workerFence())) throw Object.assign(new Error('Autopilot worker lock is no longer held'), { code: 'worker_fence_lost' })
                return result
            } finally { ruleCache.endRead(token) }
        },
        fenceWorker: () => workerFence ? workerFence() : Promise.resolve(true),
        enforceConnectionOnly,
        buildReconciledList,
        writeStremioCollection,
        sendNotification,
        recordFailoverHistory,
        processAutopilotRule,
        getRuleRuntimeState,
        getRuleCheckError: runtimeState.getRuleCheckError,
        getRuleRevision: runtimeState.getRuleRevision,
        retryContestedRule: (ruleId) => {
            const retried = runtimeState.conflicts.retry(ruleId)
            if (retried) {
                const state = getRuleRuntimeState(ruleId)
                if (state) setRuleRuntimeState(ruleId, { ...state, lastCheck: 0 })
                runtimeState.clearRuleCheckError(ruleId)
            }
            return retried
        },
        clearRuleRuntimeState: (ruleId) => { clearRuleRuntimeState(ruleId); connectionRetry.clear(ruleId); dirtyIndex.invalidateRule(ruleId) },
        clearAccountRuleRuntimeState: (accountId) => { clearAccountRuleRuntimeState(accountId); connectionRetry.clearAccount(accountId); dirtyIndex.invalidateAccount(accountId) },
        runAutopilot,
        startAutopilotWorker,
        stopAutopilotWorker,
        releaseWorkerLock: () => workerLock?.release?.(),
        workerLockState: () => workerLock?.state?.() ?? 'off',
        getRuleDecryptCacheStats: ruleCache.getRuleDecryptCacheStats,
        getRuleCacheStats: ruleCache.getRuleCacheStats,
        getConnectionRetry: connectionRetry.get,
    }
}
