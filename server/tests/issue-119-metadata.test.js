process.env.ENCRYPTION_KEY = 'test-encryption-key-32bytes-long!!'

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { stripTypeScriptTypes } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { setupTestEnv, cleanupTestEnv, encryptForTest } from './helpers.js'
import db from '../db.js'
import { registerMetadataProxyRoutes, isMetadataProxyNotFound, metadataProxyFreshBypass } from '../routes/metadata-proxy.js'
import { metadataCache, credentialFingerprint } from '../lib/metadata-cache.js'
import { hashSyncPassword } from '../lib/sync-password.js'
import { setCachedAuth, passwordCacheKey } from '../state.js'

const USER = 'issue119-user'
const PW = 'issue119-password'
const TMDB_KEY = 'a'.repeat(32)
const authHeaders = { 'x-sync-user': USER, 'x-sync-password': PW }

const testsDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.join(testsDir, '..', '..')
let tsDir = null
let app = null
let detailMod = null
let cinemetaMod = null
let tmdbMod = null

function loadStripped(relPath, name, transform) {
    const src = fs.readFileSync(path.join(repoRoot, relPath), 'utf8')
    let js = stripTypeScriptTypes(src, { mode: 'strip' })
    if (transform) js = transform(js)
    const out = path.join(tsDir, name)
    fs.writeFileSync(out, js)
    return import(pathToFileURL(out).href)
}

const tick = () => new Promise(resolve => setTimeout(resolve, 1))

async function until(condition, label) {
    for (let i = 0; i < 500; i++) {
        if (condition()) return
        await tick()
    }
    throw new Error(`timed out waiting for ${label}`)
}

before(async () => {
    tsDir = fs.mkdtempSync(path.join(testsDir, '.issue119-ts-'))
    detailMod = await loadStripped('src/lib/activity-detail-metadata.ts', 'activity-detail-metadata.mjs', js => js.replace(
        /import \{ waitFor \} from '\.\/abortable-wait\.ts'\n/,
        "const waitFor = (ms) => new Promise(resolve => setTimeout(resolve, Math.min(Math.max(0, ms || 0), 60000)));\n",
    ))
    await loadStripped('src/lib/youtube-key.ts', 'youtube-key.mjs', js => js)
    cinemetaMod = await loadStripped('src/lib/cinemeta-cache.ts', 'cinemeta-cache.mjs', js => js.replace(/from '\.\/youtube-key\.ts'/, `from './youtube-key.mjs'`)
        .replace(
            /import \{ cinemetaMediaTypes \} from '\.\/activity-artwork\.ts'\n/,
            "const cinemetaMediaTypes = (type) => type === 'movie' ? ['movie'] : (type === 'series' || type === 'anime' || type === 'episode' || type === 'tv') ? ['series'] : ['series', 'movie'];\n",
        )
        .replace(
            /import \{ setBounded \} from '\.\/jellyfin\/media-cache\.ts'\n/,
            "const setBounded = (map, key, value, max) => { map.delete(key); map.set(key, value); while (map.size > max) map.delete(map.keys().next().value); };\n",
        )
        .split("await import('./sync-auth.ts')").join("await Promise.resolve({ getSyncAuthHeaders: async () => ({}) })"))
    tmdbMod = await loadStripped('src/api/metadata/adapters/tmdb.ts', 'tmdb.mjs', js => js
        .replace(
            /import \{ TMDB_IMAGE_BASE_URL, tmdbBackdropUrl, tmdbCastPhotoUrl, tmdbEpisodeStillUrl, tmdbGalleryThumbUrl, tmdbImageUrl, tmdbPosterUrl \} from '@\/lib\/tmdb-image'\n/,
            "const TMDB_IMAGE_BASE_URL = 'https://image.tmdb.org/t/p'; const tmdbBackdropUrl = () => undefined; const tmdbCastPhotoUrl = () => undefined; const tmdbEpisodeStillUrl = () => undefined; const tmdbGalleryThumbUrl = () => undefined; const tmdbImageUrl = () => undefined; const tmdbPosterUrl = () => undefined;\n",
        )
        .replace(
            /import \{ getTmdbIdb, putTmdbIdb \} from '@\/lib\/tmdb-idb-cache'\n/,
            "const getTmdbIdb = async () => null; const putTmdbIdb = async () => {};\n",
        )
        .replace(
            /import \{ fetchWithTmdbRetry, isAbortError \} from '\.\/tmdb-retry\.ts'\n/,
            "const isAbortError = (err) => !!err && err.name === 'AbortError'; const fetchWithTmdbRetry = async (fn) => { try { return await fn() } catch { return null } };\n",
        )
        .replace(
            /from '@\/lib\/youtube-key'/,
            `from './youtube-key.mjs'`,
        )
        .split("await import('@/store/syncStore')").join("await Promise.resolve({ useSyncStore: { getState: () => ({ auth: { isAuthenticated: false, id: null } }) } })")
        .split("await import('@/lib/sync-auth')").join("await Promise.resolve({ getSyncPasswordHeader: async () => '' })"))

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
    await app.ready()
})

after(async () => {
    await app?.close().catch(() => {})
    cleanupTestEnv()
    if (tsDir) { try { fs.rmSync(tsDir, { recursive: true, force: true }) } catch { /* best effort */ } }
})

test('interactive Cinemeta lookup succeeds while the background fallback pause is active', async () => {
    const realFetch = globalThis.fetch
    let directOk = false
    let batchCalls = 0
    let directCalls = 0
    globalThis.fetch = async (url) => {
        const target = String(url)
        if (target.includes('/api/cinemeta-meta-batch')) {
            batchCalls++
            throw new Error('batch down')
        }
        if (target.includes('cinemeta-live.strem.io')) {
            directCalls++
            if (!directOk) throw new Error('direct down')
            return {
                ok: true,
                status: 200,
                headers: { get: () => null },
                json: async () => ({ meta: { id: 'tt1234567', type: 'movie', name: 'Paused Bypass Movie' } }),
            }
        }
        throw new Error(`unexpected fetch ${target}`)
    }
    try {
        const background = await cinemetaMod.fetchCinemetaDetailResult('tt1234567', 'movie')
        assert.equal(background.meta, null)
        assert.equal(background.transient, true)
        assert.ok(batchCalls >= 2, `expected batch transport retries, got ${batchCalls}`)
        directOk = true
        const interactive = await cinemetaMod.fetchCinemetaDetailResult('tt1234567', 'movie', { interactive: true })
        assert.equal(interactive.meta?.name, 'Paused Bypass Movie')
        assert.ok(directCalls >= 2, `expected failed background direct plus interactive direct, got ${directCalls}`)
    } finally {
        globalThis.fetch = realFetch
    }
})

test('resolveDetailMetadata recovers when the first attempt reports a 60s retry wait', async () => {
    let calls = 0
    let beforeRetry = 0
    const waits = []
    const meta = { id: 'tt1234567', name: 'Recovered Movie' }
    const lookup = async () => {
        calls++
        return calls === 1
            ? { meta: null, transient: true, skipped: false, retryAfterMs: 60_000 }
            : { meta, transient: false, retryAfterMs: 0 }
    }
    const result = await detailMod.resolveDetailMetadata(lookup, {
        wait: async (ms) => { waits.push(ms) },
        onBeforeRetry: () => { beforeRetry++ },
    })
    assert.equal(result, meta)
    assert.equal(calls, 2)
    assert.equal(waits.length, 1)
    assert.ok(waits[0] >= 1_500 && waits[0] <= 10_000, `clamped wait expected, got ${waits[0]}`)
    assert.equal(beforeRetry, 1)
    const skippedDelay = detailMod.retryableDetailMetadataDelay({ meta: null, transient: false, skipped: true, retryAfterMs: 60_000 })
    assert.ok(skippedDelay !== null && skippedDelay >= 1_500 && skippedDelay <= 10_000, `skipped delay ${skippedDelay}`)
})

test('tmdb fresh find does not join a stale background in-flight promise', async () => {
    const realFetch = globalThis.fetch
    const fetched = []
    let resolveBackground = null
    const okJson = (payload) => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => payload,
    })
    globalThis.fetch = (url) => {
        const target = String(url)
        fetched.push(target)
        if (fetched.length === 1) {
            return new Promise(resolve => { resolveBackground = () => resolve(okJson({ movie_results: [] })) })
        }
        return Promise.resolve(okJson({ movie_results: [{ id: 42, backdrop_path: '/fresh.jpg' }] }))
    }
    try {
        const backgroundPromise = tmdbMod.findTmdbByImdb('tt7654321')
        await until(() => fetched.length >= 1, 'background find fetch')
        const fresh = await tmdbMod.findTmdbByImdb('tt7654321', undefined, { fresh: true })
        assert.equal(fetched.length, 2)
        assert.match(fetched[1], /fresh=1/)
        assert.equal(fresh?.movie_results?.[0]?.id, 42)
        resolveBackground()
        await backgroundPromise
        const cached = await tmdbMod.findTmdbByImdb('tt7654321')
        assert.equal(cached?.movie_results?.[0]?.id, 42)
        assert.equal(fetched.length, 2)
    } finally {
        globalThis.fetch = realFetch
    }
})

test('Path B chain retries a null find fresh and falls through from an empty row details result', async () => {
    const findCalls = []
    const detailsCalls = []
    const applied = await detailMod.resolveImdbTmdbDetail({
        rowMediaType: 'movie',
        isActive: () => true,
        find: async (fresh) => {
            findCalls.push(fresh)
            return fresh ? { tmdbId: 999, mediaType: 'movie' } : null
        },
        fetchDetails: async (tmdbId, mediaType, fresh) => {
            detailsCalls.push([tmdbId, mediaType, fresh])
            return tmdbId === 999 && !fresh
        },
    })
    assert.equal(applied, true)
    assert.deepEqual(findCalls, [false, true])
    assert.deepEqual(detailsCalls, [[999, 'movie', false]])

    const rowFindCalls = []
    const rowDetailsCalls = []
    let titleCalls = 0
    const rowApplied = await detailMod.resolveImdbTmdbDetail({
        rowTmdbId: 111,
        rowMediaType: 'tv',
        isActive: () => true,
        find: async (fresh) => {
            rowFindCalls.push(fresh)
            return null
        },
        fetchDetails: async (tmdbId, mediaType, fresh) => {
            rowDetailsCalls.push([tmdbId, mediaType, fresh])
            return false
        },
        recoverByTitle: async () => {
            titleCalls++
            return true
        },
    })
    assert.equal(rowApplied, true)
    assert.deepEqual(rowDetailsCalls, [[111, 'tv', false], [111, 'tv', true]])
    assert.deepEqual(rowFindCalls, [false, true])
    assert.equal(titleCalls, 1)
})

test('server metadata-proxy details honors fresh=1 over a cached not-found marker', async () => {
    const marker = { __metadataProxyNotFound: true }
    assert.equal(isMetadataProxyNotFound(marker), true)
    assert.equal(metadataProxyFreshBypass(true, 'details', marker), true)
    assert.equal(metadataProxyFreshBypass(true, 'episode', marker), true)
    assert.equal(metadataProxyFreshBypass(false, 'details', marker), false)
    assert.equal(metadataProxyFreshBypass(true, 'details', { id: 1 }), false)

    const cacheKey = `tmdb:details:movie:987654::cred=${credentialFingerprint(TMDB_KEY)}`
    await metadataCache.get(cacheKey, async () => marker, { ttl: 60_000 })
    const res = await app.inject({ method: 'GET', url: '/api/metadata/tmdb/movie/987654', headers: authHeaders })
    assert.equal(res.statusCode, 404, res.body)
    assert.deepEqual(res.json(), { error: 'upstream status 404' })
})
