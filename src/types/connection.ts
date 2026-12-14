import type { HydraDriverConfig } from './provider'

export type ConnectionType = 'native' | 'hydra-inbound' | 'hydra-outbound'
export type ConnectionStatus = 'active' | 'expired' | 'error' | 'degraded' | 'pending'

export interface MediaServerIdentity {
    product: 'jellyfin' | 'aiostreams' | 'aiometadata' | 'compatible'
    productName: string
    serverId?: string
    serverName?: string
    version?: string
    packageName?: string
    userId: string
    userName: string
    authMethod: 'password' | 'token' | 'quickconnect'
    lastCheckedAt: number
}

export interface WatchDateCorrection {
    id: string
    identities: string[]
    before: number | null
    after: number
    playCount?: number
}

export interface Connection {
    id: string
    platform: string
    connectionType: ConnectionType
    driverType?: ConnectionType
    enabled: boolean
    status: ConnectionStatus
    credentials: Record<string, string>
    profileMapping?: Record<string, number>
    lastSync: number
    /** When this connection's login credentials were last rotated (epoch ms), so a sync merge can prefer the fresher key. */
    credentialsUpdatedAt?: number
    lastKnownAddonCount: number
    capabilities: string[]
    consecutiveFailures: number
    lastError?: string
    lastErrorAt?: number
    pluginList?: NuvioPluginDescriptor[]
    driverConfig?: HydraDriverConfig
    displayName?: string
    mediaServer?: MediaServerIdentity
    watchDateCorrections?: { scope: string; revision: string; items: WatchDateCorrection[] } | null
    /** Incarnation token: minted per add, carried on bound server rules and credentials so a delayed cleanup of a removed incarnation never claims the re-added one's rows. */
    generation?: string
}

export interface NuvioPluginDescriptor {
    url: string
    name: string
    enabled: boolean
    sort_order: number
    repo_type?: string
}


// Media connections have their own API contract; they are never addon sources or targets.
// Retain legacy addon platforms whose stored records predate runtime capabilities.
export function isAddonConnection(c: Pick<Connection, 'platform' | 'connectionType' | 'capabilities'>): boolean {
    if (c.platform === 'jellyfin' || c.platform === 'realstream') return false
    return c.connectionType === 'hydra-outbound'
        || c.platform === 'stremio'
        || c.platform === 'nuvio'
        || c.capabilities?.includes('addons') === true
}

export function isSyncEligibleConnection(c: Connection): boolean {
    if (c.connectionType === 'hydra-inbound') return false
    return isAddonConnection(c) && (c.connectionType === 'hydra-outbound' || c.platform !== 'stremio')
}
