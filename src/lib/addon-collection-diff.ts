import { normalizeAddonUrl } from './utils.ts'
import type { AddonDescriptor } from '@/types/addon'

export type AddonCollectionDiffAction = 'install' | 'remove' | 'update'

export interface AddonCollectionDiffRow {
  key: string
  name: string
  logo?: string
  action: AddonCollectionDiffAction
  transportUrl: string
  metadata?: AddonDescriptor['metadata']
}

export interface AddonCollectionDiff {
  installs: number
  removals: number
  updates: number
  unchanged: number
  orderChanged: boolean
  hasChanges: boolean
  previewRows: AddonCollectionDiffRow[]
  unchangedRows: Array<Omit<AddonCollectionDiffRow, 'action'>>
}

function getAddonCollectionKey(addon: AddonDescriptor) {
  return normalizeAddonUrl(addon.transportUrl)
}

function getStableAddonMetadata(metadata: AddonDescriptor['metadata']) {
  if (!metadata) return null

  const stableMetadata = {
    customName: metadata.customName,
    customLogo: metadata.customLogo,
    customDescription: metadata.customDescription,
    cinemetaConfig: metadata.cinemetaConfig,
  }

  return Object.values(stableMetadata).some(value => value !== undefined)
    ? stableMetadata
    : null
}

function getStableAddonFingerprint(addon: AddonDescriptor) {
  return JSON.stringify({
    transportUrl: getAddonCollectionKey(addon),
    manifest: {
      id: addon.manifest.id,
      name: addon.manifest.name,
      version: addon.manifest.version,
    },
    flags: addon.flags || null,
    metadata: getStableAddonMetadata(addon.metadata),
    catalogOverrides: addon.catalogOverrides || null,
    note: addon.note || null,
  })
}

function getAddonCollectionDisplayName(addon: AddonDescriptor) {
  return addon.metadata?.customName || addon.manifest.name || addon.manifest.id || 'Unknown addon'
}

function getAddonCollectionLogo(addon: AddonDescriptor) {
  return addon.metadata?.customLogo || addon.manifest.logo
}

function hasOrderChanged(currentAddons: AddonDescriptor[], targetAddons: AddonDescriptor[]) {
  if (currentAddons.length !== targetAddons.length) return false

  return currentAddons.some((addon, index) => (
    getAddonCollectionKey(addon) !== getAddonCollectionKey(targetAddons[index])
  ))
}

export function buildAddonCollectionDiff(
  currentAddons: AddonDescriptor[],
  targetAddons: AddonDescriptor[],
  options?: { fullRows?: boolean },
): AddonCollectionDiff {
  const currentByUrl = new Map(currentAddons.map(addon => [getAddonCollectionKey(addon), addon]))
  const targetByUrl = new Map(targetAddons.map(addon => [getAddonCollectionKey(addon), addon]))
  const previewRows: AddonCollectionDiff['previewRows'] = []
  const unchangedRows: AddonCollectionDiff['unchangedRows'] = []
  let installs = 0
  let removals = 0
  let updates = 0
  let unchanged = 0

  targetByUrl.forEach((targetAddon, key) => {
    const currentAddon = currentByUrl.get(key)
    if (!currentAddon) {
      installs += 1
      previewRows.push({
        key,
        name: getAddonCollectionDisplayName(targetAddon),
        logo: getAddonCollectionLogo(targetAddon),
        action: 'install',
        transportUrl: targetAddon.transportUrl,
        metadata: targetAddon.metadata,
      })
      return
    }

    if (getStableAddonFingerprint(currentAddon) !== getStableAddonFingerprint(targetAddon)) {
      updates += 1
      previewRows.push({
        key,
        name: getAddonCollectionDisplayName(targetAddon),
        logo: getAddonCollectionLogo(targetAddon),
        action: 'update',
        transportUrl: targetAddon.transportUrl,
        metadata: targetAddon.metadata,
      })
      return
    }

    unchanged += 1
    unchangedRows.push({
      key,
      name: getAddonCollectionDisplayName(targetAddon),
      logo: getAddonCollectionLogo(targetAddon),
      transportUrl: targetAddon.transportUrl,
      metadata: targetAddon.metadata,
    })
  })

  currentByUrl.forEach((currentAddon, key) => {
    if (targetByUrl.has(key)) return
    removals += 1
    previewRows.push({
      key,
      name: getAddonCollectionDisplayName(currentAddon),
      logo: getAddonCollectionLogo(currentAddon),
      action: 'remove',
      transportUrl: currentAddon.transportUrl,
      metadata: currentAddon.metadata,
    })
  })

  const orderChanged = installs === 0 && removals === 0 && hasOrderChanged(currentAddons, targetAddons)
  const hasChanges = installs > 0 || removals > 0 || updates > 0 || orderChanged

  return {
    installs,
    removals,
    updates,
    unchanged,
    orderChanged,
    hasChanges,
    previewRows: options?.fullRows ? previewRows : previewRows.slice(0, 6),
    unchangedRows,
  }
}

export interface AccountAddonDiff {
  onlyInA: AddonCollectionDiffRow[]
  onlyInB: AddonCollectionDiffRow[]
  different: AddonCollectionDiffRow[]
  inBoth: AddonCollectionDiff['unchangedRows']
  orderChanged: boolean
  hasChanges: boolean
}

// Uncapped A-to-B view over the shared diff engine (no 6-row preview slice).
export function buildAccountAddonDiff(addonsA: AddonDescriptor[], addonsB: AddonDescriptor[]): AccountAddonDiff {
  const diff = buildAddonCollectionDiff(addonsA, addonsB, { fullRows: true })
  return {
    onlyInA: diff.previewRows.filter(row => row.action === 'remove'),
    onlyInB: diff.previewRows.filter(row => row.action === 'install'),
    different: diff.previewRows.filter(row => row.action === 'update'),
    inBoth: diff.unchangedRows,
    orderChanged: diff.orderChanged,
    hasChanges: diff.hasChanges,
  }
}
