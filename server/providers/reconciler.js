import crypto from 'crypto'
import db from '../db.js'
import { decrypt } from '../crypto.js'
import { FALLBACK_KEYS } from '../keys.js'
import { trace, traceEnabled } from '../utils/trace.js'
import { connectionEffectiveAddons, connectionExcludedUrls, chainGuardFailureWithExclusions } from '../utils/addon-destinations.js'
import { orderRowEnabled, planNuvioRows, orderManagedGroups } from '../utils/addon-order.js'
import { pruneUnmanagedLive } from '../utils/live-addon-prune.js'
import { REFRESH_BUFFER_MS, baseUrlOutranks, readNuvioSealedBundles } from './token-refresh.js'
import { invalidateAccountPlatformReads, clearAllPlatformReads } from '../autopilot/v1/cycle-cache.js'
import { isLocalHostname } from '../hydra/client.js'
import { invalidateCanonicalByAuthKey } from '../hydra/canonical-cache.js'
import { AuthStateError, StateUnavailableError, ReadOnlyReplicaError } from '../admin/account-state.js'
import { hasRecentClientCollectionWrite } from '../lib/client-collection-writes.js'
import { stripManifestSuffix } from '../utils/addon-url.js'

// Typed account-state refusals always surface: request paths map them to the fixed
// 403 or 503 body, background cycles record the skip. Never collapsed into a
// generic connection failure.
const isStateRefusal = (err) => err instanceof AuthStateError || err instanceof StateUnavailableError || err instanceof ReadOnlyReplicaError

const BACKOFF_THRESHOLD = 3
const BACKOFF_SLOTS = [1, 2, 4, 8, 16]
// Bounded warm-up of per-connection reads; writes stay serial in target order.
const CONNECTION_READ_CONCURRENCY = 4

// Cache owner-scoped connections briefly; credential writes invalidate the cache.
const connectionCache = new Map()
const storedConnections = new WeakMap()
const CONNECTION_CACHE_TTL_MS = 30 * 1000
let connectionCacheGeneration = 0

export function invalidateConnectionCache(syncUser = null) {
    connectionCacheGeneration++
    if (!syncUser) {
        connectionCache.clear()
        clearAllPlatformReads()
        return
    }
    const accounts = new Set()
    for (const [key, entry] of connectionCache) {
        if (entry.syncUser !== syncUser) continue
        try { accounts.add(JSON.parse(key)[0]) } catch { }
        connectionCache.delete(key)
    }
    for (const accountId of accounts) invalidateAccountPlatformReads(accountId)
}

// Owner-scoped helpers for the Dashboard cache-clear repair: they delete only that
// owner's cache entries and never touch the generation, so no live connection
// object of any owner can read stale and trigger a token refresh.
export function dropConnectionCacheForOwner(syncUser) {
    if (!syncUser) return 0
    let dropped = 0
    for (const [key, entry] of connectionCache) {
        if (entry.syncUser === syncUser) {
            connectionCache.delete(key)
            dropped++
        }
    }
    return dropped
}

export function connectionCacheCountForOwner(syncUser) {
    if (!syncUser) return 0
    let n = 0
    for (const entry of connectionCache.values()) if (entry.syncUser === syncUser) n++
    return n
}

// Bounded fan-out that keeps input order: each worker pulls the next index and
// writes only its own result slot, so callers see the same array a serial loop built.
async function mapLimit(items, limit, fn) {
    const out = new Array(items.length)
    let next = 0
    const worker = async () => {
        while (next < items.length) {
            const index = next++
            out[index] = await fn(items[index], index)
        }
    }
    const workers = Math.min(Math.max(1, limit), items.length)
    await Promise.all(Array.from({ length: workers }, worker))
    return out
}

function getBackoffSkip(consecutiveFailures) {
    if (consecutiveFailures < BACKOFF_THRESHOLD) return 0
    const slotIndex = Math.min(
        Math.floor(Math.log2(consecutiveFailures - BACKOFF_THRESHOLD + 1)),
        BACKOFF_SLOTS.length - 1
    )
    return BACKOFF_SLOTS[slotIndex]
}

const urlMemo = new Map()
function normalizeUrl(url) {
    if (!url) return ''
    const key = String(url)
    const cached = urlMemo.get(key)
    if (cached !== undefined) return cached
    let normalized = key.trim()
    normalized = normalized.replace(/^stremio:\/\//i, 'https://')
    const suffixAt = normalized.search(/[?#]/)
    const head = suffixAt >= 0 ? normalized.slice(0, suffixAt) : normalized
    const suffix = suffixAt >= 0 ? normalized.slice(suffixAt) : ''
    normalized = `${stripManifestSuffix(head).trimEnd()}${suffix}`
    normalized = normalized.toLowerCase()
    if (urlMemo.size >= 5000) urlMemo.clear()
    urlMemo.set(key, normalized)
    return normalized
}

// The Nuvio duplicate-row policy (baseUrlOutranks) and the shared sealed-row access
// (readNuvioSealedBundles) live in token-refresh.js next to the refresh path, so the
// resolver, this loader and every refresh caller cannot drift apart.
function buildNativeConnection(type, row, accountId, bundle) {
    return {
        id: row.connection_id || `${accountId}:${type}`,
        platform: type,
        accountId,
        driverType: 'native',
        enabled: bundle.enabled !== false,
        status: 'active',
        credentials: bundle,
        consecutiveFailures: 0,
        capabilities: type === 'nuvio' ? ['addons', 'plugins', 'profiles'] : ['addons'],
    }
}

async function resolveConnectionsUncached(accountId, syncUser) {
    const cacheKey = JSON.stringify([accountId, syncUser])
    const hit = connectionCache.get(cacheKey)
    if (hit && Date.now() - hit.at < CONNECTION_CACHE_TTL_MS) {
        const connections = structuredClone(hit.connections)
        for (const connection of connections) storedConnections.set(connection, connectionCacheGeneration)
        return connections
    }
    const generation = connectionCacheGeneration

    const rows = await db.query(
        "SELECT connection_id, auth_key, credential_type FROM server_credentials WHERE account_id = $1 AND sync_user = $2 AND (credential_type IS NULL OR credential_type <> 'realstream') ORDER BY updated_at DESC",
        [accountId, syncUser]
    )
    if (!rows || rows.length === 0) return []

    const connections = []
    // Multiplicity: every DISTINCT connection id resolves to its own connection (its own
    // sealed credential row). Only rows of the SAME connection dedupe - legacy per-device
    // duplicates of one login collapse to the newest row (ORDER BY updated_at DESC), so
    // the pre-multiplicity "one login per platform" shape survives for legacy data while
    // several logins on one platform never collapse into the most recent one.
    const platformRowIndexes = new Map()
    const seenHydra = new Set()
    const seenStremioAccountLevel = new Set()
    const seenStremioConnectionIds = new Set()
    const seenPlatforms = new Set()
    for (const row of rows) {
        if (!row.auth_key) continue
        const type = row.credential_type || 'stremio'

        if (type === 'hydra') {
            if (!row.connection_id || seenHydra.has(row.connection_id)) continue
            seenHydra.add(row.connection_id)
            let bundle = null
            try { bundle = JSON.parse(decrypt(row.auth_key, FALLBACK_KEYS)) } catch { continue }
            if (!bundle?.baseUrl) continue
            connections.push({
                id: row.connection_id,
                platform: 'hydra',
                accountId,
                driverType: 'hydra-outbound',
                enabled: bundle.enabled !== false,
                status: 'active',
                driverConfig: { baseUrl: bundle.baseUrl, authType: bundle.authType, authHeader: bundle.authHeader },
                credentials: { authValue: bundle.authValue },
                consecutiveFailures: 0,
                capabilities: ['addons']
            })
            continue
        }

        if (type === 'nuvio') {
            let bundle = null
            try { bundle = JSON.parse(decrypt(row.auth_key, FALLBACK_KEYS)) } catch { continue }
            if (!bundle?.accessToken) continue
            // Rows without a connection id are the legacy per-device shape of ONE login:
            // they collapse to a single stable synth connection per platform.
            const rowKey = row.connection_id || `legacy:${type}`
            const mapKey = `${type}\u0000${rowKey}`
            const existingIdx = platformRowIndexes.get(mapKey)
            if (existingIdx !== undefined) {
                const incumbent = connections[existingIdx]
                if (baseUrlOutranks(bundle, incumbent.credentials)) {
                    connections[existingIdx] = buildNativeConnection(type, row, accountId, bundle)
                }
                continue
            }
            platformRowIndexes.set(mapKey, connections.length)
            connections.push(buildNativeConnection(type, row, accountId, bundle))
            continue
        }

        if (type === 'stremio') {
            // Stremio uses a raw auth key string, not a JSON credential bundle. The
            // account-level row (no connection id) is the CANONICAL login mirror and keeps
            // the legacy `${accountId}:stremio` identity; each per-connection row is a
            // distinct secondary login resolved under the client's own connection id.
            const authKey = decrypt(row.auth_key, FALLBACK_KEYS)
            if (!authKey) continue
            if (!row.connection_id) {
                if (seenStremioAccountLevel.has(accountId)) continue
                seenStremioAccountLevel.add(accountId)
                connections.push({
                    id: `${accountId}:stremio`,
                    platform: 'stremio',
                    accountId,
                    driverType: 'native',
                    enabled: true,
                    status: 'active',
                    credentials: { authKey },
                    consecutiveFailures: 0,
                    capabilities: ['addons']
                })
                continue
            }
            if (seenStremioConnectionIds.has(row.connection_id)) continue
            seenStremioConnectionIds.add(row.connection_id)
            connections.push({
                id: row.connection_id,
                platform: 'stremio',
                accountId,
                driverType: 'native',
                enabled: true,
                status: 'active',
                credentials: { authKey },
                consecutiveFailures: 0,
                capabilities: ['addons']
            })
            continue
        }

        if (seenPlatforms.has(type)) continue
        seenPlatforms.add(type)
    }

    for (const connection of connections) connection.syncUser = syncUser
    // A write during the query must not repopulate the cache with an older view.
    if (generation === connectionCacheGeneration) {
        if (connectionCache.size >= 500) connectionCache.delete(connectionCache.keys().next().value)
        connectionCache.set(cacheKey, { at: Date.now(), syncUser, connections: structuredClone(connections) })
    }
    for (const connection of connections) storedConnections.set(connection, generation)
    return connections
}

// A cycle-scoped readCache shares one resolve across an account's rules; the
// connection generation rides the key so a credential write misses. Callers get a copy.
async function resolveConnections(accountId, syncUser = null, readCache = null) {
    // Legacy rules need an owner before they may read provider credentials.
    if (!syncUser) {
        trace('reconciler', 'resolveConnections.skip', { accountId, reason: 'no-owner' })
        return []
    }
    const load = () => resolveConnectionsUncached(accountId, syncUser)
    if (!readCache?.getOrLoad) return load()
    const generation = connectionCacheGeneration
    const key = `${accountId}\0connections\0${syncUser}\0${generation}`
    const connections = structuredClone(await readCache.getOrLoad(key, load))
    // The clone is not the object the loader registered: mark it with the generation
    // it was resolved under so a token refresh is not mistaken for a stale login.
    for (const connection of connections) storedConnections.set(connection, generation)
    return connections
}

const isHydraOutbound = (c) =>
    c?.platform === 'hydra' ||
    c?.driverType === 'hydra' || c?.driverType === 'hydra-outbound' ||
    c?.connectionType === 'hydra-outbound'

// The destination and tokens for a Nuvio connection always come from its sealed
// server_credentials rows (readNuvioSealedBundles); caller-supplied credentials are
// ignored entirely (the client strips them on the wire and the sync route strips them
// again, so anything that still arrives is untrusted). Tokens come from the newest
// readable token-bearing row only, while the URL (and its publishable key) may be
// recovered from any sealed duplicate of the same connection. A connection with no
// usable sealed row fails closed instead of guessing the public default.
function nuvioSealedBundleMissing() {
    const err = new Error('Nuvio credentials not found for this connection, re-authenticate it')
    err.isAuthError = true
    return err
}

async function loadNuvioSealedBundle(connection) {
    if (!connection?.id || !connection.accountId || !connection.syncUser) throw nuvioSealedBundleMissing()
    const { entries, urlBundle } = await readNuvioSealedBundles(connection.id, connection.accountId, connection.syncUser)
    const tokenBundle = entries.find(e => e.bundle.accessToken)?.bundle || null
    if (!tokenBundle) throw nuvioSealedBundleMissing()
    const bundle = { ...tokenBundle }
    if (!bundle.baseUrl && urlBundle?.baseUrl) {
        bundle.baseUrl = urlBundle.baseUrl
        if (!bundle.publishableKey && urlBundle.publishableKey) bundle.publishableKey = urlBundle.publishableKey
    }
    return bundle
}

async function loadDriver(platform, credentials, connection) {
    if (platform === 'stremio' && !isHydraOutbound(connection)) {
        const { createStremioDriver } = await import('./stremio-driver.js')
        return createStremioDriver()
    }
    if (platform === 'nuvio') {
        // client-marked expired: skip refresh (cooldown handles repeated auth failures)
        if (connection?.status === 'expired') {
            const err = new Error('Nuvio credentials expired, re-authenticate this connection')
            err.isAuthError = true
            throw err
        }

        // Destination and tokens always come from the sealed rows; the caller's
        // credentials argument is ignored, and a resolver object whose row changed after
        // resolution is re-read here instead of trusted.
        credentials = await loadNuvioSealedBundle(connection)
        connection.credentials = credentials

        if (connection?.id) {
            const expiresAt = credentials.expiresAt
            if (storedConnections.get(connection) !== connectionCacheGeneration || !expiresAt || expiresAt - Date.now() <= REFRESH_BUFFER_MS) {
                try {
                    const { refreshNuvioToken } = await import('./token-refresh.js')
                    // Destination selection and the sealed-URL heal live inside the shared
                    // refresh path, so this call and the token endpoint use one policy.
                    const fresh = await refreshNuvioToken(connection.id, connection.accountId, connection.syncUser)
                    if (fresh) {
                        credentials = connection.credentials = {
                            ...credentials,
                            accessToken: fresh.accessToken,
                            refreshToken: fresh.refreshToken,
                            expiresAt: fresh.expiresAt,
                            profileId: fresh.profileId ?? credentials.profileId,
                            baseUrl: fresh.baseUrl ?? credentials.baseUrl,
                            publishableKey: fresh.publishableKey ?? credentials.publishableKey,
                        }
                    }
                } catch (err) {
                    if (err.isAuthError || err._authExpired || err._credentialSuperseded) {
                        throw err
                    }
                }
            }
        }

        // Built only now, from the final authoritative bundle: a driver created before
        // the refresh would keep the pre-refresh destination for every later call.
        const { createNuvioDriver } = await import('./nuvio-driver.js')
        return createNuvioDriver({
            baseUrl: credentials.baseUrl,
            publishableKey: credentials.publishableKey
        })
    }
    if (connection && isHydraOutbound(connection)) {
        let authValue = connection.credentials?.authValue
        let config = connection.driverConfig
        if (authValue === undefined || !config?.baseUrl) {
            if (!connection.syncUser || !connection.accountId) return null
            const cred = await db.get(
                "SELECT auth_key FROM server_credentials WHERE connection_id = $1 AND credential_type = 'hydra' AND sync_user = $2 AND account_id = $3 LIMIT 1",
                [connection.id, connection.syncUser, connection.accountId]
            )
            if (cred?.auth_key) {
                const decrypted = decrypt(cred.auth_key, FALLBACK_KEYS)
                let bundle
                try { bundle = JSON.parse(decrypted) } catch { bundle = { authValue: decrypted } }
                if (!bundle || typeof bundle !== 'object') return null
                if (authValue === undefined) authValue = bundle.authValue
                if (!config?.baseUrl) config = { baseUrl: bundle.baseUrl, authType: bundle.authType, authHeader: bundle.authHeader }
            }
        }
        if (!config?.baseUrl) return null

        const { createHydraClient } = await import('../hydra/client.js')
        return await createHydraClient({ ...config, authValue })
    }
    return null
}

function readPlatformAddonsUncached(driver, connection) {
    const c = connection.credentials
    if (connection.platform === 'stremio' && !isHydraOutbound(connection)) {
        return driver.readAddons(c.authKey)
    }
    if (connection.platform === 'nuvio') {
        return driver.readAddons(c.accessToken, c.profileId)
    }
    if (isHydraOutbound(connection)) {
        return driver.readAddons()
    }
    return []
}

async function readPlatformAddons(driver, connection, platformRead = null) {
    if (!platformRead?.getOrLoad) return readPlatformAddonsUncached(driver, connection)
    // Plain Stremio already reads through liveRead, which every Stremio write path retires
    // (including out-of-band route writes), so caching it again would only add a stale copy.
    if (connection.platform === 'stremio' && !isHydraOutbound(connection)) {
        return readPlatformAddonsUncached(driver, connection)
    }
    // The connection generation rides the key so a mid-cycle re-auth under the same
    // connection id can never serve a pre-auth list.
    const key = `${connection.accountId || ''}\0${connectionCacheGeneration}\0${connection.platform}\0${connection.id}`
    const pending = platformRead.getOrLoad(key, () => readPlatformAddonsUncached(driver, connection))
    // Only a real list is cacheable: a null/malformed answer is retried next time.
    pending.then(value => { if (!Array.isArray(value)) platformRead.delete(key) }, () => { })
    // Callers get their own array so one rule's mutation cannot corrupt another's cache.
    return pending.then(value => Array.isArray(value) ? value.slice() : value)
}

export function applyCustomMetadata(addon) {
    const meta = addon?.metadata
    if (!meta || (!meta.customName && !meta.customLogo && !meta.customDescription && !meta.hideConfigure)) return addon
    const manifest = addon.manifest || {}
    let updated = addon
    if (meta.customName || meta.customLogo || meta.customDescription) {
        updated = {
            ...addon,
            manifest: {
                ...manifest,
                name: meta.customName || manifest.name,
                logo: meta.customLogo || manifest.logo,
                description: meta.customDescription || manifest.description,
            },
        }
    }
    if (meta.hideConfigure) {
        const m = updated.manifest || {}
        updated = { ...updated, manifest: { ...m, behaviorHints: { ...m.behaviorHints, configurable: false } } }
    }
    return updated
}

// Hydra targets return spec-flat rows, so compare only the fields that round-trip.
function flatManifestMismatch(platformRow, canonicalManifest) {
    for (const field of ['id', 'version']) {
        const live = platformRow?.manifest?.[field] ?? platformRow?.[field]
        const expected = canonicalManifest?.[field]
        if (typeof live === 'string' && live && typeof expected === 'string' && expected && live !== expected) return true
    }
    return false
}

function orderedUrls(addons) {
    const seen = new Set()
    const out = []
    for (const a of addons) {
        const url = normalizeUrl(a?.transportUrl || a?.url)
        if (seen.has(url)) continue
        seen.add(url)
        out.push(url)
    }
    return out
}

function manifestSignature(m) {
    if (!m) return '{}'
    return JSON.stringify({
        id: m.id || '',
        version: m.version || '',
        types: m.types || [],
        resources: m.resources || [],
        catalogs: m.catalogs || []
    })
}

// Platform writes replace the full addon list, so two writes racing on one connection
// land in nondeterministic order (route immediate-enforcement vs worker cycle vs client
// reconcile). Serialize per connection; different connections still run in parallel.
const platformWriteQueues = new Map()

function enqueuePlatformWrite(connection, run) {
    const key = connection.id || connection.platform
    const prev = platformWriteQueues.get(key) ?? Promise.resolve()
    const next = prev.catch(() => { }).then(run)
    platformWriteQueues.set(key, next)
    next.finally(() => {
        if (platformWriteQueues.get(key) === next) platformWriteQueues.delete(key)
    }).catch(() => { })
    return next
}

// An account runs one rule per addon chain, and every rule stores the ACCOUNT's whole addon
// list. Pushing that snapshot verbatim therefore rewrites the sibling chains from a copy that
// goes stale the moment the sibling rule swaps: last writer wins, and the loser's failover is
// reverted on the platform. Chain membership is stable, so the caller names the sibling chains;
// their *state* is mirrored from the platform here, which makes concurrent writers agree
// regardless of write order. URLs this rule does not manage are still written from the canonical
// list, so genuine additions are unaffected, and with no sibling chains this is a no-op.
// Only the NAMED members are mirrored or rehydrated: every other live row is one the canonical list
// deliberately omits (a retired addon mid-delete, a manual removal), and re-adding it would
// resurrect a deletion this write is supposed to land.
// `excludedUrls` (normalized) are this connection's destination-policy removals: a
// deliberately excluded member must never be mirrored back as a foreign row either.
async function reconcileForeignChains(driver, connection, canonical, requiredUrls, foreignChainUrls, excludedUrls = null, managedChains = null, preserveUrls = null, observeLive = null, preserveLiveChain = false, pruneState = null, platformRead = null, authoritativeUrls = null, orderReference = null) {
    const foreign = new Set((Array.isArray(foreignChainUrls) ? foreignChainUrls : []).map(u => normalizeUrl(u)))
    const own = new Set((Array.isArray(requiredUrls) ? requiredUrls : []).map(u => normalizeUrl(u)))
    const preserved = new Set((Array.isArray(preserveUrls) ? preserveUrls : []).map(normalizeUrl).filter(Boolean))
    if (pruneState) { pruneState.liveCount = 0; pruneState.pruned = [] }
    if (foreign.size === 0 && own.size === 0 && preserved.size === 0 && !preserveLiveChain) return canonical
    const excluded = excludedUrls instanceof Set && excludedUrls.size > 0 ? excludedUrls : null
    const urlOf = (a) => normalizeUrl(a?.transportUrl || a?.url || '')
    let live = []
    try {
        live = await readPlatformAddons(driver, connection, platformRead)
    } catch (err) {
        if (preserved.size > 0 || preserveLiveChain) return null
        // Conservative fallback: with no live read the stored snapshot is the only source.
        trace('reconciler', 'reconcileForeignChains.readFailed', { platform: connection.platform, error: err.message })
        return canonical
    }
    if (!Array.isArray(live)) return preserved.size > 0 || preserveLiveChain ? null : canonical
    if (pruneState) pruneState.liveCount = live.length
    if (preserveLiveChain) {
        for (const row of live) {
            const url = urlOf(row)
            if (own.has(url) && (row.flags?.enabled ?? row.enabled) !== false) preserved.add(url)
        }
        canonical = (canonical || []).map(row => {
            const url = urlOf(row)
            return own.has(url) && !preserved.has(url) ? { ...row, flags: { ...(row.flags || {}), enabled: false } } : row
        })
    }
    const conflict = typeof observeLive === 'function' ? observeLive(connection.id, live, [...(excluded || []), ...preserved]) : null
    if (conflict) return { conflict }
    if (live.length === 0 && preserved.size === 0) {
        return connection.platform === 'nuvio' && managedChains?.length
            ? orderManagedGroups(canonical, orderReference, managedChains, normalizeUrl)
            : canonical
    }

    let out = canonical.filter(a => !foreign.has(urlOf(a)))
    // Connection-only enforcement: the stored snapshot is the account's whole addon list, so
    // it can carry an addon the user has since removed from THIS non-Stremio provider. When
    // the provider returned a non-empty live list, an enabled, unmanaged, non-excluded entry
    // absent from it (by normalized URL or manifest id) is a real removal and must not be
    // written back. Disabled entries, managed/sibling chain members, preserved (contested)
    // URLs and destination-policy exclusions are legitimately absent and stay. An empty or
    // failed live read proves nothing, so it never prunes.
    if (pruneState && live.length > 0) {
        const chainUrls = [...own, ...foreign, ...preserved]
        for (const chain of managedChains || []) {
            for (const u of chain?.urls || []) { const n = normalizeUrl(u); if (n) chainUrls.push(n) }
            const target = normalizeUrl(chain?.target || '')
            if (target) chainUrls.push(target)
        }
        const pruned = pruneUnmanagedLive(out, live, {
            chainUrls,
            preserveUrls: [...preserved],
            excludedUrls: excluded,
            normalize: normalizeUrl,
        })
        out = pruned.list
        pruneState.pruned = pruned.pruned
    }
    const present = new Set(out.map(urlOf))
    for (const row of live) {
        const url = urlOf(row)
        // Mirror ONLY the named foreign-chain members. Any other live row is one the
        // canonical list deliberately omits (a retired addon mid-delete, a manual
        // removal); re-adding it would resurrect a deletion the write must land.
        if (!url || !foreign.has(url)) continue
        // Destination policy: a member this connection deliberately excludes is
        // intentionally absent - the mirror must not resurrect it.
        if (excluded && excluded.has(url)) continue
        if (present.has(url)) continue
        if ((row.flags?.enabled ?? row.enabled) === false) continue
        present.add(url)
        out.push({
            transportUrl: row.transportUrl || row.url,
            manifest: row.manifest || { name: row.name || '' },
            flags: { ...(row.flags || {}), enabled: (row.flags?.enabled ?? row.enabled) !== false },
        })
    }
    // Rehydrate this writer's own chain from the same live snapshot. This is
    // the recovery path for connection-only rules whose encrypted addon_list
    // no longer carries any exact member of the chain. When a saved hub list is
    // authoritative, a live member it does not carry at all was removed on
    // purpose and must not be imported back; a member it does carry (even a
    // disabled one) is still preserved exactly as before.
    for (const row of live) {
        const url = urlOf(row)
        if (!url || !own.has(url) || excluded?.has(url) || present.has(url)) continue
        if (authoritativeUrls && !authoritativeUrls.has(url)) continue
        present.add(url)
        out.push({
            transportUrl: row.transportUrl || row.url,
            manifest: row.manifest || { name: row.name || '' },
            flags: { ...(row.flags || {}), enabled: (row.flags?.enabled ?? row.enabled) !== false },
        })
    }
    // A stale connection-only snapshot can contain a managed chain only as
    // disabled rows (or omit it entirely). Once the live provider has supplied
    // the named members, apply the decided target before the final guard. This
    // remains fail-closed: a missing target is still rejected by the guard.
    for (const chain of managedChains || []) {
        const members = new Set((chain?.urls || []).map(u => normalizeUrl(u)).filter(Boolean))
        if (members.size === 0) continue
        const target = normalizeUrl(chain.target || '')
        if (!target) continue
        out = out.map(row => {
            const url = urlOf(row)
            if (!members.has(url)) return row
            return { ...row, flags: { ...(row.flags || {}), enabled: url === target } }
        })
    }
    if (preserved.size > 0) {
        const liveByUrl = new Map(live.map(row => [urlOf(row), row]))
        const outByUrl = new Map(out.map(row => [urlOf(row), row]))
        const rebuilt = []
        const used = new Set()
        for (const row of canonical || []) {
            const url = urlOf(row)
            if (preserved.has(url)) {
                const liveRow = liveByUrl.get(url)
                if (liveRow && !excluded?.has(url) && !used.has(url)) {
                    rebuilt.push({
                        ...liveRow,
                        transportUrl: liveRow.transportUrl || liveRow.url,
                        manifest: liveRow.manifest || { name: liveRow.name || '' },
                        flags: { ...(liveRow.flags || {}), enabled: (liveRow.flags?.enabled ?? liveRow.enabled) !== false },
                    })
                    used.add(url)
                }
                continue
            }
            const existing = outByUrl.get(url)
            if (existing && !used.has(url)) {
                rebuilt.push(existing)
                used.add(url)
            }
        }
        for (const row of out) {
            const url = urlOf(row)
            if (!used.has(url)) {
                rebuilt.push(row)
                used.add(url)
            }
        }
        for (const row of live) {
            const url = urlOf(row)
            if (!preserved.has(url) || used.has(url) || excluded?.has(url)) continue
            rebuilt.push({
                ...row,
                transportUrl: row.transportUrl || row.url,
                manifest: row.manifest || { name: row.name || '' },
                flags: { ...(row.flags || {}), enabled: (row.flags?.enabled ?? row.enabled) !== false },
            })
            used.add(url)
        }
        out = rebuilt
    }
    if (connection.platform === 'nuvio' && managedChains?.length && Array.isArray(orderReference)) {
        out = planNuvioRows({ out, live, savedReference: orderReference, chains: managedChains, excludedUrls: excluded, normalize: normalizeUrl })
    }
    trace('reconciler', 'reconcileForeignChains.merged', { platform: connection.platform, foreign: foreign.size, count: out.length })
    return out
}

// `prep` runs inside the per-connection queue slot, so the read it needs, the guard it
// applies and the write that follows cannot interleave with another writer's (the read
// target is the platform's own list, which a concurrent writer would otherwise change
// between our read and our write). It returns { list } or { skip, reason }.
async function writePlatformAddons(driver, connection, addons, source, prep = null, beforeWrite = null, platformRead = null) {
    const c = connection.credentials
    // Every write path retires this connection's cached live read, so the next
    // reader observes the list we just wrote.
    const retireRead = () => platformRead?.invalidateConnection?.(connection.accountId, connection.id)
    return enqueuePlatformWrite(connection, async () => {
        let list = addons
        if (typeof prep === 'function') {
            const outcome = (await prep(addons)) || {}
            if (outcome.skip) return { skipped: true, reason: outcome.reason || 'prep-skip' }
            if (Array.isArray(outcome.list)) list = outcome.list
        }
        const wireList = list || []
        const prepared = wireList.map(a => {
            const withMeta = applyCustomMetadata(a)
            // R9: drivers and the provider wire receive projected provider data only.
            // The internal destination policy never ships: unlike note/metadata it
            // is not user content for the platform.
            if (!withMeta?.destinations) return withMeta
            const { destinations, ...rest } = withMeta
            return rest
        })
        if (typeof beforeWrite === 'function' && !(await beforeWrite())) return { skipped: true, reason: 'worker-fence' }
        trace('reconciler', 'writePlatformAddons', { platform: connection.platform, source, count: prepared.length, urls: traceEnabled() ? prepared.map(a => a.transportUrl || '') : undefined })
        if (connection.platform === 'stremio' && !isHydraOutbound(connection)) {
            if (!c?.authKey) { const e = new Error('Stremio credentials not loaded'); e.isAuthError = true; throw e }
            try {
                return await driver.writeAddons(c.authKey, prepared)
            } finally {
                invalidateCanonicalByAuthKey(c.authKey)
                retireRead()
            }
        }
        if (connection.platform === 'nuvio') {
            if (!c?.accessToken) { const e = new Error('Nuvio credentials not loaded, re-authenticate this connection'); e.isAuthError = true; throw e }
            try {
                return await driver.writeAddons(c.accessToken, prepared, c.profileId)
            } finally {
                retireRead()
            }
        }
        if (isHydraOutbound(connection)) {
            try {
                return await driver.writeAddons(prepared)
            } finally {
                retireRead()
            }
        }
    })
}

// Health and backoff belong to one workspace's connection: two workspaces may hold the same platform account id.
// A connection without an owner (a legacy rule) is identified by its rule instead, the same way on write and on read.
const healthOwner = (connection) => (typeof connection?.syncUser === 'string' && connection.syncUser)
    || (typeof connection?.healthId === 'string' && connection.healthId)
    || null
const stateKey = (owner, accountId) => JSON.stringify([owner || null, accountId])

// A Stremio auth failure is tied to the key that failed: a newly stored key is tried at once.
function stremioKeyFingerprint(connection) {
    const key = connection?.platform === 'stremio' ? connection.credentials?.authKey : null
    return typeof key === 'string' && key ? crypto.createHash('sha256').update(key).digest('hex').slice(0, 16) : null
}

const ownerOf = (connections) => (connections || []).map(healthOwner).find(Boolean) ?? null

export function createReconciler(fastify) {
    // Indexed by owner and account, then connection: a lookup reads only its own entries.
    const connectionState = new Map()
    const keyOwner = new Map()
    const owners = new Map()
    const syncCycleCounters = new Map()

    const getState = (owner, accountId, connId) => {
        return connectionState.get(stateKey(owner, accountId))?.get(connId) || {
            consecutiveFailures: 0,
            lastError: null,
            lastErrorAt: null,
            lastSync: 0,
            status: 'active',
            skipCyclesRemaining: 0,
            lastBackoffTick: -1
        }
    }

    // Healthy entries expire after an hour, failing ones after a day; each workspace is capped and trims only its own, healthy first.
    const STATE_TTL_MS = 60 * 60 * 1000
    const FAILING_TTL_MS = 24 * 60 * 60 * 1000
    const MAX_PER_OWNER = 2000
    let lastEvictAt = 0

    const deleteState = (key, connId) => {
        const byConnection = connectionState.get(key)
        if (!byConnection?.delete(connId)) return false
        const owner = owners.get(keyOwner.get(key))
        if (owner) owner.count--
        if (byConnection.size === 0) {
            connectionState.delete(key)
            owner?.keys.delete(key)
            if (owner && owner.keys.size === 0) owners.delete(keyOwner.get(key))
            keyOwner.delete(key)
        }
        return true
    }

    const lastSeen = (state) => Math.max(state.lastSync || 0, state.lastErrorAt || 0, state.seenAt || 0)
    const isFailing = (state) => state.status === 'error' || state.status === 'expired' || (state.consecutiveFailures || 0) > 0
    const entriesOf = (owner) => {
        const list = []
        for (const key of owner.keys) for (const [connId, state] of connectionState.get(key) || []) list.push([key, connId, isFailing(state) ? 1 : 0, lastSeen(state)])
        return list.sort((a, b) => a[2] - b[2] || a[3] - b[3])
    }

    const trimOwner = (owner, target) => {
        for (const [key, connId] of entriesOf(owner)) {
            if (owner.count <= target) break
            deleteState(key, connId)
        }
    }

    const evictStaleState = () => {
        const now = Date.now()
        if (now - lastEvictAt < STATE_TTL_MS) return
        lastEvictAt = now
        for (const [key, byConnection] of [...connectionState]) {
            for (const [connId, state] of [...byConnection]) {
                if (now - lastSeen(state) > (isFailing(state) ? FAILING_TTL_MS : STATE_TTL_MS)) deleteState(key, connId)
            }
        }
    }

    const setState = (ownerIdentity, accountId, connId, state) => {
        const key = stateKey(ownerIdentity, accountId)
        let byConnection = connectionState.get(key)
        const ownerId = ownerIdentity || ''
        if (!byConnection) {
            byConnection = new Map()
            connectionState.set(key, byConnection)
            keyOwner.set(key, ownerId)
            if (!owners.has(ownerId)) owners.set(ownerId, { count: 0, keys: new Set() })
            owners.get(ownerId).keys.add(key)
        }
        const isNew = !byConnection.has(connId)
        byConnection.set(connId, state)
        if (!isNew) return
        const owner = owners.get(ownerId)
        owner.count++
        if (owner.count > MAX_PER_OWNER) trimOwner(owner, Math.floor(MAX_PER_OWNER * 0.9))
    }

    const recordSuccess = (owner, accountId, connId) => {
        const prev = getState(owner, accountId, connId)
        setState(owner, accountId, connId, {
            ...prev,
            consecutiveFailures: 0,
            lastError: null,
            lastErrorAt: null,
            lastSync: Date.now(),
            status: 'active',
            skipCyclesRemaining: 0,
            lastBackoffTick: -1
        })
        trace('reconciler', 'recordSuccess', { accountId, connectionId: connId })
    }

    const recordFailure = (owner, accountId, connId, error, isAuthError, keyFingerprint = null) => {
        const prev = getState(owner, accountId, connId)
        const consecutiveFailures = prev.consecutiveFailures + 1
        const status = isAuthError ? 'expired' : (consecutiveFailures >= BACKOFF_THRESHOLD ? 'error' : prev.status)
        const skipCyclesRemaining = getBackoffSkip(consecutiveFailures)

        setState(owner, accountId, connId, {
            ...prev,
            consecutiveFailures,
            lastError: error.message || String(error),
            lastErrorAt: Date.now(),
            lastSync: prev.lastSync,
            status,
            skipCyclesRemaining,
            lastBackoffTick: -1,
            failedKey: isAuthError ? keyFingerprint : (prev.failedKey ?? null)
        })
        trace('reconciler', 'recordFailure', { accountId, connectionId: connId, consecutiveFailures, isAuthError, status, error: error.message || String(error) })
    }

    const EXPIRED_RETRY_COOLDOWN_MS = 30 * 60 * 1000 // 30 minutes; Supabase rate-limits auth to 6 req/min per IP. Hammering it gets users banned.
    const NETWORK_ERROR_COOLDOWN_MS = 2 * 60 * 1000  // 2 minutes for transient network issues

    const skipReasonFor = (accountId, connId, owner, keyFingerprint = null, stateOwner = owner, { consume = true } = {}) => {
        // A fresh client collection write means the hub is momentarily behind the platforms.
        if (hasRecentClientCollectionWrite(owner, accountId)) return 'recent-write'
        const stored = connectionState.get(stateKey(stateOwner, accountId))?.get(connId)
        if (stored) stored.seenAt = Date.now()
        const state = getState(stateOwner, accountId, connId)
        if (state.status === 'expired' && !(state.failedKey && keyFingerprint && keyFingerprint !== state.failedKey)) {
            // Auth errors get a LONG cooldown. Supabase bans IPs that hit auth too frequently.
            const timeSinceError = state.lastErrorAt ? Date.now() - state.lastErrorAt : Infinity
            if (timeSinceError < EXPIRED_RETRY_COOLDOWN_MS) return 'auth-cooldown'
        }
        if (state.status === 'error' && state.consecutiveFailures >= BACKOFF_THRESHOLD) {
            if (state.skipCyclesRemaining > 0) {
                if (!consume) return 'backoff'
                const tick = syncCycleCounters.get(accountId) || 0
                if (state.lastBackoffTick === tick) return 'backoff'
                setState(stateOwner, accountId, connId, { ...state, skipCyclesRemaining: state.skipCyclesRemaining - 1, lastBackoffTick: tick })
                return 'backoff'
            }
        }
        return null
    }
    const shouldSkip = (accountId, connection, { consume = true } = {}) => skipReasonFor(accountId, connection.id, connection.syncUser, stremioKeyFingerprint(connection), healthOwner(connection), { consume }) !== null

    const tickCycleCounter = (accountId) => {
        evictStaleState()
        const current = syncCycleCounters.get(accountId) || 0
        syncCycleCounters.set(accountId, current + 1)
    }

    const reconcileAccount = async (accountId, primaryConnectionId, connections, canonicalAddons, opts = {}) => {
        tickCycleCounter(accountId)
        const start = Date.now()
        const orderReference = Array.isArray(canonicalAddons) ? canonicalAddons : []
        const canonical = orderReference.filter(a => a?.flags?.enabled !== false)
        trace('reconciler', 'reconcileAccount.start', { accountId, canonicalCount: canonical.length })

        // Stremio uses client-side sync pipeline, not server-side reconciliation
        const targetConnections = connections.filter(c => c.enabled && c.platform !== 'realstream' && (isHydraOutbound(c) || c.platform !== 'stremio'))
        // Per-connection result: written | unchanged | skipped (reason) | failed (error).
        const outcomes = {}
        for (const c of connections) {
            if (!targetConnections.includes(c)) outcomes[c.id] = { outcome: 'skipped', reason: 'not-a-target' }
        }

        if ((canonical.length === 0 && !opts.allowCollectionShrink) || targetConnections.length === 0) {
            for (const c of targetConnections) outcomes[c.id] = { outcome: 'skipped', reason: 'empty-canonical' }
            trace('reconciler', 'reconcileAccount.complete', { accountId, skipped: true, reason: targetConnections.length === 0 ? 'no-targets' : 'empty-canonical', timing: Date.now() - start })
            return { changes: [], canonical, outcomes }
        }

        const canonicalManifestByUrl = new Map(
            canonical.map(a => [normalizeUrl(a.transportUrl), manifestSignature(a.manifest)])
        )
        const canonicalRawManifestByUrl = new Map(
            canonical.map(a => [normalizeUrl(a.transportUrl), a.manifest])
        )
        const customNameByUrl = new Map(
            canonical
                .filter(a => a?.metadata?.customName)
                .map(a => [normalizeUrl(a.transportUrl), a.metadata.customName])
        )
        // Destination policy (per connection): every target projects its OWN effective
        // list from the canonical descriptors - the hub stays the single superset, a
        // row excluded for this login is simply absent from its write, including an
        // EMPTY write when every row is excluded there (policy-authorized clear, R2).
        // The global empty-canonical guard above is unchanged: a fully-empty
        // canonical list only reaches platforms with explicit allowCollectionShrink.
        const changes = []

        // Skips first (they mutate backoff state in the original order), then bounded parallel
        // reads. Writes still run strictly in target order, so fences and health stay ordered.
        const eligibleConnections = []
        for (const connection of targetConnections) {
            const connId = connection.id
            const skipReason = skipReasonFor(accountId, connId, connection.syncUser, stremioKeyFingerprint(connection), healthOwner(connection))
            if (skipReason) {
                outcomes[connId] = { outcome: 'skipped', reason: skipReason }
                fastify.log.debug({ category: 'Reconciler' }, `[${accountId}] Skipping ${connection.platform} (${connId}): ${skipReason}`)
                continue
            }
            eligibleConnections.push(connection)
        }
        const prefetched = new Map()
        {
            let cursor = 0
            const worker = async () => {
                while (cursor < eligibleConnections.length) {
                    const connection = eligibleConnections[cursor++]
                    try {
                        const driver = await loadDriver(connection.platform, connection.credentials || {}, connection)
                        if (!driver) { prefetched.set(connection.id, { driver: null }); continue }
                        try {
                            prefetched.set(connection.id, { driver, platformAddons: await readPlatformAddons(driver, connection, opts.platformRead) })
                        } catch {
                            prefetched.set(connection.id, { driver, readFailed: true })
                        }
                    } catch (error) {
                        prefetched.set(connection.id, { error })
                    }
                }
            }
            const workers = Math.min(CONNECTION_READ_CONCURRENCY, eligibleConnections.length)
            await Promise.all(Array.from({ length: workers }, worker))
        }

        for (const connection of targetConnections) {
            const connId = connection.id
            if (outcomes[connId]) continue

            try {
                const prefetchedRead = prefetched.get(connId)
                if (prefetchedRead?.error) throw prefetchedRead.error
                const driver = prefetchedRead?.driver
                if (!driver) { outcomes[connId] = { outcome: 'skipped', reason: 'no-driver' }; continue }

                const hydraOutbound = isHydraOutbound(connection)
                const effective = connectionEffectiveAddons(canonical, connection)
                // The Hydra client drops local and unparseable URLs on the wire; compare what it sends.
                const compared = hydraOutbound
                    ? effective.filter(a => !isLocalHostname(a?.transportUrl || a?.url || ''))
                    : effective

                let needsWrite = true
                let nuvioWriteList = null
                try {
                    const platformAddons = prefetchedRead?.readFailed ? null : prefetchedRead?.platformAddons
                    if (platformAddons === null || platformAddons === undefined) throw new Error('addon read failed')
                    if (connection.platform === 'nuvio' && opts.managedChains?.length) {
                        nuvioWriteList = planNuvioRows({
                            out: effective,
                            live: platformAddons,
                            savedReference: orderReference,
                            chains: opts.managedChains,
                            normalize: normalizeUrl,
                            excludedUrls: connectionExcludedUrls(orderReference, connection),
                        })
                    }
                    const desired = nuvioWriteList || compared
                    const desiredUrlSet = new Set(desired.map(a => normalizeUrl(a.transportUrl)))
                    const platformUrlSet = new Set(platformAddons.map(a => normalizeUrl(a.transportUrl || a.url)))
                    // E2 enforcement lives here: a platform row the policy excludes
                    // makes the sets differ, so the projected write REMOVES it.
                    const sameUrls = platformUrlSet.size === desiredUrlSet.size && [...desiredUrlSet].every(u => platformUrlSet.has(u))
                    if (sameUrls) {
                        const nameMismatch = customNameByUrl.size > 0 && platformAddons.some(p => {
                            const url = normalizeUrl(p.transportUrl || p.url)
                            const expected = customNameByUrl.get(url)
                            if (expected === undefined) return false
                            const platformName = p.manifest?.name ?? p.name
                            return platformName != null && platformName !== '' && platformName !== expected
                        })
                        const manifestMismatch = platformAddons.some(p => {
                            const url = normalizeUrl(p.transportUrl || p.url)
                            if (hydraOutbound) {
                                return canonicalRawManifestByUrl.has(url) && flatManifestMismatch(p, canonicalRawManifestByUrl.get(url))
                            }
                            const canonicalManifest = canonicalManifestByUrl.get(url)
                            if (canonicalManifest === undefined) return false
                            if (!p.manifest) return false
                            return manifestSignature(p.manifest) !== canonicalManifest
                        })
                        // Nuvio stores sort_order and reads it back ordered, so a reorder converges after one write.
                        const orderMismatch = connection.platform === 'nuvio' &&
                            orderedUrls(platformAddons).join('\n') !== orderedUrls(desired).join('\n')
                        const flagMismatch = connection.platform === 'nuvio' &&
                            platformAddons.some((row, i) => orderRowEnabled(row) !== orderRowEnabled(desired[i]))
                        needsWrite = nameMismatch || manifestMismatch || orderMismatch || flagMismatch
                    }
                } catch { /* can't read, assume needs write */ }

                if (needsWrite) {
                    const outcome = await writePlatformAddons(driver, connection, nuvioWriteList || effective, 'reconcile', opts.canWrite ? async list => {
                        if (!await opts.canWrite()) return { skip: true, reason: 'rule-paused' }
                        return { list }
                    } : null, opts.workerFence, opts.platformRead)
                    if (outcome?.skipped) { outcomes[connId] = { outcome: 'skipped', reason: outcome.reason }; continue }
                    changes.push({ type: 'restore', url: '', platform: connection.platform, primary: false })
                }
                recordSuccess(healthOwner(connection), accountId, connId)
                outcomes[connId] = { outcome: needsWrite ? 'written' : 'unchanged' }
            } catch (err) {
                if (isStateRefusal(err)) throw err
                recordFailure(healthOwner(connection), accountId, connId, err, err.isAuthError, stremioKeyFingerprint(connection))
                outcomes[connId] = { outcome: 'failed', error: err?.message || String(err) }
                fastify.log.warn({ category: 'Reconciler' }, `[${accountId}] ${connection.platform} push failed: ${err.message}`)
            }
        }

        trace('reconciler', 'reconcileAccount.complete', { accountId, changes: changes.length, platforms: changes.map(c => c.platform), timing: Date.now() - start })
        return { changes, canonical, outcomes }
    }

    const enforceAccount = async (accountId, connections, canonical, opts = {}) => {
        const { stremioWriter, requiredUrls, requiredActiveUrl } = opts
        const authoritativeMembership = opts.authoritativeMembership === true
        tickCycleCounter(accountId)
        const canon = (Array.isArray(canonical) ? canonical : []).filter(a => opts.preserveLiveChain || a?.flags?.enabled !== false)
        const start = Date.now()
        trace('reconciler', 'enforceAccount.start', { accountId, canonicalCount: canon.length })
        const synced = []
        const syncedIds = []

        // The saved hub list is authoritative membership. A target it does not
        // carry was removed on purpose, so a provider still having it live must
        // never authorize a write (that would re-publish the removed member).
        const canonUrlOf = (a) => normalizeUrl(a?.transportUrl || a?.url || '')
        const authoritativeUrls = authoritativeMembership
            ? new Set((Array.isArray(canonical) ? canonical : []).map(canonUrlOf).filter(Boolean))
            : null
        const authoritativeTarget = authoritativeMembership ? normalizeUrl(requiredActiveUrl || '') : ''
        if (authoritativeTarget && !canon.some(a => canonUrlOf(a) === authoritativeTarget)) {
            fastify.log.warn({ category: 'Reconciler' }, `[${accountId}] Chain guard: the saved list does not carry the active target; skipping write.`)
            trace('reconciler', 'enforceAccount.chainGuard', { accountId, reason: 'authoritative-missing-target' })
            return { synced: [], syncedIds: [], connectionStates: getConnectionStates(accountId, ownerOf(connections)), chainGuardSkipped: true, recoveredAddons: [], conflictHolds: {} }
        }

        // Chain guard (spec F2): an enforced list that would drop every managed
        // chain member (all disabled -> "neither installed") or lose the active
        // tier must never reach a platform - EXCEPT when the dropped member is a
        // deliberate destination exclusion for THAT connection: the tolerant twin
        // (chainGuardFailureWithExclusions) waives exactly those, never globally
        // disabling the chain and never demanding a backup be enabled to
        // compensate. The guard now runs PER CONNECTION on that connection's
        // projected list; a data problem must not back off the connection
        // (skip means NO write, NO recordSuccess, NO recordFailure).
        const configuredChains = Array.isArray(opts.managedChains) && opts.managedChains.length > 0
            ? opts.managedChains
            : (Array.isArray(requiredUrls) && requiredUrls.length > 0 ? [{ urls: requiredUrls, target: requiredActiveUrl }] : [])
        const preserved = new Set((Array.isArray(opts.preserveUrls) ? opts.preserveUrls : []).map(normalizeUrl).filter(Boolean))
        const managedChains = opts.preserveLiveChain
            ? []
            : configuredChains.filter(chain => !preserved.has(normalizeUrl(chain.target || '')))
                .map(chain => ({ ...chain, urls: (chain.urls || []).filter(url => !preserved.has(normalizeUrl(url))) }))
        let chainGuardSkipped = false
        let recoveredAddons = []
        const conflictHolds = {}
        // Connection-only pruning evidence: per connection, the live-read size and the
        // enabled/unmanaged/non-excluded snapshot URLs the write dropped.
        const pruneStates = new Map()

        for (const connection of (connections || []).filter(c => c.enabled && c.platform !== 'realstream')) {
            const connId = connection.id
            if (shouldSkip(accountId, connection)) {
                fastify.log.debug({ category: 'Reconciler' }, `[${accountId}] Skipping ${connection.platform} (${connId}): in backoff`)
                continue
            }
            try {
                // Per-connection destination projection: the enforced write carries
                // this login's effective list (canon minus its exclusions). Canon
                // non-empty with an EMPTY effective list is a policy-authorized
                // clear - the write removes the target's excluded copies.
                // The guard's PRE list is the unfiltered canon: the exclusion
                // explanation ("every canon-carried member was deliberately
                // excluded HERE") is only derivable against the pre-projection set.
                let effective = connectionEffectiveAddons(canon, connection)
                const excludedUrls = connectionExcludedUrls(canonical, connection)
                const foreignUrls = new Set((Array.isArray(opts.foreignChainUrls) ? opts.foreignChainUrls : []).map(normalizeUrl).filter(Boolean))
                // A chain that is completely absent from the canonical snapshot
                // may be rehydrated by the in-slot live mirror. Keep the early
                // guard strict for every chain that has carried members; defer
                // only explicitly named foreign/rehydrated chains.
                const preManagedChains = managedChains.filter(chain => {
                    const members = (chain?.urls || []).map(normalizeUrl).filter(Boolean)
                    const target = normalizeUrl(chain?.target || '')
                    const carriesTarget = !!target && canon.some(a => normalizeUrl(a?.transportUrl || '') === target)
                    const deferred = members.length > 0 && members.every(url => foreignUrls.has(url)) && !carriesTarget
                    return !deferred
                })
                const preFailure = chainGuardFailureWithExclusions(canon, effective, preManagedChains, excludedUrls)
                if (preFailure) {
                    fastify.log.warn({ category: 'Reconciler' }, `[${accountId}] Chain guard: enforced list drops a managed chain (${preFailure}); skipping write.`)
                    trace('reconciler', 'enforceAccount.chainGuard', { accountId, platform: connection.platform, chains: managedChains.length, failure: preFailure })
                    chainGuardSkipped = true
                    continue
                }
                // Stremio is one target among enabled connections, never a privileged axis:
                // an explicit writer is honored when given, otherwise it writes like any platform.
                if (connection.platform === 'stremio' && !isHydraOutbound(connection) && stremioWriter) {
                    if (canon.length === 0) continue
                    if (opts.canWrite && !await opts.canWrite()) { chainGuardSkipped = true; continue }
                    try {
                        await stremioWriter(connection)
                    } catch (err) {
                        if (err?.code === 'contested_by_other_writer') {
                            conflictHolds[connId] = err.conflict
                            chainGuardSkipped = true
                            continue
                        }
                        throw err
                    }
                } else {
                    if (canon.length === 0) continue
                    const driver = await loadDriver(connection.platform, connection.credentials || {}, connection)
                    if (!driver) continue
                    const pruneState = opts.pruneUnmanagedLive ? { liveCount: 0, pruned: [] } : null
                    const outcome = await writePlatformAddons(driver, connection, effective, 'enforce', async (list) => {
                        const merged = await reconcileForeignChains(driver, connection, list, requiredUrls, opts.foreignChainUrls, excludedUrls, managedChains, opts.preserveUrls, opts.observeLive, opts.preserveLiveChain, pruneState, opts.platformRead, authoritativeUrls, canonical)
                        if (merged?.conflict) {
                            conflictHolds[connId] = merged.conflict
                            return { skip: true, reason: 'contested_by_other_writer' }
                        }
                        if (merged === null) return { skip: true, reason: 'The live collection could not be read to preserve contested addons.' }
                        // Belt-and-braces: no merge step may ride an excluded row
                        // back onto this connection's write (E2).
                        const finalList = excludedUrls.size > 0
                            ? merged.filter(a => !excludedUrls.has(normalizeUrl(a?.transportUrl || a?.url || '')))
                            : merged
                        // The foreign mirror rebuilds sibling-chain member sets from the
                        // live platform: a canon-carried FOREIGN member absent from the
                        // merged list is a by-design drop, not an accidental one.
                        const urlOf = (a) => normalizeUrl(a?.transportUrl || a?.url || '')
                        const preSet = new Set((list || []).map(urlOf).filter(Boolean))
                        const canonSet = new Set((canon || []).map(urlOf).filter(Boolean))
                        const postSet = new Set((finalList || []).map(urlOf).filter(Boolean))
                        const byDesign = new Set()
                        for (const u of (Array.isArray(opts.foreignChainUrls) ? opts.foreignChainUrls : [])) {
                            const norm = normalizeUrl(u)
                            if (norm && (preSet.has(norm) || canonSet.has(norm)) && !postSet.has(norm)) byDesign.add(norm)
                        }
                        const failure = chainGuardFailureWithExclusions(canon, finalList, managedChains, excludedUrls, byDesign)
                        if (failure) {
                            fastify.log.warn({ category: 'Reconciler' }, `[${accountId}] Chain guard: merged list would drop a managed chain (${failure}); skipping write.`)
                            return { skip: true, reason: failure }
                        }
                        const canonicalUrls = new Set((list || []).map(urlOf).filter(Boolean))
                        recoveredAddons = finalList.filter(row => {
                            const url = urlOf(row)
                            return url && !canonicalUrls.has(url) && (connection.platform !== 'nuvio' || orderRowEnabled(row))
                        })
                        if (opts.canWrite && !await opts.canWrite()) return { skip: true, reason: 'Rule was paused or removed.' }
                        return { list: finalList }
                    }, opts.workerFence, opts.platformRead)
                    if (outcome && outcome.skipped) {
                        chainGuardSkipped = true
                        continue
                    }
                    if (pruneState) pruneStates.set(connId, pruneState)
                }
                recordSuccess(healthOwner(connection), accountId, connId)
                synced.push(connection.platform)
                syncedIds.push(connId)
            } catch (err) {
                if (isStateRefusal(err)) throw err
                recordFailure(healthOwner(connection), accountId, connId, err, err.isAuthError, stremioKeyFingerprint(connection))
                fastify.log.warn({ category: 'Reconciler' }, `[${accountId}] ${connection.platform} push failed: ${err.message}`)
            }
        }

        // Shrink the shared snapshot only when EVERY targeted connection proved the
        // removal with a non-empty live read: a target that was skipped, failed or
        // read empty leaves the row in place. A row still live (or excluded) on any
        // target is never in every removed set, so it survives too.
        let prunedUrls = []
        if (opts.pruneUnmanagedLive && pruneStates.size > 0) {
            const targetIds = (connections || []).filter(c => c.enabled && c.platform !== 'realstream').map(c => c.id)
            const states = targetIds.map(id => pruneStates.get(id))
            if (states.length > 0 && states.every(s => s && s.liveCount > 0)) {
                const prunedSets = states.map(s => new Set(s.pruned))
                let common = prunedSets[0]
                for (let i = 1; i < prunedSets.length; i++) common = new Set([...common].filter(u => prunedSets[i].has(u)))
                prunedUrls = [...common]
            }
        }

        trace('reconciler', 'enforceAccount.complete', { accountId, synced, timing: Date.now() - start })
        return { synced, syncedIds, connectionStates: getConnectionStates(accountId, ownerOf(connections)), chainGuardSkipped, recoveredAddons, conflictHolds, ...(opts.pruneUnmanagedLive ? { prunedUrls } : {}) }
    }

    // Nuvio instances that reject the optional plugins table; skip after the first 401
    const nuvioPluginsUnsupported = new Set()
    // Per workspace and connection: another workspace using the same connection id never switches this one's plugins off.
    const pluginKey = (connection) => JSON.stringify([connection.syncUser ?? null, connection.id])
    const MAX_PLUGIN_REFUSALS = 10000
    const rememberPluginRefusal = (key) => {
        nuvioPluginsUnsupported.delete(key)
        if (nuvioPluginsUnsupported.size >= MAX_PLUGIN_REFUSALS) nuvioPluginsUnsupported.delete(nuvioPluginsUnsupported.values().next().value)
        nuvioPluginsUnsupported.add(key)
    }

    const reconcilePlugins = async (accountId, connection, opts = {}) => {
        if (connection.platform !== 'nuvio') return
        if (!connection.enabled) return
        if (shouldSkip(accountId, connection, { consume: false })) return
        if (nuvioPluginsUnsupported.has(pluginKey(connection))) return

        const driver = await loadDriver(connection.platform, connection.credentials || {}, connection)
        if (!driver || !driver.readPlugins) return
        if (!connection.credentials?.accessToken) return

        const canonicalPlugins = connection.pluginList || []

        try {
            const platformPlugins = await driver.readPlugins(
                connection.credentials.accessToken,
                connection.credentials.profileId
            )

            const canonicalUrls = new Set(canonicalPlugins.map(p => normalizeUrl(p.url)))
            const platformUrls = new Set(platformPlugins.map(p => normalizeUrl(p.url)))

            const needsPush = platformUrls.size !== canonicalUrls.size ||
                [...canonicalUrls].some(u => !platformUrls.has(u)) ||
                [...platformUrls].some(u => !canonicalUrls.has(u))

            if (needsPush && canonicalPlugins.length > 0) {
                // Write boundary: a blocked owner (or any canWrite refusal) skips the
                // push entirely, without punishing the connection state.
                if (opts.canWrite && !await opts.canWrite()) return
                await driver.writePlugins(
                    connection.credentials.accessToken,
                    canonicalPlugins,
                    connection.credentials.profileId
                )
            }
            recordSuccess(healthOwner(connection), accountId, connection.id)
        } catch (err) {
            if (isStateRefusal(err)) throw err
            if (err.isAuthError) {
                // Token was just refreshed, so this 401 means plugins aren't offered on this instance
                rememberPluginRefusal(pluginKey(connection))
                fastify.log.debug({ category: 'Reconciler' }, `[${accountId}] Nuvio plugins unavailable on this instance (auth rejected); skipping plugin sync.`)
                return
            }
            recordFailure(healthOwner(connection), accountId, connection.id, err, false)
            fastify.log.warn({ category: 'Reconciler' }, `[${accountId}] Nuvio plugin sync failed: ${err.message}`)
        }
    }

    // Deep-audit read path for connection-only rules: returns each connection's live
    // collection via the same driver/read machinery as reconcileAccount, without
    // writing. A connection in backoff is skipped, never fought. Read errors surface as
    // skipped entries with no recordFailure - the audit observes, it does not punish.
    const auditConnections = async (accountId, connections, opts = {}) => {
        const targets = (connections || []).filter(c => c.enabled && c.platform !== 'realstream')
        // Strictly read-only per connection, so a bounded fan-out only shortens the
        // wait: each result keeps its slot and each failure stays its own entry.
        const limit = Math.min(Math.max(1, Number(opts.concurrency) || 4), 8)
        return mapLimit(targets, limit, async (connection) => {
            const connId = connection.id
            if (shouldSkip(accountId, connection, { consume: false })) {
                return { connectionId: connId, platform: connection.platform, skipped: 'backoff' }
            }
            try {
                const driver = await loadDriver(connection.platform, connection.credentials || {}, connection)
                if (!driver) {
                    return { connectionId: connId, platform: connection.platform, skipped: 'no-driver' }
                }
                const addons = await readPlatformAddons(driver, connection, opts.platformRead)
                return { connectionId: connId, platform: connection.platform, addons: Array.isArray(addons) ? addons : [] }
            } catch (err) {
                trace('reconciler', 'audit-connection-error', { accountId, connectionId: connId, error: err?.message || String(err) })
                return { connectionId: connId, platform: connection.platform, skipped: 'read-error' }
            }
        })
    }

    const ownedEntries = (owner, accountId) => [...(connectionState.get(stateKey(owner, accountId)) || [])]
        .map(([connectionId, state]) => ({ connectionId, state }))

    const getConnectionStates = (accountId, owner) => {
        const states = {}
        for (const { connectionId, state } of ownedEntries(owner, accountId)) {
            const { failedKey: _failedKey, seenAt: _seenAt, ...visible } = state
            states[connectionId] = visible
        }
        return states
    }

    // A Stremio expiry recorded for an older key says nothing about the key the owner stores now.
    const currentConnectionStates = async (accountId, syncUser) => {
        if (!syncUser) return {}
        const states = getConnectionStates(accountId, syncUser)
        const keyed = ownedEntries(syncUser, accountId).filter(({ state }) => state.status === 'expired' && state.failedKey)
        if (keyed.length === 0) return states
        let connections
        try { connections = await resolveConnections(accountId, syncUser) } catch { return states }
        for (const { connectionId: connId, state } of keyed) {
            const current = stremioKeyFingerprint((connections || []).find(c => c.id === connId))
            if (current && current !== state.failedKey && states[connId]) states[connId] = { ...states[connId], status: 'active', lastError: null }
        }
        return states
    }

    // Dashboard repair helpers: auth-cooldown (status expired) and backoff state are
    // keyed per (account, connection) with no owner on the key, and two owners may
    // share a platform account id. Ownership is resolved to the exact connection
    // identities the owner's credentials and rules produce (mirroring the ids
    // resolveConnections builds), and state keys match by both parts, never by
    // account id alone. One predicate drives the dry run and the run; healthy
    // connection state is preserved. Zero DB writes.
    const ownerConnectionKeys = async (syncUser) => {
        const keys = new Map()
        const add = (accountId, connId) => keys.set(JSON.stringify([accountId, connId]), { key: stateKey(syncUser, accountId), connId })
        const creds = await db.query('SELECT account_id, connection_id, credential_type FROM server_credentials WHERE sync_user = $1', [syncUser])
        for (const row of creds) {
            if (!row.account_id) continue
            const type = row.credential_type || 'stremio'
            const connId = row.connection_id || `${row.account_id}:${type}`
            add(row.account_id, connId)
        }
        const rules = await db.query('SELECT account_id, connection_id, platform, auth_key FROM autopilot_rules WHERE owner_sync_user = $1', [syncUser])
        for (const row of rules) {
            if (!row.account_id) continue
            // A rule bound to a connection owns exactly that connection's identity.
            if (row.connection_id) {
                add(row.account_id, row.connection_id)
                continue
            }
            // Only a genuinely legacy unlabelled row is the synthetic Stremio target, and
            // only with a Stremio auth key: no key is no evidence of a Stremio login.
            const platform = row.platform ? String(row.platform).toLowerCase() : null
            if (platform === 'stremio' || (!platform && row.auth_key)) add(row.account_id, `${row.account_id}:stremio`)
        }
        return [...keys.values()]
    }

    const loginBackoffEntry = (state) => (state.status === 'expired' && state.lastErrorAt != null)
        || state.consecutiveFailures >= BACKOFF_THRESHOLD
        || state.skipCyclesRemaining > 0

    const loginBackoffSummaryForOwner = async (syncUser) => {
        const owned = await ownerConnectionKeys(syncUser)
        let entries = 0
        let authCooldown = 0
        let backoff = 0
        for (const { key, connId } of owned) {
            const state = connectionState.get(key)?.get(connId)
            if (!state || !loginBackoffEntry(state)) continue
            entries++
            if (state.status === 'expired' && state.lastErrorAt != null) authCooldown++
            else backoff++
        }
        return { entries, authCooldown, backoff }
    }

    const resetLoginBackoffForOwner = async (syncUser) => {
        const owned = await ownerConnectionKeys(syncUser)
        let cleared = 0
        for (const { key, connId } of owned) {
            const state = connectionState.get(key)?.get(connId)
            if (!state || !loginBackoffEntry(state)) continue
            deleteState(key, connId)
            cleared++
        }
        return cleared
    }

    // Live-read fallback for Hydra inbound reads: cold start has no canonical row,
    // so read the first enabled native connection. Null lets the caller fall through.
    const readAccountAddons = async (accountId, syncUser, opts = {}) => {
        const connections = await resolveConnections(accountId, syncUser, opts.readCache || null)
        const targets = (connections || []).filter(c => c.enabled && c.platform !== 'realstream' && c.platform !== 'stremio')
        for (const connection of targets) {
            try {
                const driver = await loadDriver(connection.platform, connection.credentials || {}, connection)
                if (!driver) continue
                const addons = await readPlatformAddons(driver, connection, opts.platformRead)
                if (Array.isArray(addons)) return { platform: connection.platform, connectionId: connection.id, addons }
            } catch (err) {
                if (isStateRefusal(err)) throw err
                fastify.log.warn({ category: 'Reconciler' }, `[${accountId}] ${connection.platform} read for Hydra failed: ${err.message}`)
            }
        }
        return null
    }

    return {
        reconcileAccount,
        enforceAccount,
        readAccountAddons,
        reconcilePlugins,
        auditConnections,
        resolveConnections,
        getConnectionStates,
        currentConnectionStates,
        recordSuccess,
        recordFailure,
        getState,
        loginBackoffSummaryForOwner,
        resetLoginBackoffForOwner,
    }
}
