// Launch targets for the universal play control: app deep links, Jellyfin web
// fallback and the remembered last-used target. Nothing here pretends to cast.

import type { Account } from '../types/account.ts'
import type { Connection } from '../types/connection.ts'
import type { JellyfinRemoteDevice } from './jellyfin/types.ts'
import { jellyfinWebDetailUrl, looksLikeJellyfinItemId, normalizeGuid, parsePlayItemId } from './jellyfin/remote-play.ts'
import { supportsLiveSessions } from '../components/providers/connection-state.ts'

export type RememberedPlayTarget =
    | { kind: 'jellyfin'; connectionId: string; deviceId?: string; userId?: string; deviceName: string; client: string; mode: 'play' | 'open' }
    | { kind: 'stremio' }
    | { kind: 'stremio-web' }
    | { kind: 'nuvio' }

export const REMEMBERED_PLAY_TARGET_KEY = 'aiomanager.playTarget.v1'

interface PlayStorage {
    getItem(key: string): string | null
    setItem(key: string, value: string): void
    removeItem(key: string): void
}

function defaultStorage(): PlayStorage | null {
    try {
        return typeof window === 'undefined' ? null : window.localStorage
    } catch {
        return null
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Validate a stored target; malformed or stale shapes are simply forgotten. */
function parseRememberedTarget(raw: string | null | undefined): RememberedPlayTarget | null {
    if (!raw) return null
    let value: unknown
    try {
        value = JSON.parse(raw)
    } catch {
        return null
    }
    if (!isRecord(value)) return null
    if (value.kind === 'stremio' || value.kind === 'stremio-web' || value.kind === 'nuvio') return { kind: value.kind }
    if (value.kind !== 'jellyfin') return null
    if (typeof value.connectionId !== 'string' || value.connectionId === '') return null
    if (typeof value.deviceName !== 'string' || value.deviceName === '') return null
    return {
        kind: 'jellyfin',
        connectionId: value.connectionId,
        deviceId: typeof value.deviceId === 'string' && value.deviceId !== '' ? value.deviceId : undefined,
        userId: typeof value.userId === 'string' && value.userId.trim() !== '' ? value.userId.trim() : undefined,
        deviceName: value.deviceName,
        client: typeof value.client === 'string' ? value.client : '',
        mode: value.mode === 'open' ? 'open' : 'play',
    }
}

export function loadRememberedTarget(storage: PlayStorage | null = defaultStorage()): RememberedPlayTarget | null {
    if (storage === null) return null
    try {
        return parseRememberedTarget(storage.getItem(REMEMBERED_PLAY_TARGET_KEY))
    } catch {
        return null
    }
}

type RememberedListener = (target: RememberedPlayTarget | null) => void
const rememberedListeners = new Set<RememberedListener>()

/** Keeps every mounted play control in sync when one of them remembers a target. */
export function subscribeRememberedTarget(listener: RememberedListener): () => void {
    rememberedListeners.add(listener)
    return () => { rememberedListeners.delete(listener) }
}

function broadcastRemembered(target: RememberedPlayTarget | null): void {
    for (const listener of rememberedListeners) listener(target)
}

export function saveRememberedTarget(target: RememberedPlayTarget, storage: PlayStorage | null = defaultStorage()): void {
    if (storage !== null) {
        try {
            storage.setItem(REMEMBERED_PLAY_TARGET_KEY, JSON.stringify(target))
        } catch {
            // A full or disabled store only loses the convenience default.
        }
    }
    broadcastRemembered(target)
}

/** App deep links only accept ids those apps know; a Jellyfin GUID or a bare number is never one. */
export function isAppDeepLinkId(id: string): boolean {
    const value = id.trim()
    if (value === '' || looksLikeJellyfinItemId(value)) return false
    // IMDb ids with an optional season:episode suffix.
    if (/^tt\d{5,}(:\d+:\d+)?$/i.test(value)) return true
    // Provider-prefixed ids (tmdb:1234, kitsu:999:1:4, ...) but never a bare number.
    return /^(imdb|tmdb|tvdb|kitsu|mal|anilist|anidb)[:.]\w+(:\d+:\d+)*$/i.test(value)
}

/** The remembered Jellyfin device when it is still connected, otherwise null. */
export function findRememberedDevice(
    target: RememberedPlayTarget | null,
    devices: readonly JellyfinRemoteDevice[],
): JellyfinRemoteDevice | null {
    if (target === null || target.kind !== 'jellyfin') return null
    const targetUserId = target.userId?.trim() ?? ''
    const candidates = targetUserId === ''
        ? devices
        : devices.filter(device => typeof device.userId === 'string' && device.userId.trim() !== '' && normalizeGuid(device.userId) === normalizeGuid(targetUserId))
    const byId = target.deviceId === undefined ? undefined : candidates.find(device => {
        const deviceId = typeof device.deviceId === 'string' ? normalizeGuid(device.deviceId) : ''
        const wantedId = normalizeGuid(target.deviceId ?? '')
        return wantedId !== '' && deviceId !== '' && deviceId === wantedId
    })
    return byId ?? candidates.find(device => device.deviceName === target.deviceName && device.client === target.client) ?? null
}

/** Play menu label: own profile gets `Account · Server`; another profile on the device replaces the account name. */
export function formatPlayTargetLabel(input: {
    accountName: string
    serverName: string
    isOwnProfile: boolean
    deviceUserName?: string
    hasDevice: boolean
}): string {
    if (!input.hasDevice || input.isOwnProfile) {
        return input.accountName === input.serverName ? input.accountName : `${input.accountName} · ${input.serverName}`
    }
    const sessionName = input.deviceUserName?.trim() || 'Other profile'
    return sessionName === input.serverName ? sessionName : `${sessionName} · ${input.serverName}`
}

/** Base show id and full episode id for `tt10986410:3:1` / `tmdb:1234:1:2` style ids. */
export function splitEpisodeId(id: string): { showId: string; episodeId?: string } {
    const value = id.trim()
    if (value === '') return { showId: value }
    const parsed = parsePlayItemId(value)
    if (parsed.season !== undefined && parsed.episode !== undefined) {
        const segments = value.split(':')
        return { showId: segments.slice(0, -2).join(':'), episodeId: value }
    }
    // Episode 0 is never valid (`tt1234567:1:0`): degrade to the show id
    // instead of carrying the bogus suffix as a show id. Season 0 (`:0:1`,
    // specials) stays a real episode above.
    const ep0 = /^(.*):\d+:0$/.exec(value)
    if (ep0 && isAppDeepLinkId(ep0[1])) return { showId: ep0[1] }
    return { showId: value }
}

/** Single shared app-link type normalizer; null means the type is not playable in any app. */
export function normalizePlayType(type: string): 'movie' | 'series' | null {
    const normalized = type.trim().toLowerCase()
    if (normalized === 'movie') return 'movie'
    if (normalized === 'series' || normalized === 'episode' || normalized === 'anime' || normalized === 'tv') return 'series'
    return null
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g

// Encode one Stremio path segment so `?`, `#`, `/`, `\` and control characters
// cannot inject a query, fragment or host. `:` stays literal because Stremio's
// provider ids (`tmdb:123`) and episode suffixes (`tt1:2:3`) use it.
function stremioSegment(value: string): string {
    const s = String(value)
    const native = (s as { toWellFormed?: () => string }).toWellFormed
    const wellFormed = typeof native === 'function' ? native.call(s) : s.replace(LONE_SURROGATE, '\uFFFD')
    return encodeURIComponent(wellFormed).replace(/%3A/gi, ':')
}

function appLinkParts(type: string, id: string): { normalizedType: 'movie' | 'series'; showId: string; episodeId?: string } | null {
    const normalizedType = normalizePlayType(type)
    if (normalizedType === null || !isAppDeepLinkId(id)) return null
    const { showId, episodeId } = splitEpisodeId(id)
    if (!isAppDeepLinkId(showId)) return null
    return { normalizedType, showId, episodeId }
}

/** Stremio app deep link; episodes carry showId/videoId so the app opens the episode. Null for non-app ids/types. */
export function stremioAppLink(type: string, id: string): string | null {
    const parts = appLinkParts(type, id)
    if (parts === null) return null
    const normalizedType = stremioSegment(parts.normalizedType)
    return parts.episodeId === undefined
        ? `stremio:///detail/${normalizedType}/${stremioSegment(parts.showId)}`
        : `stremio:///detail/${normalizedType}/${stremioSegment(parts.showId)}/${stremioSegment(parts.episodeId)}`
}

/** Stremio Web detail URL, opened in a browser tab when no app handler exists. Null for non-app ids/types. */
export function stremioWebLink(type: string, id: string): string | null {
    const parts = appLinkParts(type, id)
    if (parts === null) return null
    const normalizedType = stremioSegment(parts.normalizedType)
    return parts.episodeId === undefined
        ? `https://web.stremio.com/#/detail/${normalizedType}/${stremioSegment(parts.showId)}`
        : `https://web.stremio.com/#/detail/${normalizedType}/${stremioSegment(parts.showId)}/${stremioSegment(parts.episodeId)}`
}

/** Opens Stremio Web; false when there is no link or the popup was blocked. */
export function openStremioWebDetail(type: string, id: string): boolean {
    const link = stremioWebLink(type, id)
    if (link === null) return false
    const opened = window.open(link, '_blank', 'noopener,noreferrer')
    return opened !== null && opened.closed !== true
}

/** Nuvio only understands the two media types its bridge accepts; anything else has no link. */
function nuvioType(type: string): 'movie' | 'series' | null {
    return normalizePlayType(type)
}

// Canonical Nuvio id: trimmed, `imdb:` prefix and episode suffix stripped,
// then validated by the same rules as every other app link.
function nuvioId(id: string): string | null {
    let value = id.trim()
    if (value === '') return null
    if (/^imdb:/i.test(value)) {
        // The whole remainder must be a full IMDb id with an optional season:episode suffix.
        const imdb = /^imdb:(tt\d+)(?::\d+:\d+)?$/i.exec(value)
        if (!imdb) return null
        value = imdb[1]
    }
    const { showId } = splitEpisodeId(value)
    return isAppDeepLinkId(showId) ? showId : null
}

// Nuvio's bridge parses nuvio://meta?type=&id=; type must be movie or series
// (episodes open the show), and null means the link cannot be expressed.
export function nuvioDetailLink(type: string, id: string): string | null {
    const normalizedType = nuvioType(type)
    if (normalizedType === null) return null
    const normalizedId = nuvioId(id)
    if (normalizedId === null) return null
    return `nuvio://meta?type=${encodeURIComponent(normalizedType)}&id=${encodeURIComponent(normalizedId)}`
}

/**
 * Local Nuvio app deep link. It never claims to control another device, and
 * does nothing without a valid link (returns false so callers can surface an
 * error instead of silently closing). When a valid link was attempted but no
 * app claimed it (no blur/visibility change), falls back to Stremio Web like
 * the Stremio app path instead of stranding the user on an invalid scheme.
 */
export function openNuvioDetail(type: string, id: string): boolean {
    const link = nuvioDetailLink(type, id)
    if (link === null) return false
    const webLink = stremioWebLink(type, id)
    const isMobile = typeof navigator !== 'undefined' && /iPhone|iPad|iPod|Android/i.test(navigator.userAgent)
    let leftPage = false
    const onBlur = () => { leftPage = true }
    const onVisibility = () => {
        if (document.visibilityState !== 'hidden') return
        leftPage = true
        cleanup()
    }
    const cleanup = () => {
        window.removeEventListener('blur', onBlur)
        document.removeEventListener('visibilitychange', onVisibility)
    }
    window.addEventListener('blur', onBlur)
    document.addEventListener('visibilitychange', onVisibility)
    window.location.href = link
    if (webLink !== null) {
        const timer = setTimeout(() => {
            cleanup()
            if (leftPage) return
            if (isMobile) window.location.href = webLink
            else window.open(webLink, '_blank', 'noopener,noreferrer')
        }, isMobile ? 1200 : 500)
        ;(timer as unknown as { unref?: () => void }).unref?.()
    }
    return true
}

/**
 * Point a tab at a server's item page. Pass the window opened during the tap:
 * iOS only allows window.open inside the gesture, so the caller opens it first
 * and this navigates it once the item id is known. Returns false when there is
 * no usable tab (popup blocked) or no usable URL.
 */
export function openJellyfinWebDetail(serverUrl: string, itemId: string, tab?: Window | null): boolean {
    const url = jellyfinWebDetailUrl(serverUrl, itemId)
    if (url === null) return false
    const target = tab === undefined ? window.open('', '_blank') : tab
    if (target === null || target.closed) return false
    // Same isolation as the old noopener argument, without losing the handle at open time.
    target.opener = null
    target.location.href = url
    return true
}

interface PlayPlatforms {
    stremio: boolean
    nuvio: boolean
    jellyfin: Array<{ accountId: string; connection: Connection }>
}

/** Which play targets the signed-in accounts actually have enabled. */
export function collectPlayPlatforms(accounts: readonly Account[]): PlayPlatforms {
    const seen = new Set<string>()
    const jellyfin: PlayPlatforms['jellyfin'] = []
    let stremio = false
    let nuvio = false
    for (const account of accounts) {
        for (const connection of account.connections ?? []) {
            if (!connection.enabled) continue
            if (connection.platform === 'jellyfin') {
                if (seen.has(connection.id)) continue
                // Every product serves live sessions now; a failed /Sessions poll
                // degrades to an inline error, never a hidden device list.
                if (!supportsLiveSessions(connection)) continue
                seen.add(connection.id)
                jellyfin.push({ accountId: account.id, connection })
            } else if (connection.platform === 'stremio') {
                stremio = true
            } else if (connection.platform === 'nuvio') {
                nuvio = true
            }
        }
    }
    return { stremio, nuvio, jellyfin }
}
