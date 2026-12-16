import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { buildSync } from 'esbuild'

function loadRuntime() {
  const dir = mkdtempSync(join(tmpdir(), 'aiom-runtime-'))
  const outfile = join(dir, 'runtime.cjs')
  try {
    buildSync({
      stdin: { resolveDir: process.cwd(), contents: `
        export { canReuseWatchDigest } from '@/store/sync-store-helpers'
        export { useWatchEventStore } from '@/store/watchEventStore'
        export { getWatchRevision } from '@/lib/watch-state-revision'
        export { deriveWatchHistory } from '@/lib/watch-history-derive'
        export { createIncrementalWatchHistoryDeriver } from '@/lib/watch-history-incremental'
        export { createMediaHistoryPartitionCache, projectMediaHistory, mergeMediaHistory } from '@/lib/jellyfin/activity'
      ` },
      bundle: true, platform: 'node', format: 'cjs', outfile,
      loader: { '.svg': 'dataurl', '.png': 'dataurl', '.css': 'empty' },
      define: { 'import.meta.env': '{}', 'import.meta.hot': 'undefined', 'import.meta.url': JSON.stringify(import.meta.url) },
    })
    return createRequire(import.meta.url)(outfile)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const runtime = loadRuntime()

test('confirmed watch digest requires the same watch data, session, revision and safe length', () => {
  const store = runtime.useWatchEventStore
  const cached = {
    watchRevision: runtime.getWatchRevision(), remoteDeleted: {}, scope: 'a', salt: 'salt',
    credentialProof: 'proof', revision: 'rev', digest: 'a'.repeat(64), watchJsonLength: 1234,
  }
  const current = { ...cached, watchInputsMatch: true, conflict: false, force: false, nearSizeLimit: false }
  const canReuse = changes => runtime.canReuseWatchDigest(cached, { ...current, ...changes })
  assert.equal(canReuse({}), true)
  for (const changes of [
    { remoteDeleted: {} }, { credentialProof: null }, { salt: 'other' }, { scope: 'b' },
    { revision: 'next' }, { conflict: true }, { force: true }, { nearSizeLimit: true }, { watchInputsMatch: false },
  ]) assert.equal(canReuse(changes), false)
  for (const length of [NaN, -1, Infinity, undefined, 1.5, 0]) {
    assert.equal(runtime.canReuseWatchDigest({ ...cached, watchJsonLength: length }, current), false)
  }
  store.setState({ initialized: true })
  assert.equal(runtime.getWatchRevision(), cached.watchRevision)
  for (const update of [{ events: [] }, { snapshot: {} }, { deletedEventKeys: { x: 1 } }, { rollups: {} }]) {
    const before = runtime.getWatchRevision()
    store.setState(update)
    assert.equal(runtime.getWatchRevision(), before + 1)
    assert.equal(canReuse({ watchRevision: runtime.getWatchRevision() }), false)
  }
  const before = runtime.getWatchRevision()
  store.getState().reset({ memoryOnly: true })
  assert.equal(runtime.getWatchRevision(), before + 1)
})

const time = Date.UTC(2025, 2, 1)
function row(accountId, id) {
  return { id, accountId, accountName: accountId, itemId: 'tt1', uniqueItemId: 'tt1',
    timestamp: new Date(time), type: 'movie', name: 'Film', source: 'jellyfin',
    poster: '', watched: 100, duration: 100, progress: 100, isInProgress: false }
}

test('Jellyfin partitions preserve the ordered fold across edits, removals and deletion changes', () => {
  const cache = runtime.createMediaHistoryPartitionCache()
  const a = [row('a', 'first')], b = [row('b', 'second')], c = [row('a', 'third')]
  let previous = []
  function check(sources, deleted = {}, workspace = 'one') {
    const keep = item => !deleted[item.id]
    const next = runtime.projectMediaHistory(sources, previous, cache, () => ({ workspace, zone: 'UTC' }), deleted, keep)
    assert.deepStrictEqual(next, sources.reduce(runtime.mergeMediaHistory, []).filter(keep))
    previous = next
  }
  check([a, c, b])
  check([a, c, b], { second: time })
  check([a, b])
  check([a, [{ ...b[0], poster: 'changed' }]])
  check([a, b, c])
  check([a, b], {}, 'two')
  check([b])
  check([])
})

test('incremental and cold history agree across account filters, duplicate IDs and progress changes', () => {
  const deriver = runtime.createIncrementalWatchHistoryDeriver()
  const accounts = ['a', 'b'].map(id => ({ id, name: id }))
  const events = accounts.map(({ id }, i) => ({
    id, accountId: id, itemId: 'tt1', video_id: 'tt1', event_ts: time, detected_ts: time + i,
    name: 'Film', type: 'movie', poster: '', duration: 100, time_watched: 100,
  }))
  const input = { accounts, events, liveItems: [row('a', 'live')], ctxOf: id => id,
    deletedEventKeys: {}, savedEpisodeEvents: new Map() }
  for (const collection of [events, [events[0], { ...events[1], id: events[0].id }]]) {
    for (const accountId of [undefined, 'a', 'b', undefined]) {
      for (const progress of [10, 90]) {
        const args = { ...input, events: collection, accountId,
          liveItems: [{ ...input.liveItems[0], isInProgress: true, progress }] }
        assert.deepStrictEqual(deriver.derive(args), runtime.deriveWatchHistory(args))
      }
    }
  }
})
