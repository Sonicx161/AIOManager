// Validation for the deferred watch delta chain: the server never sees plaintext, so it
// only enforces chain continuity, entry count and size; clients verify the digests.

export const WATCH_DELTA_MAX_ENTRIES = 64
export const WATCH_DELTA_MAX_BYTES = 512 * 1024
export const WATCH_DELTA_MAX_BLOB = 256 * 1024

const DIGEST = /^[a-f0-9]{64}$/

export function normalizeWatchDelta(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const { base, target, blob } = raw
    if (typeof base !== 'string' || !DIGEST.test(base)) return null
    if (typeof target !== 'string' || !DIGEST.test(target) || target === base) return null
    if (typeof blob !== 'string' || !blob || blob.length > WATCH_DELTA_MAX_BLOB) return null
    return { base, target, blob }
}

// Returns the validated stored chain, [] when there is none, or null when the
// stored chain is corrupt: any invalid entry, or any break in base->target
// continuity. Splicing invalid entries out (the old behaviour) would leave a
// digest gap no client could replay; reporting the whole chain corrupt makes
// callers drop it so clients fall back cleanly to a full snapshot.
export function storedWatchDeltaChain(previous) {
    if (!Array.isArray(previous?.watchDeltas)) return []
    const chain = []
    let head = storedWatchBaseDigest(previous)
    for (const raw of previous.watchDeltas) {
        const entry = normalizeWatchDelta(raw)
        if (!entry) return null
        if (head !== null && entry.base !== head) return null
        head = entry.target
        chain.push(entry)
    }
    return chain
}

export function storedWatchBaseDigest(previous) {
    const base = previous?.watchBaseDigest
    return typeof base === 'string' && DIGEST.test(base) ? base : null
}

// Returns the chain to store, or { ok:false, reason } so the route can ask the
// client to fall back to a full watch snapshot.
export function appendWatchDelta(previous, incomingRaw) {
    const incoming = normalizeWatchDelta(incomingRaw)
    if (!incoming) return { ok: false, reason: 'invalid' }
    const chain = storedWatchDeltaChain(previous)
    if (chain === null) return { ok: false, reason: 'corrupt-chain' }
    const storedBase = storedWatchBaseDigest(previous)
    const head = chain.length > 0 ? chain[chain.length - 1].target : storedBase
    if (head !== null && head !== incoming.base) return { ok: false, reason: 'base-mismatch' }
    if (chain.length >= WATCH_DELTA_MAX_ENTRIES) return { ok: false, reason: 'chain-full' }
    let bytes = 0
    for (const entry of chain) bytes += entry.blob.length
    if (bytes + incoming.blob.length > WATCH_DELTA_MAX_BYTES) return { ok: false, reason: 'chain-too-large' }
    return { ok: true, base: storedBase ?? incoming.base, chain: [...chain, incoming] }
}
