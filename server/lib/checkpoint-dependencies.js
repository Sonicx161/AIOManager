import crypto from 'node:crypto'
import { listPlatformCredentialRows } from './stremio-credentials.js'

// Dependency fingerprint of a primary checkpoint: canonical rows, every platform's
// credential identity (not update stamps, so token rotation does not churn) and API
// keys, so a Nuvio add/remove/re-type invalidates it while a refresh does not.
export async function checkpointDependencies(tx, id) {
    const canonical = await tx.query(
        'SELECT account_id, addon_list FROM account_canonical_addons WHERE sync_user = $1 ORDER BY account_id',
        [id],
    )
    const credentials = await listPlatformCredentialRows(id, tx)
    const keys = await tx.query(
        'SELECT account_id, api_key_hash FROM account_api_keys WHERE sync_user = $1 ORDER BY account_id',
        [id],
    )
    const destinations = await tx.query(
        'SELECT account_id, updated_at FROM account_addon_destinations WHERE sync_user = $1 ORDER BY account_id',
        [id],
    )
    return {
        credentials,
        version: crypto.createHash('sha256').update(JSON.stringify([canonical, credentials, keys, destinations])).digest('hex'),
    }
}
