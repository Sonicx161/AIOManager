import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { buildSync } from 'esbuild'

async function exerciseCache(cache) {
  const { getTmdbIdb: get, putTmdbIdb: put, clearTmdbIdbCache: clear, TMDB_IDB_MAX_ENTRIES: cap } = cache
  const check = (condition, message) => { if (!condition) throw Error(message) }
  const request = req => new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  const open = indexedDB.open('aiomanager-tmdb-cache', 1)
  open.onupgradeneeded = () => open.result.createObjectStore('details', { keyPath: 'key' })
  const old = await request(open)
  const tx = old.transaction('details', 'readwrite')
  const seed = { value: 'old', schemaVersion: 1, insertedAt: Date.now(), expires: Date.now() + 60000 }
  for (const fields of [
    { key: 'keep' }, { key: 'expired', expires: 0 }, { key: 'invalid', schemaVersion: 0 },
    { key: 'unindexed', insertedAt: undefined },
  ]) tx.objectStore('details').put({ ...seed, ...fields })
  await new Promise((resolve, reject) => {
    tx.oncomplete = resolve
    tx.onabort = () => reject(tx.error)
  })

  check(await get('keep') === null, 'blocked upgrade should degrade to a miss')
  old.close()
  check(await get('keep') === 'old', 'upgrade lost a valid entry')
  const db = await request(indexedDB.open('aiomanager-tmdb-cache'))
  const keys = () => request(db.transaction('details').objectStore('details').getAllKeys())
  check(await get('expired') === null && await get('invalid') === null, 'invalid entry was served')
  check((await keys()).length === 4, 'a read evicted entries')
  await put('keep', 'new')
  check(await get('keep') === 'new' && (await keys()).length === 1, 'overwrite or expiry failed')
  await clear()
  check((await keys()).length === 0, 'clear failed')

  const now = Date.now()
  Date.now = () => now
  const key = i => 'movie-' + String(i).padStart(4, '0')
  await Promise.all(Array.from({ length: cap + 10 }, (_, i) => put(key(i), i)))
  const retained = await keys()
  check(retained.length === cap && retained[0] === key(10), 'concurrent cap or FIFO tie-break failed')
  await put('invalid', () => {})
  check((await keys()).length === cap, 'a failed write evicted a valid entry')
  Date.now = () => now + cache.TMDB_IDB_TTL_MS
  check(await get(key(10)) === null && (await keys()).length === cap, 'TTL boundary or pure read failed')
  await put('fresh', true)
  check((await keys()).length === 1 && await get('fresh') === true, 'expired entries survived a write')
  db.close()
}

test('IndexedDB upgrade, expiry, atomic eviction and concurrent writes in Chromium', { timeout: 45000 }, async t => {
  const chrome = [process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium'].find(p => p && existsSync(p))
  assert.ok(chrome, 'Set CHROME_BIN to a local Chromium executable')
  const { outputFiles } = buildSync({
    entryPoints: ['src/lib/tmdb-idb-cache.ts'], format: 'iife', globalName: 'cache', write: false,
  })
  const result = Promise.withResolvers()
  const server = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/result') {
      let body = ''
      req.on('data', chunk => { body += chunk })
      req.on('end', () => { res.end(); result.resolve(body) })
      return
    }
    if (req.url !== '/') { res.writeHead(404).end(); return }
    res.setHeader('Content-Type', 'text/html')
    res.end(`<script>${outputFiles[0].text}
      const report = body => fetch('/result', { method: 'POST', body });
      (${exerciseCache})(cache).then(() => report('ok'), error => report(String(error.stack || error)))
    </script>`)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const profile = mkdtempSync(join(tmpdir(), 'tmdb-idb-'))
  const browser = spawn(chrome, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--disable-background-networking',
    '--remote-debugging-pipe', '--user-data-dir=' + profile, 'http://127.0.0.1:' + server.address().port,
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] })
  const exited = once(browser, 'close')
  const command = browser.stdio[3]
  command.on('error', () => browser.kill())
  browser.stdio[4].resume()
  t.after(async () => {
    server.close()
    server.closeAllConnections()
    const fallback = setTimeout(() => browser.kill(), 5000)
    try {
      if (command.writable) command.write(JSON.stringify({ id: 1, method: 'Browser.close' }) + '\0')
      await exited
    } finally {
      clearTimeout(fallback)
      await rm(profile, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 })
    }
  })
  assert.equal(await Promise.race([result.promise, exited]), 'ok')
})

test('missing IndexedDB degrades to cache misses', async () => {
  const cache = await import('../src/lib/tmdb-idb-cache.ts')
  await cache.putTmdbIdb('test', 1)
  assert.equal(await cache.getTmdbIdb('test'), null)
  await cache.clearTmdbIdbCache()
})
