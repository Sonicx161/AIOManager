// Content-addressed sealed sections behind a compact kv_store manifest.
// Every query is workspace-scoped; prune keeps anything the head or retained history references.
import crypto from 'crypto'
import { encrypt, decrypt } from '../crypto.js'
import { FALLBACK_KEYS, PRIMARY_KEY } from '../keys.js'
import { SECTION_NAMES } from './sectioned-envelope.js'
import { valuesRows } from './sql-batch.js'
import { recordDbRead, debugBytesOf } from './debug-read-metrics.js'

const HASH = /^[a-f0-9]{64}$/
export const SPLIT_FORMAT = 'sectioned-split'
export const SPLIT_VERSION = 4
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

export const sectionPairKey = (name, revision) => `${name}\u0000${revision}`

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
            recordDbRead({ table: 'sync_workspace_sections', op: 'load', rows: rows.length, bytes: rows.reduce((sum, r) => sum + debugBytesOf(r.value), 0) })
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
