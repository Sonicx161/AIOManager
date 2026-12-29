// Catalog identity is (type, id) - see getCatalogKey in addon-manifest-diff.ts.
// `catalogOverrides.removed` entries written by this app are `type:id`
// (lowercased type, exact id). Legacy entries are a bare `id`: they are
// genuinely ambiguous when the same id exists under several types, so a bare
// entry removes a catalog only when that id occurs under exactly one type in
// the catalog list being filtered; otherwise it matches nothing (fail-visible,
// never fail-hidden). `catalogOverrides.catalogs` present means `removed` is
// ignored by callers, exactly as before.
export interface CatalogRemovalCatalogLike {
    type?: unknown
    id?: unknown
}

function catalogIdText(catalog: CatalogRemovalCatalogLike): string {
    const id = catalog?.id
    if (typeof id === 'string') return id
    if (id === null || id === undefined) return ''
    return String(id)
}

function catalogTypeKey(catalog: CatalogRemovalCatalogLike): string {
    const type = catalog?.type
    return (typeof type === 'string' ? type : type == null ? '' : String(type)).trim().toLowerCase()
}

/** The canonical written form of a removed catalog: `type:id`. */
export function catalogRemovalKey(catalog: CatalogRemovalCatalogLike): string {
    return `${catalogTypeKey(catalog)}:${catalogIdText(catalog)}`
}

export type ParsedCatalogRemovalEntry =
    | { kind: 'typed'; type: string; id: string; key: string }
    | { kind: 'bare'; id: string }

export function parseCatalogRemovalEntry(entry: unknown): ParsedCatalogRemovalEntry | null {
    if (typeof entry !== 'string' || entry === '') return null
    const colon = entry.indexOf(':')
    if (colon < 0) return { kind: 'bare', id: entry }
    const type = entry.slice(0, colon).trim().toLowerCase()
    const id = entry.slice(colon + 1)
    return { kind: 'typed', type, id, key: `${type}:${id}` }
}

function typesById(catalogs: readonly CatalogRemovalCatalogLike[]): Map<string, Set<string>> {
    const byId = new Map<string, Set<string>>()
    for (const catalog of catalogs) {
        if (!catalog || typeof catalog !== 'object') continue
        const id = catalogIdText(catalog)
        const types = byId.get(id)
        if (types) types.add(catalogTypeKey(catalog))
        else byId.set(id, new Set([catalogTypeKey(catalog)]))
    }
    return byId
}

/**
 * Whether `catalog` is removed by the given `removed` entries, judged against
 * the full `catalogs` list being filtered (needed to tell whether a legacy
 * bare-id entry is unambiguous).
 */
export function isCatalogRemoved(
    catalog: CatalogRemovalCatalogLike,
    removed: readonly unknown[],
    catalogs: readonly CatalogRemovalCatalogLike[],
): boolean {
    if (!catalog || typeof catalog !== 'object' || !Array.isArray(removed) || removed.length === 0) return false
    const id = catalogIdText(catalog)
    const key = catalogRemovalKey(catalog)
    for (const entry of removed) {
        const parsed = parseCatalogRemovalEntry(entry)
        if (!parsed) continue
        if (parsed.kind === 'typed') {
            if (parsed.key === key) return true
        } else if (parsed.id === id && (typesById(catalogs).get(id)?.size ?? 0) === 1) {
            return true
        }
    }
    return false
}

export function filterCatalogsByRemovals<T extends CatalogRemovalCatalogLike>(
    catalogs: readonly T[],
    removed: readonly unknown[] | undefined,
): T[] {
    if (!removed || removed.length === 0) return [...catalogs]
    const byId = typesById(catalogs)
    const typedKeys = new Set<string>()
    const unambiguousBareIds = new Set<string>()
    for (const entry of removed) {
        const parsed = parseCatalogRemovalEntry(entry)
        if (!parsed) continue
        if (parsed.kind === 'typed') typedKeys.add(parsed.key)
        else if ((byId.get(parsed.id)?.size ?? 0) === 1) unambiguousBareIds.add(parsed.id)
    }
    if (typedKeys.size === 0 && unambiguousBareIds.size === 0) return [...catalogs]
    return catalogs.filter(catalog => {
        if (!catalog || typeof catalog !== 'object') return true
        return !typedKeys.has(catalogRemovalKey(catalog)) && !unambiguousBareIds.has(catalogIdText(catalog))
    })
}
