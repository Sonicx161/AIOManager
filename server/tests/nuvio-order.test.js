import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// Own in-memory SQLite database (each test file is its own process).
process.env.DB_TYPE = 'sqlite'
delete process.env.TEST_DATABASE_URL
delete process.env.DATABASE_URL
process.env.SSRF_ALLOW_PRIVATE = 'true'
process.env.ENCRYPTION_KEY = 'test-encryption-key-32bytes-long!!'
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'aiom-nuvio-order-'))
process.env.DATA_DIR = DATA_DIR
process.on('exit', () => { try { fs.rmSync(DATA_DIR, { recursive: true, force: true }) } catch { } })

const M1 = 'https://m1.example'
const D1 = 'https://d1.example'
const D2 = 'https://d2.example'
const S1 = 'https://s1.example'
const S2 = 'https://s2.example'
const norm = u => String(u || '').replace(/\/+$/, '').toLowerCase()

const addon = (url, enabled = true) => ({
    transportUrl: url,
    manifest: { id: url, name: url, version: '1.0.0', types: ['movie'], resources: ['stream'] },
    flags: { enabled },
})
const liveRow = (url, enabled = true) => ({ url, name: url, enabled, sort_order: 0 })

test('Nuvio writes keep the saved group order and never move disabled members to the tail', async () => {
    const { setupTestEnv, cleanupTestEnv, encryptForTest } = await import('./helpers.js')
    const { createReconciler, invalidateConnectionCache } = await import('../providers/reconciler.js')
    const { default: db } = await import('../db.js')

    invalidateConnectionCache()
    const app = await setupTestEnv()
    app.log = { info() { }, warn() { }, error() { }, debug() { } }

    let live = []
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

    const ACCOUNT = 'acct-order'
    const OWNER = 'owner-order'
    const CONN = 'nuvio-order-conn'
    const clock = Date.now()
    const bundle = { accessToken: 'nuvio-token', refreshToken: 'r', expiresAt: clock + 60 * 60 * 1000, profileId: 1, baseUrl: `http://lvh.me:${port}`, publishableKey: 'pk' }
    await db.run(`INSERT INTO server_credentials (id, sync_user, account_id, auth_key, connection_id, credential_type, canonical_connection_id, updated_at) VALUES ($1,$2,$3,$4,$5,'nuvio',$6,$7)`,
        ['cred-order', OWNER, ACCOUNT, encryptForTest(JSON.stringify(bundle)), CONN, CONN, clock])

    const reconciler = createReconciler(app)
    const connections = await reconciler.resolveConnections(ACCOUNT, OWNER)
    const conn = connections.find(c => c.platform === 'nuvio')
    assert.ok(conn, 'nuvio connection resolves')

    const chainD = [D1, D2]
    const chainS = [S1, S2]
    const enforce = (saved, targetD, targetS) => reconciler.enforceAccount(ACCOUNT, [conn], saved, {
        requiredUrls: [...chainD, ...chainS],
        requiredActiveUrl: targetD,
        managedChains: [{ urls: chainD, target: targetD }, { urls: chainS, target: targetS }],
        canWrite: async () => true,
    })

    try {
        // Grouped saved layout with a failed primary. Nuvio already carries the
        // disabled backups; they must stay in their saved slots.
        live = [liveRow(D2), liveRow(M1), liveRow(S2, false), liveRow(D1, false), liveRow(S1)]
        writes.length = 0
        const grouped = [addon(M1), addon(D1, false), addon(D2, true), addon(S1, true), addon(S2, false)]
        const groupedResult = await enforce(grouped, D2, S1)
        assert.ok(groupedResult.synced.includes('nuvio'))
        const groupedWrite = writes.at(-1)
        assert.deepEqual(groupedWrite.map(r => r.url), [M1, D1, D2, S1, S2])
        assert.deepEqual(groupedWrite.map(r => r.enabled), [true, false, true, true, false])

        // Identical URLs and positions still require a write on a tier change.
        const options = { managedChains: [{ urls: chainD, target: D1 }, { urls: chainS, target: S1 }] }
        const recovered = [addon(M1), addon(D1), addon(D2, false), addon(S1), addon(S2, false)]
        writes.length = 0
        await reconciler.reconcileAccount(ACCOUNT, null, [conn], recovered, options)
        assert.deepEqual(writes.at(-1)?.map(row => row.enabled), [true, true, false, true, false])
        await reconciler.reconcileAccount(ACCOUNT, null, [conn], recovered, options)
        assert.equal(writes.length, 1, 'unchanged recovery is a no-op')

        // Interleaved saved layout: the active fallback D2 takes the primary D1's
        // saved slot, so Debrid stays ahead of Subtitles. Disabled rows keep their slots.
        live = [liveRow(S1), liveRow(D2), liveRow(S2, false), liveRow(D1, false)]
        writes.length = 0
        const interleaved = [addon(D1, false), addon(S1, true), addon(D2, true), addon(S2, false)]
        const interleavedResult = await enforce(interleaved, D2, S1)
        assert.ok(interleavedResult.synced.includes('nuvio'))
        const interleavedWrite = writes.at(-1)
        assert.deepEqual(interleavedWrite.map(r => r.url), [D1, D2, S1, S2])
        assert.deepEqual(interleavedWrite.filter(r => r.enabled).map(r => r.url), [D2, S1])
    } finally {
        await new Promise(r => mock.close(r))
        cleanupTestEnv()
    }
})
