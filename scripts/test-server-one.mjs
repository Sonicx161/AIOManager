// Run exactly one existing server test file, directly with the Node test runner.
// SQLite only: the full smoke runner handles Postgres, this one does not.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const rootDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const serverDir = path.join(rootDir, 'server')
const usage = 'Usage: npm run test:server:one -- server/tests/<file>.test.js'

const fail = (message) => {
    console.error(message)
    console.error(usage)
    process.exit(2)
}

if (process.env.DATABASE_URL || process.env.TEST_DATABASE_URL) {
    fail('test:server:one is SQLite only: unset DATABASE_URL and TEST_DATABASE_URL (use test:server:smoke for Postgres).')
}
const dbType = (process.env.DB_TYPE || '').trim().toLowerCase()
if (dbType && dbType !== 'sqlite') {
    fail('test:server:one is SQLite only: unset DB_TYPE or set it to sqlite (use test:server:smoke for Postgres).')
}

const args = process.argv.slice(2)
if (args.length !== 1) {
    fail(`Expected exactly one test file, got ${args.length}.`)
}

const match = /^\.\/server\/tests\/([^/\\]+)$/.exec(args[0]) || /^server\/tests\/([^/\\]+)$/.exec(args[0])
if (!match) {
    fail(`Expected a path like server/tests/<file>.test.js, got: ${args[0]}`)
}
const name = match[1]
if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.test\.js$/.test(name) || name.includes('..')) {
    fail(`Invalid test file name: ${name}`)
}

const known = fs.readdirSync(path.join(serverDir, 'tests'))
    .filter((entry) => entry.endsWith('.test.js'))
    .sort()
if (!known.includes(name)) {
    fail(`Unknown server test file: ${name}`)
}

const result = spawnSync(process.execPath, ['--test', path.join('tests', name)], {
    cwd: serverDir,
    stdio: 'inherit',
    env: process.env,
})
if (result.error) {
    console.error(`Failed to start the Node test runner: ${result.error.message}`)
    process.exit(1)
}
process.exit(result.status ?? 1)
