// Opt-in local read counter: aggregate counts only, never row contents or ids.
// Off by default with a fast return; safe to leave enabled for weeks on a homelab.

import fs from 'node:fs'
import path from 'node:path'

export const DEBUG_READS_MAX_KEYS = 500
export const DEBUG_READS_FLUSH_MS = 5 * 60 * 1000
export const AGE_BUCKETS = ['<7d', '7-14d', '14-30d', '30-90d', '90d+', 'unknown']

const DAY_MS = 24 * 60 * 60 * 1000
const TRUTHY = new Set(['1', 'true', 'yes', 'on'])

// Read live from process.env so tests and operators can toggle without a rebuild.
export function isDebugReadsEnabled() {
    return TRUTHY.has(String(process.env.AIOM_DEBUG_READS || '').trim().toLowerCase())
}

// Age of a row in ms maps to a coarse bucket; anything unusable is unknown.
export function ageBucketForMs(ageMs) {
    if (ageMs == null || ageMs === '') return 'unknown'
    const age = Number(ageMs)
    if (!Number.isFinite(age) || age < 0) return 'unknown'
    if (age < 7 * DAY_MS) return '<7d'
    if (age < 14 * DAY_MS) return '7-14d'
    if (age < 30 * DAY_MS) return '14-30d'
    if (age < 90 * DAY_MS) return '30-90d'
    return '90d+'
}

// Epoch ms, epoch sec or ISO text to an age in ms; null when unusable.
export function ageMsFromEpoch(value, now = Date.now()) {
    if (value == null) return null
    let epochMs = null
    if (typeof value === 'number' && Number.isFinite(value)) {
        epochMs = value > 100000000000 ? value : value > 1000000000 ? value * 1000 : value
    } else if (typeof value === 'string' && value.trim()) {
        const numeric = Number(value)
        if (Number.isFinite(numeric) && /^[0-9.]+$/.test(value.trim())) {
            epochMs = numeric > 100000000000 ? numeric : numeric > 1000000000 ? numeric * 1000 : numeric
        } else {
            const parsed = Date.parse(value)
            if (Number.isFinite(parsed)) epochMs = parsed
        }
    }
    if (epochMs === null || !Number.isFinite(epochMs)) return null
    const age = now - epochMs
    return age >= 0 ? age : null
}

// Byte length of a value already in memory, for callers that only have the row.
export function debugBytesOf(value) {
    if (value == null) return 0
    if (typeof value === 'string') return Buffer.byteLength(value, 'utf8')
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) return value.byteLength
    if (typeof value === 'number') return 8
    try { return Buffer.byteLength(JSON.stringify(value), 'utf8') } catch { return 0 }
}

function cleanLabel(value, fallback) {
    const text = typeof value === 'string' ? value.trim().toLowerCase() : ''
    return /^[a-z][a-z0-9_]{0,63}$/.test(text) ? text : fallback
}

function nonNeg(value) {
    const n = Number(value)
    return Number.isFinite(n) && n > 0 ? n : 0
}

const pct = (part, total) => (total > 0 ? Math.round((part / total) * 10000) / 100 : 0)

// One counter set. The singleton below wires process.env; tests use factories.
export function createDebugReadMetrics({ enabled, filePath, maxKeys = DEBUG_READS_MAX_KEYS, now = Date.now } = {}) {
    const cap = Number.isFinite(maxKeys) && maxKeys > 0 ? Math.floor(maxKeys) : DEBUG_READS_MAX_KEYS
    const entries = new Map()
    let startedAt = now()
    let dirty = false
    let timer = null
    let flushInstalled = false

    const resolveEnabled = () => (enabled !== undefined ? Boolean(enabled) : isDebugReadsEnabled())
    const resolveFile = () => (filePath !== undefined ? filePath : (process.env.AIOM_DEBUG_READS_FILE || ''))

    function snapshot() {
        let totalCalls = 0
        let totalRows = 0
        let totalBytes = 0
        let totalMs = 0
        for (const entry of entries.values()) {
            totalCalls += entry.calls
            totalRows += entry.rows
            totalBytes += entry.bytes
            totalMs += entry.totalMs
        }
        const list = [...entries.values()]
            .map((entry) => ({
                table: entry.table,
                op: entry.op,
                ageBucket: entry.ageBucket,
                calls: entry.calls,
                rows: entry.rows,
                bytes: entry.bytes,
                totalMs: entry.totalMs,
                pctOfTotalReads: pct(entry.calls, totalCalls),
                pctOfTotalCalls: pct(entry.calls, totalCalls),
                pctOfTotalBytes: pct(entry.bytes, totalBytes),
                pctOfTotalRows: pct(entry.rows, totalRows),
            }))
            .sort((a, b) => (b.bytes - a.bytes) || (b.calls - a.calls) || (b.rows - a.rows))
        return {
            enabled: resolveEnabled(),
            startedAt: new Date(startedAt).toISOString(),
            uptimeMs: Math.max(0, now() - startedAt),
            totals: { calls: totalCalls, rows: totalRows, bytes: totalBytes, totalMs },
            entries: list,
        }
    }

    // Atomic snapshot write: temp sibling then rename, so readers never see a torn file.
    function flush() {
        if (!resolveEnabled()) return false
        const target = resolveFile()
        if (!target || !dirty) return false
        try {
            const dir = path.dirname(target)
            fs.mkdirSync(dir, { recursive: true })
            const tmp = `${target}.tmp-${process.pid}`
            fs.writeFileSync(tmp, `${JSON.stringify(snapshot(), null, 2)}\n`, 'utf8')
            fs.renameSync(tmp, target)
            dirty = false
            return true
        } catch {
            return false
        }
    }

    function ensureFlushTimer() {
        if (flushInstalled) return
        flushInstalled = true
        if (resolveFile()) {
            timer = setInterval(() => { flush() }, DEBUG_READS_FLUSH_MS)
            timer.unref?.()
        }
        process.once('SIGINT', () => flush())
        process.once('SIGTERM', () => flush())
        process.once('beforeExit', () => flush())
    }

    function record({ table, op, rows = 0, bytes = 0, ageMs = null, ms = 0 } = {}) {
        if (!resolveEnabled()) return false
        const cleanTable = cleanLabel(table, 'unknown')
        const cleanOp = cleanLabel(op, 'unknown')
        const ageBucket = ageBucketForMs(ageMs)
        let key = `${cleanTable}|${cleanOp}|${ageBucket}`
        let labelTable = cleanTable
        if (!entries.has(key) && entries.size >= cap) {
            labelTable = '_overflow'
            key = `${labelTable}|${cleanOp}|${ageBucket}`
        }
        let entry = entries.get(key)
        if (!entry) {
            entry = { table: labelTable, op: cleanOp, ageBucket, calls: 0, rows: 0, bytes: 0, totalMs: 0 }
            entries.set(key, entry)
        }
        entry.calls += 1
        entry.rows += nonNeg(rows)
        entry.bytes += nonNeg(bytes)
        entry.totalMs += nonNeg(ms)
        dirty = true
        ensureFlushTimer()
        return true
    }

    function reset() {
        entries.clear()
        startedAt = now()
        dirty = false
    }

    function stop() {
        if (timer) clearInterval(timer)
        timer = null
    }

    return { record, snapshot, flush, reset, stop, isEnabled: resolveEnabled }
}

const singleton = createDebugReadMetrics()

// Hot-path hook: returns instantly when disabled, and never throws into a route.
export function recordDbRead(input) {
    try {
        return singleton.record(input)
    } catch {
        return false
    }
}

export function getDebugReadsSnapshot() {
    return singleton.snapshot()
}

export function flushDebugReads() {
    return singleton.flush()
}

export function resetDebugReadsForTest() {
    singleton.reset()
}
