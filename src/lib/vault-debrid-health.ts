// Pure client mapping for POST /api/vault/debrid-health verdicts.
// Server expiring-soon covers the urgent final 7 days; callers keep a broader
// 30-day heads-up window computed from daysRemaining (header rows, key sheet,
// Vault page), so the two thresholds are intentionally different.
// Dependency-free (type-only import) so it runs directly in node:test.
import type { ProviderHealth } from '@/types/provider'

export type ServerDebridHealthStatus = 'active' | 'expiring-soon' | 'expired' | 'invalid' | 'error'

export interface ServerDebridHealth {
    provider?: string
    status?: string
    expiresAt?: string | null
    daysRemaining?: number | null
    planLabel?: string | null
    checkedAt?: string
}

export function mapServerHealth(status: unknown): ProviderHealth['status'] {
    switch (status) {
        case 'active':
        case 'expiring-soon':
            return 'active'
        case 'expired':
            return 'expired'
        case 'invalid':
            return 'invalid'
        default:
            return 'error'
    }
}
