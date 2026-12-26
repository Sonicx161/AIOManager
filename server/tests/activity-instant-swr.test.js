process.env.ENCRYPTION_KEY = 'test-encryption-key-32bytes-long!!'

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { stripTypeScriptTypes } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { setupTestEnv, cleanupTestEnv, encryptForTest } from './helpers.js'
import db from '../db.js'
import {
    registerMetadataProxyRoutes,
    setMetadataDetailFetchersForTest,
    setMetadataReviewsFetchersForTest,
    sanitizeReviewText,
    normalizeDetailBundle,
    normalizeAniListReviews,
    pickJikanAnimeMatch,
} from '../routes/metadata-proxy.js'
import { createMetadataSwrCache } from '../lib/metadata-swr-cache.js'
import { hashSyncPassword } from '../lib/sync-password.js'
import { setCachedAuth, passwordCacheKey } from '../state.js'

const USER = 'activity-swr-user'
const PW = 'activity-swr-password'
const TMDB_KEY = 'b'.repeat(32)
const headers = { 'x-sync-user': USER, 'x-sync-password': PW }

const testsDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.join(testsDir, '..', '..')
let tsDir = null
let app = null
let detailCacheMod = null
let prefetchMod = null
let reviewsMod = null

function loadStripped(relPath, name, transforms = []) {
    let src = fs.readFileSync(path.join(repoRoot, relPath), 'utf8')
    for (const [from, to] of transforms) src = src.split(from).join(to)
    const js = stripTypeScriptTypes(src, { mode: 'strip' })
    const out = path.join(tsDir, name)
    fs.writeFileSync(out, js)
    return import(pathToFileURL(out).href)
}

const goodCinemeta = {
    id: 'tt15239678', type: 'movie', name: 'Dune: Part Two', description: 'Paul unites.',
    poster: 'https://cinemeta.example/poster.jpg', background: 'https://cinemeta.example/bg.jpg',
    genre: 'Sci-Fi, Adventure', imdbRating: '8.5', year: '2024',
}
const goodTmdbMovie = {
    id: 693134, title: 'Dune: Part Two', overview: 'Paul unites with Chani.',
    release_date: '2024-03-01', runtime: 166, vote_average: 8.2,
    poster_path: '/poster.jpg', backdrop_path: '/bg.jpg',
    genres: [{ name: 'Sci-Fi' }],
    production_companies: [{ name: 'Legendary' }],
    imdb_id: 'tt15239678',
    videos: { results: [
        { key: 'teaser1', name: 'Teaser', site: 'YouTube', type: 'Teaser', official: false },
        { key: 'official-trailer', name: 'Official Trailer', site: 'YouTube', type: 'Trailer', official: true },
    ] },
    credits: {
        cast: [{ id: 1, name: 'Timothee Chalamet', character: 'Paul', profile_path: '/tim.jpg' }],
        crew: [{ name: 'Denis Villeneuve', job: 'Director' }],
    },
    release_dates: { results: [{ iso_3166_1: 'US', release_dates: [{ certification: 'PG-13' }] }] },
}
const goodMdb = { ratings: [
    { source: 'tomatoes', value: 92 },
    { source: 'metacritic', value: 79 },
    { source: 'letterboxd', value: 4.2, votes: 12345 },
] }

function installDetailFetchers(overrides = {}) {
    setMetadataDetailFetchersForTest({
        fetchCinemeta: async () => goodCinemeta,
        findTmdb: async () => ({ movie_results: [{ id: 693134 }], tv_results: [] }),
        fetchTmdbDetails: async () => goodTmdbMovie,
        fetchMdbList: async () => goodMdb,
        ...overrides,
    })
}

before(async () => {
    tsDir = fs.mkdtempSync(path.join(testsDir, '.activity-swr-ts-'))
    detailCacheMod = await loadStripped('src/lib/activity-detail-cache.ts', 'activity-detail-cache.mjs')
    prefetchMod = await loadStripped('src/lib/activity-detail-prefetch.ts', 'activity-detail-prefetch.mjs', [
        ["import {\n    buildActivityDetailKey,\n    getActivityDetailCached,\n    getDetailFromCache,\n    isUsableCachedDetail,\n    putDetailToCache,\n    type CachedActivityDetail,\n} from './activity-detail-cache.ts'",
         `import { buildActivityDetailKey, getActivityDetailCached, getDetailFromCache, isUsableCachedDetail, putDetailToCache } from ${JSON.stringify(pathToFileURL(path.join(tsDir, 'activity-detail-cache.mjs')).href)}`],
        ["import { authedFetch } from '@/api/metadata/adapters/shared-fetch'",
         "const authedFetch = async () => { throw new Error('offline in tests') }"],
    ])
    // The prefetch module imports the cache by relative TS path; rewrite that specifier too.
    reviewsMod = await loadStripped('src/lib/activity-reviews.ts', 'activity-reviews.mjs', [
        ["import { authedFetch } from '@/api/metadata/adapters/shared-fetch'",
         "const authedFetch = async () => { throw new Error('offline in tests') }"],
    ])

    app = await setupTestEnv()
    const rateLimit = (await import('@fastify/rate-limit')).default
    await app.register(rateLimit, { global: false })
    registerMetadataProxyRoutes(app)
    const hashed = await hashSyncPassword(PW)
    await db.run('INSERT INTO kv_store (key, value, password, updated_at) VALUES ($1, $2, $3, $4)', [USER, '{}', hashed, Date.now()])
    setCachedAuth(passwordCacheKey(USER), PW, hashed)
    await db.run(
        'INSERT INTO metadata_keys (user_id, provider, encrypted_key, key_format, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6)',
        [USER, 'tmdb', encryptForTest(TMDB_KEY), 'v3', 1, 1],
    )
    await db.run(
        'INSERT INTO metadata_keys (user_id, provider, encrypted_key, key_format, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6)',
        [USER, 'mdblist', encryptForTest('mdb-secret-key'), 'generic', 1, 1],
    )
    process.env.TRAKT_CLIENT_ID = 'test-trakt-client'
    await app.ready()
})

after(async () => {
    setMetadataDetailFetchersForTest(null)
    setMetadataReviewsFetchersForTest(null)
    delete process.env.TRAKT_CLIENT_ID
    await app?.close().catch(() => {})
    cleanupTestEnv()
    if (tsDir) { try { fs.rmSync(tsDir, { recursive: true, force: true }) } catch { /* best effort */ } }
})

test('SQLite/PG SWR cache: miss -> fresh -> stale, empty never overwrites, LRU cap', async () => {
    const cache = createMetadataSwrCache(db, { maxRows: 3 })
    const key = 'detail:movie:tt0000001'
    const t0 = 1_700_000_000_000
    assert.equal((await cache.getCached(key, t0)).status, 'miss')
    await cache.setCached(key, 'detail', { title: 'First' }, { freshTtlMs: 1000, staleTtlMs: 10_000, at: t0 })
    const fresh = await cache.getCached(key, t0 + 100)
    assert.equal(fresh.status, 'fresh')
    assert.equal(fresh.payload.title, 'First')
    const stale = await cache.getCached(key, t0 + 5000)
    assert.equal(stale.status, 'stale')
    assert.equal(stale.payload.title, 'First')
    // Empty/error payloads must not overwrite a good entry.
    assert.equal(await cache.setCached(key, 'detail', null, { at: t0 + 6000 }), false)
    assert.equal(await cache.setCached(key, 'detail', { error: 'boom' }, { at: t0 + 6000 }), false)
    assert.equal(await cache.setCached(key, 'detail', {}, { at: t0 + 6000 }), false)
    assert.equal((await cache.getCached(key, t0 + 6000)).payload.title, 'First')
    // Past stale_until is a miss.
    assert.equal((await cache.getCached(key, t0 + 20_000)).status, 'miss')
    // LRU cap at 3 rows.
    for (let i = 0; i < 5; i++) {
        await cache.setCached(`detail:movie:tt000010${i}`, 'detail', { title: `Item ${i}` }, { freshTtlMs: 60_000, staleTtlMs: 600_000, at: t0 + 30_000 + i * 1000 })
    }
    const row = await db.get('SELECT COUNT(*) AS c FROM metadata_detail_cache')
    assert.ok(Number(row.c) <= 3, `expected <=3 rows after LRU prune, got ${row.c}`)
})

test('detail normalization picks official trailer, Letterboxd score/votes, next episode', () => {
    const seriesTmdb = {
        ...goodTmdbMovie, id: 999, name: 'Example Series', title: undefined, first_air_date: '2024-01-01',
        next_episode_to_air: { season_number: 2, episode_number: 3, name: 'Next One', air_date: '2026-01-02' },
        release_date: undefined,
    }
    const bundle = normalizeDetailBundle({
        type: 'series', cinemeta: { ...goodCinemeta, id: 'tt7441658', name: 'Example Series', type: 'series' },
        tmdb: seriesTmdb, mdbList: goodMdb, imdbIdInput: 'tt7441658', tmdbIdInput: 999,
    })
    assert.equal(bundle.trailer.key, 'official-trailer')
    assert.equal(bundle.trailer.url, 'https://www.youtube.com/watch?v=official-trailer')
    assert.deepEqual(bundle.ratings.letterboxd, { score: 4.2, votes: 12345 })
    assert.equal(bundle.ratings.rottenTomatoes, 92)
    assert.equal(bundle.ratings.metacritic, 79)
    assert.deepEqual(bundle.nextEpisode, { season: 2, episode: 3, name: 'Next One', airDate: '2026-01-02' })
    assert.equal(bundle.externalLinks.letterboxd, 'https://letterboxd.com/imdb/tt7441658')
    assert.equal(bundle.cast[0].name, 'Timothee Chalamet')
    assert.ok(bundle.directors.includes('Denis Villeneuve'))
})

test('GET /api/metadata/detail aggregates upstreams and caches fresh', async () => {
    installDetailFetchers()
    const res = await app.inject({ method: 'GET', url: '/api/metadata/detail?type=movie&id=tt15239678', headers })
    assert.equal(res.statusCode, 200, res.body)
    const body = res.json()
    assert.equal(body.ok, true)
    assert.equal(body.data.title, 'Dune: Part Two')
    assert.equal(body.data.ratings.letterboxd.score, 4.2)
    assert.equal(body.data.trailer.key, 'official-trailer')
    const cachedRes = await app.inject({ method: 'GET', url: '/api/metadata/detail?type=movie&id=tt15239678', headers })
    assert.equal(cachedRes.json().cached, 'fresh')
    assert.equal(cachedRes.json().stale, false)
})

test('detail fresh=1 failure preserves stale payload with refreshFailed', async () => {
    installDetailFetchers({
        fetchCinemeta: async () => { throw new Error('down') },
        findTmdb: async () => { throw new Error('down') },
        fetchTmdbDetails: async () => { throw new Error('down') },
        fetchMdbList: async () => { throw new Error('down') },
    })
    const res = await app.inject({ method: 'GET', url: '/api/metadata/detail?type=movie&id=tt15239678&fresh=1', headers })
    assert.equal(res.statusCode, 200, res.body)
    const body = res.json()
    assert.equal(body.stale, true)
    assert.equal(body.refreshFailed, true)
    assert.equal(body.data.title, 'Dune: Part Two')
})

test('detail stale hit serves immediately and background-refreshes', async () => {
    const cache = createMetadataSwrCache(db)
    const key = 'detail:movie:tt15239678'
    const row = await db.get('SELECT expires_at FROM metadata_detail_cache WHERE cache_key = $1', [key])
    assert.ok(row, 'detail row should exist')
    await db.run('UPDATE metadata_detail_cache SET expires_at = $1 WHERE cache_key = $2', [Date.now() - 1000, key])
    installDetailFetchers({
        fetchTmdbDetails: async () => ({ ...goodTmdbMovie, title: 'Refreshed Title' }),
    })
    const res = await app.inject({ method: 'GET', url: '/api/metadata/detail?type=movie&id=tt15239678', headers })
    const body = res.json()
    assert.equal(body.cached, 'stale')
    assert.equal(body.data.title, 'Dune: Part Two')
    // Poll until the background refresh lands.
    let next = null
    for (let i = 0; i < 100; i++) {
        next = await cache.getCached(key)
        if (next.payload?.title === 'Refreshed Title') break
        await new Promise(r => setTimeout(r, 10))
    }
    assert.equal(next?.payload?.title, 'Refreshed Title')
})

test('reviews sanitize strips HTML/script and decodes entities', () => {
    const out = sanitizeReviewText('<p>Great &amp; bold</p><script>alert(1)</script>  movie&#33;')
    assert.equal(out, 'Great & bold movie!')
    assert.ok(!out.includes('<'))
    const long = sanitizeReviewText('word '.repeat(2000))
    assert.ok(long.length <= 4000)
})

test('GET /api/metadata/reviews aggregates TMDB+Trakt and tolerates Jikan 429', async () => {
    setMetadataReviewsFetchersForTest({
        findTmdb: async () => ({ movie_results: [{ id: 693134 }] }),
        fetchTmdbReviews: async () => ({ results: [{
            id: 'r1', author: 'TMDB Fan', created_at: '2024-01-01T00:00:00Z',
            url: 'https://www.themoviedb.org/review/r1',
            author_details: { rating: 8, avatar_path: '/abc.jpg' },
            content: '<b>Loved</b> it <script>evil()</script>every minute.',
        }] }),
        fetchTraktComments: async () => ([{
            id: 42, comment: 'Trakt take', spoiler: true, likes: 7,
            created_at: '2024-02-01T00:00:00Z', url: 'https://trakt.tv/comments/42',
            user: { username: 'cinephile' },
        }]),
        fetchMalReviews: async () => { const e = new Error('upstream status 429'); e.status = 429; throw e },
    })
    const res = await app.inject({ method: 'GET', url: '/api/metadata/reviews?type=movie&id=tt15239678&malId=12345', headers })
    assert.equal(res.statusCode, 200, res.body)
    const body = res.json()
    assert.equal(body.ok, true)
    assert.equal(body.sources.tmdb, 'ok')
    assert.equal(body.sources.trakt, 'ok')
    assert.equal(body.sources.mal, 'error')
    assert.equal(body.reviews.length, 2)
    const tmdb = body.reviews.find(r => r.source === 'tmdb')
    assert.equal(tmdb.text, 'Loved it every minute.')
    assert.equal(tmdb.rating, 8)
    assert.equal(tmdb.avatarUrl, 'https://image.tmdb.org/t/p/w185/abc.jpg')
    const trakt = body.reviews.find(r => r.source === 'trakt')
    assert.equal(trakt.spoiler, true)
    assert.equal(trakt.likes, 7)
    assert.equal(body.links.letterboxd, 'https://letterboxd.com/imdb/tt15239678')
})

test('reviews with Trakt unconfigured still returns TMDB cleanly', async () => {
    const prev = process.env.TRAKT_CLIENT_ID
    delete process.env.TRAKT_CLIENT_ID
    try {
        setMetadataReviewsFetchersForTest({
            findTmdb: async () => ({ movie_results: [{ id: 111 }] }),
            fetchTmdbReviews: async () => ({ results: [{ id: 'x1', author: 'A', content: 'Plain text review', url: 'http://insecure.example/r' }] }),
            fetchTraktComments: async () => { throw new Error('should not be called') },
            fetchMalReviews: async () => { throw new Error('should not be called') },
        })
        const res = await app.inject({ method: 'GET', url: '/api/metadata/reviews?type=movie&id=tt9999999', headers })
        assert.equal(res.statusCode, 200, res.body)
        const body = res.json()
        // Stale cache from the previous test uses a different id, so this is a fresh aggregate.
        assert.equal(body.sources.trakt, 'skipped')
        assert.equal(body.sources.mal, 'skipped')
        assert.equal(body.sources.tmdb, 'ok')
        assert.equal(body.reviews[0].url, null)
    } finally {
        process.env.TRAKT_CLIENT_ID = prev
    }
})


test('AniList review normalization scales score and sanitizes text', () => {
    const out = normalizeAniListReviews({ data: { Page: { reviews: { nodes: [{
        id: 99, summary: 'Short take', body: '<p>Deep &amp; moving</p><script>x()</script> __bold__ story img220(https://img.example/x.jpg) [link](https://example.com) ![pic](https://img.example/p.jpg)', score: 85, rating: 5, createdAt: 1700000000,
        user: { name: 'ani_fan', avatar: { large: 'https://cdn.example/a.png' } },
    }] } } } })
    assert.equal(out.length, 1)
    assert.equal(out[0].source, 'anilist')
    assert.equal(out[0].text, 'Deep & moving bold story link pic')
    assert.equal(out[0].rating, 8.5)
    assert.equal(out[0].author, 'ani_fan')
    assert.equal(out[0].url, 'https://anilist.co/review/99')
})

test('Jikan auto-title resolution picks exact title match and feeds MAL reviews', async () => {
    const picked = pickJikanAnimeMatch({ data: [
        { mal_id: 1, title: 'Other Show', year: 2024 },
        { mal_id: 5114, title: 'Fullmetal Alchemist: Brotherhood', title_english: 'Fullmetal Alchemist: Brotherhood', year: 2009 },
    ] }, 'Fullmetal Alchemist: Brotherhood', 2009)
    assert.equal(picked.mal_id, 5114)

    let malIdSeen = null
    setMetadataReviewsFetchersForTest({
        findTmdb: async () => ({ tv_results: [{ id: 31911 }] }),
        fetchTmdbReviews: async () => ({ results: [] }),
        fetchTraktComments: async () => [],
        searchMalAnime: async () => ({ data: [{ mal_id: 5114, title: 'Fullmetal Alchemist: Brotherhood', year: 2009 }] }),
        fetchMalReviews: async (id) => { malIdSeen = id; return { data: [{ mal_id: 7, review: 'Masterpiece', score: 10, user: { username: 'mal_user' } }] } },
        fetchAniListReviews: async () => ({ data: { Page: { reviews: { nodes: [] } } } }),
    })
    const res = await app.inject({ method: 'GET', url: '/api/metadata/reviews?type=series&id=tt0908528&title=Fullmetal%20Alchemist%3A%20Brotherhood&year=2009&anime=1', headers })
    assert.equal(res.statusCode, 200, res.body)
    const body = res.json()
    assert.equal(malIdSeen, 5114)
    assert.equal(body.sources.mal, 'ok')
    assert.ok(body.reviews.some(r => r.source === 'mal' && r.text === 'Masterpiece'))
})

test('TMDB find fallback resolves tmdbId from imdbId when tmdbId omitted', async () => {
    let tmdbIdSeen = null
    setMetadataReviewsFetchersForTest({
        findTmdb: async () => ({ movie_results: [{ id: 693134 }] }),
        fetchTmdbReviews: async (keyRecord, tmdbId) => { tmdbIdSeen = tmdbId; return { results: [{ id: 'fr1', author: 'Finder', content: 'Found via find', author_details: {} }] } },
        fetchTraktComments: async () => [],
        fetchMalReviews: async () => ({ data: [] }),
        fetchAniListReviews: async () => ({ data: { Page: { reviews: { nodes: [{ id: 5, body: 'AniList <b>take</b>', score: 90, user: { name: 'al_user' } }] } } } }),
    })
    const res = await app.inject({ method: 'GET', url: '/api/metadata/reviews?type=movie&id=tt5555555&title=Some%20Anime%20Film&anime=1', headers })
    assert.equal(res.statusCode, 200, res.body)
    const body = res.json()
    assert.equal(tmdbIdSeen, 693134)
    assert.equal(body.sources.tmdb, 'ok')
    assert.equal(body.sources.anilist, 'ok')
    const al = body.reviews.find(r => r.source === 'anilist')
    assert.ok(al)
    assert.equal(al.text, 'AniList take')
    assert.equal(al.rating, 9)
})

test('client IDB cache (memory fallback in Node): put/get sync, empty rejected', async () => {
    detailCacheMod.clearActivityDetailMemoryForTest()
    const key = detailCacheMod.buildActivityDetailKey({ itemId: 'tt15239678:1:1', type: 'movie' })
    assert.equal(key, 'detail:movie:tt15239678')
    assert.equal(await detailCacheMod.putDetailToCache(key, { meta: { name: 'Dune' } }), true)
    const hit = detailCacheMod.getDetailFromCache(key)
    assert.equal(hit.status, 'fresh')
    assert.equal(hit.value.meta.name, 'Dune')
    assert.equal(await detailCacheMod.putDetailToCache(key, { meta: {} }), false)
    assert.equal(detailCacheMod.getDetailFromCache(key).value.meta.name, 'Dune')
    const asyncHit = await detailCacheMod.getActivityDetailCached(key)
    assert.equal(asyncHit.value.meta.name, 'Dune')
})

test('client hover-intent cancels before delay, dedupes, respects saveData', async () => {
    let runs = 0
    const cancel = prefetchMod.scheduleHoverPrefetch(
        { itemId: 'tt1111111', type: 'movie' },
        { delayMs: 30, run: () => { runs++ } },
    )
    cancel()
    await new Promise(r => setTimeout(r, 60))
    assert.equal(runs, 0)
    prefetchMod.scheduleHoverPrefetch({ itemId: 'tt1111111', type: 'movie' }, { delayMs: 10, run: () => { runs++ } })
    await new Promise(r => setTimeout(r, 40))
    assert.equal(runs, 1)

    let fetches = 0
    const item = { itemId: 'tt2222222', type: 'movie', name: 'Test' }
    const fetcher = async () => {
        fetches++
        await new Promise(r => setTimeout(r, 10))
        return { title: 'Test Film', overview: 'A film.', poster: 'https://img.example/p.jpg' }
    }
    const [a, b] = await Promise.all([
        prefetchMod.prefetchActivityDetail(item, { fetchDetail: fetcher }),
        prefetchMod.prefetchActivityDetail(item, { fetchDetail: fetcher }),
    ])
    assert.equal(fetches, 1)
    assert.equal(a.value.meta.name, 'Test Film')
    assert.equal(b.value.meta.name, 'Test Film')
    // Save-Data skips the network for hover prefetch.
    const saved = await prefetchMod.prefetchActivityDetail(
        { itemId: 'tt3333333', type: 'movie' },
        { fetchDetail: fetcher, connection: () => ({ saveData: true }) },
    )
    assert.equal(saved, null)
    assert.equal(fetches, 1)
})

test('client reviews helper caches via fetcher injection and preserves on failure', async () => {
    reviewsMod.clearActivityReviewsForTest()
    let calls = 0
    const fetcher = async () => {
        calls++
        return { ok: true, sources: { tmdb: 'ok', trakt: 'skipped', mal: 'skipped' }, links: { letterboxd: null, reddit: null }, reviews: [{ id: 't1', source: 'tmdb', author: 'A', avatarUrl: null, rating: 9, createdAt: '', text: 'Nice', spoiler: false, likes: null, url: null }] }
    }
    const params = { type: 'movie', id: 'tt4444444' }
    const first = await reviewsMod.fetchActivityReviews(params, { fetcher })
    assert.equal(first.reviews[0].text, 'Nice')
    const second = await reviewsMod.fetchActivityReviews(params, { fetcher: async () => { throw new Error('down') } })
    assert.equal(second.reviews[0].text, 'Nice')
    assert.equal(calls, 1)
})
