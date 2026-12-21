/**
 * Platform identity for stored watch rows.
 *
 * `source` only exists on rows written after multi-platform support. Older rows were
 * written when Stremio was the only platform, so an absent source is a legacy Stremio
 * row - never a platform that was added later. Every check states that case
 * explicitly instead of relying on a truthiness default such as `source || 'stremio'`.
 */
export const LEGACY_SOURCE = 'stremio'

/** A row persisted before the source field existed. */
export function isLegacySource(source?: string): boolean {
    return source === undefined
}

/** Stremio, including legacy rows that predate the source field. */
export function isStremioSource(source?: string): boolean {
    return source === undefined || source === 'stremio'
}

/** Any platform that is positively not Stremio. */
export function isExternalSource(source?: string): boolean {
    return source !== undefined && source !== 'stremio'
}

/** The platform an external event id encodes (`ext:<platform>:...`). */
export function sourceFromEventId(id?: string): string | undefined {
    if (!id || !id.startsWith('ext:')) return undefined
    const platform = id.slice(4).split(':', 1)[0]
    return platform || undefined
}

export interface ResolvedSource {
    /** The platform, when one is known. Legacy rows resolve to LEGACY_SOURCE. */
    source?: string
    /** True when the row carries no platform of its own and predates the source field. */
    legacy: boolean
}

/**
 * Resolve a persisted event's platform without inventing one: an explicit source
 * wins, an external id carries its platform, and anything else is legacy Stremio.
 * An external id with no readable platform stays unknown instead of becoming Stremio.
 */
export function resolveEventSource(event: { id?: string; source?: string }): ResolvedSource {
    if (event.source !== undefined) return { source: event.source, legacy: false }
    const encoded = sourceFromEventId(event.id)
    if (encoded !== undefined) return { source: encoded, legacy: false }
    if (event.id?.startsWith('ext:')) return { source: undefined, legacy: false }
    return { source: LEGACY_SOURCE, legacy: true }
}

/**
 * Whether a row is positively external. A row with no explicit source is only
 * external when its external id names a non-Stremio platform (legacy external rows
 * were written before the source field).
 */
export function isExternalRow(row: { id?: string; source?: string }): boolean {
    if (isExternalSource(row.source)) return true
    if (row.source !== undefined) return false
    const encoded = sourceFromEventId(row.id)
    return encoded !== undefined && encoded !== LEGACY_SOURCE
}
