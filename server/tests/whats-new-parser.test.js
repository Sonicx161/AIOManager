import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { stripTypeScriptTypes } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const testsDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.join(testsDir, '..', '..')
let tsDir = null
let parser = null

before(async () => {
    tsDir = fs.mkdtempSync(path.join(testsDir, '.whats-new-parser-ts-'))
    const js = stripTypeScriptTypes(
        fs.readFileSync(path.join(repoRoot, 'src/lib/whats-new-parser.ts'), 'utf8'),
        { mode: 'strip' },
    )
    const out = path.join(tsDir, 'whats-new-parser.mjs')
    fs.writeFileSync(out, js)
    parser = await import(pathToFileURL(out).href)
})

after(() => {
    if (tsDir) fs.rmSync(tsDir, { recursive: true, force: true })
})

test('whats-new parser: headings become categories with bullets, quotes and text', () => {
    const sections = parser.parseReleaseBody([
        'Intro line before headings.',
        '',
        '## Connections',
        '',
        '- **Alpha** - first item',
        '',
        '> A note here.',
        '',
        '### Fixes',
        '',
        '- Fixed the thing',
        'Closing paragraph.',
    ].join('\n'))
    assert.deepEqual(sections.map(s => s.title), ['', 'Connections', 'Fixes'])
    assert.deepEqual(sections[0].lines, [{ kind: 'text', text: 'Intro line before headings.' }])
    assert.deepEqual(sections[1].lines.map(l => l.kind), ['bullet', 'quote'])
    assert.deepEqual(sections[2].lines.map(l => l.kind), ['bullet', 'text'])
})

test('whats-new parser: dedupeReleaseTitle hides a repeated tag', () => {
    assert.equal(parser.dedupeReleaseTitle('v2.1.0', 'v2.1.0'), '')
    assert.equal(parser.dedupeReleaseTitle('v2.1.0', ''), '')
    assert.equal(parser.dedupeReleaseTitle('v2.1.0', 'v2.1.0 - Surface refresh'), 'Surface refresh')
    assert.equal(parser.dedupeReleaseTitle('v2.1.0', 'Surface refresh and safer sync'), 'Surface refresh and safer sync')
})

test('whats-new parser: formatReleaseDate omits missing and invalid dates', () => {
    assert.equal(parser.formatReleaseDate(''), '')
    assert.equal(parser.formatReleaseDate('not-a-date'), '')
    // Local noon round-trips through ISO to the same local calendar day in any timezone.
    assert.equal(parser.formatReleaseDate(new Date(2026, 11, 25, 12).toISOString()), 'Dec 25, 2026')
    // Local day and year rollover.
    assert.equal(parser.formatReleaseDate(new Date(2026, 11, 25, 23, 30).toISOString()), 'Dec 25, 2026')
    assert.equal(parser.formatReleaseDate(new Date(2026, 11, 26, 0, 30).toISOString()), 'Dec 26, 2026')
    assert.equal(parser.formatReleaseDate(new Date(2026, 11, 31, 23, 30).toISOString()), 'Dec 31, 2026')
    assert.equal(parser.formatReleaseDate(new Date(2027, 0, 1, 0, 30).toISOString()), 'Jan 1, 2027')
})

test('whats-new parser: safeHttpsUrl allows only https', () => {
    assert.equal(parser.safeHttpsUrl('https://github.com/x/y/releases/tag/v1'), 'https://github.com/x/y/releases/tag/v1')
    assert.equal(parser.safeHttpsUrl('http://github.com/x'), '')
    assert.equal(parser.safeHttpsUrl('javascript:alert(1)'), '')
    assert.equal(parser.safeHttpsUrl(''), '')
})

test('whats-new parser: inline formatting escapes first and blocks javascript links', () => {
    const out = parser.applyInlineFormatting('<script>alert(1)</script> **bold** `code` [bad](javascript:alert(1)) [ok](https://example.com/a?x=1&y=2) https://example.com/bare "quoted"')
    assert.ok(!out.includes('<script>'))
    assert.ok(out.includes('&lt;script&gt;'))
    assert.ok(out.includes('<strong'))
    assert.ok(out.includes('<code'))
    assert.ok(!out.includes('href="javascript:'))
    assert.ok(!/<a[^>]*>bad<\/a>/.test(out))
    assert.ok(out.includes('href="https://example.com/a?x=1&amp;y=2"'))
    assert.ok(out.includes('href="https://example.com/bare"'))
    assert.ok(out.includes('&quot;quoted&quot;'))
})

test('whats-new parser: unseenSummary counts releases after the last seen tag', () => {
    const tags = ['v2.1.0', 'v2.0.8', 'v2.0.5', 'v2.0.0']
    assert.equal(parser.unseenSummary(tags, 'v2.1.0'), '')
    assert.equal(parser.unseenSummary(tags, 'v2.0.5'), '2 releases since v2.0.5')
    assert.equal(parser.unseenSummary(tags, '9.9.9'), 'Updated from v9.9.9')
    assert.equal(parser.unseenSummary(tags, ''), '')
})
