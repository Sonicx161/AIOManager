import { stripManifestSuffix } from '../utils/addon-url.js'

// Server twin of shouldPushPlugins in src/lib/nuvio-plugins.ts. The plugin
// identity key must stay in lockstep on both sides: trim, rewrite
// stremio:// to https://, strip any trailing /manifest.json suffix from the
// path part (before any query/fragment), strip trailing slashes, and
// lowercase. Both sides compare name/enabled/repo_type positionally after
// the same (sort_order, key) sort, so the diff converges to a no-op after
// one write.
function pluginKey(url) {
    if (!url) return ''
    const trimmed = String(url).trim().replace(/^stremio:\/\//i, 'https://')
    const suffixAt = trimmed.search(/[?#]/)
    const head = suffixAt >= 0 ? trimmed.slice(0, suffixAt) : trimmed
    const suffix = suffixAt >= 0 ? trimmed.slice(suffixAt) : ''
    return `${stripManifestSuffix(head.trimEnd())}${suffix}`.toLowerCase()
}

function sortedTagged(rows) {
    return (rows || [])
        .map((row, index) => ({ row, key: pluginKey(row.url), order: row.sort_order ?? index }))
        .sort((a, b) => (a.order - b.order) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
}

// `undefined` = never configured on this connection: never push (an explicit
// [] is a saved empty list and does push when the platform differs). Null/
// empty name and repo_type compare equal to avoid a write loop.
export function shouldPushPlugins(canonical, platform) {
    if (canonical === undefined) return false
    const seen = new Set()
    const deduped = []
    for (const p of canonical) {
        const key = pluginKey(p.url)
        if (seen.has(key)) continue
        seen.add(key)
        deduped.push(p)
    }
    const a = sortedTagged(deduped)
    const b = sortedTagged(platform)
    if (a.length !== b.length) return true
    return a.some((entry, i) => {
        const other = b[i]
        return entry.key !== other.key
            || (entry.row.name ?? '') !== (other.row.name ?? '')
            || ((entry.row.enabled !== false) !== (other.row.enabled !== false))
            || ((entry.row.repo_type ?? '') !== (other.row.repo_type ?? ''))
    })
}
