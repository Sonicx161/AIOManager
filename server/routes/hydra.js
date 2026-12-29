import { createHash } from 'node:crypto'
import db from '../db.js'
import { hashApiKey } from '../api-keys.js'
import { isSafeUrl, isSafeUrlResolved } from '../utils/ssrf.js'
import { decrypt, encrypt } from '../crypto.js'
import { openListText, sealListText } from '../lib/compressed-seal.js'
import { FALLBACK_KEYS, PRIMARY_KEY } from '../keys.js'
import { ownerSaveDb } from '../autopilot/write-tripwire.js'
import { nextRuleVersion } from '../autopilot/v1/rule-version.js'
import { invalidateAccountLiveRead, invalidateAccountPlatformReads } from '../autopilot/v1/cycle-cache.js'
import { VERSION } from '../config.js'
import { enqueueProxyRequest } from '../proxy-queue.js'
import { guardedResilientFetch, guardedWebFetch } from '../utils/safe-fetch.js'
import { writeEncryptedIfChanged } from '../db-guards.js'
import { canonicalAddonSelectorQuery, normalizeAddonUrl } from '../utils/addon-url.js'
import { normalizeHydraAddonInput } from '../utils/addon-shape.js'
import { isExcludedFromDestinations } from '../utils/addon-destinations.js'
import { loadAccountDestinations, migrateAccountDestinationPolicy } from '../lib/addon-destination-store.js'
import { getLatestStremioCredential, resolveStremioConnectionIdentity } from '../lib/stremio-credentials.js'
import { resolveCanonicalAuthority } from '../lib/canonical-authority.js'
import { invalidateCanonicalAddons, readCanonicalCached, rememberCanonicalAuthKey } from '../hydra/canonical-cache.js'
import { addonActionUrlKey, recordAddonActions, withHydraAccountLock } from '../lib/addon-actions.js'
import { withStremioWriteLock } from '../lib/stremio-write-lock.js'
import { isReadOnlyReplica } from '../config.js'
import { assertAccountActive, assertWritablePrimary, ownerCanWriteOrFail, AuthStateError, StateUnavailableError, ReadOnlyReplicaError } from '../admin/account-state.js'

const HYDRA_SPEC_VERSION = '1.0.0'
const MAX_ADDON_URL_LENGTH = 2048
const MAX_ADDONS_IN_COLLECTION = 500
const LAST_USED_COALESCE_MS = 60_000

let logger = console

function isUniqueViolation(err) {
    const code = String(err?.code || '')
    return code === '23505' || code.startsWith('SQLITE_CONSTRAINT')
}

function decodeSegment(segment) {
    try {
        return decodeURIComponent(segment).toLowerCase()
    } catch {
        return segment.toLowerCase()
    }
}

function aiostreamsIdentity(raw) {
    try {
        const url = new URL(raw)
        const match = url.pathname.match(/^(.*)\/stremio\/(?:u\/([^/]+)|([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/[^/]+)(?:\/v\/([^/]+))?\/manifest\.json\/?$/i)
        if (!match) return null
        const base = match[3]
            ? `uuid:${match[3].toLowerCase()}`
            : `alias:${url.origin.toLowerCase()}${match[1]}/stremio/u/${decodeSegment(match[2])}`
        const variant = match[4] ? `/v/${decodeSegment(match[4])}` : ''
        return `${base}${variant}${canonicalAddonSelectorQuery(url.search.slice(1))}`
    } catch {
        return null
    }
}

const AIOM_UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'

// AIOMetadata shares one manifest.id across every config and profile, so identity is the
// UUID plus its /t/<tag> profile path and any selector query.
function aiometadataIdentity(raw) {
    try {
        const url = new URL(raw)
        const match = url.pathname.match(new RegExp(`^(.*)\\/stremio\\/(${AIOM_UUID})(?:\\/t\\/([^/]+))?\\/manifest\\.json\\/?$`, 'i'))
        if (!match) return null
        const tag = match[3] ? `/t/${decodeSegment(match[3])}` : ''
        return `aiom:${url.origin.toLowerCase()}${match[1]}/stremio/${match[2].toLowerCase()}${tag}${canonicalAddonSelectorQuery(url.search.slice(1))}`
    } catch {
        return null
    }
}

function addonInstanceIdentity(raw) {
    const aios = aiostreamsIdentity(raw)
    if (aios) return { family: aios.startsWith('uuid:') ? 'aios-uuid' : 'aios-alias', key: aios }
    const aiom = aiometadataIdentity(raw)
    if (aiom) return { family: 'aiom', key: aiom }
    return null
}

const urlOrigin = (normalized) => {
    try { return new URL(normalized).origin.toLowerCase() } catch { return '' }
}
const urlSelector = (normalized) => {
    const index = normalized.indexOf('?')
    return index >= 0 ? normalized.slice(index + 1) : ''
}

// Matches an incoming /hydra/reinstall URL against installed addons without collapsing
// distinct variants, UUIDs, profiles or selector queries, while still refusing ambiguous
// legacy/alias swaps and never overwriting a different instance by manifest.id alone.
function resolveReinstallTarget(current, fetchUrl, manifest) {
    const rows = Array.isArray(current) ? current : []
    const rowUrl = (a) => typeof a?.transportUrl === 'string' ? a.transportUrl : typeof a?.url === 'string' ? a.url : ''
    const target = normalizeAddonUrl(typeof fetchUrl === 'string' ? fetchUrl : '')
    const exactIdx = rows.findIndex(a => normalizeAddonUrl(rowUrl(a)) === target)
    if (exactIdx >= 0) return { matchIdx: exactIdx }

    const incoming = typeof fetchUrl === 'string' ? addonInstanceIdentity(fetchUrl) : null
    if (incoming) {
        const matches = rows.map((a, i) => addonInstanceIdentity(rowUrl(a))?.key === incoming.key ? i : -1).filter(i => i >= 0)
        if (matches.length > 1) return { conflict: 'Multiple addons share this addon identity.' }
        if (matches.length === 1) return { matchIdx: matches[0] }
    }

    if (manifest?.id) {
        const matches = rows.map((a, i) => (a?.manifest?.id || a?.id) === manifest.id ? i : -1).filter(i => i >= 0)
        if (matches.length > 0) {
            if (incoming) {
                // A known instance may only share a manifest.id with other known, distinct
                // instances of its own family; anything else could be a different addon
                // behind the same id.
                const existingIdentities = matches.map(i => addonInstanceIdentity(rowUrl(rows[i])))
                const ambiguous = existingIdentities.some(existing => !existing || existing.family !== incoming.family) ||
                    new Set(existingIdentities.map(existing => existing.key)).size !== existingIdentities.length
                if (ambiguous) return { conflict: 'The matching addon instance could not be determined.' }
                return { matchIdx: -1 }
            }
            if (matches.length > 1) return { conflict: 'Multiple addons share this manifest ID; provide a matching addon URL.' }
            const existing = rows[matches[0]]
            const existingKey = normalizeAddonUrl(rowUrl(existing))
            if (addonInstanceIdentity(rowUrl(existing)) ||
                urlOrigin(existingKey) !== urlOrigin(target) ||
                urlSelector(existingKey) !== urlSelector(target)) {
                return { conflict: 'The matching addon instance could not be determined.' }
            }
            return { matchIdx: matches[0] }
        }
    }

    return { matchIdx: -1 }
}

const isValidAddonUrl = (url) =>
    typeof url === 'string' &&
    url.length <= MAX_ADDON_URL_LENGTH &&
    isSafeUrl(url)

const isValidLogoUrl = (url) =>
    typeof url === 'string' &&
    url.length <= MAX_ADDON_URL_LENGTH &&
    isSafeUrl(url)

async function lookupAccountByApiKey(request, reply) {
    const rawKey = request.headers['x-api-key']
    if (!rawKey || typeof rawKey !== 'string') {
        reply.code(401).send({ error: 'unauthorized', message: 'Missing X-API-Key header' })
        return null
    }

    const keyHash = hashApiKey(rawKey)
    // The schema allows the same hash under two owners; such a key belongs to nobody and is refused.
    const rows = await db.query(
        'SELECT account_id, sync_user, last_used_at FROM account_api_keys WHERE api_key_hash = $1 LIMIT 2',
        [keyHash]
    )
    const row = rows.length === 1 ? rows[0] : null
    if (!row) {
        reply.code(401).send({ error: 'unauthorized', message: 'Invalid API key' })
        return null
    }

    // Account state gate: after the key resolves its owner, before any use of the row.
    await assertAccountActive(row.sync_user)

    const now = Date.now()
    // A replica never writes, not even best-effort telemetry, against the follower.
    if (!isReadOnlyReplica() && (!row.last_used_at || now - row.last_used_at >= LAST_USED_COALESCE_MS)) {
        db.run(
            'UPDATE account_api_keys SET last_used_at = $1 WHERE api_key_hash = $2 AND sync_user = $3 AND account_id = $4',
            [now, keyHash, row.sync_user, row.account_id]
        ).catch(() => {})
    }

    return row
}

// Calls other than register carry no app name, so they can only be attributed to an app when
// exactly one subscriber exists on the account: the COUNT guard makes the UPDATE a no-op on
// shared accounts. These stamps are classification evidence only - last_seen_at stays exactly
// as on beta, written by register alone. Pull evidence is written only after a successful
// collection read, push evidence only after a successful reinstall, so a 503 never records a
// pull. The guard column is the one being written, which coalesces polling to at most one
// write per window; the threshold is passed pre-computed so the timestamp parameter stays
// bigint on Postgres. Every placeholder occurs exactly once because the SQLite adapter turns
// each occurrence into its own anonymous ?.
const STAMP_SQL = {
    pull: `UPDATE hydra_subscribers
           SET last_pull_at = $1
           WHERE account_id = $2 AND sync_user = $3
             AND (SELECT COUNT(*) FROM hydra_subscribers s WHERE s.account_id = $4 AND s.sync_user = $5) = 1
             AND (last_pull_at IS NULL OR last_pull_at < $6)`,
    push: `UPDATE hydra_subscribers
           SET last_push_at = $1
           WHERE account_id = $2 AND sync_user = $3
             AND (SELECT COUNT(*) FROM hydra_subscribers s WHERE s.account_id = $4 AND s.sync_user = $5) = 1
             AND (last_push_at IS NULL OR last_push_at < $6)`,
}

async function stampSubscriberActivity(account, kind) {
    if (isReadOnlyReplica()) return
    const now = Date.now()
    db.run(STAMP_SQL[kind], [now, account.account_id, account.sync_user || '', account.account_id, account.sync_user || '', now - LAST_USED_COALESCE_MS])
        .catch(err => logger.warn({ category: 'Hydra' }, `Subscriber ${kind} stamp failed: ${err.message}`))
}

// syncUser comes from the API-key lookup, not the request. Every query is scoped to it so a key
// maliciously registered against another user's accountId (account_api_keys is populated from the
// client sync blob) resolves only to the key owner's own data -- never the victim's credentials,
// canonical store, or autopilot rule.

// Hydra consumers poll version/addons frequently; GETs go through the in-memory cache in
// server/hydra/canonical-cache.js. Local Stremio writes (sync push, canonical write, proxy,
// reconciler, autopilot) bust it. Mutation routes always take a fresh read.
export { invalidateCanonicalAddons }

const STREMIO_READ_TIMEOUT_MS = 10_000

function withTimeout(promise, ms, message) {
    let timer
    return Promise.race([
        promise,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms) })
    ]).finally(() => clearTimeout(timer))
}

function getCanonicalAddonsCached(accountId, syncUser, reconciler = null) {
    return readCanonicalCached(accountId, syncUser, () => getCanonicalAddons(accountId, syncUser, reconciler))
}

// Mutations build a full-replace from this, so a read failure must stop the write.
async function readFreshCanonical(account, reply, reconciler = null) {
    try {
        return await getCanonicalAddons(account.account_id, account.sync_user, reconciler)
    } catch (err) {
        logger.error({ err, category: 'Hydra', accountId: account.account_id }, 'Hydra canonical read failed')
        reply.code(503).header('Retry-After', '30')
        return null
    }
}

const UNAVAILABLE = { error: 'unavailable', message: 'Could not read the current addon collection. Try again shortly.' }

async function getCanonicalAddons(accountId, syncUser, reconciler = null) {
    // Stored hub canonical is the authority on every platform (a valid [] included).
    // A damaged row is unreadable authority: fail closed instead of guessing from a
    // live platform, because a mutation would then overwrite the saved intent.
    let stored = null
    const canonical = await db.get(
        'SELECT addon_list FROM account_canonical_addons WHERE account_id = $1 AND sync_user = $2',
        [accountId, syncUser]
    )
    if (canonical?.addon_list) {
        const decrypted = openListText(canonical.addon_list)
        let parsed = null
        let damage = decrypted ? null : 'decrypt'
        if (decrypted) {
            try {
                parsed = JSON.parse(decrypted)
                if (!Array.isArray(parsed)) damage = 'shape'
            } catch {
                damage = 'json'
            }
        }
        // A damaged saved row is unreadable authority, never a reason to fall back to
        // live state: a mutation built from that fallback would overwrite the user's
        // saved intent. Fail closed until the row is repaired.
        if (damage) {
            logger.error({ category: 'Hydra' }, `[${accountId}] Stored addon collection is unreadable (${damage}); refusing to derive state from live platforms.`)
            throw Object.assign(new Error(`Stored addon collection is unreadable (${damage})`), { code: 'canonical_unreadable' })
        }
        stored = parsed
    }

    // One shared authority rule (also used by Autopilot): a readable saved row wins
    // on every platform. Only a legacy account with no saved row may use live
    // Stremio as its best available order. A live read failure throws and stops the
    // write instead of republishing a known-stale row.
    const authority = await resolveCanonicalAuthority({
        db,
        accountId,
        syncUser,
        stored,
        rememberAuthKey: (authKey) => rememberCanonicalAuthKey(authKey, accountId, syncUser),
        readLiveStremio: async (authKey) => {
            const { createStremioDriver } = await import('../providers/stremio-driver.js')
            const driver = createStremioDriver()
            return withTimeout(driver.readAddons(authKey, { repairNull: false }), STREMIO_READ_TIMEOUT_MS, 'Stremio read timed out')
        },
    })
    if (authority.addons !== null) return authority.addons

    // No stored row and no Stremio credential: serve native live, then the latest
    // rule snapshot, then []. A cold Nuvio/Hydra-only account must never read as [].
    if (reconciler?.readAccountAddons) {
        try {
            const live = await reconciler.readAccountAddons(accountId, syncUser)
            if (live && Array.isArray(live.addons)) return live.addons
        } catch (err) {
            if (err instanceof AuthStateError || err instanceof StateUnavailableError || err instanceof ReadOnlyReplicaError) throw err
            logger.warn({ category: 'Hydra' }, `[${accountId}] Native live read failed: ${err.message}`)
        }
    }

    const rules = await db.query(
        'SELECT addon_list FROM autopilot_rules WHERE account_id = $1 AND owner_sync_user = $2 AND is_active = 1 ORDER BY updated_at DESC LIMIT 1',
        [accountId, syncUser]
    )
    if (rules.length > 0 && rules[0].addon_list) {
        const decrypted = openListText(rules[0].addon_list)
        if (decrypted) {
            const parsed = JSON.parse(decrypted)
            if (Array.isArray(parsed) && parsed.length > 0) return parsed
        }
    }

    return []
}

function computeAddonsVersion(hydraAddons) {
    return createHash('sha256').update(JSON.stringify(hydraAddons)).digest('hex').slice(0, 16)
}

function toHydraAddon(raw) {
    const normalized = normalizeHydraAddonInput(raw)
    if (!normalized) return null
    return {
        transportUrl: normalized.transportUrl,
        id: normalized.manifest.id,
        name: normalized.manifest.name,
        version: normalized.manifest.version,
        logo: normalized.manifest.logo,
        enabled: normalized.flags.enabled,
        types: normalized.manifest.types,
        resources: normalized.manifest.resources
    }
}

// Derived Hydra view (projection + JSON.stringify + sha256), memoized on the raw
// collection's array identity. The canonical cache reuses one array object across
// its hits and installs a new one on every refresh or invalidation, so identity is
// exactly entry freshness; a WeakMap keyed by it never outlives the entry and needs
// no manual invalidation. Scope is per (accountId, syncUser) cache entry by
// construction, so nothing is shared across workspaces. Only the polled GETs use
// this; mutation routes build their views from fresh arrays.
const hydraViewByRaw = new WeakMap()
function hydraDerivedView(raw) {
    let view = hydraViewByRaw.get(raw)
    if (!view) {
        const addons = raw.map(toHydraAddon).filter(Boolean)
        view = { addons, version: computeAddonsVersion(addons) }
        hydraViewByRaw.set(raw, view)
    }
    return view
}

const CANONICAL_ONLY_WARNING = 'Written to the AIOManager store only; changes propagate to your Stremio when a logged-in AIOManager client syncs.'

// Destination rules must be current for every external write. A TTL here could
// re-install an addon immediately after its owner excluded a destination.
async function loadCanonicalDestinations(accountId, syncUser) {
    try {
        return (await loadAccountDestinations(db, accountId, syncUser)) || new Map()
    } catch (err) {
        // Unreadable policy is unavailable state, never an empty policy.
        const unavailable = new StateUnavailableError()
        unavailable.cause = err
        throw unavailable
    }
}

function graftStoredDestinations(addons, policyByUrl) {
    if (!policyByUrl || policyByUrl.size === 0) return addons
    return (addons || []).map(a => {
        const url = normalizeAddonUrl(a?.transportUrl || a?.url || '').toLowerCase()
        if (!url || !policyByUrl.has(url)) return a
        return a?.destinations ? a : { ...a, destinations: policyByUrl.get(url) }
    })
}

const addonUrlKey = (a) => normalizeAddonUrl(a?.transportUrl || a?.url || '').toLowerCase()

// A proven alias is the same addon under url normalization (scheme, manifest.json suffix, trailing
// slash, case); a manifest-id match alone never qualifies, so it cannot lift a different config's tombstone.
const isProvenUrlAlias = (a, b) => {
    const aliasKey = (u) => addonActionUrlKey(u).replace(/^https?:\/\//, '')
    return aliasKey(a) !== '' && aliasKey(a) === aliasKey(b) && addonActionUrlKey(a) !== addonActionUrlKey(b)
}

function installEntries(postedUrl, matchedRow) {
    const entries = [{ url: postedUrl, action: 'install' }]
    const matchedUrl = matchedRow?.transportUrl || matchedRow?.url
    if (matchedUrl && isProvenUrlAlias(matchedUrl, postedUrl)) {
        entries.push({ url: matchedUrl, action: 'install' })
    }
    return entries
}

function nonEmptyFields(obj) {
    const out = {}
    for (const [k, v] of Object.entries(obj || {})) {
        if (v === '' || v == null || (Array.isArray(v) && v.length === 0)) continue
        out[k] = v
    }
    return out
}

// Overlay a PUT row on the current row with the same URL. Only the manifest and the
// enabled flag come from the request.
function mergePutRows(addons, current) {
    const currentByUrl = new Map()
    for (const a of current || []) {
        const key = addonUrlKey(a)
        if (key && !currentByUrl.has(key)) currentByUrl.set(key, a)
    }
    const merged = []
    const indexByUrl = new Map()
    for (const raw of addons) {
        const n = normalizeHydraAddonInput(raw)
        if (!n) continue
        const key = addonUrlKey(n)
        const base = currentByUrl.get(key)
        const sentManifest = raw.manifest && typeof raw.manifest === 'object' && !Array.isArray(raw.manifest) ? raw.manifest : {}
        const row = {
            ...(base || {}),
            transportUrl: n.transportUrl,
            manifest: { ...(base?.manifest || n.manifest), ...sentManifest, ...nonEmptyFields(n.manifest) },
            flags: { ...(base?.flags || {}), enabled: n.flags.enabled }
        }
        if (key && indexByUrl.has(key)) {
            merged[indexByUrl.get(key)] = row
        } else {
            if (key) indexByUrl.set(key, merged.length)
            merged.push(row)
        }
    }
    return merged
}

// Actual platform membership for a read-only response (install-already-present):
// Stremio when the server holds its credential, every enabled native connection.
async function currentPlatformMembership(account, reconciler) {
    const platforms = []
    const cred = await getLatestStremioCredential(account.account_id, account.sync_user || '')
    if (cred?.auth_key) platforms.push('stremio')
    if (reconciler?.resolveConnections) {
        try {
            const connections = await reconciler.resolveConnections(account.account_id, account.sync_user || '')
            for (const connection of connections || []) {
                if (!connection.enabled || connection.platform === 'realstream') continue
                if (!platforms.includes(connection.platform)) platforms.push(connection.platform)
            }
        } catch (err) {
            logger.warn({ category: 'Hydra' }, `[${account.account_id}] Could not resolve platform membership: ${err.message}`)
        }
    }
    return platforms
}

function propagationFields(value, failedPlatforms = []) {
    const propagatedTo = Array.isArray(value) ? value : value === 'stremio' ? ['stremio'] : []
    const failed = [...new Set(failedPlatforms)].filter(p => p && !propagatedTo.includes(p))
    if (propagatedTo.length === 0) {
        return { propagatedTo: [], ...(failed.length > 0 ? { failedPlatforms: failed } : {}), warning: CANONICAL_ONLY_WARNING }
    }
    if (failed.length > 0) {
        return {
            propagatedTo,
            failedPlatforms: failed,
            warning: `Some platforms could not be updated: ${failed.join(', ')}. The canonical collection was saved.`
        }
    }
    return { propagatedTo }
}

export async function migrateRuleUrls(conn, account, oldUrl, newUrl, manifest, write) {
    const rules = await conn.query('SELECT id, priority_chain, active_url, addon_list FROM autopilot_rules WHERE account_id = $1 AND owner_sync_user = $2', [account.account_id, account.sync_user || ''])
    const oldKey = normalizeAddonUrl(oldUrl)
    const same = value => typeof value === 'string' && normalizeAddonUrl(value) === oldKey
    const updates = []
    for (const rule of rules) {
        const chain = rule.priority_chain ? JSON.parse(decrypt(rule.priority_chain, FALLBACK_KEYS) || 'null') : []
        const active = rule.active_url ? decrypt(rule.active_url, FALLBACK_KEYS) : null
        if (!Array.isArray(chain) || (rule.active_url && !active)) throw new Error('Autopilot rule state is unreadable')
        const list = rule.addon_list ? JSON.parse(openListText(rule.addon_list) || 'null') : null
        if (rule.addon_list && !Array.isArray(list)) throw new Error('Autopilot addon list is unreadable')
        const chainChanged = chain.some(same)
        const activeChanged = same(active)
        const listChanged = list?.some(addon => same(addon?.transportUrl || addon?.url))
        if (!chainChanged && !activeChanged && !listChanged) continue
        if (!write) continue
        const nextChain = chain.map(url => same(url) ? newUrl : url)
        const nextActive = same(active) ? newUrl : active
        const nextList = list?.map(addon => same(addon?.transportUrl || addon?.url) ? { ...addon, transportUrl: newUrl, manifest } : addon)
        updates.push([
            chainChanged ? encrypt(JSON.stringify(nextChain), PRIMARY_KEY) : rule.priority_chain,
            activeChanged ? encrypt(nextActive, PRIMARY_KEY) : rule.active_url,
            listChanged ? sealListText(JSON.stringify(nextList)) : rule.addon_list,
            Date.now(), rule.id,
        ])
    }
    if (updates.length === 0) return
    const runner = ownerSaveDb(account.sync_user || '', conn)
    // SQLite keeps the local per-row writes; Postgres writes one multi-row
    // statement per chunk, with the same owner guard and version bump per row.
    if (db.type !== 'postgres') {
        for (const [priorityChain, activeUrl, addonList, at, ruleId] of updates) {
            await runner.run(`UPDATE autopilot_rules SET priority_chain = $1, active_url = $2, addon_list = $3, updated_at = ${nextRuleVersion('$4')} WHERE id = $5 AND account_id = $6 AND owner_sync_user = $7`, [
                priorityChain, activeUrl, addonList, at, ruleId, account.account_id, account.sync_user || ''
            ])
        }
        return
    }
    for (let i = 0; i < updates.length; i += 100) {
        const chunk = updates.slice(i, i + 100)
        const tuples = chunk.map((_, j) => {
            const base = j * 5
            return `(CAST($${base + 1} AS TEXT), CAST($${base + 2} AS TEXT), CAST($${base + 3} AS TEXT), CAST($${base + 4} AS BIGINT), CAST($${base + 5} AS TEXT))`
        }).join(', ')
        const params = chunk.flat()
        params.push(account.account_id, account.sync_user || '')
        const accountIdx = chunk.length * 5 + 1
        await runner.run(
            `UPDATE autopilot_rules AS r SET priority_chain = v.priority_chain, active_url = v.active_url, addon_list = v.addon_list,
                 updated_at = ${nextRuleVersion(`v.updated_at`, 'r.updated_at')}
             FROM (VALUES ${tuples}) AS v(priority_chain, active_url, addon_list, updated_at, id)
             WHERE r.id = v.id AND r.account_id = $${accountIdx} AND r.owner_sync_user = $${accountIdx + 1}`,
            params
        )
    }
}

// addonActions: [{ url, action }] rows riding the canonical write's transaction.
async function writeCanonicalAddons(account, addons, addonActions = [], migration = null, reconciler = null) {
    const accountId = account.account_id
    const syncUser = account.sync_user || ''
    if (migration) await migrateRuleUrls(db, account, ...migration, false)
    // Write gates: account state is re-checked immediately before the canonical
    // write (and each platform write), so a mid-request block writes neither.
    await assertAccountActive(syncUser)
    assertWritablePrimary()

    // 1. Canonical store first, on every platform, before any target is written.
    await assertAccountActive(syncUser)
    const now = Date.now()
    await db.tx(async (tx) => {
        // Policy must move with the URL before any propagation leg reads it, in this same
        // transaction as the canonical write and the Autopilot rule migration.
        if (migration && normalizeAddonUrl(migration[0]) !== normalizeAddonUrl(migration[1])) {
            const migratedDestinations = await migrateAccountDestinationPolicy(tx, accountId, syncUser, migration[0], migration[1])
            if (migratedDestinations !== undefined) {
                const newKey = normalizeAddonUrl(migration[1])
                const idx = addons.findIndex(a => normalizeAddonUrl(a?.transportUrl || a?.url || '') === newKey)
                if (idx >= 0 && !addons[idx].destinations) addons[idx].destinations = migratedDestinations
            }
        }
        // Upsert first so the write always lands; the key is (sync_user, account_id)
        // so another owner's row for the same account id is never overwritten.
        await tx.run(
            db.type === 'postgres'
                ? 'INSERT INTO account_canonical_addons (account_id, sync_user, updated_at) VALUES ($1, $2, $3) ON CONFLICT (sync_user, account_id) DO NOTHING'
                : 'INSERT OR IGNORE INTO account_canonical_addons (account_id, sync_user, updated_at) VALUES ($1, $2, $3)',
            [accountId, syncUser, now]
        )
        await writeEncryptedIfChanged(
            'account_canonical_addons',
            { sql: 'account_id = $1 AND sync_user = $2', params: [accountId, syncUser] },
            'addon_list',
            JSON.stringify(addons),
            { alsoSet: { sync_user: syncUser, updated_at: now }, runner: tx, decode: openListText, encode: sealListText }
        )
        if (addonActions.length > 0) {
            await recordAddonActions(tx, { syncUser, accountId, entries: addonActions })
        }
        if (migration) await migrateRuleUrls(tx, account, ...migration, true)
    })
    invalidateCanonicalAddons(accountId, syncUser)

    // 2. Fan out per enabled connection. Each leg owns its own failure: a Stremio
    // failure never discards a Nuvio success, and propagatedTo reports what landed.
    const propagatedTo = []
    const failedPlatforms = []
    const pushPlatform = (platform) => {
        if (platform && !propagatedTo.includes(platform)) propagatedTo.push(platform)
    }
    const failPlatform = (platform) => {
        if (platform && !failedPlatforms.includes(platform)) failedPlatforms.push(platform)
    }

    // Stremio leg: policy is enforced (R8), and the Stremio write lock is held only
    // around the actual Stremio write, never around native legs.
    const cred = await getLatestStremioCredential(accountId, syncUser)
    if (cred?.auth_key) {
        const authKey = decrypt(cred.auth_key, FALLBACK_KEYS)
        if (!authKey) throw new Error('Failed to decrypt credentials')
        // Ambiguous identity fails closed rather than guessing a login.
        const identity = await resolveStremioConnectionIdentity(accountId, syncUser, authKey)
        const policyByUrl = await loadCanonicalDestinations(accountId, syncUser)
        const needsExactIdentity = [...policyByUrl.values()].some(policy => policy?.excludedConnections?.length > 0)
        if (identity.ambiguous || (identity.legacy && needsExactIdentity)) {
            // The saved list was written, but this login cannot be identified safely:
            // report the Stremio leg as incomplete instead of implying it synced.
            failPlatform('stremio')
            logger.warn({ category: 'Hydra' }, `[${accountId}] Ambiguous canonical Stremio identity (several connection ids claim the account-level key); skipping the Stremio write instead of a policy-blind one.`)
        } else {
            const target = { platform: 'stremio', connectionId: identity.connectionId }
            const excludedUrls = new Set()
            for (const [url, destinations] of policyByUrl) {
                if (isExcludedFromDestinations(destinations, target)) excludedUrls.add(url)
            }
            const kept = []
            for (const a of addons) {
                const url = normalizeAddonUrl(a?.transportUrl || a?.url || '').toLowerCase()
                if (url && excludedUrls.has(url)) continue
                kept.push(a)
            }
            if (kept.length === 0 && (addons || []).length > 0) {
                logger.info({ category: 'Hydra' }, `[${accountId}] Empty Stremio write-through authorized: every inbound addon is deliberately excluded by destination policy.`)
            }
            const { createStremioDriver } = await import('../providers/stremio-driver.js')
            const driver = createStremioDriver()
            // R9: strip internal destination policy; Stremio has no disabled state.
            const wireRows = kept.filter(a => (a?.flags?.enabled ?? a?.enabled) !== false).map(a => {
                if (!a?.destinations) return a
                const rest = { ...a }
                delete rest.destinations
                return rest
            })
            try {
                await withStremioWriteLock({ accountId, authKey }, async () => {
                    await assertAccountActive(syncUser)
                    await driver.writeAddons(authKey, wireRows)
                })
                pushPlatform('stremio')
            } catch (err) {
                if (err instanceof AuthStateError || err instanceof StateUnavailableError || err instanceof ReadOnlyReplicaError) throw err
                // Never swallow a write error: the platform is reported as failed and
                // the request fails below when nothing else propagated.
                logger.warn({ category: 'Hydra' }, `[${accountId}] Stremio write-through failed after the canonical write: ${err.message}`)
                failPlatform('stremio')
            } finally {
                // A failed or timed-out Set may still have landed.
                invalidateCanonicalAddons(accountId, syncUser)
                invalidateAccountLiveRead(accountId)
                // Wave 1's platformRead cache must never serve pre-write native rows.
                invalidateAccountPlatformReads(accountId)
            }
        }
    }

    // Native legs: the reconciler projects policy per connection (SC-20) and
    // isolates failures, so one platform never discards another's success (SC-19).
    if (reconciler?.enforceAccount) {
        let targets = []
        try {
            const connections = await reconciler.resolveConnections(accountId, syncUser)
            targets = (connections || []).filter(c => c.enabled && c.platform !== 'stremio' && c.platform !== 'realstream')
            if (targets.length > 0) {
                const enforced = graftStoredDestinations(addons, await loadCanonicalDestinations(accountId, syncUser))
                const outcome = await reconciler.enforceAccount(accountId, targets, enforced, { canWrite: () => ownerCanWriteOrFail(syncUser) })
                const synced = new Set(outcome?.synced || [])
                for (const platform of synced) pushPlatform(platform)
                // A non-empty list is a real write: a target that did not sync is a
                // partial failure. An empty list is a deliberate clear the reconciler skips.
                if (addons.length > 0) {
                    for (const target of targets) if (!synced.has(target.platform)) failPlatform(target.platform)
                }
            }
        } catch (err) {
            if (err instanceof AuthStateError || err instanceof StateUnavailableError || err instanceof ReadOnlyReplicaError) throw err
            logger.warn({ category: 'Hydra' }, `[${accountId}] Native propagation after the canonical write failed: ${err.message}`)
            for (const target of targets) failPlatform(target.platform)
        } finally {
            invalidateAccountPlatformReads(accountId)
        }
    }

    // A canonical-only write is allowed (warning); a write that had targets and
    // reached none is a real failure, never a fake 200.
    if (propagatedTo.length === 0 && failedPlatforms.length > 0) {
        throw new Error(`Addon propagation failed for ${failedPlatforms.join(', ')}`)
    }

    return { propagatedTo, failedPlatforms }
}

async function validateManifest(manifestUrl) {
    if (!isSafeUrl(manifestUrl)) {
        return { valid: false, errors: ['Unsafe or private manifest URL'] }
    }
    let res
    try {
        res = await enqueueProxyRequest(manifestUrl, () => guardedResilientFetch(manifestUrl, {
            headers: { 'Accept': 'application/json' },
            timeout: 10000,
            retries: 1,
            maxBytes: 5 * 1024 * 1024
        }))
    } catch (err) {
        if (err.code === 'ssrf-blocked') return { valid: false, errors: ['Unsafe or private manifest URL'] }
        // Transport failures (DNS, timeout, refused/reset) are retryable upstream outages.
        return { valid: false, errors: ['Could not reach addon manifest URL'], upstreamStatus: 503 }
    }
    if (!res.ok) {
        const retryAfter = res.headers.get('retry-after')
        return {
            valid: false,
            errors: [`Manifest fetch returned HTTP ${res.status}`],
            upstreamStatus: res.status,
            retryAfter: retryAfter && /^\d{1,6}$/.test(retryAfter.trim()) ? retryAfter.trim() : undefined
        }
    }
    let manifest
    try {
        manifest = await res.json()
    } catch {
        return { valid: false, errors: ['Manifest is not valid JSON'] }
    }

    const errors = []
    if (!manifest.id || typeof manifest.id !== 'string') errors.push('Missing or invalid "id"')
    if (!manifest.name || typeof manifest.name !== 'string') errors.push('Missing or invalid "name"')
    if (!manifest.version || typeof manifest.version !== 'string') errors.push('Missing or invalid "version"')
    if (!Array.isArray(manifest.resources) || manifest.resources.length === 0) errors.push('Missing or empty "resources"')
    if (!Array.isArray(manifest.types) || manifest.types.length === 0) errors.push('Missing or empty "types"')

    return { valid: errors.length === 0, errors: errors.length > 0 ? errors : undefined, manifest }
}

function manifestFailure(reply, result, message) {
    if (result.upstreamStatus === 429 || result.upstreamStatus === 503) {
        reply.code(503)
        if (result.retryAfter) reply.header('Retry-After', result.retryAfter)
        return { error: 'upstream_unavailable', message: 'The addon server is rate limiting or unavailable. Try again shortly.' }
    }
    reply.code(400)
    return { error: 'bad_request', message }
}

export function registerHydraRoutes(fastify, reconciler = null) {
    logger = fastify.log

    fastify.get('/hydra/status', {
        config: { rateLimit: { max: 120, timeWindow: '1 minute' } }
    }, async () => {
        return {
            name: 'AIOManager',
            version: HYDRA_SPEC_VERSION,
            platformVersion: VERSION,
            capabilities: ['addons', 'sync', 'validate']
        }
    })

    fastify.post('/hydra/register', {
        bodyLimit: 1024 * 10,
        config: { rateLimit: { max: 30, timeWindow: '1 minute' } }
    }, async (request, reply) => {
        const account = await lookupAccountByApiKey(request, reply)
        if (!account) return
        assertWritablePrimary()

        const name = String(request.body?.name || 'Unknown').slice(0, 64)
        const logo = isValidLogoUrl(request.body?.logo) ? request.body.logo : null
        const syncUser = account.sync_user || ''
        const now = Date.now()
        // A stable client id lets one app own its row; absent, identity stays name-based.
        // Long ids are hashed in full so ids differing past the cutoff never collide.
        const rawSubscriberId = typeof request.body?.subscriberId === 'string' && request.body.subscriberId.trim()
            ? request.body.subscriberId.trim()
            : null
        const subscriberId = rawSubscriberId === null
            ? null
            : rawSubscriberId.length > 200
                ? `sha256:${createHash('sha256').update(rawSubscriberId).digest('hex')}`
                : rawSubscriberId

        // One transaction per register: the read-modify-write below can never race
        // another register with the same subscriberId into duplicate rows.
        return await db.tx(async tx => {
            if (subscriberId) {
                const existing = await tx.get(
                    'SELECT id FROM hydra_subscribers WHERE account_id = $1 AND sync_user = $2 AND subscriber_id = $3 LIMIT 1',
                    [account.account_id, syncUser, subscriberId]
                )
                if (existing) {
                    await tx.run('UPDATE hydra_subscribers SET name = $1, logo = $2, last_seen_at = $3 WHERE id = $4', [name, logo, now, existing.id])
                } else {
                    // One-time adoption of a name-only row so an upgraded app keeps its card;
                    // a row already owned by another id is never touched.
                    const legacy = await tx.get(
                        'SELECT id FROM hydra_subscribers WHERE account_id = $1 AND sync_user = $2 AND name = $3 AND subscriber_id IS NULL ORDER BY created_at ASC LIMIT 1',
                        [account.account_id, syncUser, name]
                    )
                    let adopted = null
                    if (legacy) {
                        try {
                            adopted = await tx.bestEffort(() => tx.run('UPDATE hydra_subscribers SET subscriber_id = $1, logo = $2, last_seen_at = $3 WHERE id = $4 AND subscriber_id IS NULL', [subscriberId, logo, now, legacy.id]))
                        } catch (err) {
                            if (!isUniqueViolation(err)) throw err
                        }
                    }
                    if (!adopted?.changes) {
                        // The unique index makes this the last writer for a subscriberId; DO NOTHING
                        // covers every conflict, then the winner row is updated below.
                        await tx.run(
                            `INSERT INTO hydra_subscribers (id, account_id, sync_user, name, logo, created_at, last_seen_at, subscriber_id)
                             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                             ON CONFLICT DO NOTHING`,
                            [JSON.stringify([syncUser, account.account_id, 'sid', subscriberId]), account.account_id, syncUser, name, logo, now, now, subscriberId]
                        )
                        const winner = await tx.get(
                            'SELECT id FROM hydra_subscribers WHERE account_id = $1 AND sync_user = $2 AND subscriber_id = $3 LIMIT 1',
                            [account.account_id, syncUser, subscriberId]
                        )
                        if (winner) await tx.run('UPDATE hydra_subscribers SET name = $1, logo = $2, last_seen_at = $3 WHERE id = $4', [name, logo, now, winner.id])
                    }
                }
                return { ok: true, subscriberId }
            }

            // Scoped to the key owner: another user's row for the same accountId is never
            // updated. Rows claimed by a stable id belong to that app and are left alone.
            const updated = await tx.run(
                'UPDATE hydra_subscribers SET logo = $1, last_seen_at = $2 WHERE account_id = $3 AND sync_user = $4 AND name = $5 AND subscriber_id IS NULL',
                [logo, now, account.account_id, syncUser, name]
            )
            if (!updated?.changes) {
                await tx.run(
                    `INSERT INTO hydra_subscribers (id, account_id, sync_user, name, logo, created_at, last_seen_at)
                     VALUES ($1, $2, $3, $4, $5, $6, $7)
                     ON CONFLICT (id) DO NOTHING`,
                    [JSON.stringify([syncUser, account.account_id, name]), account.account_id, syncUser, name, logo, now, now]
                )
            }
            return { ok: true }
        })
    })

    fastify.get('/hydra/version', {
        config: { rateLimit: { max: 60, timeWindow: '1 minute' } }
    }, async (request, reply) => {
        const account = await lookupAccountByApiKey(request, reply)
        if (!account) return
        try {
            const raw = await getCanonicalAddonsCached(account.account_id, account.sync_user, reconciler)
            const { version } = hydraDerivedView(raw)
            stampSubscriberActivity(account, 'pull')
            return { version }
        } catch (err) {
            logger.error({ err, category: 'Hydra', accountId: account.account_id }, 'Hydra version read failed')
            reply.code(503).header('Retry-After', '30')
            return UNAVAILABLE
        }
    })

    fastify.get('/hydra/addons', {
        config: { rateLimit: { max: 60, timeWindow: '1 minute' } }
    }, async (request, reply) => {
        const account = await lookupAccountByApiKey(request, reply)
        if (!account) return

        try {
            const raw = await getCanonicalAddonsCached(account.account_id, account.sync_user, reconciler)
            const { addons } = hydraDerivedView(raw)
            stampSubscriberActivity(account, 'pull')
            return { addons }
        } catch (err) {
            logger.error({ err, category: 'Hydra', accountId: account.account_id }, 'Hydra addon read failed')
            reply.code(503).header('Retry-After', '30')
            return UNAVAILABLE
        }
    })

    fastify.post('/hydra/addons', {
        bodyLimit: 1024 * 100,
        config: { rateLimit: { max: 30, timeWindow: '1 minute' } }
    }, async (request, reply) => {
        const account = await lookupAccountByApiKey(request, reply)
        if (!account) return
        assertWritablePrimary()

        const { url } = request.body || {}
        if (!url || !isValidAddonUrl(url)) {
            reply.code(400)
            return { error: 'bad_request', message: 'Invalid or missing addon URL' }
        }

        try {
            // The manifest fetch is the slow part: validate before taking the account lock.
            const result = await validateManifest(url)
            if (!result.valid) return manifestFailure(reply, result, 'Failed to fetch valid manifest from URL')
            const { manifest } = result

            return await withHydraAccountLock(account, async () => {
                const current = await readFreshCanonical(account, reply, reconciler)
                if (!current) return UNAVAILABLE

                const norm = normalizeAddonUrl(url)
                const present = current.find(a => normalizeAddonUrl(a.transportUrl || a.url || '') === norm)
                if (present) {
                    // An explicit install of an already-present url still lifts an older delete.
                    await db.tx(tx => recordAddonActions(tx, {
                        syncUser: account.sync_user || '',
                        accountId: account.account_id,
                        entries: installEntries(url, present)
                    }))
                    const addons = current.map(toHydraAddon).filter(Boolean)
                    return { addons, ...propagationFields(await currentPlatformMembership(account, reconciler)) }
                }

                const newAddon = { transportUrl: url, manifest }
                const updated = [...current, newAddon]
                const propagation = await writeCanonicalAddons(account, updated, [{ url, action: 'install' }], null, reconciler)

                return { addons: updated.map(toHydraAddon).filter(Boolean), ...propagationFields(propagation.propagatedTo, propagation.failedPlatforms) }
            })
        } catch (err) {
            if (err instanceof AuthStateError || err instanceof StateUnavailableError || err instanceof ReadOnlyReplicaError) throw err
            logger.error({ err, category: 'Hydra', accountId: account.account_id }, 'Hydra addon install failed')
            reply.code(500)
            return { error: 'internal_error', message: 'Failed to install addon' }
        }
    })

    fastify.delete('/hydra/addons', {
        bodyLimit: 1024 * 16,
        config: { rateLimit: { max: 30, timeWindow: '1 minute' } }
    }, async (request, reply) => {
        const account = await lookupAccountByApiKey(request, reply)
        if (!account) return
        assertWritablePrimary()

        const url = request.query.url
        if (!url || !isValidAddonUrl(url)) {
            reply.code(400)
            return { error: 'bad_request', message: 'Invalid or missing addon URL' }
        }

        try {
            return await withHydraAccountLock(account, async () => {
                const current = await readFreshCanonical(account, reply, reconciler)
                if (!current) return UNAVAILABLE

                const norm = normalizeAddonUrl(url)
                const filtered = current.filter(a => normalizeAddonUrl(a.transportUrl || a.url || '') !== norm)

                if (filtered.length === current.length) {
                    // Not installed: record nothing, an explicit delete needs a prior install.
                    reply.code(404)
                    return { error: 'not_found', message: 'Addon not installed' }
                }

                const propagation = await writeCanonicalAddons(account, filtered, [{ url, action: 'delete' }], null, reconciler)
                return { addons: filtered.map(toHydraAddon).filter(Boolean), ...propagationFields(propagation.propagatedTo, propagation.failedPlatforms) }
            })
        } catch (err) {
            if (err instanceof AuthStateError || err instanceof StateUnavailableError || err instanceof ReadOnlyReplicaError) throw err
            logger.error({ err, category: 'Hydra', accountId: account.account_id }, 'Hydra addon removal failed')
            reply.code(500)
            return { error: 'internal_error', message: 'Failed to remove addon' }
        }
    })

    fastify.put('/hydra/addons', {
        bodyLimit: 1024 * 512,
        config: { rateLimit: { max: 30, timeWindow: '1 minute' } }
    }, async (request, reply) => {
        const account = await lookupAccountByApiKey(request, reply)
        if (!account) return
        assertWritablePrimary()

        const { addons } = request.body || {}
        if (!Array.isArray(addons)) {
            reply.code(400)
            return { error: 'bad_request', message: 'Request body must contain "addons" array' }
        }
        if (addons.length > MAX_ADDONS_IN_COLLECTION) {
            reply.code(400)
            return { error: 'bad_request', message: `Addon collection exceeds maximum size (${MAX_ADDONS_IN_COLLECTION})` }
        }

        for (const a of addons) {
            const url = a?.transportUrl || a?.url
            if (!url || !isValidAddonUrl(url)) {
                reply.code(400)
                return { error: 'bad_request', message: `Invalid addon URL: ${String(url).slice(0, 100)}` }
            }
        }

        try {
            return await withHydraAccountLock(account, async () => {
                const current = await readFreshCanonical(account, reply, reconciler)
                if (!current) return UNAVAILABLE

                // Tolerant of both wire shapes: spec-flat ({transportUrl, name, ...}) and the
                // AIOManager descriptor shape ({transportUrl, manifest: {...}, flags: {...}}).
                // Rows are rebuilt on the current row so a flat payload keeps catalogs,
                // behaviorHints and config. Request destinations are ignored (no policy
                // injection via the API); the STORED policy is grafted back so an external
                // payload that omits it cannot erase it (R8).
                const storedPolicyByUrl = await loadCanonicalDestinations(account.account_id, account.sync_user)
                const normalized = graftStoredDestinations(mergePutRows(addons, current), storedPolicyByUrl)

                // Catastrophic-shrink guard (belt-and-suspenders; the client merge's
                // "inbound deletes don't shrink" policy is the real protection and self-heals
                // a bad replace on the next sync). Reject only the obvious wipe: clearing a
                // non-trivial collection to empty (or to only disabled rows, which Stremio
                // drops), never a legitimate few-addon removal.
                const enabledCount = normalized.filter(a => a.flags?.enabled !== false).length
                if (enabledCount === 0 && current.length >= 3) {
                    reply.code(409)
                    return { error: 'conflict', message: 'Refusing to clear a non-empty addon collection. Remove addons individually.' }
                }

                const propagation = await writeCanonicalAddons(account, normalized, [], null, reconciler)
                return { addons: normalized.map(toHydraAddon).filter(Boolean), ...propagationFields(propagation.propagatedTo, propagation.failedPlatforms) }
            })
        } catch (err) {
            if (err instanceof AuthStateError || err instanceof StateUnavailableError || err instanceof ReadOnlyReplicaError) throw err
            logger.error({ err, category: 'Hydra', accountId: account.account_id }, 'Hydra addon collection replace failed')
            reply.code(500)
            return { error: 'internal_error', message: 'Failed to replace addon collection' }
        }
    })

    fastify.get('/hydra/addons/:url/health', {
        config: { rateLimit: { max: 60, timeWindow: '1 minute' } }
    }, async (request, reply) => {
        const account = await lookupAccountByApiKey(request, reply)
        if (!account) return

        const rawUrl = decodeURIComponent(request.params.url)
        if (!isValidAddonUrl(rawUrl) || !isSafeUrl(rawUrl)) {
            reply.code(400)
            return { error: 'bad_request', message: 'Invalid or unsafe addon URL' }
        }

        try {
            const start = Date.now()
            const res = await enqueueProxyRequest(rawUrl, () => guardedResilientFetch(rawUrl, {
                timeout: 8000,
                retries: 1,
                maxBytes: 5 * 1024 * 1024
            }))
            const latencyMs = Date.now() - start
            return { healthy: res.ok, latencyMs }
        } catch (err) {
            if (err.code === 'ssrf-blocked') {
                reply.code(400)
                return { error: 'bad_request', message: 'Invalid or unsafe addon URL' }
            }
            return { healthy: false, latencyMs: -1 }
        }
    })

    fastify.post('/hydra/reinstall', {
        bodyLimit: 1024 * 100,
        config: { rateLimit: { max: 30, timeWindow: '1 minute' } }
    }, async (request, reply) => {
        const account = await lookupAccountByApiKey(request, reply)
        if (!account) return
        assertWritablePrimary()

        const { addonUrl, addonId } = request.body || {}
        if (!addonUrl && !addonId) {
            reply.code(400)
            return { error: 'bad_request', message: 'Must provide addonUrl or addonId' }
        }
        if (addonUrl && !isValidAddonUrl(addonUrl)) {
            reply.code(400)
            return { error: 'bad_request', message: 'Invalid addon URL' }
        }

        try {
            // Resolve the url and fetch its manifest before taking the account lock; the
            // fetch is the slow part and must not block other writers on the account.
            let fetchUrl = addonUrl
            if (!fetchUrl) {
                const preRead = await readFreshCanonical(account, reply, reconciler)
                if (!preRead) return UNAVAILABLE
                const matches = preRead.filter(a => (a.manifest?.id || a.id) === addonId)
                if (matches.length > 1) {
                    reply.code(409)
                    return { error: 'conflict', message: 'Multiple installed addons share this ID; provide an addon URL.' }
                }
                const existing = matches[0]
                if (!existing) {
                    reply.code(404)
                    return { error: 'not_found', message: 'Addon not installed; provide addonUrl to install it' }
                }
                fetchUrl = existing.transportUrl || existing.url
            }

            const validation = await validateManifest(fetchUrl)
            if (!validation.valid) return manifestFailure(reply, validation, 'Failed to fetch valid manifest from URL')
            const { manifest } = validation

            const result = await withHydraAccountLock(account, async () => {
                const current = await readFreshCanonical(account, reply, reconciler)
                if (!current) return UNAVAILABLE

                const target = normalizeAddonUrl(fetchUrl)
                const resolved = resolveReinstallTarget(current, fetchUrl, manifest)
                if (resolved.conflict) {
                    reply.code(409)
                    return { error: 'conflict', message: resolved.conflict }
                }
                const matchIdx = resolved.matchIdx

                let updated
                let actions
                if (matchIdx >= 0) {
                    updated = current.slice()
                    updated[matchIdx] = {
                        ...current[matchIdx],
                        transportUrl: fetchUrl,
                        manifest,
                        metadata: { ...current[matchIdx].metadata, lastUpdated: Date.now() }
                    }
                    actions = installEntries(fetchUrl, current[matchIdx])
                } else {
                    updated = [...current, { transportUrl: fetchUrl, manifest }]
                    actions = [{ url: fetchUrl, action: 'install' }]
                }

                const oldUrl = matchIdx >= 0 ? (current[matchIdx].transportUrl || current[matchIdx].url) : null
                const migration = oldUrl && normalizeAddonUrl(oldUrl) !== target ? [oldUrl, fetchUrl, manifest] : null
                const propagation = await writeCanonicalAddons(account, updated, actions, migration, reconciler)
                // `mode` keeps the pre-Wave-2 wire shape for AIOM/AIOS consumers;
                // `propagatedTo` is the platform-neutral replacement.
                return {
                    updated,
                    propagatedTo: propagation.propagatedTo,
                    failedPlatforms: propagation.failedPlatforms,
                    mode: propagation.propagatedTo.includes('stremio') ? 'stremio' : 'canonical'
                }
            })
            if (result === UNAVAILABLE) return UNAVAILABLE
            if (result.error) return result
            stampSubscriberActivity(account, 'push')

            return { addons: result.updated.map(toHydraAddon).filter(Boolean), ...propagationFields(result.propagatedTo, result.failedPlatforms), mode: result.mode }
        } catch (err) {
            if (err instanceof AuthStateError || err instanceof StateUnavailableError || err instanceof ReadOnlyReplicaError) throw err
            logger.error({ err, category: 'Hydra', accountId: account.account_id }, 'Hydra addon reinstall failed')
            reply.code(500)
            return { error: 'internal_error', message: 'Failed to reinstall addon' }
        }
    })

    fastify.post('/hydra/sync', {
        bodyLimit: 1024 * 16,
        config: { rateLimit: { max: 10, timeWindow: '1 minute' } }
    }, async (request, reply) => {
        const account = await lookupAccountByApiKey(request, reply)
        if (!account) return
        assertWritablePrimary()

        try {
            return await withHydraAccountLock(account, async () => {
                // The saved row is the intent: a partial platform outage never shrinks
                // or rewrites it here, so the next sync can retry the failed legs.
                const current = await readFreshCanonical(account, reply, reconciler)
                if (!current) return UNAVAILABLE
                const propagation = await writeCanonicalAddons(account, current, [], null, reconciler)
                const failed = propagation.failedPlatforms || []
                if (failed.length === 0) return { synced: true, addonCount: current.length }
                // Honest partial result: the canonical collection is saved and the
                // failed platforms stay queued for retry instead of a fake success.
                return {
                    synced: false,
                    addonCount: current.length,
                    propagatedTo: propagation.propagatedTo || [],
                    failedPlatforms: failed,
                    warning: `Some platforms could not be updated: ${failed.join(', ')}. The canonical collection was saved; retry sync.`
                }
            })
        } catch (err) {
            if (err instanceof AuthStateError || err instanceof StateUnavailableError || err instanceof ReadOnlyReplicaError) throw err
            logger.error({ err, category: 'Hydra', accountId: account.account_id }, 'Hydra sync failed')
            reply.code(500)
            return { error: 'internal_error', message: 'Sync failed' }
        }
    })

    fastify.post('/hydra/validate', {
        bodyLimit: 1024 * 100,
        config: { rateLimit: { max: 30, timeWindow: '1 minute' } }
    }, async (request, reply) => {
        const account = await lookupAccountByApiKey(request, reply)
        if (!account) return

        const { manifestUrl } = request.body || {}
        if (!manifestUrl || !isValidAddonUrl(manifestUrl)) {
            reply.code(400)
            return { error: 'bad_request', message: 'Invalid or missing manifest URL' }
        }

        try {
            const result = await validateManifest(manifestUrl)
            if (!result.valid && (result.upstreamStatus === 429 || result.upstreamStatus === 503)) {
                reply.code(503)
                if (result.retryAfter) reply.header('Retry-After', result.retryAfter)
            }
            return result
        } catch (err) {
            logger.error({ err, category: 'Hydra' }, 'Hydra manifest validation failed')
            reply.code(500)
            return { error: 'internal_error', message: 'Manifest validation failed' }
        }
    })

    fastify.post('/hydra/test', {
        bodyLimit: 1024 * 10,
        config: { rateLimit: { max: 10, timeWindow: '1 minute' } }
    }, async (request, reply) => {
        const account = await lookupAccountByApiKey(request, reply)
        if (!account) return

        const { baseUrl } = request.body || {}
        if (!baseUrl || typeof baseUrl !== 'string') {
            reply.code(400)
            return { error: 'bad_request', message: 'Missing baseUrl' }
        }

        let parsedUrl
        try {
            parsedUrl = new URL(baseUrl)
            if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') throw new Error()
        } catch {
            reply.code(400)
            return { error: 'bad_request', message: 'Invalid baseUrl' }
        }

        if (!(await isSafeUrlResolved(baseUrl))) {
            reply.code(400)
            return { error: 'bad_request', message: 'Unsafe or private baseUrl' }
        }

        const results = []

        const testEndpoint = async (label, method, path, headers, body) => {
            const start = Date.now()
            try {
                const opts = {
                    method,
                    headers: { 'Content-Type': 'application/json', ...headers },
                    signal: AbortSignal.timeout(10000)
                }
                if (body) opts.body = JSON.stringify(body)
                const res = await guardedWebFetch(`${parsedUrl.origin}${path}`, opts)
                const elapsed = Date.now() - start
                let resBody
                try { resBody = await res.json() } catch { resBody = null }
                return { endpoint: `${method} ${path}`, status: res.status, latencyMs: elapsed, pass: res.status < 400, details: resBody }
            } catch (e) {
                return { endpoint: `${method} ${path}`, status: 0, latencyMs: Date.now() - start, pass: false, error: e.message }
            }
        }

        // The caller's own account key is never forwarded: only an explicit target credential is.
        const targetApiKey = typeof request.body?.apiKey === 'string' ? request.body.apiKey.slice(0, 512) : ''
        const authHeaders = targetApiKey ? { 'X-API-Key': targetApiKey } : {}
        const testManifestUrl = 'https://example.com/test-hydra-compliance/manifest.json'

        const encodedUrl = encodeURIComponent(testManifestUrl)
        const [statusRes, listRes, postDeleteRes, reinstallRes, validateRes] = await Promise.all([
            testEndpoint('GET /hydra/status', 'GET', '/hydra/status'),
            testEndpoint('GET /hydra/addons', 'GET', '/hydra/addons', authHeaders),
            (async () => {
                const post = await testEndpoint('POST /hydra/addons', 'POST', '/hydra/addons', authHeaders, { url: testManifestUrl })
                const del = await testEndpoint('DELETE /hydra/addons', 'DELETE', `/hydra/addons?url=${encodedUrl}`, authHeaders)
                return [post, del]
            })(),
            testEndpoint('POST /hydra/reinstall', 'POST', '/hydra/reinstall', authHeaders, { addonUrl: testManifestUrl }),
            testEndpoint('POST /hydra/validate', 'POST', '/hydra/validate', authHeaders, { manifestUrl: testManifestUrl }),
        ])

        results.push(statusRes, listRes, ...postDeleteRes, reinstallRes, validateRes)

        return { results, totalTests: results.length, passed: results.filter(r => r.pass).length }
    })
}
