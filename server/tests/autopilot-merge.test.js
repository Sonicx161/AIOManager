import test from 'node:test'
import assert from 'node:assert/strict'
import { createMerge } from '../autopilot/v1/merge.js'

// Same shape as commit.js's stableStringify, kept local so this unit test does not load the
// write-tripwire database facade just to compare a list.
const stableStringify = (value) => {
    if (value === undefined) return 'undefined'
    if (value === null || typeof value !== 'object') return JSON.stringify(value)
    if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
    return `{${Object.keys(value)
        .filter(key => value[key] !== undefined)
        .sort()
        .map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
        .join(',')}}`
}
const addonListChanged = (storedKey, nextList) => storedKey !== stableStringify(nextList ?? null)

const A = 'https://a.example'
const B = 'https://b.example'
const C = 'https://c.example'
const D = 'https://d.example'
const E = 'https://e.example'
const S = 'https://s.example'

const log = { info() { }, warn() { }, error() { }, debug() { } }

const addon = (url, { enabled = true, id, name, protectedFlag, metadata } = {}) => ({
    transportUrl: url,
    manifest: { id: id || `id-${url}`, name: name || url, version: '1.0.0', types: ['movie'], resources: ['catalog'] },
    flags: { enabled, ...(protectedFlag !== undefined ? { protected: protectedFlag } : {}) },
    metadata: metadata || { source: 'stored', url },
})

const isSubstantial = (manifest) => Boolean(manifest && manifest.id && manifest.name && Array.isArray(manifest.types) && manifest.types.length > 0)

const makeMerge = ({ remote = [], plans = async () => [], health = true, excluded = null } = {}) => createMerge({
    fastify: { log },
    stremioDriver: { readAddons: async () => remote },
    checkAddonHealthInternal: async () => health,
    recordFailoverHistory: async () => { },
    isSubstantial,
    fetchManifestRaw: async () => null,
    siblingChainPlans: plans,
    ...(excluded ? { loadStremioExcludedUrls: excluded } : {}),
})

const urls = (list) => list.map(a => a.transportUrl)
const byUrl = (list, url) => list.find(a => a.transportUrl === url)

// 1. A non-chain addon present only in the stale snapshot is not resurrected.
test('non-chain addon absent from live is dropped from canonical on failover', async () => {
    const stored = [addon(A, { enabled: true }), addon(B, { enabled: false }), addon(C, { enabled: true })]
    const remote = [addon(A, { enabled: true }), addon(B, { enabled: false })]
    const { buildReconciledList } = makeMerge({ remote })

    const built = await buildReconciledList('auth', [A, B], B, 'acct', 'rule', stored)
    assert.deepEqual(urls(built.canonical), [A, B])
    assert.equal(byUrl(built.canonical, A).flags.enabled, false)
    assert.equal(byUrl(built.canonical, B).flags.enabled, true)
    // The shrunk list differs from the stored snapshot, so commit saves it back without C.
    assert.equal(addonListChanged(stableStringify(stored), built.canonical), true)
    assert.equal(stableStringify(built.canonical).includes(C), false)
})

test('non-chain addon absent from live is dropped from canonical on recovery', async () => {
    const stored = [addon(A, { enabled: false }), addon(B, { enabled: true }), addon(C, { enabled: true })]
    const remote = [addon(A, { enabled: false }), addon(B, { enabled: true })]
    const { buildReconciledList } = makeMerge({ remote })

    const built = await buildReconciledList('auth', [A, B], A, 'acct', 'rule', stored)
    assert.deepEqual(urls(built.canonical), [A, B])
    assert.equal(byUrl(built.canonical, A).flags.enabled, true)
    assert.equal(byUrl(built.canonical, B).flags.enabled, false)
    assert.equal(stableStringify(built.canonical).includes(C), false)
})

// 2. Chain members are still restored when the live read lost them.
test('chain member absent from live is still restored', async () => {
    const stored = [addon(A, { enabled: true }), addon(B, { enabled: false })]
    const remote = [addon(B, { enabled: false })]
    const { buildReconciledList } = makeMerge({ remote })

    const built = await buildReconciledList('auth', [A, B], A, 'acct', 'rule', stored)
    assert.ok(urls(built.canonical).includes(A))
    assert.ok(urls(built.canonical).includes(B))
    assert.equal(byUrl(built.canonical, A).flags.enabled, true)
    assert.equal(byUrl(built.canonical, B).flags.enabled, false)
})

test('chain member missing from both snapshot and live is reconstituted', async () => {
    const stored = [addon(B, { enabled: false })]
    const remote = [addon(B, { enabled: false })]
    const { buildReconciledList } = makeMerge({ remote })

    const built = await buildReconciledList('auth', [A, B], A, 'acct', 'rule', stored)
    assert.ok(urls(built.canonical).includes(A))
    assert.equal(byUrl(built.canonical, A).flags.enabled, true)
})

// 3. Sibling chains are managed by another rule: never pruned as unrelated.
test('sibling chain member absent from live is retained', async () => {
    const local = [addon(A, { enabled: true }), addon(B, { enabled: false }), addon(S, { enabled: true })]
    const remote = [addon(A, { enabled: true }), addon(B, { enabled: false })]
    const { mergeAddons } = makeMerge()

    const merged = mergeAddons(local, remote, [A, B], [S])
    assert.ok(urls(merged).includes(S))
})

test('sibling plan chain member absent from live survives buildReconciledList', async () => {
    const stored = [addon(A, { enabled: true }), addon(B, { enabled: false }), addon(S, { enabled: true })]
    const remote = [addon(A, { enabled: true }), addon(B, { enabled: false })]
    const plans = async () => [{ ruleId: 'sibling', urls: [S], target: S }]
    const { buildReconciledList } = makeMerge({ remote, plans })

    const built = await buildReconciledList('auth', [A, B], A, 'acct', 'rule', stored)
    assert.ok(urls(built.canonical).includes(S))
})

// 4. A non-chain addon still live keeps its position, flags and metadata.
test('live non-chain addon keeps order, protected flag and metadata', async () => {
    const stored = [
        addon(A, { enabled: true }),
        addon(D, { enabled: true, protectedFlag: true, metadata: { pinned: true } }),
        addon(B, { enabled: false }),
    ]
    const remote = [addon(A, { enabled: true }), addon(D, { enabled: true }), addon(B, { enabled: false })]
    const { buildReconciledList } = makeMerge({ remote })

    const built = await buildReconciledList('auth', [A, B], A, 'acct', 'rule', stored)
    assert.deepEqual(urls(built.canonical), [A, D, B])
    assert.equal(byUrl(built.canonical, D).flags.protected, true)
    assert.deepEqual(byUrl(built.canonical, D).metadata, { pinned: true })
})

// 5. Safety: an empty live read never prunes the stored list.
test('empty live read keeps the stored list', async () => {
    const stored = [addon(A, { enabled: true }), addon(B, { enabled: false }), addon(C, { enabled: true })]
    const { buildReconciledList } = makeMerge({ remote: [] })

    const built = await buildReconciledList('auth', [A, B], A, 'acct', 'rule', stored)
    assert.ok(urls(built.canonical).includes(C))
})

test('remote-only addon is still kept when a stored non-chain addon is pruned', async () => {
    const stored = [addon(A, { enabled: true }), addon(B, { enabled: false }), addon(C, { enabled: true })]
    const remote = [addon(A, { enabled: true }), addon(B, { enabled: false }), addon(E, { enabled: true })]
    const { buildReconciledList } = makeMerge({ remote })

    const built = await buildReconciledList('auth', [A, B], A, 'acct', 'rule', stored)
    assert.ok(urls(built.canonical).includes(E))
    assert.equal(urls(built.canonical).includes(C), false)
})

// 6. The manifest-id swap path still keeps a live addon under its local URL.
test('manifest-id swap keeps the addon and is not pruned', async () => {
    const stored = [addon(A, { enabled: true, id: 'shared-id' }), addon(B, { enabled: false })]
    const remote = [addon('https://a-new.example', { enabled: true, id: 'shared-id' }), addon(B, { enabled: false })]
    const { mergeAddons } = makeMerge()

    const merged = mergeAddons(stored, remote, [A, B])
    assert.deepEqual(urls(merged), [A, B])
})

// 7. Disabled non-chain addons are legitimately absent from Stremio and must not be pruned.
test('disabled non-chain addon absent from live is retained in canonical snapshot', async () => {
    const stored = [addon(A, { enabled: true }), addon(B, { enabled: false }), addon(D, { enabled: false }), addon(C, { enabled: true })]
    const remote = [addon(A, { enabled: true })]
    const { buildReconciledList } = makeMerge({ remote })

    const built = await buildReconciledList('auth', [A, B], B, 'acct', 'rule', stored)
    assert.ok(urls(built.canonical).includes(D), 'disabled non-chain addon must stay in snapshot')
    assert.equal(byUrl(built.canonical, D).flags.enabled, false)
    assert.equal(urls(built.canonical).includes(C), false, 'removed enabled non-chain addon must still be pruned')
})

// 8. Destination-policy Stremio-excluded addons (e.g. Nuvio-only) must not be pruned.
test('Stremio-excluded enabled addon absent from Stremio live is retained for other platforms', async () => {
    const stored = [addon(A, { enabled: true }), addon(B, { enabled: false }), addon(D, { enabled: true }), addon(C, { enabled: true })]
    const remote = [addon(A, { enabled: true })]
    const excluded = async () => new Set([D])
    const { buildReconciledList } = makeMerge({ remote, excluded })

    const built = await buildReconciledList('auth', [A, B], B, 'acct', 'rule', stored, false, 'owner-1', 'stremio-conn-1')
    assert.ok(urls(built.canonical).includes(D), 'Stremio-excluded addon must survive canonical merge')
    assert.equal(byUrl(built.canonical, D).flags.enabled, true)
    assert.equal(urls(built.canonical).includes(C), false, 'removed non-excluded addon must still be pruned')
})
