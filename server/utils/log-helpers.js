export const deriveAddonName = (url) => {
    try {
        const hostname = new URL(url).hostname
        return hostname
            .replace(/^www\./, '')
            .replace(/\.[^.]+$/, '')
            .split(/[.-]/)
            .map(word => word.charAt(0).toUpperCase() + word.slice(1))
            .join(' ') || 'Unknown Addon'
    } catch {
        return 'Unknown Addon'
    }
}

export const truncateUrl = (url, maxLen = 80) => {
    const rawUrl = typeof url === 'string' ? url : String(url || '')
    if (!rawUrl) return ''

    try {
        const u = new URL(rawUrl)
        const pathParts = u.pathname.split('/').filter(Boolean)

        const maskSegment = (seg) => {
            if (!seg) return ''
            if (seg.length > 12 || (/[0-9]/.test(seg) && /[a-zA-Z]/.test(seg))) {
                return `${seg.substring(0, 4)}***${seg.substring(seg.length - 4)}`
            }
            return seg
        }

        const safePath = pathParts.length > 0 ? `/${maskSegment(pathParts[0])}` : ''
        return `${u.protocol}//${u.host}${safePath}${u.pathname.length > safePath.length ? '/...' : ''}`
    } catch (e) {
        // Not parseable as a URL: keep the text useful for debugging but never its userinfo or query.
        const redacted = rawUrl.replace(/\/\/[^/?#\s]*@/g, '//***@').replace(/[?#][\s\S]*$/, '')
        return redacted.length > maxLen ? `${redacted.substring(0, maxLen)}...` : redacted
    }
}

export const maskContext = (context) => {
    if (!context || context === 'Unknown') return context

    const normalized = String(context).trim()
    const lower = normalized.toLowerCase()
    const systemLabels = ['system check', 'library check', 'auto check', 'auto-update', 'background sync', 'sync manager', 'system', 'library-update-check', 'update-check', 'account import', 'new-login-check', 'autopilot']
    // Exact labels only: a real id that merely contains a word like "system" must stay masked.
    if (systemLabels.includes(lower)) return normalized

    const chars = Array.from(normalized)
    if (chars.length <= 4) return `${chars[0]}***${chars[chars.length - 1]}`
    return `${chars.slice(0, 2).join('')}***${chars.slice(-2).join('')}`
}
