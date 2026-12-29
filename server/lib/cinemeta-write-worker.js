import { parentPort, workerData } from 'node:worker_threads'
import Database from 'better-sqlite3'
import { buildRows, writeRowsInTx } from './cinemeta-cache.js'
import { parseSqlitePlaceholders, bindSqliteParams } from '../db.js'

const client = new Database(workerData.dbPath)
client.pragma('busy_timeout = 5000')

// Shared quote-aware $n -> ? remapper from db.js (lazy singleton import opens
// no connection here): prepare the rewritten SQL, bind reordered values per call.
function prepareBound(sql, params = []) {
    const parsed = parseSqlitePlaceholders(sql)
    return { stmt: client.prepare(parsed.rewritten), params: bindSqliteParams(parsed, params) }
}

const runner = {
    query: (sql, params = []) => { const bound = prepareBound(sql, params); return bound.stmt.all(bound.params) },
    get: (sql, params = []) => { const bound = prepareBound(sql, params); return bound.stmt.get(bound.params) },
    run: (sql, params = []) => { const bound = prepareBound(sql, params); return { changes: bound.stmt.run(bound.params).changes } },
}

parentPort.on('message', async ({ id, entries, stamp, rowEstimate, maxRows }) => {
    try {
        const rows = buildRows(entries, stamp)
        if (rows.length === 0) {
            parentPort.postMessage({ id, result: { rows: 0, total: rowEstimate, pruned: 0 } })
            return
        }
        client.exec('BEGIN IMMEDIATE')
        try {
            const outcome = await writeRowsInTx(runner, rows, { rowEstimate, maxRows })
            client.exec('COMMIT')
            parentPort.postMessage({ id, result: { rows: rows.length, ...outcome } })
        } catch (error) {
            try { client.exec('ROLLBACK') } catch { /* connection already rolled back */ }
            throw error
        }
    } catch (error) {
        parentPort.postMessage({ id, error: error.message })
    }
})
