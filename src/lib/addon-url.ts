// Pure leaf module (no imports) so the URL normalizer is a single source shared by mergeAddons
// (via utils) and the tombstone filter, and is importable under the node:test runner.

// Selector params are part of an addon's identity: ?v= / ?viewer= / ?tag= address a
// variant, profile or tag of the same manifest, so they must survive normalization.
export const ADDON_SELECTOR_PARAMS = ['v', 'viewer', 'tag'] as const

// Canonical selector query: only v/viewer/tag, lowercased, trimmed, non-empty,
// sorted by key then value. Every other param is dropped.
export function canonicalAddonSelectorQuery(query: string): string {
  if (!query) return ''
  const params: Array<[string, string]> = []
  for (const [rawKey, rawValue] of new URLSearchParams(query)) {
    const key = rawKey.trim().toLowerCase()
    const value = rawValue.trim().toLowerCase()
    if (!(ADDON_SELECTOR_PARAMS as readonly string[]).includes(key) || !value) continue
    params.push([key, value])
  }
  if (params.length === 0) return ''
  params.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1))
  return `?${params.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join('&')}`
}

// Trailing slashes and every repeated `/manifest.json` suffix, in one backward
// scan: O(n) instead of the quadratic replace-in-a-while it replaces.
export function stripManifestSuffix(path: string): string {
  let end = path.length
  for (;;) {
    while (end > 0 && path.charCodeAt(end - 1) === 47) end--
    if (end < 14 || path.charCodeAt(end - 14) !== 47) break
    if (path.slice(end - 13, end).toLowerCase() !== 'manifest.json') break
    end -= 14
  }
  return path.slice(0, end)
}

export function normalizeAddonUrl(url: string): string {
  if (!url) return ''
  const normalized = url.trim().replace(/^stremio:\/\//i, 'https://')
  const suffixAt = normalized.search(/[?#]/)
  const head = suffixAt >= 0 ? normalized.slice(0, suffixAt) : normalized
  const suffix = suffixAt >= 0 ? normalized.slice(suffixAt) : ''
  return `${stripManifestSuffix(head)}${suffix}`.toLowerCase()
}

// Invariant: must stay in lockstep with the server normalizer (server/utils/addon-url.js).
export function normalizeAddonUrlForMatch(url: string): string {
  if (!url) return ''
  let normalized = url.trim()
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
