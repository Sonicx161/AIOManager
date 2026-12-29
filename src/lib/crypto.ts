import { trace } from './trace.ts'
import { base64ToBytes, bytesToBase64 } from './base64.ts'
export { bytesToBase64 } from './base64.ts'
export {
  loadSalt,
  saveSalt,
  loadPasswordHash,
  savePasswordHash,
  hasSessionKey,
  saveSessionKey,
  loadSessionKey,
  clearSessionKey,
  deriveSyncToken,
  clearSyncKeyCache,
  clearLocalAuthSecrets,
  restoreLocalAuthSecrets,
} from './session-key.ts'
export type { LocalAuthSecretsSnapshot } from './session-key.ts'
import { cacheSyncKey, readCachedSyncKey, loadSalt, loadPasswordHash } from './session-key.ts'

const PBKDF2_ITERATIONS = 600000
const SALT_LENGTH = 16
const IV_LENGTH = 12

// Two workers (or one worker + the async main-thread WebCrypto path) so an
// unlock's password check and sync-key derivation overlap instead of queueing.
const PBKDF2_MAX_WORKERS = 2
const pbkdf2Workers: (Worker | null)[] = []
const pbkdf2WorkerLoad: number[] = []
let pbkdf2WorkerFailed = false
let pbkdf2RequestId = 0
// A healthy worker is however slow the device is; the hard timeout only exists to
// recover from a worker that will never answer. Before the first reply it waits
// far beyond any real 600k-iteration derivation, and once a reply has arrived it
// adapts to the observed derivation time, so a slow device is never terminated
// mid-derivation and redone on the main thread (the old fixed 5s cap did exactly
// that: two derivations per request plus full main-thread blocking).
const PBKDF2_WORKER_FIRST_TIMEOUT_MS = 30_000
let pbkdf2WorkerDelivered = false
let pbkdf2WorkerLastMs = 0
const pbkdf2FirstTimeoutMs = PBKDF2_WORKER_FIRST_TIMEOUT_MS

function pbkdf2WorkerTimeoutMs(): number {
    if (!pbkdf2WorkerDelivered) return pbkdf2FirstTimeoutMs
    return Math.max(pbkdf2FirstTimeoutMs, pbkdf2WorkerLastMs * 6)
}


interface Pbkdf2WorkerRequest {
  id: number
  password: string
  salt: Uint8Array
  iterations: number
  length: number
}

interface Pbkdf2WorkerResponse {
  id: number
  bits?: ArrayBuffer
  error?: string
}

function createPbkdf2Worker(): Worker | null {
  if (pbkdf2WorkerFailed) return null
  try {
    return new Worker(new URL('../workers/pbkdf2-worker.ts', import.meta.url))
  } catch {
    pbkdf2WorkerFailed = true
    return null
  }
}

// At most one derivation per worker; the rest run on WebCrypto's async
// threads, so two concurrent 600k derivations overlap instead of queueing.
function acquirePbkdf2Worker(): { worker: Worker; slot: number } | null {
  if (pbkdf2WorkerFailed) return null
  for (let slot = 0; slot < PBKDF2_MAX_WORKERS; slot++) {
    if ((pbkdf2WorkerLoad[slot] ?? 0) === 0 && pbkdf2Workers[slot]) {
      pbkdf2WorkerLoad[slot] = 1
      return { worker: pbkdf2Workers[slot]!, slot }
    }
  }
  for (let slot = 0; slot < PBKDF2_MAX_WORKERS; slot++) {
    if (pbkdf2Workers[slot]) continue
    const worker = createPbkdf2Worker()
    if (!worker) return null
    pbkdf2Workers[slot] = worker
    pbkdf2WorkerLoad[slot] = 1
    return { worker, slot }
  }
  return null
}

async function derivePbkdf2OnMain(
  password: string,
  salt: Uint8Array,
  iterations: number,
  length: number
): Promise<ArrayBuffer> {
  const encoder = new TextEncoder()
  const passwordBuffer = encoder.encode(String(password))
  const keyMaterial = await crypto.subtle.importKey('raw', passwordBuffer, 'PBKDF2', false, [
    'deriveBits',
  ])
  return crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: salt as BufferSource,
      iterations,
      hash: 'SHA-256',
    },
    keyMaterial,
    length
  )
}

function derivePbkdf2ViaWorker(
  password: string,
  salt: Uint8Array,
  iterations: number,
  length: number
): Promise<ArrayBuffer> {
  const acquired = acquirePbkdf2Worker()
  if (!acquired) {
    trace('crypto', 'pbkdf2.path', { path: 'main', reason: 'no-idle-worker' })
    return derivePbkdf2OnMain(password, salt, iterations, length)
  }
  const { worker, slot } = acquired
  let released = false
  const release = () => {
    if (released) return
    released = true
    pbkdf2WorkerLoad[slot] = Math.max(0, (pbkdf2WorkerLoad[slot] ?? 1) - 1)
  }
  const id = ++pbkdf2RequestId
  const requestStart = Date.now()
  return new Promise<ArrayBuffer>((resolve) => {
    let completed = false
    const cleanup = () => {
      worker.removeEventListener('message', onMessage)
      worker.removeEventListener('error', onError)
      worker.removeEventListener('messageerror', onError)
    }
    const doResolve = (value: PromiseLike<ArrayBuffer> | ArrayBuffer) => {
      if (!completed) {
        completed = true
        cleanup()
        release()
        clearTimeout(timer)
        resolve(value)
      }
    }
    const onMessage = (event: MessageEvent<Pbkdf2WorkerResponse>) => {
      const data = event.data
      if (!data || data.id !== id) return
      if (data.error || !data.bits) {
        trace('crypto', 'pbkdf2.path', { path: 'main', reason: 'worker-error' })
        doResolve(derivePbkdf2OnMain(password, salt, iterations, length))
      } else {
        pbkdf2WorkerDelivered = true
        pbkdf2WorkerLastMs = Date.now() - requestStart
        trace('crypto', 'pbkdf2.path', { path: 'worker' })
        doResolve(data.bits)
      }
    }
    const onError = () => {
      // A crashed worker is dead: evict it so acquirePbkdf2Worker never hands it out again.
      worker.terminate()
      if (pbkdf2Workers[slot] === worker) pbkdf2Workers[slot] = null
      trace('crypto', 'pbkdf2.path', { path: 'main', reason: 'worker-error' })
      doResolve(derivePbkdf2OnMain(password, salt, iterations, length))
    }
    worker.addEventListener('message', onMessage)
    worker.addEventListener('error', onError)
    // Fail fast to the main-thread fallback on an undecodable reply
    // instead of stalling to the worker timeout.
    worker.addEventListener('messageerror', onError)
    const request: Pbkdf2WorkerRequest = { id, password, salt, iterations, length }
    worker.postMessage(request)
    // The fallback only starts after the worker is terminated, so one request never
    // runs two derivations concurrently; on timeout the worker is presumed dead.
    const timer = setTimeout(() => {
      worker.terminate()
      if (pbkdf2Workers[slot] === worker) pbkdf2Workers[slot] = null
      trace('crypto', 'pbkdf2.path', { path: 'main', reason: 'worker-timeout' })
      doResolve(derivePbkdf2OnMain(password, salt, iterations, length))
    }, pbkdf2WorkerTimeoutMs())
  })
}

async function runPbkdf2(
  password: string,
  salt: Uint8Array,
  iterations: number,
  length: number
): Promise<ArrayBuffer> {
  try {
    return await derivePbkdf2ViaWorker(password, salt, iterations, length)
  } catch {
    return derivePbkdf2OnMain(password, salt, iterations, length)
  }
}

export async function deriveKey(password: string, salt: Uint8Array): Promise<CryptoKey> {
  const start = Date.now()
  trace('crypto', 'deriveKey.start', { iterations: PBKDF2_ITERATIONS })
  try {
    const bits = await runPbkdf2(String(password), salt, PBKDF2_ITERATIONS, 256)
    const key = await crypto.subtle.importKey(
      'raw',
      bits,
      { name: 'AES-GCM', length: 256 },
      true,
      ['encrypt', 'decrypt']
    )
    trace('crypto', 'deriveKey.success', { timing: Date.now() - start })
    return key
  } catch (err) {
    trace('crypto', 'deriveKey.error', { timing: Date.now() - start, error: (err as Error)?.message })
    throw err
  }
}

export async function encrypt(data: string, key: CryptoKey): Promise<string> {
  const encoder = new TextEncoder()
  const dataBuffer = encoder.encode(String(data))

  const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH))

  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, dataBuffer)

  const combined = new Uint8Array(iv.length + ciphertext.byteLength)
  combined.set(iv, 0)
  combined.set(new Uint8Array(ciphertext), iv.length)

  return bytesToBase64(combined)
}

export async function decrypt(encrypted: string, key: CryptoKey): Promise<string> {
  if (!encrypted) return ''
  const combined = base64ToBytes(encrypted)

  const iv = combined.slice(0, IV_LENGTH)
  const ciphertext = combined.slice(IV_LENGTH)

  const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext)

  const decoder = new TextDecoder()
  return decoder.decode(decrypted)
}

export async function hashPassword(password: string, salt: Uint8Array): Promise<string> {
  const hashBits = await runPbkdf2(String(password), salt, PBKDF2_ITERATIONS, 256)

  const hashArray = new Uint8Array(hashBits)
  return btoa(String.fromCharCode(...hashArray))
}

// Password verification and AES key derivation share the same PBKDF2 result.
export async function deriveKeyAndHash(password: string, salt: Uint8Array): Promise<{ key: CryptoKey; hash: string }> {
  const bits = await runPbkdf2(String(password), salt, PBKDF2_ITERATIONS, 256)
  const hash = btoa(String.fromCharCode(...new Uint8Array(bits)))
  const key = await crypto.subtle.importKey('raw', bits, { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt'])
  return { key, hash }
}

// Return the derived key only when the local password hash matches.
export async function deriveVerifiedKey(password: string, salt: Uint8Array, storedHash: string): Promise<CryptoKey | null> {
  const { key, hash } = await deriveKeyAndHash(password, salt)
  return hash === storedHash ? key : null
}

export function generateSalt(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(SALT_LENGTH))
}

export function isPasswordSetup(): boolean {
  return !!(loadSalt() && loadPasswordHash())
}

const SYNC_KEY_SALT = new TextEncoder().encode('aiomanager-sync-key-v2')

async function syncKeyCacheKey(password: string, salt: Uint8Array): Promise<string> {
  let saltKey = ''
  for (let i = 0; i < salt.length; i++) saltKey += String.fromCharCode(salt[i])
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${String(password)}|${btoa(saltKey)}`))
  return 'k:' + Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
}

// Legacy sync-key shapes below stay for reads of existing vaults. A future
// versioned envelope ('v2.<salt>.<iv>.<ct>') is the migration target.

export async function deriveSyncEncryptionKey(password: string, salt?: Uint8Array): Promise<CryptoKey> {
  const effectiveSalt = salt ?? SYNC_KEY_SALT
  const cacheKey = await syncKeyCacheKey(password, effectiveSalt)
  const cached = readCachedSyncKey(cacheKey)
  if (cached) return cached
  const bits = await runPbkdf2(String(password), effectiveSalt, PBKDF2_ITERATIONS, 256)
  const key = await crypto.subtle.importKey(
    'raw',
    bits,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  )
  cacheSyncKey(cacheKey, key)
  return key
}

export async function deriveSyncKeyRaw(password: string, salt?: Uint8Array): Promise<Uint8Array> {
  const effectiveSalt = salt ?? SYNC_KEY_SALT
  const bits = await runPbkdf2(String(password), effectiveSalt, PBKDF2_ITERATIONS, 256)
  return new Uint8Array(bits)
}

// Seeds the cache only once the password is verified, so a wrong password can
// never poison the entry a later correct unlock would read.
export async function cachePreparedSyncKey(password: string, salt: Uint8Array | undefined, raw: Uint8Array): Promise<void> {
  const effectiveSalt = salt ?? SYNC_KEY_SALT
  const key = await importSyncKey(raw)
  cacheSyncKey(await syncKeyCacheKey(String(password), effectiveSalt), key)
}

export async function exportSyncKeyRaw(password: string, salt?: Uint8Array): Promise<Uint8Array> {
  const effectiveSalt = salt ?? SYNC_KEY_SALT
  const raw = await deriveSyncKeyRaw(String(password), effectiveSalt)
  // Prime deriveSyncEncryptionKey: the first sync/decrypt after this call must
  // be a cache hit, not a third 600k PBKDF2 derivation.
  await cachePreparedSyncKey(String(password), effectiveSalt, raw)
  return raw
}

export async function importSyncKey(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    raw as BufferSource,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  )
}

export async function encryptSyncPayloadWithKey(plaintext: string, key: CryptoKey): Promise<string> {
  return encrypt(plaintext, key)
}

export async function decryptSyncPayloadWithKey(ciphertext: string, key: CryptoKey): Promise<string> {
  const result = await decrypt(ciphertext, key)
  if (!result) throw new Error('Decryption failed')
  return result
}

export async function encryptSyncPayload(plaintext: string, password: string, salt?: Uint8Array): Promise<string> {
  const start = Date.now()
  trace('crypto', 'encryptSyncPayload.start', { bytes: plaintext.length })
  try {
    const key = await deriveSyncEncryptionKey(password, salt)
    const result = await encrypt(plaintext, key)
    trace('crypto', 'encryptSyncPayload.success', { bytes: plaintext.length, timing: Date.now() - start })
    return result
  } catch (err) {
    trace('crypto', 'encryptSyncPayload.error', { bytes: plaintext.length, timing: Date.now() - start, error: (err as Error)?.message })
    throw err
  }
}

export async function decryptSyncPayload(ciphertext: string, password: string, salt?: Uint8Array): Promise<string> {
  const start = Date.now()
  trace('crypto', 'decryptSyncPayload.start', {})
  try {
    const key = await deriveSyncEncryptionKey(password, salt)
    try {
      const result = await decrypt(ciphertext, key)
      trace('crypto', 'decryptSyncPayload.success', { path: 'gcm', timing: Date.now() - start })
      return result
    } catch {
      const { AES, enc } = await import('crypto-js')
      const bytes = AES.decrypt(ciphertext, password)
      const decrypted = bytes.toString(enc.Utf8)
      if (!decrypted) throw new Error('Decryption failed')
      trace('crypto', 'decryptSyncPayload.success', { path: 'legacy-fallback', timing: Date.now() - start })
      return decrypted
    }
  } catch (err) {
    trace('crypto', 'decryptSyncPayload.error', { timing: Date.now() - start, error: (err as Error)?.message })
    throw err
  }
}
