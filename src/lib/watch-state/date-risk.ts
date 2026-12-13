import type { WatchStateDestinationCapabilities, WatchStatePatch, WatchStateRecord } from './types.ts'

export interface DateRiskInput {
    record: WatchStateRecord
    patch: WatchStatePatch
    target?: WatchStateRecord
    capabilities: WatchStateDestinationCapabilities
    watchedDate: number | null
    resumeDate: number | null
}

const UNSUPPORTED_DATES = 'This destination cannot keep original watch dates. The selected watched or resume state would be imported without its date.'
const ESTIMATED_DATE = 'The source watch date is only estimated, so it cannot be copied as an exact date.'
const UNDATED_INPUT = 'The source has no exact watch date for the selected watched or resume state, so it would be imported undated.'
const UNVERIFIED_RUNTIME = 'The destination needs a runtime to keep the completion date. This title has no verified runtime.'
const NO_EPISODE_DATES = 'This destination stores no per-episode watch date for watched episodes, so this date cannot be kept. Only the resume episode keeps an exact date.'

function hasVerifiedRuntime(target: WatchStateRecord | undefined): boolean {
    return target !== undefined && Number.isSafeInteger(target.durationMs) && target.durationMs! > 0
}

export function dateRiskFor(input: DateRiskInput): string | null {
    const { record, patch, target, capabilities, watchedDate, resumeDate } = input
    const watchedSelected = patch.watched === true
    const resumeSelected = patch.positionMs !== undefined
    if (!watchedSelected && !resumeSelected) return null
    if (!capabilities.dates) return UNSUPPORTED_DATES
    if ((watchedSelected && watchedDate === null) || (resumeSelected && resumeDate === null)) {
        return record.dateConfidence === 'estimated' ? ESTIMATED_DATE : UNDATED_INPUT
    }
    if (watchedSelected && resumeSelected && watchedDate !== resumeDate && !capabilities.separateResumeDates) {
        return 'This destination stores only one date. The completion and resume dates are different.'
    }
    if (capabilities.datesNeedRuntime === true && watchedSelected && !hasVerifiedRuntime(target)) return UNVERIFIED_RUNTIME
    if (capabilities.episodeDates === false && record.type === 'episode' && !resumeSelected && patch.resumeSlot !== true) return NO_EPISODE_DATES
    return null
}
