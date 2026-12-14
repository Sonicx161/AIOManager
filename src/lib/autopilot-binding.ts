import { isSyncEligibleConnection } from '../types/connection.ts'
import type { Account } from '../types/account.ts'
import type { Connection } from '../types/connection.ts'

/** The platform fields a rule needs the server to know about its destination. */
export interface RuleSyncTarget {
    connectionId?: string
    connectionGeneration?: string
    credentialType?: string
    platform?: string
}

export interface RuleBinding {
    connectionId?: string
    platform?: string
    missingConnectionId?: string
    skipReason?: string | null
}

const eligibleConnections = (account: Account): Connection[] =>
    (account.connections || []).filter(c => c.enabled !== false && isSyncEligibleConnection(c))

const targetFor = (conn: Connection): RuleSyncTarget => ({
    connectionId: conn.id,
    connectionGeneration: conn.generation,
    credentialType: conn.connectionType,
    platform: conn.platform,
})

/** Resolve a rule to one sync target; ambiguous accounts resolve to null. */
export function resolveRuleSyncTarget(rule: RuleBinding, account: Account, hasStremioKey: boolean, selectNew = false): RuleSyncTarget | null {
    if (rule.missingConnectionId || rule.skipReason === 'no_credentials') return null
    if (rule.connectionId) {
        const conn = account.connections?.find(c => c.id === rule.connectionId)
        // The live connection is the truth: a stale rule stamp must never make a
        // Nuvio connection sync as Stremio (or any other platform it is not).
        if (conn) return { connectionId: rule.connectionId, connectionGeneration: conn.generation, credentialType: conn.connectionType, platform: conn.platform || rule.platform }
        if (rule.connectionId === `${account.id}:stremio` && (!rule.platform || rule.platform === 'stremio')) {
            return { connectionId: rule.connectionId, platform: rule.platform }
        }
        return null
    }
    if (rule.platform === 'stremio') return hasStremioKey ? { platform: 'stremio' } : null
    const candidates = eligibleConnections(account).filter(c => !rule.platform || c.platform === rule.platform)
    if (rule.platform) return candidates.length === 1 ? targetFor(candidates[0]) : null
    if (hasStremioKey) return selectNew ? { platform: 'stremio' } : null
    return candidates.length === 1 ? targetFor(candidates[0]) : null
}

/** Target resolution uses the DECRYPTED key: a sealed but unreadable Stremio login
 *  must never resolve to a Stremio target that would sync an empty key. */
export function resolveRuleSyncTargetForDecryptedKey(rule: RuleBinding, account: Account, decryptedStremioKey: string, selectNew = false): RuleSyncTarget | null {
    return resolveRuleSyncTarget(rule, account, !!decryptedStremioKey, selectNew)
}

/** Mirroring is platform-neutral: the destination resolves its own binding, never the source's. */
export function resolveMirrorRuleBinding(account: Account, hasStremioKey: boolean): RuleSyncTarget | null {
    return resolveRuleSyncTarget({}, account, hasStremioKey, true)
}

/** Migrate an imported rule onto a live binding only when it is unambiguous. */
export function resolveImportedRuleBinding(rule: RuleBinding, account: Account, hasStremioKey: boolean): Pick<RuleBinding, 'connectionId' | 'platform' | 'missingConnectionId'> | null {
    const bound = rule.connectionId ? account.connections?.find(c => c.id === rule.connectionId) : undefined
    // A disabled or non-syncable binding is as dead as a removed one: fall through to
    // an unambiguous live destination instead of keeping a rule that can never run.
    if (bound && bound.enabled !== false && isSyncEligibleConnection(bound)) return { connectionId: bound.id, platform: bound.platform || rule.platform, missingConnectionId: undefined }
    const direct = resolveRuleSyncTarget({ ...rule, connectionId: undefined, missingConnectionId: undefined }, account, hasStremioKey, true)
    if (direct) return { connectionId: direct.connectionId, platform: direct.platform, missingConnectionId: undefined }
    // A legacy Stremio-stamped rule on an account that no longer has Stremio still
    // migrates when exactly one other destination is available.
    if (!hasStremioKey) {
        const fallback = resolveRuleSyncTarget({}, account, false, true)
        if (fallback) return { connectionId: fallback.connectionId, platform: fallback.platform, missingConnectionId: undefined }
    }
    return null
}

export function serverRuleBinding(server: Record<string, unknown>, account: Account | undefined): { connectionId?: string; missingConnectionId?: string } | null {
    if (!Object.prototype.hasOwnProperty.call(server, 'connectionId')) return null
    const id = typeof server.connectionId === 'string' && server.connectionId ? server.connectionId : undefined
    if (!id) return { connectionId: undefined, missingConnectionId: undefined }
    const conn = account?.connections?.find(c => c.id === id)
    const generation = typeof server.connectionGeneration === 'string' ? server.connectionGeneration : undefined
    if (conn && (conn.generation || undefined) === generation) return { connectionId: id, missingConnectionId: undefined }
    if (account && id === `${account.id}:stremio` && !generation) return { connectionId: id, missingConnectionId: undefined }
    return { connectionId: undefined, missingConnectionId: id }
}
