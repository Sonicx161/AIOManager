// Content-addressed sealed sections behind a compact kv_store manifest.
// Every query is workspace-scoped; prune keeps anything the head or retained history references.
import crypto from 'crypto'
import { encrypt, decrypt } from '../crypto.js'
import { FALLBACK_KEYS, PRIMARY_KEY } from '../keys.js'
import { SECTION_NAMES } from './sectioned-envelope.js'
import { valuesRows } from './sql-batch.js'
import { recordDbRead, debugBytesOf, isDebugReadsEnabled } from './debug-read-metrics.js'

const HASH = /^[a-f0-9]{64}$/
export const SPLIT_FORMAT = 'sectioned-split'
export const SPLIT_VERSION = 4
export const REUSE_FORMAT = 'sectioned-reuse'
const MAX_REUSE_CT = 64 * 1024 * 1024
const MANIFEST_MARKER = `"format":"${SPLIT_FORMAT}"`
// Manifests are small; anything larger is a legacy blob that pruning declines to decrypt.
const MANIFEST_SCAN_MAX_CHARS = 512 * 1024

// Server-only HMAC over the section refs: clients never see or hold this tag,
// so a client-stored manifest-shaped object can never be trusted on pull.
function manifestTag(sections, key = PRIMARY_KEY) {
    const canonical = SECTION_NAMES.map(name => {
        const ref = sections[name]
        return `${name}:${ref.revision}:${ref.compressed === true ? 1 : 0}`
    }).join('|')
    return crypto.createHmac('sha256', String(key)).update(canonical).digest('hex')
}

// The primary key signs new manifests; verification also accepts every fallback
// key, so rotating PRIMARY_KEY into FALLBACK_KEYS keeps old manifests readable.
export function sectionManifestKeys() {
    const keys = [PRIMARY_KEY, ...(Array.isArray(FALLBACK_KEYS) ? FALLBACK_KEYS : [])]
        .filter(key => typeof key === 'string' && key.length > 0)
    return [...new Set(keys)]
}

function tagMatches(stored, keys = sectionManifestKeys()) {
    if (typeof stored.sectionTag !== 'string' || !HASH.test(stored.sectionTag)) return false
    const actual = Buffer.from(stored.sectionTag, 'hex')
    for (const key of keys) {
        const expected = Buffer.from(manifestTag(stored.sections, key), 'hex')
        if (actual.length === expected.length && crypto.timingSafeEqual(actual, expected)) return true
    }
    return false
}

// Fields only the server writes. Any client payload carrying them is rejected on push.
export function isReservedManifestPayload(stored) {
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return false
    if (stored.format === SPLIT_FORMAT || Object.hasOwn(stored, 'sectionTag')) return true
    return Object.hasOwn(stored, 'sections') && (stored.data === null || stored.v === SPLIT_VERSION)
}

export function sectionStorageEnabled() {
    const raw = process.env.SYNC_SECTION_STORAGE
    if (raw === undefined || raw === '') return true
    return !['0', 'false', 'no', 'off'].includes(String(raw).toLowerCase())
}

// Recognized only with the null `data` placeholder plus the server-only tag, so
// neither a legacy blob nor a client-authored manifest-shaped object can match.
export function parseSectionManifest(stored, keys = sectionManifestKeys()) {
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return null
    if (stored.format !== SPLIT_FORMAT || stored.v !== SPLIT_VERSION) return null
    if (!Object.hasOwn(stored, 'data') || stored.data !== null) return null
    const sections = stored.sections
    if (!sections || typeof sections !== 'object' || Array.isArray(sections)) return null
    const names = Object.keys(sections)
    if (names.length !== SECTION_NAMES.length) return null
    for (const name of names) {
        if (!SECTION_NAMES.includes(name)) return null
        const ref = sections[name]
        if (!ref || typeof ref !== 'object' || Array.isArray(ref)) return null
        if (typeof ref.revision !== 'string' || !HASH.test(ref.revision)) return null
        if (ref.compressed !== undefined && typeof ref.compressed !== 'boolean') return null
    }
    if (!tagMatches(stored, keys)) return null
    return stored
}

// (Re)compute the tag after any section change; the manifest is only trusted when it matches.
export function sealSectionManifest(manifest, key = PRIMARY_KEY) {
    return { ...manifest, sectionTag: manifestTag(manifest.sections, key) }
}

export function sectionRef(section) {
    return {
        revision: section.hash,
        bytes: section.ct.length,
        ...(section.compressed === undefined ? {} : { compressed: section.compressed }),
    }
}

// Exactly the JSON spliceSectionedEnvelope would produce for this section, so
// concatenation assembly is byte-identical to the legacy double-encoded blob.
export function sectionJson(section) {
    const { ct, hash, compressed } = section
    return compressed === undefined ? JSON.stringify({ ct, hash }) : JSON.stringify({ ct, hash, compressed })
}

export function sectionHashes(sections) {
    const hashes = {}
    for (const name of SECTION_NAMES) hashes[name] = sections[name].revision
    return hashes
}

// Client opt-in delta header: the 8 section hashes in SECTION_NAMES order,
// comma-joined. Anything malformed is ignored so the pull stays a full pull.
export function parseSyncSectionHashesHeader(value) {
    if (typeof value !== 'string' || !value) return null
    const parts = value.split(',')
    if (parts.length !== SECTION_NAMES.length) return null
    const hashes = {}
    for (let i = 0; i < SECTION_NAMES.length; i++) {
        const hash = parts[i].trim()
        if (!HASH.test(hash)) return null
        hashes[SECTION_NAMES[i]] = hash
    }
    return hashes
}

export const sectionPairKey = (name, revision) => `${name}\u0000${revision}`

// A claimed reuse envelope must fail closed when unparseable, unlike opaque legacy data.
export function claimsSectionReuseEnvelope(value) {
    if (typeof value !== 'string' || !value) return false
    try {
        const parsed = JSON.parse(value)
        return !!(parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.format === REUSE_FORMAT)
    } catch {
        return /"format"\s*:\s*"sectioned-reuse"/.test(value)
    }
}

// Push-wire reuse envelope: only changed sections carry ciphertext; hashes
// names every section. Omitted refs are verified against stored rows in-tx.
export function parseSectionReuseEnvelope(value) {
    if (typeof value !== 'string' || !value) return null
    let parsed
    try { parsed = JSON.parse(value) } catch { return null }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    if (parsed.v !== 3 || parsed.format !== REUSE_FORMAT) return null
    const hashes = parsed.hashes
    if (!hashes || typeof hashes !== 'object' || Array.isArray(hashes)) return null
    if (Object.keys(hashes).length !== SECTION_NAMES.length) return null
    for (const name of SECTION_NAMES) {
        if (typeof hashes[name] !== 'string' || !HASH.test(hashes[name])) return null
    }
    const sections = parsed.sections
    if (!sections || typeof sections !== 'object' || Array.isArray(sections)) return null
    const out = {}
    for (const name of Object.keys(sections)) {
        if (!SECTION_NAMES.includes(name)) return null
        const section = sections[name]
        if (!section || typeof section !== 'object' || Array.isArray(section)) return null
        if (typeof section.ct !== 'string' || !section.ct || section.ct.length > MAX_REUSE_CT) return null
        if (typeof section.hash !== 'string' || section.hash !== hashes[name]) return null
        if (section.compressed !== undefined && typeof section.compressed !== 'boolean') return null
        out[name] = section.compressed === undefined
            ? { ct: section.ct, hash: section.hash }
            : { ct: section.ct, hash: section.hash, compressed: section.compressed }
    }
    return { v: 3, format: REUSE_FORMAT, sections: out, hashes: { ...hashes } }
}

export function createSyncSections() {
    return {
        async existing(conn, workspace) {
            const rows = await conn.query('SELECT name, revision FROM sync_workspace_sections WHERE workspace = $1', [workspace])
            return new Set(rows.map(row => sectionPairKey(row.name, row.revision)))
        },

        // One multi-row INSERT for every new revision of a push: at most
        // SECTION_NAMES.length rows, with $1..$N in strict row/column order.
        async storeMany(tx, workspace, entries) {
            if (entries.length === 0) return
            const rows = entries.map(([name, section]) => [
                workspace, name, section.hash, encrypt(sectionJson(section), PRIMARY_KEY), section.ct.length,
            ])
            const values = valuesRows(rows)
            await tx.run(
                `INSERT INTO sync_workspace_sections (workspace, name, revision, value, bytes)
                 VALUES ${values.sql} ON CONFLICT (workspace, name, revision) DO NOTHING`,
                values.params,
            )
        },

        async loadEnvelope(conn, workspace, manifest) {
            const names = Object.keys(manifest.sections)
            const clauses = names.map((_, i) => `(name = $${i * 2 + 2} AND revision = $${i * 2 + 3})`)
            const params = [workspace]
            for (const name of names) params.push(name, manifest.sections[name].revision)
            const rows = await conn.query(
                `SELECT name, revision, value FROM sync_workspace_sections WHERE workspace = $1 AND (${clauses.join(' OR ')})`,
                params,
            )
            if (isDebugReadsEnabled()) {
                recordDbRead({ table: 'sync_workspace_sections', op: 'load', rows: rows.length, bytes: rows.reduce((sum, r) => sum + debugBytesOf(r.value), 0) })
            }
            const found = new Map(rows.map(row => [sectionPairKey(row.name, row.revision), row.value]))
            const parts = []
            for (const name of names) {
                const value = found.get(sectionPairKey(name, manifest.sections[name].revision))
                const json = typeof value === 'string' ? decrypt(value, FALLBACK_KEYS) : null
                if (typeof json !== 'string') throw Object.assign(new Error('Stored sync section unavailable'), { code: 'SYNC_SECTION_MISSING' })
                parts.push(`${JSON.stringify(name)}:${json}`)
            }
            return `{"v":3,"format":"sectioned","sections":{${parts.join(',')}}}`
        },

        // Fail-closed reuse check: every omitted hash must have a stored row.
        // Stored refs (incl. compressed) come from the row, never the client.
        async verifyReuseSections(tx, workspace, reuse) {
            const omitted = SECTION_NAMES.filter(name => !reuse.sections[name])
            if (omitted.length === 0) return { missing: [], refs: {} }
            const clauses = omitted.map((_, i) => `(name = $${i * 2 + 2} AND revision = $${i * 2 + 3})`)
            const params = [workspace]
            for (const name of omitted) params.push(name, reuse.hashes[name])
            const rows = await tx.query(
                `SELECT name, revision, value FROM sync_workspace_sections WHERE workspace = $1 AND (${clauses.join(' OR ')})`,
                params,
            )
            if (isDebugReadsEnabled()) {
                recordDbRead({ table: 'sync_workspace_sections', op: 'reuse-verify', rows: rows.length, bytes: rows.reduce((sum, r) => sum + debugBytesOf(r.value), 0) })
            }
            const found = new Map(rows.map(row => [sectionPairKey(row.name, row.revision), row.value]))
            const refs = {}
            const missing = []
            for (const name of omitted) {
                const value = found.get(sectionPairKey(name, reuse.hashes[name]))
                const json = typeof value === 'string' ? decrypt(value, FALLBACK_KEYS) : null
                let parsed = null
                try { parsed = typeof json === 'string' ? JSON.parse(json) : null } catch { parsed = null }
                if (!parsed || typeof parsed !== 'object' || parsed.hash !== reuse.hashes[name] || typeof parsed.ct !== 'string') {
                    missing.push(name)
                    continue
                }
                refs[name] = sectionRef(parsed)
            }
            return { missing, refs }
        },

        // Only the named sections are read: a delta pull never touches the rest.
        // Returns the assembled delta envelope string, mirroring
        // loadEnvelope's concatenation: stored plaintext is canonical
        // sectionJson output, so splicing it raw is byte-identical to the
        // former parse+re-stringify for every row storeMany can write.
        // Precondition: names unique, subset of SECTION_NAMES, caller order.
        // A corrupt non-JSON row splices invalid inner JSON instead of throwing
        // here; the client fails closed and retries a full pull (same exposure
        // loadEnvelope already ships). Undecryptable/missing rows still throw
        // SYNC_SECTION_MISSING.
        async loadDeltaSections(conn, workspace, manifest, names) {
            if (names.length === 0) return `{"v":3,"format":"sectioned-delta","sections":{}}`
            const clauses = names.map((_, i) => `(name = $${i * 2 + 2} AND revision = $${i * 2 + 3})`)
            const params = [workspace]
            for (const name of names) params.push(name, manifest.sections[name].revision)
            const rows = await conn.query(
                `SELECT name, revision, value FROM sync_workspace_sections WHERE workspace = $1 AND (${clauses.join(' OR ')})`,
                params,
            )
            if (isDebugReadsEnabled()) {
                recordDbRead({ table: 'sync_workspace_sections', op: 'load_delta', rows: rows.length, bytes: rows.reduce((sum, r) => sum + debugBytesOf(r.value), 0) })
            }
            const found = new Map(rows.map(row => [sectionPairKey(row.name, row.revision), row.value]))
            const parts = []
            for (const name of names) {
                const value = found.get(sectionPairKey(name, manifest.sections[name].revision))
                const json = typeof value === 'string' ? decrypt(value, FALLBACK_KEYS) : null
                if (typeof json !== 'string') throw Object.assign(new Error('Stored sync section unavailable'), { code: 'SYNC_SECTION_MISSING' })
                parts.push(`${JSON.stringify(name)}:${json}`)
            }
            return `{"v":3,"format":"sectioned-delta","sections":{${parts.join(',')}}}`
        },

        async prune(tx, workspace) {
            // Prune only once rows exceed what head + retained history justify:
            // history may still hold one huge legacy blob that must not be read per push.
            const minRows = (() => {
                const n = Number.parseInt(process.env.SYNC_SECTION_PRUNE_MIN_ROWS ?? '', 10)
                return Number.isFinite(n) && n >= 0 ? n : 64
            })()
            const counted = await tx.get('SELECT COUNT(*) AS n FROM sync_workspace_sections WHERE workspace = $1', [workspace])
            if (!counted || Number(counted.n) <= minRows) return
            const revisions = await referencedRevisions(tx, workspace)
            if (revisions === null) return
            if (revisions.size === 0) {
                await tx.run('DELETE FROM sync_workspace_sections WHERE workspace = $1', [workspace])
                return
            }
            const existing = await tx.query('SELECT name, revision FROM sync_workspace_sections WHERE workspace = $1', [workspace])
            const stale = existing.filter(row => !revisions.has(row.revision))
            for (let i = 0; i < stale.length; i += 100) {
                const chunk = stale.slice(i, i + 100)
                const matches = chunk.map((_, j) => `(name = $${j * 2 + 2} AND revision = $${j * 2 + 3})`).join(' OR ')
                await tx.run(
                    `DELETE FROM sync_workspace_sections WHERE workspace = $1 AND (${matches})`,
                    [workspace, ...chunk.flatMap(row => [row.name, row.revision])],
                )
            }
        },

        async remove(tx, workspace) {
            await tx.run('DELETE FROM sync_workspace_sections WHERE workspace = $1', [workspace])
        },
    }
}

// Revisions reachable from the live head and every retained history row. Null when
// a row cannot be inspected safely (oversize legacy blob, bad key, malformed manifest): delete nothing.
async function referencedRevisions(conn, workspace) {
    const rows = await conn.query(
        `SELECT value FROM kv_store WHERE key = $1
         UNION ALL
         SELECT value FROM kv_store_history WHERE key = $2`,
        [workspace, workspace],
    )
    const revisions = new Set()
    for (const row of rows) {
        if (typeof row.value !== 'string') continue
        if (row.value.length > MANIFEST_SCAN_MAX_CHARS) return null
        const plain = decrypt(row.value, FALLBACK_KEYS)
        if (typeof plain !== 'string') return null
        // Cheap marker test before the parse: legacy blobs (which may carry the
        // sectioned envelope itself) are skipped without JSON.parse.
        if (!plain.includes(MANIFEST_MARKER)) continue
        let stored
        try { stored = JSON.parse(plain) } catch { return null }
        const manifest = parseSectionManifest(stored)
        if (!manifest) return null
        for (const ref of Object.values(manifest.sections)) revisions.add(ref.revision)
    }
    return revisions
}
