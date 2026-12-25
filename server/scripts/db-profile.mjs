// Read-only local DB profiler: sizes, counts and age buckets only, never row contents.
// SQLite opens readonly; Postgres runs inside a READ ONLY transaction that rolls back.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DAY_MS = 24 * 60 * 60 * 1000
const BUCKETS = ['<7d', '7-14d', '14-30d', '30-90d', '90d+', 'unknown']
const TS_COLUMNS = ['archived_at', 'fetched_at', 'last_checked', 'watched_at', 'created_at', 'updated_at', 'timestamp', 'event_ts', 'deleted_at']
const AGE_TABLES = ['kv_store_history', 'kv_store', 'account_canonical_addons', 'metadata_cache', 'cinemeta_meta_cache', 'activity_events', 'activity_snapshots', 'sync_workspace_sections', 'failover_history']
const HISTORY_TABLES = new Set(['kv_store_history', 'metadata_cache', 'cinemeta_meta_cache', 'activity_events', 'activity_snapshots', 'failover_history', 'sync_workspace_sections'])

const round2 = (n) => Math.round(n * 100) / 100
const pctOf = (part, total) => (total > 0 ? round2((part / total) * 100) : 0)
const fmtBytes = (n) => {
    if (!Number.isFinite(n)) return 'n/a'
    if (n < 1024) return `${n} B`
    if (n < 1024 * 1024) return `${round2(n / 1024)} KiB`
    if (n < 1024 * 1024 * 1024) return `${round2(n / (1024 * 1024))} MiB`
    return `${round2(n / (1024 * 1024 * 1024))} GiB`
}
const fmtPct = (n) => `${round2(n).toFixed(1)}%`
const fmtNum = (n) => Number(n || 0).toLocaleString('en-US')

function parseArgs(argv) {
    const opts = { sqlite: null, pg: null, pgSet: false, json: false, top: 15 }
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]
        if (arg === '--json') opts.json = true
        else if (arg === '--help' || arg === '-h') opts.help = true
        else if (arg === '--sqlite') opts.sqlite = argv[++i] ?? null
        else if (arg === '--pg') {
            opts.pgSet = true
            const next = argv[i + 1]
            if (next && !next.startsWith('--')) { opts.pg = next; i++ }
        } else if (arg === '--top') opts.top = Math.max(1, Number.parseInt(argv[++i], 10) || 15)
        else if (arg.startsWith('--sqlite=')) opts.sqlite = arg.slice('--sqlite='.length)
        else if (arg.startsWith('--pg=')) { opts.pgSet = true; opts.pg = arg.slice('--pg='.length) }
        else if (arg.startsWith('--top=')) opts.top = Math.max(1, Number.parseInt(arg.slice('--top='.length), 10) || 15)
        else throw new Error(`unknown argument: ${arg}`)
    }
    if (opts.help) return opts
    if (opts.pgSet) {
        opts.pg = opts.pg || process.env.DATABASE_URL || ''
        if (!opts.pg) throw new Error('--pg needs a connection URL or DATABASE_URL')
    } else if (!opts.sqlite) {
        const dataDir = process.env.DATA_DIR || path.join(__dirname, '..', 'data')
        opts.sqlite = path.join(dataDir, 'aio.db')
    }
    return opts
}

const quoteIdent = (name) => `"${String(name).replaceAll('"', '""')}"`

function bucketCaseSql(ageMsExpr, nowExpr) {
    const age = `(${nowExpr} - ${ageMsExpr})`
    return `CASE
        WHEN ${ageMsExpr} IS NULL THEN 'unknown'
        WHEN ${age} < 604800000 THEN '<7d'
        WHEN ${age} < 1209600000 THEN '7-14d'
        WHEN ${age} < 2592000000 THEN '14-30d'
        WHEN ${age} < 7776000000 THEN '30-90d'
        WHEN ${age} >= 7776000000 AND ${age} >= 0 THEN '90d+'
        ELSE 'unknown' END`
}

// SQLite expression: numeric epochs (ms or sec) and ISO text all become epoch ms.
function sqliteTsMs(col) {
    const c = quoteIdent(col)
    return `(CASE WHEN ${c} IS NULL THEN NULL
        WHEN typeof(${c}) IN ('integer', 'real') THEN (CASE WHEN ${c} > 100000000000 THEN ${c} WHEN ${c} > 1000000000 THEN ${c} * 1000 ELSE ${c} END)
        WHEN typeof(${c}) = 'text' AND ${c} GLOB '[0-9]*' AND ${c} NOT GLOB '*[^0-9.]*' THEN (CASE WHEN CAST(${c} AS REAL) > 100000000000 THEN CAST(${c} AS REAL) WHEN CAST(${c} AS REAL) > 1000000000 THEN CAST(${c} AS REAL) * 1000 ELSE CAST(${c} AS REAL) END)
        ELSE unixepoch(${c}) * 1000 END)`
}

// Postgres expression by column type: timestamps use epoch extraction, others are numeric.
function pgTsMs(col, dataType) {
    const c = quoteIdent(col)
    if (/timestamp|date|time/.test(dataType || '')) return `(EXTRACT(EPOCH FROM ${c}) * 1000)`
    if (/text|character|varchar/.test(dataType || '')) {
        return `(CASE WHEN ${c} IS NULL THEN NULL WHEN ${c} ~ '^[0-9]+(\\.[0-9]+)?$' THEN (CASE WHEN CAST(${c} AS DOUBLE PRECISION) > 100000000000 THEN CAST(${c} AS DOUBLE PRECISION) WHEN CAST(${c} AS DOUBLE PRECISION) > 1000000000 THEN CAST(${c} AS DOUBLE PRECISION) * 1000 ELSE CAST(${c} AS DOUBLE PRECISION) END) ELSE EXTRACT(EPOCH FROM CAST(${c} AS TIMESTAMPTZ)) * 1000 END)`
    }
    return `(CASE WHEN ${c} IS NULL THEN NULL WHEN ${c} > 100000000000 THEN ${c}::DOUBLE PRECISION WHEN ${c} > 1000000000 THEN ${c}::DOUBLE PRECISION * 1000 ELSE ${c}::DOUBLE PRECISION END)`
}

function pickTsColumn(columns) {
    const names = new Set(columns.map((c) => String(c.name || c.column_name || '').toLowerCase()))
    return TS_COLUMNS.find((name) => names.has(name)) || null
}

function emptyBuckets() {
    return Object.fromEntries(BUCKETS.map((b) => [b, { rows: 0, bytes: 0, pctOfTableBytes: 0, pctOfTableRows: 0 }]))
}

function finishBuckets(buckets, totalBytes, totalRows) {
    for (const bucket of BUCKETS) {
        const row = buckets[bucket]
        row.pctOfTableBytes = pctOf(row.bytes, totalBytes)
        row.pctOfTableRows = pctOf(row.rows, totalRows)
        row.bytes = Math.round(row.bytes)
        row.rows = Math.round(row.rows)
    }
    return buckets
}

function payloadActions(tables, ageMatrix) {
    const actions = []
    for (const table of tables) {
        if (table.pctOfTotalFile >= 25) {
            actions.push(`${table.name} is ${fmtPct(table.pctOfTotalFile)} of the total file (${fmtBytes(table.totalBytes)}); shrink or archive candidates live here first`)
        }
    }
    for (const [name, buckets] of Object.entries(ageMatrix)) {
        if (!HISTORY_TABLES.has(name)) continue
        const oldPct = round2((buckets['30-90d'].pctOfTableBytes || 0) + (buckets['90d+'].pctOfTableBytes || 0))
        if (oldPct >= 30) actions.push(`${name}: ${fmtPct(oldPct)} of its bytes are 30d+ old; retention prune candidate`)
    }
    return actions
}

async function profileSqlite(dbPath, top) {
    const Database = (await import('better-sqlite3')).default
    const db = new Database(dbPath, { readonly: true, fileMustExist: true })
    try {
        const nowMs = Date.now()
        const fileSize = fs.statSync(dbPath).size
        let walSize = 0
        try { walSize = fs.statSync(`${dbPath}-wal`).size } catch { walSize = 0 }
        const pageSize = Number(db.prepare('PRAGMA page_size').get()?.page_size || 0)
        const pageCount = Number(db.prepare('PRAGMA page_count').get()?.page_count || 0)
        const freelistPages = Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count || 0)
        const livePages = Math.max(0, pageCount - freelistPages)
        const freelistBytes = freelistPages * pageSize
        const autoVacuum = db.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum ?? null
        const journalMode = db.prepare('PRAGMA journal_mode').get()?.journal_mode ?? null

        const tableNames = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name)
        let dbstat = new Map()
        let hasDbstat = true
        try {
            for (const row of db.prepare('SELECT name, COUNT(*) AS pages, SUM(pgsize) AS total_bytes, SUM(payload) AS payload_bytes FROM dbstat GROUP BY name').all()) {
                dbstat.set(row.name, { pages: Number(row.pages), totalBytes: Number(row.total_bytes || 0), payloadBytes: Number(row.payload_bytes || 0) })
            }
        } catch { hasDbstat = false }

        const liveDbBytes = livePages * pageSize
        const tables = []
        for (const name of tableNames) {
            const rows = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(name)}`).get()?.n || 0)
            const stat = dbstat.get(name)
            const totalBytes = stat ? stat.totalBytes : 0
            const payloadBytes = stat ? stat.payloadBytes : 0
            tables.push({
                name, rows, payloadBytes, totalBytes,
                avgBytesPerRow: rows > 0 ? Math.round(payloadBytes / rows) : 0,
                pctOfLiveDb: pctOf(totalBytes, liveDbBytes),
                pctOfTotalFile: pctOf(totalBytes, fileSize),
            })
        }
        tables.sort((a, b) => b.totalBytes - a.totalBytes)
        const indexBytes = [...dbstat.entries()].filter(([name]) => !tableNames.includes(name)).reduce((sum, [, v]) => sum + v.totalBytes, 0)

        const ageMatrix = {}
        for (const name of AGE_TABLES) {
            if (!tableNames.includes(name)) continue
            const columns = db.prepare(`PRAGMA table_info(${quoteIdent(name)})`).all()
            const tsCol = pickTsColumn(columns)
            if (!tsCol) continue
            const payloadExpr = columns.map((c) => `COALESCE(LENGTH(CAST(${quoteIdent(c.name)} AS BLOB)), 0)`).join(' + ') || '0'
            const sql = `SELECT ${bucketCaseSql(sqliteTsMs(tsCol), String(nowMs))} AS bucket, COUNT(*) AS rows, SUM(${payloadExpr}) AS bytes FROM ${quoteIdent(name)} GROUP BY bucket`
            const buckets = emptyBuckets()
            for (const row of db.prepare(sql).all()) {
                if (buckets[row.bucket]) { buckets[row.bucket].rows = Number(row.rows || 0); buckets[row.bucket].bytes = Number(row.bytes || 0) }
            }
            const totalRows = Object.values(buckets).reduce((s, b) => s + b.rows, 0)
            const totalScanBytes = Object.values(buckets).reduce((s, b) => s + b.bytes, 0)
            const tableRow = tables.find((t) => t.name === name)
            ageMatrix[name] = { column: tsCol, buckets: finishBuckets(buckets, totalScanBytes || tableRow?.payloadBytes || 0, totalRows || tableRow?.rows || 0) }
        }

        const payloadDistribution = {}
        for (const table of tables.slice(0, 3)) {
            if (table.rows === 0) continue
            const columns = db.prepare(`PRAGMA table_info(${quoteIdent(table.name)})`).all()
            const payloadExpr = columns.map((c) => `COALESCE(LENGTH(CAST(${quoteIdent(c.name)} AS BLOB)), 0)`).join(' + ') || '0'
            const atOffset = (offset) => {
                const row = db.prepare(`SELECT ${payloadExpr} AS b FROM ${quoteIdent(table.name)} ORDER BY b ASC LIMIT 1 OFFSET ?`).get(offset)
                return row ? Number(row.b || 0) : 0
            }
            const topRow = db.prepare(`SELECT COALESCE(SUM(b), 0) AS s FROM (SELECT ${payloadExpr} AS b FROM ${quoteIdent(table.name)} ORDER BY b DESC LIMIT 10)`).get()
            const top10Bytes = Number(topRow?.s || 0)
            payloadDistribution[table.name] = {
                rows: table.rows,
                p50Bytes: atOffset(Math.floor((table.rows - 1) * 0.5)),
                p95Bytes: atOffset(Math.floor((table.rows - 1) * 0.95)),
                maxBytes: atOffset(table.rows - 1),
                top10Bytes,
                top10PctOfTableBytes: pctOf(top10Bytes, table.payloadBytes),
            }
        }

        const file = {
            engine: 'sqlite', path: dbPath, fileSizeBytes: fileSize, walSizeBytes: walSize,
            pageSize, pageCount, livePages, freelistPages, freelistBytes,
            freelistPct: pctOf(freelistBytes, fileSize), autoVacuum, journalMode,
            liveDbBytes, indexBytes, hasDbstat,
        }
        const actions = payloadActions(tables, Object.fromEntries(Object.entries(ageMatrix).map(([k, v]) => [k, v.buckets])))
        if (file.freelistPct >= 10) actions.unshift(`freelist is ${fmtPct(file.freelistPct)} of the total file (${fmtBytes(freelistBytes)} reclaimable by VACUUM)`)
        return { file, tables: tables.slice(0, top), allTables: tables, ageMatrix, payloadDistribution, actions }
    } finally {
        db.close()
    }
}

async function profilePostgres(url, top) {
    const pg = (await import('pg')).default
    const client = new pg.Client({ connectionString: url })
    await client.connect()
    try {
        await client.query('BEGIN TRANSACTION READ ONLY')
        const nowMs = Date.now()
        const dbSize = Number((await client.query('SELECT pg_database_size(current_database()) AS n')).rows[0]?.n || 0)
        const statsRes = await client.query(`SELECT t.relname AS name, t.n_live_tup, t.n_dead_tup, coalesce(t.seq_scan,0) AS seq_scan, coalesce(t.idx_scan,0) AS idx_scan,
            pg_total_relation_size(t.relid) AS total_bytes, pg_relation_size(t.relid) AS heap_bytes,
            (CASE WHEN c.reltoastrelid <> 0 THEN pg_relation_size(c.reltoastrelid) ELSE 0 END) AS toast_bytes, pg_indexes_size(t.relid) AS index_bytes
            FROM pg_stat_user_tables t LEFT JOIN pg_class c ON c.oid = t.relid ORDER BY pg_total_relation_size(t.relid) DESC`)
        const userTables = statsRes.rows
        const liveTableBytes = userTables.reduce((s, r) => s + Number(r.heap_bytes || 0), 0)
        const totalIndexBytes = userTables.reduce((s, r) => s + Number(r.index_bytes || 0), 0)
        const totalToastBytes = userTables.reduce((s, r) => s + Number(r.toast_bytes || 0), 0)
        const totalDead = userTables.reduce((s, r) => s + Number(r.n_dead_tup || 0), 0)
        const totalLive = userTables.reduce((s, r) => s + Number(r.n_live_tup || 0), 0)
        const liveDbBytes = userTables.reduce((s, r) => s + Number(r.total_bytes || 0), 0)

        const columnsByTable = new Map()
        const colsRes = await client.query(`SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = 'public' ORDER BY table_name, ordinal_position`)
        for (const row of colsRes.rows) {
            if (!columnsByTable.has(row.table_name)) columnsByTable.set(row.table_name, [])
            columnsByTable.get(row.table_name).push({ name: row.column_name, data_type: row.data_type })
        }

        const tables = []
        for (const row of userTables) {
            const name = row.name
            const countRes = await client.query(`SELECT COUNT(*) AS n FROM ${quoteIdent(name)}`)
            const rows = Number(countRes.rows[0]?.n || 0)
            const totalBytes = Number(row.total_bytes || 0)
            const heapBytes = Number(row.heap_bytes || 0)
            tables.push({
                name, rows,
                payloadBytes: heapBytes,
                totalBytes,
                heapBytes,
                indexBytes: Number(row.index_bytes || 0),
                toastBytes: Number(row.toast_bytes || 0),
                avgBytesPerRow: rows > 0 ? Math.round(heapBytes / rows) : 0,
                pctOfLiveDb: pctOf(totalBytes, liveDbBytes),
                pctOfTotalFile: pctOf(totalBytes, dbSize),
                seqScan: Number(row.seq_scan || 0),
                idxScan: Number(row.idx_scan || 0),
                nDeadTup: Number(row.n_dead_tup || 0),
            })
        }

        const ageMatrix = {}
        for (const name of AGE_TABLES) {
            const columns = columnsByTable.get(name)
            if (!columns) continue
            const tsCol = pickTsColumn(columns)
            if (!tsCol) continue
            const colDef = columns.find((c) => c.name.toLowerCase() === tsCol)
            const payloadExpr = columns.map((c) => `COALESCE(pg_column_size(${quoteIdent(c.name)}), 0)`).join(' + ') || '0'
            const sql = `SELECT ${bucketCaseSql(pgTsMs(tsCol, colDef?.data_type), '$1')} AS bucket, COUNT(*) AS rows, SUM(${payloadExpr}) AS bytes FROM ${quoteIdent(name)} GROUP BY bucket`
            const buckets = emptyBuckets()
            const res = await client.query(sql, [nowMs])
            for (const row of res.rows) {
                if (buckets[row.bucket]) { buckets[row.bucket].rows = Number(row.rows || 0); buckets[row.bucket].bytes = Number(row.bytes || 0) }
            }
            const totalRows = Object.values(buckets).reduce((s, b) => s + b.rows, 0)
            const totalScanBytes = Object.values(buckets).reduce((s, b) => s + b.bytes, 0)
            ageMatrix[name] = { column: tsCol, buckets: finishBuckets(buckets, totalScanBytes, totalRows) }
        }

        const payloadDistribution = {}
        for (const table of tables.slice(0, 3)) {
            if (table.rows === 0) continue
            const columns = columnsByTable.get(table.name) || []
            const payloadExpr = columns.map((c) => `COALESCE(pg_column_size(${quoteIdent(c.name)}), 0)`).join(' + ') || '0'
            const atOffset = async (offset) => {
                const res = await client.query(`SELECT ${payloadExpr} AS b FROM ${quoteIdent(table.name)} ORDER BY b ASC LIMIT 1 OFFSET $1`, [offset])
                return res.rows[0] ? Number(res.rows[0].b || 0) : 0
            }
            const topRes = await client.query(`SELECT COALESCE(SUM(b),0) AS s FROM (SELECT ${payloadExpr} AS b FROM ${quoteIdent(table.name)} ORDER BY b DESC LIMIT 10) x`)
            const top10Bytes = Number(topRes.rows[0]?.s || 0)
            payloadDistribution[table.name] = {
                rows: table.rows,
                p50Bytes: await atOffset(Math.floor((table.rows - 1) * 0.5)),
                p95Bytes: await atOffset(Math.floor((table.rows - 1) * 0.95)),
                maxBytes: await atOffset(table.rows - 1),
                top10Bytes,
                top10PctOfTableBytes: pctOf(top10Bytes, table.payloadBytes),
            }
        }

        const file = {
            engine: 'postgres', databaseSizeBytes: dbSize, fileSizeBytes: dbSize,
            liveTableBytes, totalIndexBytes, totalToastBytes,
            totalDeadTuples: totalDead, totalLiveTuples: totalLive,
            deadTuplePct: pctOf(totalDead, totalDead + totalLive),
            liveDbBytes,
        }
        const actions = payloadActions(tables, Object.fromEntries(Object.entries(ageMatrix).map(([k, v]) => [k, v.buckets])))
        if (file.deadTuplePct >= 20) actions.unshift(`dead tuples are ${fmtPct(file.deadTuplePct)} of live+dead tuples; vacuum/analyze candidate`)
        return { file, tables: tables.slice(0, top), allTables: tables, ageMatrix, payloadDistribution, actions }
    } finally {
        try { await client.query('ROLLBACK') } catch { /* connection may already be closed */ }
        await client.end().catch(() => {})
    }
}

function renderText(result) {
    const lines = []
    const { file, tables, ageMatrix, payloadDistribution, actions } = result
    lines.push('AIOManager local DB profile (read-only)')
    lines.push('Percentages are always of total file or live DB, never bare MB alone.')
    lines.push('')
    if (file.engine === 'sqlite') {
        lines.push(`File: ${file.fileSizeBytes} bytes (${fmtBytes(file.fileSizeBytes)}, 100.0% of total file)`)
        lines.push(`WAL: ${file.walSizeBytes} bytes (${fmtPct(pctOf(file.walSizeBytes, file.fileSizeBytes))} of total file)`)
        lines.push(`Pages: size ${file.pageSize}, count ${fmtNum(file.pageCount)}, live ${fmtNum(file.livePages)} (${fmtPct(pctOf(file.livePages, file.pageCount))} of total pages), freelist ${fmtNum(file.freelistPages)} (${fmtPct(pctOf(file.freelistPages, file.pageCount))} of total pages)`)
        lines.push(`Freelist: ${file.freelistBytes} bytes (${fmtPct(file.freelistPct)} of total file)`)
        lines.push(`Live DB: ${file.liveDbBytes} bytes (${fmtPct(pctOf(file.liveDbBytes, file.fileSizeBytes))} of total file); indexes ${file.indexBytes} bytes (${fmtPct(pctOf(file.indexBytes, file.fileSizeBytes))} of total file)`)
        lines.push(`auto_vacuum: ${file.autoVacuum}, journal_mode: ${file.journalMode}, dbstat: ${file.hasDbstat ? 'yes' : 'no'}`)
    } else {
        lines.push(`Database size: ${file.databaseSizeBytes} bytes (${fmtBytes(file.databaseSizeBytes)}, 100.0% of total file)`)
        lines.push(`Live tables: ${file.liveTableBytes} bytes (${fmtPct(pctOf(file.liveTableBytes, file.databaseSizeBytes))} of total file)`)
        lines.push(`Indexes: ${file.totalIndexBytes} bytes (${fmtPct(pctOf(file.totalIndexBytes, file.databaseSizeBytes))} of total file); TOAST: ${file.totalToastBytes} bytes (${fmtPct(pctOf(file.totalToastBytes, file.databaseSizeBytes))} of total file)`)
        lines.push(`Dead tuples: ${fmtNum(file.totalDeadTuples)} (${fmtPct(file.deadTuplePct)} of live+dead tuples)`)
    }
    lines.push('')
    lines.push('Tables by total bytes (storage includes indexes where the engine reports them):')
    lines.push('name | rows | payload | total | avg/row | % of live DB | % of total file' + (file.engine === 'postgres' ? ' | seq_scan | idx_scan | dead' : ''))
    for (const t of tables) {
        const base = `${t.name} | ${fmtNum(t.rows)} | ${fmtBytes(t.payloadBytes)} | ${fmtBytes(t.totalBytes)} | ${fmtBytes(t.avgBytesPerRow)} | ${fmtPct(t.pctOfLiveDb)} | ${fmtPct(t.pctOfTotalFile)}`
        lines.push(file.engine === 'postgres' ? `${base} | ${fmtNum(t.seqScan)} | ${fmtNum(t.idxScan)} | ${fmtNum(t.nDeadTup)}` : base)
    }
    const ageNames = Object.keys(ageMatrix)
    if (ageNames.length) {
        lines.push('')
        lines.push('Age x bytes matrix (bytes are scanned payload lengths; % is of the table):')
        for (const name of ageNames) {
            const entry = ageMatrix[name]
            lines.push(`${name} (by ${entry.column}):`)
            for (const bucket of BUCKETS) {
                const b = entry.buckets[bucket]
                lines.push(`  ${bucket}: ${fmtNum(b.rows)} rows (${fmtPct(b.pctOfTableRows)} of table rows), ${fmtBytes(b.bytes)} (${fmtPct(b.pctOfTableBytes)} of table bytes)`)
            }
        }
    }
    const distNames = Object.keys(payloadDistribution)
    if (distNames.length) {
        lines.push('')
        lines.push('Payload distribution (largest tables):')
        for (const name of distNames) {
            const d = payloadDistribution[name]
            lines.push(`${name}: p50 ${fmtBytes(d.p50Bytes)}, p95 ${fmtBytes(d.p95Bytes)}, max ${fmtBytes(d.maxBytes)}, top 10 rows ${fmtBytes(d.top10Bytes)} (${fmtPct(d.top10PctOfTableBytes)} of table bytes)`)
        }
    }
    lines.push('')
    lines.push('Actionable summary:')
    if (actions.length) for (const action of actions) lines.push(`- ${action}`)
    else lines.push('- No reclaim thresholds crossed (freelist 10%, single table 25% of file, 30d+ history share 30%).')
    return lines.join('\n')
}

async function main() {
    const opts = parseArgs(process.argv.slice(2))
    if (opts.help) {
        console.log('Usage: node scripts/db-profile.mjs [--sqlite <path>|--pg <url>] [--json] [--top N]')
        console.log('Defaults: SQLite $DATA_DIR/aio.db. Read-only; prints sizes and counts only.')
        return
    }
    const result = opts.pgSet ? await profilePostgres(opts.pg, opts.top) : await profileSqlite(opts.sqlite, opts.top)
    const { allTables, ...rest } = result
    if (opts.json) console.log(JSON.stringify({ ...rest, tables: result.tables, tableCount: allTables.length }, null, 2))
    else console.log(renderText(result))
}

main().catch((err) => {
    const message = String(err?.message || err).replace(/postgres(ql)?:\/\/[^\s]+/gi, '[redacted-url]')
    console.error(`db-profile failed: ${message}`)
    process.exit(2)
})
