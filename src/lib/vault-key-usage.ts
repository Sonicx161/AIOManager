import { parseAIOStreamsUrl } from './aiostreams-url.ts'

export interface VaultKeyUsageKey {
  provider: string
  serverUrl?: string
  addonUuid?: string
}

export interface VaultKeyUsageAddon {
  transportUrl?: string
  manifest?: { name?: string; id?: string }
  metadata?: { customName?: string }
}

export interface VaultKeyUsageAccount {
  id: string
  name: string
  addons?: VaultKeyUsageAddon[]
  profiles?: Array<{ id: string; name: string; addons?: VaultKeyUsageAddon[] }>
}

export interface VaultKeyUsageSavedAddon {
  id: string
  name: string
  installUrl?: string
}

export interface VaultKeyAccountUse {
  accountId: string
  accountName: string
  addonName: string
  profileName?: string
  serverOnly?: boolean
}

export interface VaultKeySavedUse {
  savedAddonId: string
  addonName: string
  serverOnly?: boolean
}

export interface VaultKeyUsage {
  linked: boolean
  accounts: VaultKeyAccountUse[]
  savedAddons: VaultKeySavedUse[]
}

function parseAIOMetadata(transportUrl: string): { baseUrl: string; uuid: string } | null {
  if (!transportUrl) return null
  const match = transportUrl.match(/^(https?:\/\/.+?)\/stremio\/([^/]+)\//i)
  if (!match) return null
  try {
    return { baseUrl: match[1], uuid: decodeURIComponent(match[2]) }
  } catch {
    return { baseUrl: match[1], uuid: match[2] }
  }
}

function normalizeBase(value: string): string {
  const trimmed = (value || '').trim()
  if (!trimmed) return ''
  try {
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
    const url = new URL(withScheme)
    const keepPort = url.port && url.port !== '80' && url.port !== '443' ? `:${url.port}` : ''
    const path = url.pathname.replace(/\/+$/, '')
    return `https://${url.hostname.toLowerCase()}${keepPort}${path}`
  } catch {
    return trimmed.replace(/\/+$/, '').replace(/^http:\/\//i, 'https://').replace(/:(?:80|443)(?=[/?#]|$)/, '').toLowerCase()
  }
}

function sameBase(a: string, b: string): boolean {
  const left = normalizeBase(a)
  return left !== '' && left === normalizeBase(b)
}

function keyMatchesUrl(key: VaultKeyUsageKey, url: string): boolean {
  if (!url || (!key.serverUrl && !key.addonUuid)) return false
  const parsed = key.provider === 'aiometadata' ? parseAIOMetadata(url) : parseAIOStreamsUrl(url)
  if (!parsed) return false
  if (key.serverUrl && !sameBase(key.serverUrl, parsed.baseUrl)) return false
  if (key.addonUuid && key.addonUuid !== parsed.uuid) return false
  return true
}

function addonDisplayName(addon: VaultKeyUsageAddon): string {
  return addon.metadata?.customName || addon.manifest?.name || 'Addon'
}

// Reverse lookup: strict on uuid when present; serverUrl-only matches are
// flagged serverOnly so the UI never claims a specific instance.
export function findVaultKeyUsage(
  key: VaultKeyUsageKey,
  accounts: readonly VaultKeyUsageAccount[],
  savedAddons: readonly VaultKeyUsageSavedAddon[],
): VaultKeyUsage {
  const linked = Boolean(key.serverUrl || key.addonUuid)
  const serverOnly = Boolean(key.serverUrl && !key.addonUuid)
  const accountUses: VaultKeyAccountUse[] = []
  const seen = new Set<string>()

  const consider = (account: VaultKeyUsageAccount, addon: VaultKeyUsageAddon, profileName?: string) => {
    const url = addon.transportUrl || ''
    if (!url || !keyMatchesUrl(key, url)) return
    const dedupe = `${account.id}|${profileName || ''}|${url}`
    if (seen.has(dedupe)) return
    seen.add(dedupe)
    accountUses.push({
      accountId: account.id,
      accountName: account.name,
      addonName: addonDisplayName(addon),
      ...(profileName ? { profileName } : {}),
      ...(serverOnly ? { serverOnly: true } : {}),
    })
  }

  for (const account of accounts) {
    for (const addon of account.addons ?? []) consider(account, addon)
    for (const profile of account.profiles ?? []) {
      for (const addon of profile.addons ?? []) consider(account, addon, profile.name)
    }
  }

  const savedUses: VaultKeySavedUse[] = []
  for (const saved of savedAddons) {
    if (keyMatchesUrl(key, saved.installUrl || '')) {
      savedUses.push({ savedAddonId: saved.id, addonName: saved.name, ...(serverOnly ? { serverOnly: true } : {}) })
    }
  }

  accountUses.sort((a, b) => a.accountName.localeCompare(b.accountName) || a.addonName.localeCompare(b.addonName))
  savedUses.sort((a, b) => a.addonName.localeCompare(b.addonName))
  return { linked, accounts: accountUses, savedAddons: savedUses }
}
