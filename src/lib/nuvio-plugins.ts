import type { Connection, NuvioPluginDescriptor } from '@/types/connection'
import { stripManifestSuffix } from './addon-url.ts'

// Plugin identity key. Must stay in lockstep with the server twin
// (server/providers/nuvio-plugin-diff.js): trim, rewrite stremio:// to
// https://, strip any trailing /manifest.json suffix from the path part
// (before any query/fragment), strip trailing slashes, and lowercase.
export function pluginUrlKey(url?: string): string {
    if (!url) return ''
    const trimmed = String(url).trim().replace(/^stremio:\/\//i, 'https://')
    const suffixAt = trimmed.search(/[?#]/)
    const head = suffixAt >= 0 ? trimmed.slice(0, suffixAt) : trimmed
    const suffix = suffixAt >= 0 ? trimmed.slice(suffixAt) : ''
    return `${stripManifestSuffix(head.trimEnd())}${suffix}`.toLowerCase()
}

export interface PluginSyncRow { url?: string; name?: string | null; enabled?: boolean; repo_type?: string | null; sort_order?: number }

function sortedTagged<T extends PluginSyncRow>(rows: readonly T[]): { row: T; key: string; order: number }[] {
    return rows
        .map((row, index) => ({ row, key: pluginUrlKey(row.url), order: row.sort_order ?? index }))
        .sort((a, b) => (a.order - b.order) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
}

// Full-tuple diff between the canonical plugin list and the platform list.
// `undefined` means "never configured - never push" (pushing [] would wipe
// plugins set in the Nuvio app); an explicit [] pushes when the platform is
// non-empty. Null/empty name and repo_type compare equal so a background sync
// cannot become a write loop.
export function shouldPushPlugins(
    canonical: readonly NuvioPluginDescriptor[] | undefined,
    platform: readonly PluginSyncRow[],
): boolean {
    if (canonical === undefined) return false
    const seen = new Set<string>()
    const deduped: NuvioPluginDescriptor[] = []
    for (const p of canonical) {
        const key = pluginUrlKey(p.url)
        if (seen.has(key)) continue
        seen.add(key)
        deduped.push(p)
    }
    const a = sortedTagged(deduped)
    const b = sortedTagged(platform || [])
    if (a.length !== b.length) return true
    return a.some((entry, i) => {
        const other = b[i]
        return entry.key !== other.key
            || (entry.row.name ?? '') !== (other.row.name ?? '')
            || ((entry.row.enabled !== false) !== (other.row.enabled !== false))
            || ((entry.row.repo_type ?? '') !== (other.row.repo_type ?? ''))
    })
}

// Merge (default): target rows win verbatim on key conflicts (target custom
// name/enabled/order preserved) and source-only rows append in source order.
// Replace: source list verbatim (deduped). Both lists dedupe keep-first;
// sort_order is re-indexed 0..n.
export function mergePlugins(
    source: readonly NuvioPluginDescriptor[],
    target: readonly NuvioPluginDescriptor[],
    mode: 'merge' | 'replace',
): { plugins: NuvioPluginDescriptor[]; added: number; kept: number; droppedDuplicates: number } {
    const dedupe = (list: readonly NuvioPluginDescriptor[]) => {
        const seen = new Set<string>()
        const out: NuvioPluginDescriptor[] = []
        let dropped = 0
        for (const p of list) {
            const key = pluginUrlKey(p.url)
            if (seen.has(key)) { dropped++; continue }
            seen.add(key)
            out.push(p)
        }
        return { out, dropped }
    }
    const src = dedupe(source)
    const tgt = dedupe(target)
    const droppedDuplicates = mode === 'merge' ? src.dropped + tgt.dropped : src.dropped
    const targetKeys = new Set(tgt.out.map(p => pluginUrlKey(p.url)))
    let result: NuvioPluginDescriptor[]
    if (mode === 'replace') {
        result = src.out.slice()
    } else {
        result = tgt.out.slice()
        for (const p of src.out) {
            if (!targetKeys.has(pluginUrlKey(p.url))) result.push(p)
        }
    }
    const plugins = result.map((p, i) => ({ ...p, sort_order: i }))
    const kept = plugins.filter(p => targetKeys.has(pluginUrlKey(p.url))).length
    return { plugins, added: plugins.length - kept, kept, droppedDuplicates }
}

// Reindex sort_order to array position (0, 1, 2, …). Drivers reindex by
// position on write, so a stored list whose sort_order fields disagree with
// its array order would mismatch the platform forever (write loop).
export function reindexPlugins<T extends { sort_order?: number }>(list: readonly T[]): T[] {
    return list.map((p, i) => ({ ...p, sort_order: i }))
}

export function movePlugin<T>(list: readonly T[], index: number, dir: -1 | 1): T[] {
    const next = index + dir
    if (index < 0 || index >= list.length || next < 0 || next >= list.length) return list.slice()
    const out = list.slice()
    const [item] = out.splice(index, 1)
    out.splice(next, 0, item as T)
    // Items carrying sort_order (plugin descriptors) must be reindexed so the
    // field matches the new array position; plain values (strings) pass through.
    if (out[0] !== null && typeof out[0] === 'object' && 'sort_order' in (out[0] as object)) {
        return reindexPlugins(out as (T & { sort_order?: number })[])
    }
    return out
}

function toDescriptor(row: Record<string, unknown>, i: number): NuvioPluginDescriptor {
    return {
        url: String(row.url ?? ''),
        name: String(row.name ?? ''),
        enabled: row.enabled !== false,
        sort_order: Number(row.sort_order ?? i),
        repo_type: row.repo_type != null ? String(row.repo_type) : undefined,
    }
}

export async function readNuvioPlugins(accountId: string, conn: Connection): Promise<NuvioPluginDescriptor[]> {
    const { fetchConnectionToken, hashRejectedToken, isNuvioJwtAuthError } = await import('@/api/connection')
    const { nuvioDriverFor } = await import('@/lib/drivers/factory')
    const { getOrFetchNuvioToken } = await import('@/lib/nuvio-token-cache')
    const scope = { accountId, baseUrl: conn.credentials?.baseUrl }
    let token = await getOrFetchNuvioToken(conn.id, () => fetchConnectionToken(accountId, conn.id, 'nuvio', conn.credentials?.baseUrl), scope)
    const driver = nuvioDriverFor(conn)
    let rows
    try { rows = await driver.readPlugins(token.accessToken, token.profileId ?? conn.credentials?.profileId) }
    catch (error) {
        const { isAuthError } = await import('@/store/accountStore')
        if (!isAuthError(error)) throw error
        // A JWT-type 401 names the exact rejected token by hash so the server force-revalidates it.
        const forcedHash = isNuvioJwtAuthError(error) ? await hashRejectedToken(token.accessToken) : undefined
        const { invalidateNuvioToken } = await import('@/lib/nuvio-token-cache')
        invalidateNuvioToken(conn.id)
        token = await getOrFetchNuvioToken(conn.id, () => fetchConnectionToken(accountId, conn.id, 'nuvio', conn.credentials?.baseUrl, forcedHash ? { rejectedTokenHash: forcedHash } : undefined), scope)
        rows = await driver.readPlugins(token.accessToken, token.profileId ?? conn.credentials?.profileId)
    }
    return (Array.isArray(rows) ? rows : []).map(toDescriptor).sort((a, b) => a.sort_order - b.sort_order)
}

// sync_push_plugins is full-replace: the list sent is the complete state. Edits are staged and
// pushed on save, so an explicit removal (including the last plugin) propagates, unlike the
// background addon sync which guards against empty pushes.
export async function writeNuvioPlugins(accountId: string, conn: Connection, plugins: NuvioPluginDescriptor[]): Promise<void> {
    const { fetchConnectionToken, hashRejectedToken, isNuvioJwtAuthError } = await import('@/api/connection')
    const { nuvioDriverFor } = await import('@/lib/drivers/factory')
    const { getOrFetchNuvioToken } = await import('@/lib/nuvio-token-cache')
    const scope = { accountId, baseUrl: conn.credentials?.baseUrl }
    let token = await getOrFetchNuvioToken(conn.id, () => fetchConnectionToken(accountId, conn.id, 'nuvio', conn.credentials?.baseUrl), scope)
    let profileId = token.profileId ?? conn.credentials?.profileId
    const ordered = plugins.map((p, i) => ({ ...p, sort_order: i }))
    const driver = nuvioDriverFor(conn)
    try { await driver.writePlugins(token.accessToken, ordered, profileId) }
    catch (error) {
        const { isAuthError } = await import('@/store/accountStore')
        if (!isAuthError(error)) throw error
        // A JWT-type 401 names the exact rejected token by hash so the server force-revalidates it.
        const forcedHash = isNuvioJwtAuthError(error) ? await hashRejectedToken(token.accessToken) : undefined
        const { invalidateNuvioToken } = await import('@/lib/nuvio-token-cache')
        invalidateNuvioToken(conn.id)
        token = await getOrFetchNuvioToken(conn.id, () => fetchConnectionToken(accountId, conn.id, 'nuvio', conn.credentials?.baseUrl, forcedHash ? { rejectedTokenHash: forcedHash } : undefined), scope)
        profileId = token.profileId ?? conn.credentials?.profileId
        await driver.writePlugins(token.accessToken, ordered, profileId)
    }
}
