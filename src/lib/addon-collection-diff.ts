import { normalizeAddonUrl } from './utils.ts'
import { normalizeDestinations } from './addon-destinations.ts'
import { dedupeAddonsByUrl } from './addon-dedupe.ts'
import { stableStringify } from './stable-stringify.ts'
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
  // Membership projection only: a `{ revision }`-only tombstone and absent
  // policy are behaviourally identical, so both project to null (no phantom
  // write); platform casing never affects membership either.
  const destinations = normalizeDestinations(addon.destinations)
  const destinationProjection = destinations && (destinations.excludedPlatforms || destinations.excludedConnections)
    ? {
        excludedPlatforms: (destinations.excludedPlatforms || []).map(p => p.toLowerCase()).sort(),
        excludedConnections: destinations.excludedConnections || [],
      }
    : null
  return stableStringify({
    transportUrl: getAddonCollectionKey(addon),
    manifest: {
      id: addon.manifest.id,
      name: addon.manifest.name,
      version: addon.manifest.version,
      logo: addon.manifest.logo || null,
    },
    flags: addon.flags || null,
    metadata: getStableAddonMetadata(addon.metadata),
    catalogOverrides: addon.catalogOverrides || null,
    note: addon.note || null,
    syncToLibrary: addon.syncToLibrary ?? false,
    destinations: destinationProjection,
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
  // Duplicates are one merged row, per dedupe semantics (the collection-write
  // doctrine): preview rows stay key-unique and multiplicity alone is no diff.
  const dedupedCurrent = dedupeAddonsByUrl(currentAddons)
  const dedupedTarget = dedupeAddonsByUrl(targetAddons)
  const currentByUrl = new Map(dedupedCurrent.map(addon => [getAddonCollectionKey(addon), addon]))
  const targetByUrl = new Map(dedupedTarget.map(addon => [getAddonCollectionKey(addon), addon]))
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

  const orderChanged = installs === 0 && removals === 0 && hasOrderChanged(dedupedCurrent, dedupedTarget)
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
