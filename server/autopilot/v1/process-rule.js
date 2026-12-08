import { autopilotDb as db } from '../write-tripwire.js'
import { nextRuleVersion } from './rule-version.js'
import { normalizeAddonUrl } from '../../utils/addon-url.js'
import { decrypt } from '../../crypto.js'
import { FALLBACK_KEYS } from '../../keys.js'
import { isSafeUrlResolved } from '../../utils/ssrf.js'
import { maskContext } from '../../utils/log-helpers.js'
import { isUnifiedEnforcement } from '../../config.js'
import { applyOneActiveFlags, applyAccountChainFlags, chainMemberStates, violationFromStates } from '../one-active.js'
import { withCurrentDestinations } from './destinations.js'
import { unpushedConnectionIds } from './writers.js'
import { evaluateRuleSkip, customCheckUrlsFor, decideTarget, stabilizationFrom } from './failover-evaluate.js'
import { TRANSITION_MESSAGES } from './failover-decision.js'
import { stableStringify } from './commit.js'
import { ownerPredicate } from './owner-scope.js'
import { urlRef, scrubUrls } from './url-ref.js'
import { switchReason, platformResults, pushErrorCode } from './history-detail.js'
import { PROBE_TIMEOUT_MS } from '../health-checks.js'
import { assertAccountActive, ownerCanWrite, accountBlockedInSnapshot, gateCode, AuthStateError, StateUnavailableError } from '../../admin/account-state.js'
import { withStremioWriteLock } from '../../lib/stremio-write-lock.js'

// Reconcile outcomes that mean the push did not happen and should be retried.
const RETRYABLE_RECONCILE = new Set(['failed', 'skipped:backoff', 'skipped:auth-cooldown'])
const reconcileOutcomeKey = (outcome) => (outcome ? (outcome.outcome === 'skipped' ? `skipped:${outcome.reason}` : outcome.outcome) : null)

// Connection health is keyed by owner; a legacy rule without one is identified by its rule id, on write and on read.
export const ruleHealthOwner = (rule) => (typeof rule.owner_sync_user === 'string' && rule.owner_sync_user) || `rule:${rule.id}`
export const ruleStremioConnection = (rule, authKey, enabled = true) => ({ id: `${rule.account_id}:stremio`, platform: 'stremio', accountId: rule.account_id, syncUser: rule.owner_sync_user, healthId: ruleHealthOwner(rule), enabled, status: 'active', credentials: { authKey }, capabilities: ['addons'], consecutiveFailures: 0 })

export function createProcessRule({
    fastify, nowMs, reconciler, decryptRuleField, runtimeState, cycleTargets, siblingChainPlans,
    memberStatus, getHealthLatency, isSubstantial, fetchManifestRaw,
    buildReconciledList, writeStremioCollection, enforceConnectionOnly, syncStremioLive,
    recordFailoverHistory, notifyTransition, planCommit,
    ruleSnapshots = null, connectionRetry = null, workerFence = null, cycleCache = null,
}) {
    const { setRuleRuntimeState, getRuleRuntimeState, clearRuleRuntimeState } = runtimeState
    const noteCheckError = runtimeState.setRuleCheckError ?? (() => {})
    const clearCheckError = runtimeState.clearRuleCheckError ?? (() => {})
    const canWrite = async (rule) => {
        // In-memory owner-state check: a blocked account behaves like a paused rule
        // (zero DB reads, zero platform writes from the write boundaries below).
        if (!(await ownerCanWrite(rule.owner_sync_user))) return false
        const [sql, params] = ownerPredicate(rule.owner_sync_user, 3)
        return !!await db.get(`SELECT 1 FROM autopilot_rules WHERE id = $1 AND account_id = $2 AND is_active = 1${sql} LIMIT 1`, [rule.id, rule.account_id, ...params])
    }
    const ensureWorkerFence = async () => {
        if (workerFence && !(await workerFence())) throw Object.assign(new Error('Autopilot worker lock is no longer held'), { code: 'worker_fence_lost' })
    }
    const canWriteWithFence = async rule => (await canWrite(rule)) && (!workerFence || await workerFence())

    const recordRuleDecryptFailure = async (rule) => {
        const runtime = getRuleRuntimeState(rule.id) || {}
        const decryptFailures = (runtime.decryptFailures || 0) + 1
        const now = nowMs()
        setRuleRuntimeState(rule.id, {
            ...runtime,
            accountId: rule.account_id,
            lastCheck: now,
            decryptFailures
        })
        if (decryptFailures >= 3) {
            const [ownerSql, ownerParams] = ownerPredicate(rule.owner_sync_user, 4)
            await db.run(`UPDATE autopilot_rules SET is_active = 0, updated_at = ${nextRuleVersion('$1')} WHERE id = $2 AND account_id = $3${ownerSql}`, [now, rule.id, rule.account_id, ...ownerParams])
            cycleCache?.sibling.invalidateAccount(rule.account_id)
            clearRuleRuntimeState(rule.id)
            fastify.log.error({ category: 'Autopilot' }, `[${maskContext(rule.account_id)}] Disabled rule ${rule.id} after repeated decrypt failures.`)
        }
    }

    // Re-pushes the current target to every missed target, native connections and
    // the Stremio leg alike. Never touches the DB: the platform is the source.
    const retryConnectionPush = async (rule, entry, ctx) => {
        const { decryptedAuthKey, chain, targetActiveUrl, normalizedTarget, normalizedChain, siblingPlans, preserveUrls = [] } = ctx
        // Account state gate: a blocked owner drops the queue entry entirely, with
        // zero platform calls; it is never rescheduled while blocked.
        try {
            await assertAccountActive(rule.owner_sync_user)
        } catch (stateErr) {
            if (gateCode(stateErr)) {
                connectionRetry.clear(rule.id)
                fastify.log.warn({ category: 'Autopilot' }, `[${maskContext(rule.account_id)}] Connection push retry dropped: the account owner is blocked (${gateCode(stateErr)}).`)
                return
            }
            throw stateErr
        }
        const attempt = entry.attempts + 1
        const requested = Array.isArray(entry.connectionIds) ? entry.connectionIds : null
        // Every target that still failed; cleared only when it actually succeeds.
        const failed = new Set()
        let unreached = entry.connectionIds
        try {
            if (decryptedAuthKey) {
                const connections = (await reconciler.resolveConnections(rule.account_id, rule.owner_sync_user, cycleCache?.platformRead) || []).filter(c => c.enabled)
                const stremioTargets = connections.filter(c => c.platform === 'stremio' && (!requested || requested.includes(c.id)))
                const nativeTargets = connections.filter(c => c.platform !== 'stremio' && (!requested || requested.includes(c.id)))
                if (stremioTargets.length === 0 && nativeTargets.length === 0) { connectionRetry.clear(rule.id); return }
                let stremioList = null
                if (stremioTargets.length > 0) {
                    try {
                        // syncStremioLive takes the Stremio write lock itself.
                        stremioList = await syncStremioLive(decryptedAuthKey, chain, targetActiveUrl, rule.account_id, rule.id, await ctx.ensureUpdatedAddonList(), false, rule.owner_sync_user, { healthSwap: false })
                        await ensureWorkerFence()
                        if (!stremioList) throw new Error('Stremio sync was skipped by the chain guard')
                        runtimeState.conflicts?.recordWrite(rule, normalizedChain.filter(url => !preserveUrls.includes(url)), normalizedTarget, stremioTargets.map(c => c.id))
                    } catch (err) {
                        if (err instanceof AuthStateError || err instanceof StateUnavailableError) throw err
                        // A 401 already disabled the rule in the DB: never leave a retry for it.
                        if (err.status !== 401) for (const c of stremioTargets) failed.add(c.id)
                        fastify.log.warn({ category: 'Autopilot' }, `[${maskContext(rule.account_id)}] Stremio push retry failed: ${scrubUrls(err.message)}`)
                    }
                }
                if (nativeTargets.length > 0) {
                    try {
                        const list = stremioList || await withCurrentDestinations(await ctx.ensureUpdatedAddonList(), rule.account_id, rule.owner_sync_user, cycleCache)
                        const result = await reconciler.enforceAccount(rule.account_id, nativeTargets, list, { requiredUrls: chain, requiredActiveUrl: targetActiveUrl, canWrite: () => canWriteWithFence(rule), workerFence, platformRead: cycleCache?.platformRead, ...(preserveUrls.length > 0 ? { preserveUrls } : {}) })
                        await ensureWorkerFence()
                        const missed = new Set(unpushedConnectionIds(nativeTargets, result))
                        for (const c of nativeTargets) if (missed.has(c.id)) failed.add(c.id)
                        runtimeState.conflicts?.recordWrite(rule, normalizedChain.filter(url => !preserveUrls.includes(url)), normalizedTarget, nativeTargets.filter(c => !missed.has(c.id)).map(c => c.id))
                    } catch (err) {
                        if (err instanceof AuthStateError || err instanceof StateUnavailableError) throw err
                        for (const c of nativeTargets) failed.add(c.id)
                        fastify.log.warn({ category: 'Autopilot' }, `[${maskContext(rule.account_id)}] Connection push retry failed: ${scrubUrls(err.message)}`)
                    }
                }
                unreached = [...failed]
            } else {
                const result = await enforceConnectionOnly(rule, await ctx.ensureUpdatedAddonList(), chain, targetActiveUrl, siblingPlans, ctx.getMirrorChainUrls(), entry.connectionIds, { healthSwap: true })
                await ensureWorkerFence()
                if (result.synced.length === 0 && !result.failedIds) { connectionRetry.clear(rule.id); return }
                unreached = result.failedIds || []
                runtimeState.conflicts?.recordWrite(rule, normalizedChain.filter(url => !preserveUrls.includes(url)), normalizedTarget, result.syncedIds || [])
            }
        } catch (err) {
            if (err instanceof AuthStateError || err instanceof StateUnavailableError) {
                // Blocked mid-retry: drop the entry. State unavailable: retain the
                // retry with backoff. Neither records a connection failure.
                if (err instanceof AuthStateError) {
                    connectionRetry.clear(rule.id)
                    fastify.log.warn({ category: 'Autopilot' }, `[${maskContext(rule.account_id)}] Connection push retry dropped mid-flight: ${gateCode(err)}.`)
                    return
                }
                connectionRetry.schedule(rule.id, { accountId: rule.account_id, target: normalizedTarget, connectionIds: unreached })
                fastify.log.warn({ category: 'Autopilot' }, `[${maskContext(rule.account_id)}] Connection push retry deferred: account state cannot be verified.`)
                return
            }
            fastify.log.warn({ category: 'Autopilot' }, `[${maskContext(rule.account_id)}] Connection push retry failed: ${scrubUrls(err.message)}`)
        }
        if (unreached && unreached.length === 0) {
            connectionRetry.clear(rule.id)
            fastify.log.info({ category: 'Autopilot' }, `[${maskContext(rule.account_id)}] Connection push confirmed after ${attempt} attempt(s).`)
            return
        }
        // Snapshot recheck before rescheduling: a block that landed mid-retry drops
        // the entry instead of arming another attempt against a blocked owner.
        if (accountBlockedInSnapshot(rule.owner_sync_user)) {
            connectionRetry.clear(rule.id)
            fastify.log.warn({ category: 'Autopilot' }, `[${maskContext(rule.account_id)}] Connection push retry dropped before reschedule: the account owner is blocked.`)
            return
        }
        connectionRetry.schedule(rule.id, { accountId: rule.account_id, target: normalizedTarget, connectionIds: unreached })
    }

    const processAutopilotRule = async (rule, siblingRows = null) => {
        // Account state gate at entry: the throw lands in the scheduler's catch, so a
        // blocked owner produces no probe, no platform call and no commit plan.
        await assertAccountActive(rule.owner_sync_user)
        if (rule.is_automatic === 0) {
            // Skip automatic switching for manual-only rules
            return
        }
        const decryptedAuthKey = decryptRuleField(rule, 'auth_key')
        const decryptedChainStr = decryptRuleField(rule, 'priority_chain')
        const hasConnectionTarget = !!rule.connection_id && !!rule.platform && rule.platform !== 'stremio'
        if (!decryptedChainStr || (!decryptedAuthKey && !hasConnectionTarget)) {
            fastify.log.error({ category: 'Autopilot', fmt: 'ap.enforce_skip', acct: rule.account_id, reason: 'undecryptable' }, `[${maskContext(rule.account_id)}] Failed to decrypt rule data. Skipping.`)
            noteCheckError(rule.id, rule.account_id, 'decrypt_failed', 'Rule data could not be decrypted')
            await recordRuleDecryptFailure(rule)
            return
        }
        const decryptedActiveUrl = decryptRuleField(rule, 'active_url') || rule.active_url
        let transitionEffect = null

        let chain = []
        try {
            if (Array.isArray(decryptedChainStr)) {
                chain = decryptedChainStr
            } else if (typeof decryptedChainStr === 'string' && decryptedChainStr.startsWith('[')) {
                chain = JSON.parse(decryptedChainStr)
            } else if (typeof rule.priority_chain === 'string' && rule.priority_chain.startsWith('[')) {
                chain = JSON.parse(rule.priority_chain)
            }
        } catch (e) {
            fastify.log.warn({ category: 'Autopilot' }, `[${maskContext(rule.account_id)}] Chain parse failed: ${scrubUrls(e.message)}`)
        }

        chain = (await Promise.all(chain.map(async url => (await isSafeUrlResolved(url)) ? url : null))).filter(Boolean)

        // Other rules of this account own the other chains; never write their state from
        // this rule's snapshot, it is stale from the moment they swap.
        let siblingPlans = await siblingChainPlans(rule.account_id, rule.id, chain, rule.owner_sync_user, siblingRows)
        let preserveUrls = siblingPlans.contestedUrls || []
        let overlapUrls = siblingPlans.overlapUrls || []
        const showConflict = (held = runtimeState.conflicts?.getHold(rule.id)) => {
            if (overlapUrls.length > 0) {
                noteCheckError(rule.id, rule.account_id, 'chain_overlap', 'An addon is in multiple Autopilot rules. Remove it from one.', { affectedRefs: overlapUrls.map(url => urlRef(url)) })
                return true
            }
            if (held) {
                noteCheckError(rule.id, rule.account_id, 'contested_by_other_writer', 'Another writer keeps changing these addons. Enforcement is paused.', held)
                return true
            }
            return false
        }
        const conflictHeartbeat = (extra = {}) => {
            const runtime = getRuleRuntimeState(rule.id) || {}
            const stabilization = extra.stabilization || runtime.stabilization || {}
            return planCommit({
                rule, stabilization, needsSync: false, syncSucceeded: true, hasChanged: false,
                decryptedActiveUrl, targetActiveUrl: decryptedActiveUrl || chain[0],
                shouldUpdateNotificationTime: false, lastDeepAuditToSave: extra.lastDeepAudit ?? runtime.lastDeepAudit,
            })
        }
        const skipContestedTarget = target => preserveUrls.includes(normalizeAddonUrl(target))
        if (siblingPlans.readFailed) {
            noteCheckError(rule.id, rule.account_id, 'sync_failed', 'Sibling rule state could not be read safely. Enforcement will retry.')
            return conflictHeartbeat()
        }
        if (skipContestedTarget(decryptedActiveUrl || chain[0]) && (!runtimeState.conflicts?.getHold(rule.id) || overlapUrls.length > 0)) {
            showConflict()
            return conflictHeartbeat()
        }

        const skipReason = evaluateRuleSkip({ monitorable: true, chain })
        if (skipReason) {
            fastify.log.error({ category: 'Autopilot', fmt: 'ap.enforce_skip', acct: rule.account_id, reason: 'no-chain' }, `[${maskContext(rule.account_id)}] No valid priority chain. Skipping.`)
            setRuleRuntimeState(rule.id, {
                ...(getRuleRuntimeState(rule.id) || {}),
                accountId: rule.account_id,
                skipReason
            })
            return
        }

        const normalizedChainUrls = chain.map(u => normalizeAddonUrl(u).toLowerCase())
        const currentActiveNorm = normalizeAddonUrl(decryptedActiveUrl || chain[0]).toLowerCase()
        const chainKey = normalizedChainUrls.join('\n')

        // addon_list is loaded only when a swap, an enforcement or an audit needs it. A cache-hit row arrives
        // without it; its chain-member summary answers the steady-state violation check instead.
        let addonList = null
        let addonListRaw = null
        let addonListAdopted = false
        const parseStoredAddonList = (raw, warn) => {
            let parsed = []
            try {
                const decrypted = raw ? decrypt(raw, FALLBACK_KEYS) : null
                if (Array.isArray(decrypted)) {
                    parsed = decrypted
                } else if (typeof decrypted === 'string' && decrypted.startsWith('[')) {
                    parsed = JSON.parse(decrypted)
                } else if (typeof raw === 'string' && raw.startsWith('[')) {
                    parsed = JSON.parse(raw)
                }
            } catch (e) {
                if (warn) fastify.log.warn({ category: 'Autopilot' }, `[${maskContext(rule.account_id)}] Addon list parse failed: ${scrubUrls(e.message)}`)
            }
            return parsed
        }
        // The stored list's comparison key is only read by a commit that writes, so it is built from the stored bytes then.
        const storedAddonListKey = () => (addonListAdopted ? stableStringify(parseStoredAddonList(addonListRaw, false)) : null)
        const adoptAddonList = (raw) => {
            addonListRaw = raw
            addonListAdopted = true
            addonList = parseStoredAddonList(raw, true)
            const relevantUrls = new Set([...normalizedChainUrls, ...siblingPlans.flatMap(plan => [...plan.urls, plan.target])])
            const identities = addonList.filter(addon => addon?.manifest?.id && relevantUrls.has(normalizeAddonUrl(addon.transportUrl)))
                .map(addon => ({ transportUrl: addon.transportUrl, manifest: { id: addon.manifest.id } }))
            ruleSnapshots?.set(rule.id, rule.updated_at, { chainKey, members: chainMemberStates(addonList, normalizedChainUrls), identities })
        }
        if (rule.addon_list !== undefined) adoptAddonList(rule.addon_list)
        const ensureAddonList = async () => {
            if (addonList) return addonList
            const held = ruleSnapshots?.getList?.(rule.id, rule.updated_at)
            if (held != null) {
                adoptAddonList(held)
                return addonList
            }
            const [ownerSql, ownerParams] = ownerPredicate(rule.owner_sync_user, 3)
            const row = await db.get(`SELECT addon_list, updated_at FROM autopilot_rules WHERE id = $1 AND account_id = $2${ownerSql}`, [rule.id, rule.account_id, ...ownerParams])
            if (!row || (row.updated_at ?? null) !== (rule.updated_at ?? null)) {
                throw Object.assign(new Error('Rule changed during the check; it is re-read next cycle'), { code: 'rule_changed' })
            }
            adoptAddonList(row.addon_list)
            return addonList
        }

        let customChecks = []
        try {
            const raw = rule.custom_check_urls
            let parsed = null
            if (typeof raw === 'string' && raw.length > 0) {
                const decrypted = decryptRuleField(rule, 'custom_check_urls')
                if (decrypted && decrypted.startsWith('[')) {
                    parsed = JSON.parse(decrypted)
                } else if (raw.startsWith('[')) {
                    parsed = JSON.parse(raw)
                }
            } else if (Array.isArray(raw)) {
                parsed = raw
            }
            if (Array.isArray(parsed)) {
                customChecks = parsed.map(item => {
                    if (typeof item === 'string') return item.trim() ? { url: item, appliesTo: [] } : null
                    if (item && typeof item === 'object' && typeof item.url === 'string') {
                        return { url: item.url, appliesTo: Array.isArray(item.appliesTo) ? item.appliesTo.filter(u => typeof u === 'string') : [] }
                    }
                    return null
                }).filter(Boolean).filter(c => c.url)
            }
        } catch (e) {
            fastify.log.warn({ category: 'Autopilot' }, `[${maskContext(rule.account_id)}] Custom check URLs parse failed: ${scrubUrls(e.message)}`)
        }

        let targetActiveUrl = decryptedActiveUrl || chain[0]
        let foundOnline = false

        // Health is the shared state of each member's target (host-health-table.js), one evaluation per
        // target per cycle for every rule and owner. The rule only reads it and decides.
        const activeIndex = normalizedChainUrls.indexOf(currentActiveNorm)
        const members = await Promise.all(chain.map((url, i) => memberStatus(url, {
            owner: rule.owner_sync_user,
            inUse: i === activeIndex,
            ruleId: rule.id,
            accountId: rule.account_id,
            customUrls: customChecks.length > 0 ? customCheckUrlsFor(customChecks, normalizedChainUrls[i]) : [],
        })))
        const decision = decideTarget(members, activeIndex)
        if (decision.targetIndex !== -1) {
            const i = decision.targetIndex
            const url = chain[i]
            targetActiveUrl = url
            foundOnline = true
            if (decision.reason === 'recovered') {
                await ensureAddonList()
                const normUrl = normalizedChainUrls[i]
                const recoveredAddon = addonList.find(a => normalizeAddonUrl(a.transportUrl).toLowerCase() === normUrl)
                if (recoveredAddon && !isSubstantial(recoveredAddon.manifest)) {
                    const freshManifest = await fetchManifestRaw(url, rule.account_id)
                    if (freshManifest && isSubstantial(freshManifest)) {
                        addonList = addonList.map(a =>
                            normalizeAddonUrl(a.transportUrl).toLowerCase() === normUrl
                                ? { ...a, manifest: freshManifest }
                                : a
                        )
                    }
                }
            }
        }
        if (decision.reason === 'active-dead' && runtimeState.conflicts?.resetForIncident(rule, targetActiveUrl, chain.filter((_, i) => members[i].state === 'DOWN'))) {
            siblingPlans = await siblingChainPlans(rule.account_id, rule.id, chain, rule.owner_sync_user, siblingPlans.sourceRows || siblingRows)
            preserveUrls = siblingPlans.contestedUrls || []
            overlapUrls = siblingPlans.overlapUrls || []
        }
        const stabilization = stabilizationFrom(normalizedChainUrls, members)
        if (skipContestedTarget(targetActiveUrl)) { showConflict(); return conflictHeartbeat({ stabilization }) }
        const wantedTarget = normalizeAddonUrl(targetActiveUrl).toLowerCase()
        const leavesDeadActive = decision.reason === 'active-dead' && wantedTarget !== currentActiveNorm
        const paused = leavesDeadActive ? null
            : (runtimeState.conflicts?.getHold(rule.id) || (wantedTarget !== currentActiveNorm ? await runtimeState.conflicts?.fightBudget?.(rule, chain) : null))
        const heldSwap = leavesDeadActive && (runtimeState.conflicts?.getHold(rule.id) || await runtimeState.conflicts?.fightBudget?.(rule, chain))
            ? normalizedChainUrls.filter((_, i) => members[i].state !== 'DOWN') : null
        if (paused) {
            noteCheckError(rule.id, rule.account_id, 'contested_by_other_writer', 'Another writer keeps changing these addons. Enforcement is paused.', paused)
            return conflictHeartbeat({ stabilization })
        }

        const decryptedNormalizedActive = currentActiveNorm
        let normalizedTarget = normalizeAddonUrl(targetActiveUrl).toLowerCase()
        // Publish this cycle's decision so sibling rules derive this chain from it, not from
        // the persisted active_url (written only after the whole account batch). The entry
        // snapshots the row as seen here (persisted value + updated_at); siblingChainPlans
        // retires it once any writer (our own batch commit or a manual edit) touches the row.
        cycleTargets.set(rule.id, {
            target: normalizedTarget,
            persisted: normalizeAddonUrl(decryptedActiveUrl || '').toLowerCase(),
            updatedAt: rule.updated_at ?? null,
        })
        const normalizedChain = normalizedChainUrls

        // Every writer must derive identical one-active flags via the shared helper, for every
        // chain this account manages, not only this rule's (applyAccountChainFlags), otherwise
        // the writer publishes its stale copy of the sibling chains. Chains this list cannot
        // express are handed to the write-time mirror instead, so the derivation (this rule's
        // decided targets) always outranks the platform's not-yet-updated member set.
        const flagTarget = normalizedTarget
        let updatedAddonList = null
        let mirrorChainUrls = []
        let ownViolation = false
        const ensureUpdatedAddonList = async () => {
            if (updatedAddonList) return updatedAddonList
            const loaded = await ensureAddonList()
            siblingPlans = await siblingChainPlans(rule.account_id, rule.id, chain, rule.owner_sync_user, siblingPlans.sourceRows || siblingRows, loaded)
            if (siblingPlans.readFailed) throw new Error('Sibling rule state could not be read safely. Enforcement will retry.')
            preserveUrls = siblingPlans.contestedUrls || preserveUrls
            overlapUrls = siblingPlans.overlapUrls || overlapUrls
            const ownChain = applyOneActiveFlags(loaded, normalizedChain, flagTarget, preserveUrls)
            const folded = siblingPlans.length > 0 ? applyAccountChainFlags(ownChain.list, siblingPlans) : { list: ownChain.list, skipped: [] }
            ownViolation = ownChain.violationDetected
            updatedAddonList = folded.list
            mirrorChainUrls = folded.skipped.flatMap(p => p.urls)
            return updatedAddonList
        }
        const snapshot = addonList ? null : ruleSnapshots?.get(rule.id, rule.updated_at)
        let violationDetected
        if (snapshot && snapshot.chainKey === chainKey) {
            if (snapshot.identities?.length > 0) {
                siblingPlans = await siblingChainPlans(rule.account_id, rule.id, chain, rule.owner_sync_user, siblingPlans.sourceRows || siblingRows, snapshot.identities)
                preserveUrls = siblingPlans.contestedUrls || preserveUrls
                overlapUrls = siblingPlans.overlapUrls || overlapUrls
            }
            violationDetected = violationFromStates(snapshot.members.filter(([url]) => !preserveUrls.includes(url)), flagTarget)
        } else {
            await ensureUpdatedAddonList()
            violationDetected = ownViolation
        }

        if (skipContestedTarget(targetActiveUrl)) { showConflict(); return conflictHeartbeat({ stabilization }) }

        let hasChanged = normalizedTarget !== decryptedNormalizedActive

        // Platform drift is not audited during the health cycle.
        const needsSync = hasChanged || violationDetected

        let reconciledList = null
        let syncSucceeded = !needsSync
        // Native connections a swap did not reach; null means all of them (the target list itself failed).
        let unpushedConnections = []
        let confirmedScopes = []
        let pushedPlatforms = null
        let failingPlatforms = null
        if (needsSync) await ensureUpdatedAddonList()
        if (skipContestedTarget(targetActiveUrl)) { showConflict(); return conflictHeartbeat({ stabilization }) }
        if (needsSync) {
            // A rule deleted mid-cycle (its account was removed) must never push its stored list.
            // The owner-state assert beside it covers a block that landed mid-cycle.
            await assertAccountActive(rule.owner_sync_user)
            const [liveOwnerSql, liveOwnerParams] = ownerPredicate(rule.owner_sync_user, 3)
            const live = await db.get(`SELECT 1 FROM autopilot_rules WHERE id = $1 AND account_id = $2 AND is_active = 1${liveOwnerSql} LIMIT 1`, [rule.id, rule.account_id, ...liveOwnerParams])
            if (!live) throw Object.assign(new Error('Rule was removed during the check'), { code: 'rule_changed' })
        }
        if (needsSync) {
            const statusMsg = foundOnline ? `Swapping to: ${urlRef(normalizedTarget)}` : `Outage! Primary offline, keeping/forcing ${urlRef(normalizedTarget)}`
            // Ring: only a real tier switch renders (ap.swap or ap.recovery when the primary came
            // back). Outage re-forcing has no template and keeps today's hidden behavior.
            const ringPlatforms = [decryptedAuthKey ? 'stremio' : null, hasConnectionTarget ? rule.platform : null].filter(Boolean)
            const tierFmt = foundOnline && hasChanged ? (normalizedTarget === normalizedChainUrls[0] ? 'ap.recovery' : 'ap.swap') : null
            const ringFields = tierFmt === 'ap.recovery'
                ? { fmt: tierFmt, acct: rule.account_id, to: urlRef(normalizedTarget), platforms: ringPlatforms }
                : tierFmt === 'ap.swap'
                    ? { fmt: tierFmt, acct: rule.account_id, from: urlRef(currentActiveNorm), to: urlRef(normalizedTarget), platforms: ringPlatforms }
                    : {}
            fastify.log.info({ category: 'Autopilot', ...ringFields }, `[${maskContext(rule.account_id)}] [Enforcement] ${statusMsg} (Swap: ${hasChanged}, Multi-Enabled: ${violationDetected})`)

            const pushStartedAt = Date.now()
            try {
                if (!decryptedAuthKey) {
                    const result = await enforceConnectionOnly(rule, updatedAddonList, chain, targetActiveUrl, siblingPlans, mirrorChainUrls, null, { healthSwap: hasChanged, heldSwap })
                    await ensureWorkerFence()
                    const { synced } = result
                    if (synced.length === 0) {
                        if (result.chainGuardSkipped) {
                            fastify.log.warn({ category: 'Autopilot', fmt: 'ap.enforce_skip', acct: rule.account_id, reason: 'chain-guard' }, `[${maskContext(rule.account_id)}] Connection enforcement skipped by chain guard; live provider state did not prove the managed chain. Will retry on the next health cycle.`)
                            syncSucceeded = false
                        } else {
                            throw new Error('Connection enforcement failed')
                        }
                    } else {
                        unpushedConnections = result.failedIds || []
                        // The pruned set is proven against every targeted connection's
                        // live read; drop exactly those URLs from the snapshot we persist.
                        const pruned = new Set((result.prunedUrls || []).map(url => normalizeAddonUrl(url).toLowerCase()))
                        const baseList = pruned.size > 0
                            ? updatedAddonList.filter(addon => !pruned.has(normalizeAddonUrl(addon?.transportUrl || addon?.url || '').toLowerCase()))
                            : updatedAddonList
                        if (result.recoveredAddons.length > 0) {
                            const recoveredByUrl = new Map(result.recoveredAddons.map(addon => [normalizeAddonUrl(addon?.transportUrl || '').toLowerCase(), addon]))
                            const existingUrls = new Set()
                            reconciledList = baseList.map(addon => {
                                const url = normalizeAddonUrl(addon?.transportUrl || '').toLowerCase()
                                existingUrls.add(url)
                                return recoveredByUrl.get(url) || addon
                            })
                            for (const addon of result.recoveredAddons) {
                                const url = normalizeAddonUrl(addon?.transportUrl || '').toLowerCase()
                                if (url && !existingUrls.has(url)) reconciledList.push(addon)
                            }
                        } else {
                            reconciledList = baseList
                        }
                        syncSucceeded = true
                        pushedPlatforms = result.targets ? platformResults(result.targets, { okIds: result.syncedIds, states: result.connectionStates, since: pushStartedAt }) : null
                        confirmedScopes = result.syncedIds || (await reconciler.resolveConnections(rule.account_id, rule.owner_sync_user, cycleCache?.platformRead) || []).filter(c => c.enabled && (!rule.connection_id || c.id === rule.connection_id) && result.synced.includes(c.platform) && !(result.failedIds || []).includes(c.id)).map(c => c.id)
                        fastify.log.info({ category: 'Autopilot', fmt: 'ap.push', n: reconciledList?.length ?? updatedAddonList?.length, acct: rule.account_id, ref: urlRef(normalizedTarget), platforms: synced }, `[${maskContext(rule.account_id)}] Synced ${urlRef(normalizedTarget)} to ${synced.join(', ')}.`)
                    }
                } else if (isUnifiedEnforcement() && reconciler?.enforceAccount) {
                    const connections = await reconciler.resolveConnections(rule.account_id, rule.owner_sync_user, cycleCache?.platformRead) || []
                    // Carry the real Stremio connection state into the unified push: a paused
                    // Stremio login on a mixed account must not be force-written.
                    const resolvedStremio = connections.filter(c => c.platform === 'stremio')
                    const stremioState = resolvedStremio.find(c => c.credentials?.authKey === decryptedAuthKey) || resolvedStremio.find(c => c.id === `${rule.account_id}:stremio`)
                    const stremioConn = ruleStremioConnection(rule, decryptedAuthKey, stremioState ? stremioState.enabled !== false : true)
                    const connectionTargets = hasChanged ? connections.filter(c => c.enabled && c.platform !== 'stremio') : []
                    const stremioTarget = stremioConn.enabled ? stremioConn : null
                    const enforceTargets = [...(stremioTarget ? [stremioTarget] : []), ...connectionTargets]
                    const confirmedIds = new Set()
                    const connectionStates = {}
                    const conflictHolds = {}
                    let chainGuardSkipped = false
                    let stremioError = null
                    let stremioCanonical = null
                    const absorb = (outcome, targets) => {
                        if (!outcome) return
                        const okIds = Array.isArray(outcome.syncedIds)
                            ? outcome.syncedIds
                            : (targets || []).filter(t => (outcome.synced || []).includes(t.platform)).map(t => t.id)
                        for (const id of okIds) confirmedIds.add(id)
                        Object.assign(connectionStates, outcome.connectionStates || {})
                        Object.assign(conflictHolds, outcome.conflictHolds || {})
                        chainGuardSkipped = chainGuardSkipped || outcome.chainGuardSkipped === true
                    }
                    if (stremioTarget) {
                        // Same lock Hydra mutations take: the unified read-modify-write must not
                        // interleave with a Hydra collection write. Nothing inside re-acquires it.
                        const outcome = await withStremioWriteLock({ accountId: rule.account_id, authKey: decryptedAuthKey }, async () => {
                            let built = null
                            try {
                                built = await buildReconciledList(decryptedAuthKey, chain, targetActiveUrl, rule.account_id, rule.id, updatedAddonList, hasChanged, rule.owner_sync_user, rule.connection_id)
                            } catch (err) {
                                if (err instanceof AuthStateError || err instanceof StateUnavailableError) throw err
                                // A Stremio read failure is the Stremio leg's failure only: native
                                // targets still enforce from the stored list and Stremio is retried.
                                stremioError = err
                                fastify.log.warn({ category: 'Autopilot' }, `[${maskContext(rule.account_id)}] Stremio read failed; native targets still enforce: ${scrubUrls(err.message)}`)
                                return null
                            }
                            built.canonical = await withCurrentDestinations(built.canonical, rule.account_id, rule.owner_sync_user, cycleCache)
                            stremioCanonical = built.canonical
                            reconciledList = built.canonical
                            const stremioWriter = async (conn) => {
                                try {
                                    await writeStremioCollection(conn.credentials.authKey, built.canonical, { remoteAddons: built.remoteAddons, normalizedActive: built.normalizedActive, accountId: rule.account_id, syncUser: rule.owner_sync_user, connectionId: conn.id, ruleId: rule.id, chain, healthSwap: hasChanged, heldSwap, preserveUrls: built.preserveUrls || [] })
                                } catch (err) {
                                    if (err.status === 401) {
                                        fastify.log.error({ category: 'Autopilot', fmt: 'ap.auth_expired', acct: rule.account_id }, `[${maskContext(rule.account_id)}] Auth Key Expired (401). Disabling rule.`)
                                        const [ownerSql, ownerParams] = ownerPredicate(rule.owner_sync_user, 4)
                                        await db.run(`UPDATE autopilot_rules SET is_active = 0, updated_at = ${nextRuleVersion('$1')} WHERE id = $2 AND account_id = $3${ownerSql}`, [nowMs(), rule.id, rule.account_id, ...ownerParams])
                                        cycleCache?.sibling.invalidateAccount(rule.account_id)
                                    }
                                    stremioError = err
                                    throw err
                                }
                            }
                            return reconciler.enforceAccount(rule.account_id, [stremioTarget], built.canonical, { stremioWriter, canWrite: () => canWriteWithFence(rule), workerFence, platformRead: cycleCache?.platformRead, ...(preserveUrls.length > 0 ? { preserveUrls } : {}) })
                        })
                        await ensureWorkerFence()
                        absorb(outcome, [stremioTarget])
                    }
                    if (connectionTargets.length > 0) {
                        const canonical = stremioCanonical || await withCurrentDestinations(updatedAddonList, rule.account_id, rule.owner_sync_user, cycleCache)
                        if (!reconciledList) reconciledList = canonical
                        const outcome = await reconciler.enforceAccount(rule.account_id, connectionTargets, canonical, { canWrite: () => canWriteWithFence(rule), workerFence, platformRead: cycleCache?.platformRead, ...(preserveUrls.length > 0 ? { preserveUrls } : {}) })
                        await ensureWorkerFence()
                        absorb(outcome, connectionTargets)
                    }
                    const heldFromWrite = Object.values(conflictHolds)[0]
                    if (heldFromWrite) {
                        throw Object.assign(new Error('Another writer keeps changing these addons. Enforcement is paused.'), {
                            code: 'contested_by_other_writer',
                            conflict: heldFromWrite,
                        })
                    }
                    unpushedConnections = enforceTargets.filter(t => !confirmedIds.has(t.id)).map(t => t.id)
                    confirmedScopes = [
                        ...(stremioTarget && confirmedIds.has(stremioTarget.id) ? ['stremio'] : []),
                        ...connectionTargets.filter(c => confirmedIds.has(c.id)).map(c => c.id),
                    ]
                    syncSucceeded = enforceTargets.some(t => confirmedIds.has(t.id))
                    pushedPlatforms = platformResults(enforceTargets, { okIds: [...confirmedIds], states: connectionStates, since: pushStartedAt })
                    const syncedPlatforms = enforceTargets.filter(t => confirmedIds.has(t.id)).map(t => t.platform === 'stremio' ? 'Stremio' : t.platform)
                    const failedPlatforms = enforceTargets.filter(t => !confirmedIds.has(t.id)).map(t => t.platform)
                    if (enforceTargets.length > 0 && !syncSucceeded) {
                        failingPlatforms = failedPlatforms
                        const details = [
                            stremioError ? `Stremio: ${scrubUrls(stremioError.message)}` : null,
                            ...enforceTargets.filter(t => !confirmedIds.has(t.id) && t.platform !== 'stremio' && connectionStates[t.id]?.lastError)
                                .map(t => `${t.platform}: ${scrubUrls(connectionStates[t.id].lastError)}`),
                        ].filter(Boolean)
                        const detail = details.length > 0 ? `: ${details.join('; ')}` : ''
                        throw Object.assign(new Error(`Enforcement failed on every targeted platform${chainGuardSkipped ? ' (chain guard)' : ''}${detail}`), stremioError ? { cause: stremioError, ...(stremioError.code ? { code: stremioError.code } : {}) } : {})
                    }
                    if (enforceTargets.length === 0) fastify.log.warn({ category: 'Autopilot' }, `[${maskContext(rule.account_id)}] No enabled target to enforce.`)
                    if (stremioError) fastify.log.warn({ category: 'Autopilot' }, `[${maskContext(rule.account_id)}] Stremio leg will be retried: ${scrubUrls(stremioError.message)}`)
                    const failedNote = failedPlatforms.length > 0 ? ` (push failed: ${failedPlatforms.join(', ')})` : ''
                    fastify.log.info({ category: 'Autopilot', fmt: 'ap.push', n: reconciledList?.length ?? 0, acct: rule.account_id, ref: urlRef(normalizedTarget), platforms: [...confirmedIds], failnote: failedPlatforms.length > 0 ? failedPlatforms : null }, `[${maskContext(rule.account_id)}] Synced ${urlRef(normalizedTarget)} to ${syncedPlatforms.join(', ')}.${failedNote}`)
                } else {
                    const stremioTarget = { id: `${rule.account_id}:stremio`, platform: 'stremio', enabled: true }
                    const syncedPlatforms = []
                    const failedPlatforms = []
                    let stremioError = null
                    let connectionError = null
                    try {
                        reconciledList = await syncStremioLive(decryptedAuthKey, chain, targetActiveUrl, rule.account_id, rule.id, updatedAddonList, hasChanged, rule.owner_sync_user, { healthSwap: hasChanged, heldSwap })
                        await ensureWorkerFence()
                        syncSucceeded = true
                        confirmedScopes = ['stremio']
                        syncedPlatforms.push('Stremio')
                        pushedPlatforms = [{ id: stremioTarget.id, platform: 'stremio', ok: true }]
                    } catch (stremioErr) {
                        // Typed state refusals are background skips, not sync failures.
                        if (stremioErr instanceof AuthStateError || stremioErr instanceof StateUnavailableError) throw stremioErr
                        stremioError = stremioErr
                        failedPlatforms.push('stremio')
                        pushedPlatforms = [{ id: stremioTarget.id, platform: 'stremio', ok: false, error: pushErrorCode(stremioErr.message) }]
                        fastify.log.warn({ category: 'Autopilot' }, `[${maskContext(rule.account_id)}] Stremio sync failed; continuing with native connections: ${scrubUrls(stremioErr.message)}`)
                    }
                    // A Stremio failure must not skip the native connections of a mixed
                    // account: they enforce independently and their success stands.
                    if (reconciler && (stremioError || hasChanged)) {
                        let connTargets = []
                        try {
                            const conns = await reconciler.resolveConnections(rule.account_id, rule.owner_sync_user, cycleCache?.platformRead)
                            const targets = conns.filter(c => c.enabled && c.platform !== 'stremio')
                            connTargets = targets
                            if (targets.length > 0) {
                                const baseList = reconciledList ?? updatedAddonList
                                const outcome = preserveUrls.length > 0
                                    ? await reconciler.enforceAccount(rule.account_id, targets, baseList, { requiredUrls: chain, requiredActiveUrl: targetActiveUrl, preserveUrls, canWrite: () => canWriteWithFence(rule), workerFence, platformRead: cycleCache?.platformRead })
                                    : await reconciler.reconcileAccount(rule.account_id, null, conns, baseList, { canWrite: () => canWriteWithFence(rule), workerFence, platformRead: cycleCache?.platformRead })
                                await ensureWorkerFence()
                                const unreachedIds = preserveUrls.length > 0 ? new Set(unpushedConnectionIds(targets, outcome)) : null
                                const unreached = targets.filter(c => c.enabled && (unreachedIds ? unreachedIds.has(c.id) : RETRYABLE_RECONCILE.has(reconcileOutcomeKey(outcome?.outcomes?.[c.id]))))
                                confirmedScopes.push(...targets.filter(c => c.enabled && (outcome?.outcomes?.[c.id] ? ['written', 'unchanged'].includes(outcome.outcomes[c.id].outcome) : !unreached.includes(c))).map(c => c.id))
                                const reached = targets.filter(c => !unreached.includes(c))
                                unpushedConnections = [...(stremioError ? [stremioTarget.id] : []), ...unreached.map(c => c.id)]
                                const stremioEntry = stremioError
                                    ? { id: stremioTarget.id, platform: 'stremio', ok: false, error: pushErrorCode(stremioError.message) }
                                    : { id: stremioTarget.id, platform: 'stremio', ok: true }
                                pushedPlatforms = [stremioEntry, ...platformResults(targets, { okIds: reached.map(c => c.id), states: outcome?.connectionStates ?? reconciler.getConnectionStates?.(rule.account_id, ruleHealthOwner(rule)), outcomes: outcome?.outcomes, since: pushStartedAt })]
                                syncedPlatforms.push(...reached.map(c => c.platform))
                                failedPlatforms.push(...unreached.map(c => c.platform))
                                if (reached.length > 0) syncSucceeded = true
                            }
                        } catch (connErr) {
                            // Typed state refusals are background skips, not sync failures.
                            if (connErr instanceof AuthStateError || connErr instanceof StateUnavailableError) throw connErr
                            connectionError = connErr
                            unpushedConnections = connTargets.length > 0 ? connTargets.map(c => c.id) : null
                            const failedNames = connTargets.length > 0 ? connTargets.map(c => c.platform) : [rule.platform && rule.platform !== 'stremio' ? rule.platform : 'native']
                            failedPlatforms.push(...failedNames)
                            pushedPlatforms = [pushedPlatforms[0], ...platformResults(connTargets, { okIds: [], failure: connErr.message })]
                            fastify.log.warn({ category: 'Autopilot' }, `[${maskContext(rule.account_id)}] Connection sync failed: ${scrubUrls(connErr.message)}`)
                        }
                    }
                    if (stremioError && !syncSucceeded) {
                        failingPlatforms = [...new Set(failedPlatforms)]
                        if (connectionError) {
                            throw Object.assign(new Error(`${scrubUrls(stremioError.message)}; connection sync failed: ${scrubUrls(connectionError.message)}`), {
                                cause: stremioError,
                                ...(stremioError.code || connectionError.code ? { code: stremioError.code || connectionError.code } : {}),
                            })
                        }
                        throw stremioError
                    }
                    const failedNote = failedPlatforms.length > 0 ? ` (push failed: ${failedPlatforms.join(', ')})` : ''
                    fastify.log.info({ category: 'Autopilot', fmt: 'ap.push', n: reconciledList?.length ?? updatedAddonList?.length, acct: rule.account_id, ref: urlRef(normalizedTarget), platforms: syncedPlatforms, failnote: failedPlatforms.length > 0 ? failedPlatforms : null }, `[${maskContext(rule.account_id)}] Synced ${urlRef(normalizedTarget)} to ${syncedPlatforms.join(', ')}.${failedNote}`)
                }

                if (syncSucceeded) await ensureWorkerFence()
                if (syncSucceeded) runtimeState.conflicts?.recordWrite(rule, normalizedChain.filter(url => !preserveUrls.includes(url)), normalizedTarget, confirmedScopes)

                // Post-write owner recheck (snapshot only, zero DB reads): a block that
                // landed while the platform write was in flight suppresses the failover
                // history row, the notification, the retry scheduling and the commit plan.
                const ownerBlockedAfterWrite = accountBlockedInSnapshot(rule.owner_sync_user)

                // A failed leg is retried even on a non-swap repair cycle (hasChanged false).
                const retryUnpushed = unpushedConnections === null || unpushedConnections.length > 0
                if (!ownerBlockedAfterWrite && connectionRetry && ((hasChanged && syncSucceeded) || retryUnpushed)) {
                    if (retryUnpushed) {
                        connectionRetry.schedule(rule.id, { accountId: rule.account_id, target: normalizedTarget, connectionIds: unpushedConnections })
                        fastify.log.warn({ category: 'Autopilot' }, `[${maskContext(rule.account_id)}] Connection push will be retried: ${unpushedConnections ? `${unpushedConnections.length} connection(s)` : 'every connection'}.`)
                    } else {
                        connectionRetry.clear(rule.id)
                    }
                }

                if (!ownerBlockedAfterWrite && hasChanged && syncSucceeded) {
                    const primaryUrl = chain[0]
                    const type = normalizedTarget === normalizeAddonUrl(primaryUrl).toLowerCase() ? 'recovery' : 'failover'
                    const msg = TRANSITION_MESSAGES[type]

                    const reason = switchReason({ type, decision, members, activeIndex, targetIndex: normalizedChainUrls.indexOf(normalizedTarget), chain, timeoutMs: PROBE_TIMEOUT_MS })
                    const retryAt = pushedPlatforms?.some(p => !p.ok) ? connectionRetry?.get?.(rule.id)?.nextAt ?? null : null
                    transitionEffect = async () => {
                        if (accountBlockedInSnapshot(rule.owner_sync_user)) return false
                        const notified = {}
                        let sent = false
                        try {
                            sent = await notifyTransition(rule, { type, msg, chain, targetActiveUrl }, notified)
                        } catch (err) {
                            fastify.log.error({ category: 'Autopilot' }, `[${maskContext(rule.account_id)}] Notification failed: ${scrubUrls(err?.message || String(err))}`)
                        }
                        await recordFailoverHistory(rule, type, msg, primaryUrl, targetActiveUrl, {
                            chain: normalizedChain,
                            activeUrl: normalizedTarget,
                            from: currentActiveNorm,
                            ...(reason ? { reason } : {}),
                            ...(pushedPlatforms ? { platforms: pushedPlatforms } : {}),
                            notified: notified.channel ?? null,
                            ...(notified.channel ? { notifiedOk: notified.sent === true } : {}),
                            ...(retryAt ? { retryAt } : {}),
                        }, getHealthLatency(targetActiveUrl))
                        return sent
                    }
                }
                if (ownerBlockedAfterWrite) {
                    fastify.log.warn({ category: 'Autopilot' }, `[${maskContext(rule.account_id)}] Post-write effects skipped: the account owner is blocked.`)
                    return null
                }
            } catch (syncErr) {
                if (syncErr instanceof AuthStateError || syncErr instanceof StateUnavailableError) {
                    // A typed state refusal is a background skip: no check error, no
                    // retry scheduling, no dirty update and no commit plan.
                    fastify.log.warn({ category: 'Autopilot' }, `[${maskContext(rule.account_id)}] Sync skipped for ${gateCode(syncErr)}; no effects recorded.`)
                    if (syncErr instanceof AuthStateError && connectionRetry) connectionRetry.clear(rule.id)
                    ruleSnapshots?.releaseList?.(rule.id)
                    return null
                }
                const failed = failingPlatforms && failingPlatforms.length > 0 ? [...new Set(failingPlatforms)] : ['stremio']
                const platformLabel = failed.map(p => p === 'stremio' ? 'Stremio' : p).join(', ')
                fastify.log.error({ category: 'Autopilot', fmt: 'ap.push_failed', acct: rule.account_id, platform: failed[0], platforms: failed, err: syncErr }, `[${maskContext(rule.account_id)}] ${platformLabel} sync error: ${scrubUrls(syncErr.message)}`)
                if (!showConflict() && !['chain_overlap', 'contested_by_other_writer'].includes(syncErr.code)) noteCheckError(rule.id, rule.account_id, 'sync_failed', syncErr.message)
            }
        }

        if (accountBlockedInSnapshot(rule.owner_sync_user)) {
            if (connectionRetry) connectionRetry.clear(rule.id)
            return null
        }
        if (connectionRetry && syncSucceeded && !hasChanged) {
            const entry = connectionRetry.takeDue(rule.id, normalizedTarget)
            if (entry) await retryConnectionPush(rule, entry, { decryptedAuthKey, chain, targetActiveUrl, normalizedTarget, normalizedChain, siblingPlans, preserveUrls, ensureUpdatedAddonList, getMirrorChainUrls: () => mirrorChainUrls })
        }

        if (syncSucceeded && !showConflict()) clearCheckError(rule.id)
        if (needsSync && !syncSucceeded) ruleSnapshots?.holdList?.(rule.id, rule.updated_at, addonListRaw)
        else if (needsSync) ruleSnapshots?.releaseList?.(rule.id)

        const update = planCommit({
            rule, stabilization, needsSync, syncSucceeded, hasChanged, decryptedActiveUrl,
            targetActiveUrl, reconciledList, updatedAddonList, storedAddonListKey: needsSync && syncSucceeded ? storedAddonListKey() : null, shouldUpdateNotificationTime: false
        })
        // Owner identity rides the dirty update so the scheduler can drop commits for
        // owners blocked between processing and the flush (snapshot check, no DB read).
        if (update) {
            update.ownerSyncUser = rule.owner_sync_user
            if (transitionEffect) update.transitionEffect = transitionEffect
        }
        return update
    }

    return { processAutopilotRule }
}
