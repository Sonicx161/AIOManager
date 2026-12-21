// Cycle-scoped read caches for one Autopilot cycle: every entry lives strictly inside
// begin()..end(), and writes retire the entries they could have made stale.
import { AsyncLocalStorage } from 'node:async_hooks'

// The generation of the cycle currently executing on this async chain: a watchdog-abandoned
// cycle keeps its old token, so its late writes can never land in the replacement cycle.
const cycleGenStore = new AsyncLocalStorage()

export const runInCycleGeneration = (gen, fn) => cycleGenStore.run(gen, fn)

const MAX_MANIFEST_ENTRIES = 2000
// Worst-case manifests are megabytes each: a byte cap bounds the bucket independently of
// the entry count so a cycle full of huge manifests cannot grow the heap without limit.
const MAX_MANIFEST_BYTES = 64 * 1024 * 1024
// Platform reads are whole addon lists (one per connection), so they get the same bounds.
const MAX_PLATFORM_READ_ENTRIES = 2000
const MAX_PLATFORM_READ_BYTES = 64 * 1024 * 1024

// Engines register their cache here so route-driven writers and out-of-band Stremio writes
// can retire an account's reads without threading the cache instance through every route.
const caches = new Set()

const jsonBytes = (value) => {
    try { return Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8') } catch { return 0 }
}

export function invalidateAccountLiveRead(accountId) {
    if (!accountId) return
    for (const cache of caches) {
        cache.liveRead.invalidateAccount(accountId)
        // Plain Stremio reads bypass platformRead, but retire any matching entry anyway.
        cache.platformRead.invalidatePlatform(accountId, 'stremio')
    }
}

export function invalidateAccountPlatformReads(accountId) {
    if (!accountId) return
    for (const cache of caches) cache.platformRead.invalidateAccount(accountId)
}

export function clearAllPlatformReads() {
    for (const cache of caches) cache.platformRead.clear()
}

export function invalidateAccountCaches(accountId) {
    if (!accountId) return
    for (const cache of caches) cache.invalidateAccount(accountId)
}

// A write that names no single account retires every live read: nothing else can prove none is stale.
export function clearAllLiveReads() {
    for (const cache of caches) {
        cache.liveRead.clear()
        // Plain Stremio reads bypass platformRead, but retire any matching entry anyway.
        cache.platformRead.clearPlatform('stremio')
    }
}

export function invalidateAccountDestinations(accountId) {
    if (!accountId) return
    for (const cache of caches) cache.invalidateAccountDestinations(accountId)
}

export function createCycleCache({ maxManifestBytes = MAX_MANIFEST_BYTES, maxPlatformReadBytes = MAX_PLATFORM_READ_BYTES, maxPlatformReadEntries = MAX_PLATFORM_READ_ENTRIES } = {}) {
    let active = false
    // Monotonic cycle token: a watchdog-abandoned cycle must never clear or pollute the
    // generation that replaced it, so end() only acts when its token is still current.
    let currentGen = 0
    const buckets = new Map()
    const siblingKeysByAccount = new Map()
    const manifestBytesByKey = new Map()
    const refreshedManifestKeys = new Set()
    let manifestBytes = 0
    const platformReadBytesByKey = new Map()
    let platformReadBytes = 0

    // Mutations from a stale generation are dropped; calls outside any cycle (route-driven
    // invalidation) carry no token and keep working.
    const inCurrentGen = () => {
        const gen = cycleGenStore.getStore()
        return gen === undefined || gen === currentGen
    }

    const bucket = (name) => {
        let map = buckets.get(name)
        if (!map) buckets.set(name, map = new Map())
        return map
    }
    const existing = (name) => buckets.get(name)
    const forgetSibling = (key) => {
        const map = existing('siblings')
        if (!map || !map.delete(key)) return
        const accountId = key.slice(key.indexOf('\0') + 1)
        const keys = siblingKeysByAccount.get(accountId)
        if (keys) {
            keys.delete(key)
            if (keys.size === 0) siblingKeysByAccount.delete(accountId)
        }
    }
    const forgetManifest = (key) => {
        const map = existing('manifests')
        if (!map || !map.delete(key)) return
        manifestBytes -= manifestBytesByKey.get(key) || 0
        manifestBytesByKey.delete(key)
    }
    const trimManifests = () => {
        const map = existing('manifests')
        if (!map) return
        while ((map.size > MAX_MANIFEST_ENTRIES || manifestBytes > maxManifestBytes) && map.size > 0) {
            forgetManifest(map.keys().next().value)
        }
    }
    const forgetPlatformRead = (key) => {
        const map = existing('platformReads')
        if (!map || !map.delete(key)) return
        platformReadBytes -= platformReadBytesByKey.get(key) || 0
        platformReadBytesByKey.delete(key)
    }
    const trimPlatformReads = () => {
        const map = existing('platformReads')
        if (!map) return
        while ((map.size > maxPlatformReadEntries || platformReadBytes > maxPlatformReadBytes) && map.size > 0) {
            forgetPlatformRead(map.keys().next().value)
        }
    }
    const forgetAccountKeys = (name, accountId) => {
        const map = existing(name)
        if (!map) return
        const prefix = `${accountId}\0`
        for (const key of [...map.keys()]) if (key.startsWith(prefix)) map.delete(key)
    }
    const clear = () => {
        buckets.clear()
        siblingKeysByAccount.clear()
        manifestBytesByKey.clear()
        refreshedManifestKeys.clear()
        manifestBytes = 0
        platformReadBytesByKey.clear()
        platformReadBytes = 0
    }

    const cache = {
        get active() { return active },
        get gen() { return currentGen },
        isCurrent(gen) { return gen === currentGen },
        begin() { active = true; clear(); return ++currentGen },
        end(gen) {
            if (gen !== undefined && gen !== currentGen) return
            active = false
            clear()
        },

        // Generic promise/value memo: concurrent callers share one in-flight load and a
        // rejected load is dropped so the next caller retries instead of replaying the error.
        getOrLoad(name, key, loader) {
            if (!active || !inCurrentGen()) return Promise.resolve().then(loader)
            const map = bucket(name)
            if (map.has(key)) return map.get(key)
            const pending = Promise.resolve().then(loader)
            map.set(key, pending)
            pending.catch(() => { if (map.get(key) === pending) map.delete(key) })
            return pending
        },

        // Cycle-scoped synchronous memo for pure per-row derivations. Entries are dropped
        // with the cycle, and callers key them by the row version they were derived from.
        memo: {
            get(key) { return active && inCurrentGen() ? existing('memo')?.get(key) : undefined },
            set(key, value) { if (active && inCurrentGen()) bucket('memo').set(key, value) },
        },

        sibling: {
            get(key) { return active ? existing('siblings')?.get(key) : undefined },
            set(key, rows) {
                if (!active || !inCurrentGen()) return
                bucket('siblings').set(key, rows)
                const accountId = key.slice(key.indexOf('\0') + 1)
                let keys = siblingKeysByAccount.get(accountId)
                if (!keys) siblingKeysByAccount.set(accountId, keys = new Set())
                keys.add(key)
            },
            invalidateAccount(accountId) {
                if (!inCurrentGen()) return
                const keys = siblingKeysByAccount.get(accountId)
                if (!keys) return
                for (const key of [...keys]) forgetSibling(key)
            },
            clear() {
                if (!inCurrentGen()) return
                existing('siblings')?.clear()
                siblingKeysByAccount.clear()
            },
        },

        liveRead: {
            get(key) { return active ? existing('liveReads')?.get(key) : undefined },
            set(key, value) { if (active && inCurrentGen()) bucket('liveReads').set(key, value) },
            // Shares one in-flight read per key and drops a rejected one so the next caller retries.
            getOrLoad(key, loader) {
                if (!active || !inCurrentGen()) return Promise.resolve().then(loader)
                const map = bucket('liveReads')
                if (map.has(key)) return map.get(key)
                const pending = Promise.resolve().then(loader)
                map.set(key, pending)
                pending.catch(() => { if (map.get(key) === pending) map.delete(key) })
                return pending
            },
            delete(key) { if (active && inCurrentGen()) existing('liveReads')?.delete(key) },
            invalidateAccount(accountId) {
                if (!active || !inCurrentGen()) return
                const map = existing('liveReads')
                if (!map) return
                for (const key of [...map.keys()]) if (key.startsWith(`${accountId}\0`)) map.delete(key)
            },
            clear() {
                if (!inCurrentGen()) return
                buckets.delete('liveReads')
            },
        },

        // Native platform reads memoized per connection for one cycle, capped like manifests;
        // a write retires the connection and a failed read is never retained.
        platformRead: {
            getOrLoad(key, loader) {
                if (!active || !inCurrentGen()) return Promise.resolve().then(loader)
                const map = bucket('platformReads')
                if (map.has(key)) return map.get(key)
                const pending = Promise.resolve().then(loader)
                map.set(key, pending)
                pending.then(value => {
                    const current = existing('platformReads')
                    if (!active || !inCurrentGen() || !current || current.get(key) !== pending) return
                    if (!Array.isArray(value)) return
                    const bytes = jsonBytes(value)
                    platformReadBytesByKey.set(key, bytes)
                    platformReadBytes += bytes
                    trimPlatformReads()
                }, () => { if (map.get(key) === pending) map.delete(key) })
                trimPlatformReads()
                return pending
            },
            delete(key) { if (active && inCurrentGen()) forgetPlatformRead(key) },
            invalidateConnection(accountId, connectionId) {
                if (!active || !inCurrentGen() || !accountId) return
                const map = existing('platformReads')
                if (!map) return
                const suffix = `\0${connectionId}`
                for (const key of [...map.keys()]) if (key.startsWith(`${accountId}\0`) && key.endsWith(suffix)) forgetPlatformRead(key)
            },
            invalidateAccount(accountId) {
                if (!active || !inCurrentGen() || !accountId) return
                const map = existing('platformReads')
                if (!map) return
                const prefix = `${accountId}\0`
                for (const key of [...map.keys()]) if (key.startsWith(prefix)) forgetPlatformRead(key)
            },
            invalidatePlatform(accountId, platform) {
                if (!active || !inCurrentGen() || !accountId) return
                const map = existing('platformReads')
                if (!map) return
                const prefix = `${accountId}\0`
                const marker = `\0${platform}\0`
                for (const key of [...map.keys()]) if (key.startsWith(prefix) && key.includes(marker)) forgetPlatformRead(key)
            },
            clearPlatform(platform) {
                if (!inCurrentGen()) return
                const map = existing('platformReads')
                if (!map) return
                const marker = `\0${platform}\0`
                for (const key of [...map.keys()]) if (key.includes(marker)) forgetPlatformRead(key)
            },
            clear() {
                if (!inCurrentGen()) return
                buckets.delete('platformReads')
                platformReadBytesByKey.clear()
                platformReadBytes = 0
            },
        },

        // Manifest fetches are memoized per account + URL with in-flight coalescing; only a
        // successful manifest is retained, so a transient 5xx/network failure is retried.
        manifest: {
            get(key) { return active ? existing('manifests')?.get(key) : undefined },
            set(key, pending) {
                if (!active || !inCurrentGen()) return
                const map = bucket('manifests')
                if (map.has(key)) forgetManifest(key)
                map.set(key, pending)
                Promise.resolve(pending).then(value => {
                    const current = existing('manifests')
                    if (!active || !current || current.get(key) !== pending) return
                    const bytes = jsonBytes(value)
                    manifestBytesByKey.set(key, bytes)
                    manifestBytes += bytes
                    trimManifests()
                }, () => { })
                trimManifests()
            },
            delete(key) { if (active && inCurrentGen()) forgetManifest(key) },
            clear() {
                if (!active || !inCurrentGen()) return
                buckets.delete('manifests')
                manifestBytesByKey.clear()
                refreshedManifestKeys.clear()
                manifestBytes = 0
            },
            invalidateAccount(accountId) {
                if (!active || !inCurrentGen() || !accountId) return
                const map = existing('manifests')
                if (!map) return
                const prefix = `${accountId}\0`
                for (const key of [...map.keys()]) if (key.startsWith(prefix)) forgetManifest(key)
            },
            isRefreshed(key) { return active && inCurrentGen() && refreshedManifestKeys.has(key) },
            markRefreshed(key) { if (active && inCurrentGen()) refreshedManifestKeys.add(key) },
        },

        // Anything cached for an account can be stale after its rules or Stremio collection
        // change: siblings, live reads, destination policy, connection identity and manifests.
        invalidateAccount(accountId) {
            if (!accountId || !inCurrentGen()) return
            this.sibling.invalidateAccount(accountId)
            this.liveRead.invalidateAccount(accountId)
            this.platformRead.invalidateAccount(accountId)
            forgetAccountKeys('destinations', accountId)
            forgetAccountKeys('connectionIdentity', accountId)
            this.manifest.invalidateAccount(accountId)
        },

        invalidateAccountDestinations(accountId) {
            if (!accountId || !inCurrentGen()) return
            forgetAccountKeys('destinations', accountId)
        },

        // A committed rule row retires its account's sibling, live-read, destination and
        // connection-identity entries; manifests are URL-keyed upstream content and stay.
        afterRuleCommit(accountIds) {
            if (!inCurrentGen()) return
            for (const accountId of accountIds || []) {
                if (!accountId) continue
                this.sibling.invalidateAccount(accountId)
                this.liveRead.invalidateAccount(accountId)
                this.platformRead.invalidateAccount(accountId)
                forgetAccountKeys('destinations', accountId)
                forgetAccountKeys('connectionIdentity', accountId)
            }
        },
    }
    caches.add(cache)
    return cache
}
