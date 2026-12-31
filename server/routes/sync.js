import { activeCanonicalReview } from '../lib/canonical-review.js'
import crypto from 'crypto'
import db from '../db.js'
import { kvHeadIndexed, kvHeadSource } from '../lib/kv-head.js'
import { encrypt, decrypt } from '../crypto.js'
import { PRIMARY_KEY, FALLBACK_KEYS } from '../keys.js'
import { getCachedAuth, getCachedAuthBound, setCachedAuth, invalidateCachedAuth, hashAuthPassword, passwordCacheKey } from '../state.js'
import { authenticateDeviceCredential, timingSafeEqual, verifyAuth } from '../auth.js'
import { hashApiKey } from '../api-keys.js'
import { isSessionDevice } from '../lib/session-key.js'
import { invalidateCanonicalAddons } from './hydra.js'
import { invalidateCanonicalForOwner } from '../hydra/canonical-cache.js'
import { invalidateUserKeys } from '../lib/user-key-cache.js'
import { metadataCache } from '../lib/metadata-cache.js'
import { listStremioCredentialedAccountIds, listServerCredentialSummary } from '../lib/stremio-credentials.js'
import { checkpointDependencies } from '../lib/checkpoint-dependencies.js'
import { hashSyncPassword, isScryptHash, verifySyncPassword, upgradeLegacyPasswordHash, prepareLegacyPasswordUpgrade, applyLegacyPasswordUpgrade } from '../lib/sync-password.js'
import { isRegistrationsClosed, isReadOnlyReplica } from '../config.js'
import { assertAccountActive, assertWritablePrimary, refreshAccountAdminState } from '../admin/account-state.js'
import { invalidateSyncResponseCache, getSyncResponseCache, getSyncResponseCacheVariant, setSyncResponseCache, negotiateSyncResponseEncoding, syncResponseCacheStats, peekSyncResponseCacheHash } from '../lib/sync-response-cache.js'
import { decodeCanonicalAddonsV2 } from '../lib/canonical-addons-v2.js'
import { noteSyncWrite } from '../lib/wal-checkpoint.js'
import { trace, traceEnabled } from '../utils/trace.js'
import { maskContext } from '../utils/log-helpers.js'
import { globalWebhookKey } from '../autopilot/global-webhook.js'
import { isAcceptableNewId } from '../lib/ids.js'
import { normalizeAddonUrl } from '../utils/addon-url.js'
import { createSyncChangeWaiters } from '../lib/sync-change-waiters.js'
import { appendWatchDelta, normalizeWatchDelta, storedWatchBaseDigest, storedWatchDeltaChain } from '../lib/watch-delta-chain.js'
import { invalidateAccountDestinations } from '../autopilot/v1/cycle-cache.js'
import { tombstonedAccountIds } from '../lib/account-tombstones.js'
import { SECTION_NAMES, parseSectionedEnvelope, validateSectionPatches, spliceSectionedEnvelope, sectionHashesOf } from '../lib/sectioned-envelope.js'
import { createSyncSections, parseSectionManifest, sectionStorageEnabled, sectionRef, sectionHashes, parseSyncSectionHashesHeader, parseSectionReuseEnvelope, claimsSectionReuseEnvelope, SPLIT_FORMAT, SPLIT_VERSION, sectionPairKey, isReservedManifestPayload, sealSectionManifest } from '../lib/sync-sections.js'
import { recordDbRead, debugBytesOf, ageMsFromEpoch, isDebugReadsEnabled } from '../lib/debug-read-metrics.js'
import { sharedSealedPlaintextCache } from '../lib/sealed-plaintext-cache.js'
import { openListText, sealListText } from '../lib/compressed-seal.js'

// Ciphertext-hash-keyed plaintext cache shared with providers canonical reads.
// Unchanged hubs skip decrypt+parse on re-push; workspace delete evicts it.
const sealedCache = sharedSealedPlaintextCache
const cachedDecryptSealed = sealedCache.cachedDecryptSealed
const peekCachedSealed = sealedCache.peekCachedSealed
const evictSealedCacheForUser = sealedCache.evictSealedCacheForUser
const evictSealedCiphertext = sealedCache.evictCiphertext
const syncSections = createSyncSections()

// A retained watch pull re-hashes a multi-MB blob per request; the verified
// section revision keys a digest-only cache (never the plaintext).
const WATCH_DIGEST_CACHE_MAX = 512
const watchDigestCache = new Map()
function watchBlobDigest(workspace, revision, blob) {
    if (!revision) return crypto.createHash('sha256').update(blob).digest('hex')
    const key = `${workspace}\u0000${revision}`
    const hit = watchDigestCache.get(key)
    if (hit !== undefined) return hit
    const digest = crypto.createHash('sha256').update(blob).digest('hex')
    watchDigestCache.set(key, digest)
    if (watchDigestCache.size > WATCH_DIGEST_CACHE_MAX) {
        const oldest = watchDigestCache.keys().next().value
        if (oldest !== undefined) watchDigestCache.delete(oldest)
    }
    return digest
}

// {} is stored so an explicit clear overwrites an older exclusion instead of looking omitted.
// Like the canonical store: claim blank-owner legacy rows, never overwrite a row held by
// another workspace (skipped and reported back).

// Per-URL last-writer-wins on the policy's own revision clock (the client twin is
// mergeDestinationsPolicy). A URL absent from the push is preserved: an addon read
// that carried no policy must never erase an explicit destination choice. An
// explicit clear travels as a revision-only row and still wins when it is newer.
// Mirror the client normalizer: non-arrays and junk entries drop, revision floors and clamps.
function cleanDestinationList(values) {
    if (!Array.isArray(values)) return undefined
    const cleaned = [...new Set(values.filter(v => typeof v === 'string' && v.trim().length > 0).map(v => v.trim()))].sort()
    return cleaned.length > 0 ? cleaned : undefined
}
function cleanDestinationRevision(value) {
    const n = typeof value === 'number' ? value : Number(value)
    if (!Number.isFinite(n) || n <= 0) return undefined
    return Math.min(Math.floor(n), Number.MAX_SAFE_INTEGER)
}
function normalizeDestinationPolicy(destinations) {
    if (!destinations || typeof destinations !== 'object' || Array.isArray(destinations)) return undefined
    const excludedPlatforms = cleanDestinationList(destinations.excludedPlatforms)
    const excludedConnections = cleanDestinationList(destinations.excludedConnections)
    const revision = cleanDestinationRevision(destinations.revision)
    if (!excludedPlatforms && !excludedConnections && revision === undefined) return undefined
    return {
        ...(excludedPlatforms ? { excludedPlatforms } : {}),
        ...(excludedConnections ? { excludedConnections } : {}),
        ...(revision !== undefined ? { revision } : {}),
    }
}
const destinationContentKey = d => JSON.stringify({
    excludedPlatforms: (d?.excludedPlatforms || []).map(p => String(p).toLowerCase()),
    excludedConnections: d?.excludedConnections || [],
})
const rawDestinationContentKey = d => JSON.stringify({
    excludedPlatforms: d?.excludedPlatforms || [],
    excludedConnections: d?.excludedConnections || [],
})
// Same winner on every device: revision, then content key, then raw spelling.
function pickDestination(previous, next) {
    const prev = normalizeDestinationPolicy(previous)
    const curr = normalizeDestinationPolicy(next)
    if (!prev) return curr
    if (!curr) return prev
    const previousRevision = prev.revision || 0
    const nextRevision = curr.revision || 0
    if (previousRevision !== nextRevision) return previousRevision > nextRevision ? prev : curr
    const previousKey = destinationContentKey(prev)
    const nextKey = destinationContentKey(curr)
    if (previousKey !== nextKey) return previousKey > nextKey ? prev : curr
    return rawDestinationContentKey(prev) >= rawDestinationContentKey(curr) ? prev : curr
}

function mergeDestinationPolicy(stored, incoming) {
    const merged = {}
    if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
        for (const [url, destinations] of Object.entries(stored)) {
            const clean = normalizeDestinationPolicy(destinations)
            if (clean) merged[url] = clean
        }
    }
    for (const [url, destinations] of Object.entries(incoming || {})) {
        if (!destinations || typeof destinations !== 'object' || Array.isArray(destinations)) continue
        const winner = pickDestination(merged[url], destinations)
        if (winner) merged[url] = winner
        else delete merged[url]
    }
    return merged
}

async function writeDestinationPolicies(tx, syncUser, destinationPolicies) {
    if (!destinationPolicies || typeof destinationPolicies !== 'object' || Array.isArray(destinationPolicies)) return []
    const rows = []
    for (const [accountId, policy] of Object.entries(destinationPolicies)) {
        if (!accountId || !policy || typeof policy !== 'object' || Array.isArray(policy)) continue
        const compact = {}
        for (const [url, destinations] of Object.entries(policy)) {
            const key = normalizeAddonUrl(url).toLowerCase()
            const clean = normalizeDestinationPolicy(destinations)
            if (key && clean) compact[key] = clean
        }
        rows.push([accountId, syncUser, JSON.stringify(compact)])
    }
    const CHUNK = 100
    const now = Date.now()
    // A deleted account's row must not be recreated by a stale device's push.
    const tombstoned = await tombstonedAccountIds(syncUser, rows.map(r => r[0]), tx)
    const writableRows = rows.filter(([accountId]) => !tombstoned.has(accountId))
    const accountIds = [...new Set(writableRows.map(r => r[0]))].sort()
    if (accountIds.length > 0) {
        // Lock this owner's (and legacy blank) canonical rows before destination
        // rows, matching the canonical write path's order.
        if (db.type === 'postgres') {
            for (let i = 0; i < accountIds.length; i += CHUNK) {
                const ids = accountIds.slice(i, i + CHUNK)
                await tx.query(
                    `SELECT account_id FROM account_canonical_addons WHERE sync_user IN ($1, '') AND account_id = ANY($2::text[]) ORDER BY account_id FOR UPDATE`,
                    [syncUser, ids],
                )
                await tx.query(
                    `SELECT account_id FROM account_addon_destinations WHERE sync_user IN ($1, '') AND account_id = ANY($2::text[]) ORDER BY account_id FOR UPDATE`,
                    [syncUser, ids],
                )
            }
        }
        // Adopt a blank legacy row only when no workspace owns the account yet:
        // unowned pre-multi-tenant rows are single-owner, first-come.
        for (let i = 0; i < accountIds.length; i += CHUNK) {
            const ids = accountIds.slice(i, i + CHUNK)
            const inList = ids.map((_, j) => `$${j + 2}`).join(', ')
            await tx.run(
                `UPDATE account_addon_destinations SET sync_user = $1
                 WHERE sync_user = '' AND account_id IN (${inList})
                   AND NOT EXISTS (SELECT 1 FROM account_addon_destinations d WHERE d.account_id = account_addon_destinations.account_id AND d.sync_user <> '')`,
                [syncUser, ...ids],
            )
        }
    }
    const writable = writableRows
    for (let i = 0; i < writable.length; i += CHUNK) {
        const chunk = writable.slice(i, i + CHUNK)
        const ids = chunk.map(r => r[0])
        const inList = ids.map((_, j) => `$${j + 2}`).join(', ')
        const stored = await tx.query(
            `SELECT account_id, policy FROM account_addon_destinations WHERE sync_user = $1 AND account_id IN (${inList})`,
            [syncUser, ...ids],
        )
        const current = new Map(stored.map(r => [r.account_id, r.policy]))
        const changed = []
        for (const [accountId, owner, plaintext] of chunk) {
            const encrypted = current.get(accountId)
            const cached = encrypted ? cachedDecryptSealed(encrypted, syncUser) : null
            const storedPlaintext = cached?.plaintext ?? null
            const storedPolicy = cached?.parsed && typeof cached.parsed === 'object' && !Array.isArray(cached.parsed) ? cached.parsed : null
            const merged = JSON.stringify(mergeDestinationPolicy(storedPolicy, JSON.parse(plaintext)))
            // No-change writes would bump updated_at (and the cycle cache) forever.
            if (storedPlaintext !== null && merged === storedPlaintext) continue
            changed.push([accountId, owner, merged])
        }
        if (changed.length === 0) continue
        const placeholders = buildMultiRowPlaceholders(changed.length, 4)
        const params = changed.flatMap(([accountId, owner, plaintext]) => [accountId, owner, encrypt(plaintext, PRIMARY_KEY), now])
        await tx.run(`INSERT INTO account_addon_destinations (account_id, sync_user, policy, updated_at) VALUES ${placeholders}
            ON CONFLICT (account_id, sync_user) DO UPDATE SET policy = excluded.policy, updated_at = excluded.updated_at`, params)
        // The cycle memoizes destination policy per account: a push that changed it must retire them.
        for (const [accountId] of changed) invalidateAccountDestinations(accountId)
    }
    return []
}

function buildMultiRowPlaceholders(numRows, numCols) {
    const rows = []
    let p = 1
    for (let r = 0; r < numRows; r++) {
        const cols = []
        for (let c = 0; c < numCols; c++) {
            cols.push(`$${p++}`)
        }
        rows.push(`(${cols.join(', ')})`)
    }
    return rows.join(', ')
}

const KV_HISTORY_KEEP = 3
const REVISION_HASH = /^[a-f0-9]{64}$/
const PRIMARY_DATA_LIMIT = 256 * 1024
const NOTE_NOTICE_LIMIT = 12 * 1024
const KNOWN_WATCH_WINDOW_MS = 60_000
const KNOWN_WATCH_MAX = 30
const knownWatchRequests = new Map()

const disabled = name => ['0', 'false', 'no', 'off'].includes(String(process.env[name] ?? '').toLowerCase())

// The known-watch header skips the response cache, so it is honored only with a
// revision ETag and a per-workspace budget; otherwise it is a cheap CPU amplifier.
function knownWatchAllowed(id) {
    const now = Date.now()
    const entry = knownWatchRequests.get(id)
    if (!entry || now - entry.start >= KNOWN_WATCH_WINDOW_MS) {
        if (knownWatchRequests.size >= 10_000) {
            for (const [key, value] of knownWatchRequests) {
                if (now - value.start >= KNOWN_WATCH_WINDOW_MS) knownWatchRequests.delete(key)
            }
            if (knownWatchRequests.size >= 10_000) knownWatchRequests.delete(knownWatchRequests.keys().next().value)
        }
        knownWatchRequests.set(id, { start: now, count: 1 })
        return true
    }
    if (entry.count >= KNOWN_WATCH_MAX) return false
    entry.count++
    return true
}

function readApiKeys(db, id) {
    return db.query('SELECT account_id, api_key_hash FROM account_api_keys WHERE sync_user = $1', [id])
}

// Keeps every API key row whose account is retained. A large retained set is never
// truncated: the complement is computed and deleted by id in chunks instead.
export async function pruneUnretainedApiKeys(tx, id, retained, chunkSize = 500) {
    if (retained.length === 0) {
        await tx.run('DELETE FROM account_api_keys WHERE sync_user = $1', [id])
        return
    }
    if (retained.length <= chunkSize) {
        await tx.run(
            `DELETE FROM account_api_keys WHERE sync_user = $1 AND account_id NOT IN (${retained.map((_, i) => `$${i + 2}`).join(',')})`,
            [id, ...retained],
        )
        return
    }
    const keep = new Set(retained)
    const existing = await tx.query('SELECT DISTINCT account_id FROM account_api_keys WHERE sync_user = $1', [id])
    const toDelete = existing.map(row => row.account_id).filter(accId => !keep.has(accId))
    for (let i = 0; i < toDelete.length; i += chunkSize) {
        const chunk = toDelete.slice(i, i + chunkSize)
        await tx.run(
            `DELETE FROM account_api_keys WHERE sync_user = $1 AND account_id IN (${chunk.map((_, j) => `$${j + 2}`).join(',')})`,
            [id, ...chunk],
        )
    }
}

async function registerApiKeys(tx, id, apiKeys, pushedAccounts, existingRows) {
    const API_KEY_CHUNK = 100
    const existingKeyAccounts = new Set(existingRows.map(r => r.account_id))
    const apiKeyRows = []
    const seenHashes = new Map()
    for (const [accountId, apiKey] of Object.entries(apiKeys)) {
        if (typeof apiKey !== 'string' || !apiKey) continue
        const h = hashApiKey(apiKey)
        const existing = seenHashes.get(h)
        if (existing !== undefined) apiKeyRows[existing] = null
        seenHashes.set(h, apiKeyRows.length)
        apiKeyRows.push([accountId, id, h, Date.now()])
    }
    const dedupedRows = apiKeyRows.filter(Boolean)
    const existingPairs = existingRows.map(row => `${row.account_id}\u0000${row.api_key_hash}`).sort()
    const incomingPairs = dedupedRows.map(row => `${row[0]}\u0000${row[2]}`).sort()
    if (existingPairs.length === incomingPairs.length && existingPairs.every((pair, i) => pair === incomingPairs[i])) return

    if (pushedAccounts) {
        const presentIds = new Set(pushedAccounts.map(a => a && a.id).filter(Boolean))
        const retained = [...existingKeyAccounts].filter(accId => presentIds.has(accId) && !(accId in apiKeys))
        if (retained.length > 0) {
            await pruneUnretainedApiKeys(tx, id, retained)
        } else {
            await tx.run('DELETE FROM account_api_keys WHERE sync_user = $1', [id])
        }
    } else {
        await tx.run('DELETE FROM account_api_keys WHERE sync_user = $1', [id])
    }
    for (let i = 0; i < dedupedRows.length; i += API_KEY_CHUNK) {
        const chunk = dedupedRows.slice(i, i + API_KEY_CHUNK)
        if (chunk.length === 0) continue
        const placeholders = buildMultiRowPlaceholders(chunk.length, 4)
        const params = chunk.flat()
        const sql = `INSERT INTO account_api_keys (account_id, sync_user, api_key_hash, created_at) VALUES ${placeholders}`
        await tx.run(sql, params)
    }
}
function hasNewApiKey(existing, apiKeys) {
    const keys = new Map()
    for (const row of existing) {
        if (!keys.has(row.account_id)) keys.set(row.account_id, new Set())
        keys.get(row.account_id).add(row.api_key_hash)
    }
    for (const [accountId, apiKey] of Object.entries(apiKeys)) {
        if (typeof apiKey === 'string' && apiKey && !keys.get(accountId)?.has(hashApiKey(apiKey))) return true
    }
    return false
}

async function archiveCurrentKV(tx, key, authUser, { force = false } = {}) {
    const now = Date.now()
    let archived = false
    const work = async () => {
        const newest = await tx.get(
            'SELECT archived_at, content_hash FROM kv_store_history WHERE key = $1 ORDER BY archived_at DESC LIMIT 1',
            [key],
        )
        if (!force && newest && now - Number(newest.archived_at) < 10 * 60 * 1000) return
        if (force) {
            // Dedupe-skip: a forced archive (restore) must not duplicate the
            // newest history row when the head already equals it. That row
            // already holds the displaced head, so the skip is a success.
            const head = await tx.get('SELECT content_hash FROM kv_store WHERE key = $1', [key])
            if (head?.content_hash && newest?.content_hash === head.content_hash) return
        }
        archived = true
        // Monotonic archive stamp: successive restores inside one millisecond
        // must still produce distinct, correctly ordered history rows.
        const archivedAt = force ? Math.max(now, (Number(newest?.archived_at) || 0) + 1) : now
        const archiveResult = await tx.run(
            `INSERT INTO kv_store_history (key, value, password, updated_at, content_hash, archived_at)
             SELECT key, value, password, updated_at, content_hash, $1 FROM kv_store WHERE key = $2`,
            [archivedAt, key]
        )
        const archiveChanges = Number(archiveResult?.changes ?? archiveResult?.rowCount ?? 0)
        if (archiveChanges !== 1) {
            // A zero-row archive (for example a trigger that ignores the row)
            // must never let a forced restore overwrite the head without an
            // archived copy: throw so the surrounding transaction rolls back.
            // The dedupe-skip above is the only positively-established case.
            throw new Error('Forced archive inserted no history row; restore aborted')
        }
        await tx.run(
            `DELETE FROM kv_store_history WHERE key = $1 AND archived_at NOT IN (
                 SELECT archived_at FROM kv_store_history WHERE key = $2 ORDER BY archived_at DESC LIMIT $3
             )`,
            [key, key, KV_HISTORY_KEEP]
        )
    }
    if (force) {
        // Forced archive (cloud restore): the displaced head must be durably
        // archived inside this transaction or the restore aborts and rolls
        // back with the head and its sections untouched. Never swallow.
        await work()
        if (archived) trace('syncRoute', 'kv.archived', { accountId: key, by: authUser || 'system' })
        return
    }
    try {
        await tx.bestEffort(work)
        if (archived) trace('syncRoute', 'kv.archived', { accountId: key, by: authUser || 'system' })
    } catch (err) {
        trace('syncRoute', 'kv.archive.failed', { accountId: key, error: err && err.message })
    }
}

// Replace the envelope in `data` with a manifest; on the way out the null
// placeholder is overwritten in place so key order matches a legacy head exactly.
function withoutSectionManifest(stored) {
    if (!parseSectionManifest(stored)) return stored
    const { format, v, sections, sectionTag, ...outer } = stored
    return outer
}

// Splits a sectioned envelope into immutable rows, writing only revisions the
// workspace does not already hold. Returns null for a non-sectioned payload.
async function planSectionSplit(tx, id, outer, envelopeStr, known = null) {
    if (!envelopeStr) return null
    let envelope
    try { envelope = parseSectionedEnvelope(envelopeStr) } catch { return null }
    if (!envelope) return null
    const existing = known ?? await syncSections.existing(tx, id)
    const sections = {}
    const writes = []
    for (const name of Object.keys(envelope.sections)) {
        const section = envelope.sections[name]
        sections[name] = sectionRef(section)
        if (!existing.has(sectionPairKey(name, section.hash))) writes.push([name, section])
    }
    return {
        persisted: JSON.stringify(sealSectionManifest({ ...outer, data: null, format: SPLIT_FORMAT, v: SPLIT_VERSION, sections })),
        writes,
    }
}

async function writeSectionRows(tx, id, writes) {
    await syncSections.storeMany(tx, id, writes)
}

// Reuse split: supplied sections become refs/writes; omitted refs are the
// in-tx verified stored refs, so the manifest matches a full push exactly.
async function planSectionReuse(tx, id, outer, reuse, verifiedRefs, known = null) {
    const existing = known ?? await syncSections.existing(tx, id)
    const sections = {}
    const writes = []
    for (const name of SECTION_NAMES) {
        const supplied = reuse.sections[name]
        if (!supplied) {
            sections[name] = verifiedRefs[name]
            continue
        }
        sections[name] = sectionRef(supplied)
        if (!existing.has(sectionPairKey(name, supplied.hash))) writes.push([name, supplied])
    }
    return {
        persisted: JSON.stringify(sealSectionManifest({ ...outer, data: null, format: SPLIT_FORMAT, v: SPLIT_VERSION, sections })),
        writes,
    }
}

async function planSectionPush(tx, id, outer, envelopeStr, reuse, verifiedRefs, known = null) {
    if (reuse) return planSectionReuse(tx, id, outer, reuse, verifiedRefs, known)
    return planSectionSplit(tx, id, outer, envelopeStr, known)
}

const missingSectionsBody = (missing) => ({ error: 'missing_sections', code: 'MISSING_SECTIONS', missingSections: missing })

// Section patch on a manifest head: unchanged sections are never read or
// rewritten, only the patched revisions land as rows.
async function patchSectionManifest(tx, id, manifest, patches, meta) {
    const sections = { ...manifest.sections }
    const writes = []
    for (const name of Object.keys(patches)) {
        sections[name] = sectionRef(patches[name])
        writes.push([name, patches[name]])
    }
    await writeSectionRows(tx, id, writes)
    return sealSectionManifest({ ...manifest, ...meta, format: SPLIT_FORMAT, v: SPLIT_VERSION, sections })
}

/**
 * Structural JSON equality for the skip path: object key order is ignored (a
 * stored list written by another writer may serialize the same content with
 * different key order or spacing), array order is significant, and primitive
 * values must match exactly. Operates on parsed JSON only.
 */
function jsonStructurallyEqual(a, b) {
    if (a === b) return true
    if (Array.isArray(a) || Array.isArray(b)) {
        if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
        return a.every((item, i) => jsonStructurallyEqual(item, b[i]))
    }
    if (a !== null && b !== null && typeof a === 'object' && typeof b === 'object') {
        const keys = Object.keys(a)
        if (keys.length !== Object.keys(b).length) return false
        return keys.every(k => Object.prototype.hasOwnProperty.call(b, k) && jsonStructurallyEqual(a[k], b[k]))
    }
    return false
}

// A hub whose stored list differs from a re-pushed snapshot is rejected on every
// byte-identical skip, and a stuck client re-pushes the same envelope forever:
// warn on the first mismatch per hub per process, then drop to debug. The trace
// event stays on every occurrence.
const skipMismatchWarned = new Set()
const SKIP_MISMATCH_WARNED_MAX = 5000

/**
 * Receipts for a byte-identical re-push (the skip path). The first attempt may
 * have committed on the server while its response was lost, so an empty receipt
 * map would strand the caller's merge base for entries that DID land. Verify
 * each submitted entry against the workspace-scoped store: 'unchanged' only for
 * structurally equal parsed JSON (object key order ignored, array order and
 * primitives exact), 'rejected' otherwise. Never claims or writes rows, and
 * never rewrites a stored row whose bytes merely differ in serialization.
 * Also reports each verified hub's stored-plaintext hash as its base version.
 */
async function skipPathCanonicalReceipts(tx, id, canonicalAddons, log) {
    const receipts = Object.create(null)
    const reasons = Object.create(null)
    const versions = Object.create(null)
    if (!canonicalAddons || typeof canonicalAddons !== 'object') return { receipts, reasons, versions }
    const submitted = Object.entries(canonicalAddons).filter(([accountId, addons]) => accountId && Array.isArray(addons))
    const stored = new Map()
    const CHUNK = 100
    for (let i = 0; i < submitted.length; i += CHUNK) {
        const ids = submitted.slice(i, i + CHUNK).map(([accountId]) => accountId)
        const inList = ids.map((_, j) => `$${j + 2}`).join(', ')
        const rows = await tx.query(
            `SELECT account_id, addon_list FROM account_canonical_addons WHERE sync_user = $1 AND account_id IN (${inList})`,
            [id, ...ids],
        )
        if (isDebugReadsEnabled()) {
            recordDbRead({ table: 'account_canonical_addons', op: 'receipt-read', rows: rows.length, bytes: rows.reduce((sum, r) => sum + debugBytesOf(r.addon_list), 0) })
        }
        for (const r of rows) stored.set(r.account_id, r.addon_list)
    }
    for (const [accountId, addons] of submitted) {
        const encrypted = stored.get(accountId)
        let verified = false
        if (encrypted) {
            // Compare parsed JSON structurally, not bytes: another writer may have
            // stored the same list with a different object-key order or spacing, and
            // a byte check would reject that hub on every skip forever while the
            // skip path keeps being chosen. The stored row itself is never rewritten.
            try {
                const cached = cachedDecryptSealed(encrypted, id)
                verified = !!cached && cached.parsed !== null && jsonStructurallyEqual(cached.parsed, addons)
                if (verified) versions[accountId] = cached.plaintextHash
            } catch {}
        }
        if (verified) {
            receipts[accountId] = 'unchanged'
        } else {
            // Rejected rather than omitted: the push's snapshot is not what the
            // server holds, and an omitted entry is indistinguishable from a
            // receipt-less older server once mixed with confirmed ones.
            receipts[accountId] = 'rejected'
            reasons[accountId] = 'not-applied'
            const firstMismatch = !skipMismatchWarned.has(accountId)
            if (firstMismatch) {
                if (skipMismatchWarned.size >= SKIP_MISMATCH_WARNED_MAX) skipMismatchWarned.delete(skipMismatchWarned.values().next().value)
                skipMismatchWarned.add(accountId)
            }
            const fields = { category: 'Sync', fmt: 'sync.canonical_skip', acct: accountId, reason: 'skip-mismatch' }
            const text = `Canonical skip check: stored list for ${maskContext(accountId)} differs from the resubmitted snapshot.`
            if (firstMismatch) log.warn(fields, text)
            else log.debug({ ...fields, repeat: true }, text)
            trace('syncRoute', 'canonical.skip_mismatch', { accountId: id, hub: maskContext(accountId) })
        }
    }
    return { receipts, reasons, versions }
}

const LIVE_PULL_MIN_BYTES = 1024 * 1024
const livePullBuffers = new Map()
const livePullRegistry = new FinalizationRegistry((key) => {
    const ref = livePullBuffers.get(key)
    if (ref && !ref.deref()) livePullBuffers.delete(key)
})

function rememberLivePull(key, bytes) {
    if (!key) return
    livePullBuffers.set(key, new WeakRef(bytes))
    livePullRegistry.register(bytes, key)
}

// Shared password gate for pull and delete: a warm cache hit or a matching device
// credential passes without touching the stored hash; a mismatch returns the 401 body.
async function authorizeSyncPassword(request, reply, id, password, row, onMismatch) {
    const cachedPw = request.deviceAuth?.accountUuid === id ? null : getCachedAuth(passwordCacheKey(id))
    if (cachedPw && timingSafeEqual(cachedPw, hashAuthPassword(password))) return null
    if (request.deviceAuth?.accountUuid === id) return null
    const verified = await verifySyncPassword(password, row.password)
    let authorized = verified === true
    if (verified === null) {
        const decryptedPassword = decrypt(row.password, FALLBACK_KEYS)
        authorized = !!decryptedPassword && timingSafeEqual(decryptedPassword, password)
    }
    if (!authorized) {
        onMismatch()
        reply.status(401)
        return { error: 'Unauthorized: Invalid credentials' }
    }
    setCachedAuth(passwordCacheKey(id), password, row.password)
    return null
}

export function registerSyncRoutes(fastify, { autopilotEngine = null, watchSections = null, changeWaiters = null } = {}) {
    // Sync payloads and errors are per-workspace: a shared cache must never keep them.
    fastify.addHook('onSend', async (request, reply) => {
        if (request.url === '/api/sync' || request.url.startsWith('/api/sync/')) {
            reply.header('Cache-Control', 'private, no-store')
        }
    })
    const changeMaxWaiters = Number.parseInt(process.env.HILLCLIMB_CHANGE_MAX_WAITERS ?? '', 10)
    const changes = disabled('HILLCLIMB_AUTO_SYNC')
        ? null
        : changeWaiters ?? createSyncChangeWaiters({ maxWaiters: Number.isFinite(changeMaxWaiters) && changeMaxWaiters > 0 ? changeMaxWaiters : undefined })
    if (changes) {
        fastify.addHook('preClose', async () => changes.close())
        fastify.get('/api/sync/:id/changed', {
            config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
        }, async (request, reply) => {
            const { id } = request.params
            const { after } = request.query
            reply.header('Cache-Control', 'private, no-store')
            if (typeof after !== 'string' || !/^[a-f0-9]{64}$/.test(after)) return reply.code(400).send()
            if (await verifyAuth(request) !== id) return reply.code(401).send()
            const waiter = changes.wait(id, reply.raw)
            // Saturation answers like a timeout: the client backs off instead of
            // retrying a 503 in a storm. Other processes fall back to the same poll.
            if (!waiter) return reply.code(204).header('Retry-After', '5').send()
            try {
                const read = conn => conn.get(`SELECT content_hash FROM ${kvHeadSource()} WHERE key = $1`, [id])
                const current = db.type === 'sqlite' ? await db.tx(read) : await read(db)
                const changed = current?.content_hash !== after || await waiter.promise
                if (reply.raw.destroyed) return reply
                if (!changed) return reply.code(204).send()
                await assertAccountActive(id)
                if (request.headers['x-sync-direct-note'] === '1' && typeof changed === 'object' && changed.base === after) {
                    const device = request.headers['x-sync-device']
                    const authorized = device
                        ? (await authenticateDeviceCredential(id, device, request.headers['x-sync-password'])).ok
                        : await verifyAuth(request) === id
                    if (!authorized) return reply.code(401).send()
                    const head = db.type === 'sqlite' ? await db.tx(read) : await read(db)
                    if (head?.content_hash === changed.revision) {
                        reply.header('X-Sync-Note-Delivery', '1')
                        return { changed: true, note: changed }
                    }
                }
                return { changed: true }
            } finally {
                waiter.cancel()
            }
        })
    }
    fastify.get('/api/sync/:id', {
        config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
        schema: {
            description: 'Pull workspace state. Optional X-Sync-Section-Hashes header (8 section hashes in section order, comma-joined) opts into a delta response: sectionDelta true, sectionHashes for every section, and data holding only changed sections when the stored head is sectioned.',
            params: {
                type: 'object',
                properties: {
                    id: { type: 'string' }
                }
            },
            response: {
                200: {
                    type: 'object',
                    additionalProperties: true
                }
            }
        }
    }, async (request, reply) => {
        // Account state gate: first statement, outside the try below, before any read.
        await assertAccountActive(request.params.id)
        const { id } = request.params
        const password = request.headers['x-sync-password']
        const start = Date.now()
        trace('syncRoute', 'pull.start', { accountId: id })
        const sendNotModified = (row) => {
            trace('syncRoute', 'pull.not_modified', { accountId: id, timing: Date.now() - start })
            reply.status(304)
            reply.header('ETag', row.content_hash)
            return reply.send()
        }

        if (!id || !password) {
            trace('syncRoute', 'pull.error', { accountId: id, error: 'missing-credentials' })
            reply.status(400);
            return { error: 'Missing ID or Password header' }
        }

        try {
            // One statement decides auth, revision and body from a single snapshot; the blob
            // column is suppressed only when the request etag or the warm cache can answer
            // without it, so a cached or 304 pull never reads the stored value.
            const ifNoneMatch = request.headers['if-none-match'] || null
            const proposedWatch = request.headers['x-sync-known-watch']
            const knownWatch = !disabled('HILLCLIMB_RETAINED_REPLY')
                && typeof proposedWatch === 'string' && REVISION_HASH.test(proposedWatch)
                && typeof ifNoneMatch === 'string' && REVISION_HASH.test(ifNoneMatch)
                && knownWatchAllowed(id) ? proposedWatch : null
            reply.header('Cache-Control', 'private, no-store')
            // Opt-in delta: valid cached section hashes only. A delta response
            // must never be served from or stored into the shared full cache.
            const deltaHashes = parseSyncSectionHashesHeader(request.headers['x-sync-section-hashes'])
            // With the head index the blob is left out here and read by the refetch below only when it is served.
            // The auth head only answers a matching conditional pull; a pull that needs the body reads the current row.
            const authHead = request.deviceAuth?.accountUuid === id ? request.deviceAuth.head : null
            let row = authHead && ifNoneMatch && authHead.content_hash === ifNoneMatch
                ? { password: authHead.password, content_hash: authHead.content_hash, value: null }
                : kvHeadIndexed()
                    ? await db.get(`SELECT password, content_hash, NULL AS value FROM ${kvHeadSource()} WHERE key = $1`, [id])
                    : await db.get(
                        'SELECT password, content_hash, CASE WHEN content_hash = $1 OR content_hash = $2 THEN NULL ELSE value END AS value FROM kv_store WHERE key = $3',
                        [ifNoneMatch, knownWatch || deltaHashes ? null : peekSyncResponseCacheHash(id), id]
                    )
            if (isDebugReadsEnabled()) {
                recordDbRead({ table: 'kv_store', op: 'pull', rows: row ? 1 : 0, bytes: debugBytesOf(row?.value), ms: Date.now() - start })
            }

            if (!row) {
                trace('syncRoute', 'pull.error', { accountId: id, error: 'not-found' })
                reply.status(401);
                return { error: 'Unauthorized: Invalid credentials' }
            }

            const denied = await authorizeSyncPassword(request, reply, id, password, row, () => {
                fastify.log.warn({ category: 'Sync', fmt: 'sync.auth_rejected', acct: id }, `[${maskContext(id)}] Unauthorized: Password mismatch.`)
                trace('syncRoute', 'pull.error', { accountId: id, error: 'password-mismatch' })
            })
            if (denied) return denied

            if (row.content_hash && ifNoneMatch === row.content_hash) return sendNotModified(row)

            let cachedResponse = !knownWatch && !deltaHashes && row.content_hash ? getSyncResponseCache(id, row.content_hash) : null
            if (!cachedResponse && row.value == null) {
                // Suppressed blob with no cache entry (evicted mid-request): refetch plain,
                // still bound to the authenticated credential and this request's etag.
                const fresh = await db.get('SELECT value, password, content_hash FROM kv_store WHERE key = $1', [id])
                if (isDebugReadsEnabled()) {
                    recordDbRead({ table: 'kv_store', op: 'pull-refetch', rows: fresh ? 1 : 0, bytes: debugBytesOf(fresh?.value), ms: Date.now() - start })
                }
                if (!fresh || fresh.password !== row.password) {
                    trace('syncRoute', 'pull.error', { accountId: id, error: 'not-found' })
                    reply.status(401);
                    return { error: 'Unauthorized: Invalid credentials' }
                }
                row = fresh
                if (row.content_hash && ifNoneMatch === row.content_hash) return sendNotModified(row)
                cachedResponse = !knownWatch && !deltaHashes && row.content_hash ? getSyncResponseCache(id, row.content_hash) : null
            }
            if (cachedResponse) {
                const encoding = negotiateSyncResponseEncoding(request)
                const variantBytes = encoding ? await getSyncResponseCacheVariant(id, row.content_hash, encoding) : null
                if (variantBytes) {
                    trace('syncRoute', 'pull.success', { accountId: id, bytes: cachedResponse.bytes, cache: 'hit-compressed', encoding, cacheStats: syncResponseCacheStats(), timing: Date.now() - start })
                    reply.header('ETag', row.content_hash)
                    reply.header('content-type', 'application/json; charset=utf-8')
                    reply.header('content-encoding', encoding)
                    reply.header('vary', 'accept-encoding')
                    return reply.send(variantBytes)
                }
                trace('syncRoute', 'pull.success', { accountId: id, bytes: cachedResponse.bytes, cache: 'hit', cacheStats: syncResponseCacheStats(), timing: Date.now() - start })
                reply.header('ETag', row.content_hash)
                reply.header('content-type', 'application/json; charset=utf-8')
                return reply.send(cachedResponse.serialized)
            }

            // An oversize blob skips the response cache, so share one buffer across parallel pulls of the same revision.
            const liveKey = row.content_hash ? `${id}:${row.content_hash}` : null
            const live = !knownWatch && !deltaHashes && liveKey ? livePullBuffers.get(liveKey)?.deref() : undefined
            if (live) {
                trace('syncRoute', 'pull.success', { accountId: id, bytes: live.length, cache: 'live', timing: Date.now() - start })
                reply.header('ETag', row.content_hash)
                reply.header('content-type', 'application/json; charset=utf-8')
                return reply.send(live)
            }
            const decryptedValueStr = decrypt(row.value, FALLBACK_KEYS)
            const needsMigration = (row.password && typeof row.password === 'string' && !isScryptHash(row.password)) ||
                (row.value && typeof row.value === 'string' && !row.value.includes(':'))

            // A read replica never writes, this best-effort upgrade included; the primary upgrades the row on its next pull.
            if (needsMigration && !isReadOnlyReplica()) {
                fastify.log.info({ category: 'Sync', fmt: 'sync.zk_upgrade', acct: id, ms: Date.now() - start }, `[${maskContext(id)}] Upgrading sync data to Zero-Knowledge storage.`)
                // Device-authed requests carry a token in x-sync-password; it must never become the stored account password.
                const storedPass = request.deviceAuth
                    ? row.password
                    : (isScryptHash(row.password) ? row.password : await hashSyncPassword(password))
                const encryptedVal = encrypt(decryptedValueStr, PRIMARY_KEY)
                db.run('UPDATE kv_store SET password = $1, value = $2, updated_at = $3 WHERE key = $4 AND value = $5',
                    [storedPass, encryptedVal, Date.now(), id, row.value]).catch(err => {
                        fastify.log.error({ category: 'Sync' }, `[${maskContext(id)}] Migration write failed: ${err.message}`)
                    })
            }

            let syncData = {}
            if (decryptedValueStr) {
                try {
                    syncData = typeof decryptedValueStr === 'string' ? JSON.parse(decryptedValueStr) : decryptedValueStr
                } catch (e) {
                    fastify.log.warn({ category: 'Sync' }, `[${maskContext(id)}] Failed to parse sync data: ${e.message}`)
                    syncData = {}
                }
            }
            let payloadBytes = decryptedValueStr ? decryptedValueStr.length : 0
            let sectionDelta = false
            if (syncData && typeof syncData === 'object' && !Array.isArray(syncData)) {
                const manifest = parseSectionManifest(syncData)
                if (manifest && deltaHashes) {
                    const changedNames = SECTION_NAMES.filter(name => deltaHashes[name] !== manifest.sections[name].revision)
                    // loadDeltaSections returns the assembled string (concat); assign directly.
                    const assembled = await syncSections.loadDeltaSections(db, id, manifest, changedNames)
                    const { format, v, sections, sectionTag, ...outer } = syncData
                    outer.data = assembled
                    outer.sectionDelta = true
                    outer.sectionHashes = sectionHashes(manifest.sections)
                    syncData = outer
                    payloadBytes = assembled.length
                    sectionDelta = true
                    reply.header('Vary', 'X-Sync-Section-Hashes, Accept-Encoding')
                } else if (manifest) {
                    const assembled = await syncSections.loadEnvelope(db, id, manifest)
                    const { format, v, sections, sectionTag, ...outer } = syncData
                    outer.data = assembled
                    syncData = outer
                    payloadBytes = assembled.length
                }
            }
            // Omit push-only canonical metadata while preserving legacy payload shapes.
            if (syncData && typeof syncData === 'object' && !Array.isArray(syncData)) {
                delete syncData.canonicalAddons
                delete syncData.retainedWatchBlob
                let watchRevision = null
                if (typeof syncData.watchSectionRef === 'string') {
                    const revision = syncData.watchSectionRef
                    delete syncData.watchSectionRef
                    if (!watchSections || !REVISION_HASH.test(revision) || typeof syncData.watchBlob !== 'undefined') {
                        throw new Error('Invalid stored watch section reference')
                    }
                    if (revision === knownWatch && row.content_hash && syncData.isEncrypted === true
                        && typeof syncData.syncSalt === 'string' && await watchSections.exists(db, id, revision)) {
                        syncData.retainedWatchBlob = revision
                        reply.header('ETag', row.content_hash)
                        return syncData
                    }
                    syncData.watchBlob = await watchSections.load(id, revision)
                    watchRevision = revision
                }
                if (knownWatch && row.content_hash && syncData.isEncrypted === true
                    && typeof syncData.syncSalt === 'string' && typeof syncData.watchBlob === 'string'
                    && watchBlobDigest(id, watchRevision, syncData.watchBlob) === knownWatch) {
                    delete syncData.watchBlob
                    syncData.retainedWatchBlob = knownWatch
                    reply.header('ETag', row.content_hash)
                    trace('syncRoute', 'pull.retained-watch', { accountId: id, timing: Date.now() - start })
                    return syncData
                }
            }
            if (syncData && typeof syncData === 'object' && !Array.isArray(syncData) && row.content_hash && !sectionDelta) {
                // Serialize once with the route's own serializer; a later hit returns
                // these exact bytes (probe-verified identical to the object path).
                const serialized = reply.serialize(syncData)
                const cached = setSyncResponseCache(id, row.content_hash, serialized)
                trace('syncRoute', 'pull.success', { accountId: id, bytes: payloadBytes, cache: 'miss', cacheStats: syncResponseCacheStats(), timing: Date.now() - start })
                if (row.content_hash) reply.header('ETag', row.content_hash)
                reply.header('content-type', 'application/json; charset=utf-8')
                if (cached || serialized.length < LIVE_PULL_MIN_BYTES) return reply.send(serialized)
                const bytes = Buffer.from(serialized, 'utf8')
                rememberLivePull(liveKey, bytes)
                return reply.send(bytes)
            }
            trace('syncRoute', 'pull.success', { accountId: id, bytes: payloadBytes, cache: 'bypass', timing: Date.now() - start })
            if (row.content_hash) reply.header('ETag', row.content_hash)
            return syncData && typeof syncData === 'object' ? syncData : {}
        } catch (err) {
            if (err?.code === 'SYNC_SECTION_MISSING') {
                // Fail closed: stored section rows are gone, so the envelope cannot be
                // assembled. A coded 409 lets the client push a repairing snapshot
                // instead of retrying a 500 forever; never serve the raw manifest.
                fastify.log.error({ category: 'Sync', fmt: 'sync.section-missing', op: 'pull', acct: id, err }, `[${maskContext(id)}] Stored sync section unavailable; failing closed with 409: ${err.message}`)
                trace('syncRoute', 'pull.error', { accountId: id, error: 'SYNC_SECTION_MISSING', timing: Date.now() - start })
                reply.status(409);
                return { error: 'Stored sync section unavailable', code: 'SYNC_SECTION_MISSING', conflict: true }
            }
            fastify.log.error({ category: 'Sync', fmt: 'sync.error', op: 'pull', acct: id, err }, `[${maskContext(id)}] GET Error: ${err.message}`)
            trace('syncRoute', 'pull.error', { accountId: id, error: err.message, timing: Date.now() - start })
            reply.status(500);
            return { error: 'Server error, please try again later.' }
        }
    })

    const pushOptions = {
        config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
        schema: {
            params: {
                type: 'object',
                properties: { id: { type: 'string' } }
            },
            body: {
                type: 'object',
                additionalProperties: true
            }
        }
    }
    const pushSync = async (request, reply, splitWatch = false, primaryOnly = false) => {
        const postStart = Date.now()
        const primaryTiming = primaryOnly && process.env.AIOMAN_TRACE === '1' ? [] : null
        let phaseStart = primaryTiming ? performance.now() : 0
        const markPrimary = name => {
            if (!primaryTiming) return
            const end = performance.now()
            primaryTiming.push(`${name};dur=${(end - phaseStart).toFixed(3)}`)
            phaseStart = end
        }
        // Account state gate ahead of the transaction; outside the try below.
        await assertAccountActive(request.params.id)
        await assertWritablePrimary()
        try {
        const { id } = request.params
        const password = request.headers['x-sync-password']
        const data = request.body
        trace('syncRoute', 'push.start', { accountId: id, compressed: !!data?.compressed })

        if (!id || !password) {
            trace('syncRoute', 'push.error', { accountId: id, error: 'missing-credentials' })
            reply.status(400);
            return { error: 'Missing ID or Password header' }
        }
        if (Object.hasOwn(data, 'watchSectionRef') || Object.hasOwn(data, 'watchDeltas') || Object.hasOwn(data, 'watchBaseDigest')) {
            return reply.code(400).send({ error: 'Reserved checkpoint field' })
        }
        if (isReservedManifestPayload(data)) {
            return reply.code(400).send({ error: 'Reserved manifest field' })
        }

        const sectionPatchNames = data && typeof data === 'object' && Object.hasOwn(data, 'sectionPatches')
            ? validateSectionPatches(data.sectionPatches) : null
        if (Object.hasOwn(data, 'sectionPatches') && !sectionPatchNames) {
            return reply.code(400).send({ error: 'Invalid section patches' })
        }
        const reuseCandidate = typeof data?.data === 'string' ? parseSectionReuseEnvelope(data.data) : null
        // Claimed but unparseable reuse (incl. split-watch data) fails pre-tx with zero writes.
        if (!reuseCandidate && typeof data?.data === 'string' && claimsSectionReuseEnvelope(data.data)) {
            return reply.code(400).send({ error: 'Invalid sectioned-reuse payload' })
        }
        if (primaryOnly && reuseCandidate) {
            return reply.code(400).send({ error: 'Invalid primary checkpoint' })
        }
        const reuseEnvelope = primaryOnly ? null : reuseCandidate
        if (primaryOnly && sectionPatchNames) {
            const patchAllowed = ['sectionPatches', 'sectionHashes', 'syncSalt', 'baseContentHash', 'noteNotice', 'checkpointDependencies']
            if (typeof data.syncSalt !== 'string' || !data.syncSalt
                || typeof data.baseContentHash !== 'string' || !REVISION_HASH.test(data.baseContentHash)
                || (data.noteNotice !== undefined && (typeof data.noteNotice !== 'string' || !data.noteNotice || data.noteNotice.length > NOTE_NOTICE_LIMIT))
                || (data.checkpointDependencies !== undefined && (typeof data.checkpointDependencies !== 'string' || !REVISION_HASH.test(data.checkpointDependencies)))
                || Object.hasOwn(data, 'data') || Object.hasOwn(data, 'compressed')
                || Object.keys(data).some(key => !patchAllowed.includes(key))) {
                return reply.code(400).send({ error: 'Invalid section patch checkpoint' })
            }
        } else if (primaryOnly && (typeof data.data !== 'string' || !data.data || data.data.length > PRIMARY_DATA_LIMIT
            || typeof data.compressed !== 'boolean' || typeof data.syncSalt !== 'string' || !data.syncSalt
            || typeof data.baseContentHash !== 'string' || !REVISION_HASH.test(data.baseContentHash)
            || typeof data.checkpointDependencies !== 'string' || !REVISION_HASH.test(data.checkpointDependencies)
            || (data.noteNotice !== undefined && (typeof data.noteNotice !== 'string' || !data.noteNotice || data.noteNotice.length > NOTE_NOTICE_LIMIT))
            || Object.keys(data).some(key => !['data', 'compressed', 'syncSalt', 'baseContentHash', 'checkpointDependencies', 'noteNotice'].includes(key)))) {
            return reply.code(400).send({ error: 'Invalid primary checkpoint' })
        }
        if (sectionPatchNames && !primaryOnly && (typeof data.data === 'string' || typeof data.syncSalt !== 'string' || !data.syncSalt
            || (data.noteNotice !== undefined && (typeof data.noteNotice !== 'string' || !data.noteNotice || data.noteNotice.length > NOTE_NOTICE_LIMIT))
            || (data.checkpointDependencies !== undefined && (typeof data.checkpointDependencies !== 'string' || !REVISION_HASH.test(data.checkpointDependencies))))) {
            return reply.code(400).send({ error: 'Invalid section patch push' })
        }
        let canonicalReview = null
        if (!primaryOnly && Object.hasOwn(data, 'canonicalReview') && data.canonicalReview != null) {
            const rawReview = data.canonicalReview
            if (!rawReview || typeof rawReview !== 'object' || Array.isArray(rawReview)
                || typeof rawReview.accountId !== 'string' || !rawReview.accountId
                || typeof rawReview.id !== 'string' || !rawReview.id) {
                reply.status(400)
                return { error: 'Malformed canonicalReview payload' }
            }
            canonicalReview = { accountId: rawReview.accountId, id: rawReview.id }
        }
        if (Object.hasOwn(data, 'canonicalReview')) delete data.canonicalReview
        const capturePrimary = !primaryOnly && !disabled('HILLCLIMB_PRIMARY_PUBLISH')
            && request.headers['x-sync-capture-primary'] === '1'
        const serverStremioCredentialedAccounts = primaryOnly ? [] : await listStremioCredentialedAccountIds(id)
        // Backwards compatible alongside the Stremio-only set: which platforms the
        // server can read each account with. Null (not {}) for checkpoint-only pushes
        // so it can never be mistaken for an authoritative empty summary.
        const serverCredentialedPlatforms = primaryOnly ? null : await listServerCredentialSummary(id)

        const pushedKeyHashes = new Set()
        if (data.apiKeys && typeof data.apiKeys === 'object') {
            for (const apiKey of Object.values(data.apiKeys)) {
                if (typeof apiKey === 'string' && apiKey) pushedKeyHashes.add(hashApiKey(apiKey))
            }
        }
        const storedKeyHashes = new Set(
            primaryOnly ? [] : (await db.query('SELECT api_key_hash FROM account_api_keys WHERE sync_user = $1', [id])).map(r => r.api_key_hash),
        )
        let keysChanged = false
        for (const h of pushedKeyHashes) { if (!storedKeyHashes.has(h)) { keysChanged = true; break } }
        if (!keysChanged) {
            for (const h of storedKeyHashes) { if (!pushedKeyHashes.has(h)) { keysChanged = true; break } }
        }

        // scrypt (N=16384) must never run while the global SQLite tx queue is held
        // (finding #4): the hash depends only on headers, so compute it before the tx.
        // Device-authed pushes keep the stored password, so no hash is needed for them.
        // For an EXISTING row the stored scrypt hash already verifies this exact
        // password (a mismatch 401s below), so the UPDATE below keeps row.password and
        // only a possible REGISTRATION (row missing) pays the KDF - still outside the tx.
        // Password verification also runs before the tx; inside the tx only a string
        // compare re-checks that the stored credential is still the exact one verified.
        // The pre-tx result stays request-local: nothing reaches the shared auth cache
        // until the locked in-tx row confirms that exact credential, so a racing
        // request can never reuse a half-finished verification.
        const deviceSameAccount = request.deviceAuth?.accountUuid === id
        const preTxRow = deviceSameAccount ? null : await db.get(`SELECT password, content_hash, content_hint, updated_at FROM ${kvHeadSource()} WHERE key = $1`, [id])
        const preTxPassword = preTxRow?.password ?? null
        const rowMayExist = request.deviceAuth || preTxRow != null
        if (!rowMayExist && !isAcceptableNewId(id)) {
            reply.status(400);
            return { error: 'Workspace ids may only use up to 128 characters without leading or trailing whitespace, colons, or control characters.' }
        }
        const precomputedHashedPass = (request.deviceAuth || rowMayExist) ? null : await hashSyncPassword(password)

        // Pre-tx verification against the just-read stored credential. A failure is
        // deferred, not answered: the row may legally change before the tx lands (a
        // client presenting the newer password after a racing restore must still
        // authenticate), and the in-tx re-check below stays the decision point then.
        // preVerified is an explicit boolean because verifiedPassword cannot carry the
        // outcome on its own: a NULL stored password also reads as null, and a
        // passwordless row must never authorize (-a).
        let preVerified = false
        let verifiedPassword = null // exact stored string the pre-tx check authenticated
        let legacyUpgrade = null // { legacy, hashed } pending upgrade of a legacy-format row
        if (!deviceSameAccount && preTxRow != null) {
            const cachedPw = getCachedAuthBound(passwordCacheKey(id), preTxPassword)
            if (cachedPw && timingSafeEqual(cachedPw, hashAuthPassword(password))) {
                preVerified = true
                verifiedPassword = preTxPassword
            } else {
                const verified = await verifySyncPassword(password, preTxPassword)
                let authorized = verified === true
                if (verified === null) {
                    const decryptedPassword = decrypt(preTxPassword, FALLBACK_KEYS)
                    if (decryptedPassword && timingSafeEqual(decryptedPassword, password)) {
                        authorized = true
                        // Legacy upgrade KDF runs here, outside the tx; the write itself
                        // is applied inside the tx below, exactly where it used to happen.
                        const hashed = await prepareLegacyPasswordUpgrade(id, password)
                        if (hashed) legacyUpgrade = { legacy: preTxPassword, hashed }
                    }
                }
                if (authorized) {
                    preVerified = true
                    verifiedPassword = preTxPassword
                }
            }
        }

        const clientSyncedAt = data.syncedAt ? new Date(data.syncedAt).getTime() : 0
        // Present-but-unparseable or implausibly future syncedAt cannot come from a
        // current client (its outer syncedAt is always a server receipt or null), so
        // on the legacy branch it is an untrustworthy clock and must conflict rather
        // than silently win. Absent/null stays the supported first-push path.
        const clientSyncedAtPresent = data.syncedAt !== undefined && data.syncedAt !== null && data.syncedAt !== ''
        const clientSyncedAtInvalid = clientSyncedAtPresent && Number.isNaN(clientSyncedAt)
        const clientSyncedAtFuture = clientSyncedAtPresent && Number.isFinite(clientSyncedAt) && clientSyncedAt > Date.now() + 5000
        const force = data.force === true
        // contentHint is the client's hash of its logical state (pre-syncedAt stamp); unlike
        // content_hash (over the random-IV envelope, never stable), a match proves the logical
        // content is unchanged so archive/rewrite/apiKeys churn and the updated_at bump skip.
        const clientHint = typeof data.contentHint === 'string' ? data.contentHint.slice(0, 64) : null
        // Revision base the client applied (its lastSyncedCloudEtag). Comparing
        // revisions mistakes no clock for another writer: a slow device clock no
        // longer self-conflicts, and rapid concurrent writes differing by <5s
        // still conflict via hash mismatch. Null for first pushes / legacy
        // snapshots: those fall back to the timestamp guard below.
        const clientBase = typeof data.baseContentHash === 'string' && data.baseContentHash ? data.baseContentHash : null
        const legacyClockConflict = (serverUpdated) =>
            clientSyncedAtInvalid || clientSyncedAtFuture ||
            (clientSyncedAt > 0 && serverUpdated > 0 && clientSyncedAt < serverUpdated - 5000)
        // Optional per-hub revision this device last saw confirmed. Absent for old clients
        // (write as before); present entries are compare-and-swap bases for the canonical row.
        const canonicalBaseVersions = (() => {
            const raw = data.canonicalBaseVersions
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
            const map = new Map()
            for (const [accountId, hash] of Object.entries(raw)) {
                if (accountId && typeof hash === 'string' && REVISION_HASH.test(hash)) map.set(accountId, hash)
            }
            return map
        })()
        const incomingWatchDelta = splitWatch && data.watchDelta !== undefined ? normalizeWatchDelta(data.watchDelta) : null
        if (splitWatch && data.watchDelta !== undefined && (!incomingWatchDelta || data.retainWatchBlob !== undefined)) {
            reply.code(400)
            return { error: 'Invalid watch delta' }
        }
        const deltaWatch = !!incomingWatchDelta && !disabled('HILLCLIMB_WATCH_DELTAS')
        const retainingWatch = splitWatch && (data.retainWatchBlob === true || deltaWatch)
        if (splitWatch && (
            data.isEncrypted !== true || typeof data.data !== 'string' || !data.data ||
            typeof data.syncSalt !== 'string' || !data.syncSalt ||
            (retainingWatch
                ? (!clientBase || !/^[a-f0-9]{64}$/.test(clientBase) || force || data.watchBlob !== undefined)
                : (typeof data.watchBlob !== 'string' || !data.watchBlob))
        )) {
            reply.code(400)
            return { error: 'Invalid split watch envelope' }
        }

        // Postgres only: on SQLite a read outside the tx shares its connection and can see uncommitted writes.
        const head = deviceSameAccount ? request.deviceAuth.head : preTxRow
        if (!reuseEnvelope && !retainingWatch && !canonicalReview && db.type === 'postgres' && clientHint && !keysChanged && head && head.content_hint === clientHint
            && (deviceSameAccount || timingSafeEqual(getCachedAuthBound(passwordCacheKey(id), head.password), hashAuthPassword(password)))) {
            const serverUpdated = head.updated_at || 0
            const hasRevisionBase = clientBase !== null && head.content_hash != null
            const blocked = !force && (hasRevisionBase
                ? clientBase !== head.content_hash
                : legacyClockConflict(serverUpdated))
            const decoded = blocked || data.canonicalAddonsV2 === undefined ? null : decodeCanonicalAddonsV2(data.canonicalAddonsV2)
            if (!blocked && (decoded || data.canonicalAddonsV2 === undefined)
                && !(request.deviceAuth && isSessionDevice(request.headers['x-sync-device']) && data.apiKeys && typeof data.apiKeys === 'object' && hasNewApiKey(await readApiKeys(db, id), data.apiKeys))) {
                const expanded = decoded && (!data.canonicalAddons || typeof data.canonicalAddons !== 'object')
                const skipCanonical = await skipPathCanonicalReceipts(db, id, expanded ? decoded.accounts : data.canonicalAddons, fastify.log)
                // A push that committed while the receipts were read must take the full path and return its conflict.
                const skipApplied = await db.tx(async tx => {
                    const current = await tx.get('SELECT content_hash FROM kv_store WHERE key = $1 FOR UPDATE', [id])
                    if (current?.content_hash !== head.content_hash) return false
                    await writeDestinationPolicies(tx, id, data.destinationPolicies)
                    return true
                })
                if (skipApplied) {
                    if (!deviceSameAccount && getCachedAuthBound(passwordCacheKey(id), head.password)) setCachedAuth(passwordCacheKey(id), password, head.password)
                    trace('syncRoute', 'push.success', { accountId: id, skipped: true, reason: 'unchanged', keysChanged, timing: Date.now() - postStart })
                    return {
                        success: true,
                        syncedAt: serverUpdated > 0 ? new Date(Number(serverUpdated)).toISOString() : new Date().toISOString(),
                        skipped: true,
                        contentHash: head.content_hash,
                        serverStremioCredentialedAccounts,
                        serverCredentialedPlatforms,
                        canonical: skipCanonical.receipts,
                        ...(expanded ? { canonicalAddonsV2: 'accepted' } : {}),
                        ...(Object.keys(skipCanonical.versions).length > 0 ? { canonicalVersions: skipCanonical.versions } : {}),
                        ...(Object.keys(skipCanonical.reasons).length > 0 ? { canonicalReasons: skipCanonical.reasons } : {}),
                    }
                }
            }
        }

        // Revision metadata is not part of the stored content: hashing it would bump the
        // revision on every push that only advances a base version.
        const hashInput = { ...data }
        delete hashInput.canonicalBaseVersions
        const bodyStr = JSON.stringify(hashInput)
        const contentHash = crypto.createHash('sha256').update(bodyStr).digest('hex')
        // The deduplicated canonical form is expanded for the canonical store (per hub,
        // bounded) while the kv blob keeps the compact form: the blob's canonicalAddons
        // is stripped on every read, and expanding a very large workspace inline would
        // blow the runtime string limit for no reader. An old inline canonicalAddons
        // field from an older tab is accepted and stored unchanged.
        let expandedCanonicalAddons = null
        // Echoed on success so the client knows its V2 canonical part was applied; a
        // rolled-back server never sends it and the client resends inline.
        let canonicalV2Ack = {}
        if (data.canonicalAddonsV2 !== undefined) {
            const decoded = decodeCanonicalAddonsV2(data.canonicalAddonsV2)
            if (!decoded) {
                trace('syncRoute', 'push.error', { accountId: id, error: 'malformed-canonical-addons-v2' })
                reply.status(400)
                return { error: 'Malformed canonicalAddonsV2 payload' }
            }
            if (!data.canonicalAddons || typeof data.canonicalAddons !== 'object') {
                expandedCanonicalAddons = decoded.accounts
                data.canonicalAddons = decoded.compact
                canonicalV2Ack = { canonicalAddonsV2: 'accepted' }
            }
            delete data.canonicalAddonsV2
        }
        const canonicalAddonsSource = expandedCanonicalAddons ?? data.canonicalAddons
        const serverTime = new Date().toISOString()
        data.syncedAt = serverTime
        const storedData = { ...data }
        delete storedData.canonicalAddons
        delete storedData.destinationPolicies
        delete storedData.force
        delete storedData.emptiedHubs
        delete storedData.baseContentHash
        delete storedData.contentHint
        delete storedData.retainWatchBlob
        delete storedData.watchDelta
        delete storedData.canonicalBaseVersions
        delete storedData.sectionPatches
        delete storedData.sectionHashes
        // Lazily serialized: sectioned and watch-delta pushes persist a split
        // manifest or an outer envelope built from storedData fields, so the
        // full blob stringify is pure throwaway work there. Ordinary unsplit
        // payloads keep the pre-transaction serialization below, so the legacy
        // fallback inside the tx never pays a stringify under the lock.
        let cachedStoredStr = null
        const getStoredStr = () => {
            cachedStoredStr ??= JSON.stringify(storedData)
            return cachedStoredStr
        }
        const persistedFromManifestOrOuter = primaryOnly || (sectionPatchNames && !retainingWatch) || retainingWatch
            || (watchSections && splitWatch && !disabled('HILLCLIMB_WATCH_SECTIONS') && typeof storedData.watchBlob === 'string')
        const splittingCannotRun = (!sectionStorageEnabled() && !reuseEnvelope) || typeof storedData.data !== 'string'
        if (!persistedFromManifestOrOuter && splittingCannotRun) getStoredStr()
        let writtenLength = 0

        const runPushTx = () => db.tx(async (tx) => {
            const row = await tx.get(
                db.type === 'postgres'
                    ? 'SELECT password, content_hash, content_hint, updated_at FROM kv_store WHERE key = $1 FOR UPDATE'
                    : `SELECT password, content_hash, content_hint, updated_at FROM ${kvHeadSource()} WHERE key = $1`,
                [id]
            )

            const apiKeys = data.apiKeys
            const pushedAccounts = Array.isArray(data.accounts) ? data.accounts : null
            let lockedApiKeys
            let sectionPatchReceipt = null
            if (row && deviceSameAccount && row.password == null) {
                reply.status(401);
                return { error: 'Unauthorized: Password mismatch' }
            }
            if (row) {
                let storedPassword = row.password
                if (!deviceSameAccount && preVerified && row.password === verifiedPassword) {
                    // The locked row holds exactly the credential verified before the tx,
                    // so the string compare alone confirms authorization. Publishing the
                    // cache entry here (not pre-tx) is what lets a racing restore's
                    // invalidation win, and the binding to the exact credential means a
                    // hit can only ever certify that same string.
                    if (legacyUpgrade) {
                        // Legacy row verified pre-tx: persist the scrypt upgrade inside this
                        // tx (same write the old in-tx path performed) and store the new hash.
                        storedPassword = await applyLegacyPasswordUpgrade(tx, id, legacyUpgrade.hashed) || storedPassword
                    }
                    setCachedAuth(passwordCacheKey(id), password, storedPassword)
                } else if (!deviceSameAccount) {
                    // The stored credential is not the exact string verified before the tx:
                    // it changed mid-request, the pre-tx check failed, or the row carries no
                    // password at all. Re-run the original check against the locked row;
                    // scrypt inside the tx is confined to this rare path.
                    const cachedPw = getCachedAuthBound(passwordCacheKey(id), row.password)
                    if (cachedPw && timingSafeEqual(cachedPw, hashAuthPassword(password))) {
                    } else if (row.password === preTxPassword) {
                        // Deterministic short-circuit: the pre-tx cache-miss check already
                        // failed against this exact stored string (the scrypt compare and
                        // the legacy decrypt compare are deterministic, and a NULL stored
                        // password fails both), so fail now without paying the KDF again
                        // while the tx queue is held.
                        reply.status(401);
                        return { error: 'Unauthorized: Password mismatch' }
                    } else {
                        const verified = await verifySyncPassword(password, row.password)
                        let authorized = verified === true
                        if (verified === null) {
                            const decryptedPassword = decrypt(row.password, FALLBACK_KEYS)
                            if (decryptedPassword && timingSafeEqual(decryptedPassword, password)) {
                                authorized = true
                                storedPassword = await upgradeLegacyPasswordHash(tx, id, password) || storedPassword
                            }
                        }
                        if (!authorized) {
                            reply.status(401);
                            return { error: 'Unauthorized: Password mismatch' }
                        }
                        setCachedAuth(passwordCacheKey(id), password, storedPassword)
                    }
                }

                const serverUpdated = row.updated_at || 0
                const currentSyncedAt = serverUpdated > 0 ? new Date(Number(serverUpdated)).toISOString() : serverTime
                // Modern clients send the revision they applied; legacy clients send
                // only a wall-clock baseline. The revision check is authoritative when
                // both sides carry one; otherwise the timestamp guard applies. force
                // (explicit user action) bypasses both, unchanged.
                const hasRevisionBase = clientBase !== null && row.content_hash != null
                const revisionConflict = hasRevisionBase && clientBase !== row.content_hash
                const clockConflict = legacyClockConflict(serverUpdated)
                if (sectionPatchNames && clientBase !== row.content_hash) {
                    reply.code(409)
                    return { error: 'Sync conflict', conflict: true, code: 'section-conflict', contentHash: row.content_hash ?? null }
                }
                if (((primaryOnly || retainingWatch) && clientBase !== row.content_hash) ||
                    (!force && (hasRevisionBase ? revisionConflict : clockConflict))) {
                    const detail = hasRevisionBase
                        ? 'cloud revision changed since the client pull'
                        : 'legacy client timestamp predates server state'
                    fastify.log.info({ category: 'Server' }, 'Overlap for ID ' + id + ': ' + detail + ', content-hash gates the write')
                    trace('syncRoute', 'push.success', { accountId: id, skipped: true, reason: 'conflict', keysChanged, timing: Date.now() - postStart })
                    // A rejected snapshot cannot replace the winner's key registry.
                    return { success: true, conflict: true, syncedAt: currentSyncedAt, contentHash: row.content_hash ?? null, serverStremioCredentialedAccounts, serverCredentialedPlatforms }
                }

                // Conflict gate above runs first so stale clients get it without a doomed full retry.
                let reuseVerifiedRefs = null
                if (reuseEnvelope) {
                    const verified = await syncSections.verifyReuseSections(tx, id, reuseEnvelope)
                    if (verified.missing.length > 0) {
                        reply.code(409)
                        return missingSectionsBody(verified.missing)
                    }
                    reuseVerifiedRefs = verified.refs
                }

                if (primaryOnly && sectionPatchNames) {
                    if (data.checkpointDependencies !== undefined) {
                        const dependencies = await checkpointDependencies(tx, id)
                        if (dependencies.version !== data.checkpointDependencies) {
                            reply.code(409)
                            return { error: 'Workspace dependencies changed' }
                        }
                    }
                    const current = await tx.get('SELECT value FROM kv_store WHERE key = $1', [id])
                    let previous
                    try { previous = JSON.parse(decrypt(current?.value, FALLBACK_KEYS)) } catch {}
                    const manifest = parseSectionManifest(previous)
                    let changed
                    let hashes
                    let sectionBytes = 0
                    if (manifest) {
                        const next = await patchSectionManifest(tx, id, manifest, data.sectionPatches, { compressed: false, syncedAt: serverTime })
                        changed = JSON.stringify(next)
                        hashes = sectionHashes(next.sections)
                        for (const patch of Object.values(data.sectionPatches)) sectionBytes += patch.ct.length
                    } else {
                        const envelope = previous && previous.isEncrypted === true && previous.syncSalt === data.syncSalt
                            ? parseSectionedEnvelope(previous.data) : null
                        if (!envelope) {
                            reply.code(409)
                            return { error: 'Sectioned seed required', sectionedSeedRequired: true, code: 'sectioned-seed-required' }
                        }
                        const spliced = spliceSectionedEnvelope(envelope, data.sectionPatches)
                        hashes = sectionHashesOf(spliced)
                        if (sectionStorageEnabled()) {
                            const split = await planSectionSplit(tx, id, previous, JSON.stringify(spliced), await syncSections.existing(tx, id))
                            await writeSectionRows(tx, id, split.writes)
                            changed = split.persisted
                            for (const patch of Object.values(data.sectionPatches)) sectionBytes += patch.ct.length
                        } else {
                            changed = JSON.stringify({ ...previous, data: JSON.stringify(spliced), compressed: false, syncedAt: serverTime })
                        }
                    }
                    const sealed = encrypt(changed, PRIMARY_KEY)
                    await archiveCurrentKV(tx, id, id)
                    await tx.run(
                        'UPDATE kv_store SET value = $1, updated_at = $2, content_hash = $3, content_hint = NULL WHERE key = $4',
                        [sealed, Date.now(), contentHash, id],
                    )
                    await watchSections?.prune(tx, id)
                    await syncSections.prune(tx, id)
                    writtenLength = changed.length + sectionBytes
                    return { success: true, syncedAt: serverTime, contentHash, sectioned: true, sectionHashes: hashes }
                }

                if (primaryOnly) {
                    markPrimary('before_checkpoint')
                    const dependencies = await checkpointDependencies(tx, id)
                    markPrimary('dependencies')
                    if (dependencies.version !== data.checkpointDependencies) {
                        reply.code(409)
                        return { error: 'Workspace dependencies changed' }
                    }
                    const current = await tx.get('SELECT value FROM kv_store WHERE key = $1', [id])
                    markPrimary('read_checkpoint')
                    let previous
                    try { previous = JSON.parse(decrypt(current?.value, FALLBACK_KEYS)) } catch {}
                    const manifest = parseSectionManifest(previous)
                    if (previous?.isEncrypted !== true || previous.syncSalt !== data.syncSalt || (!manifest && typeof previous.data !== 'string')) {
                        reply.code(409)
                        return { error: 'Workspace checkpoint changed' }
                    }
                    let changed
                    let sectionBytes = 0
                    const split = sectionStorageEnabled() ? await planSectionSplit(tx, id, previous, data.data) : null
                    if (split) {
                        await writeSectionRows(tx, id, split.writes)
                        changed = split.persisted
                        for (const [, section] of split.writes) sectionBytes += section.ct.length
                    } else {
                        const outer = withoutSectionManifest(previous)
                        changed = JSON.stringify({
                            ...outer, data: data.data, compressed: data.compressed, syncedAt: serverTime,
                        })
                    }
                    const sealed = encrypt(changed, PRIMARY_KEY)
                    markPrimary('assemble_checkpoint')
                    if (primaryTiming) reply.header('X-Hillclimb-Checkpoint-Bytes', `${current.value.length}:${sealed.length}`)
                    await archiveCurrentKV(tx, id, id)
                    markPrimary('archive_checkpoint')
                    await tx.run(
                        'UPDATE kv_store SET value = $1, updated_at = $2, content_hash = $3, content_hint = NULL WHERE key = $4',
                        [sealed, Date.now(), contentHash, id],
                    )
                    await watchSections?.prune(tx, id)
                    await syncSections.prune(tx, id)
                    markPrimary('write_checkpoint')
                    writtenLength = changed.length + sectionBytes
                    return { success: true, syncedAt: serverTime, contentHash, checkpointDependencies: dependencies.version }
                }

                if (request.deviceAuth && isSessionDevice(request.headers['x-sync-device']) && apiKeys && typeof apiKeys === 'object') {
                    lockedApiKeys = await readApiKeys(tx, id)
                    if (hasNewApiKey(lockedApiKeys, apiKeys)) {
                        reply.status(403)
                        return { error: 'Password sign-in required', code: 'PASSWORD_AUTH_REQUIRED' }
                    }
                }

                // Revision checks precede even the no-op paths: a stale hint cannot
                // certify rejected local state or replace the winning key registry.
                if (!canonicalReview && !reuseEnvelope && ((clientHint && row.content_hint === clientHint) || row.content_hash === contentHash)) {
                    trace('syncRoute', 'push.success', { accountId: id, skipped: true, reason: 'unchanged', keysChanged, timing: Date.now() - postStart })
                    if (keysChanged && apiKeys && typeof apiKeys === 'object') {
                        await registerApiKeys(tx, id, apiKeys, pushedAccounts, lockedApiKeys ?? await readApiKeys(tx, id))
                    }
                    // Receipts still describe what the server holds: a lost response
                    // before this retry may have committed the canonical writes, and
                    // empty receipts here would strand the caller's merge base.
                    const skipCanonical = await skipPathCanonicalReceipts(tx, id, canonicalAddonsSource, fastify.log)
                    await writeDestinationPolicies(tx, id, data.destinationPolicies)
                    return {
                        success: true,
                        syncedAt: currentSyncedAt,
                        skipped: true,
                        contentHash: row.content_hash,
                        serverStremioCredentialedAccounts,
                        serverCredentialedPlatforms,
                        canonical: skipCanonical.receipts,
                        ...canonicalV2Ack,
                        ...(Object.keys(skipCanonical.versions).length > 0 ? { canonicalVersions: skipCanonical.versions } : {}),
                        ...(Object.keys(skipCanonical.reasons).length > 0 ? { canonicalReasons: skipCanonical.reasons } : {}),
                    }
                }

                let persisted = null
                let sectionBytes = 0
                if (sectionPatchNames && !retainingWatch) {
                    const current = await tx.get('SELECT value FROM kv_store WHERE key = $1', [id])
                    let previous = null
                    try { previous = JSON.parse(decrypt(current?.value, FALLBACK_KEYS)) } catch {}
                    const manifest = parseSectionManifest(previous)
                    if (manifest) {
                        const next = await patchSectionManifest(tx, id, manifest, data.sectionPatches, { compressed: false, syncedAt: serverTime })
                        sectionPatchReceipt = sectionHashes(next.sections)
                        persisted = JSON.stringify(next)
                        for (const patch of Object.values(data.sectionPatches)) sectionBytes += patch.ct.length
                    } else {
                        const envelope = previous && previous.isEncrypted === true && previous.syncSalt === storedData.syncSalt
                            ? parseSectionedEnvelope(previous.data) : null
                        if (!envelope) {
                            reply.code(409)
                            return { error: 'Sectioned seed required', sectionedSeedRequired: true, code: 'sectioned-seed-required' }
                        }
                        const spliced = spliceSectionedEnvelope(envelope, data.sectionPatches)
                        sectionPatchReceipt = sectionHashesOf(spliced)
                        if (sectionStorageEnabled()) {
                            const split = await planSectionSplit(tx, id, previous, JSON.stringify(spliced))
                            await writeSectionRows(tx, id, split.writes)
                            persisted = split.persisted
                            for (const patch of Object.values(data.sectionPatches)) sectionBytes += patch.ct.length
                        } else {
                            persisted = JSON.stringify({ ...previous, data: JSON.stringify(spliced), compressed: false, syncedAt: serverTime })
                        }
                    }
                    writtenLength = persisted.length + sectionBytes
                } else if (retainingWatch) {
                    const current = await tx.get('SELECT value FROM kv_store WHERE key = $1', [id])
                    let previous = null
                    try { previous = JSON.parse(decrypt(current?.value, FALLBACK_KEYS)) } catch {}
                    const previousRef = watchSections && typeof previous?.watchSectionRef === 'string' ? previous.watchSectionRef : null
                    if (previous?.syncSalt !== storedData.syncSalt
                        || (!previousRef && (typeof previous?.watchBlob !== 'string' || !previous.watchBlob))) {
                        return { success: true, conflict: true, syncedAt: currentSyncedAt,
                            contentHash: row.content_hash, serverStremioCredentialedAccounts, serverCredentialedPlatforms }
                    }
                    const retainedWatch = previousRef ? { watchSectionRef: previousRef } : { watchBlob: previous.watchBlob }
                    let extra
                    if (deltaWatch) {
                        const appended = appendWatchDelta(previous, incomingWatchDelta)
                        if (!appended.ok) {
                            reply.code(409)
                            return { error: 'Watch delta rejected', watchDeltaRejected: true, code: `watch-delta-${appended.reason}` }
                        }
                        extra = { watchBaseDigest: appended.base, watchDeltas: appended.chain }
                    } else {
                        // A plain retain keeps any chain another device built on top of
                        // this base; dropping it would lose their events everywhere.
                        // A corrupt stored chain (null) is dropped whole instead:
                        // its digest gap could never replay, so the retained blob
                        // stands alone as the base for the next full/delta round.
                        const chain = storedWatchDeltaChain(previous)
                        const baseDigest = storedWatchBaseDigest(previous)
                        extra = chain && chain.length > 0 ? { watchBaseDigest: baseDigest, watchDeltas: chain } : {}
                    }
                    const outer = { ...storedData, ...retainedWatch, ...extra }
                    const split = reuseEnvelope
                        ? await planSectionPush(tx, id, outer, storedData.data, reuseEnvelope, reuseVerifiedRefs)
                        : sectionStorageEnabled() ? await planSectionSplit(tx, id, outer, storedData.data) : null
                    if (split) {
                        await writeSectionRows(tx, id, split.writes)
                        persisted = split.persisted
                        for (const [, section] of split.writes) sectionBytes += section.ct.length
                    } else {
                        persisted = JSON.stringify(outer)
                    }
                    writtenLength = persisted.length + sectionBytes
                } else if (watchSections && splitWatch && !disabled('HILLCLIMB_WATCH_SECTIONS') && typeof storedData.watchBlob === 'string') {
                    const { watchBlob, ...otherFields } = storedData
                    const watchSectionRef = await watchSections.store(tx, id, watchBlob)
                    const outer = { ...otherFields, watchSectionRef }
                    const split = reuseEnvelope
                        ? await planSectionPush(tx, id, outer, otherFields.data, reuseEnvelope, reuseVerifiedRefs)
                        : sectionStorageEnabled() ? await planSectionSplit(tx, id, outer, otherFields.data) : null
                    if (split) {
                        await writeSectionRows(tx, id, split.writes)
                        persisted = split.persisted
                        for (const [, section] of split.writes) sectionBytes += section.ct.length
                    } else {
                        persisted = JSON.stringify(outer)
                    }
                    // This transaction also writes the separate watch ciphertext.
                    writtenLength = persisted.length + watchBlob.length + sectionBytes
                } else if ((sectionStorageEnabled() || reuseEnvelope) && typeof storedData.data === 'string') {
                    const split = await planSectionPush(tx, id, storedData, storedData.data, reuseEnvelope, reuseVerifiedRefs)
                    if (split) {
                        await writeSectionRows(tx, id, split.writes)
                        persisted = split.persisted
                        for (const [, section] of split.writes) sectionBytes += section.ct.length
                        writtenLength = persisted.length + sectionBytes
                    } else {
                        persisted = getStoredStr()
                        writtenLength = persisted.length
                    }
                }
                if (persisted === null) {
                    persisted = getStoredStr()
                    writtenLength = persisted.length
                }

                await archiveCurrentKV(tx, id, id)

                const encryptedVal = encrypt(persisted, PRIMARY_KEY)
                // Device-authed pushes carry a token in x-sync-password; it must never become the stored account password.
                // An existing row keeps its verified scrypt hash (no re-salt churn per push).
                const hashedPass = request.deviceAuth ? storedPassword : (precomputedHashedPass ?? storedPassword)
                await tx.run(`
                    UPDATE kv_store
                    SET value = $1, password = $2, updated_at = $3, content_hash = $4, content_hint = $5
                    WHERE key = $6
                `, [encryptedVal, hashedPass, Date.now(), contentHash, clientHint, id])
                await watchSections?.prune(tx, id)
                await syncSections.prune(tx, id)
            } else {
                // Device auth requires an existing account row; an INSERT here means the row vanished mid-request, so fail closed.
                if (request.deviceAuth) {
                    reply.status(401);
                    return { error: 'Unauthorized: Password mismatch' }
                }
                if (reuseEnvelope) {
                    reply.code(409)
                    return missingSectionsBody(SECTION_NAMES.filter(name => !reuseEnvelope.sections[name]))
                }
                if (primaryOnly || retainingWatch) {
                    reply.status(409)
                    return { error: primaryOnly ? 'No existing checkpoint to retain' : 'No watch snapshot to retain' }
                }
                // Race guard: the pre-tx existence check saw a row but the tx does not
                // (account deleted mid-request). Never INSERT a null password hash -
                // fail closed and let the client retry.
                if (!precomputedHashedPass) {
                    reply.status(409);
                    return { error: 'Account changed during push; please retry' }
                }
                if (isRegistrationsClosed()) {
                    reply.status(403);
                    return { error: 'Registrations are closed on this instance.' }
                }
                const hashedPass = precomputedHashedPass
                await tx.run(`
                    INSERT INTO kv_store (key, value, password, updated_at, content_hash, content_hint)
                    VALUES ($1, $2, $3, $4, $5, $6)
                `, [id, encrypt(getStoredStr(), PRIMARY_KEY), hashedPass, Date.now(), contentHash, clientHint])
                writtenLength = getStoredStr().length
                // First push then seeds the same split storage an update would: the
                // section tables FK-reference kv_store, so they can only land after it.
                let persisted = getStoredStr()
                if (watchSections && splitWatch && !disabled('HILLCLIMB_WATCH_SECTIONS') && typeof storedData.watchBlob === 'string') {
                    const { watchBlob, ...otherFields } = storedData
                    const watchSectionRef = await watchSections.store(tx, id, watchBlob)
                    const outer = { ...otherFields, watchSectionRef }
                    const split = sectionStorageEnabled() ? await planSectionSplit(tx, id, outer, otherFields.data) : null
                    if (split) await writeSectionRows(tx, id, split.writes)
                    persisted = split ? split.persisted : JSON.stringify(outer)
                } else if (sectionStorageEnabled() && typeof storedData.data === 'string') {
                    const split = await planSectionSplit(tx, id, storedData, storedData.data)
                    if (split) {
                        await writeSectionRows(tx, id, split.writes)
                        persisted = split.persisted
                    }
                }
                if (persisted !== getStoredStr()) {
                    await tx.run('UPDATE kv_store SET value = $1 WHERE key = $2', [encrypt(persisted, PRIMARY_KEY), id])
                }
            }

            if (apiKeys && typeof apiKeys === 'object') {
                await registerApiKeys(tx, id, apiKeys, pushedAccounts, lockedApiKeys ?? await readApiKeys(tx, id))
            }

            // Server-readable canonical addon lists: the Hydra inbound source for Hubs the
            // server can't otherwise read (Nuvio-only / local-only). Midnight-safe: the guard
            // no-ops when an account's addon list is unchanged, so re-syncs don't churn the row.
            const canonicalAddons = canonicalAddonsSource
            const canonicalWrites = []
            // Per-hub receipts: the client advances its canonical merge base only
            // for hubs the server confirmed it holds. Old clients ignore these.
            // Rejection reasons in the response are deliberately generic; the
            // specific cause stays in server logs and traces only.
            const canonicalReceipts = {}
            const canonicalReasons = {}
            // sha256 of each confirmed hub's stored plaintext: the client records it
            // as its base version so the next reconcile can skip unchanged hubs.
            const canonicalVersions = {}
            let canonicalReviewResolved = null
            if (canonicalAddons && typeof canonicalAddons === 'object') {
                const now = Date.now()
                const emptyCanonicalIds = new Set()
                const canonicalRows = []
                for (const [accountId, addons] of Object.entries(canonicalAddons)) {
                    if (!accountId || !Array.isArray(addons)) continue
                    canonicalRows.push([accountId, id, now])
                    if (addons.length === 0) emptyCanonicalIds.add(accountId)
                    canonicalWrites.push([accountId, addons])
                }
                // Shrink guard (mirror of the client fold's inbound-deletes-don't-shrink):
                // a client that never folded an external push has local=[] for an account
                // whose server store is populated; pushing that empty list would destroy
                // the external write. An empty incoming list never overwrites a non-empty
                // store UNLESS the client flags the hub in emptiedHubs - the fold marks a
                // hub once it merges external content in, so a later empty push from a
                // marked hub is a deliberate full removal, not a fold-starved client.
                const emptiedHubs = Array.isArray(data.emptiedHubs)
                    ? new Set(data.emptiedHubs.filter(h => typeof h === 'string'))
                    : new Set()
                const CANONICAL_CHUNK = 100
                const shrinkCandidates = [...emptyCanonicalIds].filter(accountId => !emptiedHubs.has(accountId))
                if (shrinkCandidates.length > 0) {
                    // One chunked read instead of a SELECT per empty hub; each candidate is
                    // still decided on its own stored list below. Prefer this owner's row,
                    // but also guard an unadopted legacy blank row: an empty push must never
                    // destroy its addon_list.
                    const storedEmpty = new Map()
                    for (let i = 0; i < shrinkCandidates.length; i += CANONICAL_CHUNK) {
                        const ids = shrinkCandidates.slice(i, i + CANONICAL_CHUNK)
                        // The SQLite layer expands each $n to its own bind in text order, so
                        // placeholders are numbered as they appear: $1 filters owner-or-blank,
                        // the IN list follows, and the owner id is bound once more at the end
                        // for owner-first ordering.
                        const inList = ids.map((_, j) => `$${j + 2}`).join(', ')
                        const ownerOrder = ids.length + 2
                        const rows = await tx.query(
                            `SELECT account_id, addon_list FROM account_canonical_addons
                             WHERE sync_user IN ($1, '') AND account_id IN (${inList}) AND addon_list IS NOT NULL
                             ORDER BY account_id, (sync_user = $${ownerOrder}) DESC`,
                            [id, ...ids, id],
                        )
                        // Owner rows sort first; keep the first non-null list per account.
                        for (const row of rows) if (row.addon_list && !storedEmpty.has(row.account_id)) storedEmpty.set(row.account_id, row.addon_list)
                    }
                    for (const accountId of shrinkCandidates) {
                        const addonList = storedEmpty.get(accountId)
                        if (!addonList) continue
                        const decrypted = openListText(addonList)
                        if (!decrypted) continue
                        try {
                            const parsed = JSON.parse(decrypted)
                            if (Array.isArray(parsed) && parsed.length > 0) {
                                const idx = canonicalWrites.findIndex(([aid]) => aid === accountId)
                                if (idx >= 0) canonicalWrites.splice(idx, 1)
                                canonicalReceipts[accountId] = 'rejected'
                                canonicalReasons[accountId] = 'not-applied'
                                fastify.log.warn({ category: 'Sync', fmt: 'sync.canonical_skip', acct: accountId, reason: 'empty-push' }, `Canonical shrink guard: kept ${parsed.length} stored addon(s) for account ${accountId} (push carried an empty list - likely unfolded external write).`)
                            }
                        } catch {}
                    }
                }
                // A deleted account is tombstoned for this owner: a stale device must
                // not recreate its canonical row. Filter before the INSERT below.
                if (canonicalRows.length > 0) {
                    const tombstoned = await tombstonedAccountIds(id, canonicalRows.map(r => r[0]), tx)
                    if (tombstoned.size > 0) {
                        for (let i = canonicalRows.length - 1; i >= 0; i--) {
                            if (tombstoned.has(canonicalRows[i][0])) canonicalRows.splice(i, 1)
                        }
                        for (let i = canonicalWrites.length - 1; i >= 0; i--) {
                            if (!tombstoned.has(canonicalWrites[i][0])) continue
                            canonicalReceipts[canonicalWrites[i][0]] = 'rejected'
                            canonicalReasons[canonicalWrites[i][0]] = 'not-applied'
                            canonicalWrites.splice(i, 1)
                        }
                        fastify.log.warn({ category: 'Sync', fmt: 'sync.canonical_skip', n: tombstoned.size, reason: 'account-deleted' }, `Canonical write skipped: ${tombstoned.size} account(s) were deleted by the owner.`)
                    }
                }
                // Claim unowned legacy rows (sync_user '') before inserting owner rows, so
                // an adopted addon_list stays reachable and the guards below still apply.
                const claimIds = canonicalRows.map(r => r[0]).sort()
                // Postgres does not lock IN-list rows in sorted order: lock every blank
                // row in one ordered statement, then the chunked UPDATEs re-take them.
                if (db.type === 'postgres' && claimIds.length > 0) {
                    await tx.query(
                        `SELECT account_id FROM account_canonical_addons WHERE sync_user = '' AND account_id = ANY($1::text[]) ORDER BY account_id FOR UPDATE`,
                        [claimIds],
                    )
                }
                for (let i = 0; i < claimIds.length; i += CANONICAL_CHUNK) {
                    const ids = claimIds.slice(i, i + CANONICAL_CHUNK)
                    const inList = ids.map((_, j) => `$${j + 2}`).join(', ')
                    // Never take a blank row when any workspace already owns the
                    // account, so a second workspace cannot steal legacy data.
                    await tx.run(
                        `UPDATE account_canonical_addons SET sync_user = $1
                         WHERE sync_user = '' AND account_id IN (${inList})
                           AND NOT EXISTS (SELECT 1 FROM account_canonical_addons c WHERE c.account_id = account_canonical_addons.account_id AND c.sync_user <> '')`,
                        [id, ...ids],
                    )
                }
                for (let i = 0; i < canonicalRows.length; i += CANONICAL_CHUNK) {
                    const chunk = canonicalRows.slice(i, i + CANONICAL_CHUNK)
                    if (chunk.length === 0) continue
                    const placeholders = buildMultiRowPlaceholders(chunk.length, 3)
                    const params = chunk.flat()
                    const sql = db.type === 'postgres'
                        ? `INSERT INTO account_canonical_addons (account_id, sync_user, updated_at) VALUES ${placeholders} ON CONFLICT (sync_user, account_id) DO NOTHING`
                        : `INSERT OR IGNORE INTO account_canonical_addons (account_id, sync_user, updated_at) VALUES ${placeholders}`
                    await tx.run(sql, params)
                }
                const storedCanonical = new Map()
                for (let i = 0; i < canonicalWrites.length; i += CANONICAL_CHUNK) {
                    const ids = canonicalWrites.slice(i, i + CANONICAL_CHUNK).map(([accountId]) => accountId)
                    if (ids.length === 0) continue
                    const inList = ids.map((_, j) => `$${j + 2}`).join(', ')
                    const lock = db.type === 'postgres' ? ' FOR UPDATE' : ''
                    const rows = await tx.query(
                        `SELECT account_id, addon_list, review_hold FROM account_canonical_addons WHERE sync_user = $1 AND account_id IN (${inList})${lock}`,
                        [id, ...ids],
                    )
                    if (isDebugReadsEnabled()) {
                        recordDbRead({ table: 'account_canonical_addons', op: 'push-read', rows: rows.length, bytes: rows.reduce((sum, r) => sum + debugBytesOf(r.addon_list), 0) })
                    }
                    for (const row of rows) storedCanonical.set(row.account_id, row)
                }
                let canonicalGateSkips = 0
                // Postgres: canonical row updates are queued and written as multi-row
                // statements; RETURNING settles each receipt like the per-row update did.
                const pendingCanonicalUpdates = []
                const flushCanonicalUpdates = async () => {
                    if (pendingCanonicalUpdates.length === 0) return
                    const rows = pendingCanonicalUpdates.splice(0, pendingCanonicalUpdates.length)
                    for (let i = 0; i < rows.length; i += CANONICAL_CHUNK) {
                        const chunk = rows.slice(i, i + CANONICAL_CHUNK)
                        const tuples = chunk.map((_, j) => {
                            const base = j * 5
                            return `(CAST($${base + 1} AS TEXT), CAST($${base + 2} AS TEXT), CAST($${base + 3} AS TEXT), CAST($${base + 4} AS BIGINT), CAST($${base + 5} AS BOOLEAN))`
                        }).join(', ')
                        const params = chunk.flatMap(row => [row.accountId, row.addonList, id, row.updatedAt, row.clearHold])
                        const written = new Set((await tx.query(
                            `UPDATE account_canonical_addons AS c
                             SET addon_list = v.addon_list, sync_user = v.sync_user, updated_at = v.updated_at,
                                 review_hold = CASE WHEN v.clear_hold THEN NULL ELSE c.review_hold END
                             FROM (VALUES ${tuples}) AS v(account_id, addon_list, sync_user, updated_at, clear_hold)
                             WHERE c.account_id = v.account_id AND c.sync_user = v.sync_user
                             RETURNING c.account_id`,
                            params,
                        ) || []).map(row => row.account_id))
                        for (const row of chunk) {
                            if (written.has(row.accountId)) {
                                canonicalReceipts[row.accountId] = 'applied'
                                canonicalVersions[row.accountId] = row.storedHash
                                evictSealedCiphertext(row.previousCiphertext)
                                if (row.reviewId) canonicalReviewResolved = row.reviewId
                            } else {
                                canonicalReceipts[row.accountId] = 'rejected'
                                canonicalReasons[row.accountId] = 'not-applied'
                                fastify.log.warn({ category: 'Sync', fmt: 'sync.canonical_skip', acct: row.accountId, reason: 'not-matched' }, `Canonical write matched no row for ${maskContext(row.accountId)}; the hub changed ownership during this push.`)
                            }
                        }
                    }
                }
                for (const [accountId, addons] of canonicalWrites) {
                    const stored = JSON.stringify(addons)
                    const currentRow = storedCanonical.get(accountId)
                    const currentEncrypted = currentRow?.addon_list
                    const baseVersion = canonicalBaseVersions?.get(accountId)
                    const resolvingHub = canonicalReview?.accountId === accountId
                    // Hash gate: a cached entry whose plaintext hash equals the incoming
                    // hash is byte-identical, so decrypt+parse+structural compare skip.
                    const peeked = currentEncrypted ? peekCachedSealed(currentEncrypted) : null
                    if (peeked && !currentRow?.review_hold && !resolvingHub
                        && peeked.plaintextHash === crypto.createHash('sha256').update(stored).digest('hex')) {
                        canonicalGateSkips++
                        canonicalReceipts[accountId] = 'unchanged'
                        canonicalVersions[accountId] = peeked.plaintextHash
                        continue
                    }
                    let currentPlaintext = null
                    let currentParsed = null
                    if (peeked) {
                        currentPlaintext = peeked.plaintext
                        currentParsed = peeked.parsed
                    } else if (currentEncrypted) {
                        const cached = cachedDecryptSealed(currentEncrypted, id)
                        currentPlaintext = cached?.plaintext ?? null
                        currentParsed = cached?.parsed ?? null
                    }
                    // Missing revisions on an updated client mean this hub was never
                    // observed. An incomplete first fetch cannot authorize a replacement.
                    // Legacy clients omit the map entirely. Never replace unreadable data.
                    if (currentEncrypted != null && (!Array.isArray(currentParsed) ||
                        (canonicalBaseVersions && !baseVersion && !jsonStructurallyEqual(currentParsed, addons)))) {
                        canonicalReceipts[accountId] = 'rejected'
                        canonicalReasons[accountId] = Array.isArray(currentParsed) ? 'not-applied' : 'unreadable'
                        continue
                    }
                    if (baseVersion && currentPlaintext !== null) {
                        // Optimistic concurrency: replace only the revision this device
                        // last saw. Another device, or a Hydra save (which writes this
                        // row without touching the kv revision), must not be clobbered.
                        // An absent row has nothing to clobber, so it is created below.
                        if (crypto.createHash('sha256').update(currentPlaintext).digest('hex') !== baseVersion) {
                            canonicalReceipts[accountId] = 'rejected'
                            canonicalReasons[accountId] = 'not-applied'
                            fastify.log.warn({ category: 'Sync', fmt: 'sync.canonical_skip', acct: accountId, reason: 'stale-revision' }, `Canonical write rejected for ${maskContext(accountId)}: the stored hub changed since this device last saw it.`)
                            continue
                        }
                    }
                    const held = activeCanonicalReview(currentRow?.review_hold, currentParsed)
                    const resolving = canonicalReview?.accountId === accountId
                    if (resolving && (!baseVersion || !held?.id || held.id !== canonicalReview.id)) continue
                    if (held && !resolving && !jsonStructurallyEqual(currentParsed, addons)) {
                        canonicalReceipts[accountId] = 'rejected'
                        canonicalReasons[accountId] = 'review-hold'
                        continue
                    }
                    // A structurally identical list is already stored. Do not rewrite it
                    // (updated_at churn) and report the server's own hash as the base.
                    if (currentPlaintext !== null && jsonStructurallyEqual(currentParsed, addons)) {
                        canonicalReceipts[accountId] = 'unchanged'
                        canonicalVersions[accountId] = crypto.createHash('sha256').update(currentPlaintext).digest('hex')
                        if (resolving) canonicalReviewResolved = held.id
                        continue
                    }
                    const clearStaleHold = !held && currentRow?.review_hold != null
                    if (db.type === 'postgres') {
                        pendingCanonicalUpdates.push({
                            accountId,
                            addonList: sealListText(stored),
                            updatedAt: now,
                            clearHold: clearStaleHold,
                            storedHash: crypto.createHash('sha256').update(stored).digest('hex'),
                            reviewId: resolving ? held.id : null,
                            previousCiphertext: currentEncrypted,
                        })
                    } else {
                        const clearSql = clearStaleHold ? ', review_hold = NULL' : ''
                        const result = await tx.run(
                            `UPDATE account_canonical_addons SET addon_list = $1, sync_user = $2, updated_at = $3${clearSql} WHERE account_id = $4 AND sync_user = $5`,
                            [sealListText(stored), id, now, accountId, id],
                        )
                        if ((result?.changes || 0) > 0) {
                            canonicalReceipts[accountId] = 'applied'
                            canonicalVersions[accountId] = crypto.createHash('sha256').update(stored).digest('hex')
                            evictSealedCiphertext(currentEncrypted)
                            if (resolving) canonicalReviewResolved = held.id
                        } else {
                            canonicalReceipts[accountId] = 'rejected'
                            canonicalReasons[accountId] = 'not-applied'
                            fastify.log.warn({ category: 'Sync', fmt: 'sync.canonical_skip', acct: accountId, reason: 'not-matched' }, `Canonical write matched no row for ${maskContext(accountId)}; the hub changed ownership during this push.`)
                        }
                    }
                }
                await flushCanonicalUpdates()
                if (canonicalGateSkips > 0) trace('syncRoute', 'canonical.hash_gate', { accountId: id, skipped: canonicalGateSkips })
            }

            if (canonicalReview) {
                if (!canonicalReviewResolved) throw Object.assign(new Error('Review expired'), { code: 'STALE_ADDON_REVIEW' })
                const cleared = await tx.run(
                    'UPDATE account_canonical_addons SET review_hold = NULL WHERE account_id = $1 AND sync_user = $2 AND review_hold IS NOT NULL',
                    [canonicalReview.accountId, id],
                )
                if (!cleared.changes) throw Object.assign(new Error('Review expired'), { code: 'STALE_ADDON_REVIEW' })
            }
            await writeDestinationPolicies(tx, id, data.destinationPolicies)

            invalidateSyncResponseCache(id)
            // A successful push does NOT change the account password (it stores the
            // same verified value), so the 60s password cache stays valid - exactly
            // like the no-op/conflict early returns above. Restore and delete keep
            // their invalidations because they swap or remove the password.
            for (const [accountId] of canonicalWrites) {
                invalidateCanonicalAddons(accountId, id)
            }
            trace('syncRoute', 'push.success', { accountId: id, bytes: traceEnabled() ? getStoredStr().length : (cachedStoredStr?.length ?? 0), timing: Date.now() - postStart })
            const dependencies = capturePrimary ? await checkpointDependencies(tx, id) : null
            return {
                success: true,
                syncedAt: serverTime,
                contentHash,
                serverStremioCredentialedAccounts,
                serverCredentialedPlatforms,
                canonical: canonicalReceipts,
                ...(dependencies ? { checkpointDependencies: dependencies.version } : {}),
                ...canonicalV2Ack,
                ...(Object.keys(canonicalVersions).length > 0 ? { canonicalVersions } : {}),
                ...(Object.keys(canonicalReasons).length > 0 ? { canonicalReasons } : {}),
                ...(canonicalReviewResolved ? { canonicalReviewResolved } : {}),
                ...(sectionPatchReceipt ? { sectioned: true, sectionHashes: sectionPatchReceipt } : {}),
            }
        })
        // The ordered legacy-row pre-lock removes the known lock-order inversion, but
        // Postgres can still deadlock the push tx on another statement pair. db.tx
        // rolls the whole transaction back on deadlock, so one bounded re-run of the
        // identical envelope is safe (auth caches and reply status are idempotent).
        // Deadlock SQLSTATE only: at the default READ COMMITTED there is no
        // serialization-failure path, and SQLite cannot deadlock (single-writer queue).
        let pushOutcome
        try {
            pushOutcome = await runPushTx()
        } catch (err) {
            if (db.type !== 'postgres' || err?.code !== '40P01') throw err
            fastify.log.warn({ category: 'Sync', fmt: 'sync.push_deadlock', acct: id, retry: '2/2' }, `[${maskContext(id)}] Push transaction deadlocked on PostgreSQL; retrying once.`)
            trace('syncRoute', 'push.deadlock_retry', { accountId: id })
            pushOutcome = await runPushTx()
        }
        // Bounded WAL checkpoint after a real write only (skip/conflict return inside the
        // tx): an archive plus rewrite moves roughly twice the envelope into the WAL.
        if (pushOutcome?.success && !pushOutcome.skipped && !pushOutcome.conflict) {
            markPrimary('commit')
            if (primaryTiming) reply.header('X-Hillclimb-Checkpoint-Timing', primaryTiming.join(', '))
            if (primaryOnly) invalidateSyncResponseCache(id)
            if (db.type === 'sqlite') noteSyncWrite(writtenLength * 2)
            const edit = primaryOnly && !disabled('HILLCLIMB_DIRECT_NOTE') && data.noteNotice
                ? { base: clientBase, revision: pushOutcome.contentHash, syncedAt: pushOutcome.syncedAt, ciphertext: data.noteNotice }
                : true
            changes?.notify(id, edit)
        }
        return pushOutcome
        } catch (err) {
            if (err?.code === 'STALE_ADDON_REVIEW') {
                return reply.code(409).send({ code: 'stale_addon_review', message: 'The saved addon list changed. Review it again.' })
            }
            fastify.log.error({ category: 'Sync', fmt: 'sync.error', op: 'push', acct: request.params?.id ?? null, err }, `POST /api/sync error: ${err.message}`)
            trace('syncRoute', 'push.error', { accountId: request.params?.id, error: err.message, timing: Date.now() - postStart })
            reply.status(500)
            return { error: 'Internal sync error' }
        }
    }
    fastify.post('/api/sync/:id', pushOptions, (request, reply) => pushSync(request, reply))
    if (!disabled('HILLCLIMB_PRIMARY_PUBLISH')) {
        fastify.post('/api/sync/:id/checkpoint-primary', pushOptions, (request, reply) => pushSync(request, reply, false, true))
    }
    if (!disabled('HILLCLIMB_RETAINED_WATCH')) {
        fastify.post('/api/sync/:id/retained-watch', pushOptions, (request, reply) => pushSync(request, reply, true))
    }

    fastify.post('/api/sync/:id/restore', {
        bodyLimit: 1024 * 16,
        config: { rateLimit: { max: 5, timeWindow: '1 minute' } }
    }, async (request, reply) => {
        // Account state gate ahead of the archived-history read; outside the try below.
        await assertAccountActive(request.params.id)
        await assertWritablePrimary()
        const restoreStart = Date.now()
        const { id } = request.params
        const password = request.headers['x-sync-password']
        trace('syncRoute', 'restore.start', { accountId: id })

        if (!id || !password) {
            reply.status(400)
            return { error: 'Missing ID or Password header' }
        }

        if (request.deviceAuth && isSessionDevice(request.headers['x-sync-device'])) {
            reply.status(403)
            return { error: 'Password sign-in required', code: 'PASSWORD_AUTH_REQUIRED' }
        }

        try {
            const row = await db.get('SELECT password FROM kv_store WHERE key = $1', [id])
            if (!row) {
                reply.status(401)
                return { error: 'Unauthorized: Invalid credentials' }
            }

            const cachedPw = request.deviceAuth?.accountUuid === id ? null : getCachedAuth(passwordCacheKey(id))
            if (request.deviceAuth?.accountUuid !== id && !(cachedPw && timingSafeEqual(cachedPw, hashAuthPassword(password)))) {
                const verified = await verifySyncPassword(password, row.password)
                let authorized = verified === true
                let upgradedHash = null
                if (verified === null) {
                    const decryptedPassword = decrypt(row.password, FALLBACK_KEYS)
                    if (decryptedPassword && timingSafeEqual(decryptedPassword, password)) {
                        authorized = true
                        upgradedHash = await upgradeLegacyPasswordHash(db, id, password)
                    }
                }
                if (!authorized) {
                    reply.status(401)
                    return { error: 'Unauthorized: Invalid credentials' }
                }
                setCachedAuth(passwordCacheKey(id), password, upgradedHash || row.password)
            }

            const result = await db.tx(async (tx) => {
                const head = await tx.get(`SELECT password, content_hash, updated_at FROM kv_store WHERE key = $1${db.type === 'postgres' ? ' FOR UPDATE' : ''}`, [id])
                const historyRows = await tx.query(
                    'SELECT value, password, content_hash, updated_at, archived_at FROM kv_store_history WHERE key = $1 ORDER BY archived_at DESC LIMIT $2',
                    [id, KV_HISTORY_KEEP + 1]
                )
                // Capture the target before archiving: newest row that differs from
                // the head and can authenticate its workspace again.
                const archived = (historyRows || []).find(row => row.password != null && row.content_hash !== head?.content_hash)
                if (isDebugReadsEnabled()) {
                    recordDbRead({ table: 'kv_store_history', op: 'restore', rows: archived ? 1 : 0, bytes: debugBytesOf(archived?.value), ageMs: ageMsFromEpoch(archived?.archived_at), ms: Date.now() - restoreStart })
                }
                // A history row without a password cannot authenticate its workspace again:
                // writing it would null the live credential and lock the account out for good.
                if (!archived) return { restored: false }

                // Archive the displaced head first, transactionally: if the
                // archive fails this throws and the whole restore rolls back,
                // so restoring never destroys the version it replaces.
                await archiveCurrentKV(tx, id, id, { force: true })

                const restored = await tx.run(
                    `UPDATE kv_store SET value = $1, password = $2, updated_at = $3, content_hash = $4, content_hint = NULL WHERE key = $5 AND password IS NOT NULL`,
                    [archived.value, archived.password, Math.max(Date.now(), (Number(head.updated_at) || 0) + 1), archived.content_hash, id]
                )
                if (restored?.changes) {
                    await watchSections?.prune(tx, id)
                    await syncSections.prune(tx, id)
                }
                return { restored: Boolean(restored?.changes) }
            })

            invalidateCachedAuth(passwordCacheKey(id))
            if (result?.restored) {
                invalidateSyncResponseCache(id)
                changes?.notify(id)
            }
            trace('syncRoute', 'restore.done', { accountId: id, restored: result?.restored, timing: Date.now() - restoreStart })
            if (!result?.restored) {
                reply.status(404)
                return { error: 'No previous cloud version is available to restore' }
            }
            return { success: true, restored: true }
        } catch (err) {
            fastify.log.error({ category: 'Sync', fmt: 'sync.error', op: 'restore', acct: id, err }, `POST /api/sync/${maskContext(id)}/restore error: ${err.message}`)
            trace('syncRoute', 'restore.error', { accountId: id, error: err.message, timing: Date.now() - restoreStart })
            reply.status(500)
            return { error: 'Internal restore error' }
        }
    })

    fastify.delete('/api/sync/:id', {
        bodyLimit: 1024 * 16,
        config: { rateLimit: { max: 10, timeWindow: '1 minute' } }
    }, async (request, reply) => {
        // Account state gate ahead of the password read and cascade; outside the try below.
        await assertAccountActive(request.params.id)
        await assertWritablePrimary()
        const delStart = Date.now()
        try {
        const { id } = request.params
        const password = request.headers['x-sync-password']
        trace('syncRoute', 'delete.start', { accountId: id })

        fastify.log.info({ category: 'Server' }, `Received DELETE request for ID: ${maskContext(id)}`)

        if (!id || !password) {
            fastify.log.warn({ category: 'Server' }, `DELETE failed: Missing header for ID ${maskContext(id)}`)
            trace('syncRoute', 'delete.error', { accountId: id, error: 'missing-credentials' })
            reply.status(400);
            return { error: 'Missing ID or Password header' }
        }

        if (request.deviceAuth && isSessionDevice(request.headers['x-sync-device'])) {
            reply.status(403)
            return { error: 'Password sign-in required', code: 'PASSWORD_AUTH_REQUIRED' }
        }

        const row = await db.get('SELECT password FROM kv_store WHERE key = $1', [id])

        if (!row) {
            fastify.log.warn({ category: 'Server' }, `DELETE failed: ID ${maskContext(id)} not found`)
            trace('syncRoute', 'delete.error', { accountId: id, error: 'not-found' })
            reply.status(401);
            return { error: 'Unauthorized: Invalid credentials' }
        }

        const denied = await authorizeSyncPassword(request, reply, id, password, row, () => {
            fastify.log.warn({ category: 'Server' }, `DELETE failed: Password mismatch for ID ${maskContext(id)}`)
            trace('syncRoute', 'delete.error', { accountId: id, error: 'password-mismatch' })
        })
        if (denied) return denied

        fastify.log.info({ category: 'Server' }, `Deleting all data for sync user: ${maskContext(id)}`)
        const privateCachePrefixes = metadataCache.invalidateOwner(id)
        let deletedRuleIds = []
        const deleted = await db.tx(async (tx) => {
            const lock = db.type === 'postgres' ? ' FOR UPDATE' : ''
            const locked = await tx.get(`SELECT key, password FROM kv_store WHERE key = $1${lock}`, [id])
            if (!locked || locked.password == null) return false
            // SQLite BINARY collation makes the half-open range an exact prefix interval for
            // ','/':'-terminated prefixes (cf. activity.js); guard + fallback keep every other
            // shape on the original predicate; PG keeps substr (non-C collations break the interval).
            for (const prefix of privateCachePrefixes) {
                const last = prefix.charCodeAt(prefix.length - 1)
                const hi = db.type !== 'postgres' && !prefix.includes('\0') && (last === 0x2c || last === 0x3a)
                    ? prefix.slice(0, -1) + String.fromCharCode(last + 1) // ','->'-' (0x2C->0x2D), ':'->';' (0x3A->0x3B)
                    : null
                if (hi) await tx.run('DELETE FROM metadata_cache WHERE key >= $1 AND key < $2', [prefix, hi])
                else await tx.run('DELETE FROM metadata_cache WHERE substr(key, 1, length($1)) = $2', [prefix, prefix])
            }
            await tx.run('DELETE FROM metadata_keys WHERE user_id = $1', [id])
            await tx.run('DELETE FROM stremio_catalog WHERE user_id = $1', [id])
            await tx.run('DELETE FROM catalog_configs WHERE sync_user = $1', [id])
            await tx.run('DELETE FROM watchlist_items WHERE sync_user = $1', [id])
            await tx.run('DELETE FROM recommendation_cache WHERE sync_user = $1', [id])
            await tx.run('DELETE FROM discovery_prefs WHERE sync_user = $1', [id])
            await tx.run('DELETE FROM commands WHERE sync_user = $1', [id])
            await tx.run('DELETE FROM account_server_tombstones WHERE sync_user = $1', [id])
            await tx.run('DELETE FROM activity_events WHERE sync_user = $1', [id])
            await tx.run('DELETE FROM activity_snapshots WHERE sync_user = $1', [id])
            await tx.run('DELETE FROM activity_counts WHERE sync_user = $1', [id])
            await tx.run('DELETE FROM account_canonical_addons WHERE sync_user = $1', [id])
            await tx.run('DELETE FROM account_addon_destinations WHERE sync_user = $1', [id])
            await tx.run('DELETE FROM server_credentials WHERE sync_user = $1', [id])
            await tx.run('DELETE FROM device_credentials WHERE account_uuid = $1', [id])
            // Without these, deleting a sync user leaves valid API keys + subscriber rows that
            // still authenticate to /hydra/* for the now-deleted user.
            await tx.run('DELETE FROM account_api_keys WHERE sync_user = $1', [id])
            await tx.run('DELETE FROM hydra_subscribers WHERE sync_user = $1', [id])
            await tx.run('DELETE FROM account_addon_actions WHERE sync_user = $1', [id])
            deletedRuleIds = await tx.query('DELETE FROM autopilot_rules WHERE owner_sync_user = $1 RETURNING id, updated_at', [id])
            for (let offset = 0; offset < deletedRuleIds.length; offset += 500) {
                const ids = deletedRuleIds.slice(offset, offset + 500).map(row => row.id)
                const placeholders = ids.map((_, i) => `$${i + 1}`).join(',')
                await tx.run(`DELETE FROM autopilot_rule_stats WHERE rule_id IN (${placeholders})`, ids)
                await tx.run(`DELETE FROM failover_history WHERE rule_id IN (${placeholders})`, ids)
            }
            await tx.run('DELETE FROM account_admin_state WHERE sync_user = $1', [id])
            await tx.run('DELETE FROM account_notices WHERE sync_user = $1', [id])
            // Owner-scoped state that outlives its workspace otherwise: a pause would
            // silence a recreated workspace and stale rule tombstones would block it.
            await tx.run('DELETE FROM autopilot_pauses WHERE sync_user = $1', [id])
            await tx.run('DELETE FROM autopilot_rule_tombstones WHERE owner_sync_user = $1', [id])
            // SQLite may run without PRAGMA foreign_keys, so never rely on the cascade.
            await watchSections?.remove(tx, id)
            await syncSections.remove(tx, id)
            await tx.run('DELETE FROM kv_store WHERE key = $1', [id])
            await tx.run('DELETE FROM kv_store_history WHERE key = $1', [id])
            await tx.run('DELETE FROM kv_store WHERE key = $1 AND password IS NULL', [globalWebhookKey(id)])
            return true
        })
        if (!deleted) {
            trace('syncRoute', 'delete.error', { accountId: id, error: 'not-a-workspace' })
            reply.status(401);
            return { error: 'Unauthorized: Invalid credentials' }
        }
        autopilotEngine?.()?.retireRuleCaches?.(deletedRuleIds)
        metadataCache.invalidateOwner(id)
        invalidateCachedAuth(passwordCacheKey(id))
        invalidateUserKeys(id)
        invalidateCanonicalForOwner(id)
        invalidateSyncResponseCache(id)
        evictSealedCacheForUser(id)
        changes?.notify(id)
        // The cascade cleared any admin state and notices for the user; pick that up now.
        await refreshAccountAdminState().catch(() => {})
        const { invalidateConnectionCache } = await import('../providers/reconciler.js')
        invalidateConnectionCache(id)
        trace('syncRoute', 'delete.success', { accountId: id, timing: Date.now() - delStart })

        return { success: true }
        } catch (err) {
            fastify.log.error({ category: 'Server' }, `DELETE failed: ${err.message}`)
            trace('syncRoute', 'delete.error', { accountId: request.params?.id, error: err.message, timing: Date.now() - delStart })
            reply.status(500)
            return { error: 'Internal server error' }
        }
    })
}
