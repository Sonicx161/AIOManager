import type { Catalog } from '@/types/addon'

/**
 * Home visibility for a catalog lives on its `extra` array: Stremio/Nuvio only
 * place a catalog on the Home board when it has no required extra, so a
 * required `search` extra is the switch AIOManager uses to hide one.
 *
 * These helpers are deliberately pure and only ever touch `extra`:
 * names, ordering, deletions and every other catalog field are preserved.
 */
export type HomeVisibilityCatalog = Pick<Catalog, 'id' | 'extra'> & {
  extraRequired?: readonly string[]
  extraSupported?: readonly string[]
}

function hasMalformedExtra(catalog: HomeVisibilityCatalog): boolean {
  return catalog.extra !== undefined && !Array.isArray(catalog.extra)
}

/** True when the catalog is currently hidden from Home. */
export function isCatalogHiddenFromHome(catalog: HomeVisibilityCatalog): boolean {
  if (Array.isArray(catalog.extra)) {
    return catalog.extra.some((extra) => extra?.name === 'search' && extra.isRequired === true)
  }
  if (catalog.extra === undefined && Array.isArray(catalog.extraRequired)) {
    return catalog.extraRequired.includes('search')
  }
  return false
}

/**
 * Catalogs whose id is a dedicated search catalog (e.g. `cinemeta.search`).
 * They exist to back search, not to render a Home row, so they are never
 * force-enabled by the bulk actions.
 */
export function isSearchOnlyCatalog(catalog: HomeVisibilityCatalog): boolean {
  return typeof catalog.id === 'string' && /(^|[.])search$/i.test(catalog.id)
}

/**
 * A catalog can appear on Home unless it needs an extra Home cannot supply:
 * a required extra other than `search` (genre, skip, …), a malformed non-array
 * `extra`, or a dedicated search catalog. The required `search` flag itself is
 * the visibility switch, so it is never treated as a lock.
 */
export function isCatalogHomeEligible(catalog: HomeVisibilityCatalog): boolean {
  if (isSearchOnlyCatalog(catalog)) return false
  if (hasMalformedExtra(catalog)) return false
  if (Array.isArray(catalog.extra)) {
    return !catalog.extra.some((extra) => extra?.isRequired === true && extra?.name !== 'search')
  }
  if (Array.isArray(catalog.extraRequired)) {
    return !catalog.extraRequired.some((name) => name !== 'search')
  }
  return true
}

function normalizeLegacyExtras(catalog: HomeVisibilityCatalog): NonNullable<Catalog['extra']> {
  if (Array.isArray(catalog.extra)) return [...catalog.extra]
  const required = new Set(Array.isArray(catalog.extraRequired) ? catalog.extraRequired : [])
  const names: string[] = []
  const seen = new Set<string>()
  for (const list of [catalog.extraSupported, catalog.extraRequired]) {
    if (!Array.isArray(list)) continue
    for (const name of list) {
      if (typeof name === 'string' && !seen.has(name)) {
        seen.add(name)
        names.push(name)
      }
    }
  }
  return names.map((name) => (required.has(name) ? { name, isRequired: true } : { name }))
}

/**
 * Return the catalog with Show on Home set to `showOnHome`, preserving every
 * other field. Ineligible catalogs are returned untouched (same reference).
 */
export function setCatalogHomeVisibility<T extends HomeVisibilityCatalog>(
  catalog: T,
  showOnHome: boolean,
): T {
  if (!isCatalogHomeEligible(catalog)) return catalog

  const currentlyHidden = isCatalogHiddenFromHome(catalog)
  if (showOnHome && !currentlyHidden) return catalog
  if (!showOnHome && currentlyHidden) return catalog

  const extra = normalizeLegacyExtras(catalog)
  const searchIndex = extra.findIndex((item) => item?.name === 'search')

  if (showOnHome) {
    for (let i = 0; i < extra.length; i += 1) {
      if (extra[i]?.name === 'search' && extra[i].isRequired === true) {
        extra[i] = { ...extra[i], isRequired: false }
      }
    }
  } else if (searchIndex === -1) {
    extra.push({ name: 'search', isRequired: true })
  } else {
    extra[searchIndex] = { ...extra[searchIndex], isRequired: true }
  }

  return { ...catalog, extra }
}

/** Apply a bulk Show on Home change to every eligible catalog. */
export function applyHomeVisibility<T extends HomeVisibilityCatalog>(
  catalogs: readonly T[],
  showOnHome: boolean,
): T[] {
  return catalogs.map((catalog) => setCatalogHomeVisibility(catalog, showOnHome))
}

export interface HomeVisibilityBulkState {
  /** Catalogs the bulk actions may change. */
  eligibleCount: number
  hiddenCount: number
  visibleCount: number
  /** At least one eligible catalog is hidden. */
  canEnableAll: boolean
  /** At least one eligible catalog is visible. */
  canDisableAll: boolean
  allHidden: boolean
  allVisible: boolean
}

/** Derive button availability for the bulk Show on Home actions. */
export function getHomeVisibilityBulkState(
  catalogs: readonly HomeVisibilityCatalog[],
): HomeVisibilityBulkState {
  const eligible = catalogs.filter(isCatalogHomeEligible)
  const hiddenCount = eligible.filter(isCatalogHiddenFromHome).length
  const eligibleCount = eligible.length
  const visibleCount = eligibleCount - hiddenCount

  return {
    eligibleCount,
    hiddenCount,
    visibleCount,
    canEnableAll: hiddenCount > 0,
    canDisableAll: visibleCount > 0,
    allHidden: eligibleCount > 0 && hiddenCount === eligibleCount,
    allVisible: eligibleCount > 0 && visibleCount === eligibleCount,
  }
}
