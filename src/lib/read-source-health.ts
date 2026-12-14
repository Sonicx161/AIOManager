// Health of one sync read pass across every addon source the client can read.
// Stremio is one entry, like a readable native connection; one read makes it healthy.
export interface ReadSource {
    id: string
    platform: string
}

export interface ReadSourceHealth {
    sources: ReadSource[]
    failedIds: Iterable<string>
    stremioRead: boolean
    nativeReadCount: number
    statusById?: ReadonlyMap<string, string | undefined>
}

// The one client read driver today is Nuvio: write-only connections (Hydra outbound)
// and inbound-only ones are never read sources.
export function isReadableNativeConnection(c: { enabled: boolean; platform: string; connectionType?: string }): boolean {
    return !!c.enabled && c.platform === 'nuvio' && c.connectionType !== 'hydra-inbound'
}

// A deletion is only propagated for connections that actually served a read, so an
// unread connection never gets a fabricated removed-* pending reason.
export function deletionConnectionIds(reads: Array<{ connectionId: string }>, propagateDeletions: boolean): Set<string> {
    if (!propagateDeletions) return new Set()
    return new Set(reads.map(read => read.connectionId))
}

export function allReadSourcesFailed({
    sources,
    failedIds,
    stremioRead,
    nativeReadCount,
    statusById,
}: ReadSourceHealth): boolean {
    if (sources.length === 0 || stremioRead || nativeReadCount > 0) return false
    const failed = new Set(failedIds)
    return sources.every(source => {
        if (source.platform === 'stremio') return !stremioRead
        const status = statusById?.get(source.id)
        return failed.has(source.id) || status === 'expired' || status === 'error'
    })
}
