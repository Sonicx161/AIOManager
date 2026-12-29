import { addonEndpointUrl } from './addon-endpoint-url.ts'
import type { AddonDescriptor } from '@/types/addon'
// Imported relative-with-extension (not via the @/ alias) so this module stays
// resolvable under the node:test runner, which does not map path aliases.
import { getHostnameIdentifier } from './addon-identifier.ts'
import { normalizeAddonUrl as _normalizeAddonUrl } from './addon-url.ts'
import { mergeDestinationsPolicy } from './addon-destinations.ts'
import { trace } from './trace.ts'
import { isPlaceholderManifest } from './manifest-placeholder.ts'
import { claimInstanceRemotes } from './addon-instance-identity.ts'
import { stremioAppLink, stremioWebLink } from './play-targets.ts'

const NON_ALPHANUMERIC_REGEX = /[^a-z0-9]/g
const CANONICAL_URL_CACHE = new Map<string, string>()
const CANONICAL_URL_CACHE_MAX_SIZE = 10_000

const normalizeAddonUrl = (url: string): string => {
  const cached = CANONICAL_URL_CACHE.get(url)
  if (cached !== undefined) return cached

  const result = _normalizeAddonUrl(url)

  if (CANONICAL_URL_CACHE.size >= CANONICAL_URL_CACHE_MAX_SIZE) {
    const oldestKey = CANONICAL_URL_CACHE.keys().next().value
    if (oldestKey !== undefined) CANONICAL_URL_CACHE.delete(oldestKey)
  }

  CANONICAL_URL_CACHE.set(url, result)
  return result
}

export { normalizeAddonUrl }

export { cn } from './cn.ts'
export { sanitizePosterUrl, clearSanitizedPosterCache } from './poster-cache.ts'

export function getSyncScopeLabel(syncAccountIds: string[] | null | undefined): string {
  if (!syncAccountIds || syncAccountIds === null) {
    return `All accounts`
  }
  if (syncAccountIds.length === 0) {
    return `No accounts`
  }
  return `${syncAccountIds.length} account${syncAccountIds.length !== 1 ? 's' : ''}`
}


export function maskEmailLevel(email: string, level: number): string {
  if (level <= 0 || !email || !email.includes('@')) return email
  const [local, domain] = email.split('@')
  const localChars = Array.from(local)
  if (level === 1) {
    if (localChars.length <= 3) return `***@${domain}`
    return `${localChars.slice(0, 3).join('')}***@${domain}`
  }
  if (level === 2) {
    const maskedLocal = localChars.length > 1 ? `${localChars[0]}***${localChars[localChars.length - 1]}` : '***'
    const domainParts = domain.split('.')
    if (domainParts.length > 1) {
      const first = Array.from(domainParts[0])
      const maskedDomain = `${first[0]}***${first[first.length - 1] || ''}.${domainParts.slice(1).map(p => Array.from(p)[0] + '***').join('.')}`
      return `${maskedLocal}@${maskedDomain}`
    }
    return `${maskedLocal}@${Array.from(domain)[0]}***`
  }
  return '****'
}

export function maskNameLevel(name: string, level: number): string {
  if (level <= 0 || !name) return name
  const chars = Array.from(name)
  if (level === 1) {
    if (chars.length <= 3) return chars[0] + '***'
    return `${chars.slice(0, 3).join('')}***`
  }
  if (level === 2) {
    if (chars.length <= 1) return '*'
    return `${chars[0]}***${chars[chars.length - 1]}`
  }
  return '****'
}

/** Display label for an account under privacy levels: emails use the email level, names the name level, never a raw id. */
export function maskAccountLabel(account: { name?: string | null; email?: string | null } | null | undefined, nameLevel: number, emailLevel: number): string {
  const name = account?.name || account?.email || ''
  return (name.includes('@') ? maskEmailLevel(name, emailLevel) : maskNameLevel(name, nameLevel)) || 'Unnamed Account'
}

export function maskedAccountInitial(account: { name?: string | null; email?: string | null }, nameLevel: number, emailLevel: number): string {
  if (!account.name && !account.email) return '?'
  return (Array.from(maskAccountLabel(account, nameLevel, emailLevel))[0] ?? '').toUpperCase()
}

export function maskedInitial(name: string, level: number): string {
  return (Array.from(maskNameLevel(name, level))[0] ?? '').toUpperCase()
}

export function maskUrlLevel(url: string, level: number): string {
  if (level <= 0 || !url) return url
  try {
    const urlObj = new URL(url)
    if (level === 1) {
      return `${urlObj.protocol}//${urlObj.hostname}/...`
    }
    if (level === 2) {
      const parts = urlObj.hostname.split('.')
      if (parts.length > 1) {
        return `${urlObj.protocol}//${parts[0]}.${parts.slice(1).map(p => '*'.repeat(p.length)).join('.')}/***`
      }
      return `${urlObj.protocol}//${'*'.repeat(urlObj.hostname.length)}/***`
    }
    return '********'
  } catch {
    return '********'
  }
}

export function maskProfileLevel(profileName: string, level: number, count?: number): string {
  if (level <= 0 || !profileName) return profileName
  if (level === 1) {
    const chars = Array.from(profileName)
    if (chars.length <= 1) return '*'
    return `${chars[0]}***${chars[chars.length - 1]}`
  }
  if (level === 2) {
    return count != null ? `${count} profile${count !== 1 ? 's' : ''}` : '****'
  }
  return '****'
}

export function getStremioLink(url: string): string | null {
  const trimmed = url.trim()
  if (/^https?:\/\//i.test(trimmed)) {
    try { if (!new URL(trimmed).host) return null } catch { return null }
    return trimmed.replace(/^https?:\/\//i, 'stremio://')
  }
  if (/^stremio:\/\//i.test(trimmed)) {
    try { new URL(trimmed) } catch { return null }
    return trimmed
  }
  return null
}

let stremioFallbackTimer: ReturnType<typeof setTimeout> | null = null

/**
 * Robustly opens a Stremio detail page.
 * Tries deep link first, then falls back to web.stremio.com for a better web/mobile experience.
 */
export function openStremioDetail(type: string, id: string): boolean {
  const deepLink = stremioAppLink(type, id)
  const webLink = stremioWebLink(type, id)
  if (deepLink === null || webLink === null) return false

  const isMobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent)
  let leftPage = false

  const onBlur = () => { leftPage = true }
  const onVisibility = () => {
    if (document.visibilityState !== 'hidden') return
    leftPage = true
    if (stremioFallbackTimer !== null) {
      clearTimeout(stremioFallbackTimer)
      stremioFallbackTimer = null
    }
    window.removeEventListener('blur', onBlur)
    document.removeEventListener('visibilitychange', onVisibility)
  }
  window.addEventListener('blur', onBlur)
  document.addEventListener('visibilitychange', onVisibility)

  window.location.href = deepLink

  if (stremioFallbackTimer !== null) clearTimeout(stremioFallbackTimer)
  stremioFallbackTimer = setTimeout(() => {
    stremioFallbackTimer = null
    window.removeEventListener('blur', onBlur)
    document.removeEventListener('visibilitychange', onVisibility)
    if (leftPage) return
    // No app claimed the link (mobile Safari reports an invalid address): fall
    // back in place on mobile, where a delayed window.open would be blocked.
    if (isMobile) window.location.href = webLink
    else window.open(webLink, '_blank', 'noopener,noreferrer')
  }, isMobile ? 1200 : 500)
  return true
}

export function getAddonConfigureUrl(installUrl: string): string {
  try { return addonEndpointUrl(installUrl, 'configure') } catch { return '#' }
}

/**
 * Normalizes an addon URL for consistent comparison.
 * Handles stremio:// protocols, trailing slashes, manifest.json suffixes, and lowercases the result.
 */

/**
 * Strips user-specific UUID segments (20+ chars, hex/hyphen) from the path.
 * This ensures that multiple configs of the same self-hosted addon are grouped.
 */
export function getCanonicalAddonUrl(url: string): string {
  const normalized = normalizeAddonUrl(url)
  try {
    const urlObj = new URL(normalized.startsWith('http') ? normalized : `https://${normalized}`)
    const segments = urlObj.pathname.split('/')
    const filteredSegments = segments.filter(s => !/^[0-9a-fA-F-]{20,}$/i.test(s))
    return `${urlObj.hostname}${filteredSegments.join('/')}`.toLowerCase()
  } catch {
    return normalized.toLowerCase()
  }
}

/**
 * Returns a reliable grouping key for an addon across different accounts.
 * Primary match is manifest.id. If missing or invalid, falls back to canonical URL.
 */
export function getAddonGroupKey(addon: AddonDescriptor): string {
  const id = addon.manifest?.id
  if (id && id !== 'unknown') {
    return id.toLowerCase()
  }
  return getCanonicalAddonUrl(addon.transportUrl)
}

export function getAddonVersionKey(addon: { transportUrl: string; manifest?: { id?: string } }): string {
  return `${addon.manifest?.id || 'unknown'}::${normalizeAddonUrl(addon.transportUrl)}`
}

export function getLatestAddonVersion(
  latestVersions: Record<string, string>,
  addon: { transportUrl: string; manifest?: { id?: string; version?: string } }
): string | undefined {
  const id = addon.manifest?.id
  const instanceVersion = latestVersions[getAddonVersionKey(addon)]
  if (instanceVersion) return instanceVersion

  if (addon.manifest?.version && /[-+]/.test(addon.manifest.version)) return undefined

  const legacyLatest = id ? latestVersions[id] : undefined
  if (legacyLatest && /[-+]/.test(legacyLatest)) return undefined
  return legacyLatest
}

/**
 * Checks if a version string is strictly newer than the current version.
 * Handles 'v' prefixes, varying segment lengths, and basic semver flags.
 */
export function isNewerVersion(current?: string, latest?: string): boolean {
  if (!latest || !current) return false
  if (latest === current) return false
  // 0.0.0 is the placeholder version: an unknown install is not an outdated one.
  if (current.replace(/^v/i, '') === '0.0.0') return false

  const parseVersion = (v: string) => {
    const lower = v.toLowerCase().replace(/^v/, '')
    const [base, buildPart] = lower.split('+')

    const cleanBase = base.split('-')[0]
    const parts = cleanBase.split('.').map(Number)

    let buildNum = 0
    if (buildPart && buildPart.startsWith('build.')) {
      buildNum = parseInt(buildPart.split('.')[1]) || 0
    }

    return { parts, buildNum }
  }

  const c = parseVersion(current)
  const l = parseVersion(latest)

  const maxLength = Math.max(c.parts.length, l.parts.length)

  for (let i = 0; i < maxLength; i++) {
    const cPart = c.parts[i] || 0
    const lPart = l.parts[i] || 0
    if (lPart > cPart) return true
    if (lPart < cPart) return false
  }

  if (l.buildNum > c.buildNum) return true

  return false
}

const normalizeIdentityText = (value: string | undefined) => (value || '').toLowerCase().replace(NON_ALPHANUMERIC_REGEX, '')

export function hasFallbackAddonName(addon: Pick<AddonDescriptor, 'transportUrl' | 'manifest'>): boolean {
  const manifestName = addon.manifest?.name
  if (!manifestName || manifestName === 'Unknown Addon') return true

  const hostFallback = getHostnameIdentifier(addon.transportUrl)
  const normalizedName = normalizeIdentityText(manifestName)
  const normalizedHostFallback = normalizeIdentityText(hostFallback)
  return Boolean(normalizedName && normalizedName === normalizedHostFallback)
}

export function hasFallbackAddonIdentity(addon: Pick<AddonDescriptor, 'transportUrl' | 'manifest'>): boolean {
  if (hasFallbackAddonName(addon)) return true

  const hostFallback = getHostnameIdentifier(addon.transportUrl)
  const normalizedHostFallback = normalizeIdentityText(hostFallback)

  const description = addon.manifest?.description || ''
  return description.startsWith('Addon from ') && normalizeIdentityText(description).includes(normalizedHostFallback)
}

/**
 * Helper: Merge remote addons with local addons, preserving order and flags.
 * Source of Truth: Remote presence determines "enabled" status, but local flags and metadata are preserved.
 *
 * Destination policy: both rows' policies combine via `mergeDestinationsPolicy` - LWW
 * on the policy revision with a deterministic content tie - so a deliberate clear on
 * one device propagates, while an absent remote side (platform reads, pre-revision
 * rows) still has no authority to touch local policy. `keepMissingLocalUrls` is the E4
 * read-side protection: URLs listed there survive even when `keepMissingLocal` is false
 * (their absence from the source is EXPECTED - the row is deliberately excluded from
 * that source).
 *
 * `keepLocalFlags` is the hub-authoritative flag mode: for matched rows the
 * local (hub) flags win outright and `enabled` follows the local state
 * regardless of the manifest freshness grace period. Every read fold
 * (mergeRemoteIntoHub) and the deploy/Cinemeta folds pass it; rows discovered
 * only on the platform still arrive with the platform's flag.
 */

const officialFlag = (official: boolean | undefined) => (official === undefined ? {} : { official })

export function mergeAddons(localAddons: AddonDescriptor[], remoteAddons: AddonDescriptor[], options: { keepMissingLocal?: boolean; keepMissingLocalUrls?: Set<string>; instanceMatch?: 'adopt-remote-url' | 'keep-local-url'; keepLocalFlags?: boolean } = {}) {
  trace('merge', 'enter', { local: localAddons.length, remote: remoteAddons.length, keepMissingLocal: !!options.keepMissingLocal })
  let merged = 0, netNew = 0, keptMissingLocal = 0, keptSpecial = 0, dropped = 0, instanceMatched = 0
  const remoteAddonMap = new Map<string, AddonDescriptor>()

  remoteAddons.forEach((a) => {
    const norm = normalizeAddonUrl(a.transportUrl)
    if (!remoteAddonMap.has(norm)) remoteAddonMap.set(norm, a)
  })

  const instanceClaims = options.instanceMatch
    ? claimInstanceRemotes(localAddons, remoteAddons)
    : new Map<AddonDescriptor, AddonDescriptor>()

  const processedRemoteNormUrls = new Set<string>()
  const finalAddons: AddonDescriptor[] = []

  const now = Date.now()
  const MANIFEST_GRACE_PERIOD = 10 * 60 * 1000 // 10 minutes

  localAddons.forEach((localAddon) => {
    const normLocal = normalizeAddonUrl(localAddon.transportUrl)

    const remoteAddon = remoteAddonMap.get(normLocal)
    const instanceRemote = remoteAddon ? undefined : instanceClaims.get(localAddon)

    // Skew-bounded recency: stamps beyond +5min in the future (or non-finite/junk)
    // never pin the local manifest forever; honest recent stamps keep grace.
    const lu = Number(localAddon.metadata?.lastUpdated)
    const isRecentLocalChange = Number.isFinite(lu) && lu > 0 && lu <= now + 5 * 60 * 1000 && now - lu < MANIFEST_GRACE_PERIOD

    if (remoteAddon || instanceRemote) {
      const matchedRemote = remoteAddon || instanceRemote!
      const isSubstantial = (addon: AddonDescriptor | undefined) => {
        const m = addon?.manifest;
        if (!addon || !m || !m.name || m.name === 'Unknown Addon' || hasFallbackAddonName(addon)) return false;
        const v = (m.version || '').replace(/^v/, '');
        const hasResources = Array.isArray(m.resources) && m.resources.length > 0;
        return v !== '0.0.0' && v !== '' && hasResources;
      };

      const remoteManifest = matchedRemote.manifest;
      const localManifest = localAddon.manifest;
      const useLocalManifest = (isSubstantial(localAddon) && !isSubstantial(matchedRemote)) || isRecentLocalChange;

      let mergedMetadata = localAddon.metadata
        ? { ...localAddon.metadata }
        : (matchedRemote.metadata ? { ...matchedRemote.metadata } : undefined)

      if (!useLocalManifest && localManifest && remoteManifest) {
        const localIsFallback = hasFallbackAddonName({ transportUrl: localAddon.transportUrl, manifest: localManifest })
        if (localManifest.name && localManifest.name !== remoteManifest.name && !mergedMetadata?.customName && !localIsFallback) {
          mergedMetadata = { ...(mergedMetadata || {}), customName: localManifest.name }
        }
        if (localManifest.description && localManifest.description !== remoteManifest.description && !mergedMetadata?.customDescription) {
          mergedMetadata = { ...(mergedMetadata || {}), customDescription: localManifest.description }
        }
        if (localManifest.logo && localManifest.logo !== remoteManifest.logo && !mergedMetadata?.customLogo) {
          mergedMetadata = { ...(mergedMetadata || {}), customLogo: localManifest.logo }
        }
      }

      if (mergedMetadata?.customName) {
        const hostName = getHostnameIdentifier(localAddon.transportUrl)
        if (hostName && mergedMetadata.customName === hostName) {
          const { customName: _cn, ...rest } = mergedMetadata
          mergedMetadata = rest
        }
      }

      let finalManifest = useLocalManifest ? localManifest : remoteManifest;
      if (isPlaceholderManifest(finalManifest)) {
        const alternate = finalManifest === localManifest ? remoteManifest : localManifest
        if (!isPlaceholderManifest(alternate)) finalManifest = alternate
      }

      finalAddons.push({
        ...matchedRemote,
        // Instance matches carry a config-URL change: adopt the remote URL when
        // the remote is the newer state (sync fold, install, deploy), keep the
        // local one when local is authoritative (hub read).
        transportUrl: instanceRemote
          ? (options.instanceMatch === 'keep-local-url' ? localAddon.transportUrl : instanceRemote.transportUrl)
          : localAddon.transportUrl,
        manifest: finalManifest,
        flags: options.keepLocalFlags
          ? {
              ...matchedRemote.flags,
              ...localAddon.flags,
              enabled: localAddon.flags?.enabled !== false,
            }
          : {
              ...matchedRemote.flags,
              // Only an explicitly-defined local protected flag wins; an absent one
              // must not erase the remote's protected:true with undefined.
              ...(localAddon.flags?.protected !== undefined ? { protected: localAddon.flags.protected } : {}),
              ...officialFlag(matchedRemote.flags?.official ?? localAddon.flags?.official),
              enabled: isRecentLocalChange ? (localAddon.flags?.enabled !== false) : (matchedRemote.flags?.enabled !== false),
            },
        metadata: mergedMetadata,
        catalogOverrides: localAddon.catalogOverrides,
        note: localAddon.note,
        // Destination policy: LWW merge on the policy revision (see
        // mergeDestinationsPolicy) - stale sides lose, deliberate clears propagate.
        destinations: mergeDestinationsPolicy(localAddon.destinations, matchedRemote.destinations),
      })

      processedRemoteNormUrls.add(normalizeAddonUrl(matchedRemote.transportUrl))
      processedRemoteNormUrls.add(normLocal)
      if (instanceRemote) instanceMatched++
      else merged++
    } else {
      const hasCustomizations = localAddon.metadata?.customName || localAddon.metadata?.customLogo || localAddon.metadata?.customDescription;
      // Protected/official rows are shielded everywhere else (pushes, destination policy);
      // a merge that drops missing locals must not quietly drop them from the hub either.
      const isShielded = localAddon.flags?.protected || localAddon.flags?.official;
      const hasNote = Boolean(localAddon.note?.trim());

      if (localAddon.flags?.enabled === false) {
        finalAddons.push({ ...localAddon })
        keptSpecial++
      } else if (isRecentLocalChange || hasCustomizations || isShielded || hasNote) {
        finalAddons.push({ ...localAddon })
        keptSpecial++
      } else if (options.keepMissingLocal || options.keepMissingLocalUrls?.has(normLocal)) {
        finalAddons.push({ ...localAddon })
        keptMissingLocal++
      } else {
        dropped++
      }
    }
  })

  remoteAddons.forEach((remoteAddon) => {
    const normRemote = normalizeAddonUrl(remoteAddon.transportUrl)

    const alreadyProcessed = processedRemoteNormUrls.has(normRemote)

    if (!alreadyProcessed) {
      const remoteFlags = (remoteAddon.flags && typeof remoteAddon.flags === 'object' && !Array.isArray(remoteAddon.flags)) ? remoteAddon.flags : {}
      finalAddons.push({
        ...remoteAddon,
        flags: { ...remoteFlags, enabled: typeof remoteFlags.enabled === 'boolean' ? remoteFlags.enabled : true },
      })
      netNew++
    }
  })

  // A stale platform read can contain the same URL more than once. The merge
  // maps remote rows by URL, but local rows are intentionally walked in order;
  // without this final boundary the duplicate local rows would survive every
  // sync and make the next reorder appear to revert. Keep the first position
  // (the user's ordering) and the last merged descriptor (the freshest fields).
  const seen = new Map<string, number>()
  const deduped: AddonDescriptor[] = []
  finalAddons.forEach((addon) => {
    const key = normalizeAddonUrl(addon.transportUrl)
    if (!key) {
      deduped.push(addon)
      return
    }
    const existing = seen.get(key)
    if (existing === undefined) {
      seen.set(key, deduped.length)
      deduped.push(addon)
      return
    }
    const mergedFlags = { ...(deduped[existing].flags || {}), ...(addon.flags || {}) }
    const mergedMetadata = { ...(deduped[existing].metadata || {}), ...(addon.metadata || {}) }
    deduped[existing] = {
      ...deduped[existing],
      ...addon,
      transportUrl: addon.transportUrl || deduped[existing].transportUrl,
      flags: Object.keys(mergedFlags).length > 0 ? mergedFlags : undefined,
      metadata: Object.keys(mergedMetadata).length > 0 ? mergedMetadata : undefined,
      catalogOverrides: addon.catalogOverrides || deduped[existing].catalogOverrides,
      note: addon.note ?? deduped[existing].note,
      destinations: mergeDestinationsPolicy(deduped[existing].destinations, addon.destinations),
    }
  })
  trace('merge', 'result', { local: localAddons.length, remote: remoteAddons.length, out: deduped.length, merged, netNew, keptMissingLocal, keptSpecial, dropped, instanceMatched })
  return deduped
}

export const ACCOUNT_COLORS = [
  '#3b82f6', // blue
  '#a855f7', // purple
  '#22c55e', // green
  '#f59e0b', // amber
  '#f43f5e', // rose
  '#06b2d2', // cyan
  '#f97316', // orange
  '#ec4899', // pink
  '#8b5cf6', // violet
  '#10b981', // emerald
]

export function getTimeAgo(date: Date): string {
  const seconds = Math.floor((new Date().getTime() - date.getTime()) / 1000)

  // Future or clock-skewed dates, and the first few seconds, read as now.
  if (!Number.isFinite(seconds) || seconds < 5) return 'just now'
  if (seconds < 60) return `${seconds}s ago`

  let interval = seconds / 31536000
  if (interval >= 1) {
    return Math.floor(interval) + 'y ago'
  }
  interval = seconds / 2592000
  if (interval >= 1) {
    return Math.floor(interval) + 'mo ago'
  }
  interval = seconds / 86400
  if (interval >= 1) {
    return Math.floor(interval) + 'd ago'
  }
  interval = seconds / 3600
  if (interval >= 1) {
    return Math.floor(interval) + 'h ago'
  }
  return Math.floor(seconds / 60) + 'm ago'
}

export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

export function safeHref(url: string): string {
  try {
    const u = new URL(url)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '#'
    return url
  } catch { return '#' }
}

// The old /\[\[([^\]]+)\]\]/g and /\[(.+?)\]\((.+?)\)/g scans are quadratic on
// unclosed input; these scanners accept exactly the same language in one pass.
function replaceWikilinks(html: string, render: (title: string) => string): string {
  let out = ''
  let last = 0
  let i = 0
  while (i < html.length) {
    const open = html.indexOf('[[', i)
    if (open < 0) break
    const close = html.indexOf(']]', open + 2)
    if (close < 0) break
    const inner = html.slice(open + 2, close)
    const bad = inner.indexOf(']')
    if (bad >= 0) { i = open + 2 + bad + 1; continue }
    if (inner.length === 0) { i = open + 2; continue }
    out += html.slice(last, open) + render(inner)
    last = close + 2
    i = close + 2
  }
  return out + html.slice(last)
}

function replaceMarkdownLinks(html: string, render: (text: string, url: string) => string): string {
  // A match can never cross a line terminator (the regex's "." excludes them), so
  // each newline-free segment is independent and can be scanned exactly.
  return html.split(/(\r\n|[\r\n\u2028\u2029])/).map((part, index) => index % 2 === 0 ? replaceMarkdownLinksLine(part, render) : part).join('')
}

function replaceMarkdownLinksLine(html: string, render: (text: string, url: string) => string): string {
  let out = ''
  let last = 0
  let i = 0
  // Both cursors only move forward, so the whole scan stays linear.
  let midPos = -1, midFrom = 0, midDone = false
  let closePos = -1, closeFrom = 0, closeDone = false
  const nextMid = (from: number): number => {
    if (midDone) return -1
    if (midPos < from) {
      const base = Math.max(from, midFrom)
      midPos = html.indexOf('](', base)
      midFrom = base
      if (midPos < 0) { midDone = true; return -1 }
    }
    return midPos
  }
  const nextClose = (from: number): number => {
    if (closeDone) return -1
    if (closePos < from) {
      const base = Math.max(from, closeFrom)
      closePos = html.indexOf(')', base)
      closeFrom = base
      if (closePos < 0) { closeDone = true; return -1 }
    }
    return closePos
  }
  while (i < html.length) {
    const open = html.indexOf('[', i)
    if (open < 0) break
    // (.+?) needs one char, then the first '](', then the first ')'.
    const mid = nextMid(open + 2)
    if (mid < 0) break
    const close = nextClose(mid + 3)
    if (close < 0) break
    out += html.slice(last, open) + render(html.slice(open + 1, mid), html.slice(mid + 2, close))
    last = close + 1
    i = close + 1
  }
  return out + html.slice(last)
}

export function inlineFormat(text: string, options?: { wikilinks?: boolean }): string {
  let html = escapeHtml(text)
  const spans: string[] = []
  let sentinel = ''
  if (options?.wikilinks !== false) {
    // Placeholder-protect wikilinks: render each to an inert token first so the
    // emphasis/code/link passes below cannot rewrite inside data-wikilink="…".
    // The sentinel is grown until absent from the (already escaped) input, so
    // note content can never forge a token. Tokens contain no markdown chars.
    sentinel = '\uE000aiom-wiki-'
    while (html.includes(sentinel)) sentinel += '\uE000'
    html = replaceWikilinks(html, (title) => {
      const safeTitle = title.replace(/"/g, '&quot;')
      spans.push(`<span class="text-primary underline underline-offset-2 decoration-primary/40 hover:decoration-primary cursor-pointer" data-wikilink="${safeTitle}">${title}</span>`)
      return `${sentinel}${spans.length - 1}\uE000`
    })
  }
  html = html.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
  html = html.replace(/\*(.+?)\*/g, '<em>$1</em>')
  html = html.replace(/~~(.+?)~~/g, '<del>$1</del>')
  html = html.replace(/`(.+?)`/g, '<code class="bg-destructive/10 text-destructive border border-destructive/15 px-1 py-0.5 rounded text-[0.8em] font-mono">$1</code>')
  html = replaceMarkdownLinks(html, (t, url) => `<a href="${safeHref(url)}" class="text-primary underline underline-offset-2 hover:opacity-80" target="_blank" rel="noopener noreferrer">${t}</a>`)
  if (spans.length) {
    const pattern = `${sentinel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\d+)\uE000`
    // Function replacer is mandatory: titles may contain $&/$$ which a string
    // replacement would reinterpret.
    html = html.replace(new RegExp(pattern, 'g'), (m, idx: string) => spans[Number(idx)] ?? m)
  }
  return html
}

export function formatStaleAgo(ts: number): string {
    if (!Number.isFinite(ts) || ts <= 0) return 'just now'
    const diff = Date.now() - ts
    const mins = Math.floor(diff / 60000)
    if (mins < 1) return 'just now'
    if (mins < 60) return `${mins}m ago`
    const hours = Math.floor(mins / 60)
    if (hours < 24) return `${hours}h ago`
    const days = Math.floor(hours / 24)
    return `${days}d ago`
}

const IMDB_TMDB_CACHE_KEY = 'aiomanager-imdb-tmdb-cache'
const IMDB_TMDB_CACHE_TS_KEY = 'aiomanager-imdb-tmdb-cache-ts'
const IMDB_TMDB_CACHE_TTL = 7 * 24 * 60 * 60 * 1000

export function loadImdbTmdbCache(): Record<string, string> {
    try {
        const ts = Number(localStorage.getItem(IMDB_TMDB_CACHE_TS_KEY) || 0)
        if (ts && Date.now() - ts > IMDB_TMDB_CACHE_TTL) {
            localStorage.removeItem(IMDB_TMDB_CACHE_KEY)
            localStorage.removeItem(IMDB_TMDB_CACHE_TS_KEY)
            return {}
        }
        return JSON.parse(localStorage.getItem(IMDB_TMDB_CACHE_KEY) || '{}') as Record<string, string>
    } catch {
        return {}
    }
}

export function saveImdbTmdbCache(cache: Record<string, string>): void {
    try {
        localStorage.setItem(IMDB_TMDB_CACHE_KEY, JSON.stringify(cache))
        localStorage.setItem(IMDB_TMDB_CACHE_TS_KEY, String(Date.now()))
    } catch {}
}

const IMDB_TMDB_UNRESOLVED_KEY = 'aiomanager-imdb-tmdb-unresolved'
export const IMDB_UNRESOLVED_RETRY_MS = 60 * 60 * 1000
const IMDB_UNRESOLVED_TTL_MS = 24 * 60 * 60 * 1000

// Negative resolution cache: imdb ids whose TMDB find came back empty. Kept as a parallel
// map (imdbId -> timestamp) so the positive cache shape stays untouched for other consumers.
export function loadUnresolvedImdbIds(): Record<string, number> {
    try {
        const raw = JSON.parse(localStorage.getItem(IMDB_TMDB_UNRESOLVED_KEY) || '{}') as Record<string, unknown>
        const now = Date.now()
        const out: Record<string, number> = {}
        for (const [id, ts] of Object.entries(raw)) {
            const t = Number(ts)
            if (Number.isFinite(t) && now - t < IMDB_UNRESOLVED_TTL_MS) out[id] = t
        }
        return out
    } catch {
        return {}
    }
}

export function saveUnresolvedImdbIds(unresolved: Record<string, number>): void {
    try {
        localStorage.setItem(IMDB_TMDB_UNRESOLVED_KEY, JSON.stringify(unresolved))
    } catch {}
}

export function formatHoursAsDays(hours: number): string {
    const safe = Number.isFinite(hours) && hours > 0 ? hours : 0
    const whole = Math.floor(safe / 24)
    const rest = safe % 24
    if (whole === 0) return `${rest}h`
    if (rest === 0) return `${whole}d`
    return `${whole}d ${rest}h`
}

export function normalizeForSearch(s: string): string {
    return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
}
