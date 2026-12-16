// Zero-knowledge sectioned envelope: the server splices sealed sections and never decrypts them.
export const SECTION_NAMES = ['accounts', 'addonLibrary', 'failover', 'vault', 'notes', 'settings', 'watch', 'misc']
const HASH = /^[a-f0-9]{64}$/
const MAX_SECTION_CT = 64 * 1024 * 1024
export const MAX_PATCH_CT_TOTAL = 12 * 1024 * 1024

export function parseSectionedEnvelope(value) {
    if (typeof value !== 'string' || !value) return null
    let parsed
    try { parsed = JSON.parse(value) } catch { return null }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    if (parsed.v !== 3 || parsed.format !== 'sectioned') return null
    const sections = parsed.sections
    if (!sections || typeof sections !== 'object' || Array.isArray(sections)) return null
    for (const name of SECTION_NAMES) {
        const section = sections[name]
        if (!section || typeof section !== 'object' || Array.isArray(section)) return null
        if (typeof section.ct !== 'string' || !section.ct || section.ct.length > MAX_SECTION_CT) return null
        if (typeof section.hash !== 'string' || !HASH.test(section.hash)) return null
        if (section.compressed !== undefined && typeof section.compressed !== 'boolean') return null
    }
    for (const name of Object.keys(sections)) {
        if (!SECTION_NAMES.includes(name)) return null
    }
    return parsed
}

export function validateSectionPatches(patches) {
    if (!patches || typeof patches !== 'object' || Array.isArray(patches)) return null
    const names = Object.keys(patches)
    if (names.length === 0) return null
    let totalCt = 0
    for (const name of names) {
        const ctLen = patches[name]?.ct?.length
        if (typeof ctLen === 'number') totalCt += ctLen
    }
    if (totalCt > MAX_PATCH_CT_TOTAL) return null
    for (const name of names) {
        if (!SECTION_NAMES.includes(name)) return null
        const patch = patches[name]
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return null
        if (typeof patch.ct !== 'string' || !patch.ct || patch.ct.length > MAX_SECTION_CT) return null
        if (typeof patch.hash !== 'string' || !HASH.test(patch.hash)) return null
        if (patch.compressed !== undefined && typeof patch.compressed !== 'boolean') return null
    }
    return names
}

export function spliceSectionedEnvelope(envelope, patches) {
    const names = validateSectionPatches(patches)
    if (!names) return null
    const sections = {}
    for (const name of SECTION_NAMES) sections[name] = envelope.sections[name]
    for (const name of names) {
        const { ct, hash, compressed } = patches[name]
        sections[name] = compressed === undefined ? { ct, hash } : { ct, hash, compressed }
    }
    return { v: 3, format: 'sectioned', sections }
}

export function sectionHashesOf(envelope) {
    const hashes = {}
    for (const name of SECTION_NAMES) hashes[name] = envelope.sections[name].hash
    return hashes
}
