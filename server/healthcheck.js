import http from 'node:http'
import { pathToFileURL } from 'node:url'

// Distroless-safe probe: zero dependencies, node:http only. The Docker
// HEALTHCHECK uses exec form (no /bin/sh in distroless) to run this file.
// Exported probeHealth keeps the logic unit-testable without spawning.
export function probeHealth({ host = '127.0.0.1', port = process.env.PORT || 1610, path = '/api/health', timeout = 4000 } = {}) {
    return new Promise((resolve) => {
        let settled = false
        const done = (code) => {
            if (settled) return
            settled = true
            resolve(code)
        }
        let request
        try {
            request = http.request({ host, port: Number(port), path, timeout, method: 'GET' }, (res) => {
                const code = res.statusCode || 0
                res.resume()
                done(code)
            })
        } catch {
            done(0)
            return
        }
        request.on('timeout', () => {
            request.destroy()
            done(0)
        })
        request.on('error', () => done(0))
        request.end()
    })
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
    const code = await probeHealth()
    if (code) console.log(`STATUS: ${code}`)
    process.exit(code === 200 ? 0 : 1)
}
