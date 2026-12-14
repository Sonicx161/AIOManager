import { JellyfinError } from '../jellyfin/client.ts'
import { PROFILE_MISMATCH_MESSAGE } from '../jellyfin/session.ts'
import { GlobalMatchFailure, WatchMigrationError, WatchTransportError, migrationFailureMessage } from './failures.ts'

export const AUTH_EXPIRED_MATCH_MESSAGE = 'The destination sign-in expired. Reconnect and preview again.'
export const STREMIO_AUTH_EXPIRED_MESSAGE = 'The Stremio sign-in expired. Reconnect and preview again.'
export const ACCESS_REFUSED_PREFIX = 'The destination refused access (HTTP'
export const REPEATED_MATCH_PREFIX = 'Matching kept failing for every title:'

export const NUVIO_SCOPE_MATCH_MESSAGES = [
    'The Nuvio user or profile changed. Preview again from the start.',
    'The selected Nuvio profile changed. Preview again before importing.',
    'The selected Nuvio profile changed. Select it again in Connections before importing.',
    'The saved Nuvio profile no longer matches. Select it again in Connections.',
]

const TRANSIENT_MATCH_MESSAGE = 'The destination temporarily limited matching for this title. Preview again to retry it.'
const UNREACHABLE_MATCH_MESSAGE = 'The destination could not be reached while checking this title. Preview again to retry it.'
const UNEXPECTED_MATCH_MESSAGE = 'The destination returned an unexpected response while checking this title. Preview again to retry it.'

function statusOf(error: unknown): number | null {
    const status = (error as { status?: unknown } | null)?.status
    return typeof status === 'number' && Number.isInteger(status) && status > 0 ? status : null
}

export function matchFailureReason(error: unknown): string {
    if (error instanceof WatchMigrationError) return migrationFailureMessage(error.failure)
    const status = statusOf(error)
    if (status === 429 || status === 503) return TRANSIENT_MATCH_MESSAGE
    if (status !== null) return `The destination answered HTTP ${status} while checking this title. Preview again to retry it.`
    const kind = (error as { kind?: unknown } | null)?.kind
    if (kind === 'network' || kind === 'timeout') return UNREACHABLE_MATCH_MESSAGE
    return UNEXPECTED_MATCH_MESSAGE
}

export function isGlobalMatchFailure(error: unknown): boolean {
    if (error instanceof GlobalMatchFailure) return true
    if (error instanceof WatchMigrationError) {
        if (error.failure.stage === 'identity') return true
        return error.failure.httpStatus === 401 || error.failure.httpStatus === 403
    }
    if (error instanceof JellyfinError) return error.kind === 'auth'
    const status = statusOf(error)
    if (status === 401 || status === 403) return true
    return error instanceof Error && NUVIO_SCOPE_MATCH_MESSAGES.includes(error.message)
}

export function globalMatchAbortError(error: unknown): Error {
    if (error instanceof GlobalMatchFailure) return error
    if (error instanceof Error && NUVIO_SCOPE_MATCH_MESSAGES.includes(error.message)) return error
    if (error instanceof WatchMigrationError) {
        if (error.failure.httpStatus === 401 || error.failure.httpStatus === 403) return new Error(STREMIO_AUTH_EXPIRED_MESSAGE)
        return error
    }
    const status = statusOf(error)
    if (error instanceof JellyfinError && error.kind === 'auth' && status !== 403) return new Error(AUTH_EXPIRED_MATCH_MESSAGE)
    if (status === 401) return new Error(AUTH_EXPIRED_MATCH_MESSAGE)
    if (status === 403) return new Error(`${ACCESS_REFUSED_PREFIX} 403). Check the selected user, then preview again.`)
    return error instanceof Error ? error : new Error(String(error))
}

export function repeatedMatchFailureMessage(error: unknown): string {
    const status = statusOf(error)
    if (status !== null) return `${REPEATED_MATCH_PREFIX} the destination answered HTTP ${status}. Test the connection, then preview again.`
    const kind = (error as { kind?: unknown } | null)?.kind
    if (kind === 'network' || kind === 'timeout') return `${REPEATED_MATCH_PREFIX} the destination could not be reached. Test the connection, then preview again.`
    if (error instanceof WatchMigrationError) return migrationFailureMessage(error.failure)
    return `${REPEATED_MATCH_PREFIX} the destination returned an unexpected response. Test the connection, then preview again.`
}

const KNOWN_MESSAGES = [
    'AIOManager redirected the connection sign-in request. Check the reverse proxy or sign-in gate, then preview again.',
    PROFILE_MISMATCH_MESSAGE,
    'History or connection changed. Preview the dates again.',
    'History is incomplete. Try again after both libraries finish loading.',
    'This is not a supported migration report.',
    'This migration report is too large to read safely.',
    'The destination library could not be read completely, so matches cannot be verified safely. Try the preview again.',
    'The destination sign-in expired. Reconnect and preview again.',
    'The Stremio sign-in expired. Reconnect and preview again.',
    'The destination changed. Preview again before importing.',
    'The source user or profile changed. Preview again before importing.',
    'The write could not be verified. Preview again before continuing.',
    'Choose a different remote user or server for the destination.',
    'Choose a specific Nuvio profile in Connections first.',
    'The Nuvio profile could not be read completely, so matches cannot be verified safely. Try the preview again.',
    'The Nuvio user or profile changed. Preview again from the start.',
    'The selected Nuvio profile changed. Preview again before importing.',
    'The selected Nuvio profile changed. Select it again in Connections before importing.',
    'The saved Nuvio profile no longer matches. Select it again in Connections.',
    'Stremio returned an unexpected library shape; nothing was interpreted as data.',
    'Stremio returned duplicate library rows; refusing to guess.',
]

export function migrationErrorMessage(error: unknown, fallback: string): string {
    if (error instanceof WatchMigrationError) return migrationFailureMessage(error.failure)
    if (error instanceof WatchTransportError) return error.message
    if (!(error instanceof Error) || !error.message) return fallback
    if (error.message === 'Session expired, re-authenticate this connection') return 'A connection sign-in expired. Reconnect it, then preview again.'
    if (error.message === 'Token fetch failed (404)') return 'The server could not find the saved connection sign-in. Reconnect the connection, then preview again.'
    const tokenStatus = /^Token fetch failed \((\d{3})\)$/.exec(error.message)
    if (tokenStatus) return `The server could not retrieve the connection sign-in (HTTP ${tokenStatus[1]}). Check the server and preview again.`
    if (error.message === 'Connection changed' || error.message === 'Connection disabled') return 'A connection changed or was disabled. Check the selected connections, then preview again.'
    // The diagnostic names the incomplete library and its read note; keep it verbatim.
    if (error.message.startsWith('History is incomplete.')) return error.message
    if (KNOWN_MESSAGES.includes(error.message)) return error.message
    if (error instanceof GlobalMatchFailure) return error.message
    if (error.message.startsWith(REPEATED_MATCH_PREFIX) || error.message.startsWith(ACCESS_REFUSED_PREFIX)) return error.message
    if (error.message.startsWith('The Nuvio profile could not be read')) return error.message
    const code = /\bHTTP (\d{3})\b|\((\d{3})\)|Server returned (\d{3}) from/.exec(error.message)
    if (code) return `${fallback} (the server answered ${code[1] || code[2] || code[3]})`
    return fallback
}
