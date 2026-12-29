// Eviction-proof in-memory store for @fastify/rate-limit .
//
// The plugin's default LocalStore is a 5000-entry LRU whose set() evicts the
// least-recently-used bucket regardless of state. An attacker who exhausts a
// victim bucket (429) can then flood the SAME route with >=5000 unique junk
// keys (arbitrary :id, x-sync-user, or x-api-key segments - cheap 4xx in the
// handler) and evict the victim's exceeded bucket, restarting it at count 1
// inside the same window. Register-level `cache` cannot fix this: the plugin
// never copies it into globalParams and route children default to 5000.
//
// Invariants (per route child store):
// 1. An exceeded bucket (current >= max, window not yet expired) is NEVER
//    evicted to admit a new key. Every incr of an existing key moves it to
//    the newest end, so the victim bucket stays newest under attack retries.
// 2. Expired entries (now >= expiresAt) are evicted/reused first.
// 3. Total entries are hard-capped (default 5000, mirroring LocalStore;
//    route `cache` overrides the cap for that child). When full and every
//    live entry is exceeded, a NEW key is denied (current = max + 1, not
//    stored) - fail-closed for the new key only. This also bounds the number
//    of exceeded entries at the cap: an attacker minting thousands of
//    exceeded buckets fills the store, further new keys are denied (without
//    being stored), and all entries expire at their windows.
// 4. Non-exceeded live entries may be evicted oldest-first; resetting one
//    cannot grant extra guesses against an already-exceeded target.
// 5. Contract matches the plugin's: constructor(globalParams),
//    child(mergedParams) -> store, incr(key, cb, timeWindow, max) ->
//    cb(null, { current, ttl }). continueExceeding / exponentialBackoff
//    ttl math mirrors LocalStore (unused by this app, kept for fidelity).

const DEFAULT_CAP = 5000

function resolveCap(value) {
    return Number.isFinite(value) && value >= 1 ? Math.trunc(value) : DEFAULT_CAP
}

export class RateLimitStore {
    constructor(globalParams = {}, options = {}) {
        this.continueExceeding = globalParams.continueExceeding === true
        this.exponentialBackoff = globalParams.exponentialBackoff === true
        this.cap = resolveCap(
            options.cache ?? options.cap ?? globalParams.cache ?? globalParams.storeCap,
        )
        this.entries = new Map()
        // Alias matching the generic store/heap naming in the invariant.
        this.store = this.entries
        // Keys with current < max in recency order (oldest first), so making
        // room never scans past exceeded entries. Maintained in O(1) per incr:
        // a key leaves the set as soon as current >= max and re-enters only
        // on reset/new key (or if a later incr supplies a larger max).
        this._evictable = new Set()
        // Indexed min-heap of live entry objects ordered by expiresAt, with
        // strictly one node per live key: heap.length === entries.size <= cap
        // after every operation. Each entry carries its own heapIndex, kept
        // in sync on every swap, so expiry updates and arbitrary removals
        // are O(log N) with zero stale nodes. (Recency re-insertion on every
        // hit breaks insertion-order expiry, so a heap is needed rather
        // than inspecting the head of `entries`.)
        this._expiryHeap = []
        this.heap = this._expiryHeap
    }

    child(routeOptions = {}) {
        const child = new RateLimitStore(routeOptions, {
            cache: Number.isFinite(routeOptions.cache) && routeOptions.cache >= 1
                ? routeOptions.cache
                : this.cap,
        })
        // mergedParams carries continueExceeding/exponentialBackoff from globals
        // (constructor read them); cap inherits unless the route set `cache`.
        return child
    }

    _isExceeded(entry) {
        return entry.current >= entry.max
    }

    _syncEvictable(key, entry) {
        if (entry.current < entry.max) {
            this._evictable.delete(key)
            this._evictable.add(key)
        } else {
            this._evictable.delete(key)
        }
        return entry
    }

    _heapSwap(i, j) {
        const heap = this._expiryHeap
        const a = heap[i]
        const b = heap[j]
        heap[i] = b
        heap[j] = a
        b.heapIndex = i
        a.heapIndex = j
    }

    _siftUp(start) {
        const heap = this._expiryHeap
        let i = start
        while (i > 0) {
            const parent = (i - 1) >> 1
            if (heap[parent].expiresAt <= heap[i].expiresAt) break
            this._heapSwap(parent, i)
            i = parent
        }
        return i
    }

    _siftDown(start) {
        const heap = this._expiryHeap
        let i = start
        for (;;) {
            const left = i * 2 + 1
            const right = left + 1
            let smallest = i
            if (left < heap.length && heap[left].expiresAt < heap[smallest].expiresAt) smallest = left
            if (right < heap.length && heap[right].expiresAt < heap[smallest].expiresAt) smallest = right
            if (smallest === i) break
            this._heapSwap(smallest, i)
            i = smallest
        }
        return i
    }

    _heapPush(entry) {
        entry.heapIndex = this._expiryHeap.length
        this._expiryHeap.push(entry)
        this._siftUp(entry.heapIndex)
    }

    // Remove the node at `index`; the moved last node may need to go
    // either up or down, so restore in both directions (one is a no-op).
    _heapRemoveAt(index) {
        const heap = this._expiryHeap
        const removed = heap[index]
        const last = heap.pop()
        removed.heapIndex = -1
        if (index < heap.length) {
            heap[index] = last
            last.heapIndex = index
            this._siftDown(this._siftUp(index))
        }
        return removed
    }

    _heapPop() {
        return this._expiryHeap.length > 0 ? this._heapRemoveAt(0) : undefined
    }

    // Expiry changed in place: restore order at the entry's own index.
    _heapUpdate(entry) {
        const i = entry.heapIndex
        if (Number.isInteger(i) && this._expiryHeap[i] === entry) {
            this._siftDown(this._siftUp(i))
        } else {
            this._heapPush(entry)
        }
    }

    _deleteEntry(key) {
        const entry = this.entries.get(key)
        if (entry) {
            const i = entry.heapIndex
            if (Number.isInteger(i) && this._expiryHeap[i] === entry) {
                this._heapRemoveAt(i)
            } else {
                // Defensive: entry seeded bypassing incr has no valid index.
                const at = this._expiryHeap.indexOf(entry)
                if (at >= 0) this._heapRemoveAt(at)
            }
            entry.heapIndex = -1
        }
        this.entries.delete(key)
        this._evictable.delete(key)
    }

    _rebuildIndexes() {
        this._evictable.clear()
        this._expiryHeap.length = 0
        for (const [key, entry] of this.entries) {
            entry.key = key
            entry.heapIndex = -1
            this._heapPush(entry)
            if (entry.current < entry.max) this._evictable.add(key)
        }
    }

    _makeRoom(now) {
        if (this.entries.size < this.cap) return true
        // Defensive: entries seeded directly (bypassing incr) break the
        // one-node-per-key invariant; rebuild once so fast paths stay correct.
        if (this._expiryHeap.length !== this.entries.size) this._rebuildIndexes()
        // 1) Expired entries first, in expiry order via the heap head.
        //    Each pop is O(log N) and O(1) when nothing has expired.
        while (this._expiryHeap.length > 0) {
            if (this._expiryHeap[0].expiresAt > now) break
            const expired = this._heapPop()
            this.entries.delete(expired.key)
            this._evictable.delete(expired.key)
            if (this.entries.size < this.cap) return true
        }
        if (this.entries.size < this.cap) return true
        // 2) Oldest non-exceeded live entry: head of the evictable set.
        //    Removing it takes its heap node out at its heapIndex, O(log N).
        //    Defensive: skip any stale keys no longer present/evictable.
        while (this._evictable.size > 0) {
            const oldest = this._evictable.values().next().value
            const entry = this.entries.get(oldest)
            this._evictable.delete(oldest)
            if (!entry || this._isExceeded(entry)) continue
            this._deleteEntry(oldest)
            return true
        }
        // 3) Full of exceeded entries: deny the new key, store nothing.
        return false
    }

    incr(key, cb, timeWindow, max) {
        const now = Date.now()
        const existing = this.entries.get(key)
        let current
        let expiryChanged = false

        if (!existing) {
            if (!this._makeRoom(now)) {
                cb(null, { current: max + 1, ttl: timeWindow })
                return
            }
            current = {
                key,
                current: 1,
                ttl: timeWindow,
                iterationStartMs: now,
                expiresAt: now + timeWindow,
                max,
                timeWindow,
                heapIndex: -1,
            }
            this._heapPush(current)
        } else if (existing.expiresAt <= now) {
            // Window reset in place: reuse the same heap node, O(log N).
            current = existing
            current.key = key
            current.current = 1
            current.ttl = timeWindow
            current.iterationStartMs = now
            current.expiresAt = now + timeWindow
            current.max = max
            current.timeWindow = timeWindow
            expiryChanged = true
        } else {
            current = existing
            current.current++
            current.max = max
            current.timeWindow = timeWindow
            if (this.continueExceeding && current.current > max) {
                current.ttl = timeWindow
                current.iterationStartMs = now
                current.expiresAt = now + timeWindow
                expiryChanged = true
            } else if (this.exponentialBackoff && current.current > max) {
                const ttl = timeWindow * (2 ** (current.current - max - 1))
                current.ttl = Number.isSafeInteger(ttl) ? ttl : Number.MAX_SAFE_INTEGER
                current.iterationStartMs = now
                current.expiresAt = now + current.ttl
                expiryChanged = true
            } else {
                current.ttl = Math.max(0, current.expiresAt - now)
            }
        }

        current.key = key
        // Re-insert at the newest end (LRU recency on every hit).
        this.entries.delete(key)
        this.entries.set(key, current)
        // One node per live key: a changed expiry updates the existing node
        // at its heapIndex instead of pushing a new one. A seeded entry
        // with no valid node gets pushed by _heapUpdate's fallback.
        if (expiryChanged) this._heapUpdate(current)
        this._syncEvictable(key, current)
        cb(null, { current: current.current, ttl: current.ttl })
    }
}

export default RateLimitStore
