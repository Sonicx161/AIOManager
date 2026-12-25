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

function compressFiles(files) {
    let rawBytes = 0
    let brBytes = 0
    for (const file of files) {
        const original = fs.readFileSync(file)
        const br = zlib.brotliCompressSync(original, {
            params: {
                [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
                [zlib.constants.BROTLI_PARAM_SIZE_HINT]: original.length,
            },
        })
        writeIfSmaller(file, '.br', br, original.length)
        writeIfSmaller(file, '.gz', zlib.gzipSync(original, { level: 9 }), original.length)
        rawBytes += original.length
        brBytes += Math.min(br.length, original.length)
    }
    return { files: files.length, rawBytes, brBytes }
}

if (!isMainThread) {
    // Workers run the same sync compression in parallel; output bytes are unchanged.
    try {
        parentPort.postMessage(compressFiles(workerData.files))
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
    const workerCount = Math.max(1, Math.min(os.availableParallelism() || 4, files.length || 1))
    const chunks = Array.from({ length: workerCount }, () => [])
    files.forEach((file, i) => chunks[i % workerCount].push(file))

    const results = await Promise.all(chunks.filter((chunk) => chunk.length > 0).map((chunk) => new Promise((resolve, reject) => {
        const worker = new Worker(fileURLToPath(import.meta.url), { workerData: { files: chunk } })
        worker.once('message', (msg) => {
            worker.terminate().catch(() => {})
            if (msg && msg.error) reject(new Error(msg.error))
            else resolve(msg)
        })
        worker.once('error', reject)
        worker.once('exit', (code) => { if (code !== 0) reject(new Error(`precompress worker exited with code ${code}`)) })
    })))

    const totals = results.reduce((acc, r) => ({ files: acc.files + r.files, rawBytes: acc.rawBytes + r.rawBytes, brBytes: acc.brBytes + r.brBytes }), { files: 0, rawBytes: 0, brBytes: 0 })
    console.log(`precompress: ${totals.files} files, ${totals.rawBytes} -> ${totals.brBytes} bytes (br)`)
}
