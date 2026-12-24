// Product capability gates for the Jellyfin workspace control plane. Pure:
// no stores, no React, so every gate is directly testable under node --test.
//
// AIOStreams answers 204 for policy, password, device, logout and library
// refresh no-ops, so capability is decided by the detected product and the
// credentials actually held, never by an HTTP success.

import { listProfiles, updateProfile } from '../aiostreams-profiles.ts'

export type WorkspaceProduct = 'jellyfin' | 'aiostreams' | 'aiometadata' | 'compatible'

export interface WorkspaceCredentials {
    /** A usable Jellyfin bearer token is stored for this connection. */
    jellyfinToken: boolean
    /** The raw AIOStreams/AIOMetadata config password is in the vault. */
    configPassword: boolean
    /** The signed-in Jellyfin user is an administrator. */
    admin: boolean
}

export interface WorkspaceCapabilities {
    quickConnectApprove: boolean
    quickConnectProfileChoice: boolean
    sessions: boolean
    profiles: boolean
    profileEdit: boolean
    preferencesRead: boolean
    preferencesWrite: boolean
    /** DisplayPreferences only; AIOMetadata answers these while Configuration 404s. */
    displayPreferencesRead: boolean
    /** AIOStreams' `*` "everyone" settings partition. */
    everyoneDefaults: boolean
    libraries: boolean
    libraryRefresh: boolean
    libraryVisibility: boolean
    diagnostics: boolean
}

export function workspaceCapabilities(product: WorkspaceProduct, credentials: WorkspaceCredentials): WorkspaceCapabilities {
    const vanilla = product === 'jellyfin'
    const aiostreams = product === 'aiostreams'
    const aiometadata = product === 'aiometadata'
    return {
        quickConnectApprove: credentials.jellyfinToken,
        // Choosing the target profile needs the raw config password, not the token.
        quickConnectProfileChoice: aiostreams && credentials.configPassword,
        sessions: credentials.jellyfinToken,
        profiles: credentials.jellyfinToken,
        profileEdit: aiostreams ? credentials.configPassword : vanilla && credentials.admin,
        // AIOMetadata 404s /Users/{id}/Configuration; its settings live in AIOMetadata.
        preferencesRead: credentials.jellyfinToken && !aiometadata,
        preferencesWrite: credentials.jellyfinToken && !aiometadata,
        displayPreferencesRead: credentials.jellyfinToken,
        // The `*` partition is owner-only and addressed by a server-derived id,
        // so it needs the config password, not just a signed-in token.
        everyoneDefaults: aiostreams && credentials.configPassword,
        libraries: credentials.jellyfinToken,
        // Vanilla Jellyfin only, admin only: the facades answer 204 and do nothing.
        libraryRefresh: vanilla && credentials.admin,
        libraryVisibility: (aiometadata && credentials.configPassword) || (vanilla && credentials.admin) || (aiostreams && credentials.configPassword),
        diagnostics: true,
    }
}

export function workspaceProduct(product: string | undefined): WorkspaceProduct {
    return product === 'jellyfin' || product === 'aiostreams' || product === 'aiometadata' ? product : 'compatible'
}

export function workspaceProductLabel(product: WorkspaceProduct): string {
    switch (product) {
        case 'jellyfin': return 'Jellyfin'
        case 'aiostreams': return 'AIOStreams'
        case 'aiometadata': return 'AIOMetadata'
        default: return 'Jellyfin-compatible server'
    }
}

export interface FacadeTarget {
    kind: 'aiostreams' | 'aiometadata'
    /** Addon origin, e.g. https://media.example.com (no /jellyfin path). */
    serverBaseUrl: string
    uuid: string
}

/** One cache entry per addon: every AIOStreams config reader shares this key. */
export const AIO_STREAMS_CONFIG_QUERY_ROOT = 'jellyfin-workspace-aios-config'

export function aioStreamsConfigQueryKey(facade: Pick<FacadeTarget, 'serverBaseUrl' | 'uuid'> | null): [string, string, string] {
    return [AIO_STREAMS_CONFIG_QUERY_ROOT, facade?.serverBaseUrl ?? '', facade?.uuid ?? '']
}

/** Reads the addon uuid AIOStreams/AIOMetadata put in their `/jellyfin/<uuid>` mount. */
export function facadeTargetFromBaseUrl(baseUrl: string, product: WorkspaceProduct): FacadeTarget | null {
    if (product !== 'aiostreams' && product !== 'aiometadata') return null
    let url: URL
    try { url = new URL(baseUrl) } catch { return null }
    const match = url.pathname.match(/\/jellyfin\/([^/]+)/)
    if (!match) return null
    const uuid = decodeURIComponent(match[1])
    // /jellyfin/p/<address> is a personal sign-in address, not a config uuid.
    if (!/^[a-z0-9][a-z0-9_-]{5,}$/i.test(uuid)) return null
    return { kind: product, serverBaseUrl: url.origin, uuid }
}

/**
 * Root-mounted AIOStreams (`/jellyfin`, no uuid segment) has no uuid in its URL.
 * Synthesize the facade only when exactly one candidate uuid matches the origin.
 */
export function synthesizedFacadeTarget(
    baseUrl: string,
    product: WorkspaceProduct,
    candidates: readonly { serverBaseUrl: string; uuid: string }[],
): FacadeTarget | null {
    if (product !== 'aiostreams') return null
    if (facadeTargetFromBaseUrl(baseUrl, product)) return null
    let origin: string
    try { origin = new URL(baseUrl).origin } catch { return null }
    const uuids = [...new Set(candidates.filter(c => c.serverBaseUrl === origin && /^[a-z0-9][a-z0-9_-]{5,}$/i.test(c.uuid)).map(c => c.uuid))]
    return uuids.length === 1 ? { kind: 'aiostreams', serverBaseUrl: origin, uuid: uuids[0] } : null
}

const trimSlash = (value: string): string => value.replace(/\/+$/, '')

/** The Quick Connect approval every product accepts with the stored Jellyfin token. */
export function quickConnectAuthorizeRequest(baseUrl: string, code: string): { url: string; method: 'POST' } {
    return { url: `${trimSlash(baseUrl)}/QuickConnect/Authorize?code=${encodeURIComponent(code.trim())}`, method: 'POST' }
}

/** AIOStreams config-plane lookup of the waiting device, raw config password required. */
export function quickConnectPendingRequest(baseUrl: string, code: string): string {
    return `${trimSlash(baseUrl)}/api/v1/jellyfin/quickconnect/pending?code=${encodeURIComponent(code.trim())}`
}

export function quickConnectApproveRequest(baseUrl: string): string {
    return `${trimSlash(baseUrl)}/api/v1/jellyfin/quickconnect/approve`
}

export function quickConnectCodeProblem(code: string): string | undefined {
    const trimmed = code.trim()
    if (trimmed === '') return 'Enter the code shown on your TV or phone.'
    return /^\d{6}$/.test(trimmed) ? undefined : 'Quick Connect codes are six digits.'
}

export type QuickConnectOutcome = 'approved' | 'rejected' | 'unconfirmed'

/** Only an explicit JSON true approves; an empty 204 or any other shape is unconfirmed. */
export function quickConnectOutcome(response: unknown): QuickConnectOutcome {
    if (response === true) return 'approved'
    if (response === false) return 'rejected'
    return 'unconfirmed'
}

/** Honest explanation of a non-approval, per product; undefined when approved. */
export function quickConnectOutcomeProblem(product: WorkspaceProduct, outcome: QuickConnectOutcome): string | undefined {
    if (outcome === 'approved') return undefined
    if (outcome === 'rejected') return 'That code is not waiting for approval, or it already expired.'
    if (product === 'jellyfin') return 'Jellyfin did not confirm the approval (a successful authorize answers true).'
    if (product === 'aiostreams' || product === 'aiometadata') {
        return 'The server returned no confirmation. On AIOStreams and AIOMetadata an empty 204 is a no-op, not an approval.'
    }
    return 'The server did not confirm the approval.'
}

export interface PreferenceScope {
    /** The user id the request targets. */
    userId: string
    /** True for AIOStreams' shared `*` partition. */
    everyone: boolean
}

export function preferenceScope(product: WorkspaceProduct, userId: string, everyone: boolean, everyoneUserId?: string): PreferenceScope {
    const shared = everyone && product === 'aiostreams'
    // `*` is not a user id: AIOStreams hashes it into a per-instance id that the
    // user DTO reports as `aiostreams.everyone`. Callers that know it must pass it.
    return { userId: shared ? everyoneUserId ?? '*' : userId, everyone: shared }
}

/** AIOStreams' reported `*` partition id, plus whether this profile may write it. */
export function everyonePreferenceTarget(user: Record<string, unknown> | null | undefined): { id: string; owner: boolean } | null {
    const block = user && isRecord(user.aiostreams) ? user.aiostreams : undefined
    const raw = block && typeof block.everyone === 'string' ? block.everyone.trim() : ''
    if (!raw || !/^[0-9a-f]{32}$/i.test(raw.replaceAll('-', ''))) return null
    return { id: raw, owner: block?.owner === true }
}

/** Fields whose readback differs from what was written; empty means the write stuck. */
export function preferenceWriteMismatches(
    written: Record<string, unknown>,
    readback: Record<string, unknown>,
    fields: readonly string[],
): string[] {
    return fields.filter(field => JSON.stringify(written[field]) !== JSON.stringify(readback[field]))
}

/** Vanilla Jellyfin admin only; the facades' refresh endpoint is a 204 stub. */
export function libraryRefreshAllowed(product: WorkspaceProduct, isAdmin: boolean): boolean {
    return product === 'jellyfin' && isAdmin
}

export interface ProfileEdit {
    name?: string
    avatar?: string
    hidden?: boolean
    history?: 'own' | 'shared'
    /** A new plain PIN; the server hashes it. Null removes the lock. */
    pin?: string | null
}

export function profilePinProblem(pin: string): string | undefined {
    return /^\d{4,12}$/.test(pin) ? undefined : 'A PIN is 4 to 12 digits.'
}

/**
 * Read-modify-write one AIOStreams profile. The whole config is cloned and only
 * the named entry is patched, so unknown keys on that entry and every other
 * profile survive byte for byte.
 */
export function planAIOStreamsProfileEdit(userData: Record<string, unknown>, id: string, changes: ProfileEdit): Record<string, unknown> {
    if (changes.name !== undefined && (!changes.name.trim() || changes.name.trim().length > 32)) throw new Error('Enter a person name between 1 and 32 characters.')
    if (changes.pin !== undefined && changes.pin !== null && profilePinProblem(changes.pin)) throw new Error('A PIN is 4 to 12 digits.')
    return updateProfile(userData, id, entry => {
        const next: Record<string, unknown> = { ...entry }
        if (changes.name !== undefined) next.name = changes.name.trim()
        if (changes.avatar !== undefined) {
            if (changes.avatar.trim()) next.avatar = changes.avatar.trim()
            else delete next.avatar
        }
        if (changes.hidden !== undefined) next.hidden = changes.hidden
        if (changes.history !== undefined) next.history = changes.history
        if (changes.pin === null) delete next.lock
        else if (changes.pin !== undefined) next.lock = changes.pin
        return next
    })
}

export interface ProfileSummary {
    id: string
    owner: boolean
    name: string
    avatar?: string
    locked: boolean
    hidden: boolean
    history?: 'own' | 'shared'
}

export interface ProfileEditorDraft {
    name: string
    avatar: string
    pin: string
    hidden: boolean
    history: 'own' | 'shared'
}

/** Open only for an explicit id: `''` is the owner's real id, never the closed sentinel. */
export function profileEditorOpen(editing: string | null, profileId: string): boolean {
    return editing !== null && editing === profileId
}

/** Draft seeded from the clicked row, so opening a profile never shows an empty form. */
export function profileDraft(row: { name?: string; avatar?: string; hidden?: boolean; history?: 'own' | 'shared' }): ProfileEditorDraft {
    return {
        name: row.name ?? '',
        avatar: row.avatar ?? '',
        pin: '',
        hidden: row.hidden === true,
        history: row.history ?? 'own',
    }
}

/** Roster derived from the raw AIOStreams config, preserving each profile's unknown fields. */
export function summarizeAIOStreamsProfiles(userData: Record<string, unknown>): ProfileSummary[] {
    return listProfiles(userData).profiles.map(profile => {
        const raw = rawProfileEntry(userData, profile.id)
        return {
            id: profile.id,
            owner: profile.owner,
            name: profile.owner ? profile.name || String(userData.addonName || 'Owner') : profile.name || profile.id,
            ...(profile.avatar ? { avatar: profile.avatar } : {}),
            locked: typeof raw?.lock === 'string' && raw.lock.length > 0,
            hidden: profile.hidden === true,
            ...(profile.history ? { history: profile.history } : {}),
        }
    })
}

function rawProfileEntry(userData: Record<string, unknown>, id: string): Record<string, unknown> | undefined {
    const profiles = Array.isArray(userData.profiles) ? userData.profiles : undefined
    if (profiles) {
        const entry = profiles.find(row => isRecord(row) && row.id === id)
        return isRecord(entry) ? entry : undefined
    }
    const jellyfin = isRecord(userData.jellyfin) ? userData.jellyfin : undefined
    if (!jellyfin) return undefined
    if (id === '') return isRecord(jellyfin.primary) ? jellyfin.primary : undefined
    const persona = Array.isArray(jellyfin.personas) ? jellyfin.personas.find(row => isRecord(row) && row.id === id) : undefined
    return isRecord(persona) ? persona : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A Jellyfin GUID is 32 hex digits, dashed or not; anything else is a facade id. */
export function guidShapeProblem(value: string | undefined): string | undefined {
    if (!value) return 'No user id was reported.'
    return /^[0-9a-f]{32}$/i.test(value.replaceAll('-', '')) ? undefined : 'Not a standard Jellyfin GUID.'
}

/** Real servers nest Capabilities; a flat duplicate is a facade quirk worth flagging. */
export function capabilitiesNestingProblem(info: Record<string, unknown>): string | undefined {
    const capabilities = isRecord(info.Capabilities) ? info.Capabilities : undefined
    if (!capabilities) return 'No Capabilities block was returned.'
    return isRecord(capabilities.Capabilities) ? 'Capabilities is nested twice.' : undefined
}

/** Server clock minus this client's clock, in ms. */
export function clockSkewMs(serverTime: string | number | undefined, now = Date.now()): number | undefined {
    if (serverTime === undefined) return undefined
    const parsed = typeof serverTime === 'number' ? serverTime : Date.parse(serverTime)
    return Number.isFinite(parsed) ? Math.round(parsed - now) : undefined
}

export function checkInDateProblem(value: string | undefined, now = Date.now()): string | undefined {
    if (!value) return 'No check-in date.'
    const parsed = Date.parse(value)
    if (!Number.isFinite(parsed)) return 'Unreadable check-in date.'
    if (parsed <= 0 || new Date(parsed).getUTCFullYear() < 1970) return 'Placeholder check-in date.'
    if (parsed > now + 5 * 60_000) return 'Check-in is in the future.'
    return undefined
}

export function clockSkewLabel(ms: number | undefined): string {
    if (ms === undefined) return 'Unknown'
    const seconds = Math.round(ms / 1000)
    if (Math.abs(seconds) < 5) return 'Aligned'
    return `${seconds > 0 ? '+' : ''}${seconds}s ${seconds > 0 ? 'server ahead' : 'server behind'}`
}
