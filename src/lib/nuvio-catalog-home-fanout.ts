// Translate a CatalogEditorDialog save for one addon into Nuvio Home layout
// patches. Deletes and `extra` filter edits have no Nuvio equivalent and are
// never translated (they stay Stremio-only). Search-only / home-ineligible
// catalogs never get a created home item.

import {
    isCatalogHiddenFromHome,
    isCatalogHomeEligible,
    type HomeVisibilityCatalog,
} from './catalog-home-visibility.ts'

type HomeEligibleCatalog = HomeVisibilityCatalog & { id: string; type: string; name?: string }
import {
    catalogIdentity,
    homeIdentityKey,
    homeItemIdentityOf,
    homeItemKey,
    patchHomeCatalogSettings,
    type HomeItemIdentity,
    type HomePatch,
} from './nuvio-home-layout.ts'

export interface FanoutCatalog {
    id: string
    type: string
    name?: string
    extra?: unknown
    extraRequired?: readonly string[]
    extraSupported?: readonly string[]
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === 'object' && !Array.isArray(value)

const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')

/**
 * Guard a fresh Nuvio Home read before fan-out. A missing/unsupported or
 * malformed read must fail loudly (naming Nuvio) instead of silently
 * skipping, so the caller never reports a plain success when the Nuvio
 * Home layout was not updated.
 */
export type NuvioHomeFanoutRead = {
    shared: boolean
    malformed?: boolean
    raw?: Record<string, unknown> | null
}

export function requireNuvioHomeFanoutRaw(
    read: NuvioHomeFanoutRead | null | undefined,
): Record<string, unknown> | null {
    if (!read?.shared) {
        throw new Error('Nuvio Home layout is not supported by this server; catalogs saved for Stremio only')
    }
    if (read.malformed) {
        throw new Error('Nuvio Home layout could not be read safely; catalogs saved for Stremio only')
    }
    return read.raw ?? null
}

function itemsOf(raw: Record<string, unknown>): Array<Record<string, unknown>> {
    if (raw.items === undefined) return []
    if (!Array.isArray(raw.items)) throw new Error('Nuvio home layout items are malformed; refusing to save')
    return raw.items.filter(isPlainObject)
}

/**
 * Build the home patches for one addon save.
 * `manifestNames` maps `${type}:${catalogId}` → manifest catalog name.
 */
export function buildNuvioHomeFanoutPatches(
    raw: Record<string, unknown>,
    addonId: string,
    oldCatalogs: readonly FanoutCatalog[],
    newCatalogs: readonly FanoutCatalog[],
    manifestNames: ReadonlyMap<string, string>,
): HomePatch[] {
    const items = itemsOf(raw)
    const byKey = new Map<string, Record<string, unknown>>()
    for (const item of items) {
        const key = homeItemKey(item)
        if (key && !byKey.has(key)) byKey.set(key, item)
    }
    const oldByKey = new Map(oldCatalogs.map(cat => [`${str(cat.type).toLowerCase()}:${str(cat.id)}`, cat]))

    const patches: HomePatch[] = []
    const createdKeys: string[] = []

    for (const cat of newCatalogs) {
        const type = str(cat.type).toLowerCase()
        const catalogId = str(cat.id)
        const matchKey = `${type}:${catalogId}`
        const old = oldByKey.get(matchKey)
        if (!old) continue // newly present catalog: no old state to diff
        if (!isCatalogHomeEligible(cat as HomeEligibleCatalog) || !isCatalogHomeEligible(old as HomeEligibleCatalog)) continue

        const identity: HomeItemIdentity = catalogIdentity(addonId, type, catalogId)
        const key = homeIdentityKey(identity)
        const rawItem = byKey.get(key)

        const wasHidden = isCatalogHiddenFromHome(old as HomeEligibleCatalog)
        const isHidden = isCatalogHiddenFromHome(cat as HomeEligibleCatalog)
        if (wasHidden !== isHidden) {
            patches.push({ kind: 'setEnabled', identity, enabled: !isHidden })
            if (!rawItem && isHidden) createdKeys.push(key)
        }

        const manifestName = manifestNames.get(matchKey) || ''
        const desiredTitle = str(cat.name) && manifestName && str(cat.name) !== manifestName ? str(cat.name) : ''
        const baseTitle = rawItem ? str(rawItem.custom_title || rawItem.customTitle) : ''
        // Create-on-rename: a non-empty desired title must land even with no
        // raw row (absence = default-visible, so the first rename of a
        // never-edited catalog previously produced no patch at all). A hidden
        // rename creates the row disabled via setEnabled(false) first.
        if (desiredTitle !== baseTitle) {
            if (!rawItem && !createdKeys.includes(key) && isHidden) {
                patches.push({ kind: 'setEnabled', identity, enabled: false })
                createdKeys.push(key)
            }
            patches.push({ kind: 'setCustomTitle', identity, title: desiredTitle })
            if (!rawItem && !createdKeys.includes(key)) createdKeys.push(key)
        }
    }

    // Scoped reorder: this addon's existing items keep their raw order slots;
    // assign them back in their new relative order. Other addons untouched.
    const rawKeys = items.map(homeItemKey)
    const addonKeysInRaw = rawKeys.filter(key => {
        const item = byKey.get(key)
        return item ? homeItemIdentityOf(item).addonId === str(addonId) && !homeItemIdentityOf(item).isCollection : false
    })
    if (addonKeysInRaw.length > 1) {
        const newRelative = newCatalogs
            .filter(cat => isCatalogHomeEligible(cat as HomeEligibleCatalog))
            .map(cat => homeIdentityKey(catalogIdentity(addonId, str(cat.type), str(cat.id))))
            .filter(key => addonKeysInRaw.includes(key))
        // Only reorder when every raw addon item is represented in the new list
        // (a deleted catalog stays in raw slots; appending its key keeps order valid).
        const represented = new Set(newRelative)
        const orderedAddonKeys = [
            ...newRelative,
            ...addonKeysInRaw.filter(key => !represented.has(key)),
        ]
        if (orderedAddonKeys.length === addonKeysInRaw.length) {
            let cursor = 0
            const nextKeys = rawKeys.map(key => (addonKeysInRaw.includes(key) ? orderedAddonKeys[cursor++] : key))
            const differs = nextKeys.some((key, i) => key !== rawKeys[i])
            if (differs) {
                const fullKeys = createdKeys.length ? [...nextKeys, ...createdKeys] : nextKeys
                // Validate against the post-patch blob (creates run first).
                const probe = patches.reduce<Record<string, unknown>>((acc, p) => patchHomeCatalogSettings(acc, p), { ...raw })
                const probeKeys = (Array.isArray(probe.items) ? probe.items as Array<Record<string, unknown>> : []).map(homeItemKey)
                if (fullKeys.length === probeKeys.length && fullKeys.every(k => probeKeys.includes(k))) {
                    patches.push({ kind: 'reorder', orderedKeys: fullKeys })
                }
            }
        }
    }

    return patches
}
