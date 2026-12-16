import type { AddonDescriptor } from '@/types/addon'
import { stripDestinationsForWire } from './addon-destinations.ts'

export interface NuvioAddonInput {
    transportUrl?: string
    manifest?: { name?: string }
    flags?: { enabled?: boolean }
    enabled?: boolean
}

export function nuvioAddonRow(addon: NuvioAddonInput, index: number) {
    return {
        url: addon.transportUrl || '',
        name: addon.manifest?.name || '',
        enabled: (addon.flags?.enabled ?? addon.enabled) !== false,
        sort_order: index,
    }
}

// Nuvio only takes the name, so only the custom name is applied; catalog overrides never reach this write.
export function nuvioWireAddons(addons: AddonDescriptor[]): AddonDescriptor[] {
    return stripDestinationsForWire(addons).map(addon => {
        const customName = addon.metadata?.customName
        return addon.manifest && typeof customName === 'string' && customName ? { ...addon, manifest: { ...addon.manifest, name: customName } } : addon
    })
}

export function sameNuvioAddons(before: AddonDescriptor[], after: AddonDescriptor[]): boolean {
    if (before.length !== after.length) return false
    const previous = nuvioWireAddons(before)
    return nuvioWireAddons(after).every((addon, index) => {
        if (addon === previous[index]) return true
        const a = nuvioAddonRow(previous[index], index)
        const b = nuvioAddonRow(addon, index)
        return a.url === b.url && a.name === b.name && a.enabled === b.enabled
    })
}
