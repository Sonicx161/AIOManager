import { isAddonConnection } from '@/types/connection'

// Pure-Nuvio vs mixed-account honesty classification for UI copy. Classification
// is per-account from that account's enabled addon connections; Jellyfin is
// excluded by isAddonConnection and never counts toward either flag.
export interface PlatformHonesty { hasNuvio: boolean; hasStremio: boolean }

export function platformHonestyFrom(
    connections: readonly { platform: string; enabled?: boolean; connectionType?: string; capabilities?: string[] }[] | undefined,
): PlatformHonesty {
    let hasNuvio = false
    let hasStremio = false
    for (const c of connections || []) {
        if (c.enabled === false) continue
        if (!isAddonConnection(c as Parameters<typeof isAddonConnection>[0])) continue
        if (c.platform === 'nuvio') hasNuvio = true
        else if (c.platform === 'stremio') hasStremio = true
    }
    return { hasNuvio, hasStremio }
}

export const isPureNuvio = (h: PlatformHonesty) => h.hasNuvio && !h.hasStremio
export const isMixedNuvio = (h: PlatformHonesty) => h.hasNuvio && h.hasStremio

// AddonCard.handleSaveCatalogs fans the hide/rename/reorder diff
// to Nuvio Home whenever a Nuvio connection exists (AddonCard.tsx:873 gate),
// regardless of Stremio presence. Delete and catalog filters stay Stremio-only.
export function catalogSaveCopy(h: PlatformHonesty): { title: string; description: (addonName: string) => string } {
    if (isPureNuvio(h)) {
        return {
            title: 'Saved in AIOManager',
            description: (addonName) => `Catalog changes for ${addonName} saved - show/hide, rename and reorder also apply to Home on Nuvio. Delete and catalog filters apply to Stremio only.`,
        }
    }
    if (isMixedNuvio(h)) {
        return {
            title: 'Catalogs updated',
            description: (addonName) => `Catalog changes for ${addonName} applied to Stremio, and show/hide, rename and reorder also apply to Home on Nuvio. Delete and catalog filters apply to Stremio only.`,
        }
    }
    return {
        title: 'Catalogs Updated',
        description: (addonName) => `Changes saved for ${addonName}`,
    }
}
