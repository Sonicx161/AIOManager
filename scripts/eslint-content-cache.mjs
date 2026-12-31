#!/usr/bin/env node
// Opt-in full ESLint runs backed by a content-hash cache that one worktree
// can seed from another. The default `npm run lint` is unchanged.
//
// Why a seed step exists: ESLint keys cache entries by the absolute file
// path it was given, and each cached result also stores that absolute path.
// A plain copy of a donor cache into another worktree therefore never hits
// (measured: 41s cold, cache doubles). Seeding copies the donor cache into
// this worktree, rewrites the donor root prefix to this root in keys and
// stored file paths, verifies the result, and only then runs ESLint with
// --cache-strategy content. Content entries carry a file hash, so edits are
// detected by hash even when size and mtime are unchanged, and the stored
// config hash still invalidates entries when eslint.config.js changes.
//
// Usage:
//   npm run lint:content:seed
//     Fresh full content-cache run in this worktree. The cache is kept only
//     when the run passes clean, so it can act as a trusted donor.
//   ESLINT_CONTENT_DONOR=/abs/path/to/donor-worktree npm run lint:content
//     If this worktree has no content cache yet, copy and rewrite the donor
//     cache into this worktree (private, writable only here), then lint.
//     With no donor set, lint normally and build the cache from scratch.
//   Delete .eslintcache-content to re-seed from a donor.
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'))
const cacheName = '.eslintcache-content'
const localCache = path.join(root, cacheName)
const mode = process.argv[2]
const extraArgs = process.argv.slice(3)

if (mode !== 'lint' && mode !== 'seed') {
  console.error('Usage: node scripts/eslint-content-cache.mjs lint|seed [extra eslint args]')
  process.exit(2)
}

function eslintBin() {
  const bin = path.join(root, 'node_modules', 'eslint', 'bin', 'eslint.js')
  if (!existsSync(bin)) {
    throw new Error('ESLint is not installed here. Run npm install first.')
  }
  return bin
}

function runEslint() {
  const result = spawnSync(process.execPath, [
    eslintBin(),
    '.',
    '--cache',
    '--cache-strategy', 'content',
    '--cache-location', localCache,
    '--report-unused-disable-directives',
    '--max-warnings', '0',
    ...extraArgs,
  ], { cwd: root, stdio: 'inherit', env: process.env })
  if (result.error) throw result.error
  return result.status ?? 1
}

// flat-cache is ESLint's own cache store. It is not a direct dependency, so
// resolve it through the installed ESLint package instead of the repo root.
// If it cannot be resolved, seeding fails closed rather than guessing at
// the on-disk cache format.
function loadFlatCache() {
  const fromRoot = createRequire(path.join(root, 'package.json'))
  let eslintPkgPath
  try {
    eslintPkgPath = fromRoot.resolve('eslint/package.json')
  } catch {
    throw new Error('ESLint is not installed here. Run npm install first.')
  }
  try {
    return createRequire(eslintPkgPath)('flat-cache')
  } catch {
    throw new Error('Could not resolve the cache library bundled with ESLint. Refusing to seed a donor cache.')
  }
}

function readCache(flatCache, file) {
  return flatCache.createFromFile(file)
}

function validateDonor(flatCache, donorRoot) {
  const donorCache = path.join(donorRoot, cacheName)
  if (!existsSync(donorCache)) {
    throw new Error(
      `No donor cache at ${donorCache}. Run npm run lint:content:seed in the donor worktree first.`,
    )
  }
  let cache
  try {
    cache = readCache(flatCache, donorCache)
  } catch (error) {
    throw new Error(`Donor cache at ${donorCache} could not be read (${error.message}). Refusing to use it.`)
  }
  const keys = cache.keys()
  if (keys.length === 0) throw new Error(`Donor cache at ${donorCache} is empty. Refusing to use it.`)
  const prefix = donorRoot + path.sep
  for (const key of keys) {
    const entry = cache.getKey(key)
    const results = entry?.data?.results
    // Content-strategy entries carry an md5 hash of the file. Metadata
    // strategy entries (the default `npm run lint` cache) have size and
    // mtime but no hash, so this rejects them even under our file name.
    if (!key.startsWith(prefix)) {
      throw new Error(`Donor cache entry ${key} is outside the donor worktree ${donorRoot}. Refusing to use it.`)
    }
    if (typeof entry?.hash !== 'string' || !/^[0-9a-f]{32}$/.test(entry.hash)) {
      throw new Error(`Donor cache entry ${key} has no content hash. It is not a content cache. Refusing to use it.`)
    }
    if (typeof entry?.data?.hashOfConfig !== 'string' || entry.data.hashOfConfig.length === 0) {
      throw new Error(`Donor cache entry ${key} has no config hash. Refusing to use it.`)
    }
    if (results?.filePath !== key) {
      throw new Error(`Donor cache entry ${key} stores a different file path. Refusing to use it.`)
    }
    const clean = results.errorCount === 0 && results.warningCount === 0
      && Array.isArray(results.messages) && results.messages.length === 0
    if (!clean) {
      throw new Error(`Donor cache entry ${key} records lint problems. Only a clean donor run can seed. Refusing to use it.`)
    }
  }
  return { donorCache, count: keys.length }
}

function seedFromDonor(donorDir) {
  const donorRoot = realpathSync(path.resolve(donorDir))
  if (donorRoot === root) {
    throw new Error('ESLINT_CONTENT_DONOR points at this worktree. Delete .eslintcache-content or pick another donor.')
  }
  const flatCache = loadFlatCache()
  const { donorCache, count } = validateDonor(flatCache, donorRoot)

  const tmpCache = `${localCache}.tmp-${process.pid}`
  try {
    copyFileSync(donorCache, tmpCache)
    const cache = readCache(flatCache, tmpCache)
    // createFromFile only sets the load path. Point saves back at the temp
    // file so the donor file is never written.
    cache.cacheId = path.basename(tmpCache)
    cache.cacheDir = path.dirname(tmpCache)
    for (const key of cache.keys()) {
      const entry = cache.getKey(key)
      const nextKey = root + key.slice(donorRoot.length)
      entry.data.results.filePath = nextKey
      cache.removeKey(key)
      cache.setKey(nextKey, entry)
    }
    cache.save(true)

    // Verify the rewritten copy by reloading it before it becomes the
    // live cache: same entry count, every key and stored path under this
    // root, hashes intact.
    const check = readCache(flatCache, tmpCache)
    const checkKeys = check.keys()
    const prefix = root + path.sep
    const ok = checkKeys.length === count && checkKeys.every((key) => {
      const entry = check.getKey(key)
      return key.startsWith(prefix)
        && entry?.data?.results?.filePath === key
        && typeof entry?.hash === 'string' && /^[0-9a-f]{32}$/.test(entry.hash)
    })
    if (!ok) throw new Error('Rewritten donor cache failed verification. Refusing to use it.')
  } catch (error) {
    rmSync(tmpCache, { force: true })
    throw error
  }
  renameSync(tmpCache, localCache)
  console.log(`Seeded ${cacheName} from ${donorCache} (${count} entries, ${statSync(localCache).size} bytes).`)
}

function seedMode() {
  // A donor must come from a fresh, full, clean run in this worktree.
  rmSync(localCache, { force: true })
  const status = runEslint()
  if (status !== 0) {
    rmSync(localCache, { force: true })
    console.error('Seed run did not pass clean, so no donor cache was kept.')
    return status
  }
  if (!existsSync(localCache)) {
    console.error('Seed run passed but wrote no cache. No donor cache was created.')
    return 1
  }
  // Read back the byte count only. Content-ness is proven by the fact that
  // this run used --cache-strategy content to a content-only file name.
  const bytes = statSync(localCache).size
  JSON.parse(readFileSync(localCache, 'utf8'))
  console.log(`Donor cache ready: ${localCache} (${bytes} bytes).`)
  console.log('Other worktrees can seed from this one with ESLINT_CONTENT_DONOR set to this worktree path.')
  return 0
}

function lintMode() {
  if (!existsSync(localCache)) {
    const donorDir = process.env.ESLINT_CONTENT_DONOR
    if (donorDir) seedFromDonor(donorDir)
  }
  return runEslint()
}

try {
  process.exit(mode === 'seed' ? seedMode() : lintMode())
} catch (error) {
  console.error(`eslint-content-cache: ${error.message}`)
  process.exit(2)
}
