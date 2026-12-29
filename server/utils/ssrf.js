import { lookup } from 'dns/promises'

const DNS_REBIND_DOMAINS = [
    'nip.io', 'sslip.io', 'localtest.me', 'xip.io', 'nip.name',
    'hackertarget.com', 'burpcollaborator.net', 'oastify.com',
    'requestbin.net', 'webhook.site'
]

const ALLOW_PRIVATE = process.env.SSRF_ALLOW_PRIVATE === 'true' || process.env.SSRF_ALLOW_PRIVATE === '1'

const isPrivateIPv4 = (ip) => {
    const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
    if (!m) return false
    const a = parseInt(m[1], 10), b = parseInt(m[2], 10), c = parseInt(m[3], 10)
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    // Documentation / TEST-NET and IETF special-use: 192.0.0/24, 192.0.2/24,
    // 198.51.100/24, 203.0.113/24 are non-routable (RFC 5737 / RFC 6890).
    // (192.31.196/24 and 192.175.48/24 AS112 are reachable - do not block.)
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true
    if (a === 198 && b === 51 && c === 100) return true
    if (a === 203 && b === 0 && c === 113) return true
    if (a === 100 && b >= 64 && b <= 127) return true
    if (a === 198 && (b === 18 || b === 19)) return true
    if (a >= 224) return true // multicast 224/4, reserved 240/4, broadcast
    return false
}

// Expand any IPv6 spelling (compressed, dotted-quad tail, bracketed, zone id) into
// eight 16-bit groups, or null when it is not an IPv6 literal.
const parseIPv6 = (ip) => {
    let s = String(ip || '').toLowerCase().trim()
    if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1)
    const zone = s.indexOf('%')
    if (zone >= 0) s = s.slice(0, zone)
    if (!s.includes(':')) return null
    let tail = []
    const v4 = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s)
    if (v4) {
        const o = v4.slice(1).map(Number)
        if (o.some(n => n > 255)) return null
        tail = [(o[0] << 8) | o[1], (o[2] << 8) | o[3]]
        s = s.slice(0, -v4[0].length)
        // Drop the single separator before the tail, but keep a compression '::'.
        if (s.endsWith(':') && !s.endsWith('::')) s = s.slice(0, -1)
    }
    const halves = s.split('::')
    if (halves.length > 2) return null
    const head = halves[0] ? halves[0].split(':').filter(Boolean) : []
    const rest = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : []
    const fill = halves.length === 2 ? 8 - tail.length - head.length - rest.length : 0
    if (fill < 0) return null
    const groups = [...head, ...Array(fill).fill('0'), ...rest].map(g => parseInt(g, 16))
    if (groups.some(g => !Number.isInteger(g) || g < 0 || g > 0xffff)) return null
    groups.push(...tail)
    return groups.length === 8 ? groups : null
}

const isPrivateIPv6 = (ip) => {
    const g = parseIPv6(ip)
    if (!g) return false
    const [a, b, c, d] = g
    // IPv4-mapped ::ffff:a.b.c.d keeps the reachability of the embedded address.
    if (g.slice(0, 5).every(x => x === 0) && g[5] === 0xffff) {
        return isPrivateIPv4(`${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`)
    }
    // IPv4-translated ::ffff:0:a.b.c.d is deprecated; block the whole range.
    if (g.slice(0, 4).every(x => x === 0) && g[4] === 0xffff && g[5] === 0) return true
    // Unspecified, loopback and the deprecated IPv4-compatible ::/96.
    if (g.slice(0, 6).every(x => x === 0)) return true
    // NAT64 well-known 64:ff9b::/96 and local-use 64:ff9b:1::/48 embed IPv4.
    if (a === 0x64 && b === 0xff9b) return true
    // 6to4 (2002::/16) and Teredo (2001::/32) embed IPv4.
    if (a === 0x2002) return true
    if (a === 0x2001 && b === 0) return true
    if ((a & 0xff00) === 0xff00) return true // multicast ff00::/8
    if (a === 0x2001 && b === 0xdb8) return true // documentation
    if (a === 0x100 && b === 0 && c === 0 && d === 0) return true // discard 100::/64
    if ((a & 0xfe00) === 0xfc00) return true // unique local fc00::/7
    if ((a & 0xffc0) === 0xfe80) return true // link-local fe80::/10
    // Only global unicast 2000::/3 is routable; the rest is IETF-reserved space.
    if ((a & 0xe000) !== 0x2000) return true
    return false
}

export const isPrivateIp = (ip) => isPrivateIPv4(ip) || isPrivateIPv6(ip)

export const isSafeUrl = (url) => {
    try {
        const u = new URL(url)
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return false

        // A trailing dot is the same DNS name: 'localhost.' resolves to loopback.
        // Normalize once so every literal, suffix and rebind check sees one spelling.
        const hostname = u.hostname.toLowerCase().replace(/^\[(.+)\]$/, '$1').replace(/\.+$/, '')

        if (hostname === 'localhost' || hostname.startsWith('localhost.') || hostname.endsWith('.localhost')) return false
        if (hostname === '0.0.0.0' || hostname === '::1' || hostname === '::' || hostname === '[::]') return false
        if (hostname === 'host.docker.internal' || hostname === 'host.internal') return false
        if (/^127\./.test(hostname)) return false
        if (/^10\./.test(hostname)) return false
        if (/^192\.168\./.test(hostname)) return false
        if (/^172\.(1[6-9]|2\d|3[01])\./.test(hostname)) return false
        if (/^169\.254\./.test(hostname)) return false
        if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(hostname)) return false
        if (/^198\.1[89]\./.test(hostname)) return false
        if (/^fc00:/i.test(hostname) || /^fd[0-9a-f]{2}:/i.test(hostname)) return false
        if (/^fe80:/i.test(hostname)) return false
        if (/^::ffff:/i.test(hostname)) return false
        if (/^0(?:\.0){0,3}$/.test(hostname)) return false

        if (/^\d+$/.test(hostname)) {
            const num = parseInt(hostname, 10)
            if (num === 0 || num === 2130706433 || (num >= 167772160 && num <= 184549375) || (num >= 2886729728 && num <= 2887778303) || (num >= 3232235520 && num <= 3232301055)) return false
        }
        if (/^0[0-7]+(\.|$)/.test(hostname)) return false
        if (/^0x[0-9a-f]+(\.|$)/i.test(hostname)) return false
        // One classifier for every literal: IPv4 special-use, and IPv6 ranges that
        // embed an IPv4 target or are otherwise non-routable. Domains parse as neither.
        if (isPrivateIp(hostname)) return false

        const domain = hostname.split('.').slice(-2).join('.')
        if (DNS_REBIND_DOMAINS.some(d => domain === d || hostname.endsWith('.' + d))) return false

        if (u.pathname.match(/\.(mp4|mkv|avi|mov|wmv|flv|webm)$/i)) return false

        return true
    } catch (e) { return false }
}

// Closes the DNS-rebind gap that isSafeUrl (a string check) can't: a public-looking hostname
// that resolves to a private address. Returns false only when DNS clearly resolves to a private
// IP; on resolution failure it defers to isSafeUrl (returns true) so transient DNS issues don't
// block legitimate public hosts. Use at SSRF-sensitive entry points that fetch user URLs.

// Resolution results are TTL-cached: autopilot health scans and per-request proxy checks call
// this for the same handful of hostnames thousands of times per minute, and each uncached call
// burns a getaddrinfo slot on the shared libuv thread pool. Positive answers (public IPs) are
// the common case and cheap to trust briefly; failures resolve again sooner.
const DNS_CACHE_TTL_POSITIVE_MS = 30 * 1000
const DNS_CACHE_TTL_FAILURE_MS = 30 * 1000
// Replace pending DNS lookups after 30 seconds; existing callers keep their original promise.
const PENDING_ADMISSION_TTL_MS = 30 * 1000
const dnsCache = new Map()

const inFlightLookups = new Map()

const resolveAndValidateHost = async (hostname) => {
    if (ALLOW_PRIVATE) return true
    const host = String(hostname || '').toLowerCase().replace(/^\[(.+)\]$/, '$1')
    if (!host) return false

    const cached = dnsCache.get(host)
    if (cached && Date.now() - cached.at < cached.ttl) return cached.safe

    const pending = inFlightLookups.get(host)
    if (pending && Date.now() - pending.admittedAt < PENDING_ADMISSION_TTL_MS) return pending.promise

    // A replaced lookup must not overwrite its successor's cache or pending entry.
    const entry = { promise: null, admittedAt: Date.now(), superseded: false }
    if (pending) pending.superseded = true
    inFlightLookups.set(host, entry)

    const settle = (safe, ttl) => {
        if (entry.superseded) return safe
        dnsCache.set(host, { safe, at: Date.now(), ttl })
        if (dnsCache.size > 2000) {
            const oldest = dnsCache.keys().next().value
            dnsCache.delete(oldest)
        }
        return safe
    }

    entry.promise = (async () => {
        try {
            const records = await lookup(host, { all: true })
            if (!Array.isArray(records) || records.length === 0) {
                return settle(true, DNS_CACHE_TTL_FAILURE_MS)
            }
            return settle(!records.some(r => isPrivateIp(r.address)), DNS_CACHE_TTL_POSITIVE_MS)
        } catch {
            // Preserve the existing fail-open DNS policy after literal URL validation.
            return settle(true, DNS_CACHE_TTL_FAILURE_MS)
        } finally {
            if (inFlightLookups.get(host) === entry) inFlightLookups.delete(host)
        }
    })()
    return entry.promise
}

export const isSafeUrlResolved = async (url) => {
    if (!isSafeUrl(url)) return false
    try {
        return await resolveAndValidateHost(new URL(url).hostname)
    } catch {
        return false
    }
}
