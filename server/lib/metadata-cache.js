import { createHash } from 'node:crypto'
import db from '../db.js'
import { isReadOnlyReplica } from '../config.js'
import { recordDbRead, debugBytesOf, ageMsFromEpoch, isDebugReadsEnabled } from './debug-read-metrics.js'

const MAX_ENTRIES = 10_000
const MAX_BYTES = 100 * 1024 * 1024
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000
const PERMANENT_TTL = 10 * 365 * 24 * 60 * 60 * 1000

let logger = console


// Short, non-reversible credential fingerprint for cache-key namespacing: the
// raw key never enters a cache key, and a rotated key gets a fresh namespace.
export function credentialFingerprint(secret) {
    if (typeof secret !== 'string' || secret.length === 0) return 'none'
    return createHash('sha256').update(secret).digest('hex').slice(0, 16)
}

function jitteredTtl(baseTtl) {
    if (!Number.isFinite(baseTtl) || baseTtl <= 0) return baseTtl
    const offset = (Math.random() * 2 - 1) * baseTtl * 0.1
    return Math.max(1, Math.round(baseTtl + offset))
}

class LruEntry {
    constructor(value, expiresAt, bytes) {
        this.value = value
        this.expiresAt = expiresAt
        this.bytes = bytes
    }
}

class MetadataCache {
    constructor() {
        this.l1 = new Map()
        this.l1Bytes = 0
        this.pendingRequests = new Map()
        this.ownerGenerations = new Map()
        // Per-owner in-flight get() refcount (A generation entry may
        // only be swept when no in-flight fetch captured it; deleting one
        // early would reset get(owner.id) || 0 to 0 and let a pre-invalidation
        // fetch pass its current() guard and resurrect stale data.
        this.ownerInFlight = new Map()
        this.cleanupTimer = null
        this.stats = {
            l1_evictions_total: 0,
            dedup_hits_total: 0,
            l1_hits_total: 0,
            l2_hits_total: 0,
            misses_total: 0,
            db_inserts_total: 0,
            db_deletes_total: 0,
            db_updates_total: 0,
            stale_served_total: 0,
            last_cleanup_deleted: 0,
            last_cleanup_at: 0,
        }
    }

    _now() {
        return Date.now()
    }

    _byteSize(value) {
        if (value == null) return 0
        if (typeof value === 'string') return Buffer.byteLength(value, 'utf8')
        try {
            return Buffer.byteLength(JSON.stringify(value), 'utf8')
        } catch {
            return 1024
        }
    }

    _evictOne() {
        const oldestKey = this.l1.keys().next().value
        if (oldestKey === undefined) return
        const entry = this.l1.get(oldestKey)
        if (entry) this.l1Bytes -= entry.bytes
        this.l1.delete(oldestKey)
        this.stats.l1_evictions_total++
    }

    _enforceLruLimits() {
        while (this.l1.size > MAX_ENTRIES) this._evictOne()
        while (this.l1Bytes > MAX_BYTES && this.l1.size > 0) this._evictOne()
    }

    _setL1(key, value, expiresAt) {
        const bytes = this._byteSize(value)
        const existing = this.l1.get(key)
        if (existing) this.l1Bytes -= existing.bytes
        this.l1.delete(key)
        this.l1.set(key, new LruEntry(value, expiresAt, bytes))
        this.l1Bytes += bytes
        this._enforceLruLimits()
    }

    _getL1(key, now) {
        const entry = this.l1.get(key)
        if (!entry) return null
        if (entry.expiresAt && entry.expiresAt < now) {
            this.l1Bytes -= entry.bytes
            this.l1.delete(key)
            return null
        }
        this.l1.delete(key)
        this.l1.set(key, entry)
        return entry.value
    }

    async _getL2(key, now, label = 'metadata') {
        try {
            const row = await db.get(
                'SELECT response, expires_at, created_at FROM metadata_cache WHERE key = $1',
                [key]
            )
            if (isDebugReadsEnabled()) {
                recordDbRead({ table: 'metadata_cache', op: 'get', rows: row ? 1 : 0, bytes: debugBytesOf(row?.response), ageMs: ageMsFromEpoch(row?.created_at) })
            }
            if (!row) return null
            const expiresAt = Number(row.expires_at)
            const raw = row.response
            if (!raw || typeof raw !== 'string') {
                await this._deleteL2Row(key, raw, row.expires_at).catch(() => {})
                return null
            }
            let parsed
            try {
                parsed = JSON.parse(raw)
            } catch {
                await this._deleteL2Row(key, raw, row.expires_at).catch(() => {})
                return null
            }
            if (expiresAt && expiresAt < now) {
                return { expired: true, value: parsed, expiresAt }
            }
            return { expired: false, value: parsed, expiresAt }
        } catch (err) {
            logger.warn && logger.warn(`[MetadataCache] L2 read failed (${label}): ${err && err.message}`)
            return null
        }
    }

    async _deleteL2Row(key, expectedResponse, expectedExpiresAt) {
        if (isReadOnlyReplica()) return
        try {
            // Condition on the exact row observed at read time so a concurrent
            // refresh that replaces response/expires_at is never deleted.
            const conditional = arguments.length >= 3
            const res = conditional
                ? await db.run(
                    db.type === 'postgres'
                        ? 'DELETE FROM metadata_cache WHERE key = $1 AND response IS NOT DISTINCT FROM $2 AND expires_at IS NOT DISTINCT FROM $3'
                        : 'DELETE FROM metadata_cache WHERE key = $1 AND response IS $2 AND expires_at IS $3',
                    [key, expectedResponse ?? null, expectedExpiresAt ?? null]
                )
                : await db.run(
                    'DELETE FROM metadata_cache WHERE key = $1',
                    [key]
                )
            this.stats.db_deletes_total += Number(res?.changes || 0)
        } catch (err) {
            logger.warn && logger.warn(`[MetadataCache] L2 delete failed: ${err && err.message}`)
        }
    }

    async _insertL2(key, responseText, expiresAt, now, owner = null) {
        if (isReadOnlyReplica()) return false
        if (owner) {
            try {
                if (db.type === 'postgres') {
                    // SKIP LOCKED: a miss while a push or credential change holds the row is served but not cached.
                    const res = await db.run(
                        `INSERT INTO metadata_cache (key, response, expires_at, created_at)
                         SELECT $1, $2, $3, $4 WHERE EXISTS (SELECT 1 FROM kv_store WHERE key = $5 AND COALESCE(password, '') = $6 FOR SHARE SKIP LOCKED)
                         ON CONFLICT (key) DO UPDATE SET response = excluded.response, expires_at = excluded.expires_at, created_at = excluded.created_at`,
                        [key, responseText, expiresAt, now, owner.id, owner.password]
                    )
                    return (res?.changes || 0) > 0
                }
                return await db.tx(async tx => {
                    const row = await tx.get('SELECT password FROM kv_store WHERE key = $1', [owner.id])
                    if (!row || String(row.password ?? '') !== owner.password) return false
                    await tx.run(
                        `INSERT INTO metadata_cache (key, response, expires_at, created_at) VALUES ($1, $2, $3, $4)
                         ON CONFLICT (key) DO UPDATE SET response = excluded.response, expires_at = excluded.expires_at, created_at = excluded.created_at`,
                        [key, responseText, expiresAt, now]
                    )
                    return true
                }, { immediate: true })
            } catch (err) {
                logger.warn && logger.warn(`[MetadataCache] L2 insert failed: ${err && err.message}`)
                return false
            }
        }
        try {
            if (db.type === 'postgres') {
                await db.run(
                    `INSERT INTO metadata_cache (key, response, expires_at, created_at)
                     VALUES ($1, $2, $3, $4)
                     ON CONFLICT (key) DO UPDATE SET
                       expires_at = EXCLUDED.expires_at,
                       created_at = EXCLUDED.created_at,
                       response = CASE WHEN metadata_cache.response IS DISTINCT FROM EXCLUDED.response
                         THEN EXCLUDED.response ELSE metadata_cache.response END`,
                    [key, responseText, expiresAt, now]
                )
            } else {
                await db.run(
                    `INSERT INTO metadata_cache (key, response, expires_at, created_at)
                     VALUES ($1, $2, $3, $4)
                     ON CONFLICT(key) DO UPDATE SET
                       expires_at = excluded.expires_at,
                       created_at = excluded.created_at,
                       response = CASE WHEN response IS NOT excluded.response
                         THEN excluded.response ELSE response END`,
                    [key, responseText, expiresAt, now]
                )
            }
            this.stats.db_inserts_total++
        } catch (err) {
            logger.warn && logger.warn(`[MetadataCache] L2 insert failed: ${err && err.message}`)
        }
    }

    // Read-only probe for shared-cache routes: returns a fresh hit (or an in-flight result)
    // without fetching, storing, or counting a miss. Callers fall through to get() on a miss.
    async peek(key) {
        if (typeof key !== 'string' || !key) return null
        const now = this._now()
        const l1Hit = this._getL1(key, now)
        if (l1Hit !== null) {
            this.stats.l1_hits_total++
            return { value: l1Hit, source: 'l1' }
        }
        const pending = this.pendingRequests.get(key)
        if (pending && !pending.ownerId) {
            try {
                return { value: await pending.promise, source: 'dedup' }
            } catch {
                return null
            }
        }
        const l2Result = await this._getL2(key, now)
        if (l2Result && !l2Result.expired) {
            this.stats.l2_hits_total++
            if (l2Result.expiresAt && l2Result.expiresAt > now) this._setL1(key, l2Result.value, l2Result.expiresAt)
            return { value: l2Result.value, source: 'l2' }
        }
        return null
    }

    _incOwnerInFlight(ownerId) {
        this.ownerInFlight.set(ownerId, (this.ownerInFlight.get(ownerId) || 0) + 1)
    }

    _decOwnerInFlight(ownerId) {
        const next = (this.ownerInFlight.get(ownerId) || 0) - 1
        if (next <= 0) this.ownerInFlight.delete(ownerId)
        else this.ownerInFlight.set(ownerId, next)
        this._sweepOwnerGenerations()
    }

    // Drop generation entries with no in-flight fetch that captured them.
    // `keepOwnerId` (the just-invalidated owner) survives the sweep at
    // invalidateOwner time and is dropped when its captured fetches settle
    // (or by a later sweep once its in-flight count reaches zero).
    _sweepOwnerGenerations(keepOwnerId, hasKeepOwner = false) {
        for (const ownerId of this.ownerGenerations.keys()) {
            if (hasKeepOwner && ownerId === keepOwnerId) continue
            if (!this.ownerInFlight.has(ownerId)) this.ownerGenerations.delete(ownerId)
        }
    }

    async get(key, fetcher, options = {}) {
        if (typeof key !== 'string' || !key) {
            throw new Error('MetadataCache.get requires a non-empty string key')
        }
        if (typeof fetcher !== 'function') {
            throw new Error('MetadataCache.get requires a fetcher function')
        }
        const owner = options.owner || null
        // Capture + refcount increment are synchronous (no await between),
        // so invalidateOwner can never interleave a generation bump with a
        // fetch that has not yet registered as in-flight.
        const generation = owner ? (this.ownerGenerations.get(owner.id) || 0) : 0
        const current = () => !owner || (this.ownerGenerations.get(owner.id) || 0) === generation
        if (owner) this._incOwnerInFlight(owner.id)
        try {
            return await this._getInner(key, fetcher, options, owner, current)
        } finally {
            if (owner) this._decOwnerInFlight(owner.id)
        }
    }

    async _getInner(key, fetcher, options = {}, owner = null, current = null) {
        const now = this._now()
        const ttl = Number.isFinite(options.ttl) && options.ttl > 0 ? options.ttl : 0
        const permanent = options.permanent === true
        const baseTtl = permanent ? PERMANENT_TTL : ttl
        const expiresAt = baseTtl > 0 ? now + jitteredTtl(baseTtl) : 0
        const ttlFromValue = typeof options.ttlFromValue === 'function' ? options.ttlFromValue : null
        const staleOnError = typeof options.staleOnError === 'function' ? options.staleOnError : null
        // Explicit refresh: a cached value matching this predicate is treated as a
        // miss, so the live fetcher result replaces it in L1 and L2.
        const bypass = typeof options.bypass === 'function' ? options.bypass : null

        const l1Hit = this._getL1(key, now)
        if (l1Hit !== null && !(bypass && bypass(l1Hit))) {
            this.stats.l1_hits_total++
            return { value: l1Hit, source: 'l1', stale: false }
        }

        const pendingMatches = (entry) => !!entry && entry.ownerId === (owner ? owner.id : null)
            && entry.generation === (owner ? (this.ownerGenerations.get(owner.id) || 0) : 0)
            && entry.binding === (owner ? String(owner.password ?? '') : '')
        let pending = this.pendingRequests.get(key)
        if (pendingMatches(pending)) {
            return this._awaitPending(pending.promise, key, staleOnError)
        }

        const l2Result = await this._getL2(key, now, options.label)
        // The owner fence is rechecked after the L2 await (pendingMatches
        // above and the registration guard below), so a recreated owner never
        // receives an old owner's in-flight response through dedup.
        if (l2Result && !l2Result.expired && !(bypass && bypass(l2Result.value))) {
            this.stats.l2_hits_total++
            if (current()) this._setL1(key, l2Result.value, l2Result.expiresAt || (now + jitteredTtl(baseTtl)))
            return { value: l2Result.value, source: 'l2', stale: false }
        }

        pending = this.pendingRequests.get(key)
        if (pendingMatches(pending)) {
            return this._awaitPending(pending.promise, key, staleOnError)
        }

        this.stats.misses_total++

        const promise = (async () => {
            const fetched = await fetcher()
            if (fetched === undefined || fetched === null) {
                throw new Error('Fetcher returned empty value')
            }
            const responseText = typeof fetched === 'string' ? fetched : JSON.stringify(fetched)
            let valueTtl = 0
            if (ttlFromValue) {
                try { valueTtl = Number(ttlFromValue(responseText)) } catch { valueTtl = 0 }
            }
            const expiresAtForStore = valueTtl > 0
                ? now + jitteredTtl(valueTtl)
                : (expiresAt || (now + jitteredTtl(PERMANENT_TTL)))
            const storedValue = typeof fetched === 'string' ? JSON.parse(fetched) : fetched
            if (owner) {
                if (current() && await this._insertL2(key, responseText, expiresAtForStore, now, owner) && current()) {
                    this._setL1(key, storedValue, expiresAtForStore)
                }
            } else {
                this._setL1(key, storedValue, expiresAtForStore)
                await this._insertL2(key, responseText, expiresAtForStore, now)
            }
            return storedValue
        })()

        const pendingEntry = {
            promise,
            ownerId: owner ? owner.id : null,
            generation: owner ? (this.ownerGenerations.get(owner.id) || 0) : 0,
            binding: owner ? String(owner.password ?? '') : '',
        }
        // Register only while this owner generation is still current; an
        // invalidated caller fetches privately and cannot be joined later.
        const registerPending = !owner || current()
        if (registerPending) this.pendingRequests.set(key, pendingEntry)
        try {
            const value = await promise
            return { value, source: 'miss', stale: false }
        } catch (err) {
            if (l2Result && l2Result.expired && l2Result.value !== undefined && this._shouldServeStale(staleOnError, err)) {
                this.stats.stale_served_total++
                return { value: l2Result.value, source: 'stale', stale: true }
            }
            throw err
        } finally {
            if (this.pendingRequests.get(key) === pendingEntry) this.pendingRequests.delete(key)
        }
    }

    _shouldServeStale(staleOnError, err) {
        if (!staleOnError) return true
        try { return !!staleOnError(err) } catch { return false }
    }

    async _awaitPending(promise, key, staleOnError = null) {
        this.stats.dedup_hits_total++
        try {
            const value = await promise
            return { value, source: 'dedup', stale: false }
        } catch (err) {
            const l2Fallback = await this._getL2(key, this._now())
            if (l2Fallback && l2Fallback.value !== undefined && this._shouldServeStale(staleOnError, err)) {
                this.stats.stale_served_total++
                return { value: l2Fallback.value, source: 'stale', stale: true }
            }
            throw err
        }
    }

    async cleanupExpired() {
        if (isReadOnlyReplica()) return 0
        const now = this._now()
        // Bounded chunks with an event-loop yield: one statement deleted 179 ms @100k rows
        // (≈1.8 s @1M) synchronously. The subquery stays on the expires_at index.
        const CHUNK = 2000
        const MAX_PER_RUN = 400000
        const yieldToLoop = () => new Promise(resolve => setImmediate(resolve))
        let deleted = 0
        try {
            while (deleted < MAX_PER_RUN) {
                const res = db.type === 'postgres'
                    ? await db.run(
                        `DELETE FROM metadata_cache WHERE ctid IN (SELECT ctid FROM metadata_cache WHERE expires_at < $1 LIMIT ${CHUNK})`,
                        [now]
                    )
                    : await db.run(
                        `DELETE FROM metadata_cache WHERE rowid IN (SELECT rowid FROM metadata_cache WHERE expires_at < $1 LIMIT ${CHUNK})`,
                        [now]
                    )
                const changes = Number(res?.changes || 0)
                deleted += changes
                if (changes < CHUNK) break
                await yieldToLoop()
            }
            this.stats.db_deletes_total += deleted
            this.stats.last_cleanup_deleted = deleted
            this.stats.last_cleanup_at = now
            return deleted
        } catch (err) {
            if (deleted > 0) this.stats.db_deletes_total += deleted
            logger.warn && logger.warn(`[MetadataCache] cleanup failed: ${err && err.message}`)
            return deleted
        }
    }

    async cleanupPoisonedFindRows() {
        if (isReadOnlyReplica()) return 0
        const now = this._now()
        // One-shot purge of "permanent" empty find rows cached before the hit/empty TTL split; legit permanent hits have non-empty buckets
        const poisonedCutoff = now + 2 * 365 * 24 * 60 * 60 * 1000
        // Verify candidates in JS in bounded keyset pages instead of casting in SQL:
        // one invalid-JSON row aborts a PG DELETE (and pg_input_is_valid is PG16+ only,
        // while a leading-'{' regex still casts '{"truncated'), so a single corrupt
        // legacy row must never block deletion of the valid poisoned rows.
        const CHUNK = 500
        const RESULT_KEYS = ['movie_results', 'tv_results', 'tv_episode_results', 'tv_season_results']
        const isPoisoned = (response) => {
            let parsed
            try { parsed = JSON.parse(response) } catch { return false }
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
            return RESULT_KEYS.every(k => Array.isArray(parsed[k]) && parsed[k].length === 0)
        }
        const yieldToLoop = () => new Promise(resolve => setImmediate(resolve))
        let deleted = 0
        let scanned = 0
        const MAX_SCAN = 50000
        let lastKey = null
        try {
            while (true) {
                const rows = lastKey == null
                    ? await db.query(
                        `SELECT key, response FROM metadata_cache
                         WHERE key LIKE 'tmdb:find:%' AND expires_at > $1
                         ORDER BY key LIMIT ${CHUNK}`,
                        [poisonedCutoff],
                    )
                    : await db.query(
                        `SELECT key, response FROM metadata_cache
                         WHERE key LIKE 'tmdb:find:%' AND expires_at > $1 AND key > $2
                         ORDER BY key LIMIT ${CHUNK}`,
                        [poisonedCutoff, lastKey],
                    )
                if (rows.length === 0) break
                lastKey = rows[rows.length - 1].key
                scanned += rows.length
                if (scanned > MAX_SCAN) break
                for (const row of rows) {
                    if (!isPoisoned(row.response)) continue
                    const res = await db.run('DELETE FROM metadata_cache WHERE key = $1 AND expires_at > $2 AND response = $3', [row.key, poisonedCutoff, row.response])
                    deleted += Number(res?.changes || 0)
                }
                if (rows.length < CHUNK) break
                await yieldToLoop()
            }
            this.stats.db_deletes_total += deleted
            return deleted
        } catch (err) {
            if (deleted > 0) this.stats.db_deletes_total += deleted
            logger.warn && logger.warn(`[MetadataCache] poisoned find cleanup failed: ${err && err.message}`)
            return deleted
        }
    }

    startCleanupJob() {
        if (this.cleanupTimer) return
        const run = async () => {
            try {
                await this.cleanupExpired()
            } catch (err) {
                logger.warn && logger.warn(`[MetadataCache] cleanup job error: ${err && err.message}`)
            }
        }
        this.cleanupTimer = setInterval(run, CLEANUP_INTERVAL_MS)
        if (this.cleanupTimer.unref) this.cleanupTimer.unref()
    }

    stopCleanupJob() {
        if (this.cleanupTimer) {
            clearInterval(this.cleanupTimer)
            this.cleanupTimer = null
        }
    }

    invalidateOwner(ownerId) {
        this.ownerGenerations.set(ownerId, (this.ownerGenerations.get(ownerId) || 0) + 1)
        const prefix = JSON.stringify(['private-v2', ownerId]).slice(0, -1) + ','
        const tvdbPrefix = JSON.stringify(['tvdb', ownerId]).slice(0, -1) + ','
        const fanartPrefix = JSON.stringify(['fanart', ownerId]).slice(0, -1) + ','
        const prefixes = [prefix, tvdbPrefix, fanartPrefix, `pmdb:${ownerId}:`, `mdblist:${ownerId}:`]
        for (const [key, entry] of this.l1) {
            if (prefixes.some(value => key.startsWith(value))) {
                this.l1Bytes -= entry.bytes
                this.l1.delete(key)
            }
        }
        for (const key of this.pendingRequests.keys()) {
            if (prefixes.some(value => key.startsWith(value))) this.pendingRequests.delete(key)
        }
        // Sweep stale generations of OTHER owners now; the just-invalidated
        // owner's entry survives until its captured fetches settle (their
        // finally path sweeps it), keeping ownerGenerations bounded by
        // owners with fetches in flight plus at most the latest invalidate.
        this._sweepOwnerGenerations(ownerId, true)
        return prefixes
    }

    clearL1() {
        this.l1.clear()
        this.l1Bytes = 0
        this._sweepOwnerGenerations()
    }

    async countL2Expired(now = this._now()) {
        try {
            const row = await db.get('SELECT COUNT(*) AS c FROM metadata_cache WHERE expires_at < $1', [now])
            return Number(row?.c || 0)
        } catch {
            return 0
        }
    }

    async countL2() {
        try {
            const row = await db.get('SELECT COUNT(*) AS c FROM metadata_cache')
            return Number(row?.c || 0)
        } catch {
            return 0
        }
    }

    async getStats() {
        const now = this._now()
        const l2Rows = await this.countL2()
        const l2ExpiredPending = await this.countL2Expired(now)
        const totalHits = this.stats.l1_hits_total + this.stats.l2_hits_total + this.stats.dedup_hits_total
        const totalLookups = totalHits + this.stats.misses_total
        const hitRate = totalLookups > 0 ? (totalHits / totalLookups) * 100 : 0
        const l1Utilization = (this.l1.size / MAX_ENTRIES) * 100

        const stats = {
            l1_entries: this.l1.size,
            l1_max_entries: MAX_ENTRIES,
            l1_bytes: this.l1Bytes,
            l1_max_bytes: MAX_BYTES,
            l1_utilization_pct: Math.round(l1Utilization * 100) / 100,
            l1_evictions_total: this.stats.l1_evictions_total,
            l2_rows: l2Rows,
            l2_expired_pending: l2ExpiredPending,
            pending_requests: this.pendingRequests.size,
            dedup_hits_total: this.stats.dedup_hits_total,
            l1_hits_total: this.stats.l1_hits_total,
            l2_hits_total: this.stats.l2_hits_total,
            misses_total: this.stats.misses_total,
            stale_served_total: this.stats.stale_served_total,
            overall_hit_rate_pct: Math.round(hitRate * 100) / 100,
            db_inserts_total: this.stats.db_inserts_total,
            db_deletes_total: this.stats.db_deletes_total,
            db_updates_total: this.stats.db_updates_total,
            last_cleanup_deleted: this.stats.last_cleanup_deleted,
            last_cleanup_at: this.stats.last_cleanup_at,
        }

        this._runAssertions(stats)
        return stats
    }

    _runAssertions(stats) {
        if (stats.l1_utilization_pct > 90) {
            logger.warn && logger.warn(`[MetadataCache] L1 cache near capacity: ${stats.l1_utilization_pct}%`)
        }
        if (stats.pending_requests > 50) {
            logger.warn && logger.warn(`[MetadataCache] pendingRequests unusually large: ${stats.pending_requests}`)
        }
        if (stats.l2_expired_pending > 1000) {
            logger.warn && logger.warn(`[MetadataCache] cache cleanup overdue: ${stats.l2_expired_pending} expired rows`)
        }
        if (stats.overall_hit_rate_pct < 50 && stats.l2_rows > 1000) {
            logger.warn && logger.warn(`[MetadataCache] cache hit rate below 50%: ${stats.overall_hit_rate_pct}%`)
        }
    }
}

const metadataCache = new MetadataCache()

export { metadataCache, MAX_ENTRIES, MAX_BYTES, PERMANENT_TTL }
