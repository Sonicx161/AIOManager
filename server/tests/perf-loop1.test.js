process.env.ENCRYPTION_KEY = 'test-encryption-key-32bytes-long!!'

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { stripTypeScriptTypes } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { setupTestEnv, cleanupTestEnv, encryptForTest } from './helpers.js'
import db from '../db.js'
import { registerAutopilotRoutes } from '../routes/autopilot.js'
import { hashSyncPassword } from '../lib/sync-password.js'
import { setCachedAuth, passwordCacheKey } from '../state.js'

const USER = 'perf-loop1-user'
const PW = 'perf-loop1-password'
const OTHER = 'perf-loop1-other'

let app
let tsDir = null
let healthMod = null
let workspaceMod = null
let stableMod = null

function loadTs(relPath, name, rewrites = []) {
    const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../..', relPath), 'utf8')
    let js = stripTypeScriptTypes(src, { mode: 'strip' })
    for (const [pattern, replacement] of rewrites) js = js.replace(pattern, replacement)
    const out = path.join(tsDir, name)
    fs.writeFileSync(out, js)
    return import(pathToFileURL(out).href)
}

before(async () => {
    app = await setupTestEnv()
    const rateLimit = (await import('@fastify/rate-limit')).default
    await app.register(rateLimit, { global: false })
    registerAutopilotRoutes(app, {})

    // Repo-local temp: os.tmpdir() can be quota-full on shared dev boxes.
    tsDir = fs.mkdtempSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '.perf-loop1-ts-'))
    workspaceMod = await loadTs('src/lib/addon-sync-workspace.ts', 'addon-sync-workspace.mjs')
    stableMod = await loadTs('src/lib/stable-stringify.ts', 'stable-stringify.mjs')
    healthMod = await loadTs('src/lib/addon-health.ts', 'addon-health.mjs', [
        [/import \{ SavedAddon \} from '[^']*'\n/, ''],
        [/import \{ useSyncStore \} from '[^']*'\n/, "const useSyncStore = { getState: () => ({ auth: { isAuthenticated: false, id: null } }) };\n"],
        [/import \{ getSyncPasswordHeader \} from '[^']*'\n/, "const getSyncPasswordHeader = async () => '';\n"],
        [/import \{ normalizeAddonUrl \} from '[^']*'\n/, "const normalizeAddonUrl = (u) => String(u).replace(/\\/+$/, '');\n"],
        [/import \{ trace \} from '[^']*'\n/, 'const trace = () => {};\n'],
    ])

    const hashed = await hashSyncPassword(PW)
    await db.run('INSERT INTO kv_store (key, value, password, updated_at) VALUES ($1, $2, $3, $4)', [USER, '{}', hashed, Date.now()])
    setCachedAuth(passwordCacheKey(USER), PW, hashed)

    const cred = (id, user, accountId, connId, type, updatedAt) => db.run(
        'INSERT INTO server_credentials (id, sync_user, account_id, auth_key, connection_id, credential_type, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [id, user, accountId, 'k', connId, type, updatedAt])
    await cred('p1-c1', USER, 'acc1', 'conn-a', 'nuvio', 100)
    await cred('p1-c2', USER, 'acc1', 'conn-a', 'jellyfin', 300)
    await cred('p1-c3', USER, 'acc1', 'conn-a', 'stremio', 200)
    await cred('p1-c4', USER, 'acc1', null, 'stremio', 99999)
    await cred('p1-c5', USER, 'acc2', 'conn-b', 'nuvio', 50)
    await cred('p1-c6', OTHER, 'acc1', 'conn-a', 'stremio', 99999)

    const rule = (id, accountId, connId, platform) => db.run(
        `INSERT INTO autopilot_rules (id, account_id, auth_key, priority_chain, active_url, webhook_url, is_active, is_automatic, owner_sync_user, platform, connection_id, updated_at, name)
         VALUES ($1,$2,NULL,$3,NULL,'',1,1,$4,$5,$6,1000,$7)`,
        [id, accountId, encryptForTest('[]'), USER, platform, connId, id])
    await rule('p1-r1', 'acc1', 'conn-a', null)
    await rule('p1-r2', 'acc1', 'conn-a', 'aiostreams')
    await rule('p1-r3', 'acc1', null, null)
    await rule('p1-r4', 'acc2', 'conn-b', null)
    await rule('p1-r5', 'acc1', 'conn-missing', null)

    await app.ready()
})

after(async () => {
    await app.close().catch(() => {})
    cleanupTestEnv()
    if (tsDir) { try { fs.rmSync(tsDir, { recursive: true, force: true }) } catch { /* best effort */ } }
})

const authHeaders = { 'x-sync-user': USER, 'x-sync-password': PW }

// Route output must match the old per-rule correlated subquery exactly:
// newest credential_type wins per (user, account, connection); nulls never match.
test('autopilot states: connection_type parity with the old correlated subquery', async () => {
    const res = await app.inject({
        method: 'POST', url: '/api/autopilot/states', headers: authHeaders,
        payload: { accountIds: ['acc1', 'acc2'] },
    })
    assert.equal(res.statusCode, 200, res.body)
    const body = res.json()
    const byId = {}
    for (const states of Object.values(body.states)) for (const s of states) byId[s.id] = s
    assert.equal(byId['p1-r1'].platform, 'jellyfin')
    assert.equal(byId['p1-r2'].platform, 'aiostreams')
    assert.equal(byId['p1-r3'].platform, null)
    assert.equal(byId['p1-r4'].platform, 'nuvio')
    assert.equal(byId['p1-r5'].platform, null)

    // Direct old-query oracle on the same seed data (works on SQLite and PG).
    const oracle = await db.query(
        `SELECT r.id, (SELECT c.credential_type FROM server_credentials c WHERE c.sync_user = r.owner_sync_user AND c.account_id = r.account_id AND c.connection_id = r.connection_id AND c.connection_id IS NOT NULL ORDER BY c.updated_at DESC LIMIT 1) AS connection_type
         FROM autopilot_rules r WHERE r.owner_sync_user = $1 ORDER BY r.id`, [USER])
    const expected = { 'p1-r1': 'jellyfin', 'p1-r2': 'jellyfin', 'p1-r3': null, 'p1-r4': 'nuvio', 'p1-r5': null }
    for (const row of oracle) assert.equal(row.connection_type, expected[row.id], `oracle ${row.id}`)
})

test('autopilot single state: same connection_type resolution', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/autopilot/state/acc1', headers: authHeaders })
    assert.equal(res.statusCode, 200, res.body)
    const byId = Object.fromEntries(res.json().states.map(s => [s.id, s]))
    assert.equal(byId['p1-r1'].platform, 'jellyfin')
    assert.equal(byId['p1-r3'].platform, null)
    assert.equal(byId['p1-r5'].platform, null)
})

// --- configsDiffer ----------------------------------------------------------

test('configsDiffer: parity with JSON.stringify on same-key-order values', () => {
    const { configsDiffer } = workspaceMod
    const cases = [
        [{ a: 1, b: [1, 2, { c: null }] }, { a: 1, b: [1, 2, { c: null }] }, false],
        [{ a: 1 }, { a: 2 }, true],
        [{ a: undefined, b: 1 }, { b: 1 }, false],
        [{ a: 1, b: undefined }, { a: 1 }, false],
        [[1, undefined, 3], [1, null, 3], false],
        [[1, undefined, 3], [1, 3], true],
        [null, null, false],
        [null, undefined, true],
        [undefined, undefined, false],
        [{ x: NaN }, { x: null }, false],
        [{ x: -0 }, { x: 0 }, false],
        ['a', 'a', false],
        [42, '42', true],
        [{ deep: { arr: [{ k: [true, false] }] } }, { deep: { arr: [{ k: [true, false] }] } }, false],
        [{ deep: { arr: [1] } }, { deep: { arr: [1, 2] } }, true],
        [[], {}, true],
        [{}, {}, false],
    ]
    for (const [a, b, differ] of cases) {
        assert.equal(configsDiffer(a, b), differ, JSON.stringify([a, b]))
        assert.equal(configsDiffer(a, b), JSON.stringify(a) !== JSON.stringify(b), `JSON parity ${JSON.stringify([a, b])}`)
    }
    // Key order never reads as a change (the old stableStringify contract).
    assert.equal(configsDiffer({ a: 1, b: { c: 2, d: 3 } }, { b: { d: 3, c: 2 }, a: 1 }), false)
    // Cycles pair off; a cycle vs a finite lookalike differs.
    const ca = {}; ca.self = ca
    const cb = {}; cb.self = cb
    assert.equal(configsDiffer(ca, cb), false)
    assert.equal(configsDiffer(ca, { self: {} }), true)
})

test('configsDiffer: identical large configs are faster than double stringify', (t) => {
    const big = {}
    for (let i = 0; i < 400; i++) big[`key-${i}`] = { arr: [i, `v-${i}`, { nested: [1, 2, 3], flag: i % 2 === 0 }], name: `addon-${i}` }
    const clone = JSON.parse(JSON.stringify(big))
    const best = (fn) => {
        let ms = Infinity
        for (let i = 0; i < 5; i++) {
            const start = performance.now()
            fn()
            ms = Math.min(ms, performance.now() - start)
        }
        return ms
    }
    const deepMs = best(() => workspaceMod.configsDiffer(big, clone))
    const strMs = best(() => stableMod.stableStringify(big) !== stableMod.stableStringify(clone))
    t.diagnostic(`configsDiffer ${deepMs.toFixed(2)}ms vs stableStringify pair ${strMs.toFixed(2)}ms`)
    assert.ok(deepMs < strMs, `deep-equal ${deepMs}ms should beat stringify ${strMs}ms`)
    assert.equal(workspaceMod.configsDiffer(big, clone), false)
    clone['key-7'].arr[1] = 'changed'
    assert.equal(workspaceMod.configsDiffer(big, clone), true)
})

// --- addon health sweep -----------------------------------------------------

test('health sweep: dead origin costs one fetch per sweep, not one per addon', async () => {
    const counts = new Map()
    let flakyDown = true
    const realFetch = globalThis.fetch
    globalThis.fetch = async (url) => {
        const target = new URL(String(url), 'http://local').searchParams.get('url') || ''
        const origin = new URL(target).origin
        counts.set(origin, (counts.get(origin) || 0) + 1)
        await new Promise(r => setTimeout(r, 5))
        if (origin === 'https://dead.example') throw new Error('network down')
        if (origin === 'https://flaky.example' && flakyDown) throw new Error('network down')
        return { ok: true, json: async () => ({ isOnline: true }) }
    }
    try {
        const addons = Array.from({ length: 60 }, (_, i) => ({ id: `d${i}`, installUrl: `https://dead.example/addon${i}/manifest.json` }))
        addons.push({ id: 'live1', installUrl: 'https://live.example/a/manifest.json' })
        addons.push({ id: 'live2', installUrl: 'https://live.example/b/manifest.json' })
        addons.push({ id: 'dead2', installUrl: 'https://dead2.example/x/manifest.json' })
        const results = await healthMod.checkAllAddonsHealth(addons)
        assert.equal(counts.get('https://dead.example'), 1)
        assert.equal(counts.get('https://live.example'), 1)
        assert.equal(counts.get('https://dead2.example'), 1)
        assert.ok(results.slice(0, 60).every(r => r.health.isOnline === false))
        assert.ok(results.slice(60, 62).every(r => r.health.isOnline === true))

        // A transient failure must not poison the next independent sweep.
        const flaky = [{ id: 'f1', installUrl: 'https://flaky.example/m/manifest.json' }]
        const first = await healthMod.checkAllAddonsHealth(flaky)
        assert.equal(first[0].health.isOnline, false)
        flakyDown = false
        const second = await healthMod.checkAllAddonsHealth(flaky)
        assert.equal(second[0].health.isOnline, true)
        assert.equal(counts.get('https://flaky.example'), 2)
    } finally {
        globalThis.fetch = realFetch
    }
})

const healthMockFetch = (handler) => {
    const fetched = []
    const counts = new Map()
    const fetchFn = async (url) => {
        const target = new URL(String(url), 'http://local').searchParams.get('url') || ''
        fetched.push(target)
        const origin = new URL(target).origin
        counts.set(origin, (counts.get(origin) || 0) + 1)
        await new Promise(r => setTimeout(r, 5))
        return handler(target)
    }
    return { fetched, counts, fetchFn }
}

test('health sweep: http 404 on shared origin does not poison sibling path', async () => {
    const realFetch = globalThis.fetch
    const { fetched, counts, fetchFn } = healthMockFetch((target) => {
        if (target.includes('/addonA/')) return { ok: true, json: async () => ({ isOnline: false, error: 'Unreachable', failureKind: 'http' }) }
        return { ok: true, json: async () => ({ isOnline: true }) }
    })
    globalThis.fetch = fetchFn
    try {
        const addons = [
            { id: 'a', installUrl: 'https://shared.example/addonA/manifest.json' },
            { id: 'b', installUrl: 'https://shared.example/addonB/manifest.json' },
        ]
        const results = await healthMod.checkAllAddonsHealth(addons)
        assert.equal(results[0].health.isOnline, false)
        assert.equal(results[1].health.isOnline, true)
        assert.equal(counts.get('https://shared.example'), 2)
        assert.ok(fetched.includes('https://shared.example/addonA/manifest.json'))
        assert.ok(fetched.includes('https://shared.example/addonB/manifest.json'))
    } finally {
        globalThis.fetch = realFetch
    }
})

test('health sweep: network failure on dead origin costs one fetch for sixty addons', async () => {
    const realFetch = globalThis.fetch
    const { counts, fetchFn } = healthMockFetch(() => ({ ok: true, json: async () => ({ isOnline: false, error: 'Unreachable', failureKind: 'network' }) }))
    globalThis.fetch = fetchFn
    try {
        const addons = Array.from({ length: 60 }, (_, i) => ({ id: `d${i}`, installUrl: `https://dead.example/addon${i}/manifest.json` }))
        const results = await healthMod.checkAllAddonsHealth(addons)
        assert.equal(counts.get('https://dead.example'), 1)
        assert.ok(results.every(r => r.health.isOnline === false))
    } finally {
        globalThis.fetch = realFetch
    }
})

test('health sweep: legacy failure without failureKind does not poison sibling path', async () => {
    const realFetch = globalThis.fetch
    const { fetched, counts, fetchFn } = healthMockFetch((target) => {
        if (target.includes('/addonA/')) return { ok: true, json: async () => ({ isOnline: false, error: 'Unreachable' }) }
        return { ok: true, json: async () => ({ isOnline: true }) }
    })
    globalThis.fetch = fetchFn
    try {
        const addons = [
            { id: 'a', installUrl: 'https://legacy.example/addonA/manifest.json' },
            { id: 'b', installUrl: 'https://legacy.example/addonB/manifest.json' },
        ]
        const results = await healthMod.checkAllAddonsHealth(addons)
        assert.equal(results[0].health.isOnline, false)
        assert.equal(results[1].health.isOnline, true)
        assert.equal(counts.get('https://legacy.example'), 2)
        assert.ok(fetched.includes('https://legacy.example/addonB/manifest.json'))
    } finally {
        globalThis.fetch = realFetch
    }
})
