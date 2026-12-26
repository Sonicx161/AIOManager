// SQLite smoke files each own an in-memory database, so they run in parallel.
// Postgres smoke shares one database and resets its schema per file, so it stays serial.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const serverDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const files = fs.readdirSync(path.join(serverDir, 'tests'))
    .filter((name) => name.endsWith('.test.js'))
    .sort()
    .map((name) => path.join('tests', name))
const postgres = Boolean(process.env.DATABASE_URL || process.env.TEST_DATABASE_URL)
const args = ['--test', ...(postgres ? ['--test-concurrency=1'] : []), ...files]
const result = spawnSync(process.execPath, args, { cwd: serverDir, stdio: 'inherit', env: process.env })
process.exit(result.status ?? 1)
