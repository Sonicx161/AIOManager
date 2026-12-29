import type { AddonManifest, CatalogOverrides } from '@/types/addon'
import type { SavedAddonManifestChangeSummary } from '@/types/saved-addon'
import { stableStringify } from './stable-stringify-seen.ts'
import { catalogRemovalKey, parseCatalogRemovalEntry } from './catalog-removal.ts'

interface PreservedCatalogOverrides {
  catalogOverrides?: CatalogOverrides
  preservedRemovedCatalogs: number
  remappedRemovedCatalogs: number
}

function normalizeText(value: unknown): string {
  if (typeof value === 'string') return value.trim().toLowerCase()
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value).trim().toLowerCase()
  return ''
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {}
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function getResourceKey(resource: unknown): string {
  if (typeof resource === 'string') return normalizeText(resource)
  if (resource && typeof resource === 'object') {
    const record = resource as Record<string, unknown>
    const name = normalizeText(record.name)
    if (name) return name
  }
  return stableStringify(resource)
}

function getCatalogKey(catalog: unknown): string {
  const record = asRecord(catalog)
  return `${normalizeText(record.type)}:${normalizeText(record.id)}`
}

function getCatalogSemanticKey(catalog: unknown): string | null {
  const record = asRecord(catalog)
  const extraNames = asArray(record.extra)
    .map(extra => normalizeText(asRecord(extra).name))
    .filter(Boolean)
    .sort()
    .join(',')
  const name = normalizeText(record.name)

  if (!name && !extraNames) return null

  return [
    normalizeText(record.type),
    name,
    extraNames,
  ].join(':')
}

function countDelta(previousKeys: Set<string>, nextKeys: Set<string>) {
  let added = 0
  let removed = 0

  for (const key of nextKeys) {
    if (!previousKeys.has(key)) added++
  }
  for (const key of previousKeys) {
    if (!nextKeys.has(key)) removed++
  }

  return { added, removed }
}

function catalogId(catalog: unknown): string {
  const id = asRecord(catalog).id
  return typeof id === 'string' ? id : ''
}

export function compareManifestShape(
  previousManifest: AddonManifest | undefined,
  nextManifest: AddonManifest | undefined
): SavedAddonManifestChangeSummary {
  const previousCatalogKeys = new Set(asArray(previousManifest?.catalogs).map(getCatalogKey))
  const nextCatalogKeys = new Set(asArray(nextManifest?.catalogs).map(getCatalogKey))
  const previousResourceKeys = new Set(asArray(previousManifest?.resources).map(getResourceKey))
  const nextResourceKeys = new Set(asArray(nextManifest?.resources).map(getResourceKey))

  const catalogDelta = countDelta(previousCatalogKeys, nextCatalogKeys)
  const resourceDelta = countDelta(previousResourceKeys, nextResourceKeys)

  return {
    catalogsAdded: catalogDelta.added,
    catalogsRemoved: catalogDelta.removed,
    resourcesAdded: resourceDelta.added,
    resourcesRemoved: resourceDelta.removed,
    hasManifestShapeChange:
      catalogDelta.added > 0 ||
      catalogDelta.removed > 0 ||
      resourceDelta.added > 0 ||
      resourceDelta.removed > 0,
  }
}

export function preserveCatalogOverridesAcrossManifestUpdate(
  previousManifest: AddonManifest | undefined,
  nextManifest: AddonManifest | undefined,
  previousOverrides: CatalogOverrides | undefined
): PreservedCatalogOverrides {
  const previousRemovedIds = Array.isArray(previousOverrides?.removed)
    ? previousOverrides.removed.filter((removedId): removedId is string => typeof removedId === 'string')
    : []
  if (previousRemovedIds.length === 0) {
    return {
      catalogOverrides: previousOverrides,
      preservedRemovedCatalogs: 0,
      remappedRemovedCatalogs: 0,
    }
  }

  const nextCatalogs = asArray(nextManifest?.catalogs).filter(Boolean)
  const nextKeys = new Set(nextCatalogs.map(catalog => catalogRemovalKey(asRecord(catalog))))
  const nextTypesById = new Map<string, Set<string>>()
  for (const catalog of nextCatalogs) {
    const id = catalogId(catalog)
    const types = nextTypesById.get(id)
    if (types) types.add(normalizeText(asRecord(catalog).type))
    else nextTypesById.set(id, new Set([normalizeText(asRecord(catalog).type)]))
  }
  // Typed keys that survive verbatim in the next manifest; semantic remapping
  // must not steal a catalog already removed by an exact entry.
  const exactPreservedRemovedKeys = new Set<string>()
  for (const entry of previousRemovedIds) {
    const parsed = parseCatalogRemovalEntry(entry)
    if (!parsed) continue
    if (parsed.kind === 'typed' && nextKeys.has(parsed.key)) exactPreservedRemovedKeys.add(parsed.key)
    else if (parsed.kind === 'bare' && (nextTypesById.get(parsed.id)?.size ?? 0) === 1) {
      exactPreservedRemovedKeys.add(`${[...nextTypesById.get(parsed.id) as Set<string>][0]}:${parsed.id}`)
    }
  }
  const nextBySemanticKey = new Map<string, unknown[]>()

  for (const catalog of nextCatalogs) {
    const semanticKey = getCatalogSemanticKey(catalog)
    if (!semanticKey) continue
    const existing = nextBySemanticKey.get(semanticKey)
    if (existing) existing.push(catalog)
    else nextBySemanticKey.set(semanticKey, [catalog])
  }
  for (const candidates of nextBySemanticKey.values()) {
    candidates.sort((a, b) => getCatalogKey(a).localeCompare(getCatalogKey(b)))
  }

  const removed = new Set<string>()
  const nextSemanticCursorByKey = new Map<string, number>()
  let preservedRemovedCatalogs = 0
  let remappedRemovedCatalogs = 0

  const trySemanticRemap = (oldCatalogs: unknown[]): boolean => {
    for (const oldCatalog of oldCatalogs) {
      const semanticKey = getCatalogSemanticKey(oldCatalog)
      if (!semanticKey) continue
      const candidates = nextBySemanticKey.get(semanticKey) || []
      let cursor = nextSemanticCursorByKey.get(semanticKey) || 0
      while (
        cursor < candidates.length &&
        (removed.has(catalogRemovalKey(asRecord(candidates[cursor]))) || exactPreservedRemovedKeys.has(catalogRemovalKey(asRecord(candidates[cursor]))))
      ) {
        cursor += 1
      }
      const match = candidates[cursor]
      if (match) {
        removed.add(catalogRemovalKey(asRecord(match)))
        nextSemanticCursorByKey.set(semanticKey, cursor + 1)
        remappedRemovedCatalogs++
        return true
      }
    }
    return false
  }

  const previousCatalogs = asArray(previousManifest?.catalogs).filter(Boolean)
  for (const entry of previousRemovedIds) {
    const parsed = parseCatalogRemovalEntry(entry)
    if (!parsed) continue
    if (parsed.kind === 'typed') {
      removed.add(parsed.key)
      if (nextKeys.has(parsed.key)) {
        preservedRemovedCatalogs++
        continue
      }
      const oldRemovedCatalogs = previousCatalogs.filter(catalog => catalogRemovalKey(asRecord(catalog)) === parsed.key)
      trySemanticRemap(oldRemovedCatalogs)
      continue
    }
    // Legacy bare id: propagate only when unambiguous in the next manifest,
    // upgrading the written entry to `type:id`. An ambiguous bare id matches
    // nothing there (fail-visible) and must not be propagated.
    const nextTypes = nextTypesById.get(parsed.id)
    if (nextTypes && nextTypes.size === 1) {
      removed.add(`${[...nextTypes][0]}:${parsed.id}`)
      preservedRemovedCatalogs++
      continue
    }
    if (nextTypes && nextTypes.size > 1) continue
    const oldRemovedCatalogs = previousCatalogs.filter(catalog => catalogId(catalog) === parsed.id)
    if (oldRemovedCatalogs.length === 0) {
      removed.add(parsed.id)
      continue
    }
    if (!trySemanticRemap(oldRemovedCatalogs)) {
      // No next-manifest match to judge ambiguity against: keep the bare id
      // (it matches nothing until an unambiguous catalog reappears).
      removed.add(parsed.id)
    }
  }

  return {
    catalogOverrides: {
      ...(previousOverrides && typeof previousOverrides === 'object' ? previousOverrides : {}),
      removed: Array.from(removed),
    },
    preservedRemovedCatalogs,
    remappedRemovedCatalogs,
  }
}

export function getManifestFingerprint(
  manifest: AddonManifest | undefined,
  catalogOverrides?: CatalogOverrides
): string {
  return stableStringify({
    manifest,
    catalogOverrides: catalogOverrides || null,
  })
}

export function describeManifestChanges(summary: SavedAddonManifestChangeSummary): string {
  if (!summary || typeof summary !== 'object') return 'manifest structure changed'
  const parts: string[] = []

  if (summary.catalogsAdded > 0) parts.push(`${summary.catalogsAdded} catalog${summary.catalogsAdded !== 1 ? 's' : ''} added`)
  if (summary.catalogsRemoved > 0) parts.push(`${summary.catalogsRemoved} catalog${summary.catalogsRemoved !== 1 ? 's' : ''} removed`)
  if (summary.resourcesAdded > 0) parts.push(`${summary.resourcesAdded} resource${summary.resourcesAdded !== 1 ? 's' : ''} added`)
  if (summary.resourcesRemoved > 0) parts.push(`${summary.resourcesRemoved} resource${summary.resourcesRemoved !== 1 ? 's' : ''} removed`)

  if (parts.length === 0 && summary.hasManifestShapeChange) {
    return 'manifest structure changed'
  }

  return parts.join(', ')
}
