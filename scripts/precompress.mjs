import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import os from 'node:os'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { fileURLToPath } from 'node:url'

const COMPRESSIBLE = new Set(['.js', '.mjs', '.css', '.html', '.svg', '.json', '.txt', '.xml', '.webmanifest', '.ttf', '.otf', '.wasm'])
const MIN_BYTES = 1024

function writeIfSmaller(file, ext, compressed, originalLength) {
    const out = file + ext
    if (compressed.length < originalLength) fs.writeFileSync(out, compressed)
    else fs.rmSync(out, { force: true })
}

function compressFiles(items) {
    // items: [{ file, quality }] - quality 11 for the boot set, 9 for lazy chunks.
    let rawBytes = 0
    let brBytes = 0
    for (const { file, quality } of items) {
        const original = fs.readFileSync(file)
        const br = zlib.brotliCompressSync(original, {
            params: {
                [zlib.constants.BROTLI_PARAM_QUALITY]: quality,
                [zlib.constants.BROTLI_PARAM_SIZE_HINT]: original.length,
            },
        })
        writeIfSmaller(file, '.br', br, original.length)
        writeIfSmaller(file, '.gz', zlib.gzipSync(original, { level: 9 }), original.length)
        rawBytes += original.length
        brBytes += Math.min(br.length, original.length)
    }
    return { files: items.length, rawBytes, brBytes }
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
        parentPort.postMessage(compressFiles(workerData.items))
    } catch (err) {
        parentPort.postMessage({ error: err && err.message ? err.message : String(err) })
    }
} else {
    const root = path.resolve(process.argv[2] || 'dist')
    const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name)
        return entry.isDirectory() ? walk(full) : [full]
    })

    if (!fs.existsSync(root)) {
        console.error(`precompress: ${root} does not exist`)
        process.exit(1)
    }

    const files = walk(root).filter((file) => COMPRESSIBLE.has(path.extname(file).toLowerCase()) && fs.statSync(file).size >= MIN_BYTES)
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
    const workerCount = Math.max(1, Math.min(os.availableParallelism() || 4, items.length || 1))
    const chunks = Array.from({ length: workerCount }, () => [])
    items.forEach((item, i) => chunks[i % workerCount].push(item))

    const results = await Promise.all(chunks.filter((chunk) => chunk.length > 0).map((chunk) => new Promise((resolve, reject) => {
        const worker = new Worker(fileURLToPath(import.meta.url), { workerData: { items: chunk } })
        worker.once('message', (msg) => {
            worker.terminate().catch(() => {})
            if (msg && msg.error) reject(new Error(msg.error))
            else resolve(msg)
        })
        worker.once('error', reject)
        worker.once('exit', (code) => { if (code !== 0) reject(new Error(`precompress worker exited with code ${code}`)) })
    })))

    const totals = results.reduce((acc, r) => ({ files: acc.files + r.files, rawBytes: acc.rawBytes + r.rawBytes, brBytes: acc.brBytes + r.brBytes }), { files: 0, rawBytes: 0, brBytes: 0 })
    const q11Count = items.filter((item) => item.quality === 11).length
    console.log(`precompress: ${totals.files} files (${q11Count} q11 boot-set, ${items.length - q11Count} q9 lazy), ${totals.rawBytes} -> ${totals.brBytes} bytes (br)`)
}
