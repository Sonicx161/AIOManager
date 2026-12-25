import { createHash } from 'node:crypto'
import { encrypt, decrypt } from '../crypto.js'
import { FALLBACK_KEYS, PRIMARY_KEY } from '../keys.js'

function fingerprint(ciphertext) {
    return createHash('sha256').update(ciphertext).digest('hex')
}

const REVISION_HASH = /^[a-f0-9]{64}$/
const PRUNE_CACHE_MAX = 1024

function pruneMinRows() {
    const n = Number.parseInt(process.env.SYNC_WATCH_SECTION_PRUNE_MIN_ROWS ?? '', 10)
    return Number.isFinite(n) && n >= 0 ? n : 64
}

// Watch refs reachable from head + retained history, extracted per row.
// A row whose light identity (content hash, stamps, length) is unchanged
// reuses its extracted ref; anything unreadable returns null (fail closed).
function createReferencedExtractor() {
    const cache = new Map()
    const cacheGet = (key) => {
        const hit = cache.get(key)
        if (hit === undefined) return undefined
        cache.delete(key)
        cache.set(key, hit)
        return hit
    }
    const cacheSet = (key, value) => {
        cache.delete(key)
        cache.set(key, value)
        while (cache.size > PRUNE_CACHE_MAX) cache.delete(cache.keys().next().value)
    }
    const rowKey = (workspace, src, row) => {
        if (typeof row?.content_hash !== 'string' || !REVISION_HASH.test(row.content_hash)) return null
        return [workspace, src, row.content_hash, row.updated_at ?? '', row.archived_at ?? '', row.len ?? ''].join('\u0000')
    }
    // One row's watch ref: string ref, null for none, or undefined on failure.
    const extractRef = (value) => {
        if (typeof value !== 'string' || value === '') return null
        let plain
        try { plain = decrypt(value, FALLBACK_KEYS) } catch { return undefined }
        if (typeof plain !== 'string') return undefined
        // JSON keys are never escaped, so a real watchSectionRef always appears
        // literally: skip the much more expensive parse for every other blob.
        if (!plain.includes('watchSectionRef')) return null
        let stored
        try { stored = JSON.parse(plain) } catch { return undefined }
        return typeof stored?.watchSectionRef === 'string' ? stored.watchSectionRef : null
    }
    const LIGHT = 'content_hash, updated_at, LENGTH(value) AS len'
    const FULL = `value, content_hash, updated_at, LENGTH(value) AS len`
    async function referencedRevisions(conn, workspace) {
        let probes
        let fulls
        try {
            const headProbe = await conn.get(`SELECT ${LIGHT} FROM kv_store WHERE key = $1`, [workspace])
            const histProbe = await conn.query(`SELECT ${LIGHT}, archived_at FROM kv_store_history WHERE key = $1 ORDER BY archived_at DESC, updated_at DESC, content_hash DESC`, [workspace])
            probes = [
                ...(headProbe ? [{ src: 'head', ...headProbe }] : []),
                ...(histProbe || []).map(row => ({ src: 'history', ...row })),
            ]
            const misses = probes.map(row => rowKey(workspace, row.src, row))
            if (misses.every(key => key !== null && cacheGet(key) !== undefined)) {
                return [...new Set(misses.map(key => cacheGet(key)).filter(Boolean))]
            }
            const headFull = await conn.get(`SELECT ${FULL} FROM kv_store WHERE key = $1`, [workspace])
            const histFull = await conn.query(`SELECT ${FULL}, archived_at FROM kv_store_history WHERE key = $1 ORDER BY archived_at DESC, updated_at DESC, content_hash DESC`, [workspace])
            fulls = [
                ...(headFull ? [{ src: 'head', ...headFull }] : []),
                ...(histFull || []).map(row => ({ src: 'history', ...row })),
            ]
        } catch { return null }
        // Probe and full reads are two snapshots: any drift between them means
        // the cache identities cannot be trusted for these rows, so fail closed.
        if (fulls.length !== probes.length) return null
        const revisions = new Set()
        for (let i = 0; i < probes.length; i++) {
            const probe = probes[i]
            const full = fulls[i]
            if (probe.src !== full.src || probe.content_hash !== full.content_hash
                || probe.updated_at !== full.updated_at || probe.archived_at !== full.archived_at
                || probe.len !== full.len) return null
            const key = rowKey(workspace, probe.src, probe)
            const cached = key !== null ? cacheGet(key) : undefined
            if (cached !== undefined) {
                if (cached) revisions.add(cached)
                continue
            }
            const ref = extractRef(full.value)
            if (ref === undefined) return null
            if (key !== null) cacheSet(key, ref)
            if (ref) revisions.add(ref)
        }
        return [...revisions]
    }
    return { referencedRevisions, cacheSize: () => cache.size }
}

export async function createSyncWatchSections(db) {
    const extractor = createReferencedExtractor()
    return {
        async store(tx, workspace, ciphertext) {
            const revision = fingerprint(ciphertext)
            await tx.run(`
                INSERT INTO sync_checkpoint_watch_sections (workspace, revision, value)
                VALUES ($1, $2, $3) ON CONFLICT (workspace, revision) DO NOTHING
            `, [workspace, revision, encrypt(ciphertext, PRIMARY_KEY)])
            return revision
        },
        async load(workspace, revision) {
            const row = await db.get(
                'SELECT value FROM sync_checkpoint_watch_sections WHERE workspace = $1 AND revision = $2',
                [workspace, revision],
            )
            const ciphertext = row ? decrypt(row.value, FALLBACK_KEYS) : null
            if (typeof ciphertext !== 'string' || fingerprint(ciphertext) !== revision) throw new Error('Stored watch section unavailable')
            return ciphertext
        },
        async exists(conn, workspace, revision) {
            return !!await conn.get(
                'SELECT 1 AS present FROM sync_checkpoint_watch_sections WHERE workspace = $1 AND revision = $2',
                [workspace, revision],
            )
        },
        async prune(tx, workspace) {
            // Below the guard, head + retained history justify every row, so
            // skip the scan entirely (mirrors the workspace-sections prune).
            const counted = await tx.get('SELECT COUNT(*) AS n FROM sync_checkpoint_watch_sections WHERE workspace = $1', [workspace])
            if (!counted || Number(counted.n) <= pruneMinRows()) return
            const revisions = await extractor.referencedRevisions(tx, workspace)
            // An unreadable retained row may reference a section: deleting now
            // would lose history permanently. Keep everything and retry later.
            if (!revisions) return
            if (revisions.length === 0) {
                await tx.run('DELETE FROM sync_checkpoint_watch_sections WHERE workspace = $1', [workspace])
                return
            }
            const inList = revisions.map((_, index) => `$${index + 2}`).join(', ')
            await tx.run(
                `DELETE FROM sync_checkpoint_watch_sections WHERE workspace = $1 AND revision NOT IN (${inList})`,
                [workspace, ...revisions],
            )
        },
        async remove(tx, workspace) {
            await tx.run('DELETE FROM sync_checkpoint_watch_sections WHERE workspace = $1', [workspace])
        },
    }
}
