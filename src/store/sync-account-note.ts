import { STICKY_NOTE_MAX_LENGTH } from '@/lib/constants'
import { computeHash } from './sync-store-helpers'

type NoteRow = { id: string; note: string | undefined }
type NoteProjection = { fingerprint: string; rows: NoteRow[] }

function record(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value)
}

export async function accountNoteProjection(data: unknown): Promise<NoteProjection | null> {
    if (!record(data) || !Array.isArray(data.accounts) || !data.accounts.length) return null
    const { accounts, syncedAt: _syncedAt, ...rest } = data
    const ids = new Set<string>()
    const rows: NoteRow[] = []
    const structuralRows: Record<string, unknown>[] = []
    for (const account of accounts) {
        if (!record(account)) return null
        const { note, ...otherFields } = account
        const { id } = otherFields
        if (typeof id !== 'string' || !id || ids.has(id) || (note !== undefined && typeof note !== 'string')) return null
        ids.add(id)
        rows.push({ id, note })
        structuralRows.push(otherFields)
    }
    return { rows, fingerprint: await computeHash(JSON.stringify([rest, structuralRows])) }
}

export function singleAccountNoteChange(before: NoteProjection, after: NoteProjection) {
    if (before.fingerprint !== after.fingerprint || before.rows.length !== after.rows.length) return null
    let change: { id: string; before: string | undefined; note: string } | null = null
    for (let index = 0; index < before.rows.length; index++) {
        const a = before.rows[index]
        const b = after.rows[index]
        if (a.id !== b.id) return null
        if (a.note === b.note) continue
        if (change || b.note === undefined || b.note.length > STICKY_NOTE_MAX_LENGTH) return null
        change = { id: a.id, before: a.note, note: b.note }
    }
    return change
}
