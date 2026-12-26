import { stripManifestSuffix } from './addon-url.ts'

export interface AddonDuplicateSaved {
  id: string
  name: string
  installUrl: string
  profileId?: string
}

export interface AddonDuplicateAddon {
  transportUrl?: string
  manifest?: { name?: string }
  metadata?: { customName?: string }
}

export interface AddonDuplicateAccount {
  id: string
  name: string
  addons?: AddonDuplicateAddon[]
  profiles?: Array<{ id: string; name: string; addons?: AddonDuplicateAddon[] }>
}

export interface AddonDuplicateOptions {
  savedAddons: readonly AddonDuplicateSaved[]
  accounts: readonly AddonDuplicateAccount[]
  profileNames?: Record<string, string>
  currentLibraryProfileId?: string | null
}

export type AddonDuplicateHit =
  | { kind: 'saved'; id: string; name: string; profileName?: string }
  | { kind: 'account'; accountId: string; accountName: string; profileName?: string; addonName?: string }

export function formatAddonDuplicateHit(hit: AddonDuplicateHit): string {
  if (hit.kind === 'saved') {
    return hit.profileName ? `Already saved in Library (${hit.profileName})` : 'Already saved in Library'
  }
  if (hit.profileName) {
    return `Already installed in "${hit.profileName}" on ${hit.accountName}`
  }
  return `Already installed on ${hit.accountName}`
}

// Canonical key: scheme and host case folded, manifest suffix and trailing
// slashes stripped, but every query param preserved so keys never collide.
function canonicalDuplicateKey(url: string): string {
  const trimmed = (url || '').trim()
  if (!trimmed) return ''
  const withScheme = /^(?:https?|stremio):\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
  const httpsUrl = withScheme.replace(/^stremio:\/\//i, 'https://').replace(/^http:\/\//i, 'https://')
  try {
    const parsed = new URL(httpsUrl)
    const port = parsed.port && parsed.port !== '443' ? `:${parsed.port}` : ''
    const path = stripManifestSuffix(parsed.pathname.replace(/\/+$/, ''))
    const params = [...parsed.searchParams.entries()].sort((a, b) =>
      a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1)
    const query = params.length > 0 ? `?${new URLSearchParams(params).toString()}` : ''
    return `https://${parsed.hostname.toLowerCase()}${port}${path}${query}`
  } catch {
    return stripManifestSuffix(httpsUrl.replace(/\/+$/, '')).toLowerCase()
  }
}

// Pre-flight URL match only: canonical normalization, no manifest fetch.
export function findAddonDuplicates(url: string, options: AddonDuplicateOptions): AddonDuplicateHit[] {
  const target = canonicalDuplicateKey(url)
  if (!target) return []
  const hits: AddonDuplicateHit[] = []
  const seen = new Set<string>()

  for (const saved of options.savedAddons) {
    if (options.currentLibraryProfileId && saved.profileId === options.currentLibraryProfileId) continue
    if (canonicalDuplicateKey(saved.installUrl || '') !== target) continue
    const key = `saved:${saved.id}`
    if (seen.has(key)) continue
    seen.add(key)
    const profileName = saved.profileId ? options.profileNames?.[saved.profileId] : undefined
    hits.push({ kind: 'saved', id: saved.id, name: saved.name, ...(profileName ? { profileName } : {}) })
  }

  const considerAccount = (account: AddonDuplicateAccount, addon: AddonDuplicateAddon, profileName?: string) => {
    if (!addon.transportUrl || canonicalDuplicateKey(addon.transportUrl) !== target) return
    const key = `account:${account.id}:${profileName || ''}:${addon.transportUrl}`
    if (seen.has(key)) return
    seen.add(key)
    hits.push({
      kind: 'account',
      accountId: account.id,
      accountName: account.name,
      ...(profileName ? { profileName } : {}),
      addonName: addon.metadata?.customName || addon.manifest?.name,
    })
  }

  for (const account of options.accounts) {
    for (const addon of account.addons ?? []) considerAccount(account, addon)
    for (const profile of account.profiles ?? []) {
      for (const addon of profile.addons ?? []) considerAccount(account, addon, profile.name)
    }
  }

  return hits
}
