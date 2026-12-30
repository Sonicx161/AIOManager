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
import { getCached, peekCached, setCached, runCoalesced, refreshInBackground, DETAIL_FRESH_TTL_MS, DETAIL_STALE_TTL_MS, REVIEWS_FRESH_TTL_MS, REVIEWS_STALE_TTL_MS } from '../lib/metadata-swr-cache.js'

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
            .replace(/api[_-]?key\s*[:=]\s*[^\s&'"]{6,}/gi, 'api_key=REDACTED')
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

export function buildTmdbRequest(pathParts, query, key, keyFormat) {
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
        ? `${TMDB_V3_API_BASE}/${cleanPath}?api_key=${encodeURIComponent(key)}&${query}`
        : `${TMDB_V3_API_BASE}/${cleanPath}?api_key=${encodeURIComponent(key)}`
    return {
        url,
        init: {
            method: 'GET',
            headers: { Accept: 'application/json', 'User-Agent': APP_USER_AGENT },
        },
    }
}

// Empty find buckets can be transient upstream lag; non-empty finds are immutable - pick TTL per value.
const FIND_RESULT_BUCKETS = ['movie_results', 'tv_results', 'tv_episode_results', 'tv_season_results']
/** Pick ONLY from the bucket matching the requested media type; never fall back across movie/tv buckets. */
export function pickTmdbFindResult(found, tmdbMedia) {
    if (!found || typeof found !== 'object') return null
    const bucket = tmdbMedia === 'tv' ? 'tv_results' : 'movie_results'
    const pick = Array.isArray(found[bucket]) ? found[bucket][0] : null
    return pick && pick.id ? pick : null
}

export function tmdbPayloadImdbId(tmdb) {
    const value = tmdb?.imdb_id || tmdb?.external_ids?.imdb_id
    return typeof value === 'string' && value.trim() ? value.trim() : null
}

/**
 * Resolve the TMDB id to trust for a request. When an IMDb id is present the
 * caller-supplied TMDB id is never trusted on its own: the id must come from
 * the IMDb find lookup inside the requested media bucket, or the result is
 * null. Without an IMDb id there is nothing to verify against, so a valid
 * caller-supplied numeric id passes through.
 */
export function resolveVerifiedTmdbId(callerTmdbId, imdbId, found, tmdbMedia) {
    if (typeof imdbId === 'string' && imdbId.trim()) {
        const pick = pickTmdbFindResult(found, tmdbMedia)
        return pick?.id ?? null
    }
    const numeric = typeof callerTmdbId === 'string' && callerTmdbId.trim() !== '' ? Number(callerTmdbId) : callerTmdbId
    return typeof numeric === 'number' && Number.isSafeInteger(numeric) && numeric > 0 ? numeric : null
}

/** True when a TMDB payload carries any IMDb id that conflicts (case-insensitive) with the requested one. */
export function tmdbImdbConflicts(tmdb, requestedImdbId) {
    if (typeof requestedImdbId !== 'string' || !requestedImdbId.trim()) return false
    const expected = requestedImdbId.trim().toLowerCase()
    for (const candidate of [tmdb?.imdb_id, tmdb?.external_ids?.imdb_id]) {
        if (typeof candidate === 'string' && candidate.trim() && candidate.trim().toLowerCase() !== expected) {
            return true
        }
    }
    return false
}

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
// Tiered per-caller cap: these JSON/detail/review payloads are low
// single-digit MB at most; the 25 MB web default stays for catalog passthroughs.
const UPSTREAM_MAX_BYTES = 5 * 1024 * 1024

async function fetchUpstream(requestDescriptor) {
    const response = await guardedResilientFetch(requestDescriptor.url, {
        ...requestDescriptor.init,
        timeout: UPSTREAM_TIMEOUT_MS,
        retries: UPSTREAM_RETRIES,
        maxBytes: UPSTREAM_MAX_BYTES,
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

export function extractImdbId(value) {
    if (typeof value !== 'string') return null
    const match = value.trim().match(/^tt\d+/i)
    return match ? match[0].toLowerCase() : null
}

export function suppliedImdbIdFromQuery(query) {
    return extractImdbId(query?.imdbId) || extractImdbId(query?.id)
}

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

const YOUTUBE_KEY_RE = /^[A-Za-z0-9_-]{6,20}$/

export function pickOfficialTrailer(videos) {
    if (!Array.isArray(videos)) return null
    const youtube = videos.filter(v => v && typeof v.key === 'string' && YOUTUBE_KEY_RE.test(v.key.trim()) && (!v.site || v.site.toLowerCase() === 'youtube'))
    if (!youtube.length) return null
    const rank = (v) => {
        let score = 0
        if (v.official === true) score += 4
        if (String(v.type || '').toLowerCase() === 'trailer') score += 2
        if (/trailer/i.test(String(v.name || ''))) score += 1
        return score
    }
    const best = [...youtube].sort((a, b) => rank(b) - rank(a))[0]
    const key = best.key.trim()
    return { key, name: best.name || '', site: best.site || 'YouTube', url: `https://www.youtube.com/watch?v=${encodeURIComponent(key)}` }
}

export function extractMdbRatings(mdb) {
    const ratings = Array.isArray(mdb?.ratings) ? mdb.ratings : []
    const find = (sources) => ratings.find(r => sources.includes(String(r?.source || '').toLowerCase()))
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null))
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
        rottenTomatoes: rt ? num(rt.value ?? rt.score) : null,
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
    const tmdbHasTrailer = !!trailer
    if (!trailer && Array.isArray(cinemeta?.trailers)) {
        const yt = cinemeta.trailers.find(t => t?.source && (String(t.type || '').toLowerCase() === 'trailer' || !t.type))
        if (yt?.source) trailer = { key: String(yt.source), name: String(yt.type || ''), site: 'YouTube', url: `https://www.youtube.com/watch?v=${encodeURIComponent(String(yt.source))}` }
    }
    const cinemetaUsedTrailer = !tmdbHasTrailer && !!trailer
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
    const tmdbGenres = Array.isArray(tmdb?.genres) ? tmdb.genres.map(g => g?.name).filter(Boolean) : []
    const cinemetaGenres = (Array.isArray(cinemeta?.genres) && cinemeta.genres.length ? cinemeta.genres.filter(Boolean) : null)
        || (typeof cinemeta?.genre === 'string' ? cinemeta.genre.split(',').map(g => g.trim()).filter(Boolean) : [])
    const genres = tmdbGenres.length ? tmdbGenres : cinemetaGenres
    const runtimeMinutes = (typeof tmdb?.runtime === 'number' ? tmdb.runtime : null)
        || (Array.isArray(tmdb?.episode_run_time) && tmdb.episode_run_time[0] ? Number(tmdb.episode_run_time[0]) : null)
        || null
    const tmdbCastRaw = Array.isArray(tmdb?.credits?.cast) && tmdb.credits.cast.length ? tmdb.credits.cast : null
    const castSource = tmdbCastRaw || cinemeta?.credits_cast || cinemeta?.cast || []
    const cast = (Array.isArray(castSource) ? castSource : []).slice(0, 12).map(c => ({
        name: c?.name || '',
        character: c?.character || '',
        profilePath: c?.profile_path ? (String(c.profile_path).startsWith('http') ? c.profile_path : `${TMDB_IMAGE_BASE}/w185${c.profile_path}`) : (c?.profilePath || c?.photo || null),
        id: c?.id ?? null,
    })).filter(c => c.name)
    const tmdbCrew = Array.isArray(tmdb?.credits?.crew) ? tmdb.credits.crew : null
    const tmdbDirectors = [
        ...(Array.isArray(tmdb?.created_by) ? tmdb.created_by.map(c => c?.name).filter(Boolean) : []),
        ...(tmdbCrew ? tmdbCrew.filter(c => ['Director', 'Creator'].includes(c?.job)).map(c => c?.name).filter(Boolean) : []),
    ]
    const tmdbDirectorSet = new Set(tmdbDirectors)
    const cinemetaDirectors = [
        ...(!tmdbCrew && Array.isArray(cinemeta?.credits_crew) ? cinemeta.credits_crew.filter(c => ['Director', 'Creator'].includes(c?.job)).map(c => c?.name).filter(Boolean) : []),
        ...(typeof cinemeta?.director === 'string' ? [cinemeta.director] : []),
        ...(Array.isArray(cinemeta?.director) ? cinemeta.director.map(d => (typeof d === 'string' ? d : d?.name)).filter(Boolean) : []),
    ]
    const directors = [...tmdbDirectors, ...cinemetaDirectors]
    const mdbRatings = extractMdbRatings(mdbList)
    const imdbRating = (() => {
        const v = cinemeta?.imdbRating
        const n = v != null && String(v).trim() !== '' ? Number(v) : null
        return n != null && Number.isFinite(n) ? n : null
    })()
    const tmdbRating = typeof tmdb?.vote_average === 'number' && Number.isFinite(tmdb.vote_average) && tmdb.vote_average > 0 ? tmdb.vote_average : null
    const tmdbCert = tmdbCertification(tmdb)
    const tmdbStudios = Array.isArray(tmdb?.production_companies) ? tmdb.production_companies.map(c => c?.name).filter(Boolean) : []
    const cinemetaStudios = Array.isArray(cinemeta?.production_companies) ? cinemeta.production_companies.map(c => (typeof c === 'string' ? c : c?.name)).filter(Boolean) : []
    const tmdbNetworks = Array.isArray(tmdb?.networks) ? tmdb.networks.map(c => c?.name).filter(Boolean) : []
    const cinemetaNetworks = Array.isArray(cinemeta?.networks) ? cinemeta.networks.filter(Boolean) : []
    const next = tmdb?.next_episode_to_air
    // A raw row title can carry a trailing "(YYYY)"; the bundle title is the bare name.
    const fallbackTitle = typeof title === 'string' ? title.replace(/\s*\(\d{4}\)\s*$/, '').trim() || title : title
    const resolvedTitle = tmdb?.title || tmdb?.name || cinemeta?.name || fallbackTitle || ''
    // Truthful attribution: a source counts only when it contributed at least
    // one surviving field in the returned bundle (not overridden by TMDB).
    const hasTextValue = (value) => typeof value === 'string' && value.trim().length > 0
    const cinemetaContributed = !!(
        (!hasTextValue(tmdb?.overview) && hasTextValue(cinemeta?.description))
        || (!tmdb?.poster_path && hasTextValue(cinemeta?.poster))
        || (!tmdb?.backdrop_path && hasTextValue(cinemeta?.background))
        || imdbRating != null
        || (!tmdbGenres.length && cinemetaGenres.length > 0)
        || (!runtimeMinutes && hasTextValue(cinemeta?.runtime))
        || (!tmdbCert && hasTextValue(cinemeta?.certification))
        || (!tmdbCastRaw && cast.length > 0)
        || (!tmdbNetworks.length && cinemetaNetworks.length > 0)
        || cinemetaStudios.length > 0
        || cinemetaUsedTrailer
        || cinemetaDirectors.some(d => !tmdbDirectorSet.has(d))
    )
    const tmdbContributed = !!(
        hasTextValue(tmdb?.overview) || tmdb?.poster_path || tmdb?.backdrop_path
        || tmdbRating != null
        || tmdbGenres.length > 0
        || (tmdbCastRaw && cast.length > 0)
        || (Array.isArray(tmdb?.credits?.crew) && tmdb.credits.crew.length > 0)
        || (typeof tmdb?.runtime === 'number' && tmdb.runtime > 0)
        || (Array.isArray(tmdb?.episode_run_time) && tmdb.episode_run_time.length > 0)
        || !!tmdbCert || tmdbStudios.length > 0 || tmdbNetworks.length > 0 || tmdbHasTrailer
    )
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
        certification: tmdbCert || cinemeta?.certification || null,
        studio: [...tmdbStudios, ...cinemetaStudios],
        networks: tmdbNetworks.length ? tmdbNetworks : cinemetaNetworks,
        imdbId,
        tmdbId,
        malId: (cinemeta?.malId ?? tmdb?.mal_id ?? null),
        ratings: {
            imdb: imdbRating,
            tmdb: tmdbRating,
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
        sources: { cinemeta: cinemetaContributed, tmdb: tmdbContributed },
    }
}

export function isUsableDetailBundle(data) {
    // Ids and a bare title alone are not content: an all-upstreams-down bundle
    // still carries the requested id and raw title, and treating it as usable
    // would poison the SWR cache with a name-only stub. A valid rating counts
    // as content, matching the client hasUsableDetailMeta check.
    if (!data || typeof data !== 'object') return false
    if (data.overview || data.poster || data.backdrop || (Array.isArray(data.cast) && data.cast.length > 0)) return true
    const ratings = data.ratings && typeof data.ratings === 'object' && !Array.isArray(data.ratings) ? data.ratings : null
    if (!ratings) return false
    const numeric = (value) => typeof value === 'number' && Number.isFinite(value)
        || (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)))
    const positiveNumeric = (value) => numeric(value) && Number(value) > 0
    if (numeric(ratings.imdb) || positiveNumeric(ratings.tmdb) || numeric(ratings.rottenTomatoes) || numeric(ratings.metacritic)) return true
    return !!(ratings.letterboxd && numeric(ratings.letterboxd.score))
}

let detailFetchersOverride = null
export function setMetadataDetailFetchersForTest(fetchers) { detailFetchersOverride = fetchers || null }

async function fetchJsonUpstream(url, init = {}, timeoutMs = DETAIL_UPSTREAM_TIMEOUT_MS) {
    const response = await guardedResilientFetch(url, { ...init, timeout: timeoutMs, retries: 0, maxBytes: UPSTREAM_MAX_BYTES })
    const text = await response.text()
    if (!response.ok) { const err = new Error(`upstream status ${response.status}`); err.status = response.status; throw err }
    return text ? JSON.parse(text) : null
}

// -- Multi-source reviews (SWR) ----------------------------------------------
const REVIEWS_TEXT_MAX = 4000

export function sanitizeReviewText(input) {
    if (typeof input !== 'string' || !input) return ''
    let text = input
        .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
        .replace(/<[^>]*>/g, ' ')
    text = text
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, "'")
        .replace(/&#(\d+);/g, (_, n) => { const c = Number(n); return Number.isInteger(c) && c >= 0 && c <= 0x10ffff ? String.fromCodePoint(c) : ' ' })
        .replace(/&#x([0-9a-f]+);/gi, (_, h) => { const c = parseInt(h, 16); return Number.isInteger(c) && c >= 0 && c <= 0x10ffff ? String.fromCodePoint(c) : ' ' })
    text = text
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/img\d+\([^)]*\)/gi, ' ')
        .replace(/\[([^\]]+)\]\((?:https?:|mailto:)[^)]*\)/g, '$1')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/__([^_]+)__/g, '$1')
    text = text.replace(/\s+/g, ' ').trim()
    if (text.length > REVIEWS_TEXT_MAX) {
        const cut = text.slice(0, REVIEWS_TEXT_MAX)
        const lastSpace = cut.lastIndexOf(' ')
        text = (lastSpace > REVIEWS_TEXT_MAX * 0.8 ? cut.slice(0, lastSpace) : cut).trim()
    }
    return text
}

export function httpsUrlOrNull(value) {
    if (typeof value !== 'string' || !value) return null
    try {
        const url = new URL(value)
        return url.protocol === 'https:' ? value : null
    } catch {
        return null
    }
}

function ratingOrNull(value) {
    const n = typeof value === 'number' ? value : (value != null && String(value).trim() !== '' ? Number(value) : null)
    return n != null && Number.isFinite(n) && n >= 0 && n <= 10 ? n : null
}

export function normalizeTmdbReviews(raw) {
    const results = Array.isArray(raw?.results) ? raw.results : (Array.isArray(raw) ? raw : [])
    return results.map((rv, i) => {
        let avatar = rv?.author_details?.avatar_path || null
        if (avatar && avatar.startsWith('/https')) avatar = avatar.slice(1)
        else if (avatar && avatar.startsWith('/')) avatar = `https://image.tmdb.org/t/p/w185${avatar}`
        return {
            id: `tmdb-${rv?.id ?? i}`,
            source: 'tmdb',
            author: rv?.author || rv?.author_details?.username || 'TMDB Reviewer',
            avatarUrl: httpsUrlOrNull(avatar),
            rating: ratingOrNull(rv?.author_details?.rating),
            createdAt: rv?.created_at || '',
            text: sanitizeReviewText(rv?.content || ''),
            spoiler: false,
            likes: null,
            url: httpsUrlOrNull(rv?.url),
        }
    }).filter(r => r.text)
}

export function normalizeTraktComments(raw) {
    const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.comments) ? raw.comments : [])
    return list.map((c, i) => ({
        id: `trakt-${c?.id ?? i}`,
        source: 'trakt',
        author: c?.user?.username || c?.user?.name || 'Trakt User',
        avatarUrl: httpsUrlOrNull(c?.user?.avatars?.images?.['150']?.url || c?.user?.avatar || null),
        rating: ratingOrNull(c?.rating ?? c?.user?.rating),
        createdAt: c?.created_at || '',
        text: sanitizeReviewText(c?.comment || c?.text || ''),
        spoiler: c?.spoiler === true,
        likes: typeof c?.likes === 'number' ? c.likes : null,
        url: httpsUrlOrNull(c?.url),
    })).filter(r => r.text)
}

export function normalizeMalReviews(raw) {
    const list = Array.isArray(raw?.data) ? raw.data : (Array.isArray(raw) ? raw : [])
    return list.map((r, i) => ({
        id: `mal-${r?.mal_id ?? i}`,
        source: 'mal',
        author: r?.user?.username || 'MyAnimeList User',
        avatarUrl: httpsUrlOrNull(r?.user?.images?.jpg?.image_url || null),
        rating: ratingOrNull(r?.score),
        createdAt: r?.date || '',
        text: sanitizeReviewText(r?.review || r?.text || ''),
        spoiler: r?.is_spoiler === true || (Array.isArray(r?.tags) && r.tags.some(t => String(t).toLowerCase() === 'spoiler')),
        likes: typeof r?.reactions?.overall === 'number' ? r.reactions.overall : null,
        url: httpsUrlOrNull(r?.user?.url || null),
    })).filter(r => r.text)
}


function normTitleKey(value) {
    return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
}

function jikanCandidateTitles(entry) {
    const titles = []
    if (entry?.title) titles.push(entry.title)
    if (entry?.title_english) titles.push(entry.title_english)
    if (entry?.title_japanese) titles.push(entry.title_japanese)
    if (Array.isArray(entry?.titles)) for (const t of entry.titles) if (t?.title) titles.push(t.title)
    if (Array.isArray(entry?.title_synonyms)) titles.push(...entry.title_synonyms)
    return titles
}

/** Pick a Jikan anime match for a title (exact normalized match preferred, year checked when known). */
export function pickJikanAnimeMatch(raw, title, year) {
    const list = Array.isArray(raw?.data) ? raw.data : (Array.isArray(raw) ? raw : [])
    const wanted = normTitleKey(title)
    if (!wanted || list.length === 0) return null
    const yearNum = year != null && String(year).trim() !== '' ? Number(year) : null
    let candidate = null
    for (const entry of list) {
        if (!entry?.mal_id) continue
        const exact = jikanCandidateTitles(entry).some(t => normTitleKey(t) === wanted)
        if (!exact) continue
        const entryYear = entry?.year ?? (entry?.aired?.from ? Number(String(entry.aired.from).slice(0, 4)) : null)
        if (yearNum && Number.isFinite(yearNum) && entryYear && entryYear !== yearNum) {
            candidate = candidate || entry
            continue
        }
        return entry
    }
    return candidate
}

export function normalizeAniListReviews(raw) {
    const nodes = Array.isArray(raw?.data?.Page?.reviews?.nodes) ? raw.data.Page.reviews.nodes
        : Array.isArray(raw?.data?.Page?.reviews) ? raw.data.Page.reviews
        : Array.isArray(raw?.reviews) ? raw.reviews
        : Array.isArray(raw) ? raw : []
    return nodes.map((r, i) => {
        const rawScore = r?.score ?? r?.rating
        let rating = ratingOrNull(rawScore)
        if (rating === null && typeof rawScore === 'number' && rawScore > 10 && rawScore <= 100) rating = Math.round((rawScore / 10) * 10) / 10
        const avatar = r?.user?.avatar?.large || r?.user?.avatar?.medium || null
        return {
            id: `anilist-${r?.id ?? i}`,
            source: 'anilist',
            author: r?.user?.name || 'AniList Reviewer',
            avatarUrl: httpsUrlOrNull(avatar),
            rating,
            createdAt: typeof r?.createdAt === 'number' ? new Date(r.createdAt > 1e12 ? r.createdAt : r.createdAt * 1000).toISOString() : (r?.created_at || ''),
            text: sanitizeReviewText(r?.body || r?.summary || r?.text || ''),
            spoiler: false,
            likes: typeof r?.likes === 'number' ? r.likes : null,
            url: r?.id ? `https://anilist.co/review/${r.id}` : httpsUrlOrNull(r?.url),
        }
    }).filter(r => r.text)
}

export function isAnimeReviewsHint(query) {
    const anime = query?.anime
    if (anime === '1' || anime === 'true' || anime === true) return true
    const genres = String(query?.genres || '').toLowerCase()
    return genres.split(',').map(g => g.trim()).some(g => g === 'anime' || g === 'animation')
}

export function reviewsCacheKey(type, parsed, malId) {
    const canonical = parsed?.canonical || (malId ? `mal:${malId}` : 'unknown')
    return `reviews:${normalizeDetailType(type)}:${canonical}`
}

let reviewsFetchersOverride = null
export function setMetadataReviewsFetchersForTest(fetchers) { reviewsFetchersOverride = fetchers || null }

export function traktClientId() {
    return String(process.env.TRAKT_CLIENT_ID || process.env.TRAKT_API_KEY || '').trim() || null
}

export function registerMetadataProxyRoutes(fastify, injectedFetchers = {}) {
    const fetchTmdbUpstream = (descriptor) => injectedFetchers.fetchTmdbUpstream
        ? injectedFetchers.fetchTmdbUpstream(descriptor)
        : fetchUpstream(descriptor)
    metadataCache.startCleanupJob()
    fastify.addHook('onClose', async () => { metadataCache.stopCleanupJob() })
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
        const effectiveImdbId = suppliedImdbIdFromQuery(query) || parsed.imdbId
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
            const cinemetaPromise = effectiveImdbId && fetchers.fetchCinemeta
                ? Promise.resolve().then(() => fetchers.fetchCinemeta(effectiveImdbId, type)).catch(() => null)
                : Promise.resolve(null)
            const mdbPromise = effectiveImdbId && mdbKeyRecord && fetchers.fetchMdbList
                ? Promise.resolve().then(() => fetchers.fetchMdbList(mdbKeyRecord, effectiveImdbId)).catch(() => null)
                : Promise.resolve(null)
            const tmdbPromise = (async () => {
                if (!tmdbKeyRecord || !fetchers.fetchTmdbDetails) return null
                let tmdbId = parsed.tmdbId
                if (effectiveImdbId && fetchers.findTmdb) {
                    try {
                        const found = await fetchers.findTmdb(tmdbKeyRecord, effectiveImdbId)
                        tmdbId = resolveVerifiedTmdbId(tmdbId, effectiveImdbId, found, tmdbMedia)
                    } catch { return null }
                }
                if (!tmdbId) return null
                try {
                    const details = await fetchers.fetchTmdbDetails(tmdbKeyRecord, tmdbId, tmdbMedia)
                    if (effectiveImdbId && tmdbImdbConflicts(details, effectiveImdbId)) return null
                    return details
                } catch { return null }
            })()
            const [cinemeta, tmdb, mdbList] = await Promise.all([cinemetaPromise, tmdbPromise, mdbPromise])
            const bundle = normalizeDetailBundle({
                type, cinemeta, tmdb, mdbList,
                title: typeof query.title === 'string' ? query.title : undefined,
                year: query.year,
                imdbIdInput: effectiveImdbId, tmdbIdInput: parsed.tmdbId,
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

    fastify.get('/api/metadata/reviews', {
        config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
        schema: {
            tags: ['metadata'],
            summary: 'Multi-source activity reviews (TMDB, Trakt, Jikan/MAL, AniList) backed by the shared SWR cache',
            querystring: {
                type: 'object',
                properties: {
                    type: { type: 'string', description: 'movie or series' },
                    id: { type: 'string', description: 'IMDb tt id or TMDB id' },
                    tmdbId: { type: 'string' },
                    malId: { type: 'string' },
                    title: { type: 'string' },
                    year: { type: 'string' },
                    genres: { type: 'string' },
                    anime: { type: 'string', description: 'Set to 1 when the title is anime (enables Jikan/AniList auto-resolution)' },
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
                        sources: { type: 'object', additionalProperties: true },
                        links: { type: 'object', additionalProperties: true },
                        reviews: { type: 'array', items: { type: 'object', additionalProperties: true } },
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
        const tmdbMedia = type === 'series' ? 'tv' : 'movie'
        const parsed = parseMetadataDetailId(query.id || query.imdbId || (query.tmdbId ? `tmdb:${query.tmdbId}` : ''))
        const malIdRaw = query.malId != null && String(query.malId).trim() !== '' ? Number(query.malId) : null
        const malId = malIdRaw != null && Number.isSafeInteger(malIdRaw) && malIdRaw > 0 ? malIdRaw : null
        if (!parsed.canonical && !malId) { reply.status(400); return { error: 'Missing id' } }
        const cacheKey = reviewsCacheKey(type, parsed, malId)
        const forceFresh = query.fresh === '1' || query.fresh === 'true' || query.fresh === true
        const imdbId = suppliedImdbIdFromQuery(query) || parsed.imdbId
        const links = {
            letterboxd: imdbId ? `https://letterboxd.com/imdb/${imdbId}` : null,
            reddit: `https://www.reddit.com/search/?q=${encodeURIComponent(`${typeof query.title === 'string' ? query.title : ''}`.trim())}`,
        }

        const buildReviews = async () => {
            let tmdbKeyRecord = null
            try { tmdbKeyRecord = await loadUserKey(authUser, 'tmdb', binding) } catch { tmdbKeyRecord = null }
            let traktKeyRecord = null
            try { traktKeyRecord = await loadUserKey(authUser, 'trakt', binding) } catch { traktKeyRecord = null }
            const headerTraktId = String(request.headers['x-trakt-client-id'] || request.headers['trakt-api-key'] || '').trim() || null
            const clientId = traktKeyRecord?.key || headerTraktId || traktClientId()
            const headerTmdbKey = String(request.headers['x-tmdb-api-key'] || '').trim() || null
            if (!tmdbKeyRecord && headerTmdbKey) tmdbKeyRecord = { key: headerTmdbKey, format: headerTmdbKey.startsWith('eyJ') ? 'v4' : 'v3', source: 'header' }
            const fetchers = reviewsFetchersOverride || {
                fetchTmdbReviews: async (keyRecord, tmdbId, mediaType) => {
                    const req = buildTmdbRequest([mediaType, String(tmdbId), 'reviews'], '', keyRecord.key, keyRecord.format)
                    const response = await guardedResilientFetch(req.url, { ...req.init, timeout: 6_000, retries: 0, maxBytes: UPSTREAM_MAX_BYTES })
                    const text = await response.text()
                    if (!response.ok) { const err = new Error(`upstream status ${response.status}`); err.status = response.status; throw err }
                    return text ? JSON.parse(text) : null
                },
                findTmdb: async (keyRecord, imdbIdValue) => {
                    const req = buildTmdbRequest(['find', imdbIdValue], 'external_source=imdb_id', keyRecord.key, keyRecord.format)
                    const text = await fetchUpstream(req)
                    return JSON.parse(text)
                },
                fetchTraktComments: async (clientIdValue, imdbIdValue, mediaType) => {
                    const segment = mediaType === 'tv' ? 'shows' : 'movies'
                    const url = `https://api.trakt.tv/${segment}/${encodeURIComponent(imdbIdValue)}/comments/likes?limit=10`
                    const response = await guardedResilientFetch(url, {
                        headers: { 'Content-Type': 'application/json', 'trakt-api-version': '2', 'trakt-api-key': clientIdValue, 'User-Agent': APP_USER_AGENT },
                        timeout: 6_000, retries: 0, maxBytes: UPSTREAM_MAX_BYTES,
                    })
                    const text = await response.text()
                    if (!response.ok) { const err = new Error(`upstream status ${response.status}`); err.status = response.status; throw err }
                    return text ? JSON.parse(text) : null
                },
                fetchMalReviews: async (malIdValue) => {
                    const url = `https://api.jikan.moe/v4/anime/${malIdValue}/reviews?preliminary=false&spoilers=true`
                    return fetchJsonUpstream(url, { headers: { Accept: 'application/json', 'User-Agent': APP_USER_AGENT } }, 6_000)
                },
                searchMalAnime: async (titleValue) => {
                    const url = `https://api.jikan.moe/v4/anime?q=${encodeURIComponent(titleValue)}&limit=3`
                    return fetchJsonUpstream(url, { headers: { Accept: 'application/json', 'User-Agent': APP_USER_AGENT } }, 8_000)
                },
                fetchAniListReviews: async (titleValue, yearValue) => {
                    const gql = async (query, variables) => {
                        const response = await guardedResilientFetch('https://graphql.anilist.co', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                            body: JSON.stringify({ query, variables }),
                            timeout: 5_000, retries: 0, maxBytes: UPSTREAM_MAX_BYTES,
                        })
                        const rtext = await response.text()
                        if (!response.ok) { const err = new Error(`upstream status ${response.status}`); err.status = response.status; throw err }
                        return rtext ? JSON.parse(rtext) : null
                    }
                    const media = await gql('query ($search: String, $seasonYear: Int) { Media(search: $search, type: ANIME, seasonYear: $seasonYear) { id title { romaji english native } seasonYear } }', { search: titleValue, seasonYear: yearValue ? Number(yearValue) : undefined })
                    const mediaId = media?.data?.Media?.id
                    if (!mediaId) return null
                    return gql('query ($mediaId: Int) { Page(perPage: 10) { reviews(mediaId: $mediaId, sort: RATING_DESC) { id summary body score rating createdAt user { name avatar { large } } } } }', { mediaId })
                },
            }
            const runSource = async (fn) => {
                try {
                    const raw = await fn()
                    if (raw === null || raw === undefined || raw === 'skipped') return { status: 'skipped', raw: null }
                    return { status: 'ok', raw }
                } catch {
                    return { status: 'error', raw: null }
                }
            }
            const tmdbPromise = runSource(async () => {
                if (!tmdbKeyRecord) return 'skipped'
                const callerTmdbId = parsed.tmdbId || (query.tmdbId ? Number(query.tmdbId) : null)
                let tmdbId = callerTmdbId
                if (imdbId) {
                    // The TMDB reviews payload carries no external IMDb id, so the
                    // conflict check below cannot catch a mismatched caller id.
                    // Always verify through the IMDb find in the requested bucket
                    // and never trust an unverified caller-supplied TMDB id.
                    if (!fetchers.findTmdb) return 'skipped'
                    const found = await fetchers.findTmdb(tmdbKeyRecord, imdbId)
                    tmdbId = resolveVerifiedTmdbId(callerTmdbId, imdbId, found, tmdbMedia)
                }
                if (!tmdbId) return 'skipped'
                const reviews = await fetchers.fetchTmdbReviews(tmdbKeyRecord, tmdbId, tmdbMedia)
                if (imdbId && tmdbImdbConflicts(reviews, imdbId)) return 'skipped'
                return reviews
            })
            const traktPromise = runSource(async () => {
                if (!clientId || !imdbId) return 'skipped'
                return fetchers.fetchTraktComments(clientId, imdbId, tmdbMedia)
            })
            const animeHint = isAnimeReviewsHint(query)
            const reviewTitle = typeof query.title === 'string' ? query.title.trim() : ''
            const reviewYear = query.year != null && String(query.year).trim() !== '' ? query.year : undefined
            const malPromise = runSource(async () => {
                let resolvedMalId = malId
                if (!resolvedMalId && reviewTitle && fetchers.searchMalAnime) {
                    const found = await fetchers.searchMalAnime(reviewTitle)
                    const match = pickJikanAnimeMatch(found, reviewTitle, reviewYear)
                    if (match?.mal_id) resolvedMalId = match.mal_id
                }
                if (!resolvedMalId) return 'skipped'
                return fetchers.fetchMalReviews(resolvedMalId)
            })
            const anilistPromise = runSource(async () => {
                if (!reviewTitle || !fetchers.fetchAniListReviews) return 'skipped'
                if (!animeHint && !(query.genres != null && String(query.genres).trim() !== '')) {
                    // Title fallback: still try AniList for series titles; the search itself is exact-title scoped to anime.
                    if (type !== 'series') return 'skipped'
                }
                return fetchers.fetchAniListReviews(reviewTitle, reviewYear)
            })
            const [tmdbRes, traktRes, malRes, anilistRes] = await Promise.all([tmdbPromise, traktPromise, malPromise, anilistPromise])
            const reviews = [
                ...normalizeTmdbReviews(tmdbRes.raw),
                ...normalizeTraktComments(traktRes.raw),
                ...normalizeMalReviews(malRes.raw),
                ...normalizeAniListReviews(anilistRes.raw),
            ]
            const sources = { tmdb: tmdbRes.status, trakt: traktRes.status, mal: malRes.status, anilist: anilistRes.status }
            if (Object.values(sources).every(s => s !== 'ok')) throw new Error('all review sources unavailable')
            return { sources, links, reviews }
        }
        const refresh = async () => {
            const bundle = await buildReviews()
            await setCached(cacheKey, 'reviews', bundle, { freshTtlMs: REVIEWS_FRESH_TTL_MS, staleTtlMs: REVIEWS_STALE_TTL_MS })
            return bundle
        }
        const serve = (bundle, cached, stale, extra = {}) => ({
            ok: true, cached, stale, ...extra,
            sources: bundle.sources || { tmdb: 'skipped', trakt: 'skipped', mal: 'skipped', anilist: 'skipped' },
            links: bundle.links || links,
            reviews: Array.isArray(bundle.reviews) ? bundle.reviews : [],
        })

        const cached = await getCached(cacheKey)
        if (!forceFresh && cached.status === 'fresh') return serve(cached.payload, 'fresh', false)
        if (!forceFresh && cached.status === 'stale') {
            refreshInBackground(cacheKey, refresh)
            return serve(cached.payload, 'stale', true)
        }
        try {
            const bundle = await runCoalesced(cacheKey, refresh)
            return serve(bundle, cached.status === 'miss' ? 'miss' : cached.status, false)
        } catch {
            const fallback = await peekCached(cacheKey)
            if (fallback && fallback.payload && Array.isArray(fallback.payload.reviews)) {
                return serve(fallback.payload, 'stale', true, { refreshFailed: true })
            }
            reply.status(502)
            return { ok: false, error: 'Reviews unavailable' }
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
        if (peeked && !metadataProxyFreshBypass(fresh, classification.kind, peeked.value)) {
            if (isMetadataProxyNotFound(peeked.value)) { reply.status(404); return { error: 'upstream status 404' } }
            return (peeked.value !== undefined) ? peeked.value : null
        }

        const requestDescriptor = buildTmdbRequest(pathParts, sortedQuery, keyRecord.key, keyRecord.format)

        const bypass = fresh ? value => metadataProxyFreshBypass(fresh, classification.kind, value) : null
        const options = classification.kind === 'find'
            ? { ttl: classification.ttl, ttlFromValue: findTtlFromValue, ...(bypass ? { bypass } : {}) }
            : { ttl: classification.ttl, staleOnError: (err) => err?.status !== 404, ...(bypass ? { bypass } : {}) }

        let result
        try {
            result = await metadataCache.get(cacheKey, () => fetchTmdbUpstream(requestDescriptor), options)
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

        if (result && isMetadataProxyNotFound(result.value)) { reply.status(404); return { error: 'upstream status 404' } }
        return (result && result.value !== undefined) ? result.value : null
    }))

    fastify.post('/api/metadata/test', {
        config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
        schema: {
            tags: ['metadata'],
            summary: 'Test a stored (or unsaved) provider API key',
            body: {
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

        const body = request.body && typeof request.body === 'object' ? request.body : {}
        const provider = (typeof body.provider === 'string' && body.provider ? body.provider : 'tmdb').toLowerCase()

        let keyRecord
        const unsavedKey = typeof body.key === 'string' && body.key.trim() ? body.key.trim() : null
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
                const socket = request.socket
                const onClose = () => controller.abort()
                if (socket && !socket.destroyed && typeof socket.once === 'function') {
                    socket.once('close', onClose)
                }
                try {
                    const response = await guardedResilientFetch(url, {
                        headers: {
                            Authorization: `Bearer ${keyRecord.key}`,
                            Accept: 'application/json',
                            'User-Agent': APP_USER_AGENT,
                        },
                        signal: controller.signal,
                        timeout: UPSTREAM_TIMEOUT_MS,
                        retries: UPSTREAM_RETRIES,
                        maxBytes: UPSTREAM_MAX_BYTES,
                    })
                    const text = await response.text()
                    if (response.status === 499) throw Object.assign(new Error('Client closed request'), { name: 'AbortError' })
                    if (!response.ok) throw makeUpstreamError('PMDB', response.status)
                    return text
                } finally {
                    socket?.off?.('close', onClose)
                }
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

        const controller = new AbortController()
        const timeout = setTimeout(() => controller.abort(), 15000)
        const socket = request.socket
        const onClose = () => controller.abort()
        if (socket && !socket.destroyed && typeof socket.once === 'function') {
            socket.once('close', onClose)
        }
        try {
            const fetchOptions = {
                method,
                headers: {
                    Authorization: `Bearer ${keyRecord.key}`,
                    Accept: 'application/json',
                    'User-Agent': APP_USER_AGENT,
                },
                signal: controller.signal,
                maxBytes: UPSTREAM_MAX_BYTES,
            }
            if (method !== 'DELETE' && request.body !== undefined && request.body !== null) {
                fetchOptions.headers['Content-Type'] = 'application/json'
                fetchOptions.body = typeof request.body === 'string' ? request.body : JSON.stringify(request.body)
                fetchOptions.headers['Content-Length'] = String(Buffer.byteLength(fetchOptions.body))
            }
            const response = await guardedWebFetch(url, fetchOptions)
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
        } finally {
            clearTimeout(timeout)
            socket?.off?.('close', onClose)
        }
    }

    fastify.post('/api/metadata/pmdb/*', {
        bodyLimit: 1024 * 16,
        config: { rateLimit: RATE_LIMIT_PMDB },
    }, async (request, reply) => pmdbMutate(request, reply, 'POST'))

    fastify.delete('/api/metadata/pmdb/*', {
        bodyLimit: 1024 * 16,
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
            queryParts.push(`apikey=${encodeURIComponent(keyRecord.key)}`)
            url = `${MDBLIST_BASE}/?${queryParts.join('&')}`
        } else {
            const cleanPath = pathParts.map(encodeURIComponent).join('/')
            queryParts.push(`apikey=${encodeURIComponent(keyRecord.key)}`)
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
                    maxBytes: UPSTREAM_MAX_BYTES,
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
                    maxBytes: UPSTREAM_MAX_BYTES,
                })
                const text = await response.text()
                if (!response.ok) throw makeUpstreamError('TVDB', response.status)
                return text
            }, AUX_CACHE_TTL_DEFAULT, { id: authUser, password: binding })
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
        const url = `${FANART_BASE}/${cleanPath}?api_key=${encodeURIComponent(keyRecord.key)}`

        try {
            const { value, hit } = await auxMetadataGet('fanart', JSON.stringify(['fanart', String(authUser), cleanPath, credentialFingerprint(keyRecord.key)]), async () => {
                const response = await guardedResilientFetch(url, {
                    headers: { Accept: 'application/json', 'User-Agent': APP_USER_AGENT },
                    timeout: UPSTREAM_TIMEOUT_MS,
                    retries: UPSTREAM_RETRIES,
                    maxBytes: UPSTREAM_MAX_BYTES,
                })
                const text = await response.text()
                if (!response.ok) throw makeUpstreamError('Fanart', response.status)
                return text
            }, AUX_CACHE_TTL_DEFAULT, { id: authUser, password: binding })
            reply.header('Content-Type', 'application/json')
            if (hit) reply.header('X-Cache', 'HIT')
            return value
        } catch (err) {
            const status = err?.status || (err?.name === 'AbortError' ? 504 : 502)
            reply.status(status)
            return { error: `Fanart upstream error (${status})` }
        }
    })

    // ── AUDIENCE REVIEWS & COMMENTS GREGATOR ENDPOINT ──────────────────────
    fastify.get('/api/metadata/comments', {
        config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    }, async (request, reply) => {
        const authUser = await verifyAuth(request)
        const binding = authUser ? await workspaceBinding(authUser) : null
        if (binding === null) {
            reply.status(401); return { error: 'Unauthorized' }
        }

        const commentsQuery = request.query || {}
        const type = commentsQuery.type
        const imdbId = suppliedImdbIdFromQuery(commentsQuery)
            || (typeof commentsQuery.imdbId === 'string' && commentsQuery.imdbId.trim() ? commentsQuery.imdbId.trim() : null)
        const idParsed = parseMetadataDetailId(typeof commentsQuery.id === 'string' ? commentsQuery.id : '')
        const tmdbId = commentsQuery.tmdbId || (idParsed.tmdbId ? String(idParsed.tmdbId) : null)
        if (!imdbId && !tmdbId) return []

        let tmdbKeyRecord = null
        if (authUser) {
            try { tmdbKeyRecord = await loadUserKey(authUser, 'tmdb', binding) } catch {}
        }

        const tmdbCredential = tmdbKeyRecord ? tmdbKeyRecord.key : ''
        const cacheKey = `comments:${imdbId || tmdbId}:${type || 'movie'}:cred=${credentialFingerprint(tmdbCredential)}`

        const buildComments = async () => {
            const comments = []
            let failed = false
            const targetTmdbId = tmdbId || (imdbId && typeof imdbId === 'string' && !extractImdbId(imdbId) ? imdbId : null)
            let tmdbNumericId = targetTmdbId

            if (tmdbKeyRecord && imdbId && extractImdbId(imdbId)) {
                // Reviews payloads carry no external IMDb id to conflict-check, so
                // a caller-supplied TMDB id beside an IMDb id must be verified
                // through the find lookup in the requested bucket, never trusted.
                try {
                    const findReq = buildTmdbRequest(['find', imdbId], 'external_source=imdb_id', tmdbKeyRecord.key, tmdbKeyRecord.format)
                    const findResult = await metadataCache.get(
                        buildCacheKey('tmdb', ['find', imdbId], 'external_source=imdb_id', tmdbCredential),
                        () => fetchTmdbUpstream(findReq),
                        { ttl: DEFAULT_TTL_FIND_MS, ttlFromValue: findTtlFromValue }
                    )
                    const findData = findResult.value
                    const findMedia = (type === 'series' || type === 'anime' || type === 'tv') ? 'tv' : 'movie'
                    tmdbNumericId = resolveVerifiedTmdbId(tmdbNumericId, imdbId, findData, findMedia)
                } catch (err) { failed = true; tmdbNumericId = null }
            }

            if (tmdbNumericId && tmdbKeyRecord) {
                try {
                    const tmdbType = (type === 'series' || type === 'anime' || type === 'tv') ? 'tv' : 'movie'
                    const reviewsReq = buildTmdbRequest([tmdbType, String(tmdbNumericId), 'reviews'], '', tmdbKeyRecord.key, tmdbKeyRecord.format)
                    const reviewsResult = await metadataCache.get(
                        buildCacheKey('tmdb', [tmdbType, String(tmdbNumericId), 'reviews'], '', tmdbCredential),
                        () => fetchTmdbUpstream(reviewsReq),
                        { ttl: DEFAULT_TTL_DETAILS_MS }
                    )
                    const tmdbData = reviewsResult.value
                    if (imdbId && extractImdbId(imdbId) && tmdbImdbConflicts(tmdbData, imdbId)) {
                        // Wrong-title payload for this IMDb id: discard instead of caching under it.
                    } else if (Array.isArray(tmdbData.results)) {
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
                } catch (err) { failed = true }
            }

            if (failed && comments.length === 0) throw new Error('comments upstream failed')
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
