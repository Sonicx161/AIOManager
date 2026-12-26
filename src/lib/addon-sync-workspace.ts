// Shared sync-workspace primitives for the AIOStreams / AIOMetadata workspaces.
// Pure leaf module; addon-specific rules stay in each addon's adapter.

export type SyncMode = 'full' | 'sections'

/** Deep JSON clone; also the value-copy primitive for config fields. */
export function cloneConfig<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T
}

export function cloneConfigValue(value: unknown): unknown {
    return cloneConfig({ value }).value
}

// JSON-semantics deep equal: key order ignored, undefined object keys absent,
// undefined array slots read as null, NaN reads as null, cycles pair off.
const ABSENT = Symbol('absent')

function jsonPrimitive(value: unknown): unknown {
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return ABSENT
    if (typeof value === 'number' && Number.isNaN(value)) return null
    return value
}

function deepEqualJson(a: unknown, b: unknown, seen: Map<object, Set<object>>): boolean {
    const pa = jsonPrimitive(a)
    const pb = jsonPrimitive(b)
    if (pa === ABSENT || pb === ABSENT) return pa === pb
    if (pa === null || pb === null || typeof pa !== 'object' || typeof pb !== 'object') return pa === pb
    const partners = seen.get(pa)
    if (partners?.has(pb)) return true
    if (partners) partners.add(pb)
    else seen.set(pa, new Set([pb]))
    if (Array.isArray(pa) || Array.isArray(pb)) {
        if (!Array.isArray(pa) || !Array.isArray(pb) || pa.length !== pb.length) return false
        for (let i = 0; i < pa.length; i++) {
            const ea = jsonPrimitive(pa[i])
            const eb = jsonPrimitive(pb[i])
            const va = ea === ABSENT ? null : ea
            const vb = eb === ABSENT ? null : eb
            if (va === null && vb === null) continue
            if (!deepEqualJson(va, vb, seen)) return false
        }
        return true
    }
    const keysA = Object.keys(pa).filter(key => jsonPrimitive((pa as Record<string, unknown>)[key]) !== ABSENT)
    const keysB = Object.keys(pb).filter(key => jsonPrimitive((pb as Record<string, unknown>)[key]) !== ABSENT)
    if (keysA.length !== keysB.length) return false
    for (const key of keysA) {
        if (!Object.prototype.hasOwnProperty.call(pb, key)) return false
        if (jsonPrimitive((pb as Record<string, unknown>)[key]) === ABSENT) return false
        if (!deepEqualJson((pa as Record<string, unknown>)[key], (pb as Record<string, unknown>)[key], seen)) return false
    }
    return true
}

/** Key-sorted comparison so object key order never reads as a change. */
export function configsDiffer(before: unknown, after: unknown): boolean {
    return !deepEqualJson(before, after, new Map())
}

export function withoutKeys(config: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
    const next = { ...config }
    for (const key of keys) delete next[key]
    return next
}

/** Copy the listed fields from source, deep-cloning values; delete absent ones. */
export function copyConfigFields(
    nextConfig: Record<string, unknown>,
    sourceConfig: Record<string, unknown>,
    fields: readonly string[]
): void {
    for (const key of fields) {
        if (sourceConfig[key] !== undefined) nextConfig[key] = cloneConfigValue(sourceConfig[key])
        else delete nextConfig[key]
    }
}

/** Keep the target's own values for the listed fields; delete absent ones. */
export function preserveFields(
    nextConfig: Record<string, unknown>,
    targetConfig: Record<string, unknown>,
    fields: readonly string[]
): void {
    for (const key of fields) {
        if (targetConfig[key] !== undefined) nextConfig[key] = targetConfig[key]
        else delete nextConfig[key]
    }
}

/** Group value: the field itself, or a record of only the present fields. */
export function getGroupData(config: Record<string, unknown>, fields: readonly string[]): unknown {
    if (fields.length === 1) return config[fields[0]]
    const data: Record<string, unknown> = {}
    for (const field of fields) if (config[field] !== undefined) data[field] = config[field]
    return Object.keys(data).length > 0 ? data : undefined
}

export function groupHasData(config: Record<string, unknown>, fields: readonly string[]): boolean {
    return fields.some(field => config[field] !== undefined && config[field] !== null)
}

interface SyncSelection {
    mode: SyncMode
    selectedGroups: ReadonlySet<string>
    copyBranding: boolean
    getFields: (key: string) => readonly string[]
    brandingKeys: readonly string[]
}

export interface SelectSyncConfigArgs extends SyncSelection {
    source: Record<string, unknown>
    target: Record<string, unknown>
}

/** In-place base config; the caller layers addon-specific strip/preserve on top. */
export function selectSyncConfig({ source, target, ...selection }: SelectSyncConfigArgs): Record<string, unknown> {
    const { mode, selectedGroups, copyBranding, getFields, brandingKeys } = selection
    const next = mode === 'full' ? cloneConfig(source) : cloneConfig(target)
    if (mode === 'sections') {
        for (const key of selectedGroups) copyConfigFields(next, source, getFields(key))
    }
    if (copyBranding) copyConfigFields(next, source, brandingKeys)
    else preserveFields(next, target, brandingKeys)
    return next
}

export interface SelectNewSyncConfigArgs extends SyncSelection {
    source: Record<string, unknown>
}

/** New-target base config; the caller sanitizes for create. */
export function selectNewSyncConfig({ source, ...selection }: SelectNewSyncConfigArgs): Record<string, unknown> {
    const { mode, selectedGroups, copyBranding, getFields, brandingKeys } = selection
    const next: Record<string, unknown> = mode === 'full' ? cloneConfig(source) : {}
    if (mode === 'sections') {
        for (const key of selectedGroups) copyConfigFields(next, source, getFields(key))
    }
    if (copyBranding) copyConfigFields(next, source, brandingKeys)
    else for (const key of brandingKeys) delete next[key]
    return next
}

export function formatHost(url: string): string {
    try {
        return new URL(url).host
    } catch {
        return url.replace(/^https?:\/\//, '').replace(/\/$/, '')
    }
}

/** Stable DOM id for a target row; the addon prefix keeps the two tabs distinct. */
export function makeTargetDomId(prefix: string, target: { accountId: string; uuid: string }): string {
    return `${prefix}-${target.accountId}-${target.uuid}`.replace(/[^a-zA-Z0-9_-]/g, '-')
}

export function toggleSetValue<T>(current: ReadonlySet<T>, value: T): Set<T> {
    const next = new Set(current)
    if (next.has(value)) next.delete(value)
    else next.add(value)
    return next
}
