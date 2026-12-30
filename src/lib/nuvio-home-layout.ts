// Pure raw-RMW helpers for the Nuvio home catalog settings blob
// (`sync_push_home_catalog_settings`, platform `home_catalog_shared`).
// The write source is always the parsed raw blob, spread-preserved: unknown
// top-level and per-item keys survive untouched. No network here.

import { canonicalJsonStringify } from './canonical-json.ts'

export type RawHomeSettings = Record<string, unknown> & { items?: unknown }

export class NuvioDuplicateHomeItemError extends Error {
    constructor(message = 'Nuvio home layout has duplicate catalog rows; refusing to save') {
        super(message)
        this.name = 'NuvioDuplicateHomeItemError'
    }
}

export interface HomeItemIdentity {
    addonId: string
    type: string
    catalogId: string
    isCollection: boolean
    collectionId: string
}

export interface ParsedHomeSettings {
    raw: Record<string, unknown> | null
    updatedAt: string | null
    /** True only for an empty-row response (first-ever save). Malformed existing blobs set malformed instead. */
    noRow: boolean
    malformed: boolean
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === 'object' && !Array.isArray(value)

const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')

export function parseRawHomeSettings(rows: unknown): ParsedHomeSettings {
    const row = Array.isArray(rows) ? rows[0] : rows
    if (row == null) return { raw: null, updatedAt: null, noRow: true, malformed: false }
    if (!isPlainObject(row)) return { raw: null, updatedAt: null, noRow: false, malformed: true }
    // A row that is itself the settings object (no settings_json wrapper).
    let settings: unknown = row.settings_json ?? row.settingsJson ?? row
    if (typeof settings === 'string') {
        try { settings = JSON.parse(settings) } catch { return { raw: null, updatedAt: null, noRow: false, malformed: true } }
    }
    if (!isPlainObject(settings)) return { raw: null, updatedAt: null, noRow: false, malformed: true }
    const updated = row.updated_at ?? row.updatedAt
    return { raw: settings, updatedAt: typeof updated === 'string' ? updated : null, noRow: false, malformed: false }
}

export function homeItemIdentityOf(item: Record<string, unknown>): HomeItemIdentity {
    const isCollection = item.is_collection === true || item.isCollection === true
    return {
        addonId: str(item.addon_id || item.addonId),
        type: str(item.type).toLowerCase(),
        catalogId: str(item.catalog_id || item.catalogId),
        isCollection,
        collectionId: str(item.collection_id || item.collectionId),
    }
}

export function homeItemKey(item: Record<string, unknown>): string {
    return homeIdentityKey(homeItemIdentityOf(item))
}

export function homeIdentityKey(identity: HomeItemIdentity): string {
    if (identity.isCollection) return identity.collectionId ? `collection:${identity.collectionId}` : ''
    return `${identity.addonId}:${identity.type.toLowerCase()}:${identity.catalogId}`
}

export function catalogIdentity(addonId: string, type: string, catalogId: string): HomeItemIdentity {
    return { addonId: str(addonId), type: str(type).toLowerCase(), catalogId: str(catalogId), isCollection: false, collectionId: '' }
}

export function collectionIdentity(collectionId: string): HomeItemIdentity {
    return { addonId: '', type: '', catalogId: '', isCollection: true, collectionId: str(collectionId) }
}

export type HomePatch =
    | { kind: 'setEnabled'; identity: HomeItemIdentity; enabled: boolean }
    | { kind: 'setCustomTitle'; identity: HomeItemIdentity; title: string }
    | { kind: 'reorder'; orderedKeys: string[] }
    | { kind: 'removeItem'; identity: HomeItemIdentity }

function itemsOf(raw: Record<string, unknown>): Array<Record<string, unknown>> {
    if (raw.items === undefined) return []
    if (!Array.isArray(raw.items)) throw new Error('Nuvio home layout items are malformed; refusing to save')
    for (const item of raw.items) {
        if (!isPlainObject(item)) throw new Error('Nuvio home layout items are malformed; refusing to save')
    }
    return raw.items as Array<Record<string, unknown>>
}

function assertNoDuplicates(items: Array<Record<string, unknown>>): void {
    const seen = new Set<string>()
    for (const item of items) {
        const key = homeItemKey(item)
        if (!key) continue
        if (seen.has(key)) throw new NuvioDuplicateHomeItemError()
        seen.add(key)
    }
}

function nextOrder(items: Array<Record<string, unknown>>): number {
    if (items.length === 0) return 0
    let max = -1
    items.forEach((item, i) => {
        const order = Number(item.order)
        max = Math.max(max, Number.isFinite(order) ? order : i)
    })
    return max + 1
}

function canonicalItem(identity: HomeItemIdentity, order: number, enabled: boolean): Record<string, unknown> {
    return identity.isCollection
        ? { addon_id: '', type: '', catalog_id: '', enabled, order, custom_title: '', is_collection: true, collection_id: identity.collectionId }
        : { addon_id: identity.addonId, type: identity.type.toLowerCase(), catalog_id: identity.catalogId, enabled, order, custom_title: '', is_collection: false, collection_id: '' }
}

export function patchHomeCatalogSettings(raw: Record<string, unknown>, patch: HomePatch): Record<string, unknown> {
    if (!isPlainObject(raw)) throw new Error('Nuvio home layout is unavailable; refusing to save')
    const items = itemsOf(raw)
    assertNoDuplicates(items)

    if (patch.kind === 'reorder') {
        const keys = items.map(homeItemKey)
        const wanted = patch.orderedKeys
        if (wanted.length !== keys.length || new Set(wanted).size !== wanted.length || wanted.some(k => !keys.includes(k))) {
            throw new Error('Nuvio home reorder does not match the current rows; reload before saving')
        }
        const byKey = new Map(items.map(item => [homeItemKey(item), item]))
        const nextItems = wanted.map((key, i) => ({ ...byKey.get(key), order: i }))
        return { ...raw, items: nextItems }
    }

    const key = homeIdentityKey(patch.identity)
    if (!key) throw new Error('Nuvio home row has no identity; refusing to save')
    const index = items.findIndex(item => homeItemKey(item) === key)

    if (patch.kind === 'removeItem') {
        if (index === -1) throw new Error('Nuvio home row no longer exists; reload before saving')
        return { ...raw, items: items.filter((_, i) => i !== index) }
    }

    if (patch.kind === 'setEnabled') {
        if (index === -1) {
            // Absence = default-visible: showing needs no row (no-op).
            if (patch.enabled) return { ...raw }
            // Create-on-hide: append the canonical minimal item.
            return { ...raw, items: [...items, canonicalItem(patch.identity, nextOrder(items), false)] }
        }
        const nextItems = items.slice()
        nextItems[index] = { ...items[index], enabled: patch.enabled }
        return { ...raw, items: nextItems }
    }

    // setCustomTitle: absence means default-visible with no custom title, so a
    // first-ever rename creates the canonical row (mirror of create-on-hide,
    // defaulting enabled:true - callers that need a hidden created row emit
    // setEnabled(false) first). Clearing an absent row's title stays a no-op.
    if (index === -1) {
        if (!patch.title) return { ...raw }
        const created = { ...canonicalItem(patch.identity, nextOrder(items), true), custom_title: patch.title }
        return { ...raw, items: [...items, created] }
    }
    const nextItems = items.slice()
    nextItems[index] = { ...items[index], custom_title: patch.title }
    return { ...raw, items: nextItems }
}

export function patchHomeCatalogSettingsMany(raw: Record<string, unknown>, patches: readonly HomePatch[]): Record<string, unknown> {
    return patches.reduce<Record<string, unknown>>((acc, patch) => patchHomeCatalogSettings(acc, patch), { ...raw })
}

/** Legacy top-level keys TVSmart still decodes when `items` is absent. */
export const LEGACY_HOME_KEYS = [
    'catalog_order_keys', 'home_catalog_order', 'catalog_order', 'order',
    'disabled_catalog_keys', 'hidden_catalog_keys', 'catalog_disabled_keys', 'home_catalog_disabled', 'disabled',
] as const

export function hasLegacyHomeKeys(raw: Record<string, unknown>): boolean {
    return LEGACY_HOME_KEYS.some(key => key in raw)
}

/** Append missing source identities to a target raw blob (Merge copy mode). Target rows keep their fields. */
export function mergeHomeSettings(targetRaw: Record<string, unknown>, sourceRaw: Record<string, unknown>): Record<string, unknown> {
    const targetItems = itemsOf(targetRaw)
    const sourceItems = itemsOf(sourceRaw)
    assertNoDuplicates(targetItems)
    assertNoDuplicates(sourceItems)
    const existing = new Set(targetItems.map(homeItemKey))
    let order = nextOrder(targetItems)
    const appended = sourceItems
        .filter(item => { const k = homeItemKey(item); return k && !existing.has(k) })
        .map(item => ({ ...item, order: order++ }))
    if (appended.length === 0) return { ...targetRaw }
    return { ...targetRaw, items: [...targetItems, ...appended] }
}

export { canonicalJsonStringify }

/** Deep-compare helper for readback checks. */
export function homeUnknownKeyMismatch(before: Record<string, unknown>, after: Record<string, unknown>): string | null {
    for (const key of Object.keys(before)) {
        if (key === 'items') continue
        if (!(key in after)) return `top-level key ${key} was lost`
        if (canonicalJsonStringify(before[key]) !== canonicalJsonStringify(after[key])) return `top-level key ${key} changed`
    }
    const afterItems = Array.isArray(after.items) ? after.items as Array<Record<string, unknown>> : []
    const afterByKey = new Map(afterItems.filter(isPlainObject).map(item => [homeItemKey(item), item]))
    const beforeItems = Array.isArray(before.items) ? before.items as Array<Record<string, unknown>> : []
    for (const item of beforeItems) {
        if (!isPlainObject(item)) continue
        const matched = afterByKey.get(homeItemKey(item))
        if (!matched) continue
        for (const key of Object.keys(item)) {
            if (key === 'enabled' || key === 'custom_title' || key === 'order') continue
            if (!(key in matched)) return `item key ${key} was lost`
            if (canonicalJsonStringify(item[key]) !== canonicalJsonStringify(matched[key])) return `item key ${key} changed`
        }
    }
    return null
}
