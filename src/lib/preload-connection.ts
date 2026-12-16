import { shouldSkipIdlePreload, type IdlePreloadConnection } from './idle-route-preload'

export interface PreloadConnection extends IdlePreloadConnection {
    downlink?: number
}

// Overlap post-unlock chunks only when the link can afford it: warming during
// the KDF delays unlock on constrained links and touch-only devices.
export function canWarmOnConnection(connection: PreloadConnection | undefined, finePointer: boolean): boolean {
    if (shouldSkipIdlePreload(connection)) return false
    if (!connection) return finePointer
    if (connection.effectiveType === '3g') return false
    return typeof connection.downlink !== 'number' || connection.downlink >= 1.5
}
