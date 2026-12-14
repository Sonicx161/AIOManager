import { acquireSyncMutex, persistAccounts, safeUUID, useAccountStore } from '@/store/accountStore'
import { useAuthStore } from '@/store/authStore'
import { captureSyncOwnership } from '@/store/sync-store-helpers'
import { triggerSync } from '../sync-trigger.ts'
import type { Connection, WatchDateCorrection } from '../../types/connection.ts'
import { correctionScope, dateCorrections } from './date-corrections.ts'
import { planDateRecovery, readDateReport, type DateRecoveryCandidate } from './date-recovery.ts'
import { watchRecordSubtitle, watchRecordTitle } from './records.ts'
import { createWatchMigrationSource, watchMigrationSources } from './sources.ts'

type Endpoint = { accountId: string; connectionId: string }
type RecoveryInput = Endpoint & { source: Endpoint | { report: unknown }; signal: AbortSignal }

export interface WatchDatePreview {
    rows: readonly { id: string; title: string; before: number | null; after: number }[]
    save(ids: readonly string[], signal: AbortSignal): Promise<void>
}

function changed(): never {
    throw new Error('History or connection changed. Preview the dates again.')
}

function endpoint({ accountId, connectionId }: Endpoint) {
    const account = useAccountStore.getState().accounts.find(item => item.id === accountId)
    if (!account) return changed()
    const matches = watchMigrationSources(account).filter(item => item.id === connectionId)
    if (matches.length !== 1) return changed()
    const connection = matches[0]
    const stamp = JSON.stringify([correctionScope(accountId, connection), connection.platform, connection.credentials,
        connection.profileMapping, account.authKey, connection.watchDateCorrections?.revision])
    return { account, connection, stamp }
}

function recoverySession(target: Endpoint, source?: Endpoint) {
    const ownership = captureSyncOwnership()
    const key = useAuthStore.getState().encryptionKey
    const destination = endpoint(target)
    if (!key || destination.connection.platform !== 'jellyfin' || !destination.connection.mediaServer?.userId) return changed()
    const encryptionKey = key
    const origin = source && endpoint(source)
    const check = (signal: AbortSignal) => {
        signal.throwIfAborted()
        const auth = useAuthStore.getState()
        if (!ownership.current() || auth.isLocked || auth.encryptionKey !== key || endpoint(target).stamp !== destination.stamp
            || (source && endpoint(source).stamp !== origin?.stamp)) changed()
    }
    async function read(input: typeof destination, signal: AbortSignal) {
        const guard = () => check(signal)
        guard()
        try {
            const reader = await createWatchMigrationSource(input.account, encryptionKey, input.connection.id, signal, guard)
            guard()
            const result = await reader.read(signal)
            guard()
            return result
        } catch {
            guard()
            throw new Error('Could not verify watch history. Check the connections and try again.')
        }
    }
    async function write(items: WatchDateCorrection[] | null, signal: AbortSignal) {
        check(signal)
        const release = await acquireSyncMutex(target.accountId)
        try {
            check(signal)
            const watchDateCorrections: Connection['watchDateCorrections'] = items && {
                scope: correctionScope(target.accountId, destination.connection), revision: safeUUID(), items,
            }
            const accounts = useAccountStore.getState().accounts.map(account => account.id !== target.accountId ? account : {
                ...account,
                connections: account.connections?.map(c => c.id === target.connectionId ? { ...c, watchDateCorrections } : c),
            })
            useAccountStore.setState({ accounts })
            persistAccounts(accounts, { immediate: true })
            triggerSync()
        } finally {
            release()
        }
    }
    return { destination, origin, read, write }
}

function evidence({ source, target, playedAt }: DateRecoveryCandidate): string {
    return JSON.stringify([source.id, source.fingerprint, source.playedAt, target.fingerprint, target.identities, target.playedAt, playedAt])
}

function incompleteHistoryError(incomplete: ReadonlyArray<{ label: string; notes: string[] }>): Error {
    const detail = incomplete
        .map(snapshot => `${snapshot.label}: ${snapshot.notes[0] || 'the library read could not be verified as complete.'}`)
        .join(' ')
    return new Error(`History is incomplete. ${detail} Try again after the library finishes loading.`)
}

export async function previewWatchDates({ accountId, connectionId, source, signal }: RecoveryInput): Promise<WatchDatePreview> {
    const report = 'report' in source ? readDateReport(source.report) : undefined
    const session = recoverySession({ accountId, connectionId }, 'report' in source ? undefined : { ...source })
    const existing = dateCorrections(accountId, session.destination.connection)
    async function review(request: AbortSignal) {
        const original = report ?? await session.read(session.origin!, request)
        const destination = await session.read(session.destination, request)
        if (!original.complete || !destination.complete) {
            throw incompleteHistoryError([original, destination].filter(snapshot => !snapshot.complete))
        }
        const candidates = new Map<string, DateRecoveryCandidate>()
        for (const match of planDateRecovery(original, destination)) {
            const saved = existing.get(match.target.id)
            if (saved && saved.before === match.target.playedAt && saved.playCount === match.target.playCount) continue
            if (candidates.has(match.target.id)) changed()
            candidates.set(match.target.id, match)
        }
        return { candidates, scopes: JSON.stringify([original.scope, destination.scope]) }
    }
    const preview = await review(signal)
    return {
        rows: Array.from(preview.candidates.values(), ({ target, playedAt }) => ({
            id: target.id, title: [watchRecordTitle(target), watchRecordSubtitle(target)].join(' · '),
            before: target.playedAt, after: playedAt,
        })),
        async save(ids, request) {
            const selected = new Set(ids)
            if (!selected.size || selected.size !== ids.length || ids.some(id => !preview.candidates.has(id))) changed()
            const fresh = await review(request)
            if (fresh.scopes !== preview.scopes) changed()
            const updated = new Map(existing)
            for (const id of selected) {
                const match = fresh.candidates.get(id)
                if (!match || evidence(match) !== evidence(preview.candidates.get(id)!)) return changed()
                const { target, playedAt } = match
                updated.set(id, { id, identities: target.identities, before: target.playedAt, after: playedAt, playCount: target.playCount })
            }
            await session.write([...updated.values()], request)
        },
    }
}

export async function resetWatchDates(accountId: string, connectionId: string, signal: AbortSignal, revision?: string): Promise<void> {
    const session = recoverySession({ accountId, connectionId })
    if (revision && revision !== session.destination.connection.watchDateCorrections?.revision) changed()
    await session.write(null, signal)
}
