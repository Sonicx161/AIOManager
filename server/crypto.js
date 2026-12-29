import crypto from 'crypto'

const ALGORITHM = 'aes-256-gcm'
const IV_LENGTH = 12

const _keyCache = new Map()

function deriveKey(secret) {
    const cached = _keyCache.get(secret)
    if (cached) return cached
    if (_keyCache.size > 100) {
        const evictCount = Math.ceil(_keyCache.size * 0.25)
        let evicted = 0
        for (const key of _keyCache.keys()) {
            if (evicted >= evictCount) break
            _keyCache.delete(key)
            evicted++
        }
    }
    const key = crypto.createHash('sha256').update(String(secret)).digest()
    _keyCache.set(secret, key)
    return key
}

export function encrypt(text, secret) {
    if (!secret) throw new Error('Encryption secret is required')
    if (text === null || text === undefined) return null

    const key = deriveKey(secret)
    const iv = crypto.randomBytes(IV_LENGTH)
    const cipher = crypto.createCipheriv(ALGORITHM, key, iv)

    let encrypted = cipher.update(text, 'utf8', 'base64')
    encrypted += cipher.final('base64')

    const authTag = cipher.getAuthTag().toString('base64')

    return `${iv.toString('base64')}:${encrypted}:${authTag}`
}

export function decrypt(encryptedData, secrets) {
    if (!secrets) throw new Error('Encryption secret is required')

    if (!encryptedData || typeof encryptedData !== 'string' || !encryptedData.includes(':')) return encryptedData

    const parts = encryptedData.split(':')
    // Legacy plaintext passthrough is load-bearing: non-3-part values (plaintext JSON
    // bundles, passwords, tokens) cannot be encrypt() output and return verbatim.
    if (parts.length !== 3) return encryptedData
    // Try GCM before any http passthrough: a genuine ciphertext whose IV base64
    // happens to start with "http" must decrypt (the old startsWith('http')
    // early-return made such rows self-perpetuating). Legacy plaintext URLs with
    // a port split into exactly 3 parts but fail GCM auth, then fall through to
    // the URL-parse fallback below.

    const candidates = Array.isArray(secrets) ? secrets : [secrets]

    for (const secret of candidates) {
        try {
            const [ivBase64, ciphertextBase64, authTagBase64] = parts
            // GCM authenticates an empty ciphertext, so '' is a valid payload:
            // only the IV and tag are structurally required.
            if (!ivBase64 || !authTagBase64) continue

            const key = deriveKey(secret)
            const iv = Buffer.from(ivBase64, 'base64')
            const ciphertext = Buffer.from(ciphertextBase64, 'base64')
            const authTag = Buffer.from(authTagBase64, 'base64')

            const decipher = crypto.createDecipheriv(ALGORITHM, key, iv)
            decipher.setAuthTag(authTag)

            let decrypted = decipher.update(ciphertext, 'base64', 'utf8')
            decrypted += decipher.final('utf8')

            return decrypted
        } catch (err) {
            continue
        }
    }

    // GCM failed for every candidate: a legacy plaintext URL (3 colon-parts, e.g.
    // with a port) still passes through verbatim; anything else is lost/null as before.
    if (/^https?:\/\//i.test(encryptedData)) {
        try {
            if (new URL(encryptedData).hostname) return encryptedData
        } catch { /* not a URL - fall through to null */ }
    }

    console.warn('[Crypto] Decryption failed for all candidate keys. Data may be corrupted or key lost.')
    return null
}

export function generateRandomKey() {
    return crypto.randomBytes(32).toString('hex')
}
