import { compressSyncPayload, decompressSyncPayload } from './sync-payload-codec'

// Sectioned E2EE envelope (v3): each section is independently compressed and
// AES-GCM sealed; the server splices sealed sections without decrypting any.
export const SECTION_NAMES = ['accounts', 'addonLibrary', 'failover', 'vault', 'notes', 'settings', 'watch', 'misc'] as const
export type SectionName = typeof SECTION_NAMES[number]
export type SectionSealed = { ct: string; hash: string; compressed?: boolean }
export type SectionedEnvelope = { v: 3; format: 'sectioned'; sections: Record<SectionName, SectionSealed> }

const KEY_SECTIONS: Record<string, SectionName> = {
    accounts: 'accounts', deletedAccounts: 'accounts', restoredAccounts: 'accounts',
    apiKeys: 'accounts', accountStates: 'accounts', manifests: 'accounts',
    portableConnectionCredentials: 'accounts', portableSecrets: 'accounts', version: 'accounts',
    addons: 'addonLibrary',
    failover: 'failover',
    vault: 'vault', vaultTombstones: 'vault',
    notes: 'notes', notesTrash: 'notes',
    settings: 'settings', profiles: 'settings', customThemes: 'settings',
    discoverFavorites: 'settings', discoverPrefs: 'settings', lastSeenVersion: 'settings',
    name: 'settings', avatar: 'settings', salt: 'settings',
    watchEvents: 'watch', watchSnapshot: 'watch', watchEventRollups: 'watch', deletedWatchEvents: 'watch',
}

const HASH_RE = /^[a-f0-9]{64}$/
const COMPRESS_THRESHOLD = 51200

// Own-property lookup: a state key like `constructor` or `__proto__` must never
// resolve to something inherited from Object.prototype.
function sectionForKey(key: string): SectionName {
    return Object.prototype.hasOwnProperty.call(KEY_SECTIONS, key) ? KEY_SECTIONS[key] : 'misc'
}

// Null-prototype maps keep hostile keys (`__proto__`, `constructor`) as plain own
// properties instead of hitting the prototype setter or shadowing methods.
function emptySectionMap<T>(value: () => T): Record<SectionName, T> {
    return Object.fromEntries(SECTION_NAMES.map(name => [name, value()])) as Record<SectionName, T>
}

function partitionState(state: Record<string, unknown>): Record<SectionName, Record<string, unknown>> {
    const out = emptySectionMap(() => Object.create(null) as Record<string, unknown>)
    for (const [key, value] of Object.entries(state)) {
        if (key === 'syncedAt') continue
        out[sectionForKey(key)][key] = value
    }
    return out
}

export function sectionPlaintexts(state: Record<string, unknown>): Record<SectionName, string> {
    const parts = partitionState(state)
    return Object.fromEntries(SECTION_NAMES.map(name => [name, JSON.stringify(parts[name])])) as Record<SectionName, string>
}

// Same JSON as sectionPlaintexts, assembled from per-key parts already
// serialized once by serializeStateForPush; syncedAt is skipped identically.
export function sectionPlaintextsFromParts(parts: Iterable<readonly [string, string]>): Record<SectionName, string> {
    const grouped = emptySectionMap(() => [] as string[])
    for (const [key, part] of parts) {
        if (key === 'syncedAt') continue
        grouped[sectionForKey(key)].push(`${JSON.stringify(key)}:${part}`)
    }
    return Object.fromEntries(SECTION_NAMES.map(name => [name, `{${grouped[name].join(',')}}`])) as Record<SectionName, string>
}

export async function sha256Hex(text: string): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
    return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('')
}

export function parseSectionedEnvelope(value: unknown): SectionedEnvelope | null {
    if (typeof value !== 'string' || !value) return null
    let parsed: unknown
    try { parsed = JSON.parse(value) } catch { return null }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const env = parsed as Record<string, unknown>
    if (env.v !== 3 || env.format !== 'sectioned') return null
    const sections = env.sections
    if (!sections || typeof sections !== 'object' || Array.isArray(sections)) return null
    const record = sections as Record<string, unknown>
    for (const name of SECTION_NAMES) {
        const section = record[name]
        if (!section || typeof section !== 'object' || Array.isArray(section)) return null
        const s = section as Record<string, unknown>
        if (typeof s.ct !== 'string' || !s.ct) return null
        if (typeof s.hash !== 'string' || !HASH_RE.test(s.hash)) return null
        if (s.compressed !== undefined && typeof s.compressed !== 'boolean') return null
    }
    if (Object.keys(record).some(name => !(SECTION_NAMES as readonly string[]).includes(name))) return null
    return env as unknown as SectionedEnvelope
}

// Keyed by workspace salt + section name: identical plaintexts in different
// workspaces (or sections) hash differently, closing the equality oracle.
function sectionHashInput(plaintext: string, name: SectionName | string, saltB64?: string | null): string {
    return `${saltB64 ?? ''}:${name}:${plaintext}`
}

async function sealSection(plaintext: string, key: CryptoKey,
    name: SectionName | string = 'misc', saltB64?: string | null): Promise<SectionSealed> {
    const { encryptSyncPayloadWithKey } = await import('./crypto')
    const compressed = plaintext.length > COMPRESS_THRESHOLD
    const body = compressed ? await compressSyncPayload(plaintext) : plaintext
    return { ct: await encryptSyncPayloadWithKey(body, key), hash: await sha256Hex(sectionHashInput(plaintext, name, saltB64)), ...(compressed ? { compressed: true } : {}) }
}

export async function sealSections(plaintexts: Record<SectionName, string>, key: CryptoKey,
    only?: readonly SectionName[], saltB64?: string | null): Promise<Partial<Record<SectionName, SectionSealed>>> {
    const names = only ?? SECTION_NAMES
    const entries = await Promise.all(names.map(async name => [name, await sealSection(plaintexts[name], key, name, saltB64)] as const))
    return Object.fromEntries(entries) as Partial<Record<SectionName, SectionSealed>>
}

// Fail-closed: any missing, undecryptable, or hash-mismatched section throws.
export async function decryptSectionedEnvelope(envelope: SectionedEnvelope, key: CryptoKey, saltB64?: string | null): Promise<{
    state: Record<string, unknown>
    hashes: Record<SectionName, string>
    sections: Record<SectionName, SectionSealed>
    plaintexts: Record<SectionName, string>
}> {
    const { decryptSyncPayloadWithKey } = await import('./crypto')
    const decoded = await Promise.all(SECTION_NAMES.map(async name => {
        const section = envelope.sections[name]
        if (!section?.ct || !HASH_RE.test(section.hash)) throw new Error(`Missing sync section: ${name}`)
        const decrypted = await decryptSyncPayloadWithKey(section.ct, key)
        const plaintext = section.compressed ? await decompressSyncPayload(decrypted) : decrypted
        // Legacy fallback: pre-keyed envelopes stored sha256(plaintext); accept only that exact form.
        const keyedOk = await sha256Hex(sectionHashInput(plaintext, name, saltB64)) === section.hash
        if (!keyedOk && await sha256Hex(plaintext) !== section.hash) throw new Error(`Sync section hash mismatch: ${name}`)
        const part: unknown = JSON.parse(plaintext)
        if (!part || typeof part !== 'object' || Array.isArray(part)) throw new Error(`Invalid sync section: ${name}`)
        return [name, part as Record<string, unknown>, section, plaintext] as const
    }))
    const state: Record<string, unknown> = {}
    const hashes = {} as Record<SectionName, string>
    const sections = {} as Record<SectionName, SectionSealed>
    const plaintexts = {} as Record<SectionName, string>
    for (const [name, part, section, plaintext] of decoded) {
        // defineProperty, not Object.assign: a `__proto__` key must stay an own
        // property instead of mutating the merged state's prototype.
        for (const [key, value] of Object.entries(part)) {
            Object.defineProperty(state, key, { value, enumerable: true, writable: true, configurable: true })
        }
        hashes[name] = section.hash
        sections[name] = section
        plaintexts[name] = plaintext
    }
    return { state, hashes, sections, plaintexts }
}

export function changedSections(currentHashes: Record<string, string>, certified: Record<string, string> | null | undefined): SectionName[] {
    if (!certified) return [...SECTION_NAMES]
    return SECTION_NAMES.filter(name => currentHashes[name] !== certified[name])
}
