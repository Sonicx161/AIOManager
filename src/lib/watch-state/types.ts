export type WatchMediaType = 'movie' | 'episode'

export interface WatchStateRecord {
    id: string
    title: string
    seriesTitle?: string
    episodeTitle?: string
    type: WatchMediaType | 'unknown'
    identities: string[]
    season?: number
    episode?: number
    watched?: boolean
    positionMs?: number
    durationMs?: number
    playedAt: number | null
    resumePlayedAt?: number | null
    /** 'estimated' dates are display-only and are never written to a destination; absent means a native exact date. */
    dateConfidence?: 'exact' | 'estimated'
    invalidWatchState?: true
    /** The one resume episode of a series whose item-level date is exact for this episode. */
    resumeSlot?: true
    playCount?: number
    /** The source item's 0-10 rating; present only when the item is rated. */
    rating?: number
    /** Present only when the source item is favorited. */
    favorite?: true
    unmodified?: boolean
    notes?: string[]
    fingerprint: string
}

interface WatchStateEndpoint {
    connectionId: string
    label: string
    subject: string
    scope: string
}

export type WatchSnapshotPlatform = 'stremio' | 'nuvio' | 'jellyfin'

export interface WatchStateSnapshot extends WatchStateEndpoint {
    records: WatchStateRecord[]
    complete: boolean
    notes: string[]
    /** Platform of the source backup file; only set on snapshots parsed from a JSON file (their scope is `file:<hash>`, so the platform cannot be derived from it). Remote snapshots derive it from the scope prefix instead. */
    sourcePlatform?: WatchSnapshotPlatform
}

export type MigrationProgress = (message: string) => void

export interface WatchStateSource {
    read(signal: AbortSignal, progress?: MigrationProgress): Promise<WatchStateSnapshot>
}

export interface WatchStatePatch {
    watched?: true
    positionMs?: number
    durationMs?: number
    playedAt?: number
    resumePlayedAt?: number | null
    resumeSlot?: true
    playCount?: number
    rating?: number
    favorite?: true
}

export interface MigrationWriteResult {
    status: 'applied' | 'unchanged' | 'conflict' | 'skipped'
    message: string
    record?: WatchStateRecord
    /** The pre-write checks went stale, so nothing was written; the row needs a fresh preview. */
    stale?: true
    /**
     * An optional rating/favorite write hit an authentication failure after the
     * watched state was already saved and verified. The row's result stands;
     * the engine stops the run without erasing it.
     */
    authExpired?: true
    /** A dispatch went out and came back unverified: the destination holds an unreviewed value. */
    dispatched?: true
    /** A differing destination rating was observed and preserved; no rating write was sent. */
    keptExisting?: true
    /** The destination refused the rating write outright; nothing was stored. */
    ratingNotStored?: true
    /** The destination refused the favorite write outright; nothing was stored. */
    favoriteNotStored?: true
}

interface WatchStateBatchItem {
    expected: WatchStateRecord
    patch: WatchStatePatch
}

export interface WatchStateDestinationCapabilities {
    watched: boolean
    resume: boolean
    dates: boolean
    counts?: boolean
    combined?: boolean
    requiresDates?: boolean
    requiresDuration?: boolean
    ratings?: boolean
    favorites?: boolean
    separateResumeDates?: boolean
    datesNeedRuntime?: boolean
    episodeDates?: boolean
    notes: string[]
}

export interface WatchStateApplyOptions {
    requireDate?: boolean
}

export interface WatchStateDestination extends WatchStateEndpoint {
    capabilities: WatchStateDestinationCapabilities
    preflight?(record: WatchStateRecord, patch: WatchStatePatch, signal: AbortSignal): Promise<string | null>
    /** Called once before matching with every record that will be resolved, so lookups can be batched. */
    prime?(records: WatchStateRecord[], signal: AbortSignal): Promise<void>
    resolve(record: WatchStateRecord, signal: AbortSignal): Promise<WatchStateRecord[]>
    apply(expected: WatchStateRecord, patch: WatchStatePatch, signal: AbortSignal, options?: WatchStateApplyOptions): Promise<MigrationWriteResult>
    /** Optional bulk write path: report each row through onResult by its index into items, and stop on abort. */
    applyBatch?(items: ReadonlyArray<WatchStateBatchItem>, signal: AbortSignal, onResult: (index: number, result: MigrationWriteResult) => void): Promise<void>
    /** Called once before the first write of an import run: drops per-run caches and re-verifies the session. */
    beginRun?(signal: AbortSignal): Promise<void>
}

export interface MigrationOptions {
    watched: boolean
    resume: boolean
    preserveDatesOnly?: boolean
}

export interface MigrationRow {
    id: string
    source: WatchStateRecord
    target?: WatchStateRecord
    patch?: WatchStatePatch
    status: 'ready' | 'unchanged' | 'conflict' | 'skipped' | 'unsupported'
    reason: string
    notes: string[]
    /** The write carries state but no exact watch time, so it is sent without a date. */
    undated?: true
    dateRisk?: string
}

export interface WatchMigrationPlan {
    createdAt: number
    source: WatchStateSnapshot
    destination: WatchStateEndpoint
    options: MigrationOptions
    notes: string[]
    rows: MigrationRow[]
}

export interface MigrationFailure {
    stage: 'identity' | 'prewrite' | 'write' | 'readback' | 'verification'
    reason: 'rate_limited' | 'timeout' | 'network' | 'proxy_redirect' | 'http' | 'invalid_response' | 'remote_declined' | 'acknowledgement' | 'state_mismatch' | 'unknown'
    httpStatus?: number
    attempts?: number
}

export interface MigrationResult {
    rowId: string
    status: 'applied' | 'unchanged' | 'conflict' | 'skipped' | 'failed'
    message: string
    completedAt: number
    failure?: MigrationFailure
    verified?: Pick<WatchStateRecord, 'watched' | 'positionMs' | 'playedAt' | 'playCount' | 'rating' | 'favorite'>
    /** A preference mutation was dispatched for this row; a kept outcome still needs review. */
    dispatched?: true
    /** A differing destination rating was observed and preserved; no rating write was sent. */
    keptExisting?: true
    /** The destination refused the rating write outright; nothing was stored. */
    ratingNotStored?: true
    /** The destination refused the favorite write outright; nothing was stored. */
    favoriteNotStored?: true
    /** The row was kept only because its checks went stale; it was never written and counts as not attempted. */
    stale?: true
}
