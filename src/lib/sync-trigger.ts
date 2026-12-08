let lastServerEventPull = 0
const SERVER_PULL_THROTTLE_MS = 60_000
let publishNote: ((edit: AccountNoteEdit) => Promise<boolean>) | undefined

export function registerNotePublisher(publish: (edit: AccountNoteEdit) => Promise<boolean>) {
    publishNote = publish
}

export function triggerSync(noteEdit?: AccountNoteEdit) {
    const push = noteEdit && publishNote
        ? publishNote(noteEdit)
        : import('@/store/syncStore').then(({ useSyncStore }) =>
            useSyncStore.getState().syncToRemote(true, false, false, false, undefined, noteEdit))
    push.catch(e => { if (import.meta.env?.DEV) console.error(e) })

    const now = Date.now()
    if (now - lastServerEventPull > SERVER_PULL_THROTTLE_MS) {
        lastServerEventPull = now
        import('@/lib/activity-server').then(m => m.fetchAndMergeServerEvents()).catch(() => {})
    }
}
import type { AccountNoteEdit } from '@/store/sync-primary-publish'
