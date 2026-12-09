export interface NuvioAvatar {
    id: string
    displayName: string
    storagePath: string
    category?: string
    bgColor?: string
}

interface CataloguedAvatar {
    avatar: NuvioAvatar
    sortOrder: number
}

export const NUVIO_AVATAR_FALLBACK_CATEGORY = 'Other'
// Nuvio avatars live in Supabase storage; the catalog returns bucket-relative paths.
export const NUVIO_AVATAR_BUCKET = 'avatars'
export const DEFAULT_NUVIO_AVATAR_BASE_URL = 'https://api.nuvio.tv'
const STORAGE_PUBLIC_MARKER = '/storage/v1/object/public/'

export function mapAvatarRows(rows: unknown): NuvioAvatar[] {
    if (!Array.isArray(rows)) return []
    const catalogued: CataloguedAvatar[] = []
    for (const raw of rows) {
        if (raw === null || typeof raw !== 'object') continue
        const row = raw as Record<string, unknown>
        if (row.is_active === false) continue
        const id = typeof row.id === 'number' ? String(row.id) : typeof row.id === 'string' ? row.id : ''
        if (!id) continue
        const sortOrder = Number(row.sort_order)
        catalogued.push({
            avatar: {
                id,
                displayName: typeof row.display_name === 'string' ? row.display_name : '',
                storagePath: typeof row.storage_path === 'string' ? row.storage_path : '',
                category: typeof row.category === 'string' ? row.category : undefined,
                bgColor: typeof row.bg_color === 'string' ? row.bg_color : undefined,
            },
            sortOrder: Number.isFinite(sortOrder) ? sortOrder : Number.MAX_SAFE_INTEGER,
        })
    }
    return catalogued
        .sort((a, b) => a.sortOrder - b.sortOrder || a.avatar.displayName.localeCompare(b.avatar.displayName))
        .map(e => e.avatar)
}

// Resolve a catalog entry to the public image URL Nuvio serves: bucket-relative
// paths only, each segment encoded, `..` refused, storage bases not doubled.
export function nuvioAvatarUrl(
    avatar: Pick<NuvioAvatar, 'storagePath'> | null | undefined,
    baseUrl?: string | null,
): string | null {
    const raw = avatar?.storagePath?.trim()
    if (!raw) return null
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return null
    const segments = raw.split('/').filter(segment => segment.length > 0)
    if (segments.length === 0 || segments.some(segment => segment === '..')) return null
    const path = segments.map(encodeURIComponent).join('/')
    const base = (baseUrl?.trim() || DEFAULT_NUVIO_AVATAR_BASE_URL).replace(/\/+$/, '')
    if (!base) return null
    const markerAt = base.indexOf(STORAGE_PUBLIC_MARKER)
    let storageBase: string
    if (markerAt >= 0) {
        const prefix = base.slice(0, markerAt + STORAGE_PUBLIC_MARKER.length)
        const bucket = base.slice(markerAt + STORAGE_PUBLIC_MARKER.length).split('/')[0]
        storageBase = `${prefix}${bucket || NUVIO_AVATAR_BUCKET}`
    } else {
        storageBase = `${base}${STORAGE_PUBLIC_MARKER}${NUVIO_AVATAR_BUCKET}`
    }
    return `${storageBase}/${path}`
}

export function nuvioAvatarLabel(avatar: Pick<NuvioAvatar, 'id' | 'displayName'>): string {
    const name = avatar.displayName?.trim()
    return name || `Avatar ${avatar.id}`
}

export function nuvioAvatarInitial(avatar: Pick<NuvioAvatar, 'id' | 'displayName'>): string {
    const name = avatar.displayName?.trim()
    const source = name || avatar.id.replace(/^avatar_/i, '')
    return (source.charAt(0) || '?').toUpperCase()
}

export interface NuvioAvatarGroup {
    category: string
    avatars: NuvioAvatar[]
}

// Group the catalog for the picker; search matches the id, name or category.
export function groupNuvioAvatars(avatars: readonly NuvioAvatar[], search = ''): NuvioAvatarGroup[] {
    const query = search.trim().toLowerCase()
    const groups = new Map<string, NuvioAvatar[]>()
    for (const avatar of avatars) {
        const category = avatar.category?.trim() || NUVIO_AVATAR_FALLBACK_CATEGORY
        if (query && !avatar.id.toLowerCase().includes(query) && !avatar.displayName.toLowerCase().includes(query) && !category.toLowerCase().includes(query)) continue
        const bucket = groups.get(category)
        if (bucket) bucket.push(avatar)
        else groups.set(category, [avatar])
    }
    return [...groups].map(([category, group]) => ({ category, avatars: group }))
}
