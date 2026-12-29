// Pure Jellyfin remote-control helpers: session capabilities, device ordering,
// provider matching and exact command URLs, free of transport.

import type {
    JellyfinItem,
    JellyfinNowPlayingItem,
    JellyfinRemoteAction,
    JellyfinRemoteCapability,
    JellyfinRemoteCommand,
    JellyfinRemoteDevice,
    JellyfinRemoteDeviceRead,
    JellyfinRemotePlayItem,
} from './types.ts'

export type { JellyfinRemoteAction, JellyfinRemoteCapability } from './types.ts'

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringArray(value: unknown): string[] {
    if (!Array.isArray(value)) return []
    return value.filter((entry): entry is string => typeof entry === 'string' && entry !== '')
}

/** Order-preserving union of string arrays from several locations (top level plus Capabilities). */
function unionStringArrays(...values: unknown[]): string[] {
    const out: string[] = []
    const seen = new Set<string>()
    for (const value of values) {
        for (const entry of stringArray(value)) {
            const key = entry.toLowerCase()
            if (seen.has(key)) continue
            seen.add(key)
            out.push(entry)
        }
    }
    return out
}

function nonEmptyString(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function parseSessionTime(value: unknown): number | undefined {
    const raw = nonEmptyString(value)
    if (raw === undefined) return undefined
    const parsed = Date.parse(raw)
    if (Number.isNaN(parsed)) return Number.NaN
    // Epoch zero (AIOStreams' own rows) and .NET DateTime.MinValue mean "never seen".
    if (parsed <= 0 || new Date(parsed).getUTCFullYear() < 1970) return undefined
    return parsed
}

// Cast-target reachability stays separate from now-status.ts playback checks:
// open desktop/TV apps can sit idle without bumping LastActivityDate.
const REMOTE_IDLE_WINDOW_MS = 15 * 60_000
const REMOTE_HARD_STALE_MS = 24 * 60 * 60_000
const REMOTE_FUTURE_SKEW_MS = 5 * 60_000
const REMOTE_LIVE_WINDOW_MS = 120_000

function remoteSessionAge(now: number, lastSeenMs: number | undefined): number | undefined {
    if (lastSeenMs === undefined) return undefined
    if (!Number.isFinite(lastSeenMs)) return Number.POSITIVE_INFINITY
    if (lastSeenMs > now) {
        // Homelab clocks drift: a timestamp minutes ahead is "just now", not dead.
        return lastSeenMs - now <= REMOTE_FUTURE_SKEW_MS ? 0 : Number.POSITIVE_INFINITY
    }
    return now - lastSeenMs
}

interface RemoteSessionReachability {
    now: number
    lastSeenMs: number | undefined
    isPlaying: boolean
    isPaused: boolean
    /** Explicit /Sessions IsActive when the server reports it. */
    isActive: boolean | undefined
    /** The row advertises a command we can send (play or open details). */
    addressable: boolean
}

function remoteSessionOnline({ now, lastSeenMs, isPlaying, isPaused, isActive, addressable }: RemoteSessionReachability): boolean {
    // An explicit false is authoritative, even for a just-checked-in row.
    if (isActive === false) return false
    const age = remoteSessionAge(now, lastSeenMs)
    if (age !== undefined && age > REMOTE_HARD_STALE_MS) return false
    // Explicit IsActive wins over addressability: an online device whose
    // actions are all unsupported stays visible (with an explanation).
    if (isActive === true) return true
    // Facades may omit timestamps: a controllable, non-inactive row is live.
    if (age === undefined) return addressable
    if (isPlaying || isPaused || addressable) return age <= REMOTE_IDLE_WINDOW_MS
    return age <= REMOTE_LIVE_WINDOW_MS
}

const UNKNOWN_CLIENTS = new Set(['', 'unknown'])

/** A client name that carries no identity is not a cast target. */
function usableClientName(value: unknown): string | undefined {
    const name = nonEmptyString(value)
    if (name === undefined) return undefined
    return UNKNOWN_CLIENTS.has(name.toLowerCase()) ? undefined : name
}

const OWN_CLIENT = 'aiomanager'

// The only two textual shapes a Jellyfin GUID takes: 32 hex characters or the
// standard 8-4-4-4-12 dashed form. Anything else is an arbitrary id.
const GUID_32_HEX = /^[0-9a-f]{32}$/i
const GUID_DASHED = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// GUIDs compare equal ignoring dashes and case; arbitrary ids compare as
// trimmed text, so their case and separators are never erased.
export function normalizeGuid(value: string): string {
    const trimmed = value.trim()
    if (!GUID_32_HEX.test(trimmed) && !GUID_DASHED.test(trimmed)) return trimmed
    return trimmed.replace(/-/g, '').toLowerCase()
}

interface RemoteDeviceParseOptions {
    /** This client's own device id; its session is never offered back to it. */
    ownDeviceId?: string
    now?: number
    /** True when /Sessions was filtered by ControllableByUserId. */
    scoped?: boolean
}

// Ownership gate: scoped listings may include controllable facade child
// profiles, but an unscoped listing must match the user exactly.
function ownsSession(row: Record<string, unknown>, userId: string, scoped: boolean): boolean {
    const targetUser = userId.trim()
    if (targetUser === '') return false
    const rowUser = nonEmptyString(row.UserId)
    const sameUser = rowUser !== undefined && normalizeGuid(rowUser) === normalizeGuid(targetUser)
    if (sameUser) return true
    return scoped && row.SupportsRemoteControl === true
}

type TriStateFlag = boolean | undefined

function triStateFlag(value: unknown): TriStateFlag {
    return value === true ? true : value === false ? false : undefined
}

interface RemoteCapabilitySignals {
    supportsRemoteControl: TriStateFlag
    supportsMediaControl: TriStateFlag
    /** Lower-cased SupportedCommands union (top level plus Capabilities). */
    commandSet: ReadonlySet<string>
    canVideo: boolean
}

/**
 * The single source for per-action remote eligibility. Every surface (parser,
 * ranking, dedupe, play menu) reads capability through here rather than
 * re-deriving booleans, so no surface can send what another hides.
 *
 * Order matters:
 * 1. Remote control not explicitly on wins over everything, including a
 *    command list that still names Play/DisplayContent.
 * 2. Media control explicitly off wins for Play; it also blocks the
 *    empty-list inference for Open. An explicit DisplayContent with remote
 *    control on still supports Open, because DisplayContent is a remote
 *    (general) command rather than media control.
 * 3. Literal Play / DisplayContent entries are supported.
 * 4. Play only: a non-empty command list with Video playable and media
 *    control on is supported even without literal Play (Jellyfin Web posts
 *    thirty-odd navigation commands and no Play entry, yet plays).
 * 5. A non-empty list without DisplayContent disables Open outright.
 * 6. An empty list is unknown (attemptable, unverified) only with an
 *    eligibility signal: Video playable for Play, Video or media control
 *    for Open. Empty with no signal is unsupported, never broadened.
 */
function remoteCapabilities(signals: RemoteCapabilitySignals): Record<JellyfinRemoteAction, JellyfinRemoteCapability> {
    const { supportsRemoteControl, supportsMediaControl, commandSet, canVideo } = signals
    const commandsAdvertised = commandSet.size > 0
    if (supportsRemoteControl !== true) return { play: 'unsupported', open: 'unsupported' }
    const play: JellyfinRemoteCapability = supportsMediaControl === false
        ? 'unsupported'
        : commandSet.has('play')
            ? 'supported'
            : commandsAdvertised
                ? supportsMediaControl === true && canVideo ? 'supported' : 'unsupported'
                : canVideo ? 'unknown' : 'unsupported'
    const open: JellyfinRemoteCapability = commandSet.has('displaycontent')
        ? 'supported'
        : commandsAdvertised
            ? 'unsupported'
            : supportsMediaControl === false
                ? 'unsupported'
                : canVideo || supportsMediaControl === true ? 'unknown' : 'unsupported'
    return { play, open }
}

/** Capability of one action on one device; legacy rows without the fields fall back to their booleans. */
export function remoteActionCapability(
    device: Pick<JellyfinRemoteDevice, 'playCapability' | 'openCapability' | 'canPlay' | 'canOpen'>,
    action: JellyfinRemoteAction,
): JellyfinRemoteCapability {
    if (action === 'play') return device.playCapability ?? (device.canPlay ? 'supported' : 'unsupported')
    return device.openCapability ?? (device.canOpen ? 'supported' : 'unsupported')
}

/** True when a send may be attempted: supported, or unknown (unverified). Unsupported is never sent. */
export function remoteActionAttemptable(
    device: Pick<JellyfinRemoteDevice, 'playCapability' | 'openCapability' | 'canPlay' | 'canOpen'>,
    action: JellyfinRemoteAction,
): boolean {
    return remoteActionCapability(device, action) !== 'unsupported'
}

function capabilityWeight(capability: JellyfinRemoteCapability): number {
    return capability === 'supported' ? 2 : capability === 'unknown' ? 1 : 0
}

/** Ranking weight of a device's best action capability (supported > unknown > unsupported). */
function bestCapabilityWeight(device: Pick<JellyfinRemoteDevice, 'playCapability' | 'openCapability' | 'canPlay' | 'canOpen'>): number {
    return Math.max(
        capabilityWeight(remoteActionCapability(device, 'play')),
        capabilityWeight(remoteActionCapability(device, 'open')),
    )
}

/**
 * Human explanation of one action's capability on one device, suitable for
 * both visible text and an aria-label/description. Supported reads as a
 * plain confirmation; unknown is explicit that support is unverified.
 */
export function remoteActionExplanation(
    device: Pick<JellyfinRemoteDevice, 'playCapability' | 'openCapability' | 'canPlay' | 'canOpen' | 'supportsRemoteControl' | 'supportsMediaControl'>,
    action: JellyfinRemoteAction,
): string {
    const capability = remoteActionCapability(device, action)
    if (capability === 'supported') return action === 'play' ? 'Can play remotely' : 'Can open details remotely'
    if (capability === 'unknown') {
        return action === 'play' ? 'Remote playback unverified' : 'Opening details unverified'
    }
    if (!device.supportsRemoteControl) return 'Remote control is off for this device'
    if (action === 'play' && device.supportsMediaControl === false) return 'Media control is off for this device'
    return action === 'play'
        ? "This device doesn't report remote playback"
        : "This device doesn't report opening details"
}

/** Our own session: never a cast target, and never counted as a silent client. */
function isOwnSession(row: Record<string, unknown>, ownDeviceId?: string): boolean {
    const client = usableClientName(row.Client)
    if (client !== undefined && client.toLowerCase() === OWN_CLIENT) return true
    const rowDeviceId = nonEmptyString(row.DeviceId)
    return ownDeviceId !== undefined && rowDeviceId !== undefined
        && normalizeGuid(rowDeviceId) === normalizeGuid(ownDeviceId)
}

/** Describe one /Sessions row for the requested user; unaddressable rows are dropped. */
function remoteDeviceFromSession(row: unknown, userId: string, options: RemoteDeviceParseOptions = {}): JellyfinRemoteDevice | null {
    if (!isRecord(row)) return null
    const scoped = options.scoped !== false
    const now = options.now ?? Date.now()
    const ownDeviceId = options.ownDeviceId
    const sessionId = nonEmptyString(row.Id)
    if (sessionId === undefined) return null
    if (!ownsSession(row, userId, scoped)) return null
    const rowUser = nonEmptyString(row.UserId)
    const supportsRemoteControl = row.SupportsRemoteControl === true
    const supportsMediaControl = triStateFlag(row.SupportsMediaControl)
    const deviceId = nonEmptyString(row.DeviceId)
    const usableDeviceName = usableClientName(row.DeviceName)
    const usableUserName = usableClientName(row.UserName)
    const reportedClient = usableClientName(row.Client)
    // AIOMetadata reports Client 'Unknown' until capabilities post: fall back to
    // DeviceName, then UserName, then a stable label keyed by DeviceId so the
    // device does not vanish from the menu.
    const genericLabel = deviceId !== undefined ? `Jellyfin device ${deviceId.slice(0, 8)}` : 'Jellyfin device'
    if (reportedClient === undefined && usableDeviceName === undefined && usableUserName === undefined && deviceId === undefined) return null
    const client = reportedClient ?? usableDeviceName ?? usableUserName ?? genericLabel
    // Never offer this very client back to itself as a cast target.
    if (client.toLowerCase() === OWN_CLIENT) return null
    if (ownDeviceId !== undefined && deviceId !== undefined && normalizeGuid(deviceId) === normalizeGuid(ownDeviceId)) return null
    const deviceName = usableDeviceName ?? usableUserName ?? genericLabel
    const capabilities = isRecord(row.Capabilities) ? row.Capabilities : undefined
    // Real servers sometimes expose capabilities only under Capabilities; union
    // both locations and treat absence as unknown (empty), never as "none".
    const playableTypes = unionStringArrays(row.PlayableMediaTypes, capabilities?.PlayableMediaTypes)
    const commands = unionStringArrays(row.SupportedCommands, capabilities?.SupportedCommands)
    const commandSet = new Set(commands.map(command => command.toLowerCase()))
    const canVideo = playableTypes.some(type => type.toLowerCase() === 'video')
    // Facades default SupportedCommands to [] for registered devices (AIOMetadata
    // dto, AIOStreams withRemote): an empty list with an eligibility signal is
    // unknown/unverified, not supported. See remoteCapabilities for the rules.
    const actionCapabilities = remoteCapabilities({
        supportsRemoteControl: triStateFlag(row.SupportsRemoteControl),
        supportsMediaControl,
        commandSet,
        canVideo,
    })
    const canPlay = actionCapabilities.play !== 'unsupported'
    const canOpen = actionCapabilities.open !== 'unsupported'
    const nowPlaying = isRecord(row.NowPlayingItem) ? row.NowPlayingItem : null
    const isPlaying = nowPlaying !== null && nonEmptyString(nowPlaying.Id) !== undefined
    const lastPlayback = parseSessionTime(row.LastPlaybackCheckIn)
    const lastActivity = parseSessionTime(row.LastActivityDate)
    const validTimes = [lastPlayback, lastActivity].filter((t): t is number => typeof t === 'number' && Number.isFinite(t))
    const lastSeenMs = validTimes.length > 0
        ? Math.max(...validTimes)
        : (Number.isNaN(lastPlayback) || Number.isNaN(lastActivity) ? Number.NaN : undefined)
    // Paused sessions stay online on the poll itself; .NET zero-date check-ins
    // parse to undefined above, so idle live clients use LastActivityDate.
    const isPaused = isRecord(row.PlayState) && row.PlayState.IsPaused === true
    const isActive = row.IsActive === true ? true : row.IsActive === false ? false : undefined
    const online = remoteSessionOnline({
        now,
        lastSeenMs,
        isPlaying,
        isPaused,
        isActive,
        addressable: canPlay || canOpen,
    })
    const userPrimaryImageTag = rowUser && nonEmptyString(row.UserPrimaryImageTag)
    const userName = rowUser && nonEmptyString(row.UserName)
    const nowPlayingTitle = nowPlaying !== null ? nonEmptyString(nowPlaying.Name) : undefined
    const nowPlayingType = nowPlaying !== null ? nonEmptyString(nowPlaying.Type) : undefined
    const playState = isRecord(row.PlayState) ? row.PlayState : undefined
    const positionTicks = typeof playState?.PositionTicks === 'number' && Number.isFinite(playState.PositionTicks) && playState.PositionTicks >= 0 ? playState.PositionTicks : undefined
    const runtimeTicks = nowPlaying !== null && typeof nowPlaying.RunTimeTicks === 'number' && Number.isFinite(nowPlaying.RunTimeTicks) && nowPlaying.RunTimeTicks > 0 ? nowPlaying.RunTimeTicks : undefined
    const lastActivityAt = lastSeenMs !== undefined && Number.isFinite(lastSeenMs) ? lastSeenMs : undefined
    return {
        sessionId,
        ...(userPrimaryImageTag && { userPrimaryImageTag }),
        ...(userName && { userName }),
        deviceId,
        deviceName,
        client,
        userId: rowUser ?? '',
        supportsRemoteControl,
        ...(supportsMediaControl !== undefined && { supportsMediaControl }),
        playCapability: actionCapabilities.play,
        openCapability: actionCapabilities.open,
        canPlay,
        canOpen,
        isPlaying,
        isPaused: isPlaying && isPaused,
        ...(lastActivityAt !== undefined && { lastActivityAt }),
        online,
        ...(nowPlayingTitle ? { nowPlayingTitle } : {}),
        ...(nowPlayingType ? { nowPlayingType } : {}),
        ...(positionTicks !== undefined ? { positionTicks } : {}),
        ...(runtimeTicks !== undefined ? { runtimeTicks } : {}),
    }
}

/** Parse /Sessions into cast targets, dropping other users, unnamed clients and this client itself. */
export function parseRemoteDevices(rows: unknown, userId: string, options: RemoteDeviceParseOptions = {}): JellyfinRemoteDeviceRead {
    if (!Array.isArray(rows)) return { devices: [], silentClients: 0 }
    const scoped = options.scoped !== false
    let silentClients = 0
    // One physical player can hold several sessions (one per profile); show it once.
    const deviceKey = (device: JellyfinRemoteDevice): string => {
        const id = device.deviceId === undefined ? '' : normalizeGuid(device.deviceId)
        return id === '' ? `session:${device.sessionId}` : `device:${id}`
    }
    // Prefer the session that is actually playing, then the target user's own, then a playable one.
    const deviceRank = (device: JellyfinRemoteDevice): number =>
        (device.isPlaying ? 8 : 0)
        + (device.userId !== '' && normalizeGuid(device.userId) === normalizeGuid(userId) ? 4 : 0)
        + bestCapabilityWeight(device)
    const byDevice = new Map<string, JellyfinRemoteDevice>()
    for (const row of rows) {
        if (!isRecord(row)) continue
        // Ownership and own-session gates run before any counting: a row from
        // another tenant (or our own session) is never reported as a silent client.
        if (!ownsSession(row, userId, scoped)) continue
        if (isOwnSession(row, options.ownDeviceId)) continue
        const device = remoteDeviceFromSession(row, userId, options)
        if (device === null) {
            if (nonEmptyString(row.Id) !== undefined && usableClientName(row.Client) === undefined) silentClients++
            continue
        }
        const key = deviceKey(device)
        const previous = byDevice.get(key)
        if (previous === undefined || deviceRank(device) > deviceRank(previous)) byDevice.set(key, device)
    }
    return { devices: [...byDevice.values()], silentClients }
}

/**
 * Union two /Sessions reads by session id. The first listing wins for a session
 * present in both (it carries the scoped ownership view), and silent clients are
 * never double-counted across listings.
 */
export function mergeRemoteDeviceReads(primary: JellyfinRemoteDeviceRead, extra: JellyfinRemoteDeviceRead): JellyfinRemoteDeviceRead {
    const seen = new Set(primary.devices.map(device => normalizeGuid(device.sessionId)))
    const devices = [...primary.devices]
    for (const device of extra.devices) {
        const id = normalizeGuid(device.sessionId)
        if (seen.has(id)) continue
        seen.add(id)
        devices.push(device)
    }
    return { devices, silentClients: Math.max(primary.silentClients, extra.silentClients) }
}

/** One connection's online view of a remote device, before cross-connection dedupe. */
export interface RemoteDevicePairCandidate {
    /** Verified server id; shared by every user of one Jellyfin server. */
    serverId?: string
    /** Connection origin; shared by every user of one facade. */
    serverOrigin?: string
    /** Connection id, used only when neither server identity is known. */
    serverKey?: string
    /** The device's profile is this connection's own signed-in user. */
    isOwnProfile: boolean
    lastUsed: boolean
    device: JellyfinRemoteDevice
}

function remoteDeviceKey(device: JellyfinRemoteDevice): string {
    const id = device.deviceId === undefined ? '' : normalizeGuid(device.deviceId)
    return id === '' ? `session:${device.sessionId}` : `device:${id}`
}

// Match a physical player by shared serverId, or by shared origin + profile
// (handles facades that report a per-user serverId on one origin).
function serverIdentityKeys(pair: RemoteDevicePairCandidate, deviceKey: string): string[] {
    const keys: string[] = []
    const serverId = pair.serverId === undefined ? '' : normalizeGuid(pair.serverId)
    if (serverId !== '') keys.push(`sid:${serverId}|${deviceKey}`)
    const origin = pair.serverOrigin?.trim().toLowerCase() ?? ''
    const userId = normalizeGuid(pair.device.userId)
    if (origin !== '' && userId !== '') keys.push(`origin:${origin}|user:${userId}|${deviceKey}`)
    const fallback = pair.serverKey?.trim() ?? ''
    if (keys.length === 0 && fallback !== '') keys.push(`server:${fallback}|${deviceKey}`)
    return keys
}

// Precedence: own profile, remembered target, then the most capable session.
function pairRank(pair: RemoteDevicePairCandidate): number {
    return (pair.isOwnProfile ? 32 : 0)
        + (pair.lastUsed ? 16 : 0)
        + (pair.device.isPlaying ? 8 : 0)
        + bestCapabilityWeight(pair.device) * 2
}

/** Collapse the same physical player reported by several household connections, keeping the best view. */
export function dedupeRemoteDevicePairs<T extends RemoteDevicePairCandidate>(pairs: readonly T[]): T[] {
    const parent = pairs.map((_, index) => index)
    const find = (start: number): number => {
        let root = start
        while (parent[root] !== root) root = parent[root]
        let index = start
        while (parent[index] !== root) {
            const next = parent[index]
            parent[index] = root
            index = next
        }
        return root
    }
    const owner = new Map<string, number>()
    pairs.forEach((pair, index) => {
        for (const key of serverIdentityKeys(pair, remoteDeviceKey(pair.device))) {
            const seen = owner.get(key)
            if (seen === undefined) {
                owner.set(key, index)
                continue
            }
            const left = find(index)
            const right = find(seen)
            if (left !== right) parent[left] = right
        }
    })
    const winners = new Map<number, number>()
    pairs.forEach((pair, index) => {
        const root = find(index)
        const current = winners.get(root)
        if (current === undefined || pairRank(pair) > pairRank(pairs[current])) winners.set(root, index)
    })
    const kept = new Set(winners.values())
    return pairs.filter((_, index) => kept.has(index))
}

interface LastUsedDeviceHint {
    deviceId?: string
    deviceName?: string
    userId?: string
}

/** Last-used device first, then a playing session, then playable, then by name. */
export function sortRemoteDevices<T extends JellyfinRemoteDevice>(
    devices: readonly T[],
    lastUsed?: LastUsedDeviceHint,
): T[] {
    const rank = (device: JellyfinRemoteDevice): number => {
        if (lastUsed !== undefined) {
            const hintUserId = lastUsed.userId?.trim() ?? ''
            const userMatches = hintUserId === '' || (typeof device.userId === 'string' && device.userId.trim() !== '' && normalizeGuid(device.userId) === normalizeGuid(hintUserId))
            if (userMatches && lastUsed.deviceId !== undefined) {
                const hintId = normalizeGuid(lastUsed.deviceId)
                const deviceId = typeof device.deviceId === 'string' ? normalizeGuid(device.deviceId) : ''
                if (hintId !== '' && deviceId !== '' && hintId === deviceId) return 0
            } else if (userMatches && lastUsed.deviceId === undefined && lastUsed.deviceName === device.deviceName) return 0
        }
        if (device.isPlaying) return 1
        const weight = bestCapabilityWeight(device)
        if (weight === 2) return 2
        if (weight === 1) return 3
        return 4
    }
    return [...devices].sort((a, b) =>
        rank(a) - rank(b)
        || a.deviceName.localeCompare(b.deviceName)
        || a.sessionId.localeCompare(b.sessionId))
}

/** Item id equality that tolerates GUID shape differences but keeps arbitrary ids exact. */
export function sameRemoteItemId(a: string, b: string): boolean {
    if (a === b) return true
    if (!looksLikeJellyfinItemId(a) || !looksLikeJellyfinItemId(b)) return false
    return normalizeGuid(a) === normalizeGuid(b)
}

/** True when a now-playing row is the item we just told the session to play. */
export function nowPlayingMatches(
    nowPlaying: Pick<JellyfinNowPlayingItem, 'Id' | 'SeriesId'> | null | undefined,
    expectedItemId: string,
    expectedItemType: string,
): boolean {
    if (!nowPlaying) return false
    if (typeof nowPlaying.Id === 'string' && sameRemoteItemId(nowPlaying.Id, expectedItemId)) return true
    // A series PlayNow can start an episode: the series identity stays on SeriesId.
    return expectedItemType === 'Series'
        && typeof nowPlaying.SeriesId === 'string'
        && sameRemoteItemId(nowPlaying.SeriesId, expectedItemId)
}

export const REMOTE_START_INITIAL_DELAY_MS = 500
export const REMOTE_START_INTERVAL_MS = 1000
export const REMOTE_START_TIMEOUT_MS = 8000

export interface RemoteStartPollOptions {
    timeoutMs?: number
    intervalMs?: number
    initialDelayMs?: number
    now?: () => number
    /** Test seam; defaults to an abortable timer. */
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve()
    return new Promise(resolve => {
        const finish = () => {
            clearTimeout(timer)
            signal.removeEventListener('abort', finish)
            resolve()
        }
        const timer = setTimeout(finish, ms)
        signal.addEventListener('abort', finish, { once: true })
    })
}

/**
 * Poll one session after a PlayNow until it reports the sent item, the deadline
 * passes or the send is aborted. False means the start is unconfirmed, never
 * that it definitely failed: the caller decides how honest to be about it.
 */
export async function waitForRemoteStart(
    readNowPlaying: (signal: AbortSignal) => Promise<Pick<JellyfinNowPlayingItem, 'Id' | 'SeriesId'> | null>,
    expected: { itemId: string; itemType: string },
    signal: AbortSignal,
    options: RemoteStartPollOptions = {},
): Promise<boolean> {
    // Junk timings fall back to the defaults instead of busy-polling on NaN.
    const positiveOr = (value: number | undefined, fallback: number): number =>
        typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
    const nonNegativeOr = (value: number | undefined, fallback: number): number =>
        typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
    const timeoutMs = positiveOr(options.timeoutMs, REMOTE_START_TIMEOUT_MS)
    const intervalMs = positiveOr(options.intervalMs, REMOTE_START_INTERVAL_MS)
    const initialDelayMs = nonNegativeOr(options.initialDelayMs, REMOTE_START_INITIAL_DELAY_MS)
    const now = options.now ?? Date.now
    const sleep = options.sleep ?? abortableSleep
    const deadline = now() + timeoutMs
    if (initialDelayMs > 0 && !signal.aborted) {
        await sleep(Math.max(0, Math.min(initialDelayMs, Math.max(0, deadline - now()))), signal)
    }
    while (!signal.aborted) {
        const nowPlaying = await readNowPlaying(signal)
        if (nowPlayingMatches(nowPlaying, expected.itemId, expected.itemType)) return true
        const remaining = deadline - now()
        if (remaining <= 0) return false
        await sleep(Math.max(0, Math.min(intervalMs, remaining)), signal)
    }
    return false
}

export type RemoteDeviceIconKind = 'tv' | 'phone' | 'desktop' | 'browser'

/** Coarse device class from the client and device names reported by Jellyfin. */
export function remoteDeviceIconKind(device: Pick<JellyfinRemoteDevice, 'client' | 'deviceName'>): RemoteDeviceIconKind {
    const text = `${device.client} ${device.deviceName}`.toLowerCase()
    if (/(tv|television|roku|fire ?tv|apple ?tv|android ?tv|shield|bravia|webos|tizen|playstation|xbox|console)/.test(text)) return 'tv'
    if (/(iphone|ipad|ipod|android|phone|mobile|findroid|swiftfin)/.test(text)) return 'phone'
    if (/(mac|windows|linux|desktop|laptop|pc|kodi|vlc|infuse|mpv|chromecast)/.test(text)) return 'desktop'
    if (/\bodin\b/.test(text)) return 'tv'
    return 'browser'
}

/** Jellyfin item type used by the remote-control payloads. */
export function remoteItemType(type: string): string {
    if (type === 'movie') return 'Movie'
    if (type === 'episode') return 'Episode'
    return 'Series'
}

// Episode indexes override a series row type so resolution targets the episode, not the pilot.
export function effectivePlayType(type: string, episode: number | undefined): string {
    return episode !== undefined ? 'episode' : type
}

interface ParsedPlayItemId {
    imdbId?: string
    tmdbId?: string
    tvdbId?: string
    season?: number
    episode?: number
}

/** Split an item id like `tt1234567:1:14`, `tmdb:1234:1:14` or `kitsu:999:1:4` into its provider base and episode indexes. */
export function parsePlayItemId(itemId: string): ParsedPlayItemId {
    const segments = itemId.split(':')
    const base = segments[0] ?? ''
    // Season 0 holds specials; an episode is always 1-based.
    const seasonIndex = (value: string | undefined): number | undefined => {
        if (value === undefined || !/^\d+$/.test(value)) return undefined
        const parsed = Number(value)
        return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined
    }
    const episodeIndex = (value: string | undefined): number | undefined => {
        if (value === undefined || !/^\d+$/.test(value)) return undefined
        const parsed = Number(value)
        return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined
    }
    // The trailing pair is a season/episode suffix only when both are valid.
    const suffix = (parts: string[]): { season?: number; episode?: number } => {
        if (parts.length < 2) return {}
        const season = seasonIndex(parts[parts.length - 2])
        const episode = episodeIndex(parts[parts.length - 1])
        return season === undefined || episode === undefined ? {} : { season, episode }
    }
    if (/^tt\d{5,}$/i.test(base)) return { imdbId: base, ...suffix(segments.slice(1)) }
    if (base.toLowerCase() === 'tmdb' && /^\d+$/.test(segments[1] ?? '')) {
        return { tmdbId: segments[1], ...suffix(segments.slice(2)) }
    }
    if (base.toLowerCase() === 'tvdb' && /^\d+$/.test(segments[1] ?? '')) {
        return { tvdbId: segments[1], ...suffix(segments.slice(2)) }
    }
    // Other providers (`kitsu:999:1:4`): never read the id segment as a season.
    return segments.length >= 4 ? suffix(segments) : {}
}

/** Provider values in the `imdb.tt…` / `tmdb.…` / `tvdb.…` form Jellyfin understands. */
export function remoteProviderValues(item: JellyfinRemotePlayItem): string[] {
    const values: string[] = []
    if (item.imdbId && /^tt\d{5,}$/i.test(item.imdbId)) values.push(`imdb.${item.imdbId.toLowerCase()}`)
    if (typeof item.tmdbId === 'number' && Number.isInteger(item.tmdbId) && item.tmdbId > 0) values.push(`tmdb.${item.tmdbId}`)
    if (typeof item.tvdbId === 'string' && /^\d+$/.test(item.tvdbId)) values.push(`tvdb.${item.tvdbId}`)
    return values
}

function itemProviderValues(item: JellyfinItem): Set<string> {
    const out = new Set<string>()
    if (!isRecord(item.ProviderIds)) return out
    for (const [key, value] of Object.entries(item.ProviderIds)) {
        if (typeof value === 'string' && value !== '') out.add(`${key.toLowerCase()}.${value.toLowerCase()}`)
    }
    return out
}

function carriesWantedProvider(item: JellyfinItem, wanted: readonly string[]): boolean {
    const values = itemProviderValues(item)
    return wanted.some(value => values.has(value))
}

function normalizeTitle(value: string | undefined): string {
    return (value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
}

/** 0..1 token overlap of normalized titles; an exact title scores 1. */
function titleSimilarity(a: string | undefined, b: string | undefined): number {
    const left = normalizeTitle(a)
    const right = normalizeTitle(b)
    if (left === '' || right === '') return 0
    if (left === right) return 1
    const leftTokens = new Set(left.split(' '))
    const rightTokens = new Set(right.split(' '))
    let shared = 0
    for (const token of leftTokens) if (rightTokens.has(token)) shared++
    return shared / Math.max(leftTokens.size, rightTokens.size)
}

/** Pick the movie or series carrying the requested provider id, preferring IMDb, then TMDB, then TVDB, and the closest title. */
export function pickProviderMatch(items: readonly JellyfinItem[], item: JellyfinRemotePlayItem): JellyfinItem | null {
    const wanted = remoteProviderValues(item)
    if (wanted.length === 0) return null
    const type = remoteItemType(item.type)
    const candidates = items.filter(row => row.Type === type && carriesWantedProvider(row, wanted))
    if (candidates.length === 0) return null
    const weight = (value: string): number => value.startsWith('imdb.') ? 3 : value.startsWith('tmdb.') ? 2 : 1
    const score = (row: JellyfinItem): number => {
        const values = itemProviderValues(row)
        const providerScore = Math.max(0, ...wanted.filter(value => values.has(value)).map(weight))
        return providerScore + titleSimilarity(item.name, row.Name)
    }
    return [...candidates].sort((a, b) =>
        score(b) - score(a)
        || (a.Name ?? '').localeCompare(b.Name ?? '')
        || a.Id.localeCompare(b.Id))[0]
}

export function isExactEpisode(row: JellyfinItem, item: JellyfinRemotePlayItem): boolean {
    return row.Type === 'Episode' && typeof item.season === 'number' && typeof item.episode === 'number'
        && row.ParentIndexNumber === item.season && row.IndexNumber === item.episode
}

/** Pick the requested episode, refusing to guess when indexes do not match. */
export function pickEpisodeMatch(items: readonly JellyfinItem[], item: JellyfinRemotePlayItem): JellyfinItem | null {
    if (typeof item.season === 'number' && typeof item.episode === 'number') {
        return items.find(row => isExactEpisode(row, item)) ?? null
    }
    const episodes = items.filter(row => row.Type === 'Episode')
    return episodes.length === 1 ? episodes[0] : null
}

// JSON may legally carry a lone surrogate; encodeURIComponent throws on one. Replace it with
// U+FFFD instead of failing the whole command.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g

function toWellFormed(value: string): string {
    const s = String(value)
    const native = (s as { toWellFormed?: () => string }).toWellFormed
    return typeof native === 'function' ? native.call(s) : s.replace(LONE_SURROGATE, '\uFFFD')
}

/** Exact remote-control URL for one command. */
export function buildRemoteCommandPath(command: JellyfinRemoteCommand): string {
    const encode = (value: string) => encodeURIComponent(toWellFormed(value))
    const session = encode(command.sessionId)
    if (command.mode === 'play') {
        const resume = command.startPositionTicks
        const resumeParam = typeof resume === 'number' && Number.isFinite(resume) && resume > 0 ? `&StartPositionTicks=${Math.floor(resume)}` : ''
        return `/Sessions/${session}/Playing?PlayCommand=PlayNow&ItemIds=${encode(command.itemId)}${resumeParam}`
    }
    return `/Sessions/${session}/Viewing?ItemType=${encode(command.itemType)}&ItemId=${encode(command.itemId)}&ItemName=${encode(command.itemName)}`
}

/**
 * Web fallback for a server's item detail page, or null when the server URL is
 * not a plain http(s) origin (no credentials) or the id cannot be encoded.
 */
export function jellyfinWebDetailUrl(serverUrl: string, itemId: string): string | null {
    let base: URL
    try {
        base = new URL(serverUrl.trim())
    } catch {
        return null
    }
    if (base.protocol !== 'http:' && base.protocol !== 'https:') return null
    if (!base.hostname || base.username || base.password) return null
    // A lone surrogate makes encodeURIComponent throw and cannot round-trip
    // through a URL query, so fail closed instead of emitting a mangled id.
    if (toWellFormed(itemId) !== itemId) return null
    const path = base.pathname.replace(/\/+$/, '')
    return `${base.protocol}//${base.host}${path}/web/#/details?id=${encodeURIComponent(itemId)}`
}

/** A 32-hex or dashed GUID is already a Jellyfin native item id. */
export function looksLikeJellyfinItemId(value: string): boolean {
    return /^[0-9a-f]{32}$/i.test(value) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
}

/** Native item id carried by an activity id for its own source connection: a bare GUID or `jellyfin:<connectionId>:<native>`. */
export function sourceNativeItemId(itemId: string, sourceConnectionId?: string): string | null {
    if (looksLikeJellyfinItemId(itemId)) return itemId
    const prefix = 'jellyfin:'
    if (!itemId.startsWith(prefix) || !sourceConnectionId) return null
    const rest = itemId.slice(prefix.length)
    const separator = rest.indexOf(':')
    if (separator < 0) return rest || null
    return rest.slice(0, separator) === sourceConnectionId ? rest.slice(separator + 1) || null : null
}
