// Wire format: raw DEFLATE bytes encoded as standard base64.
import { base64ToBytes, bytesToBase64 } from './base64.ts'

// Large snapshots should not monopolize the main thread. Native streams process
// the same raw format asynchronously; small payloads avoid the stream overhead.
const STREAM_COMPRESSION_THRESHOLD = 128 * 1024
const STREAM_DECOMPRESSION_THRESHOLD = 64 * 1024
// A sync snapshot is megabytes at most; anything far larger is a crafted zip bomb.
export const MAX_DECOMPRESSED_BYTES = 64 * 1024 * 1024
const TOO_LARGE = 'Sync payload is too large to decompress'

function rawCompressionStream(): CompressionStream | null {
    if (typeof CompressionStream === 'undefined') return null
    try { return new CompressionStream('deflate-raw') } catch { return null }
}

function rawDecompressionStream(): DecompressionStream | null {
    if (typeof DecompressionStream === 'undefined') return null
    try { return new DecompressionStream('deflate-raw') } catch { return null }
}

let fflatePromise: Promise<typeof import('fflate')> | null = null
function loadFflate() {
    if (!fflatePromise) fflatePromise = import('fflate')
    return fflatePromise
}

export async function compressSyncPayload(jsonStr: string): Promise<string> {
    const stream = jsonStr.length >= STREAM_COMPRESSION_THRESHOLD ? rawCompressionStream() : null
    if (stream) {
        const compressed = await new Response(new Blob([jsonStr]).stream().pipeThrough(stream)).arrayBuffer()
        return bytesToBase64(new Uint8Array(compressed))
    }
    const { deflateSync, strToU8 } = await loadFflate()
    const bytes = deflateSync(strToU8(jsonStr))
    return bytesToBase64(bytes)
}

async function readBoundedText(body: ReadableStream<Uint8Array> | null): Promise<string> {
    if (!body) throw new Error(TOO_LARGE)
    const reader = body.getReader()
    const decoder = new TextDecoder()
    let total = 0
    let text = ''
    try {
        for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            total += value.byteLength
            if (total > MAX_DECOMPRESSED_BYTES) throw new Error(TOO_LARGE)
            text += decoder.decode(value, { stream: true })
        }
        return text + decoder.decode()
    } finally {
        await reader.cancel().catch(() => undefined)
    }
}

function inflateBounded(bytes: Uint8Array, Inflate: typeof import('fflate').Inflate, strFromU8: typeof import('fflate').strFromU8): string {
    const chunks: Uint8Array[] = []
    let total = 0
    const stream = new Inflate((chunk) => {
        total += chunk.length
        if (total > MAX_DECOMPRESSED_BYTES) throw new Error(TOO_LARGE)
        chunks.push(chunk)
    })
    stream.push(bytes, true)
    const out = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length }
    return strFromU8(out)
}

export async function decompressSyncPayload(base64String: string): Promise<string> {
    const bytes = base64ToBytes(base64String)
    const stream = bytes.length >= STREAM_DECOMPRESSION_THRESHOLD ? rawDecompressionStream() : null
    if (stream) {
        const body = new Response(new Blob([bytes.buffer as ArrayBuffer]).stream().pipeThrough(stream)).body
        return readBoundedText(body)
    }
    const { Inflate, strFromU8 } = await loadFflate()
    return inflateBounded(bytes, Inflate, strFromU8)
}
