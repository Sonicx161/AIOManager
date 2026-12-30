export interface HydraDriverConfig {
    name: string
    baseUrl: string
    authType: 'api-key' | 'bearer' | 'basic' | 'none'
    authHeader?: string
}

export interface HydraStatus {
    name: string
    version: string
    capabilities: string[]
}

export interface ProviderHealth {
    id: string
    name: string
    provider: string
    status: 'none' | 'active' | 'expired' | 'invalid' | 'error'
    daysRemaining: number | null
    expiresAt: string | null
    /** TorBox plan name (Essential/Pro/Standard) when the provider reported one. */
    planLabel?: string | null
    lastChecked: number
    loading?: boolean
    error?: string
    /** Fingerprint of the vault key this result was computed from. */
    fp?: string
}

export interface ProviderState {
    health: Record<string, ProviderHealth>
    isRefreshing: boolean
}
