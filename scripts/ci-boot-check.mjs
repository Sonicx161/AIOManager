import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')

const chromeCandidates = [
    process.env.CHROME_BIN,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean)

const chrome = chromeCandidates.find(candidate => existsSync(candidate))
if (!chrome) {
    console.error('boot-check: no Chrome/Chromium found; set CHROME_BIN')
    process.exit(1)
}
if (!existsSync(path.join(root, 'dist', 'index.html'))) {
    console.error('boot-check: dist/index.html missing; run npm run build first')
    process.exit(1)
}

async function findFreePort() {
    return await new Promise((resolve, reject) => {
        const probe = createServer()
        probe.once('error', reject)
        probe.listen(0, '0.0.0.0', () => {
            const free = probe.address().port
            probe.close(error => {
                if (error) reject(error)
                else resolve(free)
            })
        })
    })
}

async function resolveBootPort() {
    const explicit = process.env.BOOT_CHECK_PORT
    if (explicit === undefined || explicit === '') return await findFreePort()
    const trimmed = explicit.trim()
    const parsed = /^[0-9]+$/.test(trimmed) ? Number(trimmed) : NaN
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        console.error(`boot-check: invalid BOOT_CHECK_PORT "${explicit}", expected an integer from 1 to 65535`)
        process.exit(1)
    }
    return parsed
}

const port = await resolveBootPort()
const base = `http://127.0.0.1:${port}`

const HEALTH_REQUEST_TIMEOUT_MS = 10_000

// Stop a child and wait until it has actually exited before callers remove
// any files it may still hold open. Escalates to SIGKILL after the grace
// period if SIGTERM has not ended the child.
async function stopChild(child, timeoutMs = 3000) {
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    await new Promise(resolve => {
        let settled = false
        const done = () => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            resolve()
        }
        const timer = setTimeout(() => {
            try { child.kill('SIGKILL') } catch { /* already gone */ }
        }, timeoutMs)
        child.once('exit', done)
        child.once('close', done)
        try {
            child.kill('SIGTERM')
        } catch {
            done()
        }
    })
}

function removeDirQuietly(dir) {
    if (!dir) return
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* Windows may hold files briefly */ }
}

// Failures throw so the finally block below always tears down both children
// and their temp dirs, on success and on failure alike.
const fail = (message) => { throw new Error(message) }

let dataDir = null
let profile = null
let server = null
let browser = null
let socket = null
let serverErr = ''
let exitCode = 0

async function waitForHealth() {
    // Short polls against the same overall 60s budget (was 120 attempts x 500ms):
    // a refused connection fails fast, so polling tightly only removes sleep
    // quantization between attempts instead of changing the timeout.
    // Each fetch is capped at 10s and at the time remaining before the
    // deadline, so a silent listener can never overrun the 60s budget.
    const deadline = Date.now() + 60_000
    while (Date.now() < deadline) {
        if (server.exitCode !== null) fail(`server exited with code ${server.exitCode}`)
        const remaining = deadline - Date.now()
        if (remaining <= 0) break
        try {
            const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(Math.min(HEALTH_REQUEST_TIMEOUT_MS, remaining)) })
            if (res.ok) return
        } catch { /* not listening yet */ }
        await new Promise(resolve => setTimeout(resolve, 25))
    }
    fail('server never became healthy')
}

try {
dataDir = mkdtempSync(path.join(tmpdir(), 'aiom-boot-'))
server = spawn(process.execPath, ['server/index.js'], {
    cwd: root,
    env: { ...process.env, PORT: String(port), NODE_ENV: 'production', DATA_DIR: dataDir },
    stdio: ['ignore', 'ignore', 'pipe'],
})
server.stderr.on('data', chunk => { serverErr += chunk })

await waitForHealth()

const index = await fetch(`${base}/`)
if (!index.ok) fail(`GET / returned ${index.status}`)
const html = await index.text()
const entry = html.match(/<script[^>]+src="([^"]+\.js)"/)?.[1]
if (!entry) fail('index.html has no entry script')
const asset = await fetch(`${base}${entry}`, { headers: { 'Accept-Encoding': 'br, gzip' } })
if (!asset.ok) fail(`entry chunk ${entry} returned ${asset.status}`)

profile = mkdtempSync(path.join(tmpdir(), 'aiom-boot-chrome-'))
browser = spawn(chrome, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--remote-debugging-port=0',
    // On Linux the default password store prompts through the Secret Service
    // (D-Bus); with no answering keyring that prompt stalls the first
    // navigation for ~40s. Headless CI never needs the OS keyring.
    ...(process.platform === 'linux' ? ['--password-store=basic'] : []),
    `--user-data-dir=${profile}`,
    'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] })
const devtoolsPort = await new Promise((resolve, reject) => {
    let buffer = ''
    const timer = setTimeout(() => reject(new Error('browser did not expose DevTools')), 30_000)
    browser.stderr.on('data', chunk => {
        buffer += chunk
        const match = buffer.match(/DevTools listening on ws:\/\/[^:]+:(\d+)\//)
        if (match) { clearTimeout(timer); resolve(Number(match[1])) }
    })
})

const pages = await (await fetch(`http://127.0.0.1:${devtoolsPort}/json/list`)).json()
const page = pages.find(target => target.type === 'page')
if (!page) fail('no page target in headless browser')

socket = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject })
let nextId = 0
const pending = new Map()
const exceptions = []
socket.onmessage = ({ data }) => {
    const message = JSON.parse(data)
    if (message.id && pending.has(message.id)) {
        pending.get(message.id)(message)
        pending.delete(message.id)
    } else if (message.method === 'Runtime.exceptionThrown') {
        exceptions.push(message.params.exceptionDetails?.exception?.description || message.params.exceptionDetails?.text)
    }
}
const send = (method, params = {}) => new Promise(resolve => {
    const id = ++nextId
    pending.set(id, resolve)
    socket.send(JSON.stringify({ id, method, params }))
})

await send('Runtime.enable')
await send('Page.navigate', { url: `${base}/` })

const probe = `JSON.stringify((() => {
    const rootEl = document.getElementById('root')
    const retry = document.getElementById('aio-boot-retry')
    const bodyText = (document.body?.innerText || '').trim()
    return {
        children: rootEl?.children.length || 0,
        bootError: retry ? (bodyText.slice(0, 300) || 'startup failure screen shown with no text') : null,
        startupLoader: Boolean(rootEl?.querySelector('[role="status"][aria-label="Application startup status"]')),
        text: (rootEl?.innerText || '').trim().length
    }
})())`
let state = { children: 0, bootError: null, startupLoader: false, text: 0 }
// Short polls against the same overall 45s budget (was 90 attempts x 500ms):
// each evaluate round-trips in a few ms once the page is up, so the 500ms
// sleep only added quantization after the app had already rendered.
// A single positive sample is not proof of boot: the startup loader itself
// renders text, and real content can appear transiently before failing.
// Positive means non-loader content, sustained across repeated samples for
// the full stability window. Any non-positive, invalid, or navigated sample
// resets the window, and the check never passes on timeout without it.
const STABILITY_MS = 150
let stableSince = null
let stableSamples = 0
let stable = false
const probeDeadline = Date.now() + 45_000
while (Date.now() < probeDeadline) {
    const result = await send('Runtime.evaluate', { expression: probe, returnByValue: true })
    let parsed = null
    try { parsed = JSON.parse(result.result?.result?.value || '') } catch { /* invalid sample: page navigating */ }
    const valid = Boolean(parsed && !result.error && !result.result?.exceptionDetails
        && typeof parsed.children === 'number' && typeof parsed.text === 'number'
        && typeof parsed.startupLoader === 'boolean'
        && (parsed.bootError === null || typeof parsed.bootError === 'string'))
    if (!valid) {
        stableSince = null
        stableSamples = 0
    } else {
        state = parsed
        if (state.bootError) break
        if (state.children > 0 && state.text > 0 && !state.startupLoader) {
            const now = Date.now()
            if (stableSince === null) stableSince = now
            stableSamples += 1
            if (now - stableSince >= STABILITY_MS && stableSamples >= 3) { stable = true; break }
        } else {
            stableSince = null
            stableSamples = 0
        }
    }
    await new Promise(resolve => setTimeout(resolve, 25))
}
if (state.bootError) fail(`the built app showed its startup failure screen: ${state.bootError.replace(/\s+/g, ' ')}`)
if (!stable) fail(`the built app did not render stable content into #root (children=${state.children}, text=${state.text}, startupLoader=${state.startupLoader})${exceptions.length ? `: ${exceptions[0]}` : ''}`)

console.log(`boot-check: ok (entry ${entry}, ${asset.headers.get('content-encoding') || 'identity'})`)
} catch (error) {
    exitCode = 1
    console.error(`boot-check: ${error.message}`)
    if (serverErr) console.error(serverErr.slice(-4000))
} finally {
    try { socket?.close() } catch { /* already closed */ }
    if (browser) {
        await stopChild(browser)
        removeDirQuietly(profile)
    }
    if (server) {
        await stopChild(server)
        removeDirQuietly(dataDir)
    }
}
process.exit(exitCode)
