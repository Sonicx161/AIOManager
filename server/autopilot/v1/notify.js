import { autopilotDb as db } from '../write-tripwire.js'
import { enqueueProxyRequest } from '../../proxy-queue.js'
import { isSafeUrl } from '../../utils/ssrf.js'
import { guardedFetch } from '../../utils/safe-fetch.js'
import { maskContext } from '../../utils/log-helpers.js'
import { getGlobalWebhook } from '../global-webhook.js'
import { resolveMessageTemplate } from './failover-decision.js'
import { urlRef, scrubUrls } from './url-ref.js'
import { assertAccountActive, gateCode } from '../../admin/account-state.js'

// Connect-time guarded POST on the shared keep-alive agents; the reply body is never read.
export const guardedWebhookFetch = (url, { method = 'POST', headers, body, signal } = {}) =>
    guardedFetch(String(url), { method, headers, body, signal, redirect: 'manual', maxHops: 0, discardBody: true, connectTimeoutMs: 5000, totalTimeoutMs: 10000 })

// 0/unset means the default 10 min; only a finite positive value overrides it.
export const cooldownMsOf = (rule) => { const n = Number(rule?.cooldown_ms); return Number.isFinite(n) && n > 0 ? n : 10 * 60 * 1000 }

// Webhook send boundary scrubbing: decrypted addon URLs routinely embed
// per-user API keys in the path, so a raw URL must never reach a third-party
// webhook. A value that is wholly an absolute URL becomes its stable urlRef
// (same correlation id as the logs); URLs embedded in free text are scrubbed
// to <url>. Non-URL display names pass through unchanged.
const WHOLE_ABSOLUTE_URL = /^[a-z][a-z0-9+.-]*:\/\/[^\s]+$/i
const scrubValue = (value) => {
    if (typeof value !== 'string') return value
    const trimmed = value.trim()
    if (WHOLE_ABSOLUTE_URL.test(trimmed)) return urlRef(trimmed, 'ad')
    return scrubUrls(value)
}

// Code-point truncation: the trailing ellipsis counts inside the cap
// and a surrogate pair is never split.
const cpSlice = (value, cap) => {
    const pts = Array.from(String(value ?? ''))
    if (pts.length <= cap) return pts.join('')
    if (cap <= 0) return ''
    if (cap === 1) return '…'
    return `${pts.slice(0, cap - 1).join('')}…`
}
const cpLength = (value) => Array.from(String(value ?? '')).length

export function createNotify({ fastify, nowMs, fetchImpl = guardedWebhookFetch, decryptRuleField }) {
    // Returns true only when the webhook got a 2xx; refusals and failed
    // deliveries return false. outcome.dispatched records that the call reached
    // the queue, so callers can tell a refusal from a failed delivery. Every
    // caller must name the owner: a webhook without an owner would skip the
    // account-state gate entirely, so it is refused instead of sent unguarded.
    const sendNotification = async (webhookUrl, payload, outcome = null) => {
        if (!webhookUrl || !webhookUrl.startsWith('http')) return false
        if (!payload?.owner) {
            fastify.log.warn({ category: 'Autopilot' }, 'Webhook refused: missing owner')
            return false
        }
        if (!isSafeUrl(webhookUrl)) return false
        // Final account-state check before the enqueue: a blocked owner sends nothing.
        // Notifications already queued before a block may still deliver.
        try {
            await assertAccountActive(payload.owner)
        } catch (stateErr) {
            const code = gateCode(stateErr)
            if (code) {
                fastify.log.warn({ category: 'Autopilot' }, `[${maskContext(payload.owner)}] Webhook refused: owner account gate ${code}`)
                return false
            }
            throw stateErr
        }

        let delivered = false
        await enqueueProxyRequest(webhookUrl, async () => {
            try {
                const message = resolveMessageTemplate(payload.messageTemplate, payload)
                // Scrub after template expansion: {to}/{addon}/{from} and
                // any inline URL in free text must not leak raw addon URLs.
                const safeMessage = scrubValue(message)
                let body

                if (webhookUrl.includes('discord.com/api/webhooks/')) {
                    // Discord hard caps: description 4096, field value 1024,
                    // content 2000, and 6000 total per embed/message.
                    const title = payload.type === 'failover' ? '⚠️ Failover Triggered' : (payload.type === 'recovery' ? '✅ Recovery' : payload.type === 'debrid_down' ? '🔑 Debrid Provider Down' : '📡 Notification')
                    const fields = payload.type === 'debrid_down'
                        ? [{ name: 'Provider', value: cpSlice(scrubValue(payload.provider || 'Unknown'), 1024), inline: true }]
                        : [
                            { name: 'Account', value: cpSlice(scrubValue(payload.accountName || payload.accountId || 'Unknown'), 1024), inline: true },
                            { name: 'Active Addon', value: cpSlice(scrubValue(payload.activeName || 'Unknown'), 1024), inline: true }
                        ]
                    let description = cpSlice(safeMessage, 4096)
                    const nonDescriptionTotal = cpLength(title) + fields.reduce((sum, f) => sum + cpLength(f.name) + cpLength(f.value), 0)
                    if (nonDescriptionTotal + cpLength(description) > 6000) {
                        description = cpSlice(description, Math.max(0, 6000 - nonDescriptionTotal))
                    }
                    body = {
                        username: 'AIOManager Autopilot',
                        avatar_url: 'https://raw.githubusercontent.com/Sonicx161/AIOManager/main/public/logo.png',
                        content: payload.discordMention ? cpSlice(scrubValue(String(payload.discordMention)), 2000) : undefined,
                        embeds: [{
                            color: payload.type === 'failover' ? 0xff9900 : (payload.type === 'recovery' ? 0x00cc66 : payload.type === 'debrid_down' ? 0xff3333 : 0x3b82f6),
                            title,
                            description,
                            fields,
                            timestamp: new Date(nowMs()).toISOString()
                        }]
                    }
                } else if (webhookUrl.includes('hooks.slack.com/')) {
                    const emoji = payload.type === 'failover' ? '⚠️' : (payload.type === 'recovery' ? '✅' : payload.type === 'debrid_down' ? '🔑' : '📡')
                    body = {
                        // Same caps as Discord on the message body / field values.
                        text: cpSlice(`${emoji} *AIOManager Autopilot*\n${safeMessage}`, 4096),
                        attachments: [{
                            color: payload.type === 'failover' ? 'warning' : (payload.type === 'recovery' ? 'good' : payload.type === 'debrid_down' ? 'danger' : '#3b82f6'),
                            fields: payload.type === 'debrid_down'
                                ? [{ title: 'Provider', value: cpSlice(scrubValue(payload.provider || 'Unknown'), 1024), short: true }]
                                : [
                                    { title: 'Account', value: cpSlice(scrubValue(payload.accountName || payload.accountId || 'Unknown'), 1024), short: true },
                                    { title: 'Active Addon', value: cpSlice(scrubValue(payload.activeName || 'Unknown'), 1024), short: true }
                                ],
                            footer: 'AIOManager Autopilot',
                            ts: Math.floor(nowMs() / 1000)
                        }]
                    }
                } else {
                    // Generic webhooks: scrub URLs but do not truncate,
                    // unknown consumers may accept long messages.
                    body = {
                        source: 'AIOManager Autopilot',
                        type: payload.type,
                        message: safeMessage,
                        accountName: scrubValue(payload.accountName || payload.accountId || 'Unknown'),
                        activeName: scrubValue(payload.activeName || 'Unknown'),
                        provider: payload.provider ? scrubValue(payload.provider) : undefined,
                        timestamp: new Date(nowMs()).toISOString()
                    }
                }

                const webhookRes = await fetchImpl(webhookUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(body),
                    redirect: 'manual'
                })
                if (!webhookRes.ok) {
                    fastify.log.warn({ category: 'Autopilot' }, `Webhook ${urlRef(webhookUrl, 'wh')} returned status ${webhookRes.status}`)
                } else {
                    delivered = true
                }
            } catch (err) {
                fastify.log.error({ category: 'Autopilot' }, `Webhook failed for ${urlRef(webhookUrl, 'wh')}: ${scrubUrls(err?.message)}`)
            }
        })
        if (outcome) outcome.dispatched = true
        return delivered
    }

    // Only a firing notification needs the name; scoped by the rule's owner like every credential read.
    const lookupAccountName = async (accountId, syncUser) => {
        try {
            const row = await db.get(
                `SELECT account_name FROM server_credentials
                 WHERE account_id = $1 AND sync_user = $2 AND account_name <> ''
                 ORDER BY updated_at DESC LIMIT 1`,
                [accountId, syncUser || '']
            )
            return row?.account_name || null
        } catch (err) {
            fastify.log.warn({ category: 'Autopilot' }, `[${maskContext(accountId)}] Account name lookup failed: ${err.message}`)
            return null
        }
    }

    // Cooldown gate and rule -> global webhook resolution; true only when a
    // webhook was actually enqueued, so refusals never start the cooldown.
    // report.sent carries whether it was really delivered.
    const notifyTransition = async (rule, { type, msg, chain, targetActiveUrl }, report = null) => {
        let sent = false
        const now = nowMs()
        const lastNotification = rule.last_notification || 0
        const cooldownMs = cooldownMsOf(rule)

        // Per-rule "notifications off" (saved by the client, never written per cycle)
        // silences this rule even when a global webhook exists. NULL/undefined = enabled.
        if (rule.notify_enabled === 0) {
            fastify.log.info({ category: 'Autopilot' }, `[${maskContext(rule.account_id)}] Notifications off for rule ${rule.id}. Skipping notification.`)
            return sent
        }

        const isRecovery = type === 'recovery'
        const cooldownPassed = now - lastNotification >= cooldownMs

        if (isRecovery || cooldownPassed) {
            // Resolution order: decrypted per-rule webhook -> owner's global
            // webhook (the UI's "Use global webhook" default) -> none.
            let webhookUrl = rule.webhook_url ? decryptRuleField(rule, 'webhook_url') : null
            let webhookSource = 'rule'
            if (rule.webhook_url && !webhookUrl) {
                fastify.log.warn({ category: 'Autopilot' }, `[${maskContext(rule.account_id)}] Per-rule webhook blob present but undecryptable; falling back to the global webhook.`)
            }
            if (!webhookUrl) {
                webhookUrl = await getGlobalWebhook(rule.owner_sync_user)
                webhookSource = 'global'
            }
            if (!webhookUrl) {
                fastify.log.info({ category: 'Autopilot' }, `[${maskContext(rule.account_id)}] No webhook configured (rule + global). Skipping notification.`)
            } else {
                const outcome = {}
                const delivered = (await sendNotification(webhookUrl, {
                    type,
                    message: msg,
                    messageTemplate: rule.message_template || null,
                    accountId: rule.account_id,
                    accountName: rule.account_name || await lookupAccountName(rule.account_id, rule.owner_sync_user),
                    ruleName: rule.name || null,
                    activeName: targetActiveUrl,
                    fromName: chain[0],
                    fromUrl: chain[0],
                    owner: rule.owner_sync_user,
                }, outcome)) === true
                sent = outcome.dispatched === true
                if (sent) {
                    if (report) Object.assign(report, { channel: webhookSource, sent: delivered })
                    const result = delivered ? 'sent' : 'delivery failed'
                    fastify.log[delivered ? 'info' : 'warn']({ category: 'Autopilot' }, `[${maskContext(rule.account_id)}] Webhook ${result} (${webhookSource}): ${type}`)
                }
            }
        } else {
            fastify.log.debug({ category: 'Autopilot' }, `[${maskContext(rule.account_id)}] Webhook skipped (cooldown: ${Math.round((cooldownMs - (now - lastNotification)) / 1000)}s remaining)`)
        }
        return sent
    }

    return { sendNotification, lookupAccountName, notifyTransition }
}
