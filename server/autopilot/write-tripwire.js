import { AsyncLocalStorage } from 'node:async_hooks'
import rawDb from '../db.js'
import { guardedFetch } from '../utils/safe-fetch.js'
import { CHECK_INTERVAL_MS } from './v1/failover-decision.js'
import { resolveHeartbeatMs } from '../lib/env-schema.js'

export { CHECK_INTERVAL_MS }

// Last-resort guard against an Autopilot write loop (the 2026 TOAST incident). Every statement the engine issues
// goes through autopilotDb; engine writes to the Autopilot tables are counted over a rolling hour. Crossing the
// limit enters safe mode: no DB writes, provider pushes or webhooks until the process restarts. User-initiated
// writes (rule saves and the echo they trigger) are charged to a per-owner budget instead, so one user can only
// rate-limit themselves, never the instance. Holds no DB state.

const HOUR_MS = 60 * 60 * 1000
const BUCKET_MS = 60 * 1000
const REMINDER_MS = 15 * 60 * 1000
const MB = 1024 * 1024

// Derivation behind the 0 (auto) defaults; the arithmetic is documented on the env vars in lib/env.js.
const TRIPWIRE_DEFAULTS = Object.freeze({
    statementFloor: 600,
    statementsPerRule: 20,
    byteFloor: 50 * MB,
    bytesPerRule: 1 * MB,
    heartbeatByteFloor: 50 * MB,
    heartbeatBytesPerRule: 16 * 1024,
    defaultHeartbeatMs: 300_000,
    defaultCheckIntervalMs: 60_000,
})

const writeMetaScope = new AsyncLocalStorage()
export const withWriteMeta = (meta, fn) => writeMetaScope.run(meta ?? {}, fn)

const OWNER_BUDGET_DEFAULTS = Object.freeze({
    statementsPerHour: 300,
    addonListBytesPerHour: 32 * MB,
    maxOwners: 10000,
})
const OWNER_BUCKET_MS = 5 * 60 * 1000

const FALSY = new Set(['0', 'false', 'no', 'off'])
const WATCHED_TABLES = /\b(autopilot_rules|autopilot_rule_stats|failover_history)\b/i
const LEADING_NOISE = /^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/|\()+/
const READ_VERB = /^(select|explain|show|values)\b/i
const CTE_WRITE = /\b(insert|update|delete|merge)\b/i

class AutopilotSafeModeError extends Error {
    constructor() {
        super('Autopilot is in write safe mode')
        this.name = 'AutopilotSafeModeError'
        this.code = 'autopilot-safe-mode'
    }
}

const WRITE_TARGET = /\b(?:insert\s+(?:or\s+\w+\s+)?into|update|delete\s+from|merge\s+into)\s+["`]?([A-Za-z_][\w$]*)\b/i
const DIRECT_HEARTBEAT_STATS_INSERT = /^insert(?:\s+or\s+\w+)?\s+into\s+["`]?autopilot_rule_stats["`]?\s*\([^)]+\)\s*values\s*\(/i

// Strip -- line and /* */ block comments outside quoted literals, so a comment can never
// smuggle a VALUES tuple list (or a write verb) past classification. Each comment collapses
// to a single space so neighbouring tokens stay separated; string contents are preserved.
// PostgreSQL lexical forms: block comments nest, and dollar-quoted literals ($tag$...$tag$)
// are preserved verbatim so comment markers inside them are never treated as comments.
const stripSqlComments = (sql) => {
    const text = String(sql ?? '')
    let out = ''
    let quote = null
    for (let i = 0; i < text.length; i++) {
        const ch = text[i]
        if (quote) {
            out += ch
            if (ch === quote) {
                if (text[i + 1] === quote) { out += text[++i]; continue }
                quote = null
            }
            continue
        }
        if (ch === "'" || ch === '"' || ch === '`') { quote = ch; out += ch; continue }
        if (ch === '$') {
            const delimMatch = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(i))
            if (delimMatch) {
                const delim = delimMatch[0]
                const end = text.indexOf(delim, i + delim.length)
                const stop = end === -1 ? text.length : end + delim.length
                out += text.slice(i, stop)
                i = stop - 1
                continue
            }
        }
        if (ch === '-' && text[i + 1] === '-') {
            out += ' '
            while (i < text.length && text[i] !== '\n') i++
            if (i < text.length) out += '\n'
            continue
        }
        if (ch === '/' && text[i + 1] === '*') {
            out += ' '
            i += 2
            let depth = 1
            while (i < text.length && depth > 0) {
                if (text[i] === '/' && text[i + 1] === '*') { depth++; i += 2 }
                else if (text[i] === '*' && text[i + 1] === '/') { depth--; i += 2 }
                else i++
            }
            i--
            continue
        }
        out += ch
    }
    return out
}

const isDirectHeartbeatStatsInsert = (cleanSql) => DIRECT_HEARTBEAT_STATS_INSERT.test(cleanSql) && valuesRowCount(cleanSql) >= 1

// Deny by default: anything that is not a plain read counts as a write. The target table is the
// table named by the actual write verb, never a table merely mentioned in a leading CTE SELECT.
const classifyStatement = (sql) => {
    const text = stripSqlComments(sql).replace(LEADING_NOISE, '')
    let write = true
    if (READ_VERB.test(text)) write = false
    else if (/^with\b/i.test(text)) write = CTE_WRITE.test(text)
    else if (/^pragma\b/i.test(text)) write = text.includes('=')
    if (!write) return null
    const targetMatch = WRITE_TARGET.exec(text)
    const targetTable = targetMatch ? targetMatch[1].toLowerCase() : null
    const isTargetWatched = targetTable !== null && ['autopilot_rules', 'autopilot_rule_stats', 'failover_history'].includes(targetTable)
    // Conservative fallback for unrecognized write verbs: any watched-table mention still counts.
    const fallbackMatch = WATCHED_TABLES.exec(text)
    const table = isTargetWatched ? targetTable : (fallbackMatch ? fallbackMatch[1].toLowerCase() : null)
    return {
        watched: isTargetWatched || !!fallbackMatch,
        table,
        targetTable,
        directStatsInsert: isDirectHeartbeatStatsInsert(text),
        addonList: /\baddon_list\b/i.test(text),
    }
}

// A multi-row VALUES write is one statement but many rows: charge the real row count so
// a batched runaway loop cannot buy 100x headroom. Only the leading tuple list counts.
const valuesRowCount = (sql) => {
    const text = stripSqlComments(sql)
    const match = /\bvalues\b/i.exec(text)
    if (!match) return 0
    let i = match.index + match[0].length
    let rows = 0
    const skipSpace = () => { while (i < text.length && /\s/.test(text[i])) i++ }
    const skipTuple = () => {
        let depth = 0
        let quote = null
        for (; i < text.length; i++) {
            const ch = text[i]
            if (quote) {
                if (ch !== quote) continue
                if (text[i + 1] === quote) i++
                else quote = null
                continue
            }
            if (ch === "'" || ch === '"') { quote = ch; continue }
            if (ch === '(') depth++
            else if (ch === ')' && --depth === 0) { i++; return true }
        }
        return false
    }
    for (;;) {
        skipSpace()
        if (text[i] !== '(' || !skipTuple()) break
        rows++
        skipSpace()
        if (text[i] !== ',') break
        i++
    }
    return rows
}

const paramBytes = (params) => {
    if (!Array.isArray(params)) return 0
    let total = 0
    for (const p of params) {
        if (p === null || p === undefined) continue
        if (typeof p === 'string') total += Buffer.byteLength(p)
        else if (ArrayBuffer.isView(p)) total += p.byteLength
        else if (typeof p === 'object') total += Buffer.byteLength(JSON.stringify(p) ?? '')
        else total += 8
    }
    return total
}

const positiveInt = (raw) => {
    const n = parseInt(raw ?? '', 10)
    return Number.isFinite(n) && n > 0 ? n : 0
}

const tripwireEnabled = (env) => !FALSY.has(String(env.AUTOPILOT_WRITE_TRIPWIRE ?? '').trim().toLowerCase())

const readConfig = (env) => ({
    enabled: tripwireEnabled(env),
    statementsPerHour: positiveInt(env.AUTOPILOT_WRITE_TRIPWIRE_PER_HOUR),
    bytesPerHour: positiveInt(env.AUTOPILOT_WRITE_TRIPWIRE_BYTES_PER_HOUR),
    heartbeatMs: resolveHeartbeatMs(env.AUTOPILOT_HEARTBEAT_MS),
    // The scheduler tick is the fixed CHECK_INTERVAL_MS constant; AUTOPILOT_CHECK_INTERVAL_MS is not read anywhere.
    checkIntervalMs: CHECK_INTERVAL_MS,
    webhookUrl: String(env.AUTOPILOT_TRIPWIRE_WEBHOOK_URL ?? '').trim() || null,
})

const defaultAlertFetch = (url, init) => guardedFetch(url, { ...init, discardBody: true, totalTimeoutMs: 10000 })

function createWriteTripwire({ env = process.env, now = () => Date.now(), fetch: alertFetch = defaultAlertFetch, logger = console } = {}) {
    let config = null
    const cfg = () => (config ??= readConfig(env))
    let log = logger
    const buckets = []
    const SCALAR_KEYS = ['statements', 'bytes', 'addonListWrites', 'addonListBytes', 'heartbeatRows', 'heartbeatBytes', 'mutationRows', 'mutationBytes']
    const TABLE_KEYS = ['autopilot_rules', 'autopilot_rule_stats', 'failover_history']
    const emptyByTable = () => ({ autopilot_rules: 0, autopilot_rule_stats: 0, failover_history: 0 })
    const totals = { statements: 0, bytes: 0, addonListWrites: 0, addonListBytes: 0, heartbeatRows: 0, heartbeatBytes: 0, mutationRows: 0, mutationBytes: 0, byTable: emptyByTable() }
    const heartbeatRules = new Map()
    const mutationRules = new Map()
    let safeMode = null
    let lastReminder = 0
    let alerts = 0

    const cadenceMsOf = () => Math.max(cfg().heartbeatMs, cfg().checkIntervalMs)
    const heartbeatAllowancePerRule = () => Math.ceil(HOUR_MS / cadenceMsOf()) + 1
    const unionRuleCount = () => {
        let n = heartbeatRules.size
        for (const id of mutationRules.keys()) if (!heartbeatRules.has(id)) n++
        return n
    }

    const expireBuckets = (t) => {
        while (buckets.length > 0 && t - buckets[0].start >= HOUR_MS) {
            const old = buckets.shift()
            for (const key of SCALAR_KEYS) totals[key] -= old[key] || 0
            for (const key of TABLE_KEYS) totals.byTable[key] -= old.byTable?.[key] || 0
        }
    }
    const pruneMaps = (t) => {
        // Full scan, no early break: rollback restores prev timestamps via set() at the Map
        // tail (out of timestamp order), so stopping at the first fresh entry would wedge
        // expired entries behind it forever.
        for (const map of [heartbeatRules, mutationRules]) {
            for (const [key, seen] of map) {
                if (t - seen >= HOUR_MS) map.delete(key)
            }
        }
    }
    const pruneWindow = (t) => { expireBuckets(t); pruneMaps(t) }

    const bucketFor = (t) => {
        expireBuckets(t)
        const start = t - (t % BUCKET_MS)
        let bucket = buckets[buckets.length - 1]
        if (!bucket || bucket.start !== start) {
            bucket = { start, statements: 0, bytes: 0, addonListWrites: 0, addonListBytes: 0, heartbeatRows: 0, heartbeatBytes: 0, mutationRows: 0, mutationBytes: 0, byTable: emptyByTable() }
            buckets.push(bucket)
        }
        return bucket
    }

    const limits = () => {
        const allowance = heartbeatAllowancePerRule()
        const heartbeatStatements = Math.max(allowance, heartbeatRules.size * allowance)
        const mutationStatements = Math.max(TRIPWIRE_DEFAULTS.statementFloor, mutationRules.size * TRIPWIRE_DEFAULTS.statementsPerRule)
        const mutationBytes = Math.max(TRIPWIRE_DEFAULTS.byteFloor, mutationRules.size * TRIPWIRE_DEFAULTS.bytesPerRule)
        const heartbeatBytes = Math.max(TRIPWIRE_DEFAULTS.heartbeatByteFloor, heartbeatRules.size * TRIPWIRE_DEFAULTS.heartbeatBytesPerRule)
        return {
            statements: cfg().statementsPerHour || mutationStatements,
            bytes: cfg().bytesPerHour || mutationBytes,
            heartbeatStatements,
            mutationStatements,
            heartbeatBytes,
            mutationBytes,
        }
    }

    const sendAlert = () => {
        const url = cfg().webhookUrl
        if (!url || alerts > 0) return
        alerts++
        const text = `AIOManager Autopilot write tripwire tripped (${safeMode.reason}): ${safeMode.statements} statements, ${safeMode.bytes} bytes in the last hour. Autopilot stopped writing and kept every user's current addons. Restart the server after investigating to resume.`
        const body = JSON.stringify({ source: 'AIOManager Autopilot', type: 'write_tripwire', reason: safeMode.reason, since: new Date(safeMode.since).toISOString(), statements: safeMode.statements, bytes: safeMode.bytes, content: text, text })
        Promise.resolve()
            .then(() => alertFetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)) }, body }))
            .catch(err => log.warn({ category: 'Autopilot' }, `Write tripwire alert failed: ${err?.code || 'request-failed'}`))
    }

    const trip = (reason, t, limit, table = null) => {
        safeMode = {
            since: t,
            reason,
            table,
            statements: totals.statements,
            bytes: totals.bytes,
            addonListWrites: totals.addonListWrites,
            addonListBytes: totals.addonListBytes,
            heartbeatRows: totals.heartbeatRows,
            mutationRows: totals.mutationRows,
            heartbeatBytes: totals.heartbeatBytes,
            mutationBytes: totals.mutationBytes,
            heartbeatRules: heartbeatRules.size,
            mutationRules: mutationRules.size,
            activeRules: unionRuleCount(),
            cadenceMs: cadenceMsOf(),
            byTable: { ...totals.byTable },
            limits: { ...limit },
        }
        lastReminder = t
        // Log the tripped budget's own totals against its own limits, not the combined totals.
        const display = reason.startsWith('heartbeat_')
            ? { statements: totals.heartbeatRows, statementLimit: limit.heartbeatStatements, bytes: totals.heartbeatBytes, bytesLimit: limit.heartbeatBytes }
            : reason.startsWith('mutation_')
                ? { statements: totals.mutationRows, statementLimit: limit.mutationStatements, bytes: totals.mutationBytes, bytesLimit: limit.mutationBytes }
                : { statements: totals.statements, statementLimit: limit.statements, bytes: totals.bytes, bytesLimit: limit.bytes }
        log.error({ category: 'Autopilot' }, `Write tripwire tripped (${reason}): ${display.statements} statements (limit ${display.statementLimit}), ${display.bytes} bytes (limit ${display.bytesLimit}) in the last hour across ${unionRuleCount()} active rule(s). Safe mode: no DB writes, provider pushes, swaps or webhooks until restart.`)
        sendAlert()
    }

    const remind = () => {
        if (!safeMode) return
        const t = now()
        if (t - lastReminder < REMINDER_MS) return
        lastReminder = t
        log.warn({ category: 'Autopilot' }, `Autopilot write safe mode active since ${new Date(safeMode.since).toISOString()} (${safeMode.reason}); writes, pushes and webhooks stay off until restart.`)
    }

    // Reserves the charge BEFORE the statement runs (so a crossing write never reaches the DB) and,
    // for heartbeat writes, hands back a rollback for a definite pre-commit DB failure: the retry of
    // a transiently failed heartbeat chunk must not be charged twice. Returns an error when blocked.
    const reserveStatement = (sql, params) => {
        const noCharge = { blocked: null, rollback: null, writeKind: null, tripped: false }
        if (!cfg().enabled) return noCharge
        const kind = classifyStatement(sql)
        if (!kind) return noCharge
        if (safeMode) {
            remind()
            return { ...noCharge, blocked: new AutopilotSafeModeError(), tripped: true }
        }
        if (!kind.watched) return noCharge
        const t = now()
        const meta = writeMetaScope.getStore()
        const bytes = paramBytes(params)
        // One batched statement can write many rule rows: charge the real row count.
        const weight = Math.max(1, valuesRowCount(sql))
        const table = kind.table || null
        const dedupIds = Array.isArray(meta?.ruleIds)
            ? [...new Set(meta.ruleIds.filter(id => id !== null && id !== undefined))]
            : []
        const cardinalityOk = dedupIds.length > 0 && dedupIds.length <= weight
        // Heartbeat credit is strict: heartbeat meta, a direct stats INSERT (no CTE), and a
        // metadata cardinality the SQL tuples can actually support. Anything else is a mutation,
        // and ids claiming more rows than the statement writes credit nobody.
        const writeKind = meta?.kind === 'heartbeat' && kind.directStatsInsert && table === 'autopilot_rule_stats' && cardinalityOk
            ? 'heartbeat'
            : 'mutation'
        const targetMap = writeKind === 'heartbeat' ? heartbeatRules : mutationRules
        // Record prior heartbeat registrations so a rolled-back reservation restores them
        // exactly: a failed chunk must leave heartbeatRules.size unchanged (no allowance inflation).
        const prevHeartbeatIds = writeKind === 'heartbeat' && dedupIds.length <= weight
            ? dedupIds.map(id => ({ id, prev: heartbeatRules.get(id) }))
            : []
        if (dedupIds.length <= weight) {
            for (const id of dedupIds) {
                targetMap.delete(id)
                targetMap.set(id, t)
            }
        }
        pruneMaps(t)
        const bucket = bucketFor(t)
        bucket.statements += weight
        totals.statements += weight
        bucket.bytes += bytes
        totals.bytes += bytes
        if (writeKind === 'heartbeat') {
            bucket.heartbeatRows += weight
            totals.heartbeatRows += weight
            bucket.heartbeatBytes += bytes
            totals.heartbeatBytes += bytes
        } else {
            bucket.mutationRows += weight
            totals.mutationRows += weight
            bucket.mutationBytes += bytes
            totals.mutationBytes += bytes
        }
        if (table && TABLE_KEYS.includes(table)) {
            bucket.byTable[table] += weight
            totals.byTable[table] += weight
        }
        if (kind.addonList) {
            bucket.addonListWrites += weight
            totals.addonListWrites += weight
            bucket.addonListBytes += bytes
            totals.addonListBytes += bytes
        }
        const limit = limits()
        const c = cfg()
        if (c.statementsPerHour > 0) {
            if (totals.statements > c.statementsPerHour) trip('statements', t, limit, table)
        } else if (writeKind === 'heartbeat' && totals.heartbeatRows > limit.heartbeatStatements) {
            trip('heartbeat_statements', t, limit, table)
        } else if (writeKind === 'mutation' && totals.mutationRows > limit.mutationStatements) {
            trip('mutation_statements', t, limit, table)
        }
        if (!safeMode) {
            if (c.bytesPerHour > 0) {
                if (totals.bytes > c.bytesPerHour) trip('bytes', t, limit, table)
            } else if (writeKind === 'heartbeat' && totals.heartbeatBytes > limit.heartbeatBytes) {
                trip('heartbeat_bytes', t, limit, table)
            } else if (writeKind === 'mutation' && totals.mutationBytes > limit.mutationBytes) {
                trip('mutation_bytes', t, limit, table)
            }
        }
        const blocked = safeMode ? new AutopilotSafeModeError() : null
        let rollback = null
        if (!blocked && writeKind === 'heartbeat') {
            const sub = (obj, key, amt) => { obj[key] = Math.max(0, (obj[key] || 0) - amt) }
            rollback = () => {
                if (safeMode || !buckets.includes(bucket)) return
                for (const target of [bucket, totals]) {
                    sub(target, 'statements', weight)
                    sub(target, 'bytes', bytes)
                    sub(target, 'heartbeatRows', weight)
                    sub(target, 'heartbeatBytes', bytes)
                    if (table && TABLE_KEYS.includes(table)) sub(target.byTable, table, weight)
                    if (kind.addonList) {
                        sub(target, 'addonListWrites', weight)
                        sub(target, 'addonListBytes', bytes)
                    }
                }
                for (let i = prevHeartbeatIds.length - 1; i >= 0; i--) {
                    const { id, prev } = prevHeartbeatIds[i]
                    if (prev === undefined) heartbeatRules.delete(id)
                    else heartbeatRules.set(id, prev)
                }
            }
        }
        return { blocked, rollback, writeKind, tripped: !!blocked }
    }

    // Legacy shape for direct callers/tests: an error when the statement must not run, else null.
    const checkStatement = (sql, params) => reserveStatement(sql, params).blocked

    const assertWritable = () => {
        if (!cfg().enabled || !safeMode) return
        remind()
        throw new AutopilotSafeModeError()
    }

    const noteRule = (id) => {
        if (!cfg().enabled || id === null || id === undefined) return
        const t = now()
        mutationRules.delete(id)
        mutationRules.set(id, t)
        pruneMaps(t)
    }

    const utilizationOf = () => {
        const limit = limits()
        const c = cfg()
        const pct = (n, d) => (d > 0 ? (n / d) * 100 : 0)
        const heartbeatStatementsPct = pct(totals.heartbeatRows, limit.heartbeatStatements)
        const mutationStatementsPct = pct(totals.mutationRows, limit.mutationStatements)
        const heartbeatBytesPct = pct(totals.heartbeatBytes, limit.heartbeatBytes)
        const mutationBytesPct = pct(totals.mutationBytes, limit.mutationBytes)
        // In auto mode each budget stands alone (highest share wins, never combined-vs-mutation-floor);
        // an explicit override replaces both with its single combined cap.
        const statementsPct = c.statementsPerHour > 0 ? pct(totals.statements, c.statementsPerHour) : Math.max(heartbeatStatementsPct, mutationStatementsPct)
        const bytesPct = c.bytesPerHour > 0 ? pct(totals.bytes, c.bytesPerHour) : Math.max(heartbeatBytesPct, mutationBytesPct)
        return {
            heartbeatStatementsPct,
            mutationStatementsPct,
            heartbeatBytesPct,
            mutationBytesPct,
            statementsPct,
            bytesPct,
            statements: statementsPct / 100,
            bytes: bytesPct / 100,
        }
    }

    return {
        checkStatement,
        reserveStatement,
        assertWritable,
        noteRule,
        withWriteMeta,
        remind,
        isSafeMode: () => cfg().enabled && safeMode !== null,
        status: () => (cfg().enabled && safeMode ? { since: safeMode.since, reason: safeMode.reason, statements: safeMode.statements, bytes: safeMode.bytes } : null),
        attachLogger: (next) => { if (next) log = next },
        snapshot: () => {
            pruneWindow(now())
            const utilization = utilizationOf()
            return {
                enabled: cfg().enabled,
                totals: { ...totals, byTable: { ...totals.byTable } },
                activeRules: unionRuleCount(),
                heartbeatRules: heartbeatRules.size,
                mutationRules: mutationRules.size,
                cadenceMs: cadenceMsOf(),
                byTable: { ...totals.byTable },
                limits: limits(),
                utilization,
                heartbeatStatementsPct: utilization.heartbeatStatementsPct,
                mutationStatementsPct: utilization.mutationStatementsPct,
                heartbeatBytesPct: utilization.heartbeatBytesPct,
                mutationBytesPct: utilization.mutationBytesPct,
                statementsPct: utilization.statementsPct,
                bytesPct: utilization.bytesPct,
                safeMode: safeMode ? { ...safeMode, byTable: { ...safeMode.byTable }, limits: { ...safeMode.limits } } : null,
                alerts,
            }
        },
    }
}

// Rolling per-owner budget for user-initiated writes, in 5-minute buckets. Owners are kept in LRU order and
// idle owners fall off after an hour, so the map stays bounded by maxOwners.
function createOwnerBudget({ env = process.env, now = () => Date.now(), maxOwners = OWNER_BUDGET_DEFAULTS.maxOwners } = {}) {
    let config = null
    const cfg = () => (config ??= {
        enabled: tripwireEnabled(env),
        statements: positiveInt(env.AUTOPILOT_OWNER_WRITES_PER_HOUR) || OWNER_BUDGET_DEFAULTS.statementsPerHour,
        bytes: positiveInt(env.AUTOPILOT_OWNER_ADDON_LIST_BYTES_PER_HOUR) || OWNER_BUDGET_DEFAULTS.addonListBytesPerHour,
    })
    const owners = new Map()
    let lastPrune = 0

    const evict = (entry, t) => {
        while (entry.buckets.length > 0 && t - entry.buckets[0].start >= HOUR_MS) {
            const old = entry.buckets.shift()
            entry.statements -= old.statements
            entry.bytes -= old.bytes
        }
    }

    const prune = (t) => {
        if (t - lastPrune < OWNER_BUCKET_MS) return
        lastPrune = t
        for (const [owner, entry] of owners) {
            if (t - entry.touched < HOUR_MS) break
            owners.delete(owner)
        }
    }

    const charge = (owner, kind, params) => {
        if (!cfg().enabled || !kind?.watched) return
        const t = now()
        prune(t)
        const key = String(owner ?? '')
        let entry = owners.get(key)
        if (entry) owners.delete(key)
        else entry = { buckets: [], statements: 0, bytes: 0, touched: t }
        entry.touched = t
        owners.set(key, entry)
        while (owners.size > maxOwners) owners.delete(owners.keys().next().value)
        evict(entry, t)
        const start = t - (t % OWNER_BUCKET_MS)
        let bucket = entry.buckets[entry.buckets.length - 1]
        if (!bucket || bucket.start !== start) {
            bucket = { start, statements: 0, bytes: 0 }
            entry.buckets.push(bucket)
        }
        const bytes = kind.addonList ? paramBytes(params) : 0
        bucket.statements++
        entry.statements++
        bucket.bytes += bytes
        entry.bytes += bytes
    }

    // 0 when the owner may write; otherwise ms until enough of the window rolls off.
    const retryAfterMs = (owner) => {
        if (!cfg().enabled) return 0
        const t = now()
        prune(t)
        const entry = owners.get(String(owner ?? ''))
        if (!entry) return 0
        evict(entry, t)
        const { statements: maxStatements, bytes: maxBytes } = cfg()
        let statements = entry.statements
        let bytes = entry.bytes
        if (statements < maxStatements && bytes < maxBytes) return 0
        for (const bucket of entry.buckets) {
            statements -= bucket.statements
            bytes -= bucket.bytes
            if (statements < maxStatements && bytes < maxBytes) return Math.max(1, bucket.start + HOUR_MS - t)
        }
        return HOUR_MS
    }

    return {
        charge,
        retryAfterMs,
        snapshot: (owner) => {
            const entry = owners.get(String(owner ?? ''))
            return { owners: owners.size, statements: entry?.statements ?? 0, bytes: entry?.bytes ?? 0, limits: { statements: cfg().statements, bytes: cfg().bytes } }
        },
    }
}

let current = createWriteTripwire()
let ownerBudget = createOwnerBudget()

// Process-wide facade; tests swap the instance with resetAutopilotTripwire.
export const autopilotTripwire = {
    checkStatement: (sql, params) => current.checkStatement(sql, params),
    reserveStatement: (sql, params) => current.reserveStatement(sql, params),
    assertWritable: () => current.assertWritable(),
    noteRule: (id) => current.noteRule(id),
    withWriteMeta: (meta, fn) => withWriteMeta(meta, fn),
    remind: () => current.remind(),
    isSafeMode: () => current.isSafeMode(),
    status: () => current.status(),
    attachLogger: (log) => current.attachLogger(log),
    snapshot: () => current.snapshot(),
}

export const resetAutopilotTripwire = (opts) => {
    current = createWriteTripwire(opts)
    return autopilotTripwire
}

export const autopilotOwnerBudget = {
    retryAfterMs: (owner) => ownerBudget.retryAfterMs(owner),
    snapshot: (owner) => ownerBudget.snapshot(owner),
}


const ownerScope = new AsyncLocalStorage()

// Engine work started on behalf of a user (the save echo) runs here: its writes are charged to that owner's
// budget instead of the instance tripwire, and still stop in safe mode.
export const runAsOwner = (owner, fn) => ownerScope.run({ owner }, fn)

const chargeOwner = (owner, sql, params, honorSafeMode) => {
    const kind = classifyStatement(sql)
    if (!kind) return null
    if (honorSafeMode && autopilotTripwire.isSafeMode()) {
        autopilotTripwire.remind()
        return new AutopilotSafeModeError()
    }
    ownerBudget.charge(owner, kind, params)
    return null
}

// A timeout/connection-loss error may mean the write committed anyway; never roll those back.
const AMBIGUOUS_WRITE_ERROR = /timed?\s*out|timeout|connection (?:terminated|closed|lost)|socket|ECONNRESET|ETIMEDOUT|EPIPE|57P01|08006/i
const isAmbiguousWriteError = (err) => AMBIGUOUS_WRITE_ERROR.test(`${err?.code || ''} ${err?.message || ''}`)

const gated = async (sql, params, run, onReservation) => {
    const scope = ownerScope.getStore()
    if (scope) {
        const blocked = chargeOwner(scope.owner, sql, params, true)
        if (blocked) throw blocked
        return run()
    }
    const reservation = current.reserveStatement(sql, params)
    if (reservation.blocked) throw reservation.blocked
    try {
        const result = await run()
        if (onReservation && reservation.rollback) onReservation(reservation.rollback)
        return result
    } catch (err) {
        // Definite pre-commit failure of a heartbeat write: uncharge it so the retry is not double-counted.
        // Safe-mode errors and ambiguous post-commit failures keep their charge.
        if (reservation.rollback && !reservation.tripped && err?.code !== 'autopilot-safe-mode' && !isAmbiguousWriteError(err)) {
            reservation.rollback()
        }
        throw err
    }
}

const guardedClients = new WeakMap()
const proxyClient = (client, gate) => new Proxy(client, {
    get(target, prop) {
        const value = Reflect.get(target, prop)
        if (prop === 'query' && typeof value === 'function') return (...args) => gate(args[0], args[1], () => value.apply(target, args))
        if (prop === 'connect' && typeof value === 'function') return async (...args) => guardClient(await value.apply(target, args), gate)
        return typeof value === 'function' ? value.bind(target) : value
    },
})

// Only the shared engine gate is cached; per-owner gates are short-lived.
const guardClient = (client, gate = gated) => {
    if (!client || typeof client !== 'object') return client
    if (gate !== gated) return proxyClient(client, gate)
    if (!guardedClients.has(client)) guardedClients.set(client, proxyClient(client, gate))
    return guardedClients.get(client)
}

const guardConn = (conn, gate) => ({
    query: (...args) => gate(args[0], args[1], () => conn.query(...args)),
    get: (...args) => gate(args[0], args[1], () => conn.get(...args)),
    run: (...args) => gate(args[0], args[1], () => conn.run(...args)),
})

// The only db handle the engine sees. Calls resolve on the target at call time so test instrumentation still
// applies; the raw SQLite client and statement cache are not reachable through it.
function guardDb(target, gate = gated) {
    return Object.freeze({
        get type() { return target.type },
        get isHealthy() { return target.isHealthy },
        get pool() { return guardClient(target.pool, gate) },
        query: (...args) => gate(args[0], args[1], () => target.query(...args)),
        get: (...args) => gate(args[0], args[1], () => target.get(...args)),
        run: (...args) => gate(args[0], args[1], () => target.run(...args)),
        exec: (...args) => gate(args[0], undefined, () => target.exec(...args)),
        tx: async (fn) => {
            const txRollbacks = []
            const txGate = (sql, params, run) => gate(sql, params, run, (rollback) => { txRollbacks.push(rollback) })
            try {
                return await target.tx((conn) => fn(guardConn(conn, txGate)))
            } catch (err) {
                // The transaction rolled back in the DB, so every heartbeat statement that
                // succeeded inside it must be uncharged too (reverse order restores prior
                // heartbeat registrations cleanly) — unless the failure is ambiguous
                // (the commit may have landed) or safe mode tripped.
                if (err?.code !== 'autopilot-safe-mode' && !current.isSafeMode() && !isAmbiguousWriteError(err)) {
                    for (let i = txRollbacks.length - 1; i >= 0; i--) txRollbacks[i]()
                }
                throw err
            }
        },
    })
}

// Handle for a user's own rule saves: charged to the owner's budget, never to the instance tripwire, and not
// stopped by safe mode (saving a rule is not an Autopilot side effect).
export const ownerSaveDb = (owner, target = rawDb) => guardDb(target, (sql, params, run) => {
    chargeOwner(owner, sql, params, false)
    return run()
})

// Provider and fetch wrappers: in safe mode every method outside the read allowlist throws before it runs.
// Methods are bound to the proxy so a read that calls this.write* is still gated.
export function guardProvider(target, reads = []) {
    if (!target) return target
    const allowed = new Set(reads)
    return new Proxy(target, {
        get(obj, prop, receiver) {
            const value = Reflect.get(obj, prop)
            if (typeof value !== 'function') return value
            if (allowed.has(prop)) return value.bind(receiver)
            return (...args) => {
                autopilotTripwire.assertWritable()
                return value.apply(receiver, args)
            }
        },
    })
}

export function guardFetch(fetchImpl) {
    return (url, init = {}) => {
        const method = String(init?.method || 'GET').toUpperCase()
        if (method !== 'GET' && method !== 'HEAD') {
            try { autopilotTripwire.assertWritable() } catch (err) { return Promise.reject(err) }
        }
        return fetchImpl(url, init)
    }
}

export const autopilotDb = guardDb(rawDb)
