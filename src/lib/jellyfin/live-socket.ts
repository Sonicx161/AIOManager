// Native Jellyfin WebSocket watch notices: pure decisions for the socket URL,
// user filtering, and patching, session updates or catching up.

import { playedReadsReconcile } from './media-cache.ts'
import type { JellyfinItem, JellyfinItemResult } from './types.ts'

const GUID_32_HEX = /^[0-9a-f]{32}$/i
const GUID_DASHED = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SOCKET_OPEN = 1
const DEFAULT_MAX_TARGETED_IDS = 10

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Canonical GUID form used for comparisons; undefined for arbitrary ids. */
function normalizeJellyfinItemId(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined
    if (GUID_32_HEX.test(value) || GUID_DASHED.test(value)) return value.replaceAll('-', '').toLowerCase()
    return undefined
}

/** Compares two ids: valid GUIDs ignore dashes and case, anything else is exact. */
function sameJellyfinId(a: unknown, b: unknown): boolean {
    if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false
    const normalizedA = normalizeJellyfinItemId(a)
    const normalizedB = normalizeJellyfinItemId(b)
    return normalizedA !== undefined && normalizedB !== undefined
        ? normalizedA === normalizedB
        : a === b
}

/** Native-only eligibility: facades never host /socket, and paused, expired or unverified connections are ineligible. */
export function isNativeJellyfinConnection(connection: {
    platform?: string
    enabled?: boolean
    status?: string
    credentials?: Record<string, string>
    mediaServer?: { product?: string; userId?: string }
}): boolean {
    return connection.platform === 'jellyfin'
        && connection.enabled !== false
        && connection.status !== 'expired'
        && connection.mediaServer?.product === 'jellyfin'
        && typeof connection.mediaServer.userId === 'string'
        && connection.mediaServer.userId !== ''
        && typeof connection.credentials?.jellyfin === 'string'
        && connection.credentials.jellyfin !== ''
}

/** Stable identity of one native socket, so an unrelated account-store write can never recreate it. */
interface LiveSocketIdentity {
    workspaceId?: string
    accountId: string
    connectionId: string
    credentialFingerprint?: string
    userId?: string
    /** Known base URL, when a legacy record exposes it in cleartext. */
    baseUrl?: string
    serverId?: string
    /** Vault epoch: a lock/unlock must still tear the socket down. */
    vaultEpoch?: number
}

export function liveSocketIdentityKey(identity: LiveSocketIdentity): string {
    return [
        identity.workspaceId || '',
        identity.accountId,
        identity.connectionId,
        identity.credentialFingerprint || '',
        identity.userId || '',
        identity.baseUrl || '',
        identity.serverId || '',
        identity.vaultEpoch === undefined ? '' : String(identity.vaultEpoch),
    ].join('|')
}

/** Derives the socket URL from a verified base URL, preserving its path and upgrading http(s) to ws(s); errors never echo it. */
export function liveSocketUrl(baseUrl: string, secret: { accessToken: string; deviceId: string }): string {
    let url: URL
    try {
        url = new URL(baseUrl)
    } catch {
        throw new Error('Invalid Jellyfin server address')
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Invalid Jellyfin server address')
    if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') throw new Error('Invalid Jellyfin server address')
    if (typeof secret.accessToken !== 'string' || secret.accessToken === '') throw new Error('Missing Jellyfin socket credentials')
    if (typeof secret.deviceId !== 'string' || secret.deviceId === '') throw new Error('Missing Jellyfin socket credentials')
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/socket`
    url.search = ''
    url.hash = ''
    url.searchParams.set('api_key', secret.accessToken)
    url.searchParams.set('deviceId', secret.deviceId)
    return url.toString()
}

function parseLiveSocketMessage(value: unknown): Record<string, unknown> | undefined {
    if (typeof value !== 'string') return undefined
    let parsed: unknown
    try {
        parsed = JSON.parse(value)
    } catch {
        return undefined
    }
    return isRecord(parsed) ? parsed : undefined
}

/** Jellyfin ticks a session subscription asks for: 1 s updates are plenty for a progress bar. */
export const SESSIONS_START_INTERVAL_MS = 1000

/** The frame that turns the native socket into a live-session feed, re-sent after every reconnect. */
export function sessionsStartFrame(initialDelayMs = 0, intervalMs = SESSIONS_START_INTERVAL_MS): string {
    return JSON.stringify({ MessageType: 'SessionsStart', Data: `${Math.max(0, Math.floor(initialDelayMs))},${Math.max(0, Math.floor(intervalMs))}` })
}

const SESSION_REFRESH_TYPES = new Set(['PlaybackStart', 'PlaybackProgress', 'PlaybackStopped', 'Playstate'])

/** The full session list a `Sessions` frame carries, when its Data is an array. */
export function sessionListPayload(message: Record<string, unknown>): unknown[] | undefined {
    return message.MessageType === 'Sessions' && Array.isArray(message.Data) ? message.Data : undefined
}

/** Playback frames carry no full session DTO, so they ask for a sessions-only refresh. */
export function isSessionRefreshMessage(message: Record<string, unknown>): boolean {
    return typeof message.MessageType === 'string' && SESSION_REFRESH_TYPES.has(message.MessageType)
}

/** A notice that is either provably targetable or must trigger a catch-up. */
type LiveSocketSignal =
    | { kind: 'targeted'; ids: string[] }
    | { kind: 'catch-up' }

function classifyLiveSocketMessage(message: Record<string, unknown>, userId: string, maxTargetedIds: number): LiveSocketSignal | undefined {
    if (message.MessageType !== 'UserDataChanged') return undefined
    const data = isRecord(message.Data) ? message.Data : undefined
    if (!data) return { kind: 'catch-up' }
    const viewer = data.UserId
    // A missing viewer is ambiguous, never assumed to be us.
    if (typeof viewer !== 'string' || viewer === '') return { kind: 'catch-up' }
    // Strict viewer isolation: another user's notice is ignored completely.
    if (!sameJellyfinId(viewer, userId)) return undefined
    const rows = data.UserDataList
    if (!Array.isArray(rows) || rows.length === 0) return { kind: 'catch-up' }
    const ids = new Set<string>()
    for (const row of rows) {
        const id = isRecord(row) ? normalizeJellyfinItemId(row.ItemId) : undefined
        if (!id) return { kind: 'catch-up' }
        ids.add(id)
    }
    if (ids.size === 0 || ids.size > maxTargetedIds) return { kind: 'catch-up' }
    return { kind: 'targeted', ids: [...ids] }
}

/** Reads one socket frame for the given user: undefined when it carries no watch information, catch-up when ambiguous. */
function readLiveSocketMessage(value: unknown, userId: string, maxTargetedIds = DEFAULT_MAX_TARGETED_IDS): LiveSocketSignal | undefined {
    const message = parseLiveSocketMessage(value)
    return message ? classifyLiveSocketMessage(message, userId, maxTargetedIds) : undefined
}

interface TargetedWatchPatchInput {
    /** Complete full-history listing. */
    archive: JellyfinItemResult
    /** Bounded fresh head. */
    head: JellyfinItemResult
    /** Bounded continue-watching listing. */
    resume: JellyfinItemResult
    /** Verified rows for the changed ids, exactly one per id. */
    items: JellyfinItem[]
}

interface TargetedWatchPatch {
    archive: JellyfinItemResult
    head: JellyfinItemResult
    resume: JellyfinItemResult
}

function playedAt(item: JellyfinItem): number | undefined {
    const time = Date.parse(item.UserData?.LastPlayedDate ?? '')
    return Number.isFinite(time) ? time : undefined
}

function mergeChangedRow(existing: JellyfinItem | undefined, incoming: JellyfinItem): JellyfinItem {
    if (!existing) return incoming
    // A targeted lookup does not resolve the parent series; keep the richer
    // stored enrichment instead of downgrading an already resolved row.
    return {
        ...existing,
        ...incoming,
        ...(existing.SeriesProviderIds ? { SeriesProviderIds: existing.SeriesProviderIds } : {}),
        UserData: incoming.UserData,
    }
}

/** Re-inserts an updated continue-watching entry by LastPlayedDate; dateless entries keep order at the tail. */
function resumeInsertionIndex(items: JellyfinItem[], updated: JellyfinItem): number {
    const date = playedAt(updated)
    if (date === undefined) return 0
    const at = items.findIndex(row => (playedAt(row) ?? -Infinity) < date)
    return at < 0 ? items.length : at
}

/** Fills parent-series provider IDs for targeted episode rows through the caller's cached reader. */
export async function enrichTargetedWatchItems(
    items: JellyfinItem[],
    resolveSeries: (items: JellyfinItem[]) => Promise<JellyfinItem[]>,
): Promise<JellyfinItem[]> {
    const needsSeries = items.some(item => item.Type === 'Episode'
        && typeof item.SeriesId === 'string' && item.SeriesId !== ''
        && !item.SeriesProviderIds)
    return needsSeries ? resolveSeries(items) : items
}

/** Applies verified watch rows to a consistent archive/head/resume triple, returning null when anything is not provably exact. */
export function applyTargetedWatchPatch(input: TargetedWatchPatchInput): TargetedWatchPatch | null {
    const { archive, head, resume, items } = input
    if (!archive.complete || archive.inProgress || archive.total === null || archive.total !== archive.items.length) return null
    if (!head.items || head.inProgress || head.total === null || head.limit <= 0) return null
    if (!playedReadsReconcile(head, archive)) return null
    if (!Array.isArray(items) || items.length === 0) return null

    const seen = new Set<string>()
    const targets: JellyfinItem[] = []
    for (const item of items) {
        const id = normalizeJellyfinItemId(item.Id)
        if (!id || seen.has(id)) return null
        seen.add(id)
        if (item.Type === 'Movie' || item.Type === 'Episode') {
            targets.push(item)
            continue
        }
        // A watch write also notifies parent folders. They carry no watch state
        // and are ignored, but any other row type is an unsupported change.
        if (item.IsFolder !== true) return null
    }
    if (targets.length === 0) return null
    for (const item of targets) {
        const data = item.UserData
        if (!data || typeof data.Played !== 'boolean') return null
        if (data.Played === false) {
            const position = data.PlaybackPositionTicks
            if (typeof position !== 'number' || !Number.isFinite(position) || position < 0) return null
        }
    }

    let rows = archive.items.slice()
    const resumeItems = resume.items.slice()
    let resumeTotal = resume.total
    const changed = new Set<string>()
    for (const item of targets) {
        const data = item.UserData!
        const id = normalizeJellyfinItemId(item.Id)!
        changed.add(id)
        const existing = rows.find(row => sameJellyfinId(row.Id, item.Id))
        const merged = mergeChangedRow(existing, item)

        // Archive: played rows are members sorted by last-played date; an
        // unplayed row is no longer a member at all.
        rows = rows.filter(row => !sameJellyfinId(row.Id, item.Id))
        if (data.Played === true) {
            const date = playedAt(item)
            if (date === undefined) return null
            let at = rows.findIndex(row => (playedAt(row) ?? -Infinity) <= date)
            if (at < 0) at = rows.length
            rows.splice(at, 0, merged)
        }

        // Resume: played or zero rows leave, a live position moves to its recency rank, and entries outside the window are not invented.
        const resumeIndex = resumeItems.findIndex(row => sameJellyfinId(row.Id, item.Id))
        const position = typeof data.PlaybackPositionTicks === 'number' ? data.PlaybackPositionTicks : 0
        if (data.Played === true || position === 0) {
            if (resumeIndex >= 0) {
                resumeItems.splice(resumeIndex, 1)
                if (resumeTotal !== null) resumeTotal = Math.max(0, resumeTotal - 1)
            }
        } else if (resumeIndex >= 0) {
            const mergedResume = mergeChangedRow(resumeItems[resumeIndex], item)
            resumeItems.splice(resumeIndex, 1)
            resumeItems.splice(resumeInsertionIndex(resumeItems, mergedResume), 0, mergedResume)
        } else {
            return null
        }
    }

    const deduped = new Set(rows.map(row => normalizeJellyfinItemId(row.Id) ?? row.Id))
    if (deduped.size !== rows.length) return null

    const nextArchive: JellyfinItemResult = { ...archive, items: rows, total: rows.length }
    // Keep fresh head rows: the head polls every 60s while the archive walks every 10 min, so only changed ids take the archive row.
    const freshHead = new Map(head.items.map(row => [normalizeJellyfinItemId(row.Id) ?? row.Id, row]))
    const headItems = rows.slice(0, head.limit).map(row => {
        const id = normalizeJellyfinItemId(row.Id) ?? row.Id
        return changed.has(id) ? row : freshHead.get(id) ?? row
    })
    const headComplete = rows.length <= head.limit
    const nextHead: JellyfinItemResult = {
        items: headItems,
        total: rows.length,
        complete: headComplete,
        limit: head.limit,
        ...(headComplete ? {} : { limited: true as const }),
    }
    const nextResume: JellyfinItemResult = { ...resume, items: resumeItems, total: resumeTotal }
    // The head must still tile the archive exactly after the patch.
    if (!playedReadsReconcile(nextHead, nextArchive)) return null
    return { archive: nextArchive, head: nextHead, resume: nextResume }
}

// Socket lifecycle.

/** The subset of the browser WebSocket this module uses (fakeable in tests). */
interface LiveWebSocket {
    readyState: number
    close(): void
    send?(data: string): void
    addEventListener(type: string, listener: (event: unknown) => void): void
    removeEventListener?(type: string, listener: (event: unknown) => void): void
}

export type LiveWebSocketConstructor = new (url: string) => LiveWebSocket

interface JellyfinLiveSocketOptions {
    /** Already-derived socket URL. Secret: never log it. */
    url: string
    /** Verified remote user whose notices are accepted. */
    userId: string
    /** False after teardown / vault lock / workspace switch / pause. */
    isActive(): boolean
    /** True when no media query is fetching (never queue behind a manual refresh). */
    isIdle(): boolean
    /** One batched item lookup for the changed ids. */
    readTargeted(ids: string[], signal: AbortSignal): Promise<JellyfinItem[]>
    /** Patch the observations; false when the state moved underneath us. */
    applyTargeted(items: JellyfinItem[]): boolean | Promise<boolean>
    /** A `Sessions` frame: write these rows straight into the sessions cache. */
    applySessions?(sessions: unknown[]): void
    /** A playback frame without a full session DTO: refresh only the sessions query. */
    refreshSessions?(): void
    /** Clean catch-up refresh for gaps, bulk or unresolvable notices. */
    catchUp(): void
    WebSocket?: LiveWebSocketConstructor
    /** Injectable timers for deterministic tests. */
    setTimeout?: (callback: () => void, delayMs: number) => unknown
    clearTimeout?: (handle: unknown) => void
    retryDelayMs?: number
    maxRetryDelayMs?: number
    maxConnectAttempts?: number
    drainRetryMs?: number
    maxTargetedIds?: number
    /** Minimum spacing between sessions-only refreshes; playback bursts coalesce. */
    sessionsRefreshMinMs?: number
}

interface JellyfinLiveSocket {
    close(): void
}

function verifiedTargetedRows(changed: string[], items: JellyfinItem[]): boolean {
    if (!Array.isArray(items) || items.length !== changed.length) return false
    const wanted = new Set(changed)
    const seen = new Set<string>()
    for (const item of items) {
        const id = normalizeJellyfinItemId(item.Id)
        if (!id || !wanted.has(id) || seen.has(id)) return false
        seen.add(id)
    }
    return seen.size === changed.length
}

/** Opens the native socket, turning watch notices into targeted patches with a catch-up fallback and no thrown or logged errors. */
export function createJellyfinLiveSocket(options: JellyfinLiveSocketOptions): JellyfinLiveSocket {
    const Socket = options.WebSocket ?? (typeof WebSocket === 'function' ? WebSocket as unknown as LiveWebSocketConstructor : undefined)
    const setTimer = options.setTimeout ?? ((callback: () => void, delayMs: number) => setTimeout(callback, delayMs))
    const clearTimer = options.clearTimeout ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>))
    const retryDelayMs = options.retryDelayMs ?? 2_000
    const maxRetryDelayMs = options.maxRetryDelayMs ?? 60_000
    const maxConnectAttempts = options.maxConnectAttempts ?? 5
    const drainRetryMs = options.drainRetryMs ?? 500
    const maxTargetedIds = options.maxTargetedIds ?? DEFAULT_MAX_TARGETED_IDS
    const sessionsRefreshMinMs = options.sessionsRefreshMinMs ?? 1_000
    const controller = new AbortController()
    const ids = new Set<string>()
    let socket: LiveWebSocket | undefined
    let closed = false
    let everOpened = false
    let wait = retryDelayMs
    let attempts = 0
    let retryHandle: unknown
    let drainHandle: unknown
    let keepAliveHandle: unknown
    let sessionsRefreshHandle: unknown
    let lastSessionsRefreshAt = 0
    let draining = false
    let needsCatchUp = false

    const active = (): boolean => !closed && options.isActive()

    const clearRetry = (): void => {
        if (retryHandle === undefined) return
        clearTimer(retryHandle)
        retryHandle = undefined
    }
    const clearDrainRetry = (): void => {
        if (drainHandle === undefined) return
        clearTimer(drainHandle)
        drainHandle = undefined
    }
    const clearKeepAlive = (): void => {
        if (keepAliveHandle === undefined) return
        clearTimer(keepAliveHandle)
        keepAliveHandle = undefined
    }
    const clearSessionsRefresh = (): void => {
        if (sessionsRefreshHandle === undefined) return
        clearTimer(sessionsRefreshHandle)
        sessionsRefreshHandle = undefined
    }
    // Playback frames have no full session DTO: refresh only the sessions query,
    // coalescing a 1 s stream into at most one refresh per window. Never a
    // library or archive walk.
    const requestSessionsRefresh = (): void => {
        if (!active() || !options.refreshSessions) return
        const wait = Math.max(0, sessionsRefreshMinMs - (Date.now() - lastSessionsRefreshAt))
        if (wait === 0) {
            lastSessionsRefreshAt = Date.now()
            options.refreshSessions()
            return
        }
        if (sessionsRefreshHandle !== undefined) return
        sessionsRefreshHandle = setTimer(() => {
            sessionsRefreshHandle = undefined
            if (!active()) return
            lastSessionsRefreshAt = Date.now()
            options.refreshSessions?.()
        }, wait)
    }
    /** Mirrors Jellyfin's ForceKeepAlive interval with our own pings, since an idle socket timeout forces a full archive walk. */
    const scheduleKeepAlive = (seconds: number): void => {
        clearKeepAlive()
        if (!active()) return
        const intervalMs = Math.max(5_000, Math.floor((seconds * 1000) / 2))
        const tick = (): void => {
            keepAliveHandle = undefined
            if (!active()) return
            const current = socket
            if (!current || current.readyState !== SOCKET_OPEN) return
            try {
                if (typeof current.send === 'function') current.send(JSON.stringify({ MessageType: 'KeepAlive' }))
            } catch { /* keepalive is best-effort */ }
            if (active() && socket === current) keepAliveHandle = setTimer(tick, intervalMs)
        }
        keepAliveHandle = setTimer(tick, intervalMs)
    }
    const scheduleDrainRetry = (): void => {
        if (!active() || drainHandle !== undefined) return
        drainHandle = setTimer(() => {
            drainHandle = undefined
            void drain()
        }, drainRetryMs)
    }

    const drain = async (): Promise<void> => {
        if (draining || !active()) return
        draining = true
        try {
            while (active() && (needsCatchUp || ids.size > 0)) {
                // Never queue behind a refresh (manual or poll): retry later.
                if (!options.isIdle()) { scheduleDrainRetry(); return }
                if (needsCatchUp) {
                    needsCatchUp = false
                    ids.clear()
                    options.catchUp()
                    continue
                }
                if (ids.size > maxTargetedIds) { needsCatchUp = true; continue }
                const changed = [...ids]
                ids.clear()
                let items: JellyfinItem[]
                try {
                    items = await options.readTargeted(changed, controller.signal)
                } catch {
                    if (!active()) return
                    needsCatchUp = true
                    continue
                }
                if (!active()) return
                if (!verifiedTargetedRows(changed, items)) { needsCatchUp = true; continue }
                let applied = false
                try {
                    applied = await options.applyTargeted(items)
                } catch {
                    applied = false
                }
                if (!active()) return
                if (!applied) needsCatchUp = true
            }
        } finally {
            draining = false
        }
    }

    const scheduleRetry = (): void => {
        if (!active() || retryHandle !== undefined) return
        // A never-opened socket gives up quietly after a few attempts; a previously working one retries with capped backoff.
        if (!everOpened && attempts >= maxConnectAttempts) return
        attempts++
        const delay = wait
        wait = Math.min(wait * 2, maxRetryDelayMs)
        retryHandle = setTimer(() => {
            retryHandle = undefined
            connect()
        }, delay)
    }

    const handleMessage = (data: unknown, source: LiveWebSocket): void => {
        const message = parseLiveSocketMessage(data)
        if (!message) return
        if (message.MessageType === 'KeepAlive') {
            // Jellyfin echoes KeepAlive frames: never reply synchronously or the two sides loop; ForceKeepAlive drives the timer.
            return
        }
        if (message.MessageType === 'ForceKeepAlive') {
            try {
                if (source.readyState === SOCKET_OPEN && typeof source.send === 'function') {
                    source.send(JSON.stringify({ MessageType: 'KeepAlive' }))
                }
            } catch { /* keepalive is best-effort */ }
            const seconds = typeof message.Data === 'number' ? message.Data : Number.NaN
            if (Number.isFinite(seconds) && seconds > 0) scheduleKeepAlive(seconds)
            return
        }
        // A subscribed session feed: write the pushed rows, never walk the library.
        const sessions = sessionListPayload(message)
        if (sessions) {
            options.applySessions?.(sessions)
            return
        }
        if (message.MessageType === 'Sessions' || isSessionRefreshMessage(message)) {
            requestSessionsRefresh()
            return
        }
        const signal = readLiveSocketMessage(data, options.userId, maxTargetedIds)
        if (!signal) return
        if (signal.kind === 'catch-up') {
            needsCatchUp = true
            ids.clear()
        } else if (ids.size + signal.ids.length > maxTargetedIds) {
            needsCatchUp = true
            ids.clear()
        } else {
            for (const id of signal.ids) ids.add(id)
        }
        void drain()
    }

    function connect(): void {
        if (!active() || !Socket) return
        let next: LiveWebSocket
        try {
            next = new Socket(options.url)
        } catch {
            scheduleRetry()
            return
        }
        socket = next
        try {
            next.addEventListener('open', () => {
                if (closed || socket !== next) return
                wait = retryDelayMs
                attempts = 0
                // Any reconnect follows a gap in which notices were missed.
                if (everOpened) needsCatchUp = true
                everOpened = true
                lastSessionsRefreshAt = 0
                // Subscribe to live session events; Jellyfin stops sending them
                // when the socket drops, so this is re-sent on every open.
                try {
                    if (next.readyState === SOCKET_OPEN && typeof next.send === 'function') next.send(sessionsStartFrame())
                } catch { /* the poll path still covers sessions */ }
                void drain()
            })
            next.addEventListener('message', (event: unknown) => {
                if (closed || socket !== next || !active()) return
                handleMessage((event as { data?: unknown })?.data, next)
            })
            // Browser error events carry no safe detail; the close event drives
            // the retry. Never log here.
            next.addEventListener('error', () => { /* silent fallback */ })
            next.addEventListener('close', () => {
                if (closed || socket !== next) return
                socket = undefined
                clearKeepAlive()
                if (!active()) return
                scheduleRetry()
            })
        } catch {
            socket = undefined
            try { next.close() } catch { /* ignore */ }
            scheduleRetry()
        }
    }

    connect()

    return {
        close(): void {
            if (closed) return
            closed = true
            clearRetry()
            clearDrainRetry()
            clearKeepAlive()
            clearSessionsRefresh()
            controller.abort()
            const current = socket
            socket = undefined
            if (current) {
                try { current.close() } catch { /* already closed */ }
            }
        },
    }
}
