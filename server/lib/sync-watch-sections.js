import { createHash } from 'node:crypto'
import { encrypt, decrypt } from '../crypto.js'
import { FALLBACK_KEYS, PRIMARY_KEY } from '../keys.js'

function fingerprint(ciphertext) {
    return createHash('sha256').update(ciphertext).digest('hex')
}

// Every watch section still reachable from the live workspace row or one of
// its retained history rows. Anything else is garbage.
async function referencedRevisions(conn, workspace) {
    const rows = await conn.query(
        `SELECT value FROM kv_store WHERE key = $1
         UNION ALL
         SELECT value FROM kv_store_history WHERE key = $2`,
        [workspace, workspace],
    )
    const revisions = new Set()
    for (const row of rows) {
        if (typeof row.value !== 'string' || row.value === '') continue
        let plain
        // An unreadable non-empty row may reference a section: its reference is
        // unknown, not absent, so fail closed instead of pruning it away.
        try { plain = decrypt(row.value, FALLBACK_KEYS) } catch { return null }
        if (typeof plain !== 'string') return null
        // JSON keys are never escaped, so a real watchSectionRef always appears
        // literally: skip the much more expensive parse for every other blob.
        if (!plain.includes('watchSectionRef')) continue
        let stored
        try { stored = JSON.parse(plain) } catch { return null }
        if (typeof stored?.watchSectionRef === 'string') revisions.add(stored.watchSectionRef)
    }
    return [...revisions]
}

export async function createSyncWatchSections(db) {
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
            // Pruning an empty table is a no-op; the PK probe skips decrypting
            // and parsing the whole workspace blob on every push.
            const any = await tx.get('SELECT 1 AS present FROM sync_checkpoint_watch_sections WHERE workspace = $1 LIMIT 1', [workspace])
            if (!any) return
            const revisions = await referencedRevisions(tx, workspace)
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
