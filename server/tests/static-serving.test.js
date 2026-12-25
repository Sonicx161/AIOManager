process.env.ENCRYPTION_KEY = 'test-encryption-key-32bytes-long!!'

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

import { setupTestEnv, cleanupTestEnv } from './helpers.js'
import { registerStaticServing } from '../lib/static-files.js'

let app
let tmpRoot

before(async () => {
    app = await setupTestEnv()
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aioman-static-'))
    fs.mkdirSync(path.join(tmpRoot, 'assets'))
    fs.writeFileSync(path.join(tmpRoot, 'index.html'), '<!DOCTYPE html><html><head><title>AIOManager</title></head><body><div id="root"></div></body></html>')
    fs.writeFileSync(path.join(tmpRoot, 'app.js'), 'console.log("ok")')
    fs.writeFileSync(path.join(tmpRoot, 'assets', 'app-AbCd1234.js'), 'console.log("hashed")')
    fs.writeFileSync(path.join(tmpRoot, 'logo.png'), Buffer.from([0x89, 0x50]))

    await registerStaticServing(app, tmpRoot)
    await app.ready()
})

after(() => {
    cleanupTestEnv()
    fs.rmSync(tmpRoot, { recursive: true, force: true })
})

test('GET / serves the SPA index as HTML with no-cache (production handler)', async () => {
    const res = await app.inject({ method: 'GET', url: '/' })
    assert.equal(res.statusCode, 200, `body: ${res.body.slice(0, 200)}`)
    assert.ok(res.headers['content-type'].includes('text/html'), `content-type: ${res.headers['content-type']}`)
    assert.ok(res.body.includes('<div id="root">'))
    assert.equal(res.headers['cache-control'], 'no-cache')
})

test('hashed build assets are immutable and unhashed assets revalidate', async () => {
    const hashed = await app.inject({ method: 'GET', url: '/assets/app-AbCd1234.js' })
    assert.equal(hashed.statusCode, 200)
    assert.equal(hashed.headers['cache-control'], 'public, max-age=31536000, immutable')

    const plain = await app.inject({ method: 'GET', url: '/app.js' })
    assert.equal(plain.statusCode, 200)
    assert.equal(plain.headers['cache-control'], 'public, max-age=0')
})

test('long-lived root assets get a one-day cache', async () => {
    const res = await app.inject({ method: 'GET', url: '/logo.png' })
    assert.equal(res.statusCode, 200)
    assert.equal(res.headers['cache-control'], 'public, max-age=86400')
})

test('missing build assets 404 instead of falling through to the SPA document', async () => {
    const res = await app.inject({ method: 'GET', url: '/assets/gone-12345678.js' })
    assert.equal(res.statusCode, 404)
    assert.equal(res.headers['cache-control'], 'no-store')
    assert.equal(res.json().error, 'Static asset not found')
})

test('unknown SPA routes fall back to index.html while /api and dashboard 404 as JSON', async () => {
    const spa = await app.inject({ method: 'GET', url: '/accounts' })
    assert.equal(spa.statusCode, 200)
    assert.ok(spa.headers['content-type'].includes('text/html'))
    assert.equal(spa.headers['cache-control'], 'no-cache')

    const api = await app.inject({ method: 'GET', url: '/api/definitely-not-a-route' })
    assert.equal(api.statusCode, 404)
    assert.equal(api.headers['cache-control'], 'private, no-store')
    assert.equal(api.json().error, 'API route GET:/api/definitely-not-a-route not found')

    const dashboard = await app.inject({ method: 'GET', url: '/dashboard' })
    assert.equal(dashboard.statusCode, 404)
    assert.equal(dashboard.headers['cache-control'], 'private, no-store')
})

test('static setHeaders matches the installed @fastify/static callback contract', async () => {
    // @fastify/static 9 passed Node's ServerResponse (setHeader); 10 passes the
    // Fastify reply (header). Calling the wrong API throws on every static file
    // over a real socket while /api/health stays green, so this pins the
    // production registration in lib/static-files.js to the installed major.
    const pkg = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '../node_modules/@fastify/static/package.json'), 'utf8'))
    const major = Number(pkg.version.split('.')[0])
    const source = fs.readFileSync(path.resolve(import.meta.dirname, '../lib/static-files.js'), 'utf8')
    const m = source.match(/setHeaders:\s*\((\w+),\s*\w+\)\s*=>\s*\{[\s\S]*?\n\s*\}/)
    assert.ok(m, 'static setHeaders registration not found in server/lib/static-files.js')
    const [body, param] = m
    if (major >= 10) {
        assert.ok(body.includes(`${param}.header(`), `@fastify/static ${pkg.version} passes a Fastify reply: setHeaders must call ${param}.header()`)
        assert.ok(!body.includes('.setHeader('), `@fastify/static ${pkg.version} passes a Fastify reply: setHeader() does not exist on it`)
    } else {
        assert.ok(body.includes(`${param}.setHeader(`), `@fastify/static ${pkg.version} passes a raw ServerResponse: setHeaders must call ${param}.setHeader()`)
    }
})
