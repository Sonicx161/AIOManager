import type { Connection } from '@/types/connection'

// Fields that actually change what a Nuvio read returns: the backend
// credentials and the stored profile scope. Unrelated connection churn
// (status/lastSync during a sync) must not re-issue reads.
export function nuvioReadIdentity(accountId: string, connection: Connection, includeScope: boolean): string {
    const creds = connection.credentials
    return [
        accountId,
        connection.id,
        creds?.baseUrl || '',
        creds?.publishableKey || '',
        ...(includeScope ? [creds?.profileId || ''] : []),
    ].join('|')
}
