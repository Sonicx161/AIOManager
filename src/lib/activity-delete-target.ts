/**
 * Which Stremio login may delete/write back one Activity row.
 *
 * Pure routing only: the caller supplies the account's native Stremio logins
 * (id + sealed key) and the legacy account-level key. The rule is the same one
 * the Nuvio delete path uses - an attributed row goes through its exact login,
 * and an unattributed legacy row is only touched when one login can own it.
 */
import { resolveEventSource } from './watch-state/source-identity.ts'

export interface StremioDeleteOrigin {
    /** Platform recorded on the row; absent means a legacy row. */
    source?: string
    /** Exact login the row came from, when known. */
    sourceConnectionId?: string
    /**
     * Event id when the row derives from a watch event. An `ext:<platform>:...`
     * id names its platform even when `source` was never written (pre-platform
     * external rows); an unreadable external id stays unknown, never Stremio.
     */
    id?: string
}

export interface StremioDeleteLogin {
    id: string
    sealedKey?: string
    /** Disabled logins are never written through (mirrors fanout/library reads). Absent = enabled. */
    enabled?: boolean
}

export type StremioDeleteKeptReason =
    | 'foreign-source'
    | 'missing-connection'
    | 'connection-disabled'
    | 'no-auth-key'
    | 'ambiguous-login'

export interface StremioDeleteRoute {
    sealedKey?: string
    connectionId?: string
    keptReason?: StremioDeleteKeptReason
}

export function resolveStremioDeleteRoute(
    origin: StremioDeleteOrigin,
    logins: readonly StremioDeleteLogin[],
    legacySealedKey?: string,
): StremioDeleteRoute {
    // A positively non-Stremio row has no Stremio writer: never route it through one.
    // Explicit source wins; otherwise an ext:<platform> event id names the platform,
    // and an unreadable external id resolves to unknown (legacy=false, source
    // undefined) which must fail closed, not become legacy Stremio. Genuine legacy
    // rows (no source, no ext id) resolve legacy=true and keep the routes below.
    const resolved = resolveEventSource({ id: origin.id, source: origin.source })
    if (!resolved.legacy && resolved.source !== 'stremio') return { keptReason: 'foreign-source' }
    if (origin.sourceConnectionId) {
        const login = logins.find(item => item.id === origin.sourceConnectionId)
        if (!login) return { keptReason: 'missing-connection' }
        if (login.enabled === false) return { keptReason: 'connection-disabled' }
        return login.sealedKey
            ? { sealedKey: login.sealedKey, connectionId: login.id }
            : { keptReason: 'no-auth-key' }
    }
    // Unattributed legacy row: several stored Stremio logins (enabled or not - a
    // disabled one could still own the row) make the owner unknowable, and deleting
    // through the wrong one would erase another login's copy.
    if (logins.length > 1) return { keptReason: 'ambiguous-login' }
    if (logins.length === 1) {
        if (logins[0].enabled === false) return { keptReason: 'connection-disabled' }
        return logins[0].sealedKey
            ? { sealedKey: logins[0].sealedKey, connectionId: logins[0].id }
            : { keptReason: 'no-auth-key' }
    }
    // No stored login: only a genuinely legacy account-level key can own the row.
    return legacySealedKey ? { sealedKey: legacySealedKey } : { keptReason: 'no-auth-key' }
}
