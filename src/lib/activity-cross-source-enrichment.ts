import type { ActivityItem } from '../types/activity.ts'
import { isUnresolvedActivityName } from './activity-metadata-overlay.ts'
import { watcherIdentityKeys } from './watcher-identity.ts'

interface DonorMetadata {
    name: string
    poster?: string
    genres?: string[]
}

/**
 * Share display metadata already present in the local activity set. This is
 * deliberately display-only: ids, provenance, watch state and deletion
 * routing never change here.
 *
 * One identity pass per item: the keys and the unresolved-name/needy flags
 * are computed once and reused by the apply pass instead of re-deriving them
 * (the previous version called watcherIdentityKeys three times per row).
 * Title-conflict suppression is applied after the donor pass by deleting the
 * ambiguous title keys from the donor index, which is equivalent to skipping
 * each ambiguous key while building it because tt keys are unaffected.
 */
export function enrichActivityItemsByIdentity(items: ActivityItem[]): ActivityItem[] {
    if (items.length < 2) return items
    // Cheap field scan first: a row can only change when its name is
    // unresolved or its poster/genres are missing, so when no row needs
    // anything the identity pass below is pure waste (the common case once
    // upstream metadata has landed). Short-circuit keeps this to property
    // reads for rows that are already known-needy.
    let anyFieldNeedy = false
    for (let i = 0; i < items.length; i++) {
        const item = items[i]
        if (!item.poster || !item.genres?.length || isUnresolvedActivityName(item.name)) {
            anyFieldNeedy = true
            break
        }
    }
    if (!anyFieldNeedy) return items
    const count = items.length
    const keysByIndex = new Array<readonly string[]>(count)
    // Bit 1: row can change (unresolved name, missing poster, or no genres).
    // Bit 2: unresolved name. Rows without bit 1 provably keep their object.
    const flags = new Uint8Array(count)
    const bestByKey = new Map<string, DonorMetadata>()
    // Title key -> first tt seen for it, or '' once a second distinct tt
    // appears (ambiguous). Only the >1 distinction is ever consulted, so a
    // per-title Set is wasted allocation.
    const titleFirstTt = new Map<string, string>()
    let anyNeedy = false
    for (let i = 0; i < count; i++) {
        const item = items[i]
        const keys = watcherIdentityKeys(item)
        keysByIndex[i] = keys
        let titleKey: string | undefined
        let tt: string | undefined
        for (let k = 0; k < keys.length; k++) {
            const key = keys[k]
            if (key.startsWith('tt:')) { if (tt === undefined) tt = key.slice(3) }
            else if (key.startsWith('m:') || key.startsWith('s:')) { if (titleKey === undefined) titleKey = key }
        }
        if (titleKey && tt) {
            const first = titleFirstTt.get(titleKey)
            if (first === undefined) titleFirstTt.set(titleKey, tt)
            else if (first !== '' && first !== tt) titleFirstTt.set(titleKey, '')
        }
        const unresolved = isUnresolvedActivityName(item.name)
        let flag = 0
        if (unresolved) flag |= 2
        if (unresolved || !item.poster || !item.genres?.length) { flag |= 1; anyNeedy = true }
        flags[i] = flag
        if (unresolved) continue
        const poster = item.poster || undefined
        let value: DonorMetadata | undefined
        for (let k = 0; k < keys.length; k++) {
            const key = keys[k]
            const existing = bestByKey.get(key)
            if (!existing) {
                value ??= { name: item.name, poster, genres: item.genres }
                bestByKey.set(key, value)
                continue
            }
            const name = item.name.length > existing.name.length ? item.name : existing.name
            const mergedPoster = existing.poster || poster
            const genres = existing.genres?.length ? existing.genres : item.genres
            if (name === existing.name && mergedPoster === existing.poster && genres === existing.genres) continue
            bestByKey.set(key, { name, poster: mergedPoster, genres })
        }
    }
    if (!anyNeedy) return items
    for (const [titleKey, first] of titleFirstTt) {
        if (first === '') bestByKey.delete(titleKey)
    }
    let next: ActivityItem[] | undefined
    for (let i = 0; i < count; i++) {
        const item = items[i]
        if (!(flags[i] & 1)) {
            if (next) next[i] = item
            continue
        }
        const keys = keysByIndex[i]
        let entry: DonorMetadata | undefined
        for (let k = 0; k < keys.length; k++) {
            entry = bestByKey.get(keys[k])
            if (entry) break
        }
        if (!entry) {
            if (next) next[i] = item
            continue
        }
        const name = (flags[i] & 2) ? entry.name : item.name
        const poster = item.poster || entry.poster
        const genres = item.genres?.length ? item.genres : entry.genres
        const sameGenres = genres === item.genres || (genres?.length === 0 && item.genres?.length === 0)
        if (name === item.name && (!poster || poster === item.poster) && sameGenres) {
            if (next) next[i] = item
            continue
        }
        if (!next) next = items.slice(0, i)
        next[i] = { ...item, name, ...(poster ? { poster } : {}), ...(genres ? { genres } : {}) }
    }
    return next ?? items
}
