// Launch targets for the universal play control: app deep links, Jellyfin web
// fallback and the remembered last-used target. Nothing here pretends to cast.

import type { Account } from '../types/account.ts'
import type { Connection } from '../types/connection.ts'
import type { JellyfinRemoteDevice } from './jellyfin/types.ts'
import { jellyfinWebDetailUrl, looksLikeJellyfinItemId } from './jellyfin/remote-play.ts'
import { supportsLiveSessions } from '../components/providers/connection-state.ts'

export type RememberedPlayTarget =
    | { kind: 'jellyfin'; connectionId: string; deviceId?: string; deviceName: string; client: string; mode: 'play' | 'open' }
    | { kind: 'stremio' }
    | { kind: 'nuvio' }

export const REMEMBERED_PLAY_TARGET_KEY = 'aiomanager.playTarget.v1'

export interface PlayStorage {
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
export function parseRememberedTarget(raw: string | null | undefined): RememberedPlayTarget | null {
    if (!raw) return null
    let value: unknown
    try {
        value = JSON.parse(raw)
    } catch {
        return null
    }
    if (!isRecord(value)) return null
    if (value.kind === 'stremio' || value.kind === 'nuvio') return { kind: value.kind }
    if (value.kind !== 'jellyfin') return null
    if (typeof value.connectionId !== 'string' || value.connectionId === '') return null
    if (typeof value.deviceName !== 'string' || value.deviceName === '') return null
    return {
        kind: 'jellyfin',
        connectionId: value.connectionId,
        deviceId: typeof value.deviceId === 'string' && value.deviceId !== '' ? value.deviceId : undefined,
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
    const byId = target.deviceId === undefined ? undefined : devices.find(device => device.deviceId === target.deviceId)
    return byId ?? devices.find(device => device.deviceName === target.deviceName && device.client === target.client) ?? null
}

export function nuvioDetailLink(type: string, id: string): string {
    const normalizedType = type === 'anime' ? 'series' : type
    return `nuvio://detail/${encodeURIComponent(normalizedType)}/${encodeURIComponent(id)}`
}

/** Local Nuvio app deep link. It never claims to control another device. */
export function openNuvioDetail(type: string, id: string): void {
    window.location.href = nuvioDetailLink(type, id)
}

export function openJellyfinWebDetail(serverUrl: string, itemId: string): void {
    window.open(jellyfinWebDetailUrl(serverUrl, itemId), '_blank', 'noopener,noreferrer')
}

export interface PlayPlatforms {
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
                // Facades (AIOMetadata) have no live sessions and must never be polled.
                if (!supportsLiveSessions(connection)) continue
                const product = connection.mediaServer?.product
                if (product !== undefined && product !== 'jellyfin' && product !== 'compatible') continue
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

// The single app platform a shortcut may launch directly, or null when the
// picker is needed. Stremio and Nuvio are treated exactly the same.
export function singleAppPlatform(platforms: PlayPlatforms): 'stremio' | 'nuvio' | null {
    if (platforms.jellyfin.length > 0) return null
    if (platforms.stremio && !platforms.nuvio) return 'stremio'
    if (platforms.nuvio && !platforms.stremio) return 'nuvio'
    return null
}
