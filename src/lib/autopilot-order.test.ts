import test from 'node:test'
import assert from 'node:assert/strict'
import { orderAutopilotAddons, type AutopilotOrderRule } from './autopilot-order.ts'

interface Row {
    transportUrl: string
    manifest: { id: string }
    flags: { enabled: boolean }
}

const url = (id: string) => `https://${id.toLowerCase()}.example.test/manifest.json`
const row = (id: string, enabled = true): Row => ({ transportUrl: url(id), manifest: { id }, flags: { enabled } })
const rule = (id: string, members: string[], active = members[0], extra: Partial<AutopilotOrderRule> = {}): AutopilotOrderRule => ({
    id,
    isActive: true,
    isAutomatic: true,
    priorityChain: members.map(url),
    activeUrl: url(active),
    ...extra,
})
const allIds = (rows: Row[]) => rows.map(r => r.manifest.id)
const enabledIds = (rows: Row[]) => rows.filter(r => r.flags.enabled).map(r => r.manifest.id)

test('an interleaved fallback takes its primary saved slot', () => {
    const saved = ['I1', 'D1', 'H1', 'S1', 'I2', 'D2', 'H2', 'S2']
        .map(id => row(id, ['I1', 'D2', 'H1', 'S1'].includes(id)))
    const before = structuredClone(saved)
    const rules = [
        rule('I', ['I1', 'I2'], 'I1'),
        rule('D', ['D1', 'D2'], 'D2'),
        rule('H', ['H1', 'H2'], 'H1'),
        rule('S', ['S1', 'S2'], 'S1'),
    ]
    const ordered = orderAutopilotAddons(saved, saved, rules)
    // D1 is down: D2 ranks where D1 was saved, not after the S group.
    assert.deepEqual(enabledIds(ordered), ['I1', 'D2', 'H1', 'S1'])
    assert.deepEqual(saved, before, 'the saved array is not mutated')
})

test('a fallback saved before another group still ranks with its own group', () => {
    const saved = [row('S2'), row('I1'), row('S1', false), row('I2', false)]
    const rules = [rule('S', ['S1', 'S2'], 'S2'), rule('I', ['I1', 'I2'], 'I1')]
    const ordered = orderAutopilotAddons(saved, saved, rules)
    // S2 anchors on S1's saved slot (after I1), never on its own earlier slot.
    assert.deepEqual(enabledIds(ordered), ['I1', 'S2'])
    assert.ok(allIds(ordered).indexOf('S2') > allIds(ordered).indexOf('I1'))
})

test('paused, manual and skipped rules never move rows', () => {
    const saved = [row('D1', false), row('M1'), row('D2')]
    for (const extra of [
        { isActive: false },
        { isAutomatic: false },
        { skipReason: 'no_credentials' as const },
        { lastError: { code: 'contested_by_other_writer', message: 'Held' } },
        { missingConnectionId: 'offline' },
    ]) {
        const ordered = orderAutopilotAddons(saved, saved, [rule('D', ['D1', 'D2'], 'D2', extra)])
        assert.deepEqual(allIds(ordered), ['D1', 'M1', 'D2'], JSON.stringify(extra))
    }
    // Control: the same rule when it is active does move D2 ahead of M1.
    const active = orderAutopilotAddons(saved, saved, [rule('D', ['D1', 'D2'], 'D2')])
    assert.deepEqual(allIds(active), ['D1', 'D2', 'M1'])
})

test('overlapping chains are left alone, including overlaps with paused rules', () => {
    const saved = [row('A1', false), row('B1', false), row('B2'), row('A2')]
    const rules = [rule('A', ['A1', 'A2'], 'A2'), rule('B', ['A1', 'B2'], 'B2')]
    assert.deepEqual(allIds(orderAutopilotAddons(saved, saved, rules)), ['A1', 'B1', 'B2', 'A2'])

    const pausedOverlap = [row('A1', false), row('M1'), row('A2')]
    const withPaused = [rule('A', ['A1', 'A2'], 'A2'), rule('P', ['A1', 'P1'], 'P1', { isActive: false })]
    assert.deepEqual(allIds(orderAutopilotAddons(pausedOverlap, pausedOverlap, withPaused)), ['A1', 'M1', 'A2'])
})

test('multi-enabled, duplicate saved and duplicate output chains are skipped', () => {
    const multi = [row('D1'), row('M1'), row('D2')]
    assert.deepEqual(allIds(orderAutopilotAddons(multi, multi, [rule('D', ['D1', 'D2'])])), ['D1', 'M1', 'D2'])

    const duplicateSaved = [row('D1', false), row('D1', false), row('M1'), row('D2')]
    assert.deepEqual(allIds(orderAutopilotAddons(duplicateSaved, duplicateSaved, [rule('D', ['D1', 'D2'])])), ['D1', 'D1', 'M1', 'D2'])

    const duplicateOutput = [row('D1', false), row('M1'), row('D2'), row('D2')]
    assert.deepEqual(allIds(orderAutopilotAddons(duplicateOutput, duplicateOutput, [rule('D', ['D1', 'D2'])])), ['D1', 'M1', 'D2', 'D2'])
})

test('destination-filtered output keeps the complete saved list as its rank reference', () => {
    const saved = ['M', 'I1', 'D1', 'H1', 'S1', 'I2', 'D2', 'H2', 'S2'].map(id => row(id, ['M', 'I1', 'D2', 'S1'].includes(id)))
    // HTTP is excluded for this login: its rows never reach the output.
    const output = saved.filter(r => !r.manifest.id.startsWith('H'))
    const rules = [
        rule('I', ['I1', 'I2']),
        rule('D', ['D1', 'D2'], 'D2'),
        rule('H', ['H1', 'H2']),
        rule('S', ['S1', 'S2']),
    ]
    const ordered = orderAutopilotAddons(output, saved, rules)
    assert.deepEqual(enabledIds(ordered), ['M', 'I1', 'D2', 'S1'])
    assert.ok(allIds(ordered).every(id => !id.startsWith('H')), 'excluded rows are not re-added')
})

test('grouped saved lists are unaffected and only order changes', () => {
    const saved = ['I1', 'I2', 'I3', 'D1', 'D2', 'H1', 'H2', 'H3', 'S1', 'S2', 'S3']
        .map(id => row(id, ['I1', 'D2', 'H1', 'S1'].includes(id)))
    const rules = [
        rule('I', ['I1', 'I2', 'I3']),
        rule('D', ['D1', 'D2'], 'D2'),
        rule('H', ['H1', 'H2', 'H3']),
        rule('S', ['S1', 'S2', 'S3']),
    ]
    const ordered = orderAutopilotAddons(saved, saved, rules)
    assert.deepEqual(allIds(ordered), allIds(saved))

    const interleaved = [row('I1'), row('D1'), row('H1'), row('S1'), row('I2', false), row('D2'), row('H2', false), row('S2', false)]
    const reordered = orderAutopilotAddons(interleaved, interleaved, [rule('D', ['D1', 'D2'], 'D2')])
    assert.deepEqual(
        reordered.map(r => [r.manifest.id, r.flags.enabled]).sort(),
        interleaved.map(r => [r.manifest.id, r.flags.enabled]).sort(),
        'membership and flags are untouched',
    )
    assert.ok(reordered.every(r => interleaved.includes(r)), 'rows are reused, never rebuilt')
})
