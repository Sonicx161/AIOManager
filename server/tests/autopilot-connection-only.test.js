import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pruneUnmanagedLive } from '../utils/live-addon-prune.js'

// This file drives its own in-memory SQLite database even when the suite runs in
// Postgres smoke mode: each test file is its own process, so this never touches a
// shared Postgres schema.
process.env.DB_TYPE = 'sqlite'
delete process.env.TEST_DATABASE_URL
delete process.env.DATABASE_URL
process.env.SSRF_ALLOW_PRIVATE = 'true'
process.env.ENCRYPTION_KEY = 'test-encryption-key-32bytes-long!!'
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'aiom-conn-only-'))
process.env.DATA_DIR = DATA_DIR
process.on('exit', () => { try { fs.rmSync(DATA_DIR, { recursive: true, force: true }) } catch { } })

const A = 'https://a.example'
const B = 'https://b.example'
const C = 'https://c.example'
const D = 'https://d.example'
const E = 'https://e.example'
const S = 'https://s.example'
const norm = u => String(u || '').replace(/\/+$/, '').toLowerCase()
const has = (list, url) => (list || []).map(a => norm(a?.transportUrl || a?.url || a)).includes(norm(url))

const addon = (url, { enabled = true, id } = {}) => ({
    transportUrl: url,
    manifest: { id: id || `org.${url.split('//')[1].split('.')[0]}`, name: url, version: '1.0.0', types: ['movie'], resources: ['stream'] },
    flags: { enabled },
    metadata: { note: `stored-${url}` },
})
const liveRow = (url, enabled = true) => ({ url, name: url, enabled, sort_order: 0 })
const urls = list => list.map(a => norm(a.transportUrl || a.url))

// --- pure prune decision -----------------------------------------------------

test('connection-only: removed enabled non-chain addon is pruned', () => {
    const stored = [addon(A), addon(B), addon(C)]
    const { list, pruned } = pruneUnmanagedLive(stored, [liveRow(A), liveRow(B)], { chainUrls: [A, B] })
    assert.deepEqual(urls(list), [norm(A), norm(B)])
    assert.deepEqual(pruned, [norm(C)])
})

test('connection-only: chain member and sibling chain member absent from live are retained', () => {
    const stored = [addon(A), addon(B), addon(S), addon(C)]
    // Live carries neither this rule's chain nor the sibling chain.
    const { list, pruned } = pruneUnmanagedLive(stored, [liveRow(C)], { chainUrls: [A, B, S] })
    assert.ok(has(list, A) && has(list, B) && has(list, S), 'managed chains must survive an absent live member')
    assert.deepEqual(pruned, [])
})

test('connection-only: disabled and destination-excluded addons are retained', () => {
    const stored = [addon(A), addon(D, { enabled: false }), addon(E)]
    const { list, pruned } = pruneUnmanagedLive(stored, [liveRow(A)], {
        chainUrls: [A],
        excludedUrls: new Set([norm(E)]),
    })
    assert.ok(has(list, D), 'disabled addon must stay')
    assert.ok(has(list, E), 'excluded addon must stay')
    assert.deepEqual(pruned, [])
})

test('connection-only: an empty live read never prunes', () => {
    const stored = [addon(A), addon(B), addon(C), addon(D, { enabled: false }), addon(E)]
    const { list, pruned } = pruneUnmanagedLive(stored, [], { chainUrls: [A, B] })
    assert.deepEqual(urls(list), urls(stored))
    assert.deepEqual(pruned, [])
})

test('connection-only: a manifest-id match keeps a stored addon under a swapped URL', () => {
    const stored = [addon(A, { id: 'shared-id' }), addon(B)]
    const { list, pruned } = pruneUnmanagedLive(stored, [{ ...liveRow('https://a-new.example'), manifest: { id: 'shared-id' } }, liveRow(B)], { chainUrls: [A, B] })
    assert.ok(has(list, A))
    assert.deepEqual(pruned, [])
})

// --- real engine + real Nuvio driver on a loopback mock ----------------------

const createHealthChecker = (health) => () => ({
    checkAddonHealthInternal: async url => (health.get(url)?.state || 'UP') !== 'DOWN',
    getHealthLatency: () => 1,
    memberStatus: async url => ({ latencyMs: 1, ...(health.get(url) || { state: 'UP', goodStreak: 6, badStreak: 0 }) }),
    beginProbeCycle() { },
    endProbeCycle() { },
})

test('Nuvio preserves canonical members and prunes legacy provider removals', async () => {
    const { setupTestEnv, cleanupTestEnv, encryptForTest } = await import('./helpers.js')
    const { createAutopilotEngine } = await import('../autopilot/engine.js')
    const { createReconciler, invalidateConnectionCache } = await import('../providers/reconciler.js')
    const { decrypt } = await import('../crypto.js')
    const { FALLBACK_KEYS } = await import('../keys.js')
    const { default: db } = await import('../db.js')

    invalidateConnectionCache()
    const app = await setupTestEnv()
    app.log = { info() { }, warn() { }, error() { }, debug() { } }

    let live = [liveRow(A)]
    const writes = []
    const mock = http.createServer((req, res) => {
        let body = ''
        req.on('data', c => { body += c })
        req.on('end', () => {
            res.setHeader('content-type', 'application/json')
            const url = new URL(req.url, 'http://127.0.0.1')
            if (req.method === 'GET' && url.pathname === '/rest/v1/addons') return res.end(JSON.stringify(live))
            if (req.method === 'GET' && url.pathname === '/rest/v1/plugins') return res.end('[]')
            if (req.method === 'POST' && url.pathname === '/rest/v1/rpc/sync_push_addons') {
                const payload = body ? JSON.parse(body) : {}
                const rows = payload.p_addons || []
                writes.push(rows.map(r => ({ url: norm(r.url), enabled: r.enabled !== false })))
                live = rows.map((r, i) => ({ url: r.url, name: r.name, enabled: r.enabled !== false, sort_order: i }))
                return res.end('null')
            }
            res.statusCode = 404
            res.end('{}')
        })
    })
    await new Promise(r => mock.listen(0, '127.0.0.1', r))
    const port = mock.address().port

    const health = new Map([[A, { state: 'DOWN', goodStreak: 0, badStreak: 2 }], [B, { state: 'UP', goodStreak: 6, badStreak: 0 }]])
    let clock = Date.now()
    const reconciler = createReconciler(app)
    const engine = createAutopilotEngine(app, reconciler, {
        stremioDriver: { readAddons: async () => [], writeAddons: async () => { } },
        createHealthChecker: createHealthChecker(health), now: () => clock, workerLock: null,
    })

    const ACCOUNT = 'acct-conn', OWNER = 'owner-conn', RULE = 'rule-conn', CONN = 'nuvio-conn'
    const bundle = { accessToken: 'nuvio-token', refreshToken: 'r', expiresAt: clock + 60 * 60 * 1000, profileId: 1, baseUrl: `http://lvh.me:${port}`, publishableKey: 'pk' }
    await db.run(`INSERT INTO server_credentials (id, sync_user, account_id, auth_key, connection_id, credential_type, canonical_connection_id, updated_at) VALUES ($1,$2,$3,$4,$5,'nuvio',$6,$7)`,
        ['cred-conn', OWNER, ACCOUNT, encryptForTest(JSON.stringify(bundle)), CONN, CONN, clock])
    // D is disabled in the hub canonical too: the canonical is the current membership/flag
    // source, so a disabled-only-in-the-rule-snapshot row would be a live removal, not a
    // preserved disabled addon.
    const policy = [addon(A), addon(B), addon(C), addon(D, { enabled: false }), { ...addon(E), destinations: { excludedConnections: [CONN] } }]
    await db.run(`INSERT INTO account_canonical_addons (account_id, sync_user, addon_list, updated_at) VALUES ($1,$2,$3,$4)`,
        [ACCOUNT, OWNER, encryptForTest(JSON.stringify(policy)), clock])
    const stored = [addon(A), addon(B), addon(C), addon(D, { enabled: false }), addon(E)]
    await db.run(`INSERT INTO autopilot_rules (id, account_id, auth_key, priority_chain, addon_list, active_url, is_active, is_automatic, owner_sync_user, platform, connection_id, updated_at)
        VALUES ($1,$2,NULL,$3,$4,$5,1,1,$6,'nuvio',$7,$8)`,
        [RULE, ACCOUNT, encryptForTest(JSON.stringify([A, B])), encryptForTest(JSON.stringify(stored)), encryptForTest(A), OWNER, CONN, clock])

    const readRule = async () => db.get('SELECT addon_list, active_url FROM autopilot_rules WHERE id = $1', [RULE])
    const { openListText } = await import('../lib/compressed-seal.js')
    const storedUrls = async () => JSON.parse(openListText((await readRule()).addon_list)).map(a => norm(a.transportUrl))
    const activeUrl = async () => norm(decrypt((await readRule()).active_url, FALLBACK_KEYS))

    try {
        await engine.runAutopilot()
        const failWrites = writes.flat()
        const failStored = await storedUrls()
        assert.equal(await activeUrl(), norm(B), 'failover switches the active tier to B')
        assert.ok(failWrites.some(r => r.url === norm(B) && r.enabled), 'chain member B is restored onto Nuvio')
        // A present hub canonical is authoritative: provider absence cannot distinguish
        // a provider deletion from a newly installed hub member, so enabled C is kept.
        assert.ok(failWrites.some(r => r.url === norm(C) && r.enabled), 'canonical non-chain C is retained')
        assert.ok(has(failStored, C), 'C stays in the snapshot under canonical authority')
        assert.ok(has(failStored, A) && has(failStored, B), 'chain members stay in the snapshot')
        assert.ok(has(failStored, D), 'disabled D is preserved')
        assert.ok(has(failStored, E), 'Nuvio-excluded E is preserved')

        clock += 61_000
        health.set(A, { state: 'UP', goodStreak: 8, badStreak: 0 })
        health.set(B, { state: 'UP', goodStreak: 6, badStreak: 0 })
        await engine.runAutopilot()
        const recWrites = writes.flat()
        const recStored = await storedUrls()
        assert.equal(await activeUrl(), norm(A), 'recovery switches the active tier back to A')
        assert.ok(recWrites.some(r => r.url === norm(A) && r.enabled), 'chain member A is restored onto Nuvio')
        assert.ok(recWrites.some(r => r.url === norm(C)), 'C is still written after recovery')
        assert.ok(has(recStored, C), 'C stays in the persisted addon_list after recovery')
        assert.ok(has(recStored, D) && has(recStored, E), 'D and E survive recovery')

        // Legacy fallback: with no canonical row the stored snapshot is the base, so
        // a provider removal of enabled non-chain C is still pruned from write and snapshot.
        await db.run('DELETE FROM account_canonical_addons WHERE account_id = $1 AND sync_user = $2', [ACCOUNT, OWNER])
        live = live.filter(r => norm(r.url) !== norm(C))
        health.set(A, { state: 'DOWN', goodStreak: 0, badStreak: 2 })
        clock += 61_000
        writes.length = 0
        await engine.runAutopilot()
        const legacyWrites = writes.flat()
        const legacyStored = await storedUrls()
        assert.equal(await activeUrl(), norm(B), 'legacy fallback still fails over')
        assert.ok(legacyWrites.every(r => r.url !== norm(C)), 'legacy snapshot prunes removed non-chain C')
        assert.equal(has(legacyStored, C), false, 'legacy snapshot shrinks C')
    } finally {
        await new Promise(r => mock.close(r))
        cleanupTestEnv()
    }
})
