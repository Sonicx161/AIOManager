// Compress-then-encrypt for large server-readable addon lists at rest.
// Marker `br1:` cannot collide with JSON plaintext, which starts `[` or `{`.
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib'
import { decrypt, encrypt } from '../crypto.js'
import { FALLBACK_KEYS, PRIMARY_KEY } from '../keys.js'

export const COMPRESSED_SEAL_PREFIX = 'br1:'
const QUALITY = 5
const MIN_COMPRESS_BYTES = 256
const MAX_DECOMPRESSED_BYTES = 64 * 1024 * 1024

export function encodeSealedPlaintext(plaintext) {
    if (typeof plaintext !== 'string' || Buffer.byteLength(plaintext, 'utf8') < MIN_COMPRESS_BYTES) return plaintext
    try {
        const compressed = brotliCompressSync(Buffer.from(plaintext, 'utf8'), {
            params: { [constants.BROTLI_PARAM_QUALITY]: QUALITY },
        })
        const marked = COMPRESSED_SEAL_PREFIX + compressed.toString('base64')
        return Buffer.byteLength(marked, 'utf8') < Buffer.byteLength(plaintext, 'utf8') ? marked : plaintext
    } catch {
        return plaintext
    }
}

// Inverse of encodeSealedPlaintext. Legacy plaintext passes through untouched;
// a corrupt compressed payload returns null so callers fail closed.
export function decodeSealedPlaintext(plaintext) {
    if (typeof plaintext !== 'string' || !plaintext.startsWith(COMPRESSED_SEAL_PREFIX)) return plaintext
    try {
        const raw = Buffer.from(plaintext.slice(COMPRESSED_SEAL_PREFIX.length), 'base64')
        return brotliDecompressSync(raw, { maxOutputLength: MAX_DECOMPRESSED_BYTES }).toString('utf8')
    } catch {
        return null
    }
}

export function sealListText(plaintext, secret = PRIMARY_KEY) {
    return encrypt(encodeSealedPlaintext(plaintext), secret)
}

export function openListText(ciphertext, secrets = FALLBACK_KEYS) {
    const plaintext = decrypt(ciphertext, secrets)
    if (typeof plaintext !== 'string') return null
    return decodeSealedPlaintext(plaintext)
}
