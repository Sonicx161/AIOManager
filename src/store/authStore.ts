import { create } from 'zustand'
import {
  saveSessionKey,
  loadSessionKey,
  clearSessionKey,
  clearSyncKeyCache,
  loadSalt,
  loadPasswordHash,
} from '@/lib/session-key'
import { findVaultRestorableDeviceRecord } from '@/lib/boot-session-restore'
import { saveSessionCredentialForPassword } from '@/lib/session-credential'
import { wipeAllData } from '@/lib/storage-reset'
import { resetAllStores } from '@/lib/store-coordinator'

interface SyncKeySource {
  workspaceId: string
  token: string
}

interface SyncUnlockOptions {
  allowGenerate?: boolean
  keepEqualKey?: boolean
  keySource?: SyncKeySource
}

const syncKeySources = new WeakMap<CryptoKey, SyncKeySource & { salt: string; hash: string }>()

interface AuthStore {
  isLocked: boolean
  encryptionKey: CryptoKey | null

  initialize: () => Promise<void>
  setupMasterPassword: (password: string, saltOverride?: Uint8Array, options?: { resetSyncStore?: boolean }) => Promise<void>
  unlock: (password: string) => Promise<boolean>
  lock: () => void
  unlockFromSync: (password: string, saltBase64?: string, options?: SyncUnlockOptions) => Promise<void>
}

async function rawKeyBase64(key: CryptoKey): Promise<string | null> {
  try {
    return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey('raw', key))))
  } catch {
    return null
  }
}

export const useAuthStore = create<AuthStore>((set, get) => ({
  isLocked: true,
  encryptionKey: null,

  initialize: async () => {
    const salt = loadSalt()
    const storedHash = loadPasswordHash()
    const passwordSet = !!(salt && storedHash)

    if (!salt && !storedHash) {
      set({ isLocked: false })
      return
    }

    if (!passwordSet) {
      // Partial metadata means the browser session needs a normal sign-in
      // or cloud restore before encrypted account data can be used safely.
      set({ isLocked: true })
      return
    }

    const sessionKey = await loadSessionKey()

    if (sessionKey && (await findVaultRestorableDeviceRecord())) {
      set({
        encryptionKey: sessionKey,
        isLocked: false,
      })
    } else {
      // A restored vault key alone is a credentialless session: the password is never
      // persisted, so without a silently-activatable remembered device record every
      // request would authenticate as deriveSyncToken('') and 401 across the
      // password-verified routes (stremio-proxy, Nuvio QR, backup, re-auth) while sync
      // failures stay silent. Present the gate and collect a real credential instead.
      set({ isLocked: true })
    }
  },

  setupMasterPassword: async (password: string, saltOverride?: Uint8Array, options?: { resetSyncStore?: boolean }) => {
    if (password.length < 8) {
      throw new Error('Password must be at least 8 characters')
    }

    const { generateSalt, deriveKeyAndHash, saveSalt, savePasswordHash } = await import('@/lib/crypto')
    const salt = saltOverride ?? generateSalt()
    const { hash, key } = await deriveKeyAndHash(String(password), salt)

    if (!saveSalt(salt) || !savePasswordHash(hash)) {
      console.warn('Your session may not persist across page reloads.')
    }
    try {
      await saveSessionKey(key)
    } catch {
      // non-fatal - key is in zustand state for this session
    }

    await wipeAllData()
    await resetAllStores({ includeSync: options?.resetSyncStore ?? true })

    if (!saveSalt(salt) || !savePasswordHash(hash)) {
      console.warn('Your session may not persist across page reloads.')
    }
    try {
      await saveSessionKey(key)
    } catch {
      // non-fatal - key is in zustand state for this session
    }

    set({
      encryptionKey: key,
      isLocked: false,
    })
  },

  unlock: async (password: string) => {
    const { deriveVerifiedKey, deriveSyncKeyRaw, cachePreparedSyncKey } = await import('@/lib/crypto')
    const salt = loadSalt()
    const storedHash = loadPasswordHash()

    if (!salt || !storedHash) {
      throw new Error('App is not initialized. Set up a master password or login via Cloud Sync.')
    }

    // Overlap the sync-key derivation with the password check; nothing is
    // cached or persisted until deriveVerifiedKey accepts the password.
    const preparedSyncKey = (async () => {
      try {
        const { useSyncStore } = await import('@/store/syncStore')
        const { auth, syncSaltB64 } = useSyncStore.getState()
        if (!auth.id) return null
        const keySalt = syncSaltB64 ? Uint8Array.from(atob(syncSaltB64), c => c.charCodeAt(0)) : undefined
        const raw = await deriveSyncKeyRaw(String(password), keySalt)
        return { accountId: auth.id, keySalt, raw }
      } catch {
        return null
      }
    })()

    const key = await deriveVerifiedKey(String(password), salt, storedHash)

    if (!key) {
      // Discard the speculative derivation; never write for a rejected password.
      void preparedSyncKey
      return false
    }

    const prepared = await preparedSyncKey
    if (prepared) {
      await cachePreparedSyncKey(String(password), prepared.keySalt, prepared.raw)
      try {
        await saveSessionCredentialForPassword(prepared.accountId, String(password), undefined, prepared.raw)
      } catch {}
    } else {
      // The wire credential must exist before the reload-restorable vault key, or a reload in between adopts a stale device token.
      try {
        const { useSyncStore } = await import('@/store/syncStore')
        const { auth, syncSaltB64 } = useSyncStore.getState()
        await saveSessionCredentialForPassword(auth.id, String(password), syncSaltB64)
      } catch {}
    }

    await saveSessionKey(key)

    set({
      encryptionKey: key,
      isLocked: false,
    })

    return true
  },

  lock: () => {
    clearSessionKey()
    clearSyncKeyCache()
    import('@/store/accountStore').then(({ clearAuthKeyCache }) => {
      clearAuthKeyCache()
    })
    import('@/lib/display-read-cache').then(({ clearDisplayReadCache }) => clearDisplayReadCache()).catch(() => {})
    import('@/lib/pmdb-list-publisher').then(({ _invalidateAuthCache }) => _invalidateAuthCache()).catch(() => {})
    import('@/store/syncStore').then(({ useSyncStore }) => {
      const { auth } = useSyncStore.getState()
      if (auth.isAuthenticated) {
        useSyncStore.setState({ auth: { ...auth, password: '' } })
      }
    })
    try { sessionStorage.removeItem('aioman-sync-password') } catch {}
    set({
      encryptionKey: null,
      isLocked: true,
    })
  },

  /**
   * Reset master password and wipe all data
   * This is a destructive operation - all accounts and addons will be lost
   */

  unlockFromSync: async (password: string, saltBase64?: string, options?: SyncUnlockOptions) => {
    const { generateSalt, deriveKeyAndHash, hashPassword, saveSalt, savePasswordHash } = await import('@/lib/crypto')
    let salt: Uint8Array | null = null

    if (saltBase64) {
      try {
        salt = Uint8Array.from(atob(saltBase64), (c) => c.charCodeAt(0))
        if (!saveSalt(salt)) {
          console.warn('Your session may not persist across page reloads.')
        }
      } catch (e) {
        if (import.meta.env.DEV) console.error('Failed to decode sync salt:', e)
      }
    }

    if (!salt) {
      salt = loadSalt()
    }

    if (!salt) {
      if (!options?.allowGenerate) {
        // Refuse to invent a salt. Deriving a key from a new salt produces a DIFFERENT key,
        // which silently fails to decrypt any account authKey or vault entry that was encrypted
        // under the original salt. The caller only allows generation when there is no existing
        // encrypted data to corrupt (e.g. a brand-new or empty account).
        throw new Error('Encryption salt missing; this account can only be restored from the device or browser where it was created.')
      }
      salt = generateSalt()
      if (!saveSalt(salt)) {
        console.warn('Your session may not persist across page reloads.')
      }
      if (import.meta.env.DEV) console.warn('[Auth] No salt available; generated fresh local encryption metadata for an empty account.')
    }

    const current = options?.keepEqualKey && !get().isLocked ? get().encryptionKey : null
    const source = current ? syncKeySources.get(current) : undefined
    const saltText = btoa(String.fromCharCode(...salt))
    const keySource = options?.keySource
    if (current && source && keySource && source.workspaceId === keySource.workspaceId
      && source.token === keySource.token && source.salt === saltText && source.hash === loadPasswordHash()) {
      // Never trust the cached source alone: re-verify the supplied password.
      if (await hashPassword(password, salt) === source.hash) return
    }

    const { key, hash } = await deriveKeyAndHash(password, salt)

    // Save password hash locally to satisfy isPasswordSetup()
    // This removes the "Master password not set up" barrier for synced accounts
    if (!savePasswordHash(hash)) {
      console.warn('Your session may not persist across page reloads.')
    }

    // A same-session refresh that derives identical key bytes keeps the installed key object, which readers treat as the unlock epoch.
    const previous = options?.keepEqualKey ? get().encryptionKey : null
    const installed = previous && await rawKeyBase64(previous) === hash && get().encryptionKey === previous ? previous : key

    await saveSessionKey(installed)

    const published = installed !== key && get().encryptionKey !== installed ? key : installed
    if (keySource) syncKeySources.set(published, { ...keySource, salt: saltText, hash })
    set({ encryptionKey: published, isLocked: false })
  },

}))
