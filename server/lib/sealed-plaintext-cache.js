// Bounded plaintext cache for sealed rows: entry + byte caps, true LRU, TTL.
import crypto from 'crypto'
import { decrypt } from '../crypto.js'
import { FALLBACK_KEYS } from '../keys.js'
import { decodeSealedPlaintext } from './compressed-seal.js'

export function createSealedPlaintextCache({ decrypt, decode, fallbackKeys, getFallbackKeys, maxEntries = 2048,
    maxBytes = 16 * 1024 * 1024, ttlMs = 15 * 60 * 1000, now = Date.now } = {}) {
    const cache = new Map()
    let bytes = 0
    // Keys can be loaded after this cache is created, so resolve them per decrypt.
    // Accepts a live getter, a function, or a plain array for older callers/tests.
    const resolveFallbackKeys = () => {
        const source = getFallbackKeys ?? fallbackKeys
        return typeof source === 'function' ? source() : source
    }
    const keyOf = encrypted => crypto.createHash('sha256').update(encrypted).digest('hex')
    const evictEntry = (key, entry) => {
        if (cache.delete(key)) bytes = Math.max(0, bytes - (entry?.bytes ?? 0))
    }
    const evictForUser = syncUser => {
        if (!syncUser) return
        for (const [key, entry] of cache) if (entry.syncUser === syncUser) evictEntry(key, entry)
    }
    const cachedDecryptSealed = (encrypted, syncUser = null) => {
        if (!encrypted || typeof encrypted !== 'string') return null
        const key = keyOf(encrypted)
        const hit = cache.get(key)
        if (hit) {
            if (now() - hit.createdAt > ttlMs) evictEntry(key, hit)
            else {
                if (syncUser && !hit.syncUser) hit.syncUser = syncUser
                cache.delete(key)
                cache.set(key, hit)
                return hit
            }
        }
        let plaintext = null
        try { plaintext = decrypt(encrypted, resolveFallbackKeys()) } catch {}
        if (typeof plaintext === 'string' && decode) plaintext = decode(plaintext)
        if (plaintext == null) return null
        let parsed = null
        try { parsed = JSON.parse(plaintext) } catch {}
        const entry = { plaintext, parsed, plaintextHash: crypto.createHash('sha256').update(plaintext).digest('hex'), syncUser: syncUser ?? null, createdAt: now(), bytes: Buffer.byteLength(plaintext, 'utf8') }
        if (maxEntries > 0 && maxBytes > 0 && entry.bytes <= maxBytes) {
            cache.set(key, entry)
            bytes += entry.bytes
            while (cache.size > maxEntries || bytes > maxBytes) {
                const oldest = cache.keys().next().value
                if (oldest === key) break
                evictEntry(oldest, cache.get(oldest))
            }
        }
        return entry
    }
    const peek = encrypted => {
        if (!encrypted || typeof encrypted !== 'string') return null
        const key = keyOf(encrypted)
        const hit = cache.get(key)
        if (!hit) return null
        if (now() - hit.createdAt > ttlMs) { evictEntry(key, hit); return null }
        return hit
    }
    const evictCiphertext = encrypted => {
        if (!encrypted || typeof encrypted !== 'string') return
        const key = keyOf(encrypted)
        const hit = cache.get(key)
        if (hit) evictEntry(key, hit)
    }
    const stats = () => ({ entries: cache.size, bytes })
    return { cachedDecryptSealed, peekCachedSealed: peek, evictForUser, evictSealedCacheForUser: evictForUser, evictCiphertext, stats }
}

// One shared instance for sync and providers so workspace deletion evicts both.
export const sharedSealedPlaintextCache = createSealedPlaintextCache({ decrypt, decode: decodeSealedPlaintext, getFallbackKeys: () => FALLBACK_KEYS })
