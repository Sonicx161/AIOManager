import { createHash } from 'node:crypto'
import db from '../db.js'
import { encrypt, decrypt } from '../crypto.js'
import { PRIMARY_KEY, FALLBACK_KEYS } from '../keys.js'
import { verifyAuth } from '../auth.js'
import { isSafeUrlResolved } from '../utils/ssrf.js'
import { safeFetchWithRedirects } from '../utils/safe-fetch.js'
import { maskContext } from '../utils/log-helpers.js'
import { proxyQueue, proxyQueueKeyCounts, serverState } from '../state.js'
import { trace } from '../utils/trace.js'
import { applyOneActiveFlags } from '../autopilot/one-active.js'
import { getGlobalWebhook, setGlobalWebhook, maskWebhookUrl } from '../autopilot/global-webhook.js'
import {
    PurgeStaleError,
    comparePurgeReview,
    deleteAccountRulesSnapshot,
    deleteReviewedPurgeRules,
    loadPurgePreview,
    loadPurgeRowsForReview,
    normalizePurgeReview,
    normalizePurgeSelection,
} from '../lib/autopilot-purge.js'
import {
    RULE_PURGED_ERROR,
    recordRuleTombstones,
    isRulePurged,
    rulePurgedResult,
    withAutopilotWriteLock,
} from '../lib/autopilot-rule-tombstones.js'

const AUTOPILOT_BODY_LIMIT = 1024 * 1024 * 5

export function registerAutopilotRoutes(fastify, autopilotEngine) {
    async function upsertCredential(owner, accountId, accountName, encryptedAuthKey, credentialType = 'stremio', connectionId = null, conn = db) {
        if (!encryptedAuthKey && !connectionId) return
        try {
            const credId = connectionId ? `${owner}:${connectionId}` : `${owner}:${accountId}`
            const now = Date.now()
            if (db.type === 'postgres') {
                await conn.run(
                    `INSERT INTO server_credentials (id, sync_user, account_id, account_name, auth_key, updated_at, credential_type, connection_id)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                     ON CONFLICT (id) DO UPDATE SET auth_key = EXCLUDED.auth_key, updated_at = EXCLUDED.updated_at, credential_type = EXCLUDED.credential_type, connection_id = EXCLUDED.connection_id`,
                    [credId, owner, accountId, accountName || '', encryptedAuthKey, now, credentialType, connectionId]
                )
            } else {
                await conn.run(
                    `INSERT OR REPLACE INTO server_credentials (id, sync_user, account_id, account_name, auth_key, updated_at, credential_type, connection_id)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
                    [credId, owner, accountId, accountName || '', encryptedAuthKey, now, credentialType, connectionId]
                )
            }
        } catch (credErr) {
            fastify.log.warn({ category: 'Autopilot' }, `Failed to upsert credential for ${maskContext(accountId)}: ${credErr.message}`)
        }
    }
    const { sendNotification, syncStremioLive, getRuleRuntimeState, clearRuleRuntimeState, clearAccountRuleRuntimeState } = autopilotEngine
    const ENFORCEMENT_DEBOUNCE_MS = 30_000
    const MAX_BATCH_STATE_ACCOUNTS = 500
    const enforcementDebounce = new Map()
    let lastDebouncePrune = 0

    const stableStringify = (value) => {
        if (value === undefined) return 'undefined'
        if (value === null || typeof value !== 'object') return JSON.stringify(value)
        if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`

        return `{${Object.keys(value)
            .filter(key => value[key] !== undefined)
            .sort()
            .map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
            .join(',')}}`
    }

    const plainJsonEqual = (left, right) =>
        stableStringify(left ?? null) === stableStringify(right ?? null)

    const isSafeAutopilotUrl = async (url) =>
        typeof url === 'string' && await isSafeUrlResolved(url.replace(/^stremio:\/\//i, 'https://'))


    // appliesTo is stored verbatim: the engine never widens non-empty scopes and [] stays born-global.
    const normCustomChecks = (arr) => {
        if (!Array.isArray(arr)) return []
        return arr.map(item => {
            if (typeof item === 'string') return { url: item, appliesTo: [] }
            if (item && typeof item === 'object' && typeof item.url === 'string') {
                const appliesTo = Array.isArray(item.appliesTo) ? item.appliesTo.filter(u => typeof u === 'string') : []
                return { url: item.url, appliesTo }
            }
            return null
        }).filter(Boolean)
    }

    // appliesTo entries are comparison keys only — format-check, never SSRF-check.
    const isValidAppliesToEntry = (entry) => {
        if (typeof entry !== 'string' || !entry.trim()) return false
        const trimmed = entry.trim()
        const schemeMatch = trimmed.match(/^([a-z][a-z0-9+.-]*):\/\//i)
        if (schemeMatch && !/^(?:https?|stremio)$/i.test(schemeMatch[1])) return false
        const candidate = schemeMatch ? trimmed : `https://${trimmed}`
        try {
            const { protocol } = new URL(candidate)
            return protocol === 'http:' || protocol === 'https:' || protocol === 'stremio:'
        } catch {
            return false
        }
    }

    const validateRulePayload = async ({ id, accountId, authKey, connectionId, priorityChain, activeUrl, addonList, customCheckUrls }) => {
        if (!id || !accountId || (!authKey && !connectionId) || !Array.isArray(priorityChain) || priorityChain.length === 0) {
            return 'Missing required Autopilot data'
        }
        const chainResults = await Promise.all(priorityChain.map(isSafeAutopilotUrl))
        if (!chainResults.every(Boolean)) return 'Priority chain contains an unsafe URL'
        if (activeUrl && !(await isSafeAutopilotUrl(activeUrl))) return 'Active URL is unsafe'
        if (addonList && Array.isArray(addonList) && addonList.length > 500) return 'Addon list exceeds maximum size (500)'
        if (customCheckUrls !== undefined && customCheckUrls !== null) {
            if (!Array.isArray(customCheckUrls)) return 'customCheckUrls must be an array'
            if (customCheckUrls.length > 5) return 'customCheckUrls exceeds maximum of 5 entries'
            for (const entry of customCheckUrls) {
                let checkUrl
                let appliesTo
                if (typeof entry === 'string') {
                    checkUrl = entry
                    appliesTo = []
                } else if (entry && typeof entry === 'object' && typeof entry.url === 'string') {
                    checkUrl = entry.url
                    appliesTo = Array.isArray(entry.appliesTo) ? entry.appliesTo : []
                } else {
                    return 'customCheckUrls entries must be a string or { url, appliesTo } object'
                }
                if (!/^https?:\/\//i.test(checkUrl)) return 'customCheckUrls must contain valid http(s) URLs'
                if (!(await isSafeUrlResolved(checkUrl.replace(/^stremio:\/\//i, 'https://')))) return 'customCheckUrls contains an unsafe URL'
                if (appliesTo.length > 10) return 'customCheckUrls appliesTo exceeds maximum of 10 addons'
                if (appliesTo.some(au => !isValidAppliesToEntry(au))) return 'customCheckUrls appliesTo entries must be valid addon URLs'
            }
        }
        return null
    }

    // The worker owns addon_list/active_url on automatic rules: an open tab's background
    // echo must never rewrite them or re-enforce a stale copy of them.
    const STORED_STATE_UNREADABLE = 'stored addon list unreadable; enforcement skipped'

    const engineOwnedSyncFields = (existingRule, { addonList, activeUrl, is_automatic }) => {
        if (!existingRule || existingRule.is_automatic !== 1 || !is_automatic) return { addonList, activeUrl }
        const listBlobPresent = Boolean(existingRule.addon_list)
        const activeBlobPresent = Boolean(existingRule.active_url)
        try {
            const storedList = listBlobPresent ? JSON.parse(decrypt(existingRule.addon_list, FALLBACK_KEYS) || 'null') : null
            const storedActive = activeBlobPresent ? decrypt(existingRule.active_url, FALLBACK_KEYS) : null
            // Unreadable stored blobs must never adopt the client's copy - the rule requires repair.
            if ((listBlobPresent && storedList === null) || (activeBlobPresent && storedActive === null)) {
                return { blocked: true }
            }
            return { addonList: storedList ?? addonList, activeUrl: storedActive ?? activeUrl }
        } catch {
            return { blocked: true }
        }
    }

    async function checkPlaintextEqual(existingRule, { authKey, priorityChain, addonList, activeUrl, webhookUrl, is_active, is_automatic, cooldown_ms, messageTemplate, name, customCheckUrls }) {
        if (!existingRule) return false
        const existingAuthKey = existingRule.auth_key ? decrypt(existingRule.auth_key, FALLBACK_KEYS) : ''
        const existingChainStr = existingRule.priority_chain ? decrypt(existingRule.priority_chain, FALLBACK_KEYS) : ''
        if (existingRule.priority_chain && !existingChainStr) throw new Error('Decryption failed')
        const existingChain = existingChainStr ? JSON.parse(existingChainStr) : []
        const existingAddonList = existingRule.addon_list ? JSON.parse(decrypt(existingRule.addon_list, FALLBACK_KEYS) || 'null') : null
        const existingActiveUrl = existingRule.active_url ? decrypt(existingRule.active_url, FALLBACK_KEYS) : null
        const existingWebhookUrl = existingRule.webhook_url ? decrypt(existingRule.webhook_url, FALLBACK_KEYS) : null
        let existingCustomCheckUrls = []
        try {
            if (existingRule.custom_check_urls) {
                const decrypted = decrypt(existingRule.custom_check_urls, FALLBACK_KEYS)
                const source = decrypted && decrypted.startsWith('[') ? decrypted : (existingRule.custom_check_urls.startsWith('[') ? existingRule.custom_check_urls : null)
                if (source) existingCustomCheckUrls = JSON.parse(source)
            }
        } catch (e) { existingCustomCheckUrls = [] }

        return existingAuthKey === (authKey || '') &&
            JSON.stringify(existingChain) === JSON.stringify(priorityChain) &&
            JSON.stringify(existingAddonList) === JSON.stringify(addonList ?? null) &&
            (existingActiveUrl || null) === (activeUrl || null) &&
            (existingWebhookUrl || null) === (webhookUrl || null) &&
            !!existingRule.is_active === !!is_active &&
            !!existingRule.is_automatic === !!is_automatic &&
            (existingRule.cooldown_ms ?? null) === (cooldown_ms ?? null) &&
            (existingRule.message_template ?? null) === (messageTemplate ?? null) &&
            existingRule.name === name &&
            JSON.stringify(normCustomChecks(existingCustomCheckUrls)) === JSON.stringify(normCustomChecks(customCheckUrls))
    }

    async function upsertRuleRecord({ id, accountId, name, authKey, priorityChain, activeUrl, addonList, webhookUrl, is_active, is_automatic, cooldown_ms, messageTemplate, platform, connectionId, customCheckUrls }, existingRule, authUser, preserveEngineOwned = false, conn = db) {
        const effectivePlatform = (platform || 'stremio').toLowerCase()
        const encryptedAuthKey = authKey ? encrypt(authKey, PRIMARY_KEY) : null
        const encryptedChain = encrypt(JSON.stringify(priorityChain), PRIMARY_KEY)
        // preserveEngineOwned (spec F4): the stored addon_list/active_url blobs are
        // unreadable and must survive this upsert untouched — never nulled (the
        // ON CONFLICT UPDATE self-assigns them), never replaced by client values.
        // Blocked always implies an existing row, so the INSERT VALUES never land.
        const encryptedActiveUrl = (activeUrl && !preserveEngineOwned) ? encrypt(activeUrl, PRIMARY_KEY) : null
        const encryptedAddonList = (addonList && !preserveEngineOwned) ? encrypt(JSON.stringify(addonList), PRIMARY_KEY) : null
        const encryptedWebhookUrl = webhookUrl ? encrypt(webhookUrl, PRIMARY_KEY) : null
        const customCheckNormArr = normCustomChecks(customCheckUrls)
        const encryptedCustomChecks = customCheckNormArr.length > 0 ? encrypt(JSON.stringify(customCheckNormArr), PRIMARY_KEY) : null
        const now = Date.now()
        const resolvedOwner = (existingRule?.owner_sync_user) || authUser

        if (db.type === 'postgres') {
            await conn.run(`
                INSERT INTO autopilot_rules (id, account_id, name, auth_key, priority_chain, addon_list, active_url, webhook_url, is_active, is_automatic, updated_at, cooldown_ms, message_template, owner_sync_user, platform, connection_id, custom_check_urls)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
                ON CONFLICT (id) DO UPDATE SET
                    name = EXCLUDED.name,
                    auth_key = EXCLUDED.auth_key,
                    priority_chain = EXCLUDED.priority_chain,
                    ${preserveEngineOwned
                        ? 'addon_list = autopilot_rules.addon_list,\n                    active_url = autopilot_rules.active_url,'
                        : 'addon_list = EXCLUDED.addon_list,\n                    active_url = EXCLUDED.active_url,'}
                    webhook_url = EXCLUDED.webhook_url,
                    is_active = EXCLUDED.is_active,
                    is_automatic = EXCLUDED.is_automatic,
                    updated_at = EXCLUDED.updated_at,
                    cooldown_ms = EXCLUDED.cooldown_ms,
                    message_template = EXCLUDED.message_template,
                    owner_sync_user = EXCLUDED.owner_sync_user,
                    platform = EXCLUDED.platform,
                    connection_id = EXCLUDED.connection_id,
                    custom_check_urls = EXCLUDED.custom_check_urls
                WHERE
                    autopilot_rules.name IS DISTINCT FROM EXCLUDED.name OR
                    autopilot_rules.auth_key IS DISTINCT FROM EXCLUDED.auth_key OR
                    autopilot_rules.priority_chain IS DISTINCT FROM EXCLUDED.priority_chain OR
                    ${preserveEngineOwned ? '' : `autopilot_rules.addon_list IS DISTINCT FROM EXCLUDED.addon_list OR
                    autopilot_rules.active_url IS DISTINCT FROM EXCLUDED.active_url OR
                    `}
                    autopilot_rules.webhook_url IS DISTINCT FROM EXCLUDED.webhook_url OR
                    autopilot_rules.is_active IS DISTINCT FROM EXCLUDED.is_active OR
                    autopilot_rules.is_automatic IS DISTINCT FROM EXCLUDED.is_automatic OR
                    autopilot_rules.cooldown_ms IS DISTINCT FROM EXCLUDED.cooldown_ms OR
                    autopilot_rules.message_template IS DISTINCT FROM EXCLUDED.message_template OR
                    autopilot_rules.platform IS DISTINCT FROM EXCLUDED.platform OR
                    autopilot_rules.connection_id IS DISTINCT FROM EXCLUDED.connection_id OR
                    autopilot_rules.custom_check_urls IS DISTINCT FROM EXCLUDED.custom_check_urls
            `, [id, accountId, name, encryptedAuthKey, encryptedChain, encryptedAddonList, encryptedActiveUrl, encryptedWebhookUrl, is_active ? 1 : 0, is_automatic ? 1 : 0, now, cooldown_ms, messageTemplate || null, resolvedOwner, effectivePlatform, connectionId || null, encryptedCustomChecks])
        } else {
            await conn.run(`
                INSERT INTO autopilot_rules (id, account_id, name, auth_key, priority_chain, addon_list, active_url, webhook_url, is_active, is_automatic, updated_at, cooldown_ms, message_template, owner_sync_user, platform, connection_id, custom_check_urls)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
                ON CONFLICT(id) DO UPDATE SET
                    name = excluded.name,
                    auth_key = excluded.auth_key,
                    priority_chain = excluded.priority_chain,
                    ${preserveEngineOwned
                        ? 'addon_list = autopilot_rules.addon_list,\n                    active_url = autopilot_rules.active_url,'
                        : 'addon_list = excluded.addon_list,\n                    active_url = excluded.active_url,'}
                    webhook_url = excluded.webhook_url,
                    is_active = excluded.is_active,
                    is_automatic = excluded.is_automatic,
                    updated_at = excluded.updated_at,
                    cooldown_ms = excluded.cooldown_ms,
                    message_template = excluded.message_template,
                    owner_sync_user = excluded.owner_sync_user,
                    platform = excluded.platform,
                    connection_id = excluded.connection_id,
                    custom_check_urls = excluded.custom_check_urls
                WHERE
                    COALESCE(autopilot_rules.name, '') != COALESCE(excluded.name, '') OR
                    autopilot_rules.auth_key IS NOT excluded.auth_key OR
                    autopilot_rules.priority_chain != excluded.priority_chain OR
                    ${preserveEngineOwned ? '' : `COALESCE(autopilot_rules.addon_list, '') != COALESCE(excluded.addon_list, '') OR
                    COALESCE(autopilot_rules.active_url, '') != COALESCE(excluded.active_url, '') OR
                    `}
                    COALESCE(autopilot_rules.webhook_url, '') != COALESCE(excluded.webhook_url, '') OR
                    autopilot_rules.is_active != excluded.is_active OR
                    autopilot_rules.is_automatic != excluded.is_automatic OR
                    COALESCE(autopilot_rules.cooldown_ms, 0) != COALESCE(excluded.cooldown_ms, 0) OR
                    COALESCE(autopilot_rules.message_template, '') != COALESCE(excluded.message_template, '') OR
                    COALESCE(autopilot_rules.platform, 'stremio') != COALESCE(excluded.platform, 'stremio') OR
                    autopilot_rules.connection_id IS NOT excluded.connection_id OR
                    COALESCE(autopilot_rules.custom_check_urls, '') != COALESCE(excluded.custom_check_urls, '')
            `, [id, accountId, name, encryptedAuthKey, encryptedChain, encryptedAddonList, encryptedActiveUrl, encryptedWebhookUrl, is_active ? 1 : 0, is_automatic ? 1 : 0, now, cooldown_ms, messageTemplate || null, resolvedOwner, effectivePlatform, connectionId || null, encryptedCustomChecks])
        }

        if (effectivePlatform === 'stremio' && encryptedAuthKey) {
            await upsertCredential(resolvedOwner, accountId, name, encryptedAuthKey, 'stremio', null, conn)
        }
        return { resolvedOwner, encryptedAuthKey }
    }

    const hashEnforcementPayload = ({ authKey, safeChain, targetActiveUrl, storedAddons }) =>
        createHash('sha256')
            .update(stableStringify({ authKey, safeChain, targetActiveUrl, storedAddons }))
            .digest('hex')

    const pruneEnforcementDebounce = (now) => {
        if (now - lastDebouncePrune < ENFORCEMENT_DEBOUNCE_MS) return
        lastDebouncePrune = now

        for (const [ruleId, entry] of enforcementDebounce) {
            if (now - entry.timestamp >= ENFORCEMENT_DEBOUNCE_MS) {
                enforcementDebounce.delete(ruleId)
            }
        }
    }

    const shouldDebounceEnforcement = (ruleId, payloadHash) => {
        if (!ruleId) return false

        const now = Date.now()
        pruneEnforcementDebounce(now)

        const entry = enforcementDebounce.get(ruleId)
        if (entry?.payloadHash === payloadHash && now - entry.timestamp < ENFORCEMENT_DEBOUNCE_MS) {
            return true
        }

        enforcementDebounce.set(ruleId, { payloadHash, timestamp: now })
        return false
    }

    const clearDebouncedEnforcement = (ruleId, payloadHash) => {
        const entry = enforcementDebounce.get(ruleId)
        if (entry?.payloadHash === payloadHash) {
            enforcementDebounce.delete(ruleId)
        }
    }

    const parseStabilization = (value) => {
        if (!value) return {}
        try {
            return JSON.parse(decrypt(value, FALLBACK_KEYS) || '{}')
        } catch {
            return {}
        }
    }

    const buildAutopilotState = (rule) => {
        const runtime = getRuleRuntimeState?.(rule.id)
        let customCheckUrls = []
        try {
            if (rule.custom_check_urls) {
                const decrypted = decrypt(rule.custom_check_urls, FALLBACK_KEYS)
                const source = decrypted && decrypted.startsWith('[') ? decrypted : (rule.custom_check_urls.startsWith('[') ? rule.custom_check_urls : null)
                if (source) customCheckUrls = normCustomChecks(JSON.parse(source))
            }
        } catch (e) { customCheckUrls = [] }
        return {
            id: rule.id,
            name: rule.name || null,
            cooldownMs: rule.cooldown_ms || null,
            priorityChain: rule.priority_chain ? JSON.parse(decrypt(rule.priority_chain, FALLBACK_KEYS) || '[]') : [],
            activeUrl: runtime?.activeUrl ?? (rule.active_url ? decrypt(rule.active_url, FALLBACK_KEYS) : null),
            webhookUrl: rule.webhook_url ? decrypt(rule.webhook_url, FALLBACK_KEYS) : '',
            isActive: rule.is_active === 1,
            isAutomatic: rule.is_automatic === 1,
            lastCheck: runtime?.lastCheck ?? rule.last_check,
            stabilization: runtime?.stabilization ?? parseStabilization(rule.stabilization),
            customCheckUrls: Array.isArray(customCheckUrls) ? customCheckUrls : [],
            messageTemplate: rule.message_template || null,
            platform: rule.platform || null,
            connectionId: rule.connection_id || null
        }
    }

    const buildAutopilotStates = (rules, context) => {
        const states = []
        let skippedCount = 0
        for (const rule of rules || []) {
            try {
                states.push(buildAutopilotState(rule))
            } catch (err) {
                skippedCount++
                fastify.log.warn({ category: 'Autopilot' }, `Skipped unreadable rule ${rule.id} for ${context}: ${err.message}`)
            }
        }
        const response = { states, lastWorkerRun: serverState.lastWorkerRun, lastCycle: serverState.autopilotLastCycleStats }
        if (skippedCount > 0) {
            response.partial = true
            response.skippedCount = skippedCount
        }
        return response
    }

    const loadStoredAddonList = async (id) => {
        try {
            const row = await db.get('SELECT addon_list FROM autopilot_rules WHERE id = $1', [id])
            if (!row?.addon_list) return null

            const decrypted = decrypt(row.addon_list, FALLBACK_KEYS)
            if (!decrypted) return null
            return JSON.parse(decrypted)
        } catch {
            return undefined
        }
    }

    const scheduleRuleEnforcement = async ({ id, accountId, authKey, connectionId, platform, ownerSyncUser, priorityChain, addonList, is_active, is_automatic }) => {
        if (!syncStremioLive || (!authKey && !connectionId) || is_active === 0 || is_active === false || is_automatic === 0 || is_automatic === false) return
        if (!Array.isArray(priorityChain) || priorityChain.length === 0) return

        const chainSafety = await Promise.all(priorityChain.map(isSafeAutopilotUrl))
        const safeChain = priorityChain.filter((_, i) => chainSafety[i])
        if (safeChain.length === 0) return

        // Derive, never replay (spec F1): re-read the committed rule row so the echo
        // pushes flag state derived from the engine's latest swap, never a snapshot
        // that can predate it. The re-read happens BEFORE the payload hash so a
        // mid-window engine commit changes the hash and busts the debounce.
        let storedAddons
        let targetActiveUrl
        try {
            const freshRow = id ? await db.get('SELECT addon_list, active_url FROM autopilot_rules WHERE id = $1 AND owner_sync_user = $2 AND NOT EXISTS (SELECT 1 FROM autopilot_pauses WHERE sync_user = autopilot_rules.owner_sync_user)', [id, ownerSyncUser]) : null
            if (!freshRow) {
                fastify.log.warn({ category: 'Autopilot' }, `[${maskContext(accountId)}] Rule ${id} vanished before echo enforcement; skipping.`)
                return
            }
            let freshList = null
            if (freshRow.addon_list) {
                const decrypted = decrypt(freshRow.addon_list, FALLBACK_KEYS)
                if (!decrypted) throw new Error('stored addon_list is unreadable')
                freshList = JSON.parse(decrypted)
            }
            // Active-url resolution mirrors buildAutopilotState: runtime state beats
            // the stored blob beats the chain head.
            const runtimeActive = getRuleRuntimeState?.(id)?.activeUrl
            let storedActive = null
            if (!runtimeActive && freshRow.active_url) {
                storedActive = decrypt(freshRow.active_url, FALLBACK_KEYS)
                if (!storedActive) throw new Error('stored active_url is unreadable')
            }
            const resolvedActive = runtimeActive ?? storedActive ?? safeChain[0]
            targetActiveUrl = (resolvedActive && await isSafeAutopilotUrl(resolvedActive)) ? resolvedActive : safeChain[0]
            const baseList = Array.isArray(freshList) ? freshList : (Array.isArray(addonList) ? addonList : [])
            const derived = applyOneActiveFlags(baseList, safeChain, targetActiveUrl)
            if (derived.violationDetected) {
                fastify.log.info({ category: 'Autopilot' }, `[${maskContext(accountId)}] Echo re-derived one-active flags for rule ${id} (stored snapshot had chain violations).`)
            }
            storedAddons = derived.list
        } catch (err) {
            fastify.log.warn({ category: 'Autopilot' }, `[${maskContext(accountId)}] Echo re-read failed for rule ${id} (${err.message}); skipping enforcement.`)
            return
        }
        const payloadHash = hashEnforcementPayload({ authKey: authKey || connectionId, safeChain, targetActiveUrl, storedAddons })
        if (shouldDebounceEnforcement(id, payloadHash)) return

        // Route sync is user initiated; enforce immediately so backups are hidden
        // without waiting for the next worker pass or a frontend refresh.
        Promise.resolve()
            .then(() => syncStremioLive({ authKey, platform: (platform || 'stremio').toLowerCase(), connectionId, accountId, ownerSyncUser }, safeChain, targetActiveUrl, accountId, id, storedAddons, false))
            .then(async (reconciledList) => {
                if (id && Array.isArray(reconciledList)) {
                    const storedAddonList = await loadStoredAddonList(id)
                    // encrypt() uses a random IV, so compare plaintext before touching TOAST-heavy addon_list.
                    if (plainJsonEqual(storedAddonList, reconciledList)) return

                    await db.run('UPDATE autopilot_rules SET addon_list = $1, updated_at = $2 WHERE id = $3', [
                        encrypt(JSON.stringify(reconciledList), PRIMARY_KEY),
                        Date.now(),
                        id
                    ])
                }
            })
            .catch(err => {
                clearDebouncedEnforcement(id, payloadHash)
                fastify.log.warn({ category: 'Autopilot' }, `[${maskContext(accountId)}] Immediate enforcement failed after rule sync: ${err.message}`)
            })
    }

    fastify.post('/api/autopilot/sync', { bodyLimit: AUTOPILOT_BODY_LIMIT, config: { rateLimit: { max: 30, timeWindow: '1 minute', keyGenerator: (req) => 'apsync:' + req.ip } } }, async (request, reply) => {
        let { id, accountId, name, authKey, connectionId, platform, priorityChain, activeUrl, is_active, is_automatic, addonList, webhookUrl, cooldown_ms, messageTemplate, customCheckUrls } = request.body
        const start = Date.now()
        trace('autopilot', 'sync.start', { ruleId: id, accountId })

        const authUser = await verifyAuth(request)
        if (!authUser) { reply.status(401); return { error: 'Unauthorized' } }

        const validationError = await validateRulePayload({ id, accountId, authKey, connectionId, priorityChain, activeUrl, addonList, customCheckUrls })
        if (validationError) {
            reply.status(400);
            return { error: validationError }
        }

        return withAutopilotWriteLock(authUser, [`account:${accountId}`, `rule:${id}`], async (conn) => {
            // A purged id is gone for good: the tombstone is written in the purge
            // transaction and survives restarts, so a stale device replaying its
            // local copy here can never recreate the row. New ids are unaffected.
            if (await isRulePurged(conn, authUser, id)) {
                reply.status(409)
                return { success: false, purged: true, ruleId: id, code: 'rule_purged', error: RULE_PURGED_ERROR }
            }

            const existingRule = await conn.get('SELECT auth_key, priority_chain, addon_list, active_url, webhook_url, is_active, is_automatic, cooldown_ms, message_template, name, owner_sync_user, custom_check_urls FROM autopilot_rules WHERE id = $1', [id])

            if (existingRule && existingRule.owner_sync_user && existingRule.owner_sync_user !== authUser) {
                reply.status(403);
                return { error: 'Forbidden: rule belongs to another user' }
            }
            if (existingRule && !existingRule.owner_sync_user) {
                reply.status(403);
                return { error: 'Forbidden: rule has no owner and cannot be modified' }
            }

            // Spec F4: unreadable stored blobs must never adopt the client's copy, but rule
            // field edits (name, chain, webhook, ...) still persist — the upsert runs in
            // preserve mode and enforcement is skipped with a warning surfaced to the client.
            const engineOwnedSyncFieldsResult = engineOwnedSyncFields(existingRule, { addonList, activeUrl, is_automatic })
            const engineOwnedBlocked = engineOwnedSyncFieldsResult.blocked === true
            if (engineOwnedBlocked) {
                fastify.log.warn({ category: 'Autopilot' }, `[${maskContext(accountId)}] Stored addon state for rule ${id} is unreadable; preserving server blobs, skipping enforcement (rule requires repair).`)
            } else {
                addonList = engineOwnedSyncFieldsResult.addonList
                activeUrl = engineOwnedSyncFieldsResult.activeUrl
            }

            const rulePayload = { authKey, priorityChain, addonList, activeUrl, webhookUrl, is_active, is_automatic, cooldown_ms, messageTemplate, name, customCheckUrls }

            try {
                const isEqual = await checkPlaintextEqual(existingRule, rulePayload)
                if (isEqual) {
                    fastify.log.info({ category: 'Autopilot' }, `[${maskContext(accountId)}] Rule unchanged, skipping write.`)
                    if (authKey) {
                        const encryptedAuthKey = encrypt(authKey, PRIMARY_KEY)
                        await upsertCredential(existingRule.owner_sync_user || authUser, accountId, name, encryptedAuthKey, (platform || 'stremio').toLowerCase(), connectionId || null, conn)
                    }
                    if (!engineOwnedBlocked) {
                        scheduleRuleEnforcement({ id, accountId, authKey, connectionId, platform, ownerSyncUser: existingRule.owner_sync_user || authUser, priorityChain, activeUrl, addonList, is_active, is_automatic })
                    }
                    trace('autopilot', 'sync.success', { ruleId: id, accountId, skipped: true, timing: Date.now() - start })
                    return engineOwnedBlocked ? { success: true, skipped: true, warning: STORED_STATE_UNREADABLE } : { success: true, skipped: true }
                }
            } catch (cmpErr) {
                fastify.log.warn({ category: 'Autopilot' }, `[${maskContext(accountId)}] Plaintext comparison failed, falling back to upsert: ${cmpErr.message}`)
            }

            await upsertRuleRecord({ id, accountId, name, ...rulePayload, platform, connectionId }, existingRule, authUser, engineOwnedBlocked, conn)

            fastify.log.info({ category: 'Autopilot' }, `[${maskContext(accountId)}] Rule synced to server (Swap & Hide Mode).`)
            if (!engineOwnedBlocked) {
                clearRuleRuntimeState?.(id)
                scheduleRuleEnforcement({ id, accountId, authKey, connectionId, platform, ownerSyncUser: authUser, priorityChain, activeUrl, addonList, is_active, is_automatic })
            }
            trace('autopilot', 'sync.success', { ruleId: id, accountId, skipped: false, timing: Date.now() - start })
            return engineOwnedBlocked ? { success: true, warning: STORED_STATE_UNREADABLE } : { success: true }
        })
    })


    fastify.post('/api/autopilot/sync-batch', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (request, reply) => {
        const rules = request.body
        const start = Date.now()
        if (!Array.isArray(rules)) return reply.code(400).send({ error: 'Expected array' })
        if (rules.length > 100) return reply.code(400).send({ error: 'Batch too large. Maximum 100 rules per request.' })
        trace('autopilot', 'batch-sync.start', { count: rules.length })

        const authUser = await verifyAuth(request)
        if (!authUser) return reply.code(401).send({ error: 'Unauthorized' })

        const results = []
        for (const ruleData of rules) {
            if (!ruleData || typeof ruleData !== 'object') {
                results.push({ id: null, ok: false, error: 'Invalid rule payload' })
                continue
            }
            let { id, accountId, name, authKey, connectionId, platform, priorityChain, activeUrl, is_active, is_automatic, addonList, webhookUrl, cooldown_ms, messageTemplate, customCheckUrls } = ruleData

            const validationError = await validateRulePayload({ id, accountId, authKey, connectionId, priorityChain, activeUrl, addonList, customCheckUrls })
            if (validationError) {
                results.push({ id: id || null, ok: false, error: validationError })
                continue
            }

            try {
                await withAutopilotWriteLock(authUser, [`account:${accountId}`, `rule:${id}`], async (conn) => {
                    // One purged entry is refused on its own; the rest of the batch
                    // (including brand-new ids) is still processed normally.
                    if (await isRulePurged(conn, authUser, id)) {
                        results.push(rulePurgedResult(id))
                        return
                    }

                    const existingRule = await conn.get('SELECT auth_key, priority_chain, addon_list, active_url, webhook_url, is_active, is_automatic, cooldown_ms, message_template, name, owner_sync_user, custom_check_urls FROM autopilot_rules WHERE id = $1', [id])

                    if (existingRule && existingRule.owner_sync_user && existingRule.owner_sync_user !== authUser) {
                        results.push({ id, ok: false, error: 'Forbidden' })
                        return
                    }

                    const engineOwned = engineOwnedSyncFields(existingRule, { addonList, activeUrl, is_automatic })
                    const engineOwnedBlocked = engineOwned.blocked === true
                    if (engineOwnedBlocked) {
                        fastify.log.warn({ category: 'Autopilot' }, `[${maskContext(accountId)}] Stored addon state for rule ${id} is unreadable; preserving server blobs, skipping enforcement (rule requires repair).`)
                    } else {
                        addonList = engineOwned.addonList
                        activeUrl = engineOwned.activeUrl
                    }

                    const rulePayload = { authKey, priorityChain, addonList, activeUrl, webhookUrl, is_active, is_automatic, cooldown_ms, messageTemplate, name, customCheckUrls }

                    try {
                        const isEqual = await checkPlaintextEqual(existingRule, rulePayload)
                        if (isEqual) {
                            if (authKey) {
                                const encryptedAuthKey = encrypt(authKey, PRIMARY_KEY)
                                await upsertCredential(existingRule.owner_sync_user || authUser, accountId, name, encryptedAuthKey, (platform || 'stremio').toLowerCase(), connectionId || null, conn)
                            }
                            if (engineOwnedBlocked) {
                                results.push({ id, ok: false, error: STORED_STATE_UNREADABLE })
                                return
                            }
                            scheduleRuleEnforcement({ id, accountId, authKey, connectionId, platform, ownerSyncUser: existingRule.owner_sync_user || authUser, priorityChain, activeUrl, addonList, is_active, is_automatic })
                            results.push({ id, ok: true, skipped: true })
                            return
                        }
                    } catch (cmpErr) {
                        fastify.log.warn({ category: 'Autopilot' }, `[${maskContext(accountId)}] Plaintext comparison failed, falling back to upsert: ${cmpErr.message}`)
                    }

                    await upsertRuleRecord({ id, accountId, name, ...rulePayload, platform, connectionId }, existingRule, authUser, engineOwnedBlocked, conn)
                    if (engineOwnedBlocked) {
                        results.push({ id, ok: false, error: STORED_STATE_UNREADABLE })
                        return
                    }

                    results.push({ id, ok: true })
                    clearRuleRuntimeState?.(id)
                    scheduleRuleEnforcement({ id, accountId, authKey, connectionId, platform, ownerSyncUser: authUser, priorityChain, activeUrl, addonList, is_active, is_automatic })
                })
            } catch (e) {
                fastify.log.error({ category: 'Autopilot' }, `[${maskContext(accountId || id)}] Batch sync failed: ${e.message}`)
                results.push({ id, ok: false, error: 'Unable to sync Autopilot rule' })
            }
        }

        const okCount = results.filter(r => r.ok).length
        trace('autopilot', 'batch-sync.complete', { count: rules.length, ok: okCount, failed: results.length - okCount, timing: Date.now() - start })
        return { results }
    })


    fastify.get('/api/autopilot/state/:accountId', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (request, reply) => {
        const { accountId } = request.params
        const authUser = await verifyAuth(request)
        if (!authUser) { reply.status(401); return { error: 'Unauthorized' } }

        const ownerCheck = await db.get('SELECT 1 FROM autopilot_rules WHERE account_id = $1 AND owner_sync_user = $2 LIMIT 1', [accountId, authUser])
        if (!ownerCheck) {
            const hasRules = await db.get('SELECT 1 FROM autopilot_rules WHERE account_id = $1 LIMIT 1', [accountId])
            if (hasRules) { reply.status(403); return { error: 'Forbidden' } }
        }

        try {
            const rules = await db.query(`
                SELECT r.id, r.priority_chain, r.active_url, r.webhook_url, r.is_active, r.is_automatic,
                       COALESCE(s.last_check, r.last_check) AS last_check,
                       COALESCE(s.stabilization, r.stabilization) AS stabilization,
                       r.name, r.cooldown_ms, r.custom_check_urls, r.message_template, r.platform, r.connection_id
                FROM autopilot_rules r
                LEFT JOIN autopilot_rule_stats s ON s.rule_id = r.id
                WHERE r.account_id = $1
            `, [accountId])

            return buildAutopilotStates(rules, maskContext(accountId))
        } catch (err) {
            fastify.log.error({ category: 'Autopilot' }, `State fetch failed for ${maskContext(accountId)}: ${err.message}`)
            reply.status(500)
            return { error: 'Unable to load Autopilot state', lastWorkerRun: serverState.lastWorkerRun, lastCycle: serverState.autopilotLastCycleStats }
        }
    })

    fastify.post('/api/autopilot/active-rules', { bodyLimit: 1024 * 64, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (request, reply) => {
        const authUser = await verifyAuth(request)
        if (!authUser) { reply.status(401); return { error: 'Unauthorized' } }

        const { accountId, activeRuleIds } = request.body || {}
        if (!accountId || !Array.isArray(activeRuleIds)) {
            reply.status(400); return { error: 'accountId and activeRuleIds required' }
        }

        const ids = activeRuleIds.filter(x => typeof x === 'string' && x)
        const now = Date.now()
        try {
            let result
            if (ids.length > 0) {
                const placeholders = ids.map((_, i) => `$${i + 4}`).join(',')
                result = await db.run(
                    `UPDATE autopilot_rules SET is_active = 0, updated_at = $1
                     WHERE account_id = $2 AND owner_sync_user = $3 AND is_active = 1 AND id NOT IN (${placeholders})`,
                    [now, accountId, authUser, ...ids]
                )
            } else {
                result = await db.run(
                    `UPDATE autopilot_rules SET is_active = 0, updated_at = $1
                     WHERE account_id = $2 AND owner_sync_user = $3 AND is_active = 1`,
                    [now, accountId, authUser]
                )
            }
            return { ok: true, deactivated: result?.changes ?? 0 }
        } catch (err) {
            fastify.log.error({ category: 'Autopilot' }, `active-rules prune failed for ${maskContext(accountId)}: ${err.message}`)
            reply.status(500); return { error: 'Failed to reconcile active rules' }
        }
    })

    fastify.get('/api/autopilot/history/:accountId', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (request, reply) => {
        const { accountId } = request.params
        const authUser = await verifyAuth(request)
        if (!authUser) { reply.status(401); return { error: 'Unauthorized' } }

        const ownerCheck = await db.get('SELECT 1 FROM autopilot_rules WHERE account_id = $1 AND owner_sync_user = $2 LIMIT 1', [accountId, authUser])
        if (!ownerCheck) {
            const hasRules = await db.get('SELECT 1 FROM autopilot_rules WHERE account_id = $1 LIMIT 1', [accountId])
            if (hasRules) { reply.status(403); return { error: 'Forbidden' } }
        }

        const history = await db.query('SELECT * FROM failover_history WHERE account_id = $1 ORDER BY timestamp DESC LIMIT 10', [accountId])

        const decryptedHistory = (history || []).map(log => ({
            ...log,
            primary_name: log.primary_name ? decrypt(log.primary_name, FALLBACK_KEYS) : log.primary_name,
            backup_name: log.backup_name ? decrypt(log.backup_name, FALLBACK_KEYS) : log.backup_name,
            message: log.message ? decrypt(log.message, FALLBACK_KEYS) : log.message,
            metadata: log.metadata ? decrypt(log.metadata, FALLBACK_KEYS) : null
        }))

        return { history: decryptedHistory }
    })

    fastify.post('/api/autopilot/test-webhook', { bodyLimit: 1024 * 100, config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (request, reply) => {
        const { webhookUrl, accountName } = request.body
        const start = Date.now()
        trace('autopilot', 'test-webhook.start', {})
        if (!webhookUrl) {
            reply.status(400);
            return { error: 'Webhook URL required' }
        }
        const authUser = await verifyAuth(request)
        if (!authUser) { reply.status(401); return { error: 'Unauthorized' } }

        if (!(await isSafeUrlResolved(webhookUrl))) {
            reply.status(400);
            return { error: 'Invalid webhook URL' }
        }

        await sendNotification(webhookUrl, {
            type: 'info',
            message: '🚀 **Connectivity Test Successful**\n\nYour AIOManager Autopilot alerts are configured correctly and active.\n\n**Environment**: High-Scale Optimization\n**Encryption**: AES-256 Verified ✅',
            accountName: accountName || 'Test Account',
            activeName: 'System Test'
        })

        trace('autopilot', 'test-webhook.success', { timing: Date.now() - start })
        return { success: true }
    })

    fastify.get('/api/autopilot/global-webhook', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (request, reply) => {
        const authUser = await verifyAuth(request)
        if (!authUser) { reply.status(401); return { error: 'Unauthorized' } }

        const url = await getGlobalWebhook(authUser)
        return { configured: !!url, ...(url ? { masked: maskWebhookUrl(url) } : {}) }
    })

    fastify.put('/api/autopilot/global-webhook', { bodyLimit: 1024 * 4, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (request, reply) => {
        const authUser = await verifyAuth(request)
        if (!authUser) { reply.status(401); return { error: 'Unauthorized' } }

        const { webhookUrl } = request.body || {}
        if (typeof webhookUrl !== 'string') { reply.status(400); return { error: 'webhookUrl (string) required' } }
        const trimmed = webhookUrl.trim()
        if (trimmed === '') {
            await setGlobalWebhook(authUser, null)
            return { configured: false }
        }
        if (!/^https?:\/\//i.test(trimmed)) { reply.status(400); return { error: 'Webhook URL must be http(s)' } }
        if (!(await isSafeUrlResolved(trimmed))) { reply.status(400); return { error: 'Invalid webhook URL' } }

        await setGlobalWebhook(authUser, trimmed)
        return { configured: true, masked: maskWebhookUrl(trimmed) }
    })

    fastify.post('/api/autopilot/test-url', { bodyLimit: 1024 * 100, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (request, reply) => {
        const { url } = request.body
        if (!url || typeof url !== 'string') {
            reply.status(400);
            return { error: 'URL required' }
        }
        const authUser = await verifyAuth(request)
        if (!authUser) { reply.status(401); return { error: 'Unauthorized' } }

        if (!(await isSafeUrlResolved(url))) {
            reply.status(400);
            return { error: 'Invalid URL' }
        }

        const controller = new AbortController()
        const timeout = setTimeout(() => controller.abort(), 10000)
        try {
            const response = await safeFetchWithRedirects(url, { signal: controller.signal, methodFallback: true })
            if (!response) return { ok: false, status: 0, error: 'Blocked unsafe redirect or no response' }
            const ok = response.status >= 200 && response.status < 300
            return { ok, status: response.status }
        } catch (err) {
            const isTimeout = err && err.name === 'AbortError'
            return { ok: false, status: 0, error: isTimeout ? 'Timed out after 10s' : 'Request failed' }
        } finally {
            clearTimeout(timeout)
        }
    })

    fastify.delete('/api/autopilot/:id', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (request, reply) => {
        const { id } = request.params
        const start = Date.now()
        trace('autopilot', 'delete.start', { ruleId: id })
        const authUser = await verifyAuth(request)
        if (!authUser) { reply.status(401); return { error: 'Unauthorized' } }

        const rule = await db.get('SELECT owner_sync_user, account_id FROM autopilot_rules WHERE id = $1', [id])
        if (rule && rule.owner_sync_user !== authUser) {
            reply.status(403);
            return { error: 'Forbidden' }
        }

        // Switching setups also detaches rules via DELETE, including on older
        // clients. Only a deliberate removal should prevent later reattachment.
        const permanent = request.query?.permanent === 'true'
        await withAutopilotWriteLock(authUser, [`rule:${id}`, rule?.account_id ? `account:${rule.account_id}` : null], async (conn) => {
            await conn.tx(async (tx) => {
                const removed = await tx.query('DELETE FROM autopilot_rules WHERE id = $1 AND owner_sync_user = $2 RETURNING id', [id, authUser])
                if (removed.length) {
                    await tx.run('DELETE FROM autopilot_rule_stats WHERE rule_id = $1', [id])
                    if (permanent) await recordRuleTombstones(tx, authUser, [{ id, accountId: rule?.account_id || null }])
                }
            })
        })
        clearRuleRuntimeState?.(id)
        trace('autopilot', 'delete.success', { ruleId: id, timing: Date.now() - start })
        return { success: true }
    })

    // Compatibility route for clients that only know the account-wide purge. The
    // snapshot is taken server-side inside the transaction and only those exact
    // rows are removed, so a rule created after the snapshot survives. Matching
    // stats and history go with the rows that were actually deleted.
    fastify.delete('/api/autopilot/account/:accountId', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (request, reply) => {
        const { accountId } = request.params
        const authUser = await verifyAuth(request)
        if (!authUser) { reply.status(401); return { error: 'Unauthorized' } }

        const ownerCheck = await db.get('SELECT 1 FROM autopilot_rules WHERE account_id = $1 AND owner_sync_user = $2 LIMIT 1', [accountId, authUser])
        if (!ownerCheck) {
            const hasRules = await db.get('SELECT 1 FROM autopilot_rules WHERE account_id = $1 LIMIT 1', [accountId])
            if (hasRules) { reply.status(403); return { error: 'Forbidden' } }
            return { success: true, deleted: 0 }
        }

        // Serialize with sync (which locks the same account/rule keys) so the
        // snapshot, the delete and its tombstones are one atomic step.
        const knownIds = (await db.query('SELECT id FROM autopilot_rules WHERE account_id = $1 AND owner_sync_user = $2', [accountId, authUser])).map(row => row.id)
        const result = await withAutopilotWriteLock(authUser, [`account:${accountId}`, ...knownIds.map(id => `rule:${id}`)], (conn) =>
            conn.tx(async (tx) => deleteAccountRulesSnapshot(tx, authUser, accountId)))
        for (const id of result.deletedRuleIds) clearRuleRuntimeState?.(id)
        clearAccountRuleRuntimeState?.(accountId)
        fastify.log.info({ category: 'Autopilot' }, `Bulk-deleted rules for account ${maskContext(accountId)}...`)
        return { success: true, deleted: result.changes }
    })

    // Truthful, server-derived preview: every owner rule in the selection,
    // including paused rows and rules this device has never seen (serverOnly when
    // the client sends its local ids). Read-only.
    fastify.post('/api/autopilot/purge-preview', { bodyLimit: 1024 * 64, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (request, reply) => {
        const authUser = await verifyAuth(request)
        if (!authUser) { reply.status(401); return { error: 'Unauthorized' } }
        const body = request.body || {}
        const localRuleIds = Array.isArray(body.localRuleIds)
            ? body.localRuleIds.filter(id => typeof id === 'string')
            : null
        const preview = await loadPurgePreview(db, authUser, body.selection, localRuleIds)
        return preview
    })

    // Confirm exactly what was reviewed. Owner, id and content revision are
    // rechecked in the deleting transaction; any drift refuses the whole request
    // and returns a fresh preview instead of removing a partially stale list.
    fastify.post('/api/autopilot/purge-confirm', { bodyLimit: 1024 * 128, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (request, reply) => {
        const authUser = await verifyAuth(request)
        if (!authUser) { reply.status(401); return { error: 'Unauthorized' } }
        const body = request.body || {}
        const reviewed = normalizePurgeReview(body.reviewed)
        if (reviewed.length === 0) { reply.status(400); return { error: 'reviewed rules are required' } }
        const selection = normalizePurgeSelection(body.selection)
        const expectAll = body.expectAll === true
        const revision = typeof body.revision === 'string' ? body.revision : null

        // Lock every account and rule the review can touch before opening the
        // transaction. Sync takes the same keys, so a replay can never slip its
        // tombstone check between this purge's check and its delete.
        const preRows = await loadPurgeRowsForReview(db, authUser, {
            selection,
            ruleIds: expectAll ? null : reviewed.map(entry => entry.id),
        })
        const lockKeys = [
            ...preRows.map(row => row.account_id ? `account:${row.account_id}` : null),
            ...preRows.map(row => `rule:${row.id}`),
            ...reviewed.map(entry => `rule:${entry.id}`),
        ]

        try {
            const result = await withAutopilotWriteLock(authUser, lockKeys, (conn) => conn.tx(async (tx) => {
                const currentRows = await loadPurgeRowsForReview(tx, authUser, {
                    selection,
                    ruleIds: expectAll ? null : reviewed.map(entry => entry.id),
                })
                const comparison = comparePurgeReview({ reviewed, currentRows, revision, expectAll })
                if (!comparison.ok) throw new PurgeStaleError(comparison.staleRuleIds)
                const accountIdsById = new Map(currentRows.map(row => [row.id, row.account_id]))
                const deleted = await deleteReviewedPurgeRules(tx, authUser, reviewed, accountIdsById)
                const deletedSet = new Set(deleted.deletedRuleIds)
                const accountIds = [...new Set(currentRows.filter(row => deletedSet.has(row.id)).map(row => row.account_id).filter(Boolean))]
                return { ...deleted, accountIds }
            }))
            for (const id of result.deletedRuleIds) clearRuleRuntimeState?.(id)
            for (const accountId of result.accountIds) clearAccountRuleRuntimeState?.(accountId)
            return { success: true, ...result }
        } catch (err) {
            if (!(err instanceof PurgeStaleError)) throw err
            const fresh = await loadPurgePreview(db, authUser, selection, null)
            reply.status(409)
            return {
                error: 'Autopilot rules changed since they were reviewed. Review the refreshed list and try again.',
                code: 'stale_preview',
                staleRuleIds: err.ruleIds,
                preview: fresh,
            }
        }
    })


    fastify.delete('/api/autopilot/history/:accountId', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (request, reply) => {
        const { accountId } = request.params
        const authUser = await verifyAuth(request)
        if (!authUser) { reply.status(401); return { error: 'Unauthorized' } }

        const ownerCheck = await db.get('SELECT 1 FROM autopilot_rules WHERE account_id = $1 AND owner_sync_user = $2 LIMIT 1', [accountId, authUser])
        if (!ownerCheck) {
            const hasRules = await db.get('SELECT 1 FROM autopilot_rules WHERE account_id = $1 LIMIT 1', [accountId])
            if (hasRules) { reply.status(403); return { error: 'Forbidden' } }
        }

        const result = await db.run('DELETE FROM failover_history WHERE account_id = $1 AND rule_id IN (SELECT id FROM autopilot_rules WHERE owner_sync_user = $2)', [accountId, authUser])
        fastify.log.info({ category: 'Autopilot' }, `Cleared autopilot history for account ${maskContext(accountId)}`)
        return { success: true, deleted: result?.changes || 0 }
    })


    fastify.get('/api/autopilot/pulse', { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (request, reply) => {
        const authUser = await verifyAuth(request)
        if (!authUser) { reply.status(401); return { error: 'Unauthorized' } }

        const row = await db.get('SELECT COUNT(*) as total, COALESCE(SUM(CASE WHEN is_active = 1 THEN 1 ELSE 0 END), 0) as active FROM autopilot_rules WHERE owner_sync_user = $1', [authUser])
        return { lastWorkerRun: serverState.lastWorkerRun, activeRuleCount: Number(row?.active) || 0, ruleCount: Number(row?.total) || 0, lastCycle: serverState.autopilotLastCycleStats }
    })


    fastify.post('/api/autopilot/states', { bodyLimit: 1024 * 100, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (request, reply) => {
        const { accountIds, limit, offset } = request.body || {}
        const authUser = await verifyAuth(request)
        if (!authUser) { reply.status(401); return { error: 'Unauthorized' } }
        if (!Array.isArray(accountIds) || accountIds.length === 0) { return {} }
        if (accountIds.length > MAX_BATCH_STATE_ACCOUNTS) { reply.status(400); return { error: `Too many account IDs (max ${MAX_BATCH_STATE_ACCOUNTS})` } }

        const placeholders = accountIds.map((_, i) => `$${i + 2}`).join(',')
        const rules = await db.query(
            `SELECT r.id, r.account_id, r.priority_chain, r.active_url, r.webhook_url, r.is_active, r.is_automatic,
                    COALESCE(s.last_check, r.last_check) AS last_check,
                    COALESCE(s.stabilization, r.stabilization) AS stabilization,
                    r.name, r.cooldown_ms, r.custom_check_urls, r.message_template, r.platform, r.connection_id
             FROM autopilot_rules r
             LEFT JOIN autopilot_rule_stats s ON s.rule_id = r.id
             WHERE r.owner_sync_user = $1 AND r.account_id IN (${placeholders})`,
            [authUser, ...accountIds]
        )

        const allRules = rules || []
        const totalCount = allRules.length
        const slicedRules = (limit != null && offset != null)
            ? allRules.slice(offset, offset + limit)
            : allRules

        const result = {}
        let skippedCount = 0
        for (const rule of slicedRules) {
            if (!result[rule.account_id]) result[rule.account_id] = []
            try {
                result[rule.account_id].push(buildAutopilotState(rule))
            } catch (err) {
                skippedCount++
                fastify.log.error({ category: 'Autopilot' }, `Failed to decrypt rule ${rule.id}: ${err.message}`)
            }
        }
        return {
            states: result,
            lastWorkerRun: serverState.lastWorkerRun,
            totalCount,
            lastCycle: serverState.autopilotLastCycleStats,
            partial: skippedCount > 0,
            skippedCount
        }
    })

    fastify.get('/api/admin/queue-stats', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (request, reply) => {
        const authUser = await verifyAuth(request)
        if (!authUser) { reply.status(401); return { error: 'Unauthorized' } }
        const stats = Object.fromEntries(proxyQueueKeyCounts)
        return { queueLength: proxyQueue.length, activeRequests: serverState.activeProxyRequests, keyCounts: stats }
    })
}
