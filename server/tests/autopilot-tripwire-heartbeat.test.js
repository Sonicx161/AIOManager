import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// Own in-memory SQLite database, also when the suite runs in Postgres smoke mode.
process.env.DB_TYPE = 'sqlite'
delete process.env.TEST_DATABASE_URL
delete process.env.DATABASE_URL
process.env.ENCRYPTION_KEY = 'test-encryption-key-32bytes-long!!'
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'aiom-tripwire-'))
process.env.DATA_DIR = DATA_DIR
process.on('exit', () => { try { fs.rmSync(DATA_DIR, { recursive: true, force: true }) } catch { } })

const MINUTE = 60_000
const RULES = 200
const A = 'https://a.example'
const B = 'https://b.example'
const ruleId = i => `rule-${String(i).padStart(4, '0')}`
const addon = url => ({
    transportUrl: url,
    manifest: { id: `org.${url.split('//')[1].split('.')[0]}`, name: url, version: '1.0.0', types: ['movie'], resources: ['stream'] },
    flags: { enabled: true },
})

const healthy = () => ({
    checkAddonHealthInternal: async () => true,
    getHealthLatency: () => 1,
    memberStatus: async () => ({ state: 'UP', goodStreak: 6, badStreak: 0, latencyMs: 1 }),
    beginProbeCycle() { },
    endProbeCycle() { },
})

test('write tripwire: heartbeats and two outages an hour never trip it, a rewrite loop still does', async () => {
    const { setupTestEnv, cleanupTestEnv, encryptForTest } = await import('./helpers.js')
    const { createAutopilotEngine } = await import('../autopilot/engine.js')
    const { autopilotDb, autopilotTripwire, resetAutopilotTripwire } = await import('../autopilot/write-tripwire.js')
    const { default: db } = await import('../db.js')

    const app = await setupTestEnv()
    app.log = { info() { }, warn() { }, error() { }, debug() { } }
    let clock = Date.now()
    resetAutopilotTripwire({ env: {}, now: () => clock, logger: app.log })

    const collection = [addon(A), addon(B)]
    const engine = createAutopilotEngine(app, null, {
        stremioDriver: { readAddons: async () => collection, writeAddons: async () => { } },
        createHealthChecker: healthy, now: () => clock, workerLock: null,
    })

    const chain = encryptForTest(JSON.stringify([A, B]))
    const list = encryptForTest(JSON.stringify(collection))
    for (let i = 0; i < RULES; i++) {
        await db.run(`INSERT INTO autopilot_rules (id, account_id, auth_key, priority_chain, addon_list, active_url, is_active, is_automatic, owner_sync_user, platform, updated_at)
            VALUES ($1,$2,$3,$4,$5,$6,1,1,$7,'stremio',$8)`,
            [ruleId(i), `acct-${i}`, encryptForTest('key'), chain, list, encryptForTest(A), `owner-${i}`, clock])
    }

    try {
        for (let minute = 0; minute < 180; minute++) {
            await engine.runAutopilot()
            const { safeMode, activeRules, limits } = autopilotTripwire.snapshot()
            assert.equal(safeMode, null, `tripped at minute ${minute}: ${safeMode?.statements} writes, limit ${limits.statements}, ${activeRules} active rules`)
            // One rule keeps being evaluated while the rest stay steady.
            engine.invalidateRuleCaches([ruleId(0)])
            clock += MINUTE
        }
        const steady = autopilotTripwire.snapshot()
        assert.equal(steady.activeRules, RULES, 'every rule that writes a heartbeat sizes the limit')
        assert.ok(steady.totals.statements > RULES * 5, 'heartbeats were written during the run')

        const rewriteEveryRule = async () => {
            for (let i = 0; i < RULES; i++) {
                autopilotTripwire.noteRule(ruleId(i))
                await autopilotDb.run('UPDATE autopilot_rules SET updated_at = $1 WHERE id = $2', [clock, ruleId(i)]).catch(() => { })
            }
        }

        // Two failovers and recoveries of every rule are about 12 writes per rule.
        for (let i = 0; i < 12; i++) await rewriteEveryRule()
        const busy = autopilotTripwire.snapshot()
        assert.equal(busy.safeMode, null, `two outages of every rule tripped it: ${busy.safeMode?.statements} writes, limit ${busy.limits.statements}`)

        clock += 2 * 60 * MINUTE
        let minutes = 0
        while (!autopilotTripwire.isSafeMode() && minutes < 60) {
            clock += MINUTE
            minutes++
            await rewriteEveryRule()
        }
        assert.ok(autopilotTripwire.isSafeMode(), 'a loop rewriting every rule each cycle must trip')
        assert.ok(minutes <= 35, `tripped after ${minutes} minutes`)
    } finally {
        resetAutopilotTripwire()
        cleanupTestEnv()
    }
})
