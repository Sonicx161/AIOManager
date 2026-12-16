import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { buildSync } from 'esbuild'

// Bundle the real adapter with only auth, IndexedDB and the network boundary replaced.
function loadAdapter() {
  const dir = mkdtempSync(join(tmpdir(), 'aiom-tmdb-find-'))
  const outfile = join(dir, 'adapter.cjs')
  try {
    writeFileSync(join(dir, 'sync-store.js'), `export const __auth = { current: { isAuthenticated: true, id: 'acct-a' } }\nexport const useSyncStore = { getState: () => ({ auth: __auth.current }) }\n`)
    writeFileSync(join(dir, 'sync-auth.js'), `export async function getSyncPasswordHeader() { return 'pw' }\n`)
    writeFileSync(join(dir, 'idb.js'), `export async function getTmdbIdb() { return null }\nexport async function putTmdbIdb() {}\n`)
    buildSync({
      stdin: {
        resolveDir: process.cwd(),
        contents: `
          export { findTmdbByImdb, pickTmdbIdFromFind, resolveHeroBackdrop, tmdbAdapter, clearTmdbCaches } from '@/api/metadata/adapters/tmdb'
          export { __auth } from '@/store/syncStore'
        `,
      },
      bundle: true, platform: 'node', format: 'cjs', outfile,
      loader: { '.svg': 'dataurl', '.png': 'dataurl', '.css': 'empty' },
      define: { 'import.meta.env': '{}', 'import.meta.hot': 'undefined', 'import.meta.url': JSON.stringify(import.meta.url) },
      alias: {
        '@/store/syncStore': join(dir, 'sync-store.js'),
        '@/lib/sync-auth': join(dir, 'sync-auth.js'),
        '@/lib/tmdb-idb-cache': join(dir, 'idb.js'),
      },
    })
    return createRequire(import.meta.url)(outfile)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const mod = loadAdapter()
const findCalls = calls => calls.filter(call => call.url.includes('/find/'))

function findPayload(extra = {}) {
  return {
    movie_results: [{ id: 11, backdrop_path: '/movie.jpg' }],
    tv_results: [{ id: 22, backdrop_path: '/tv.jpg' }],
    tv_episode_results: [], tv_season_results: [],
    ...extra,
  }
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

// Installs a deterministic provider and resets adapter state for one test.
function provider(handler) {
  const calls = []
  mod.clearTmdbCaches()
  mod.__auth.current = { isAuthenticated: true, id: 'acct-a' }
  globalThis.fetch = async (url, init = {}) => {
    const call = { url: String(url), signal: init.signal }
    calls.push(call)
    if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
    return handler(call, init)
  }
  return calls
}

function restore() {
  delete globalThis.fetch
  mod.clearTmdbCaches()
}

test('repeated and concurrent IMDb finds share one request', async () => {
  const calls = provider(() => json(findPayload()))
  try {
    await Promise.all([mod.findTmdbByImdb('tt1000001'), mod.findTmdbByImdb('tt1000001'), mod.findTmdbByImdb('tt1000001')])
    await mod.findTmdbByImdb('tt1000001')
    assert.equal(findCalls(calls).length, 1)
  } finally { restore() }
})

test('one payload keeps each caller type preference', async () => {
  const calls = provider(() => json(findPayload()))
  try {
    const find = await mod.findTmdbByImdb('tt1000002')
    assert.equal(mod.pickTmdbIdFromFind(find, false)?.tmdbId, 11)
    assert.equal(mod.pickTmdbIdFromFind(find, true)?.tmdbId, 22)
    assert.equal(findCalls(calls).length, 1)
  } finally { restore() }
})

test('transport failures are not cached', async () => {
  let failing = true
  const calls = provider(() => failing ? json({ error: 'upstream' }, 500) : json(findPayload()))
  try {
    assert.equal(await mod.findTmdbByImdb('tt1000003'), null)
    failing = false
    assert.ok(await mod.findTmdbByImdb('tt1000003'))
    assert.equal(findCalls(calls).length, 2)
  } finally { restore() }
})

test('confirmed negatives are short-lived', async () => {
  const calls = provider(() => json({ movie_results: [], tv_results: [], tv_episode_results: [], tv_season_results: [] }))
  const realNow = Date.now.bind(Date)
  let offset = 0
  Date.now = () => realNow() + offset
  try {
    assert.ok(await mod.findTmdbByImdb('tt1000004'))
    await mod.findTmdbByImdb('tt1000004')
    assert.equal(findCalls(calls).length, 1)
    offset = 61_000
    await mod.findTmdbByImdb('tt1000004')
    assert.equal(findCalls(calls).length, 2)
  } finally { Date.now = realNow; restore() }
})

test('cache clears on explicit reset and on auth change', async () => {
  const calls = provider(() => json(findPayload()))
  try {
    await mod.findTmdbByImdb('tt1000005')
    await mod.findTmdbByImdb('tt1000005')
    assert.equal(findCalls(calls).length, 1)
    mod.clearTmdbCaches()
    await mod.findTmdbByImdb('tt1000005')
    assert.equal(findCalls(calls).length, 2)
    mod.__auth.current = { isAuthenticated: true, id: 'acct-b' }
    await mod.findTmdbByImdb('tt1000005')
    assert.equal(findCalls(calls).length, 3)
    mod.__auth.current = { isAuthenticated: true, id: 'acct-a' }
    await mod.findTmdbByImdb('tt1000005')
    assert.equal(findCalls(calls).length, 4)
  } finally { restore() }
})

test('one caller abort does not cancel the shared request for another caller', async () => {
  const calls = provider(async () => {
    await new Promise(resolve => setTimeout(resolve, 20))
    return json(findPayload())
  })
  const controller = new AbortController()
  try {
    const aborted = mod.findTmdbByImdb('tt1000006', controller.signal)
    const live = mod.findTmdbByImdb('tt1000006')
    setTimeout(() => controller.abort(), 2)
    assert.equal(await aborted, null)
    assert.ok(await live)
    assert.equal(findCalls(calls).length, 1)
  } finally { restore() }
})

test('episode matches resolve the parent show artwork', async () => {
  const calls = provider(call => {
    if (call.url.includes('/find/')) return json({ movie_results: [], tv_results: [], tv_episode_results: [{ id: 5, show_id: 42 }], tv_season_results: [] })
    if (call.url.includes('/tv/42')) return json({ id: 42, name: 'Show', backdrop_path: '/parent.jpg' })
    return json({})
  })
  try {
    const backdrop = await mod.resolveHeroBackdrop('tt1000007', 'series')
    assert.ok(backdrop?.endsWith('/parent.jpg'), String(backdrop))
    assert.equal(findCalls(calls).length, 1)
    assert.ok(calls.some(call => call.url.includes('/tv/42')))
  } finally { restore() }
})

test('direct TMDB id lookups stay on the details path', async () => {
  const calls = provider(call => call.url.includes('/find/')
    ? json(findPayload())
    : json({ id: 777, title: 'Direct', name: 'Direct', backdrop_path: '/direct.jpg' }))
  try {
    await mod.tmdbAdapter.getDetails({ tmdb: 777 })
    await mod.tmdbAdapter.getDetails({ tmdb: 777 })
    assert.equal(findCalls(calls).length, 0)
    assert.equal(calls.filter(call => call.url.includes('/movie/777')).length, 1)
  } finally { restore() }
})

test('an empty find from the previous account cannot hide a newer match', async () => {
  const started = Promise.withResolvers()
  const pending = Promise.withResolvers()
  const calls = provider(() => {
    if (calls.length > 1) return json(findPayload())
    started.resolve()
    return pending.promise
  })
  try {
    const old = mod.findTmdbByImdb('tt1000008')
    await started.promise
    mod.__auth.current = { isAuthenticated: true, id: 'acct-b' }
    const current = await mod.findTmdbByImdb('tt1000008')
    assert.equal(mod.pickTmdbIdFromFind(current)?.tmdbId, 11)
    pending.resolve(json({ movie_results: [], tv_results: [] }))
    await old
    assert.deepEqual(await mod.findTmdbByImdb('tt1000008'), current)
    assert.equal(calls.length, 2)
  } finally { restore() }
})

test('a second pass through 250 titles reuses the first pass', async () => {
  const calls = provider(() => json(findPayload()))
  try {
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0; i < 250; i++) {
        const find = await mod.findTmdbByImdb('tt' + (2000000 + i))
        assert.equal(mod.pickTmdbIdFromFind(find)?.tmdbId, 11)
      }
    }
    assert.equal(calls.length, 250)
  } finally { restore() }
})

test('a provider error in a successful HTTP response permits a retry', async () => {
  const calls = provider(() => json(calls.length === 1 ? { success: false } : findPayload()))
  try {
    assert.equal(await mod.findTmdbByImdb('tt1000009'), null)
    assert.equal(mod.pickTmdbIdFromFind(await mod.findTmdbByImdb('tt1000009'))?.tmdbId, 11)
    assert.equal(calls.length, 2)
  } finally { restore() }
})
