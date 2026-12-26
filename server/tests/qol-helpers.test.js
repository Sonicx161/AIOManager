import test from 'node:test'
import assert from 'node:assert/strict'
import { findVaultKeyUsage } from '../../src/lib/vault-key-usage.ts'

const addon = (url, name) => ({ transportUrl: url, manifest: { name, id: 'x', version: '1' } })

test('vault usage: matches AIOStreams instance across accounts and profiles', () => {
  const key = { provider: 'aiostreams', serverUrl: 'https://aios.example', addonUuid: 'user-1' }
  const accounts = [
    {
      id: 'a1', name: 'Main',
      addons: [addon('https://aios.example/stremio/user-1/manifest.json', 'AIOStreams')],
      profiles: [{ id: 'p1', name: 'Kids', addons: [addon('https://aios.example/stremio/user-2/manifest.json', 'Other')] }],
    },
    { id: 'a2', name: 'Other', addons: [addon('https://other.example/stremio/user-1/manifest.json', 'Nope')] },
  ]
  const usage = findVaultKeyUsage(key, accounts, [])
  assert.equal(usage.linked, true)
  assert.deepEqual(usage.accounts.map(u => u.accountId), ['a1'])
})

test('vault usage: AIOMetadata uuid-only key and saved addons', () => {
  const key = { provider: 'aiometadata', addonUuid: 'meta-1' }
  const usage = findVaultKeyUsage(key, [], [
    { id: 's1', name: 'Meta saved', installUrl: 'https://meta.example/stremio/meta-1/manifest.json' },
    { id: 's2', name: 'Meta other', installUrl: 'https://meta.example/stremio/meta-2/manifest.json' },
  ])
  assert.deepEqual(usage.savedAddons.map(u => u.savedAddonId), ['s1'])
})

test('vault usage: unlinked provider key reports not linked', () => {
  const usage = findVaultKeyUsage({ provider: 'real-debrid' }, [{ id: 'a', name: 'A', addons: [] }], [])
  assert.equal(usage.linked, false)
  assert.deepEqual(usage.accounts, [])
})

test('vault usage: missing installUrl never crashes and is skipped', () => {
  const key = { provider: 'aiostreams', serverUrl: 'https://aios.example', addonUuid: 'user-1' }
  const usage = findVaultKeyUsage(key, [{ id: 'a', name: 'A', addons: [{ manifest: { name: 'NoUrl' } }] }], [
    { id: 's1', name: 'Missing URL' },
    { id: 's2', name: 'Empty URL', installUrl: '' },
    { id: 's3', name: 'Good', installUrl: 'https://aios.example/stremio/user-1/manifest.json' },
  ])
  assert.deepEqual(usage.savedAddons.map(u => u.savedAddonId), ['s3'])
  assert.deepEqual(usage.accounts, [])
})

test('vault usage: trailing slash, scheme and default port normalize', () => {
  const key = { provider: 'aiostreams', serverUrl: 'http://AIOS.example:80/', addonUuid: 'user-1' }
  const usage = findVaultKeyUsage(key, [], [
    { id: 's1', name: 'Secure default port', installUrl: 'https://aios.example:443/stremio/user-1/manifest.json' },
    { id: 's2', name: 'Other port', installUrl: 'https://aios.example:8443/stremio/user-1/manifest.json' },
  ])
  assert.deepEqual(usage.savedAddons.map(u => u.savedAddonId), ['s1'])
})

test('vault usage: uuid present is strict, serverUrl-only is flagged serverOnly', () => {
  const saved = [
    { id: 's1', name: 'Mine', installUrl: 'https://aios.example/stremio/user-1/manifest.json' },
    { id: 's2', name: 'Other instance', installUrl: 'https://aios.example/stremio/user-2/manifest.json' },
  ]
  const strict = findVaultKeyUsage({ provider: 'aiostreams', serverUrl: 'https://aios.example', addonUuid: 'user-1' }, [], saved)
  assert.deepEqual(strict.savedAddons.map(u => u.savedAddonId), ['s1'])
  assert.equal(strict.savedAddons[0].serverOnly, undefined)
  const serverOnly = findVaultKeyUsage({ provider: 'aiostreams', serverUrl: 'https://aios.example/' }, [], saved)
  assert.deepEqual(serverOnly.savedAddons.map(u => u.savedAddonId), ['s1', 's2'])
  assert.ok(serverOnly.savedAddons.every(u => u.serverOnly === true))
})

import { findAddonDuplicates, formatAddonDuplicateHit } from '../../src/lib/addon-duplicate.ts'

test('duplicate detector: canonical match across profiles and saved library', () => {
  const hits = findAddonDuplicates('HTTPS://Example.com/addon/manifest.json/', {
    savedAddons: [{ id: 's1', name: 'Example', installUrl: 'https://example.com/addon', profileId: 'p1' }],
    accounts: [{
      id: 'a1', name: 'Main', addons: [],
      profiles: [{ id: 'ap1', name: 'Kids', addons: [addon('https://example.com/addon/manifest.json', 'Example')] }],
    }],
    profileNames: { p1: 'Movies' },
    currentLibraryProfileId: 'p2',
  })
  assert.deepEqual(hits.map(formatAddonDuplicateHit), [
    'Already saved in Library (Movies)',
    'Already installed in "Kids" on Main',
  ])
})

test('duplicate detector: same current library profile is not flagged, empty url is safe', () => {
  const hits = findAddonDuplicates('https://example.com/addon', {
    savedAddons: [{ id: 's1', name: 'Example', installUrl: 'https://example.com/addon', profileId: 'p1' }],
    accounts: [],
    currentLibraryProfileId: 'p1',
  })
  assert.deepEqual(hits, [])
  assert.deepEqual(findAddonDuplicates('', { savedAddons: [], accounts: [] }), [])
})

test('duplicate detector: different apikey query params never collide', () => {
  const options = {
    savedAddons: [{ id: 's1', name: 'Keyed', installUrl: 'https://example.com/addon/manifest.json?apikey=AAA' }],
    accounts: [],
  }
  assert.deepEqual(findAddonDuplicates('https://example.com/addon?apikey=BBB', options), [])
  assert.equal(findAddonDuplicates('https://EXAMPLE.com/addon/?apikey=AAA', options).length, 1)
  assert.equal(findAddonDuplicates('https://example.com/addon?apikey=AAA&extra=1', options).length, 0)
})

import { buildAccountAddonDiff } from '../../src/lib/addon-collection-diff.ts'

test('account diff: uncapped only-in, different and in-both rows', () => {
  const mk = (url, name, version = '1.0.0') => ({ transportUrl: url, manifest: { id: name, name, version, types: [], resources: [] } })
  const a = [mk('https://a.example/manifest.json', 'A'), mk('https://shared.example/manifest.json', 'Shared'), mk('https://diff.example/manifest.json', 'Diff', '1.0.0')]
  const b = [mk('https://b.example/manifest.json', 'B'), mk('https://shared.example/manifest.json', 'Shared'), mk('https://diff.example/manifest.json', 'Diff', '2.0.0')]
  const many = Array.from({ length: 9 }, (_, i) => mk(`https://many${i}.example/manifest.json`, `Many${i}`))
  const diff = buildAccountAddonDiff([...a, ...many], b)
  assert.deepEqual(diff.onlyInA.map(r => r.name).sort(), ['A', ...many.map(m => m.manifest.name)].sort())
  assert.deepEqual(diff.onlyInB.map(r => r.name), ['B'])
  assert.deepEqual(diff.different.map(r => r.name), ['Diff'])
  assert.deepEqual(diff.inBoth.map(r => r.name), ['Shared'])
  assert.ok(diff.onlyInA.length > 6, 'rows must not be capped at the 6-row preview')
})

import { addonHealthStatus, formatLatencyMs } from '../../src/components/addons/addon-card-helpers.ts'

test('latency formatting: rounds stored values and rejects junk', () => {
  assert.equal(formatLatencyMs(141.6), '142 ms')
  assert.equal(formatLatencyMs(0), '0 ms')
  assert.equal(formatLatencyMs(9_999), '9999 ms')
  assert.equal(formatLatencyMs(10_000), '10.0s')
  assert.equal(formatLatencyMs(12_500), '12.5s')
  assert.equal(formatLatencyMs(undefined), null)
  assert.equal(formatLatencyMs(Number.NaN), null)
  assert.equal(formatLatencyMs(-1), null)
})

test('latency formatting: health tooltip surfaces stored latency only', () => {
  assert.equal(addonHealthStatus(true, null, 142).tooltip, 'Online · 142 ms')
  assert.equal(addonHealthStatus(true).tooltip, 'Online')
  assert.equal(addonHealthStatus(false, 'timeout', 900).tooltip, 'Offline: timeout · 900 ms')
  assert.equal(addonHealthStatus(true, null, 10_000).tooltip, 'Online · 10.0s')
})
