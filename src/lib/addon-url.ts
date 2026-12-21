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
  return `?${params.map(([key, value]) => `${key}=${value}`).join('&')}`
}

export function normalizeAddonUrl(url: string): string {
  if (!url) return ''
  let normalized = url.trim()
  normalized = normalized.replace(/^stremio:\/\//i, 'https://')
  normalized = normalized.replace(/\/manifest\.json$/i, '')
  normalized = normalized.replace(/\/+$/, '')
  return normalized.toLowerCase()
}

// Invariant: must stay in lockstep with the server normalizer (server/utils/addon-url.js).
export function normalizeAddonUrlForMatch(url: string): string {
  if (!url) return ''
  let normalized = url.trim()
  if (!/^(?:https?|stremio):\/\//i.test(normalized)) normalized = `https://${normalized}`
  normalized = normalized.replace(/^stremio:\/\//i, 'https://')
  normalized = normalized.replace(/^http:\/\//i, 'https://')
  const queryIndex = normalized.indexOf('?')
  const path = queryIndex >= 0 ? normalized.slice(0, queryIndex) : normalized
  const query = queryIndex >= 0 ? normalized.slice(queryIndex + 1) : ''
  const cleaned = path.replace(/\/manifest\.json$/i, '').replace(/\/+$/, '')
  return `${cleaned}${canonicalAddonSelectorQuery(query)}`.toLowerCase()
}
