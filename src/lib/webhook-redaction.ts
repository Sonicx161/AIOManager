// Credential redaction for exports without credentials: every webhookUrl at
// any depth (top-level failover rules, nested per-setup rules, and any other
// exported rule copy) is emptied on a deep clone, so the store is never mutated.
export function stripWebhookCredentials<T>(value: T): T {
    if (Array.isArray(value)) return value.map(item => stripWebhookCredentials(item)) as T
    if (value && typeof value === 'object') {
        const out: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
            out[k] = k === 'webhookUrl' ? '' : stripWebhookCredentials(v)
        }
        return out as T
    }
    return value
}
