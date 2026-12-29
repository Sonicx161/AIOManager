import { authed } from '../auth.js'
import db from '../db.js'
import { createHash, randomUUID } from 'node:crypto'
import { encrypt, decrypt } from '../crypto.js'
import { sharedSealedPlaintextCache } from '../lib/sealed-plaintext-cache.js'
import { openListText } from '../lib/compressed-seal.js'
import { PRIMARY_KEY, FALLBACK_KEYS } from '../keys.js'
import { isSafeUrlResolved } from '../utils/ssrf.js'
import { applyManagedChainOverlay } from '../autopilot/managed-chain-overlay.js'
import { listStremioCredentialedAccountIds, listServerCredentialSummary, platformCredentialFingerprint } from '../lib/stremio-credentials.js'
import { addonActionUrlKey, addonActionVersion, readCanonicalAddonActions } from '../lib/addon-actions.js'
import { activeCanonicalReview, addonHoldKey, readCanonicalHold, resolveCanonicalPositions } from '../lib/canonical-review.js'
import { mapNuvioLoginError, nuvioDriverFrom } from './nuvio-route-helpers.js'
import { ACCOUNT_DELETED_ERROR, isAccountTombstoned, withAccountWriteLock } from '../lib/account-tombstones.js'
import { assertWritablePrimary, ownerCanWriteOrFail, AuthStateError, StateUnavailableError, ReadOnlyReplicaError } from '../admin/account-state.js'
import { isSessionDevice } from '../lib/session-key.js'

// Shared content-hash-keyed plaintext cache: a warm canonical read reuses the
// decoded list from sync, and workspace deletion evicts this reader's entries too.
const { cachedDecryptSealed } = sharedSealedPlaintextCache

// An authenticated user "owns" an accountId iff they have a stored credential or canonical row for
// it. Used to reject cross-tenant access (the sync/status endpoints take an accountId from the URL,
// which is otherwise unscoped). Unowned -> the caller has nothing to sync/read, so endpoints return
// the empty success shape rather than a 403 (no account-existence oracle, and it can't break a
// first sync, since an account with no stored credentials has nothing for the server to reconcile).
async function accountBelongsTo(accountId, syncUser) {
    if (!accountId || !syncUser) return false
    const cred = await db.get(
        'SELECT 1 AS ok FROM server_credentials WHERE account_id = $1 AND sync_user = $2 LIMIT 1',
        [accountId, syncUser]
    )
    if (cred) return true
    const canon = await db.get(
        'SELECT 1 AS ok FROM account_canonical_addons WHERE account_id = $1 AND sync_user = $2 LIMIT 1',
        [accountId, syncUser]
    )
    return Boolean(canon)
}

const NUVIO_DEFAULT_ORIGIN = 'https://api.nuvio.tv'

function nuvioOrigin(connection) {
    const raw = (connection.credentials?.baseUrl || NUVIO_DEFAULT_ORIGIN).trim()
    try {
        return new URL(raw).origin
    } catch {
        return raw.replace(/\/+$/, '')
    }
}

// Bounded pool for independent origin groups; a group's own writes stay serial.
async function mapConcurrent(items, limit, worker) {
    let next = 0
    const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) {
            const index = next++
            await worker(items[index], index)
        }
    })
    await Promise.all(runners)
}

export function registerProviderRoutes(fastify, reconciler) {
    // Token-issuing routes return live credentials: never let a cache store them, on
    // success or error (onSend also covers parser/rate-limit error replies).
    const TOKEN_ROUTE_URLS = new Set([
        '/api/providers/nuvio/auth',
        '/api/providers/nuvio/signup',
        '/api/providers/nuvio/qr/start',
        '/api/providers/nuvio/qr/exchange',
        '/api/providers/connections/:connectionId/token',
    ])
    fastify.addHook('onSend', async (request, reply) => {
        const routeUrl = request.routeOptions?.url
        if (routeUrl) {
            if (TOKEN_ROUTE_URLS.has(routeUrl)) {
                reply.header('Cache-Control', 'private, no-store')
            }
            return
        }
        // No matched route (e.g. a pre-route error): fall back to the decoded
        // raw path so percent-encoded token routes are still stamped.
        const rawPath = String(request.url || '').split('?')[0]
        let path = rawPath
        try { path = decodeURIComponent(rawPath) } catch { path = rawPath }
        if (/^\/api\/providers\/nuvio\/(auth|signup|qr\/start|qr\/exchange)$/.test(path)
            || /^\/api\/providers\/connections\/[^/]+\/token$/.test(path)) {
            reply.header('Cache-Control', 'private, no-store')
        }
    })
    // Spec F3 (managed-chain blindness): an active automatic rule's chain members
    // are engine-owned. A client-driven reconcile must neither drop them nor
    // re-flag them from the client's local copy: non-chain client changes flow
    // through, chain members are re-derived from the rules' stored state. Rules
    // scope by owner (multi-tenant table) and by connection (born-global rules
    // govern every connection, matching engine.js's cross-platform propagation).
    async function loadManagedChainRules(accountId, authUser, connectionIds) {
        const ids = [...new Set((connectionIds || []).filter(Boolean))]
        const scopeSql = ids.length > 0
            ? `(connection_id IS NULL OR connection_id IN (${ids.map((_, i) => `$${i + 3}`).join(',')}))`
            : 'connection_id IS NULL'
        const rows = await db.query(
            `SELECT id, priority_chain, addon_list, active_url FROM autopilot_rules
             WHERE account_id = $1 AND owner_sync_user = $2 AND is_active = 1 AND is_automatic = 1 AND ${scopeSql}
             ORDER BY id ASC`,
            [accountId, authUser, ...ids]
        )
        const rules = []
        for (const row of rows || []) {
            let chain = null
            let storedList = []
            let activeUrl = null
            try {
                if (row.priority_chain) {
                    const decryptedChain = decrypt(row.priority_chain, FALLBACK_KEYS)
                    if (!decryptedChain) throw new Error('priority_chain blob present but unreadable')
                    chain = JSON.parse(decryptedChain)
                }
                if (row.addon_list) {
                    const decryptedList = openListText(row.addon_list)
                    if (!decryptedList) throw new Error('addon_list blob present but unreadable')
                    const parsed = JSON.parse(decryptedList)
                    if (Array.isArray(parsed)) storedList = parsed
                }
                if (row.active_url) {
                    activeUrl = decrypt(row.active_url, FALLBACK_KEYS)
                    if (!activeUrl) throw new Error('active_url blob present but unreadable')
                }
            } catch (err) {
                // Fail closed: a rule whose state cannot be read cannot have its chain
                // protected, so no unprotected list may be pushed either.
                fastify.log.warn({ category: 'Reconciler' }, `[${accountId}] Automatic rule ${row.id} has unreadable state (${err.message}); skipping the reconcile write for chain protection.`)
                return { rules: null, failClosed: true }
            }
            if (!Array.isArray(chain) || chain.length === 0) {
                fastify.log.warn({ category: 'Reconciler' }, `[${accountId}] Automatic rule ${row.id} has no usable priority chain; skipping the reconcile write for chain protection.`)
                return { rules: null, failClosed: true }
            }
            rules.push({ ruleId: row.id, chain, storedList, activeUrl: activeUrl || chain[0] })
        }
        return { rules, failClosed: false }
    }

    fastify.post('/api/providers/sync/:accountId', {
        bodyLimit: 1024 * 1024 * 16,
        config: { rateLimit: { max: 60, timeWindow: '1 minute' } }
    }, authed(async (request, reply, authUser) => {

        const { accountId } = request.params
        const { primaryConnectionId, connections, addons, allowCollectionShrink } = request.body || {}
        if (Array.isArray(connections) && connections.length > 200) { reply.code(400); return { error: 'Too many connections' } }
        if (Array.isArray(addons) && addons.length > 2000) { reply.code(400); return { error: 'Too many addons' } }

        if (!(await accountBelongsTo(accountId, authUser))) {
            return { synced: true, changes: [], connectionStates: {} }
        }
        assertWritablePrimary()
        // Owner-state write boundary: the reconciler consults this before every
        // platform write (addons and plugins); a refusal surfaces as the mapped
        // 403/503 through the route, never as a silent skip.
        const ownerCanWriteState = () => ownerCanWriteOrFail(authUser)

        try {
            // Credentials are never taken from the caller: the reconciler takes Nuvio
            // destinations and tokens only from the sealed rows, so strip the field the
            // same way the client does before the connection reaches any driver.
            const clientConnections = Array.isArray(connections)
                ? connections.filter(c => c && c.id && c.platform !== 'jellyfin').map(({ credentials: _stripped, ...rest }) => ({ ...rest, accountId, syncUser: authUser }))
                : null
            const resolvedConnections = (clientConnections && clientConnections.length > 0)
                ? clientConnections
                : await reconciler.resolveConnections(accountId, authUser)

            if (!resolvedConnections || resolvedConnections.length === 0) {
                return { synced: true, changes: [], connectionStates: {} }
            }

            // Managed-chain overlay (spec F3). Skipped for empty/absent client
            // lists: today's empty-canonical guard already makes those no-ops, and
            // overlaying chain-only content would replace the platform list with
            // just the active tier, dropping every non-chain platform addon.
            let effectiveAddons = addons
            let overlayBlocked = false
            let overlayChains = []
            if (Array.isArray(addons) && addons.length > 0) {
                const overlay = await loadManagedChainRules(accountId, authUser, resolvedConnections.map(c => c.id))
                if (overlay.failClosed) {
                    overlayBlocked = true
                } else if (overlay.rules.length > 0) {
                    effectiveAddons = applyManagedChainOverlay(addons, overlay.rules)
                    overlayChains = overlay.rules.map(rule => ({ urls: rule.chain, target: rule.activeUrl }))
                }
            }

            const result = overlayBlocked
                ? { changes: [], canonical: [], outcomes: Object.fromEntries(resolvedConnections.map(c => [c.id, { outcome: 'skipped', reason: 'overlay-fail-closed' }])) }
                : await reconciler.reconcileAccount(
                    accountId,
                    primaryConnectionId,
                    resolvedConnections,
                    effectiveAddons,
                    {
                        allowCollectionShrink: allowCollectionShrink === true,
                        canWrite: ownerCanWriteState,
                        ...(overlayChains.length ? { managedChains: overlayChains } : {}),
                    }
                )

            if (result.changes.length > 0) {
                fastify.log.info({ category: 'Reconciler' }, `[${accountId}] Reconciled: ${result.changes.length} changes`)
            }

            // One write per backend origin, independent origins in parallel.
            const nuvioByOrigin = new Map()
            for (const conn of resolvedConnections.filter(c => c.platform === 'nuvio')) {
                const origin = nuvioOrigin(conn)
                const group = nuvioByOrigin.get(origin)
                if (group) group.push(conn)
                else nuvioByOrigin.set(origin, [conn])
            }
            await mapConcurrent([...nuvioByOrigin.values()], 4, async (connections) => {
                for (const conn of connections) {
                    await reconciler.reconcilePlugins(accountId, conn, { canWrite: ownerCanWriteState })
                }
            })

            const states = await reconciler.currentConnectionStates(accountId, authUser)

            return {
                synced: true,
                changes: result.changes,
                connectionStates: states,
                connectionOutcomes: result.outcomes || {}
            }
        } catch (err) {
            if (err instanceof AuthStateError || err instanceof StateUnavailableError || err instanceof ReadOnlyReplicaError) throw err
            fastify.log.error({ category: 'Reconciler' }, `[${accountId}] Sync failed: ${err.message}`)
            reply.code(500)
            return { error: 'Sync failed' }
        }
    }))

    fastify.get('/api/providers/status/:accountId', {
        config: { rateLimit: { max: 60, timeWindow: '1 minute' } }
    }, authed(async (request, reply, authUser) => {

        const { accountId } = request.params
        if (!(await accountBelongsTo(accountId, authUser))) {
            return { connectionStates: {} }
        }
        const states = await reconciler.currentConnectionStates(accountId, authUser)
        return { connectionStates: states }
    }))

    fastify.get('/api/providers/subscribers/:accountId', {
        config: { rateLimit: { max: 60, timeWindow: '1 minute' } }
    }, authed(async (request, reply, authUser) => {

        const { accountId } = request.params
        // Stamps are only written while one app owns the account, but they stay per-app evidence
        // after a second app registers: hiding them on shared accounts mislabels a sender as a pull app.
        const rows = await db.query(
            `SELECT h.name, h.logo, h.created_at, h.last_seen_at, h.last_pull_at, h.last_push_at
             FROM hydra_subscribers h
             WHERE h.account_id = $1 AND h.sync_user = $2
             ORDER BY h.last_seen_at DESC`,
            [accountId, authUser]
        )
        return { subscribers: rows || [] }
    }))

    fastify.delete('/api/providers/subscribers/:accountId', {
        bodyLimit: 1024 * 16,
        config: { rateLimit: { max: 30, timeWindow: '1 minute' } }
    }, authed(async (request, reply, authUser) => {
        assertWritablePrimary()

        const { accountId } = request.params
        const { name } = request.body || {}
        if (!name) { reply.code(400); return { error: 'Missing name' } }

        await db.run(
            'DELETE FROM hydra_subscribers WHERE account_id = $1 AND sync_user = $2 AND name = $3',
            [accountId, authUser, name]
        )
        return { ok: true }
    }))

    // Re-auth from a device that lacks the instance URL must never erase the row's stored
    // self-hosted baseUrl: a baseUrl-less bundle makes every server-side push target api.nuvio.tv.
    async function preserveExistingNuvioBaseUrl(connectionId, credentialValue, accountId, syncUser, conn = db) {
        let incoming = null
        try { incoming = typeof credentialValue === 'string' ? JSON.parse(credentialValue) : credentialValue } catch { return credentialValue }
        if (!incoming || typeof incoming !== 'object' || incoming.baseUrl) return credentialValue
        const existing = await conn.get(
            "SELECT auth_key FROM server_credentials WHERE connection_id = $1 AND credential_type = 'nuvio' AND sync_user = $2 AND account_id = $3 ORDER BY updated_at DESC LIMIT 1",
            [connectionId, syncUser, accountId]
        )
        if (!existing?.auth_key) return credentialValue
        try {
            const bundle = JSON.parse(decrypt(existing.auth_key, FALLBACK_KEYS))
            if (bundle?.baseUrl) {
                incoming.baseUrl = bundle.baseUrl
                if (!incoming.publishableKey && bundle.publishableKey) incoming.publishableKey = bundle.publishableKey
                return JSON.stringify(incoming)
            }
        } catch { }
        return credentialValue
    }

    // A re-sign carries fresh tokens but no enabled flag; it must not silently re-enable
    // a connection the user turned off.
    async function preserveExistingDisabled(connectionId, credentialValue, accountId, syncUser, type, conn = db) {
        let incoming = null
        try { incoming = typeof credentialValue === 'string' ? JSON.parse(credentialValue) : credentialValue } catch { return credentialValue }
        if (!incoming || typeof incoming !== 'object' || typeof incoming.enabled === 'boolean') return credentialValue
        const existing = await conn.get(
            'SELECT auth_key FROM server_credentials WHERE connection_id = $1 AND credential_type = $2 AND sync_user = $3 AND account_id = $4 ORDER BY updated_at DESC LIMIT 1',
            [connectionId, type, syncUser, accountId]
        )
        if (!existing?.auth_key) return credentialValue
        try {
            const stored = JSON.parse(decrypt(existing.auth_key, FALLBACK_KEYS))
            if (typeof stored?.enabled === 'boolean') {
                return JSON.stringify({
                    ...incoming,
                    enabled: stored.enabled,
                    ...(Number.isFinite(stored.enabledRev) ? { enabledRev: stored.enabledRev } : {}),
                })
            }
        } catch { }
        return credentialValue
    }

    // Merge-only: sets the enabled flag inside the sealed bundle and keeps the server's
    // rotated tokens. Compare-and-set on auth_key so a concurrent token refresh is never lost.
    // Ordering is a server-owned revision: an explicit toggle carries the revision the caller
    // last saw and is refused (409, current state returned) when another toggle already moved
    // it. Bundles without a revision - anything stored by an older build - read as revision 0,
    // so no client clock, however far in the future, can ever block a toggle. A migration only
    // fills a flag that was never stored and never touches the revision.
    async function setNativeCredentialEnabled(conn, syncUser, accountId, connectionId, type, enabled, { knownRev = null, migrate = false } = {}) {
        let updated = 0
        for (let attempt = 0; attempt < 3; attempt++) {
            const rows = await conn.query(
                'SELECT id, auth_key FROM server_credentials WHERE connection_id = $1 AND credential_type = $2 AND sync_user = $3 AND account_id = $4',
                [connectionId, type, syncUser, accountId]
            )
            let readable = 0
            let conflicts = 0
            let current = null
            let currentRev = null
            let revConflict = null
            for (const row of rows || []) {
                if (!row.auth_key) continue
                let bundle
                try { bundle = JSON.parse(decrypt(row.auth_key, FALLBACK_KEYS)) } catch { continue }
                if (!bundle || typeof bundle !== 'object') continue
                readable++
                const rev = Number(bundle.enabledRev) || 0
                if (migrate) {
                    if (typeof bundle.enabled === 'boolean') {
                        if (current === null) { current = bundle.enabled !== false; currentRev = rev }
                        continue
                    }
                } else if (knownRev !== null && rev !== knownRev) {
                    if (!revConflict) revConflict = { enabled: bundle.enabled !== false, enabledRev: rev }
                    continue
                }
                const next = { ...bundle, enabled }
                if (!migrate) next.enabledRev = rev + 1
                const result = await conn.run(
                    'UPDATE server_credentials SET auth_key = $1, updated_at = $2 WHERE id = $3 AND sync_user = $4 AND account_id = $5 AND auth_key = $6',
                    [encrypt(JSON.stringify(next), PRIMARY_KEY), Date.now(), row.id, syncUser, accountId, row.auth_key]
                )
                if (result?.changes || result?.rowCount) { updated++; current = enabled; currentRev = rev + 1 }
                else conflicts++
            }
            if (!readable) return { status: 'missing', updated }
            if (revConflict) return { status: 'revision', updated, enabled: revConflict.enabled, enabledRev: revConflict.enabledRev }
            if (!conflicts) {
                if (updated) {
                    const { invalidateConnectionCache } = await import('../providers/reconciler.js')
                    invalidateConnectionCache(syncUser)
                }
                return { status: 'ok', updated, enabled: current, enabledRev: currentRev }
            }
        }
        if (updated) {
            const { invalidateConnectionCache } = await import('../providers/reconciler.js')
            invalidateConnectionCache(syncUser)
        }
        return { status: 'conflict', updated }
    }

    fastify.post('/api/providers/connections/:connectionId/credentials', {
        bodyLimit: 1024 * 64,
        config: { rateLimit: { max: 30, timeWindow: '1 minute' } }
    }, authed(async (request, reply, authUser) => {
        assertWritablePrimary()

        const { connectionId } = request.params
        const { accountId, credential, credentialType, connectionGeneration, createOnly, setEnabled, knownRev, migrate } = request.body || {}
        if (typeof setEnabled === 'boolean') {
            if (!accountId || credentialType !== 'nuvio') {
                reply.code(400); return { error: 'Missing accountId or unsupported credential type' }
            }
            return withAccountWriteLock(authUser, [accountId], async (conn) => {
                if (await isAccountTombstoned(authUser, accountId, conn)) { reply.code(409); return { error: ACCOUNT_DELETED_ERROR } }
                // The revision the caller last saw; absent means the caller has none yet.
                const expected = Number.isFinite(knownRev) && knownRev >= 0 ? Math.floor(knownRev) : null
                const result = await setNativeCredentialEnabled(conn, authUser, accountId, connectionId, credentialType, setEnabled, { knownRev: expected, migrate: migrate === true })
                if (result.status === 'missing') { reply.code(404); return { error: 'Connection credential not found' } }
                if (result.status === 'revision') { reply.code(409); return { error: 'This connection was changed from another device. Showing its current state.', enabled: result.enabled, enabledRev: result.enabledRev } }
                if (result.status === 'conflict') { reply.code(409); return { error: 'Connection was updated by another operation. Please retry.' } }
                return { ok: true, updated: result.updated, enabled: result.enabled, enabledRev: result.enabledRev }
            })
        }
        if (!accountId || !credential) { reply.code(400); return { error: 'Missing accountId or credential' } }
        // Incarnation token of the connection (SOL-R1-BETA-04): stamps the row so a
        // delayed cleanup of a previous same-id incarnation cannot claim it.
        const generationToken = typeof connectionGeneration === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(connectionGeneration.trim()) ? connectionGeneration.trim() : null
        return withAccountWriteLock(authUser, [accountId], async (conn) => {
            if (await isAccountTombstoned(authUser, accountId, conn)) { reply.code(409); return { error: ACCOUNT_DELETED_ERROR } }

            // 'stremio' registers a SECONDARY login's raw auth key as a per-connection row
            // (`stremio:${accountId}:${connectionId}`) ; the same id shape /api/credentials/sync
            // writes, one row per login, never collapsing and never touching the canonical
            // account-level row (the canonical login keeps the legacy account-level shape).
            if (credentialType != null && !['nuvio', 'hydra', 'stremio'].includes(credentialType)) {
                reply.code(400); return { error: 'Unsupported credential type' }
            }

            let credObj = null
            if (typeof credential === 'object') credObj = credential
            else if (typeof credential === 'string') { try { credObj = JSON.parse(credential) } catch { } }
            if (credObj && typeof credObj === 'object' && credObj.baseUrl && !(await isSafeUrlResolved(credObj.baseUrl))) {
                reply.code(400); return { error: 'Invalid or unsafe baseUrl' }
            }

            const type = credentialType || 'hydra'
            let credentialValue = typeof credential === 'object' ? JSON.stringify(credential) : credential
            if (type === 'nuvio') {
                credentialValue = await preserveExistingNuvioBaseUrl(connectionId, credentialValue, accountId, authUser, conn)
            }
            if (type === 'nuvio') {
                credentialValue = await preserveExistingDisabled(connectionId, credentialValue, accountId, authUser, type, conn)
            }
            const encrypted = encrypt(credentialValue, PRIMARY_KEY)
            const id = `${type}:${accountId}:${connectionId}`

            const existing = await conn.get('SELECT sync_user FROM server_credentials WHERE id = $1', [id])
            if (existing && existing.sync_user !== authUser) {
                reply.code(403); return { error: 'Forbidden' }
            }

            // The server is the single owner of the rotating session (nuvio: refresh
            // token); a device copy is written once at sign-in
            // and never updated, so after any rotation it is revoked at the provider. The
            // self-heal (createOnly) restores a MISSING row, which is what its 404 means:
            // it never touches an existing one. Sign-ins and re-signs overwrite as before.
            const insertOnly = createOnly === true && type === 'nuvio'
            if (insertOnly) {
                const existingRow = await conn.get(
                    'SELECT 1 AS ok FROM server_credentials WHERE connection_id = $1 AND credential_type = $2 AND sync_user = $3 AND account_id = $4 LIMIT 1',
                    [connectionId, type, authUser, accountId]
                )
                if (existingRow) return { ok: true }
            }

            let written
            if (insertOnly) {
                written = await conn.run(`
                    INSERT INTO server_credentials (id, sync_user, account_id, auth_key, connection_id, credential_type, updated_at, connection_generation)
                    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                    ON CONFLICT (id) DO NOTHING
                `, [id, authUser, accountId, encrypted, connectionId, type, Date.now(), generationToken])
            } else if (db.type === 'postgres') {
                written = await conn.run(`
                    INSERT INTO server_credentials (id, sync_user, account_id, auth_key, connection_id, credential_type, updated_at, connection_generation)
                    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                    ON CONFLICT (id) DO UPDATE SET auth_key = $4, credential_type = $6, updated_at = $7,
                        connection_generation = COALESCE($8, server_credentials.connection_generation)
                    WHERE server_credentials.sync_user = EXCLUDED.sync_user
                `, [id, authUser, accountId, encrypted, connectionId, type, Date.now(), generationToken])
            } else {
                // R2-07: COALESCE keeps a legacy (generationless) write from downgrading a
                // known stamp; INSERT OR REPLACE cannot reference the existing row, so this
                // branch uses the same upsert shape as postgres (excluded.* avoids reusing
                // positional parameters under the sqlite placeholder expansion).
                written = await conn.run(`
                    INSERT INTO server_credentials (id, sync_user, account_id, auth_key, connection_id, credential_type, updated_at, connection_generation)
                    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                    ON CONFLICT (id) DO UPDATE SET auth_key = excluded.auth_key, credential_type = excluded.credential_type, updated_at = excluded.updated_at,
                        connection_generation = COALESCE(excluded.connection_generation, connection_generation)
                    WHERE sync_user = excluded.sync_user
                `, [id, authUser, accountId, encrypted, connectionId, type, Date.now(), generationToken])
            }
            if (!written?.changes) {
                const holder = await conn.get('SELECT sync_user FROM server_credentials WHERE id = $1', [id])
                if (holder && holder.sync_user !== authUser) {
                    reply.code(409); return { error: 'This connection id is already used by another workspace; it was not saved.' }
                }
            }
            const { invalidateConnectionCache } = await import('../providers/reconciler.js')
            invalidateConnectionCache(authUser)

            return { ok: true }
        })
    }))

    fastify.delete('/api/providers/connections/:connectionId/credentials', {
        bodyLimit: 1024 * 16,
        config: { rateLimit: { max: 30, timeWindow: '1 minute' } }
    }, authed(async (request, reply, authUser) => {
        assertWritablePrimary()

        const { connectionId } = request.params
        await db.run(
            'DELETE FROM server_credentials WHERE connection_id = $1 AND sync_user = $2',
            [connectionId, authUser]
        )
        const { invalidateConnectionCache } = await import('../providers/reconciler.js')
        invalidateConnectionCache(authUser)
        return { ok: true }
    }))

    // Vends a fresh Nuvio access token to the client. The server is the single owner of the
    // rotating refresh token (refreshNuvioToken is single-flighted), so client push + failover
    // never double-rotate it. rejectedTokenHash (sha256 hex of a token the platform rejected)
    // forces one renewal of that stored token per cooldown; repeats inside the cooldown get
    // a 401 re-authenticate instead of the rejected token.
    fastify.post('/api/providers/connections/:connectionId/token', {
        bodyLimit: 1024 * 16,
        config: { rateLimit: { max: 60, timeWindow: '1 minute' } }
    }, authed(async (request, reply, authUser) => {
        assertWritablePrimary()

        const { connectionId } = request.params
        const { accountId, platform, rejectedTokenHash } = request.body || {}
        if (!accountId || platform !== 'nuvio') { reply.code(400); return { error: 'Missing accountId or unsupported platform' } }
        const refreshOptions = typeof rejectedTokenHash === 'string' ? { rejectedTokenHash } : {}

        if (platform === 'nuvio') {
            try {
                const owned = await db.get(
                    "SELECT 1 FROM server_credentials WHERE connection_id = $1 AND sync_user = $2 AND credential_type = 'nuvio' LIMIT 1",
                    [connectionId, authUser]
                )
                if (!owned) { reply.code(404); return { error: 'Connection not found' } }

                // A caller-supplied baseUrl is deliberately not accepted here: it must never
                // move existing stored tokens to another backend. Establishing a custom
                // backend happens at sign-in/registration, which seals tokens for it.
                const { refreshNuvioToken } = await import('../providers/token-refresh.js')
                const bundle = await refreshNuvioToken(connectionId, accountId, authUser, refreshOptions)
                if (!bundle?.accessToken) { reply.code(401); return { error: 'Nuvio session expired, re-authenticate' } }
                return { accessToken: bundle.accessToken, expiresAt: bundle.expiresAt, profileId: bundle.profileId ?? null }
            } catch (err) {
                if (err.isAuthError || err._authExpired) { reply.code(401); return { error: 'Nuvio session expired, re-authenticate' } }
                fastify.log.error({ err, connectionId, accountId, category: 'ConnectionToken' }, `Nuvio token fetch failed: ${err.message}`)
                reply.code(502); return { error: 'Nuvio token refresh failed' }
            }
        }


    }))

    // Switches which Nuvio profile a connection syncs to. Updates only profileId in the stored
    // bundle, never the rotating tokens, so a client switch can't clobber a server-rotated token.
    fastify.post('/api/providers/connections/:connectionId/profile', {
        bodyLimit: 1024 * 16,
        config: { rateLimit: { max: 30, timeWindow: '1 minute' } }
    }, authed(async (request, reply, authUser) => {
        assertWritablePrimary()

        const { connectionId } = request.params
        const { profileId } = request.body || {}
        if (!profileId || typeof profileId !== 'string') { reply.code(400); return { error: 'Missing profileId' } }

        const credentials = await db.query(
            "SELECT account_id, auth_key FROM server_credentials WHERE connection_id = $1 AND sync_user = $2 AND credential_type = 'nuvio' ORDER BY updated_at DESC",
            [connectionId, authUser]
        )
        if (new Set(credentials.map(cred => cred.account_id)).size > 1) {
            reply.code(409)
            return { error: 'Ambiguous connection', message: 'Reconnect this profile with a unique connection ID.' }
        }
        const cred = credentials[0]
        if (!cred?.auth_key) { reply.code(404); return { error: 'Connection not found' } }

        let bundle
        try { bundle = JSON.parse(decrypt(cred.auth_key, FALLBACK_KEYS)) } catch { reply.code(500); return { error: 'Could not read connection credential' } }
        if (!bundle || typeof bundle !== 'object') { reply.code(500); return { error: 'Could not read connection credential' } }

        bundle.profileId = profileId
        const encrypted = encrypt(JSON.stringify(bundle), PRIMARY_KEY)
        const result = await db.run(
            "UPDATE server_credentials SET auth_key = $1, updated_at = $2 WHERE connection_id = $3 AND sync_user = $4 AND credential_type = 'nuvio' AND auth_key = $5 AND account_id = $6",
            [encrypted, Date.now(), connectionId, authUser, cred.auth_key, cred.account_id]
        )
        const rowsAffected = result.changes
        if (rowsAffected === 0) {
            reply.code(409)
            return { error: 'Conflict', message: 'Profile was updated by another operation. Please retry.' }
        }
        const { invalidateConnectionCache } = await import('../providers/reconciler.js')
        invalidateConnectionCache(authUser)
        return { ok: true }
    }))

    // One-click account backup: proxies the Nuvio account-export RPC and sends the raw export
    // JSON as the response body (the client downloads it directly).
    fastify.post('/api/providers/nuvio/backup-export', {
        bodyLimit: 1024 * 16,
        config: { rateLimit: { max: 5, timeWindow: '1 minute' } }
    }, authed(async (request, reply, authUser) => {
        // The export can rotate and persist the Nuvio token, so it is a write.
        assertWritablePrimary()

        if (request.deviceAuth && isSessionDevice(request.headers['x-sync-device'])) {
            reply.code(403)
            return { error: 'Password sign-in required', code: 'PASSWORD_AUTH_REQUIRED' }
        }

        const { accountId, connectionId } = request.body || {}
        if (!accountId || !connectionId) { reply.code(400); return { error: 'Missing accountId or connectionId' } }

        const owned = await db.get(
            "SELECT 1 FROM server_credentials WHERE connection_id = $1 AND sync_user = $2 AND credential_type = 'nuvio' LIMIT 1",
            [connectionId, authUser]
        )
        if (!owned) { reply.code(404); return { error: 'Connection not found' } }

        try {
            const { refreshNuvioToken } = await import('../providers/token-refresh.js')
            const bundle = await refreshNuvioToken(connectionId, accountId, authUser)
            if (!bundle?.accessToken) { reply.code(401); return { error: 'Nuvio session expired, re-authenticate' } }

            // Security: exports read a stored credential, so the driver comes from the stored bundle only - client baseUrl/publishableKey would let the caller steer the exfil target.
            const { createNuvioDriver } = await import('../providers/nuvio-driver.js')
            const driver = createNuvioDriver({
                baseUrl: bundle.baseUrl || undefined,
                publishableKey: bundle.publishableKey || undefined,
            })
            const backup = await driver.exportAccountBackup(bundle.accessToken)
            reply.header('Cache-Control', 'private, no-store')
            return reply.send(backup)
        } catch (err) {
            if (err.isAuthError || err._authExpired) { reply.code(401); return { error: 'Nuvio session expired, re-authenticate' } }
            fastify.log.error({ err, connectionId, accountId, category: 'NuvioBackup' }, `Nuvio backup export failed: ${err.message}`)
            reply.code(502)
            return { error: 'Nuvio backup export failed' }
        }
    }))

    fastify.post('/api/providers/nuvio/auth', {
        bodyLimit: 1024 * 64,
        config: { rateLimit: { max: 10, timeWindow: '1 minute' } }
    }, authed(async (request, reply, authUser) => {
        assertWritablePrimary()

        const { email, password, baseUrl } = request.body || {}
        if (!email || !password) { reply.code(400); return { error: 'Missing email or password' } }
        if (baseUrl && !(await isSafeUrlResolved(baseUrl))) { reply.code(400); return { error: 'Invalid or unsafe baseUrl' } }

        try {
            const driver = await nuvioDriverFrom(request.body)
            const tokens = await driver.authenticate(email, password)
            let profiles = []
            try {
                profiles = await driver.pullProfiles(tokens.accessToken)
            } catch { }
            return { tokens, profiles: Array.isArray(profiles) ? profiles : [] }
        } catch (err) {
            return mapNuvioLoginError(reply, err, {
                authMessage: 'Invalid email or password',
                passwordSignIn: true,
                timeoutMessage: 'Nuvio login timed out. Supabase may be cold-starting. Please try again in a few seconds.'
            })
        }
    }))

    // TV QR login step 1: the anonToken is returned so clients reuse it for polls (anon grants are rate-limited upstream).
    fastify.post('/api/providers/nuvio/qr/start', {
        bodyLimit: 1024 * 64,
        config: { rateLimit: { max: 10, timeWindow: '1 minute' } }
    }, authed(async (request, reply, authUser) => {
        assertWritablePrimary()

        const { deviceNonce, deviceName, baseUrl } = request.body || {}
        if (!deviceNonce) { reply.code(400); return { error: 'Missing deviceNonce' } }
        if (baseUrl && !(await isSafeUrlResolved(baseUrl))) { reply.code(400); return { error: 'Invalid or unsafe baseUrl' } }

        try {
            const driver = await nuvioDriverFrom(request.body)
            const anonToken = await driver.getAnonymousToken()
            // Nuvio allowlists redirect base URLs; only their own tv-login page is a known-valid
            // target, so client-provided origins are ignored (they can never pass validation).
            const session = await driver.startTvLoginSession({ deviceNonce, redirectBaseUrl: 'https://nuvio.tv/tv-login', deviceName: deviceName || 'AIOManager' }, anonToken)
            if (!session?.code) { reply.code(502); return { error: 'Nuvio did not return a login session' } }
            return {
                code: session.code,
                qrContent: session.qr_content,
                qrImageUrl: session.qr_image_url ?? null,
                webUrl: session.web_url,
                expiresAt: session.expires_at,
                pollIntervalSeconds: session.poll_interval_seconds ?? 5,
                anonToken
            }
        } catch (err) {
            return mapNuvioLoginError(reply, err, { authMessage: 'Could not start Nuvio TV login' })
        }
    }))

    // TV QR login step 2: polls with the client's anonToken; anon JWTs expire mid-flow, so refetch exactly once on 401.
    fastify.post('/api/providers/nuvio/qr/poll', {
        bodyLimit: 1024 * 64,
        config: { rateLimit: { max: 120, timeWindow: '1 minute' } }
    }, authed(async (request, reply, authUser) => {

        const { code, deviceNonce, anonToken, baseUrl } = request.body || {}
        if (!code || !deviceNonce) { reply.code(400); return { error: 'Missing code or deviceNonce' } }
        if (baseUrl && !(await isSafeUrlResolved(baseUrl))) { reply.code(400); return { error: 'Invalid or unsafe baseUrl' } }

        try {
            const driver = await nuvioDriverFrom(request.body)

            let token = anonToken || await driver.getAnonymousToken()
            try {
                return { status: await driver.pollTvLoginSession({ code, deviceNonce }, token) }
            } catch (err) {
                if (!err.isAuthError || !anonToken) throw err
                token = await driver.getAnonymousToken()
                return { status: await driver.pollTvLoginSession({ code, deviceNonce }, token) }
            }
        } catch (err) {
            return mapNuvioLoginError(reply, err, { authMessage: 'Could not poll Nuvio TV login', sessionAware: true })
        }
    }))

    // TV QR login step 3: swaps the approved code for tokens; response shape mirrors nuvio/auth.
    fastify.post('/api/providers/nuvio/qr/exchange', {
        bodyLimit: 1024 * 64,
        config: { rateLimit: { max: 10, timeWindow: '1 minute' } }
    }, authed(async (request, reply, authUser) => {
        assertWritablePrimary()

        const { code, deviceNonce, baseUrl } = request.body || {}
        if (!code || !deviceNonce) { reply.code(400); return { error: 'Missing code or deviceNonce' } }
        if (baseUrl && !(await isSafeUrlResolved(baseUrl))) { reply.code(400); return { error: 'Invalid or unsafe baseUrl' } }

        try {
            const driver = await nuvioDriverFrom(request.body)
            const { accessToken, refreshToken, expiresAt } = await driver.exchangeTvLogin({ code, deviceNonce })
            let profiles = []
            try {
                profiles = await driver.pullProfiles(accessToken)
            } catch { }
            return { tokens: { accessToken, refreshToken, expiresAt }, profiles: Array.isArray(profiles) ? profiles : [] }
        } catch (err) {
            return mapNuvioLoginError(reply, err, { authMessage: 'Login session expired or already used', sessionAware: true })
        }
    }))

    fastify.post('/api/providers/nuvio/signup', {
        bodyLimit: 1024 * 64,
        config: { rateLimit: { max: 5, timeWindow: '1 minute' } }
    }, authed(async (request, reply, authUser) => {
        assertWritablePrimary()

        const { email, password, publishableKey, baseUrl } = request.body || {}
        if (!email || !password) { reply.code(400); return { error: 'Missing email or password' } }
        if (baseUrl && !(await isSafeUrlResolved(baseUrl))) { reply.code(400); return { error: 'Invalid or unsafe baseUrl' } }

        try {
            const { createNuvioDriver } = await import('../providers/nuvio-driver.js')
            const driver = createNuvioDriver({ ...(baseUrl ? { baseUrl } : {}), ...(publishableKey ? { publishableKey } : {}) })
            const tokens = await driver.register(email, password)
            let profiles = []
            try { profiles = await driver.pullProfiles(tokens.accessToken) } catch { }
            return { tokens, profiles: Array.isArray(profiles) ? profiles : [] }
        } catch (err) {
            if (err.needsConfirmation) { reply.code(202); return { error: err.message, needsConfirmation: true } }
            if (err.name === 'TimeoutError' || err.name === 'AbortError') { reply.code(504); return { error: 'Nuvio signup timed out. Please try again.' } }
            if (err.status === 429) { reply.code(429); return { error: 'Too many attempts. Please wait a few minutes.' } }
            const status = err.isAuthError ? 400 : 502
            reply.code(status)
            return { error: err.isAuthError ? (err.message || 'Could not create account') : 'Nuvio service unreachable' }
        }
    }))

    fastify.post('/api/providers/hydra/test', {
        bodyLimit: 1024 * 64,
        config: { rateLimit: { max: 10, timeWindow: '1 minute' } }
    }, authed(async (request, reply, authUser) => {

        const { baseUrl, authType, authHeader, authValue } = request.body || {}
        if (!baseUrl || typeof baseUrl !== 'string') { reply.code(400); return { error: 'Missing baseUrl' } }

        if (!(await isSafeUrlResolved(baseUrl))) { reply.code(400); return { error: 'Invalid or unsafe URL' } }

        try {
            const { createHydraClient } = await import('../hydra/client.js')
            const client = await createHydraClient({ baseUrl, authType, authHeader, authValue })
            const status = await client.status()
            // A public status endpoint accepts any credential, so when auth is
            // configured prove it on an authenticated read before reporting success.
            if (authType && authType !== 'none') {
                try {
                    await client.readAddons()
                } catch (err) {
                    if (/\b(401|403)\b/.test(String(err && err.message))) {
                        reply.code(400)
                        return { error: 'The server rejected this API key or token. Check the credential and try again.' }
                    }
                }
            }
            return status
        } catch (err) {
            reply.code(502)
            return { error: err.message || 'Provider unreachable' }
        }
    }))

    fastify.post('/api/providers/canonical-review', {
        bodyLimit: 1024 * 256,
        config: { rateLimit: { max: 60, timeWindow: '1 minute' } }
    }, authed(async (request, reply, authUser) => {
        assertWritablePrimary()

        const { accountId, hash, positions } = request.body || {}
        if (Array.isArray(positions) && positions.length > 2000) { reply.code(400); return { error: 'Invalid positions' } }
        if (typeof accountId !== 'string' || !accountId) { reply.code(400); return { error: 'Missing accountId' } }
        if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/i.test(hash)) { reply.code(400); return { error: 'Missing canonical hash' } }
        if (!Array.isArray(positions) || !positions.length || positions.some(position => !Number.isInteger(position) || position < 0)) {
            reply.code(400); return { error: 'Invalid positions' }
        }

        return withAccountWriteLock(authUser, [accountId], async (conn) => {
            if (await isAccountTombstoned(authUser, accountId, conn)) {
                reply.code(409); return { error: ACCOUNT_DELETED_ERROR }
            }
            return conn.tx(async (tx) => {
                const row = await tx.get(
                    `SELECT account_id, addon_list, updated_at, review_hold FROM account_canonical_addons WHERE account_id = $1 AND sync_user = $2${db.type === 'postgres' ? ' FOR UPDATE' : ''}`,
                    [accountId, authUser]
                )
                if (!row || !row.addon_list) {
                    reply.code(409); return { error: 'Canonical addons changed. Reload and try again.' }
                }
                const plaintext = openListText(row.addon_list)
                let addons = null
                if (plaintext) {
                    try {
                        const parsed = JSON.parse(plaintext)
                        if (Array.isArray(parsed)) addons = parsed
                    } catch { }
                }
                if (!addons) {
                    reply.code(409); return { error: 'Canonical addons changed. Reload and try again.' }
                }
                const expected = String(hash).toLowerCase()
                const current = createHash('sha256').update(plaintext).digest('hex')
                if (current !== expected) {
                    reply.code(409); return { error: 'Canonical addons changed. Reload and try again.' }
                }

                if (positions.some(index => index >= addons.length)) { reply.code(400); return { error: 'Invalid positions' } }
                const incoming = positions.map(index => addonHoldKey(addons[index]))
                if (incoming.some(key => !key)) { reply.code(400); return { error: 'Addon has no URL' } }
                let existing = null
                let unreadable = false
                try {
                    existing = readCanonicalHold(row.review_hold)
                } catch {
                    // An unreadable hold cannot be merged with, but must not be dropped:
                    // rewrite a readable one in this transaction to keep fail-closed state.
                    unreadable = true
                }
                const surviving = existing ? resolveCanonicalPositions(existing.keys, addons).map(index => addonHoldKey(addons[index])) : []
                const keys = unreadable
                    ? [...new Set([...addons.map(addonHoldKey).filter(Boolean), ...incoming])]
                    : [...new Set([...surviving, ...incoming])]
                const changed = unreadable || surviving.length !== existing?.keys.length || keys.length !== surviving.length
                const id = changed ? randomUUID() : existing.id
                if (changed) {
                    await tx.run(
                        'UPDATE account_canonical_addons SET review_hold = $1 WHERE account_id = $2 AND sync_user = $3',
                        [encrypt(JSON.stringify({ id, keys }), PRIMARY_KEY), accountId, authUser]
                    )
                }
                return { review: { id, positions: resolveCanonicalPositions(keys, addons) } }
            }, { immediate: true })
        })
    }))

    fastify.get('/api/providers/canonical', {
        config: { rateLimit: { max: 60, timeWindow: '1 minute' } }
    }, authed(async (request, reply, authUser) => {

        const wantsActions = String(request.query?.actions ?? '') === '1'
        const conditional = !!request.headers['if-none-match']
        const columns = conditional ? 'account_id, updated_at, review_hold' : 'account_id, addon_list, updated_at, review_hold'
        const metadata = await db.query(
            `SELECT ${columns} FROM account_canonical_addons WHERE sync_user = $1 ORDER BY account_id`, [authUser]
        )
        const version = createHash('sha256')
            .update(JSON.stringify(metadata.map(row => [row.account_id, row.updated_at, row.review_hold])))
            .digest('hex')
        // The ETag covers credential identity, not update stamps: add/remove/re-type
        // invalidates a 304, a routine Nuvio token rotation does not.
        const credentialFingerprint = await platformCredentialFingerprint(authUser)
        const actionVersion = wantsActions ? await addonActionVersion(authUser) : ''
        const etag = `canonical:${authUser}:${version}:${credentialFingerprint}${wantsActions ? `:actions:${actionVersion}` : ''}`
        if (request.headers['if-none-match'] === etag) {
            reply.status(304)
            reply.header('ETag', etag)
            return reply.send()
        }

        const rows = conditional
            ? await db.query('SELECT account_id, addon_list, updated_at, review_hold FROM account_canonical_addons WHERE sync_user = $1', [authUser])
            : metadata
        const canonical = Object.create(null)
        for (const row of rows) {
            let addons = []
            let hash
            if (row.addon_list) {
                // The stored plaintext hash lets a client skip reconciling hubs the
                // server still holds exactly as that client's last confirmed push.
                const cached = cachedDecryptSealed(row.addon_list, authUser)
                if (cached) {
                    hash = cached.plaintextHash
                    if (Array.isArray(cached.parsed)) addons = cached.parsed
                }
            }
            const review = activeCanonicalReview(row.review_hold, addons)
            canonical[row.account_id] = { addons, updatedAt: row.updated_at || 0, ...(hash ? { hash } : {}), ...(review ? { review } : {}) }
        }
        if (wantsActions) {
            const accountUrlKeys = new Map()
            for (const [accountId, entry] of Object.entries(canonical)) {
                const keys = []
                for (const addon of entry.addons) {
                    const key = addonActionUrlKey(addon?.transportUrl || addon?.url)
                    if (key) keys.push(key)
                }
                if (keys.length) accountUrlKeys.set(accountId, keys)
            }
            for (const [accountId, actions] of await readCanonicalAddonActions(authUser, accountUrlKeys)) {
                if (canonical[accountId]) canonical[accountId].actions = actions
            }
        }
        reply.header('ETag', etag)
        return {
            canonical,
            // Legacy Stremio-only field: older clients still read it.
            serverStremioCredentialedAccounts: await listStremioCredentialedAccountIds(authUser),
            // Per-platform readable map; clients that understand it use it first.
            serverCredentialedPlatforms: await listServerCredentialSummary(authUser),
        }
    }))
}
