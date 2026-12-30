const DEFAULT_BASE_URL = 'https://api.nuvio.tv'
const DEFAULT_PUBLISHABLE_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoiYW5vbiIsImlzcyI6InN1cGFiYXNlIiwiaWF0IjoxNzgxNTIxMzQ2LCJleHAiOjE5MzkyMDEzNDZ9.tmQaj682pwzehpqlgCDMnySOqiUvpgRbrE43T4VJpDI'
const TOKEN_GRANT_PATH = '/auth/v1/token'
const REST_PATH = '/rest/v1'
const RPC_PATH = `${REST_PATH}/rpc`
const AUTH_TIMEOUT_MS = 30000
const RPC_TIMEOUT_MS = 30000
const REST_TIMEOUT_MS = 15000

import { Buffer } from 'node:buffer'
import { traced } from '../utils/trace.js'
import { guardedResilientFetch, guardedWebFetch } from '../utils/safe-fetch.js'

const BACKUP_EXPORT_MAX_BYTES = 50 * 1024 * 1024
const RPC_DEFAULT_MAX_BYTES = 100 * 1024 * 1024

// PostgREST caps one response at PGRST_DB_MAX_ROWS (1,000 by default), so history reads page by id.
const NUVIO_PAGE_SIZE = 1000
const NUVIO_MAX_PAGES = 100
const NUVIO_READ_LIMIT = NUVIO_MAX_PAGES * NUVIO_PAGE_SIZE + 1

function contentRangeTotal(value) {
    const match = /\/(\d+)\s*$/.exec(value ?? '')
    if (!match) return null
    const total = Number(match[1])
    return Number.isSafeInteger(total) && total >= 0 ? total : null
}

function progressRowKey(row) {
    return typeof row.progress_key === 'string' && row.progress_key ? row.progress_key : JSON.stringify([row.content_id ?? null, row.season ?? null, row.episode ?? null, row.video_id ?? null])
}

function watchedRowKey(row) {
    return JSON.stringify([row.content_id ?? null, row.season ?? null, row.episode ?? null])
}

// Pages by row id and refuses any snapshot it cannot prove whole.
export async function readAllNuvioPages(readPage, keyOf) {
    const rows = []
    const keys = new Set()
    let after = null
    let expectedRemaining
    for (let page = 0; page <= NUVIO_MAX_PAGES; page++) {
        const result = await readPage({ after, limit: NUVIO_PAGE_SIZE })
        if (!Array.isArray(result.rows)) throw new Error('Nuvio returned an unexpected response shape; refusing an incomplete snapshot')
        if (expectedRemaining !== undefined && result.total !== expectedRemaining) throw new Error('Nuvio changed its total mid-read; refusing an incomplete snapshot')
        for (const row of result.rows) {
            if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('Nuvio returned a malformed row; refusing an incomplete snapshot')
            const id = row.id
            if (typeof id !== 'string' || !id || (after !== null && id <= after)) throw new Error('Nuvio returned rows out of order; refusing an incomplete snapshot')
            const key = keyOf(row)
            if (keys.has(key)) throw new Error('Nuvio repeated a row; refusing an incomplete snapshot')
            keys.add(key)
            rows.push(row)
            after = id
        }
        if (result.rows.length === 0) {
            if (result.total === null || result.total === 0) return rows
            throw new Error('Nuvio ended before its count; refusing an incomplete snapshot')
        }
        if (rows.length > NUVIO_MAX_PAGES * NUVIO_PAGE_SIZE) throw new Error('Nuvio exceeded the page budget; refusing an incomplete snapshot')
        if (result.total !== null) {
            expectedRemaining = result.total - result.rows.length
            if (expectedRemaining < 0) throw new Error('Nuvio reported fewer rows than it returned; refusing an incomplete snapshot')
            if (expectedRemaining === 0 && result.rows.length < NUVIO_PAGE_SIZE) return rows
        } else {
            expectedRemaining = null
        }
    }
    throw new Error('Nuvio could not be read completely; refusing an incomplete snapshot')
}

// A requested non-numeric profile must not silently read profile 1; only a 404 proves single-profile.
export function resolveProfileIndexFallback(profiles, stringId, rosterFailed, rosterStatus, strict) {
    if (Array.isArray(profiles) && stringId) {
        const match = profiles.find(p => p.id === stringId)
        if (match) {
            const idx = match.profile_index ?? match.profileIndex
            if (Number.isFinite(idx) && idx > 0) return idx
        }
    }

    if (strict && stringId && !rosterFailed) {
        const err = new Error('Could not resolve the Nuvio profile to write; refusing to fall back to the primary profile')
        err.status = 404
        throw err
    }

    if (stringId && rosterFailed) {
        if (rosterStatus === 404) return 1
        const err = new Error('Could not read the Nuvio profile roster; refusing to fall back to the primary profile')
        err.status = rosterStatus >= 400 ? rosterStatus : 502
        throw err
    }

    if (!Array.isArray(profiles) || profiles.length === 0) return 1
    const primary = profiles.find(p => (p.profile_index ?? p.profileIndex) === 1)
    if (primary) return 1

    const first = profiles[0]
    const fallbackIdx = first.profile_index ?? first.profileIndex
    if (Number.isFinite(fallbackIdx) && fallbackIdx > 0) return fallbackIdx

    return 1
}

// A shared-primary profile must not be written: it would clobber the primary
// list. An unreadable roster is not evidence of sharing (self-hosted has none).
export function assertProfileWritable(profiles, index, kind) {
    if (!Array.isArray(profiles) || !(index > 0)) return
    const row = profiles.find(p => Number(p.profile_index ?? p.profileIndex) === index)
    if (!row) return
    const shared = kind === 'addons' ? row.uses_primary_addons === true : row.uses_primary_plugins === true
    if (!shared) return
    const err = new Error(`Nuvio profile ${index} uses the primary profile's ${kind}; refusing to overwrite it`)
    err.status = 409
    err.code = 'nuvio_shared_profile'
    throw err
}

// GoTrue answers 400 (not 401) for a wrong password or a revoked refresh token.
const AUTH_REJECTION_CODES = /^(invalid_credentials|invalid_grant|refresh_token_not_found|refresh_token_already_used|session_not_found|session_expired)$/
export function parseRetryAfterSeconds(value, now = Date.now()) {
    const raw = typeof value === 'string' ? value.trim() : ''
    if (!raw) return null
    const seconds = /^\d+$/.test(raw) ? Number(raw) : Math.ceil((Date.parse(raw) - now) / 1000)
    return Number.isFinite(seconds) && seconds > 0 ? seconds : null
}

function isNuvioAuthRejection(status, body) {
    if (status !== 400 || !body || typeof body !== 'object') return false
    return AUTH_REJECTION_CODES.test(String(body.error_code || body.error || ''))
}

// Hard size ceiling: abort oversized upstream bodies instead of materializing them.
async function readJsonCapped(res, maxBytes) {
    const declared = Number(res.headers?.get?.('content-length'))
    if (declared > maxBytes) {
        try { await res.body?.cancel() } catch { }
        throw new Error(`Nuvio response exceeded the ${maxBytes}-byte limit (content-length)`)
    }
    const reader = res.body?.getReader?.()
    if (!reader) return res.json()
    const chunks = []
    let received = 0
    for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        received += value.byteLength
        if (received > maxBytes) {
            try { await reader.cancel() } catch { }
            throw new Error(`Nuvio response exceeded the ${maxBytes}-byte limit while streaming`)
        }
        chunks.push(Buffer.from(value))
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

export function createNuvioDriver(options = {}) {
    const baseUrl = (options.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '')
    const usedDefaultBase = !options.baseUrl
    const publishableKey = options.publishableKey || DEFAULT_PUBLISHABLE_KEY

    const makeHeaders = (accessToken) => ({
        'Content-Type': 'application/json',
        'apikey': publishableKey,
        ...(accessToken ? { 'Authorization': `Bearer ${accessToken}` } : {})
    })

    const rpc = async (fn, body, accessToken, opts = {}) => {
        // idempotent:true on POST is load-bearing (preserves 5xx-retry semantics for upsert ops).
        const res = await guardedResilientFetch(`${baseUrl}${RPC_PATH}/${fn}`, {
            method: 'POST',
            headers: makeHeaders(accessToken),
            body: JSON.stringify(body),
            timeout: RPC_TIMEOUT_MS,
            maxBytes: opts.maxBytes > 0 ? opts.maxBytes : RPC_DEFAULT_MAX_BYTES,
            retries: opts.retries ?? 2,
            idempotent: true
        })
        if (!res.ok) {
            const fallbackHint = res.status === 401 && usedDefaultBase
                ? ' No custom Nuvio backend URL is stored for this connection; reconnect it with your self-hosted URL.'
                : ''
            const err = new Error(`Nuvio RPC ${fn} returned ${res.status} (target: ${baseUrl}).${fallbackHint}`)
            err.status = res.status
            err.isAuthError = res.status === 401
            // body may not be JSON (proxy 502 HTML, etc.); the status code is the contract
            try { err.data = await res.json() } catch { /* response body unreadable as JSON - status carries the signal */ }
            throw err
        }
        if (res.status === 204) return null
        if (opts.maxBytes > 0) return readJsonCapped(res, opts.maxBytes)
        return res.json()
    }

    // One id-cursor page of a pull RPC, keeping the count PostgREST reports in content-range.
    const rpcPage = async (fn, body, accessToken, after, limit) => {
        const query = `order=id.asc${after ? `&id=gt.${encodeURIComponent(after)}` : ''}&limit=${limit}`
        const res = await guardedResilientFetch(`${baseUrl}${RPC_PATH}/${fn}?${query}`, {
            method: 'POST',
            headers: { ...makeHeaders(accessToken), ...(after === null ? { Prefer: 'count=exact' } : {}) },
            body: JSON.stringify(body),
            timeout: RPC_TIMEOUT_MS,
            maxBytes: RPC_DEFAULT_MAX_BYTES,
            retries: 2,
            idempotent: true
        })
        if (!res.ok) {
            const err = new Error(`Nuvio RPC ${fn} returned ${res.status} (target: ${baseUrl}).`)
            err.status = res.status
            err.isAuthError = res.status === 401
            try { err.data = await res.json() } catch { }
            throw err
        }
        let rows
        try { rows = await readJsonCapped(res, RPC_DEFAULT_MAX_BYTES) } catch {
            throw new Error(`Nuvio RPC ${fn} answered a page that could not be decoded; refusing an incomplete snapshot`)
        }
        return { rows, total: contentRangeTotal(res.headers?.get?.('content-range')) }
    }

    // Pages by row id and proves the read whole: a count that does not add up, a repeated row
    // or an id out of order refuses the snapshot instead of returning a silent prefix.
    const readAllPages = (fn, body, accessToken, keyOf) => {
        // The count is absolute on page one; the helper compares it as a remaining count.
        let firstTotal
        let rowsRead = 0
        return readAllNuvioPages(async page => {
            const result = await rpcPage(fn, body, accessToken, page.after, page.limit)
            if (firstTotal === undefined) firstTotal = result.total
            const total = page.after === null || firstTotal === null || firstTotal === undefined
                ? result.total
                : Math.max(0, firstTotal - rowsRead)
            rowsRead += Array.isArray(result.rows) ? result.rows.length : 0
            return { rows: result.rows, total }
        }, keyOf)
    }

    // Share profile lookups within this driver instance; token changes start a new lookup.
    let profilesRpcCache = null
    async function pullProfilesCached(accessToken) {
        if (!profilesRpcCache || profilesRpcCache.accessToken !== accessToken) {
            const promise = rpc('sync_pull_profiles', {}, accessToken)
                .then(profiles => ({ profiles: Array.isArray(profiles) ? profiles : [], failed: false, status: 200 }))
                .catch((error) => {
                    // Retry profile resolution after a transient read failure.
                    if (profilesRpcCache?.promise === promise) profilesRpcCache = null
                    return { profiles: [], failed: true, status: Number(error?.status) || 0 }
                })
            profilesRpcCache = { accessToken, promise }
        }
        return profilesRpcCache.promise
    }

    async function resolveProfileIndex(accessToken, profileId, opts = {}) {
        if (Number.isFinite(profileId) && profileId > 0) return profileId

        const stringId = String(profileId || '').trim()
        if (/^\d+$/.test(stringId)) return parseInt(stringId, 10)

        const cached = await pullProfilesCached(accessToken)
        return resolveProfileIndexFallback(cached.profiles, stringId, cached.failed, cached.status, opts.strict)
    }

    return {
        capabilities: ['addons', 'plugins', 'profiles', 'history'],

        async authenticate(email, password) {
            return traced('nuvioServerDriver', 'authenticate', {}, async () => {
                const res = await guardedWebFetch(`${baseUrl}${TOKEN_GRANT_PATH}?grant_type=password`, {
                    method: 'POST',
                    headers: makeHeaders(null),
                    body: JSON.stringify({ email, password }),
                    signal: AbortSignal.timeout(AUTH_TIMEOUT_MS)
                })
                if (!res.ok) {
                    const err = new Error(`Nuvio auth failed: ${res.status}`)
                    err.status = res.status
                    if (res.status === 429) {
                        const wait = parseRetryAfterSeconds(res.headers.get('retry-after'))
                        if (wait != null) err.retryAfterSec = wait
                    }
                    try { err.data = await res.json() } catch { }
                    err.isAuthError = res.status === 401 || res.status === 403 || isNuvioAuthRejection(res.status, err.data)
                    throw err
                }
                const data = await res.json()
                return {
                    accessToken: data.access_token,
                    refreshToken: data.refresh_token,
                    expiresAt: data.expires_at ? data.expires_at * 1000 : Date.now() + (data.expires_in || 3600) * 1000
                }
            })
        },

        async register(email, password) {
            const res = await guardedWebFetch(`${baseUrl}/auth/v1/signup`, {
                method: 'POST',
                headers: makeHeaders(null),
                body: JSON.stringify({ email, password }),
                signal: AbortSignal.timeout(AUTH_TIMEOUT_MS)
            })
            if (!res.ok) {
                let data = null
                try { data = await res.json() } catch { }
                const detail = data?.msg || data?.error_description || data?.message
                const err = new Error(`Nuvio signup failed: ${res.status}${detail ? ' - ' + detail : ''}`)
                err.status = res.status
                err.isAuthError = res.status === 400 || res.status === 403 || res.status === 422
                err.data = data
                throw err
            }
            const data = await res.json()
            if (!data.access_token) {
                const err = new Error('Account created. Confirm your email, then sign in.')
                err.needsConfirmation = true
                throw err
            }
            return {
                accessToken: data.access_token,
                refreshToken: data.refresh_token,
                expiresAt: data.expires_at ? data.expires_at * 1000 : Date.now() + (data.expires_in || 3600) * 1000
            }
        },

        async refreshAccessToken(refreshToken) {
            return traced('nuvioServerDriver', 'refreshAccessToken', {}, async () => {
                const res = await guardedWebFetch(`${baseUrl}${TOKEN_GRANT_PATH}?grant_type=refresh_token`, {
                    method: 'POST',
                    headers: makeHeaders(null),
                    body: JSON.stringify({ refresh_token: refreshToken }),
                    signal: AbortSignal.timeout(AUTH_TIMEOUT_MS)
                })
                if (!res.ok) {
                    const err = new Error(`Nuvio token refresh failed: ${res.status}`)
                    err.status = res.status
                    let body = null
                    try { body = await res.json() } catch { }
                    err.isAuthError = res.status === 401 || isNuvioAuthRejection(res.status, body)
                    throw err
                }
                const data = await res.json()
                return {
                    accessToken: data.access_token,
                    refreshToken: data.refresh_token,
                    expiresAt: data.expires_at ? data.expires_at * 1000 : Date.now() + (data.expires_in || 3600) * 1000
                }
            })
        },

        async readAddons(accessToken, profileId) {
            return traced('nuvioServerDriver', 'readAddons', {}, async () => {
                const idx = await resolveProfileIndex(accessToken, profileId)
                const query = `select=*&profile_id=eq.${idx}&order=sort_order`
                const res = await guardedWebFetch(`${baseUrl}${REST_PATH}/addons?${query}`, {
                    method: 'GET',
                    headers: makeHeaders(accessToken),
                    signal: AbortSignal.timeout(REST_TIMEOUT_MS)
                })
                if (!res.ok) {
                    const err = new Error(`Nuvio readAddons returned ${res.status}`)
                    err.status = res.status
                    err.isAuthError = res.status === 401
                    throw err
                }
                const addons = await res.json()
                return Array.isArray(addons) ? addons : []
            })
        },

        async readWatchHistory(accessToken, profileId, opts = {}) {
            const idx = await resolveProfileIndex(accessToken, profileId)
            if (opts.page !== undefined || opts.pageSize !== undefined) {
                const rows = await rpc('sync_pull_watched_items', {
                    p_profile_id: idx,
                    p_page: opts.page ?? 1,
                    p_page_size: opts.pageSize ?? 100000,
                }, accessToken)
                return Array.isArray(rows) ? rows : []
            }
            return readAllPages('sync_pull_watched_items', { p_profile_id: idx, p_page: 1, p_page_size: NUVIO_READ_LIMIT }, accessToken, watchedRowKey)
        },

        async readWatchProgress(accessToken, profileId) {
            const idx = await resolveProfileIndex(accessToken, profileId)
            return readAllPages('sync_pull_watch_progress', { p_profile_id: idx, p_since_last_watched: 0, p_limit: NUVIO_READ_LIMIT }, accessToken, progressRowKey)
        },

        async writeAddons(accessToken, addons, profileId) {
            return traced('nuvioServerDriver', 'writeAddons', { count: addons.length, urls: addons.map(a => a.transportUrl || '') }, async () => {
                const idx = await resolveProfileIndex(accessToken, profileId, { strict: true })
                const cachedProfiles = await pullProfilesCached(accessToken)
                assertProfileWritable(cachedProfiles.profiles, idx, 'addons')
                const seen = new Set()
                const deduped = addons.filter(a => {
                    const url = a.transportUrl || ''
                    if (seen.has(url)) return false
                    seen.add(url)
                    return true
                })
                // sync_push_addons upserts row-by-row but rejects the whole payload when it contains the same url twice
                return rpc('sync_push_addons', {
                    p_profile_id: idx,
                    p_addons: deduped.map((a, i) => ({
                        url: a.transportUrl || '',
                        name: a.manifest?.name || '',
                        enabled: (a.flags?.enabled ?? a.enabled) !== false,
                        sort_order: i
                    }))
                }, accessToken)
            })
        },

        async readPlugins(accessToken, profileId) {
            const idx = await resolveProfileIndex(accessToken, profileId)
            const query = `select=*&profile_id=eq.${idx}&order=sort_order`
            const res = await guardedWebFetch(`${baseUrl}${REST_PATH}/plugins?${query}`, {
                method: 'GET',
                headers: makeHeaders(accessToken),
                signal: AbortSignal.timeout(REST_TIMEOUT_MS)
            })
            if (!res.ok) {
                const err = new Error(`Nuvio readPlugins returned ${res.status}`)
                err.status = res.status
                err.isAuthError = res.status === 401
                throw err
            }
            const plugins = await res.json()
            return Array.isArray(plugins) ? plugins : []
        },

        async writePlugins(accessToken, plugins, profileId) {
            const idx = await resolveProfileIndex(accessToken, profileId, { strict: true })
            const cachedProfiles = await pullProfilesCached(accessToken)
            assertProfileWritable(cachedProfiles.profiles, idx, 'plugins')
            return rpc('sync_push_plugins', {
                p_profile_id: idx,
                p_plugins: plugins.map((p, i) => ({
                    url: p.url,
                    name: p.name,
                    enabled: p.enabled !== false,
                    sort_order: i,
                    repo_type: p.repo_type ?? null,
                }))
            }, accessToken)
        },

        async readHomeCatalogSettings(accessToken, profileId) {
            const idx = await resolveProfileIndex(accessToken, profileId)
            return rpc('sync_pull_home_catalog_settings', { p_profile_id: idx, p_platform: 'home_catalog_shared' }, accessToken, { retries: 0 })
        },

        async writeHomeCatalogSettings(accessToken, settingsJson, profileId) {
            const idx = await resolveProfileIndex(accessToken, profileId, { strict: true })
            return rpc('sync_push_home_catalog_settings', { p_profile_id: idx, p_settings_json: settingsJson, p_platform: 'home_catalog_shared' }, accessToken, { retries: 0 })
        },

        async readCollections(accessToken, profileId) {
            const idx = await resolveProfileIndex(accessToken, profileId)
            const res = await rpc('sync_pull_collections', { p_profile_id: idx }, accessToken, { retries: 0 })
            const obj = Array.isArray(res) ? res[0] : res
            const list = obj?.collections_json
            if (typeof list === 'string') {
                try { const parsed = JSON.parse(list); return Array.isArray(parsed) ? parsed : [] } catch { return [] }
            }
            return Array.isArray(list) ? list : []
        },

        async readCollectionsRaw(accessToken, profileId) {
            const idx = await resolveProfileIndex(accessToken, profileId)
            return rpc('sync_pull_collections', { p_profile_id: idx }, accessToken, { retries: 0 })
        },

        async writeCollections(accessToken, collectionsJson, profileId) {
            const idx = await resolveProfileIndex(accessToken, profileId, { strict: true })
            return rpc('sync_push_collections', { p_profile_id: idx, p_collections_json: collectionsJson }, accessToken, { retries: 0 })
        },

        async pullProfiles(accessToken) {
            return rpc('sync_pull_profiles', {}, accessToken)
        },

        async pushProfiles(accessToken, profiles) {
            profilesRpcCache = null
            return rpc('sync_push_profiles', {
                p_profiles: profiles.map((p, i) => ({
                    profile_index: i + 1,
                    name: p.name,
                    avatar_color_hex: p.avatarColorHex || null,
                    uses_primary_addons: p.usesPrimaryAddons || false,
                    uses_primary_plugins: p.usesPrimaryPlugins || false,
                    avatar_id: p.avatarId || null
                })),
                p_client_max_profiles: 5
            }, accessToken).finally(() => { profilesRpcCache = null })
        },

        // Undocumented account-wide export RPC; takes no params, response rows pass through untouched.
        async exportAccountBackup(accessToken) {
            return traced('nuvioServerDriver', 'exportAccountBackup', {}, async () => {
                const result = await rpc('sync_export_account_backup', {}, accessToken, { maxBytes: BACKUP_EXPORT_MAX_BYTES })
                return result && typeof result === 'object' && !Array.isArray(result) ? result : { data: result }
            })
        },

        // grant_type=anonymous is rejected upstream; device sessions bootstrap via anonymous
        // signup (Nuvio's own clients do the same). Reuse the token across polls (rate-limited).
        async getAnonymousToken() {
            return traced('nuvioServerDriver', 'getAnonymousToken', {}, async () => {
                const res = await guardedWebFetch(`${baseUrl}/auth/v1/signup`, {
                    method: 'POST',
                    headers: makeHeaders(null),
                    body: JSON.stringify({ data: { tv_client: 'aiomanager' } }),
                    signal: AbortSignal.timeout(AUTH_TIMEOUT_MS)
                })
                if (!res.ok) {
                    const err = new Error(`Nuvio device session failed: ${res.status}`)
                    err.status = res.status
                    err.isAuthError = res.status === 401 || res.status === 403
                    try { err.data = await res.json() } catch { }
                    throw err
                }
                const data = await res.json()
                return data.access_token
            })
        },

        async startTvLoginSession({ deviceNonce, redirectBaseUrl, deviceName }, anonToken) {
            return traced('nuvioServerDriver', 'startTvLoginSession', {}, async () => {
                const rows = await rpc('start_tv_login_session', {
                    p_device_nonce: deviceNonce,
                    p_redirect_base_url: redirectBaseUrl ?? null,
                    p_device_name: deviceName ?? null
                }, anonToken)
                return Array.isArray(rows) ? rows[0] : rows
            })
        },

        // A P0001 raise arrives as HTTP 400 from PostgREST; routes surface it as a client 400.
        async pollTvLoginSession({ code, deviceNonce }, anonToken) {
            return traced('nuvioServerDriver', 'pollTvLoginSession', {}, async () => {
                const rows = await rpc('poll_tv_login_session', {
                    p_code: code,
                    p_device_nonce: deviceNonce
                }, anonToken)
                const row = Array.isArray(rows) ? rows[0] : null
                return row?.status ?? 'pending'
            })
        },

        // Edge function, not an RPC: apikey-only auth, no rpc() retry wrapper.
        async exchangeTvLogin({ code, deviceNonce }) {
            return traced('nuvioServerDriver', 'exchangeTvLogin', {}, async () => {
                const res = await guardedWebFetch(`${baseUrl}/functions/v1/tv-logins-exchange`, {
                    method: 'POST',
                    headers: makeHeaders(null),
                    body: JSON.stringify({ code, device_nonce: deviceNonce }),
                    signal: AbortSignal.timeout(AUTH_TIMEOUT_MS)
                })
                if (!res.ok) {
                    const err = new Error(`Nuvio TV login exchange failed: ${res.status}`)
                    err.status = res.status
                    err.isAuthError = res.status === 401 || res.status === 403
                    try { err.data = await res.json() } catch { }
                    throw err
                }
                const data = await res.json()
                return {
                    accessToken: data.access_token,
                    refreshToken: data.refresh_token,
                    expiresAt: Date.now() + (data.expires_in || 3600) * 1000,
                    user: data.user
                }
            })
        }
    }
}
