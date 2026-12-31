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
// Repeated smoke runs recompile the same server modules in every test
// process. Point spawned test processes at a shared compile cache unless
// the caller already set NODE_COMPILE_CACHE (an empty value disables it)
// or a coverage run is collecting NODE_V8_COVERAGE. The cache is keyed by
// Node version and source content, so a changed module never runs stale.
const env = { ...process.env }
const [major, minor] = process.versions.node.split('.').map(Number)
const compileCacheSupported = major > 22 || (major === 22 && minor >= 1)
if (compileCacheSupported && !('NODE_COMPILE_CACHE' in env) && !env.NODE_V8_COVERAGE) {
    env.NODE_COMPILE_CACHE = path.join(serverDir, 'node_modules', '.cache', 'node-compile-cache')
}
const result = spawnSync(process.execPath, args, { cwd: serverDir, stdio: 'inherit', env })
process.exit(result.status ?? 1)
