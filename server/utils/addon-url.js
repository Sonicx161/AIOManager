// Shared URL normalizer for server-side addon URL handling
// Consolidates duplicate implementations from:
// - server/autopilot/engine.js
// - server/routes/proxy.js (getAddonUrlKey)
// - server/routes/hydra.js

// Selector params are part of an addon's identity: ?v= / ?viewer= / ?tag= address
// a variant, profile or tag of the same manifest, so they must survive normalization.
export const ADDON_SELECTOR_PARAMS = ['v', 'viewer', 'tag']

/**
 * Canonical selector query: only v/viewer/tag, lowercased, trimmed, non-empty,
 * sorted by key then value. Every other param is dropped.
 *
 * @param {string} query - raw query string, without the leading "?"
 * @returns {string} canonical query including the leading "?", or "" when none
 */
export function canonicalAddonSelectorQuery(query) {
    if (!query) return ''
    const params = []
    for (const [rawKey, rawValue] of new URLSearchParams(query)) {
        const key = rawKey.trim().toLowerCase()
        const value = rawValue.trim().toLowerCase()
        if (!ADDON_SELECTOR_PARAMS.includes(key) || !value) continue
        params.push([key, value])
    }
    if (params.length === 0) return ''
    params.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1))
    return `?${params.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join('&')}`
}

// Strips trailing slashes and every repeated `/manifest.json` suffix in one
// backward scan: O(n) instead of the quadratic replace-in-a-while it replaces.
export function stripManifestSuffix(path) {
    let end = path.length
    for (;;) {
        while (end > 0 && path.charCodeAt(end - 1) === 47) end--
        if (end < 14 || path.charCodeAt(end - 14) !== 47) break
        if (path.slice(end - 13, end).toLowerCase() !== 'manifest.json') break
        end -= 14
    }
    return path.slice(0, end)
}

/**
 * Normalizes an addon URL for consistent comparison and deduplication.
 * Scheme-less input is treated as https, stremio:// maps to https://, http:// upgrades to
 * https://, and manifest.json suffixes and trailing slashes are stripped. Query strings are
 * dropped except the canonical selector params (v/viewer/tag), which identify variants.
 * The result is a comparison key - never construct a fetch URL from it.
 *
 * @param {string} url - The addon URL to normalize
 * @returns {string} Normalized URL or empty string if input is falsy
 */
export function normalizeAddonUrl(url) {
    if (!url) return ''
    let normalized = String(url).trim()
    if (!/^(?:https?|stremio):\/\//i.test(normalized)) normalized = `https://${normalized}`
    normalized = normalized.replace(/^stremio:\/\//i, 'https://')
    normalized = normalized.replace(/^http:\/\//i, 'https://')
    const queryIndex = normalized.indexOf('?')
    const path = (queryIndex >= 0 ? normalized.slice(0, queryIndex) : normalized).trim()
    const query = queryIndex >= 0 ? normalized.slice(queryIndex + 1) : ''
    // Strip only the path after the authority: stripping the "//" of a host-less
    // "https://" would make the next pass re-add it and break idempotency.
    const authorityEnd = path.indexOf('/', 'https://'.length)
    const origin = authorityEnd >= 0 ? path.slice(0, authorityEnd) : path
    const rest = authorityEnd >= 0 ? path.slice(authorityEnd) : ''
    // Repeat until stable: trimming a shielded suffix can expose another one.
    let cleanedRest = rest
    for (;;) {
        const next = stripManifestSuffix(cleanedRest.trimEnd())
        if (next === cleanedRest) break
        cleanedRest = next
    }
    const cleaned = `${origin}${cleanedRest}`.trimEnd()
    return `${cleaned}${canonicalAddonSelectorQuery(query)}`.toLowerCase()
}

/**
 * Legacy alias for backward compatibility with getAddonUrlKey in routes/proxy.js
 */
export function getAddonUrlKey(url) {
    return normalizeAddonUrl(url)
}
