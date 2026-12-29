// Lightweight auth/session helpers with no password derivation: the boot gate
// and the login screen use these so they never pull in crypto.ts (PBKDF2 worker
// + 600k-iteration derivation). crypto.ts re-exports them for existing callers.

const STORAGE_KEYS = {
  USER_SALT: 'aioman:user-salt',
  PASSWORD_HASH: 'aioman:password-hash',
  SESSION_KEY: 'aioman:session-key',
}

export function hasSessionKey(): boolean {
  try {
    return !!sessionStorage.getItem(STORAGE_KEYS.SESSION_KEY)
  } catch {
    return false
  }
}

export async function saveSessionKey(key: CryptoKey): Promise<void> {
  try {
    const keyBuffer = await crypto.subtle.exportKey('raw', key)
    const keyArray = new Uint8Array(keyBuffer)
    const keyBase64 = btoa(String.fromCharCode(...keyArray))
    sessionStorage.setItem(STORAGE_KEYS.SESSION_KEY, keyBase64)
  } catch (error) {
    if (import.meta.env.DEV) console.error('Failed to save session key:', error)
    throw error
  }
}

export async function loadSessionKey(): Promise<CryptoKey | null> {
  try {
    const keyBase64 = sessionStorage.getItem(STORAGE_KEYS.SESSION_KEY)
    if (!keyBase64) return null
    const keyArray = Uint8Array.from(atob(keyBase64), (c) => c.charCodeAt(0))
    return await crypto.subtle.importKey(
      'raw',
      keyArray,
      { name: 'AES-GCM', length: 256 },
      true,
      ['encrypt', 'decrypt']
    )
  } catch (error) {
    if (import.meta.env.DEV) console.error('Failed to load session key:', error)
    return null
  }
}

export function clearSessionKey(): void {
  try {
    sessionStorage.removeItem(STORAGE_KEYS.SESSION_KEY)
  } catch {}
}

export function loadSalt(): Uint8Array | null {
  try {
    const saltBase64 = localStorage.getItem(STORAGE_KEYS.USER_SALT)
    if (!saltBase64) return null
    return Uint8Array.from(atob(saltBase64), (c) => c.charCodeAt(0))
  } catch {
    return null
  }
}

export function saveSalt(salt: Uint8Array): boolean {
  try {
    localStorage.setItem(STORAGE_KEYS.USER_SALT, btoa(String.fromCharCode(...salt)))
    return true
  } catch {
    console.warn('Your session may not persist across page reloads.')
    return false
  }
}

export function loadPasswordHash(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEYS.PASSWORD_HASH)
  } catch {
    return null
  }
}

export function savePasswordHash(hash: string): boolean {
  try {
    localStorage.setItem(STORAGE_KEYS.PASSWORD_HASH, hash)
    return true
  } catch {
    console.warn('Your session may not persist across page reloads.')
    return false
  }
}

// One-way wire token for Cloud Sync; SHA-256 only, no PBKDF2.
export async function deriveSyncToken(password: string, salt?: string): Promise<string> {
  const encoder = new TextEncoder()
  const strPassword = String(password)
  const pepper = salt ? `:sync-auth-token:${salt}` : ':sync-auth-token'
  const hashBuffer = await crypto.subtle.digest('SHA-256', encoder.encode(strPassword + pepper))
  return Array.from(new Uint8Array(hashBuffer), (b) => b.toString(16).padStart(2, '0')).join('')
}

// Session-scoped sync-key cache lives here so lock() can clear it synchronously
// without loading crypto.ts.
const syncKeyCache = new Map<string, CryptoKey>()
export const SYNC_KEY_CACHE_MAX = 8

export function readCachedSyncKey(cacheKey: string): CryptoKey | undefined {
  return syncKeyCache.get(cacheKey)
}

export function cacheSyncKey(cacheKey: string, key: CryptoKey): void {
  if (syncKeyCache.has(cacheKey)) syncKeyCache.delete(cacheKey)
  syncKeyCache.set(cacheKey, key)
  while (syncKeyCache.size > SYNC_KEY_CACHE_MAX) {
    const oldest = syncKeyCache.keys().next().value
    if (oldest === undefined) break
    syncKeyCache.delete(oldest)
  }
}

export function clearSyncKeyCache(): void {
  syncKeyCache.clear()
}

export interface LocalAuthSecretsSnapshot {
  passwordHash: string | null
  userSalt: string | null
  sessionKey: string | null
}

export function clearLocalAuthSecrets(): LocalAuthSecretsSnapshot {
  const snapshot: LocalAuthSecretsSnapshot = { passwordHash: null, userSalt: null, sessionKey: null }
  try {
    snapshot.passwordHash = localStorage.getItem(STORAGE_KEYS.PASSWORD_HASH)
    snapshot.userSalt = localStorage.getItem(STORAGE_KEYS.USER_SALT)
    snapshot.sessionKey = sessionStorage.getItem(STORAGE_KEYS.SESSION_KEY)
    localStorage.removeItem(STORAGE_KEYS.PASSWORD_HASH)
    localStorage.removeItem(STORAGE_KEYS.USER_SALT)
    sessionStorage.removeItem(STORAGE_KEYS.SESSION_KEY)
  } catch {
    // Storage may be blocked; caller can still continue with cloud login.
  }
  return snapshot
}

export function restoreLocalAuthSecrets(snapshot: LocalAuthSecretsSnapshot): void {
  try {
    if (snapshot.passwordHash) localStorage.setItem(STORAGE_KEYS.PASSWORD_HASH, snapshot.passwordHash)
    else localStorage.removeItem(STORAGE_KEYS.PASSWORD_HASH)
    if (snapshot.userSalt) localStorage.setItem(STORAGE_KEYS.USER_SALT, snapshot.userSalt)
    else localStorage.removeItem(STORAGE_KEYS.USER_SALT)
    if (snapshot.sessionKey) sessionStorage.setItem(STORAGE_KEYS.SESSION_KEY, snapshot.sessionKey)
    else sessionStorage.removeItem(STORAGE_KEYS.SESSION_KEY)
  } catch {
    // Best-effort rollback for recovery flows.
  }
}
