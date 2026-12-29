// Columnar wire format for the metrics worker payload: one transferred buffer
// for numeric fields, an interned table for repeated strings.

/** The only row fields the metrics worker reads or the page renders from its results. */
export interface MetricsWorkerItem {
    id: string
    name: string
    type: string
    timestamp: Date
    watched: number
    overallTimeWatched?: number
    accountId: string
    accountName: string
    progress: number
    itemId: string
    poster: string
    season?: number
    episode?: number
    backfill?: boolean
    importedSavedState?: boolean
    timeApproximate?: boolean
    marked?: boolean
    duration?: number
    counterKey: string
    mediaServer: boolean
    mediaPlayed: boolean
    mediaPositionMs: number
    tmdbId?: number
}

export interface MetricsWireData {
    rowCount: number
    strings: string[]
    buffer: ArrayBuffer
}

const NUMERIC_COLUMNS = 9
const STRING_COLUMNS = 8

// Numeric columns.
const N_TIMESTAMP = 0
const N_WATCHED = 1
const N_OVERALL = 2
const N_PROGRESS = 3
const N_SEASON = 4
const N_EPISODE = 5
const N_DURATION = 6
const N_MEDIA_POSITION = 7
const N_TMDB_ID = 8

// Presence bits for optional numerics.
const F_OVERALL = 1
const F_SEASON = 2
const F_EPISODE = 4
const F_DURATION = 8
const F_TMDB_ID = 1 << 16
// Two bits per optional boolean: 0 = undefined, 1 = false, 2 = true.
const BOOLEAN_SHIFT = { backfill: 4, importedSavedState: 6, timeApproximate: 8, marked: 10, mediaServer: 12, mediaPlayed: 14 } as const

const triState = (value: boolean | undefined): number => value === undefined ? 0 : value ? 2 : 1
const triStateAt = (flags: number, shift: number): boolean | undefined => {
    const value = (flags >>> shift) & 3
    return value === 0 ? undefined : value === 2
}

/** Packs rows into one buffer: numeric columns, a flags word per row, then string-table indices. */
export function encodeMetricsItems(items: MetricsWorkerItem[]): MetricsWireData {
    const count = items.length
    const numericBytes = count * NUMERIC_COLUMNS * 8
    const flagsBytes = count * 4
    const stringBytes = count * STRING_COLUMNS * 4
    const buffer = new ArrayBuffer(numericBytes + flagsBytes + stringBytes)
    const numeric = new Float64Array(buffer, 0, count * NUMERIC_COLUMNS)
    const flags = new Uint32Array(buffer, numericBytes, count)
    const stringIndex = new Uint32Array(buffer, numericBytes + flagsBytes, count * STRING_COLUMNS)
    const strings: string[] = []
    const stringIds = new Map<string, number>()
    const intern = (value: string): number => {
        const known = stringIds.get(value)
        if (known !== undefined) return known
        const id = strings.length
        strings.push(value)
        stringIds.set(value, id)
        return id
    }

    for (let i = 0; i < count; i++) {
        const item = items[i]
        const n = i * NUMERIC_COLUMNS
        numeric[n + N_TIMESTAMP] = item.timestamp.getTime()
        numeric[n + N_WATCHED] = item.watched
        numeric[n + N_OVERALL] = item.overallTimeWatched ?? 0
        numeric[n + N_PROGRESS] = item.progress
        numeric[n + N_SEASON] = item.season ?? 0
        numeric[n + N_EPISODE] = item.episode ?? 0
        numeric[n + N_DURATION] = item.duration ?? 0
        numeric[n + N_MEDIA_POSITION] = item.mediaPositionMs
        numeric[n + N_TMDB_ID] = typeof item.tmdbId === 'number' && item.tmdbId > 0 ? item.tmdbId : 0
        flags[i] =
            (item.overallTimeWatched !== undefined ? F_OVERALL : 0) |
            (item.season !== undefined ? F_SEASON : 0) |
            (item.episode !== undefined ? F_EPISODE : 0) |
            (item.duration !== undefined ? F_DURATION : 0) |
            (typeof item.tmdbId === 'number' && item.tmdbId > 0 ? F_TMDB_ID : 0) |
            (triState(item.backfill) << BOOLEAN_SHIFT.backfill) |
            (triState(item.importedSavedState) << BOOLEAN_SHIFT.importedSavedState) |
            (triState(item.timeApproximate) << BOOLEAN_SHIFT.timeApproximate) |
            (triState(item.marked) << BOOLEAN_SHIFT.marked) |
            (triState(item.mediaServer) << BOOLEAN_SHIFT.mediaServer) |
            (triState(item.mediaPlayed) << BOOLEAN_SHIFT.mediaPlayed)
        const s = i * STRING_COLUMNS
        stringIndex[s] = intern(item.id)
        stringIndex[s + 1] = intern(item.name)
        stringIndex[s + 2] = intern(item.type)
        stringIndex[s + 3] = intern(item.accountId)
        stringIndex[s + 4] = intern(item.accountName)
        stringIndex[s + 5] = intern(item.itemId)
        stringIndex[s + 6] = intern(item.poster)
        stringIndex[s + 7] = intern(item.counterKey)
    }

    return { rowCount: count, strings, buffer }
}

/** Rebuilds the exact rows packed by encodeMetricsItems; an empty buffer yields no rows. */
export function decodeMetricsItems(rowCount: number, strings: string[], buffer: ArrayBuffer): MetricsWorkerItem[] {
    if (!rowCount || !buffer || buffer.byteLength === 0) return []
    // A corrupt rowCount (negative, fractional, non-number) must fail closed: the typed
    // array constructors throw a RangeError on it and a non-number fabricates a row.
    if (!Number.isSafeInteger(rowCount) || rowCount < 0) return []
    if (!Array.isArray(strings)) return []
    const numericBytes = rowCount * NUMERIC_COLUMNS * 8
    const flagsBytes = rowCount * 4
    if (buffer.byteLength < numericBytes + flagsBytes + rowCount * STRING_COLUMNS * 4) return []
    const numeric = new Float64Array(buffer, 0, rowCount * NUMERIC_COLUMNS)
    const flags = new Uint32Array(buffer, numericBytes, rowCount)
    const stringIndex = new Uint32Array(buffer, numericBytes + flagsBytes, rowCount * STRING_COLUMNS)
    const items = new Array<MetricsWorkerItem>(rowCount)
    for (let i = 0; i < rowCount; i++) {
        const n = i * NUMERIC_COLUMNS
        const f = flags[i]
        const s = i * STRING_COLUMNS
        // A corrupted buffer can point past the interned table; index access would
        // return undefined and leak it into string-typed fields, so reject the payload.
        if (
            stringIndex[s] >= strings.length || stringIndex[s + 1] >= strings.length ||
            stringIndex[s + 2] >= strings.length || stringIndex[s + 3] >= strings.length ||
            stringIndex[s + 4] >= strings.length || stringIndex[s + 5] >= strings.length ||
            stringIndex[s + 6] >= strings.length || stringIndex[s + 7] >= strings.length
        ) return []
        items[i] = {
            id: strings[stringIndex[s]],
            name: strings[stringIndex[s + 1]],
            type: strings[stringIndex[s + 2]],
            timestamp: new Date(numeric[n + N_TIMESTAMP]),
            watched: numeric[n + N_WATCHED],
            overallTimeWatched: f & F_OVERALL ? numeric[n + N_OVERALL] : undefined,
            accountId: strings[stringIndex[s + 3]],
            accountName: strings[stringIndex[s + 4]],
            progress: numeric[n + N_PROGRESS],
            itemId: strings[stringIndex[s + 5]],
            poster: strings[stringIndex[s + 6]],
            season: f & F_SEASON ? numeric[n + N_SEASON] : undefined,
            episode: f & F_EPISODE ? numeric[n + N_EPISODE] : undefined,
            backfill: triStateAt(f, BOOLEAN_SHIFT.backfill),
            importedSavedState: triStateAt(f, BOOLEAN_SHIFT.importedSavedState),
            timeApproximate: triStateAt(f, BOOLEAN_SHIFT.timeApproximate),
            marked: triStateAt(f, BOOLEAN_SHIFT.marked),
            duration: f & F_DURATION ? numeric[n + N_DURATION] : undefined,
            counterKey: strings[stringIndex[s + 7]],
            mediaServer: triStateAt(f, BOOLEAN_SHIFT.mediaServer) as boolean,
            mediaPlayed: triStateAt(f, BOOLEAN_SHIFT.mediaPlayed) as boolean,
            mediaPositionMs: numeric[n + N_MEDIA_POSITION],
            tmdbId: f & F_TMDB_ID ? numeric[n + N_TMDB_ID] : undefined,
        }
    }
    return items
}
