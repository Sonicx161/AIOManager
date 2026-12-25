process.env.AIOMAN_DEBUG_READS = process.env.AIOMAN_DEBUG_READS || 'false'

import test, { describe } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createDebugReadMetrics, recordDbRead, getDebugReadsSnapshot, resetDebugReadsForTest, ageBucketForMs, ageMsFromEpoch } from '../lib/debug-read-metrics.js'

const DAY = 24 * 60 * 60 * 1000

describe('debug read metrics (disabled)', () => {
    test('AIOMAN_DEBUG_READS=false is a clean no-op', () => {
        const saved = process.env.AIOMAN_DEBUG_READS
        process.env.AIOMAN_DEBUG_READS = 'false'
        try {
            resetDebugReadsForTest()
            assert.equal(recordDbRead({ table: 'kv_store', op: 'pull', rows: 1, bytes: 100 }), false)
            const snap = getDebugReadsSnapshot()
            assert.equal(snap.enabled, false)
            assert.equal(snap.entries.length, 0)
            assert.deepEqual(snap.totals, { calls: 0, rows: 0, bytes: 0, totalMs: 0 })
        } finally {
            if (saved === undefined) delete process.env.AIOMAN_DEBUG_READS
            else process.env.AIOMAN_DEBUG_READS = saved
        }
    })

    test('factory with enabled=false tracks nothing', () => {
        const m = createDebugReadMetrics({ enabled: false })
        assert.equal(m.record({ table: 'kv_store', op: 'pull', rows: 9, bytes: 9 }), false)
        assert.equal(m.snapshot().entries.length, 0)
    })
})

describe('debug read metrics (enabled)', () => {
    test('aggregates calls/rows/bytes/age buckets with percentages', () => {
        const m = createDebugReadMetrics({ enabled: true })
        m.record({ table: 'kv_store', op: 'pull', rows: 1, bytes: 300, ageMs: 1 * DAY, ms: 2 })
        m.record({ table: 'kv_store', op: 'pull', rows: 1, bytes: 100, ageMs: 2 * DAY, ms: 1 })
        m.record({ table: 'kv_store_history', op: 'restore', rows: 1, bytes: 600, ageMs: 40 * DAY, ms: 5 })
        const snap = m.snapshot()
        assert.equal(snap.enabled, true)
        assert.deepEqual(snap.totals, { calls: 3, rows: 3, bytes: 1000, totalMs: 8 })
        assert.equal(snap.entries.length, 2)
        const kv = snap.entries.find((e) => e.table === 'kv_store')
        assert.equal(kv.calls, 2)
        assert.equal(kv.bytes, 400)
        assert.equal(kv.ageBucket, '<7d')
        assert.equal(kv.pctOfTotalBytes, 40)
        assert.ok(Math.abs(snap.entries.reduce((s, e) => s + e.pctOfTotalReads, 0) - 100) < 0.01)
        assert.ok(Math.abs(snap.entries.reduce((s, e) => s + e.pctOfTotalBytes, 0) - 100) < 0.01)
        // sorted by bytes desc
        assert.equal(snap.entries[0].table, 'kv_store_history')
    })

    test('age buckets and epoch normalization cover ms, sec and ISO', () => {
        assert.equal(ageBucketForMs(6 * DAY), '<7d')
        assert.equal(ageBucketForMs(8 * DAY), '7-14d')
        assert.equal(ageBucketForMs(20 * DAY), '14-30d')
        assert.equal(ageBucketForMs(60 * DAY), '30-90d')
        assert.equal(ageBucketForMs(200 * DAY), '90d+')
        assert.equal(ageBucketForMs(null), 'unknown')
        const now = Date.now()
        const msAge = ageMsFromEpoch(now - 3 * DAY, now)
        const secAge = ageMsFromEpoch(Math.floor((now - 3 * DAY) / 1000), now)
        const isoAge = ageMsFromEpoch(new Date(now - 3 * DAY).toISOString(), now)
        assert.equal(ageBucketForMs(msAge), '<7d')
        assert.equal(ageBucketForMs(secAge), '<7d')
        assert.equal(ageBucketForMs(isoAge), '<7d')
        assert.equal(ageMsFromEpoch('not-a-date', now), null)
    })

    test('caps keys and folds overflow into _overflow', () => {
        const m = createDebugReadMetrics({ enabled: true, maxKeys: 5 })
        for (let i = 0; i < 9; i++) m.record({ table: `t_${i}`, op: 'get', rows: 1, bytes: 10 })
        const snap = m.snapshot()
        assert.ok(snap.entries.length <= 6, `entries ${snap.entries.length}`)
        assert.ok(snap.entries.some((e) => e.table === '_overflow'))
        assert.equal(snap.totals.calls, 9)
    })

    test('never stores ids or urls: labels are sanitized', () => {
        const m = createDebugReadMetrics({ enabled: true })
        m.record({ table: 'kv_store', op: 'https://secret.example/x?token=abc', rows: 1, bytes: 5 })
        const snap = m.snapshot()
        assert.equal(snap.entries[0].op, 'unknown')
        assert.ok(!JSON.stringify(snap).includes('secret.example'))
    })

    test('file flush writes a parseable JSON snapshot atomically', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiom-debug-reads-'))
        const file = path.join(dir, 'reads.json')
        try {
            const m = createDebugReadMetrics({ enabled: true, filePath: file })
            m.record({ table: 'metadata_cache', op: 'get', rows: 1, bytes: 42, ageMs: 1 * DAY })
            assert.equal(m.flush(), true)
            const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
            assert.equal(parsed.totals.bytes, 42)
            assert.equal(parsed.entries[0].table, 'metadata_cache')
            assert.ok(!fs.readdirSync(dir).some((n) => n.includes('.tmp-')))
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })
})

describe('GET /api/admin/debug-reads', () => {
    test('401 unauthenticated, 200 for admin with percentage breakdown', async () => {
        const saved = {
            AIOMAN_DEBUG_READS: process.env.AIOMAN_DEBUG_READS,
            ADMIN_ENABLED: process.env.ADMIN_ENABLED,
            ADMIN_CREDENTIALS: process.env.ADMIN_CREDENTIALS,
        }
        process.env.AIOMAN_DEBUG_READS = 'true'
        process.env.ADMIN_ENABLED = 'true'
        process.env.ADMIN_CREDENTIALS = 'testadmin:test-passphrase-12345'
        const { setupTestEnv, cleanupTestEnv } = await import('./helpers.js')
        const { registerAdminRoutes } = await import('../routes/admin.js')
        resetDebugReadsForTest()
        recordDbRead({ table: 'kv_store', op: 'pull', rows: 1, bytes: 500, ageMs: 1 * DAY })
        recordDbRead({ table: 'activity_events', op: 'list', rows: 10, bytes: 500, ageMs: 50 * DAY })
        let app
        try {
            app = await setupTestEnv()
            const registered = await registerAdminRoutes(app)
            assert.equal(registered.enabled, true)
            await app.ready()

            const unauth = await app.inject({ method: 'GET', url: '/api/admin/debug-reads' })
            assert.equal(unauth.statusCode, 401)

            const login = await app.inject({
                method: 'POST',
                url: '/api/admin/login',
                headers: { origin: 'http://localhost', host: 'localhost', 'user-agent': 'db-profile-test' },
                payload: { username: 'testadmin', password: 'test-passphrase-12345' },
            })
            assert.equal(login.statusCode, 200, login.body)
            const cookie = (login.headers['set-cookie'] || []).map((c) => String(c).split(';')[0]).filter(Boolean).join('; ')
            assert.ok(cookie.length > 0)

            const res = await app.inject({ method: 'GET', url: '/api/admin/debug-reads', headers: { cookie } })
            assert.equal(res.statusCode, 200, res.body)
            const body = res.json()
            assert.equal(body.enabled, true)
            assert.ok(typeof body.startedAt === 'string')
            assert.ok(body.uptimeMs >= 0)
            assert.equal(body.totals.calls, 2)
            assert.equal(body.totals.bytes, 1000)
            assert.equal(body.entries.length, 2)
            for (const entry of body.entries) {
                assert.equal(typeof entry.pctOfTotalReads, 'number')
                assert.equal(typeof entry.pctOfTotalBytes, 'number')
            }
            assert.ok(Math.abs(body.entries.reduce((s, e) => s + e.pctOfTotalBytes, 0) - 100) < 0.01)
        } finally {
            if (app) await app.close().catch(() => {})
            cleanupTestEnv()
            for (const [key, value] of Object.entries(saved)) {
                if (value === undefined) delete process.env[key]
                else process.env[key] = value
            }
            resetDebugReadsForTest()
        }
    })
})

describe('db-profile CLI on a throwaway SQLite DB', () => {
    test('--json is read-only and returns valid percentages', async () => {
        const { default: Database } = await import('better-sqlite3')
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiom-db-profile-'))
        const dbPath = path.join(dir, 'throw.db')
        try {
            const db = new Database(dbPath)
            db.exec('CREATE TABLE kv_store_history (key TEXT, value TEXT, archived_at BIGINT)')
            db.exec('CREATE TABLE kv_store (key TEXT PRIMARY KEY, value TEXT, updated_at BIGINT)')
            const now = Date.now()
            const ins = db.prepare('INSERT INTO kv_store_history VALUES (?, ?, ?)')
            ins.run('k1', 'x'.repeat(1000), now - 1 * DAY)
            ins.run('k2', 'y'.repeat(2000), now - 40 * DAY)
            ins.run('k3', 'z'.repeat(500), Math.floor((now - 100 * DAY) / 1000))
            db.prepare('INSERT INTO kv_store VALUES (?, ?, ?)').run('k1', 'v'.repeat(3000), now)
            // Grow then delete most rows so the freelist is non-trivial.
            const big = db.prepare('INSERT INTO kv_store_history VALUES (?, ?, ?)')
            db.transaction(() => {
                for (let i = 0; i < 200; i++) big.run(`bulk-${i}`, 'b'.repeat(4000), now - 2 * DAY)
            })()
            db.exec("DELETE FROM kv_store_history WHERE key LIKE 'bulk-%'")
            db.close()

            const before = fs.statSync(dbPath)
            const script = path.resolve(import.meta.dirname, '..', 'scripts', 'db-profile.mjs')
            const run = spawnSync(process.execPath, [script, '--sqlite', dbPath, '--json'], { encoding: 'utf8' })
            assert.equal(run.status, 0, run.stderr)
            const parsed = JSON.parse(run.stdout)
            assert.equal(parsed.file.engine, 'sqlite')
            assert.equal(typeof parsed.file.freelistPct, 'number')
            assert.ok(parsed.file.freelistPct >= 10, `freelistPct ${parsed.file.freelistPct}`)
            const hist = parsed.tables.find((t) => t.name === 'kv_store_history')
            assert.ok(hist)
            assert.equal(hist.rows, 3)
            assert.ok(hist.pctOfTotalFile > 0 && hist.pctOfTotalFile <= 100)
            assert.ok(hist.pctOfLiveDb > 0 && hist.pctOfLiveDb <= 100)
            const buckets = parsed.ageMatrix.kv_store_history.buckets
            assert.equal(buckets['<7d'].rows, 1)
            assert.equal(buckets['30-90d'].rows, 1)
            assert.equal(buckets['90d+'].rows, 1)
            const bucketBytesPct = Object.values(buckets).reduce((s, b) => s + b.pctOfTableBytes, 0)
            assert.ok(Math.abs(bucketBytesPct - 100) < 0.5, `bucket pct sum ${bucketBytesPct}`)
            const dist = parsed.payloadDistribution.kv_store_history
            assert.ok(dist.maxBytes >= dist.p95Bytes && dist.p95Bytes >= dist.p50Bytes)
            assert.ok(dist.top10PctOfTableBytes > 90)
            assert.ok(parsed.actions.some((a) => a.includes('freelist')))

            const after = fs.statSync(dbPath)
            assert.equal(after.mtimeMs, before.mtimeMs)
            assert.equal(after.size, before.size)
            assert.ok(!fs.existsSync(`${dbPath}-wal`) || fs.statSync(`${dbPath}-wal`).size === 0)
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })
})

describe('sqlite freelist reclaim', () => {
    test('shrinks a bloated throwaway DB and keeps every live row', async () => {
        const { reclaimSqliteFreelist } = await import('../lib/sqlite-reclaim.js')
        const { default: Database } = await import('better-sqlite3')
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiom-reclaim-'))
        const dbPath = path.join(dir, 'bloated.db')
        try {
            const db = new Database(dbPath)
            db.pragma('auto_vacuum = INCREMENTAL')
            db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, payload TEXT)')
            const insert = db.prepare('INSERT INTO t (payload) VALUES (?)')
            db.transaction(() => {
                for (let i = 0; i < 2000; i++) insert.run('x'.repeat(4000))
            })()
            db.exec('DELETE FROM t WHERE id > 10')
            const bloatedSize = fs.statSync(dbPath).size
            assert.equal(db.prepare('SELECT COUNT(*) AS n FROM t').get().n, 10)

            let result
            for (let i = 0; i < 40; i++) {
                result = await reclaimSqliteFreelist(db, { minFreelistPages: 512, maxPagesPerRun: 512 })
                if (result.skipped) break
            }
            assert.equal(result.freelistPages < 512, true)
            const shrunkSize = fs.statSync(dbPath).size
            assert.ok(shrunkSize < bloatedSize * 0.5, `size ${bloatedSize} -> ${shrunkSize}`)
            assert.equal(db.prepare('SELECT COUNT(*) AS n FROM t').get().n, 10)
            assert.equal(db.pragma('integrity_check', { simple: true }), 'ok')
            db.close()

            const fresh = new Database(dbPath)
            const skipped = await reclaimSqliteFreelist(fresh)
            assert.equal(skipped.skipped, true)
            assert.equal(skipped.reason, 'below-threshold')
            fresh.close()

            const pgSkipped = await reclaimSqliteFreelist({ type: 'postgres', pragma: () => { throw new Error('must not run') } })
            assert.equal(pgSkipped.skipped, true)
            assert.equal(pgSkipped.reason, 'postgres')
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })
})
