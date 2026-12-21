// Persisted + synced markers for addons the user explicitly deleted, so an inbound sync (Stremio
// collection or the cloud blob) can't resurrect them. Keyed by normalized transportUrl -> deletedAt.
// Explicit Hub installs record which deletion they overrode so reinstalls converge across devices.
// A deletion remains in force until the user explicitly installs that URL again.
export type Tombstones = Record<string, number>

// Kill switch: set false to disable resurrection suppression entirely (filterResurrected becomes a
// passthrough). Tombstones are still recorded + reconciled, so flipping this back on resumes cleanly.
export const TOMBSTONES_ENABLED = true

// A stale connection or cloud snapshot may survive for weeks. Expiring a delete would let it
// reinstall the addon without a user action. The optional ttl parameter remains for callers
// that deliberately need a bounded migration window.
const DEFAULT_TTL_MS = Number.POSITIVE_INFINITY

interface AddonLike { transportUrl?: string }

// Kept byte-identical to lib/addon-url.ts normalizeAddonUrl (which mergeAddons uses). Inlined so
// this module has no relative imports and stays loadable by the node:test runner; a drift-guard
// test asserts it matches the canonical version, since a normalization mismatch would silently
// make the tombstone filter miss.
function stripManifestSuffix(path: string): string {
    // One backward scan: O(n) for trailing slashes and repeated manifest suffixes.
    let end = path.length
    for (;;) {
        while (end > 0 && path.charCodeAt(end - 1) === 47) end--
        if (end < 14 || path.charCodeAt(end - 14) !== 47) break
        if (path.slice(end - 13, end).toLowerCase() !== 'manifest.json') break
        end -= 14
    }
    return path.slice(0, end)
}

export function normUrl(url: string | undefined): string {
    if (!url) return ''
    const n = url.trim().replace(/^stremio:\/\//i, 'https://')
    return stripManifestSuffix(n).toLowerCase()
}

const key = (url: string | undefined) => normUrl(url)

// Single source of the kill switch and TTL rule for every tombstone consumer.
export function tombstoneActive(tombstones: Tombstones | undefined, url: string | undefined, now = Date.now(), ttl = DEFAULT_TTL_MS): boolean {
    if (!TOMBSTONES_ENABLED || !tombstones) return false
    const k = key(url)
    if (!k) return false
    const ts = tombstones[k]
    return ts !== undefined && now - ts < ttl
}

export function addTombstones(tombstones: Tombstones | undefined, urls: Array<string | undefined>, now = Date.now(), restored?: Tombstones): Tombstones {
    const out: Tombstones = { ...(tombstones || {}) }
    for (const u of urls) {
        const k = key(u)
        // Advance past the observed delete/reinstall even when this device's
        // clock moved backwards. A fresh delete must beat an older reinstall.
        if (k) out[k] = Math.max(now, (out[k] ?? 0) + 1, (restored?.[k] ?? 0) + 1)
    }
    return out
}

// Restores acknowledge the exact deletion the user explicitly overrode. Merely
// seeing an addon (or installing it without observing a delete) is not enough to
// override a later/concurrent deletion on another device.
export function restoreAddonDeletions(deleted: Tombstones | undefined, restored: Tombstones | undefined, explicitAddons: AddonLike[]): { deletedAddons: Tombstones; restoredAddons: Tombstones } {
    const deletedAddons = { ...(deleted || {}) }
    const restoredAddons = { ...(restored || {}) }
    for (const addon of explicitAddons) {
        const k = key(addon.transportUrl)
        const deletion = deletedAddons[k]
        if (k && deletion !== undefined) {
            restoredAddons[k] = Math.max(restoredAddons[k] ?? 0, deletion)
            delete deletedAddons[k]
        }
    }
    return { deletedAddons, restoredAddons }
}

export function mergeAddonDeletionState(localDeleted: Tombstones | undefined, remoteDeleted: Tombstones | undefined, localRestored: Tombstones | undefined, remoteRestored: Tombstones | undefined): { deletedAddons: Tombstones; restoredAddons: Tombstones } {
    const deletedAddons = mergeTombstones(localDeleted, remoteDeleted)
    const restoredAddons = mergeTombstones(localRestored, remoteRestored)
    for (const [k, deletion] of Object.entries(deletedAddons)) {
        if ((restoredAddons[k] ?? -1) >= deletion) delete deletedAddons[k]
    }
    return { deletedAddons, restoredAddons }
}

// Latest-delete-wins union across two devices' blobs; expired entries dropped.
export function mergeTombstones(a: Tombstones | undefined, b: Tombstones | undefined, now = Date.now(), ttl = DEFAULT_TTL_MS): Tombstones {
    const out: Tombstones = {}
    for (const src of [a, b]) {
        for (const [k, ts] of Object.entries(src || {})) {
            if (now - ts >= ttl) continue
            if (!(k in out) || ts > out[k]) out[k] = ts
        }
    }
    return out
}

// Suppress a remote addon iff it is tombstoned AND not present locally. Local presence (an
// intentional re-add, or a disabled addon kept local) always wins, so the filter only ever
// removes a pure resurrection -- never an addon the user currently has.
export function filterResurrected<T extends AddonLike>(remote: T[], local: AddonLike[], tombstones: Tombstones | undefined, now = Date.now(), ttl = DEFAULT_TTL_MS): T[] {
    if (!TOMBSTONES_ENABLED) return remote
    if (!tombstones || Object.keys(tombstones).length === 0) return remote
    const localKeys = new Set(local.map(a => key(a.transportUrl)).filter(Boolean))
    return remote.filter(a => {
        const k = key(a.transportUrl)
        if (!k || localKeys.has(k)) return true
        const ts = tombstones[k]
        return !(ts !== undefined && now - ts < ttl)
    })
}

// After a merge, drop tombstones for any url now present (re-added/kept) and any expired ones, so
// the stored set self-heals and can never contradict the live addon list. This is the structural
// clear-on-re-add: no per-call-site checklist needed.
export function reconcileTombstones(tombstones: Tombstones | undefined, mergedAddons: AddonLike[], now = Date.now(), ttl = DEFAULT_TTL_MS): Tombstones {
    if (!tombstones) return {}
    const present = new Set(mergedAddons.map(a => key(a.transportUrl)).filter(Boolean))
    const out: Tombstones = {}
    for (const [k, ts] of Object.entries(tombstones)) {
        if (present.has(k) || now - ts >= ttl) continue
        out[k] = ts
    }
    return out
}

export type ResurrectionSightings = Record<string, number>

export interface ResurrectionFilterResult<T> {
    kept: T[]
    adopted: T[]
    suppressedCount: number
    nextSightings: ResurrectionSightings
}



