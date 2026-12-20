// Reader-side recovery for v1 watch-delta histories written by older beta
// clients. Those writers omitted newly-added empty snapshot scopes, and their
// readers dropped scopes emptied by `removeItems`; both make an otherwise
// authentic chain miss its advertised target digest. Recovery only replays
// chain-authenticated deltas, can only add empty scopes justified by explicit
// `removeItems` evidence, the cloud's authoritative account/connection scopes,
// or scope names from the same authenticated workspace's saved watch snapshot
// (used as names only; local events and snapshot values are never evidence),
// and accepts a payload only when its canonical digest is the exact advertised
// target.

import {
    canonicalWatchJson,
    parseWatchPayload,
    type WatchDelta,
    type WatchDeltaEventPatch,
    type WatchDeltaSnapshotPatch,
    type WatchSyncPayload,
} from './watch-sync-delta.ts'

const WATCH_DIGEST = /^[a-f0-9]{64}$/
// A recovery is a one-time repair of an already-authenticated chain. Bound both
// the number of targets hashed and the total bytes hashed so a pathological
// workspace fails closed instead of spending unbounded work. The byte budget
// still allows a late singleton among 17+ scopes on a 25k-event payload, while
// a combinatorial search over a large payload is cut off quickly. The attempt
// budget allows small multi-scope completions on compact payloads.
export const MAX_RECOVERY_TARGET_ATTEMPTS = 4096
export const MAX_RECOVERY_HASH_BYTES = 256 * 1024 * 1024

export interface WatchDeltaRecoveryResult {
    json: string
    method: 'empty-removal' | 'known-empty-scope' | 'saved-scope-hint'
    addedScopes: string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value)
}

function accountList(value: unknown): Record<string, unknown>[] {
    const source = Array.isArray(value)
        ? value
        : isRecord(value) && Array.isArray(value.accounts) ? value.accounts : null
    if (!source) return []
    return source.filter(isRecord)
}

function nonEmptyKeys(value: unknown): string[] {
    if (!isRecord(value)) return []
    return Object.keys(value).filter(key => key.length > 0)
}

// Authoritative cloud scope names that can own a watch snapshot, ordered so
// active account/connection scopes are tried first and historical scopes last:
// - active: every account's canonical bare scope and its secondary Stremio
//   login scopes;
// - historical: connection removal/restore markers on accounts, plus the
//   cloud export's deleted/restored account id maps.
// Local storage is deliberately not an input: a fresh device must recover from
// cloud state alone.
export function collectCloudWatchScopes(accounts: unknown): string[] {
    const active = new Set<string>()
    const historical = new Set<string>()
    for (const account of accountList(accounts)) {
        const accountId = typeof account.id === 'string' ? account.id : ''
        if (!accountId) continue
        active.add(accountId)
        const connections = Array.isArray(account.connections) ? account.connections.filter(isRecord) : []
        const nativeLogins = connections.filter(connection =>
            connection.platform === 'stremio'
            && (connection.connectionType == null || connection.connectionType === 'native'))
        const primaryConnectionId = typeof account.primaryConnectionId === 'string' ? account.primaryConnectionId : undefined
        const canonical = nativeLogins.find(connection => connection.id === primaryConnectionId) ?? nativeLogins[0]
        const canonicalId = canonical && typeof canonical.id === 'string' ? canonical.id : undefined
        for (const connection of nativeLogins) {
            if (typeof connection.id !== 'string' || !connection.id || connection.id === canonicalId) continue
            active.add(`${accountId}::${connection.id}`)
        }
        for (const field of ['deletedConnections', 'restoredConnections'] as const) {
            for (const connectionId of nonEmptyKeys(account[field])) {
                historical.add(`${accountId}::${connectionId}`)
            }
        }
    }
    if (isRecord(accounts)) {
        for (const field of ['deletedAccounts', 'restoredAccounts'] as const) {
            for (const accountId of nonEmptyKeys(accounts[field])) historical.add(accountId)
        }
    }
    return [
        ...[...active].sort(),
        ...[...historical].filter(scope => !active.has(scope)).sort(),
    ]
}

function validEventPatch(patch: WatchDeltaEventPatch): boolean {
    if (!isRecord(patch)) return false
    return Array.isArray(patch.upsert) && Array.isArray(patch.remove)
        && patch.upsert.every(event => isRecord(event) && typeof event.id === 'string')
        && patch.remove.every(id => typeof id === 'string')
}

function validSnapshotPatch(patch: WatchDeltaSnapshotPatch): boolean {
    if (!isRecord(patch) || !isRecord(patch.set)) return false
    if (patch.removeScopes !== undefined
        && (!Array.isArray(patch.removeScopes) || !patch.removeScopes.every(scope => typeof scope === 'string'))) return false
    if (patch.removeItems !== undefined) {
        if (!isRecord(patch.removeItems)) return false
        for (const itemIds of Object.values(patch.removeItems)) {
            if (!Array.isArray(itemIds) || !itemIds.every(id => typeof id === 'string')) return false
        }
    }
    for (const items of Object.values(patch.set)) {
        if (!isRecord(items)) return false
    }
    return true
}

function validDeletedPatch(patch: NonNullable<WatchDelta['deleted']>): boolean {
    if (!isRecord(patch)) return false
    if (!isRecord(patch.set) || !Array.isArray(patch.remove)) return false
    return patch.remove.every(key => typeof key === 'string')
}

function validDelta(delta: WatchDelta): boolean {
    if (!isRecord(delta) || delta.v !== 1) return false
    if (delta.events !== undefined && !validEventPatch(delta.events)) return false
    if (delta.snapshot !== undefined && !validSnapshotPatch(delta.snapshot)) return false
    if (delta.deleted !== undefined && !validDeletedPatch(delta.deleted)) return false
    return true
}

function applyEventPatch(events: WatchSyncPayload['watchEvents'], patch: WatchDeltaEventPatch): WatchSyncPayload['watchEvents'] {
    const remove = patch.remove.length > 0 ? new Set(patch.remove) : null
    const kept = remove ? events.filter(event => !remove.has(event.id)) : events.slice()
    const positions = new Map<string, number>()
    for (let index = 0; index < kept.length; index++) positions.set(kept[index].id, index)
    for (const event of patch.upsert) {
        const at = positions.get(event.id)
        if (at === undefined) {
            positions.set(event.id, kept.length)
            kept.push(event)
        } else {
            kept[at] = event
        }
    }
    return kept
}

// Matches the old beta writer's intended snapshot semantics: `removeItems` that
// empties a scope leaves the empty scope in place (an explicit removeScopes is
// what removes a scope), and a `set` entry of `{}` creates one.
function applySnapshotPatch(snapshot: WatchSyncPayload['watchSnapshot'], patch: WatchDeltaSnapshotPatch): WatchSyncPayload['watchSnapshot'] {
    const next: WatchSyncPayload['watchSnapshot'] = { ...snapshot }
    for (const scope of patch.removeScopes ?? []) delete next[scope]
    for (const [scope, itemIds] of Object.entries(patch.removeItems ?? {})) {
        const items = next[scope]
        if (!items) continue
        const copy = { ...items }
        for (const itemId of itemIds) delete copy[itemId]
        next[scope] = copy
    }
    for (const [scope, items] of Object.entries(patch.set)) {
        next[scope] = { ...(next[scope] ?? {}), ...items }
    }
    return next
}

function replayWithEmptyScopes(base: WatchSyncPayload, deltas: readonly WatchDelta[]): WatchSyncPayload | null {
    let events = base.watchEvents
    let snapshot = base.watchSnapshot
    let rollups: unknown = base.watchEventRollups ?? {}
    let deleted = base.deletedWatchEvents ?? {}
    for (const delta of deltas) {
        if (!validDelta(delta)) return null
        if (delta.events) events = applyEventPatch(events, delta.events)
        if (delta.snapshot) snapshot = applySnapshotPatch(snapshot, delta.snapshot)
        if (delta.rollups !== undefined) rollups = delta.rollups
        if (delta.deleted) {
            deleted = { ...deleted }
            for (const key of delta.deleted.remove) delete deleted[key]
            Object.assign(deleted, delta.deleted.set)
        }
    }
    return { watchEvents: events, watchSnapshot: snapshot, watchEventRollups: rollups, deletedWatchEvents: deleted }
}

const utf8 = new TextEncoder()

// Standard WebCrypto SHA-256; asynchronous so candidate checks yield instead of
// blocking the event loop, and never a hand-rolled digest.
async function digestHex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', bytes)
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

// canonicalWatchJson always emits the same four top-level keys in this order.
// Splitting each invariant slice out of the existing canonical serializer keeps
// candidate verification byte-identical to canonicalWatchJson while avoiding a
// fresh serialization of a large event log for every candidate scope subset.
const EVENTS_WRAPPER_PREFIX = '{"watchEvents":'
const EVENTS_WRAPPER_SUFFIX = ',"watchSnapshot":{},"watchEventRollups":{},"deletedWatchEvents":{}}'
const SNAPSHOT_WRAPPER_PREFIX = '{"watchEvents":[],"watchSnapshot":'
const SNAPSHOT_WRAPPER_SUFFIX = ',"watchEventRollups":{},"deletedWatchEvents":{}}'
const ROLLUPS_WRAPPER_PREFIX = '{"watchEvents":[],"watchSnapshot":{},"watchEventRollups":'
const ROLLUPS_WRAPPER_SUFFIX = ',"deletedWatchEvents":{}}'
const DELETED_WRAPPER_PREFIX = '{"watchEvents":[],"watchSnapshot":{},"watchEventRollups":{},"deletedWatchEvents":'
const DELETED_WRAPPER_SUFFIX = '}'

function sliceWrapped(json: string, prefix: string, suffix: string): string | null {
    if (!json.startsWith(prefix) || !json.endsWith(suffix) || json.length < prefix.length + suffix.length) return null
    return json.slice(prefix.length, json.length - suffix.length)
}

function createCanonicalTargetSerializer(payload: WatchSyncPayload): { serialize(addedScopes: readonly string[]): string } | null {
    // Each canonical slice comes from the shared canonical serializer, so
    // ordering, escaping and key canonicalization stay single-sourced.
    const eventsJson = sliceWrapped(canonicalWatchJson({
        watchEvents: payload.watchEvents,
        watchSnapshot: {},
        watchEventRollups: {},
        deletedWatchEvents: {},
    }), EVENTS_WRAPPER_PREFIX, EVENTS_WRAPPER_SUFFIX)
    const rollupsJson = sliceWrapped(canonicalWatchJson({
        watchEvents: [],
        watchSnapshot: {},
        watchEventRollups: payload.watchEventRollups,
        deletedWatchEvents: {},
    }), ROLLUPS_WRAPPER_PREFIX, ROLLUPS_WRAPPER_SUFFIX)
    const deletedJson = sliceWrapped(canonicalWatchJson({
        watchEvents: [],
        watchSnapshot: {},
        watchEventRollups: {},
        deletedWatchEvents: payload.deletedWatchEvents,
    }), DELETED_WRAPPER_PREFIX, DELETED_WRAPPER_SUFFIX)
    if (eventsJson === null || rollupsJson === null || deletedJson === null) return null
    const baseSnapshot = payload.watchSnapshot ?? {}
    return {
        serialize(addedScopes) {
            let snapshot = baseSnapshot
            if (addedScopes.length > 0) {
                snapshot = { ...baseSnapshot }
                for (const scope of addedScopes) snapshot[scope] = {}
            }
            const snapshotJson = sliceWrapped(canonicalWatchJson({
                watchEvents: [],
                watchSnapshot: snapshot,
                watchEventRollups: {},
                deletedWatchEvents: {},
            }), SNAPSHOT_WRAPPER_PREFIX, SNAPSHOT_WRAPPER_SUFFIX)
            if (snapshotJson === null) throw new Error('Canonical watch snapshot serialization mismatch')
            return `{"watchEvents":${eventsJson},"watchSnapshot":${snapshotJson},"watchEventRollups":${rollupsJson},"deletedWatchEvents":${deletedJson}}`
        },
    }
}

export async function recoverWatchDeltaTarget(input: {
    baseJson: string
    deltas: readonly WatchDelta[]
    expectedTarget: string
    cloudScopes?: readonly string[]
    // Scope names from the same authenticated workspace's saved watch snapshot.
    // Only names are accepted; events and snapshot values are never inputs, and
    // every candidate completion is still an empty {} scope whose canonical
    // JSON must hash to the exact advertised target.
    savedScopeHints?: readonly string[]
}): Promise<WatchDeltaRecoveryResult | null> {
    const { baseJson, deltas, expectedTarget } = input
    if (!WATCH_DIGEST.test(expectedTarget) || deltas.length === 0) return null
    const base = parseWatchPayload(baseJson)
    if (!base) return null
    const rebuilt = replayWithEmptyScopes(base, deltas)
    if (!rebuilt) return null
    const serializer = createCanonicalTargetSerializer(rebuilt)
    if (!serializer) return null

    let attempts = 0
    let hashedBytes = 0
    let exhausted = false
    const matchesTarget = async (json: string): Promise<boolean> => {
        const bytes = utf8.encode(json) as Uint8Array<ArrayBuffer>
        if (attempts >= MAX_RECOVERY_TARGET_ATTEMPTS || hashedBytes + bytes.byteLength > MAX_RECOVERY_HASH_BYTES) {
            exhausted = true
            return false
        }
        attempts++
        hashedBytes += bytes.byteLength
        return await digestHex(bytes) === expectedTarget
    }

    // First accept the deterministic replay where old removeItems empties are
    // kept as explicit empty scopes. No invented scope names enter here.
    const deterministic = serializer.serialize([])
    if (await matchesTarget(deterministic)) {
        return { json: deterministic, method: 'empty-removal', addedScopes: [] }
    }
    if (exhausted) return null

    // Any remaining missing scope was omitted entirely by the old writer when it
    // was first added empty. Candidates are names absent from the rebuilt
    // snapshot, from cloud-authoritative account/connection scopes (ordered
    // active before deleted/restored) and from scope names in the same
    // authenticated workspace's saved watch snapshot. Saved names are hints
    // only: local event rows and snapshot values never enter recovery. Every
    // completion is an empty {} scope bounded by the attempt/byte budget and
    // verified against the exact target digest.
    const collectCandidates = (scopes: readonly string[] | undefined, excluded?: ReadonlySet<string>): string[] => {
        const candidates: string[] = []
        const seen = new Set<string>()
        for (const scope of scopes ?? []) {
            if (typeof scope !== 'string' || !scope || seen.has(scope)) continue
            if (excluded?.has(scope)) continue
            if (Object.prototype.hasOwnProperty.call(rebuilt.watchSnapshot, scope)) continue
            seen.add(scope)
            candidates.push(scope)
        }
        return candidates
    }
    const cloudCandidates = collectCandidates(input.cloudScopes)
    const cloudSet = new Set(cloudCandidates)
    const hintCandidates = collectCandidates(input.savedScopeHints, cloudSet)

    // Interleave the two candidate sources with saved hints first at each
    // priority. Single-scope completions over the combined list are tried
    // before any multi-scope combinations, so cloud combinations cannot exhaust
    // the hash budget before a saved singleton hint is checked; early cloud
    // scopes also stay ahead of a long tail of stale saved hints. Larger
    // combinations cover mixed cloud/hint completions under the same budget.
    const candidates: string[] = []
    for (let index = 0; index < Math.max(hintCandidates.length, cloudCandidates.length); index++) {
        if (index < hintCandidates.length) candidates.push(hintCandidates[index])
        if (index < cloudCandidates.length) candidates.push(cloudCandidates[index])
    }
    if (candidates.length === 0) return null

    const chosen: number[] = []
    const search = async (size: number, start: number): Promise<WatchDeltaRecoveryResult | null> => {
        if (exhausted) return null
        if (chosen.length === size) {
            const addedScopes = chosen.map(index => candidates[index]).sort()
            const json = serializer.serialize(addedScopes)
            if (await matchesTarget(json)) {
                const method = addedScopes.every(scope => cloudSet.has(scope))
                    ? 'known-empty-scope'
                    : 'saved-scope-hint'
                return { json, method, addedScopes }
            }
            return null
        }
        for (let index = start; index <= candidates.length - (size - chosen.length); index++) {
            chosen.push(index)
            const found = await search(size, index + 1)
            chosen.pop()
            if (found) return found
            if (exhausted) return null
        }
        return null
    }
    for (let size = 1; size <= candidates.length; size++) {
        const found = await search(size, 0)
        if (found) return found
        if (exhausted) return null
    }
    return null
}
