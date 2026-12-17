import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'

const ORIGIN = 'https://aiom.test'
const SW_SOURCE = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8')

const responseFor = (request) => ({
  ok: true,
  status: 200,
  type: 'basic',
  body: `network:${request.url}`,
  clone() { return this },
})

class FakeCache {
  constructor(name) {
    this.name = name
    this.entries = new Map()
    this.failMatch = false
    this.failPut = false
  }
  key(request) { return typeof request === 'string' ? request : request.url }
  async match(request) {
    if (this.failMatch) throw new Error('match failed')
    return this.entries.get(this.key(request))?.response
  }
  async put(request, response) {
    if (this.failPut) throw new Error('put failed')
    this.entries.set(this.key(request), { request, response })
  }
  async delete(request) { return this.entries.delete(this.key(request)) }
  async keys() { return [...this.entries.values()].map(({ request }) => request) }
  seed(request, response = responseFor(request)) { this.entries.set(this.key(request), { request, response }) }
}

class FakeCacheStorage {
  constructor(names = []) {
    this.caches = new Map(names.map((name) => [name, new FakeCache(name)]))
    this.failOpen = false
  }
  async open(name) {
    if (this.failOpen) throw new Error('open failed')
    if (!this.caches.has(name)) this.caches.set(name, new FakeCache(name))
    return this.caches.get(name)
  }
  async keys() { return [...this.caches.keys()] }
  async delete(name) { return this.caches.delete(name) }
  get(name) { return this.caches.get(name) }
  entryCount() { return [...this.caches.values()].reduce((n, cache) => n + cache.entries.size, 0) }
}

function createFetch() {
  const calls = []
  const fetchImpl = async (request) => {
    calls.push(request.url)
    return responseFor(request)
  }
  fetchImpl.calls = calls
  return fetchImpl
}

function loadWorker({ storage = new FakeCacheStorage(), fetchImpl = createFetch() } = {}) {
  const listeners = new Map()
  let claimCount = 0
  const self = {
    location: { origin: ORIGIN },
    clients: { claim: async () => { claimCount += 1 } },
    skipWaiting: async () => {},
    addEventListener: (type, handler) => listeners.set(type, handler),
  }
  const context = vm.createContext({ URL, URLSearchParams, Headers, Promise, console, caches: storage, fetch: fetchImpl, self })
  vm.runInContext(SW_SOURCE, context, { filename: 'public/sw.js' })
  return { listeners, storage, fetchImpl, claimCount: () => claimCount }
}

async function fetchThrough(worker, request) {
  let responsePromise
  worker.listeners.get('fetch')({ request, respondWith: (promise) => { responsePromise = promise } })
  // No respondWith means the browser performs the request itself.
  return responsePromise ? await responsePromise : await worker.fetchImpl(request)
}

async function activate(worker) {
  let pending
  worker.listeners.get('activate')({ waitUntil: (promise) => { pending = promise } })
  await pending
}

function request(pathAndQuery, { method = 'GET', mode = 'cors', range = false } = {}) {
  return {
    url: new URL(pathAndQuery, ORIGIN).href,
    method,
    mode,
    headers: new Headers(range ? { range: 'bytes=0-99' } : {}),
  }
}

const avatarPath = (n) => `/api/proxy-image?${new URLSearchParams({
  kind: 'avatar', url: `https://cdn.example/a${n}.png`, u: 'user-tag', exp: '1700000000000', sig: `sig-${n}`,
})}`
const posterPath = (n) => `/api/proxy-image?url=${encodeURIComponent(`https://images.metahub.space/poster/${n}.jpg`)}`
const assetPath = (n) => `/assets/chunk-${n}.js`

test('signed avatar requests never hit or enter Cache Storage', async () => {
  const storage = new FakeCacheStorage(['aiomanager-images-v1'])
  const images = storage.get('aiomanager-images-v1')
  const seeded = request(avatarPath(1))
  images.seed(seeded, { ok: true, status: 200, type: 'basic', body: 'stale-avatar', clone() { return this } })
  const worker = loadWorker({ storage })

  const result = await fetchThrough(worker, seeded)
  assert.equal(result.body, `network:${seeded.url}`)
  assert.equal(images.entries.size, 1, 'avatar request must not add a cache entry')
  assert.equal(worker.fetchImpl.calls.length, 1)

  // kind=avatar alone, or sig+exp without kind, is still treated as a signed avatar.
  const variants = [
    request(`/api/proxy-image?kind=avatar&url=${encodeURIComponent('https://cdn.example/x.png')}`),
    request(`/api/proxy-image?url=${encodeURIComponent('https://cdn.example/y.png')}&exp=1&sig=abc`),
  ]
  for (const variant of variants) {
    await fetchThrough(worker, variant)
    assert.equal(images.entries.size, 1)
  }
  assert.equal(worker.fetchImpl.calls.length, 3)
})

test('activate purges retained signed avatars and stale caches, keeping posters and assets', async () => {
  const storage = new FakeCacheStorage(['aiomanager-images-v1', 'aiomanager-assets-v1', 'aiomanager-images-v0', 'other-cache'])
  const images = storage.get('aiomanager-images-v1')
  const assets = storage.get('aiomanager-assets-v1')
  const stale = storage.get('aiomanager-images-v0')
  const avatar = request(avatarPath(2))
  const poster = request(posterPath(2))
  const asset = request(assetPath(2))
  images.seed(avatar)
  images.seed(poster)
  assets.seed(asset)
  assets.seed(avatar)
  stale.seed(avatar)

  const worker = loadWorker({ storage })
  await activate(worker)

  assert.deepEqual([...images.entries.keys()], [poster.url])
  assert.deepEqual([...assets.entries.keys()], [asset.url])
  assert.equal(storage.get('aiomanager-images-v0'), undefined)
  assert.ok(storage.get('other-cache'), 'unrelated caches are untouched')
  assert.equal(worker.claimCount(), 1)
})

test('ordinary proxied posters and versioned assets stay cache-first', async () => {
  const worker = loadWorker()
  const poster = request(posterPath(3))
  const asset = request(assetPath(3))

  const firstPoster = await fetchThrough(worker, poster)
  const secondPoster = await fetchThrough(worker, poster)
  assert.equal(firstPoster.body, `network:${poster.url}`)
  assert.equal(secondPoster.body, `network:${poster.url}`)

  const firstAsset = await fetchThrough(worker, asset)
  const secondAsset = await fetchThrough(worker, asset)
  assert.equal(firstAsset.body, `network:${asset.url}`)
  assert.equal(secondAsset.body, `network:${asset.url}`)

  assert.equal(worker.fetchImpl.calls.length, 2, 'one network fetch per unique poster and asset')
  assert.equal(worker.storage.entryCount(), 2)
})

test('range, cross-origin, navigation and non-GET requests are not cached', async () => {
  const worker = loadWorker()
  const requests = [
    request(posterPath(4), { range: true }),
    request(`https://other.example/api/proxy-image?url=${encodeURIComponent('https://images.metahub.space/x.jpg')}`),
    request('/index.html', { mode: 'navigate' }),
    request(assetPath(4), { method: 'POST' }),
  ]
  for (const item of requests) {
    await fetchThrough(worker, item)
    await fetchThrough(worker, item)
  }
  assert.equal(worker.fetchImpl.calls.length, requests.length * 2)
  assert.equal(worker.storage.entryCount(), 0)
})

test('cache failures never fail a valid network response', async () => {
  const openFailure = new FakeCacheStorage()
  openFailure.failOpen = true
  const openWorker = loadWorker({ storage: openFailure })
  const openRequest = request(posterPath(5))
  const openResult = await fetchThrough(openWorker, openRequest)
  assert.equal(openResult.body, `network:${openRequest.url}`)
  assert.equal(openWorker.fetchImpl.calls.length, 1)

  const matchFailure = new FakeCacheStorage(['aiomanager-images-v1'])
  matchFailure.get('aiomanager-images-v1').failMatch = true
  const matchWorker = loadWorker({ storage: matchFailure })
  const matchResult = await fetchThrough(matchWorker, request(posterPath(5)))
  assert.equal(matchResult.ok, true)
  assert.equal(matchWorker.fetchImpl.calls.length, 1)

  const putFailure = new FakeCacheStorage(['aiomanager-images-v1'])
  putFailure.get('aiomanager-images-v1').failPut = true
  const putWorker = loadWorker({ storage: putFailure })
  const putResult = await fetchThrough(putWorker, request(posterPath(5)))
  assert.equal(putResult.ok, true)
  assert.equal(putWorker.fetchImpl.calls.length, 1)
})
