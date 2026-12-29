import { apiFetch } from '@/lib/http-client'

export interface WebhookTestToast {
    title: string
    description: string
    variant?: 'default' | 'destructive'
}

// One in-flight test per (account, URL). A second call while the first
// is pending returns immediately instead of firing a duplicate delivery;
// every Test button also disables itself via local pending state.
const inFlightWebhookTests = new Set<string>()

export function isWebhookTestInFlight(url: string | undefined, accountId: string): boolean {
    return !!url && inFlightWebhookTests.has(`${accountId}\u0000${url}`)
}

export async function testWebhook(
    url: string | undefined,
    accountId: string,
    toastFn: (opts: WebhookTestToast) => void,
    accountName?: string
) {
    if (!url) return
    const key = `${accountId}\u0000${url}`
    if (inFlightWebhookTests.has(key)) return
    inFlightWebhookTests.add(key)
    try {
        const { useSyncStore } = await import('@/store/syncStore')
        const { serverUrl } = useSyncStore.getState()
        const baseUrl = serverUrl || ''

        const result = await apiFetch('/autopilot/test-webhook', {
            method: 'POST',
            baseUrl: baseUrl.startsWith('http') ? baseUrl : undefined,
            body: { webhookUrl: url, accountName, accountId },
        })
        if (!result.ok) {
            // Surface the server's truthful message (400/401/502
            // texts are sanitized server-side and never echo the URL) instead
            // of flattening every failure to one generic line.
            toastFn({ title: 'Test Failed', description: result.error || `Server returned ${result.status}`, variant: 'destructive' })
            return
        }
        toastFn({ title: 'Test Sent', description: 'Check your notification channel.' })
    } catch {
        // Network/setup failures keep the generic fallback (no server text to show).
        toastFn({ title: 'Test Failed', description: 'Invalid URL or server error.', variant: 'destructive' })
    } finally {
        inFlightWebhookTests.delete(key)
    }
}
