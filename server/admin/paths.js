// Path classifiers for the Dashboard namespace. The router decodes percent-encoding and
// normalizes '.'/'..' segments and backslashes before matching, so a raw prefix test
// misses /api/%61dmin or /api/x/../admin (which the router still serves as admin).
// These normalize the same way first and match without case. Malformed encoding under
// /api counts as admin, so the stricter rules apply.
const pathOf = (url) => String(url || '').split(/[?#]/)[0]

function decodedPath(url) {
    const raw = pathOf(url)
    try { return { path: decodeURIComponent(raw), ok: true } } catch { return { path: raw, ok: false } }
}

// The router's normal form: it decodes the path and resolves it like a URL, so
// backslashes are separators and '.'/'..' (also percent-encoded) collapse exactly as
// they do for a real request. Keep empty segments: '/api//admin' is not '/api/admin'.
function normalizedPath(path) {
    try { return new URL(path.replace(/\\/g, '/'), 'http://localhost').pathname } catch { return path }
}

export function isAdminPath(url) {
    const { path, ok } = decodedPath(url)
    if (!ok) return /^\/+api(?:\/|$)/i.test(path)
    return /^\/api\/admin(?:\/|$)/i.test(normalizedPath(path))
}

export function isDashboardSpaPath(url) {
    const { path } = decodedPath(url)
    return /^\/dashboard(?:\/|$)/i.test(normalizedPath(path))
}
