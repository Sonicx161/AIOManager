import path from 'node:path'
import fastifyStatic from '@fastify/static'
import { isAdminEnabled } from '../admin/config.js'
import { isDashboardSpaPath } from '../admin/paths.js'

export function resolveLogoSource(distPath, staticEnabled, exists, p = path) {
    const distLogo = p.join(distPath, 'logo.png')
    if (staticEnabled && exists(distLogo)) return { kind: 'dist', file: distLogo }
    const publicLogo = p.join(p.dirname(distPath), 'public', 'logo.png')
    if (exists(publicLogo)) return { kind: 'public', file: publicLogo }
    return { kind: 'none', file: null }
}

export function isLongLivedRootAsset(root, filePath, p = path) {
    const parts = p.relative(root, filePath).split(p.sep)
    if (parts[0] === '..' || p.isAbsolute(parts[0])) return false
    return parts[0] === 'fonts' || (parts.length === 1 && /\.(png|svg|ico)$/.test(parts[0]))
}

// Production static serving, shared by main.js and the smoke tests.
export async function registerStaticServing(app, root) {
    await app.register(fastifyStatic, {
        root,
        prefix: '/',
        cacheControl: false,
        preCompressed: true,
        // @fastify/static 10 hands setHeaders the Fastify reply, not Node's
        // ServerResponse; raw res.setHeader throws on every static file.
        setHeaders: (reply, filePath) => {
            const assetPath = filePath.replace(/\.(br|gz)$/, '')
            if (assetPath.endsWith('.html')) reply.header('Cache-Control', 'no-cache')
            // Cache hashed assets permanently; HTML and unhashed files must revalidate.
            else if (/[\\/]assets[\\/][^\\/]*-[A-Za-z0-9_-]{8,}\.[^\\/]+$/.test(assetPath)) reply.header('Cache-Control', 'public, max-age=31536000, immutable')
            else if (isLongLivedRootAsset(root, assetPath)) reply.header('Cache-Control', 'public, max-age=86400')
            else reply.header('Cache-Control', 'public, max-age=0')
        }
    })

    app.setNotFoundHandler((request, reply) => {
        if (request.url.startsWith('/api') || (!isAdminEnabled() && isDashboardSpaPath(request.url))) {
            reply.header('Cache-Control', 'private, no-store')
            reply.status(404)
            return { error: `API route ${request.method}:${request.url} not found` }
        }
        // A missing build asset must never fall through to the SPA document.
        // Returning index.html for an old hashed chunk makes the browser report
        // a misleading module error and gives an intermediary a chance to cache
        // HTML under a JavaScript URL.
        if (request.url.startsWith('/assets/')) {
            reply.header('Cache-Control', 'no-store')
            reply.status(404)
            return { error: 'Static asset not found' }
        }
        reply.header('Cache-Control', 'no-cache')
        return reply.sendFile('index.html')
    })
}
