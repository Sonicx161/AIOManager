process.env.ENCRYPTION_KEY = 'test-encryption-key-32bytes-long!!'

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'

import { setupTestEnv, cleanupTestEnv, encryptForTest } from './helpers.js'
import { encrypt } from '../crypto.js'
import db from '../db.js'
import { decrypt } from '../crypto.js'
import { FALLBACK_KEYS } from '../keys.js'
import { registerSyncRoutes } from '../routes/sync.js'
import { createSyncWatchSections } from '../lib/sync-watch-sections.js'
import { parseSectionManifest } from '../lib/sync-sections.js'
import { encodeSealedPlaintext, decodeSealedPlaintext, sealListText, openListText } from '../lib/compressed-seal.js'
import { createSealedPlaintextCache } from '../lib/sealed-plaintext-cache.js'
import { SECTION_NAMES } from '../lib/sectioned-envelope.js'
import { writeEncryptedIfChanged } from '../db-guards.js'

const ID = 'domino-r1-ws'
const PW = 'domino-test-password'
const SALT = 'dGVzdC1zYWx0'

let app
let watchSections

const sectionedData = (label) => {
    const sections = {}
    for (const name of SECTION_NAMES) {
        const ct = `${label}-${name}-ciphertext`
        sections[name] = { ct, hash: crypto.createHash('sha256').update(ct).digest('hex') }
    }
    return JSON.stringify({ v: 3, format: 'sectioned', sections })
}

const push = (path, body) => app.inject({
    method: 'POST', url: `/api/sync/${ID}${path}`,
    headers: { 'x-sync-password': PW, 'content-type': 'application/json' },
    payload: body,
})

const pull = () => app.inject({ method: 'GET', url: `/api/sync/${ID}`, headers: { 'x-sync-password': PW } })

const headPlain = async () => {
    const row = await db.get('SELECT value FROM kv_store WHERE key = $1', [ID])
    return row ? JSON.parse(decrypt(row.value, FALLBACK_KEYS)) : null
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

test('split-watch: monolithic head seeds sectioned, pull round-trips, mixed history restores', async () => {
    // Legacy split-watch push: monolithic primary plus inline watch blob.
    const first = await push('/retained-watch', {
        isEncrypted: true, compressed: false, data: 'legacy-primary-ciphertext',
        syncSalt: SALT, watchBlob: 'watch-blob-one',
    })
    assert.equal(first.statusCode, 200, first.body)
    const firstHash = first.json().contentHash
    assert.match(firstHash, /^[a-f0-9]{64}$/)
    let head = await headPlain()
    assert.equal(head.data, 'legacy-primary-ciphertext')
    assert.equal(typeof head.watchSectionRef, 'string')

    // Sectioned split-watch push keeping the same watch blob.
    const env2 = sectionedData('v2')
    const second = await push('/retained-watch', {
        isEncrypted: true, compressed: false, data: env2,
        syncSalt: SALT, retainWatchBlob: true, baseContentHash: firstHash,
    })
    assert.equal(second.statusCode, 200, second.body)
    head = await headPlain()
    const manifest = parseSectionManifest(head)
    assert.ok(manifest, 'head is a section manifest after seeding')
    assert.equal(typeof head.watchSectionRef, 'string')
    const sectionRows = await db.query('SELECT name FROM sync_workspace_sections WHERE workspace = $1', [ID])
    assert.equal(sectionRows.length, SECTION_NAMES.length)

    const pulled = await pull()
    assert.equal(pulled.statusCode, 200, pulled.body)
    const pulledBody = pulled.json()
    assert.equal(pulledBody.data, env2)
    assert.equal(pulledBody.watchBlob, 'watch-blob-one')
    assert.equal(pulledBody.watchSectionRef, undefined)

    // Force the next archive to be spaced, then push a third sectioned version.
    await db.run('UPDATE kv_store_history SET archived_at = $1 WHERE key = $2', [Date.now() - 11 * 60 * 1000, ID])
    const env3 = sectionedData('v3')
    const third = await push('/retained-watch', {
        isEncrypted: true, compressed: false, data: env3,
        syncSalt: SALT, retainWatchBlob: true, baseContentHash: second.json().contentHash,
    })
    assert.equal(third.statusCode, 200, third.body)
    const history = await db.query('SELECT value FROM kv_store_history WHERE key = $1 ORDER BY archived_at DESC', [ID])
    assert.ok(history.length >= 1)
    const newestHistory = JSON.parse(decrypt(history[0].value, FALLBACK_KEYS))
    assert.ok(parseSectionManifest(newestHistory), 'archived head is the small manifest, not the envelope')

    // Restore newest history (mixed with the older monolithic row still present).
    const restored = await app.inject({
        method: 'POST', url: `/api/sync/${ID}/restore`, headers: { 'x-sync-password': PW },
    })
    assert.equal(restored.statusCode, 200, restored.body)
    const afterRestore = await pull()
    assert.equal(afterRestore.json().data, env2)
    assert.equal(afterRestore.json().watchBlob, 'watch-blob-one')

    // Legacy monolithic client still pushes and pulls cleanly afterwards.
    const legacyHash = (await headPlain(), afterRestore.headers.etag)
    const legacy = await push('', {
        isEncrypted: true, compressed: false, data: 'legacy-again-ciphertext',
        syncSalt: SALT, syncedAt: new Date().toISOString(), force: true,
    })
    assert.equal(legacy.statusCode, 200, legacy.body)
    const legacyPull = await pull()
    assert.equal(legacyPull.json().data, 'legacy-again-ciphertext')
    assert.ok(legacyHash)
})

test('watch prune: guard, referenced kept, orphan pruned, fail-closed, invalidation', async () => {
    const WS = 'domino-watch-ws'
    const savedMin = process.env.SYNC_WATCH_SECTION_PRUNE_MIN_ROWS
    const hashOf = (s) => crypto.createHash('sha256').update(s).digest('hex')
    const outer = (ref) => encryptForTest(JSON.stringify({ isEncrypted: true, data: 'x', watchSectionRef: ref }))
    try {
        const ws = await createSyncWatchSections(db)
        const revs = {}
        const now = Date.now()
        // Section rows FK-reference kv_store, so the head row lands first.
        await db.run(
            'INSERT INTO kv_store (key, value, password, updated_at, content_hash, content_hint) VALUES ($1, $2, $3, $4, $5, $6)',
            [WS, outer('seed'), 'pw', now, hashOf('head-seed'), null],
        )
        await db.tx(async (tx) => {
            for (const name of ['a', 'b', 'c']) revs[name] = await ws.store(tx, WS, `blob-${name}`)
        })
        await db.run(
            'UPDATE kv_store SET value = $1, content_hash = $2 WHERE key = $3',
            [outer(revs.a), hashOf('head-a'), WS],
        )
        await db.run(
            'INSERT INTO kv_store_history (key, value, password, updated_at, content_hash, archived_at) VALUES ($1, $2, $3, $4, $5, $6)',
            [WS, outer(revs.b), 'pw', now - 1000, hashOf('hist-b'), now - 1000],
        )
        const present = async () => (await db.query(
            'SELECT revision FROM sync_checkpoint_watch_sections WHERE workspace = $1', [WS],
        )).map(r => r.revision)

        // Default guard (64): nothing pruned even though c is orphaned.
        delete process.env.SYNC_WATCH_SECTION_PRUNE_MIN_ROWS
        await db.tx(tx => ws.prune(tx, WS))
        assert.equal((await present()).length, 3)

        // Guard lowered: a (head) and b (history) kept, c pruned.
        process.env.SYNC_WATCH_SECTION_PRUNE_MIN_ROWS = '0'
        await db.tx(async (tx) => { revs.c2 = await ws.store(tx, WS, 'blob-c2') })
        await db.tx(tx => ws.prune(tx, WS))
        let kept = await present()
        assert.ok(kept.includes(revs.a) && kept.includes(revs.b), 'referenced sections retained')
        assert.ok(!kept.includes(revs.c) && !kept.includes(revs.c2), 'orphaned sections pruned')

        // Unreadable history row: pruning must fail closed and keep everything.
        await db.run(
            'INSERT INTO kv_store_history (key, value, password, updated_at, content_hash, archived_at) VALUES ($1, $2, $3, $4, $5, $6)',
            [WS, encrypt(JSON.stringify({ watchSectionRef: revs.c }), 'wrong-key-for-test'), 'pw', now - 2000, hashOf('hist-bad'), now - 2000],
        )
        await db.tx(tx => ws.prune(tx, WS))
        kept = await present()
        assert.ok(kept.includes(revs.a), 'fail-closed keeps referenced sections')

        // Remove the bad row and point the head at d: cache identities change,
        // d survives and a is now pruned.
        await db.run('DELETE FROM kv_store_history WHERE content_hash = $1', [hashOf('hist-bad')])
        await db.tx(async (tx) => { revs.d = await ws.store(tx, WS, 'blob-d') })
        await db.run(
            'UPDATE kv_store SET value = $1, content_hash = $2, updated_at = $3 WHERE key = $4',
            [outer(revs.d), hashOf('head-d'), now + 5000, WS],
        )
        await db.tx(tx => ws.prune(tx, WS))
        kept = await present()
        assert.ok(kept.includes(revs.d) && kept.includes(revs.b), 'new head ref survives invalidation')
        assert.ok(!kept.includes(revs.a), 'superseded head ref pruned')
    } finally {
        if (savedMin === undefined) delete process.env.SYNC_WATCH_SECTION_PRUNE_MIN_ROWS
        else process.env.SYNC_WATCH_SECTION_PRUNE_MIN_ROWS = savedMin
    }
})

test('compressed seal: br1 and legacy round-trip, rotation, corrupt fails closed', () => {
    const list = JSON.stringify([{ transportUrl: 'https://x.example/manifest.json', manifest: { id: 'x', name: 'X', description: 'd'.repeat(4096) } }])
    const sealed = sealListText(list, 'key-one')
    const rawPlain = decrypt(sealed, ['key-one'])
    assert.ok(rawPlain.startsWith('br1:'), 'large list is compressed before encrypt')
    assert.ok(sealed.length < list.length, 'sealed form is smaller than plaintext JSON')
    assert.equal(openListText(sealed, ['key-two', 'key-one']), list, 'rotation fallback opens br1')

    const legacy = encrypt(list, 'key-one')
    assert.equal(openListText(legacy, ['key-two', 'key-one']), list, 'legacy uncompressed opens identically')

    const small = JSON.stringify([])
    assert.equal(encodeSealedPlaintext(small), small, 'tiny lists stay plain')
    assert.equal(decodeSealedPlaintext('[{"a":1}]'), '[{"a":1}]', 'non-marker passthrough')
    assert.equal(openListText(encrypt('br1:@@@not-brotli@@@', 'key-one'), ['key-one']), null, 'corrupt br1 fails closed')
    assert.equal(openListText(encrypt(list, 'key-one'), ['wrong-key']), null, 'wrong key fails closed')
})

test('sealed cache decodes br1 so plaintext hashes match the JSON gate', () => {
    const list = [{ transportUrl: 'https://x.example/', manifest: { id: 'x', description: 'e'.repeat(2048) } }]
    const json = JSON.stringify(list)
    const sealed = sealListText(json, 'key-one')
    const cache = createSealedPlaintextCache({ decrypt, decode: decodeSealedPlaintext, fallbackKeys: () => ['key-one'] })
    const entry = cache.cachedDecryptSealed(sealed, 'user-1')
    assert.equal(entry.plaintext, json)
    assert.equal(entry.plaintextHash, crypto.createHash('sha256').update(json).digest('hex'))
    assert.deepEqual(entry.parsed, list)
    assert.equal(cache.peekCachedSealed(sealed).plaintextHash, entry.plaintextHash)
})

test('canonical push stores br1 at rest and identical re-push does not rewrite', async () => {
    const WS2 = 'domino-canon-ws'
    const addons = [{ transportUrl: 'https://x.example/manifest.json', manifest: { id: 'x', name: 'X', description: 'f'.repeat(4096) } }]
    const body = {
        isEncrypted: true, compressed: false, data: 'primary-ct-2', syncSalt: SALT,
        canonicalAddons: { 'acct-1': addons }, force: true,
    }
    const headers = { 'x-sync-password': PW, 'content-type': 'application/json' }
    const first = await app.inject({ method: 'POST', url: `/api/sync/${WS2}`, headers, payload: body })
    assert.equal(first.statusCode, 200, first.body)
    const row1 = await db.get('SELECT addon_list, updated_at FROM account_canonical_addons WHERE account_id = $1 AND sync_user = $2', ['acct-1', WS2])
    assert.ok(row1?.addon_list, 'canonical row stored')
    assert.ok(decrypt(row1.addon_list, FALLBACK_KEYS).startsWith('br1:'), 'stored compressed')
    assert.equal(openListText(row1.addon_list), JSON.stringify(addons), 'stored bytes round-trip exactly')

    const second = await app.inject({ method: 'POST', url: `/api/sync/${WS2}`, headers, payload: body })
    assert.equal(second.statusCode, 200, second.body)
    assert.equal(second.json().canonical?.['acct-1'], 'unchanged')
    const row2 = await db.get('SELECT updated_at FROM account_canonical_addons WHERE account_id = $1 AND sync_user = $2', ['acct-1', WS2])
    assert.equal(row2.updated_at, row1.updated_at, 'identical sync does not rewrite the row')
})

test('db-guards: br1 row unchanged skips rewrite, changed JSON reseals br1', async () => {
    const accountId = 'acct-guards'
    const syncUser = 'domino-guards-ws'
    const addons = [{ transportUrl: 'https://x.example/manifest.json', manifest: { id: 'x', name: 'X', description: 'g'.repeat(4096) } }]
    const json = JSON.stringify(addons)
    const seededAt = 1700000000000
    const seeded = sealListText(json)
    assert.ok(decrypt(seeded, FALLBACK_KEYS).startsWith('br1:'), 'seeded row is compressed')
    await db.run('DELETE FROM account_canonical_addons WHERE account_id = $1 AND sync_user = $2', [accountId, syncUser])
    await db.run(
        'INSERT INTO account_canonical_addons (account_id, sync_user, addon_list, updated_at) VALUES ($1, $2, $3, $4)',
        [accountId, syncUser, seeded, seededAt],
    )
    const where = () => ({ sql: 'account_id = $1 AND sync_user = $2', params: [accountId, syncUser] })
    const same = await writeEncryptedIfChanged(
        'account_canonical_addons', where(), 'addon_list', json,
        { alsoSet: { updated_at: seededAt + 1000 }, decode: openListText, encode: sealListText },
    )
    assert.equal(same.outcome, 'unchanged')
    assert.equal(same.written, false)
    const defaulted = await writeEncryptedIfChanged(
        'account_canonical_addons', where(), 'addon_list', json,
        { alsoSet: { updated_at: seededAt + 1000 } },
    )
    assert.equal(defaulted.outcome, 'unchanged', 'default hooks are decode-aware too')
    const row1 = await db.get('SELECT addon_list, updated_at FROM account_canonical_addons WHERE account_id = $1 AND sync_user = $2', [accountId, syncUser])
    assert.equal(row1.addon_list, seeded, 'identical JSON does not rewrite the row')
    assert.equal(Number(row1.updated_at), seededAt, 'identical JSON does not bump updated_at')

    const changedJson = JSON.stringify([{ ...addons[0], manifest: { ...addons[0].manifest, description: 'h'.repeat(4096) } }])
    const wrote = await writeEncryptedIfChanged(
        'account_canonical_addons', where(), 'addon_list', changedJson,
        { alsoSet: { updated_at: seededAt + 2000 }, decode: openListText, encode: sealListText },
    )
    assert.equal(wrote.outcome, 'written')
    assert.equal(wrote.written, true)
    const row2 = await db.get('SELECT addon_list, updated_at FROM account_canonical_addons WHERE account_id = $1 AND sync_user = $2', [accountId, syncUser])
    assert.equal(Number(row2.updated_at), seededAt + 2000)
    assert.ok(decrypt(row2.addon_list, FALLBACK_KEYS).startsWith('br1:'), 'changed JSON writes a compressed row')
    assert.equal(openListText(row2.addon_list), changedJson, 'changed row reads back identically')
})
