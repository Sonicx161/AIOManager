process.env.ENCRYPTION_KEY = 'test-encryption-key-32bytes-long!!'

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { stripTypeScriptTypes } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { setupTestEnv, cleanupTestEnv } from './helpers.js'
import db from '../db.js'
import { decrypt } from '../crypto.js'
import { FALLBACK_KEYS } from '../keys.js'
import { registerSyncRoutes } from '../routes/sync.js'
import { createSyncWatchSections } from '../lib/sync-watch-sections.js'
import { parseSectionReuseEnvelope, claimsSectionReuseEnvelope } from '../lib/sync-sections.js'
import { SECTION_NAMES } from '../lib/sectioned-envelope.js'
import { openListText } from '../lib/compressed-seal.js'

const PW = 'domino-r3-password'
const SALT = 'dGVzdC1zYWx0LXIy'

let app
let watchSections
let tsHelpers = null
let tsBundleDir = null

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex')

const sectionedData = (label, overrides = {}, pad = 2000) => {
    const sections = {}
    for (const name of SECTION_NAMES) {
        const ct = overrides[name] ?? `${label}-${name}-${'y'.repeat(pad)}`
        sections[name] = { ct, hash: sha(ct) }
    }
    return JSON.stringify({ v: 3, format: 'sectioned', sections })
}

const hashesOf = (envelopeStr) => {
    const env = JSON.parse(envelopeStr)
    return Object.fromEntries(SECTION_NAMES.map(name => [name, env.sections[name].hash]))
}

const reuseData = (fullEnvStr, certifiedEnvStr) => {
    const full = JSON.parse(fullEnvStr).sections
    const certified = hashesOf(certifiedEnvStr)
    const sections = {}
    for (const name of SECTION_NAMES) {
        if (full[name].hash !== certified[name]) sections[name] = full[name]
    }
    return JSON.stringify({ v: 3, format: 'sectioned-reuse', sections, hashes: hashesOf(fullEnvStr) })
}

const push = (ws, pathSuffix, body) => app.inject({
    method: 'POST', url: `/api/sync/${ws}${pathSuffix}`,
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

const pushReuse = (ws, reuseStr, extra = {}, pathSuffix = '') => push(ws, pathSuffix, {
    isEncrypted: true, compressed: false, data: reuseStr,
    syncSalt: SALT, syncedAt: new Date().toISOString(), force: true, ...extra,
})

const kvRow = (ws) => db.get('SELECT value, content_hash FROM kv_store WHERE key = $1', [ws])
const historyCount = async (ws) => Number((await db.get('SELECT COUNT(*) AS n FROM kv_store_history WHERE key = $1', [ws])).n)
const sectionCount = async (ws) => Number((await db.get('SELECT COUNT(*) AS n FROM sync_workspace_sections WHERE workspace = $1', [ws])).n)
const canonicalRow = (ws, acct) => db.get('SELECT addon_list FROM account_canonical_addons WHERE sync_user = $1 AND account_id = $2', [ws, acct])

const addonsFor = (tag) => [{ transportUrl: 'https://x.example/manifest.json', manifest: { id: 'x', name: 'X', description: tag.repeat(64) } }]

before(async () => {
    app = await setupTestEnv()
    const rateLimit = (await import('@fastify/rate-limit')).default
    await app.register(rateLimit, { global: false })
    watchSections = await createSyncWatchSections(db)
    registerSyncRoutes(app, { watchSections })
    await app.ready()

    // Load real TS helpers via Node's built-in type stripper (no root esbuild needed).
    const libDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/lib')
    tsBundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-reuse-ts-'))
    const stripTo = (name, rewrite = s => s) => {
        const src = fs.readFileSync(path.join(libDir, `${name}.ts`), 'utf8')
        const js = rewrite(stripTypeScriptTypes(src, { mode: 'strip' }))
        fs.writeFileSync(path.join(tsBundleDir, `${name}.mjs`), js)
    }
    stripTo('base64')
    stripTo('sync-payload-codec', s => s.replace("'./base64.ts'", "'./base64.mjs'"))
    stripTo('sync-sections', s => s.replace("'./sync-payload-codec'", "'./sync-payload-codec.mjs'"))
    tsHelpers = await import(pathToFileURL(path.join(tsBundleDir, 'sync-sections.mjs')).href)
})

after(async () => {
    await app.close().catch(() => {})
    cleanupTestEnv()
    if (tsBundleDir) fs.rmSync(tsBundleDir, { recursive: true, force: true })
})

test('TS helpers: build/parse reuse envelopes (1 changed, 0 changed, all changed)', () => {
    assert.ok(tsHelpers, 'TS bundle loaded')
    const env1 = sectionedData('ts-r3-v1')
    const env2 = sectionedData('ts-r3-v1', { accounts: 'ts-r3-v2-accounts-ct' })
    const sections2 = JSON.parse(env2).sections
    const certified = hashesOf(env1)

    const one = tsHelpers.buildSectionReuseEnvelope(sections2, certified)
    assert.equal(one.format, 'sectioned-reuse')
    assert.deepEqual(Object.keys(one.sections), ['accounts'])
    assert.deepEqual(one.hashes, hashesOf(env2))
    assert.deepEqual(tsHelpers.parseSectionReuseEnvelope(JSON.stringify(one)), one)

    const zero = tsHelpers.buildSectionReuseEnvelope(JSON.parse(env1).sections, certified)
    assert.deepEqual(zero.sections, {})
    assert.deepEqual(zero.hashes, certified)

    const envAll = sectionedData('ts-r3-allnew')
    assert.equal(tsHelpers.buildSectionReuseEnvelope(JSON.parse(envAll).sections, certified), null)
    assert.equal(tsHelpers.buildSectionReuseEnvelope(sections2, null), null)
    assert.equal(tsHelpers.buildSectionReuseEnvelope(sections2, { accounts: certified.accounts }), null)
    assert.equal(tsHelpers.buildSectionReuseEnvelope({ ...sections2, notes: { ct: '', hash: sha('x') } }, certified), null)

    const tampered = JSON.parse(JSON.stringify(one))
    tampered.sections.accounts.hash = sha('tampered')
    assert.equal(tsHelpers.parseSectionReuseEnvelope(JSON.stringify(tampered)), null)
    const unknown = JSON.parse(JSON.stringify(one))
    unknown.sections.evil = { ct: 'x', hash: sha('x') }
    assert.equal(tsHelpers.parseSectionReuseEnvelope(JSON.stringify(unknown)), null)
    assert.equal(tsHelpers.parseSectionReuseEnvelope(env2), null)
    assert.equal(tsHelpers.parseSectionReuseEnvelope('not json'), null)
    assert.equal(tsHelpers.parseSectionReuseEnvelope(null), null)
})

test('TS helpers: delta parse/merge and headers exercise the real code', () => {
    const env1 = sectionedData('ts-delta-v1', {}, 10)
    const env2 = sectionedData('ts-delta-v1', { notes: 'ts-delta-v2-notes' }, 10)
    const sections1 = JSON.parse(env1).sections
    const hashes1 = hashesOf(env1)
    const hashes2 = hashesOf(env2)

    assert.equal(tsHelpers.sectionHashesHeader(hashes1, sections1), SECTION_NAMES.map(n => hashes1[n]).join(','))
    assert.equal(tsHelpers.sectionHashesHeader({ ...hashes1, notes: sha('other') }, sections1), null)
    assert.equal(tsHelpers.sectionHashesHeader(hashes1, { ...sections1, vault: undefined }), null)
    assert.equal(tsHelpers.sectionHashesHeader(null, sections1), null)

    assert.deepEqual(tsHelpers.changedSections(hashes1, hashes1), [])
    assert.deepEqual(tsHelpers.changedSections(hashes2, hashes1), ['notes'])
    assert.equal(tsHelpers.changedSections(hashes2, null).length, 8)

    const deltaStr = JSON.stringify({ v: 3, format: 'sectioned-delta', sections: { notes: JSON.parse(env2).sections.notes } })
    const parsed = tsHelpers.parseSectionDeltaEnvelope(deltaStr, hashes2)
    assert.ok(parsed)
    assert.deepEqual(tsHelpers.mergeSectionDelta(sections1, hashes1, parsed), JSON.parse(env2))
    assert.equal(tsHelpers.mergeSectionDelta({ ...sections1, vault: undefined }, hashes1, parsed), null)
    assert.equal(tsHelpers.mergeSectionDelta(sections1, { ...hashes1, vault: sha('stale') }, parsed), null)
    assert.equal(tsHelpers.mergeSectionDelta(null, hashes1, parsed), null)
    const badDelta = tsHelpers.parseSectionDeltaEnvelope(deltaStr, { ...hashes2, notes: sha('lies') })
    assert.equal(badDelta, null)
    const emptyParsed = tsHelpers.parseSectionDeltaEnvelope(JSON.stringify({ v: 3, format: 'sectioned-delta', sections: {} }), hashes1)
    assert.deepEqual(tsHelpers.mergeSectionDelta(sections1, hashes1, emptyParsed), JSON.parse(env1))
})

test('server reuse parser: strict hashes and section-hash binding', () => {
    const env1 = sectionedData('srv-parse-v1', {}, 10)
    const env2 = sectionedData('srv-parse-v1', { notes: 'srv-parse-v2-notes' }, 10)
    const ok = parseSectionReuseEnvelope(reuseData(env2, env1))
    assert.equal(ok.format, 'sectioned-reuse')
    assert.deepEqual(Object.keys(ok.sections), ['notes'])
    const tampered = JSON.parse(reuseData(env2, env1))
    tampered.sections.notes.hash = sha('nope')
    assert.equal(parseSectionReuseEnvelope(JSON.stringify(tampered)), null)
    const shortHashes = JSON.parse(reuseData(env2, env1))
    delete shortHashes.hashes.vault
    assert.equal(parseSectionReuseEnvelope(JSON.stringify(shortHashes)), null)
    assert.equal(parseSectionReuseEnvelope(env2), null)
    assert.equal(parseSectionReuseEnvelope(''), null)
})

test('reuse push: one changed section, exact pull equality and canonical side effects', async () => {
    const WS = 'domino-r3-reuse-ws'
    const env1 = sectionedData('r3-v1')
    await pushSectioned(WS, env1)
    const env2 = sectionedData('r3-v1', { accounts: 'r3-v2-accounts-ct-padded' })
    const reuseStr = reuseData(env2, env1)
    assert.ok(reuseStr.length < env2.length / 3, `reuse wire ${reuseStr.length} vs full ${env2.length}`)

    const addons = addonsFor('canon-r3')
    const res = await pushReuse(WS, reuseStr, { canonicalAddons: { 'acct-r3': addons } })
    assert.equal(res.statusCode, 200, res.body)
    assert.equal(res.json().success, true)

    const pulled = await pull(WS)
    assert.equal(pulled.statusCode, 200, pulled.body)
    assert.equal(pulled.json().data, env2)

    const canon = await canonicalRow(WS, 'acct-r3')
    assert.ok(canon?.addon_list, 'canonical row stored by reuse push')
    assert.equal(openListText(canon.addon_list), JSON.stringify(addons))
    assert.equal(res.json().canonical?.['acct-r3'], 'applied')

    const head = JSON.parse(decrypt((await kvRow(WS)).value, FALLBACK_KEYS))
    assert.equal(head.format, 'sectioned-split')
    assert.deepEqual(Object.fromEntries(Object.entries(head.sections).map(([n, r]) => [n, r.revision])), hashesOf(env2))
})

test('reuse push built by the real TS helper interoperates', async () => {
    const WS = 'domino-r3-ts-ws'
    const env1 = sectionedData('r3-ts-v1')
    await pushSectioned(WS, env1)
    const env2 = sectionedData('r3-ts-v1', { notes: 'r3-ts-v2-notes-ct' })
    const built = tsHelpers.buildSectionReuseEnvelope(JSON.parse(env2).sections, hashesOf(env1))
    assert.ok(built)
    const res = await pushReuse(WS, JSON.stringify(built))
    assert.equal(res.statusCode, 200, res.body)
    assert.equal((await pull(WS)).json().data, env2)
})

test('reuse push: zero changed sections still stores the exact manifest', async () => {
    const WS = 'domino-r3-zero-ws'
    const env1 = sectionedData('r3-zero')
    await pushSectioned(WS, env1)
    const addons = addonsFor('zero-r3')
    const res = await pushReuse(WS, reuseData(env1, env1), { canonicalAddons: { 'acct-zero': addons } })
    assert.equal(res.statusCode, 200, res.body)
    assert.equal((await pull(WS)).json().data, env1)
    const canon = await canonicalRow(WS, 'acct-zero')
    assert.ok(canon?.addon_list, 'canonical side effect ran on zero-change reuse')
})

test('reuse push: fail-closed 409 MISSING_SECTIONS with zero mutation', async () => {
    const WS = 'domino-r3-missing-ws'
    const env1 = sectionedData('r3-miss-v1')
    await pushSectioned(WS, env1)
    const env2 = sectionedData('r3-miss-v1', { accounts: 'r3-miss-v2-accounts-ct' })

    await db.run('DELETE FROM sync_workspace_sections WHERE workspace = $1 AND name = $2', [WS, 'notes'])
    const beforeKv = await kvRow(WS)
    const beforeHist = await historyCount(WS)
    const beforeSections = await sectionCount(WS)

    const res = await pushReuse(WS, reuseData(env2, env1), { canonicalAddons: { 'acct-miss': addonsFor('miss') } })
    assert.equal(res.statusCode, 409, res.body)
    const body = res.json()
    assert.equal(body.error, 'missing_sections')
    assert.equal(body.code, 'MISSING_SECTIONS')
    assert.deepEqual(body.missingSections, ['notes'])

    const afterKv = await kvRow(WS)
    assert.equal(afterKv.value, beforeKv.value)
    assert.equal(afterKv.content_hash, beforeKv.content_hash)
    assert.equal(await historyCount(WS), beforeHist)
    assert.equal(await sectionCount(WS), beforeSections)
    assert.equal(await canonicalRow(WS, 'acct-miss'), undefined)
})

test('reuse recovery: 409 then a full sectioned push succeeds cleanly', async () => {
    const WS = 'domino-r3-recover-ws'
    const env1 = sectionedData('r3-rec-v1')
    await pushSectioned(WS, env1)
    const env2 = sectionedData('r3-rec-v1', { accounts: 'r3-rec-v2-accounts-ct' })
    await db.run('DELETE FROM sync_workspace_sections WHERE workspace = $1 AND name = $2', [WS, 'vault'])

    const rejected = await pushReuse(WS, reuseData(env2, env1))
    assert.equal(rejected.statusCode, 409, rejected.body)
    assert.equal(rejected.json().code, 'MISSING_SECTIONS')

    await pushSectioned(WS, env2)
    assert.equal((await pull(WS)).json().data, env2)
})

test('reuse push on a monolithic head fails closed, then full sectioned lands', async () => {
    const WS = 'domino-r3-mono-ws'
    const mono = await push(WS, '', {
        isEncrypted: true, compressed: false, data: 'mono-ciphertext-r3',
        syncSalt: SALT, syncedAt: new Date().toISOString(), force: true,
    })
    assert.equal(mono.statusCode, 200, mono.body)
    const envFake = sectionedData('r3-mono-fake')
    const rejected = await pushReuse(WS, reuseData(envFake, envFake))
    assert.equal(rejected.statusCode, 409, rejected.body)
    assert.equal(rejected.json().code, 'MISSING_SECTIONS')
    assert.equal(rejected.json().missingSections.length, 8)
    assert.equal((await pull(WS)).json().data, 'mono-ciphertext-r3')

    const env2 = sectionedData('r3-mono-v1')
    await pushSectioned(WS, env2)
    assert.equal((await pull(WS)).json().data, env2)
})

test('split-watch retained push plus reuse push combined', async () => {
    const WS = 'domino-r3-split-ws'
    const first = await push(WS, '/retained-watch', {
        isEncrypted: true, compressed: false, data: 'split-primary-ct-r3',
        syncSalt: SALT, watchBlob: 'split-watch-blob-r3',
    })
    assert.equal(first.statusCode, 200, first.body)
    const env1 = sectionedData('r3-split-v1')
    const second = await push(WS, '/retained-watch', {
        isEncrypted: true, compressed: false, data: env1,
        syncSalt: SALT, retainWatchBlob: true, baseContentHash: first.json().contentHash,
    })
    assert.equal(second.statusCode, 200, second.body)

    const env2 = sectionedData('r3-split-v1', { settings: 'r3-split-v2-settings-ct' })
    const third = await push(WS, '/retained-watch', {
        isEncrypted: true, compressed: false, data: reuseData(env2, env1),
        syncSalt: SALT, retainWatchBlob: true, baseContentHash: second.json().contentHash,
    })
    assert.equal(third.statusCode, 200, third.body)

    const pulled = await pull(WS)
    assert.equal(pulled.statusCode, 200, pulled.body)
    assert.equal(pulled.json().data, env2)
    assert.equal(pulled.json().watchBlob, 'split-watch-blob-r3')
})

test('malformed sectioned-reuse: 400 pre-tx with zero kv/history/sections/canonical mutation', async () => {
    const WS = 'domino-r3-malformed-ws'
    const env1 = sectionedData('r3-bad-v1')
    await pushSectioned(WS, env1)
    const env2 = sectionedData('r3-bad-v1', { accounts: 'r3-bad-v2-accounts-ct' })
    const valid = reuseData(env2, env1)
    assert.ok(parseSectionReuseEnvelope(valid))

    const variants = [
        ['missing-hashes-key', (p) => { delete p.hashes; return JSON.stringify(p) }],
        ['unknown-section', (p) => { p.sections.evil = { ct: 'x', hash: sha('x') }; return JSON.stringify(p) }],
        ['proto-section', (p) => { p.sections = JSON.parse(`{"__proto__":{"ct":"x","hash":"${sha('x')}"}}`); return JSON.stringify(p) }],
        ['invalid-hash-format', (p) => { p.hashes.notes = 'not-a-hash'; return JSON.stringify(p) }],
        ['hash-mismatch-supplied', (p) => { p.sections.accounts.hash = sha('tampered'); return JSON.stringify(p) }],
        ['empty-ct', (p) => { p.sections.accounts.ct = ''; return JSON.stringify(p) }],
        ['short-hashes', (p) => { delete p.hashes.vault; return JSON.stringify(p) }],
    ]
    assert.equal(variants.length, 7)

    for (const [name, mutate] of variants) {
        const badStr = mutate(JSON.parse(valid))
        assert.equal(parseSectionReuseEnvelope(badStr), null, `${name} must not parse`)
        assert.equal(claimsSectionReuseEnvelope(badStr), true, `${name} must claim reuse format`)
        const beforeKv = await kvRow(WS)
        const beforeHist = await historyCount(WS)
        const beforeSections = await sectionCount(WS)
        const beforeCanon = await canonicalRow(WS, `acct-bad-${name}`)
        assert.equal(beforeCanon, undefined)

        const res = await pushReuse(WS, badStr, { canonicalAddons: { [`acct-bad-${name}`]: addonsFor('bad') } })
        assert.equal(res.statusCode, 400, `${name}: ${res.body}`)
        assert.equal(res.json().error, 'Invalid sectioned-reuse payload', name)

        const afterKv = await kvRow(WS)
        assert.equal(afterKv.value, beforeKv.value, `${name} kv value mutated`)
        assert.equal(afterKv.content_hash, beforeKv.content_hash, `${name} kv hash mutated`)
        assert.equal(await historyCount(WS), beforeHist, `${name} history mutated`)
        assert.equal(await sectionCount(WS), beforeSections, `${name} sections mutated`)
        assert.equal(await canonicalRow(WS, `acct-bad-${name}`), undefined, `${name} canonical mutated`)
    }
    assert.equal((await pull(WS)).json().data, env1)
})

test('malformed sectioned-reuse on split-watch retained path: 400 pre-tx with zero mutation', async () => {
    const WS = 'domino-r3-malformed-split-ws'
    const first = await push(WS, '/retained-watch', {
        isEncrypted: true, compressed: false, data: 'split-bad-primary-ct',
        syncSalt: SALT, watchBlob: 'split-bad-watch-blob',
    })
    assert.equal(first.statusCode, 200, first.body)
    const env1 = sectionedData('r3-bad-split-v1')
    const second = await push(WS, '/retained-watch', {
        isEncrypted: true, compressed: false, data: env1,
        syncSalt: SALT, retainWatchBlob: true, baseContentHash: first.json().contentHash,
    })
    assert.equal(second.statusCode, 200, second.body)

    const env2 = sectionedData('r3-bad-split-v1', { accounts: 'r3-bad-split-v2-accounts-ct' })
    const bad = JSON.parse(reuseData(env2, env1))
    bad.sections.accounts.ct = ''
    const badStr = JSON.stringify(bad)
    assert.equal(claimsSectionReuseEnvelope(badStr), true)

    const beforeKv = await kvRow(WS)
    const beforeHist = await historyCount(WS)
    const beforeSections = await sectionCount(WS)
    const res = await push(WS, '/retained-watch', {
        isEncrypted: true, compressed: false, data: badStr,
        syncSalt: SALT, retainWatchBlob: true, baseContentHash: second.json().contentHash,
        canonicalAddons: { 'acct-bad-split': addonsFor('badsplit') },
    })
    assert.equal(res.statusCode, 400, res.body)
    assert.equal(res.json().error, 'Invalid sectioned-reuse payload')

    const afterKv = await kvRow(WS)
    assert.equal(afterKv.value, beforeKv.value)
    assert.equal(afterKv.content_hash, beforeKv.content_hash)
    assert.equal(await historyCount(WS), beforeHist)
    assert.equal(await sectionCount(WS), beforeSections)
    assert.equal(await canonicalRow(WS, 'acct-bad-split'), undefined)
    const pulled = await pull(WS)
    assert.equal(pulled.json().data, env1)
    assert.equal(pulled.json().watchBlob, 'split-bad-watch-blob')
})

test('stale reuse: version-conflict gate precedes MISSING_SECTIONS verification', async () => {
    const WS = 'domino-r3-stale-ws'
    const env1 = sectionedData('r3-stale-v1')
    const hash1 = await pushSectioned(WS, env1)
    const env2 = sectionedData('r3-stale-v1', { accounts: 'r3-stale-v2-accounts-ct' })
    const hash2 = await pushSectioned(WS, env2)
    assert.notEqual(hash1, hash2)

    const env3 = sectionedData('r3-stale-v1', { accounts: 'r3-stale-v3-accounts-ct' })
    // env3 differs from env2 only in accounts; certify against env2 so notes is omitted from the wire.
    const reuseStr = reuseData(env3, env2)
    const parsedReuse = JSON.parse(reuseStr)
    assert.ok(parsedReuse.sections.accounts)
    assert.equal(parsedReuse.sections.notes, undefined)
    await db.run('DELETE FROM sync_workspace_sections WHERE workspace = $1 AND name = $2 AND revision = $3', [WS, 'notes', hashesOf(env2).notes])

    const beforeKv = await kvRow(WS)
    const beforeHist = await historyCount(WS)
    const res = await pushReuse(WS, reuseStr, { force: false, baseContentHash: hash1, canonicalAddons: { 'acct-stale': addonsFor('stale') } })
    // Normal conflict signal for a stale revision base (not MISSING_SECTIONS).
    assert.notEqual(res.json().code, 'MISSING_SECTIONS', res.body)
    assert.notEqual(res.json().error, 'missing_sections', res.body)
    assert.equal(res.statusCode, 200, res.body)
    assert.equal(res.json().success, true, res.body)
    assert.equal(res.json().conflict, true, res.body)
    assert.equal(res.json().contentHash, hash2, res.body)

    const afterKv = await kvRow(WS)
    assert.equal(afterKv.value, beforeKv.value)
    assert.equal(afterKv.content_hash, beforeKv.content_hash)
    assert.equal(await historyCount(WS), beforeHist)
    assert.equal(await canonicalRow(WS, 'acct-stale'), undefined)
})

test('legacy monolithic and full sectioned pushes remain compatible', async () => {
    const WS = 'domino-r3-legacy-ws'
    const mono = await push(WS, '', {
        isEncrypted: true, compressed: false, data: 'legacy-mono-ct',
        syncSalt: SALT, syncedAt: new Date().toISOString(), force: true,
    })
    assert.equal(mono.statusCode, 200, mono.body)
    assert.equal((await pull(WS)).json().data, 'legacy-mono-ct')
    const env = sectionedData('r3-legacy')
    await pushSectioned(WS, env)
    assert.equal((await pull(WS)).json().data, env)
})
