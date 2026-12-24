import { JellyfinError } from './client.ts'

type PlayErrorKind =
    | 'locked'
    | 'sign-in'
    | 'title-unavailable'
    | 'title-unresolved'
    | 'access-denied'
    | 'rate-limited'
    | 'timeout'
    | 'service'
    | 'unsupported'
    | 'bad-response'
    | 'connection'
    | 'aborted'
    | 'popup-blocked'
    | 'unknown'

export type PlayErrorSurface = 'devices' | 'send' | 'web'

/** Local Play-menu failures that never came from a transport. */
export class PlayMenuError extends Error {
    readonly code: 'locked' | 'sign-in' | 'title-unavailable' | 'title-unresolved' | 'popup-blocked'

    constructor(code: 'locked' | 'sign-in' | 'title-unavailable' | 'title-unresolved' | 'popup-blocked') {
        super(`Play menu: ${code}`)
        this.name = 'PlayMenuError'
        this.code = code
    }
}

function classifyPlayError(error: unknown): PlayErrorKind {
    if (error instanceof PlayMenuError) return error.code
    if (!(error instanceof JellyfinError)) return 'unknown'
    const status = error.status
    if (status === 401) return 'sign-in'
    if (status === 403) return 'access-denied'
    if (status === 429) return 'rate-limited'
    if (status === 408 || error.kind === 'timeout') return 'timeout'
    switch (error.kind) {
        case 'auth': return 'sign-in'
        case 'server': return 'service'
        case 'unsupported': return 'unsupported'
        case 'invalid-response': return 'bad-response'
        case 'network': return 'connection'
        case 'aborted': return 'aborted'
        default: return 'unknown'
    }
}

export function describePlayError(error: unknown, surface: PlayErrorSurface): string {
    switch (classifyPlayError(error)) {
        case 'locked':
            return 'Unlock this workspace to use remote control.'
        case 'sign-in':
            return 'Sign in again to restore this media connection.'
        case 'title-unavailable':
            return "This title isn't in your Jellyfin library."
        case 'title-unresolved':
            return "Couldn't identify this title to find it on that server."
        case 'access-denied':
            return 'Access denied. Check your account permissions or proxy settings.'
        case 'rate-limited':
            return 'Too many requests. Wait a minute, then retry.'
        case 'timeout':
            return 'The server timed out. Check the connection and try again.'
        case 'service':
            return 'The server had a problem. Try again in a moment.'
        case 'unsupported':
            return surface === 'web'
                ? 'This server returned an unsupported response. Check Jellyfin compatibility.'
                : "This server doesn't support remote control or returned an unsupported response."
        case 'bad-response':
            return 'The server returned an unexpected response. Check that it is Jellyfin-compatible.'
        case 'popup-blocked':
            return 'Your browser blocked the Jellyfin Web tab. Allow pop-ups for this site, then try again.'
        case 'connection':
            return "Couldn't connect. Check your connection or whether a browser or proxy blocked the request."
        case 'aborted':
            return 'The request was canceled.'
        default:
            if (surface === 'devices') return "Couldn't load players from this server. Check the connection and try again."
            if (surface === 'send') return "Couldn't reach that device. Check the connection and try again."
            return "Couldn't open Jellyfin Web. Check the connection and try again."
    }
}

export function describeNoAvailablePlayersToggle(serverCount: number): string {
    return serverCount === 1
        ? '1 server has no available players'
        : `${serverCount} servers have no available players`
}

interface NoAvailablePlayersDetail {
    accountName: string
    offlineCount: number
    silent: number
}

export function describeNoAvailablePlayersDetail({ accountName, offlineCount, silent }: NoAvailablePlayersDetail): string {
    const parts = [
        'No available players',
        `Keep a Jellyfin app open and signed in as ${accountName}, then refresh.`,
    ]
    if (offlineCount > 0) parts.push(`${offlineCount} known device${offlineCount === 1 ? '' : 's'} offline`)
    if (silent > 0) parts.push(`${silent} client${silent === 1 ? '' : 's'} did not report a name`)
    return parts.join(' · ')
}
