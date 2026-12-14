import type { Account } from '@/types/account'
import type { Connection } from '@/types/connection'
import { isSyncEligibleConnection } from '../types/connection.ts'
import { getStremioAuthKey, getStremioConnection } from './account-compat.ts'
import { connectionCredentialBundle } from './connection-credential-heal.ts'
import type { NativeCredentialUpload } from './credential-heal.ts'

// Platform a connection's server credential is stored under. A Hydra outbound
// connection is registered as 'hydra' whichever provider platform it writes to.
export function credentialPlatformOf(connection: Pick<Connection, 'platform' | 'connectionType'>): string {
    return connection.connectionType === 'hydra-outbound' ? 'hydra' : connection.platform
}

// Native connections whose credential this client can actually upload: sync
// eligible AND a non-empty bundle the server accepts.
export function nativeCredentialUploads(account: Account): NativeCredentialUpload[] {
    const uploads: NativeCredentialUpload[] = []
    for (const conn of account.connections || []) {
        if (!conn.enabled || !isSyncEligibleConnection(conn)) continue
        const bundle = connectionCredentialBundle(conn)
        if (!bundle) continue
        const platform = credentialPlatformOf(conn)
        uploads.push({
            connectionId: conn.id,
            platform,
            credentialType: platform,
            generation: conn.generation,
            bundle,
        })
    }
    return uploads
}

// Every platform this client holds an uploadable credential for: the canonical
// Stremio login when enabled, plus each sync-eligible connection with a real bundle.
export function clientCredentialPlatforms(account: Account): string[] {
    const platforms = new Set<string>()
    const stremio = getStremioConnection(account)
    if (getStremioAuthKey(account) && stremio?.enabled !== false) platforms.add('stremio')
    for (const upload of nativeCredentialUploads(account)) platforms.add(upload.platform)
    return [...platforms].sort()
}

// A delayed auth health check needs a live sync target, never a media-only or
// inbound-only connection.
export function hasSyncEligibleTarget(account: Account): boolean {
    const stremio = getStremioConnection(account)
    if (getStremioAuthKey(account) && stremio?.enabled !== false) return true
    return (account.connections || []).some(c => c.enabled && isSyncEligibleConnection(c))
}

// Push targets are gated per connection: a disabled Stremio login or native
// connection is simply absent instead of being a special case up front.
export function backgroundPushTargets(account: Account): { stremio: boolean; native: string[] } {
    const stremio = getStremioConnection(account)
    return {
        stremio: !!getStremioAuthKey(account) && stremio?.enabled !== false,
        native: (account.connections || []).filter(c => c.enabled && isSyncEligibleConnection(c)).map(c => c.id),
    }
}
