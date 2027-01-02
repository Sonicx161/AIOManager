// Pure raw-RMW helpers for Nuvio collections (`sync_push_collections`).
// Entries are spread-preserved on every edit (unknown keys, folders and
// catalogSources survive). New entries use the official collectionsStore.js
// `normalizeCollection` shape. No network here.

import { canonicalJsonStringify } from './canonical-json.ts'

export interface RawCollectionsPull {
    exists: boolean
    rawList: Array<Record<string, unknown>> | null
    updatedAt: string | null
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === 'object' && !Array.isArray(value)

const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')

const stringOrNull = (value: unknown): string | null => {
    const normalized = value == null ? '' : String(value).trim()
    return normalized || null
}

export const COLLECTION_VIEW_MODES = ['TABBED_GRID', 'ROWS', 'FOLLOW_LAYOUT'] as const

export const COLLECTION_TILE_SHAPES = ['POSTER', 'LANDSCAPE', 'SQUARE'] as const
export type CollectionTileShape = (typeof COLLECTION_TILE_SHAPES)[number]

const OFFICIAL_KEYS = ['id', 'title', 'backdropImageUrl', 'pinToTop', 'focusGlowEnabled', 'viewMode', 'showAllTab', 'folders'] as const

const OFFICIAL_FOLDER_KEYS = [
    'id', 'title', 'coverImageUrl', 'focusGifUrl', 'focusGifEnabled', 'coverEmoji',
    'tileShape', 'hideTitle', 'sources', 'catalogSources', 'heroBackdropUrl', 'heroVideoUrl', 'titleLogoUrl',
] as const

const OFFICIAL_ADDON_SOURCE_KEYS = [
    'provider', 'addonId', 'addonBaseUrl', 'addonName', 'type', 'catalogId', 'catalogName', 'title', 'genre',
] as const

/** Folder fields an edit may change (never id/sources/catalogSources). */
export const COLLECTION_FOLDER_EDITABLE_FIELDS = [
    'title', 'coverImageUrl', 'focusGifUrl', 'focusGifEnabled', 'coverEmoji',
    'tileShape', 'hideTitle', 'heroBackdropUrl', 'heroVideoUrl', 'titleLogoUrl',
] as const

export function parseRawCollections(rows: unknown): RawCollectionsPull {
    const row = Array.isArray(rows) ? rows[0] : rows
    if (row == null) return { exists: false, rawList: null, updatedAt: null }
    if (!isPlainObject(row)) throw new Error('Nuvio collections are malformed; refusing to save')
    let list: unknown = row.collections_json ?? row.collectionsJson
    if (typeof list === 'string') {
        try { list = JSON.parse(list) } catch { throw new Error('Nuvio collections are malformed; refusing to save') }
    }
    if (!Array.isArray(list)) throw new Error('Nuvio collections are malformed; refusing to save')
    for (const entry of list) {
        if (!isPlainObject(entry)) throw new Error('Nuvio collections are malformed; refusing to save')
    }
    const updated = row.updated_at ?? row.updatedAt
    return { exists: true, rawList: [...list] as Array<Record<string, unknown>>, updatedAt: typeof updated === 'string' ? updated : null }
}

/** Official collectionsStore.js normalizePosterShape. */
export function normalizeTileShape(value: unknown): CollectionTileShape {
    const normalized = str(value).toUpperCase()
    if (normalized === 'LANDSCAPE' || normalized === 'WIDE') return 'LANDSCAPE'
    if (normalized === 'POSTER') return 'POSTER'
    return 'SQUARE'
}

/**
 * Official addon branch of normalizeCollectionSource, spread-preserving
 * unknown keys (the raw-RMW contract beats the official drop-unknowns
 * normalize). Returns null for non-addon or incomplete sources.
 */
export function normalizeAddonCatalogSource(source: unknown): Record<string, unknown> | null {
    if (!isPlainObject(source)) return null
    const provider = str(source.provider || 'addon').toLowerCase()
    if (provider !== 'addon') return null
    const addonBaseUrl = stringOrNull(
        source.addonBaseUrl || source.addon_base_url || source.baseUrl || source.base_url || source.addonUrl || source.url,
    )
    const addonId = str(source.addonId || source.addon_id || addonBaseUrl)
    const type = str(source.type || source.apiType || source.api_type).toLowerCase()
    const catalogId = str(source.catalogId || source.catalog_id)
    if (!addonId || !type || !catalogId) return null
    return {
        ...source,
        provider: 'addon',
        addonId,
        addonBaseUrl,
        addonName: stringOrNull(source.addonName || source.addon_name || source.providerName),
        type,
        catalogId,
        catalogName: stringOrNull(source.catalogName || source.catalog_name || source.title || source.name),
        title: str(source.title || source.catalogName || source.catalog_name || source.name),
        genre: stringOrNull(source.genre),
    }
}

const isAddonLikeSource = (source: unknown): source is Record<string, unknown> => {
    if (!isPlainObject(source)) return false
    const provider = str(source.provider).toLowerCase()
    return provider === '' || provider === 'addon'
}

/** Stable identity of an addon catalog source (alias spellings normalized). */
export function addonCatalogSourceKey(source: unknown): string {
    if (!isPlainObject(source)) return ''
    const addonBaseUrl = str(source.addonBaseUrl || source.addon_base_url || source.baseUrl || source.base_url || source.addonUrl || source.url)
    const addonId = str(source.addonId || source.addon_id || addonBaseUrl)
    const type = str(source.type || source.apiType || source.api_type).toLowerCase()
    const catalogId = str(source.catalogId || source.catalog_id)
    return JSON.stringify([addonBaseUrl, addonId, type, catalogId])
}

/** Official withCatalogSources projection of one folder's addon sources. */
export function deriveCatalogSources(sources: readonly unknown[]): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = []
    for (const source of sources) {
        if (!isAddonLikeSource(source)) continue
        const normalized = normalizeAddonCatalogSource(source)
        if (!normalized) continue
        out.push({
            addonId: normalized.addonId,
            addonBaseUrl: normalized.addonBaseUrl || null,
            addonName: normalized.addonName || null,
            type: normalized.type,
            catalogId: normalized.catalogId,
            catalogName: normalized.catalogName || null,
            title: normalized.title || normalized.catalogName || null,
            genre: normalized.genre || null,
        })
    }
    return out
}

/**
 * Effective folder sources: the primary `sources` list when non-empty,
 * otherwise the legacy `catalogSources` mirror materialized as addon
 * sources (official getCollectionFolderSources). Raw entries are
 * spread-preserved; nothing is dropped.
 */
function effectiveFolderSources(folder: Record<string, unknown>): unknown[] {
    if (Array.isArray(folder.sources) && folder.sources.length > 0) return [...folder.sources]
    if (Array.isArray(folder.catalogSources)) {
        return folder.catalogSources.map(entry => {
            if (!isPlainObject(entry)) return entry
            return normalizeAddonCatalogSource({ ...entry, provider: 'addon' }) ?? { ...entry, provider: 'addon' }
        })
    }
    return []
}

export function getCollectionFolderSources(folder: Record<string, unknown>): Array<Record<string, unknown>> {
    return effectiveFolderSources(folder).filter(isPlainObject).map(source => ({ ...source }))
}

/**
 * Regenerate the derived `catalogSources` mirror from a folder's primary
 * sources (official withCatalogSources). A legacy folder whose `sources`
 * is empty/missing keeps its raw `catalogSources` untouched.
 */
export function withCatalogSources(folder: Record<string, unknown>): Record<string, unknown> {
    if (Array.isArray(folder.sources) && folder.sources.length > 0) {
        return { ...folder, catalogSources: deriveCatalogSources(folder.sources) }
    }
    return { ...folder }
}

/** Official normalizeFolder defaults for a fresh folder. */
export function createCollectionFolderEntry(title: string, id: string): Record<string, unknown> {
    return {
        id,
        title: str(title),
        coverImageUrl: null,
        focusGifUrl: null,
        focusGifEnabled: true,
        coverEmoji: null,
        tileShape: 'SQUARE',
        hideTitle: false,
        sources: [],
        catalogSources: [],
        heroBackdropUrl: null,
        heroVideoUrl: null,
        titleLogoUrl: null,
    }
}

/** Normalize a new folder entry to the official shape, spread-preserving unknowns. */
export function normalizeCollectionFolder(entry: unknown): Record<string, unknown> {
    if (!isPlainObject(entry)) throw new Error('New Nuvio folder is malformed; refusing to save')
    const id = str(entry.id)
    if (!id) throw new Error('New Nuvio folder has no id; refusing to save')
    const title = str(entry.title)
    if (!title) throw new Error('New Nuvio folder title is required; refusing to save')
    const rawSources = Array.isArray(entry.sources) ? entry.sources : []
    const sources = rawSources.map(source => {
        if (isAddonLikeSource(source)) {
            const normalized = normalizeAddonCatalogSource(source)
            if (!normalized) throw new Error('New Nuvio folder has an incomplete addon catalog source; refusing to save')
            return normalized
        }
        return isPlainObject(source) ? { ...source } : source
    })
    const folder: Record<string, unknown> = {
        ...entry,
        id,
        title,
        coverImageUrl: stringOrNull(entry.coverImageUrl),
        focusGifUrl: stringOrNull(entry.focusGifUrl),
        focusGifEnabled: entry.focusGifEnabled !== false,
        coverEmoji: stringOrNull(entry.coverEmoji),
        tileShape: normalizeTileShape(entry.tileShape),
        hideTitle: Boolean(entry.hideTitle),
        sources,
        heroBackdropUrl: stringOrNull(entry.heroBackdropUrl),
        heroVideoUrl: stringOrNull(entry.heroVideoUrl),
        titleLogoUrl: stringOrNull(entry.titleLogoUrl),
    }
    if (sources.length > 0) folder.catalogSources = deriveCatalogSources(sources)
    else if (!('catalogSources' in entry) || entry.catalogSources === undefined) folder.catalogSources = []
    else folder.catalogSources = structuredCloneSafe(entry.catalogSources)
    return folder
}

const cloneSourceList = (sources: readonly unknown[]): unknown[] =>
    sources.map(source => (isPlainObject(source) ? { ...source } : source))

/** Spread-preserving rename/edit of one folder's editable fields. */
export function editCollectionFolder(
    folder: Record<string, unknown>,
    fields: Record<string, unknown>,
): Record<string, unknown> {
    if (!isPlainObject(folder)) throw new Error('Nuvio folder is malformed; refusing to save')
    for (const key of Object.keys(fields)) {
        if (!(COLLECTION_FOLDER_EDITABLE_FIELDS as readonly string[]).includes(key)) {
            throw new Error(`Unknown folder field ${key}; refusing to save`)
        }
    }
    const next: Record<string, unknown> = { ...folder }
    if ('title' in fields) {
        const title = str(fields.title)
        if (!title) throw new Error('Nuvio folder title is required; refusing to save')
        next.title = title
    }
    if ('tileShape' in fields) next.tileShape = normalizeTileShape(fields.tileShape)
    for (const key of ['coverImageUrl', 'focusGifUrl', 'coverEmoji', 'heroBackdropUrl', 'heroVideoUrl', 'titleLogoUrl'] as const) {
        if (key in fields) next[key] = stringOrNull(fields[key])
    }
    if ('focusGifEnabled' in fields) next.focusGifEnabled = fields.focusGifEnabled !== false
    if ('hideTitle' in fields) next.hideTitle = Boolean(fields.hideTitle)
    return withCatalogSources(next)
}

/** Append a collection folder (unique id enforced), spread-preserving the collection. */
export function addFolderToCollection(
    collection: Record<string, unknown>,
    folderEntry: unknown,
): Record<string, unknown> {
    if (!isPlainObject(collection)) throw new Error('Nuvio collection is malformed; refusing to save')
    if ('folders' in collection && !Array.isArray(collection.folders)) {
        throw new Error('Nuvio collection folders are malformed; refusing to save')
    }
    const folders = Array.isArray(collection.folders) ? collection.folders : []
    const folder = normalizeCollectionFolder(folderEntry)
    if (folders.some(entry => isPlainObject(entry) && str(entry.id) === folder.id)) {
        throw new Error('A Nuvio folder with that id already exists; refusing to save')
    }
    return { ...collection, folders: [...cloneSourceList(folders), folder] }
}

export function addAddonSourceToFolder(
    folder: Record<string, unknown>,
    sourceInput: unknown,
): Record<string, unknown> {
    if (!isPlainObject(folder)) throw new Error('Nuvio folder is malformed; refusing to save')
    if (isPlainObject(sourceInput) && str(sourceInput.provider) && str(sourceInput.provider).toLowerCase() !== 'addon') {
        throw new Error('Only addon catalog sources can be added to a Nuvio folder; refusing to save')
    }
    const normalized = normalizeAddonCatalogSource(sourceInput)
    if (!normalized) throw new Error('Incomplete addon catalog source; refusing to save')
    const sources = cloneSourceList(effectiveFolderSources(folder))
    const key = addonCatalogSourceKey(normalized)
    if (sources.some(source => isAddonLikeSource(source) && addonCatalogSourceKey(source) === key)) {
        throw new Error('That addon catalog is already a source in this folder; refusing to save')
    }
    sources.push(normalized)
    return { ...folder, sources, catalogSources: deriveCatalogSources(sources) }
}

export function removeAddonSourceFromFolder(
    folder: Record<string, unknown>,
    sourceKey: string,
): Record<string, unknown> {
    if (!isPlainObject(folder)) throw new Error('Nuvio folder is malformed; refusing to save')
    const sources = cloneSourceList(effectiveFolderSources(folder))
    const index = sources.findIndex(source => isAddonLikeSource(source) && addonCatalogSourceKey(source) === sourceKey)
    if (index === -1) throw new Error('Nuvio folder source no longer exists; reload before saving')
    sources.splice(index, 1)
    return { ...folder, sources, catalogSources: deriveCatalogSources(sources) }
}

/** Reorder addon sources among their own slots; non-addon sources stay verbatim in place. */
export function reorderAddonSourcesInFolder(
    folder: Record<string, unknown>,
    orderedSourceKeys: readonly string[],
): Record<string, unknown> {
    if (!isPlainObject(folder)) throw new Error('Nuvio folder is malformed; refusing to save')
    const sources = cloneSourceList(effectiveFolderSources(folder))
    const queues = new Map<string, unknown[]>()
    for (const source of sources) {
        if (!isAddonLikeSource(source)) continue
        const key = addonCatalogSourceKey(source)
        const queue = queues.get(key) ?? []
        queue.push(source)
        queues.set(key, queue)
    }
    const currentKeys = sources.filter(isAddonLikeSource).map(source => addonCatalogSourceKey(source))
    const wantedCounts = new Map<string, number>()
    for (const key of orderedSourceKeys) wantedCounts.set(key, (wantedCounts.get(key) ?? 0) + 1)
    const matches = orderedSourceKeys.length === currentKeys.length
        && currentKeys.every(key => {
            const remaining = wantedCounts.get(key) ?? 0
            if (remaining <= 0) return false
            wantedCounts.set(key, remaining - 1)
            return true
        })
    if (!matches) throw new Error('Nuvio folder source reorder does not match the current sources; reload before saving')
    const nextAddonSources = orderedSourceKeys.map(key => (queues.get(key) as unknown[]).shift() as unknown)
    let addonIndex = 0
    const nextSources = sources.map(source => (isAddonLikeSource(source) ? nextAddonSources[addonIndex++] : source))
    return { ...folder, sources: nextSources, catalogSources: deriveCatalogSources(nextSources) }
}

export type CollectionPatch =
    | { kind: 'create'; entry: Record<string, unknown> }
    | { kind: 'rename'; id: string; title: string }
    | { kind: 'setFields'; id: string; fields: Record<string, unknown> }
    | { kind: 'reorder'; orderedIds: string[] }
    | { kind: 'delete'; id: string }
    | { kind: 'replaceAll'; list: Array<Record<string, unknown>> }
    | { kind: 'addFolder'; collectionId: string; folder: Record<string, unknown> }
    | { kind: 'editFolder'; collectionId: string; folderId: string; fields: Record<string, unknown> }
    | { kind: 'reorderFolders'; collectionId: string; orderedFolderIds: string[] }
    | { kind: 'removeFolder'; collectionId: string; folderId: string }
    | { kind: 'addFolderSource'; collectionId: string; folderId: string; source: Record<string, unknown> }
    | { kind: 'removeFolderSource'; collectionId: string; folderId: string; sourceKey: string }
    | { kind: 'reorderFolderSources'; collectionId: string; folderId: string; orderedSourceKeys: string[] }

function entryId(entry: Record<string, unknown>): string {
    return str(entry.id)
}

function assertUniqueIds(list: readonly Record<string, unknown>[]): void {
    const seen = new Set<string>()
    for (const entry of list) {
        const id = entryId(entry)
        if (!id) continue
        if (seen.has(id)) throw new Error('Nuvio collections have duplicate ids; refusing to save')
        seen.add(id)
    }
}

function collectionFolders(collection: Record<string, unknown>): unknown[] {
    if (!('folders' in collection)) return []
    if (!Array.isArray(collection.folders)) throw new Error('Nuvio collection folders are malformed; refusing to save')
    return collection.folders
}

function findFolderIndex(folders: readonly unknown[], folderId: string): number {
    const matches = folders
        .map((folder, i) => (isPlainObject(folder) && str(folder.id) === folderId ? i : -1))
        .filter(i => i !== -1)
    if (matches.length === 0) throw new Error('Nuvio folder no longer exists; reload before saving')
    if (matches.length > 1) throw new Error('Nuvio collection has duplicate folder ids; refusing to save')
    return matches[0]
}

function findIndex(list: readonly Record<string, unknown>[], id: string): number {
    const matches = list.map((entry, i) => (entryId(entry) === id ? i : -1)).filter(i => i !== -1)
    if (matches.length === 0) throw new Error('Nuvio collection no longer exists; reload before saving')
    if (matches.length > 1) throw new Error('Nuvio collections have duplicate ids; refusing to save')
    return matches[0]
}

/** Official collectionsStore.js normalizeCollection defaults for a fresh entry. */
export function createCollectionEntry(
    existingRawList: readonly Record<string, unknown>[],
    title: string,
    id: string,
): Record<string, unknown> {
    // Template-clone: carry unknown keys from an existing entry (never its
    // official fields, folders or identity) so future keys survive a create.
    const template = existingRawList.find(isPlainObject)
    const unknown: Record<string, unknown> = {}
    if (template) {
        for (const [key, value] of Object.entries(template)) {
            if (!(OFFICIAL_KEYS as readonly string[]).includes(key)) unknown[key] = structuredCloneSafe(value)
        }
    }
    return {
        ...unknown,
        id,
        title: str(title),
        backdropImageUrl: null,
        pinToTop: false,
        focusGlowEnabled: true,
        viewMode: 'TABBED_GRID',
        showAllTab: true,
        folders: [],
    }
}

function structuredCloneSafe<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T
}

function patchFolderInCollection(
    list: readonly Record<string, unknown>[],
    collectionId: string,
    folderId: string,
    apply: (folder: Record<string, unknown>) => Record<string, unknown>,
): Array<Record<string, unknown>> {
    const collectionIndex = findIndex(list, collectionId)
    const collection = list[collectionIndex]
    const folders = collectionFolders(collection)
    const folderIndex = findFolderIndex(folders, folderId)
    const folder = folders[folderIndex]
    if (!isPlainObject(folder)) throw new Error('Nuvio folder is malformed; refusing to save')
    const nextFolders = folders.slice()
    nextFolders[folderIndex] = apply(folder)
    const next = list.slice()
    next[collectionIndex] = { ...collection, folders: nextFolders }
    return next
}

export function patchCollections(
    rawList: readonly Record<string, unknown>[],
    patch: CollectionPatch,
): Array<Record<string, unknown>> {
    const list = [...rawList]
    assertUniqueIds(list)

    switch (patch.kind) {
        case 'create': {
            const id = entryId(patch.entry)
            if (!id) throw new Error('New Nuvio collection has no id; refusing to save')
            if (list.some(entry => entryId(entry) === id)) throw new Error('A Nuvio collection with that id already exists; refusing to save')
            // Folders of a just-created collection ride the create patch, so
            // validate them exactly like addFolder (normalizeCollectionFolder:
            // non-empty trimmed title/id, addon source shape) plus unique ids.
            // Unknown keys still raw-spread via normalizeCollectionFolder.
            if (!('folders' in patch.entry)) return [...list, { ...patch.entry }]
            const seenFolderIds = new Set<string>()
            const folders = collectionFolders(patch.entry).map(folder => {
                const normalized = normalizeCollectionFolder(folder)
                const folderId = str(normalized.id)
                if (seenFolderIds.has(folderId)) throw new Error('Nuvio collection has duplicate folder ids; refusing to save')
                seenFolderIds.add(folderId)
                return normalized
            })
            return [...list, { ...patch.entry, folders }]
        }
        case 'rename': {
            const i = findIndex(list, patch.id)
            const next = list.slice()
            next[i] = { ...list[i], title: patch.title }
            return next
        }
        case 'setFields': {
            const i = findIndex(list, patch.id)
            const next = list.slice()
            next[i] = { ...list[i], ...patch.fields }
            return next
        }
        case 'delete': {
            const i = findIndex(list, patch.id)
            return list.filter((_, idx) => idx !== i)
        }
        case 'reorder': {
            const ids = list.map(entryId)
            const wanted = patch.orderedIds
            if (wanted.length !== ids.length || new Set(wanted).size !== wanted.length || wanted.some(id => !ids.includes(id))) {
                throw new Error('Nuvio collections reorder does not match the current collections; reload before saving')
            }
            const byId = new Map(list.map(entry => [entryId(entry), entry]))
            return wanted.map(id => byId.get(id) as Record<string, unknown>)
        }
        case 'replaceAll': {
            assertUniqueIds(patch.list)
            return patch.list.map(entry => ({ ...entry }))
        }
        case 'addFolder': {
            const i = findIndex(list, patch.collectionId)
            const next = list.slice()
            next[i] = addFolderToCollection(list[i], patch.folder)
            return next
        }
        case 'editFolder': {
            return patchFolderInCollection(list, patch.collectionId, patch.folderId, folder =>
                editCollectionFolder(folder, patch.fields))
        }
        case 'removeFolder': {
            const i = findIndex(list, patch.collectionId)
            const folders = collectionFolders(list[i])
            const folderIndex = findFolderIndex(folders, patch.folderId)
            const next = list.slice()
            next[i] = { ...list[i], folders: folders.filter((_, idx) => idx !== folderIndex) }
            return next
        }
        case 'reorderFolders': {
            const i = findIndex(list, patch.collectionId)
            const folders = collectionFolders(list[i])
            const ids = folders.map(folder => (isPlainObject(folder) ? str(folder.id) : ''))
            if (ids.some(id => !id) || new Set(ids).size !== ids.length) {
                throw new Error('Nuvio collection has duplicate or missing folder ids; refusing to save')
            }
            const wanted = patch.orderedFolderIds
            if (wanted.length !== ids.length || new Set(wanted).size !== wanted.length || wanted.some(id => !ids.includes(id))) {
                throw new Error('Nuvio folder reorder does not match the current folders; reload before saving')
            }
            const byId = new Map(folders.map(folder => [str((folder as Record<string, unknown>).id), folder]))
            const next = list.slice()
            next[i] = { ...list[i], folders: wanted.map(id => byId.get(id)) }
            return next
        }
        case 'addFolderSource': {
            return patchFolderInCollection(list, patch.collectionId, patch.folderId, folder =>
                addAddonSourceToFolder(folder, patch.source))
        }
        case 'removeFolderSource': {
            return patchFolderInCollection(list, patch.collectionId, patch.folderId, folder =>
                removeAddonSourceFromFolder(folder, patch.sourceKey))
        }
        case 'reorderFolderSources': {
            return patchFolderInCollection(list, patch.collectionId, patch.folderId, folder =>
                reorderAddonSourcesInFolder(folder, patch.orderedSourceKeys))
        }
    }
}

export function patchCollectionsMany(
    rawList: readonly Record<string, unknown>[],
    patches: readonly CollectionPatch[],
): Array<Record<string, unknown>> {
    return patches.reduce<Array<Record<string, unknown>>>((acc, patch) => patchCollections(acc, patch), rawList.map(entry => entry))
}

/**
 * Folder-level patches that turn `before`'s folders into `after`'s,
 * identity-based so they replay on a fresh pull. Untouched folders and
 * non-addon sources are never targeted; created/deleted collections are
 * the caller's concern (their folders ride the create/delete patch).
 */
export function folderPatchesForCollection(
    collectionId: string,
    before: Record<string, unknown>,
    after: Record<string, unknown>,
): CollectionPatch[] {
    const patches: CollectionPatch[] = []
    const beforeFolders = Array.isArray(before.folders) ? before.folders : []
    const afterFolders = Array.isArray(after.folders) ? after.folders : []
    if (canonicalJsonStringify(beforeFolders) === canonicalJsonStringify(afterFolders)) return patches

    const queueById = (folders: readonly unknown[]): Map<string, unknown[]> => {
        const map = new Map<string, unknown[]>()
        for (const folder of folders) {
            const id = isPlainObject(folder) ? str(folder.id) : ''
            const queue = map.get(id) ?? []
            queue.push(folder)
            map.set(id, queue)
        }
        return map
    }
    const beforeQueues = queueById(beforeFolders)
    const afterQueues = queueById(afterFolders)
    // Clone the queues: matched pairs consume the before side below.
    const remainingBefore = new Map([...beforeQueues].map(([id, queue]) => [id, [...queue]]))
    const remainingAfter = new Map([...afterQueues].map(([id, queue]) => [id, [...queue]]))

    for (const folder of beforeFolders) {
        const id = isPlainObject(folder) ? str(folder.id) : ''
        if (!remainingAfter.has(id)) patches.push({ kind: 'removeFolder', collectionId, folderId: id })
    }
    for (const folder of afterFolders) {
        const id = isPlainObject(folder) ? str(folder.id) : ''
        if (!beforeQueues.has(id)) {
            patches.push({ kind: 'addFolder', collectionId, folder: isPlainObject(folder) ? { ...folder } : folder as never })
        }
    }

    for (const afterFolder of afterFolders) {
        if (!isPlainObject(afterFolder)) continue
        const id = str(afterFolder.id)
        const beforeQueue = remainingBefore.get(id)
        const beforeFolder = beforeQueue?.shift()
        if (!isPlainObject(beforeFolder)) continue

        const fields: Record<string, unknown> = {}
        for (const key of COLLECTION_FOLDER_EDITABLE_FIELDS) {
            if (canonicalJsonStringify(beforeFolder[key]) !== canonicalJsonStringify(afterFolder[key])) {
                fields[key] = afterFolder[key]
            }
        }
        if (Object.keys(fields).length > 0) patches.push({ kind: 'editFolder', collectionId, folderId: id, fields })

        const beforeAddon = effectiveFolderSources(beforeFolder).filter(isAddonLikeSource)
        const afterAddon = effectiveFolderSources(afterFolder).filter(isAddonLikeSource)
        if (canonicalJsonStringify(beforeAddon.map(s => addonCatalogSourceKey(s)))
            === canonicalJsonStringify(afterAddon.map(s => addonCatalogSourceKey(s)))
            && canonicalJsonStringify(beforeAddon) === canonicalJsonStringify(afterAddon)) {
            continue
        }
        const countOf = (sources: readonly Record<string, unknown>[]): Map<string, number> => {
            const counts = new Map<string, number>()
            for (const source of sources) {
                const key = addonCatalogSourceKey(source)
                counts.set(key, (counts.get(key) ?? 0) + 1)
            }
            return counts
        }
        const afterCounts = countOf(afterAddon)
        const removedKeys: string[] = []
        for (const source of beforeAddon) {
            const key = addonCatalogSourceKey(source)
            const remaining = afterCounts.get(key) ?? 0
            if (remaining > 0) afterCounts.set(key, remaining - 1)
            else removedKeys.push(key)
        }
        const beforeCounts = countOf(beforeAddon)
        const addedSources: Array<Record<string, unknown>> = []
        for (const source of afterAddon) {
            const key = addonCatalogSourceKey(source)
            const remaining = beforeCounts.get(key) ?? 0
            if (remaining > 0) beforeCounts.set(key, remaining - 1)
            else addedSources.push({ ...source })
        }
        for (const sourceKey of removedKeys) patches.push({ kind: 'removeFolderSource', collectionId, folderId: id, sourceKey })
        for (const source of addedSources) patches.push({ kind: 'addFolderSource', collectionId, folderId: id, source })
        const simulatedKeys = beforeAddon.map(source => addonCatalogSourceKey(source))
        for (const key of removedKeys) simulatedKeys.splice(simulatedKeys.indexOf(key), 1)
        for (const source of addedSources) simulatedKeys.push(addonCatalogSourceKey(source))
        const wantedKeys = afterAddon.map(source => addonCatalogSourceKey(source))
        if (JSON.stringify(simulatedKeys) !== JSON.stringify(wantedKeys)) {
            patches.push({ kind: 'reorderFolderSources', collectionId, folderId: id, orderedSourceKeys: wantedKeys })
        }
    }

    const beforeIds = beforeFolders.map(folder => (isPlainObject(folder) ? str(folder.id) : ''))
    const afterIds = afterFolders.map(folder => (isPlainObject(folder) ? str(folder.id) : ''))
    const surviving = new Map<string, number>()
    for (const id of afterIds) surviving.set(id, (surviving.get(id) ?? 0) + 1)
    const simulatedIds: string[] = []
    for (const id of beforeIds) {
        const remaining = surviving.get(id) ?? 0
        if (remaining > 0) {
            surviving.set(id, remaining - 1)
            simulatedIds.push(id)
        }
    }
    for (const folder of afterFolders) {
        const id = isPlainObject(folder) ? str(folder.id) : ''
        if (!beforeQueues.has(id)) simulatedIds.push(id)
    }
    if (JSON.stringify(simulatedIds) !== JSON.stringify(afterIds)
        && afterIds.every(id => id)
        && new Set(afterIds).size === afterIds.length) {
        patches.push({ kind: 'reorderFolders', collectionId, orderedFolderIds: afterIds })
    }
    return patches
}

/** Append source collections whose id is absent from the target (Merge copy). Target entries keep their fields. */
export function mergeCollections(
    targetRaw: readonly Record<string, unknown>[],
    sourceRaw: readonly Record<string, unknown>[],
): Array<Record<string, unknown>> {
    assertUniqueIds(targetRaw)
    assertUniqueIds(sourceRaw)
    const existing = new Set(targetRaw.map(entryId))
    const appended = sourceRaw
        .filter(entry => { const id = entryId(entry); return id && !existing.has(id) })
        .map(entry => structuredCloneSafe(entry))
    return [...targetRaw.map(entry => ({ ...entry })), ...appended]
}

export { canonicalJsonStringify }

function foldersUnknownKeyMismatch(before: unknown, after: unknown): string | null {
    if (canonicalJsonStringify(before) === canonicalJsonStringify(after)) return null
    if (!Array.isArray(before) || !Array.isArray(after)) return 'collection key folders changed'

    const queues = new Map<string, unknown[]>()
    for (const folder of after) {
        const id = isPlainObject(folder) ? str(folder.id) : ''
        const queue = queues.get(id) ?? []
        queue.push(folder)
        queues.set(id, queue)
    }
    for (const beforeFolder of before) {
        const id = isPlainObject(beforeFolder) ? str(beforeFolder.id) : ''
        // A folder absent from the readback was deleted by the patch(es)
        // being verified (or by the caller on purpose); targeted deletes
        // are indistinguishable here, so only surviving folders are checked.
        const afterFolder = queues.get(id)?.shift()
        if (afterFolder === undefined) continue
        if (!isPlainObject(beforeFolder) || !isPlainObject(afterFolder)) {
            if (canonicalJsonStringify(beforeFolder) !== canonicalJsonStringify(afterFolder)) {
                return 'collection key folders changed'
            }
            continue
        }
        for (const key of Object.keys(beforeFolder)) {
            if ((OFFICIAL_FOLDER_KEYS as readonly string[]).includes(key)) continue
            if (!(key in afterFolder)) return `folder key ${key} was lost`
            if (canonicalJsonStringify(beforeFolder[key]) !== canonicalJsonStringify(afterFolder[key])) {
                return `folder key ${key} changed`
            }
        }
        const beforeSources = effectiveFolderSources(beforeFolder)
        const afterSources = effectiveFolderSources(afterFolder)
        const remaining = new Map<string, number>()
        const addons = new Map<string, Array<Record<string, unknown>>>()
        // Build stacks backwards so duplicate addon identities match in readback order.
        for (let i = afterSources.length - 1; i >= 0; i--) {
            const source = afterSources[i]
            if (isAddonLikeSource(source)) {
                const key = addonCatalogSourceKey(source)
                const stack = addons.get(key)
                if (stack) stack.push(source)
                else addons.set(key, [source])
            } else {
                const key = canonicalJsonStringify(source)
                remaining.set(key, (remaining.get(key) ?? 0) + 1)
            }
        }
        for (const source of beforeSources) {
            if (isAddonLikeSource(source)) continue
            const key = canonicalJsonStringify(source)
            const count = remaining.get(key)
            if (!count) return 'non-addon folder source was lost'
            remaining.set(key, count - 1)
        }
        for (const source of beforeSources) {
            if (!isAddonLikeSource(source)) continue
            const matched = addons.get(addonCatalogSourceKey(source))?.pop()
            if (!matched) continue
            for (const sourceKey of Object.keys(source)) {
                if ((OFFICIAL_ADDON_SOURCE_KEYS as readonly string[]).includes(sourceKey)) continue
                if (!(sourceKey in matched)) return `folder source key ${sourceKey} was lost`
                if (canonicalJsonStringify(source[sourceKey]) !== canonicalJsonStringify(matched[sourceKey])) {
                    return `folder source key ${sourceKey} changed`
                }
            }
        }
        const beforeHasSources = Array.isArray(beforeFolder.sources) && beforeFolder.sources.length > 0
        const afterHasSources = Array.isArray(afterFolder.sources) && afterFolder.sources.length > 0
        if (!beforeHasSources && !afterHasSources) {
            if (canonicalJsonStringify(beforeFolder.catalogSources) !== canonicalJsonStringify(afterFolder.catalogSources)) {
                return 'folder key catalogSources changed'
            }
        }
    }
    return null
}

/** Unknown per-entry keys (anything but the fields a patch may touch) must survive a readback. */
export function collectionsUnknownKeyMismatch(
    before: readonly Record<string, unknown>[],
    after: readonly Record<string, unknown>[],
): string | null {
    const afterById = new Map(after.filter(isPlainObject).map(entry => [entryId(entry), entry]))
    for (const entry of before) {
        const matched = afterById.get(entryId(entry))
        if (!matched) continue
        for (const key of Object.keys(entry)) {
            if (key === 'title' || key === 'pinToTop' || key === 'viewMode' || key === 'showAllTab' || key === 'backdropImageUrl' || key === 'focusGlowEnabled') continue
            if (key === 'folders') {
                const mismatch = foldersUnknownKeyMismatch(entry[key], matched[key])
                if (mismatch) return mismatch
                continue
            }
            if (!(key in matched)) return `collection key ${key} was lost`
            if (canonicalJsonStringify(entry[key]) !== canonicalJsonStringify(matched[key])) return `collection key ${key} changed`
        }
    }
    return null
}
