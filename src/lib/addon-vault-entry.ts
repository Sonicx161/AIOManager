import type { VaultKey } from '@/types/vault'

// Different instances may issue the same UUID. An abbreviated display name
// can identify a legacy entry only when no stored fields contradict it.
export function findAddonVaultEntry(
    keys: readonly VaultKey[],
    provider: 'aiometadata' | 'aiostreams',
    baseUrl: string,
    uuid: string,
    legacyName: string,
): VaultKey | undefined {
    const exact = keys.find(k => k.provider === provider && k.serverUrl === baseUrl && k.addonUuid === uuid)
    if (exact) return exact
    return keys.find(k => k.provider === provider && k.name === legacyName
        && (!k.serverUrl || k.serverUrl === baseUrl) && (!k.addonUuid || k.addonUuid === uuid))
}
