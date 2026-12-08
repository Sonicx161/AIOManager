import { DATASTORE_META_BATCH_CONCURRENCY } from '../config.js'

// DatastoreMeta callers share one bounded pool: a fixed per-owner cap keeps one
// owner from holding every permit, and waiters are cancellable.

const META_UPSTREAM_GLOBAL = Math.max(8, DATASTORE_META_BATCH_CONCURRENCY * 2)
const META_UPSTREAM_PER_OWNER = 8
export const META_QUEUE_WAIT_MS = 10000

const metaUpstreamWaiters = []
const activeMetaByOwner = new Map()
let activeMetaUpstream = 0

export const acquireMetaUpstream = (owner, signal) => new Promise((resolve) => {
    let settled = false
    const waiter = () => {
        if (settled) return
        if (signal?.aborted) {
            settled = true
            signal.removeEventListener('abort', onAbort)
            resolve(null)
            return
        }
        if (activeMetaUpstream >= META_UPSTREAM_GLOBAL || (activeMetaByOwner.get(owner) || 0) >= META_UPSTREAM_PER_OWNER) {
            metaUpstreamWaiters.push(waiter)
            return
        }
        settled = true
        signal?.removeEventListener('abort', onAbort)
        activeMetaUpstream++
        activeMetaByOwner.set(owner, (activeMetaByOwner.get(owner) || 0) + 1)
        let released = false
        resolve(() => {
            if (released) return
            released = true
            activeMetaUpstream = Math.max(0, activeMetaUpstream - 1)
            const left = (activeMetaByOwner.get(owner) || 1) - 1
            if (left > 0) activeMetaByOwner.set(owner, left)
            else activeMetaByOwner.delete(owner)
            for (const next of metaUpstreamWaiters.splice(0)) next()
        })
    }
    const onAbort = () => {
        if (settled) return
        settled = true
        const index = metaUpstreamWaiters.indexOf(waiter)
        if (index >= 0) metaUpstreamWaiters.splice(index, 1)
        signal?.removeEventListener('abort', onAbort)
        resolve(null)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    waiter()
})
