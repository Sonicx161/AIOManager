// Addon instance identity: a composite key (origin + manifest.id + stable path
// segments + config). The config (long non-uuid path segments and the query) is
// part of identity unless a uuid anchors the instance: two configs of one host
// (Torrentio RD + TorBox) are two instances. A uuid-anchored config-URL addon
// (AIOStreams, AIOMetadata) rewrites its encrypted config segment on every
// re-save, so for it the config is dropped and the SAME logical instance keeps
// ONE key, while a different uuid or origin still yields a different key.
//
// Pure leaf math on the addon object — no side effects, node:test importable.
// Scope: addon identity for sync-replace/dedupe, pairing and deploy decisions in
// mergeAddons (utils.ts), addon-dedupe, account sync and the saved-addon index.
import type { AddonDescriptor } from '@/types/addon'
import { ADDON_SELECTOR_PARAMS, canonicalAddonSelectorQuery, normalizeAddonUrl, normalizeAddonUrlForMatch, stripManifestSuffix } from './addon-url.ts'

const UUID_SEGMENT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// A path segment that is not UUID-shaped and exceeds this length is an
// encrypted per-config blob.
const MAX_STABLE_SEGMENT_LENGTH = 40
// Instance uuid embedded in manifest.id, boundary-guarded so hex fragments or a
// longer build hash cannot fake one. AIOStreams also appends the uuid's first
// 12 hex; that short form counts only on AIOStreams ids and needs an a-f letter.
const EMBEDDED_UUID_DASHED = /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])/
const EMBEDDED_UUID_COMPACT = /(?<![0-9a-f])[0-9a-f]{32}(?![0-9a-f])/
const AIOSTREAMS_SHORT_TAIL = /aiostreams.*[.-](?=[0-9a-f]*[a-f])[0-9a-f]{12}$/
// Escapes that would become a path, query or escape boundary stay encoded.
const BOUNDARY_ESCAPES = new Set(['%2F', '%26', '%3D', '%3F', '%23', '%25'])

function decodeWithinBoundaries(part: string): string {
  return part.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    let out = ''
    let pending = ''
    const flush = () => {
      if (!pending) return
      try { out += decodeURIComponent(pending) } catch { out += pending }
      pending = ''
    }
    for (let i = 0; i < run.length; i += 3) {
      const escape = run.slice(i, i + 3).toUpperCase()
      if (BOUNDARY_ESCAPES.has(escape)) { flush(); out += escape } else pending += escape
    }
    flush()
    return out
  })
}

export type AddonIdentity = { configless: string; instance: string; unanchoredConfig: boolean }

const plain = (key: string): AddonIdentity => ({ configless: key, instance: key, unanchoredConfig: false })

// True when the raw query carries only non-empty selector params, so the
// canonical selector suffix already represents it. Any other param is config.
function isSelectorOnlyQuery(query: string): boolean {
  for (const [rawKey, rawValue] of new URLSearchParams(query)) {
    if (!rawValue.trim()) return false
    if (!(ADDON_SELECTOR_PARAMS as readonly string[]).includes(rawKey.trim().toLowerCase())) return false
  }
  return true
}

// Both keys from one parse. configless is shared by every config of one addon
// on one host; unanchoredConfig marks a URL whose config is part of identity.
export function getAddonIdentity(addon: Pick<AddonDescriptor, 'transportUrl' | 'manifest'>): AddonIdentity {
  const manifestId = addon.manifest?.id
  const url = addon.transportUrl
  if (typeof manifestId !== 'string' || !manifestId || typeof url !== 'string' || !url) {
    return plain(normalizeAddonUrlForMatch(typeof url === 'string' ? url : ''))
  }

  // Same scheme rules as normalizeAddonUrlForMatch / the server normalizer, so a
  // schemeless or http:// spelling partitions exactly like its https form.
  let matchable = url.trim()
  if (!/^(?:https?|stremio):\/\//i.test(matchable)) matchable = `https://${matchable}`
  matchable = matchable.replace(/^stremio:\/\//i, 'https://').replace(/^http:\/\//i, 'https://')

  let parsed: URL
  try {
    parsed = new URL(matchable)
  } catch {
    return plain(normalizeAddonUrlForMatch(url))
  }
  if (!parsed.hostname) return plain(normalizeAddonUrlForMatch(url))

  const origin = `${parsed.protocol}//${parsed.hostname}${parsed.port ? `:${parsed.port}` : ''}`
  const cleanedPath = stripManifestSuffix(parsed.pathname)
  const allSegments = cleanedPath.split('/').filter(Boolean)
  const idLower = manifestId.toLowerCase()
  const manifestAnchorsUuid =
    EMBEDDED_UUID_DASHED.test(idLower) ||
    EMBEDDED_UUID_COMPACT.test(idLower) ||
    AIOSTREAMS_SHORT_TAIL.test(idLower)

  // Drop only the /stremio/u/<alias> route, and only when manifest.id anchors
  // the UUID: any other `u` segment (e.g. .../manifest/u/torbox) is config.
  const withoutAlias: string[] = []
  for (let i = 0; i < allSegments.length; i++) {
    const stremioAlias = allSegments[i] === 'u' && i > 0 && allSegments[i - 1].toLowerCase() === 'stremio'
    if (manifestAnchorsUuid && stremioAlias && i + 1 < allSegments.length) { i++; continue }
    withoutAlias.push(allSegments[i])
  }
  const isSelectorSegment = (index: number) =>
    index > 0 && (withoutAlias[index - 1].toLowerCase() === 'v' || withoutAlias[index - 1].toLowerCase() === 't')
  const configSegments = withoutAlias.filter(
    (segment, index) => !UUID_SEGMENT.test(segment) && !isSelectorSegment(index) && segment.length > MAX_STABLE_SEGMENT_LENGTH
  )
  // manifest.id embedding the instance uuid (AIOStreams truncates it) makes the matching uuid path segment redundant.
  const idCompact = idLower.replace(/[^0-9a-z]/g, '')
  const stableSegments = withoutAlias
    .map((segment, index) => ({ segment, index }))
    .filter(({ segment, index }) => {
      if (UUID_SEGMENT.test(segment) && idCompact.includes(segment.replace(/-/g, '').slice(0, 8))) return false
      return UUID_SEGMENT.test(segment) || isSelectorSegment(index) || segment.length <= MAX_STABLE_SEGMENT_LENGTH
    })
  const stablePath = stableSegments
    .map(({ segment, index }) => (isSelectorSegment(index) ? decodeWithinBoundaries(segment) : segment).toLowerCase())
    .join('/')
  // Base keeps only the canonical selector query, like the server; the raw
  // query still feeds the config part below so unanchored configs stay distinct.
  const querySuffix = canonicalAddonSelectorQuery(parsed.search.slice(1))
  const base = `${origin.toLowerCase()}|${manifestId}|${stablePath}${querySuffix}`
  // A query the selector suffix does not fully represent is config, so
  // unanchored `?token=aaa` and `?token=bbb` stay distinct instances.
  if (configSegments.length === 0 && isSelectorOnlyQuery(parsed.search.slice(1))) return plain(base)

  const uuidAnchored = withoutAlias.some((segment) => UUID_SEGMENT.test(segment)) || manifestAnchorsUuid
  if (uuidAnchored) return plain(base)
  // Config text keeps its case (base64 configs differ by case); + in the query is a space.
  const config = JSON.stringify([
    configSegments.map(decodeWithinBoundaries),
    decodeWithinBoundaries(parsed.search.replace(/\+/g, '%20')),
  ])
  return { configless: base, instance: `${base}#${config}`, unanchoredConfig: true }
}

// Instance identity for dedupe, display and remote pairing. A uuid-anchored
// config-URL addon (AIOStreams, AIOMetadata) keeps one key across re-saves;
// without an anchor the config blob and query are identity, so two configs of
// one host (Torrentio RD + TorBox) stay two instances. In-memory only.
export function getAddonInstanceKey(addon: Pick<AddonDescriptor, 'transportUrl' | 'manifest'>): string {
  return getAddonIdentity(addon).instance
}

// Secondary merge pass: pair each local addon that found no URL match with the
// oldest still-unclaimed remote of the same instance. Remotes that URL-match any
// local are left to the primary pass.
export function claimInstanceRemotes<T extends Pick<AddonDescriptor, 'transportUrl' | 'manifest' | 'metadata'>>(
  localAddons: T[],
  remoteAddons: T[],
): Map<T, T> {
  const claims = new Map<T, T>()
  const localNorms = new Set(localAddons.map((a) => normalizeAddonUrl(a.transportUrl)))
  const remoteNorms = new Set(remoteAddons.map((a) => normalizeAddonUrl(a.transportUrl)))

  const pendingByKey = new Map<string, T[]>()
  for (const remote of remoteAddons) {
    if (localNorms.has(normalizeAddonUrl(remote.transportUrl))) continue
    const key = getAddonInstanceKey(remote)
    if (!key) continue
    const bucket = pendingByKey.get(key)
    if (bucket) bucket.push(remote)
    else pendingByKey.set(key, [remote])
  }
  if (pendingByKey.size === 0) return claims

  // Ambiguity rule: oldest local claims the incoming remote; the rest are preserved untouched.
  const claimantsByKey = new Map<string, T[]>()
  for (const local of localAddons) {
    if (remoteNorms.has(normalizeAddonUrl(local.transportUrl))) continue
    const key = getAddonInstanceKey(local)
    if (!key) continue
    const bucket = pendingByKey.get(key)
    if (!bucket || bucket.length === 0) continue
    const claimants = claimantsByKey.get(key)
    if (claimants) claimants.push(local)
    else claimantsByKey.set(key, [local])
  }

  for (const [key, claimants] of claimantsByKey) {
    const bucket = pendingByKey.get(key) || []
    const sorted = [...claimants].sort((a, b) => lastUpdatedOf(a) - lastUpdatedOf(b))
    const paired = Math.min(sorted.length, bucket.length)
    for (let i = 0; i < paired; i++) claims.set(sorted[i], bucket[i])
  }
  return claims
}

function lastUpdatedOf(addon: Pick<AddonDescriptor, 'metadata'>): number {
  return Number(addon.metadata?.lastUpdated) || 0
}

const schemeless = (key: string) => key.replace(/^https?:\/\//i, '')

// Pending-push detection must agree with the merge: a local addon is present on the remote
// when it URL-matches, is instance-claimed (the merge's own pairing), differs only by scheme,
// or is an official/protected addon sharing a known manifest id. Spare remotes pair once each.
export function createRemoteIdentityMatcher<T extends Pick<AddonDescriptor, 'transportUrl' | 'manifest' | 'metadata' | 'flags'>>(
  localAddons: T[],
  remoteAddons: T[],
): (local: T) => T | undefined {
  const byUrl = new Map<string, T>()
  for (const remote of remoteAddons) {
    const norm = normalizeAddonUrl(remote.transportUrl)
    if (!byUrl.has(norm)) byUrl.set(norm, remote)
  }
  const claims = claimInstanceRemotes(localAddons, remoteAddons)
  const claimed = new Set(claims.values())
  const localNorms = new Set(localAddons.map((a) => normalizeAddonUrl(a.transportUrl)))
  const spare = remoteAddons.filter((r) => !claimed.has(r) && !localNorms.has(normalizeAddonUrl(r.transportUrl)))

  // Index the spares once instead of re-parsing every remote inside findIndex;
  // both match rules keep spare order, and a bucket cursor skips consumed entries.
  const spareFixed = spare.map((remote) => Boolean(remote.flags?.official || remote.flags?.protected))
  const consumed = new Uint8Array(spare.length)
  const byInstanceKey = new Map<string, number[]>()
  const byManifestId = new Map<string, number[]>()
  const byFixedManifestId = new Map<string, number[]>()
  const push = (map: Map<string, number[]>, key: string | undefined, index: number) => {
    if (key === undefined) return
    const bucket = map.get(key)
    if (bucket) bucket.push(index)
    else map.set(key, [index])
  }
  spare.forEach((remote, index) => {
    push(byInstanceKey, schemeless(getAddonInstanceKey(remote)), index)
    push(byManifestId, remote.manifest?.id, index)
    if (spareFixed[index]) push(byFixedManifestId, remote.manifest?.id, index)
  })
  const instanceCursor = new Map<string, number>()
  const idCursor = new Map<string, number>()
  const fixedIdCursor = new Map<string, number>()
  const nextUnconsumed = (bucket: number[] | undefined, cursor: Map<string, number>, key: string): number => {
    if (!bucket) return -1
    let i = cursor.get(key) ?? 0
    while (i < bucket.length && consumed[bucket[i]]) i++
    cursor.set(key, i)
    return i < bucket.length ? bucket[i] : -1
  }

  return (local) => {
    const exact = byUrl.get(normalizeAddonUrl(local.transportUrl))
    if (exact) return exact
    const claim = claims.get(local)
    if (claim) return claim
    const localKey = schemeless(getAddonInstanceKey(local))
    const localId = local.manifest?.id
    const localFixed = Boolean(local.flags?.official || local.flags?.protected)

    let candidate = nextUnconsumed(byInstanceKey.get(localKey), instanceCursor, localKey)
    if (localId && localId !== 'unknown') {
      const bucket = localFixed ? byManifestId.get(localId) : byFixedManifestId.get(localId)
      const cursor = localFixed ? idCursor : fixedIdCursor
      const idCandidate = nextUnconsumed(bucket, cursor, localId)
      if (idCandidate !== -1 && (candidate === -1 || idCandidate < candidate)) candidate = idCandidate
    }
    if (candidate === -1) return undefined
    consumed[candidate] = 1
    return spare[candidate]
  }
}
