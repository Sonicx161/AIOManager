import test from 'node:test'
import assert from 'node:assert/strict'
import { createMerge } from '../autopilot/v1/merge.js'
import { orderManagedGroups } from '../utils/addon-order.js'
import { createWriters } from '../autopilot/v1/writers.js'

// Grouped priority for the outbound Stremio projection: the active member of a
// managed chain takes its primary's saved slot, exactly as Nuvio does. These are
// pure/unit cases plus one writer-level case; no database is touched.

const url = (id) => `https://${id.toLowerCase()}.example`
const row = (id, enabled = true) => ({
    transportUrl: url(id),
    manifest: { id, name: id, version: '1.0.0', types: ['movie'], resources: ['stream'] },
    flags: { enabled },
})
const ids = (list) => list.map(a => a.manifest?.id || a.transportUrl)
const enabledIds = (list) => list.filter(a => a.flags?.enabled !== false).map(a => a.manifest?.id)
const chain = (memberIds, targetId) => ({ urls: memberIds.map(url), target: url(targetId) })
// What prepareAddonsForStremio hands the writer: only enabled rows survive.
const projection = (saved) => saved.filter(a => a.flags?.enabled !== false)

const chains = [
    chain(['I1', 'I2', 'I3'], 'I1'),
    chain(['D1', 'D2'], 'D1'),
    chain(['H1', 'H2'], 'H1'),
    chain(['S1', 'S2', 'S3'], 'S1'),
]
const withActive = (saved, active) => saved.map(a => ({ ...a, flags: { ...a.flags, enabled: active.includes(a.manifest.id) } }))

test('stremio order: interleaved group takes the primary slot when the primary fails', () => {
    const saved = ['M1', 'M2', 'M3', 'M4', 'M5', 'I1', 'D1', 'H1', 'S1', 'I2', 'D2', 'H2', 'S2', 'I3', 'H3', 'S3'].map(id => row(id))
    const rows = projection(withActive(saved, ['M1', 'M2', 'M3', 'M4', 'M5', 'I1', 'D2', 'H1', 'S1']))
    assert.deepEqual(ids(orderManagedGroups(rows, saved, chains)), ['M1', 'M2', 'M3', 'M4', 'M5', 'I1', 'D2', 'H1', 'S1'])
})

test('stremio order: mirrored saved layout with S2 before I1 keeps group slots', () => {
    const saved = ['M1', 'M2', 'M3', 'M4', 'M5', 'S2', 'I1', 'S3', 'D1', 'I2', 'H1', 'I3', 'S1', 'D2', 'H2', 'H3'].map(id => row(id))
    const rows = projection(withActive(saved, ['M1', 'M2', 'M3', 'M4', 'M5', 'I1', 'D1', 'H1', 'S2']))
    assert.deepEqual(ids(orderManagedGroups(rows, saved, chains)), ['M1', 'M2', 'M3', 'M4', 'M5', 'I1', 'D1', 'H1', 'S2'])
})

test('stremio order: grouped saved layout is unchanged', () => {
    const saved = ['M1', 'M2', 'M3', 'M4', 'M5', 'I1', 'I2', 'I3', 'D1', 'D2', 'H1', 'H2', 'H3', 'S1', 'S2', 'S3'].map(id => row(id))
    const rows = projection(withActive(saved, ['M1', 'M2', 'M3', 'M4', 'M5', 'I1', 'D2', 'H1', 'S1']))
    assert.deepEqual(ids(orderManagedGroups(rows, saved, chains)), ['M1', 'M2', 'M3', 'M4', 'M5', 'I1', 'D2', 'H1', 'S1'])
})

test('stremio order: unrelated rows keep their relative order around group slots', () => {
    const saved = ['D1', 'M1', 'S1', 'D2', 'M2', 'S2'].map(id => row(id))
    const rows = projection(withActive(saved, ['M1', 'S1', 'D2', 'M2']))
    const ordered = orderManagedGroups(rows, saved, [chain(['D1', 'D2'], 'D2'), chain(['S1', 'S2'], 'S1')])
    assert.deepEqual(ids(ordered), ['D2', 'M1', 'S1', 'M2'])
    assert.deepEqual(ids(ordered).filter(id => id.startsWith('M')), ['M1', 'M2'])
})

test('stremio order: a preserved row is not claimed by a chain and keeps its saved slot', () => {
    const saved = ['M1', 'D1', 'P1', 'S1', 'D2'].map(id => row(id))
    const rows = projection(withActive(saved, ['M1', 'P1', 'S1', 'D2']))
    const ordered = orderManagedGroups(rows, saved, [chain(['D1', 'D2'], 'D2'), chain(['S1'], 'S1')])
    assert.deepEqual(ids(ordered), ['M1', 'D2', 'P1', 'S1'])
})

test('stremio order: no managed chains means no reordering', () => {
    const saved = ['M1', 'D1', 'H1', 'D2'].map(id => row(id))
    const rows = projection(withActive(saved, ['M1', 'H1', 'D2']))
    const ordered = orderManagedGroups(rows, saved, [])
    assert.equal(ordered, rows)
    assert.deepEqual(ids(ordered), ['M1', 'H1', 'D2'])
})

test('stremio order: the saved reference and rows are not mutated', () => {
    const saved = ['M1', 'D1', 'S1', 'D2', 'S2'].map(id => row(id))
    const rows = projection(withActive(saved, ['M1', 'S1', 'D2']))
    const savedSnapshot = structuredClone(saved)
    const rowsSnapshot = structuredClone(rows)
    orderManagedGroups(rows, saved, [chain(['D1', 'D2'], 'D2'), chain(['S1', 'S2'], 'S1')])
    assert.deepEqual(saved, savedSnapshot)
    assert.deepEqual(rows, rowsSnapshot)
})

// --- merge: chain info handed to the writer --------------------------------

const log = { info() { }, warn() { }, error() { }, debug() { } }
const isSubstantial = (manifest) => Boolean(manifest && manifest.id && manifest.name && Array.isArray(manifest.types) && manifest.types.length > 0)
const makeMerge = ({ remote = [], plans = async () => [] } = {}) => createMerge({
    fastify: { log },
    stremioDriver: { readAddons: async () => remote },
    checkAddonHealthInternal: async () => true,
    recordFailoverHistory: async () => { },
    isSubstantial,
    fetchManifestRaw: async () => null,
    siblingChainPlans: plans,
})

test('merge: buildReconciledList returns own and sibling chains for the projection', async () => {
    const stored = ['M1', 'D1', 'S1', 'D2', 'S2', 'H1'].map(id => row(id))
    const plans = async () => [{ ruleId: 'sub', urls: [url('S1'), url('S2')], target: url('S1') }, { ruleId: 'http', urls: [url('H1')], target: url('H1') }]
    const { buildReconciledList } = makeMerge({ remote: stored, plans })
    const built = await buildReconciledList('auth', [url('D1'), url('D2')], url('D2'), 'acct', 'rule', stored)
    const managed = built.managedChains.map(c => ({ urls: c.urls.map(u => u.replace(/^https:\/\//, '').replace(/\.example$/, '')), target: c.target.replace(/^https:\/\//, '').replace(/\.example$/, '') }))
    assert.deepEqual(managed, [
        { urls: ['d1', 'd2'], target: 'd2' },
        { urls: ['s1', 's2'], target: 's1' },
        { urls: ['h1'], target: 'h1' },
    ])
})

test('merge: preserved URLs are never claimed by a managed chain', async () => {
    const stored = ['M1', 'D1', 'S1', 'D2', 'S2'].map(id => row(id))
    const plans = async () => Object.assign([{ ruleId: 'sub', urls: [url('S2')], target: url('S2') }], { contestedUrls: [url('S1')] })
    const { buildReconciledList } = makeMerge({ remote: stored, plans })
    const built = await buildReconciledList('auth', [url('D1'), url('S1'), url('D2')], url('D2'), 'acct', 'rule', stored)
    assert.deepEqual(built.managedChains.map(c => c.urls), [[url('D1'), url('D2')], [url('S2')]])
})

test('merge: saved (authoritative) reconciliation also returns managed chains', async () => {
    const stored = ['M1', 'D1', 'S1', 'D2', 'S2'].map(id => row(id))
    const plans = async () => [{ ruleId: 'sub', urls: [url('S1'), url('S2')], target: url('S2') }]
    const { buildReconciledList } = makeMerge({ remote: stored, plans })
    const built = await buildReconciledList('auth', [url('D1'), url('D2')], url('D2'), 'acct', 'rule', stored, false, 'owner', 'conn', { authoritativeMembership: true })
    assert.deepEqual(built.managedChains.map(c => c.target), [url('D2'), url('S2')])
})

// --- writer: the projection is what reaches Stremio ------------------------

test('writer: outbound Stremio list is group-ordered without touching the canonical list', async () => {
    const written = []
    const writers = createWriters({
        fastify: { log },
        nowMs: () => 0,
        reconciler: null,
        stremioDriver: { writeAddons: async (_authKey, list) => { written.push(list) } },
        siblingChainPlans: async () => [],
        buildReconciledList: async () => { throw new Error('not used') },
        fetchAndRefreshManifest: async () => null,
        prepareAddonsForStremio: (addons) => addons.filter(a => a.flags?.enabled !== false).map(a => ({ transportUrl: a.transportUrl, manifest: a.manifest, flags: a.flags })),
        areCollectionsDifferent: () => true,
        runtimeState: null,
        workerFence: null,
        cycleCache: { getOrLoad: async (name) => (name === 'destinations' ? new Map() : 'conn-1') },
    })
    const saved = ['M1', 'M2', 'M3', 'M4', 'M5', 'I1', 'D1', 'H1', 'S1', 'I2', 'D2', 'H2', 'S2', 'I3', 'H3', 'S3'].map(id => row(id))
    const canonical = withActive(saved, ['M1', 'M2', 'M3', 'M4', 'M5', 'I1', 'D2', 'H1', 'S1'])
    const snapshot = structuredClone(canonical)
    await writers.writeStremioCollection('auth', canonical, {
        remoteAddons: [], normalizedActive: url('D2'), accountId: 'acct', syncUser: 'owner', connectionId: 'conn', ruleId: null,
        chain: [url('D1'), url('D2')], managedChains: chains,
    })
    assert.deepEqual(enabledIds(written.at(-1)), ['M1', 'M2', 'M3', 'M4', 'M5', 'I1', 'D2', 'H1', 'S1'])
    assert.deepEqual(canonical, snapshot)
})
