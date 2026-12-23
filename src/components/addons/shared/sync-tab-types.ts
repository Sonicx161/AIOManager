export interface TargetOption {
    accountId: string
    accountName: string
    addonName: string
    transportUrl: string
    baseUrl: string
    uuid: string
    logo?: string
}

export interface MissingTargetAccount {
    accountId: string
    accountName: string
}

export type SyncMode = 'full' | 'sections'
export type SyncPhase = 'select' | 'preview' | 'syncing' | 'results'

export interface SyncDiffEntry {
    section: string
    sourceSummary: string
    targetSummary: string
    changed: boolean
}

export interface SyncTargetPreview<TEntry extends SyncDiffEntry = SyncDiffEntry> {
    target: TargetOption
    entries: TEntry[]
    changedSections: string[]
    targetConfig?: Record<string, unknown>
    plannedConfig?: Record<string, unknown>
    error?: string
}

export interface SyncTargetResult {
    target: TargetOption
    status: 'changed' | 'skipped' | 'failed'
    error?: string
    rollbackConfig?: Record<string, unknown>
    restored?: boolean
    verifyWarning?: { mismatchedFields: string[]; lostFields: string[] }
}

export interface CreateTargetResult {
    accountId: string
    accountName: string
    status: 'created' | 'failed'
    uuid?: string
    installUrl?: string
    error?: string
    /** False when the remote user was created but the local vault write failed. */
    credentialSaved?: boolean
    /** Identity of the failed local write, for an in-place retry. */
    credentialKey?: string
}
