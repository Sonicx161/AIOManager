import { useLayoutEffect, useMemo, useSyncExternalStore } from 'react'
import { getActiveWorkspaceId, subscribeWorkspaceChanges } from '@/lib/workspace-persistence'

// Only failed follow-up writes are retried. Keep callbacks (and their captured
// passwords) private to the queue, out of render snapshots and persistence.
export type CredentialSaveOutcome = 'saved' | 'failed'
export type CredentialRetryOutcome = CredentialSaveOutcome | 'missing' | 'busy'

interface PendingCredentialSave {
    key: string
    /** Non-secret description of the local step, safe to render. */
    label: string
}

interface CredentialSaveSnapshot {
    pending: PendingCredentialSave[]
    retrying: string[]
}

const EMPTY_SNAPSHOT: CredentialSaveSnapshot = { pending: [], retrying: [] }

export class CredentialSaveQueue {
    constructor(readonly scope = '', readonly workspace = getActiveWorkspaceId()) {}

    private generation = 0
    private pending = new Map<string, { label: string; retry: () => Promise<void> }>()
    private retrying = new Set<string>()
    private listeners = new Set<() => void>()
    private snapshot: CredentialSaveSnapshot = EMPTY_SNAPSHOT

    subscribe = (listener: () => void): (() => void) => {
        this.listeners.add(listener)
        return () => {
            this.listeners.delete(listener)
        }
    }

    getSnapshot = (): CredentialSaveSnapshot => this.snapshot

    private publish(): void {
        this.snapshot = {
            pending: Array.from(this.pending, ([key, entry]) => ({ key, label: entry.label })),
            retrying: Array.from(this.retrying),
        }
        for (const listener of this.listeners) listener()
    }

    /**
     * Runs a local credential write without throwing or logging. On failure the
     * write is remembered under `key` so it can be retried on its own.
     */
    attempt = async (key: string, label: string, save: () => Promise<void>): Promise<CredentialSaveOutcome> => {
        if (getActiveWorkspaceId() !== this.workspace) return 'failed'
        const generation = this.generation
        try {
            await save()
            if (generation !== this.generation) return 'failed'
            if (this.pending.delete(key)) this.publish()
            return 'saved'
        } catch {
            if (generation !== this.generation) return 'failed'
            this.pending.set(key, { label, retry: save })
            this.publish()
            return 'failed'
        }
    }

    /** Retries exactly one remembered local write. Single-flight per key. */
    retry = async (key: string): Promise<CredentialRetryOutcome> => {
        if (getActiveWorkspaceId() !== this.workspace) return 'missing'
        const entry = this.pending.get(key)
        if (!entry) return 'missing'
        if (this.retrying.has(key)) return 'busy'
        const generation = this.generation
        this.retrying.add(key)
        this.publish()
        try {
            await entry.retry()
            if (this.pending.get(key) !== entry) return 'missing'
            this.pending.delete(key)
            return 'saved'
        } catch {
            return 'failed'
        } finally {
            if (generation === this.generation) {
                this.retrying.delete(key)
                this.publish()
            }
        }
    }

    /** Drops every remembered write and its captured secret. */
    clear = (): void => {
        this.generation++
        if (this.pending.size === 0 && this.retrying.size === 0) return
        this.pending.clear()
        this.retrying.clear()
        this.publish()
    }
}

// A different instance or workspace gets a separate queue immediately. Late
// failures cannot repopulate the new queue or enable a retry in another vault.
export function useCredentialSaveQueue(scope: string) {
    const workspace = useSyncExternalStore(subscribeWorkspaceChanges, getActiveWorkspaceId, getActiveWorkspaceId)
    const queue = useMemo(() => new CredentialSaveQueue(scope, workspace), [scope, workspace])
    const snapshot = useSyncExternalStore(queue.subscribe, queue.getSnapshot, queue.getSnapshot)

    useLayoutEffect(() => queue.clear, [queue])

    return { ...snapshot, attempt: queue.attempt, retry: queue.retry, clear: queue.clear }
}
