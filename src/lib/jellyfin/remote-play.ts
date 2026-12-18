// Pure Jellyfin remote-control helpers: session capabilities, device ordering,
// provider matching and exact command URLs, free of transport.

import type {
    JellyfinItem,
    JellyfinRemoteCommand,
    JellyfinRemoteDevice,
    JellyfinRemoteDeviceRead,
    JellyfinRemotePlayItem,
} from './types.ts'
import { liveObservationFresh } from './now-status.ts'

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringArray(value: unknown): string[] {
    if (!Array.isArray(value)) return []
    return value.filter((entry): entry is string => typeof entry === 'string' && entry !== '')
}

function nonEmptyString(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function parseSessionTime(value: unknown): number | undefined {
    const raw = nonEmptyString(value)
    if (raw === undefined) return undefined
    const parsed = Date.parse(raw)
    if (Number.isNaN(parsed)) return Number.NaN
    return parsed > 0 ? parsed : undefined
}

const UNKNOWN_CLIENTS = new Set(['', 'unknown'])

/** A client name that carries no identity is not a cast target. */
export function usableClientName(value: unknown): string | undefined {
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

export interface RemoteDeviceParseOptions {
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

/** Our own session: never a cast target, and never counted as a silent client. */
function isOwnSession(row: Record<string, unknown>, ownDeviceId?: string): boolean {
    const client = usableClientName(row.Client)
    if (client !== undefined && client.toLowerCase() === OWN_CLIENT) return true
    const rowDeviceId = nonEmptyString(row.DeviceId)
    return ownDeviceId !== undefined && rowDeviceId !== undefined
        && normalizeGuid(rowDeviceId) === normalizeGuid(ownDeviceId)
}

/** Describe one /Sessions row for the requested user; unaddressable rows are dropped. */
export function remoteDeviceFromSession(row: unknown, userId: string, options: RemoteDeviceParseOptions = {}): JellyfinRemoteDevice | null {
    if (!isRecord(row)) return null
    const scoped = options.scoped !== false
    const now = options.now ?? Date.now()
    const ownDeviceId = options.ownDeviceId
    const sessionId = nonEmptyString(row.Id)
    if (sessionId === undefined) return null
    if (!ownsSession(row, userId, scoped)) return null
    const targetUser = userId.trim()
    const rowUser = nonEmptyString(row.UserId)
    const supportsRemoteControl = row.SupportsRemoteControl === true
    const deviceNameRaw = nonEmptyString(row.DeviceName)
    const usableDeviceName = usableClientName(deviceNameRaw)
    let client = usableClientName(row.Client)
    if (client === undefined) {
        // AIOMetadata reports Client 'Unknown' until capabilities are posted.
        if (!supportsRemoteControl) return null
        client = usableDeviceName ?? 'Jellyfin Client'
    }
    const deviceId = nonEmptyString(row.DeviceId)
    // Never offer this very client back to itself as a cast target.
    if (client.toLowerCase() === OWN_CLIENT) return null
    if (ownDeviceId !== undefined && deviceId !== undefined && normalizeGuid(deviceId) === normalizeGuid(ownDeviceId)) return null
    const deviceName = usableDeviceName ?? client
    const playableTypes = stringArray(row.PlayableMediaTypes)
    const commands = stringArray(row.SupportedCommands)
    const commandSet = new Set(commands.map(command => command.toLowerCase()))
    const canVideo = playableTypes.some(type => type.toLowerCase() === 'video')
    // Facades default SupportedCommands to [] for registered devices (AIOMetadata
    // dto, AIOStreams withRemote), so an empty list with Video playable still plays.
    const canPlay = supportsRemoteControl && (
        commandSet.has('play')
        || (row.SupportsMediaControl === true && canVideo)
        || (canVideo && commands.length === 0)
    )
    const canOpen = supportsRemoteControl && (
        commandSet.has('displaycontent')
        || (commands.length === 0 && (row.SupportsMediaControl === true || canVideo))
    )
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
    const online = liveObservationFresh(now, lastSeenMs, isPaused, now)
    const userPrimaryImageTag = rowUser && nonEmptyString(row.UserPrimaryImageTag)
    const userName = rowUser && nonEmptyString(row.UserName)
    return {
        sessionId,
        ...(userPrimaryImageTag && { userPrimaryImageTag }),
        ...(userName && { userName }),
        deviceId,
        deviceName,
        client,
        userId: rowUser ?? targetUser,
        supportsRemoteControl,
        canPlay,
        canOpen,
        isPlaying,
        isPaused: isPlaying && isPaused,
        online,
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
        (device.isPlaying ? 4 : 0)
        + (normalizeGuid(device.userId) === normalizeGuid(userId) ? 2 : 0)
        + (device.canPlay ? 1 : 0)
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

export interface LastUsedDeviceHint {
    deviceId?: string
    deviceName?: string
}

/** Last-used device first, then a playing session, then playable, then by name. */
export function sortRemoteDevices<T extends JellyfinRemoteDevice>(
    devices: readonly T[],
    lastUsed?: LastUsedDeviceHint,
): T[] {
    const rank = (device: JellyfinRemoteDevice): number => {
        if (lastUsed !== undefined) {
            if (lastUsed.deviceId !== undefined && device.deviceId === lastUsed.deviceId) return 0
            if (lastUsed.deviceId === undefined && lastUsed.deviceName === device.deviceName) return 0
        }
        if (device.isPlaying) return 1
        if (device.canPlay) return 2
        return 3
    }
    return [...devices].sort((a, b) =>
        rank(a) - rank(b)
        || a.deviceName.localeCompare(b.deviceName)
        || a.sessionId.localeCompare(b.sessionId))
}

export type RemoteDeviceIconKind = 'tv' | 'phone' | 'desktop' | 'browser'

/** Coarse device class from the client and device names reported by Jellyfin. */
export function remoteDeviceIconKind(device: Pick<JellyfinRemoteDevice, 'client' | 'deviceName'>): RemoteDeviceIconKind {
    const text = `${device.client} ${device.deviceName}`.toLowerCase()
    if (/(tv|television|roku|fire ?tv|apple ?tv|android ?tv|shield|bravia|webos|tizen|playstation|xbox|console|\bodin\b)/.test(text)) return 'tv'
    if (/(iphone|ipad|ipod|android|phone|mobile|findroid|swiftfin)/.test(text)) return 'phone'
    if (/(mac|windows|linux|desktop|laptop|pc|kodi|vlc|infuse|mpv|chromecast)/.test(text)) return 'desktop'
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

export interface ParsedPlayItemId {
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

/** Exact remote-control URL for one command. */
export function buildRemoteCommandPath(command: JellyfinRemoteCommand): string {
    const session = encodeURIComponent(command.sessionId)
    if (command.mode === 'play') {
        const resume = command.startPositionTicks
        const resumeParam = typeof resume === 'number' && Number.isFinite(resume) && resume > 0 ? `&StartPositionTicks=${Math.floor(resume)}` : ''
        return `/Sessions/${session}/Playing?PlayCommand=PlayNow&ItemIds=${encodeURIComponent(command.itemId)}${resumeParam}`
    }
    return `/Sessions/${session}/Viewing?ItemType=${encodeURIComponent(command.itemType)}&ItemId=${encodeURIComponent(command.itemId)}&ItemName=${encodeURIComponent(command.itemName)}`
}

/** Web fallback for a server's item detail page. */
export function jellyfinWebDetailUrl(serverUrl: string, itemId: string): string {
    return `${serverUrl.replace(/\/+$/, '')}/web/#/details?id=${encodeURIComponent(itemId)}`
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
