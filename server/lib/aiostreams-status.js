// The status document is ~305 KB but AIOManager reads only the version tag and household
// capability limits, so project it and keep the full settings tree off the wire.
const pick = (source, keys) => Object.fromEntries(keys.filter(k => source[k] !== undefined).map(k => [k, source[k]]))

export const projectAIOStreamsStatus = (raw) => {
    const status = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    const settings = status.settings && typeof status.settings === 'object' ? status.settings : {}
    const jellyfin = settings.jellyfin && typeof settings.jellyfin === 'object' ? settings.jellyfin : {}
    const variants = settings.variants && typeof settings.variants === 'object' ? settings.variants : {}
    return {
        ...pick(status, ['tag']),
        settings: {
            jellyfin: pick(jellyfin, ['enabled', 'maxProfiles', 'maxPersonas']),
            variants: pick(variants, ['access', 'max', 'maxScriptLength']),
        },
    }
}
