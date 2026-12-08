import { STICKY_NOTE_MAX_LENGTH } from '@/lib/constants'
import { isCheckpointRevision } from './sync-primary-publish'

function isRecord(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function readNoteNotice(value: unknown) {
    if (!isRecord(value)) return null
    const { base, revision, syncedAt, ciphertext } = value
    if (!isCheckpointRevision(base) || !isCheckpointRevision(revision) || base === revision
        || typeof syncedAt !== 'string' || !Number.isFinite(Date.parse(syncedAt))
        || typeof ciphertext !== 'string' || !ciphertext || ciphertext.length > 12 * 1024) return null
    return { base, revision, syncedAt, ciphertext }
}

export async function readCommittedNote(ciphertext: string, key: CryptoKey) {
    const { decryptSyncPayloadWithKey } = await import('@/lib/crypto')
    const value: unknown = JSON.parse(await decryptSyncPayloadWithKey(ciphertext, key))
    if (!isRecord(value)) return null
    const { kind, workspace, base, fingerprint, id, before, note } = value
    if (kind !== 'account-note-v1' || typeof workspace !== 'string' || !isCheckpointRevision(base)
        || !isCheckpointRevision(fingerprint) || typeof id !== 'string' || !id
        || (before !== null && typeof before !== 'string') || typeof note !== 'string'
        || !note.trim() || note.length > STICKY_NOTE_MAX_LENGTH || note === before) return null
    return { workspace, base, fingerprint, id, before: before ?? undefined, note }
}
