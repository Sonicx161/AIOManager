import test from 'node:test'
import assert from 'node:assert/strict'
import { orderManagedGroups, planNuvioRows } from '../utils/addon-order.js'
import { applyManagedChainOverlay } from '../autopilot/managed-chain-overlay.js'

const url = (id) => `https://${id.toLowerCase()}.example/manifest.json`
const row = (id, enabled = true, extra = {}) => ({
    transportUrl: url(id),
    manifest: { id, name: id, version: '1.0.0', types: ['movie'], resources: ['stream'] },
    flags: { enabled },
    ...extra,
})
const ids = (list) => list.map(a => a.manifest?.id || a.transportUrl)
const chain = (memberIds, targetId) => ({ urls: memberIds.map(url), target: url(targetId) })

// --- shared group order -------------------------------------------------------

test('order: grouped chains keep the saved group order regardless of rule order', () => {
    const saved = [row('M1'), row('I1'), row('I2'), row('D1'), row('D2'), row('H1'), row('H2'), row('S1'), row('S2')]
    const chains = [chain(['S1', 'S2'], 'S1'), chain(['H1', 'H2'], 'H1'), chain(['D1', 'D2'], 'D1'), chain(['I1', 'I2'], 'I1')]
    const rows = saved.map(a => ({ ...a, flags: { enabled: a.manifest.id.endsWith('1') } }))
    assert.deepEqual(ids(orderManagedGroups(rows, saved, chains)), ids(saved))
})

test('order: an interleaved fallback follows the primary saved index, disabled rows stay put', () => {
    const saved = [row('D1'), row('S1'), row('D2'), row('S2')]
    // D1 failed: D2 is active. S1 stays active.
    const rows = [row('D1', false), row('S1', true), row('D2', true), row('S2', false)]
    const ordered = orderManagedGroups(rows, saved, [chain(['D1', 'D2'], 'D2'), chain(['S1', 'S2'], 'S1')])
    // D2 takes the primary's slot ahead of S1; the disabled rows keep their slots.
    assert.deepEqual(ids(ordered), ['D1', 'D2', 'S1', 'S2'])
    assert.deepEqual(ordered.map(a => a.flags.enabled), [false, true, true, false])
})

test('order: unrelated rows between groups keep their relative order', () => {
    const saved = [row('D1'), row('M1'), row('S1'), row('D2'), row('M2'), row('S2')]
    const rows = [row('D1', false), row('M1'), row('S1'), row('D2', true), row('M2'), row('S2', false)]
    const ordered = orderManagedGroups(rows, saved, [chain(['D1', 'D2'], 'D2'), chain(['S1', 'S2'], 'S1')])
    assert.deepEqual(ids(ordered).filter(id => id.startsWith('M')), ['M1', 'M2'])
    assert.deepEqual(ids(ordered).filter(id => id.startsWith('D')), ['D1', 'D2'])
})

// --- sync route overlay ------------------------------------------------------

const rule = (chainIds, activeId, storedList, ruleId = chainIds[0]) => ({
    ruleId,
    chain: chainIds.map(url),
    activeUrl: url(activeId),
    storedList,
})

test('overlay: 16 saved addons keep saved group order whatever the rule id order is', () => {
    const groups = { I: 3, D: 2, H: 3, S: 3 }
    const ordinary = ['M1', 'M2', 'M3', 'M4', 'M5'].map(id => row(id))
    const saved = [...ordinary, ...Object.entries(groups).flatMap(([k, n]) => Array.from({ length: n }, (_, i) => row(`${k}${i + 1}`)))]
    // Rule order is the SQL id order: HTTP, DEBRID, INSTANT, SUBTITLES.
    const rules = [
        rule(['H1', 'H2', 'H3'], 'H1', saved),
        rule(['D1', 'D2'], 'D1', saved),
        rule(['I1', 'I2', 'I3'], 'I1', saved),
        rule(['S1', 'S2', 'S3'], 'S1', saved),
    ]
    const overlaid = applyManagedChainOverlay(saved, rules)
    assert.deepEqual(ids(overlaid), ids(saved))
    assert.deepEqual(overlaid.filter(a => a.flags.enabled).map(a => a.manifest.id), ['M1', 'M2', 'M3', 'M4', 'M5', 'I1', 'D1', 'H1', 'S1'])
})

test('overlay: unrelated rows between rule members keep their positions', () => {
    const saved = [row('D1'), row('M1'), row('S1'), row('D2'), row('M2'), row('S2')]
    const rules = [rule(['S1', 'S2'], 'S1', saved), rule(['D1', 'D2'], 'D1', saved)]
    const overlaid = applyManagedChainOverlay(saved, rules)
    assert.deepEqual(ids(overlaid), ['D1', 'M1', 'S1', 'D2', 'M2', 'S2'])
})

test('overlay: the first rule in stable order wins a shared member', () => {
    const saved = [row('A'), row('B')]
    const rules = [
        { ruleId: 'r1', chain: [url('A')], activeUrl: url('A'), storedList: saved },
        { ruleId: 'r2', chain: [url('A')], activeUrl: url('B'), storedList: saved },
    ]
    const overlaid = applyManagedChainOverlay(saved, rules)
    assert.deepEqual(ids(overlaid), ['A', 'B'])
    assert.equal(overlaid[0].flags.enabled, true)
})

test('overlay: a chain member missing from the saved list is still kept', () => {
    const saved = [row('D1'), row('S1')]
    const rules = [rule(['D1', 'D2'], 'D1', saved)]
    const overlaid = applyManagedChainOverlay(saved, rules)
    assert.deepEqual(overlaid.map(a => a.manifest?.id || a.transportUrl), ['D1', 'S1', url('D2')])
    assert.equal(overlaid[2].flags.enabled, false)
})

// --- native Nuvio write list --------------------------------------------------

test('nuvio: disabled saved members already live keep their saved slots, not the tail', () => {
    const saved = [row('M1'), row('D1'), row('D2', false), row('S1'), row('S2', false)]
    const live = [row('M1'), row('D1'), row('D2', false), row('S1'), row('S2', false)]
    const planned = planNuvioRows({
        out: [row('M1'), row('D1'), row('S1')],
        live,
        savedReference: saved,
        chains: [chain(['D1', 'D2'], 'D1'), chain(['S1', 'S2'], 'S1')],
    })
    assert.deepEqual(ids(planned), ['M1', 'D1', 'D2', 'S1', 'S2'])
    assert.deepEqual(planned.map(a => a.flags.enabled), [true, true, false, true, false])
})

test('nuvio: a dormant saved member absent from the provider is not newly installed', () => {
    const saved = [row('D1'), row('D2', false), row('S1')]
    const live = [row('D1'), row('S1')]
    const planned = planNuvioRows({ out: [row('D1'), row('S1')], live, savedReference: saved, chains: [chain(['D1', 'D2'], 'D1')] })
    assert.deepEqual(ids(planned), ['D1', 'S1'])
})

test('nuvio: excluded members are never installed or kept', () => {
    const saved = [row('D1'), row('D2', false), row('S1')]
    const live = [row('D1'), row('D2', false), row('S1')]
    const planned = planNuvioRows({
        out: [row('D1'), row('S1')],
        live,
        savedReference: saved,
        chains: [chain(['D1', 'D2'], 'D1')],
        excludedUrls: new Set([url('D2')]),
    })
    assert.deepEqual(ids(planned), ['D1', 'S1'])
})

test('nuvio: interleaved active priority is derived from the primary saved index', () => {
    const saved = [row('D1', false), row('S1'), row('D2'), row('S2', false)]
    const live = [row('D1', false), row('S1'), row('D2'), row('S2', false)]
    const planned = planNuvioRows({
        out: [row('S1'), row('D2')],
        live,
        savedReference: saved,
        chains: [chain(['D1', 'D2'], 'D2'), chain(['S1', 'S2'], 'S1')],
    })
    assert.deepEqual(ids(planned), ['D1', 'D2', 'S1', 'S2'])
    assert.deepEqual(planned.filter(a => a.flags.enabled).map(a => a.manifest.id), ['D2', 'S1'])
})

test('nuvio: unrelated rows keep their saved order', () => {
    const saved = [row('M1'), row('D1'), row('M2'), row('D2', false), row('M3')]
    const live = [row('M1'), row('D1'), row('M2'), row('D2', false), row('M3')]
    const planned = planNuvioRows({ out: [row('M1'), row('D1'), row('M2'), row('M3')], live, savedReference: saved, chains: [chain(['D1', 'D2'], 'D1')] })
    assert.deepEqual(ids(planned), ['M1', 'D1', 'M2', 'D2', 'M3'])
})
