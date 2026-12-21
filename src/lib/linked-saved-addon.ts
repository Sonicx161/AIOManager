import { useAddonStore } from '@/store/addonStore'
import { normalizeUrl } from '@/lib/addon-storage'

export function resolveLinkedSavedAddonId(accountId: string, oldUrl: string): string | null {
    const { accountStates, library } = useAddonStore.getState()
    const viaAccountState = accountStates[accountId]?.installedAddons.find(
        (installed) => installed.savedAddonId && normalizeUrl(installed.installUrl) === normalizeUrl(oldUrl)
    )
    if (viaAccountState?.savedAddonId && library[viaAccountState.savedAddonId]) return viaAccountState.savedAddonId
    const viaLibraryUrl = Object.values(library).find(
        (savedAddon) => normalizeUrl(savedAddon.installUrl) === normalizeUrl(oldUrl)
    )
    return viaLibraryUrl?.id ?? null
}
