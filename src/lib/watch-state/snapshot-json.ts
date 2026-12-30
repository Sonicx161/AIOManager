import { MIN_PLAUSIBLE_WATCH_MS } from '../watch-time.ts'
import { parseWatchIdentity } from './jellyfin-records.ts'
import { isRecord, watchFingerprint } from './records.ts'
import type { WatchSnapshotPlatform, WatchStateRecord, WatchStateSnapshot } from './types.ts'

export const FILE_WATCH_SOURCE_ID = '__json_file__'

const MAX_TEXT_LENGTH = 25 * 1024 * 1024
const MAX_RECORDS = 200_000
const MAX_SNAPSHOT_NOTES = 100
const MAX_NOTE_LENGTH = 500
const MAX_RECORD_NOTES = 100
const MAX_IDENTITIES = 16

export interface WatchStateSnapshotFile {
    format: 'aiomanager-watch-state'
    version: 1
    exportedAt: string
    source: { platform: 'stremio' | 'nuvio' | 'jellyfin'; complete: boolean }
    notes: string[]
    records: WatchStateSnapshotRecordFile[]
}

export type WatchStateSnapshotRecordFile = {
    id: string
    title: string
    seriesTitle?: string
    episodeTitle?: string
    type: 'movie' | 'episode' | 'unknown'
    identities: string[]
    season?: number
    episode?: number
    watched?: boolean
    positionMs?: number
    durationMs?: number
    playedAt: number | null
    resumePlayedAt?: number | null
    dateConfidence?: 'exact' | 'estimated'
    invalidWatchState?: true
    resumeSlot?: true
    playCount?: number
    rating?: number
    favorite?: true
    unmodified?: boolean
    notes?: string[]
}

const INVALID_MESSAGE = 'This file is not a valid AIOManager watch-state backup.'
const NEWER_MESSAGE = 'This backup was made by a newer version of AIOManager.'
const EXPORT_MESSAGE = 'This watch state cannot be exported as a backup.'

export class WatchSnapshotError extends Error {
    constructor(message: string = INVALID_MESSAGE) {
        super(message)
        this.name = 'WatchSnapshotError'
    }
}

const TOP_LEVEL_KEYS = new Set(['format', 'version', 'exportedAt', 'source', 'notes', 'records'])
const SOURCE_KEYS = new Set(['platform', 'complete'])
const RECORD_KEYS = new Set([
    'id', 'title', 'seriesTitle', 'episodeTitle', 'type', 'identities', 'season', 'episode',
    'watched', 'positionMs', 'durationMs', 'playedAt', 'resumePlayedAt', 'dateConfidence',
    'invalidWatchState', 'resumeSlot', 'playCount', 'rating', 'favorite', 'unmodified', 'notes',
])
const PLATFORMS = new Set(['stremio', 'nuvio', 'jellyfin'])

function fail(message: string = INVALID_MESSAGE): never {
    throw new WatchSnapshotError(message)
}

function assertNoUnknownKeys(value: Record<string, unknown>, allowed: Set<string>, message?: string): void {
    for (const key of Object.keys(value)) if (!allowed.has(key)) fail(message)
}

function boundedString(value: unknown, min: number, max: number, message?: string): string {
    if (typeof value !== 'string' || value.length < min || value.length > max) fail(message)
    return value as string
}

function boundedNotes(value: unknown, maxCount: number, message?: string): string[] {
    if (!Array.isArray(value) || value.length > maxCount) fail(message)
    for (const note of value) boundedString(note, 0, MAX_NOTE_LENGTH, message)
    return [...(value as string[])]
}

function safeNonNegativeInt(value: unknown, message?: string): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) fail(message)
    return value as number
}

function validatePlayedAt(value: unknown, message?: string): number | null {
    if (value === null) return null
    if (typeof value !== 'number' || !Number.isSafeInteger(value)
        || value < MIN_PLAUSIBLE_WATCH_MS || value > Date.now() + 86_400_000) fail(message)
    return value as number
}

function validateRecordForm(value: unknown, message?: string): WatchStateSnapshotRecordFile {
    if (!isRecord(value)) fail(message)
    assertNoUnknownKeys(value as Record<string, unknown>, RECORD_KEYS, message)
    const rec = value as Record<string, unknown>
    for (const required of ['id', 'title', 'type', 'identities', 'playedAt']) {
        if (!(required in rec)) fail(message)
    }
    const id = boundedString(rec.id, 1, 512, message)
    const title = boundedString(rec.title, 1, 1000, message)
    const seriesTitle = rec.seriesTitle !== undefined ? boundedString(rec.seriesTitle, 0, 1000, message) : undefined
    const episodeTitle = rec.episodeTitle !== undefined ? boundedString(rec.episodeTitle, 0, 1000, message) : undefined
    const type = rec.type
    if (type !== 'movie' && type !== 'episode' && type !== 'unknown') fail(message)
    if (!Array.isArray(rec.identities) || rec.identities.length > MAX_IDENTITIES) fail(message)
    const identities: string[] = []
    const seenIdentities = new Set<string>()
    const providerOwners = new Map<string, string>()
    for (const rawIdentity of rec.identities as unknown[]) {
        const identity = boundedString(rawIdentity, 1, 512, message)
        if (seenIdentities.has(identity)) fail(message)
        seenIdentities.add(identity)
        const parsed = parseWatchIdentity(identity)
        if (!parsed || parsed.type !== (type as string)) fail(message)
        if (type === 'episode') {
            if (parsed.season !== rec.season || parsed.episode !== rec.episode) fail(message)
        } else if (parsed.season !== undefined || parsed.episode !== undefined) {
            fail(message)
        }
        const provider = identity.split(':').slice(0, 2).join(':')
        const existing = providerOwners.get(provider)
        if (existing !== undefined && existing !== identity) fail(message)
        providerOwners.set(provider, identity)
        identities.push(identity)
    }
    if (type === 'unknown' && identities.length > 0) fail(message)
    const season = rec.season !== undefined ? safeNonNegativeInt(rec.season, message) : undefined
    let episode: number | undefined
    if (rec.episode !== undefined) {
        episode = safeNonNegativeInt(rec.episode, message)
        if (episode < 1) fail(message)
    }
    if (type === 'episode' && identities.length > 0 && (season === undefined || episode === undefined)) fail(message)
    let watched: boolean | undefined
    if (rec.watched !== undefined) {
        if (typeof rec.watched !== 'boolean') fail(message)
        watched = rec.watched as boolean
    }
    const positionMs = rec.positionMs !== undefined ? safeNonNegativeInt(rec.positionMs, message) : undefined
    const durationMs = rec.durationMs !== undefined ? safeNonNegativeInt(rec.durationMs, message) : undefined
    const playedAt = validatePlayedAt(rec.playedAt, message)
    const resumePlayedAt = rec.resumePlayedAt !== undefined ? validatePlayedAt(rec.resumePlayedAt, message) : undefined
    let dateConfidence: 'exact' | 'estimated' | undefined
    if (rec.dateConfidence !== undefined) {
        if (rec.dateConfidence !== 'exact' && rec.dateConfidence !== 'estimated') fail(message)
        dateConfidence = rec.dateConfidence as 'exact' | 'estimated'
    }
    if (rec.invalidWatchState !== undefined && rec.invalidWatchState !== true) fail(message)
    if (rec.resumeSlot !== undefined && rec.resumeSlot !== true) fail(message)
    const playCount = rec.playCount !== undefined ? safeNonNegativeInt(rec.playCount, message) : undefined
    let rating: number | undefined
    if (rec.rating !== undefined) {
        if (typeof rec.rating !== 'number' || !Number.isFinite(rec.rating) || rec.rating <= 0 || rec.rating > 10) fail(message)
        rating = rec.rating as number
    }
    if (rec.favorite !== undefined && rec.favorite !== true) fail(message)
    let unmodified: boolean | undefined
    if (rec.unmodified !== undefined) {
        if (typeof rec.unmodified !== 'boolean') fail(message)
        unmodified = rec.unmodified as boolean
    }
    const notes = rec.notes !== undefined ? boundedNotes(rec.notes, MAX_RECORD_NOTES, message) : undefined
    const form: WatchStateSnapshotRecordFile = { id, title, type: type as WatchStateSnapshotRecordFile['type'], identities, playedAt }
    if (seriesTitle !== undefined) form.seriesTitle = seriesTitle
    if (episodeTitle !== undefined) form.episodeTitle = episodeTitle
    if (season !== undefined) form.season = season
    if (episode !== undefined) form.episode = episode
    if (watched !== undefined) form.watched = watched
    if (positionMs !== undefined) form.positionMs = positionMs
    if (durationMs !== undefined) form.durationMs = durationMs
    if ('resumePlayedAt' in rec) form.resumePlayedAt = resumePlayedAt ?? null
    if (dateConfidence !== undefined) form.dateConfidence = dateConfidence
    if (rec.invalidWatchState === true) form.invalidWatchState = true
    if (rec.resumeSlot === true) form.resumeSlot = true
    if (playCount !== undefined) form.playCount = playCount
    if (rating !== undefined) form.rating = rating
    if (rec.favorite === true) form.favorite = true
    if (unmodified !== undefined) form.unmodified = unmodified
    if (notes !== undefined) form.notes = notes
    return form
}

function recordToForm(record: WatchStateRecord): WatchStateSnapshotRecordFile {
    const form: WatchStateSnapshotRecordFile = {
        id: record.id,
        title: record.title,
        type: record.type,
        identities: [...record.identities],
        playedAt: record.playedAt,
    }
    if (record.seriesTitle !== undefined) form.seriesTitle = record.seriesTitle
    if (record.episodeTitle !== undefined) form.episodeTitle = record.episodeTitle
    if (record.season !== undefined) form.season = record.season
    if (record.episode !== undefined) form.episode = record.episode
    if (record.watched !== undefined) form.watched = record.watched
    if (record.positionMs !== undefined) form.positionMs = record.positionMs
    if (record.durationMs !== undefined) form.durationMs = record.durationMs
    if (record.resumePlayedAt !== undefined) form.resumePlayedAt = record.resumePlayedAt
    if (record.dateConfidence !== undefined) form.dateConfidence = record.dateConfidence
    if (record.invalidWatchState === true) form.invalidWatchState = true
    if (record.resumeSlot === true) form.resumeSlot = true
    if (record.playCount !== undefined) form.playCount = record.playCount
    if (record.rating !== undefined) form.rating = record.rating
    if (record.favorite === true) form.favorite = true
    if (record.unmodified !== undefined) form.unmodified = record.unmodified
    if (record.notes !== undefined) form.notes = [...record.notes]
    return form
}

function platformFromScope(scope: unknown): WatchSnapshotPlatform | undefined {
    if (typeof scope !== 'string') return undefined
    for (const platform of PLATFORMS) if ((scope as string).startsWith(`${platform}:`)) return platform as WatchSnapshotPlatform
    return undefined
}

function validPlatform(value: unknown): WatchSnapshotPlatform | undefined {
    return typeof value === 'string' && PLATFORMS.has(value) ? value as WatchSnapshotPlatform : undefined
}

// The platform named in a backup must be unambiguous: the scope prefix on a
// remote snapshot, an explicit caller-supplied platform, and the platform
// recorded on a snapshot parsed from a file (`file:` scope) must all agree.
function exportPlatform(snapshot: WatchStateSnapshot, explicit: WatchSnapshotPlatform | undefined): WatchSnapshotPlatform {
    if (explicit !== undefined && !validPlatform(explicit)) fail(EXPORT_MESSAGE)
    const candidates = [platformFromScope(snapshot.scope), explicit, validPlatform(snapshot.sourcePlatform)]
        .filter((value): value is WatchSnapshotPlatform => value !== undefined)
    if (candidates.length === 0 || candidates.some(value => value !== candidates[0])) fail(EXPORT_MESSAGE)
    return candidates[0]
}

export function serializeWatchSnapshot(snapshot: WatchStateSnapshot, exportedAt: Date = new Date(), platform?: WatchSnapshotPlatform): string {
    if (!isRecord(snapshot) || !Array.isArray(snapshot.records) || snapshot.records.length > MAX_RECORDS) fail(EXPORT_MESSAGE)
    if (typeof snapshot.complete !== 'boolean') fail(EXPORT_MESSAGE)
    if (!exportedAt || !Number.isFinite(exportedAt.getTime())) fail(EXPORT_MESSAGE)
    let notes: string[]
    let forms: WatchStateSnapshotRecordFile[]
    try {
        notes = boundedNotes(snapshot.notes, MAX_SNAPSHOT_NOTES, EXPORT_MESSAGE)
        forms = snapshot.records.map(record => validateRecordForm(recordToForm(record), EXPORT_MESSAGE))
    } catch (error) {
        if (error instanceof WatchSnapshotError) throw new WatchSnapshotError(EXPORT_MESSAGE)
        throw error
    }
    const seenIds = new Set<string>()
    for (const form of forms) {
        if (seenIds.has(form.id)) fail(EXPORT_MESSAGE)
        seenIds.add(form.id)
    }
    const file: WatchStateSnapshotFile = {
        format: 'aiomanager-watch-state',
        version: 1,
        exportedAt: exportedAt.toISOString(),
        source: { platform: exportPlatform(snapshot, platform), complete: snapshot.complete },
        notes,
        records: forms,
    }
    return JSON.stringify(file, null, 2)
}

export async function parseWatchSnapshot(text: string): Promise<WatchStateSnapshot> {
    if (typeof text !== 'string' || text.length > MAX_TEXT_LENGTH) fail()
    let parsed: unknown
    try {
        parsed = JSON.parse(text)
    } catch {
        fail()
    }
    if (!isRecord(parsed)) fail()
    const top = parsed as Record<string, unknown>
    if (typeof top.version === 'number' && top.version > 1) fail(NEWER_MESSAGE)
    assertNoUnknownKeys(top, TOP_LEVEL_KEYS)
    if (top.format !== 'aiomanager-watch-state') fail()
    if (top.version !== 1) fail()
    if (typeof top.exportedAt !== 'string' || !Number.isFinite(Date.parse(top.exportedAt))) fail()
    if (!isRecord(top.source)) fail()
    assertNoUnknownKeys(top.source as Record<string, unknown>, SOURCE_KEYS)
    const source = top.source as Record<string, unknown>
    if (typeof source.platform !== 'string' || !PLATFORMS.has(source.platform)) fail()
    if (typeof source.complete !== 'boolean') fail()
    const notes = boundedNotes(top.notes, MAX_SNAPSHOT_NOTES)
    if (!Array.isArray(top.records) || top.records.length > MAX_RECORDS) fail()
    const forms: WatchStateSnapshotRecordFile[] = []
    const seenIds = new Set<string>()
    for (const rawRecord of top.records as unknown[]) {
        const form = validateRecordForm(rawRecord)
        if (seenIds.has(form.id)) fail()
        seenIds.add(form.id)
        forms.push(form)
    }
    const platform = source.platform as 'stremio' | 'nuvio' | 'jellyfin'
    const fileScope = `file:${await watchFingerprint({ platform, records: forms })}`
    const records: WatchStateRecord[] = []
    for (const form of forms) {
        const fingerprint = await watchFingerprint({ scope: fileScope, record: form })
        records.push({ ...form, identities: [...form.identities], ...(form.notes !== undefined ? { notes: [...form.notes] } : {}), fingerprint })
    }
    return {
        connectionId: FILE_WATCH_SOURCE_ID,
        label: 'JSON backup',
        subject: 'JSON backup',
        scope: fileScope,
        records,
        complete: source.complete as boolean,
        notes: [...notes],
        sourcePlatform: platform,
    }
}
