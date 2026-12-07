// Pure decision for the addon-collection change stamp: getUser is ~0.6 KB versus a
// 10-50 KB collection read, and lastModified moves on every Set - a bounded-time hint.

export const ADDON_STAMP_MAX_AGE_MS = 10 * 60 * 1000

/** Normalizes `getUser.lastModified`: live api.strem.io returns ISO strings, mocks may carry epoch ms. */
export function parseAddonCollectionStamp(value: unknown): number | undefined {
    if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
    if (typeof value !== 'string') return undefined
    const trimmed = value.trim()
    if (!trimmed) return undefined
    if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
        const numeric = Number(trimmed)
        return Number.isFinite(numeric) ? numeric : undefined
    }
    const parsed = Date.parse(trimmed)
    return Number.isFinite(parsed) ? parsed : undefined
}

export interface AddonCollectionStampInput {
    cachedAt: number | undefined
    now: number
    cachedStamp: number | string | undefined
    freshStamp: number | string | undefined
    maxAgeMs?: number
}

/** True only when a cached collection may be served without re-reading it. */
export function canSkipAddonCollectionRead(input: AddonCollectionStampInput): boolean {
    const cachedAt = input.cachedAt
    const cachedStamp = parseAddonCollectionStamp(input.cachedStamp)
    const freshStamp = parseAddonCollectionStamp(input.freshStamp)
    if (cachedAt === undefined || cachedStamp === undefined || freshStamp === undefined) return false
    if (!Number.isFinite(cachedAt) || !Number.isFinite(cachedStamp) || !Number.isFinite(freshStamp)) return false
    if (cachedStamp !== freshStamp) return false
    return input.now - cachedAt <= (input.maxAgeMs ?? ADDON_STAMP_MAX_AGE_MS)
}
