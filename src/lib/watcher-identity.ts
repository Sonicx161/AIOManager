// Cross-source watcher matching for "also watched" badges and rails.
//
// The same show is addressed differently per platform: Stremio rows carry tt ids,
// Jellyfin rows carry tt ids when metadata resolves but a connection-scoped id
// otherwise, and Nuvio rows carry provider content ids. Exact itemId equality
// therefore undercounts watchers on shared titles (a show "watched by one
// person" while other accounts clearly watched it too).
//
// Matching order: (1) exact itemId, (2) equal tt ids, (3) equal normalized
// title within the same type class (series-like vs movie), mirroring the
// name-based correlation the activity feed already uses within an account.
// Known limit: episode rows whose name is the EPISODE title (Nuvio episodes)
// will not name-match a series-level entry; tt/id paths still cover them.

export interface WatcherItemIdentity {
    itemId: string
    name?: string | null
    type?: string | null
    poster?: string | null
    tmdbId?: number | null
}

/** Canonical identity fields borrowed from sibling rows of the same show. */
export interface CanonicalItemIdentity {
    /** Unique IMDb id for the title group, when exactly one exists. */
    itemId?: string
    /** First non-empty poster among the item's own rows, then canonical siblings. */
    poster?: string
    /** TMDB id from the item's own rows or its canonical sibling. */
    tmdbId?: number
}

const seriesLike = (t?: string | null) => t === 'series' || t === 'anime' || t === 'episode'

export type MediaKind = 'movie' | 'series'

/** The media kind a row type belongs to; unknown types default to movie. */
export function mediaKind(type?: string | null): MediaKind {
    return seriesLike(type) ? 'series' : 'movie'
}

/** A canonical target row; worker-shaped items carry `id` alongside `itemId`. */
export interface CanonicalTargetItem {
    itemId?: string | null
    id?: string | null
    name?: string | null
    type?: string | null
    poster?: string | null
    tmdbId?: number | null
}

/**
 * Canonical map key for a row: `(mediaKind(type), itemId)`. A movie and a
 * series sharing a raw numeric/platform id therefore never share a slot, so
 * neither can inherit the other's artwork, IMDb id, or TMDB id.
 */
export function canonicalItemKey(item: { itemId?: string | null; id?: string | null; type?: string | null }): string | null {
    const raw = item.itemId || item.id
    return raw ? `${mediaKind(item.type)}:${raw}` : null
}

/** Alias kept aligned with the watcherIdentityKeys naming. */
export const watcherItemKey = canonicalItemKey

const titleGroupKey = (item: CanonicalTargetItem): string | null => {
    // Episode rows carry episode titles, never series identity.
    if (item.type === 'episode') return null
    const title = normalizeWatcherTitle(item.name)
    if (!title || !item.type) return null
    return `${seriesLike(item.type) ? 's' : 'm'}:${title}`
}

/**
 * Cross-source canonical identities keyed by `(mediaKind(type), itemId)`: a
 * platform-scoped row (no tt id, no poster) borrows the unique IMDb sibling's
 * id, poster and TMDB id for the same normalized (type class, title). Title
 * groups naming more than one IMDb id stay ambiguous and borrow nothing
 * cross-source. A title-only fallback is rejected outright when the target
 * already carries a positive TMDB id (or an embedded IMDb id) that conflicts
 * with the candidate sibling's.
 *
 * Only `targets` get slots, collected in a single pass over `items`, so
 * callers rendering a handful of visible cards never pay a full double scan.
 */
export function canonicalItemIdentitiesForTargets(
    items: readonly WatcherItemIdentity[],
    targets: readonly CanonicalTargetItem[],
): Map<string, CanonicalItemIdentity> {
    const byKey = new Map<string, CanonicalItemIdentity>()
    const targetKeys = new Set<string>()
    const targetGroups = new Set<string>()
    const targetTtKeys = new Set<string>()
    const infos: Array<{ item: CanonicalTargetItem; key: string; slot: CanonicalItemIdentity }> = []
    for (const item of targets) {
        const key = canonicalItemKey(item)
        if (!key) continue
        const slot = byKey.get(key) || {}
        byKey.set(key, slot)
        targetKeys.add(key)
        infos.push({ item, key, slot })
        const group = titleGroupKey(item)
        if (group) targetGroups.add(group)
        const tt = ttIdOf(item.itemId || item.id)
        if (tt) targetTtKeys.add(`${mediaKind(item.type)}:${tt}`)
    }
    const ttByTitle = new Map<string, Set<string>>()
    const tmdbByTitle = new Map<string, Set<number>>()
    const firstPosterByTt = new Map<string, string>()
    const firstTmdbByTt = new Map<string, number>()
    const firstPosterByTmdb = new Map<string, string>()
    const firstUnidentifiedPosterByTitle = new Map<string, string>()
    for (const item of items) {
        if (!item.itemId) continue
        const kind = mediaKind(item.type)
        const key = `${kind}:${item.itemId}`
        const group = titleGroupKey(item)
        const tt = ttIdOf(item.itemId)
        const kindTt = tt ? `${kind}:${tt}` : null
        const poster = typeof item.poster === 'string' && item.poster.trim() ? item.poster : undefined
        const tmdbId = typeof item.tmdbId === 'number' && item.tmdbId > 0 ? item.tmdbId : undefined
        const kindTmdb = tmdbId !== undefined ? `${kind}:${tmdbId}` : null
        if (targetKeys.has(key)) {
            const slot = byKey.get(key)!
            if (slot.tmdbId === undefined && tmdbId !== undefined) slot.tmdbId = tmdbId
            if (slot.poster === undefined && poster && (slot.tmdbId === undefined || tmdbId === undefined || slot.tmdbId === tmdbId)) {
                slot.poster = poster
            }
        }
        if (group && targetGroups.has(group)) {
            if (tt && kindTt) {
                const ids = ttByTitle.get(group) || new Set<string>()
                ids.add(tt)
                ttByTitle.set(group, ids)
                if (poster && !firstPosterByTt.has(kindTt)) firstPosterByTt.set(kindTt, poster)
                if (tmdbId !== undefined && !firstTmdbByTt.has(kindTt)) firstTmdbByTt.set(kindTt, tmdbId)
            }
            if (tmdbId !== undefined && kindTmdb) {
                const tmdbs = tmdbByTitle.get(group) || new Set<number>()
                tmdbs.add(tmdbId)
                tmdbByTitle.set(group, tmdbs)
                if (poster && !firstPosterByTmdb.has(kindTmdb)) firstPosterByTmdb.set(kindTmdb, poster)
            }
            if (!tt && tmdbId === undefined && poster && !firstUnidentifiedPosterByTitle.has(group)) {
                firstUnidentifiedPosterByTitle.set(group, poster)
            }
        } else if (kindTt && targetTtKeys.has(kindTt)) {
            if (poster && !firstPosterByTt.has(kindTt)) firstPosterByTt.set(kindTt, poster)
            if (tmdbId !== undefined && !firstTmdbByTt.has(kindTt)) firstTmdbByTt.set(kindTt, tmdbId)
        }
    }
    for (const { item, slot } of infos) {
        const raw = item.itemId || item.id!
        const kind = mediaKind(item.type)
        const tt = ttIdOf(raw)
        if (tt) {
            slot.itemId = slot.itemId || (raw.match(/tt\d+/i)?.[0].toLowerCase() ?? raw)
            const kindTt = `${kind}:${tt}`
            if (slot.poster === undefined) slot.poster = firstPosterByTt.get(kindTt)
            if (slot.tmdbId === undefined) slot.tmdbId = firstTmdbByTt.get(kindTt)
            continue
        }
        const group = titleGroupKey(item)
        if (!group) continue
        const ownTmdb = typeof item.tmdbId === 'number' && item.tmdbId > 0 ? item.tmdbId : slot.tmdbId
        const embeddedTt = raw.match(/tt\d+/i)?.[0].toLowerCase()
        const ids = ttByTitle.get(group)
        const tmdbIds = tmdbByTitle.get(group)
        let candidateImdb: string | undefined
        let candidateTmdb: number | undefined
        let candidatePoster: string | undefined
        if (ids && ids.size === 1) {
            const [only] = ids
            const kindTt = `${kind}:${only}`
            const siblingTmdb = firstTmdbByTt.get(kindTt)
            if (embeddedTt && embeddedTt !== only) continue
            if (ownTmdb !== undefined && siblingTmdb !== undefined && ownTmdb !== siblingTmdb) continue
            if (ownTmdb !== undefined && siblingTmdb === undefined && tmdbIds && tmdbIds.size > 1) continue
            candidateImdb = only
            candidateTmdb = siblingTmdb ?? (tmdbIds?.size === 1 ? [...tmdbIds][0] : undefined)
            if (ownTmdb !== undefined && candidateTmdb !== undefined && ownTmdb !== candidateTmdb) continue
            // Keep candidate artwork paired strictly with the matched identity.
            candidatePoster = firstPosterByTt.get(kindTt)
                ?? (candidateTmdb !== undefined ? firstPosterByTmdb.get(`${kind}:${candidateTmdb}`) : undefined)
                ?? (!tmdbIds?.size ? firstUnidentifiedPosterByTitle.get(group) : undefined)
        } else if (!ids?.size) {
            if (ownTmdb !== undefined) {
                candidateTmdb = ownTmdb
                candidatePoster = firstPosterByTmdb.get(`${kind}:${ownTmdb}`)
            } else if (tmdbIds && tmdbIds.size === 1) {
                const [onlyTmdb] = tmdbIds
                candidateTmdb = onlyTmdb
                candidatePoster = firstPosterByTmdb.get(`${kind}:${onlyTmdb}`)
            } else if (!tmdbIds?.size) {
                candidatePoster = firstUnidentifiedPosterByTitle.get(group)
            } else {
                continue
            }
        } else {
            continue
        }
        if (candidateImdb) slot.itemId = candidateImdb
        if (slot.tmdbId === undefined) slot.tmdbId = candidateTmdb
        if (slot.poster === undefined) slot.poster = candidatePoster
    }
    return byKey
}

/** Canonical identities for every item, keyed by `(mediaKind(type), itemId)`. */
export function canonicalItemIdentities(
    items: readonly WatcherItemIdentity[],
): Map<string, CanonicalItemIdentity> {
    return canonicalItemIdentitiesForTargets(items, items)
}

const normalizedTitleCache = new Map<string, string>()

export function normalizeWatcherTitle(name: string | null | undefined): string {
    const key = name || ''
    const cached = normalizedTitleCache.get(key)
    if (cached !== undefined) return cached
    const normalized = key.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
    if (normalizedTitleCache.size >= 8192) normalizedTitleCache.clear()
    normalizedTitleCache.set(key, normalized)
    return normalized
}

export function ttIdOf(itemId: string | null | undefined): string | null {
    if (!itemId) return null
    const match = /^(tt\d+)/i.exec(itemId)
    return match ? match[1].toLowerCase() : null
}

// Per-object memo for the identity keys: the Activity feed recomputes these for
// every item on every metadata-overlay commit and every enrichment pass, and the
// keys are pure functions of (itemId, name, type) on items the pipeline always
// replaces instead of mutating. A WeakMap keeps the memo pinned to the item's own
// lifetime, so a new item object (a fresh name) always recomputes.
const watcherKeysCache = new WeakMap<WatcherItemIdentity, readonly string[]>()

/** Safe identity keys shared by display enrichment and watcher cross-linking. */
export function watcherIdentityKeys(item: WatcherItemIdentity): readonly string[] {
    const cached = watcherKeysCache.get(item)
    if (cached) return cached
    const keys: string[] = []
    const tt = ttIdOf(item.itemId)
    if (tt) keys.push(`tt:${tt}`)
    // Episode names are usually episode titles ("Pilot", "Finale"), so they
    // must never contribute a fuzzy title key. They can still receive metadata
    // through an exact IMDb key or a series row's identity.
    if (!seriesLike(item.type) || item.type === 'series' || item.type === 'anime') {
        const title = normalizeWatcherTitle(item.name)
        if (title) keys.push(`${seriesLike(item.type) ? 's' : 'm'}:${title}`)
    }
    watcherKeysCache.set(item, keys)
    return keys
}

/** List length at which watcher dedupe switches from a linear scan to a temporary Set. */
export const WATCHER_DEDUPE_SET_THRESHOLD = 32

/**
 * Push `watcher` if its id is absent, preserving order and the first object
 * for an id. Lists at or over the threshold reuse a caller-owned id Set for
 * the duration of one build; nothing is retained here.
 */
export function pushWatcherOnce<W extends { id: string }>(
    list: W[],
    watcher: W,
    seenIds?: Set<string>,
): Set<string> | undefined {
    if (seenIds) {
        if (!seenIds.has(watcher.id)) {
            seenIds.add(watcher.id)
            list.push(watcher)
        }
        return seenIds
    }
    if (list.length < WATCHER_DEDUPE_SET_THRESHOLD) {
        if (!list.some(w => w.id === watcher.id)) list.push(watcher)
        return undefined
    }
    const seen = new Set(list.map(w => w.id))
    if (!seen.has(watcher.id)) {
        seen.add(watcher.id)
        list.push(watcher)
    }
    return seen
}

/**
 * Cross-link an exact-key watcher index so keys that refer to the same show
 * (different source identities) share their watchers. Keys are left unchanged so
 * existing `.get(itemId)` lookups keep working; watcher arrays are merged in
 * place. O(keys) via tt and normalized-title grouping instead of pairwise scans.
 */
export function crossLinkWatcherIndex<W extends { id: string }>(
    map: Map<string, W[]>,
    identityByKey: Map<string, WatcherItemIdentity>,
): void {
    if (map.size < 2) return
    const groups = new Map<string, string[]>()
    const titleImdbs = new Map<string, Set<string>>()
    const groupKeyOf = (identity: WatcherItemIdentity): string | null => {
        const tt = ttIdOf(identity.itemId)
        if (tt) return `tt:${tt}`
        const name = normalizeWatcherTitle(identity.name)
        if (!name) return null
        // Only fuzzy-match rows with a known type class; ambiguous rows stay exact-keyed.
        const cls = identity.type ? (seriesLike(identity.type) ? 's' : 'm') : ''
        return cls ? `${cls}:${name}` : null
    }
    // Collect IMDb identities for title groups before grouping. IMDb-keyed rows
    // intentionally live in a separate exact group, but their title still
    // makes a fuzzy tt-less row ambiguous.
    for (const identity of identityByKey.values()) {
        const title = normalizeWatcherTitle(identity.name)
        const tt = ttIdOf(identity.itemId)
        const cls = identity.type ? (seriesLike(identity.type) ? 's' : 'm') : ''
        if (!title || !tt || !cls) continue
        const key = `${cls}:${title}`
        const ids = titleImdbs.get(key) || new Set<string>()
        ids.add(tt)
        titleImdbs.set(key, ids)
    }
    for (const key of map.keys()) {
        const identity = identityByKey.get(key)
        if (!identity) continue
        const groupKey = groupKeyOf(identity)
        if (!groupKey) continue
        const list = groups.get(groupKey)
        if (list) list.push(key)
        else groups.set(groupKey, [key])
    }
    for (const [groupKey, groupKeys] of groups) {
        if (groupKeys.length < 2) continue
        if ((groupKey.startsWith('s:') || groupKey.startsWith('m:')) && (titleImdbs.get(groupKey)?.size || 0) > 1) continue
        const union: W[] = []
        let unionSeen: Set<string> | undefined
        for (const key of groupKeys) {
            for (const watcher of map.get(key) || []) {
                unionSeen = pushWatcherOnce(union, watcher, unionSeen)
            }
        }
        for (const key of groupKeys) {
            map.set(key, union.slice())
        }
    }
}
