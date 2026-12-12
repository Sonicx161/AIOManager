import { randomUUID } from 'node:crypto'
import db from '../db.js'
import { verifyAuth } from '../auth.js'
import { isReadOnlyReplica } from '../config.js'

export function registerAutopilotSafety(fastify) {
    const path = '/api/autopilot/safety'
    const status = async owner => {
        const row = await db.get('SELECT pause_id FROM autopilot_pauses WHERE sync_user = $1', [owner])
        return { paused: !!row, pauseId: row?.pause_id ?? null }
    }
    fastify.get(path, async (request, reply) => {
        reply.header('Cache-Control', 'no-store')
        const owner = await verifyAuth(request)
        if (!owner) return reply.code(401).send({ error: 'Unauthorized' })
        return status(owner)
    })
    fastify.post(path, { bodyLimit: 1024 }, async (request, reply) => {
        reply.header('Cache-Control', 'no-store')
        const owner = await verifyAuth(request)
        if (!owner) return reply.code(401).send({ error: 'Unauthorized' })
        if (isReadOnlyReplica()) return reply.code(503).send({ error: 'Connect to the primary server to change Autopilot.' })
        const { action, pauseId } = request.body || {}
        if (action === 'pause') {
            // A new stop invalidates any resume confirmation still open on another device.
            await db.run(`INSERT INTO autopilot_pauses (sync_user, pause_id) VALUES ($1, $2)
                ON CONFLICT (sync_user) DO UPDATE SET pause_id = excluded.pause_id`, [owner, randomUUID()])
        } else if (action === 'resume' && typeof pauseId === 'string' && pauseId) {
            const result = await db.run('DELETE FROM autopilot_pauses WHERE sync_user = $1 AND pause_id = $2', [owner, pauseId])
            if (!result.changes) return reply.code(409).send({ error: 'Pause changed. Check status again.' })
        } else {
            return reply.code(400).send({ error: 'Invalid action or missing pause ID.' })
        }
        return status(owner)
    })
}
