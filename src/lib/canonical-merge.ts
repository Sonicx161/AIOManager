/**
 * Three-way merge for the server-readable canonical addon store (the D2 "client is
 * the single merger" path).
 *
 * Background: non-Stremio Hubs (Nuvio-only / local-only) expose their addon list to
 * inbound partners (e.g. AIOStreams) through `account_canonical_addons` on the server.
 * That store is the ONE place a writer other than this client can change a Hub. When the
 * client syncs it must fold any inbound changes into `account.addons` BEFORE pushing,
 * or its push clobbers them.
 *
 * Why a three-way merge (not a union or a mirror):
 *   - A plain UNION resurrects addons the user deleted locally (the deletion looks
 *     identical to "remote still has it").
 *   - A MIRROR of the newer side drops additions made on the other side.
 * Only a three-way merge against a common ancestor (`base`, the canonical this client
 * last reconciled to) can tell a local delete from an inbound add.
 *
 * Default policy: inbound adds/updates propagate into the Hub; inbound DELETES do not
 * shrink it (AIOStreams is an add/update writer; removals stay an AIOManager action).
 * The pre-push reconcile passes `'unmodified'` because the stored canonical row is the
 * saved authority there: a Hydra removal must reach the client, while a row the user
 * edited locally is still pending and survives. `true` shrinks unconditionally. This is
 * the only behavioural knob; everything else is forced by correctness.
 */

import { mergeDestinationsPolicy } from './addon-destinations.ts'
import { tombstoneActive } from './addon-tombstones.ts'
import { stripManifestSuffix } from './addon-url.ts'

export interface CanonicalAddon {
    transportUrl: string
    [key: string]: unknown
}

type DestinationPolicy = Parameters<typeof mergeDestinationsPolicy>[0]

// Destination policy has its own LWW clock, so an inbound update merges it instead of clobbering it.
function keepMergedDestinations(row: CanonicalAddon, other: CanonicalAddon | undefined): CanonicalAddon {
    const destinations = mergeDestinationsPolicy(
        row.destinations as DestinationPolicy,
        other?.destinations as DestinationPolicy,
    )
    if (destinations) return { ...row, destinations }
    if (!('destinations' in row)) return row
    const { destinations: _cleared, ...rest } = row
    return rest
}

interface ThreeWayMergeOptions {
    /**
     * How to treat an addon present in `base` but absent from `remote`.
     * - `false` (default): inbound writers add/update only; keep the local row.
     * - `true`: the inbound deletion wins; drop the local row.
     * - `'unmodified'`: drop it only when the local row still carries the base's
     *   user-editable intent. A locally edited row (disabled flag, destinations,
     *   metadata, ...) is a pending local edit and is kept.
     */
    inboundDeletesShrink?: boolean | 'unmodified'
    /** Deleted addons (normalized URL -> deletedAt): an inbound-only key is a delete, not an add. */
    tombstones?: Record<string, number> | undefined
}

interface ThreeWayMergeResult {
    /** The merged addon list, ordered local-first then inbound-added. */
    addons: CanonicalAddon[]
    /** True when `addons` differs from `local`; the client must adopt and re-push. */
    changed: boolean
}

// Full query is identity: secret params distinguish addons, so only path spelling normalizes.
function canonicalAddonKey(url: string): string {
    if (!url) return ''
    let normalized = url.trim()
    if (!normalized) return ''
    if (!/^(?:https?|stremio):\/\//i.test(normalized)) normalized = `https://${normalized}`
    normalized = normalized.replace(/^stremio:\/\//i, 'https://').replace(/^http:\/\//i, 'https://')
    const qIndex = normalized.indexOf('?')
    const hashIndex = normalized.indexOf('#')
    const tailAt = qIndex >= 0 && hashIndex >= 0 ? Math.min(qIndex, hashIndex) : Math.max(qIndex, hashIndex)
    const head = tailAt >= 0 ? normalized.slice(0, tailAt) : normalized
    const tail = tailAt >= 0 ? normalized.slice(tailAt) : ''
    const authorityEnd = head.indexOf('/', 'https://'.length)
    const origin = authorityEnd >= 0 ? head.slice(0, authorityEnd) : head
    const rest = authorityEnd >= 0 ? head.slice(authorityEnd) : ''
    let cleanedRest = rest
    for (;;) {
        const next = stripManifestSuffix(cleanedRest.trimEnd())
        if (next === cleanedRest) break
        cleanedRest = next
    }
    return `${origin}${cleanedRest}${tail}`.toLowerCase()
}

function keyOf(a: CanonicalAddon | undefined): string {
    if (!a || typeof a !== 'object') return ''
    const url = (a.transportUrl ?? (a as Record<string, unknown>).url) as unknown
    return typeof url === 'string' ? canonicalAddonKey(url) : ''
}

// Fields the remote row actually carries win; absent flags keep the local intent.
function keepAbsentLocalFlags(row: CanonicalAddon, other: CanonicalAddon | undefined): CanonicalAddon {
    if (!other) return row
    const plainFlags = (f: unknown): Record<string, unknown> =>
        (typeof f === 'object' && f !== null && !Array.isArray(f)) ? f as Record<string, unknown> : {}
    const rowFlags = plainFlags(row.flags)
    const otherFlags = plainFlags(other.flags)
    const flags: Record<string, unknown> = { ...otherFlags }
    for (const [k, v] of Object.entries(rowFlags)) if (v !== undefined) flags[k] = v
    if (Object.keys(flags).length === 0) {
        if (!('flags' in row)) return row
        const { flags: _empty, ...rest } = row
        return rest
    }
    return { ...row, flags }
}

/**
 * The user-editable intent of a canonical row. Manifest data is provider-owned and is
 * refreshed in place by every read, so a manifest-only difference between the hub and
 * the recorded base must not read as a pending local edit.
 */
function intentOf(a: CanonicalAddon, base: CanonicalAddon): string {
    const row = a as Record<string, unknown>
    const flags = (row.flags || {}) as Record<string, unknown>
    // lastUpdated/originalManifest are provider-derived stamps rewritten by every
    // manifest refresh; only the user-facing metadata fields express intent.
    const { lastUpdated: _stamp, originalManifest: _original, ...metadata } = (row.metadata ?? {}) as Record<string, unknown>
    // Refresh can copy display fields from the existing manifest. Compare both
    // sides to the same ancestor so a genuine subsequent rename still counts.
    const manifest = base.manifest as Record<string, unknown> | undefined
    if (metadata.customName === manifest?.name) delete metadata.customName
    if (metadata.customLogo === manifest?.logo) delete metadata.customLogo
    if (metadata.customDescription === manifest?.description) delete metadata.customDescription
    return stable({
        enabled: flags.enabled ?? true,
        protected: flags.protected ?? false,
        destinations: row.destinations ?? null,
        metadata,
        catalogOverrides: row.catalogOverrides ?? null,
        syncToLibrary: row.syncToLibrary ?? null,
        transportName: row.transportName ?? null,
        note: row.note ?? null,
    })
}

/** Deterministic stringify (recursively key-sorted) for value-equality comparison. */
function stable(value: unknown): string {
    return JSON.stringify(sortDeep(value))
}

type StableOf = (value: CanonicalAddon) => string

function memoStable(): StableOf {
    const memo = new WeakMap<object, string>()
    return (value) => {
        if (!value || typeof value !== 'object') return stable(value)
        let s = memo.get(value)
        if (s === undefined) { s = stable(value); memo.set(value, s) }
        return s
    }
}

function listsDiffer(a: CanonicalAddon[], b: CanonicalAddon[], stableOf: StableOf): boolean {
    if (a.length !== b.length) return true
    for (let i = 0; i < a.length; i++) {
        const x = a[i], y = b[i]
        if (x === y) continue
        const bothObjects = !!x && typeof x === 'object' && !!y && typeof y === 'object'
        if (bothObjects ? stableOf(x) !== stableOf(y) : stable([x]) !== stable([y])) return true
    }
    return false
}

function sortDeep(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(sortDeep)
    if (value && typeof value === 'object') {
        const out: Record<string, unknown> = {}
        for (const k of Object.keys(value as Record<string, unknown>).sort()) {
            out[k] = sortDeep((value as Record<string, unknown>)[k])
        }
        return out
    }
    return value
}

type SideVal = { present: boolean; value?: unknown }

function sideVal(row: Record<string, unknown>, k: string): SideVal {
    // Absence and explicit undefined are the same JSON value; normalize both away.
    return k in row && row[k] !== undefined ? { present: true, value: row[k] } : { present: false }
}

function valEq(a: SideVal, b: SideVal): boolean {
    if (!a.present || !b.present) return !a.present && !b.present
    return stable(a.value) === stable(b.value)
}

function plainRecord(v: unknown): Record<string, unknown> {
    return (typeof v === 'object' && v !== null && !Array.isArray(v)) ? v as Record<string, unknown> : {}
}

/**
 * Field-wise three-way merge for a row present on both sides with a recorded
 * base. Per top-level key: unchanged-from-base yields to the other side, both
 * diverged keeps the documented remote tie-break. `flags`/`metadata` merge
 * subfield-wise (mirroring `intentOf`'s exclusions); `destinations` keep their
 * own LWW merge and are never field-merged.
 */
function mergePresentBoth(L: CanonicalAddon, R: CanonicalAddon, B: CanonicalAddon): CanonicalAddon {
    const lRow = L as Record<string, unknown>, rRow = R as Record<string, unknown>, bRow = B as Record<string, unknown>
    const out: Record<string, unknown> = {}

    // flags: subfield merge; an undefined side yields, both-diverged keeps remote.
    const lFlags = plainRecord(lRow.flags), rFlags = plainRecord(rRow.flags), bFlags = plainRecord(bRow.flags)
    const flags: Record<string, unknown> = {}
    for (const k of new Set([...Object.keys(lFlags), ...Object.keys(rFlags), ...Object.keys(bFlags)])) {
        const lv = sideVal(lFlags, k), rv = sideVal(rFlags, k), bv = sideVal(bFlags, k)
        let chosen: SideVal
        if (!lv.present && !rv.present) continue
        else if (!lv.present) chosen = rv
        else if (!rv.present) chosen = lv
        else if (valEq(lv, bv)) chosen = rv
        else if (valEq(rv, bv)) chosen = lv
        else chosen = rv
        if (chosen.present) flags[k] = chosen.value
    }
    if (Object.keys(flags).length > 0) out.flags = flags

    // metadata: subfield merge; lastUpdated/originalManifest are provider stamps
    // (remote wins outright), and a custom* value copied from the base manifest
    // is residue, not intent (mirrors intentOf) so renames cannot pin forever.
    const lMeta = plainRecord(lRow.metadata), rMeta = plainRecord(rRow.metadata), bMeta = plainRecord(bRow.metadata)
    const bManifest = plainRecord(bRow.manifest)
    const customCounterpart: Record<string, string> = { customName: 'name', customLogo: 'logo', customDescription: 'description' }
    const effMeta = (meta: Record<string, unknown>, k: string): SideVal => {
        const sv = sideVal(meta, k)
        if (sv.present && k in customCounterpart && sv.value === bManifest[customCounterpart[k]]) return { present: false }
        return sv
    }
    const metadata: Record<string, unknown> = {}
    for (const k of new Set([...Object.keys(lMeta), ...Object.keys(rMeta), ...Object.keys(bMeta)])) {
        if (k === 'lastUpdated' || k === 'originalManifest') {
            const rv = sideVal(rMeta, k)
            if (rv.present) metadata[k] = rv.value
            continue
        }
        const lv = effMeta(lMeta, k), rv = effMeta(rMeta, k), bv = effMeta(bMeta, k)
        let chosenMeta: Record<string, unknown>
        const chosenKey = k
        if (valEq(lv, bv)) chosenMeta = rMeta
        else if (valEq(rv, bv)) chosenMeta = lMeta
        else chosenMeta = rMeta
        const raw = sideVal(chosenMeta, chosenKey)
        if (raw.present) metadata[k] = raw.value
    }
    if (Object.keys(metadata).length > 0) out.metadata = metadata

    // destinations: own revision LWW, never field-merged.
    const destinations = mergeDestinationsPolicy(
        lRow.destinations as DestinationPolicy,
        rRow.destinations as DestinationPolicy,
    )
    if (destinations) out.destinations = destinations

    // manifest and every other key: whole-value three-way rule. Key absence is a
    // distinct value, so a deletion propagates when the other side == base.
    for (const k of new Set([...Object.keys(lRow), ...Object.keys(rRow), ...Object.keys(bRow)])) {
        if (k === 'flags' || k === 'metadata' || k === 'destinations') continue
        const lv = sideVal(lRow, k), rv = sideVal(rRow, k), bv = sideVal(bRow, k)
        let chosen: SideVal
        if (valEq(lv, bv)) chosen = rv
        else if (valEq(rv, bv)) chosen = lv
        else chosen = rv
        if (chosen.present) out[k] = chosen.value
    }
    return out as CanonicalAddon
}

/**
 * Merge an inbound `remote` canonical list with the client's `local` addons against the
 * `base` (the canonical this client last reconciled to; pass null/undefined if none is
 * recorded). A recorded empty base (`[]`) is a real ancestor, not a first run.
 *
 * First-run safety: with no recorded base the client has never folded this Hub, so a
 * populated remote is external inbound content (API-key writers) - NOT evidence of the
 * client's own last push. Every remote entry is treated as an inbound add and folded in;
 * local deletes can only exist once a base exists to compare against. (The previous
 * first-run behaviour treated remote as the ancestor, which silently swallowed every
 * external write to a fold-virgin Hub - the exact data the feature exists to carry.)
 */
export function threeWayMergeCanonical(
    base: CanonicalAddon[] | null | undefined,
    local: CanonicalAddon[],
    remote: CanonicalAddon[],
    opts: ThreeWayMergeOptions = {},
): ThreeWayMergeResult {
    const inboundDeletesShrink = opts.inboundDeletesShrink ?? false
    const stableOf = memoStable()
    // Tombstone keys are plain-normalized at write time; rekey them to match keys.
    const tombstones: Record<string, number> = {}
    for (const [k, ts] of Object.entries(opts.tombstones || {})) tombstones[canonicalAddonKey(k)] = ts
    // Same kill switch and TTL rule as filterResurrected: an expired or disabled
    // tombstone must not suppress an inbound add.
    const isTombstoned = (key: string) => tombstoneActive(tombstones, key)
    // Presence, not length: a recorded empty base is a real ancestor.
    const hasRecordedBase = base !== null && base !== undefined
    if (!hasRecordedBase) {
        // Same ordering rule as the base path: first occurrence wins, duplicates drop.
        const seen = new Set<string>()
        const result: CanonicalAddon[] = []
        for (const a of local) {
            const k = keyOf(a)
            if (!k) { result.push(a); continue }
            if (seen.has(k)) continue
            seen.add(k)
            result.push(a)
        }
        for (const a of remote) {
            const k = keyOf(a)
            if (!k || seen.has(k) || isTombstoned(k)) continue
            seen.add(k)
            result.push(a)
        }
        return { addons: result, changed: listsDiffer(result, local, stableOf) }
    }
    const effectiveBase = base

    const localMap = new Map<string, CanonicalAddon>()
    for (const a of local) { const k = keyOf(a); if (k) localMap.set(k, a) }
    const remoteMap = new Map<string, CanonicalAddon>()
    for (const a of remote) { const k = keyOf(a); if (k) remoteMap.set(k, a) }
    const baseMap = new Map<string, CanonicalAddon>()
    for (const a of effectiveBase) { const k = keyOf(a); if (k) baseMap.set(k, a) }

    // Local ordering first (preserves user-curated priority), inbound-added appended.
    // Keyless local rows (no transportUrl) have no key to resolve against and push
    // through inline in place (parity with the no-base path); keyless remote rows
    // have no identity to fold in and drop, as before.
    const result: CanonicalAddon[] = []
    const seen = new Set<string>()
    const resolveKey = (k: string) => {
        const L = localMap.get(k)
        const R = remoteMap.get(k)
        const B = baseMap.get(k)
        const inL = !!L, inR = !!R, inB = !!B

        if (inL && inR) {
            if (inB) {
                // Present both sides with a recorded ancestor → field-wise merge so
                // disjoint local edits survive a remote refresh (and vice versa).
                result.push(mergePresentBoth(L as CanonicalAddon, R as CanonicalAddon, B as CanonicalAddon))
            } else {
                // No ancestor ⇒ no disjointness claim possible: whole-row remote
                // wins (documented tie-break), absent remote flags keep local intent.
                result.push(keepMergedDestinations(keepAbsentLocalFlags(R as CanonicalAddon, L), L))
            }
        } else if (inL && !inR) {
            if (inB) {
                // In base + local, gone from remote → inbound deletion. Honour it unless
                // this mode keeps locally edited rows and the user changed this one.
                const shrink = inboundDeletesShrink === true
                    || (inboundDeletesShrink === 'unmodified' && intentOf(L as CanonicalAddon, B as CanonicalAddon) === intentOf(B as CanonicalAddon, B as CanonicalAddon))
                if (!shrink) result.push(L as CanonicalAddon)
            } else {
                // Not in base → client added it since last sync → keep.
                result.push(L as CanonicalAddon)
            }
        } else if (!inL && inR) {
            if (inB) {
                // In base + remote, gone from local → client deleted it → honour (drop).
            } else if (isTombstoned(k)) {
                // Inbound-only, but the user deleted this URL locally → a delete, not an add.
            } else {
                // Not in base, not local → inbound add → take it.
                result.push(R as CanonicalAddon)
            }
        }
        // !inL && !inR → removed everywhere → omit.
    }
    for (const a of local) {
        const k = keyOf(a)
        if (!k) { result.push(a); continue }
        if (seen.has(k)) continue
        seen.add(k)
        resolveKey(k)
    }
    for (const a of remote) {
        const k = keyOf(a)
        if (!k || seen.has(k)) continue
        seen.add(k)
        resolveKey(k)
    }

    return { addons: result, changed: listsDiffer(result, local, stableOf) }
}
