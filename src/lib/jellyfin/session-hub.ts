// Ref-counted Jellyfin transports: one live socket or adaptive poll timer per
// hub key, shared by every consumer and torn down at refcount zero or reset.

import { createWorkspaceResetSubscription } from '../workspace-reset-subscription.ts'
import { SESSION_IDLE_POLL_MS, SESSION_IDLE_STREAK, SESSION_POLL_CARD_MS, SESSION_POLL_PAGE_MS, SESSION_POLL_PANEL_MS } from './media-cache.ts'

export type SessionPollTier = 'panel' | 'page' | 'idle'

export const SESSION_POLL_IDLE_BACKOFF_MS = SESSION_IDLE_POLL_MS
const MAX_BACKOFF_MULTIPLIER = 16

export interface SessionPollIntervalInput {
    tier: SessionPollTier
    /** Consecutive empty snapshots. */
    idleStreak?: number
    saveData?: boolean
    slowNetwork?: boolean
    /** Consecutive failed polls. */
    failures?: number
    /** Server-requested wait (429 / Retry-After). */
    retryAfterMs?: number
}

/** One adaptive poll interval; visibility is handled by the hub, not here. */
export function sessionPollInterval(input: SessionPollIntervalInput): number {
    const idle = (input.idleStreak ?? 0) >= SESSION_IDLE_STREAK
    const base = input.tier === 'panel'
        ? SESSION_POLL_PANEL_MS
        : input.tier === 'page'
            ? SESSION_POLL_PAGE_MS
            : idle ? SESSION_POLL_IDLE_BACKOFF_MS : SESSION_POLL_CARD_MS
    let interval = (input.saveData || input.slowNetwork) ? base * 2 : base
    const failures = Math.max(0, input.failures ?? 0)
    if (failures > 0) interval *= Math.min(2 ** failures, MAX_BACKOFF_MULTIPLIER)
    const retryAfter = input.retryAfterMs ?? 0
    if (Number.isFinite(retryAfter) && retryAfter > interval) interval = retryAfter
    return Math.round(interval)
}

/** Stable identity of the pushed device set; progress frames never change it. */
export function sessionDeviceSignature(devices: readonly { deviceId?: string; sessionId: string }[]): string {
    return devices
        .map(device => device.deviceId
            ? `device:${device.deviceId.replaceAll('-', '').toLowerCase()}`
            : `session:${device.sessionId}`)
        .sort()
        .join('|')
}

/** Facades push the full view (never refetch); vanilla only when device ids change. */
export function shouldReconcilePushedDevices(product: string, previous: string | null, next: string): boolean {
    if (previous === null || previous === next) return false
    return product === 'jellyfin'
}

/** A transport whose lifetime the hub owns (for example a native Jellyfin socket). */
export interface SessionHubResource {
    close(): void
}

export interface SessionHubEnvironment {
    now?: () => number
    setTimeout?: (callback: () => void, delayMs: number) => unknown
    clearTimeout?: (handle: unknown) => void
    isVisible?: () => boolean
    saveData?: () => boolean
    slowNetwork?: () => boolean
    onVisibilityChange?: (listener: () => void) => () => void
    /** Workspace-change hook installed on first use (module singleton only). */
    ensureWorkspaceReset?: () => void
}

export interface SessionPollOptions<T> {
    key: string
    tier: SessionPollTier | (() => SessionPollTier)
    poll: (signal: AbortSignal) => Promise<T>
    /** An empty snapshot counts toward the idle backoff. */
    isEmpty?: (value: T) => boolean
    onSnapshot?: (value: T, at: number) => void
    onError?: (error: unknown) => void
}

interface PollSubscriber {
    tier: SessionPollTier | (() => SessionPollTier)
    poll: (signal: AbortSignal) => Promise<unknown>
    isEmpty?: (value: unknown) => boolean
    onSnapshot?: (value: unknown, at: number) => void
    onError?: (error: unknown) => void
}

interface PollEntry {
    kind: 'poll'
    key: string
    subscribers: Map<number, PollSubscriber>
    timer?: unknown
    inFlight?: AbortController
    snapshot?: { value: unknown; at: number }
    idleStreak: number
    failures: number
    retryAfterMs: number
    /** Set when the entry is stopped for good; an aborted poll must never reschedule it. */
    closed?: boolean
}

interface ResourceSubscriber {
    factory: () => SessionHubResource
}

interface ResourceEntry {
    kind: 'resource'
    key: string
    subscribers: Map<number, ResourceSubscriber>
    ownerId?: number
    resource?: SessionHubResource
}

type HubEntry = PollEntry | ResourceEntry

export interface SessionHub {
    /** Share one transport for `key`; the factory runs only for the first subscriber. */
    subscribeResource(key: string, factory: () => SessionHubResource): () => void
    /** Share one adaptive poll timer for `key`; the first subscriber's poller is used. */
    subscribePoll<T>(options: SessionPollOptions<T>): () => void
    /** Listen for pushed Sessions snapshots on one key (the live socket publishes them). */
    subscribeSessions(key: string, listener: (sessions: unknown[]) => void): () => void
    /** Publish one pushed Sessions snapshot to this key's listeners. */
    publishSessions(key: string, sessions: unknown[]): void
    /** Drop every entry and listener (workspace switch, logout, vault lock). */
    reset(): void
    /** Live entry count, for tests and diagnostics. */
    size(): number
    transportKind(key: string): 'resource' | 'poll' | undefined
}

const TIER_RANK: Record<SessionPollTier, number> = { panel: 0, page: 1, idle: 2 }

export function createSessionHub(environment: SessionHubEnvironment = {}): SessionHub {
    const now = environment.now ?? (() => Date.now())
    const setTimer = environment.setTimeout ?? ((callback: () => void, delayMs: number) => setTimeout(callback, delayMs))
    const clearTimer = environment.clearTimeout ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>))
    const isVisible = environment.isVisible ?? (() => true)
    const saveData = environment.saveData ?? (() => false)
    const slowNetwork = environment.slowNetwork ?? (() => false)
    const entries = new Map<string, HubEntry>()
    const sessionListeners = new Map<string, Set<(sessions: unknown[]) => void>>()
    let nextId = 1

    if (environment.onVisibilityChange) {
        environment.onVisibilityChange(() => {
            if (!isVisible()) return
            // A tab becoming visible polls now instead of waiting out its timer.
            for (const entry of entries.values()) {
                if (entry.kind !== 'poll') continue
                if (entry.timer !== undefined) {
                    clearTimer(entry.timer)
                    entry.timer = undefined
                }
                if (!entry.inFlight) schedule(entry, 0)
            }
        })
    }

    const tierOf = (entry: PollEntry): SessionPollTier => {
        let best: SessionPollTier = 'idle'
        for (const subscriber of entry.subscribers.values()) {
            const tier = typeof subscriber.tier === 'function' ? subscriber.tier() : subscriber.tier
            if (TIER_RANK[tier] < TIER_RANK[best]) best = tier
        }
        return best
    }

    const intervalFor = (entry: PollEntry): number => sessionPollInterval({
        tier: tierOf(entry),
        idleStreak: entry.idleStreak,
        saveData: saveData(),
        slowNetwork: slowNetwork(),
        failures: entry.failures,
        retryAfterMs: entry.retryAfterMs,
    })

    const schedule = (entry: PollEntry, delayMs: number): void => {
        if (entry.closed || entry.timer !== undefined || entry.subscribers.size === 0) return
        entry.timer = setTimer(() => {
            entry.timer = undefined
            void runPoll(entry)
        }, Math.max(0, delayMs))
    }

    const runPoll = async (entry: PollEntry): Promise<void> => {
        if (entry.closed || entry.subscribers.size === 0) return
        // Hidden tab: no request, just wait for the next full interval.
        if (!isVisible()) {
            schedule(entry, intervalFor(entry))
            return
        }
        const subscriber = entry.subscribers.values().next().value as PollSubscriber | undefined
        if (!subscriber) return
        const controller = new AbortController()
        entry.inFlight = controller
        try {
            const value = await subscriber.poll(controller.signal)
            if (controller.signal.aborted) return
            entry.failures = 0
            entry.retryAfterMs = 0
            entry.idleStreak = subscriber.isEmpty?.(value) === true ? entry.idleStreak + 1 : 0
            entry.snapshot = { value, at: now() }
            for (const listener of entry.subscribers.values()) listener.onSnapshot?.(value, entry.snapshot.at)
        } catch (error) {
            if (controller.signal.aborted) return
            entry.failures += 1
            const retryAfter = (error as { retryAfterMs?: unknown })?.retryAfterMs
            if (typeof retryAfter === 'number' && Number.isFinite(retryAfter) && retryAfter > 0) entry.retryAfterMs = retryAfter
            for (const listener of entry.subscribers.values()) listener.onError?.(error)
        } finally {
            if (entry.inFlight === controller) entry.inFlight = undefined
            // A reset/unsubscribe during the await closed the entry: the aborted
            // poll must never schedule a timer nobody can stop.
            if (!entry.closed && entry.subscribers.size > 0) schedule(entry, intervalFor(entry))
        }
    }

    const stopPoll = (entry: PollEntry): void => {
        entry.closed = true
        if (entry.timer !== undefined) {
            clearTimer(entry.timer)
            entry.timer = undefined
        }
        entry.inFlight?.abort()
        entry.inFlight = undefined
    }

    const ensureWorkspaceReset = (): void => {
        environment.ensureWorkspaceReset?.()
    }

    return {
        subscribeResource(key, factory) {
            ensureWorkspaceReset()
            const existing = entries.get(key)
            if (existing && existing.kind !== 'resource') {
                throw new TypeError(`Session hub key "${key}" already has a ${existing.kind} transport`)
            }
            let entry = existing as ResourceEntry | undefined
            if (!entry) {
                entry = { kind: 'resource', key, subscribers: new Map() }
                entries.set(key, entry)
            }
            const id = nextId++
            entry.subscribers.set(id, { factory })
            if (!entry.resource) {
                entry.ownerId = id
                try {
                    entry.resource = factory()
                } catch (error) {
                    // Roll back fully: no orphan subscriber pinning a dead entry.
                    entry.subscribers.delete(id)
                    if (entry.ownerId === id) entry.ownerId = undefined
                    if (entry.subscribers.size === 0) entries.delete(key)
                    throw error
                }
            }
            let active = true
            return () => {
                if (!active) return
                active = false
                const current = entries.get(key) as ResourceEntry | undefined
                if (!current) return
                current.subscribers.delete(id)
                if (current.subscribers.size === 0) {
                    current.resource?.close()
                    entries.delete(key)
                    return
                }
                if (current.ownerId !== id) return
                // The owner left: hand the transport to the next subscriber. A
                // successor whose factory throws is dropped, never thrown through
                // the departing owner's disposer.
                current.resource?.close()
                current.resource = undefined
                current.ownerId = undefined
                for (const [nextId, nextSubscriber] of [...current.subscribers]) {
                    if (typeof nextSubscriber.factory !== 'function') {
                        current.subscribers.delete(nextId)
                        continue
                    }
                    try {
                        current.resource = nextSubscriber.factory()
                        current.ownerId = nextId
                        break
                    } catch {
                        current.subscribers.delete(nextId)
                    }
                }
                if (!current.resource) entries.delete(key)
            }
        },

        subscribePoll<T>(options: SessionPollOptions<T>) {
            ensureWorkspaceReset()
            const existing = entries.get(options.key)
            if (existing && existing.kind !== 'poll') {
                throw new TypeError(`Session hub key "${options.key}" already has a ${existing.kind} transport`)
            }
            let entry = existing as PollEntry | undefined
            const first = !entry
            if (!entry) {
                entry = { kind: 'poll', key: options.key, subscribers: new Map(), idleStreak: 0, failures: 0, retryAfterMs: 0 }
                entries.set(options.key, entry)
            }
            const id = nextId++
            entry.subscribers.set(id, {
                tier: options.tier,
                poll: options.poll as PollSubscriber['poll'],
                isEmpty: options.isEmpty as PollSubscriber['isEmpty'],
                onSnapshot: options.onSnapshot as PollSubscriber['onSnapshot'],
                onError: options.onError,
            })
            try {
                if (entry.snapshot) {
                    const snapshot = entry.snapshot
                    options.onSnapshot?.(snapshot.value as T, snapshot.at)
                }
            } catch (error) {
                // Roll back fully: the caller never received a disposer for this
                // subscriber, so it must not strand the poll entry.
                entry.subscribers.delete(id)
                if (entry.subscribers.size === 0) {
                    stopPoll(entry)
                    entries.delete(options.key)
                }
                throw error
            }
            if (first) schedule(entry, 0)
            let active = true
            return () => {
                if (!active) return
                active = false
                const current = entries.get(options.key) as PollEntry | undefined
                if (!current) return
                current.subscribers.delete(id)
                if (current.subscribers.size === 0) {
                    stopPoll(current)
                    entries.delete(options.key)
                }
            }
        },

        subscribeSessions(key, listener) {
            let listeners = sessionListeners.get(key)
            if (!listeners) {
                listeners = new Set()
                sessionListeners.set(key, listeners)
            }
            listeners.add(listener)
            let active = true
            return () => {
                if (!active) return
                active = false
                const current = sessionListeners.get(key)
                if (!current) return
                current.delete(listener)
                if (current.size === 0) sessionListeners.delete(key)
            }
        },

        publishSessions(key, sessions) {
            const listeners = sessionListeners.get(key)
            if (!listeners) return
            for (const listener of [...listeners]) listener(sessions)
        },

        reset() {
            for (const entry of entries.values()) {
                entry.subscribers.clear()
                if (entry.kind === 'poll') stopPoll(entry)
                else entry.resource?.close()
            }
            entries.clear()
            sessionListeners.clear()
        },

        size() {
            return entries.size
        },

        transportKind(key) {
            return entries.get(key)?.kind
        },
    }
}

// Play panel consumers per connection: an open panel keeps the fast tier even
// when another card would otherwise idle the connection back.
const panelConsumers = new Map<string, number>()

/** Mark one Play panel (or modal) open for a connection until the returned release runs. */
export function acquireSessionPanel(connectionId: string): () => void {
    panelConsumers.set(connectionId, (panelConsumers.get(connectionId) ?? 0) + 1)
    let released = false
    return () => {
        if (released) return
        released = true
        const remaining = (panelConsumers.get(connectionId) ?? 1) - 1
        if (remaining <= 0) panelConsumers.delete(connectionId)
        else panelConsumers.set(connectionId, remaining)
    }
}

export function sessionPanelActive(connectionId: string): boolean {
    return (panelConsumers.get(connectionId) ?? 0) > 0
}

/** Document visibility without touching `document` in Node tests. */
export function documentIsVisible(): boolean {
    return typeof document === 'undefined' || document.visibilityState !== 'hidden'
}

export function subscribeDocumentVisibility(listener: () => void): () => void {
    if (typeof document === 'undefined') return () => {}
    document.addEventListener('visibilitychange', listener)
    return () => document.removeEventListener('visibilitychange', listener)
}

/** Browser network hints used to double the poll interval on constrained links. */
export function navigatorSaveData(): boolean {
    return (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData === true
}

export function navigatorSlowNetwork(): boolean {
    const type = (navigator as Navigator & { connection?: { effectiveType?: string } }).connection?.effectiveType
    return typeof type === 'string' && /(^|-)2g$/.test(type)
}

export const sessionHub = createSessionHub({
    isVisible: documentIsVisible,
    saveData: navigatorSaveData,
    slowNetwork: navigatorSlowNetwork,
    onVisibilityChange: subscribeDocumentVisibility,
    ensureWorkspaceReset: () => workspaceSubscription.ensure(),
})

const workspaceSubscription = createWorkspaceResetSubscription(() => sessionHub.reset(), import.meta.hot)
