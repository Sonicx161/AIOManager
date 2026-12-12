import { normalizeAddonUrlForMatch } from './addon-url.ts'
import { isSyncEligibleConnection } from '../types/connection.ts'
import type { AddonDescriptor } from '../types/addon.ts'
import type { Connection } from '../types/connection.ts'

interface ConflictRule {
  id: string
  accountId: string
  name?: string
  priorityChain: string[]
  connectionId?: string
  missingConnectionId?: string
  skipReason?: string | null
  platform?: string
  isActive?: boolean
}

interface ConnectionCandidate {
  id: string
  platform: string
  connectionType?: string
  enabled?: boolean
  capabilities?: string[]
}

interface ConnectionAccount {
  id: string
  authKey?: string
  connections?: ReadonlyArray<ConnectionCandidate>
}

export interface TakenRuleAddon {
  ruleId: string
  ruleName: string
  count: number
}

export interface RuleRebindTarget {
  connectionId: string
  platform: string
  label: string
}

export interface MissingRuleConnection {
  platform: string
  label: string
  signature: string
  /** Sync-eligible destinations the user can rebind this rule to (one = one-click, several = picker). */
  rebindTargets: RuleRebindTarget[]
}

const PLATFORM_LABELS: Record<string, string> = { stremio: 'Stremio', nuvio: 'Nuvio', realstream: 'RealStream', hydra: 'Hydra', aiostreams: 'AIOStreams', aiometadata: 'AIOMetadata' }
const platformLabel = (platform: string) => PLATFORM_LABELS[platform] || (platform ? platform[0].toUpperCase() + platform.slice(1) : 'Connection')

export const ruleDisplayName = (rule: Pick<ConflictRule, 'id' | 'name'>): string => rule.name || `Rule ${rule.id.slice(0, 8)}`

export function getTakenRuleAddons(accountId: string, rules: ReadonlyArray<ConflictRule>, _addons: ReadonlyArray<AddonDescriptor>, ownRuleId?: string): Map<string, TakenRuleAddon> {
  const taken = new Map<string, TakenRuleAddon>()
  for (const rule of rules) {
    if (rule.accountId !== accountId || rule.id === ownRuleId) continue
    const seen = new Set<string>()
    for (const raw of rule.priorityChain) {
      const url = normalizeAddonUrlForMatch(raw)
      if (!url || seen.has(url)) continue
      seen.add(url)
      const prior = taken.get(url)
      taken.set(url, prior ? { ...prior, count: prior.count + 1 } : { ruleId: rule.id, ruleName: ruleDisplayName(rule), count: 1 })
    }
  }
  return taken
}

export function findRuleOverlaps(rule: ConflictRule, rules: ReadonlyArray<ConflictRule>, addons: ReadonlyArray<AddonDescriptor>) {
  const taken = getTakenRuleAddons(rule.accountId, rules, addons, rule.id)
  return rule.priorityChain.flatMap(url => {
    const conflict = taken.get(normalizeAddonUrlForMatch(url))
    return conflict ? [{ url, ...conflict }] : []
  })
}

export function growsRuleOverlap(chain: ReadonlyArray<string>, original: ReadonlyArray<string>, taken: ReadonlyMap<string, TakenRuleAddon>): boolean {
  const existing = new Set(original.map(normalizeAddonUrlForMatch).filter(url => taken.has(url)))
  return chain.some(raw => {
    const url = normalizeAddonUrlForMatch(raw)
    return taken.has(url) && !existing.has(url)
  })
}

export function getRuleMissingConnection(rule: ConflictRule, account: ConnectionAccount | undefined): MissingRuleConnection | null {
  if (!account) return null
  const connections = account.connections || []
  const usable = connections.filter(connection => connection.enabled !== false && connection.connectionType !== 'hydra-inbound' && connection.platform !== 'jellyfin')
  // Only connections the rebind action (and the sync target resolver) would accept
  // may be offered: a disabled or non-addon login can never run the rule.
  const eligible = usable.filter(connection => isSyncEligibleConnection(connection as Connection))
  const boundConnection = rule.connectionId ? usable.find(connection => connection.id === rule.connectionId) : null
  const hasStremio = usable.some(connection => connection.platform === 'stremio' && (!connection.connectionType || connection.connectionType === 'native')) || !!account.authKey && account.authKey.length > 60
  const platforms = [...new Set(usable.map(connection => connection.platform))]
  // A live binding is the most truthful platform source; a legacy rule stamp is only a fallback.
  const platform = boundConnection?.platform || rule.platform || (!rule.connectionId ? (hasStremio && platforms.length === 0 ? 'stremio' : platforms.length === 1 ? platforms[0] : '') : '')
  const hasLogin = platform === 'stremio' ? hasStremio : platform ? usable.some(connection => connection.platform === platform) : hasStremio || usable.length > 0
  // An unbound rule is valid only when it resolves to exactly ONE destination. Two
  // logins on the same platform are ambiguous: the rule looks healthy but never syncs.
  const matching = platform === 'stremio' ? [] : platform ? eligible.filter(connection => connection.platform === platform) : eligible
  const unboundAvailable = platform === 'stremio'
    ? hasStremio
    : platform
      ? matching.length === 1
      : (hasStremio ? eligible.length === 0 : eligible.length === 1)
  const boundAvailable = rule.skipReason !== 'no_credentials' && !rule.missingConnectionId && (rule.connectionId ? !!boundConnection || (rule.connectionId === `${account.id}:stremio` && hasStremio) : unboundAvailable)
  if (hasLogin && boundAvailable) return null
  const rebindTargets = eligible
    .map(connection => ({ connectionId: connection.id, platform: connection.platform, label: platformLabel(connection.platform) }))
  const label = `${platformLabel(platform)} login ${rule.missingConnectionId || !hasLogin ? 'removed' : 'unavailable'}`
  return { platform, label, rebindTargets, signature: JSON.stringify([rule.id, rule.name || '', rule.connectionId || '', rule.missingConnectionId || '', platform, rule.isActive, rule.priorityChain, connections.map(connection => [connection.id, connection.platform, connection.connectionType || '', String(connection.enabled !== false)]).sort(([a], [b]) => a.localeCompare(b))]) }
}

export async function ruleAddonReference(url: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(normalizeAddonUrlForMatch(url)))
  return `ad_${Array.from(new Uint8Array(hash)).map(byte => byte.toString(16).padStart(2, '0')).join('').slice(0, 16)}`
}
