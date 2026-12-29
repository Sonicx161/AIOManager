import db from '../db.js'
import { authed } from '../auth.js'
import { assertWritablePrimary } from '../admin/account-state.js'

const HOUSEHOLD_ACCOUNT_ID = '__household__'

// Reject over-length ids on every route instead of slicing on INSERT only:
// a sliced id collides with others sharing the prefix and can never be
// found or deleted by its full id.
const cleanItemId = (v) => typeof v === 'string' && v.length > 0 && v.length <= 128 ? v : null

// Lookup-side validator: legacy rows were stored truncated to 128 chars, so
// DELETE / status lookups accept longer ids and fall back to the 128-char
// prefix. POST /add keeps the 128 cap above, so no new over-length rows appear.
const cleanItemIdLookup = (v) => typeof v === 'string' && v.length > 0 && v.length <= 1024 ? v : null

export function registerWatchlistRoutes(fastify) {
    fastify.post('/api/watchlist/add', {
        bodyLimit: 4096,
        config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    }, authed(async (request, reply, authUser) => {
        assertWritablePrimary()

        const { itemId, type, name, poster, accountId } = request.body || {}
        if (!itemId || typeof itemId !== 'string') {
            reply.status(400); return { error: 'itemId required' }
        }
        const cleanId = cleanItemId(itemId)
        if (!cleanId) {
            reply.status(400); return { error: 'itemId invalid' }
        }

        const effectiveAccountId = accountId || HOUSEHOLD_ACCOUNT_ID
        const cleanType = type === 'series' ? 'series' : 'movie'
        const cleanName = typeof name === 'string' ? name.slice(0, 256) : null
        const cleanPoster = typeof poster === 'string' && poster.startsWith('http') ? poster.slice(0, 1024) : null
        const now = Date.now()

        try {
            await db.run(
                db.type === 'postgres'
                    ? `INSERT INTO watchlist_items (sync_user, account_id, item_id, item_type, item_name, poster, added_at) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (sync_user, account_id, item_id) DO UPDATE SET item_type = EXCLUDED.item_type, item_name = EXCLUDED.item_name, poster = EXCLUDED.poster, added_at = EXCLUDED.added_at`
                    : `INSERT INTO watchlist_items (sync_user, account_id, item_id, item_type, item_name, poster, added_at) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT(sync_user, account_id, item_id) DO UPDATE SET item_type = excluded.item_type, item_name = excluded.item_name, poster = excluded.poster, added_at = excluded.added_at`,
                [authUser, effectiveAccountId, cleanId, cleanType, cleanName, cleanPoster, now]
            )
            return { success: true }
        } catch {
            return { success: false }
        }
    }))

    fastify.delete('/api/watchlist/remove', {
        bodyLimit: 4096,
        config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    }, authed(async (request, reply, authUser) => {
        assertWritablePrimary()

        const { itemId, accountId } = request.body || {}
        const cleanId = cleanItemIdLookup(itemId)
        if (!cleanId) { reply.status(400); return { error: !itemId ? 'itemId required' : 'itemId invalid' } }

        const effectiveAccountId = accountId || HOUSEHOLD_ACCOUNT_ID

        try {
            await db.run(
                'DELETE FROM watchlist_items WHERE sync_user = $1 AND account_id = $2 AND (item_id = $3 OR item_id = substr($3, 1, 128))',
                [authUser, effectiveAccountId, cleanId]
            )
            return { success: true }
        } catch {
            return { success: false }
        }
    }))

    fastify.get('/api/watchlist', {
        config: { rateLimit: { max: 300, timeWindow: '1 minute' } },
    }, authed(async (request, reply, authUser) => {

        const itemId = request.query && request.query.itemId
        if (itemId !== undefined) {
            const cleanLookupId = cleanItemIdLookup(itemId)
            if (!cleanLookupId) { reply.status(400); return { error: 'itemId invalid' } }
            try {
                const rows = await db.query(
                    'SELECT account_id FROM watchlist_items WHERE sync_user = $1 AND (item_id = $2 OR item_id = substr($2, 1, 128))',
                    [authUser, cleanLookupId]
                )
                return { accountIds: [...new Set((rows || []).map(r => r.account_id))] }
            } catch {
                return { accountIds: [] }
            }
        }

        const accountId = (request.query && request.query.accountId) || HOUSEHOLD_ACCOUNT_ID

        try {
            const rows = await db.query(
                `SELECT item_id, item_type, item_name, poster, added_at FROM watchlist_items
                 WHERE sync_user = $1 AND account_id = $2 ORDER BY added_at DESC`,
                [authUser, accountId]
            )
            return { items: (rows || []).map(r => ({
                itemId: r.item_id,
                type: r.item_type,
                name: r.item_name,
                poster: r.poster,
                addedAt: r.added_at,
            })) }
        } catch {
            return { items: [] }
        }
    }))
}
