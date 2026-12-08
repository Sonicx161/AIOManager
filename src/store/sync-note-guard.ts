export type NoteRow = { id: string; note: string | undefined }

export type CommittedNoteChange = {
    workspace: string
    base: string
    fingerprint: string
    id: string
    before: string | undefined
    note: string
}

// A delivered note must belong to this workspace, sit on the certified base,
// match the projection fingerprint and edit the held row with no slice drift.
export function committedNoteAccepted(args: {
    change: CommittedNoteChange | null
    workspace: string
    noticeBase: string
    liveEtag: string | null
    baseEtag: string | null
    baseFingerprint: string
    baseRows: NoteRow[]
    slicesMatch: boolean
}): boolean {
    const { change, workspace, noticeBase, liveEtag, baseEtag, baseFingerprint, baseRows, slicesMatch } = args
    if (!change || !slicesMatch) return false
    if (noticeBase !== liveEtag || baseEtag !== noticeBase) return false
    if (change.workspace !== workspace || change.base !== noticeBase || change.fingerprint !== baseFingerprint) return false
    const row = baseRows.find(candidate => candidate.id === change.id)
    return !!row && row.note === change.before
}

// Owns the isSyncing flag for one operation. release() clears it even when the
// session switched mid-apply, so a superseded apply can never leave it stuck.
export function createSyncLock(read: () => boolean, write: (value: boolean) => void) {
    let owned = false
    return {
        acquire(): boolean {
            if (owned || read()) return false
            write(true)
            owned = true
            return true
        },
        release(): void {
            if (!owned) return
            owned = false
            write(false)
        },
    }
}
