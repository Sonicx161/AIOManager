import { createHash } from 'node:crypto'

// One in-process write lock per Stremio account, shared by Hydra mutations and
// Autopilot so two full-collection writers cannot interleave and lose an update.
const tails = new Map()

function acquire(key) {
    const previous = tails.get(key) || Promise.resolve()
    let release
    const current = new Promise(resolve => { release = resolve })
    const tail = previous.then(() => current)
    tails.set(key, tail)
    return previous.then(() => () => {
        release()
        if (tails.get(key) === tail) tails.delete(key)
    })
}

// The account id alone identifies the account; the auth key (hashed) is the
// fallback identity, so two writers for one account always share a lock.
export function stremioWriteLockKey({ accountId, authKey } = {}) {
    if (accountId) return `account:${accountId}`
    if (authKey) return `auth:${createHash('sha256').update(String(authKey)).digest('hex')}`
    return null
}

export async function withKeyedLock(key, fn) {
    const release = await acquire(key)
    try {
        return await fn()
    } finally {
        release()
    }
}

// target is a lock key string or { accountId, authKey }; a target with neither
// throws rather than silently running an unlocked full-collection write.
export async function withStremioWriteLock(target, fn) {
    const key = typeof target === 'string' ? target : stremioWriteLockKey(target)
    if (!key) throw new Error('withStremioWriteLock requires an accountId or authKey')
    return withKeyedLock(key, fn)
}
