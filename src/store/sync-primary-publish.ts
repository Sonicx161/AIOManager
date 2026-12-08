import type { Account } from '@/types/account'
import { decompressSyncPayload, compressSyncPayload } from '@/lib/sync-payload-codec'
import { resilientFetch, syncUploadTimeoutMs } from '@/lib/api-resilience'
import { accountNoteProjection } from './sync-account-note'
import { STICKY_NOTE_MAX_LENGTH } from '@/lib/constants'

export type AccountNoteEdit = {
    id: string
    before: Account[]
    after: Account[]
    note: string | undefined
}

export const primaryPublishEnabled = import.meta.env.VITE_HILLCLIMB_PRIMARY_PUBLISH !== '0'
export const directNoteEnabled = import.meta.env.VITE_HILLCLIMB_DIRECT_NOTE !== '0'
export const PRIMARY_CACHE_LIMIT = 128 * 1024
const REVISION = /^[a-f0-9]{64}$/

export function isCheckpointRevision(value: unknown): value is string {
    return typeof value === 'string' && REVISION.test(value)
}

export type SavedPrimary = {
    scope: string
    salt: string
    revision: string
    dependencies: string
    payload: { data: string; compressed: boolean }
    accounts: Account[]
    slices: readonly unknown[]
}

export async function publishEditedPrimary(args: {
    apiPath: string
    user: string
    token: string
    key: CryptoKey
    saved: SavedPrimary
    edit: AccountNoteEdit
    stillCurrent: () => Promise<boolean>
}) {
    const { apiPath, user, token, key, saved, edit, stillCurrent } = args
    if (import.meta.env.DEV) performance.mark('hillclimb:primary-prep-start')
    const { decryptSyncPayloadWithKey, encryptSyncPayloadWithKey } = await import('@/lib/crypto')
    const decrypted = await decryptSyncPayloadWithKey(saved.payload.data, key)
    const data = saved.payload.compressed ? await decompressSyncPayload(decrypted) : decrypted
    if (data.length > PRIMARY_CACHE_LIMIT) return null
    const state = JSON.parse(data)
    if (!state || !Array.isArray(state.accounts)) return null
    const account = state.accounts.find((row: { id?: string }) => row.id === edit.id)
    if (!account || account.note !== edit.before.find(row => row.id === edit.id)?.note) return null
    const projection = directNoteEnabled && edit.note && edit.note.length <= STICKY_NOTE_MAX_LENGTH
        ? await accountNoteProjection(state) : null
    const notice = projection ? JSON.stringify({
        kind: 'account-note-v1', workspace: user, base: saved.revision, fingerprint: projection.fingerprint,
        id: edit.id, before: account.note ?? null, note: edit.note,
    }) : null
    account.note = edit.note
    state.syncedAt = new Date().toISOString()
    const updated = JSON.stringify(state)
    if (updated.length > PRIMARY_CACHE_LIMIT) return null
    const compressed = updated.length > 51200
    const [encrypted, noteNotice] = await Promise.all([
        (async () => encryptSyncPayloadWithKey(compressed ? await compressSyncPayload(updated) : updated, key))(),
        notice ? encryptSyncPayloadWithKey(notice, key) : undefined,
    ])
    const payload = { data: encrypted, compressed }
    if (!await stillCurrent()) return null
    const body = JSON.stringify({
        ...payload, syncSalt: saved.salt, baseContentHash: saved.revision, checkpointDependencies: saved.dependencies,
        ...(noteNotice && noteNotice.length <= 12 * 1024 ? { noteNotice } : {}),
    })
    const response = await resilientFetch(`${apiPath}/sync/${encodeURIComponent(user)}/checkpoint-primary`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-sync-password': token },
        body,
        timeout: syncUploadTimeoutMs(body.length),
        ...(directNoteEnabled ? { retries: 0 } : {}),
    })
    if (!response.ok) return null
    const receipt = await response.json()
    if (!receipt?.success || receipt.conflict || !isCheckpointRevision(receipt.contentHash)
        || receipt.checkpointDependencies !== saved.dependencies || typeof receipt.syncedAt !== 'string') return null
    return { payload, revision: receipt.contentHash, syncedAt: receipt.syncedAt, bytes: body.length }
}
