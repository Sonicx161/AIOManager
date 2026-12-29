import crypto from 'node:crypto'
import db from '../db.js'
import { decrypt } from '../crypto.js'
import { FALLBACK_KEYS } from '../keys.js'

const STREMIO_CRED_PREDICATE = "(credential_type = 'stremio' OR credential_type IS NULL)"

// Platform-neutral twin of the Stremio predicate: legacy NULL means Stremio, retired
// 'realstream' rows are ignored, and keyless rows are not usable credentials.
const PLATFORM_CRED_PREDICATE = "(credential_type IS NULL OR credential_type <> 'realstream') AND auth_key IS NOT NULL AND auth_key <> ''"

function normalizeCredentialPlatform(credentialType) {
    const platform = String(credentialType || '').trim().toLowerCase()
    return platform || 'stremio'
}

// A sealed native bundle carries its own enabled flag; a disabled or unreadable
// bundle is stored but not usable, so it never advertises server readability.
function platformCredentialEnabled(credentialType, authKey) {
    const platform = normalizeCredentialPlatform(credentialType)
    if (platform === 'stremio') return true
    if (!authKey) return false
    const decrypted = decrypt(authKey, FALLBACK_KEYS)
    if (!decrypted) return false
    try {
        return JSON.parse(decrypted)?.enabled !== false
    } catch {
        return false
    }
}

// Per-account platform sets, e.g. { acct: ['nuvio', 'stremio'] }. Sorted so the
// response (and any ETag derived from it) is stable across SQLite and PostgreSQL.
// Disabled native bundles are excluded: the server cannot read them, so the client
// must keep owning their canonical row instead of being starved by a false claim.
export async function listServerCredentialSummary(syncUser, conn = db) {
    const rows = await conn.query(
        `SELECT account_id, credential_type, auth_key FROM server_credentials WHERE sync_user = $1 AND ${PLATFORM_CRED_PREDICATE}`,
        [syncUser]
    )
    const summary = Object.create(null)
    for (const row of rows) {
        if (!row.account_id || !platformCredentialEnabled(row.credential_type, row.auth_key)) continue
        const platform = normalizeCredentialPlatform(row.credential_type)
        const platforms = summary[row.account_id] || (summary[row.account_id] = [])
        if (!platforms.includes(platform)) platforms.push(platform)
    }
    for (const platforms of Object.values(summary)) platforms.sort()
    return summary
}

// Identity/membership fingerprint: add/remove/re-type/toggle changes it, routine
// token rotation does not. Shared by the canonical ETag and checkpoint dependency.
export async function listPlatformCredentialRows(syncUser, conn = db) {
    const rows = await conn.query(
        `SELECT account_id, credential_type, connection_id, auth_key FROM server_credentials
         WHERE sync_user = $1 AND ${PLATFORM_CRED_PREDICATE}`,
        [syncUser]
    )
    return rows
        .map(row => ({
            account_id: row.account_id,
            platform: normalizeCredentialPlatform(row.credential_type),
            connection_id: row.connection_id || null,
            enabled: platformCredentialEnabled(row.credential_type, row.auth_key),
        }))
        .sort((a, b) => {
            const ka = `${a.account_id}\u0000${a.platform}\u0000${a.connection_id || ''}\u0000${a.enabled}`
            const kb = `${b.account_id}\u0000${b.platform}\u0000${b.connection_id || ''}\u0000${b.enabled}`
            return ka < kb ? -1 : ka > kb ? 1 : 0
        })
}

export async function platformCredentialFingerprint(syncUser, conn = db) {
    const rows = await listPlatformCredentialRows(syncUser, conn)
    return crypto.createHash('sha256').update(JSON.stringify(rows)).digest('hex')
}

export async function listStremioCredentialedAccountIds(syncUser, conn = db) {
    const rows = await conn.query(
        `SELECT DISTINCT account_id FROM server_credentials WHERE sync_user = $1 AND ${STREMIO_CRED_PREDICATE}`,
        [syncUser]
    )
    return rows.map(r => r.account_id)
}

// Canonical pin for account-level Stremio APIs (commands, hydra inbound reads/writes):
// the account-level row (connection_id IS NULL) is the mirror of the canonical login the
// client reports. Secondary logins register per-connection rows; letting "latest row
// wins" run across those would pin enforcement to whichever login synced most recently -
// a nondeterministic choice that can silently route an account-level action through a
// secondary's session. Fail closed instead: with no account-level row there is NO
// well-defined canonical target for an account-level API (the client always registers
// the canonical login account-level, so absence means not-yet-registered), and callers
// report exactly that rather than guessing.
export async function getLatestStremioCredential(accountId, syncUser) {
    return db.get(
        `SELECT auth_key FROM server_credentials WHERE account_id = $1 AND sync_user = $2 AND ${STREMIO_CRED_PREDICATE} AND connection_id IS NULL ORDER BY updated_at DESC LIMIT 1`,
        [accountId, syncUser]
    )
}

export async function resolveStremioAuthKey(accountId, syncUser) {
    const row = await getLatestStremioCredential(accountId, syncUser)
    if (!row?.auth_key) return null
    return decrypt(row.auth_key, FALLBACK_KEYS) || null
}

// The canonical row keeps a bare activity scope (connection_id IS NULL), while
// canonical_connection_id records the actual client login for destination rules.
// Older clients can still be resolved by key-matching their per-login rows.
export async function resolveStremioConnectionIdentity(accountId, syncUser, authKey, preferredConnectionId) {
    const rows = await db.query(
        `SELECT connection_id, canonical_connection_id, auth_key FROM server_credentials
         WHERE account_id = $1 AND sync_user = $2 AND ${STREMIO_CRED_PREDICATE}`,
        [accountId, syncUser || '']
    )
    const matches = new Set()
    const canonicalMatches = new Set()
    let hasConnectionRows = false
    for (const row of rows) {
        if (row.connection_id) hasConnectionRows = true
        if (!row.auth_key || decrypt(row.auth_key, FALLBACK_KEYS) !== authKey) continue
        if (row.connection_id) matches.add(row.connection_id)
        else if (row.canonical_connection_id) canonicalMatches.add(row.canonical_connection_id)
    }
    if (preferredConnectionId && (matches.has(preferredConnectionId) || canonicalMatches.has(preferredConnectionId))) {
        return { connectionId: preferredConnectionId }
    }
    if (canonicalMatches.size === 1) return { connectionId: [...canonicalMatches][0] }
    if (canonicalMatches.size > 1 || matches.size > 1 || (hasConnectionRows && matches.size === 0)) return { ambiguous: true }
    if (matches.size === 1) return { connectionId: [...matches][0] }
    return { connectionId: `${accountId}:stremio`, legacy: true }
}
