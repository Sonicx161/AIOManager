const DEFAULT_BASE_URL = 'https://api.nuvio.tv'
const DEFAULT_PUBLISHABLE_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoiYW5vbiIsImlzcyI6InN1cGFiYXNlIiwiaWF0IjoxNzgxNTIxMzQ2LCJleHAiOjE5MzkyMDEzNDZ9.tmQaj682pwzehpqlgCDMnySOqiUvpgRbrE43T4VJpDI'
const REST_PATH = '/rest/v1'
const RPC_PATH = `${REST_PATH}/rpc`
export { DEFAULT_BASE_URL, DEFAULT_PUBLISHABLE_KEY }
const RPC_TIMEOUT_MS = 30000
const REST_TIMEOUT_MS = 15000
const NUVIO_SNAPSHOT_LIMIT = 100000

import { trace } from '../trace.ts'
import { nuvioAddonRow, type NuvioAddonInput } from '../nuvio-wire.ts'
import { mapAvatarRows } from '../nuvio-avatars.ts'
import { resolveProfileIndexWith } from './nuvio-profile.ts'
import { getNuvioProfiles, invalidateNuvioProfileCache } from '../nuvio-profile-cache.ts'
import { validateNuvioRows } from '../nuvio-read-validation.ts'
import { NUVIO_READ_LIMIT, NuvioIncompleteReadError, contentRangeTotal, newestFirst, nuvioPageQuery, progressRowKey, pullNuvioPages, watchedRowKey } from '../nuvio-pagination.ts'
import type { NuvioPageRequest, NuvioPageResult } from '../nuvio-pagination.ts'
import { DELTA_PAGE_SIZE, NuvioDeltaUnsupportedError, isDeltaSupported, isDeltaUnsupportedError, markDeltaUnsupported } from '../nuvio-delta.ts'
import type { NuvioDeltaKind } from '../nuvio-delta.ts'
import { noteRateLimited, parseRetryAfterMs, waitForOrigin } from '../nuvio-rate-limit.ts'
import { assertProfileWritable } from '../nuvio-profile-guard.ts'
import type { NuvioAvatar } from '../nuvio-avatars.ts'

export interface NuvioWatchedRow {
    content_id: string
    content_type?: string
    title?: string
    season?: number | null
    episode?: number | null
    watched_at?: number
}

export interface NuvioProgressRow {
    content_id: string
    content_type?: string
    video_id?: string
    season?: number | null
    episode?: number | null
    position?: number
    duration?: number
    progressPercent?: number
    last_watched?: number
}

type NuvioWatchIdentity = Pick<NuvioWatchedRow, 'content_id' | 'season' | 'episode'>
type NuvioWatchDeleteKey = { content_id: string; season?: number; episode?: number }

function activityWatchIdentity(row: NuvioWatchIdentity): string {
    return watchedRowKey({
        content_id: row.content_id,
        season: row.episode == null ? null : row.season ?? 1,
        episode: row.episode ?? null,
    })
}

function watchDeleteReadFilters(keys: readonly NuvioWatchDeleteKey[]): string[] {
    const filters: string[] = []
    let values: string[] = []
    let size = 0
    for (const id of new Set(keys.map(key => key.content_id))) {
        const value = encodeURIComponent(JSON.stringify(id))
        if (value.length > 1500) return ['']
        if (size + value.length > 1500) {
            filters.push(`&content_id=in.(${values.join(',')})`)
            values = []
            size = 0
        }
        values.push(value)
        size += value.length + 1
    }
    if (values.length) filters.push(`&content_id=in.(${values.join(',')})`)
    return filters
}

// Keep the profile cache outside createNuvioDriver because the factory intentionally
// creates a new driver for each surface (library, activity, workspace). A pending
// promise also coalesces the two history RPCs issued in parallel.
const PROFILE_TTL_MS = 60 * 1000
const MAX_PROFILE_EPOCHS = 64
const profileEpochs = new Map<string, { epoch: number; at: number }>()

// Rosters change in the Nuvio app, so a cached list expires after the TTL or on a fresh read.
// The scope keeps two backends (or two keys on one bearer) from sharing a roster.
function normalizeNuvioOrigin(baseUrl: string): string {
    try { return new URL(baseUrl).origin } catch { return baseUrl.replace(/\/+$/, '') }
}

function profileCacheKey(scope: string, accessToken: string, fresh: boolean): string {
    const key = `${scope}|${accessToken}`
    const now = Date.now()
    const prev = profileEpochs.get(key)
    let entry = prev
    if (!entry || fresh || now - entry.at >= PROFILE_TTL_MS) {
        entry = { epoch: prev ? prev.epoch + 1 : 0, at: now }
        profileEpochs.delete(key)
        profileEpochs.set(key, entry)
        while (profileEpochs.size > MAX_PROFILE_EPOCHS) {
            const oldest = profileEpochs.keys().next().value
            if (oldest === undefined) break
            profileEpochs.delete(oldest)
        }
    }
    return `${key}#${entry.epoch}`
}

interface NuvioError extends Error {
    status?: number
    isAuthError?: boolean
    retryAfterSec?: number
    data?: unknown
}

// PostgREST returns a scalar RPC's bigint as a bare value, or a one-field object/array.
function deltaCursorValue(value: unknown): number {
    const unwrap = (input: unknown): unknown => {
        if (Array.isArray(input)) return unwrap(input[0])
        if (input && typeof input === 'object') return unwrap(Object.values(input as Record<string, unknown>)[0])
        return input
    }
    const raw = unwrap(value)
    const cursor = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : 0
    return Number.isFinite(cursor) && cursor > 0 ? cursor : 0
}

interface DriverPlugin {
    url?: string
    name?: string
    enabled?: boolean
    repo_type?: string | null
}

export function createNuvioDriver(options: { baseUrl?: string; publishableKey?: string } = {}) {
    const baseUrl = (options.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '')
    const publishableKey = options.publishableKey || DEFAULT_PUBLISHABLE_KEY
    const profileScope = `${normalizeNuvioOrigin(baseUrl)}|${publishableKey}`
    const origin = normalizeNuvioOrigin(baseUrl)

    const makeHeaders = (accessToken?: string): Record<string, string> => ({
        'Content-Type': 'application/json',
        'apikey': publishableKey,
        ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
    })

    const backoff = (attempt: number) => new Promise(resolve => setTimeout(resolve, 400 * (attempt + 1)))

    // Every request waits out the origin's shared cooldown; a 429 or a transient
    // 5xx with Retry-After extends that cooldown for every caller on the origin.
    const rpcFetch = async (url: string, init: RequestInit, retries: number): Promise<Response> => {
        const externalSignal = init.signal ?? undefined
        let lastErr: unknown
        for (let attempt = 0; attempt <= retries; attempt++) {
            await waitForOrigin(origin, externalSignal)
            // A fresh timeout per attempt so a long Retry-After cooldown cannot
            // expire the retry before its request is even sent.
            const timeoutSignal = AbortSignal.timeout(RPC_TIMEOUT_MS)
            const attemptSignal = externalSignal ? AbortSignal.any([externalSignal, timeoutSignal]) : timeoutSignal
            let res: Response
            try {
                res = await fetch(url, { ...init, signal: attemptSignal })
            } catch (err) {
                lastErr = err
                if (attempt < retries) { await backoff(attempt); continue }
                throw err
            }
            const retryAfter = parseRetryAfterMs(res.headers.get('retry-after'))
            const transient = res.status === 502 || res.status === 503 || res.status === 504
            if (res.status === 429 || (transient && retryAfter !== null)) {
                noteRateLimited(origin, retryAfter)
                lastErr = new Error(`Nuvio request returned ${res.status}`)
                // The next iteration's waitForOrigin honours the cooldown.
                if (attempt < retries) {
                    try { await res.body?.cancel() } catch {}
                    continue
                }
                return res
            }
            if (res.status >= 500 && attempt < retries) {
                lastErr = new Error(`Nuvio request returned ${res.status}`)
                try { await res.body?.cancel() } catch {}
                await backoff(attempt)
                continue
            }
            return res
        }
        throw lastErr
    }

    const rpcError = (fn: string, res: Response): NuvioError => {
        const err: NuvioError = new Error(`Nuvio RPC ${fn} returned ${res.status}`)
        err.status = res.status
        err.isAuthError = res.status === 401
        const retryAfter = parseRetryAfterMs(res.headers.get('retry-after'))
        if (res.status === 429 && retryAfter !== null) err.retryAfterSec = Math.ceil(retryAfter / 1000)
        return err
    }

    const rpc = async (fn: string, body: unknown, accessToken: string, opts: { retries?: number } = {}) => {
        const res = await rpcFetch(`${baseUrl}${RPC_PATH}/${fn}`, {
            method: 'POST',
            headers: makeHeaders(accessToken),
            body: JSON.stringify(body),
        }, opts.retries ?? 2)
        if (!res.ok) {
            const err = rpcError(fn, res)
            try { err.data = await res.json() } catch {}
            throw err
        }
        if (res.status === 204) return null
        return res.json()
    }

    // History reads only: one page of a pull RPC keyed by row id; the count is asked on page one.
    const rpcPage = async (fn: string, body: unknown, accessToken: string, page: NuvioPageRequest, filter = ''): Promise<NuvioPageResult> => {
        const res = await rpcFetch(`${baseUrl}${RPC_PATH}/${fn}?${nuvioPageQuery(page)}${filter}`, {
            method: 'POST',
            headers: { ...makeHeaders(accessToken), ...(page.after === null && !page.offset ? { Prefer: 'count=exact' } : {}) },
            body: JSON.stringify(body),
        }, 2)
        if (!res.ok) {
            const err = rpcError(fn, res)
            try { err.data = await res.json() } catch {}
            throw err
        }
        let rows: unknown
        try { rows = await res.json() } catch { throw new NuvioIncompleteReadError(`Nuvio RPC ${fn} answered a page that could not be decoded; refusing an incomplete snapshot`) }
        return { rows, total: contentRangeTotal(res.headers.get('content-range')) }
    }

    const readAllPages = async <T extends object>(fn: string, body: unknown, accessToken: string, keyOf: (row: Record<string, unknown>) => string, timeField: string, filter = ''): Promise<T[]> => {
        // PostgREST counts the filtered set on the first page; every later page's remaining
        // count is that total minus the rows already read, so no page pays for another count.
        let firstTotal: number | null | undefined
        let rowsRead = 0
        const readPage = async (page: NuvioPageRequest): Promise<NuvioPageResult> => {
            const result = await rpcPage(fn, body, accessToken, page, filter)
            if (firstTotal === undefined) firstTotal = result.total
            // Offset fan-out pages run concurrently, so their remaining count derives from the
            // page's own offset against the proven total, never from completion order.
            const total = page.offset
                ? Math.max(0, (firstTotal ?? 0) - page.offset)
                : page.after === null || firstTotal === null || firstTotal === undefined
                    ? result.total
                    : Math.max(0, firstTotal - rowsRead)
            rowsRead += Array.isArray(result.rows) ? result.rows.length : 0
            return { rows: result.rows, total }
        }
        const { rows, complete } = await pullNuvioPages(readPage, { keyOf })
        if (!complete) throw new NuvioIncompleteReadError(`Nuvio RPC ${fn} could not be read completely; refusing an incomplete snapshot`)
        return newestFirst(validateNuvioRows<T>(rows, fn, Number.POSITIVE_INFINITY), timeField, keyOf)
    }

    // Delta RPCs are optional: 404 or PGRST202 marks the origin unsupported and the caller falls back.
    const deltaRpc = async (fn: string, body: unknown, accessToken: string) => {
        if (!isDeltaSupported(baseUrl)) throw new NuvioDeltaUnsupportedError()
        try {
            return await rpc(fn, body, accessToken, { retries: 0 })
        } catch (err) {
            if (isDeltaUnsupportedError(err)) {
                markDeltaUnsupported(baseUrl)
                throw new NuvioDeltaUnsupportedError()
            }
            throw err
        }
    }

    const getProfiles = async (accessToken: string, fresh = false) =>
        getNuvioProfiles(profileCacheKey(profileScope, accessToken, fresh), () => rpc('sync_pull_profiles', {}, accessToken))

    // A shared-primary profile must not be written: it would clobber the primary
    // list. An unreadable roster is not evidence of sharing (self-hosted has none).
    const assertWritableProfile = async (accessToken: string, index: number, kind: 'addons' | 'plugins') => {
        let profiles: Array<Record<string, unknown>> | null = null
        try { profiles = await getProfiles(accessToken) } catch { profiles = null }
        assertProfileWritable(profiles, index, kind)
    }

    const resolveProfileIndex = async (accessToken: string, profileId?: string | number, opts: { strict?: boolean } = {}): Promise<number> => {
        const { index } = await resolveProfileIndexWith(
            () => getProfiles(accessToken),
            profileId,
            opts,
        )
        return index
    }

    return {
        async pullProfiles(accessToken: string, opts: { fresh?: boolean } = {}): Promise<Array<Record<string, unknown>>> {
            const start = Date.now()
            trace('nuvioDriver', 'pullProfiles.start', {})
            try {
                const result = await getProfiles(accessToken, opts.fresh === true)
                trace('nuvioDriver', 'pullProfiles.success', { count: result.length, timing: Date.now() - start })
                return result
            } catch (err) {
                trace('nuvioDriver', 'pullProfiles.error', { error: (err as NuvioError)?.message, timing: Date.now() - start })
                throw err
            }
        },

        async writeAddons(accessToken: string, addons: NuvioAddonInput[], profileId?: string | number) {
            const start = Date.now()
            trace('nuvioDriver', 'writeAddons.start', { count: addons.length, urls: addons.map(a => a.transportUrl || '') })
            try {
                const idx = await resolveProfileIndex(accessToken, profileId, { strict: true })
                await assertWritableProfile(accessToken, idx, 'addons')
                const result = await rpc('sync_push_addons', {
                    p_profile_id: idx,
                    p_addons: addons.map(nuvioAddonRow),
                }, accessToken)
                trace('nuvioDriver', 'writeAddons.success', { count: addons.length, profileIndex: idx, timing: Date.now() - start })
                return result
            } catch (err) {
                trace('nuvioDriver', 'writeAddons.error', { count: addons.length, error: (err as NuvioError)?.message, timing: Date.now() - start })
                throw err
            }
        },

        async readAddons(accessToken: string, profileId?: string | number) {
            const start = Date.now()
            trace('nuvioDriver', 'readAddons.start', {})
            try {
                const idx = await resolveProfileIndex(accessToken, profileId)
                const query = `select=*&profile_id=eq.${idx}&order=sort_order`
                const res = await fetch(`${baseUrl}${REST_PATH}/addons?${query}`, {
                    method: 'GET',
                    headers: makeHeaders(accessToken),
                    signal: AbortSignal.timeout(REST_TIMEOUT_MS),
                })
                if (!res.ok) {
                    const err: NuvioError = new Error(`Nuvio readAddons returned ${res.status}`)
                    err.status = res.status
                    err.isAuthError = res.status === 401
                    throw err
                }
                const addons = await res.json()
                const result = Array.isArray(addons) ? addons : []
                trace('nuvioDriver', 'readAddons.success', { count: result.length, profileIndex: idx, timing: Date.now() - start })
                return result
            } catch (err) {
                trace('nuvioDriver', 'readAddons.error', { error: (err as NuvioError)?.message, timing: Date.now() - start })
                throw err
            }
        },

        async readWatchHistory(accessToken: string, profileId?: string | number, opts: { page?: number; pageSize?: number } = {}) {
            const start = Date.now()
            trace('nuvioDriver', 'readWatchHistory.start', {})
            try {
                const idx = await resolveProfileIndex(accessToken, profileId)
                const result = opts.page !== undefined || opts.pageSize !== undefined
                    ? validateNuvioRows<NuvioWatchedRow>(await rpc('sync_pull_watched_items', {
                        p_profile_id: idx,
                        p_page: opts.page ?? 1,
                        p_page_size: opts.pageSize ?? NUVIO_SNAPSHOT_LIMIT,
                    }, accessToken), 'sync_pull_watched_items', opts.pageSize === undefined ? NUVIO_SNAPSHOT_LIMIT : Number.POSITIVE_INFINITY)
                    : await readAllPages<NuvioWatchedRow>('sync_pull_watched_items', { p_profile_id: idx, p_page: 1, p_page_size: NUVIO_READ_LIMIT }, accessToken, watchedRowKey, 'watched_at')
                trace('nuvioDriver', 'readWatchHistory.success', { count: result.length, profileIndex: idx, timing: Date.now() - start })
                return result
            } catch (err) {
                trace('nuvioDriver', 'readWatchHistory.error', { error: (err as NuvioError)?.message, timing: Date.now() - start })
                throw err
            }
        },

        async readWatchProgress(accessToken: string, profileId?: string | number) {
            const idx = await resolveProfileIndex(accessToken, profileId)
            return readAllPages<NuvioProgressRow>('sync_pull_watch_progress', { p_profile_id: idx, p_since_last_watched: 0, p_limit: NUVIO_READ_LIMIT }, accessToken, progressRowKey, 'last_watched')
        },

        // The cursor is read before a full snapshot so writes during it replay on the next delta.
        async getDeltaCursor(kind: NuvioDeltaKind, accessToken: string, profileId?: string | number): Promise<number> {
            const idx = await resolveProfileIndex(accessToken, profileId)
            return deltaCursorValue(await deltaRpc(`sync_get_${kind}_delta_cursor`, { p_profile_id: idx }, accessToken))
        },

        async pullDelta(kind: NuvioDeltaKind, accessToken: string, profileId: string | number | undefined, sinceEventId: number, limit = DELTA_PAGE_SIZE): Promise<Array<Record<string, unknown>>> {
            const idx = await resolveProfileIndex(accessToken, profileId)
            const rows = await deltaRpc(`sync_pull_${kind}_delta`, { p_profile_id: idx, p_since_event_id: sinceEventId, p_limit: limit }, accessToken)
            if (!Array.isArray(rows)) throw new NuvioDeltaUnsupportedError('Nuvio returned an unexpected delta shape')
            return rows
        },

        async readPlugins(accessToken: string, profileId?: string | number) {
            const idx = await resolveProfileIndex(accessToken, profileId)
            const query = `select=*&profile_id=eq.${idx}&order=sort_order`
            const res = await fetch(`${baseUrl}${REST_PATH}/plugins?${query}`, {
                method: 'GET',
                headers: makeHeaders(accessToken),
                signal: AbortSignal.timeout(REST_TIMEOUT_MS),
            })
            if (!res.ok) {
                const err: NuvioError = new Error(`Nuvio readPlugins returned ${res.status}`)
                err.status = res.status
                err.isAuthError = res.status === 401
                throw err
            }
            const plugins = await res.json()
            return Array.isArray(plugins) ? plugins : []
        },

        async writePlugins(accessToken: string, plugins: DriverPlugin[], profileId?: string | number) {
            const idx = await resolveProfileIndex(accessToken, profileId, { strict: true })
            await assertWritableProfile(accessToken, idx, 'plugins')
            return rpc('sync_push_plugins', {
                p_profile_id: idx,
                p_plugins: plugins.map((p, i) => ({
                    url: p.url,
                    name: p.name,
                    enabled: p.enabled !== false,
                    sort_order: i,
                    repo_type: p.repo_type ?? null,
                })),
            }, accessToken)
        },

        // Library/settings stay read-only (full-replace pushes of a partial view would delete
        // user data). Home layout and collections are writable only via the raw-RMW layer in
        // nuvio-data.ts, which spreads the freshly pulled raw blob before pushing.
        async readLibrary(accessToken: string, profileId?: string | number, opts: { limit?: number; offset?: number } = {}) {
            const idx = await resolveProfileIndex(accessToken, profileId)
            const rows = await rpc('sync_pull_library', { p_profile_id: idx, p_limit: opts.limit ?? 500, p_offset: opts.offset ?? 0 }, accessToken)
            return Array.isArray(rows) ? rows : []
        },

        async readCollectionsRaw(accessToken: string, profileId?: string | number): Promise<unknown> {
            const idx = await resolveProfileIndex(accessToken, profileId)
            return rpc('sync_pull_collections', { p_profile_id: idx }, accessToken, { retries: 0 })
        },

        async writeCollections(accessToken: string, collectionsJson: readonly Record<string, unknown>[], profileId?: string | number) {
            const idx = await resolveProfileIndex(accessToken, profileId, { strict: true })
            return rpc('sync_push_collections', { p_profile_id: idx, p_collections_json: collectionsJson }, accessToken, { retries: 0 })
        },

        async readCollections(accessToken: string, profileId?: string | number): Promise<Array<Record<string, unknown>>> {
            const idx = await resolveProfileIndex(accessToken, profileId)
            const res = await rpc('sync_pull_collections', { p_profile_id: idx }, accessToken)
            const obj = Array.isArray(res) ? res[0] : res
            const list = obj?.collections_json
            if (typeof list === 'string') {
                try {
                    const parsed = JSON.parse(list)
                    return Array.isArray(parsed) ? parsed : []
                } catch { return [] }
            }
            return Array.isArray(list) ? list : []
        },

        async readMediaServers(accessToken: string, profileId?: string | number): Promise<unknown> {
            const idx = await resolveProfileIndex(accessToken, profileId)
            return rpc('sync_pull_media_servers', { p_profile_id: idx }, accessToken, { retries: 0 })
        },

        async readHomeCatalogSettings(accessToken: string, profileId?: string | number): Promise<unknown> {
            const idx = await resolveProfileIndex(accessToken, profileId)
            return rpc('sync_pull_home_catalog_settings', { p_profile_id: idx, p_platform: 'home_catalog_shared' }, accessToken, { retries: 0 })
        },

        async writeHomeCatalogSettings(accessToken: string, settingsJson: Record<string, unknown>, profileId?: string | number) {
            const idx = await resolveProfileIndex(accessToken, profileId, { strict: true })
            // p_platform is load-bearing: omitting it lands on the 'tv' row, invisible to shared readers.
            return rpc('sync_push_home_catalog_settings', { p_profile_id: idx, p_settings_json: settingsJson, p_platform: 'home_catalog_shared' }, accessToken, { retries: 0 })
        },

        // Platform-parameterized home rows (tv/mobile/shared) + app-settings blobs.
        // Browser-direct unguarded RPCs (wiki-proven); never the mig-11 guarded CAS variant.
        async readHomeCatalogSettingsForPlatform(accessToken: string, platform: string, profileId?: string | number): Promise<unknown> {
            const idx = await resolveProfileIndex(accessToken, profileId)
            return rpc('sync_pull_home_catalog_settings', { p_profile_id: idx, p_platform: platform }, accessToken, { retries: 0 })
        },

        async writeHomeCatalogSettingsForPlatform(accessToken: string, platform: string, settingsJson: Record<string, unknown>, profileId?: string | number) {
            const idx = await resolveProfileIndex(accessToken, profileId, { strict: true })
            return rpc('sync_push_home_catalog_settings', { p_profile_id: idx, p_settings_json: settingsJson, p_platform: platform }, accessToken, { retries: 0 })
        },

        async readProfileSettingsBlob(accessToken: string, platform: string, profileId?: string | number): Promise<unknown> {
            const idx = await resolveProfileIndex(accessToken, profileId)
            return rpc('sync_pull_profile_settings_blob', { p_profile_id: idx, p_platform: platform }, accessToken, { retries: 0 })
        },

        async writeProfileSettingsBlob(accessToken: string, platform: string, settingsJson: Record<string, unknown>, profileId?: string | number) {
            const idx = await resolveProfileIndex(accessToken, profileId, { strict: true })
            return rpc('sync_push_profile_settings_blob', { p_profile_id: idx, p_platform: platform, p_settings_json: settingsJson }, accessToken, { retries: 0 })
        },

        // Full-roster RMW push: caller always pulls fresh and patches only its
        // target row; max is 6 so a 6-profile roster survives baseline backends
        // (which delete omitted rows). Never the server pushProfiles (reindexes, max 5).
        async pushProfileRoster(accessToken: string, profiles: Array<Record<string, unknown>>) {
            const result = await rpc('sync_push_profiles', { p_profiles: profiles, p_client_max_profiles: 6 }, accessToken, { retries: 0 })
            invalidateNuvioProfileCache()
            return result
        },

        // Rename via a surgical PostgREST PATCH on the profiles row (by uuid), so it can't touch
        // other profiles the way the sync_push_profiles RPC might.
        async renameProfile(accessToken: string, profileId: string, name: string, avatarId?: string | null) {
            const res = await fetch(`${baseUrl}${REST_PATH}/profiles?id=eq.${encodeURIComponent(profileId)}`, {
                method: 'PATCH',
                headers: { ...makeHeaders(accessToken), Prefer: 'return=minimal' },
                body: JSON.stringify(avatarId !== undefined ? { name, avatar_id: avatarId } : { name }),
                signal: AbortSignal.timeout(REST_TIMEOUT_MS),
            })
            if (!res.ok) {
                const err: NuvioError = new Error(`Nuvio renameProfile returned ${res.status}`)
                err.status = res.status
                err.isAuthError = res.status === 401
                throw err
            }
            invalidateNuvioProfileCache()
            return null
        },

        async createProfile(accessToken: string, params: { profileIndex: number; name: string; avatarColorHex?: string; avatarId?: string }) {
            const existing = await rpc('sync_pull_profiles', {}, accessToken)
            if (!Array.isArray(existing)) throw new Error('Nuvio did not return the profile list. Try again.')
            const rows: Array<Record<string, unknown>> = existing
            if (rows.some(r => Number(r.profile_index ?? r.profileIndex) === params.profileIndex)) throw new Error('That profile slot was just taken. Refresh and try again.')
            const p_profiles = rows
                .map(r => ({
                    profile_index: Number(r.profile_index ?? r.profileIndex),
                    name: r.name,
                    avatar_color_hex: r.avatar_color_hex ?? null,
                    uses_primary_addons: r.uses_primary_addons ?? false,
                    uses_primary_plugins: r.uses_primary_plugins ?? false,
                    avatar_id: r.avatar_id ?? null,
                }))
            p_profiles.push({
                profile_index: params.profileIndex,
                name: params.name,
                avatar_color_hex: params.avatarColorHex ?? null,
                uses_primary_addons: false,
                uses_primary_plugins: false,
                avatar_id: params.avatarId ?? null,
            })
            const result = await rpc('sync_push_profiles', { p_profiles, p_client_max_profiles: 6 }, accessToken, { retries: 0 })
            invalidateNuvioProfileCache()
            return result
        },

        async deleteProfile(accessToken: string, profileId: string | number) {
            const idx = await resolveProfileIndex(accessToken, profileId, { strict: true })
            const result = await rpc('sync_delete_profile_data', { p_profile_id: idx }, accessToken, { retries: 0 })
            invalidateNuvioProfileCache()
            return result
        },

        async deleteWatchItems(accessToken: string, keys: NuvioWatchDeleteKey[], profileId?: string | number) {
            if (keys.length === 0) return []
            const idx = await resolveProfileIndex(accessToken, profileId, { strict: true })
            const profile = { p_profile_id: idx }
            const progressKeys = keys.map(key => key.episode == null
                ? key.content_id : `${key.content_id}_s${key.season ?? 1}e${key.episode}`)

            await rpc('sync_delete_watched_items', { ...profile, p_keys: keys }, accessToken, { retries: 0 })
            await rpc('sync_delete_watch_progress', { ...profile, p_keys: progressKeys }, accessToken, { retries: 0 })

            const retained = new Set<string>()
            const unscopedSeriesProgress = new Set<string>()
            for (const filter of watchDeleteReadFilters(keys)) {
                const [watched, progress] = await Promise.all([
                    readAllPages<NuvioWatchedRow>('sync_pull_watched_items', { ...profile, p_page: 1, p_page_size: NUVIO_READ_LIMIT }, accessToken, watchedRowKey, 'watched_at', filter),
                    readAllPages<NuvioProgressRow>('sync_pull_watch_progress', { ...profile, p_since_last_watched: 0, p_limit: NUVIO_READ_LIMIT }, accessToken, progressRowKey, 'last_watched', filter),
                ])
                for (const row of watched) retained.add(activityWatchIdentity(row))
                for (const row of progress) {
                    retained.add(activityWatchIdentity(row))
                    if (row.episode == null) unscopedSeriesProgress.add(row.content_id)
                }
            }
            return keys.map(key => retained.has(activityWatchIdentity(key))
                || (key.episode != null && unscopedSeriesProgress.has(key.content_id)))
        },

        async getMemberAccess(accessToken: string): Promise<unknown> {
            const rows = await rpc('get_my_member_access', {}, accessToken)
            return Array.isArray(rows) ? rows : []
        },

        async getAvatarCatalog(): Promise<NuvioAvatar[]> {
            const start = Date.now()
            trace('nuvioDriver', 'getAvatarCatalog.start', {})
            try {
                const res = await fetch(`${baseUrl}${RPC_PATH}/get_avatar_catalog`, {
                    method: 'POST',
                    headers: makeHeaders(),
                    body: JSON.stringify({}),
                    signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
                })
                if (!res.ok) {
                    const err: NuvioError = new Error(`Nuvio getAvatarCatalog returned ${res.status}`)
                    err.status = res.status
                    err.isAuthError = res.status === 401
                    throw err
                }
                const result = mapAvatarRows(await res.json())
                trace('nuvioDriver', 'getAvatarCatalog.success', { count: result.length, timing: Date.now() - start })
                return result
            } catch (err) {
                trace('nuvioDriver', 'getAvatarCatalog.error', { error: (err as NuvioError)?.message, timing: Date.now() - start })
                throw err
            }
        },
    }
}
