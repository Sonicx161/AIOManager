import { createHash } from 'node:crypto'
import db from '../db.js'
import { kvHeadSource } from '../lib/kv-head.js'
import { decrypt } from '../crypto.js'
import { FALLBACK_KEYS } from '../keys.js'
import { authed, verifyAuth } from '../auth.js'
import { metadataCache, PERMANENT_TTL, credentialFingerprint } from '../lib/metadata-cache.js'
import { loadUserKey } from '../lib/user-key-cache.js'
import { maskContext } from '../utils/log-helpers.js'
import { APP_USER_AGENT, guardedResilientFetch, guardedWebFetch } from '../utils/safe-fetch.js'
import { getCached, peekCached, setCached, runCoalesced, refreshInBackground, DETAIL_FRESH_TTL_MS, DETAIL_STALE_TTL_MS } from '../lib/metadata-swr-cache.js'

const TMDB_V3_API_BASE = 'https://api.themoviedb.org/3'
const SUPPORTED_PROVIDERS = new Set(['tmdb'])
const DEFAULT_TTL_DETAILS_MS = 24 * 60 * 60 * 1000
const DEFAULT_TTL_LONG_MS = 7 * 24 * 60 * 60 * 1000
// find: empty buckets get the short TTL, non-empty results become permanent (see findTtlFromValue)
const DEFAULT_TTL_FIND_MS = 60 * 60 * 1000

const RATE_LIMIT_PROXY = { max: 300, timeWindow: '1 minute' }
// A bad id or a title TMDB has no season/episode for keeps 404ing on every open. Cache that
// answer briefly (never for find, whose empty buckets are already handled by findTtlFromValue).
const NEGATIVE_CACHE_TTL_MS = 10 * 1000
const NEGATIVE_CACHE_MARK = '__metadataProxyNotFound'
const NEGATIVE_CACHE_KINDS = new Set(['details', 'season', 'episode'])

const ErrorResponse = {
    type: 'object',
    required: ['error'],
    properties: { error: { type: 'string' } }
}

export function _redactKey(input) {
    if (input == null) return input
    if (typeof input === 'string') {
        return input
            .replace(/api_key=[a-fA-F0-9_-]{16,}/gi, 'api_key=REDACTED')
            .replace(/api_key=[a-zA-Z0-9._-]{16,}/g, 'api_key=REDACTED')
            .replace(/Bearer\s+eyJ[a-zA-Z0-9._-]+/gi, 'Bearer REDACTED')
            .replace(/eyJ[a-zA-Z0-9._-]{20,}/g, 'REDACTED_JWT')
            .replace(/\b[a-fA-F0-9]{32}\b/g, 'REDACTED_HEX32')
    }
    if (typeof input === 'object') {
        try {
            const json = JSON.stringify(input)
            return JSON.parse(_redactKey(json))
        } catch {
            return '[unredactable]'
        }
    }
    try {
        return _redactKey(String(input))
    } catch {
        return '[unredactable]'
    }
}

function normalizeProvider(raw) {
    if (typeof raw !== 'string') return null
    const lower = raw.trim().toLowerCase()
    if (!lower) return null
    if (!SUPPORTED_PROVIDERS.has(lower)) return null
    return lower
}

function buildTmdbRequest(pathParts, query, key, keyFormat) {
    const cleanPath = pathParts
        .filter(Boolean)
        .map(encodeURIComponent)
        .join('/')
    if (keyFormat === 'v4') {
        const url = query
            ? `${TMDB_V3_API_BASE}/${cleanPath}?${query}`
            : `${TMDB_V3_API_BASE}/${cleanPath}`
        return {
            url,
            init: {
                method: 'GET',
                headers: {
                    Authorization: `Bearer ${key}`,
                    Accept: 'application/json',
                    'User-Agent': APP_USER_AGENT,
                },
            },
        }
    }
    const url = query
        ? `${TMDB_V3_API_BASE}/${cleanPath}?api_key=${key}&${query}`
        : `${TMDB_V3_API_BASE}/${cleanPath}?api_key=${key}`
    return {
        url,
        init: {
            method: 'GET',
            headers: { Accept: 'application/json', 'User-Agent': APP_USER_AGENT },
        },
    }
}

// Empty find buckets can be transient upstream lag; non-empty finds are immutable — pick TTL per value.
const FIND_RESULT_BUCKETS = ['movie_results', 'tv_results', 'tv_episode_results', 'tv_season_results']
export function findHasHit(value) {
    let data = value
    if (typeof value === 'string') {
        try { data = JSON.parse(value) } catch { return false }
    }
    return FIND_RESULT_BUCKETS.some(b => Array.isArray(data?.[b]) && data[b].length > 0)
}
function findTtlFromValue(text) {
    return findHasHit(text) ? PERMANENT_TTL : DEFAULT_TTL_FIND_MS
}
export function isMetadataProxyNotFound(value) {
    let data = value
    if (typeof value === 'string') {
        try { data = JSON.parse(value) } catch { return false }
    }
    return !!data && typeof data === 'object' && data[NEGATIVE_CACHE_MARK] === true
}
// A fresh request bypasses an empty find or a details/season/episode not-found marker.
export function metadataProxyFreshBypass(fresh, kind, value) {
    if (!fresh) return false
    if (kind === 'find') return !findHasHit(value)
    if (NEGATIVE_CACHE_KINDS.has(kind)) return isMetadataProxyNotFound(value)
    return false
}
// `fresh=1` is a client hint for an explicit retry: it must never reach TMDB or
// fork the cache key, so it is stripped before the query is sorted or sent.
export function splitFreshQuery(incomingQuery) {
    const rest = {}
    let fresh = false
    for (const [key, value] of Object.entries(incomingQuery || {})) {
        if (key === 'fresh') {
            fresh = value === '1' || value === 'true' || value === true || value === 1
            continue
        }
        rest[key] = value
    }
    return { fresh, query: rest }
}

function classifyTmdbKey(pathParts, query) {
    const resource = (pathParts[0] || '').toLowerCase()
    if (resource === 'find') return { kind: 'find', ttl: DEFAULT_TTL_FIND_MS }
    if (resource === 'trending') return { kind: 'trending', ttl: DEFAULT_TTL_DETAILS_MS }
    if (resource === 'movie' || resource === 'tv') {
        const sub = (pathParts[2] || '').toLowerCase()
        if (sub === 'videos') return { kind: 'videos', ttl: DEFAULT_TTL_LONG_MS }
        if (sub === 'recommendations' || sub === 'similar') return { kind: 'recs', ttl: DEFAULT_TTL_LONG_MS }
        if (!sub) return { kind: 'details', ttl: DEFAULT_TTL_DETAILS_MS }
        return { kind: sub || 'misc', ttl: DEFAULT_TTL_DETAILS_MS }
    }
    return { kind: 'misc', ttl: DEFAULT_TTL_DETAILS_MS }
}

// TMDB responses vary by these query params. Every tmdb cache key must carry them:
// the cache is shared across users and persisted to the DB, so omitting them lets
// one user's locale/page choice poison the entry served to everyone else.
const TMDB_VARIANT_PARAMS = ['language', 'region', 'watch_region', 'include_image_language', 'timezone', 'page']
function tmdbVariantSuffix(query) {
    const q = query || ''
    const parts = []
    for (const p of TMDB_VARIANT_PARAMS) {
        const m = q.match(new RegExp(`(?:^|&)${p}=([^&]*)`, 'i'))
        if (m) parts.push(`${p}=${m[1]}`)
    }
    return parts.length ? `:${parts.join('&')}` : ''
}

function buildCacheKey(provider, pathParts, query, credential = 'none') {
    return `${buildBaseCacheKey(provider, pathParts, query)}:cred=${credentialFingerprint(credential)}`
}

function buildBaseCacheKey(provider, pathParts, query) {
    const resource = (pathParts[0] || '').toLowerCase()
    if (provider === 'tmdb') {
        if (resource === 'find') {
            // Key segments stay percent-encoded: decoded values could contain ':' and
            // forge collisions against other tuples in this shared, persisted cache.
            const imdbMatch = (query || '').match(/external_id=([^&]+)/i)
            const imdbId = imdbMatch ? imdbMatch[1] : encodeURIComponent(pathParts[1] || 'unknown')
            const sourceMatch = (query || '').match(/external_source=([^&]+)/i)
            const source = sourceMatch ? sourceMatch[1] : 'unknown'
            const langMatch = (query || '').match(/language=([^&]+)/i)
            const lang = langMatch ? langMatch[1] : 'en'
            return `tmdb:find:${source}:${imdbId}:${lang}`
        }
        const variant = tmdbVariantSuffix(query)
        if (resource === 'trending') {
            const mediaType = (pathParts[1] || 'all').toLowerCase()
            const window = (pathParts[2] || 'week').toLowerCase()
            return `tmdb:trending:${mediaType}:${window}${variant}`
        }
        if (resource === 'movie' || resource === 'tv') {
            const tmdbId = String(pathParts[1] || 'unknown')
            const sub = (pathParts[2] || '').toLowerCase()
            if (sub === 'videos') return `tmdb:videos:${resource}:${tmdbId}${variant}`
            if (sub === 'recommendations' || sub === 'similar') return `tmdb:recommendations:${resource}:${tmdbId}${variant}`
            if (sub === 'season') {
                const seasonNum = pathParts[3] || 'unknown'
                const episodeSub = (pathParts[4] || '').toLowerCase()
                const episodeNum = pathParts[5] || 'unknown'
                if (episodeSub === 'episode') {
                    const appendMatch = (query || '').match(/append_to_response=([^&]+)/i)
                    const append = appendMatch ? appendMatch[1] : ''
                    return `tmdb:episode:${resource}:${tmdbId}:${seasonNum}:${episodeNum}:${append}${variant}`
                }
                return `tmdb:season:${resource}:${tmdbId}:${seasonNum}${variant}`
            }
            if (!sub) {
                const appendMatch = (query || '').match(/append_to_response=([^&]+)/i)
                const append = appendMatch ? appendMatch[1] : ''
                return `tmdb:details:${resource}:${tmdbId}:${append}${variant}`
            }
            return `tmdb:${sub}:${resource}:${tmdbId}${variant}`
        }
    }
    return `${provider}:${resource}:${(pathParts || []).slice(1).join(':') || 'root'}:${query || ''}`
}

const UPSTREAM_TIMEOUT_MS = 15_000
const UPSTREAM_RETRIES = 1

async function fetchUpstream(requestDescriptor) {
    const response = await guardedResilientFetch(requestDescriptor.url, {
        ...requestDescriptor.init,
        timeout: UPSTREAM_TIMEOUT_MS,
        retries: UPSTREAM_RETRIES,
    })
    const text = await response.text()
    if (!response.ok) {
        const err = new Error(`upstream status ${response.status}`)
        err.status = response.status
        throw err
    }
    return text
}

async function workspaceBinding(userId) {
    const row = await db.get(`SELECT password FROM ${kvHeadSource()} WHERE key = $1`, [userId])
    return row ? String(row.password ?? '') : null
}

// -- Aggregated activity detail (SWR) ---------------------------------------
const DETAIL_UPSTREAM_TIMEOUT_MS = 6_000
const TMDB_IMAGE_BASE = 'https://image.tmdb.org/t/p'

export function parseMetadataDetailId(raw) {
    const value = typeof raw === 'string' ? raw.trim() : ''
    const imdb = value.match(/^(tt\d+)(?::\d+(?::\d+)?)?$/i)
    if (imdb) return { imdbId: imdb[1].toLowerCase(), tmdbId: null, canonical: imdb[1].toLowerCase() }
    const tmdb = value.match(/^(?:tmdb:)?(\d+)(?::\d+(?::\d+)?)?$/i)
    if (tmdb && (value.toLowerCase().startsWith('tmdb:') || /^\d+$/.test(value))) {
        const id = Number(tmdb[1])
        if (Number.isSafeInteger(id) && id > 0) return { imdbId: null, tmdbId: id, canonical: `tmdb:${id}` }
    }
    if (value) return { imdbId: null, tmdbId: null, canonical: value }
    return { imdbId: null, tmdbId: null, canonical: '' }
}

export function normalizeDetailType(raw) {
    const value = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
    if (value === 'series' || value === 'tv' || value === 'anime' || value === 'episode') return 'series'
    return 'movie'
}

export function detailCacheKey(type, parsed) {
    return `detail:${normalizeDetailType(type)}:${parsed.canonical || 'unknown'}`
}

export function pickOfficialTrailer(videos) {
    if (!Array.isArray(videos)) return null
    const youtube = videos.filter(v => v && typeof v.key === 'string' && v.key && (!v.site || v.site.toLowerCase() === 'youtube'))
    if (!youtube.length) return null
    const rank = (v) => {
        let score = 0
        if (v.official === true) score += 4
        if (String(v.type || '').toLowerCase() === 'trailer') score += 2
        if (/trailer/i.test(String(v.name || ''))) score += 1
        return score
    }
    const best = [...youtube].sort((a, b) => rank(b) - rank(a))[0]
    return { key: best.key, name: best.name || '', site: best.site || 'YouTube', url: `https://www.youtube.com/watch?v=${encodeURIComponent(best.key)}` }
}

export function extractMdbRatings(mdb) {
    const ratings = Array.isArray(mdb?.ratings) ? mdb.ratings : []
    const find = (sources) => ratings.find(r => sources.includes(String(r?.source || '').toLowerCase()))
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : (v != null && String(v).trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null))
    const lb = find(['letterboxd'])
    const letterboxd = lb ? {
        score: num(lb.value ?? lb.score ?? lb.rating),
        votes: (typeof lb.votes === 'number' ? lb.votes : (typeof lb.vote_count === 'number' ? lb.vote_count : (num(lb.votes ?? lb.vote_count) ?? null))),
    } : { score: null, votes: null }
    if (!lb && (num(mdb?.letterboxd_score) != null || num(mdb?.letterboxd) != null)) {
        letterboxd.score = num(mdb.letterboxd_score ?? mdb.letterboxd)
        letterboxd.votes = num(mdb.letterboxd_votes) ?? null
    }
    const rt = find(['tomatoes', 'rottentomatoes', 'rotten_tomatoes'])
    const mc = find(['metacritic'])
    return {
        rottenTomatoes: rt ? (num(rt.value ?? rt.score) ?? (rt.value ?? null)) : null,
        metacritic: mc ? num(mc.value ?? mc.score) : null,
        letterboxd,
    }
}

function tmdbCertification(tmdb) {
    const fromList = (list) => {
        if (!Array.isArray(list)) return null
        const us = list.find(c => String(c?.iso_3166_1 || '').toUpperCase() === 'US' && c?.certification)
        return us?.certification || list.find(c => c?.certification)?.certification || null
    }
    const releaseFlat = Array.isArray(tmdb?.release_dates?.results)
        ? tmdb.release_dates.results.flatMap(r => (r.release_dates || []).map(d => ({ ...d, iso_3166_1: r.iso_3166_1 })))
        : null
    return fromList(releaseFlat) || fromList(tmdb?.content_ratings?.results) || tmdb?.content_ratings?.certification || null
}

export function normalizeDetailBundle({ type, cinemeta, tmdb, mdbList, title, year, imdbIdInput, tmdbIdInput } = {}) {
    const mediaType = normalizeDetailType(type)
    const tmdbVideos = tmdb?.videos?.results || []
    let trailer = pickOfficialTrailer(tmdbVideos)
    if (!trailer && Array.isArray(cinemeta?.trailers)) {
        const yt = cinemeta.trailers.find(t => t?.source && (String(t.type || '').toLowerCase() === 'trailer' || !t.type))
        if (yt?.source) trailer = { key: String(yt.source), name: String(yt.type || ''), site: 'YouTube', url: `https://www.youtube.com/watch?v=${encodeURIComponent(String(yt.source))}` }
    }
    const releaseYear = (value) => {
        const m = String(value || '').match(/(\d{4})/)
        return m ? Number(m[1]) : null
    }
    const resolvedYear = releaseYear(tmdb?.release_date) || releaseYear(tmdb?.first_air_date) || releaseYear(cinemeta?.year) || releaseYear(cinemeta?.releaseInfo) || releaseYear(cinemeta?.released) || (Number(year) > 0 ? Number(year) : null)
    const imdbId = (typeof cinemeta?.id === 'string' && /^tt\d+$/i.test(cinemeta.id) ? cinemeta.id.toLowerCase() : null)
        || (typeof tmdb?.imdb_id === 'string' ? tmdb.imdb_id : null)
        || (typeof tmdb?.external_ids?.imdb_id === 'string' ? tmdb.external_ids.imdb_id : null)
        || imdbIdInput || null
    const tmdbId = (typeof tmdb?.id === 'number' ? tmdb.id : null) || tmdbIdInput || (Number(cinemeta?.moviedb_id) > 0 ? Number(cinemeta.moviedb_id) : null)
    const genres = (Array.isArray(tmdb?.genres) && tmdb.genres.length ? tmdb.genres.map(g => g?.name).filter(Boolean) : null)
        || (Array.isArray(cinemeta?.genres) && cinemeta.genres.length ? cinemeta.genres.filter(Boolean) : null)
        || (typeof cinemeta?.genre === 'string' ? cinemeta.genre.split(',').map(g => g.trim()).filter(Boolean) : [])
    const runtimeMinutes = (typeof tmdb?.runtime === 'number' ? tmdb.runtime : null)
        || (Array.isArray(tmdb?.episode_run_time) && tmdb.episode_run_time[0] ? Number(tmdb.episode_run_time[0]) : null)
        || null
    const castSource = tmdb?.credits?.cast || cinemeta?.credits_cast || cinemeta?.cast || []
    const cast = (Array.isArray(castSource) ? castSource : []).slice(0, 12).map(c => ({
        name: c?.name || '',
        character: c?.character || '',
        profilePath: c?.profile_path ? (String(c.profile_path).startsWith('http') ? c.profile_path : `${TMDB_IMAGE_BASE}/w185${c.profile_path}`) : (c?.profilePath || c?.photo || null),
        id: c?.id ?? null,
    })).filter(c => c.name)
    const crew = tmdb?.credits?.crew || cinemeta?.credits_crew || []
    const directors = [
        ...(Array.isArray(tmdb?.created_by) ? tmdb.created_by.map(c => c?.name).filter(Boolean) : []),
        ...(Array.isArray(crew) ? crew.filter(c => ['Director', 'Creator'].includes(c?.job)).map(c => c?.name).filter(Boolean) : []),
        ...(typeof cinemeta?.director === 'string' ? [cinemeta.director] : []),
        ...(Array.isArray(cinemeta?.director) ? cinemeta.director.map(d => (typeof d === 'string' ? d : d?.name)).filter(Boolean) : []),
    ]
    const mdbRatings = extractMdbRatings(mdbList)
    const imdbRating = (() => {
        const v = cinemeta?.imdbRating
        const n = v != null && String(v).trim() !== '' ? Number(v) : null
        return n != null && Number.isFinite(n) ? n : null
    })()
    const next = tmdb?.next_episode_to_air
    const resolvedTitle = tmdb?.title || tmdb?.name || cinemeta?.name || title || ''
    return {
        type: mediaType,
        title: resolvedTitle,
        year: resolvedYear,
        overview: tmdb?.overview || cinemeta?.description || '',
        genres,
        runtime: runtimeMinutes ? `${runtimeMinutes} min` : (cinemeta?.runtime || null),
        runtimeMinutes,
        poster: tmdb?.poster_path ? `${TMDB_IMAGE_BASE}/w500${tmdb.poster_path}` : (cinemeta?.poster || null),
        backdrop: tmdb?.backdrop_path ? `${TMDB_IMAGE_BASE}/w780${tmdb.backdrop_path}` : (cinemeta?.background || null),
        certification: tmdbCertification(tmdb) || cinemeta?.certification || null,
        studio: [...(Array.isArray(tmdb?.production_companies) ? tmdb.production_companies.map(c => c?.name).filter(Boolean) : []), ...(Array.isArray(cinemeta?.production_companies) ? cinemeta.production_companies.map(c => (typeof c === 'string' ? c : c?.name)).filter(Boolean) : [])],
        networks: (Array.isArray(tmdb?.networks) ? tmdb.networks.map(c => c?.name).filter(Boolean) : (Array.isArray(cinemeta?.networks) ? cinemeta.networks.filter(Boolean) : [])),
        imdbId,
        tmdbId,
        malId: (cinemeta?.malId ?? tmdb?.mal_id ?? null),
        ratings: {
            imdb: imdbRating,
            tmdb: typeof tmdb?.vote_average === 'number' ? tmdb.vote_average : null,
            rottenTomatoes: mdbRatings.rottenTomatoes,
            metacritic: mdbRatings.metacritic,
            letterboxd: mdbRatings.letterboxd,
        },
        trailer,
        nextEpisode: next ? { season: next.season_number ?? null, episode: next.episode_number ?? null, name: next.name || '', airDate: next.air_date || null } : null,
        cast,
        directors: [...new Set(directors)],
        creators: [...new Set(directors)],
        externalLinks: {
            letterboxd: imdbId ? `https://letterboxd.com/imdb/${imdbId}` : null,
            reddit: `https://www.reddit.com/search/?q=${encodeURIComponent(`${resolvedTitle} ${resolvedYear || ''}`.trim())}`,
            imdb: imdbId ? `https://www.imdb.com/title/${imdbId}` : null,
            tmdb: tmdbId ? `https://www.themoviedb.org/${mediaType === 'series' ? 'tv' : 'movie'}/${tmdbId}` : null,
        },
    }
}

export function isUsableDetailBundle(data) {
    return !!data && typeof data === 'object' && !!(data.title || data.overview || data.poster || data.backdrop || data.imdbId || data.tmdbId)
}

let detailFetchersOverride = null
export function setMetadataDetailFetchersForTest(fetchers) { detailFetchersOverride = fetchers || null }

async function fetchJsonUpstream(url, init = {}, timeoutMs = DETAIL_UPSTREAM_TIMEOUT_MS) {
    const response = await guardedResilientFetch(url, { ...init, timeout: timeoutMs, retries: 0 })
    const text = await response.text()
    if (!response.ok) { const err = new Error(`upstream status ${response.status}`); err.status = response.status; throw err }
    return text ? JSON.parse(text) : null
}

export function registerMetadataProxyRoutes(fastify) {
    metadataCache.startCleanupJob()
    metadataCache.cleanupPoisonedFindRows().catch(() => {})

    fastify.get('/api/metadata/detail', {
        config: { rateLimit: RATE_LIMIT_PROXY },
        schema: {
            tags: ['metadata'],
            summary: 'Aggregated activity detail bundle backed by the shared SWR cache',
            querystring: {
                type: 'object',
                properties: {
                    type: { type: 'string', description: 'movie or series' },
                    id: { type: 'string', description: 'IMDb tt id, tmdb id, or Cinemeta id' },
                    title: { type: 'string' },
                    year: { type: 'string' },
                    fresh: { type: 'string', description: 'Set to 1 to force a refresh' },
                },
            },
            response: {
                200: {
                    type: 'object',
                    properties: {
                        ok: { type: 'boolean' },
                        cached: { type: 'string' },
                        stale: { type: 'boolean' },
                        refreshFailed: { type: 'boolean' },
                        data: { type: 'object', additionalProperties: true },
                    },
                },
                400: ErrorResponse,
                401: ErrorResponse,
                502: ErrorResponse,
            },
        },
    }, async (request, reply) => {
        const authUser = await verifyAuth(request)
        const binding = authUser ? await workspaceBinding(authUser) : null
        if (binding === null) { reply.status(401); return { error: 'Unauthorized' } }
        const query = request.query || {}
        const type = normalizeDetailType(query.type || 'movie')
        const parsed = parseMetadataDetailId(query.id || query.imdbId || '')
        if (!parsed.canonical) { reply.status(400); return { error: 'Missing id' } }
        const cacheKey = detailCacheKey(type, parsed)
        const forceFresh = query.fresh === '1' || query.fresh === 'true' || query.fresh === true

        const tmdbMedia = type === 'series' ? 'tv' : 'movie'
        const buildBundle = async () => {
            let tmdbKeyRecord = null
            let mdbKeyRecord = null
            try { tmdbKeyRecord = await loadUserKey(authUser, 'tmdb', binding) } catch { tmdbKeyRecord = null }
            try { mdbKeyRecord = await loadUserKey(authUser, 'mdblist', binding) } catch { mdbKeyRecord = null }
            const fetchers = detailFetchersOverride || {
                fetchCinemeta: async (imdbId, mediaType) => {
                    const data = await fetchJsonUpstream(`https://v3-cinemeta.strem.io/meta/${mediaType === 'series' ? 'series' : 'movie'}/${encodeURIComponent(imdbId)}.json`, { headers: { Accept: 'application/json', 'User-Agent': APP_USER_AGENT } })
                    return data?.meta || null
                },
                findTmdb: async (keyRecord, imdbId) => {
                    const req = buildTmdbRequest(['find', imdbId], 'external_source=imdb_id', keyRecord.key, keyRecord.format)
                    const text = await fetchUpstream(req)
                    return JSON.parse(text)
                },
                fetchTmdbDetails: async (keyRecord, tmdbId, mediaType) => {
                    const req = buildTmdbRequest([mediaType, String(tmdbId)], 'append_to_response=videos,credits,release_dates,content_ratings,external_ids', keyRecord.key, keyRecord.format)
                    const text = await fetchUpstream(req)
                    return JSON.parse(text)
                },
                fetchMdbList: async (keyRecord, imdbId) => {
                    const url = `${'https://mdblist.com/api'}/?i=${encodeURIComponent(imdbId)}&apikey=${encodeURIComponent(keyRecord.key)}`
                    return fetchJsonUpstream(url, { headers: { Accept: 'application/json', 'User-Agent': APP_USER_AGENT } })
                },
            }
            const cinemetaPromise = parsed.imdbId && fetchers.fetchCinemeta
                ? Promise.resolve().then(() => fetchers.fetchCinemeta(parsed.imdbId, type)).catch(() => null)
                : Promise.resolve(null)
            const mdbPromise = parsed.imdbId && mdbKeyRecord && fetchers.fetchMdbList
                ? Promise.resolve().then(() => fetchers.fetchMdbList(mdbKeyRecord, parsed.imdbId)).catch(() => null)
                : Promise.resolve(null)
            const tmdbPromise = (async () => {
                if (!tmdbKeyRecord || !fetchers.fetchTmdbDetails) return null
                let tmdbId = parsed.tmdbId
                if (!tmdbId && parsed.imdbId && fetchers.findTmdb) {
                    try {
                        const found = await fetchers.findTmdb(tmdbKeyRecord, parsed.imdbId)
                        const pick = (tmdbMedia === 'tv' ? (found?.tv_results?.[0] || found?.movie_results?.[0]) : (found?.movie_results?.[0] || found?.tv_results?.[0]))
                        if (pick?.id) tmdbId = pick.id
                    } catch { return null }
                }
                if (!tmdbId) return null
                try { return await fetchers.fetchTmdbDetails(tmdbKeyRecord, tmdbId, tmdbMedia) } catch { return null }
            })()
            const [cinemeta, tmdb, mdbList] = await Promise.all([cinemetaPromise, tmdbPromise, mdbPromise])
            const bundle = normalizeDetailBundle({
                type, cinemeta, tmdb, mdbList,
                title: typeof query.title === 'string' ? query.title : undefined,
                year: query.year,
                imdbIdInput: parsed.imdbId, tmdbIdInput: parsed.tmdbId,
            })
            if (!isUsableDetailBundle(bundle)) throw new Error('upstream detail empty')
            return bundle
        }
        const refresh = async () => {
            const bundle = await buildBundle()
            await setCached(cacheKey, 'detail', bundle, { freshTtlMs: DETAIL_FRESH_TTL_MS, staleTtlMs: DETAIL_STALE_TTL_MS })
            return bundle
        }

        const cached = await getCached(cacheKey)
        if (!forceFresh && cached.status === 'fresh') {
            return { ok: true, cached: 'fresh', stale: false, data: cached.payload }
        }
        if (!forceFresh && cached.status === 'stale') {
            refreshInBackground(cacheKey, refresh)
            return { ok: true, cached: 'stale', stale: true, data: cached.payload }
        }
        try {
            const data = await runCoalesced(cacheKey, refresh)
            return { ok: true, cached: cached.status === 'miss' ? 'miss' : cached.status, stale: false, data }
        } catch {
            const fallback = await peekCached(cacheKey)
            if (fallback && isUsableDetailBundle(fallback.payload)) {
                return { ok: true, cached: 'stale', stale: true, refreshFailed: true, data: fallback.payload }
            }
            reply.status(502)
            return { ok: false, error: 'Detail unavailable' }
        }
    })

    fastify.get('/api/metadata/:provider/*', {
        config: { rateLimit: RATE_LIMIT_PROXY },
    }, authed(async (request, reply, authUser) => {

        const provider = normalizeProvider(request.params.provider)
        if (!provider) {
            reply.status(400); return { error: 'Unsupported provider' }
        }

        const wildcard = request.params['*'] || ''
        const pathParts = String(wildcard).split('/').filter(Boolean)
        if (pathParts.length === 0) {
            reply.status(400); return { error: 'Missing resource path' }
        }

        const incomingQuery = request.query && typeof request.query === 'object' ? request.query : {}
        const { fresh, query: upstreamQuery } = splitFreshQuery(incomingQuery)
        const sortedQuery = Object.keys(upstreamQuery)
            .sort()
            .filter(k => k && typeof upstreamQuery[k] !== 'undefined' && upstreamQuery[k] !== null)
            .map(k => `${encodeURIComponent(k)}=${encodeURIComponent(String(upstreamQuery[k]))}`)
            .join('&')

        const classification = classifyTmdbKey(pathParts, sortedQuery)

        const binding = await workspaceBinding(authUser)
        if (binding === null) {
            reply.status(401); return { error: 'Unauthorized' }
        }

        let keyRecord
        try {
            keyRecord = await loadUserKey(authUser, provider, binding)
        } catch (err) {
            fastify.log.error({ category: 'MetadataProxy' }, `Key lookup failed for user ${maskContext(authUser)} provider ${provider}: ${_redactKey(err && err.message)}`)
            reply.status(500); return { error: 'Key lookup failed' }
        }

        if (!keyRecord) {
            reply.status(401); return { error: 'Provider key not configured' }
        }

        // Namespaced by the credential so a rotated key never reads the old key's entries.
        const cacheKey = buildCacheKey(provider, pathParts, sortedQuery, keyRecord.key)

        const peeked = await metadataCache.peek(cacheKey)
        if (peeked && !metadataProxyFreshBypass(fresh, classification.kind, peeked.value)) return (peeked.value !== undefined) ? peeked.value : null

        const requestDescriptor = buildTmdbRequest(pathParts, sortedQuery, keyRecord.key, keyRecord.format)

        const bypass = fresh ? value => metadataProxyFreshBypass(fresh, classification.kind, value) : null
        const options = classification.kind === 'find'
            ? { ttl: classification.ttl, ttlFromValue: findTtlFromValue, ...(bypass ? { bypass } : {}) }
            : { ttl: classification.ttl, ...(bypass ? { bypass } : {}) }

        let result
        try {
            result = await metadataCache.get(cacheKey, () => fetchUpstream(requestDescriptor), options)
        } catch (err) {
            const status = err && err.status ? err.status : 502
            if (status === 404 && NEGATIVE_CACHE_KINDS.has(classification.kind)) {
                await metadataCache.get(cacheKey, async () => ({ [NEGATIVE_CACHE_MARK]: true }), { ttl: NEGATIVE_CACHE_TTL_MS }).catch(() => {})
            }
            const safeMessage = err && err.name === 'AbortError'
                ? 'upstream timeout'
                : _redactKey((err && err.message) || 'upstream fetch failed')
            fastify.log.warn({ category: 'MetadataProxy' }, `Fetch failed for ${provider}:${classification.kind} user ${maskContext(authUser)}: ${safeMessage}`)
            reply.status(status >= 400 && status < 600 ? status : 502)
            return { error: safeMessage }
        }

        return (result && result.value !== undefined) ? result.value : null
    }))

    fastify.get('/api/metadata/test', {
        config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
        schema: {
            tags: ['metadata'],
            summary: 'Test a stored (or unsaved) provider API key',
            querystring: {
                type: 'object',
                properties: {
                    provider: { type: 'string', description: 'Defaults to tmdb' },
                    key: { type: 'string', description: 'Unsaved key value to test instead of the stored one' }
                }
            },
            response: {
                200: {
                    type: 'object',
                    required: ['success', 'message', 'source'],
                    properties: {
                        success: { type: 'boolean' },
                        message: { type: 'string' },
                        source: { type: ['string', 'null'], description: 'Where the tested key came from (user, unsaved) or null' }
                    }
                },
                401: ErrorResponse,
                500: ErrorResponse
            }
        }
    }, async (request, reply) => {
        const authUser = await verifyAuth(request)
        const binding = authUser ? await workspaceBinding(authUser) : null
        if (binding === null) {
            reply.status(401); return { error: 'Unauthorized' }
        }

        const provider = (request.query.provider || 'tmdb').toLowerCase()

        let keyRecord
        const unsavedKey = typeof request.query.key === 'string' && request.query.key.trim() ? request.query.key.trim() : null
        if (unsavedKey) {
            const format = unsavedKey.startsWith('eyJ') ? 'v4' : (/^[0-9a-fA-F]{32}$/.test(unsavedKey) ? 'v3' : 'v3')
            keyRecord = { key: unsavedKey, format, source: 'unsaved' }
        } else {
            try {
                keyRecord = await loadUserKey(authUser, provider, binding)
            } catch {
                reply.status(500); return { error: 'Key lookup failed' }
            }
        }

        if (!keyRecord) {
            const envVar = provider === 'tmdb' ? 'TMDB_API_KEY' : `${provider.toUpperCase()}_API_KEY`
            return {
                success: false,
                message: `No ${provider.toUpperCase()} key configured.`,
                source: null,
            }
        }

        if (provider === 'tmdb') {
            const testReq = buildTmdbRequest(['configuration'], '', keyRecord.key, keyRecord.format)
            try {
                const text = await fetchUpstream(testReq)
                const data = JSON.parse(text)
                if (data && data.images) {
                    return {
                        success: true,
                        message: `TMDB API key is working.`,
                        source: keyRecord.source,
                    }
                }
                return { success: false, message: 'TMDB returned an unexpected response.', source: keyRecord.source }
            } catch (err) {
                const status = err?.status
                const reason = status === 401 ? 'Invalid or expired API key' : `TMDB request failed (status ${status || 'unknown'})`
                return { success: false, message: reason, source: keyRecord.source }
            }
        }

        return {
            success: true,
            message: `${provider.toUpperCase()} key stored and ready.`,
            source: keyRecord.source,
        }
    })

    fastify.decorate('metadataCache', metadataCache)

    const PMDB_BASE = 'https://publicmetadb.com/api/external'
    const RATE_LIMIT_PMDB = { max: 300, timeWindow: '1 minute' }

    const AUX_CACHE_TTL_DEFAULT = 6 * 60 * 60 * 1000

    async function auxMetadataGet(label, cacheKey, fetcher, ttl = AUX_CACHE_TTL_DEFAULT, owner = null) {
        const result = await metadataCache.get(cacheKey, fetcher, { ttl, owner, label })
        return { value: result && result.value, hit: result ? result.source !== 'miss' && result.source !== 'stale' : false }
    }

    function makeUpstreamError(prefix, status) {
        const err = new Error(`${prefix} upstream error (${status})`)
        err.status = status
        return err
    }

    fastify.get('/api/metadata/pmdb/*', {
        config: { rateLimit: RATE_LIMIT_PMDB },
    }, async (request, reply) => {
        const authUser = await verifyAuth(request)
        const binding = authUser ? await workspaceBinding(authUser) : null
        if (binding === null) { reply.status(401); return { error: 'Unauthorized' } }

        let keyRecord
        try {
            keyRecord = await loadUserKey(authUser, 'pmdb', binding)
        } catch {
            reply.status(500); return { error: 'Key lookup failed' }
        }
        if (!keyRecord) {
            reply.status(401); return { error: 'PMDB key not configured' }
        }

        const wildcard = request.params['*'] || ''
        const pathParts = String(wildcard).split('/').filter(Boolean)
        if (pathParts.length === 0) {
            reply.status(400); return { error: 'Missing resource path' }
        }

        const cleanPath = pathParts.map(encodeURIComponent).join('/')
        const incomingQuery = request.query && typeof request.query === 'object' ? request.query : {}
        const queryString = Object.keys(incomingQuery)
            .filter(k => k && incomingQuery[k] !== undefined && incomingQuery[k] !== null)
            .map(k => `${encodeURIComponent(k)}=${encodeURIComponent(String(incomingQuery[k]))}`)
            .join('&')

        const url = queryString
            ? `${PMDB_BASE}/${cleanPath}?${queryString}`
            : `${PMDB_BASE}/${cleanPath}`

        const owner = { id: authUser, password: binding }
        const version = createHash('sha256').update(String(binding)).digest('hex')
        const cacheKey = JSON.stringify(['private-v2', authUser, version, 'pmdb', url, credentialFingerprint(keyRecord.key)])
        try {
            const { value, hit } = await auxMetadataGet('pmdb', cacheKey, async () => {
                const controller = new AbortController()
                if (request.socket && !request.socket.destroyed) {
                    request.socket.once('close', () => controller.abort())
                }
                const response = await guardedResilientFetch(url, {
                    headers: {
                        Authorization: `Bearer ${keyRecord.key}`,
                        Accept: 'application/json',
                        'User-Agent': APP_USER_AGENT,
                    },
                    signal: controller.signal,
                    timeout: UPSTREAM_TIMEOUT_MS,
                    retries: UPSTREAM_RETRIES,
                })
                const text = await response.text()
                if (response.status === 499) throw Object.assign(new Error('Client closed request'), { name: 'AbortError' })
                if (!response.ok) throw makeUpstreamError('PMDB', response.status)
                return text
            }, AUX_CACHE_TTL_DEFAULT, owner)
            reply.header('Content-Type', 'application/json')
            if (hit) reply.header('X-Cache', 'HIT')
            return value
        } catch (err) {
            const status = err?.status || (err?.name === 'AbortError' ? 504 : 502)
            reply.status(status)
            return { error: `PMDB upstream error (${status})` }
        }
    })

    async function pmdbMutate(request, reply, method) {
        const authUser = await verifyAuth(request)
        const binding = authUser ? await workspaceBinding(authUser) : null
        if (binding === null) { reply.status(401); return { error: 'Unauthorized' } }

        let keyRecord
        try { keyRecord = await loadUserKey(authUser, 'pmdb', binding) } catch { reply.status(500); return { error: 'Key lookup failed' } }
        if (!keyRecord) { reply.status(401); return { error: 'PMDB key not configured' } }

        const wildcard = request.params['*'] || ''
        const pathParts = String(wildcard).split('/').filter(Boolean)
        if (pathParts.length === 0) { reply.status(400); return { error: 'Missing resource path' } }

        const cleanPath = pathParts.map(encodeURIComponent).join('/')
        const incomingQuery = request.query && typeof request.query === 'object' ? request.query : {}
        const queryString = Object.keys(incomingQuery)
            .filter(k => k && incomingQuery[k] !== undefined && incomingQuery[k] !== null)
            .map(k => `${encodeURIComponent(k)}=${encodeURIComponent(String(incomingQuery[k]))}`)
            .join('&')

        const url = queryString
            ? `${PMDB_BASE}/${cleanPath}?${queryString}`
            : `${PMDB_BASE}/${cleanPath}`

        try {
            const controller = new AbortController()
            const timeout = setTimeout(() => controller.abort(), 15000)
            if (request.socket && !request.socket.destroyed) {
                request.socket.once('close', () => controller.abort())
            }
            const fetchOptions = {
                method,
                headers: {
                    Authorization: `Bearer ${keyRecord.key}`,
                    Accept: 'application/json',
                    'User-Agent': APP_USER_AGENT,
                },
                signal: controller.signal,
            }
            if (method !== 'DELETE' && request.body !== undefined && request.body !== null) {
                fetchOptions.headers['Content-Type'] = 'application/json'
                fetchOptions.body = typeof request.body === 'string' ? request.body : JSON.stringify(request.body)
                fetchOptions.headers['Content-Length'] = String(Buffer.byteLength(fetchOptions.body))
            }
            const response = await guardedWebFetch(url, fetchOptions)
            clearTimeout(timeout)
            const text = await response.text()
            if (!response.ok) {
                fastify.log.warn({ category: 'MetadataProxy' }, `PMDB ${method} ${cleanPath} user ${maskContext(authUser)} upstream ${response.status}${text ? `: ${text.slice(0, 200)}` : ''}`)
                reply.status(response.status)
                try { return JSON.parse(text) } catch { return { error: `PMDB upstream error (${response.status})` } }
            }
            reply.header('Content-Type', 'application/json')
            return text || '{}'
        } catch (err) {
            const status = err?.name === 'AbortError' ? 504 : 502
            fastify.log.warn({ category: 'MetadataProxy' }, `PMDB ${method} ${request.params['*'] || ''} user ${maskContext(authUser)} request failed: ${_redactKey(err && err.message)}`)
            reply.status(status)
            return { error: 'PMDB request failed' }
        }
    }

    fastify.post('/api/metadata/pmdb/*', {
        config: { rateLimit: RATE_LIMIT_PMDB },
    }, async (request, reply) => pmdbMutate(request, reply, 'POST'))

    fastify.delete('/api/metadata/pmdb/*', {
        config: { rateLimit: RATE_LIMIT_PMDB },
    }, async (request, reply) => pmdbMutate(request, reply, 'DELETE'))

    const MDBLIST_BASE = 'https://mdblist.com/api'
    const TVDB_BASE = 'https://api4.thetvdb.com/v4'

    fastify.get('/api/metadata/mdblist/*', {
        config: { rateLimit: RATE_LIMIT_PROXY },
    }, async (request, reply) => {
        const authUser = await verifyAuth(request)
        const binding = authUser ? await workspaceBinding(authUser) : null
        if (binding === null) { reply.status(401); return { error: 'Unauthorized' } }

        let keyRecord
        try { keyRecord = await loadUserKey(authUser, 'mdblist', binding) } catch { reply.status(500); return { error: 'Key lookup failed' } }
        if (!keyRecord) { reply.status(401); return { error: 'MDBList key not configured' } }

        const wildcard = request.params['*'] || ''
        const pathParts = String(wildcard).split('/').filter(Boolean)
        if (pathParts.length === 0) { reply.status(400); return { error: 'Missing path' } }

        const incomingQuery = request.query && typeof request.query === 'object' ? request.query : {}
        const queryParts = []
        for (const [k, v] of Object.entries(incomingQuery)) {
            if (k && v !== undefined && v !== null) queryParts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
        }

        let url
        if (pathParts[0] === 'i' && pathParts[1]) {
            queryParts.push(`i=${encodeURIComponent(pathParts[1])}`)
            queryParts.push(`apikey=${keyRecord.key}`)
            url = `${MDBLIST_BASE}/?${queryParts.join('&')}`
        } else {
            const cleanPath = pathParts.map(encodeURIComponent).join('/')
            queryParts.push(`apikey=${keyRecord.key}`)
            url = `${MDBLIST_BASE}/${cleanPath}?${queryParts.join('&')}`
        }

        const mdbKeyQuery = Object.keys(incomingQuery)
            .filter(k => k && incomingQuery[k] !== undefined && incomingQuery[k] !== null)
            .sort()
            .map(k => `${encodeURIComponent(k)}=${encodeURIComponent(String(incomingQuery[k]))}`)
            .join('&')
        const owner = { id: authUser, password: binding }
        const version = createHash('sha256').update(String(binding)).digest('hex')
        const cacheKey = JSON.stringify(['private-v2', authUser, version, 'mdblist', pathParts, mdbKeyQuery, credentialFingerprint(keyRecord.key)])

        try {
            const { value, hit } = await auxMetadataGet('mdblist', cacheKey, async () => {
                const response = await guardedResilientFetch(url, {
                    headers: { Accept: 'application/json', 'User-Agent': APP_USER_AGENT },
                    timeout: UPSTREAM_TIMEOUT_MS,
                    retries: UPSTREAM_RETRIES,
                })
                const text = await response.text()
                if (!response.ok) throw makeUpstreamError('MDBList', response.status)
                return text
            }, AUX_CACHE_TTL_DEFAULT, owner)
            reply.header('Content-Type', 'application/json')
            if (hit) reply.header('X-Cache', 'HIT')
            return value
        } catch (err) {
            const status = err?.status || (err?.name === 'AbortError' ? 504 : 502)
            reply.status(status)
            return { error: `MDBList upstream error (${status})` }
        }
    })

    fastify.get('/api/metadata/tvdb/*', {
        config: { rateLimit: RATE_LIMIT_PROXY },
    }, async (request, reply) => {
        const authUser = await verifyAuth(request)
        const binding = authUser ? await workspaceBinding(authUser) : null
        if (binding === null) { reply.status(401); return { error: 'Unauthorized' } }

        let keyRecord
        try { keyRecord = await loadUserKey(authUser, 'tvdb', binding) } catch { reply.status(500); return { error: 'Key lookup failed' } }
        if (!keyRecord) { reply.status(401); return { error: 'TVDB key not configured' } }

        const wildcard = request.params['*'] || ''
        const pathParts = String(wildcard).split('/').filter(Boolean)
        if (pathParts.length === 0) { reply.status(400); return { error: 'Missing path' } }

        const incomingQuery = request.query && typeof request.query === 'object' ? request.query : {}
        const queryString = Object.keys(incomingQuery)
            .filter(k => k && incomingQuery[k] !== undefined && incomingQuery[k] !== null)
            .map(k => `${encodeURIComponent(k)}=${encodeURIComponent(String(incomingQuery[k]))}`)
            .join('&')
        const cleanPath = pathParts.map(encodeURIComponent).join('/')
        const url = queryString
            ? `${TVDB_BASE}/${cleanPath}?${queryString}`
            : `${TVDB_BASE}/${cleanPath}`

        const cacheKey = JSON.stringify(['tvdb', String(authUser), url, credentialFingerprint(keyRecord.key)])
        try {
            const { value, hit } = await auxMetadataGet('tvdb', cacheKey, async () => {
                const response = await guardedResilientFetch(url, {
                    headers: { Authorization: `Bearer ${keyRecord.key}`, Accept: 'application/json', 'User-Agent': APP_USER_AGENT },
                    timeout: UPSTREAM_TIMEOUT_MS,
                    retries: UPSTREAM_RETRIES,
                })
                const text = await response.text()
                if (!response.ok) throw makeUpstreamError('TVDB', response.status)
                return text
            })
            reply.header('Content-Type', 'application/json')
            if (hit) reply.header('X-Cache', 'HIT')
            return value
        } catch (err) {
            const status = err?.status || (err?.name === 'AbortError' ? 504 : 502)
            reply.status(status)
            return { error: `TVDB upstream error (${status})` }
        }
    })

    const FANART_BASE = 'https://webservice.fanart.tv/v3'

    fastify.get('/api/metadata/fanart/*', {
        config: { rateLimit: RATE_LIMIT_PROXY },
    }, async (request, reply) => {
        const authUser = await verifyAuth(request)
        const binding = authUser ? await workspaceBinding(authUser) : null
        if (binding === null) { reply.status(401); return { error: 'Unauthorized' } }

        let keyRecord
        try { keyRecord = await loadUserKey(authUser, 'fanart', binding) } catch { reply.status(500); return { error: 'Key lookup failed' } }
        if (!keyRecord) { reply.status(401); return { error: 'Fanart key not configured' } }

        const wildcard = request.params['*'] || ''
        const pathParts = String(wildcard).split('/').filter(Boolean)
        if (pathParts.length === 0) { reply.status(400); return { error: 'Missing path' } }

        const cleanPath = pathParts.map(encodeURIComponent).join('/')
        const url = `${FANART_BASE}/${cleanPath}?api_key=${keyRecord.key}`

        try {
            const { value, hit } = await auxMetadataGet('fanart', JSON.stringify(['fanart', String(authUser), cleanPath, credentialFingerprint(keyRecord.key)]), async () => {
                const response = await guardedResilientFetch(url, {
                    headers: { Accept: 'application/json', 'User-Agent': APP_USER_AGENT },
                    timeout: UPSTREAM_TIMEOUT_MS,
                    retries: UPSTREAM_RETRIES,
                })
                const text = await response.text()
                if (!response.ok) throw makeUpstreamError('Fanart', response.status)
                return text
            })
            reply.header('Content-Type', 'application/json')
            if (hit) reply.header('X-Cache', 'HIT')
            return value
        } catch (err) {
            const status = err?.status || (err?.name === 'AbortError' ? 504 : 502)
            reply.status(status)
            return { error: `Fanart upstream error (${status})` }
        }
    })

    // ── AUDIENCE REVIEWS & COMMENTS AGGREGATOR ENDPOINT ──────────────────────
    fastify.get('/api/metadata/comments', {
        config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    }, async (request, reply) => {
        const authUser = await verifyAuth(request)
        const binding = authUser ? await workspaceBinding(authUser) : null
        if (binding === null) {
            reply.status(401); return { error: 'Unauthorized' }
        }

        const { imdbId, type, tmdbId } = request.query || {}
        if (!imdbId && !tmdbId) return []

        let tmdbKeyRecord = null
        if (authUser) {
            try { tmdbKeyRecord = await loadUserKey(authUser, 'tmdb', binding) } catch {}
        }

        const tmdbCredential = tmdbKeyRecord ? tmdbKeyRecord.key : ''
        const cacheKey = `comments:${imdbId || tmdbId}:${type || 'movie'}:cred=${credentialFingerprint(tmdbCredential)}`

        const buildComments = async () => {
            const comments = []
            const targetTmdbId = tmdbId || (imdbId && !imdbId.startsWith('tt') ? imdbId : null)
            let tmdbNumericId = targetTmdbId

            if (!tmdbNumericId && tmdbKeyRecord && imdbId && imdbId.startsWith('tt')) {
                try {
                    const findReq = buildTmdbRequest(['find', imdbId], 'external_source=imdb_id', tmdbKeyRecord.key, tmdbKeyRecord.format)
                    const findResult = await metadataCache.get(
                        buildCacheKey('tmdb', ['find', imdbId], 'external_source=imdb_id', tmdbCredential),
                        () => fetchUpstream(findReq),
                        { ttl: DEFAULT_TTL_FIND_MS, ttlFromValue: findTtlFromValue }
                    )
                    const findData = findResult.value
                    const found = (findData.movie_results && findData.movie_results[0]) || (findData.tv_results && findData.tv_results[0])
                    if (found) tmdbNumericId = found.id
                } catch (err) {}
            }

            if (tmdbNumericId && tmdbKeyRecord) {
                try {
                    const tmdbType = (type === 'series' || type === 'anime' || type === 'tv') ? 'tv' : 'movie'
                    const reviewsReq = buildTmdbRequest([tmdbType, String(tmdbNumericId), 'reviews'], '', tmdbKeyRecord.key, tmdbKeyRecord.format)
                    const reviewsResult = await metadataCache.get(
                        buildCacheKey('tmdb', [tmdbType, String(tmdbNumericId), 'reviews'], '', tmdbCredential),
                        () => fetchUpstream(reviewsReq),
                        { ttl: DEFAULT_TTL_DETAILS_MS }
                    )
                    const tmdbData = reviewsResult.value
                    if (Array.isArray(tmdbData.results)) {
                        for (const rv of tmdbData.results.slice(0, 20)) {
                            if (rv.content && rv.content.trim()) {
                                let avatar = rv.author_details?.avatar_path || undefined
                                if (avatar && avatar.startsWith('/https')) avatar = avatar.slice(1)
                                else if (avatar && avatar.startsWith('/')) avatar = `https://image.tmdb.org/t/p/w185${avatar}`

                                comments.push({
                                    id: `tmdb-${rv.id}`,
                                    author: rv.author || rv.author_details?.username || 'TMDB Reviewer',
                                    avatar,
                                    rating: typeof rv.author_details?.rating === 'number' ? rv.author_details.rating : undefined,
                                    content: rv.content.trim(),
                                    createdAt: rv.created_at || '',
                                    source: 'TMDB',
                                })
                            }
                        }
                    }
                } catch (err) {}
            }

            return comments
        }

        let comments = []
        if (tmdbKeyRecord) {
            try {
                const aggregate = await auxMetadataGet('comments', cacheKey, buildComments)
                comments = aggregate.value
            } catch (err) {}
        }

        reply.header('Content-Type', 'application/json')
        return comments
    })
}
