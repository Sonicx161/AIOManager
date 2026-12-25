process.env.ENCRYPTION_KEY = 'test-encryption-key-32bytes-long!!'

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'

import { setupTestEnv, cleanupTestEnv } from './helpers.js'
import db from '../db.js'
import { decrypt } from '../crypto.js'
import { FALLBACK_KEYS } from '../keys.js'
import { registerSyncRoutes } from '../routes/sync.js'
import { createSyncWatchSections } from '../lib/sync-watch-sections.js'
import { parseSyncSectionHashesHeader } from '../lib/sync-sections.js'
import { SECTION_NAMES } from '../lib/sectioned-envelope.js'

const PW = 'domino-r2-password'
const SALT = 'dGVzdC1zYWx0LXIy'

let app
let watchSections

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex')

const sectionedData = (label, overrides = {}) => {
    const sections = {}
    for (const name of SECTION_NAMES) {
        const ct = overrides[name] ?? `${label}-${name}-ciphertext`
        sections[name] = { ct, hash: sha(ct) }
    }
    return JSON.stringify({ v: 3, format: 'sectioned', sections })
}

const hashesOf = (envelopeStr) => {
    const env = JSON.parse(envelopeStr)
    return Object.fromEntries(SECTION_NAMES.map(name => [name, env.sections[name].hash]))
}

const headerOf = (envelopeStr) => SECTION_NAMES.map(name => hashesOf(envelopeStr)[name]).join(',')

const push = (ws, path, body) => app.inject({
    method: 'POST', url: `/api/sync/${ws}${path}`,
    headers: { 'x-sync-password': PW, 'content-type': 'application/json' },
    payload: body,
})

const pull = (ws, headers = {}) => app.inject({
    method: 'GET', url: `/api/sync/${ws}`,
    headers: { 'x-sync-password': PW, ...headers },
})

const pushSectioned = async (ws, env, extra = {}) => {
    const res = await push(ws, '', {
        isEncrypted: true, compressed: false, data: env,
        syncSalt: SALT, syncedAt: new Date().toISOString(), force: true, ...extra,
    })
    assert.equal(res.statusCode, 200, res.body)
    return res.json().contentHash
}

// Faithful client merge over the real wire payload: null means retry full.
function clientMerge(cachedEnvStr, deltaBody) {
    const cached = JSON.parse(cachedEnvStr).sections
    const delta = JSON.parse(deltaBody.data)
    if (deltaBody.sectionDelta !== true || delta.format !== 'sectioned-delta') return null
    const merged = {}
    for (const name of SECTION_NAMES) {
        if (delta.sections[name]) {
            if (delta.sections[name].hash !== deltaBody.sectionHashes[name]) return null
            merged[name] = delta.sections[name]
        } else {
            if (!cached[name] || cached[name].hash !== deltaBody.sectionHashes[name]) return null
            merged[name] = cached[name]
        }
    }
    return merged
}

before(async () => {
    app = await setupTestEnv()
    const rateLimit = (await import('@fastify/rate-limit')).default
    await app.register(rateLimit, { global: false })
    watchSections = await createSyncWatchSections(db)
    registerSyncRoutes(app, { watchSections })
    await app.ready()
})

after(async () => {
    await app.close().catch(() => {})
    cleanupTestEnv()
})

test('header parser: strict 8-hash order, malformed ignored', () => {
    const env = sectionedData('parse')
    assert.deepEqual(parseSyncSectionHashesHeader(headerOf(env)), hashesOf(env))
    assert.equal(parseSyncSectionHashesHeader(''), null)
    assert.equal(parseSyncSectionHashesHeader(undefined), null)
    assert.equal(parseSyncSectionHashesHeader('abc'), null)
    assert.equal(parseSyncSectionHashesHeader(headerOf(env).split(',').slice(0, 7).join(',')), null)
    assert.equal(parseSyncSectionHashesHeader(`${headerOf(env)},${sha('extra')}`), null)
    assert.equal(parseSyncSectionHashesHeader(headerOf(env).replace(/[a-f]/, 'g')), null)
})

test('delta pull: one changed section, exact reassembly, cache never poisoned', async () => {
    const WS = 'domino-r2-delta-ws'
    const env1 = sectionedData('d2-v1')
    await pushSectioned(WS, env1)
    const env2 = sectionedData('d2-v1', { notes: 'd2-v2-notes-ciphertext' })
    const etag2 = await pushSectioned(WS, env2)

    const deltaRes = await pull(WS, { 'x-sync-section-hashes': headerOf(env1) })
    assert.equal(deltaRes.statusCode, 200, deltaRes.body)
    const delta = deltaRes.json()
    assert.equal(delta.sectionDelta, true)
    assert.deepEqual(delta.sectionHashes, hashesOf(env2))
    const deltaEnv = JSON.parse(delta.data)
    assert.equal(deltaEnv.format, 'sectioned-delta')
    assert.deepEqual(Object.keys(deltaEnv.sections), ['notes'])
    assert.equal(deltaEnv.sections.notes.ct, 'd2-v2-notes-ciphertext')
    assert.equal(deltaRes.headers.etag, etag2)
    assert.match(deltaRes.headers.vary || '', /X-Sync-Section-Hashes/)
    assert.match(deltaRes.headers['cache-control'] || '', /no-store/)
    assert.deepEqual(clientMerge(env1, delta), JSON.parse(env2).sections)

    // A legacy pull right after must get the full envelope, not the delta.
    const fullRes = await pull(WS)
    assert.equal(fullRes.statusCode, 200)
    assert.equal(fullRes.json().sectionDelta, undefined)
    assert.equal(fullRes.json().data, env2)

    // And a delta pull after that must not be served the cached full body.
    const deltaAgain = await pull(WS, { 'x-sync-section-hashes': headerOf(env1) })
    assert.equal(deltaAgain.json().sectionDelta, true)
    assert.deepEqual(Object.keys(JSON.parse(deltaAgain.json().data).sections), ['notes'])
})

test('delta pull: zero changed sections and matching ETag still 304', async () => {
    const WS = 'domino-r2-zero-ws'
    const env = sectionedData('d2-zero')
    const etag = await pushSectioned(WS, env)

    const notModified = await pull(WS, {
        'x-sync-section-hashes': headerOf(env),
        'if-none-match': etag,
    })
    assert.equal(notModified.statusCode, 304)
    assert.equal(notModified.headers.etag, etag)

    const emptyDelta = await pull(WS, { 'x-sync-section-hashes': headerOf(env) })
    assert.equal(emptyDelta.statusCode, 200, emptyDelta.body)
    assert.equal(emptyDelta.json().sectionDelta, true)
    assert.deepEqual(JSON.parse(emptyDelta.json().data).sections, {})
    assert.deepEqual(clientMerge(env, emptyDelta.json()), JSON.parse(env).sections)
})

test('delta pull: stale or tampered hashes get every needed section', async () => {
    const WS = 'domino-r2-stale-ws'
    const env1 = sectionedData('d2-stale-v1')
    await pushSectioned(WS, env1)
    const env2 = sectionedData('d2-stale-v1', { accounts: 'd2-stale-v2-accounts-ct' })
    await pushSectioned(WS, env2)

    // All-wrong claims: server owes every section, client merge still exact.
    const claim = SECTION_NAMES.map(() => sha('not-the-section')).join(',')
    const res = await pull(WS, { 'x-sync-section-hashes': claim })
    assert.equal(res.statusCode, 200, res.body)
    assert.equal(res.json().sectionDelta, true)
    assert.deepEqual(
        Object.keys(JSON.parse(res.json().data).sections).sort(),
        [...SECTION_NAMES].sort(),
    )
    assert.deepEqual(clientMerge(env2, res.json()), JSON.parse(env2).sections)

    // A claim matching a section the client does not hold locally: the merge
    // (and therefore the real client) must reject and retry full.
    const lyingClaim = SECTION_NAMES.map(name => (name === 'vault' ? hashesOf(env2).vault : sha(`missing-${name}`))).join(',')
    const lying = await pull(WS, { 'x-sync-section-hashes': lyingClaim })
    assert.equal(lying.json().sectionDelta, true)
    const cachedMissing = JSON.parse(env1)
    delete cachedMissing.sections.vault
    assert.equal(clientMerge(JSON.stringify(cachedMissing), lying.json()), null)
    const full = await pull(WS)
    assert.equal(full.json().data, env2)

    // Garbage header is not a delta request at all: plain full response.
    const garbage = await pull(WS, { 'x-sync-section-hashes': 'not-a-hash-list' })
    assert.equal(garbage.json().sectionDelta, undefined)
    assert.equal(garbage.json().data, env2)
})

test('delta pull: monolithic head ignores the header entirely', async () => {
    const WS = 'domino-r2-mono-ws'
    const res = await push(WS, '', {
        isEncrypted: true, compressed: false, data: 'mono-ciphertext',
        syncSalt: SALT, syncedAt: new Date().toISOString(), force: true,
    })
    assert.equal(res.statusCode, 200, res.body)
    const pulled = await pull(WS, { 'x-sync-section-hashes': SECTION_NAMES.map(() => sha('x')).join(',') })
    assert.equal(pulled.statusCode, 200, pulled.body)
    assert.equal(pulled.json().data, 'mono-ciphertext')
    assert.equal(pulled.json().sectionDelta, undefined)
})

test('delta pull: split-watch head, with and without known-watch', async () => {
    const WS = 'domino-r2-split-ws'
    const first = await push(WS, '/retained-watch', {
        isEncrypted: true, compressed: false, data: 'split-primary-ct',
        syncSalt: SALT, watchBlob: 'split-watch-blob',
    })
    assert.equal(first.statusCode, 200, first.body)
    const env1 = sectionedData('d2-split-v1')
    const second = await push(WS, '/retained-watch', {
        isEncrypted: true, compressed: false, data: env1,
        syncSalt: SALT, retainWatchBlob: true, baseContentHash: first.json().contentHash,
    })
    assert.equal(second.statusCode, 200, second.body)
    const env2 = sectionedData('d2-split-v1', { settings: 'd2-split-v2-settings-ct' })
    const third = await push(WS, '/retained-watch', {
        isEncrypted: true, compressed: false, data: env2,
        syncSalt: SALT, retainWatchBlob: true, baseContentHash: second.json().contentHash,
    })
    assert.equal(third.statusCode, 200, third.body)

    const deltaRes = await pull(WS, { 'x-sync-section-hashes': headerOf(env1) })
    assert.equal(deltaRes.statusCode, 200, deltaRes.body)
    const delta = deltaRes.json()
    assert.equal(delta.sectionDelta, true)
    assert.deepEqual(Object.keys(JSON.parse(delta.data).sections), ['settings'])
    assert.equal(delta.watchBlob, 'split-watch-blob')
    assert.deepEqual(clientMerge(env1, delta), JSON.parse(env2).sections)

    // Known-watch plus delta: watch blob omitted, sections still delta-only.
    const digest = sha('split-watch-blob')
    const knownRes = await pull(WS, {
        'x-sync-section-hashes': headerOf(env1),
        'x-sync-known-watch': digest,
        'if-none-match': sha('some-other-revision'),
    })
    assert.equal(knownRes.statusCode, 200, knownRes.body)
    const known = knownRes.json()
    assert.equal(known.sectionDelta, true)
    assert.equal(known.retainedWatchBlob, digest)
    assert.equal(known.watchBlob, undefined)
    assert.deepEqual(Object.keys(JSON.parse(known.data).sections), ['settings'])
})

test('delta pull: salt rotation on the wire still returns exact sections', async () => {
    const WS = 'domino-r2-rotate-ws'
    const env1 = sectionedData('d2-rot-v1')
    await pushSectioned(WS, env1)
    // Every section reseals under a new salt: hashes all change.
    const env2 = sectionedData('d2-rot-v2')
    const rotated = await push(WS, '', {
        isEncrypted: true, compressed: false, data: env2,
        syncSalt: 'cm90YXRlZC1zYWx0', syncedAt: new Date().toISOString(), force: true,
    })
    assert.equal(rotated.statusCode, 200, rotated.body)
    const res = await pull(WS, { 'x-sync-section-hashes': headerOf(env1) })
    assert.equal(res.json().sectionDelta, true)
    assert.deepEqual(
        Object.keys(JSON.parse(res.json().data).sections).sort(),
        [...SECTION_NAMES].sort(),
    )
    assert.deepEqual(clientMerge(env2, res.json()), JSON.parse(env2).sections)
    const row = await db.get('SELECT value FROM kv_store WHERE key = $1', [WS])
    const head = JSON.parse(decrypt(row.value, FALLBACK_KEYS))
    assert.equal(head.syncSalt, 'cm90YXRlZC1zYWx0')
})
