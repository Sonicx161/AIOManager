// Bounded promise cache: Map insertion order is the LRU order (O(1) get/set/evict).
// Dedupe is best-effort; misses or rejections are retryable, optionally after a TTL.
export class BoundedPromiseCache<K, V> {
    private readonly entries = new Map<K, Promise<V>>()
    private readonly missTimers = new Map<K, ReturnType<typeof setTimeout>>()
    private readonly limit: number
    private readonly isMiss: (value: V) => boolean
    private readonly missTtlMs: number

    constructor(limit: number, isMiss: (value: V) => boolean = value => value === undefined, options: { missTtlMs?: number } = {}) {
        this.limit = Math.max(1, limit)
        this.isMiss = isMiss
        const missTtl = options.missTtlMs ?? 0
        // NaN/Infinity and values past Node's 32-bit timer max would otherwise
        // overflow the timer and evict the miss after 1ms.
        this.missTtlMs = Number.isFinite(missTtl) ? Math.min(Math.max(0, missTtl), 2_147_483_647) : 0
    }

    get size(): number {
        return this.entries.size
    }

    get(key: K): Promise<V> | undefined {
        const request = this.entries.get(key)
        if (request === undefined) return undefined
        this.entries.delete(key)
        this.entries.set(key, request)
        return request
    }

    set(key: K, request: Promise<V>): void {
        this.clearMissTimer(key)
        this.entries.delete(key)
        this.entries.set(key, request)
        while (this.entries.size > this.limit) {
            const oldest = this.entries.keys().next().value
            if (oldest === undefined) break
            this.entries.delete(oldest)
            this.clearMissTimer(oldest)
        }
        // Handling both outcomes here also observes a rejection, and the identity
        // check keeps a slow settle from deleting a newer request for the same key.
        request.then(
            value => {
                if (!this.isMiss(value) || this.entries.get(key) !== request) return
                if (this.missTtlMs === 0) {
                    this.entries.delete(key)
                    return
                }
                this.clearMissTimer(key)
                const timer = setTimeout(() => {
                    this.missTimers.delete(key)
                    if (this.entries.get(key) === request) this.entries.delete(key)
                }, this.missTtlMs)
                // Do not keep a Node process alive for a negative cache entry.
                ;(timer as { unref?: () => void }).unref?.()
                this.missTimers.set(key, timer)
            },
            () => {
                if (this.entries.get(key) !== request) return
                this.entries.delete(key)
                this.clearMissTimer(key)
            },
        )
    }

    clear(): void {
        for (const timer of this.missTimers.values()) clearTimeout(timer)
        this.missTimers.clear()
        this.entries.clear()
    }

    private clearMissTimer(key: K): void {
        const timer = this.missTimers.get(key)
        if (timer === undefined) return
        clearTimeout(timer)
        this.missTimers.delete(key)
    }
}
