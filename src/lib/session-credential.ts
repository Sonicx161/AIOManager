import { deriveSyncToken } from './session-key.ts'
import { saveSessionSyncToken } from './session-sync-token.ts'

export async function saveSessionCredentialForPassword(
    accountId: string,
    password: string,
    syncSaltB64?: string | null,
    preparedSyncKeyRaw?: Uint8Array,
): Promise<boolean> {
    if (!accountId || !password) return false
    try {
        const keySalt = syncSaltB64 ? Uint8Array.from(atob(syncSaltB64), (c) => c.charCodeAt(0)) : undefined
        // A caller that already derived the sync key while the password was
        // being verified passes it in instead of paying a second 600k PBKDF2.
        const syncKeyRaw = preparedSyncKeyRaw ?? await (await import('./crypto.ts')).exportSyncKeyRaw(password, keySalt)
        const token = await deriveSyncToken(password)
        return saveSessionSyncToken(accountId, token, btoa(String.fromCharCode(...syncKeyRaw)))
    } catch {
        return false
    }
}
