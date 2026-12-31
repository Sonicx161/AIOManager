import { createHash } from 'node:crypto'
import db from '../db.js'
import { decrypt } from '../crypto.js'
import { encrypt } from '../crypto.js'
import { FALLBACK_KEYS, PRIMARY_KEY } from '../keys.js'
import { getCachedAuth, setCachedAuth, hashAuthPassword, passwordCacheKey } from '../state.js'
import { timingSafeEqual } from '../auth.js'
import { listStremioCredentialedAccountIds, listServerCredentialSummary } from '../lib/stremio-credentials.js'
import { verifySyncPassword, upgradeLegacyPasswordHash } from '../lib/sync-password.js'
import { deleteAccountActivity, tombstonedAccountIds, withAccountWriteLock } from '../lib/account-tombstones.js'
import { ACTIVITY_COUNT_EVENTS, ACTIVITY_COUNT_SNAPSHOTS, adjustActivityCount, readActivityCount } from '../lib/activity-counts.js'
import { assertAccountActive, assertWritablePrimary } from '../admin/account-state.js'
import { kvHeadSource } from '../lib/kv-head.js'
import { chunkList, valuesRows } from '../lib/sql-batch.js'
import { recordDbRead, debugBytesOf, ageMsFromEpoch, isDebugReadsEnabled } from '../lib/debug-read-metrics.js'

async function validateSyncAuth(request, reply) {
    // Account state gate: first statement, ahead of the deviceAuth early return and
    // every password path. No try/catch exists in this helper and none may be added.
    await assertAccountActive(request.deviceAuth?.accountUuid || request.headers['x-sync-user'])
    if (request.deviceAuth?.accountUuid) return request.deviceAuth.accountUuid
    const syncUser = request.headers['x-sync-user']
    const syncPassword = request.headers['x-sync-password']
    if (!syncUser || !syncPassword) {
        reply.status(401)
        return null
    }

    const cachedPw = getCachedAuth(passwordCacheKey(syncUser))
    if (cachedPw && timingSafeEqual(cachedPw, hashAuthPassword(syncPassword))) {
        return syncUser
    }

    const row = await db.get(`SELECT password FROM ${kvHeadSource()} WHERE key = $1`, [syncUser])
    if (!row) {
        reply.status(401)
        return null
    }

    const verified = await verifySyncPassword(syncPassword, row.password)
    let authorized = verified === true
    let upgradedHash = null
    if (verified === null) {
        const decryptedPassword = decrypt(row.password, FALLBACK_KEYS)
        if (decryptedPassword && timingSafeEqual(decryptedPassword, syncPassword)) {
            authorized = true
            upgradedHash = await upgradeLegacyPasswordHash(db, syncUser, syncPassword)
        }
    }
    if (!authorized) {
        reply.status(401)
        return null
    }

    setCachedAuth(passwordCacheKey(syncUser), syncPassword, upgradedHash || row.password)
    return syncUser
}

const EVENT_COLUMNS = 'id, account_id, account_name, item_id, unique_item_id, item_name, item_type, poster, season, episode, video_id, event_type, event_ts, duration, progress, watched, times_watched, is_in_progress, overall_time_watched, metadata'

// Escape a literal LIKE prefix (single regex pass, backslash first by construction):
// `\`, `%`, and `_` become literal under `ESCAPE '\'`.
export function escapeLikePrefix(value) {
    return String(value ?? '').replace(/[\\%_]/g, '\\$&')
}

// Keyset cursor over the exact paging order (event_ts DESC, id DESC). Opaque to
// clients; offset keeps working for older ones.
function encodeActivityCursor(ts, id) {
    return Buffer.from(JSON.stringify({ ts: Number(ts) || 0, id: String(id) }), 'utf8').toString('base64url')
}

function decodeActivityCursor(raw) {
    if (typeof raw !== 'string' || !raw || raw.length > 1024) return null
    try {
        const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
        const ts = Number(parsed?.ts)
        const id = parsed?.id
        if (!Number.isFinite(ts) || typeof id !== 'string' || !id) return null
        return { ts, id }
    } catch {
        return null
    }
}

function readMovieMark(metadata) {
    // JSON keys are never escaped, so a row without "marked" cannot yield a
    // mark: skip the parse for it (up to 5000 rows per listing request).
    if (typeof metadata !== 'string' || !metadata.includes('"marked"')) return undefined
    try {
        const value = JSON.parse(metadata)?.marked
        return typeof value === 'boolean' ? value : undefined
    } catch {
        return undefined
    }
}

// Status responses are memoized very briefly so bursts of idle sessions polling
// status share one set of COUNT scans, and repeat polls 304 off the stored ETag.
const STATUS_MEMO_TTL_MS = 5000
const STATUS_MEMO_MAX_ENTRIES = 500
const statusMemo = new Map()

function buildEventsQuery({ syncUser, accountIdFilter, indexHint = '', since, eventType, fetchLimit, fetchOffset, before }) {
    const params = [syncUser]
    const predicates = []
    if (accountIdFilter) predicates.push(accountIdFilter(params))
    if (since > 0) {
        params.push(since)
        predicates.push(`event_ts >= $${params.length}`)
    }
    if (eventType) {
        params.push(eventType)
        predicates.push(`event_type = $${params.length}`)
    }
    if (before) {
        // Row comparison keeps the predicate indexable on (event_ts, id) and uses
        // each placeholder once (the db layer expands every $n independently).
        params.push(before.ts)
        const tsIdx = params.length
        params.push(before.id)
        predicates.push(`(event_ts, id) < ($${tsIdx}, $${params.length})`)
    }
    params.push(fetchLimit, fetchOffset)
    const where = predicates.length > 0 ? `WHERE sync_user = $1 AND ${predicates.join(' AND ')}` : 'WHERE sync_user = $1'
    return {
        sql: `SELECT ${EVENT_COLUMNS} FROM activity_events ${indexHint} ${where} ORDER BY event_ts DESC, id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
    }
}

export function registerActivityRoutes(fastify, activityEngine) {
    fastify.get('/api/activity/events', {
        config: { rateLimit: { max: 60, timeWindow: '1 minute' } }
    }, async (request, reply) => {
        const syncUser = await validateSyncAuth(request, reply)
        if (!syncUser) return { error: 'Invalid credentials' }

        if (!activityEngine.isEnabled()) {
            return { events: [], hasMore: false, disabled: true }
        }

        const rawLimit = parseInt(request.query.limit || '500', 10)
        const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 5000) : 500
        const rawOffset = parseInt(request.query.offset || '0', 10)
        const offset = Number.isFinite(rawOffset) ? Math.max(rawOffset, 0) : 0
        const since = parseInt(request.query.since || '0', 10)
        const accountId = request.query.accountId
        const eventType = request.query.type
        const beforeTs = parseInt(request.query.before || '', 10)
        const before = decodeActivityCursor(request.query.cursor)
            || (Number.isFinite(beforeTs) && typeof request.query.beforeId === 'string' && request.query.beforeId
                ? { ts: beforeTs, id: request.query.beforeId }
                : null)
        // A keyset cursor already positions the page, so offset is ignored with it.
        const fetchOffset = before ? 0 : offset

        // This db layer expands every $n token to its own bind, so each occurrence
        // carries its own parameter; no predicate may reuse a placeholder index.
        let events = []
        try {
            if (accountId && db.type === 'postgres') {
                // Postgres databases may use ICU or libc locale collations, where
                // ['id::', 'id:;') is not a prefix interval, so it keeps the prefix match.
                const query = buildEventsQuery({
                    syncUser, since, eventType, fetchLimit: limit, fetchOffset, before,
                    accountIdFilter: params => {
                        params.push(accountId)
                        const eqIdx = params.length
                        params.push(`${escapeLikePrefix(accountId)}::`)
                        return `(account_id = $${eqIdx} OR account_id LIKE ($${params.length} || '%') ESCAPE '\\')`
                    },
                })
                events = await db.query(query.sql, query.params)
            } else if (accountId) {
                // SQLite compares TEXT with BINARY collation, where ':' precedes ';', so
                // ['id::', 'id:;') holds exactly the `${accountId}::${connectionId}` rows
                // and both searches stay on idx_activity_events_user_account_ts.
                const fetchLimit = limit + fetchOffset
                const exact = buildEventsQuery({
                    syncUser, since, eventType, fetchLimit, fetchOffset: 0, before,
                    indexHint: 'INDEXED BY idx_activity_events_user_account_ts',
                    accountIdFilter: params => {
                        params.push(accountId)
                        return `account_id = $${params.length}`
                    },
                })
                const scoped = buildEventsQuery({
                    syncUser, since, eventType, fetchLimit, fetchOffset: 0, before,
                    indexHint: 'INDEXED BY idx_activity_events_user_account_ts',
                    accountIdFilter: params => {
                        params.push(`${accountId}::`)
                        const low = params.length
                        params.push(`${accountId}:;`)
                        return `account_id >= $${low} AND account_id < $${params.length}`
                    },
                })
                const [exactRows, scopedRows] = await Promise.all([
                    db.query(exact.sql, exact.params),
                    db.query(scoped.sql, scoped.params),
                ])
                const merged = exactRows.concat(scopedRows)
                merged.sort((x, y) => {
                    const byTs = (Number(y.event_ts) || 0) - (Number(x.event_ts) || 0)
                    if (byTs !== 0) return byTs
                    const xi = String(x.id)
                    const yi = String(y.id)
                    return xi < yi ? 1 : xi > yi ? -1 : 0
                })
                events = merged.slice(fetchOffset, fetchOffset + limit)
            } else {
                // SQLite's planner prefers the timestamp-ordered index for a type
                // filter and scans every workspace event to find a rare type.
                // Hint the type index so the scan is bounded by the type's own
                // rows (SQLite sorts that slice for the id tie-break).
                // PostgreSQL cost-picks the same index on its own.
                const hinted = Boolean(eventType) && db.type === 'sqlite'
                const query = buildEventsQuery({
                    syncUser, since, eventType, fetchLimit: limit, fetchOffset, accountIdFilter: null, before,
                    indexHint: hinted ? 'INDEXED BY idx_activity_events_type' : '',
                })
                try {
                    events = await db.query(query.sql, query.params)
                } catch (queryErr) {
                    // A missing hint index (failed boot DDL) must not turn typed
                    // listings into errors: retry once unhinted, the pre-hint plan.
                    if (!hinted || !String(queryErr?.message || '').toLowerCase().includes('no such index')) throw queryErr
                    const unhinted = buildEventsQuery({
                        syncUser, since, eventType, fetchLimit: limit, fetchOffset, accountIdFilter: null, before,
                    })
                    events = await db.query(unhinted.sql, unhinted.params)
                }
            }
        } catch (dbErr) {
            fastify.log.error({ category: 'Activity' }, `Events query failed: ${dbErr.message}`)
            reply.status(503)
            return { error: 'database_unavailable', events: [], hasMore: false }
        }

        if (isDebugReadsEnabled()) {
            recordDbRead({ table: 'activity_events', op: 'list', rows: events.length, bytes: events.reduce((sum, e) => sum + debugBytesOf(e.metadata) + debugBytesOf(e.item_name) + debugBytesOf(e.poster), 0), ageMs: events.length ? ageMsFromEpoch(Math.min(...events.map(e => Number(e.event_ts) || 0))) : null })
        }
        const hasMore = events.length === limit
        const last = events[events.length - 1]
        return {
            events: events.map(e => ({
                id: e.id,
                accountId: e.account_id,
                accountName: e.account_name,
                itemId: e.item_id,
                uniqueItemId: e.unique_item_id,
                name: e.item_name,
                type: e.item_type,
                poster: e.poster,
                season: e.season,
                episode: e.episode,
                videoId: e.video_id,
                eventType: e.event_type,
                timestamp: e.event_ts,
                duration: e.duration,
                progress: e.progress,
                watched: e.watched,
                timesWatched: e.times_watched,
                marked: readMovieMark(e.metadata),
                isInProgress: e.is_in_progress === 1,
                overallTimeWatched: e.overall_time_watched,
            })),
            hasMore,
            ...(hasMore && last ? { nextCursor: encodeActivityCursor(last.event_ts, last.id) } : {}),
        }
    })

    fastify.get('/api/activity/status', {
        config: { rateLimit: { max: 30, timeWindow: '1 minute' } }
    }, async (request, reply) => {
        const syncUser = await validateSyncAuth(request, reply)
        if (!syncUser) return { error: 'Invalid credentials' }

        if (!activityEngine.isEnabled()) {
            return {
                totalEvents: 0,
                totalSnapshots: 0,
                engineRunning: activityEngine.isRunning(),
                engineEnabled: false,
                engineConfig: activityEngine.getConfig?.()
            }
        }

        const memoed = statusMemo.get(syncUser)
        if (memoed && Date.now() - memoed.at < STATUS_MEMO_TTL_MS) {
            reply.header('ETag', memoed.etag)
            if (request.headers['if-none-match'] === memoed.etag) {
                reply.status(304)
                return reply.send()
            }
            return memoed.payload
        }

        let eventCount = 0
        let snapshotCount = 0
        try {
            eventCount = await readActivityCount(
                syncUser, ACTIVITY_COUNT_EVENTS,
                'SELECT COUNT(*) as count FROM activity_events WHERE sync_user = $1'
            )
            snapshotCount = await readActivityCount(
                syncUser, ACTIVITY_COUNT_SNAPSHOTS,
                'SELECT COUNT(*) as count FROM activity_snapshots WHERE sync_user = $1'
            )
            if (isDebugReadsEnabled()) {
                recordDbRead({ table: 'activity_events', op: 'status-count', rows: 1, bytes: 0 })
                recordDbRead({ table: 'activity_snapshots', op: 'status-count', rows: 1, bytes: 0 })
            }
        } catch (dbErr) {
            statusMemo.delete(syncUser)
            fastify.log.error({ category: 'Activity' }, `Status query failed: ${dbErr.message}`)
            reply.status(503)
            return {
                error: 'database_unavailable',
                totalEvents: 0,
                totalSnapshots: 0,
                engineRunning: activityEngine.isRunning(),
                engineEnabled: activityEngine.isEnabled(),
                engineConfig: activityEngine.getConfig?.()
            }
        }

        const payload = {
            totalEvents: Number(eventCount || 0),
            totalSnapshots: Number(snapshotCount || 0),
            engineRunning: activityEngine.isRunning(),
            engineEnabled: activityEngine.isEnabled(),
            engineConfig: activityEngine.getConfig?.()
        }
        // The ETag hashes the whole serialized body, so any changed field yields a new tag.
        const etag = `"ac-${createHash('sha1').update(JSON.stringify(payload)).digest('base64url')}"`
        if (statusMemo.size >= STATUS_MEMO_MAX_ENTRIES) statusMemo.clear()
        statusMemo.set(syncUser, { at: Date.now(), payload, etag })

        if (request.headers['if-none-match'] === etag) {
            reply.header('ETag', etag)
            reply.status(304)
            return reply.send()
        }
        reply.header('ETag', etag)
        return payload
    })

    fastify.post('/api/activity/trigger', {
        bodyLimit: 1024 * 16,
        config: { rateLimit: { max: 6, timeWindow: '1 minute' } }
    }, async (request, reply) => {
        const syncUser = await validateSyncAuth(request, reply)
        if (!syncUser) return { error: 'Invalid credentials' }
        assertWritablePrimary()

        return activityEngine.triggerScan()
    })

    // Per-event delete fired (fire-and-forget) by clients after dropping the matching local
    // watch events. Owner-scoped by sync_user + event id, idempotent (unknown ids delete
    // nothing). Not gated on activityEngine.isEnabled(): like the credential route, removing
    // rows is data management, not telemetry.
    fastify.delete('/api/activity/events/:eventId', {
        bodyLimit: 1024 * 16,
        config: { rateLimit: { max: 120, timeWindow: '1 minute' } }
    }, async (request, reply) => {
        const syncUser = await validateSyncAuth(request, reply)
        if (!syncUser) return { error: 'Invalid credentials' }
        assertWritablePrimary()

        const eventId = request.params.eventId || ''
        if (!eventId || eventId.length > 512) {
            reply.status(400)
            return { error: 'Invalid event id' }
        }

        try {
            const deleted = await db.tx(async (tx) => {
                const result = await tx.run(
                    'DELETE FROM activity_events WHERE sync_user = $1 AND id = $2',
                    [syncUser, eventId]
                )
                const changes = Math.max(0, Number(result?.changes ?? 0))
                await adjustActivityCount(tx, syncUser, ACTIVITY_COUNT_EVENTS, -changes)
                return changes
            })
            return { deleted }
        } catch (dbErr) {
            fastify.log.error({ category: 'Activity' }, `Event delete failed: ${dbErr.message}`)
            reply.status(503)
            return { error: 'database_unavailable' }
        }
    })

    // Bulk form of the per-event delete, so removing a long series costs a few requests
    // instead of one per episode. Same ownership scoping and idempotence.
    fastify.post('/api/activity/events/delete', {
        config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
        bodyLimit: 1024 * 256
    }, async (request, reply) => {
        const syncUser = await validateSyncAuth(request, reply)
        if (!syncUser) return { error: 'Invalid credentials' }
        assertWritablePrimary()

        const ids = request.body?.ids
        if (!Array.isArray(ids) || ids.length === 0 || ids.length > 500
            || ids.some(id => typeof id !== 'string' || !id || id.length > 512)) {
            reply.status(400)
            return { error: 'Expected { ids: [1-500 event id strings] }' }
        }

        const unique = [...new Set(ids)]
        try {
            const deleted = await db.tx(async (tx) => {
                // Drive the delete from the primary key; the owner predicate stays an exact
                // filter. Without the unary plus SQLite walks every event of the owner.
                const ownerPredicate = db.type === 'postgres' ? 'sync_user = $1' : '+sync_user = $1'
                const result = await tx.run(
                    `DELETE FROM activity_events WHERE ${ownerPredicate} AND id IN (${unique.map((_, i) => `$${i + 2}`).join(',')})`,
                    [syncUser, ...unique]
                )
                const changes = Math.max(0, Number(result?.changes ?? 0))
                await adjustActivityCount(tx, syncUser, ACTIVITY_COUNT_EVENTS, -changes)
                return changes
            })
            return { deleted }
        } catch (dbErr) {
            fastify.log.error({ category: 'Activity' }, `Bulk event delete failed: ${dbErr.message}`)
            reply.status(503)
            return { error: 'database_unavailable' }
        }
    })

    fastify.post('/api/credentials/sync', {
        config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
        bodyLimit: 1024 * 512
    }, async (request, reply) => {
        const syncUser = await validateSyncAuth(request, reply)
        if (!syncUser) return { error: 'Invalid credentials' }
        assertWritablePrimary()

        const { accounts, connections, liveConnectionIds, removedStremioLogins, allAccountIds } = request.body
        if (!Array.isArray(accounts)) {
            reply.status(400)
            return { error: 'Expected { accounts: [...] }' }
        }

        // Not gated on activityEngine.isEnabled(): server_credentials rows are what
        // external Hydra writes use to reach Stremio directly, so persisting them is
        // an identity concern, not activity telemetry. Only the activity-event routes
        // above stay engine-gated.
        //
        // Multiplicity: `accounts` keeps the CANONICAL login in the legacy account-level
        // row (no connection id) - the exact shape every existing server reader pins.
        // `connections` registers SECONDARY logins, one row per connection id. The
        // reported live set drives connection-scoped pruning: unlinking one login prunes
        // exactly its row and its scoped events/snapshots - never a sibling's, never the
        // canonical account-level row or the canonical history.
        // Deleted accounts take no new credential rows; their entries are skipped, not refused.
        const requestedAccountIds = [
            ...accounts.slice(0, 200).map(a => a?.accountId),
            ...(Array.isArray(connections) ? connections : []).slice(0, 400).map(c => c?.accountId),
        ]
        return withAccountWriteLock(syncUser, requestedAccountIds, async (conn) => {
            const deletedIds = await tombstonedAccountIds(syncUser, requestedAccountIds, conn)
            const capped = accounts.slice(0, 200).filter(a => !deletedIds.has(a?.accountId))
            const cappedConnections = (Array.isArray(connections) ? connections : []).slice(0, 400).filter(c => !deletedIds.has(c?.accountId))
            const existingRows = await conn.query(
                'SELECT id, account_id, account_name, auth_key, connection_id, canonical_connection_id, credential_type, connection_generation, sync_user FROM server_credentials WHERE sync_user = $1',
                [syncUser]
            )
            const existingByAccount = new Map()
            for (const row of existingRows) {
                if (!existingByAccount.has(row.account_id)) existingByAccount.set(row.account_id, [])
                existingByAccount.get(row.account_id).push(row)
            }
            const existingById = new Map(existingRows.map(row => [row.id, row]))
            // Per-connection row ids carry no owner component, so ownership must be resolved
            // GLOBALLY: the owner-scoped query above cannot see another owner's row with the
            // same id, and an unchecked upsert would silently steal it.
            const requestedConnIds = cappedConnections
                .map(c => c && c.accountId && c.connectionId ? `stremio:${c.accountId}:${c.connectionId}` : null)
                .filter(Boolean)
            const foreignOwners = new Set()
            if (requestedConnIds.length > 0) {
                const globalRows = await conn.query(
                    `SELECT id, sync_user FROM server_credentials WHERE id IN (${requestedConnIds.map((_, i) => `$${i + 1}`).join(',')})`,
                    requestedConnIds
                )
                for (const row of globalRows) {
                    if (row.sync_user !== syncUser) foreignOwners.add(row.id)
                }
            }
            // The canonical connection id per account (accounts[].connectionId) ; the promoted
            // login whose secondary scope must be adopted into the bare scope on re-point, and
            // whose per-connection row is superseded by the account-level row afterwards.
            const canonicalConnectionByAccount = new Map()
            for (const acc of capped) {
                if (acc?.accountId && acc.connectionId) canonicalConnectionByAccount.set(acc.accountId, acc.connectionId)
            }
            let upserted = 0
            let skipped = 0
            const rejected = []
            // A row id held by another workspace (ids joined with ':' can coincide) is never updated; the entry is reported instead.
            const heldByOtherWorkspace = async (tx, credId) => {
                const row = await tx.get('SELECT sync_user FROM server_credentials WHERE id = $1', [credId])
                return Boolean(row) && row.sync_user !== syncUser
            }
            let pruned = 0
            await conn.tx(async (tx) => {
                const now = Date.now()
                // Upserts are queued and flushed as multi-row statements (one round trip per
                // chunk on Postgres); a chunk that does not fully land is settled row by row.
                const BATCH_ROWS = 100
                const pending = []
                const pendingIds = new Set()
                // Pure credential deletes are queued for owner-scoped chunks: one round trip
                // per chunk on Postgres, same final state as the per-row deletes (ids are unique).
                const pendingDeleteIds = []
                const pendingDeleteSet = new Set()
                const queueCredentialDelete = (credId, countPruned) => {
                    pendingDeleteIds.push(credId)
                    pendingDeleteSet.add(credId)
                    if (countPruned) pruned++
                }
                // Deferred history deletes and count deltas: scopes are removed in
                // owner-scoped chunks and each per-kind total is adjusted once.
                const pendingHistoryScopes = []
                const pendingCounts = new Map()
                const addCountDelta = (kind, delta) => {
                    if (delta) pendingCounts.set(kind, (pendingCounts.get(kind) || 0) + delta)
                }
                const flushHistoryDeletes = async () => {
                    if (pendingHistoryScopes.length === 0) return
                    const scopes = [...new Set(pendingHistoryScopes.splice(0, pendingHistoryScopes.length))]
                    for (const [table, kind] of [['activity_events', ACTIVITY_COUNT_EVENTS], ['activity_snapshots', ACTIVITY_COUNT_SNAPSHOTS]]) {
                        let removed = 0
                        for (const chunk of chunkList(scopes, BATCH_ROWS)) {
                            const inList = chunk.map((_, j) => `$${j + 2}`).join(', ')
                            const result = await tx.run(`DELETE FROM ${table} WHERE sync_user = $1 AND account_id IN (${inList})`, [syncUser, ...chunk])
                            removed += Math.max(0, Number(result?.changes ?? 0))
                        }
                        addCountDelta(kind, -removed)
                    }
                }
                const flushCountDeltas = async () => {
                    if (pendingCounts.size === 0) return
                    const entries = [...pendingCounts]
                    pendingCounts.clear()
                    for (const [kind, delta] of entries) await adjustActivityCount(tx, syncUser, kind, delta)
                }
                // Per-id generation updates are queued and written as one multi-row
                // statement per chunk; the owner and connection-id guard stay per row.
                const pendingGenerations = []
                const pendingGenerationIds = new Set()
                const flushGenerations = async () => {
                    if (pendingGenerations.length === 0) return
                    const rows = pendingGenerations.splice(0, pendingGenerations.length)
                    pendingGenerationIds.clear()
                    // SQLite has no round trip to save and the multi-row CTE costs more
                    // than the plain per-row update, so it keeps the original statement.
                    if (db.type !== 'postgres') {
                        for (const row of rows) {
                            await tx.run(
                                'UPDATE server_credentials SET connection_generation = $1 WHERE id = $2 AND sync_user = $3 AND connection_id = $4',
                                [row.generation, row.credId, syncUser, row.connectionId]
                            )
                        }
                        return
                    }
                    for (const chunk of chunkList(rows, BATCH_ROWS)) {
                        const tuples = chunk.map((_, j) => `(CAST($${j * 3 + 1} AS TEXT), CAST($${j * 3 + 2} AS TEXT), CAST($${j * 3 + 3} AS TEXT))`).join(', ')
                        // One statement per chunk, every placeholder once and in text order
                        // (SQLite binds positionally); the owner and connection-id guard stay per row.
                        await tx.run(
                            `WITH v(id, connection_id, generation) AS (VALUES ${tuples})
                             UPDATE server_credentials
                             SET connection_generation = COALESCE((SELECT v.generation FROM v WHERE v.id = server_credentials.id AND v.connection_id = server_credentials.connection_id), connection_generation)
                             WHERE sync_user = $${chunk.length * 3 + 1} AND id IN (SELECT id FROM v)`,
                            [...chunk.flatMap(row => [row.credId, row.connectionId, row.generation]), syncUser]
                        )
                    }
                }
                const queueGeneration = async (credId, connectionId, generation) => {
                    if (pendingIds.has(credId)) await flushUpserts()
                    if (pendingDeleteSet.has(credId)) await flushCredentialDeletes()
                    if (pendingGenerationIds.has(credId)) await flushGenerations()
                    pendingGenerations.push({ credId, connectionId, generation })
                    pendingGenerationIds.add(credId)
                }
                const flushCredentialDeletes = async () => {
                    if (pendingDeleteIds.length === 0) return
                    const ids = pendingDeleteIds.splice(0, pendingDeleteIds.length)
                    pendingDeleteSet.clear()
                    for (let i = 0; i < ids.length; i += BATCH_ROWS) {
                        const chunk = ids.slice(i, i + BATCH_ROWS)
                        const inList = chunk.map((_, j) => `$${j + 2}`).join(', ')
                        await tx.run(`DELETE FROM server_credentials WHERE sync_user = $1 AND id IN (${inList})`, [syncUser, ...chunk])
                    }
                }
                // Everything deferred must land before a step that reads these tables
                // (account tombstones) and at the end, in the original per-row order.
                const flushDeferred = async () => {
                    await flushHistoryDeletes()
                    await flushCountDeltas()
                    await flushGenerations()
                    await flushCredentialDeletes()
                }
                // The tombstone scope scan reads server_credentials to protect other
                // accounts' history, so queued credential deletes wait for the end.
                const flushBeforeActivityRead = async () => {
                    await flushHistoryDeletes()
                    await flushCountDeltas()
                    await flushGenerations()
                }
                const upsertSql = (kind, values) => {
                    if (kind === 'account') {
                        return db.type === 'postgres'
                            ? `INSERT INTO server_credentials (id, sync_user, account_id, account_name, auth_key, updated_at, canonical_connection_id)
                               VALUES ${values}
                               ON CONFLICT (id) DO UPDATE SET
                                  account_name = EXCLUDED.account_name,
                                  auth_key = EXCLUDED.auth_key,
                                  updated_at = EXCLUDED.updated_at,
                                  canonical_connection_id = EXCLUDED.canonical_connection_id
                               WHERE server_credentials.sync_user = EXCLUDED.sync_user
                                   AND (server_credentials.credential_type IS NULL OR server_credentials.credential_type = 'stremio')`
                            : `INSERT INTO server_credentials (id, sync_user, account_id, account_name, auth_key, updated_at, canonical_connection_id)
                               VALUES ${values}
                               ON CONFLICT (id) DO UPDATE SET
                                  account_name = excluded.account_name,
                                  auth_key = excluded.auth_key,
                                  updated_at = excluded.updated_at,
                                  canonical_connection_id = excluded.canonical_connection_id
                               WHERE sync_user = excluded.sync_user
                                   AND (credential_type IS NULL OR credential_type = 'stremio')`
                    }
                    return db.type === 'postgres'
                        ? `INSERT INTO server_credentials (id, sync_user, account_id, auth_key, connection_id, credential_type, updated_at, connection_generation)
                           VALUES ${values}
                           ON CONFLICT (id) DO UPDATE SET
                              auth_key = EXCLUDED.auth_key,
                              updated_at = EXCLUDED.updated_at,
                              connection_generation = COALESCE(EXCLUDED.connection_generation, server_credentials.connection_generation)
                           WHERE server_credentials.sync_user = EXCLUDED.sync_user
                               AND (server_credentials.credential_type IS NULL OR server_credentials.credential_type = 'stremio')`
                        : `INSERT INTO server_credentials (id, sync_user, account_id, auth_key, connection_id, credential_type, updated_at, connection_generation)
                           VALUES ${values}
                           ON CONFLICT (id) DO UPDATE SET
                              auth_key = excluded.auth_key,
                              updated_at = excluded.updated_at,
                              connection_generation = COALESCE(excluded.connection_generation, connection_generation)
                           WHERE sync_user = excluded.sync_user
                               AND (credential_type IS NULL OR credential_type = 'stremio')`
                }
                const flushUpserts = async () => {
                    const rows = pending.splice(0, pending.length)
                    pendingIds.clear()
                    const runs = []
                    for (const row of rows) {
                        const last = runs[runs.length - 1]
                        if (last && last[0].kind === row.kind) last.push(row)
                        else runs.push([row])
                    }
                    for (const run of runs) {
                        for (const chunk of chunkList(run, BATCH_ROWS)) {
                            const values = valuesRows(chunk.map(row => row.params))
                            // RETURNING tells exactly which rows the owner/type guards let through,
                            // so a blocked row is settled with the same collision check as before.
                            const written = new Set((await tx.query(`${upsertSql(chunk[0].kind, values.sql)} RETURNING id`, values.params) || []).map(row => row.id))
                            for (const row of chunk) {
                                if (written.has(row.id)) { upserted++; continue }
                                if (await heldByOtherWorkspace(tx, row.id)) rejected.push(row.rejection)
                            }
                        }
                    }
                }
                const queueUpsert = async (kind, credId, params, rejection) => {
                    // A repeated id inside one statement is a Postgres error and would reorder
                    // side effects, so the earlier pending row is flushed first.
                    if (pendingIds.has(credId)) await flushUpserts()
                    // A deferred delete for this id would otherwise run after the upsert and
                    // the row would end up deleted, not re-created as in the per-row order.
                    if (pendingDeleteSet.has(credId)) await flushCredentialDeletes()
                    if (pendingGenerationIds.has(credId)) await flushGenerations()
                    pending.push({ kind, id: credId, params, rejection })
                    pendingIds.add(credId)
                }

                for (const acc of capped) {
                    if (!acc.accountId) continue
                    const credId = `${syncUser}:${acc.accountId}`
                    // Deliberately disabled canonical: the account-level credential row goes
                    // (account-level server APIs must stop acting on this login) but the
                    // bare-scope history and snapshots are kept ; re-enabling re-upserts the
                    // key and the retained baselines resume exactly where they left off.
                    if (acc.disabled === true && !acc.authKey) {
                        const existing = existingById.get(credId)
                        if (existing) {
                            if (pendingIds.has(credId)) await flushUpserts()
                            queueCredentialDelete(credId, true)
                        }
                        continue
                    }
                    if (!acc.authKey) continue
                    const accountName = acc.accountName || ''
                    const existing = existingById.get(credId)
                    // This endpoint syncs Stremio activity credentials; it must never
                    // overwrite a native-provider credential row (a Nuvio login with a
                    // sealed custom backend would lose its destination).
                    if (existing && existing.credential_type && existing.credential_type !== 'stremio') {
                        skipped++
                        continue
                    }
                    if (existing) {
                        let existingAuthKey = null
                        try {
                            existingAuthKey = decrypt(existing.auth_key, FALLBACK_KEYS)
                        } catch { /* rewrite unreadable legacy credentials */ }
                        if (existingAuthKey === acc.authKey && (existing.account_name || '') === accountName
                            && (existing.canonical_connection_id || null) === (acc.connectionId || null)) {
                            skipped++
                            continue
                        }
                        // Canonical re-point (deliberate: primary switch or removal-promotion,
                        // never a decrypt race ; key identity must actually change). The durable
                        // owner of the outgoing bare scope is resolved by MATCHING the previous
                        // account-level key against the per-connection rows (a client hint in
                        // supersededConnectionId is only trusted when its row's key agrees), so a
                        // rapid A→B→C before a sync can never misattribute one login's history to
                        // another. Stable-origin moves preserve every historical event id.
                        if (existingAuthKey && existingAuthKey !== acc.authKey) {
                            const perConnectionRows = (existingByAccount.get(acc.accountId) || []).filter(r => r.connection_id && r.credential_type === 'stremio')
                            let prevOwner = existing.canonical_connection_id || null
                            if (!prevOwner && acc.supersededConnectionId) {
                                const hinted = perConnectionRows.find(r => r.connection_id === acc.supersededConnectionId)
                                if (hinted) {
                                    try {
                                        if (decrypt(hinted.auth_key, FALLBACK_KEYS) === existingAuthKey) prevOwner = hinted.connection_id
                                    } catch { /* hint row unreadable: fall through to membership match */ }
                                }
                            }
                            if (!prevOwner && acc.supersededConnectionId) {
                                const hinted = perConnectionRows.find(r => r.connection_id === acc.supersededConnectionId)
                                // Removal-promotion: the demoted login's per-connection row may
                                // already be deleted client-side, so the hint stands when no
                                // COMPETING row owns the previous account-level key ; the client
                                // only records it on a deliberate canonical transition.
                                if (!hinted) prevOwner = acc.supersededConnectionId
                            }
                            if (!prevOwner) {
                                for (const r of perConnectionRows) {
                                    try {
                                        if (decrypt(r.auth_key, FALLBACK_KEYS) === existingAuthKey) { prevOwner = r.connection_id; break }
                                    } catch { /* unreadable candidate: cannot own the bare scope */ }
                                }
                            }
                            const deliberateRepoint = acc.connectionId ? prevOwner !== acc.connectionId : !!acc.supersededConnectionId
                            if (prevOwner && deliberateRepoint) {
                                const demotedScope = `${acc.accountId}::${prevOwner}`
                                // Promoted-login adoption: the new canonical's existing secondary
                                // scope becomes the bare canonical scope (stable-origin move ;
                                // every historical event id is preserved, only the scope changes).
                                const promotedScope = acc.connectionId && acc.connectionId !== prevOwner
                                    ? `${acc.accountId}::${acc.connectionId}`
                                    : null
                                // One statement per table: demotion moves the bare scope out
                                // and adoption moves the promoted scope in, in the original order.
                                for (const table of ['activity_events', 'activity_snapshots']) {
                                    // SQLite keeps the two plain updates: the CTE is only a
                                    // round-trip saving on Postgres and costs more locally.
                                    if (db.type !== 'postgres') {
                                        await tx.run(
                                            `UPDATE ${table} SET account_id = $1 WHERE sync_user = $2 AND account_id = $3`,
                                            [demotedScope, syncUser, acc.accountId]
                                        )
                                        if (promotedScope) {
                                            await tx.run(
                                                `UPDATE ${table} SET account_id = $1 WHERE sync_user = $2 AND account_id = $3`,
                                                [acc.accountId, syncUser, promotedScope]
                                            )
                                        }
                                        continue
                                    }
                                    if (promotedScope) {
                                        // Every placeholder once (SQLite binds positionally):
                                        // the CTE row is read by correlated subqueries.
                                        await tx.run(
                                            `WITH v(bare, demoted, promoted) AS (VALUES (CAST($1 AS TEXT), CAST($2 AS TEXT), CAST($3 AS TEXT)))
                                             UPDATE ${table} SET account_id = CASE
                                                 WHEN account_id = (SELECT bare FROM v) THEN (SELECT demoted FROM v)
                                                 WHEN account_id = (SELECT promoted FROM v) THEN (SELECT bare FROM v)
                                                 ELSE account_id END
                                             WHERE sync_user = $4 AND account_id IN (SELECT bare FROM v UNION ALL SELECT promoted FROM v)`,
                                            [acc.accountId, demotedScope, promotedScope, syncUser]
                                        )
                                    } else {
                                        await tx.run(
                                            `UPDATE ${table} SET account_id = $1 WHERE sync_user = $2 AND account_id = $3`,
                                            [demotedScope, syncUser, acc.accountId]
                                        )
                                    }
                                }
                            }
                        }
                    }
                    const encryptedAuthKey = encrypt(acc.authKey, PRIMARY_KEY)
                    if (pendingDeleteSet.has(credId)) await flushCredentialDeletes()
                    await queueUpsert(
                        'account',
                        credId,
                        [credId, syncUser, acc.accountId, accountName, encryptedAuthKey, now, acc.connectionId || null],
                        { accountId: acc.accountId, ...(acc.connectionId ? { connectionId: acc.connectionId } : {}), reason: 'id-collision' }
                    )
                }
                // Flush at the phase boundary so rejection entries keep the per-row order.
                await flushUpserts()

                for (const conn of cappedConnections) {
                    if (!conn.accountId || !conn.connectionId || !conn.authKey) continue
                    // Ownership: a per-connection row id is globally unique per (account,
                    // connection); another owner's row is never overwritten, and the upsert
                    // itself is owner-guarded so a racing writer cannot steal the id either.
                    const credId = `stremio:${conn.accountId}:${conn.connectionId}`
                    // Incarnation token of the connection (SOL-R1-BETA-04): stamps the row
                    // so a delayed cleanup of a previous same-id incarnation cannot claim it.
                    const generationToken = typeof conn.generation === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(conn.generation.trim()) ? conn.generation.trim() : null
                    if (foreignOwners.has(credId)) {
                        rejected.push({ accountId: conn.accountId, connectionId: conn.connectionId, reason: 'id-collision' })
                        continue
                    }
                    const existing = existingById.get(credId)
                    // Same type guard as the account-level writer: never overwrite a
                    // native-provider credential row from the Stremio activity sync.
                    if (existing && existing.credential_type && existing.credential_type !== 'stremio') {
                        skipped++
                        continue
                    }
                    if (existing) {
                        let existingAuthKey = null
                        try {
                            existingAuthKey = decrypt(existing.auth_key, FALLBACK_KEYS)
                        } catch { /* rewrite unreadable credentials */ }
                        if (existingAuthKey === conn.authKey) {
                            // Same key re-registered by a newer incarnation still adopts
                            // that incarnation's generation; a stale cleanup must not
                            // later claim the row the live login uses.
                            if (generationToken && existing.connection_generation !== generationToken) {
                                await queueGeneration(credId, conn.connectionId, generationToken)
                            }
                            skipped++
                            continue
                        }
                    }
                    const encryptedAuthKey = encrypt(conn.authKey, PRIMARY_KEY)
                    await queueUpsert(
                        'connection',
                        credId,
                        [credId, syncUser, conn.accountId, encryptedAuthKey, conn.connectionId, 'stremio', now, generationToken],
                        { accountId: conn.accountId, connectionId: conn.connectionId, reason: 'id-collision' }
                    )
                }
                await flushUpserts()

                const knownIds = Array.isArray(allAccountIds) && allAccountIds.length > 0
                    ? new Set(allAccountIds)
                    : new Set([
                        ...capped.filter(a => a.accountId).map(a => a.accountId),
                        ...cappedConnections.filter(c => c.accountId).map(c => c.accountId),
                    ])
                // Account-gone deletion is tombstone-gated: allAccountIds only witnesses
                // what the POSTING device holds at this instant (a short list after a
                // restore-mode import, or a browser that has not pulled yet), so absence
                // alone must never delete another device's rows. The tombstone recorded
                // by the explicit account server-state delete is the deletion signal.
                const absentAccountIds = [...existingByAccount.keys()].filter(id => !knownIds.has(id))
                const absentTombstoned = absentAccountIds.length > 0
                    ? await tombstonedAccountIds(syncUser, absentAccountIds, tx)
                    : new Set()
                // Prune live-set: EXISTENCE-based when the client reports it (a paused or
                // vault-unreadable login still exists and must keep its rows/history); older
                // clients fall back to the registerable set.
                const liveReports = Array.isArray(liveConnectionIds) && liveConnectionIds.length > 0 ? liveConnectionIds : cappedConnections
                const liveConnections = new Set(
                    liveReports
                        .filter(c => c && c.accountId && c.connectionId)
                        .map(c => `${c.accountId}\u0000${c.connectionId}`)
                )
                // Deliberately disabled logins: credential row goes, history/snapshots stay.
                const disabledConnections = new Set(
                    (Array.isArray(liveConnectionIds) ? liveConnectionIds : [])
                        .filter(c => c && c.accountId && c.connectionId && c.enabled === false)
                        .map(c => `${c.accountId}\u0000${c.connectionId}`)
                )
                const removedAccounts = new Set((Array.isArray(removedStremioLogins) ? removedStremioLogins : []).filter(a => typeof a === 'string'))
                // A pending offline removal can arrive after another device restored a
                // login. Current membership wins over that stale destructive signal.
                const reportedStremioAccounts = new Set([
                    ...capped.filter(a => a?.accountId && (a.authKey || a.connectionId || a.disabled === true)).map(a => a.accountId),
                    ...cappedConnections.filter(c => c?.accountId && c.connectionId).map(c => c.accountId),
                    ...liveReports.filter(c => c?.accountId && c.connectionId).map(c => c.accountId),
                ])

                for (const [accountId, rows] of existingByAccount.entries()) {
                    if (!knownIds.has(accountId)) {
                        // A deleted account (tombstoned): prune every row and every history
                        // scope it owns (bare + `accountId::connectionId`), exactly like the
                        // legacy contract. Absent-but-live accounts keep everything.
                        if (!absentTombstoned.has(accountId)) continue
                        // One owner-scoped chunked delete for the whole account instead of
                        // a round trip per row; the row set is exactly `rows`.
                        for (const chunk of chunkList(rows.map(row => row.id), BATCH_ROWS)) {
                            const inList = chunk.map((_, j) => `$${j + 2}`).join(', ')
                            await tx.run(`DELETE FROM server_credentials WHERE sync_user = $1 AND id IN (${inList})`, [syncUser, ...chunk])
                        }
                        pruned += rows.length
                        await flushBeforeActivityRead()
                        await deleteAccountActivity(tx, syncUser, accountId, knownIds)
                        continue
                    }
                    // Deliberate last-login removal: the account-level row D the bare-scope
                    // history are pruned on this explicit signal only ; never on a decrypt
                    // failure or a disabled login, which cannot produce it.
                    if (removedAccounts.has(accountId) && !reportedStremioAccounts.has(accountId)) {
                        await tx.run('DELETE FROM server_credentials WHERE sync_user = $1 AND account_id = $2 AND connection_id IS NULL', [syncUser, accountId])
                        pendingHistoryScopes.push(accountId)
                        pruned++
                        continue
                    }
                    const canonicalId = canonicalConnectionByAccount.get(accountId)
                    // Newest-wins cleanup for stremio rows of a LIVE member: legacy per-device
                    // duplicate rows of the same connection are deleted (readers already
                    // dedupe newest-first; this keeps the table honest).
                    const stremioRowsByConnection = new Map()
                    for (const row of rows) {
                        if (!(row.credential_type === 'stremio' || row.credential_type === null)) continue
                        if (!row.connection_id) continue
                        const prev = stremioRowsByConnection.get(row.connection_id)
                        if (!prev || (row.updated_at ?? 0) > (prev.updated_at ?? 0)) stremioRowsByConnection.set(row.connection_id, row)
                    }
                    for (const row of rows) {
                        if (!row.connection_id) continue
                        // Membership/disable/canonical-handover semantics are STREMIO-only:
                        // liveConnectionIds reports stremio secondaries, so touching any other
                        // credential type here would delete Nuvio/RealStream/Hydra rows on every
                        // stremio credentials sync. (Account-deleted above prunes all types,
                        // matching the legacy whole-account contract.)
                        if (!(row.credential_type === 'stremio' || row.credential_type === null)) continue
                        const memberKey = `${accountId}\u0000${row.connection_id}`
                        // Stale duplicate rows of a live connection: superseded by the newest.
                        if (row !== stremioRowsByConnection.get(row.connection_id)) {
                            queueCredentialDelete(row.id, true)
                            continue
                        }
                        // The promoted canonical's old per-connection row is superseded by the
                        // account-level row: drop the duplicate credential, keep the (already
                        // adopted) scope history.
                        if (row.connection_id === canonicalId) {
                            queueCredentialDelete(row.id, false)
                            continue
                        }
                        // Deliberately disabled member: credential row only, history retained.
                        if (disabledConnections.has(memberKey)) {
                            queueCredentialDelete(row.id, false)
                            continue
                        }
                        if (liveConnections.has(memberKey)) continue
                        // Genuine unlink: prune exactly this login's row and its scoped history ;
                        // siblings and the canonical account-level row are untouched.
                        queueCredentialDelete(row.id, false)
                        pendingHistoryScopes.push(`${accountId}::${row.connection_id}`)
                        pruned++
                    }
                }
                await flushDeferred()
            })

            const { invalidateConnectionCache } = await import('../providers/reconciler.js')
            invalidateConnectionCache(syncUser)
            // A rotated or removed credential must not keep an old meta fingerprint.
            activityEngine.invalidateMetaState?.(syncUser, requestedAccountIds)

            // Both summaries are authoritative: the client adopts them as its previous
            // platform set, so omitting one would retrigger a canonical republish.
            return {
                synced: upserted, skipped, pruned, ...(rejected.length > 0 ? { rejected } : {}),
                serverStremioCredentialedAccounts: await listStremioCredentialedAccountIds(syncUser, conn),
                serverCredentialedPlatforms: await listServerCredentialSummary(syncUser, conn),
            }
        })
    })
}
