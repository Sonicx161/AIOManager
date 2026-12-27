import type { Connection } from '../../types/connection.ts'
import type { JellyfinMediaReads } from './reads.ts'

export interface MediaReadSession {
    credentials: string
    userId: string
    serverId?: string
    checkedAt: number
    startedAt?: number
}

export function jellyfinConnectionReadFailure(reads: JellyfinMediaReads): { status: 'expired' | 'error'; message: string; checkedAt: number; startedAt: number } | undefined {
    const { resume, played } = reads
    if (resume.status !== 'denied' || played.status !== 'denied') return
    const rejected = resume.httpStatus === 401 || played.httpStatus === 401
    return {
        status: rejected ? 'expired' : 'error',
        message: rejected
            ? 'The saved sign-in was rejected. Reconnect this server, then refresh Activity.'
            : 'The server denied Activity reads. Check this user’s permissions or reconnect to the correct user.',
        checkedAt: Math.min(resume.checkedAt, played.checkedAt),
        startedAt: Math.min(resume.startedAt ?? resume.checkedAt, played.startedAt ?? played.checkedAt),
    }
}

// A recovery needs BOTH head reads live-successful: a waiting, restored-only or
// single-sided read is unverified or partial evidence and must never clear an error.
// checkedAt is the earlier success, so a failure recorded after either read began
// (its lastErrorAt is newer than checkedAt) blocks the clear in the guard below.
export function jellyfinConnectionReadRecovery(reads: JellyfinMediaReads): { checkedAt: number; startedAt: number } | undefined {
    const { resume, played } = reads
    if (resume.status !== 'success' || played.status !== 'success') return
    const checkedAt = Math.min(resume.checkedAt, played.checkedAt)
    // Real read starts when the capture recorded them: a verification that
    // completed mid-read (lastCheckedAt >= startedAt) then correctly blocks
    // this clear. Restored/composed reads without a start fall back to their
    // checkedAt, which predates any later recorded failure.
    const startedAt = Math.min(resume.startedAt ?? resume.checkedAt, played.startedAt ?? played.checkedAt)
    return { checkedAt, startedAt }
}

export function canApplyMediaReadFailure(connection: Connection, session: MediaReadSession): boolean {
    return connection.platform === 'jellyfin' && connection.enabled
        && connection.credentials.jellyfin === session.credentials
        && connection.mediaServer?.userId === session.userId
        && connection.mediaServer?.serverId === session.serverId
        // A successful verification while this read was in flight wins too.
        && (connection.mediaServer?.lastCheckedAt ?? 0) < (session.startedAt ?? session.checkedAt)
        && (connection.lastErrorAt ?? 0) <= session.checkedAt
}

// The same identity and freshness guards govern a recovery clear: it may only land
// on the connection incarnation the reads ran against, never over a verification
// that completed mid-read or an error recorded after the reads were checked.
export function canApplyMediaReadRecovery(connection: Connection, session: MediaReadSession): boolean {
    return canApplyMediaReadFailure(connection, session)
}
