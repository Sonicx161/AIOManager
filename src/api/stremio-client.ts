import { addonManifestUrl } from '@/lib/addon-endpoint-url'
import { AddonDescriptor, AddonManifest } from '@/types/addon'
import { LibraryItem } from '@/types/activity'
import { resilientFetch } from '@/lib/api-resilience'
import { useSyncStore } from '@/store/syncStore'
import { getSyncPasswordHeader } from '@/lib/sync-auth'
import { getHostnameIdentifier, identifyAddon } from '@/lib/addon-identifier'
import { trace } from '@/lib/trace'
import { restoreKnownManifests } from '@/lib/manifest-placeholder'
import { ACCOUNT_CONTEXT_SYSTEM_CHECK } from '@/lib/account-contexts'
import { manifestFetchErrorMessage, readErrorBody } from '@/lib/manifest-fetch-error'
import { hasStremioAuthKey, NO_STREMIO_KEY_MESSAGE } from '@/lib/stremio-auth-key'
import { exchangeFacebookLogin, exchangeAppleLogin, deleteStremioUser, type RelayLoginResult } from './stremio-relay'
import { fetchStremioMetaBatch, validateStremioMetaRows } from '@/lib/stremio-meta-batch'
import { isStremioSessionGone, stremioSessionGoneError } from '@/lib/stremio-session'
import { authErrorFromPayload, buildAddLibraryRow, buildLibraryRemovalChange, chooseRemovalRow, dedupeLibraryRows, dedupeMetaRows, isStremioAuthError, libraryRowsEqual } from '@/lib/stremio-rows'

async function getProxyAuthHeaders(): Promise<Record<string, string>> {
    const { auth } = useSyncStore.getState()
    if (!auth.isAuthenticated) return {}
    return {
        'x-sync-user': auth.id,
        'x-sync-password': await getSyncPasswordHeader(auth),
    }
}

const API_BASE = 'https://api.strem.io'

// Stremio returns HTTP 200 with `{ error: { code: 1 } }` for a dead session, so key on
// that code (plus legacy 401) instead of string-matching messages.
export function rethrowStremioError(error: unknown): never {
  // A proxy/session rejection or a proxy/WAF block is not a Stremio login: keep it intact.
  if ((error as { isProxyAuthError?: boolean })?.isProxyAuthError === true) throw error
  if ((error as { isProxyBlockedError?: boolean })?.isProxyBlockedError === true) throw error
  if (isStremioAuthError(error)) throw new Error('Invalid or expired auth key')
  if (error instanceof Error && error.message.includes('Failed to fetch')) {
    throw new Error('Network error - check your internet connection or CORS configuration')
  }
  throw error
}

export interface LoginResponse {
  authKey: string
  user: {
    _id: string
    email: string
    avatar?: string
  }
}


interface SetAddonCollectionOptions {
  allowCollectionShrink?: boolean
  previousCollection?: AddonDescriptor[]
}

const ADDON_REFRESH_ERROR_PATTERN = /AddonsPulledFromAPI|UserAddonsLocked|manifest.*missing field|upstream returned 403|forbidden|access denied|status\s*403|\b403\b/i

// A server-served last-good collection is not a live read: never cache it or adopt removals from it.
const recoveredCollections = new WeakSet<AddonDescriptor[]>()
export function isRecoveredAddonCollection(addons: AddonDescriptor[] | null | undefined): boolean {
  return Boolean(addons) && recoveredCollections.has(addons as AddonDescriptor[])
}

async function serverPost(path: string, body: Record<string, unknown>, headers?: Record<string, string>, beforeDispatch?: () => void | Promise<void>, retries = beforeDispatch ? 0 : undefined) {
  if ('authKey' in body && !hasStremioAuthKey(body.authKey)) throw new Error(NO_STREMIO_KEY_MESSAGE)
  const authHeaders = await getProxyAuthHeaders()
  await beforeDispatch?.()
  const res = await resilientFetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders, ...headers },
    body: JSON.stringify(body),
    timeout: 30000,
    retries,
  })
  const text = await res.text()
  let data: Record<string, unknown>
  let isJson = false
  try { data = JSON.parse(text); isJson = true } catch { data = {} }
  if (!res.ok) {
    const errorVal = data?.error
    let message = (typeof errorVal === 'string' ? errorVal : (errorVal as Record<string, unknown>)?.message as string) || `Server error: ${res.status}`
    const error = new Error(message) as Error & { status?: number; isProxyAuthError?: boolean; isProxyBlockedError?: boolean }
    error.status = res.status
    // AIOManager's own proxy/session auth answered (requireProxyAuth), not Stremio:
    // only the server's explicit code tags it, never a bare 401 that a legacy
    // Stremio error could also produce.
    if (data?.code === 'AIOM_PROXY_AUTH') {
      error.isProxyAuthError = true
    } else if (res.status === 403) {
      // /api/stremio-proxy never uses 403 for Stremio auth (dead sessions are HTTP 200 code 1).
      error.isProxyBlockedError = true
      error.isProxyAuthError = true
      if (!isJson || !data?.error) {
        message = 'Request blocked by your reverse proxy or WAF (HTTP 403). Check proxy/WAF rules for /api/stremio-proxy (such as JSON argument or body limits) and try again.'
        error.message = message
      }
      // A JSON string error (e.g. the proxy's own "Method Not Allowed") keeps its
      // real message instead of being rewritten as a Stremio login expiry.
    } else if (res.status === 401 && !isJson) {
      // A non-JSON 401 is an edge/proxy sign-in wall (Authelia, Cloudflare Access)
      // intercepting the proxy path, not Stremio rejecting the auth key.
      error.isProxyAuthError = true
      error.message = 'Request blocked by proxy authentication (HTTP 401). Refresh your proxy sign-in and try again.'
    }
    throw error
  }
  const authError = authErrorFromPayload(data?.error)
  if (authError) throw authError
  return data
}

export class StremioClient {

  async login(email: string, password: string): Promise<LoginResponse> {
    try {
      const response = await resilientFetch(`${API_BASE}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'Auth', email, password })
      })

      let data: Record<string, unknown>
      try { data = await response.json() } catch { throw new Error('Invalid response from Stremio API') }

      if (data?.error) {
        const errData = data.error as Record<string, unknown>
        const message = typeof errData.message === 'string' ? errData.message : (typeof errData === 'string' ? String(errData) : 'Login failed')
        const err = new Error(typeof message === 'string' ? message : JSON.stringify(message))
        const code = errData.code || errData.message
          ; (err as unknown as Record<string, unknown>).code = typeof code === 'string' ? code : JSON.stringify(code)
        throw err
      }

      if (!(data?.result as Record<string, unknown>)?.authKey) {
        throw new Error('Invalid login response - no auth key')
      }

      return (data as { result: LoginResponse }).result
    } catch (error) {
      if (error instanceof Error) {
        if (isStremioAuthError(error)) throw new Error('Invalid email or password')
        if (error.message.includes('Failed to fetch')) throw new Error('Network error - check your internet connection')
      }
      throw error
    }
  }

  async register(email: string, password: string): Promise<LoginResponse> {
    try {
      const response = await resilientFetch(`${API_BASE}/api/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'Auth', email, password })
      })

      let data: Record<string, unknown>
      try { data = await response.json() } catch { throw new Error('Invalid response from Stremio API') }

      if (data?.error) {
        const errData = data.error as Record<string, unknown>
        throw new Error((typeof errData.message === 'string' ? errData.message : undefined) || 'Registration failed')
      }

      if (!(data?.result as Record<string, unknown>)?.authKey) {
        throw new Error('Invalid registration response - no auth key')
      }

      return (data as { result: LoginResponse }).result
    } catch (error) {
      if (error instanceof Error) {
        if (isStremioAuthError(error)) throw new Error('Invalid email or password')
        if (error.message.includes('Failed to fetch')) throw new Error('Network error - check your internet connection')
      }
      throw error
    }
  }

  async authWithFacebook(fbLoginToken: string): Promise<LoginResponse> {
    try {
      const result = await exchangeFacebookLogin(fbLoginToken)
      return this.mapRelayLogin(result)
    } catch (error) {
      if (error instanceof Error && error.message.includes('Failed to fetch')) throw new Error('Network error - check your internet connection')
      throw error
    }
  }

  async authWithApple(credentials: { token: string; sub: string; email: string; name: string }): Promise<LoginResponse> {
    try {
      const result = await exchangeAppleLogin(credentials)
      return this.mapRelayLogin(result)
    } catch (error) {
      if (error instanceof Error && error.message.includes('Failed to fetch')) throw new Error('Network error - check your internet connection')
      throw error
    }
  }

  async deleteUser(authKey: string, password: string): Promise<void> {
    await deleteStremioUser(authKey, password)
  }

  private mapRelayLogin(result: RelayLoginResult): LoginResponse {
    return { authKey: result.authKey, user: { _id: result.user._id || '', email: result.user.email || '' } }
  }

  async getUser(authKey: string): Promise<{
    email: string
    _id: string
    /** Changes on every addon Set (and profile edit); used as a cheap change stamp. */
    lastModified?: number | string
    premiumPrefs?: {
      userProfiles?: Record<string, { name: string; avatar?: string; hasPin?: boolean; locked?: boolean }>
    }
  }> {
    try {
      const data = await serverPost('/api/stremio-proxy', {
        type: 'GetUser',
        authKey,
      }, { 'x-account-context': ACCOUNT_CONTEXT_SYSTEM_CHECK })

      if (data?.error) {
        if (isStremioSessionGone(data.error)) throw stremioSessionGoneError()
        const e = data.error as Record<string, unknown>
        throw new Error((e.message as string) || 'Failed to get user profile')
      }

      if (!data?.result) {
        throw new Error('Invalid getUser response')
      }

      return data.result as unknown as {
        email: string
        _id: string
        lastModified?: number | string
        premiumPrefs?: {
          userProfiles?: Record<string, { name: string; avatar?: string; hasPin?: boolean; locked?: boolean }>
        }
      }
    } catch (error) {
      rethrowStremioError(error)
    }
  }

  async authenticateProfile(masterAuthKey: string, profileId: string, pin: string, accountContext?: string): Promise<{ authKey: string }> {
    if (!hasStremioAuthKey(masterAuthKey)) throw new Error(NO_STREMIO_KEY_MESSAGE)
    if (!profileId.trim() || typeof pin !== 'string') throw new Error('Invalid profile authentication request')
    const data = await serverPost('/api/stremio-proxy', {
      type: 'AuthenticateProfile', authKey: masterAuthKey, profileId, pin,
    }, accountContext ? { 'x-account-context': accountContext } : undefined, undefined, 0)
    if (data?.error) {
      const e = data.error as Record<string, unknown>
      throw new Error((typeof e.message === 'string' ? e.message : undefined) || 'Profile authentication failed')
    }
    const result = data?.result as Record<string, unknown> | undefined
    const user = result?.user as Record<string, unknown> | undefined
    if (user?._id !== profileId || typeof result?.authKey !== 'string' || !result.authKey || result.authKey === masterAuthKey) {
      throw new Error('Invalid profile authentication response')
    }
    return { authKey: result.authKey }
  }

  async getProfilesAddons(authKey: string, accountContext: string = ACCOUNT_CONTEXT_SYSTEM_CHECK): Promise<Record<string, AddonDescriptor[]>> {
    try {
      const data = await serverPost('/api/stremio-proxy', {
        type: 'GetProfilesAddons',
        authKey,
      }, { 'x-account-context': accountContext })

      if (data?.error) {
        if (isStremioSessionGone(data.error)) throw stremioSessionGoneError()
        const e = data.error as Record<string, unknown>
        throw new Error((e.message as string) || 'Failed to get sub-profile addons')
      }

      const profiles = (data?.result as Record<string, unknown>)?.profiles as Record<string, { addons?: unknown[] }> | undefined
      if (!profiles) return {}

      const result: Record<string, AddonDescriptor[]> = {}
      for (const [profileId, profile] of Object.entries(profiles)) {
        const addons = Array.isArray(profile?.addons) ? profile.addons : []
        result[profileId] = (addons as Record<string, unknown>[]).map((addon) => ({
            ...addon,
            manifest: {
                ...(addon.manifest as Record<string, unknown> || {}),
                types: (addon.manifest as Record<string, unknown>)?.types || [],
                resources: (addon.manifest as Record<string, unknown>)?.resources || []
            }
        })) as AddonDescriptor[]
      }
      return result
    } catch (error) {
      rethrowStremioError(error)
    }
  }

  async getLiveAddonCollectionForBitfield(authKey: string, accountContext: string): Promise<AddonDescriptor[] | null> {
    try {
      const data = await serverPost('/api/stremio-proxy', { type: 'AddonCollectionGet', authKey, update: false }, { 'x-account-context': accountContext })
      const result = data?.result as Record<string, unknown> | undefined
      if (data?.error || data?.recoveredFromLastGood || data?.duplicateAddonTransports || !Array.isArray(result?.addons) || result.addons.length === 0) return null
      return result.addons as AddonDescriptor[]
    } catch {
      return null
    }
  }

  async getAddonCollection(authKey: string, accountContext: string = ACCOUNT_CONTEXT_SYSTEM_CHECK, update: boolean = true): Promise<AddonDescriptor[]> {
    try {
      const start = Date.now()
      const fetchCollection = (shouldUpdate: boolean) => serverPost('/api/stremio-proxy', {
          type: 'AddonCollectionGet',
          authKey,
          update: shouldUpdate,
        }, { 'x-account-context': accountContext })

      let data = await fetchCollection(update)
      trace('stremio', 'api-call', { method: 'AddonCollectionGet', timing: Date.now() - start })

      if (data?.error) {
        const errorText = typeof data.error === 'string' ? data.error : JSON.stringify(data.error)
        if (update && ADDON_REFRESH_ERROR_PATTERN.test(errorText)) {
          if (import.meta.env.DEV) console.warn('[Stremio] Live addon refresh failed; falling back to stored collection:', errorText)
          data = await fetchCollection(false)
        }
      }

      if (data?.error) {
        if (isStremioSessionGone(data.error)) throw stremioSessionGoneError()
        const e = data.error as Record<string, unknown>
        const message = typeof data.error === 'string' ? data.error : (e.message as string)
        throw new Error(message || 'Failed to get addon collection')
      }

      const result = data?.result as Record<string, unknown> | undefined
      if (result && typeof result === 'object' && !('addons' in result)) {
        throw new Error('Stremio returned unexpected response - addon collection field missing')
      }
      if (!result?.addons) {
        return []
      }

       const collection = (result.addons as Record<string, unknown>[]).map((addon: Record<string, unknown>) => {
         const transportUrl = (addon.transportUrl as string) || ''
         const manifest = (addon.manifest || {}) as Record<string, unknown>
         const rawManifest = (!manifest.name && addon.transportName)
           ? { ...manifest, name: addon.transportName as string }
           : manifest
         const identifiedManifest = identifyAddon(transportUrl, rawManifest)
         return {
           ...(addon as unknown as AddonDescriptor),
           manifest: {
             ...identifiedManifest,
             id: identifiedManifest.id || 'unknown',
             name: identifiedManifest.name || getHostnameIdentifier(transportUrl),
             version: identifiedManifest.version || '0.0.0',
             description: identifiedManifest.description || '',
             types: identifiedManifest.types || [],
             resources: identifiedManifest.resources || []
           }
         }
       })
       // A manifest Stremio could not resolve stays unresolved: the stored real one wins.
       const restored = restoreKnownManifests(collection)
       if (data?.recoveredFromLastGood === true) recoveredCollections.add(restored)
       return restored
    } catch (error) {
      rethrowStremioError(error)
    }
  }

  async setAddonCollection(authKey: string, addons: AddonDescriptor[], accountContext: string = ACCOUNT_CONTEXT_SYSTEM_CHECK, options: SetAddonCollectionOptions = {}): Promise<void> {
    try {
      const shouldVerifyShrink = !options.allowCollectionShrink
      const previousCollection = shouldVerifyShrink
        ? options.previousCollection ?? await this.getAddonCollection(authKey, accountContext, false).catch(() => null)
        : null
      const previousCount = previousCollection?.length || 0
      const start = Date.now()
      const data = await serverPost('/api/stremio-proxy', {
        type: 'AddonCollectionSet',
        authKey,
        addons: addons.map(addon => ({ ...addon, transportUrl: addonManifestUrl(addon.transportUrl) })),
        allowCollectionShrink: Boolean(options.allowCollectionShrink),
      }, { 'x-account-context': accountContext })
      trace('stremio', 'api-call', { method: 'AddonCollectionSet', timing: Date.now() - start })

      if (data?.error) {
        if (isStremioSessionGone(data.error)) throw stremioSessionGoneError()
        const err = data.error as Record<string, unknown>
        const rawMessage = (err.message as string) || 'Failed to update addon collection'
        if (/descriptor.*size|payload.*too.*large|max.*size|413/i.test(rawMessage)) {
          throw new Error('Stremio rejected this addon - too many catalogs. This addon has too many catalogs for Stremio\'s size limit. Reduce the number of catalogs on this addon\'s configuration page, then try again.')
        }
        throw new Error(rawMessage)
      }

      const verificationCollection = shouldVerifyShrink
        ? await this.getAddonCollection(authKey, accountContext, false).catch(() => null)
        : null
      if (
        shouldVerifyShrink &&
        previousCount > 0 &&
        verificationCollection &&
        verificationCollection.length < Math.ceil(previousCount * 0.25)
      ) {
        await serverPost('/api/stremio-proxy', {
          type: 'AddonCollectionSet',
          authKey,
          addons: previousCollection?.map(addon => ({ ...addon, transportUrl: addonManifestUrl(addon.transportUrl) })),
        }, { 'x-account-context': `${accountContext}: rollback` }).catch((rollbackError) => {
          if (import.meta.env.DEV) console.error('[Stremio] Failed to rollback suspicious addon collection shrink:', rollbackError)
        })
        throw new Error(`Safety rollback: Stremio accepted a suspicious addon collection shrink (${previousCount} → ${verificationCollection.length}). Previous collection was restored.`)
      }
    } catch (error) {
      rethrowStremioError(error)
    }
  }

  private readonly DIRECT_FETCH_DOMAINS = ['v3-cinemeta.strem.io', 'cinemeta.strem.io', 'opensubtitles-v3.strem.io', 'www.strem.io', 'v3-channels.strem.io', '127.0.0.1', 'localhost']

  async fetchAddonManifest(transportUrl: string, accountContext: string = ACCOUNT_CONTEXT_SYSTEM_CHECK, force: boolean = false, retries = 2): Promise<AddonDescriptor> {
    const manifestUrl = addonManifestUrl(transportUrl)

    const shouldFetchDirectly = this.DIRECT_FETCH_DOMAINS.some((domain) => {
      try {
        return new URL(manifestUrl).hostname === domain
      } catch {
        return false
      }
    })

    const interval = force ? Date.now() : Math.floor(Date.now() / 1800000)

    const fetchUrl = shouldFetchDirectly
      ? manifestUrl
      : `/api/meta-proxy?url=${encodeURIComponent(manifestUrl)}&cb=${interval}${force ? '&nocache=1' : ''}`

    try {
      if (import.meta.env.DEV) console.log(
        `[Manifest Fetch] Fetching ${shouldFetchDirectly ? 'directly' : 'via proxy'}: ${manifestUrl}`
      )

      const proxyAuthHeaders = shouldFetchDirectly ? {} : await getProxyAuthHeaders()
      const response = await resilientFetch(fetchUrl, {
        timeout: 15000,
        headers: shouldFetchDirectly ? {} : { ...proxyAuthHeaders, 'x-account-context': accountContext },
        retries: retries
      })

      if (!response.ok) {
        const body = shouldFetchDirectly ? null : await readErrorBody(response)
        throw new Error(manifestFetchErrorMessage(response.status, body, !shouldFetchDirectly))
      }

      let manifestData: Record<string, unknown>
      try {
        manifestData = await response.json()
      } catch {
        throw new Error('Invalid response from Stremio API')
      }

      if (!manifestData?.id || !manifestData?.name || !manifestData?.version) {
        if (import.meta.env.DEV) console.error(`[Manifest Fetch] Missing fields for ${manifestUrl}:`, manifestData)
        throw new Error('Invalid addon manifest - missing required fields')
      }

      const sanitizedManifest = {
        ...manifestData,
        types: (manifestData.types as string[]) || [],
        resources: (manifestData.resources as AddonManifest['resources']) || []
      }
      const identifiedManifest = identifyAddon(transportUrl, sanitizedManifest)

      return {
        transportUrl: manifestUrl,
        manifest: {
          ...identifiedManifest,
          id: identifiedManifest.id || 'unknown',
          name: identifiedManifest.name || getHostnameIdentifier(transportUrl),
          version: identifiedManifest.version || '0.0.0',
          description: identifiedManifest.description || '',
          types: identifiedManifest.types || [],
          resources: identifiedManifest.resources || []
        },
      }
    } catch (error) {
      if (import.meta.env.DEV) {
        console.warn(
          `[Manifest Fetch] Failed for ${manifestUrl}:`,
          error instanceof Error ? error.message : error
        )
      }
      throw error
    }
  }

  async getLibraryItems(authKey: string, accountContext: string = ACCOUNT_CONTEXT_SYSTEM_CHECK): Promise<LibraryItem[]> {
    try {
      const start = Date.now()
      const data = await serverPost('/api/stremio-proxy', {
        type: 'DatastoreGet',
        authKey,
        collection: 'libraryItem',
        all: true
      }, { 'x-account-context': accountContext })
      trace('stremio', 'api-call', { method: 'DatastoreGet', timing: Date.now() - start })

      if (data?.error) {
        if (isStremioSessionGone(data.error)) throw stremioSessionGoneError()
        const e = data.error as Record<string, unknown>
        throw new Error((e.message as string) || 'Failed to get library items')
      }

      const result = data?.result as unknown
      if (Array.isArray(result)) {
        return dedupeLibraryRows(result as LibraryItem[])
      }
      if (result && typeof result === 'object' && Array.isArray((result as Record<string, unknown>).library)) {
        return dedupeLibraryRows((result as Record<string, LibraryItem[]>).library)
      }

      throw new Error('Invalid Stremio library response')
    } catch (error) {
      rethrowStremioError(error)
    }
  }

  async getLibraryItemsByIds(authKey: string, ids: string[], accountContext: string = ACCOUNT_CONTEXT_SYSTEM_CHECK, strict: boolean = false): Promise<LibraryItem[]> {
    try {
      const unique = Array.from(new Set(ids.filter(id => typeof id === 'string' && id !== '')))
      if (unique.length === 0) return []
      // The reference tool batches by-id reads at 500; larger requests risk the
      // server payload limit. A failed chunk throws - never a partial library.
      const BATCH_SIZE = 500
      const rows: LibraryItem[] = []
      for (let i = 0; i < unique.length; i += BATCH_SIZE) {
        const batch = unique.slice(i, i + BATCH_SIZE)
        const start = Date.now()
        const data = await serverPost('/api/stremio-proxy', {
          type: 'DatastoreGet',
          authKey,
          collection: 'libraryItem',
          ids: batch
        }, { 'x-account-context': accountContext })
        trace('stremio', 'api-call', { method: 'DatastoreGet', timing: Date.now() - start, ids: batch.length })

        if (data?.error) {
          if (isStremioSessionGone(data.error)) throw stremioSessionGoneError()
          const e = data.error as Record<string, unknown>
          throw new Error((e.message as string) || 'Failed to get library items')
        }
        if (data?.result === false) {
          throw new Error('Stremio rejected the library items request')
        }

        const result = data?.result as unknown
        if (Array.isArray(result)) {
          rows.push(...(result as LibraryItem[]))
        } else if (result && typeof result === 'object' && Array.isArray((result as Record<string, unknown>).library)) {
          rows.push(...(result as Record<string, LibraryItem[]>).library)
        } else if (strict) {
          throw new Error('Stremio returned an invalid library response')
        }
      }
      return dedupeLibraryRows(rows)
    } catch (error) {
      rethrowStremioError(error)
    }
  }

  // Wire invariant: the proxy derives the upstream path from the type
  // ('DatastoreMeta' -> /api/datastoreMeta) and the result is [[itemId, mtimeMs], ...].
  async getLibraryMeta(authKey: string, accountContext: string = ACCOUNT_CONTEXT_SYSTEM_CHECK): Promise<Array<[string, number]>> {
    try {
      const start = Date.now()
      const data = await serverPost('/api/stremio-proxy', {
        type: 'DatastoreMeta',
        authKey,
        collection: 'libraryItem'
      }, { 'x-account-context': accountContext })
      trace('stremio', 'api-call', { method: 'DatastoreMeta', timing: Date.now() - start })

      if (data?.error) {
        if (isStremioSessionGone(data.error)) throw stremioSessionGoneError()
        const e = data.error as Record<string, unknown>
        throw new Error((e.message as string) || 'Failed to get library meta')
      }
      if (data?.result === false) {
        throw new Error('Stremio rejected the library meta request')
      }

      const result = data?.result as unknown
      if (Array.isArray(result)) {
        // Normalize duplicate ids newest-wins before validating the wire shape.
        const validated = validateStremioMetaRows(dedupeMetaRows(result as Array<[string, number]>))
        if (!validated) throw new Error('Invalid Stremio library metadata response')
        return validated
      }
      return []
    } catch (error) {
      rethrowStremioError(error)
    }
  }

  // Results preserve request order; a failed chunk becomes null slots so successful
  // chunks remain usable and only those accounts need the full per-account fetch.
  async getLibraryMetaBatch(entries: Array<{ authKey: string; accountContext?: string }>): Promise<Array<Array<[string, number]> | null>> {
    const postChunk = async (chunk: Array<{ authKey: string; accountContext?: string }>): Promise<unknown> => {
      const start = Date.now()
      try {
        const data = await serverPost('/api/stremio-meta-batch', {
          requests: chunk.map(e => ({ authKey: e.authKey, accountContext: e.accountContext })),
        })
        trace('stremio', 'api-call', { method: 'DatastoreMetaBatch', timing: Date.now() - start, accounts: chunk.length })
        return data
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const cap = message.match(/accepts at most (\d+) requests/i)?.[1]
        const limit = cap ? Number(cap) : 0
        if (!Number.isInteger(limit) || limit < 1 || limit >= chunk.length) throw error

        // A deployment may run with DATASTORE_META_BATCH_MAX below the client's
        // default. Split only after the server tells us its effective limit so
        // the original result slots and per-account fallback semantics survive.
        const rows: unknown[] = []
        for (let i = 0; i < chunk.length; i += limit) {
          const part = chunk.slice(i, i + limit)
          let response: { result?: unknown } | null = null
          try {
            response = await postChunk(part) as { result?: unknown }
          } catch {
            response = null
          }
          if (!Array.isArray(response?.result) || response.result.length !== part.length) {
            rows.push(...part.map(() => null))
          } else {
            rows.push(...response.result)
          }
        }
        return { result: rows }
      }
    }

    return fetchStremioMetaBatch(entries, async (chunk) => {
      return postChunk(chunk) as Promise<{ result?: unknown }>
    })
  }

  async testCORS(): Promise<boolean> {
    try {
      await fetch(`${API_BASE}/api/addonCollectionGet`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'AddonCollectionGet', authKey: 'test' })
      })
      return true
    } catch {
      return false
    }
  }

  async addLibraryItem(authKey: string, item: {
    id: string
    name: string
    type: string
    poster?: string
  }, accountContext: string = ACCOUNT_CONTEXT_SYSTEM_CHECK): Promise<void> {
    try {
      // DatastorePut replaces the whole row, so read first: a live row is left untouched
      // and a tombstone restored in place. Best-effort read - only a dead session blocks.
      let existing: LibraryItem | undefined
      try {
        existing = dedupeLibraryRows(await this.getLibraryItemsByIds(authKey, [item.id], accountContext))
          .filter(row => row._id === item.id)[0]
      } catch (error) {
        if (isStremioAuthError(error)) throw error
      }

      const now = new Date().toISOString()
      const libraryItem = buildAddLibraryRow(existing as Record<string, unknown> | undefined, item, now) as LibraryItem | null
      if (!libraryItem) return

      const data = await serverPost('/api/stremio-proxy', {
        type: 'DatastorePut',
        authKey,
        collection: 'libraryItem',
        changes: [libraryItem]
      }, { 'x-account-context': accountContext })

      if (data?.error) {
        if (isStremioSessionGone(data.error)) throw stremioSessionGoneError()
        const err = data.error as Record<string, unknown>
        throw new Error((err.message as string) || 'Failed to add library item')
      }
    } catch (error) {
      rethrowStremioError(error)
    }
  }

  async pushLibraryItems(
    authKey: string,
    items: LibraryItem[],
    accountContext: string = ACCOUNT_CONTEXT_SYSTEM_CHECK,
    beforeDispatch?: () => void | Promise<void>,
    options: { knownRows?: LibraryItem[] } = {}
  ): Promise<void> {
    try {
      // Only diff when the caller already holds a baseline: an extra by-id read per
      // batch would double every write's request count to save a put that happens anyway.
      const baseline = options.knownRows
        ? new Map(options.knownRows.map(row => [row._id, row]))
        : null
      const BATCH_SIZE = 100
      for (let i = 0; i < items.length; i += BATCH_SIZE) {
        const batch = items.slice(i, i + BATCH_SIZE)
        const changes = batch.map(item => ({
          ...item,
          _mtime: item._mtime || new Date().toISOString(),
        }))

        const pending = baseline
          ? changes.filter(change => {
            const row = baseline.get(change._id)
            return row === undefined || !libraryRowsEqual(row, change)
          })
          : changes
        if (pending.length === 0) continue

        const data = await serverPost('/api/stremio-proxy', {
          type: 'DatastorePut',
          authKey,
          collection: 'libraryItem',
          changes: pending
        }, { 'x-account-context': accountContext }, beforeDispatch)

        if (data?.error) {
          if (isStremioSessionGone(data.error)) throw stremioSessionGoneError()
          const err = data.error as Record<string, unknown>
          throw new Error((err.message as string) || (typeof data.error === 'string' ? String(data.error) : '') || 'Failed to push library items')
        }
        if (data?.result === false) {
          throw new Error('Stremio rejected the library update')
        }
      }
    } catch (error) {
      rethrowStremioError(error)
    }
  }

  async upsertLibraryItem(authKey: string, item: LibraryItem, accountContext: string = ACCOUNT_CONTEXT_SYSTEM_CHECK, beforeDispatch?: () => void | Promise<void>): Promise<void> {
    try {
      // Preserve a caller-supplied mtime: bitfield rewrites must not masquerade as fresh watches.
      const fullItem = { ...item, removed: false, _mtime: item._mtime || new Date().toISOString() }

      const data = await serverPost('/api/stremio-proxy', {
        type: 'DatastorePut',
        authKey,
        collection: 'libraryItem',
        changes: [fullItem]
      }, { 'x-account-context': accountContext }, beforeDispatch)

      if (data?.error) {
        if (isStremioSessionGone(data.error)) throw stremioSessionGoneError()
        const err = data.error as Record<string, unknown>
        throw new Error((err.message as string) || 'Failed to update library item')
      }
      if (!(data?.result === true || (data?.result && typeof data.result === 'object' && (data.result as Record<string, unknown>).success === true))) {
        throw new Error('Stremio rejected the library update')
      }
    } catch (error) {
      rethrowStremioError(error)
    }
  }

  /** Deletes a library row from a re-read full row; keepInLibrary clears only watch state. */
  async removeLibraryItem(
    authKey: string,
    item: LibraryItem | string,
    accountContext: string = ACCOUNT_CONTEXT_SYSTEM_CHECK,
    options: { keepInLibrary?: boolean; beforeDispatch?: () => void } = {}
  ): Promise<void> {
    try {
      const id = typeof item === 'string' ? item : item?._id
      if (!id) throw new Error('Cannot remove a library item without an id')

      const rows = dedupeLibraryRows(await this.getLibraryItemsByIds(authKey, [id], accountContext))
        .filter(row => row._id === id) as unknown as Record<string, unknown>[]
      const caller = typeof item === 'string' ? undefined : item as unknown as Record<string, unknown>
      // A partial/empty by-id answer is never written whole: merge it with the caller row,
      // or throw when there is none - an unusable answer is not a successful delete.
      const existing = chooseRemovalRow(rows, id, caller) as unknown as LibraryItem
      // Already a tombstone: nothing left to remove, and rewriting would only bump it.
      if (existing.removed) return

      const now = new Date().toISOString()
      const change = buildLibraryRemovalChange(existing, options.keepInLibrary ? 'clear-watch-state' : 'remove', now)

      const data = await serverPost('/api/stremio-proxy', {
        type: 'DatastorePut',
        authKey,
        collection: 'libraryItem',
        changes: [change]
      }, { 'x-account-context': accountContext }, options.beforeDispatch)

      if (data?.error) {
        if (isStremioSessionGone(data.error)) throw stremioSessionGoneError()
        const err = data.error as Record<string, unknown>
        throw new Error((err.message as string) || 'Failed to remove library item')
      }
      if (data?.result === false || (options.beforeDispatch && !(data?.result === true || (data?.result && typeof data.result === 'object' && (data.result as Record<string, unknown>).success === true)))) {
        throw new Error('Stremio rejected the library removal')
      }
    } catch (error) {
      rethrowStremioError(error)
    }
  }
}

export const stremioClient = new StremioClient()
