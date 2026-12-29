import Database from 'better-sqlite3'
import pg from 'pg'
import { AsyncLocalStorage } from 'node:async_hooks'
const { Pool, types } = pg

types.setTypeParser(types.builtins.INT8, (val) => parseInt(val, 10))

let _sqliteTxQueue = Promise.resolve()

const SQLITE_STMT_CACHE_MAX = 500

// Quote-aware $n -> ? rewrite for SQLite's positional binds. Placeholders inside
// single-quoted strings ('' escape), double-quoted/backtick identifiers, line and
// block comments, and dollar-quoted strings ($tag$...$tag$) are left untouched.
// Pure helper (no connection): shared by db.js and the cinemeta write worker.
export function parseSqlitePlaceholders(sql) {
    const text = String(sql)
    let rewritten = ''
    const indices = []
    let i = 0
    while (i < text.length) {
        const ch = text[i]
        if (ch === "'" || ch === '"' || ch === '`') {
            const quote = ch
            let j = i + 1
            while (j < text.length) {
                if (text[j] === quote) {
                    if (text[j + 1] === quote) { j += 2; continue }
                    j += 1
                    break
                }
                j += 1
            }
            rewritten += text.slice(i, j)
            i = j
            continue
        }
        if (ch === '-' && text[i + 1] === '-') {
            let j = text.indexOf('\n', i + 2)
            if (j === -1) j = text.length
            rewritten += text.slice(i, j)
            i = j
            continue
        }
        if (ch === '/' && text[i + 1] === '*') {
            let j = text.indexOf('*/', i + 2)
            j = j === -1 ? text.length : j + 2
            rewritten += text.slice(i, j)
            i = j
            continue
        }
        if (ch === '$') {
            const dollarQuote = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(i))
            if (dollarQuote) {
                const tag = dollarQuote[0]
                const close = text.indexOf(tag, i + tag.length)
                const j = close === -1 ? text.length : close + tag.length
                rewritten += text.slice(i, j)
                i = j
                continue
            }
            const placeholder = /^\$(\d+)/.exec(text.slice(i))
            if (placeholder) {
                indices.push(Number(placeholder[1]))
                rewritten += '?'
                i += placeholder[0].length
                continue
            }
        }
        rewritten += ch
        i += 1
    }
    const sequential = indices.every((n, idx) => n === idx + 1)
    return { rewritten, indices, sequential }
}

// Per-call bind: sequential placeholders pass params through untouched (identity,
// zero alloc); reordered/repeated placeholders are remapped; any out-of-bounds
// index throws instead of silently binding undefined.
export function bindSqliteParams(parsed, params = []) {
    const values = params == null ? [] : params
    const { indices, sequential } = parsed
    for (const n of indices) {
        if (!Number.isInteger(n) || n < 1 || n > values.length) {
            throw new Error(`placeholder $${n} out of range`)
        }
    }
    if (sequential) return values
    return indices.map((n) => values[n - 1])
}

// Marks the async chain of a running SQLite transaction body with a per-run
// token. Plain writes from chains holding the active token (the body itself)
// run on the connection directly; anything else, including a chain that still
// carries a closed transaction's token, queues behind the open transaction.
const sqliteTxContext = new AsyncLocalStorage()

// Connection settings shared with the boot preload (lib/settings-boot.js).
export function pgConnectionConfig(env = process.env) {
    const connectionString = env.DATABASE_URL
    const isLocalDb = /localhost|127\.0\.0\.1|@db:|aiomanager-db/.test(String(connectionString || ''))
    const rejectUnauthorized = String(env.DB_SSL_REJECT_UNAUTHORIZED || 'false').toLowerCase() !== 'false'
    return {
        connectionString,
        isLocalDb,
        rejectUnauthorized,
        ssl: isLocalDb ? false : { rejectUnauthorized },
        connectionTimeoutMillis: parseInt(env.DB_CONNECTION_TIMEOUT, 10) || 10000,
        maxRetries: parseInt(env.DB_MAX_RETRIES, 10) || 5,
    }
}

// Exponential backoff (1 s, 2 s, 4 s, ...) up to maxRetries attempts; throws the last error.
export async function connectWithRetry(attempt, { maxRetries, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), onRetry = () => {} }) {
    let lastError = null
    for (let i = 1; i <= maxRetries; i++) {
        try {
            return await attempt()
        } catch (err) {
            lastError = err
            if (i < maxRetries) {
                const delay = Math.pow(2, i - 1) * 1000
                onRetry(i, maxRetries, err, delay)
                await sleep(delay)
            }
        }
    }
    throw lastError
}

class DB {
    constructor() {
        this.type = process.env.DB_TYPE || 'sqlite'
        this.client = null
        this.pool = null
        this.isHealthy = false
        this._stmtCache = new Map()
        this._sqliteTxOpen = false
        this._sqliteTxToken = null
    }

    _prepare(sql) {
        // Keyed by the original SQL so the $n -> ? rewrite only runs on a miss.
        // The cache holds {stmt, parsed}; stmt is prepared from the rewritten SQL
        // while bindSqliteParams reorders values per call for this statement.
        let entry = this._stmtCache.get(sql)
        if (!entry) {
            const parsed = parseSqlitePlaceholders(sql)
            entry = { stmt: this.client.prepare(parsed.rewritten), parsed }
            this._stmtCache.set(sql, entry)
            if (this._stmtCache.size > SQLITE_STMT_CACHE_MAX) {
                const oldest = this._stmtCache.keys().next().value
                if (oldest !== undefined) this._stmtCache.delete(oldest)
            }
        }
        return entry
    }

    _bind(sql, params = []) {
        const entry = this._prepare(sql)
        return { stmt: entry.stmt, params: bindSqliteParams(entry.parsed, params) }
    }

    async init() {
        if (this.type === 'postgres') {
            if (this.pool) return

            console.log('[Database] Connecting to PostgreSQL...')
            const conn = pgConnectionConfig(process.env)
            const { connectionString, isLocalDb, rejectUnauthorized } = conn
            if (!connectionString) {
                throw new Error('[Database] DATABASE_URL is missing in .env but DB_TYPE is set to postgres')
            }

            if (!isLocalDb && !rejectUnauthorized) {
                console.warn('[Database] PostgreSQL SSL certificate verification is disabled by DB_SSL_REJECT_UNAUTHORIZED=false.')
            }

            // Empty or whitespace means unset; only an explicit 0 disables the guard.
            const idleInTxRaw = process.env.DB_IDLE_IN_TX_TIMEOUT_MS
            const idleInTxTimeout = idleInTxRaw && idleInTxRaw.trim() !== '' ? Number(idleInTxRaw) : NaN
            this.pool = new Pool({
                connectionString,
                ssl: conn.ssl,
                application_name: process.env.DB_APPLICATION_NAME || 'aiomanager',
                max: parseInt(process.env.DB_POOL_SIZE, 10) || 20,
                idleTimeoutMillis: 30000,
                connectionTimeoutMillis: conn.connectionTimeoutMillis,
                // A leaked transaction must not hold a client forever; 0 disables it.
                idle_in_transaction_session_timeout: Number.isFinite(idleInTxTimeout) && idleInTxTimeout >= 0 ? idleInTxTimeout : 60000,
                keepAlive: true,
                // Opt-in only: boot migrations can legitimately run for minutes.
                ...(Number(process.env.DB_STATEMENT_TIMEOUT_MS) > 0
                    ? { statement_timeout: Number(process.env.DB_STATEMENT_TIMEOUT_MS) }
                    : {}),
            })

            this.pool.on('error', (err) => {
                console.error('[Database] Unexpected pool error:', err.message)
                this.isHealthy = false
            })

            const maxRetries = conn.maxRetries
            try {
                await connectWithRetry(async () => {
                    const client = await this.pool.connect()
                    client.release()
                }, {
                    maxRetries,
                    onRetry: (attempt, max, err, delay) => {
                        console.warn(`[Database] Connection attempt ${attempt}/${max} failed: ${err.message}`)
                        console.log(`[Database] Retrying in ${delay / 1000}s...`)
                    },
                })
            } catch (lastError) {
                console.warn(`[Database] Connection attempt ${maxRetries}/${maxRetries} failed: ${lastError?.message}`)
                throw new Error(`[Database] Failed to connect after ${maxRetries} attempts: ${lastError?.message}`)
            }
            this.isHealthy = true
            console.log('[Database] Connected to PostgreSQL.')
            return
        } else {
            console.log('[Database] Using SQLite.')
            const dbPath = process.env.SQLITE_DB_PATH || 'data/aio.db'
            this.client = new Database(dbPath)
            this.dbPath = dbPath
            this.isHealthy = true
        }
    }

    async healthCheck() {
        try {
            if (this.type === 'postgres') {
                if (!this.pool) return false
                const client = await this.pool.connect()
                try {
                    await client.query('SELECT 1')
                    this.isHealthy = true
                    return true
                } finally {
                    client.release()
                }
            } else {
                if (!this.client) return false
                this.client.prepare('SELECT 1').get()
                this.isHealthy = true
                return true
            }
        } catch (err) {
            console.error('[Database] Health check failed:', err.message)
            this.isHealthy = false
            return false
        }
    }

    async query(sql, params = []) {
        if (this.type === 'postgres') {
            const res = await this.pool.query(sql, params)
            return res.rows
        } else {
            // Foreign reads queue behind an open transaction exactly like writes
            // (run/exec below): on the shared connection they would otherwise
            // observe uncommitted state that a rollback erases. The chain holding
            // the active ALS token (the tx body itself, even when it reaches for
            // db.query instead of tx.query) bypasses the queue, so it can never
            // deadlock waiting on its own transaction.
            if (this._sqliteTxOpen && sqliteTxContext.getStore() !== this._sqliteTxToken) {
                const queued = _sqliteTxQueue.then(() => { const bound = this._bind(sql, params); return bound.stmt.all(bound.params) })
                _sqliteTxQueue = queued.catch(() => {})
                return queued
            }
            const bound = this._bind(sql, params)
            return bound.stmt.all(bound.params)
        }
    }

    async get(sql, params = []) {
        if (this.type === 'postgres') {
            const res = await this.pool.query(sql, params)
            return res.rows[0]
        } else {
            if (this._sqliteTxOpen && sqliteTxContext.getStore() !== this._sqliteTxToken) {
                const queued = _sqliteTxQueue.then(() => { const bound = this._bind(sql, params); return bound.stmt.get(bound.params) })
                _sqliteTxQueue = queued.catch(() => {})
                return queued
            }
            const bound = this._bind(sql, params)
            return bound.stmt.get(bound.params)
        }
    }

    async run(sql, params = []) {
        if (this.type === 'postgres') {
            const res = await this.pool.query(sql, params)
            return { changes: res.rowCount }
        } else {
            // One connection is shared by every request: while a transaction body
            // is open, another chain's write would land inside it and be rolled
            // back with it after that chain was already told it succeeded, so it
            // waits for the transaction to close instead. Only the chain holding
            // the active token runs directly; a closed transaction's stale token
            // queues like any other foreign write.
            if (this._sqliteTxOpen && sqliteTxContext.getStore() !== this._sqliteTxToken) {
                const queued = _sqliteTxQueue.then(() => { const bound = this._bind(sql, params); return bound.stmt.run(bound.params) })
                _sqliteTxQueue = queued.catch(() => {})
                const info = await queued
                return { changes: info.changes }
            }
            const boundDirect = this._bind(sql, params)
            const info = boundDirect.stmt.run(boundDirect.params)
            return { changes: info.changes }
        }
    }

    // opts.immediate gives sqlite BEGIN IMMEDIATE (an exclusive write section from the
    // first statement); opts.isolation opens postgres at a raised isolation level, used
    // by the bulk delete confirm with SERIALIZABLE plus a bounded retry.
    async tx(fn, { immediate = false, isolation = null } = {}) {
        if (this.type === 'postgres') {
            const client = await this.pool.connect()
            try {
                await client.query(isolation ? `BEGIN ISOLATION LEVEL ${isolation}` : 'BEGIN')
                const tx = {
                    type: 'postgres',
                    query: (sql, params) => client.query(sql, params).then(r => r.rows),
                    get: (sql, params) => client.query(sql, params).then(r => r.rows[0]),
                    run: (sql, params) => client.query(sql, params).then(r => ({ changes: r.rowCount })),
                    bestEffort: async (work) => {
                        const name = `best_effort_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
                        await client.query(`SAVEPOINT ${name}`)
                        try {
                            const result = await work()
                            await client.query(`RELEASE SAVEPOINT ${name}`)
                            return result
                        } catch (err) {
                            await client.query(`ROLLBACK TO SAVEPOINT ${name}`)
                            await client.query(`RELEASE SAVEPOINT ${name}`).catch(() => {})
                            throw err
                        }
                    },
                }
                const result = await fn(tx)
                await client.query('COMMIT')
                return result
            } catch (err) {
                await client.query('ROLLBACK').catch(() => {})
                throw err
            } finally {
                client.release()
            }
        } else {
            const run = async () => {
                this.client.exec(immediate ? 'BEGIN IMMEDIATE' : 'BEGIN')
                const token = {}
                this._sqliteTxToken = token
                this._sqliteTxOpen = true
                try {
                    const sqliteFns = {
                        type: 'sqlite',
                        query: (sql, params = []) => { const bound = this._bind(sql, params); return bound.stmt.all(bound.params) },
                        get: (sql, params = []) => { const bound = this._bind(sql, params); return bound.stmt.get(bound.params) },
                        run: (sql, params = []) => { const bound = this._bind(sql, params); return { changes: bound.stmt.run(bound.params).changes } },
                        bestEffort: async (work) => work(),
                    }
                    const result = await sqliteTxContext.run(token, () => fn(sqliteFns))
                    this.client.exec('COMMIT')
                    return result
                } catch (err) {
                    try { this.client.exec('ROLLBACK') } catch {}
                    throw err
                } finally {
                    this._sqliteTxOpen = false
                    if (this._sqliteTxToken === token) this._sqliteTxToken = null
                }
            }
            const next = _sqliteTxQueue.then(run, run)
            _sqliteTxQueue = next.catch(() => {})
            return next
        }
    }

    async exec(sql) {
        if (this.type === 'postgres') {
            await this.pool.query(sql)
        } else {
            if (this._sqliteTxOpen && sqliteTxContext.getStore() !== this._sqliteTxToken) {
                const queued = _sqliteTxQueue.then(() => this.client.exec(sql))
                _sqliteTxQueue = queued.catch(() => {})
                await queued
                return
            }
            this.client.exec(sql)
        }
    }

    async pragma(sql) {
        if (this.type === 'sqlite') {
            return this.client.pragma(sql)
        }
        return null
    }

    async close() {
        if (this.type === 'postgres') {
            if (this.pool) {
                await this.pool.end()
                this.pool = null
            }
        } else {
            if (this.client) {
                this.client.close()
                this.client = null
            }
            this._stmtCache.clear()
            this._sqliteTxOpen = false
            this._sqliteTxToken = null
        }
        this.isHealthy = false
    }
}

const db = new DB()
export default db
