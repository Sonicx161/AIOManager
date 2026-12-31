import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import os from 'node:os'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { fileURLToPath } from 'node:url'
import crypto from 'node:crypto'

const COMPRESSIBLE = new Set(['.js', '.mjs', '.css', '.html', '.svg', '.json', '.txt', '.xml', '.webmanifest', '.ttf', '.otf', '.wasm'])
const MIN_BYTES = 1024
// Bump when compression settings or output logic change; the --reuse
// manifest fingerprint below also covers runtime/zlib and these settings.
const SCRIPT_VERSION = '3'

function sha256Hex(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex')
}

function reuseFingerprint() {
    return sha256Hex(Buffer.from(JSON.stringify({
        scriptVersion: SCRIPT_VERSION,
        node: process.version,
        zlib: process.versions.zlib || '',
        arch: process.arch,
        platform: process.platform,
        gzipLevel: 9,
        minBytes: MIN_BYTES,
        compressible: [...COMPRESSIBLE].sort(),
    })))
}

function sidecarInfo(compressed, originalLength) {
    return compressed.length < originalLength
        ? { present: true, length: compressed.length, sha256: sha256Hex(compressed) }
        : { present: false }
}

function writeIfSmaller(file, ext, compressed, originalLength) {
    const out = file + ext
    if (compressed.length < originalLength) fs.writeFileSync(out, compressed)
    else fs.rmSync(out, { force: true })
}

function compressFiles(items, collectManifest = false) {
    // items: [{ file, quality }] - quality 11 for the boot set, 9 for lazy chunks.
    let rawBytes = 0
    let brBytes = 0
    const entries = collectManifest ? [] : undefined
    for (const { file, quality } of items) {
        const original = fs.readFileSync(file)
        const br = zlib.brotliCompressSync(original, {
            params: {
                [zlib.constants.BROTLI_PARAM_QUALITY]: quality,
                [zlib.constants.BROTLI_PARAM_SIZE_HINT]: original.length,
            },
        })
        writeIfSmaller(file, '.br', br, original.length)
        const gz = zlib.gzipSync(original, { level: 9 })
        writeIfSmaller(file, '.gz', gz, original.length)
        rawBytes += original.length
        brBytes += Math.min(br.length, original.length)
        if (entries) {
            entries.push({
                file: path.resolve(file),
                quality,
                length: original.length,
                sha256: sha256Hex(original),
                br: sidecarInfo(br, original.length),
                gz: sidecarInfo(gz, original.length),
            })
        }
    }
    return { files: items.length, rawBytes, brBytes, entries }
}

// Boot set exactly as scripts/check-boot-budget.mjs derives it from
// dist/index.html (entry script + modulepreloads + css preloads +
// stylesheet links), plus index.html itself, which is also boot-critical
// transfer even though the budget check does not count it.
function bootSetFromHtml(root) {
    const htmlPath = path.join(root, 'index.html')
    if (!fs.existsSync(htmlPath)) return new Set()
    const html = fs.readFileSync(htmlPath, 'utf8')
    const entryScripts = [...html.matchAll(/<script[^>]*\ssrc="([^"]+\.js)"[^>]*>/g)].map((m) => m[1])
    const modulePreloads = [...html.matchAll(/<link[^>]*rel="modulepreload"[^>]*\/?>/g)]
        .map((m) => m[0].match(/href="([^"]+)"/)?.[1])
        .filter(Boolean)
    const cssPreloads = [...html.matchAll(/<link[^>]*rel="preload"[^>]*\/?>/g)]
        .filter((m) => m[0].includes('as="style"'))
        .map((m) => m[0].match(/href="([^"]+)"/)?.[1])
        .filter(Boolean)
    const stylesheetLinks = [...html.matchAll(/<link[^>]*rel="stylesheet"[^>]*\/?>/g)]
        .map((m) => m[0].match(/href="([^"]+)"/)?.[1])
        .filter(Boolean)
    const refs = [...entryScripts, ...modulePreloads, ...cssPreloads, ...stylesheetLinks].filter(Boolean)
    if (refs.length === 0) return new Set()
    const bootSet = new Set(refs.map((f) => path.resolve(root, f.replace(/^\//, ''))))
    bootSet.add(path.resolve(htmlPath))
    return bootSet
}

if (!isMainThread) {
    // Workers run the same sync compression in parallel; output bytes are unchanged.
    try {
        parentPort.postMessage(compressFiles(workerData.items, workerData.collectManifest))
    } catch (err) {
        parentPort.postMessage({ error: err && err.message ? err.message : String(err) })
    }
} else {
    // Default invocation is unchanged. Opt-in --reuse (for repeated calls
    // on a retained dist tree) skips compression only for files whose
    // original content, quality setting, and both existing sidecars all
    // hash-match a private per-worktree manifest in .cache/ (gitignored,
    // outside dist). Nothing is trusted on mtime. This does not speed up
    // a full rebuild, which produces a fresh dist tree.
    const argv = process.argv.slice(2)
    const reuse = argv.includes('--reuse')
    const unknownArgs = argv.filter((arg) => arg.startsWith('--') && arg !== '--reuse')
    const positional = argv.filter((arg) => !arg.startsWith('--'))
    if (unknownArgs.length > 0 || positional.length > 1) {
        console.error('precompress: usage: node scripts/precompress.mjs [dist] [--reuse]')
        process.exit(1)
    }
    const root = path.resolve(positional[0] || 'dist')
    const manifestPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.cache', 'precompress-manifest.json')
    const fingerprint = reuseFingerprint()

    const loadManifest = () => {
        try {
            const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
            if (parsed.version !== 1 || parsed.fingerprint !== fingerprint
                || !parsed.entries || typeof parsed.entries !== 'object' || Array.isArray(parsed.entries)) {
                return {}
            }
            return parsed.entries
        } catch {
            return {}
        }
    }

    const sidecarMatches = (file, ext, expected) => {
        if (!expected || typeof expected !== 'object') return false
        const out = file + ext
        if (expected.present === false) return !fs.existsSync(out)
        if (expected.present !== true || !fs.existsSync(out)) return false
        const buf = fs.readFileSync(out)
        return buf.length === expected.length && sha256Hex(buf) === expected.sha256
    }

    // Returns the manifest entry only when original content hash, quality,
    // and both sidecars (present or intentionally absent) verify exactly.
    const verifiedEntry = (item, manifestEntries) => {
        const entry = manifestEntries[path.resolve(item.file)]
        if (!entry || entry.quality !== item.quality) return null
        const original = fs.readFileSync(item.file)
        if (original.length !== entry.length || sha256Hex(original) !== entry.sha256) return null
        if (!sidecarMatches(item.file, '.br', entry.br) || !sidecarMatches(item.file, '.gz', entry.gz)) return null
        return entry
    }
    const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name)
        return entry.isDirectory() ? walk(full) : [full]
    })

    if (!fs.existsSync(root)) {
        console.error(`precompress: ${root} does not exist`)
        process.exit(1)
    }

    const allFiles = walk(root)
    const files = allFiles.filter((file) => COMPRESSIBLE.has(path.extname(file).toLowerCase()) && fs.statSync(file).size >= MIN_BYTES)
    const bootSet = bootSetFromHtml(root)
    const matchedBootAssets = files.filter((file) => {
        const resolved = path.resolve(file)
        return bootSet.has(resolved) && resolved !== path.resolve(root, 'index.html')
    }).length
    // Guard: never silently q9 the boot set. If index.html yields no boot
    // set (or stale refs matching zero built assets), fall back to q11 for all.
    const fallbackAllQ11 = bootSet.size === 0 || matchedBootAssets === 0
    if (fallbackAllQ11) {
        console.warn('precompress: no boot set parsed from index.html; falling back to brotli q11 for all files')
    }
    const items = files.map((file) => ({
        file,
        quality: fallbackAllQ11 || bootSet.has(path.resolve(file)) ? 11 : 9,
    }))
    let manifestEntries = {}
    let workItems = items
    const reusedEntries = []
    let reusedTotals = { files: 0, rawBytes: 0, brBytes: 0 }
    if (reuse) {
        manifestEntries = loadManifest()
        // A file that shrank below MIN_BYTES drops out of `files`, so its
        // old sidecars would never be recompressed or removed and could
        // still be served for the new smaller content. Remove the .br/.gz
        // siblings of undersize compressible files that are actually
        // present in this retained dist tree. Paths are derived only from
        // the walk of root and checked to stay inside root; manifest paths
        // are never used for deletion. Originals deleted outright are not
        // cleaned up here (that would need manifest-driven deletion);
        // a clean rebuild is required for those.
        const undersizeFiles = allFiles.filter((file) => COMPRESSIBLE.has(path.extname(file).toLowerCase()) && fs.statSync(file).size < MIN_BYTES)
        for (const file of undersizeFiles) {
            for (const ext of ['.br', '.gz']) {
                const sidecar = path.resolve(file + ext)
                const rel = path.relative(root, sidecar)
                if (!rel || rel.startsWith(`..${path.sep}`) || rel === '..' || path.isAbsolute(rel)) continue
                let stat
                try {
                    stat = fs.lstatSync(sidecar)
                } catch {
                    continue
                }
                if (stat.isFile() || stat.isSymbolicLink()) fs.rmSync(sidecar, { force: true })
            }
        }
        workItems = []
        for (const item of items) {
            const entry = verifiedEntry(item, manifestEntries)
            if (entry) {
                reusedEntries.push({ file: path.resolve(item.file), entry })
                reusedTotals.files += 1
                reusedTotals.rawBytes += entry.length
                reusedTotals.brBytes += entry.br.present ? entry.br.length : entry.length
            } else {
                workItems.push(item)
            }
        }
    }
    const workerCount = Math.max(1, Math.min(os.availableParallelism() || 4, workItems.length || 1))
    const chunks = Array.from({ length: workerCount }, () => [])
    workItems.forEach((item, i) => chunks[i % workerCount].push(item))

    const results = await Promise.all(chunks.filter((chunk) => chunk.length > 0).map((chunk) => new Promise((resolve, reject) => {
        const worker = new Worker(fileURLToPath(import.meta.url), { workerData: { items: chunk, collectManifest: reuse } })
        worker.once('message', (msg) => {
            worker.terminate().catch(() => {})
            if (msg && msg.error) reject(new Error(msg.error))
            else resolve(msg)
        })
        worker.once('error', reject)
        worker.once('exit', (code) => { if (code !== 0) reject(new Error(`precompress worker exited with code ${code}`)) })
    })))

    const compressedTotals = results.reduce((acc, r) => ({ files: acc.files + r.files, rawBytes: acc.rawBytes + r.rawBytes, brBytes: acc.brBytes + r.brBytes }), { files: 0, rawBytes: 0, brBytes: 0 })
    const totals = { files: compressedTotals.files + reusedTotals.files, rawBytes: compressedTotals.rawBytes + reusedTotals.rawBytes, brBytes: compressedTotals.brBytes + reusedTotals.brBytes }

    if (reuse) {
        // Bound the manifest to the current run's items only: reused plus
        // newly compressed entries. Entries for files that shrank below
        // MIN_BYTES, were deleted, or belong to another dist tree are
        // dropped instead of being carried forward forever.
        const nextEntries = {}
        for (const { file, entry } of reusedEntries) nextEntries[file] = entry
        for (const r of results) {
            for (const entry of r.entries || []) nextEntries[entry.file] = entry
        }
        try {
            fs.mkdirSync(path.dirname(manifestPath), { recursive: true })
            const tmpPath = `${manifestPath}.tmp-${process.pid}`
            fs.writeFileSync(tmpPath, JSON.stringify({ version: 1, scriptVersion: SCRIPT_VERSION, fingerprint, entries: nextEntries }))
            fs.renameSync(tmpPath, manifestPath)
        } catch (err) {
            console.warn(`precompress: could not write reuse manifest (${err && err.message ? err.message : String(err)}); outputs are still correct`)
        }
    }

    const q11Count = items.filter((item) => item.quality === 11).length
    const reusedNote = reuse ? `, ${reusedTotals.files} reused` : ''
    console.log(`precompress: ${totals.files} files (${q11Count} q11 boot-set, ${items.length - q11Count} q9 lazy), ${totals.rawBytes} -> ${totals.brBytes} bytes (br)${reusedNote}`)
}
