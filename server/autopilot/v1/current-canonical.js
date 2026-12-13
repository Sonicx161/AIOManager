import { createHash } from 'crypto'
import { autopilotDb as db } from '../write-tripwire.js'
import { decrypt } from '../../crypto.js'
import { FALLBACK_KEYS } from '../../keys.js'
import { activeCanonicalReview } from '../../lib/canonical-review.js'
import { resolveCanonicalAuthority } from '../../lib/canonical-authority.js'

// A stored hub canonical row that exists but cannot be read is a hard stop for a
// write: the per-rule snapshot is older by definition, so falling back to it would
// re-publish exactly the stale membership, order and destination policy this base
// exists to avoid. Callers let it throw before any platform write.
export class CanonicalUnreadableError extends Error {
    constructor(reason) {
        super(`Stored addon collection is unreadable (${reason})`)
        this.name = 'CanonicalUnreadableError'
        this.code = 'canonical_unreadable'
    }
}

// The stored row is the same durable row Hydra and sync use: a plain array of addon
// descriptors. canonicalAddonsV2 is only a sync wire envelope, decoded before the
// row is written, so no V2 hydration is needed here.
function decodeStoredAddonList(encrypted) {
    const decrypted = decrypt(encrypted, FALLBACK_KEYS)
    if (!decrypted) throw new CanonicalUnreadableError('decrypt')
    let parsed
    try {
        parsed = JSON.parse(decrypted)
    } catch {
        throw new CanonicalUnreadableError('json')
    }
    if (!Array.isArray(parsed)) throw new CanonicalUnreadableError('shape')
    return parsed
}

// Fingerprint the exact stored row state, not just the decoded list: a newer save
// that reorders, adds or removes a member changes the ciphertext, and updated_at
// covers a same-content rewrite. A valid [] and an absent row therefore never
// share a version, so a plan derived from one cannot be mistaken for the other.
function canonicalVersion(row) {
    const raw = Buffer.isBuffer(row?.addon_list) ? row.addon_list : Buffer.from(String(row?.addon_list ?? ''))
    return createHash('sha256')
        .update(String(row?.updated_at ?? ''))
        .update('\0')
        .update(raw)
        .digest('hex')
}

// Owner-scoped snapshot of the durable hub canonical row. `addons` is null when
// the legacy row is absent (or is a placeholder with no stored list), so the
// caller may keep its trusted fallback. `provenance` says whether the list came
// from an authoritative canonical row or from that fallback, and `version`
// identifies the exact row state the plan was derived from. A present row that
// cannot be decoded throws.
export async function loadCanonicalSnapshot(accountId, syncUser) {
    const owner = syncUser || ''
    // account_id is not an auth boundary: mirror the destination store's owner guard
    // instead of reading an owner-less rule against another owner's canonical row.
    if (!syncUser) {
        const owned = await db.get(
            "SELECT sync_user FROM account_canonical_addons WHERE account_id = $1 AND COALESCE(sync_user, '') <> ''",
            [accountId],
        )
        if (owned) throw new Error('A rule owner is required to read the canonical addon collection')
    }
    const row = await db.get(
        'SELECT addon_list, updated_at, review_hold FROM account_canonical_addons WHERE account_id = $1 AND sync_user = $2',
        [accountId, owner],
    )
    if (row?.addon_list == null) return { addons: null, provenance: 'legacy', version: 'missing' }
    const addons = decodeStoredAddonList(row.addon_list)
    const reviewPending = row.review_hold != null && !!activeCanonicalReview(row.review_hold, addons)
    return { addons, provenance: 'canonical', version: canonicalVersion(row), reviewPending }
}

export async function loadStoredCanonicalAddons(accountId, syncUser) {
    return (await loadCanonicalSnapshot(accountId, syncUser)).addons
}

// The write base resolved through the same authority rule Hydra uses: the stored
// row (including a valid []) is authoritative on every platform. `provenance`/
// `version` still identify the raw stored row, so the existing save fence keeps
// working: a canonical save changes the version, while a direct client Stremio
// write does not (that external race is not claimed to be atomic). Reading the raw
// row and resolving the source are deliberately separate calls so a version-only
// recheck never fetches the network.
//
// A legacy rule with no canonical row keeps its existing rule snapshot instead of
// adopting live Stremio: the snapshot carries the full account order (including
// provider-only rows the Stremio collection cannot show), and replacing it with a
// partial live read would be exactly the blind stale reversion this base prevents.
export async function loadCanonicalWriteSource(accountId, syncUser) {
    const snapshot = await loadCanonicalSnapshot(accountId, syncUser)
    if (snapshot.reviewPending) return snapshot
    if (snapshot.provenance === 'legacy') {
        return {
            addons: null,
            provenance: snapshot.provenance,
            version: snapshot.version,
            source: 'legacy',
        }
    }
    const authority = await resolveCanonicalAuthority({ db, accountId, syncUser, stored: snapshot.addons })
    return {
        addons: authority.addons,
        provenance: snapshot.provenance,
        version: snapshot.version,
        source: authority.source,
    }
}

// The write base: the current hub canonical when the row exists (a valid [] is
// authoritative), otherwise the caller's trusted fallback (the rule snapshot).
export async function currentCanonicalBase(accountId, syncUser, fallback, options = {}) {
    const source = await loadCanonicalWriteSource(accountId, syncUser, options)
    return source.addons ?? fallback
}
