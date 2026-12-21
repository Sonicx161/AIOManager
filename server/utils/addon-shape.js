const asString = (value) => (typeof value === 'string' ? value : '')
const asArray = (value) => (Array.isArray(value) ? value : [])

export function normalizeHydraAddonInput(raw) {
    if (!raw || typeof raw !== 'object') return null
    const m = raw.manifest && typeof raw.manifest === 'object' ? raw.manifest : raw
    const flags = raw.flags && typeof raw.flags === 'object' ? raw.flags : {}
    return {
        transportUrl: asString(raw.transportUrl || raw.url),
        manifest: {
            id: asString(m.id || raw.id),
            name: asString(m.name || raw.name),
            version: asString(m.version || raw.version),
            logo: asString(m.logo || raw.logo),
            types: asArray(m.types || raw.types),
            resources: asArray(m.resources || raw.resources)
        },
        flags: { enabled: (flags.enabled ?? raw.enabled) !== false }
    }
}
