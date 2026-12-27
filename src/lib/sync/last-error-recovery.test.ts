import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mergeConnectionLiveStates, planConnectionStatusBatch, type ConnectionStatusEntry } from '../connection-status-batch.ts'
import { classifyConnectionPush, normalizeFailedConnectionState } from './push-outcome.ts'
import {
    canApplyMediaReadFailure,
    canApplyMediaReadRecovery,
    jellyfinConnectionReadFailure,
    jellyfinConnectionReadRecovery,
    type MediaReadSession,
} from '../jellyfin/connection-health.ts'
import { mergeConnections } from '../connection-merge.ts'
import { MEDIA_SIGN_IN_REQUIRED } from '../jellyfin/connection-data.ts'
import type { Connection } from '../../types/connection.ts'
import type { JellyfinMediaReads } from '../jellyfin/reads.ts'

// Pure-helper guards for the stale-"Last error" recovery semantics that the
// store-level suites (accountSync-last-error, accountAddonOps-last-error)
// exercise end to end: confirmed success clears, anything else keeps the
// recorded error. All inputs are synthetic.

const T0 = Date.now() - 300_000
let seq = 0

test('status batch: a confirmed active outcome clears a stale error entry', () => {
    const now = Date.now()
    const current = {
        'conn-a': { status: 'error' as const, lastError: 'Nuvio push failed (500)', lastErrorAt: T0, lastSync: T0, consecutiveFailures: 3, skipCyclesRemaining: 0 },
    }
    const plan = planConnectionStatusBatch(current, [
        { connectionId: 'conn-a', status: 'active', error: null, remote: true },
    ], now)
    assert.equal(plan.changed, true)
    const entry = plan.entries['conn-a']
    assert.equal(entry.status, 'active')
    assert.equal(entry.lastError, null)
    assert.equal(entry.lastErrorAt, null)
    assert.equal(entry.consecutiveFailures, 0)
    assert.equal(entry.lastSync, now)
    assert.deepEqual(plan.activated, ['conn-a'])
})

test('status batch: clearing is not skipped as a no-op repeat', () => {
    const now = Date.now()
    // A live entry that still carries the stale error (status already active in
    // one store view) must still be rewritten once the error clears.
    const current = {
        'conn-a': { status: 'active' as const, lastError: 'stale 403', lastErrorAt: T0, lastSync: T0, consecutiveFailures: 0, skipCyclesRemaining: 0 },
    }
    const plan = planConnectionStatusBatch(current, [
        { connectionId: 'conn-a', status: 'active', error: null },
    ], now)
    assert.equal(plan.changed, true)
    assert.equal(plan.entries['conn-a'].lastError, null)

    // A genuinely unchanged cleared entry produces no churn.
    const settled = {
        'conn-a': { status: 'active' as const, lastError: null, lastErrorAt: null, lastSync: T0, consecutiveFailures: 0, skipCyclesRemaining: 0 },
    }
    const again = planConnectionStatusBatch(settled, [
        { connectionId: 'conn-a', status: 'active', error: null },
    ], now)
    assert.equal(again.changed, false)
})

test('status batch: mixed outcomes keep the failed connection errored', () => {
    const now = Date.now()
    const current = {
        'conn-ok': { status: 'error' as const, lastError: 'old failure', lastErrorAt: T0, lastSync: T0, consecutiveFailures: 2, skipCyclesRemaining: 0 },
        'conn-bad': { status: 'error' as const, lastError: 'previous failure', lastErrorAt: T0, lastSync: T0, consecutiveFailures: 1, skipCyclesRemaining: 0 },
    }
    const plan = planConnectionStatusBatch(current, [
        { connectionId: 'conn-ok', status: 'active', error: null, remote: true },
        { connectionId: 'conn-bad', status: 'error', error: 'Nuvio push failed (503)', remote: true },
    ], now)
    assert.equal(plan.entries['conn-ok'].lastError, null)
    assert.equal(plan.entries['conn-ok'].consecutiveFailures, 0)
    assert.equal(plan.entries['conn-bad'].status, 'error')
    assert.equal(plan.entries['conn-bad'].lastError, 'Nuvio push failed (503)')
    assert.equal(plan.entries['conn-bad'].lastErrorAt, now)
    assert.equal(plan.entries['conn-bad'].consecutiveFailures, 2)
    assert.deepEqual(plan.activated, ['conn-ok'])
})

function liveEntry(over: Partial<ConnectionStatusEntry> = {}): ConnectionStatusEntry {
    return Object.assign({
        status: 'active' as const, lastError: null, lastErrorAt: null,
        lastSync: T0, consecutiveFailures: 0, skipCyclesRemaining: 0,
    } satisfies ConnectionStatusEntry, over)
}
function failingEntry(over: Partial<ConnectionStatusEntry> = {}): ConnectionStatusEntry {
    return liveEntry({ status: 'error', lastError: 'Hydra push failed (502)', lastErrorAt: T0, consecutiveFailures: 3, ...over })
}

test('live merge: a skipped active/null state never retires a local failure', () => {
    const current = { c1: failingEntry() }
    const incoming = { c1: liveEntry({ lastSync: T0 + 10_000, skipCyclesRemaining: 3 }) }
    // No confirmed evidence for this login: the failure survives even though
    // the incoming state looks clean and is newer.
    const merged = mergeConnectionLiveStates(current, incoming, { confirmedIds: new Set<string>(), clearEvidenceAt: T0 + 20_000 })
    assert.equal(merged.c1.status, 'error')
    assert.equal(merged.c1.lastError, 'Hydra push failed (502)')
})

test('live merge: a confirmed active/null state clears, unless the failure is newer than the evidence', () => {
    const current = { c1: failingEntry() }
    const incoming = { c1: liveEntry({ lastSync: T0 + 10_000 }) }
    const cleared = mergeConnectionLiveStates(current, incoming, { confirmedIds: new Set(['c1']), clearEvidenceAt: T0 + 10_000 })
    assert.equal(cleared.c1.status, 'active')
    assert.equal(cleared.c1.lastError, null)

    // An error recorded after the clear evidence was captured wins.
    const newerFailure = { c1: failingEntry({ lastErrorAt: T0 + 30_000 }) }
    const kept = mergeConnectionLiveStates(newerFailure, incoming, { confirmedIds: new Set(['c1']), clearEvidenceAt: T0 + 10_000 })
    assert.equal(kept.c1.status, 'error')
    assert.equal(kept.c1.lastErrorAt, T0 + 30_000)
})

test('live merge: streak-only active noise never clears, even when confirmed', () => {
    const current = { c1: failingEntry() }
    const incoming = { c1: liveEntry({ lastSync: T0 + 10_000, consecutiveFailures: 2 }) }
    const merged = mergeConnectionLiveStates(current, incoming, { confirmedIds: new Set(['c1']), clearEvidenceAt: T0 + 10_000 })
    assert.equal(merged.c1.status, 'error')
})

test('live merge without a confirmed set: only evidence at least as new as the failure clears', () => {
    const current = { c1: failingEntry() }
    const older = { c1: liveEntry({ lastSync: T0 - 5_000 }) }
    assert.equal(mergeConnectionLiveStates(current, older).c1.status, 'error')
    const newer = { c1: liveEntry({ lastSync: T0 + 5_000 }) }
    assert.equal(mergeConnectionLiveStates(current, newer).c1.status, 'active')
})

test('live merge: newer local health outranks an older incoming failure, and vice versa', () => {
    const healthy = { c1: liveEntry({ lastSync: T0 + 10_000 }) }
    const olderFailure = { c1: failingEntry({ lastErrorAt: T0, lastSync: T0 }) }
    const keptHealthy = mergeConnectionLiveStates(healthy, olderFailure)
    assert.equal(keptHealthy.c1.status, 'active')
    assert.equal(keptHealthy.c1.lastError, null)

    const newerFailure = { c1: failingEntry({ lastErrorAt: T0 + 20_000, lastSync: T0 + 20_000 }) }
    const tookFailure = mergeConnectionLiveStates(healthy, newerFailure)
    assert.equal(tookFailure.c1.status, 'error')
    assert.equal(tookFailure.c1.lastErrorAt, T0 + 20_000)
})

test('live merge: same-class entries resolve by evidence, unmentioned entries are kept', () => {
    const current = { c1: failingEntry({ lastError: 'old failure', lastErrorAt: T0 }), other: liveEntry() }
    const incoming = { c1: failingEntry({ lastError: 'newer failure', lastErrorAt: T0 + 5_000 }) }
    const merged = mergeConnectionLiveStates(current, incoming)
    assert.equal(merged.c1.lastError, 'newer failure')
    assert.deepEqual(merged.other, current.other)

    // No local entry: the incoming state is adopted as-is.
    const adopted = mergeConnectionLiveStates({}, { c9: liveEntry() })
    assert.equal(adopted.c9.status, 'active')
})

test('push outcome classification: only confirmed outcomes clear', () => {
    const accountId = `acc-${++seq}`
    const staleState = { 'c1': { status: 'active', lastError: 'stale', lastErrorAt: T0, lastSync: T0, consecutiveFailures: 2, skipCyclesRemaining: 0 } }
    assert.deepEqual(
        classifyConnectionPush(accountId, 'c1', staleState, Date.now(), { c1: { outcome: 'written' } }),
        { kind: 'confirmed' },
    )
    assert.deepEqual(
        classifyConnectionPush(accountId, 'c1', staleState, Date.now(), { c1: { outcome: 'unchanged' } }),
        { kind: 'confirmed' },
    )
    assert.deepEqual(
        classifyConnectionPush(accountId, 'c1', staleState, Date.now(), { c1: { outcome: 'skipped', reason: 'backoff' } }),
        { kind: 'skipped', reason: 'backoff' },
    )
    assert.deepEqual(
        classifyConnectionPush(accountId, 'c1', staleState, Date.now(), { c1: { outcome: 'failed', error: 'push exploded' } }),
        { kind: 'failed', error: 'push exploded' },
    )
    assert.deepEqual(
        classifyConnectionPush(accountId, 'c1', staleState, Date.now(), { c1: { outcome: 'skipped', reason: 'not-a-target' } }),
        { kind: 'not-target' },
    )
})

test('push outcome classification without explicit outcomes uses fresh evidence only', () => {
    const fresh = { status: 'active', lastError: null, lastErrorAt: null, lastSync: Date.now(), consecutiveFailures: 0, skipCyclesRemaining: 0 }
    assert.deepEqual(
        classifyConnectionPush(`acc-fresh-${++seq}`, 'c1', { c1: fresh }, Date.now(), undefined, new Set<string>(), 'hydra'),
        { kind: 'confirmed' },
    )
    const stale = { status: 'active', lastError: null, lastErrorAt: null, lastSync: T0, consecutiveFailures: 0, skipCyclesRemaining: 0 }
    assert.deepEqual(
        classifyConnectionPush(`acc-stale-${++seq}`, 'c1', { c1: stale }, Date.now(), undefined, new Set(['hydra']), 'hydra'),
        { kind: 'skipped' },
    )
    const errored = { status: 'error', lastError: 'still broken', lastErrorAt: T0, lastSync: T0, consecutiveFailures: 3, skipCyclesRemaining: 1 }
    assert.deepEqual(
        classifyConnectionPush(`acc-err-${++seq}`, 'c1', { c1: errored }, Date.now()),
        { kind: 'failed', error: 'still broken' },
    )
})

test('failure normalization never overrides a confirmed or skipped outcome', () => {
    const activeState = { status: 'active', lastError: null, lastErrorAt: null, lastSync: T0, consecutiveFailures: 0, skipCyclesRemaining: 2 }
    assert.equal(normalizeFailedConnectionState({ outcome: 'written' }, activeState), null)
    assert.equal(normalizeFailedConnectionState({ outcome: 'skipped', reason: 'backoff' }, activeState), null)

    // A below-backoff explicit failure still normalizes to a visible error,
    // keeping the prior confirmed lastSync.
    const failed = normalizeFailedConnectionState({ outcome: 'failed', error: 'first failure' }, activeState)
    assert.equal(failed?.message, 'first failure')
    assert.equal(failed?.state.status, 'error')
    assert.equal(failed?.state.lastSync, T0)
    assert.equal(failed?.state.consecutiveFailures, 1)
})

type MediaReadStub = { status: string; checkedAt?: number; startedAt?: number; httpStatus?: number; message?: string; data?: unknown }
function mediaReads(resume: MediaReadStub, played: MediaReadStub): JellyfinMediaReads {
    return { resume, played, sessions: { status: 'success', data: [], checkedAt: T0 } } as unknown as JellyfinMediaReads
}
const successAt = (checkedAt: number) => ({ status: 'success', data: {}, checkedAt })
const deniedAt = (checkedAt: number, httpStatus?: number) => ({ status: 'denied', message: 'denied', checkedAt, ...(httpStatus ? { httpStatus } : {}) })

test('Jellyfin recovery evidence needs both head reads live-successful', () => {
    assert.deepEqual(
        jellyfinConnectionReadRecovery(mediaReads(successAt(T0 + 10), successAt(T0 + 20))),
        { checkedAt: T0 + 10, startedAt: T0 + 10 },
    )
    // Partial or unverified reads are not recovery evidence.
    assert.equal(jellyfinConnectionReadRecovery(mediaReads(successAt(T0), { status: 'waiting', message: 'wait' })), undefined)
    assert.equal(jellyfinConnectionReadRecovery(mediaReads(deniedAt(T0), successAt(T0))), undefined)
    assert.equal(jellyfinConnectionReadRecovery(mediaReads(successAt(T0), deniedAt(T0))), undefined)
})

test('Jellyfin failure evidence needs both reads denied', () => {
    assert.equal(jellyfinConnectionReadFailure(mediaReads(successAt(T0), successAt(T0))), undefined)
    assert.equal(jellyfinConnectionReadFailure(mediaReads(deniedAt(T0), successAt(T0))), undefined)
    const failure = jellyfinConnectionReadFailure(mediaReads(deniedAt(T0, 401), deniedAt(T0 + 5, 403)))
    assert.equal(failure?.status, 'expired')
    assert.equal(failure?.checkedAt, T0)
})

function jellyfinConn(over: Partial<Connection> = {}): Connection {
    return Object.assign({
        id: 'jf-1', platform: 'jellyfin', connectionType: 'native', enabled: true,
        status: 'error', credentials: { jellyfin: 'sealed-session' },
        lastSync: T0, lastKnownAddonCount: 0, capabilities: [],
        consecutiveFailures: 2, lastError: 'The saved sign-in was rejected', lastErrorAt: T0 - 500,
        mediaServer: {
            product: 'jellyfin', productName: 'Jellyfin', serverId: 'srv-1', serverName: 'Home',
            userId: 'user-1', userName: 'User', authMethod: 'token', lastCheckedAt: T0 - 1000,
        },
    } satisfies Connection, over)
}
function mediaSession(over: Partial<MediaReadSession> = {}): MediaReadSession {
    return Object.assign({ credentials: 'sealed-session', userId: 'user-1', serverId: 'srv-1', checkedAt: T0, startedAt: T0 } satisfies MediaReadSession, over)
}

test('Jellyfin recovery may clear only on the same incarnation with fresh evidence', () => {
    assert.equal(canApplyMediaReadRecovery(jellyfinConn(), mediaSession()), true)
    // A verification completed while the read was in flight wins.
    const verified = jellyfinConn({
        mediaServer: {
            product: 'jellyfin', productName: 'Jellyfin', serverId: 'srv-1', serverName: 'Home',
            userId: 'user-1', userName: 'User', authMethod: 'token', lastCheckedAt: T0 + 1,
        },
    })
    assert.equal(canApplyMediaReadRecovery(verified, mediaSession()), false)
    // An error recorded after the reads were checked blocks the clear.
    const newerError = jellyfinConn({ lastErrorAt: T0 + 1 })
    assert.equal(canApplyMediaReadRecovery(newerError, mediaSession()), false)
    // A different incarnation (rotated credential or another user) never inherits the clear.
    assert.equal(canApplyMediaReadRecovery(jellyfinConn(), mediaSession({ credentials: 'rotated' })), false)
    assert.equal(canApplyMediaReadRecovery(jellyfinConn(), mediaSession({ userId: 'user-2' })), false)
    assert.equal(canApplyMediaReadRecovery(jellyfinConn({ enabled: false }), mediaSession()), false)
    // The media-recovery gate is Jellyfin-family only.
    assert.equal(canApplyMediaReadRecovery(jellyfinConn({ platform: 'realstream' }), mediaSession()), false)
    // The failure gate shares the same identity/freshness rules.
    assert.equal(canApplyMediaReadFailure(jellyfinConn(), mediaSession()), true)
    assert.equal(canApplyMediaReadFailure(verified, mediaSession()), false)
})

function jellyfinRecord(over: Partial<Connection> = {}): Connection {
    return Object.assign({
        id: 'jf-merge', platform: 'jellyfin', connectionType: 'native', enabled: true,
        status: 'active', credentials: {}, lastSync: T0, lastKnownAddonCount: 0,
        capabilities: [], consecutiveFailures: 0,
        mediaServer: {
            product: 'jellyfin', productName: 'Jellyfin', serverId: 'srv-1', serverName: 'Home',
            userId: 'user-1', userName: 'User', authMethod: 'token', lastCheckedAt: T0,
        },
    } satisfies Connection, over)
}

test('connection merge: a credentialed pending Jellyfin record activates without the sign-in error', () => {
    const local = jellyfinRecord({ status: 'pending', lastError: MEDIA_SIGN_IN_REQUIRED, credentials: {} })
    const incoming = jellyfinRecord({ status: 'pending', credentials: { jellyfin: 'sealed-session' } })
    const merged = mergeConnections([local], [incoming], 'merge')!
    assert.equal(merged[0].status, 'active')
    assert.ok(!merged[0].lastError)
})

test('connection merge: an explicit cleared incoming error replaces the stale local one', () => {
    const local = jellyfinRecord({ status: 'error', lastError: 'denied 401', credentials: { jellyfin: 'sealed-session' } })
    const incoming = jellyfinRecord({ status: 'active', lastError: null as unknown as string, credentials: {} })
    const merged = mergeConnections([local], [incoming], 'merge')!
    assert.equal(merged[0].status, 'active')
    assert.ok(!merged[0].lastError)
})

test('connection merge: a different user without a credential stays pending sign-in', () => {
    const local = jellyfinRecord({ credentials: { jellyfin: 'sealed-session' } })
    const incoming = jellyfinRecord({
        status: 'active', credentials: {},
        mediaServer: {
            product: 'jellyfin', productName: 'Jellyfin', serverId: 'srv-1', serverName: 'Home',
            userId: 'user-2', userName: 'User', authMethod: 'token', lastCheckedAt: T0,
        },
    })
    const merged = mergeConnections([local], [incoming], 'merge')!
    assert.equal(merged[0].status, 'pending')
    assert.equal(merged[0].lastError, MEDIA_SIGN_IN_REQUIRED)
})

test('connection merge: an explicit cleared RealStream record replaces the stale error', () => {
    const local: Connection = {
        id: 'rs-1', platform: 'realstream', connectionType: 'native', enabled: true,
        status: 'error', credentials: { email: 'r@example.com' }, lastSync: T0,
        lastKnownAddonCount: 0, capabilities: [], consecutiveFailures: 2,
        lastError: 'RealStream unreachable', lastErrorAt: T0,
    }
    const incoming: Partial<Connection> = { ...local, status: 'active', lastError: null as unknown as string, lastErrorAt: null as unknown as number, credentials: {} }
    const merged = mergeConnections([local], [incoming], 'merge')!
    assert.equal(merged[0].status, 'active')
    assert.ok(!merged[0].lastError)
})
