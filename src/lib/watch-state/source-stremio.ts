import type { MigrationProgress, WatchStateRecord, WatchStateSnapshot, WatchStateSource } from './types.ts'
import { canonicalWatchIdentity, sourceTime, watchFingerprint } from './records.ts'
import { decodeWatchedBitfield, isWellFormedWatchedField, resolveWatchedEpisodeIndices } from '../watched-bitfield.ts'
import { episodeDateKey, exactEpisodeDates, type WatchEventDateLike } from './event-dates.ts'
import { isLiveLibraryRow } from '../stremio-liveness.ts'
import { newestLibraryRows } from '../stremio-library-rows.ts'

export interface StremioSeriesVideo {
    id: string
    season?: number | null
    episode?: number | null
}

export interface StremioWatchSourceOptions {
    connectionId: string
    label: string
    subject: string
    scope: string
    open(signal: AbortSignal): Promise<{ request: (body: Record<string, unknown>, signal: AbortSignal) => Promise<unknown> }>
    seriesVideos?(id: string): Promise<StremioSeriesVideo[] | null>
    readSeriesVideos?(id: string, type: string, signal?: AbortSignal, watchedField?: string): Promise<StremioSeriesVideo[] | null>
    safeBitfieldVideos?(id: string, type: string, signal?: AbortSignal): Promise<{ videos: StremioSeriesVideo[]; fetchedAt: number; source: string } | null>
    /** AIOManager's own watch-event log for this login; supplies exact per-episode dates Stremio does not store. */
    watchEvents?(): readonly WatchEventDateLike[]
    /** True when the user deleted this item from AIOManager Activity and the row was not watched again since. */
    isDeletedItem?(itemId: string, rowMtimeMs: number): boolean
}

const EVENT_CLOCK_TOLERANCE_MS = 5 * 60_000

const PROVIDER_ITEM_ID = /^(?:tt\d{5,}|tmdb:\d+)$/
const MAX_LIBRARY_ITEMS = 10_000
const METADATA_CONCURRENCY = 4

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function finiteNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function intOrUndefined(value: unknown): number | undefined {
    return Number.isSafeInteger(value) ? (value as number) : undefined
}

function positiveDuration(value: unknown): number | null {
    const number = finiteNumber(value)
    return number !== null && number > 0 ? number : null
}

// A finished episode in the watched list keeps no resume point past 90% of a known length.
function isResumePosition(offset: number, duration: unknown, finished: boolean): boolean {
    const length = finiteNumber(duration) ?? 0
    return offset > 0 && !(finished && length > 0 && offset >= 0.9 * length)
}

function epochMs(value: unknown): number | null {
    const time = sourceTime(value)
    return time !== null && time >= 100_000_000_000 ? time : null
}

function libraryEntries(result: unknown): unknown[] {
    if (Array.isArray(result)) return result
    if (isRecord(result) && Array.isArray(result.library)) return result.library
    throw new Error('Stremio returned an unexpected library shape; nothing was interpreted as data.')
}

interface LibraryItem {
    raw: Record<string, unknown>
    id: string
    name: string
    kind: 'movie' | 'series' | null
    state: Record<string, unknown>
}

export function skippedNoIdRowsNote(count: number): string {
    return count === 1 ? '1 library entry without an id was skipped.' : `${count} library entries without an id were skipped.`
}

/** Null means the row has no usable id (junk other tools can leave behind): it can never be matched or imported, so callers skip it. */
function parseLibraryItem(entry: unknown): LibraryItem | null {
    if (!isRecord(entry)) return null
    const id = entry._id
    if (typeof id !== 'string' || !id) return null
    return {
        raw: entry,
        id,
        name: typeof entry.name === 'string' && entry.name ? entry.name : id,
        kind: entry.type === 'movie' ? 'movie' : entry.type === 'series' || entry.type === 'anime' ? 'series' : null,
        state: isRecord(entry.state) ? entry.state : {},
    }
}

function hasAnyState(state: Record<string, unknown>): boolean {
    if (positiveDuration(state.timeOffset) !== null) return true
    if ((finiteNumber(state.flaggedWatched) ?? 0) > 0) return true
    if ((finiteNumber(state.timesWatched) ?? 0) > 0) return true
    if (epochMs(state.lastWatched) !== null) return true
    if (typeof state.watched === 'string' && state.watched !== '') return true
    if (intOrUndefined(state.season) !== undefined || intOrUndefined(state.episode) !== undefined) return true
    if (typeof state.video_id === 'string' && state.video_id !== '') return true
    return false
}

function preservedItem(item: Record<string, unknown>): Record<string, unknown> {
    const clone: Record<string, unknown> = { ...item }
    delete clone._mtime
    return clone
}

async function itemFingerprint(scope: string, item: Record<string, unknown>, episode?: string): Promise<string> {
    return watchFingerprint(episode === undefined ? { scope, item: preservedItem(item) } : { scope, item: preservedItem(item), episode })
}

async function unmappedRecord(scope: string, item: LibraryItem, notes: string[]): Promise<WatchStateRecord> {
    return {
        id: `stremio:${item.id}`,
        title: item.name,
        type: 'unknown',
        identities: [],
        playedAt: null,
        notes,
        fingerprint: await itemFingerprint(scope, item.raw),
    }
}

// Count 0 with a flag that playing set (watch time reached Stremio's 70% of a known length) is an unmark;
// the same test decides the badge (imported-watch-state.ts resolveWatchBadgePct).
function flagFromPlaying(state: Record<string, unknown>): boolean {
    const length = finiteNumber(state.duration) ?? 0
    return length > 0 && (finiteNumber(state.overallTimeWatched) ?? 0) >= 0.7 * length
}

async function movieRecords(scope: string, item: LibraryItem): Promise<WatchStateRecord[]> {
    const identity = canonicalWatchIdentity('movie', item.id)
    if (!identity) return []
    const flaggedWatched = finiteNumber(item.state.flaggedWatched)
    const timesWatched = finiteNumber(item.state.timesWatched)
    const watched = (timesWatched !== null && timesWatched > 0) || (flaggedWatched !== null && flaggedWatched > 0 && !flagFromPlaying(item.state))
    const rawOffset = finiteNumber(item.state.timeOffset)
    const offset = rawOffset !== null && rawOffset > 0 ? Math.round(rawOffset) : null
    const lastWatchedAt = epochMs(item.state.lastWatched)
    if (!watched && offset === null && lastWatchedAt === null) return []
    const record: WatchStateRecord = {
        id: `movie:${item.id}`,
        title: item.name,
        type: 'movie',
        identities: [identity],
        watched,
        playedAt: lastWatchedAt,
        fingerprint: await itemFingerprint(scope, item.raw),
    }
    if (lastWatchedAt !== null) record.dateConfidence = 'exact'
    if (offset !== null) record.positionMs = offset
    const durationMs = positiveDuration(item.state.duration)
    if (durationMs !== null) record.durationMs = Math.round(durationMs)
    const playCount = intOrUndefined(timesWatched)
    if (playCount !== undefined && playCount >= 0) record.playCount = playCount
    return [record]
}

function verifiedResumeVideoId(itemId: string, season: number, episode: number, videoId: string | null, videos: StremioSeriesVideo[] | null): string | null {
    if (videos) {
        const matches = videos.filter(video => video.season === season && video.episode === episode)
        return matches.length === 1 && (!videoId || matches[0].id === videoId) ? matches[0].id : null
    }
    return videoId === `${itemId}:${season}:${episode}` ? videoId : null
}

interface EpisodeAccumulator {
    season?: number
    episode?: number
    watched: boolean
    videoId?: string
    positionMs?: number
    durationMs?: number
}

type ReadSeriesVideos = (watchedField?: string) => Promise<StremioSeriesVideo[] | null>

async function seriesRecords(scope: string, item: LibraryItem, readVideos: ReadSeriesVideos, dates: ReadonlyMap<string, number> | null): Promise<WatchStateRecord[]> {
    const episodes = new Map<string, EpisodeAccumulator>()
    const surfaced = new Map<string, WatchStateRecord>()
    const surface = async (notes: string[]) => {
        const record = await unmappedRecord(scope, item, notes)
        const existing = surfaced.get(record.id)
        if (existing) existing.notes = [...(existing.notes || []), ...(record.notes || [])]
        else surfaced.set(record.id, record)
    }
    const state = item.state
    const flaggedWatched = finiteNumber(state.flaggedWatched)
    const timesWatched = finiteNumber(state.timesWatched)
    const markedWatched = (flaggedWatched !== null && flaggedWatched > 0) || (timesWatched !== null && timesWatched > 0)
    let videos: StremioSeriesVideo[] | null = null
    let decodedBits = 0
    if (typeof state.watched === 'string' && state.watched !== '') {
        const decoded = await decodeWatchedBitfield(state.watched)
        if (!decoded || !(await isWellFormedWatchedField(state.watched))) {
            await surface(['The watched-episode data for this series could not be decoded, so it is listed as unmatched.'])
        } else {
            decodedBits = decoded.watchedIndices.length
            videos = await readVideos(state.watched)
            if (!videos) {
                await surface(['Episode order for this series could not be verified, so its watched episodes are listed as unmatched.'])
            } else {
                const indices = await resolveWatchedEpisodeIndices(state.watched, videos)
                if (indices === null) {
                    await surface(['The watched-episode alignment for this series could not be verified, so it is listed as unmatched.'])
                } else {
                    if (decoded.watchedIndices.length > indices.length) {
                        const anchorMissing = !videos.some(video => video.id === decoded.videoId)
                        await surface([anchorMissing
                            ? 'The stored watched-episode anchor is missing from the episode list, so its watched episodes are listed as unmatched.'
                            : 'Some watched episodes fall outside the current episode list, so they are listed as unmatched.'])
                    }
                    decodedBits = Math.max(decodedBits, indices.length)
                    let unmappedBits = 0
                    const counts = new Map<string, number>()
                    for (const video of videos) {
                        const key = `${video.season}:${video.episode}`
                        counts.set(key, (counts.get(key) || 0) + 1)
                    }
                    for (const index of indices) {
                        const video = videos[index]
                        const identity = video ? canonicalWatchIdentity('episode', item.id, video.season ?? undefined, video.episode ?? undefined) : null
                        if (!identity || counts.get(`${video.season}:${video.episode}`)! > 1) {
                            unmappedBits++
                            continue
                        }
                        const accumulator = episodes.get(identity) ?? { season: video?.season ?? undefined, episode: video?.episode ?? undefined, watched: false }
                        accumulator.videoId = video.id
                        accumulator.watched = true
                        episodes.set(identity, accumulator)
                    }
                    if (unmappedBits > 0) {
                        await surface([`${unmappedBits} watched episode${unmappedBits === 1 ? '' : 's'} in this series could not be identified, so ${unmappedBits === 1 ? 'it is' : 'they are'} listed as unmatched.`])
                    }
                }
            }
        }
    }
    if (markedWatched && decodedBits === 0) {
        await surface(['This series is marked watched in Stremio, but no per-episode watch data is stored for it, so its episodes are listed as unmatched.'])
    }
    const offset = finiteNumber(state.timeOffset)
    const season = intOrUndefined(state.season)
    const episode = intOrUndefined(state.episode)
    const identity = canonicalWatchIdentity('episode', item.id, season, episode)
    let resumeVideoId: string | null = null
    if (identity && season !== undefined && episode !== undefined && offset !== null && offset > 0 && offset !== 1) {
        const videoId = typeof state.video_id === 'string' ? state.video_id : null
        resumeVideoId = videos ? verifiedResumeVideoId(item.id, season, episode, videoId, videos) : null
        if (!resumeVideoId) resumeVideoId = verifiedResumeVideoId(item.id, season, episode, videoId, await readVideos() ?? videos)
        if (isResumePosition(offset, state.duration, episodes.get(identity)?.watched === true)) {
            if (resumeVideoId) {
                const accumulator = episodes.get(identity) ?? { season, episode, watched: false }
                accumulator.videoId = resumeVideoId
                accumulator.positionMs = Math.round(offset)
                const durationMs = positiveDuration(state.duration)
                if (durationMs !== null) accumulator.durationMs = Math.round(durationMs)
                episodes.set(identity, accumulator)
            } else {
                await surface(['The series resume point could not be matched to an episode, so it is listed as unmatched.'])
            }
        }
    }
    const records: WatchStateRecord[] = [...surfaced.values()]
    const itemLastWatched = epochMs(state.lastWatched)
    const slotVerified = offset !== null && offset > 1 && itemLastWatched !== null && resumeVideoId !== null
    for (const [episodeIdentity, accumulator] of episodes) {
        const record: WatchStateRecord = {
            id: `episode:${accumulator.videoId ?? `${item.id}:${accumulator.season}:${accumulator.episode}`}`,
            title: item.name,
            type: 'episode',
            identities: [episodeIdentity],
            season: accumulator.season,
            episode: accumulator.episode,
            seriesTitle: item.name,
            watched: accumulator.watched,
            playedAt: null,
            fingerprint: await itemFingerprint(scope, item.raw, episodeIdentity),
        }
        if (accumulator.positionMs !== undefined) record.positionMs = accumulator.positionMs
        if (accumulator.durationMs !== undefined) record.durationMs = accumulator.durationMs
        const logged = accumulator.watched && accumulator.season !== undefined && accumulator.episode !== undefined
            ? dates?.get(episodeDateKey(item.id, accumulator.season, accumulator.episode)) ?? null : null
        const loggedAt = logged !== null && (itemLastWatched === null || logged <= itemLastWatched + EVENT_CLOCK_TOLERANCE_MS) ? logged : null
        const isSlot = slotVerified && accumulator.season === season && accumulator.episode === episode
        if (loggedAt !== null) record.playedAt = loggedAt
        if (isSlot) {
            record.resumeSlot = true
            if (accumulator.positionMs !== undefined) record.resumePlayedAt = itemLastWatched
            else if (record.playedAt === null) record.playedAt = itemLastWatched
        }
        if (record.playedAt !== null || (record.resumePlayedAt ?? null) !== null) record.dateConfidence = 'exact'
        records.push(record)
    }
    return records
}

async function recordsForItem(scope: string, item: LibraryItem, readVideos: ReadSeriesVideos, dates: ReadonlyMap<string, number> | null): Promise<WatchStateRecord[]> {
    if (!isLiveLibraryRow(item.raw)) {
        return hasAnyState(item.state)
            ? [await unmappedRecord(scope, item, ['This item was removed from the Stremio library. Its retained watch state is listed for review and will not be imported.'])]
            : []
    }
    if (item.kind === null || !PROVIDER_ITEM_ID.test(item.id)) {
        return hasAnyState(item.state)
            ? [await unmappedRecord(scope, item, ['This Stremio item has no recognizable movie or series identifier, so it is listed as unmatched.'])]
            : []
    }
    if (item.kind === 'movie') return movieRecords(scope, item)
    return seriesRecords(scope, item, readVideos, dates)
}


export function createStremioWatchSource(options: StremioWatchSourceOptions): WatchStateSource {
    const { connectionId, label, subject, scope } = options
    const notes = [
        'This migration reads the Stremio profile linked to the selected connection. Connect each profile you want to migrate.',
        'Titles that are only saved in the Stremio library are skipped.',
        'Stremio stores no per-episode watch dates: episodes are dated only from the AIOManager watch history or the current resume episode, and the rest are sent undated.',
        'A series marked watched without per-episode data cannot be expanded to individual episodes.',
    ]

    async function read(signal: AbortSignal, progress?: MigrationProgress): Promise<WatchStateSnapshot> {
        signal.throwIfAborted()
        const { request } = await options.open(signal)
        signal.throwIfAborted()
        progress?.('Reading the Stremio library…')
        const result = await request({ collection: 'libraryItem', all: true }, signal)
        const entries = libraryEntries(result)
        const capped = entries.length > MAX_LIBRARY_ITEMS
        const items: LibraryItem[] = []
        let skippedNoId = 0
        for (const entry of capped ? entries.slice(0, MAX_LIBRARY_ITEMS) : entries) {
            const item = parseLibraryItem(entry)
            if (item === null) {
                skippedNoId++
                continue
            }
            items.push(item)
        }
        const seriesVideos = (id: string, type: string, watchedField?: string): Promise<StremioSeriesVideo[] | null> => {
            return options.readSeriesVideos ? options.readSeriesVideos(id, type, signal, watchedField).then(list => {
                if (!Array.isArray(list) || list.length === 0 || list.some(video => !isRecord(video) || typeof video.id !== 'string' || !video.id
                    || [video.season, video.episode].some(value => value != null && (!Number.isSafeInteger(value) || Number(value) < 0)))) return null
                return list
            }).catch(() => null) : Promise.resolve(null)
        }
        const dates = options.watchEvents ? exactEpisodeDates(options.watchEvents(), Date.now()) : null
        const records: WatchStateRecord[] = []
        let done = 0
        const queue = newestLibraryRows(items, item => ({ _id: item.id, _mtime: item.raw._mtime }))
            .filter(item => !options.isDeletedItem?.(item.id, epochMs(item.raw._mtime) ?? 0) && (item.kind !== null || hasAnyState(item.state)))
        const total = queue.length
        await Promise.all(Array.from({ length: Math.min(METADATA_CONCURRENCY, total) }, async () => {
            while (queue.length) {
                signal.throwIfAborted()
                const item = queue.shift() as LibraryItem
                const type = typeof item.raw.type === 'string' ? item.raw.type : 'series'
                records.push(...(await recordsForItem(scope, item, watched => seriesVideos(item.id, type, watched), dates)))
                done++
                if (done % 25 === 0 || done === total) progress?.(`Reading watch state: ${done.toLocaleString()} of ${total.toLocaleString()} library items`)
            }
        }))
        signal.throwIfAborted()
        records.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        const snapshotNotes = [...notes]
        if (capped) snapshotNotes.push(`The Stremio library exceeded ${MAX_LIBRARY_ITEMS.toLocaleString()} items, so this read is partial; only the first ${MAX_LIBRARY_ITEMS.toLocaleString()} items are listed.`)
        if (skippedNoId > 0) snapshotNotes.push(skippedNoIdRowsNote(skippedNoId))
        return { connectionId, label, subject, scope, records, complete: !capped, notes: snapshotNotes }
    }

    return { read }
}
