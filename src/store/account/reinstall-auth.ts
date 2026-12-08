// A native-only account (Nuvio, Jellyfin, ...) has no Stremio key and reinstalls
// through its own platform driver, so an empty key is valid there.
export async function resolveReinstallAuthKey(
    stremioAuthKey: string | null | undefined,
    getCachedAuthKey: (key: string) => Promise<string>,
): Promise<string> {
    if (!stremioAuthKey) return ''
    return getCachedAuthKey(stremioAuthKey)
}
