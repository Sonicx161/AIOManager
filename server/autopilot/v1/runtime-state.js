import { scrubUrls } from './url-ref.js'
import { createConflictState } from './conflict-state.js'

const MAX_RULE_CHECK_ERRORS = 10000
const MAX_ERROR_MESSAGE_LENGTH = 120
const ERROR_CODE_RE = /^[a-z0-9_-]{1,40}$/i

// TTL is subsumed by the insertion-order bound: entries are re-set on every check, so the
// oldest FIFO entry is also the oldest lastCheck. A periodic sweep owns idle expiry.
export function createRuntimeState({ nowMs, MAX_RULE_RUNTIME_ENTRIES }) {
    const ruleRuntimeState = new Map()
    const conflicts = createConflictState({ nowMs, maxEntries: MAX_RULE_RUNTIME_ENTRIES })
    // Last check error per rule, memory only: { code, message, at }. Messages are URL-scrubbed and short.
    const ruleCheckErrors = new Map()
    // Memory-only revision per rule, bumped when anything /states shows from memory changes
    // (active url, stabilization, skip reason, check error). lastCheck alone never bumps it.
    // Each bump takes the next value of one process-wide sequence, so an owner's max only rises
    // on a real change and evicting old entries can never hide one.
    const ruleRevisions = new Map()
    let revisionSeq = 0
    const bumpRevision = (ruleId) => {
        ruleRevisions.delete(ruleId)
        ruleRevisions.set(ruleId, ++revisionSeq)
        if (ruleRevisions.size > MAX_RULE_CHECK_ERRORS) {
            const oldest = ruleRevisions.keys().next().value
            if (oldest !== undefined) ruleRevisions.delete(oldest)
        }
    }
    const visibleRuntime = (state) => state ? JSON.stringify([state.activeUrl ?? null, state.stabilization ?? null, state.skipReason ?? null]) : null

    // FIFO eviction order. Reading the Map's own head walks the tombstones left by every
    // re-insert, so an index array tracks it: runtimeLatestIndex[id] is the id's newest entry.
    let runtimeOrder = []
    let runtimeHead = 0
    const runtimeLatestIndex = new Map()
    const rebuildRuntimeOrder = () => {
        runtimeOrder = [...ruleRuntimeState.keys()]
        runtimeHead = 0
        runtimeLatestIndex.clear()
        runtimeOrder.forEach((ruleId, index) => runtimeLatestIndex.set(ruleId, index))
    }

    const pruneRuleRuntimeState = () => {
        if (ruleRuntimeState.size <= MAX_RULE_RUNTIME_ENTRIES) {
            if (runtimeOrder.length > MAX_RULE_RUNTIME_ENTRIES * 2) rebuildRuntimeOrder()
            return
        }
        while (ruleRuntimeState.size > MAX_RULE_RUNTIME_ENTRIES) {
            const index = runtimeHead++
            const ruleId = runtimeOrder[index]
            if (ruleId === undefined) { rebuildRuntimeOrder(); continue }
            // A stale occurrence (the rule was re-set or cleared since) is skipped.
            if (runtimeLatestIndex.get(ruleId) !== index) continue
            runtimeLatestIndex.delete(ruleId)
            ruleRuntimeState.delete(ruleId)
        }
        if (runtimeHead > 1e6 || runtimeHead > runtimeOrder.length / 2) rebuildRuntimeOrder()
    }

    const setRuleRuntimeState = (ruleId, state) => {
        if (!ruleId) return
        if (visibleRuntime(ruleRuntimeState.get(ruleId)) !== visibleRuntime(state)) bumpRevision(ruleId)
        if (ruleRuntimeState.has(ruleId)) ruleRuntimeState.delete(ruleId)
        ruleRuntimeState.set(ruleId, state)
        runtimeLatestIndex.set(ruleId, runtimeOrder.length)
        runtimeOrder.push(ruleId)
        pruneRuleRuntimeState()
    }

    const getRuleRuntimeState = (ruleId) => {
        return ruleRuntimeState.get(ruleId) || null
    }

    const clearRuleRuntimeState = (ruleId) => {
        if (ruleRuntimeState.has(ruleId) || ruleCheckErrors.has(ruleId)) bumpRevision(ruleId)
        ruleRuntimeState.delete(ruleId)
        ruleCheckErrors.delete(ruleId)
        conflicts.clear(ruleId)
    }

    const clearAccountRuleRuntimeState = (accountId) => {
        conflicts.clearAccount(accountId)
        for (const [ruleId, state] of ruleRuntimeState.entries()) {
            if (state.accountId === accountId) { ruleRuntimeState.delete(ruleId); bumpRevision(ruleId) }
        }
        for (const [ruleId, entry] of ruleCheckErrors.entries()) {
            if (entry.accountId === accountId) { ruleCheckErrors.delete(ruleId); bumpRevision(ruleId) }
        }
    }

    const setRuleCheckError = (ruleId, accountId, code, message, details = {}) => {
        if (!ruleId) return
        const safeCode = typeof code === 'string' && ERROR_CODE_RE.test(code) ? code : 'check_failed'
        const safeMessage = scrubUrls(message).replace(/\s+/g, ' ').trim().slice(0, MAX_ERROR_MESSAGE_LENGTH)
        const extra = {
            ...(Array.isArray(details.affectedRefs) ? { affectedRefs: [...new Set(details.affectedRefs.filter(ref => /^ad_[a-f0-9]{16}$/.test(ref)))].slice(0, 100) } : {}),
            ...(Number.isFinite(details.retryAt) ? { retryAt: details.retryAt } : {}),
            ...(Number.isFinite(details.retryHours) ? { retryHours: details.retryHours } : {}),
        }
        const previous = ruleCheckErrors.get(ruleId)
        if (!previous || previous.code !== safeCode || previous.message !== safeMessage || JSON.stringify(previous.extra) !== JSON.stringify(extra)) bumpRevision(ruleId)
        ruleCheckErrors.delete(ruleId)
        ruleCheckErrors.set(ruleId, { code: safeCode, message: safeMessage, at: nowMs(), accountId, extra })
        while (ruleCheckErrors.size > MAX_RULE_CHECK_ERRORS) {
            const oldest = ruleCheckErrors.keys().next().value
            if (oldest === undefined) break
            ruleCheckErrors.delete(oldest)
        }
    }

    const getRuleCheckError = (ruleId) => {
        const entry = ruleCheckErrors.get(ruleId)
        return entry ? { code: entry.code, message: entry.message, at: entry.at, ...entry.extra } : null
    }

    const clearRuleCheckError = (ruleId) => {
        if (ruleCheckErrors.delete(ruleId)) bumpRevision(ruleId)
    }

    const getRuleRevision = (ruleId) => ruleRevisions.get(ruleId) || 0

    const shouldSkipRuleCheck = (ruleId, staleCutoff) => {
        const runtime = ruleRuntimeState.get(ruleId)
        return !!runtime?.lastCheck && runtime.lastCheck >= staleCutoff
    }

    const cycleTargets = new Map()

    return {
        setRuleRuntimeState,
        getRuleRuntimeState,
        clearRuleRuntimeState,
        clearAccountRuleRuntimeState,
        setRuleCheckError,
        getRuleCheckError,
        clearRuleCheckError,
        getRuleRevision,
        shouldSkipRuleCheck,
        cycleTargets,
        conflicts,
    }
}
