import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// Own in-memory SQLite database even when the suite runs in Postgres smoke mode:
// each test file is its own process, so this never touches a shared schema.
process.env.DB_TYPE = 'sqlite'
delete process.env.TEST_DATABASE_URL
delete process.env.DATABASE_URL
process.env.ENCRYPTION_KEY = 'test-encryption-key-32bytes-long!!'
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'aiom-conflict-state-'))
process.env.DATA_DIR = DATA_DIR
process.on('exit', () => { try { fs.rmSync(DATA_DIR, { recursive: true, force: true }) } catch { } })

const T0 = 1_800_000_000_000
const RULE = { id: 'rule-1', account_id: 'acct-1' }
const OTHER_RULE = { id: 'rule-2', account_id: 'acct-2' }
const CHAIN = ['https://a.example', 'https://b.example']

let db
let createConflictState
let MAX_SWAPS
let SWAP_WINDOW_MS
let clock = T0
let seq = 0

const nowMs = () => clock
const makeConflictState = () => createConflictState({ nowMs })

const insertHistory = (ruleId, type, timestamp, accountId = 'acct-1') => db.run(
    'INSERT INTO failover_history (id, timestamp, type, rule_id, account_id) VALUES ($1, $2, $3, $4, $5)',
    [`h-${++seq}`, timestamp, type, ruleId, accountId],
)

const reset = async () => {
    clock = T0
    await db.run('DELETE FROM failover_history')
}

test.before(async () => {
    const helpers = await import('./helpers.js')
    ;({ default: db } = await import('../db.js'))
    ;({ createConflictState, MAX_SWAPS, SWAP_WINDOW_MS } = await import('../autopilot/v1/conflict-state.js'))
    await helpers.setupTestEnv()
})

test.after(async () => {
    const { cleanupTestEnv } = await import('./helpers.js')
    cleanupTestEnv()
})

test('health failover/recovery history never exhausts the fight budget', async () => {
    await reset()
    for (let i = 0; i < 4; i++) await insertHistory(RULE.id, i % 2 ? 'recovery' : 'failover', T0 - 4000 + i)
    const conflicts = makeConflictState()
    assert.equal(await conflicts.fightBudget(RULE, CHAIN), null)
    assert.deepEqual(await conflicts.classifyWrite(RULE, CHAIN, 'https://b.example', ['https://a.example']), { charged: true })
})

test('mixed health and contested history counts only real fights', async () => {
    await reset()
    for (let i = 0; i < 3; i++) await insertHistory(RULE.id, 'contested', T0 - 5000 + i)
    for (let i = 0; i < 5; i++) await insertHistory(RULE.id, i % 2 ? 'recovery' : 'failover', T0 - 2000 + i)
    const conflicts = makeConflictState()
    assert.equal(await conflicts.fightBudget(RULE, CHAIN), null, 'three fights plus health rows stay below the threshold')
    await insertHistory(RULE.id, 'contested', T0 - 1000)
    assert.ok(await conflicts.fightBudget(RULE, CHAIN), 'the fourth real fight holds')
})

test('four real fights hold until the oldest leaves the window', async () => {
    await reset()
    const at = [T0 - 30000, T0 - 20000, T0 - 10000, T0 - 5000]
    for (const timestamp of at) await insertHistory(RULE.id, 'contested', timestamp)
    const conflicts = makeConflictState()
    const hold = await conflicts.fightBudget(RULE, CHAIN)
    assert.ok(hold)
    assert.equal(hold.retryAt, at[0] + SWAP_WINDOW_MS)
    assert.equal(hold.retryHours, SWAP_WINDOW_MS / 3600000)
    assert.equal(hold.affectedRefs.length, CHAIN.length)
    assert.deepEqual(conflicts.getHold(RULE.id), hold)
})

test('contested history stays protective across a restart', async () => {
    await reset()
    for (let i = 0; i < MAX_SWAPS; i++) await insertHistory(RULE.id, 'contested', T0 - 4000 + i)
    // A restarted process has an empty in-memory map and sees only the persisted rows.
    const restarted = makeConflictState()
    assert.ok(await restarted.fightBudget(RULE, CHAIN))
})

test('contested history is scoped to one rule', async () => {
    await reset()
    for (let i = 0; i < MAX_SWAPS; i++) await insertHistory(OTHER_RULE.id, 'contested', T0 - 4000 + i, OTHER_RULE.account_id)
    const conflicts = makeConflictState()
    assert.equal(await conflicts.fightBudget(RULE, CHAIN), null)
    assert.ok(await conflicts.fightBudget(OTHER_RULE, CHAIN))
})

test('contested history expires with the swap window', async () => {
    await reset()
    for (let i = 1; i <= MAX_SWAPS; i++) await insertHistory(RULE.id, 'contested', T0 - SWAP_WINDOW_MS + i * 1000)
    const conflicts = makeConflictState()
    assert.ok(await conflicts.fightBudget(RULE, CHAIN), 'four fights inside the window hold')
    clock = T0 + 1000
    assert.equal(await conflicts.fightBudget(RULE, CHAIN), null, 'a fight exactly at the window edge no longer counts')
    clock = T0 + 5000
    assert.equal(await conflicts.fightBudget(RULE, CHAIN), null, 'every fight has expired')
})

test('an explicit retry bypasses exactly one contested hold', async () => {
    await reset()
    for (let i = 0; i < MAX_SWAPS; i++) await insertHistory(RULE.id, 'contested', T0 - 4000 + i)
    const conflicts = makeConflictState()
    assert.ok(await conflicts.fightBudget(RULE, CHAIN))
    assert.equal(conflicts.retry(RULE.id), true)
    assert.equal(await conflicts.fightBudget(RULE, CHAIN), null, 'the retry clears one decision')
    assert.ok(await conflicts.fightBudget(RULE, CHAIN), 'the recorded fights still hold afterwards')
    assert.equal(conflicts.retry('unknown-rule'), false)
})

test('in-process recorded fights protect without a history recorder', async () => {
    await reset()
    const conflicts = makeConflictState()
    for (let i = 0; i < MAX_SWAPS; i++) await conflicts.recordFight(RULE, CHAIN, 'https://b.example')
    assert.ok(await conflicts.fightBudget(RULE, CHAIN))
})
