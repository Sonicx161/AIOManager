import { AddonManifest, CatalogOverrides } from '@/types/addon'
import { CinemetaManifest, CinemetaConfigState } from '@/types/cinemeta'
import { applyCinemetaConfiguration } from '@/lib/cinemeta-utils'
import { filterCatalogsByRemovals } from '@/lib/catalog-removal'

const asArray = <T,>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : [])
const isRecord = (value: unknown): boolean => typeof value === 'object' && value !== null

export function getEffectiveManifest(addon: {
    manifest?: AddonManifest;
    metadata?: { customName?: string; customLogo?: string; customDescription?: string; cinemetaConfig?: CinemetaConfigState };
    catalogOverrides?: CatalogOverrides;
}): AddonManifest {
    const baseManifest = addon.manifest || {
        id: 'unknown',
        name: 'Unknown Addon',
        version: '0.0.0',
        description: '',
        resources: [],
        types: []
    }
    // Manifests from stored/remote JSON are runtime-untrusted: a truthiness
    // `|| []` guard lets strings/objects through verbatim, and later .map/.filter
    // sites crash on them. Normalize every collection field to a real array;
    // valid manifests pass through unchanged.
    const manifest = {
        ...baseManifest,
        types: asArray(baseManifest.types),
        resources: asArray(baseManifest.resources),
        catalogs: asArray(baseManifest.catalogs).filter(isRecord) as AddonManifest['catalogs'],
    } as AddonManifest

    if (addon.metadata?.customName) manifest.name = addon.metadata.customName
    if (addon.metadata?.customLogo) manifest.logo = addon.metadata.customLogo
    if (addon.metadata?.customDescription) manifest.description = addon.metadata.customDescription

    if (Array.isArray(addon.catalogOverrides?.catalogs)) {
        manifest.catalogs = addon.catalogOverrides.catalogs
            .filter(isRecord)
            .map(catalog => {
                const rawExtra: unknown = catalog.extra
                return {
                    ...catalog,
                    // Valid manifests keep extra === undefined when absent (as before);
                    // present-but-non-array extra normalizes to [].
                    extra: rawExtra === undefined || rawExtra === null
                        ? undefined
                        : (Array.isArray(rawExtra)
                            ? rawExtra.filter(isRecord).map(extra => ({ ...extra }))
                            : []),
                }
            }) as AddonManifest['catalogs']
    } else if (Array.isArray(addon.catalogOverrides?.removed) && manifest.catalogs) {
        manifest.catalogs = filterCatalogsByRemovals(manifest.catalogs, addon.catalogOverrides.removed)
    }

    if (addon.metadata?.cinemetaConfig) {
        return applyCinemetaConfiguration(manifest as CinemetaManifest, addon.metadata.cinemetaConfig) as AddonManifest
    }

    return manifest
}
