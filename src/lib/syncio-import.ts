interface SyncioUser {
    username?: string
    email?: string
    stremioAuthKey?: string | null
    isActive?: boolean
    colorIndex?: number | null
}

interface SyncioAddon {
    name?: string
    manifestUrl?: string
    originalManifest?: Record<string, unknown>
    isActive?: boolean
    resources?: string[]
}

interface SyncioExport {
    users?: SyncioUser[]
    addons?: SyncioAddon[]
    groups?: unknown[]
    sync?: unknown
}

interface ParsedSyncioAccount {
    email: string
    authKey: string
    name: string
    colorIndex?: number
}

interface SyncioImportResult {
    accounts: ParsedSyncioAccount[]
    addons: Array<{ name: string; transportUrl: string }>
    skipped: number
}

export function isSyncioExport(data: unknown): boolean {
    if (typeof data !== 'object' || data === null) return false
    const obj = data as Record<string, unknown>
    if (Array.isArray(obj.data)) return false
    if (obj.data && typeof obj.data === 'object') {
        const inner = obj.data as Record<string, unknown>
        return Array.isArray(inner.users) || Array.isArray(inner.addons)
    }
    return Array.isArray(obj.users) || Array.isArray(obj.addons)
}

export function parseSyncioExport(raw: unknown): SyncioImportResult {
    const data = (() => {
        if (typeof raw !== 'object' || raw === null) return {} as SyncioExport
        const obj = raw as Record<string, unknown>
        if (obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)) {
            return obj.data as SyncioExport
        }
        return raw as SyncioExport
    })()

    const users = Array.isArray(data.users) ? data.users : []
    const addons = Array.isArray(data.addons) ? data.addons : []

    const accounts: ParsedSyncioAccount[] = []
    let skipped = 0

    const seenAuthKeys = new Set<string>()
    for (const user of users) {
        if (!user || typeof user !== 'object') {
            skipped++
            continue
        }
        if (user.isActive === false) {
            skipped++
            continue
        }
        if (!user.stremioAuthKey || typeof user.stremioAuthKey !== 'string') {
            skipped++
            continue
        }
        // First occurrence wins (a duplicate Syncio user row must not
        // become a second account row for the same login downstream.
        if (seenAuthKeys.has(user.stremioAuthKey)) {
            skipped++
            continue
        }
        seenAuthKeys.add(user.stremioAuthKey)
        // Non-string email/username are treated as absent (never coerced, and
        // the row is not skipped: the auth key above is load-bearing).
        const email = typeof user.email === 'string' ? user.email : ''
        const username = typeof user.username === 'string' ? user.username : ''
        accounts.push({
            email: email || username || '',
            authKey: user.stremioAuthKey,
            name: username || (email ? email.split('@')[0] : '') || 'Imported Account',
            // JSON numbers like 1e999 parse to Infinity; negatives/fractions are
            // not palette indices. Only finite non-negative integers survive .
            colorIndex: typeof user.colorIndex === 'number' && Number.isInteger(user.colorIndex) && user.colorIndex >= 0
                ? user.colorIndex
                : undefined,
        })
    }

    // Scheme allowlist at parse time : http/https/stremio installs only.
    // javascript:/data:/ftp:/garbage URLs are rejected here and counted skipped,
    // instead of becoming garbage addon rows that fail later with worse errors.
    const hasAllowedScheme = (value: unknown): value is string => {
        if (typeof value !== 'string' || value === '') return false
        try {
            const { protocol } = new URL(value)
            return protocol === 'http:' || protocol === 'https:' || protocol === 'stremio:'
        } catch {
            return false
        }
    }
    // Every addon row is accounted (parsed + skipped covers the input,
    // including non-string/empty URLs, bad schemes, inactive and duplicate rows.
    const parsedAddons: SyncioImportResult['addons'] = []
    const seenAddonUrls = new Set<string>()
    for (const a of addons) {
        if (!a || typeof a !== 'object' || a.isActive === false || !hasAllowedScheme(a.manifestUrl)) {
            skipped++
            continue
        }
        if (seenAddonUrls.has(a.manifestUrl)) {
            skipped++
            continue
        }
        seenAddonUrls.add(a.manifestUrl)
        const manifestName = typeof a.originalManifest?.name === 'string' ? a.originalManifest.name : ''
        parsedAddons.push({
            name: (typeof a.name === 'string' && a.name) || manifestName || 'Unknown Addon',
            transportUrl: a.manifestUrl,
        })
    }

    return { accounts, addons: parsedAddons, skipped }
}
