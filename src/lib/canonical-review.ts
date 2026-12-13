import type { CanonicalEntry } from '@/api/hydra-providers'
import { normUrl, type Tombstones } from './addon-tombstones'
import type { Account } from '@/types/account'

export interface ReviewSave {
    review: ServerAddonReview
    original: Account
    account: Account
}

export interface ServerAddonReview {
    readonly id?: string
    readonly hash?: string
    readonly positions: readonly number[]
    readonly names: readonly string[]
    readonly current: () => boolean
}

const pending = new Map<string, { review: ServerAddonReview; signature: string }>()
const listeners = new Set<() => void>()

export function subscribeServerAddonReviews(listener: () => void) {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
}

export function getServerAddonReview(id: string): ServerAddonReview | undefined {
    return pending.get(id)?.review
}

export function clearServerAddonReviews(id?: string) {
    if (!pending.size) return
    if (id === undefined) pending.clear()
    else if (!pending.delete(id)) return
    listeners.forEach(listener => listener())
}

export function firstSyncEvidence(entry: CanonicalEntry) {
    const deletes: Tombstones = {}
    const installs = new Set<string>()
    const keys = new Set(entry.addons.map(row => normUrl(row.transportUrl)))
    for (const { urlKey, installSeq, deleteSeq, deleteToken } of entry.actions ?? []) {
        if (!keys.has(urlKey)) continue
        if (installSeq > deleteSeq) installs.add(urlKey)
        const token = Number(deleteToken)
        if (deleteSeq > installSeq && Number.isSafeInteger(token) && token > 0) deletes[urlKey] = token
    }
    return { deletes, installs }
}

export function reviewCandidates(id: string, profile: string | undefined, entry: CanonicalEntry, known: Set<string>, current: () => boolean) {
    const hint = entry.review
    const held = new Set(hint?.positions ?? [])
    if (hint && (typeof hint.id !== 'string' || !hint.id || !held.size || held.size !== hint.positions.length ||
        [...held].some(i => !Number.isInteger(i) || i < 0 || i >= entry.addons.length))) {
        throw new Error('Invalid addon review.')
    }
    const positions: number[] = []
    const rows = entry.addons.filter((row, index) => {
        const key = normUrl(row.transportUrl)
        if (!key || (!held.has(index) && known.has(key))) return false
        known.add(key)
        positions.push(index)
        return true
    })
    if (!rows.length) {
        clearServerAddonReviews(id)
        return { rows, review: undefined }
    }
    const registered = positions.every(index => held.has(index)) ? hint?.id : undefined
    const signature = JSON.stringify([profile, entry.hash, registered, positions])
    const existing = pending.get(id)
    if (existing?.signature === signature && existing.review.current()) return { rows, review: existing.review }
    const names = rows.map((row, index) => {
        const name = row.manifest?.name
        return typeof name === 'string' && name.trim() && !/[/?#@=\\]|:\/\/|[\r\n]/.test(name)
            ? name.trim().slice(0, 100) : `Addon ${index + 1}`
    })
    const review: ServerAddonReview = { names, current, id: registered, hash: entry.hash, positions }
    pending.set(id, { review, signature })
    listeners.forEach(listener => listener())
    return { rows, review }
}
