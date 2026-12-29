// Dirty-rule index: on a steady tick only rules whose inputs could have changed are
// evaluated. Every decision input is either a capped health fingerprint, a rule
// version, a due timer, or the rotating audit, so an unchanged rule cannot decide
// differently. In-memory only; a restart starts cold and the first pass is a full scan.
import { targetFor, customTargetFor, healthFingerprint } from '../health-signals.js'

export { healthFingerprint }

const DEFAULT_MAX_RULES = 1_000_000
const DEFAULT_MAX_FINGERPRINTS = 200_000

// Callers pass either a plain id or a DB row ({ id, updated_at }); both must map
// to the same index key, never to String(object) === '[object Object]'.
const idOf = (rule) => {
    const value = rule && typeof rule === 'object' ? rule.id : rule
    return value == null ? '' : String(value)
}

export function createDirtyIndex({ nowMs = () => Date.now(), auditMs = 15 * 60 * 1000, maxRules = DEFAULT_MAX_RULES, maxFingerprints = DEFAULT_MAX_FINGERPRINTS, heartbeatMs = 300_000 } = {}) {
    const enabled = !['0', 'false', 'no', 'off'].includes(String(process.env.AUTOPILOT_DIRTY_INDEX ?? '1').toLowerCase())

    // rule -> its chain targets and account; target -> the rules referencing it.
    const ruleInfo = new Map()
    const targetRules = new Map()
    const accountRules = new Map()
    // Capped fingerprint per target: a target whose fingerprint did not move cannot move a decision.
    const fingerprints = new Map()
    // Evaluation timers (retry backoff, conflict hold, notification cooldown, unmapped rule).
    const dueAt = new Map()
    // Per-rule cheap heartbeat state, so a heartbeat never needs a full rule evaluation.
    const heartbeat = new Map()
    const dirty = new Set()
    // Marked rules evaluate this tick even when last_check is fresh; consumed only on evaluation.
    const forced = new Set()
    let cursor = ''
    let expected = null
    let warm = false
    const stats = { healthInvalidations: 0, ruleInvalidations: 0, accountInvalidations: 0, auditInvalidations: 0, guardResets: 0, evaluations: 0, heartbeats: 0 }

    const markRule = (ruleId) => {
        const id = idOf(ruleId)
        if (!id) return
        dirty.add(id)
        forced.add(id)
    }
    const markAll = (reason) => {
        stats[`${reason}Invalidations`] = (stats[`${reason}Invalidations`] || 0) + 1
        for (const ruleId of ruleInfo.keys()) markRule(ruleId)
    }
    const detach = (ruleId) => {
        const info = ruleInfo.get(ruleId)
        if (!info) return
        for (const target of info.targets) {
            const set = targetRules.get(target)
            if (!set) continue
            set.delete(ruleId)
            if (set.size === 0) {
                targetRules.delete(target)
                // No rule references this target any more: its fingerprint is dead weight.
                fingerprints.delete(target)
            }
        }
        const accountSet = accountRules.get(info.accountId)
        if (accountSet) {
            accountSet.delete(ruleId)
            if (accountSet.size === 0) accountRules.delete(info.accountId)
        }
    }
    const trim = () => {
        while (ruleInfo.size > maxRules) {
            const oldest = ruleInfo.keys().next().value
            detach(oldest)
            ruleInfo.delete(oldest)
            dirty.delete(oldest)
            forced.delete(oldest)
            dueAt.delete(oldest)
            heartbeat.delete(oldest)
        }
    }
    // Strict bound on the fingerprint map: drop targets no rule references first,
    // then oldest entries if even live targets exceed the cap.
    const sweepFingerprints = () => {
        if (fingerprints.size <= maxFingerprints) return
        for (const key of fingerprints.keys()) {
            if (fingerprints.size <= maxFingerprints) return
            if (!targetRules.has(key)) fingerprints.delete(key)
        }
        for (const key of fingerprints.keys()) {
            if (fingerprints.size <= maxFingerprints) return
            fingerprints.delete(key)
        }
    }

    return {
        enabled: () => enabled,
        stats,
        warm: () => warm,
        setWarm: (value) => { warm = !!value },

        // A target's health moved: every rule whose chain contains it is dirty.
        observeTarget(targetKey, status) {
            if (!enabled || !targetKey || !status) return
            const next = healthFingerprint(status)
            const previous = fingerprints.get(targetKey)
            if (previous === undefined) { fingerprints.set(targetKey, next); sweepFingerprints(); return }
            if (previous === next) return
            fingerprints.set(targetKey, next)
            sweepFingerprints()
            const rules = targetRules.get(targetKey)
            if (!rules) return
            for (const ruleId of rules) markRule(ruleId)
        },

        // Called after a rule's chain is resolved: refreshes its target and account membership.
        registerRule(ruleId, { chain = [], customUrls = [], accountId = null, version = null, lastCheck = null, lastNotification = null, cooldownMs = 0 } = {}) {
            if (!enabled || !ruleId) return
            const id = idOf(ruleId)
            const targets = new Set()
            for (const url of chain) {
                const target = targetFor(url)
                if (target) targets.add(target.key)
            }
            for (const url of customUrls) {
                const target = customTargetFor(url)
                if (target) targets.add(target.key)
            }
            const previous = ruleInfo.get(id)
            const same = previous && previous.targets.size === targets.size && [...targets].every(t => previous.targets.has(t)) && previous.accountId === accountId
            if (!same) {
                detach(id)
                for (const target of targets) {
                    let set = targetRules.get(target)
                    if (!set) targetRules.set(target, set = new Set())
                    set.add(id)
                }
                if (accountId) {
                    let set = accountRules.get(accountId)
                    if (!set) accountRules.set(accountId, set = new Set())
                    set.add(id)
                }
                ruleInfo.delete(id)
                ruleInfo.set(id, { targets, accountId })
            }
            if (previous && version !== null && previous.version !== null && previous.version !== version) markRule(id)
            const info = ruleInfo.get(id)
            if (info) { info.version = version; info.mapped = true }
            if (lastCheck !== null) {
                const beat = heartbeat.get(id) || {}
                heartbeat.set(id, { ...beat, lastCheck, lastNotification: lastNotification ?? beat.lastNotification ?? 0, cooldownMs: cooldownMs || beat.cooldownMs || 0 })
            }
            trim()
        },

        // Cheap per-row metadata for rules listed but not evaluated (chain unknown).
        noteRow({ ruleId, version = null, lastCheck = null, lastNotification = null, cooldownMs = 0, active = null, paused = null, automatic = null, blocked = null } = {}) {
            if (!enabled || !ruleId) return
            const id = idOf(ruleId)
            let info = ruleInfo.get(id)
            if (!info) { info = { targets: new Set(), accountId: null, version: null }; ruleInfo.set(id, info) }
            if (version !== null) info.version = version
            if (active !== null) info.active = !!active
            if (paused !== null) info.paused = !!paused
            if (automatic !== null) info.automatic = !!automatic
            if (blocked !== null) info.blocked = !!blocked
            if (lastCheck !== null) {
                const beat = heartbeat.get(id) || {}
                heartbeat.set(id, { ...beat, lastCheck, lastNotification: lastNotification ?? beat.lastNotification ?? 0, cooldownMs: cooldownMs || beat.cooldownMs || 0 })
            }
            trim()
        },

        hasTargets: (ruleId) => (ruleInfo.get(idOf(ruleId))?.targets.size || 0) > 0,
        targetKeys: () => [...targetRules.keys()],
        isForced: (ruleId) => forced.has(idOf(ruleId)),
        clearForced: (ruleId) => { forced.delete(idOf(ruleId)) },
        invalidateRule: (ruleId) => markRule(ruleId),
        invalidateRules(ruleIds) { for (const id of ruleIds || []) markRule(id) },
        invalidateAccount(accountId) {
            if (!enabled || !accountId) return
            stats.accountInvalidations++
            for (const ruleId of accountRules.get(accountId) || []) markRule(ruleId)
        },
        removeRule(ruleId) {
            const id = idOf(ruleId)
            detach(id)
            ruleInfo.delete(id)
            dirty.delete(id)
            forced.delete(id)
            dueAt.delete(id)
            heartbeat.delete(id)
        },
        removeRules(ruleIds) {
            for (const ruleId of ruleIds || []) {
                const id = idOf(ruleId)
                detach(id)
                ruleInfo.delete(id)
                dirty.delete(id)
                forced.delete(id)
                dueAt.delete(id)
                heartbeat.delete(id)
            }
        },

        // Timer for a later evaluation (retry, hold, cooldown). Never earlier than now.
        schedule(ruleId, at) {
            if (!enabled || !ruleId || !Number.isFinite(at)) return
            const id = idOf(ruleId)
            const prev = dueAt.get(id)
            if (prev === undefined || at < prev) dueAt.set(id, at)
        },
        clearSchedule(ruleId) { dueAt.delete(idOf(ruleId)) },
        // Called when a rule finished evaluating: records its next wake. Never clears a
        // dirty mark that arrived during the evaluation.
        settle(ruleId, { version = null, lastCheck = null, lastNotification = null, cooldownMs = 0, due = null } = {}) {
            const id = idOf(ruleId)
            // Evaluation consumed marks that predated it; a mark that arrived during it stays.
            if (!dirty.has(id)) forced.delete(id)
            dueAt.delete(id)
            if (Number.isFinite(due)) dueAt.set(id, due)
            const info = ruleInfo.get(id)
            if (info && version !== null) info.version = version
            if (lastCheck !== null) heartbeat.set(id, { lastCheck, lastNotification: lastNotification ?? 0, cooldownMs: cooldownMs || 0 })
            stats.evaluations++
        },

        // Claims dirty ids plus due timers, oldest due first, bounded. A claimed id is no
        // longer queued, so changes arriving while it is evaluated dirty it again.
        next(now, limit, exclude = null) {
            const out = []
            // Sorted claim keeps evaluation order identical to the full scan's ORDER BY id.
            const ready = []
            for (const id of dirty) if (!exclude?.has(id)) ready.push(id)
            ready.sort()
            for (const id of ready) {
                dirty.delete(id)
                dueAt.delete(id)
                out.push(id)
                if (out.length >= limit) return out
            }
            const due = []
            for (const [id, at] of dueAt) {
                if (at > now || exclude?.has(id)) continue
                due.push([id, at])
            }
            due.sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1))
            for (const [id] of due) {
                if (out.includes(id)) continue
                dueAt.delete(id)
                out.push(id)
                if (out.length >= limit) break
            }
            return out
        },

        // Heartbeats due this cycle: persisted without a rule evaluation. The caller writes
        // the same stats row shape the full scan's heartbeat would, then calls noteHeartbeats.
        heartbeatDue(now, exclude = null) {
            const due = []
            for (const [id, beat] of heartbeat) {
                if (exclude?.has(id)) continue
                if (beat.lastCheck == null) continue
                if (beat.lastCheck + heartbeatMs > now) continue
                const info = ruleInfo.get(id)
                if (info) {
                    if (info.active === false || info.paused === true || info.automatic === false || info.blocked === true) continue
                }
                due.push({ id, lastNotification: beat.lastNotification || 0 })
            }
            return due
        },
        noteHeartbeats(entries, now) {
            for (const { id } of entries) {
                const beat = heartbeat.get(id)
                if (beat) beat.lastCheck = now
            }
            stats.heartbeats += entries.length
        },

        // Rotating audit over a keyset slice: unseen rules, version mismatches and
        // visibility changes (pause, disable, delete, admin block) are dirty.
        audit(rows) {
            if (!enabled) return
            for (const row of rows || []) {
                const id = String(row.id)
                const info = ruleInfo.get(id)
                if (!info) { markRule(id); continue }
                const flags = { active: !!row.is_active, paused: !!row.paused, automatic: !!row.is_automatic, blocked: !!row.blocked }
                let changed = false
                for (const [key, value] of Object.entries(flags)) {
                    if (info[key] !== undefined && info[key] !== value) changed = true
                    info[key] = value
                }
                if (info.version !== null && row.updated_at !== null && info.version !== row.updated_at) changed = true
                // Never evaluated in this process: its target map is unknown, so it must run once.
                if (info.mapped !== true && flags.active && !flags.paused && flags.automatic && !flags.blocked) changed = true
                if (changed) {
                    markRule(id)
                    stats.auditInvalidations++
                }
            }
        },
        cursor: () => cursor,
        setCursor: (value) => { cursor = value || '' },

        // Count/max/checksum guard: any table change outside the index forces a full pass,
        // claimed through the dirty set this same tick (forced, so fresh checks cannot swallow it).
        aggKey: (row) => `${Number(row?.n ?? 0)}:${Number(row?.m ?? 0)}:${Number(row?.s ?? 0)}`,
        guard(row) {
            const key = this.aggKey(row)
            if (expected === null) { expected = key; return false }
            if (expected !== key) {
                expected = key
                stats.guardResets++
                markAll('guard')
                return true
            }
            return true
        },
        setGuard(row) { expected = this.aggKey(row) },

        size: () => ruleInfo.size,
        targetCount: () => targetRules.size,
        accountCount: () => accountRules.size,
        heartbeatCount: () => heartbeat.size,
        fingerprintCount: () => fingerprints.size,
    }
}
