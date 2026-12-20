import type { CanonicalEntry } from '@/api/hydra-providers'
import { normUrl, type Tombstones } from './addon-tombstones'
import { getAddonInstanceKey } from './addon-instance-identity'
import type { Account } from '@/types/account'
import type { AddonDescriptor } from '@/types/addon'

export interface ReviewSave {
    review: ServerAddonReview
    original: Account
    account: Account
}

export class ReviewSyncBusyError extends Error {
    constructor() {
        super('A sync is in progress. Wait for it to finish, then try again.')
    }
}

export class ReviewInitialSyncIncompleteError extends Error {
    constructor() {
        super('Your account is still finishing its first sync. Wait for it to complete, then try again.')
    }
}

export class ReviewInitialSyncFailedError extends Error {
    constructor() {
        super("Your account's first sync did not finish. Retry sync, then try again.")
    }
}

// Plain JSON/import clones can reorder object keys. Serialize with sorted keys so
// only a real field change rejects the account compared with the reviewed copy.
function stableAccountSnapshot(account: Account): string {
    return JSON.stringify(account, (_key, value) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return value
        const sorted: Record<string, unknown> = {}
        for (const key of Object.keys(value as Record<string, unknown>).sort()) {
            sorted[key] = (value as Record<string, unknown>)[key]
        }
        return sorted
    })
}

// An import can replace an account with an identical copy while a review is
// saving. Accept that copy only if the entire persisted account still matches.
// An id alone cannot protect a concurrent profile, credential or addon edit.
export function reviewAccountCurrent(save: ReviewSave, accounts: readonly Account[]): boolean {
    const current = accounts.find(account => account.id === save.original.id)
    if (!current || !save.review.current() || getServerAddonReview(current.id) !== save.review) return false
    if (current === save.original) return true
    try {
        return stableAccountSnapshot(current) === stableAccountSnapshot(save.original)
    } catch {
        return false
    }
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

export function reviewCandidates(id: string, profile: string | undefined, entry: CanonicalEntry, known: Set<string>, current: () => boolean, local: readonly AddonDescriptor[] = []) {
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
    // Resolving a removal can also remove other local URLs of the reviewed
    // instance, so the exact same-instance local membership shown with this
    // review is part of its identity. A newer same-instance install after the
    // review was presented must expire it instead of being decided unseen.
    // Keys and normalized URLs only: an identical clone is not a change, and no
    // transport URL text is logged.
    const rowKeys = new Set(rows.map(row => getAddonInstanceKey(row)))
    const localMembership = local
        .filter(addon => rowKeys.has(getAddonInstanceKey(addon)))
        .map(addon => `${getAddonInstanceKey(addon)}\n${normUrl(addon.transportUrl)}`)
        .sort()
    const signature = JSON.stringify([profile, entry.hash, registered, positions, localMembership])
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
