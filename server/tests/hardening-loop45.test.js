process.env.ENCRYPTION_KEY = 'test-encryption-key-32bytes-long!!'

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import dns from 'node:dns'
import path from 'node:path'
import { stripTypeScriptTypes } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { setupTestEnv, cleanupTestEnv } from './helpers.js'
import db from '../db.js'
import { hashSyncPassword } from '../lib/sync-password.js'
import { setCachedAuth, passwordCacheKey } from '../state.js'

const USER = 'loop45-user'
const PW = 'loop45-password'
const testsDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.join(testsDir, '..', '..')
const readSrc = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8')

let app
let tsDir = null
let discoverMod = null
let cnMod = null
let cinemetaMod = null
let membershipMod = null
let upstream = null
let upstreamPort = 0
let upstreamHits = []

const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64')

function loadTs(relPath, name, rewrites = []) {
    let js = stripTypeScriptTypes(readSrc(relPath), { mode: 'strip' })
    for (const [pattern, replacement] of rewrites) js = js.replace(pattern, replacement)
    const out = path.join(tsDir, name)
    fs.writeFileSync(out, js)
    return import(pathToFileURL(out).href)
}

before(async () => {
    app = await setupTestEnv()
    const rateLimit = (await import('@fastify/rate-limit')).default
    await app.register(rateLimit, { global: false })
    const { registerAutopilotRoutes } = await import('../routes/autopilot.js')
    const { registerProxyRoutes } = await import('../routes/proxy.js')
    registerAutopilotRoutes(app, {})
    registerProxyRoutes(app, {
        checkAddonHealthInternal: async () => {},
        seriesVideosFetch: async () => { throw new Error('unused in hardening tests') },
    })

    tsDir = fs.mkdtempSync(path.join(testsDir, '.hardening-loop45-ts-'))
    discoverMod = await loadTs('src/api/discover.ts', 'discover.mjs')
    cnMod = await loadTs('src/lib/cn.ts', 'cn.mjs')
    membershipMod = await loadTs('src/lib/account-membership.ts', 'account-membership.mjs')
    await loadTs('src/lib/youtube-key.ts', 'youtube-key.mjs')
    cinemetaMod = await loadTs('src/lib/cinemeta-cache.ts', 'cinemeta-cache.mjs', [
        [/import \{ cinemetaMediaTypes \} from '[^']*'\n/, "const cinemetaMediaTypes = (t) => t === 'movie' ? ['movie'] : t === 'series' ? ['series'] : ['series', 'movie'];\n"],
        [/import \{ setBounded \} from '[^']*'\n/, "const setBounded = (map, k, v) => { map.set(k, v); };\n"],
        [/from '\.\/youtube-key\.ts'/, `from './youtube-key.mjs'`],
    ])

    const hashed = await hashSyncPassword(PW)
    await db.run('INSERT INTO kv_store (key, value, password, updated_at) VALUES ($1, $2, $3, $4)', [USER, '{}', hashed, Date.now()])
    setCachedAuth(passwordCacheKey(USER), PW, hashed)

    upstreamHits = []
    upstream = http.createServer((req, res) => {
        upstreamHits.push(req.url)
        if (req.url === '/redir.jpg') {
            res.writeHead(302, { location: `http://evil.example:${upstreamPort}/final.jpg` })
            res.end()
            return
        }
        res.writeHead(200, { 'content-type': 'image/png' })
        res.end(PNG_1PX)
    })
    await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
    upstreamPort = upstream.address().port

    await app.ready()
})

after(async () => {
    await app.close().catch(() => {})
    if (upstream) await new Promise((resolve) => upstream.close(resolve)).catch(() => {})
    cleanupTestEnv()
    if (tsDir) { try { fs.rmSync(tsDir, { recursive: true, force: true }) } catch { /* best effort */ } }
})

const authHeaders = { 'x-sync-user': USER, 'x-sync-password': PW }

// --- Discover URL scheme sanitizer ------------------------------------------

test('discover urls: dangerous schemes rejected, http(s) and stremio manifest links kept', () => {
    const { sanitizeDiscoverUrl, getConfigureUrl } = discoverMod
    assert.equal(sanitizeDiscoverUrl('javascript:alert(document.domain)'), null)
    assert.equal(sanitizeDiscoverUrl('data:text/html,<script>1</script>'), null)
    assert.equal(sanitizeDiscoverUrl('vbscript:msgbox(1)'), null)
    assert.equal(sanitizeDiscoverUrl('  javascript:alert(1)'), null)
    assert.equal(sanitizeDiscoverUrl('java\tscript:alert(1)'), null)
    assert.equal(sanitizeDiscoverUrl(''), null)
    assert.equal(sanitizeDiscoverUrl(undefined), null)
    assert.equal(sanitizeDiscoverUrl('https://example.com/addon'), 'https://example.com/addon')
    assert.equal(sanitizeDiscoverUrl('http://example.com:8080/a b'), 'http://example.com:8080/a%20b')
    // stremio:// install links become https so they stay usable and safe as hrefs.
    assert.equal(sanitizeDiscoverUrl('stremio://example.com/manifest.json'), 'https://example.com/manifest.json')
    assert.equal(sanitizeDiscoverUrl('stremio:alert(1)'), null)

    const base = { uuid: 'u1', slug: 'x', stars: 0, categories: [], createdAt: '', updatedAt: '', manifest: { behaviorHints: { configurable: true } } }
    assert.equal(getConfigureUrl({ ...base, url: '', manifestUrl: 'javascript:alert(1)', configureUrl: 'javascript:alert(1)' }), null)
    assert.equal(getConfigureUrl({ ...base, url: '', manifestUrl: 'https://a.example/manifest.json', configureUrl: 'data:text/html,x' }), 'https://a.example/configure')
    assert.equal(getConfigureUrl({ ...base, url: '', manifestUrl: 'https://a.example/manifest.json', configureUrl: 'https://cfg.example/?k=1' }), 'https://cfg.example/?k=1')
    assert.equal(getConfigureUrl({ ...base, url: '', manifestUrl: 'stremio://a.example/manifest.json', configureUrl: null }), 'https://a.example/configure')
})

// --- Autopilot sync-batch caps ------------------------------------------------

const batchRule = (overrides = {}) => ({
    id: 'loop45-rule', accountId: 'acc1', connectionId: 'conn1', authKey: 'k',
    priorityChain: ['https://example.com/addon/manifest.json'],
    ...overrides,
})

async function syncBatch(rules) {
    const res = await app.inject({ method: 'POST', url: '/api/autopilot/sync-batch', headers: authHeaders, payload: rules })
    return res
}

test('autopilot sync-batch: oversized priorityChain rejected before any DNS fan-out', async () => {
    const res = await syncBatch([batchRule({ priorityChain: Array(501).fill('https://example.com/a/manifest.json') })])
    assert.equal(res.statusCode, 200, res.body)
    const [result] = res.json().results
    assert.equal(result.ok, false)
    assert.match(result.error, /Priority chain exceeds maximum size \(500\)/)
})

test('autopilot sync-batch: entry and field length caps reject', async () => {
    const longEntry = await syncBatch([batchRule({ priorityChain: [`https://example.com/${'a'.repeat(2100)}`] })])
    assert.match(longEntry.json().results[0].error, /2048/)
    const longName = await syncBatch([batchRule({ id: 'loop45-rule-2', name: 'n'.repeat(501) })])
    assert.match(longName.json().results[0].error, /Rule name exceeds/)
    const longWebhook = await syncBatch([batchRule({ id: 'loop45-rule-3', webhookUrl: `https://example.com/${'w'.repeat(2100)}` })])
    assert.match(longWebhook.json().results[0].error, /Webhook URL exceeds/)
})

test('autopilot sync-batch: body over the route limit is rejected with 413', async () => {
    const payload = JSON.stringify([batchRule({ name: 'x'.repeat(6 * 1024 * 1024) })])
    const res = await app.inject({
        method: 'POST', url: '/api/autopilot/sync-batch',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        payload,
    })
    assert.equal(res.statusCode, 413, res.body.slice(0, 200))
})

// --- Image proxy redirect allowlist -------------------------------------------

test('image proxy: redirect hop to a non-allowlisted host is refused and never fetched', async () => {
    const originalLookup = dns.lookup
    process.env.SSRF_ALLOW_PRIVATE = 'true'
    dns.lookup = (hostname, options, cb) => {
        if (typeof options === 'function') { cb = options }
        cb(null, [{ address: '127.0.0.1', family: 4 }], 4)
    }
    try {
        upstreamHits = []
        const okUrl = encodeURIComponent(`http://poster.metahub.space:${upstreamPort}/ok.jpg`)
        const ok = await app.inject({ method: 'GET', url: `/api/proxy-image?url=${okUrl}` })
        assert.equal(ok.statusCode, 200, ok.body)
        assert.ok(upstreamHits.includes('/ok.jpg'))

        upstreamHits = []
        const redirUrl = encodeURIComponent(`http://poster.metahub.space:${upstreamPort}/redir.jpg`)
        const res = await app.inject({ method: 'GET', url: `/api/proxy-image?url=${redirUrl}` })
        assert.equal(res.statusCode, 403, res.body)
        assert.match(res.body, /Domain not allowed/)
        assert.ok(!upstreamHits.some((u) => u === '/final.jpg'), `evil hop must not be fetched, hits: ${upstreamHits.join(',')}`)
    } finally {
        dns.lookup = originalLookup
        delete process.env.SSRF_ALLOW_PRIVATE
    }
})

// --- Cinemeta batch poison ------------------------------------------------------

test('cinemeta: malformed imdb ids never reach the batch transport', async () => {
    const { fetchCinemetaDetailResult, fetchCinemetaSlimResult } = cinemetaMod
    let fetchCalls = 0
    const realFetch = globalThis.fetch
    globalThis.fetch = async () => { fetchCalls++; return { ok: false, status: 404, headers: { get: () => null }, json: async () => ({}) } }
    try {
        for (const bad of ['tt123', 'tt123abc', 'tt12345678901', 'tt', '']) {
            const detail = await fetchCinemetaDetailResult(bad, 'movie')
            assert.deepEqual(detail, { meta: null, transient: false, retryAfterMs: 0 }, bad)
            const slim = await fetchCinemetaSlimResult(bad, 'series')
            assert.deepEqual(slim, { slim: null, transient: false }, bad)
        }
        assert.equal(fetchCalls, 0)
        assert.ok(!readSrc('src/lib/cinemeta-cache.ts').includes("startsWith('tt')"))
    } finally {
        globalThis.fetch = realFetch
    }
})

test('cinemeta: a well-formed id still attempts a lookup', async () => {
    const { fetchCinemetaDetailResult } = cinemetaMod
    let fetchCalls = 0
    const realFetch = globalThis.fetch
    globalThis.fetch = async () => { fetchCalls++; return { ok: false, status: 404, headers: { get: () => null }, json: async () => ({}) } }
    try {
        const detail = await fetchCinemetaDetailResult('tt1234567', 'movie', { interactive: true })
        assert.equal(detail.meta, null)
        assert.ok(fetchCalls >= 1, 'valid id should reach the transport')
    } finally {
        globalThis.fetch = realFetch
    }
})

// --- Backup import: tombstones, rollback snapshot, duplicate ids ----------------

test('backup import: accounts-off filter strips deletedWatchEvents', () => {
    const settings = readSrc('src/lib/export-section-filter.ts')
    const block = settings.slice(settings.indexOf('function applySectionFilter'), settings.indexOf("if (!sections.has('library'))"))
    assert.match(block, /delete data\.deletedWatchEvents/)
})

test('backup import: tombstone-only payloads take the rollback snapshot', () => {
    const source = readSrc('src/store/account/accountImportExport.ts')
    const start = source.indexOf('const willImportWatch')
    const expr = source.slice(start, source.indexOf('const willImportVault', start))
    assert.match(expr, /deletedWatchEvents/)
    assert.match(source, /preImport\.watchEvents !== null/)
})

test('backup import: duplicate account ids are rejected', () => {
    const { readAccountImport } = membershipMod
    assert.throws(
        () => readAccountImport({ accounts: [{ id: 'dup', name: 'A' }, { id: 'dup', name: 'B' }] }),
        /duplicate account IDs/,
    )
    // The normalized merge list carries the same guard, so a repeat can never
    // silently lose the earlier record through Map last-wins.
    const source = readSrc('src/store/account/accountImportExport.ts')
    assert.match(source, /new Set\(normalizedAccounts\.map\(a => a\.id\)\)\.size !== normalizedAccounts\.length/)
})

// --- Notes editor + replay dialog source guards ---------------------------------

test('notes: undo/redo autosave and bulk delete reconciles failures', () => {
    const notes = readSrc('src/pages/NotesPage.tsx')
    const undoStart = notes.indexOf('const handleUndo')
    const undoBlock = notes.slice(undoStart, notes.indexOf('const insertAt', undoStart))
    assert.equal((undoBlock.match(/autosave\(title, history\[ni\]\)/g) || []).length, 2)
    const bulkStart = notes.indexOf('const handleBulkDelete')
    const bulkBody = notes.slice(bulkStart, notes.indexOf('return (', bulkStart))
    assert.match(bulkBody, /catch \{/)
    assert.match(bulkBody, /failedIds/)
    assert.match(bulkBody, /variant: 'destructive'/)
})

// --- cn() surface recipe conflicts --------------------------------------------

test('cn: border and shadow tweaks keep the surface recipe, bg replaces it', () => {
    const { cn } = cnMod
    const dialog = cn('surface-dialog z-[100]', 'border-border/40 shadow-2xl')
    assert.match(dialog, /(^|\s)surface-dialog(\s|$)/, dialog)
    assert.match(dialog, /(^|\s)border-border\/40(\s|$)/, dialog)
    assert.match(dialog, /(^|\s)shadow-2xl(\s|$)/, dialog)

    const card = cn('surface-card', 'border-destructive')
    assert.match(card, /(^|\s)surface-card(\s|$)/, card)
    assert.match(card, /(^|\s)border-destructive(\s|$)/, card)

    const well = cn('surface-well', 'border-primary shadow-sm')
    assert.match(well, /(^|\s)surface-well(\s|$)/, well)
    assert.match(well, /(^|\s)border-primary(\s|$)/, well)
    assert.match(well, /(^|\s)shadow-sm(\s|$)/, well)

    const bgReplaced = cn('surface-card', 'bg-destructive/10')
    assert.ok(!/(^|\s)surface-card(\s|$)/.test(bgReplaced), bgReplaced)
    assert.match(bgReplaced, /(^|\s)bg-destructive\/10(\s|$)/, bgReplaced)

    const surfaceReplaced = cn('bg-card border shadow-md', 'surface-dialog')
    assert.match(surfaceReplaced, /(^|\s)surface-dialog(\s|$)/, surfaceReplaced)
    assert.ok(!/(^|\s)bg-card(\s|$)/.test(surfaceReplaced), surfaceReplaced)
    assert.ok(!/(^|\s)border(\s|$)/.test(surfaceReplaced), surfaceReplaced)
    assert.ok(!/(^|\s)shadow-md(\s|$)/.test(surfaceReplaced), surfaceReplaced)
})

test('replay months dialog uses themed surface', () => {
    const replay = readSrc('src/components/replay/ReplayMonths.tsx')
    assert.match(replay, /surface-dialog/)
    assert.ok(!replay.includes('#0d0d15'))
})

// --- Idle refresh icon guard ---------------------------------------------------

test('icons: no LoaderCircle uses conditional animate-spin', () => {
    const offenders = []
    const visit = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name)
            if (entry.isDirectory()) visit(full)
            else if (/\.(ts|tsx)$/.test(entry.name)) {
                const source = fs.readFileSync(full, 'utf8')
                for (const match of source.matchAll(/<LoaderCircle\b[^>]*?\/?>/g)) {
                    const el = match[0]
                    const spinAt = el.indexOf('animate-spin')
                    if (spinAt >= 0 && /(?:\?|&&)/.test(el.slice(0, spinAt))) {
                        offenders.push(`${path.relative(repoRoot, full)}: ${el.replace(/\s+/g, ' ')}`)
                    }
                }
            }
        }
    }
    visit(path.join(repoRoot, 'src'))
    assert.deepEqual(offenders, [])
})
