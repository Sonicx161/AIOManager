// Portable Nuvio profile transfer (export/import file + same-login copy).
// Pure helpers + executor. Reuses the addon/plugin merges and raw
// home/collections merges verbatim; adds app-settings blob deep-merge and a
// full-roster profile RMW (max 6). Deferred by spec: media servers, library,
// watch progress/history, account-backup restore, PIN, tracker settings.

import type { Connection, NuvioPluginDescriptor } from '@/types/connection'
import { mergeNuvioAddonRows, descriptorFromNuvioRow, TARGET_DRIFT_ERROR, type NuvioAddonRowLike } from './nuvio-profile-clone.ts'
import { mergePlugins } from './nuvio-plugins.ts'
import { parseRawHomeSettings, mergeHomeSettings, homeUnknownKeyMismatch, homeItemKey } from './nuvio-home-layout.ts'
import { parseRawCollections, mergeCollections, collectionsUnknownKeyMismatch } from './nuvio-collections.ts'
import type { NuvioAddonInput } from './nuvio-wire.ts'
import { canonicalJsonStringify } from './canonical-json.ts'

export const TRANSFER_FORMAT = 'aiomanager-nuvio-profile-transfer'
export const TRANSFER_MAX_BYTES = 5 * 1024 * 1024
export const PROFILE_SETTINGS_PLATFORMS = ['tv', 'mobile', 'desktop'] as const
export const HOME_PLATFORMS = ['tv', 'mobile', 'home_catalog_shared'] as const

export type ProfileSettingsPlatform = (typeof PROFILE_SETTINGS_PLATFORMS)[number]
export type HomePlatform = (typeof HOME_PLATFORMS)[number]
export type TransferSectionKey = 'profile' | 'addons' | 'plugins' | 'home' | 'collections' | 'profileSettings'
export const TRANSFER_SECTION_KEYS: TransferSectionKey[] = ['profile', 'addons', 'plugins', 'home', 'collections', 'profileSettings']

export interface TransferProfile {
    name?: string
    avatar_color_hex?: string | null
    avatar_id?: string | null
    avatar_url?: string | null
    uses_primary_addons?: boolean
    uses_primary_plugins?: boolean
}
export interface TransferAddonRow { url: string; name: string; enabled: boolean }
export interface TransferPluginRow { url: string; name: string; enabled: boolean; repo_type: string | null }
export interface TransferSections {
    profile?: TransferProfile
    addons?: TransferAddonRow[]
    plugins?: TransferPluginRow[]
    home?: Array<{ platform: HomePlatform; settings: Record<string, unknown> }>
    collections?: Array<Record<string, unknown>>
    profileSettings?: Array<{ platform: ProfileSettingsPlatform; settings: Record<string, unknown> }>
}
export interface TransferFile {
    format: typeof TRANSFER_FORMAT
    version: 1
    exported_at?: string
    source?: { profile_name?: string }
    sections: TransferSections
}

export class TransferValidationError extends Error {
    constructor(message: string) { super(message); this.name = 'TransferValidationError' }
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === 'object' && !Array.isArray(value)

/** Shared nesting bound for every settings-blob recursion in this file. */
const MAX_JSON_DEPTH = 20

const POLLUTION_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const CREDENTIAL_KEY_RE = /token|password|passwd|secret|api[_-]?key|apikey|authorization|credential|refresh|pin[_-]?hash|private[_-]?key|access[_-]?key|^email$|user[_-]?email|email[_-]?address/i

function assertNoPollutionAndDepth(value: unknown, depth: number, path: string): void {
    if (depth > MAX_JSON_DEPTH) throw new TransferValidationError(`Transfer file is too deeply nested at ${path}.`)
    if (Array.isArray(value)) {
        value.forEach((entry, i) => assertNoPollutionAndDepth(entry, depth + 1, `${path}[${i}]`))
        return
    }
    if (!isPlainObject(value)) return
    for (const [key, entry] of Object.entries(value)) {
        if (POLLUTION_KEYS.has(key)) throw new TransferValidationError(`Transfer file contains a forbidden key at ${path}.`)
        assertNoPollutionAndDepth(entry, depth + 1, `${path}.${key}`)
    }
}

function assertJsonDepth(value: unknown, depth: number): void {
    if (depth > MAX_JSON_DEPTH) throw new TransferValidationError('Nuvio settings are nested too deeply; refusing to use them.')
    if (Array.isArray(value)) {
        for (const entry of value) assertJsonDepth(entry, depth + 1)
        return
    }
    if (!isPlainObject(value)) return
    for (const entry of Object.values(value)) assertJsonDepth(entry, depth + 1)
}

function cloneJsonAtDepth<T>(value: T, depth: number): T {
    // Pre-walk bounds the recursion (and JSON.stringify below) at MAX_JSON_DEPTH,
    // so deep/cyclic server blobs surface as TransferValidationError, never RangeError.
    assertJsonDepth(value, depth)
    try {
        return JSON.parse(JSON.stringify(value)) as T
    } catch (err) {
        if (err instanceof RangeError || err instanceof TypeError) {
            throw new TransferValidationError('Nuvio settings are nested too deeply or cannot be cloned; refusing to use them.')
        }
        throw err
    }
}

function cloneJson<T>(value: T): T {
    return cloneJsonAtDepth(value, 0)
}

/** Recursive credential-keyname strip (both directions). Also drops prototype-pollution keys. */
export function stripCredentialKeys(value: unknown): { value: unknown; stripped: number } {
    let stripped = 0
    const walk = (input: unknown, depth: number): unknown => {
        if (depth > MAX_JSON_DEPTH) throw new TransferValidationError('Nuvio settings are nested too deeply; refusing to export them.')
        if (Array.isArray(input)) return input.map(entry => walk(entry, depth + 1))
        if (!isPlainObject(input)) return input
        const out: Record<string, unknown> = {}
        for (const [key, entry] of Object.entries(input)) {
            if (POLLUTION_KEYS.has(key) || CREDENTIAL_KEY_RE.test(key)) { stripped++; continue }
            out[key] = walk(entry, depth + 1)
        }
        return out
    }
    return { value: walk(value, 0), stripped }
}

// --- pure merge helpers -------------------------------------------------------

function mergeSettingsJsonAtDepth(target: Record<string, unknown>, source: Record<string, unknown>, depth: number): Record<string, unknown> {
    if (depth > MAX_JSON_DEPTH) throw new TransferValidationError('Nuvio settings are nested too deeply; refusing to use them.')
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(target)) {
        if (POLLUTION_KEYS.has(key)) continue
        if (target[key] === undefined) continue
        out[key] = cloneJsonAtDepth(target[key], depth + 1)
    }
    for (const key of Object.keys(source)) {
        if (POLLUTION_KEYS.has(key)) continue
        const sourceValue = source[key]
        if (sourceValue === undefined) continue
        const targetValue = target[key]
        if (isPlainObject(sourceValue) && isPlainObject(targetValue)) {
            out[key] = mergeSettingsJsonAtDepth(targetValue, sourceValue, depth + 1)
        } else if (targetValue !== undefined) {
            out[key] = cloneJsonAtDepth(targetValue, depth + 1)
        } else {
            out[key] = cloneJsonAtDepth(sourceValue, depth + 1)
        }
    }
    return out
}

export function mergeSettingsJson(target: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown> {
    return mergeSettingsJsonAtDepth(target, source, 0)
}

function collectionIdentity(entry: Record<string, unknown>): string {
    return String(entry.id ?? '')
}

function collectionCountsForReplace(target: readonly Record<string, unknown>[], source: readonly Record<string, unknown>[]): { added: number; kept: number; removed: number } {
    const sourceIds = new Set(source.map(collectionIdentity))
    const targetIds = new Set(target.map(collectionIdentity))
    const kept = target.filter(entry => sourceIds.has(collectionIdentity(entry))).length
    return {
        added: source.filter(entry => !targetIds.has(collectionIdentity(entry))).length,
        kept,
        removed: target.length - kept,
    }
}

export function mergeHomeForTransfer(targetRaw: Record<string, unknown>, sourceRaw: Record<string, unknown>): Record<string, unknown> {
    const { items: _sourceItems, ...sourceNoItems } = sourceRaw
    return { ...sourceNoItems, ...mergeHomeSettings(targetRaw, sourceRaw) }
}

export function slugifyProfileName(name: string): string {
    const slug = name.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
        .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    return slug || 'profile'
}

/** Whitelist projection for export (never spread the raw row: id/user_id/PIN/timestamps stay out). */
export function buildProfileSection(row: Record<string, unknown>): TransferProfile {
    const out: TransferProfile = {}
    if (typeof row.name === 'string') out.name = row.name.slice(0, 200)
    out.avatar_color_hex = typeof row.avatar_color_hex === 'string' ? row.avatar_color_hex.slice(0, 32) : null
    out.avatar_id = typeof row.avatar_id === 'string' ? row.avatar_id.slice(0, 256) : null
    if (typeof row.avatar_url === 'string' && row.avatar_url) out.avatar_url = row.avatar_url.slice(0, 2048)
    out.uses_primary_addons = row.uses_primary_addons === true
    out.uses_primary_plugins = row.uses_primary_plugins === true
    return out
}

export interface ParsedSettingsBlob { settings: Record<string, unknown> | null; noRow: boolean }

/** Tolerant app-blob pull parsing: settings_json ?? settingsJson ?? row itself; string ⇒ JSON.parse; non-object ⇒ throw. */
export function parseSettingsBlobRows(rows: unknown): ParsedSettingsBlob {
    const row = Array.isArray(rows) ? rows[0] : rows
    if (row == null) return { settings: null, noRow: true }
    if (!isPlainObject(row)) throw new TransferValidationError('Nuvio app settings are malformed; refusing to use them.')
    let settings: unknown = row.settings_json ?? row.settingsJson ?? row.settings ?? row
    if (typeof settings === 'string') {
        try { settings = JSON.parse(settings) } catch { throw new TransferValidationError('Nuvio app settings are malformed; refusing to use them.') }
    }
    if (!isPlainObject(settings)) throw new TransferValidationError('Nuvio app settings are malformed; refusing to use them.')
    return { settings, noRow: false }
}

// --- file validation ----------------------------------------------------------

const ENVELOPE_KEYS = new Set(['format', 'version', 'exported_at', 'source', 'sections'])
const SECTION_KEY_SET = new Set<string>(TRANSFER_SECTION_KEYS)
const PROFILE_KEYS = new Set(['name', 'avatar_color_hex', 'avatar_id', 'avatar_url', 'uses_primary_addons', 'uses_primary_plugins'])

function strField(value: unknown, max: number, label: string, allowNull: true): string | null
function strField(value: unknown, max: number, label: string, allowNull?: false): string
function strField(value: unknown, max: number, label: string, allowNull = false): string | null {
    if (allowNull && value === null) return null
    if (typeof value !== 'string' || value.length > max) throw new TransferValidationError(`${label} is invalid in this transfer file.`)
    return value
}

function validateBlob(settings: Record<string, unknown>, label: string, counters: { strippedKeys: number }): Record<string, unknown> {
    assertNoPollutionAndDepth(settings, 0, label)
    const { value, stripped } = stripCredentialKeys(settings)
    counters.strippedKeys += stripped
    const clean = value as Record<string, unknown>
    if (JSON.stringify(clean).length > 256 * 1024) throw new TransferValidationError(`${label} is too large in this transfer file.`)
    return clean
}

export function validateTransferFile(text: string): { file: TransferFile; strippedKeys: number; strippedFields: number } {
    if (text.length > TRANSFER_MAX_BYTES) throw new TransferValidationError('This transfer file is too large (over 5 MiB).')
    let parsed: unknown
    try { parsed = JSON.parse(text) } catch { throw new TransferValidationError('This file is not valid JSON.') }
    if (!isPlainObject(parsed)) throw new TransferValidationError('This transfer file is malformed.')
    if (parsed.format === 'nuvio_account_backup' || parsed.format === 'aiomanager-account-backup') {
        throw new TransferValidationError("This looks like a full account backup, not a profile transfer file. Backups can't be imported here.")
    }
    for (const key of Object.keys(parsed)) {
        if (POLLUTION_KEYS.has(key)) throw new TransferValidationError('This transfer file contains a forbidden key.')
        if (!ENVELOPE_KEYS.has(key)) throw new TransferValidationError(`This transfer file has an unexpected field: ${key}.`)
    }
    if (parsed.format !== TRANSFER_FORMAT) throw new TransferValidationError("This file isn't an AIOManager Nuvio profile transfer file.")
    if (parsed.version !== 1) throw new TransferValidationError('This transfer file version is not supported.')
    if (parsed.exported_at !== undefined && (typeof parsed.exported_at !== 'string' || parsed.exported_at.length > 40)) {
        throw new TransferValidationError('This transfer file has an invalid exported_at.')
    }
    let strippedFields = 0
    const counters = { strippedKeys: 0 }
    let source: TransferFile['source']
    if (parsed.source !== undefined) {
        if (!isPlainObject(parsed.source)) throw new TransferValidationError('This transfer file has an invalid source.')
        for (const key of Object.keys(parsed.source)) {
            if (key !== 'profile_name') strippedFields++
        }
        source = {}
        if (parsed.source.profile_name !== undefined) {
            source.profile_name = strField(parsed.source.profile_name, 200, 'Source profile name')
        }
    }
    if (!isPlainObject(parsed.sections)) throw new TransferValidationError('This transfer file has no sections.')
    for (const key of Object.keys(parsed.sections)) {
        if (!SECTION_KEY_SET.has(key)) throw new TransferValidationError(`This transfer file has an unknown section: ${key}.`)
    }
    assertNoPollutionAndDepth(parsed.sections, 0, 'sections')
    const raw = parsed.sections
    if (Object.keys(raw).length === 0) throw new TransferValidationError('This transfer file has no sections.')

    const sections: TransferSections = {}

    if (raw.profile !== undefined) {
        if (!isPlainObject(raw.profile)) throw new TransferValidationError('The profile section is invalid.')
        const profile: TransferProfile = {}
        for (const [key, value] of Object.entries(raw.profile)) {
            if (!PROFILE_KEYS.has(key)) { strippedFields++; continue }
            if (key === 'name') profile.name = strField(value, 200, 'Profile name')
            else if (key === 'avatar_color_hex') profile.avatar_color_hex = strField(value, 32, 'Avatar color', true)
            else if (key === 'avatar_id') profile.avatar_id = strField(value, 256, 'Avatar id', true)
            else if (key === 'avatar_url') profile.avatar_url = strField(value, 2048, 'Avatar URL', true)
            else if (key === 'uses_primary_addons') {
                if (typeof value !== 'boolean') throw new TransferValidationError('Profile sharing flags are invalid.')
                profile.uses_primary_addons = value
            } else if (key === 'uses_primary_plugins') {
                if (typeof value !== 'boolean') throw new TransferValidationError('Profile sharing flags are invalid.')
                profile.uses_primary_plugins = value
            }
        }
        sections.profile = profile
    }

    const validateRows = (value: unknown, label: string, withRepo: boolean): Array<TransferAddonRow | TransferPluginRow> => {
        if (!Array.isArray(value)) throw new TransferValidationError(`The ${label} section is invalid.`)
        if (value.length > 1000) throw new TransferValidationError(`The ${label} section is too large.`)
        return value.map((entry, i) => {
            if (!isPlainObject(entry)) throw new TransferValidationError(`The ${label} entry ${i + 1} is invalid.`)
            const allowed = withRepo ? new Set(['url', 'name', 'enabled', 'repo_type']) : new Set(['url', 'name', 'enabled'])
            for (const key of Object.keys(entry)) if (!allowed.has(key)) strippedFields++
            const url = entry.url
            if (typeof url !== 'string' || !url || url.length > 2048) {
                throw new TransferValidationError(`The ${label} entry ${i + 1} is missing a valid URL.`)
            }
            const name = entry.name === undefined ? '' : strField(entry.name, 256, `${label} name`)
            const enabled = entry.enabled === undefined ? true : entry.enabled
            if (typeof enabled !== 'boolean') throw new TransferValidationError(`The ${label} entry ${i + 1} has an invalid enabled flag.`)
            const base = { url, name: name ?? '', enabled }
            if (!withRepo) return base
            const repo = entry.repo_type === undefined ? null : strField(entry.repo_type, 256, `${label} repo_type`, true)
            return { ...base, repo_type: repo }
        })
    }
    if (raw.addons !== undefined) sections.addons = validateRows(raw.addons, 'addons', false) as TransferAddonRow[]
    if (raw.plugins !== undefined) sections.plugins = validateRows(raw.plugins, 'plugins', true) as TransferPluginRow[]

    const validatePlatformBlobs = <P extends string>(value: unknown, allowed: readonly P[], label: string) => {
        if (!Array.isArray(value)) throw new TransferValidationError(`The ${label} section is invalid.`)
        const seen = new Set<string>()
        return value.map((entry, i) => {
            if (!isPlainObject(entry)) throw new TransferValidationError(`The ${label} entry ${i + 1} is invalid.`)
            const platform = entry.platform
            if (typeof platform !== 'string' || !(allowed as readonly string[]).includes(platform)) {
                throw new TransferValidationError(`The ${label} entry ${i + 1} has an unsupported platform.`)
            }
            if (seen.has(platform)) throw new TransferValidationError(`The ${label} section has a duplicate ${platform} entry.`)
            seen.add(platform)
            if (!isPlainObject(entry.settings)) throw new TransferValidationError(`The ${label} ${platform} settings must be an object.`)
            return { platform: platform as P, settings: validateBlob(entry.settings, `${label}.${platform}`, counters) }
        })
    }
    if (raw.home !== undefined) {
        sections.home = validatePlatformBlobs(raw.home, HOME_PLATFORMS, 'home')
        for (const item of sections.home) {
            const items = item.settings.items
            if (items !== undefined && (!Array.isArray(items) || items.length > 5000)) {
                throw new TransferValidationError('The home section is too large.')
            }
        }
    }
    if (raw.profileSettings !== undefined) {
        sections.profileSettings = validatePlatformBlobs(raw.profileSettings, PROFILE_SETTINGS_PLATFORMS, 'profileSettings')
    }
    if (raw.collections !== undefined) {
        if (!Array.isArray(raw.collections)) throw new TransferValidationError('The collections section is invalid.')
        if (raw.collections.length > 1000) throw new TransferValidationError('The collections section is too large.')
        sections.collections = raw.collections.map((entry, i) => {
            if (!isPlainObject(entry)) throw new TransferValidationError(`The collections entry ${i + 1} is invalid.`)
            return validateBlob(entry, `collections[${i}]`, counters)
        })
    }

    const file: TransferFile = {
        format: TRANSFER_FORMAT,
        version: 1,
        ...(typeof parsed.exported_at === 'string' ? { exported_at: parsed.exported_at } : {}),
        ...(source ? { source } : {}),
        sections,
    }
    return { file, strippedKeys: counters.strippedKeys, strippedFields }
}

// --- executor -----------------------------------------------------------------

export type TransferDriver = {
    pullProfiles: (token: string, opts?: { fresh?: boolean }) => Promise<Array<Record<string, unknown>>>
    readAddons: (token: string, profileId?: string | number) => Promise<unknown>
    readPlugins: (token: string, profileId?: string | number) => Promise<unknown>
    writeAddons: (token: string, addons: NuvioAddonInput[], profileId?: string | number) => Promise<unknown>
    writePlugins: (token: string, plugins: NuvioPluginDescriptor[], profileId?: string | number) => Promise<unknown>
    readCollectionsRaw: (token: string, profileId?: string | number) => Promise<unknown>
    writeCollections: (token: string, collectionsJson: readonly Record<string, unknown>[], profileId?: string | number) => Promise<unknown>
    readHomeCatalogSettingsForPlatform: (token: string, platform: string, profileId?: string | number) => Promise<unknown>
    writeHomeCatalogSettingsForPlatform: (token: string, platform: string, settingsJson: Record<string, unknown>, profileId?: string | number) => Promise<unknown>
    readProfileSettingsBlob: (token: string, platform: string, profileId?: string | number) => Promise<unknown>
    writeProfileSettingsBlob: (token: string, platform: string, settingsJson: Record<string, unknown>, profileId?: string | number) => Promise<unknown>
    pushProfileRoster: (token: string, profiles: Array<Record<string, unknown>>) => Promise<unknown>
}

async function withNuvioToken<T>(accountId: string, conn: Connection, fn: (driver: TransferDriver, accessToken: string) => Promise<T>): Promise<T> {
    const { fetchConnectionToken, hashRejectedToken, isNuvioJwtAuthError } = await import('@/api/connection')
    const { nuvioDriverFor } = await import('@/lib/drivers/factory')
    const { getOrFetchNuvioToken } = await import('@/lib/nuvio-token-cache')
    const scope = { accountId, baseUrl: conn.credentials?.baseUrl }
    const driver = nuvioDriverFor(conn) as unknown as TransferDriver
    let token = await getOrFetchNuvioToken(conn.id, () => fetchConnectionToken(accountId, conn.id, 'nuvio', conn.credentials?.baseUrl), scope)
    try {
        return await fn(driver, token.accessToken)
    } catch (error) {
        const { isAuthError } = await import('@/store/accountStore')
        if (!isAuthError(error)) throw error
        const forcedHash = isNuvioJwtAuthError(error) ? await hashRejectedToken(token.accessToken) : undefined
        const { invalidateNuvioToken } = await import('@/lib/nuvio-token-cache')
        invalidateNuvioToken(conn.id)
        token = await getOrFetchNuvioToken(conn.id, () => fetchConnectionToken(accountId, conn.id, 'nuvio', conn.credentials?.baseUrl, forcedHash ? { rejectedTokenHash: forcedHash } : undefined), scope)
        return fn(driver, token.accessToken)
    }
}

export interface TransferPreviewSection { added?: number; kept?: number; removed?: number; platforms?: string[]; skipped?: string; strippedKeys?: number; sourceCount?: number; targetCount?: number }
export interface TransferPreview {
    sections: Record<string, TransferPreviewSection>
    /** Target-state fingerprint binding this preview to a later apply. */
    targetFingerprint?: string
}

export interface TransferSectionOutcome { status: 'done' | 'skipped' | 'unchanged' | 'failed'; reason?: string; added?: number; kept?: number; removed?: number; platforms?: string[]; skippedPlatforms?: string[] }
export interface TransferImportResult {
    profile?: TransferSectionOutcome
    addons?: TransferSectionOutcome
    plugins?: TransferSectionOutcome
    home?: TransferSectionOutcome
    collections?: TransferSectionOutcome
    profileSettings?: TransferSectionOutcome
}

type Mode = 'merge' | 'replace'

function profileRowIndex(row: Record<string, unknown>): number {
    const value = Number(row.profile_index ?? row.profileIndex)
    return Number.isSafeInteger(value) && value > 0 ? value : 0
}
function sharesPrimary(profiles: readonly Record<string, unknown>[], index: number, kind: 'addons' | 'plugins'): boolean {
    if (index <= 1) return false
    const row = profiles.find(p => profileRowIndex(p) === index)
    if (!row) return false
    return kind === 'addons' ? row.uses_primary_addons === true : row.uses_primary_plugins === true
}
function isUnsupported(err: unknown): boolean {
    const shaped = err as { status?: number; data?: { code?: string } } | null
    return shaped?.status === 404 || shaped?.data?.code === 'PGRST202'
}
function isSharedProfileError(error: unknown): boolean {
    return !!error && typeof error === 'object' && (error as { code?: unknown }).code === 'nuvio_shared_profile'
}
function errText(error: unknown): string { return error instanceof Error ? error.message : 'unknown error' }

const eqJson = (a: unknown, b: unknown) => canonicalJsonStringify(a) === canonicalJsonStringify(b)

function addonRowsFromRaw(raw: unknown): NuvioAddonRowLike[] {
    if (!Array.isArray(raw)) return []
    return raw.map((entry, i) => {
        const r = (entry || {}) as Record<string, unknown>
        return { url: String(r.url ?? ''), name: String(r.name ?? ''), enabled: r.enabled !== false, sort_order: Number(r.sort_order ?? i) }
    })
}
function pluginRowsFromRaw(raw: unknown): NuvioPluginDescriptor[] {
    if (!Array.isArray(raw)) return []
    return raw.map((entry, i) => {
        const r = (entry || {}) as Record<string, unknown>
        return { url: String(r.url ?? ''), name: String(r.name ?? ''), enabled: r.enabled !== false, sort_order: Number(r.sort_order ?? i), repo_type: r.repo_type != null ? String(r.repo_type) : undefined }
    }).sort((a, b) => a.sort_order - b.sort_order)
}
function rosterProjection(row: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {
        profile_index: profileRowIndex(row),
        name: typeof row.name === 'string' ? row.name : '',
        avatar_color_hex: typeof row.avatar_color_hex === 'string' ? row.avatar_color_hex : null,
        uses_primary_addons: row.uses_primary_addons === true,
        uses_primary_plugins: row.uses_primary_plugins === true,
        avatar_id: typeof row.avatar_id === 'string' ? row.avatar_id : null,
    }
    // Omit avatar_url when null to preserve server-side avatar state.
    if (typeof row.avatar_url === 'string' && row.avatar_url) out.avatar_url = row.avatar_url
    else if (row.avatar_url === undefined && 'avatar_url' in row) { /* omit */ }
    return out
}

function presentSections(sections: TransferSections, include?: TransferSectionKey[]): TransferSectionKey[] {
    return TRANSFER_SECTION_KEYS.filter(key => sections[key] !== undefined && (!include || include.includes(key)))
}

/**
 * Deterministic fingerprint of the TARGET state an apply would touch:
 * roster projection + the full write-relevant canonical values per section
 * (complete addon/plugin rows, collections, home and settings blobs),
 * serialized with canonicalJsonStringify so key order does not matter but
 * any value or order change does. Per-section
 * read failures are recorded as markers so an unsupported section fingerprints
 * identically in preview and apply (no false drift), while a state change
 * between the two still aborts before any write.
 */
async function computeTransferTargetFingerprint(
    driver: TransferDriver, token: string,
    args: { profiles: Array<Record<string, unknown>>; targetIndex: number; wanted: ReadonlySet<TransferSectionKey>; sections: TransferSections; mode?: Mode },
): Promise<string> {
    const marker = (fn: () => Promise<unknown>) => fn().catch((error: unknown) => ({ __readError: isUnsupported(error) ? 'unsupported' : errText(error) }))
    const roster = [...args.profiles]
        .map(p => ({
            index: profileRowIndex(p),
            name: typeof p.name === 'string' ? p.name : '',
            avatar_color_hex: typeof p.avatar_color_hex === 'string' ? p.avatar_color_hex : null,
            avatar_id: typeof p.avatar_id === 'string' ? p.avatar_id : null,
            avatar_url: typeof p.avatar_url === 'string' && p.avatar_url ? p.avatar_url : null,
            uses_primary_addons: p.uses_primary_addons === true,
            uses_primary_plugins: p.uses_primary_plugins === true,
        }))
        .sort((a, b) => a.index - b.index)
    const parts: Record<string, unknown> = { roster }
    const wanted = args.wanted
    if (wanted.has('addons')) {
        const raw = await marker(() => driver.readAddons(token, args.targetIndex))
        parts.addons = Array.isArray(raw) ? addonRowsFromRaw(raw) : raw
    }
    if (wanted.has('plugins')) {
        const raw = await marker(() => driver.readPlugins(token, args.targetIndex))
        parts.plugins = Array.isArray(raw) ? pluginRowsFromRaw(raw) : raw
    }
    if (wanted.has('collections')) {
        const raw = await marker(async () => {
            const parsed = parseRawCollections(await driver.readCollectionsRaw(token, args.targetIndex))
            return { exists: parsed.exists, list: parsed.exists ? (parsed.rawList ?? []) : [] }
        })
        parts.collections = raw
    }
    if (wanted.has('home')) {
        const perPlatform: Record<string, unknown> = {}
        for (const entry of args.sections.home ?? []) {
            perPlatform[entry.platform] = await marker(async () => {
                const parsed = parseRawHomeSettings(await driver.readHomeCatalogSettingsForPlatform(token, entry.platform, args.targetIndex))
                return parsed.malformed ? { malformed: true } : (parsed.raw ?? null)
            })
        }
        parts.home = perPlatform
    }
    if (wanted.has('profileSettings')) {
        const perPlatform: Record<string, unknown> = {}
        for (const entry of args.sections.profileSettings ?? []) {
            perPlatform[entry.platform] = await marker(async () => {
                const parsed = parseSettingsBlobRows(await driver.readProfileSettingsBlob(token, entry.platform, args.targetIndex))
                return parsed.settings ?? null
            })
        }
        parts.profileSettings = perPlatform
    }
    if (wanted.has('profile')) {
        const row = args.profiles.find(p => profileRowIndex(p) === args.targetIndex) ?? null
        parts.profile = { targetIndex: args.targetIndex, row }
    }
    return canonicalJsonStringify({
        v: 2,
        targetIndex: args.targetIndex,
        mode: args.mode ?? null,
        sections: TRANSFER_SECTION_KEYS.filter(key => args.wanted.has(key)),
        parts,
    })
}

function assertTargetUnchanged(expected: string | undefined, actual: string): void {
    if (expected !== undefined && expected !== actual) throw new Error(TARGET_DRIFT_ERROR)
}

async function mirrorClaimedPlugins(args: { connection: Connection; targetIndex: number; profiles: Array<Record<string, unknown>>; plugins: NuvioPluginDescriptor[] }): Promise<void> {
    try {
        const { getProfileClaims, profileClaimKey, loginScope } = await import('@/lib/profile-claims')
        const { useAccountStore } = await import('@/store/accountStore')
        const { useConnectionStore } = await import('@/store/connectionStore')
        const credentials = args.connection.credentials || {}
        const claims = getProfileClaims(useAccountStore.getState().accounts, {
            baseUrl: credentials.baseUrl,
            loginId: loginScope(credentials),
            profiles: args.profiles.map(p => ({ id: String(p.id ?? ''), index: profileRowIndex(p) })),
        })
        const claim = claims.get(profileClaimKey({ platform: 'nuvio', profileId: String(args.targetIndex), baseUrl: credentials.baseUrl, loginId: loginScope(credentials) }))
        if (claim && claim.connectionId !== args.connection.id) {
            await useConnectionStore.getState().updateConnection(claim.accountId, claim.connectionId, { pluginList: args.plugins })
        }
    } catch { /* Nuvio write already landed */ }
}

export async function previewProfileTransfer(args: {
    file: TransferFile; targetAccountId: string; targetConnection: Connection; targetIndex: number;
    mode: Mode; include: TransferSectionKey[]
    driverOverride?: TransferDriver; tokenOverride?: string
}): Promise<TransferPreview> {
    const sections = args.file.sections
    const wanted = presentSections(sections, args.include)
    const run = async (driver: TransferDriver, token: string): Promise<TransferPreview> => {
        const profiles = await driver.pullProfiles(token, { fresh: true })
        if (!Array.isArray(profiles) || !profiles.some(p => profileRowIndex(p) === args.targetIndex)) {
            throw new Error('destination profile no longer exists')
        }
        const targetFingerprint = await computeTransferTargetFingerprint(driver, token, {
            profiles, targetIndex: args.targetIndex, wanted: new Set(wanted), sections, mode: args.mode,
        })
        const preview: Record<string, TransferPreviewSection> = {}
        for (const key of wanted) {
            try {
                if (key === 'addons') {
                    if (sharesPrimary(profiles, args.targetIndex, 'addons')) { preview.addons = { skipped: 'Target shares primary addons (shares primary)' }; continue }
                    const target = addonRowsFromRaw(await driver.readAddons(token, args.targetIndex))
                    const source = (sections.addons ?? []).map((r, i) => ({ ...r, sort_order: i }))
                    const merged = mergeNuvioAddonRows(source, target, args.mode)
                    preview.addons = { added: merged.added, kept: merged.kept, sourceCount: source.length, targetCount: target.length }
                } else if (key === 'plugins') {
                    if (sharesPrimary(profiles, args.targetIndex, 'plugins')) { preview.plugins = { skipped: 'Target shares primary plugins (shares primary)' }; continue }
                    const target = pluginRowsFromRaw(await driver.readPlugins(token, args.targetIndex))
                    const source = (sections.plugins ?? []).map((r, i) => ({ url: r.url, name: r.name, enabled: r.enabled, sort_order: i, repo_type: r.repo_type ?? undefined }))
                    const merged = mergePlugins(source, target, args.mode)
                    preview.plugins = { added: merged.added, kept: merged.kept, sourceCount: source.length, targetCount: target.length }
                } else if (key === 'collections') {
                    const parsed = parseRawCollections(await driver.readCollectionsRaw(token, args.targetIndex))
                    const target = parsed.exists ? (parsed.rawList ?? []) : []
                    const source = sections.collections ?? []
                    const merged = args.mode === 'replace' ? source : mergeCollections(target, source)
                    if (args.mode === 'replace') {
                        const counts = collectionCountsForReplace(target, source)
                        preview.collections = { added: counts.added, kept: counts.kept, removed: counts.removed, sourceCount: source.length, targetCount: target.length }
                    } else {
                        preview.collections = { added: Math.max(0, merged.length - target.length), kept: target.length, sourceCount: source.length, targetCount: target.length }
                    }
                } else if (key === 'home') {
                    const platforms: string[] = []
                    let added = 0
                    for (const entry of sections.home ?? []) {
                        const parsed = parseRawHomeSettings(await driver.readHomeCatalogSettingsForPlatform(token, entry.platform, args.targetIndex))
                        if (parsed.malformed) throw new Error(`Home ${entry.platform} settings are malformed`)
                        const targetItems = Array.isArray(parsed.raw?.items) ? (parsed.raw.items as unknown[]).length : 0
                        const merged = args.mode === 'replace' ? entry.settings : mergeHomeForTransfer(parsed.raw ?? {}, entry.settings)
                        const mergedItems = Array.isArray(merged.items) ? merged.items.length : 0
                        added += Math.max(0, mergedItems - targetItems)
                        platforms.push(entry.platform)
                    }
                    preview.home = { added, platforms, sourceCount: (sections.home ?? []).length }
                } else if (key === 'profileSettings') {
                    const platforms: string[] = []
                    for (const entry of sections.profileSettings ?? []) platforms.push(entry.platform)
                    preview.profileSettings = { platforms, sourceCount: platforms.length }
                } else if (key === 'profile') {
                    preview.profile = { sourceCount: 1 }
                }
            } catch (error) {
                preview[key] = isUnsupported(error)
                    ? { skipped: 'This Nuvio server does not support this section' }
                    : { skipped: errText(error) }
            }
        }
        return { sections: preview, targetFingerprint }
    }
    if (args.driverOverride) return run(args.driverOverride, args.tokenOverride ?? 'test-token')
    return withNuvioToken(args.targetAccountId, args.targetConnection, run)
}

export async function applyTransferSections(args: {
    sections: TransferSections; targetAccountId: string; targetConnection: Connection; targetIndex: number;
    mode: Mode; include: TransferSectionKey[]
    expectedTargetFingerprint?: string
    driverOverride?: TransferDriver; tokenOverride?: string
}): Promise<TransferImportResult> {
    const sections = args.sections
    const wanted = new Set(presentSections(sections, args.include))
    const result: TransferImportResult = {}
    let mergedPluginsForMirror: NuvioPluginDescriptor[] | undefined
    let profilesForMirror: Array<Record<string, unknown>> = []

    const run = async (driver: TransferDriver, token: string) => {
        // Fresh roster first: abort everything if unreadable / target missing.
        const profiles = await driver.pullProfiles(token, { fresh: true })
        if (!Array.isArray(profiles) || !profiles.some(p => profileRowIndex(p) === args.targetIndex)) {
            throw new Error('destination profile no longer exists')
        }
        profilesForMirror = profiles
        const targetIndex = args.targetIndex
        // Drift check BEFORE any write, across ALL selected sections.
        if (args.expectedTargetFingerprint !== undefined) {
            assertTargetUnchanged(args.expectedTargetFingerprint, await computeTransferTargetFingerprint(driver, token, {
                profiles, targetIndex, wanted, sections, mode: args.mode,
            }))
        }

        // addons → plugins → collections → home (shared LAST) → profileSettings → profile
        if (wanted.has('addons')) {
            try {
                if (sharesPrimary(profiles, targetIndex, 'addons')) {
                    result.addons = { status: 'skipped', reason: 'Target shares primary addons - skipped (shares primary: switch target or disable in Nuvio app)' }
                } else if (args.mode === 'replace' && (sections.addons?.length ?? 0) === 0) {
                    result.addons = { status: 'skipped', reason: 'Replace refused: source has no addons (would wipe the target)' }
                } else if ((sections.addons?.length ?? 0) === 0) {
                    result.addons = { status: 'unchanged' }
                } else {
                    const target = addonRowsFromRaw(await driver.readAddons(token, targetIndex))
                    const source = (sections.addons ?? []).map((r, i) => ({ ...r, sort_order: i }))
                    const merged = mergeNuvioAddonRows(source, target, args.mode)
                    const canonical = mergeNuvioAddonRows([], target, 'merge').rows
                    if (eqJson(merged.rows, canonical)) result.addons = { status: 'unchanged' }
                    else {
                        await driver.writeAddons(token, merged.rows.map(descriptorFromNuvioRow), targetIndex)
                        result.addons = { status: 'done', added: merged.added, kept: merged.kept }
                    }
                }
            } catch (error) {
                result.addons = isSharedProfileError(error)
                    ? { status: 'skipped', reason: errText(error) }
                    : isUnsupported(error)
                        ? { status: 'skipped', reason: 'This Nuvio server does not support addons sync' }
                        : { status: 'failed', reason: `Addons failed: ${errText(error)}` }
            }
        }

        if (wanted.has('plugins')) {
            try {
                if (sharesPrimary(profiles, targetIndex, 'plugins')) {
                    result.plugins = { status: 'skipped', reason: 'Target shares primary plugins - skipped (shares primary: switch target or disable in Nuvio app)' }
                } else if (args.mode === 'replace' && (sections.plugins?.length ?? 0) === 0) {
                    result.plugins = { status: 'skipped', reason: 'Replace refused: source has no plugins (would wipe the target)' }
                } else if ((sections.plugins?.length ?? 0) === 0) {
                    result.plugins = { status: 'unchanged' }
                } else {
                    const target = pluginRowsFromRaw(await driver.readPlugins(token, targetIndex))
                    const source = (sections.plugins ?? []).map((r, i) => ({ url: r.url, name: r.name, enabled: r.enabled, sort_order: i, repo_type: r.repo_type ?? undefined }))
                    const merged = mergePlugins(source, target, args.mode)
                    const canonical = mergePlugins([], target, 'merge').plugins
                    if (eqJson(merged.plugins, canonical)) result.plugins = { status: 'unchanged' }
                    else {
                        await driver.writePlugins(token, merged.plugins, targetIndex)
                        mergedPluginsForMirror = merged.plugins
                        result.plugins = { status: 'done', added: merged.added, kept: merged.kept }
                    }
                }
            } catch (error) {
                result.plugins = isSharedProfileError(error)
                    ? { status: 'skipped', reason: errText(error) }
                    : isUnsupported(error)
                        ? { status: 'skipped', reason: 'This Nuvio server does not support plugins sync' }
                        : { status: 'failed', reason: `Plugins failed: ${errText(error)}` }
            }
        }

        if (wanted.has('collections')) {
            try {
                const source = sections.collections ?? []
                if (args.mode === 'replace' && source.length === 0) {
                    result.collections = { status: 'skipped', reason: 'Replace refused: source has no collections (would wipe the target)' }
                } else if (args.mode === 'merge' && source.length === 0) {
                    result.collections = { status: 'unchanged' }
                } else {
                    const parsed = parseRawCollections(await driver.readCollectionsRaw(token, targetIndex))
                    const target = parsed.exists ? (parsed.rawList ?? []) : []
                    const next = args.mode === 'replace' ? source.map(e => ({ ...e })) : mergeCollections(target, source)
                    if (parsed.exists && eqJson(next, target)) {
                        result.collections = { status: 'unchanged' }
                    } else {
                        await driver.writeCollections(token, next, targetIndex)
                        const back = parseRawCollections(await driver.readCollectionsRaw(token, targetIndex))
                        if (!back.exists || !back.rawList) throw new Error('Collections did not read back after saving')
                        // Replace baseline is what was written (`next`); Merge must
                        // still prove target-only unknown keys survived.
                        let mismatch: string | null
                        if (args.mode === 'replace') {
                            mismatch = collectionsUnknownKeyMismatch(next, back.rawList)
                            if (!mismatch) {
                                const writtenIds = next.map(e => String(e.id ?? '')).sort()
                                const backIds = back.rawList.map(e => String(e.id ?? '')).sort()
                                if (writtenIds.join('|') !== backIds.join('|')) mismatch = 'written collections were lost'
                            }
                        } else {
                            mismatch = parsed.exists ? collectionsUnknownKeyMismatch(target, back.rawList) : null
                        }
                        if (mismatch) throw new Error(`Collections saved but readback mismatch (${mismatch})`)
                        if (args.mode === 'replace') {
                            const counts = collectionCountsForReplace(target, source)
                            result.collections = { status: 'done', added: counts.added, kept: counts.kept, removed: counts.removed }
                        } else {
                            result.collections = { status: 'done', added: Math.max(0, next.length - target.length), kept: target.length }
                        }
                    }
                }
            } catch (error) {
                result.collections = isUnsupported(error)
                    ? { status: 'skipped', reason: 'This Nuvio server does not support collections sync' }
                    : { status: 'failed', reason: `Collections failed: ${errText(error)}` }
            }
        }

        if (wanted.has('home')) {
            const ordered = [...(sections.home ?? [])].sort((a, b) => HOME_PLATFORMS.indexOf(a.platform) - HOME_PLATFORMS.indexOf(b.platform))
            const platforms: string[] = []
            const reasons: string[] = []
            const skippedPlatforms: string[] = []
            let anyDone = false
            let anyFailed = false
            let anyUnsupported = false
            for (const entry of ordered) {
                platforms.push(entry.platform)
                try {
                    const parsed = parseRawHomeSettings(await driver.readHomeCatalogSettingsForPlatform(token, entry.platform, targetIndex))
                    if (parsed.malformed) throw new Error(`Home ${entry.platform} settings are malformed - reload before importing`)
                    const sourceSettings = entry.settings
                    const sourceItems = Array.isArray(sourceSettings.items) ? sourceSettings.items : []
                    if (args.mode === 'replace' && sourceItems.length === 0 && Object.keys(sourceSettings).length <= 1) {
                        reasons.push(`${entry.platform}: Replace refused (empty home settings would wipe the target)`); anyFailed = true; continue
                    }
                    const next = args.mode === 'replace' ? cloneJson(sourceSettings) : mergeHomeForTransfer(parsed.raw ?? {}, sourceSettings)
                    if (parsed.raw && eqJson(next, parsed.raw)) continue
                    await driver.writeHomeCatalogSettingsForPlatform(token, entry.platform, next, targetIndex)
                    const back = parseRawHomeSettings(await driver.readHomeCatalogSettingsForPlatform(token, entry.platform, targetIndex))
                    if (!back.raw) throw new Error(`Home ${entry.platform} did not read back after saving`)
                    // Replace baseline is what was written (`next`); Merge must
                    // still prove target-only unknown keys survived.
                    let mismatch: string | null
                    if (args.mode === 'replace') {
                        mismatch = homeUnknownKeyMismatch(next, back.raw)
                        if (!mismatch) {
                            // Unknown-key check skips items with no match; a dropped
                            // written row must still fail (compare item identity sets).
                            const writtenKeys = (Array.isArray(next.items) ? next.items as Array<Record<string, unknown>> : []).filter(isPlainObject).map(homeItemKey).sort()
                            const backKeys = (Array.isArray(back.raw.items) ? back.raw.items as Array<Record<string, unknown>> : []).filter(isPlainObject).map(homeItemKey).sort()
                            if (writtenKeys.join('|') !== backKeys.join('|')) mismatch = 'written home items were lost'
                        }
                    } else {
                        mismatch = parsed.raw ? homeUnknownKeyMismatch(parsed.raw, back.raw) : null
                    }
                    if (mismatch) throw new Error(`Home ${entry.platform} saved but readback mismatch (${mismatch})`)
                    anyDone = true
                } catch (error) {
                    if (isUnsupported(error)) { anyUnsupported = true; skippedPlatforms.push(entry.platform); reasons.push(`${entry.platform}: This Nuvio server does not support home catalog sync`) }
                    else { anyFailed = true; reasons.push(`${entry.platform}: ${errText(error)}`) }
                }
            }
            result.home = anyFailed
                ? { status: 'failed', reason: `${anyDone ? 'Partial failure: ' : ''}${reasons.join('; ')}`, platforms, ...(skippedPlatforms.length ? { skippedPlatforms } : {}) }
                : anyDone
                    ? { status: 'done', platforms, ...(reasons.length ? { reason: reasons.join('; ') } : {}), ...(skippedPlatforms.length ? { skippedPlatforms } : {}) }
                    : anyUnsupported
                        ? { status: 'skipped', reason: reasons.join('; ') || 'This Nuvio server does not support home catalog sync', platforms, ...(skippedPlatforms.length ? { skippedPlatforms } : {}) }
                        : { status: 'unchanged', platforms, ...(reasons.length ? { reason: reasons.join('; ') } : {}), ...(skippedPlatforms.length ? { skippedPlatforms } : {}) }
        }

        if (wanted.has('profileSettings')) {
            const ordered = [...(sections.profileSettings ?? [])].sort((a, b) => PROFILE_SETTINGS_PLATFORMS.indexOf(a.platform) - PROFILE_SETTINGS_PLATFORMS.indexOf(b.platform))
            const platforms: string[] = []
            const reasons: string[] = []
            const skippedPlatforms: string[] = []
            let anyDone = false
            let anyFailed = false
            let anyUnsupported = false
            for (const entry of ordered) {
                platforms.push(entry.platform)
                try {
                    if (args.mode === 'replace' && Object.keys(entry.settings).length === 0) {
                        reasons.push(`${entry.platform}: Replace refused (empty app settings would wipe the target)`); anyFailed = true; continue
                    }
                    const parsed = parseSettingsBlobRows(await driver.readProfileSettingsBlob(token, entry.platform, targetIndex))
                    const base = parsed.settings ?? {}
                    const next = args.mode === 'replace' ? cloneJson(entry.settings) : mergeSettingsJson(base, entry.settings)
                    if (!parsed.noRow && parsed.settings && eqJson(next, parsed.settings)) continue
                    await driver.writeProfileSettingsBlob(token, entry.platform, next, targetIndex)
                    const back = parseSettingsBlobRows(await driver.readProfileSettingsBlob(token, entry.platform, targetIndex))
                    // Deep readback: every written key must come back with a
                    // canonically equal value, nested values included. A
                    // top-level key that merely exists is not proof the
                    // written settings landed.
                    if (!back.settings) {
                        if (Object.keys(next).length > 0) throw new Error(`App settings ${entry.platform} did not read back after saving`)
                    } else {
                        const mutated = Object.keys(next).some(k => canonicalJsonStringify(back.settings?.[k]) !== canonicalJsonStringify(next[k]))
                        if (mutated) throw new Error(`App settings ${entry.platform} did not read back after saving`)
                    }
                    anyDone = true
                } catch (error) {
                    if (isUnsupported(error)) { anyUnsupported = true; skippedPlatforms.push(entry.platform); reasons.push(`${entry.platform}: This Nuvio server does not support app settings sync`) }
                    else { anyFailed = true; reasons.push(`${entry.platform}: ${errText(error)}`) }
                }
            }
            result.profileSettings = anyFailed
                ? { status: 'failed', reason: `${anyDone ? 'Partial failure: ' : ''}${reasons.join('; ')}`, platforms, ...(skippedPlatforms.length ? { skippedPlatforms } : {}) }
                : anyDone
                    ? { status: 'done', platforms, ...(reasons.length ? { reason: reasons.join('; ') } : {}), ...(skippedPlatforms.length ? { skippedPlatforms } : {}) }
                    : anyUnsupported
                        ? { status: 'skipped', reason: reasons.join('; ') || 'This Nuvio server does not support app settings sync', platforms, ...(skippedPlatforms.length ? { skippedPlatforms } : {}) }
                        : { status: 'unchanged', platforms, ...(reasons.length ? { reason: reasons.join('; ') } : {}), ...(skippedPlatforms.length ? { skippedPlatforms } : {}) }
        }

        if (wanted.has('profile')) {
            try {
                const fileProfile = sections.profile ?? {}
                const fresh = await driver.pullProfiles(token, { fresh: true })
                if (!Array.isArray(fresh) || !fresh.some(p => profileRowIndex(p) === targetIndex)) {
                    result.profile = { status: 'failed', reason: 'destination profile no longer exists' }
                } else {
                    const projected = fresh.map(rosterProjection)
                    const targetPos = projected.findIndex(r => r.profile_index === targetIndex)
                    const before = { ...projected[targetPos] }
                    const patched = { ...projected[targetPos] }
                    for (const [key, value] of Object.entries(fileProfile)) {
                        if (value === undefined) continue
                        if (key === 'avatar_url' && (value === null || value === '')) delete patched.avatar_url
                        else patched[key] = value
                    }
                    if (eqJson(patched, before)) {
                        result.profile = { status: 'unchanged' }
                    } else {
                        projected[targetPos] = patched
                        await driver.pushProfileRoster(token, projected)
                        const back = await driver.pullProfiles(token, { fresh: true })
                        const landed = back.find(p => profileRowIndex(p) === targetIndex)
                        if (!landed) throw new Error('Profile did not read back after saving')
                        const backProj = rosterProjection(landed)
                        for (const [key, value] of Object.entries(fileProfile)) {
                            if (value === undefined) continue
                            if (key === 'avatar_url' && (value === null || value === '')) continue
                            if (!eqJson(backProj[key], value)) throw new Error('Profile saved but a field did not read back')
                        }
                        result.profile = { status: 'done' }
                    }
                }
            } catch (error) {
                result.profile = isUnsupported(error)
                    ? { status: 'skipped', reason: 'This Nuvio server does not support profile sync' }
                    : { status: 'failed', reason: `Profile failed: ${errText(error)}` }
            }
        }
    }
    if (args.driverOverride) await run(args.driverOverride, args.tokenOverride ?? 'test-token')
    else await withNuvioToken(args.targetAccountId, args.targetConnection, run)

    if (!args.driverOverride && mergedPluginsForMirror && result.plugins?.status === 'done') {
        await mirrorClaimedPlugins({ connection: args.targetConnection, targetIndex: args.targetIndex, profiles: profilesForMirror, plugins: mergedPluginsForMirror })
    }
    return result
}

export async function importProfileTransfer(args: {
    file: TransferFile; targetAccountId: string; targetConnection: Connection; targetIndex: number;
    mode: Mode; include: TransferSectionKey[]
    expectedTargetFingerprint?: string
    driverOverride?: TransferDriver; tokenOverride?: string
}): Promise<TransferImportResult> {
    return applyTransferSections({
        sections: args.file.sections,
        targetAccountId: args.targetAccountId,
        targetConnection: args.targetConnection,
        targetIndex: args.targetIndex,
        mode: args.mode,
        include: args.include,
        expectedTargetFingerprint: args.expectedTargetFingerprint,
        driverOverride: args.driverOverride,
        tokenOverride: args.tokenOverride,
    })
}

/**
 * Collect exportable sections from a live profile row. Section contract:
 * profile, addons and plugins are REQUIRED (core RPCs every server has; a
 * failure aborts the export). Collections, home and profileSettings are
 * OPTIONAL (newer RPCs): a 404/PGRST202 from an individual optional
 * section/platform skips just that platform and records it in
 * `skippedPlatforms`; a section is recorded in `skippedSections` only when
 * every platform of it was skipped (or, for collections, its sole RPC was
 * unsupported). Malformed blobs and any other error still abort fail-closed.
 */
export async function collectTransferExportSections(args: {
    driver: TransferDriver; token: string; row: Record<string, unknown>; sourceIndex: number; include: TransferSectionKey[]
}): Promise<{ sections: TransferSections; strippedKeys: number; skippedSections: TransferSectionKey[]; skippedPlatforms: string[] }> {
    const { driver, token, row, sourceIndex } = args
    const include = new Set(args.include)
    const sections: TransferSections = {}
    const skippedSections: TransferSectionKey[] = []
    const skippedPlatforms: string[] = []
    let strippedKeys = 0
    const stripBlob = (value: Record<string, unknown>): Record<string, unknown> => {
        const { value: clean, stripped } = stripCredentialKeys(value)
        strippedKeys += stripped
        return clean as Record<string, unknown>
    }
    const noteSkipped = (key: TransferSectionKey) => { if (!skippedSections.includes(key)) skippedSections.push(key) }
    if (include.has('profile')) sections.profile = buildProfileSection(row)
    if (include.has('addons')) {
        sections.addons = addonRowsFromRaw(await driver.readAddons(token, sourceIndex))
            .map(r => ({ url: r.url, name: r.name, enabled: r.enabled }))
    }
    if (include.has('plugins')) {
        sections.plugins = pluginRowsFromRaw(await driver.readPlugins(token, sourceIndex))
            .map(r => ({ url: r.url, name: r.name, enabled: r.enabled, repo_type: r.repo_type ?? null }))
    }
    if (include.has('collections')) {
        try {
            const parsed = parseRawCollections(await driver.readCollectionsRaw(token, sourceIndex))
            if (parsed.exists) sections.collections = (parsed.rawList ?? []).map(entry => stripBlob(entry))
        } catch (error) {
            if (!isUnsupported(error)) throw error
            noteSkipped('collections')
        }
    }
    if (include.has('home')) {
        const home: NonNullable<TransferSections['home']> = []
        for (const platform of HOME_PLATFORMS) {
            try {
                const parsed = parseRawHomeSettings(await driver.readHomeCatalogSettingsForPlatform(token, platform, sourceIndex))
                if (parsed.malformed) throw new Error(`Home ${platform} settings are malformed - uncheck Home catalog settings or fix them in Nuvio`)
                if (parsed.noRow || !parsed.raw) continue
                home.push({ platform, settings: stripBlob(parsed.raw) })
            } catch (error) {
                if (!isUnsupported(error)) throw error
                skippedPlatforms.push(`home:${platform}`)
            }
        }
        if (home.length) sections.home = home
        else if (skippedPlatforms.some(entry => entry.startsWith('home:'))) noteSkipped('home')
    }
    if (include.has('profileSettings')) {
        const blobs: NonNullable<TransferSections['profileSettings']> = []
        for (const platform of PROFILE_SETTINGS_PLATFORMS) {
            try {
                const parsed = parseSettingsBlobRows(await driver.readProfileSettingsBlob(token, platform, sourceIndex))
                if (parsed.noRow || !parsed.settings) continue
                blobs.push({ platform, settings: stripBlob(parsed.settings) })
            } catch (error) {
                if (!isUnsupported(error)) throw error
                skippedPlatforms.push(`profileSettings:${platform}`)
            }
        }
        if (blobs.length) sections.profileSettings = blobs
        else if (skippedPlatforms.some(entry => entry.startsWith('profileSettings:'))) noteSkipped('profileSettings')
    }
    return { sections, strippedKeys, skippedSections, skippedPlatforms }
}

export async function exportNuvioProfile(args: {
    accountId: string; connection: Connection; sourceIndex: number; include: TransferSectionKey[]
}): Promise<{ file: TransferFile; presentSections: TransferSectionKey[]; strippedKeys: number; skippedSections: TransferSectionKey[]; skippedPlatforms: string[] }> {
    return withNuvioToken(args.accountId, args.connection, async (driver, token) => {
        const profiles = await driver.pullProfiles(token, { fresh: true })
        const row = Array.isArray(profiles) ? profiles.find(p => profileRowIndex(p) === args.sourceIndex) : undefined
        if (!row) throw new Error('Source profile no longer exists')
        const { sections, strippedKeys, skippedSections, skippedPlatforms } = await collectTransferExportSections({
            driver, token, row, sourceIndex: args.sourceIndex, include: args.include,
        })
        const file: TransferFile = {
            format: TRANSFER_FORMAT,
            version: 1,
            exported_at: new Date().toISOString(),
            source: { profile_name: typeof row.name === 'string' ? row.name.slice(0, 200) : undefined },
            sections,
        }
        return { file, presentSections: presentSections(sections), strippedKeys, skippedSections, skippedPlatforms }
    })
}

/** Same-login copy: materialize source sections live, then run the same apply core. */
export async function copyProfileSectionsWithinLogin(args: {
    accountId: string; connection: Connection; sourceIndex: number; targetIndex: number;
    mode: Mode; include: TransferSectionKey[]
    expectedTargetFingerprint?: string
    driverOverride?: TransferDriver; tokenOverride?: string
}): Promise<TransferImportResult> {
    if (args.sourceIndex === args.targetIndex) throw new Error('Source and target profiles must differ')
    // With an injected driver (tests), export+apply share it; otherwise the
    // production path re-reads via token auth as before.
    if (args.driverOverride) {
        const token = args.tokenOverride ?? 'test-token'
        const driver = args.driverOverride
        const profiles = await driver.pullProfiles(token, { fresh: true })
        const row = Array.isArray(profiles) ? profiles.find(p => profileRowIndex(p) === args.sourceIndex) : undefined
        if (!row) throw new Error('Source profile no longer exists')
        const { sections, skippedSections, skippedPlatforms } = await collectTransferExportSections({ driver, token, row, sourceIndex: args.sourceIndex, include: args.include })
        const applied = await applyTransferSections({
            sections,
            targetAccountId: args.accountId,
            targetConnection: args.connection,
            targetIndex: args.targetIndex,
            mode: args.mode,
            include: args.include,
            expectedTargetFingerprint: args.expectedTargetFingerprint,
            driverOverride: driver,
            tokenOverride: token,
        })
        return withExportSkips(applied, skippedSections, skippedPlatforms)
    }
    const { file, skippedSections, skippedPlatforms } = await exportNuvioProfile({ accountId: args.accountId, connection: args.connection, sourceIndex: args.sourceIndex, include: args.include })
    const applied = await applyTransferSections({
        sections: file.sections,
        targetAccountId: args.accountId,
        targetConnection: args.connection,
        targetIndex: args.targetIndex,
        mode: args.mode,
        include: args.include,
        expectedTargetFingerprint: args.expectedTargetFingerprint,
    })
    return withExportSkips(applied, skippedSections, skippedPlatforms)
}

/** Surface export-side unsupported sections/platforms as skipped outcomes. */
function withExportSkips(result: TransferImportResult, skippedSections: TransferSectionKey[], skippedPlatforms: string[]): TransferImportResult {
    const out: TransferImportResult = { ...result }
    for (const key of skippedSections) {
        if (!out[key]) out[key] = { status: 'skipped', reason: 'This Nuvio server does not support this section' }
    }
    for (const entry of skippedPlatforms) {
        const key = entry.split(':')[0] as TransferSectionKey
        const current = out[key]
        if (current && current.status !== 'skipped' && current.status !== 'failed') {
            const platform = entry.split(':')[1] ?? entry
            out[key] = {
                ...current,
                reason: [...(current.reason ? [current.reason] : []), `${entry}: This Nuvio server does not support this platform`].join('; '),
                skippedPlatforms: [...new Set([...(current.skippedPlatforms ?? []), platform])],
            }
        }
    }
    return out
}

export function transferFilename(profileName: string, date = new Date()): string {
    const ymd = `${date.getUTCFullYear()}${String(date.getUTCMonth() + 1).padStart(2, '0')}${String(date.getUTCDate()).padStart(2, '0')}`
    return `nuvio-profile-${slugifyProfileName(profileName)}-${ymd}.json`
}
