import { deriveSyncToken } from '@/lib/session-key'
import { resolveSessionWireToken } from '@/lib/session-sync-token'
import { useSyncAuth } from '@/store/sync-auth-slice'

// Single source for the x-sync-password wire value. The persisted auth keeps password '', so the
// stored session token must win after a reload; a real in-memory password derives the same value.
export function getSyncPasswordHeader(auth: { id: string; password: string }): Promise<string> {
    return resolveSessionWireToken(auth.id, auth.password, deriveSyncToken)
}

export async function getSyncAuthHeaders(): Promise<Record<string, string>> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    try {
        // The light auth slice mirrors syncStore's auth; importing the whole
        // sync engine here would drag it into every boot-time apiFetch.
        const auth = useSyncAuth.getState().auth
        if (auth.isAuthenticated) {
            headers['x-sync-user'] = auth.id
            headers['x-sync-password'] = await getSyncPasswordHeader(auth)
        }
    } catch {}
    return headers
}

export function invalidateSyncAuthCache(): void {}
