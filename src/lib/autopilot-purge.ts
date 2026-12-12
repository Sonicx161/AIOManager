// Pure helpers for the Autopilot purge review UI. The server preview is the
// authority; these only turn a selected subset of it into the exact reviewed
// list and preserve local rules the purge did not confirm as deleted.

export interface PurgeRuleSummary {
    id: string
    accountId: string | null
    name?: string | null
    isActive?: boolean
    paused?: boolean
    serverOnly?: boolean
    revision: string | number
    updatedAt?: number
}

export interface PurgePreviewSummary {
    revision: string
    rules: PurgeRuleSummary[]
    accounts?: Array<{ accountId: string | null; ruleCount: number; activeCount: number; pausedCount: number; serverOnlyCount?: number }>
    totals?: { rules: number; active: number; paused: number; serverOnly: number }
}

export interface PurgeReviewEntry {
    id: string
    revision: string
}

export interface PurgeReviewPlan {
    reviewed: PurgeReviewEntry[]
    expectAll: boolean
    revision: string
}

const revisionOf = (rule: PurgeRuleSummary): string => String(rule.revision ?? rule.updatedAt ?? 0)

/** The reviewed list for exactly the selected rules; expectAll only when every preview rule is selected. */
export function buildPurgeReview(preview: PurgePreviewSummary, selectedIds: Iterable<string>): PurgeReviewPlan {
    const selected = new Set(selectedIds)
    const rules = (preview.rules || []).filter(rule => selected.has(rule.id))
    return {
        reviewed: rules.map(rule => ({ id: rule.id, revision: revisionOf(rule) })),
        expectAll: rules.length > 0 && rules.length === (preview.rules || []).length,
        revision: preview.revision,
    }
}

function fingerprint(rule: unknown): string | undefined {
    try { return JSON.stringify(rule) } catch { return undefined }
}

// Snapshot at dialog open, before any request. Keep both the identity and a
// copy of the content so replacements and edits in place are distinguishable.
export function captureLocalRules(rules: readonly { id: string }[]) {
    return new Map(rules.map(rule => [rule.id, { ref: rule, json: fingerprint(rule) }]))
}

export function confirmLocalPurge<T extends { id: string }>(
    reviewed: readonly PurgeReviewEntry[],
    response: unknown,
    snapshot: ReturnType<typeof captureLocalRules>,
    current: readonly T[],
) {
    if (!response || typeof response !== 'object' || !('deletedRuleIds' in response)) return null
    const ids = response.deletedRuleIds
    if (!Array.isArray(ids) || !ids.length || ids.length !== reviewed.length) return null
    const deletedIds = new Set(reviewed.map(entry => entry.id))
    if (deletedIds.size !== reviewed.length || new Set(ids).size !== ids.length ||
        ids.some(id => typeof id !== 'string' || !id || !deletedIds.has(id))) return null

    return { remaining: withoutReviewedCopies(current, snapshot, deletedIds), deletedIds }
}

export function withoutReviewedCopies<T extends { id: string }>(
    current: readonly T[], snapshot: ReturnType<typeof captureLocalRules>, deletedIds: ReadonlySet<string>,
) {
    return current.filter(rule => {
        if (!deletedIds.has(rule.id)) return true
        const saved = snapshot.get(rule.id)
        return saved?.ref !== rule || saved.json === undefined || saved.json !== fingerprint(rule)
    })
}

/** Counts for the confirmation copy; paused and server-only are always named. */
export function summarizePurgeSelection(preview: PurgePreviewSummary, selectedIds: Iterable<string>) {
    const selected = new Set(selectedIds)
    const rules = (preview.rules || []).filter(rule => selected.has(rule.id))
    return {
        selected: rules.length,
        paused: rules.filter(rule => rule.paused === true || rule.isActive === false).length,
        serverOnly: rules.filter(rule => rule.serverOnly === true).length,
    }
}

// Only an explicit, scoped server rejection retires a stale copy. A generic
// conflict, an absent rule or a partial response is not a deletion receipt.
export function readPurgedIds(status: number, body: unknown, sentIds: readonly string[]): Set<string> {
    const ids = new Set<string>()
    if (!body || typeof body !== 'object') return ids
    const data = body as Record<string, unknown>
    if (status === 409 && data.code === 'rule_purged' && data.success === false &&
        data.purged === true && sentIds.length === 1 && data.ruleId === sentIds[0]) {
        ids.add(sentIds[0])
    }
    if (status === 200 && Array.isArray(data.results)) {
        const sent = new Set(sentIds)
        const seen = new Set<string>()
        for (const item of data.results) {
            if (!item || typeof item.id !== 'string' || !sent.has(item.id)) continue
            if (!seen.has(item.id) && item.purged === true && item.code === 'rule_purged' && item.ok === false) {
                ids.add(item.id)
            } else {
                ids.delete(item.id)
            }
            seen.add(item.id)
        }
    }
    return ids
}
