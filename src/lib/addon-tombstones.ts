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
    const suffixAt = n.search(/[?#]/)
    const head = suffixAt >= 0 ? n.slice(0, suffixAt) : n
    const suffix = suffixAt >= 0 ? n.slice(suffixAt) : ''
    return `${stripManifestSuffix(head)}${suffix}`.toLowerCase()
}

const key = (url: string | undefined) => normUrl(url)

// Only a safe positive integer stamp is a tombstone; poison values are dropped, never coerced.
const validTs = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined

const sanitizeTombstones = (tombstones: Tombstones | undefined): Tombstones => {
    const out: Tombstones = {}
    for (const [k, raw] of Object.entries(tombstones || {})) {
        const ts = validTs(raw)
        if (ts !== undefined) out[k] = ts
    }
    return out
}

// Single source of the kill switch and TTL rule for every tombstone consumer.
export function tombstoneActive(tombstones: Tombstones | undefined, url: string | undefined, now = Date.now(), ttl = DEFAULT_TTL_MS): boolean {
    if (!TOMBSTONES_ENABLED || !tombstones) return false
    const k = key(url)
    if (!k) return false
    const ts = validTs(tombstones[k])
    return ts !== undefined && now - ts < ttl
}

export function addTombstones(tombstones: Tombstones | undefined, urls: Array<string | undefined>, now = Date.now(), restored?: Tombstones): Tombstones {
    const out: Tombstones = sanitizeTombstones(tombstones)
    const cleanRestored = sanitizeTombstones(restored)
    for (const u of urls) {
        const k = key(u)
        // Advance past the observed delete/reinstall even when this device's
        // clock moved backwards. A fresh delete must beat an older reinstall.
        if (k) out[k] = Math.max(now, (out[k] ?? 0) + 1, (cleanRestored[k] ?? 0) + 1)
    }
    return out
}

// Restores acknowledge the exact deletion the user explicitly overrode. Merely
// seeing an addon (or installing it without observing a delete) is not enough to
// override a later/concurrent deletion on another device.
export function restoreAddonDeletions(deleted: Tombstones | undefined, restored: Tombstones | undefined, explicitAddons: AddonLike[]): { deletedAddons: Tombstones; restoredAddons: Tombstones } {
    const deletedAddons = sanitizeTombstones(deleted)
    const restoredAddons = sanitizeTombstones(restored)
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
function mergeTombstones(a: Tombstones | undefined, b: Tombstones | undefined, now = Date.now(), ttl = DEFAULT_TTL_MS): Tombstones {
    const out: Tombstones = {}
    for (const src of [a, b]) {
        for (const [k, raw] of Object.entries(src || {})) {
            const ts = validTs(raw)
            if (ts === undefined || now - ts >= ttl) continue
            if (!(k in out) || ts > out[k]) out[k] = ts
        }
    }
    return out
}

// Suppress a remote addon iff it is tombstoned D not present locally. Local presence (an
// intentional re-add, or a disabled addon kept local) always wins, so the filter only ever
// removes a pure resurrection -- never an addon the user currently has.
export function filterResurrected<T extends AddonLike>(remote: T[], local: AddonLike[], tombstones: Tombstones | undefined, now = Date.now(), ttl = DEFAULT_TTL_MS): T[] {
    if (!TOMBSTONES_ENABLED) return remote
    if (!tombstones || Object.keys(tombstones).length === 0) return remote
    const localKeys = new Set(local.map(a => key(a.transportUrl)).filter(Boolean))
    return remote.filter(a => {
        const k = key(a.transportUrl)
        if (!k || localKeys.has(k)) return true
        const ts = validTs(tombstones[k])
        return !(ts !== undefined && now - ts < ttl)
    })
}


