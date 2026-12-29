export const CUSTOM_WEBHOOK_EMPTY_ERROR = 'Paste a webhook URL or pick Use global webhook'
export const WEBHOOK_HTTP_ERROR = 'Webhook URL must be http(s)'
export const WEBHOOK_TOO_LONG_ERROR = 'Webhook URL exceeds maximum length (2048)'

// One http(s) shape gate shared by the per-rule dialog and the
// global webhook panel. The server applies the same rule (plus its SSRF
// resolved check); error text matches the server's so users see one story.
// Empty is valid here (= use global webhook); only the per-rule "custom"
// mode treats empty as an error (see customWebhookError).
export function webhookUrlShapeError(webhookUrl: string): string | null {
    const trimmed = webhookUrl.trim()
    if (!trimmed) return null
    if (trimmed.length > 2048) return WEBHOOK_TOO_LONG_ERROR
    if (!/^https?:\/\//i.test(trimmed)) return WEBHOOK_HTTP_ERROR
    try {
        new URL(trimmed)
    } catch {
        return WEBHOOK_HTTP_ERROR
    }
    return null
}

// An empty custom webhook silently falls back to the global webhook; make the user pick instead.
export function customWebhookError(notifyMode: 'default' | 'custom' | 'off', webhookUrl: string): string | null {
    if (notifyMode === 'custom' && !webhookUrl.trim()) return CUSTOM_WEBHOOK_EMPTY_ERROR
    if (notifyMode === 'custom') return webhookUrlShapeError(webhookUrl)
    return null
}

// Cooldown minutes to milliseconds, clamped at zero so negatives can never be saved.
export function parseCooldownMinutes(raw: string): number | undefined {
    if (!raw) return undefined
    const minutes = parseInt(raw, 10)
    if (Number.isNaN(minutes)) return undefined
    return Math.max(0, minutes) * 60 * 1000
}
