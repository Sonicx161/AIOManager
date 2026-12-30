import { readApiErrorMessage } from '@/api/error-message'
import { NuvioUnreachableError, signInWithPassword, signUpWithPassword } from '@/api/nuvio-password-auth'
import type { NuvioPasswordCredentials, NuvioTokens } from '@/api/nuvio-password-auth'
import { resilientFetch } from '@/lib/api-resilience'
import { useSyncStore, getSyncApiPath } from '@/store/syncStore'
import { getSyncPasswordHeader } from '@/lib/sync-auth'
import { getSessionGeneration } from '@/lib/session-sync-token'
import type { HydraStatus } from '@/types/provider'
import type { AddonDescriptor } from '@/types/addon'

export interface CanonicalEntry {
    addons: AddonDescriptor[]
    actions?: Array<Pick<import('./addon-actions').AddonActionEntry, 'urlKey' | 'installSeq' | 'deleteSeq' | 'deleteToken'>>
    updatedAt: number
    /** sha256 of the hub's stored canonical plaintext; absent on rows a server could not read. */
    hash?: string
    review?: { id: string; positions: number[] }
}

// jsonBody: false omits Content-Type: a bodyless request with that header makes
// Fastify parse an empty JSON body and answer 400 (FST_ERR_CTP_EMPTY_JSON_BODY).
async function getAuthHeaders(options?: { jsonBody?: boolean; auth?: { id: string; password: string } }): Promise<Record<string, string>> {
    // Bound to the caller's captured session when one is given, never to the live one.
    const auth = options?.auth ?? useSyncStore.getState().auth
    return {
        ...(options?.jsonBody === false ? {} : { 'Content-Type': 'application/json' }),
        'x-sync-user': auth.id,
        'x-sync-password': await getSyncPasswordHeader(auth),
    }
}

export async function testHydraEndpoint(
    baseUrl: string,
    authType: string,
    authHeader: string,
    authValue: string,
): Promise<HydraStatus> {
    const base = getSyncApiPath(useSyncStore.getState().serverUrl)
    const fence = captureProviderFence(base)
    const res = await resilientFetch(`${base}/providers/hydra/test`, {
        method: 'POST',
        headers: await getAuthHeaders(),
        body: JSON.stringify({ baseUrl, authType, authHeader, authValue }),
        timeout: 15000,
    })
    if (!res.ok) {
        throw await providerErrorFor(res, fence)
    }
    return res.json()
}

export async function storeConnectionCredential(
    accountId: string,
    connectionId: string,
    credential: string | Record<string, unknown>,
    credentialType?: string,
    generation?: string,
    options?: { createOnly?: boolean },
): Promise<void> {
    const base = getSyncApiPath(useSyncStore.getState().serverUrl)
    const fence = captureProviderFence(base)
    const res = await resilientFetch(`${base}/providers/connections/${connectionId}/credentials`, {
        method: 'POST',
        headers: await getAuthHeaders(),
        body: JSON.stringify({ accountId, credential, credentialType, ...(generation ? { connectionGeneration: generation } : {}), ...(options?.createOnly ? { createOnly: true } : {}) }),
        timeout: 10000,
    })
    if (!res.ok) {
        throw await providerErrorFor(res, fence)
    }
}

// Merge-only on the server: flips the flag inside the stored bundle, keeping the
// server-rotated session tokens. Ordering is a server-owned revision: the caller sends the
// revision it last saw; a mismatch is answered 409 with the server's current state, which
// the caller adopts instead of throwing.
export interface NativeEnabledResult {
    applied: boolean
    enabled?: boolean
    enabledRev?: number
}

// The immutable session context a native toggle was queued in (server URL plus the
// signed-in identity): the request URL and auth are bound to it, never to whatever
// the live session holds at send time.
export interface NativeToggleRequestContext {
    serverUrl: string
    auth: { id: string; password: string; isAuthenticated?: boolean }
}

export async function setConnectionCredentialEnabled(
    accountId: string,
    connectionId: string,
    credentialType: 'nuvio',
    enabled: boolean,
    options: { knownRev?: number; migrate?: boolean; context?: NativeToggleRequestContext } = {},
): Promise<NativeEnabledResult> {
    const { serverUrl, auth } = options.context ?? useSyncStore.getState()
    const base = getSyncApiPath(serverUrl)
    const fence = captureProviderFence(base, auth.id)
    const res = await resilientFetch(`${base}/providers/connections/${connectionId}/credentials`, {
        method: 'POST',
        headers: await getAuthHeaders({ auth }),
        body: JSON.stringify({ accountId, credentialType, setEnabled: enabled, ...(typeof options.knownRev === 'number' ? { knownRev: options.knownRev } : {}), ...(options.migrate ? { migrate: true } : {}) }),
        timeout: 10000,
    })
    const body = await res.json().catch(() => ({}))
    if (res.status === 409 && (typeof body?.enabledRev === 'number' || typeof body?.enabled === 'boolean')) {
        return {
            applied: false,
            ...(typeof body?.enabled === 'boolean' ? { enabled: body.enabled } : {}),
            ...(typeof body?.enabledRev === 'number' ? { enabledRev: body.enabledRev } : {}),
        }
    }
    if (!res.ok) {
        if (isAiomanagerAuthEnvelope(res.status, body?.error)) {
            if (providerFenceCurrent(fence) && !useSyncStore.getState().needsReauth) useSyncStore.setState({ needsReauth: true })
            throw Object.assign(new Error('Your AIOManager session expired. Sign back in to continue.'), { status: res.status })
        }
        throw new Error(body?.error || 'Failed to update connection')
    }
    return {
        applied: true,
        ...(typeof body?.enabled === 'boolean' ? { enabled: body.enabled } : {}),
        ...(typeof body?.enabledRev === 'number' ? { enabledRev: body.enabledRev } : {}),
    }
}

// Our own auth middleware answers a bare 401 { error: 'Unauthorized' } (or a
// rejected device credential) when this tab's AIOManager session credential
// is dead. That is not a provider failure: surface the session expiry honestly
// and raise the in-place re-auth banner instead of blaming the provider.
// Upstream provider auth messages ('Invalid email or password',
// 'Nuvio session expired...') pass through untouched. Silent device self-heal
// in the fetch interceptor runs before this point, so reaching here means it
// could not recover. One shared classifier serves every provider call.
export interface ProviderRequestFence {
    accountId: string
    apiBase: string
    generation?: number
}

export function captureProviderFence(apiBase: string, accountId?: string): ProviderRequestFence {
    return { accountId: accountId ?? useSyncStore.getState().auth.id, apiBase, generation: getSessionGeneration() }
}

export function providerFenceCurrent(fence?: ProviderRequestFence): boolean {
    if (!fence) return true
    if (typeof fence.generation === 'number' && fence.generation !== getSessionGeneration()) return false
    const state = useSyncStore.getState()
    return state.auth.isAuthenticated && state.auth.id === fence.accountId
        && getSyncApiPath(state.serverUrl) === fence.apiBase
}

export function isAiomanagerAuthEnvelope(status: number, message: unknown): boolean {
    return status === 401 && (message === 'Unauthorized' || message === 'Device credential rejected')
}

export async function throwIfAiomanagerSessionExpired(res: Response, fence?: ProviderRequestFence): Promise<boolean> {
    if (res.status !== 401) return false
    let message: unknown
    try {
        message = (await res.clone().json() as { error?: unknown })?.error
    } catch {
        return false
    }
    if (!isAiomanagerAuthEnvelope(res.status, message)) return false
    if (providerFenceCurrent(fence) && !useSyncStore.getState().needsReauth) {
        useSyncStore.setState({ needsReauth: true })
    }
    throw Object.assign(new Error('Your AIOManager session expired. Sign back in to continue.'), { status: res.status })
}

export async function providerErrorFor(res: Response, fence?: ProviderRequestFence, fallbackMessage?: string): Promise<Error> {
    const message = await readApiErrorMessage(res)
    if (isAiomanagerAuthEnvelope(res.status, message)) {
        if (providerFenceCurrent(fence) && !useSyncStore.getState().needsReauth) {
            useSyncStore.setState({ needsReauth: true })
        }
        return Object.assign(new Error('Your AIOManager session expired. Sign back in to continue.'), { status: res.status })
    }
    return Object.assign(new Error(fallbackMessage ?? message), { status: res.status })
}

async function throwProvidersError(res: Response, fence?: ProviderRequestFence): Promise<never> {
    throw await providerErrorFor(res, fence)
}

interface NuvioSignInResult<T> {
    tokens: T
    profiles: Array<{ id: string; name: string }>
}

interface NuvioSignInFields {
    email: string
    password: string
    publishableKey?: string
    baseUrl?: string
}

async function postNuvioCredentials<T>(route: 'auth' | 'signup', fields: NuvioSignInFields, timeout: number): Promise<NuvioSignInResult<T>> {
    const base = getSyncApiPath(useSyncStore.getState().serverUrl)
    const fence = captureProviderFence(base)
    const res = await resilientFetch(`${base}/providers/nuvio/${route}`, {
        method: 'POST',
        headers: await getAuthHeaders(),
        body: JSON.stringify(fields),
        timeout,
        // Every attempt spends Nuvio's sign-in limit, a 429 included.
        retries: 0,
    })
    if (!res.ok) await throwProvidersError(res, fence)
    return res.json()
}

// The server route is only for a self-hosted Nuvio this browser cannot reach.
async function nuvioPasswordRequest<T extends NuvioTokens | null>(
    send: (fetchFn: typeof fetch, credentials: NuvioPasswordCredentials) => Promise<T>,
    route: 'auth' | 'signup',
    fields: NuvioSignInFields,
    serverTimeout: number,
): Promise<NuvioSignInResult<T>> {
    const { createNuvioDriver, DEFAULT_BASE_URL, DEFAULT_PUBLISHABLE_KEY } = await import('@/lib/drivers/nuvio')
    const { email, password, baseUrl, publishableKey } = fields
    let tokens: T
    try {
        tokens = await send(fetch, { email, password, baseUrl: baseUrl || DEFAULT_BASE_URL, publishableKey: publishableKey || DEFAULT_PUBLISHABLE_KEY })
    } catch (err) {
        if (err instanceof NuvioUnreachableError) return postNuvioCredentials<T>(route, fields, serverTimeout)
        throw err
    }
    const profiles = tokens
        ? await createNuvioDriver({ baseUrl, publishableKey }).pullProfiles(tokens.accessToken).catch(() => [])
        : []
    return { tokens, profiles: profiles as Array<{ id: string; name: string }> }
}

export async function nuvioAuth(
    email: string,
    password: string,
    publishableKey?: string,
    baseUrl?: string,
): Promise<NuvioSignInResult<NuvioTokens>> {
    return nuvioPasswordRequest(signInWithPassword, 'auth', { email, password, publishableKey, baseUrl }, 15000)
}

export async function nuvioSignup(
    email: string,
    password: string,
    publishableKey?: string,
    baseUrl?: string,
): Promise<NuvioSignInResult<NuvioTokens | null>> {
    return nuvioPasswordRequest(signUpWithPassword, 'signup', { email, password, publishableKey, baseUrl }, 20000)
}

let canonicalCache: { owner: string; canonical: Record<string, CanonicalEntry>; serverStremioCredentialedAccounts: string[] | null; serverCredentialedPlatforms: Record<string, string[]> | null; etag: string | null } | null = null

export function _clearCanonicalCache() {
    canonicalCache = null
}

export interface CanonicalFetchResult {
    canonical: Record<string, CanonicalEntry>
    serverStremioCredentialedAccounts: string[] | null
    serverCredentialedPlatforms: Record<string, string[]> | null
}

/**
 * Read the server-readable canonical addon lists this sync user owns, keyed by account,
 * plus which accounts the server can read via a stored Stremio credential. Used by the
 * inbound reconcile to detect external (e.g. AIOStreams) writes before a push.
 */
export async function fetchCanonical(includeActions = false, fresh = false): Promise<CanonicalFetchResult> {
    const base = getSyncApiPath(useSyncStore.getState().serverUrl)
    const ownerAccountId = useSyncStore.getState().auth.id
    const owner = `${base}|${ownerAccountId}|${includeActions}`
    const fence = captureProviderFence(base, ownerAccountId)
    const headers = await getAuthHeaders()
    const ownCache = canonicalCache?.owner === owner ? canonicalCache : null
    if (!fresh && ownCache?.etag) headers['If-None-Match'] = ownCache.etag
    const res = await resilientFetch(`${base}/providers/canonical${includeActions ? '?actions=1' : ''}`, {
        headers,
        timeout: 10000,
    })
    if (res.status === 304 && ownCache) {
        return { canonical: ownCache.canonical, serverStremioCredentialedAccounts: ownCache.serverStremioCredentialedAccounts, serverCredentialedPlatforms: ownCache.serverCredentialedPlatforms }
    }
    if (!res.ok) throw await providerErrorFor(res, fence, 'Could not read saved addons.')
    const body = await res.json()
    if (!body?.canonical || typeof body.canonical !== 'object' || Array.isArray(body.canonical)) throw new Error('Invalid saved addon list.')
    const canonical = body.canonical as Record<string, CanonicalEntry>
    const serverStremioCredentialedAccounts = Array.isArray(body.serverStremioCredentialedAccounts) ? body.serverStremioCredentialedAccounts as string[] : null
    const serverCredentialedPlatforms = body.serverCredentialedPlatforms && typeof body.serverCredentialedPlatforms === 'object' && !Array.isArray(body.serverCredentialedPlatforms)
        ? body.serverCredentialedPlatforms as Record<string, string[]>
        : null
    canonicalCache = { owner, canonical, serverStremioCredentialedAccounts, serverCredentialedPlatforms, etag: res.headers.get('etag') }
    return { canonical, serverStremioCredentialedAccounts, serverCredentialedPlatforms }
}

export async function registerCanonicalReview(accountId: string, hash: string, positions: number[]): Promise<CanonicalEntry['review']> {
    const base = getSyncApiPath(useSyncStore.getState().serverUrl)
    const fence = captureProviderFence(base)
    const res = await resilientFetch(`${base}/providers/canonical-review`, {
        method: 'POST',
        headers: await getAuthHeaders(),
        body: JSON.stringify({ accountId, hash, positions }),
        timeout: 10000,
    })
    if (!res.ok) throw await providerErrorFor(res, fence, 'Could not register addon review.')
    canonicalCache = null
    const body = await res.json()
    const review = body?.review
    if (!review || typeof review.id !== 'string' || !review.id || !Array.isArray(review.positions)) {
        throw new Error('Invalid review response.')
    }
    return review
}

export interface HydraSubscriber {
    name: string
    logo: string | null
    created_at: number
    last_seen_at: number
    last_pull_at?: number | null
    last_push_at?: number | null
}

export async function fetchSubscribers(accountId: string): Promise<HydraSubscriber[]> {
    const base = getSyncApiPath(useSyncStore.getState().serverUrl)
    const fence = captureProviderFence(base)
    const res = await resilientFetch(`${base}/providers/subscribers/${accountId}`, {
        headers: await getAuthHeaders(),
        timeout: 10000,
    })
    if (!res.ok) {
        await throwIfAiomanagerSessionExpired(res, fence)
        return []
    }
    const body = await res.json().catch(() => ({}))
    return Array.isArray(body.subscribers) ? body.subscribers : []
}

export async function deleteSubscriber(accountId: string, name: string): Promise<void> {
    const base = getSyncApiPath(useSyncStore.getState().serverUrl)
    const fence = captureProviderFence(base)
    const res = await resilientFetch(`${base}/providers/subscribers/${accountId}`, {
        method: 'DELETE',
        headers: await getAuthHeaders(),
        body: JSON.stringify({ name }),
        timeout: 10000,
    })
    if (!res.ok) {
        throw await providerErrorFor(res, fence)
    }
}


// The removal-time server cleanup for a connection: the Autopilot rules bound to it
// (stored addon_list and priority chain included), their stats and history, and its
// credential rows go in one owner-scoped operation. No in-call retries: a failure is
// queued by the caller and retried after the next certified pull. The generation is
// the removed incarnation's token; the server only claims rows of that generation.
export async function deleteConnectionServerState(accountId: string, connectionId: string, generation?: string): Promise<void> {
    if (!useSyncStore.getState().auth.isAuthenticated) return
    const base = getSyncApiPath(useSyncStore.getState().serverUrl)
    const query = generation ? `?generation=${encodeURIComponent(generation)}` : ''
    const res = await resilientFetch(`${base}/accounts/${encodeURIComponent(accountId)}/server-state/connection/${encodeURIComponent(connectionId)}${query}`, {
        method: 'DELETE',
        retries: 0,
        headers: await getAuthHeaders({ jsonBody: false }),
        timeout: 10000,
    })
    if (!res.ok) throw new Error(`Failed to delete connection server state (${res.status})`)
}

// Every Stremio credential row of the account written up to the removal, the account-level
// canonical row included. Rows registered after removedAt are kept. No in-call retries:
// a resent request would carry a stale sentAt, so the caller's queue retries instead.
export async function deleteStremioCredentials(accountId: string, removedAt: number): Promise<void> {
    if (!useSyncStore.getState().auth.isAuthenticated) return
    const base = getSyncApiPath(useSyncStore.getState().serverUrl)
    const res = await resilientFetch(`${base}/accounts/${encodeURIComponent(accountId)}/server-state/stremio-credentials?removedAt=${removedAt}&sentAt=${Date.now()}`, {
        method: 'DELETE',
        retries: 0,
        headers: await getAuthHeaders({ jsonBody: false }),
        timeout: 10000,
    })
    if (!res.ok) throw new Error(`Failed to delete Stremio credentials (${res.status})`)
}
