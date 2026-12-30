import type { Connection, NuvioPluginDescriptor } from '@/types/connection'
import { normalizeAddonUrl } from './addon-url.ts'
import { mergePlugins, type PluginSyncRow } from './nuvio-plugins.ts'
import type { NuvioAddonInput } from './nuvio-wire.ts'
import { canonicalJsonStringify } from './canonical-json.ts'

export interface NuvioAddonRowLike { url: string; name: string; enabled: boolean; sort_order: number }

function dedupeSortedAddons(rows: readonly NuvioAddonRowLike[]): { out: NuvioAddonRowLike[]; droppedDuplicates: number } {
    const sorted = rows
        .map((row, index) => ({ row, order: Number.isFinite(row.sort_order) ? row.sort_order : index }))
        .sort((a, b) => a.order - b.order)
    const seen = new Set<string>()
    const out: NuvioAddonRowLike[] = []
    let droppedDuplicates = 0
    for (const { row } of sorted) {
        const key = normalizeAddonUrl(row.url)
        if (seen.has(key)) { droppedDuplicates++; continue }
        seen.add(key)
        out.push(row)
    }
    return { out, droppedDuplicates }
}

// Merge contract: target wins name/enabled/position on key conflicts and
// target-only rows are kept verbatim; source-only rows append in source order.
// Replace takes the source list verbatim. Both lists dedupe keep-first (the
// client write path does not dedupe and the RPC rejects duplicate URLs).
export function mergeNuvioAddonRows(
    source: readonly NuvioAddonRowLike[],
    target: readonly NuvioAddonRowLike[],
    mode: 'merge' | 'replace',
): { rows: NuvioAddonRowLike[]; added: number; kept: number; droppedDuplicates: number } {
    const src = dedupeSortedAddons(source)
    const tgt = dedupeSortedAddons(target)
    const droppedDuplicates = mode === 'merge' ? src.droppedDuplicates + tgt.droppedDuplicates : src.droppedDuplicates
    const targetKeys = new Set(tgt.out.map(r => normalizeAddonUrl(r.url)))
    let result: NuvioAddonRowLike[]
    if (mode === 'replace') {
        result = src.out.slice()
    } else {
        result = tgt.out.slice()
        for (const row of src.out) {
            if (!targetKeys.has(normalizeAddonUrl(row.url))) result.push(row)
        }
    }
    const rows = result.map((row, i) => ({ ...row, sort_order: i }))
    const kept = rows.filter(r => targetKeys.has(normalizeAddonUrl(r.url))).length
    return { rows, added: rows.length - kept, kept, droppedDuplicates }
}

// Minimal by design: the Nuvio wire reads only transportUrl, manifest.name and
// flags.enabled (nuvio-wire.ts), so no other manifest fields are invented.
export function descriptorFromNuvioRow(row: NuvioAddonRowLike): NuvioAddonInput {
    return {
        transportUrl: row.url,
        manifest: { name: row.name },
        flags: { enabled: row.enabled },
    }
}

function addonRowsFromRaw(raw: unknown): NuvioAddonRowLike[] {
    if (!Array.isArray(raw)) return []
    return raw.map((entry, i) => {
        const r = (entry || {}) as Record<string, unknown>
        return {
            url: String(r.url ?? ''),
            name: String(r.name ?? ''),
            enabled: r.enabled !== false,
            sort_order: Number(r.sort_order ?? i),
        }
    })
}

function pluginDescriptorsFromRaw(raw: unknown): NuvioPluginDescriptor[] {
    if (!Array.isArray(raw)) return []
    return raw.map((entry, i) => {
        const r = (entry || {}) as Record<string, unknown>
        return {
            url: String(r.url ?? ''),
            name: String(r.name ?? ''),
            enabled: r.enabled !== false,
            sort_order: Number(r.sort_order ?? i),
            repo_type: r.repo_type != null ? String(r.repo_type) : undefined,
        }
    }).sort((a, b) => a.sort_order - b.sort_order)
}

interface CloneInputs {
    profiles: Array<Record<string, unknown>>
    sourceAddons: NuvioAddonRowLike[]
    targetAddons: NuvioAddonRowLike[]
    sourcePlugins: NuvioPluginDescriptor[]
    targetPlugins: NuvioPluginDescriptor[]
}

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

export type Driver = {
    pullProfiles: (token: string, opts?: { fresh?: boolean }) => Promise<Array<Record<string, unknown>>>
    readAddons: (token: string, profileId?: string | number) => Promise<unknown>
    readPlugins: (token: string, profileId?: string | number) => Promise<PluginSyncRow[]>
    writeAddons: (token: string, addons: NuvioAddonInput[], profileId?: string | number) => Promise<unknown>
    writePlugins: (token: string, plugins: NuvioPluginDescriptor[], profileId?: string | number) => Promise<unknown>
}
export type NuvioCloneDriver = Driver

export const TARGET_DRIFT_ERROR = 'Target profile changed since preview - review again.'

/**
 * Deterministic fingerprint of the TARGET profile state a clone would touch:
 * roster projection + the full write-relevant addon/plugin rows (url, name,
 * enabled, repo_type, sort_order, in order).
 * Serialized with canonicalJsonStringify, so key order does not matter but
 * any same-URL metadata or order change changes the fingerprint.
 */
export function computeNuvioCloneTargetFingerprint(args: {
    profiles: readonly Record<string, unknown>[]
    targetIndex: number
    targetAddons?: readonly NuvioAddonRowLike[]
    targetPlugins?: readonly NuvioPluginDescriptor[]
    includeAddons: boolean
    includePlugins: boolean
    mode?: 'merge' | 'replace'
}): string {
    const roster = [...args.profiles]
        .map(p => ({
            index: profileRowIndex(p),
            name: typeof p.name === 'string' ? p.name : '',
            avatar_color_hex: typeof p.avatar_color_hex === 'string' ? p.avatar_color_hex : null,
            avatar_id: typeof p.avatar_id === 'string' ? p.avatar_id : null,
            uses_primary_addons: p.uses_primary_addons === true,
            uses_primary_plugins: p.uses_primary_plugins === true,
        }))
        .sort((a, b) => a.index - b.index)
    return canonicalJsonStringify({
        v: 2,
        targetIndex: args.targetIndex,
        mode: args.mode ?? null,
        includeAddons: args.includeAddons,
        includePlugins: args.includePlugins,
        roster,
        addons: args.includeAddons ? (args.targetAddons ?? []).map(r => ({ url: r.url, name: r.name, enabled: r.enabled !== false, sort_order: r.sort_order })) : undefined,
        plugins: args.includePlugins ? (args.targetPlugins ?? []).map(r => ({ url: r.url, name: r.name, enabled: r.enabled !== false, repo_type: r.repo_type ?? null, sort_order: r.sort_order })) : undefined,
    })
}

function assertTargetUnchanged(expected: string | undefined, actual: string): void {
    if (expected !== undefined && expected !== actual) throw new Error(TARGET_DRIFT_ERROR)
}

// getOrFetchNuvioToken + single 401-retry dance, copied from nuvio-plugins.ts.
async function withNuvioToken<T>(accountId: string, conn: Connection, fn: (driver: Driver, accessToken: string) => Promise<T>): Promise<T> {
    const { fetchConnectionToken, hashRejectedToken, isNuvioJwtAuthError } = await import('@/api/connection')
    const { nuvioDriverFor } = await import('@/lib/drivers/factory')
    const { getOrFetchNuvioToken } = await import('@/lib/nuvio-token-cache')
    const scope = { accountId, baseUrl: conn.credentials?.baseUrl }
    const driver = nuvioDriverFor(conn) as Driver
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

async function fetchCloneInputs(
    driver: Driver,
    token: string,
    sourceIndex: number,
    targetIndex: number,
    includeAddons: boolean,
    includePlugins: boolean,
): Promise<CloneInputs> {
    const profiles = await driver.pullProfiles(token, { fresh: true })
    const inputs: CloneInputs = { profiles: profiles || [], sourceAddons: [], targetAddons: [], sourcePlugins: [], targetPlugins: [] }
    if (includeAddons) {
        inputs.sourceAddons = addonRowsFromRaw(await driver.readAddons(token, sourceIndex))
        inputs.targetAddons = addonRowsFromRaw(await driver.readAddons(token, targetIndex))
    }
    if (includePlugins) {
        inputs.sourcePlugins = pluginDescriptorsFromRaw(await driver.readPlugins(token, sourceIndex))
        inputs.targetPlugins = pluginDescriptorsFromRaw(await driver.readPlugins(token, targetIndex))
    }
    return inputs
}

export interface NuvioProfileClonePreviewDomain {
    added: number
    kept: number
    droppedDuplicates: number
    sourceCount: number
    targetCount: number
    sharedPrimary: boolean
    sharedReason?: string
}

export interface NuvioProfileClonePreview {
    addons?: NuvioProfileClonePreviewDomain
    plugins?: NuvioProfileClonePreviewDomain
    /** Target-state fingerprint binding this preview to a later apply. */
    targetFingerprint?: string
}

export async function previewNuvioProfileClone(args: {
    accountId: string
    connection: Connection
    sourceIndex: number
    targetIndex: number
    mode: 'merge' | 'replace'
    includeAddons: boolean
    includePlugins: boolean
    driverOverride?: Driver
    tokenOverride?: string
}): Promise<NuvioProfileClonePreview> {
    if (args.sourceIndex === args.targetIndex) throw new Error('Source and target profiles must differ')
    const run = async (driver: Driver, token: string): Promise<NuvioProfileClonePreview> => {
        const inputs = await fetchCloneInputs(driver, token, args.sourceIndex, args.targetIndex, args.includeAddons, args.includePlugins)
        const preview: NuvioProfileClonePreview = {
            targetFingerprint: computeNuvioCloneTargetFingerprint({
                profiles: inputs.profiles, targetIndex: args.targetIndex,
                targetAddons: inputs.targetAddons, targetPlugins: inputs.targetPlugins,
                includeAddons: args.includeAddons, includePlugins: args.includePlugins, mode: args.mode,
            }),
        }
        if (args.includeAddons) {
            const merged = mergeNuvioAddonRows(inputs.sourceAddons, inputs.targetAddons, args.mode)
            const targetShared = sharesPrimary(inputs.profiles, args.targetIndex, 'addons')
            const sourceShared = sharesPrimary(inputs.profiles, args.sourceIndex, 'addons')
            preview.addons = {
                added: merged.added,
                kept: merged.kept,
                droppedDuplicates: merged.droppedDuplicates,
                sourceCount: inputs.sourceAddons.length,
                targetCount: inputs.targetAddons.length,
                sharedPrimary: targetShared || sourceShared,
                ...(targetShared ? { sharedReason: `Target profile ${args.targetIndex} shares the primary profile's addons (skipped - shares primary: switch target or disable in Nuvio app)` } : {}),
                ...(!targetShared && sourceShared ? { sharedReason: `Source profile ${args.sourceIndex} shares the primary profile's addons (skipped - shares primary)` } : {}),
            }
        }
        if (args.includePlugins) {
            const merged = mergePlugins(inputs.sourcePlugins, inputs.targetPlugins, args.mode)
            const targetShared = sharesPrimary(inputs.profiles, args.targetIndex, 'plugins')
            const sourceShared = sharesPrimary(inputs.profiles, args.sourceIndex, 'plugins')
            preview.plugins = {
                added: merged.added,
                kept: merged.kept,
                droppedDuplicates: merged.droppedDuplicates,
                sourceCount: inputs.sourcePlugins.length,
                targetCount: inputs.targetPlugins.length,
                sharedPrimary: targetShared || sourceShared,
                ...(targetShared ? { sharedReason: `Target profile ${args.targetIndex} shares the primary profile's plugins (skipped - shares primary: switch target or disable in Nuvio app)` } : {}),
                ...(!targetShared && sourceShared ? { sharedReason: `Source profile ${args.sourceIndex} shares the primary profile's plugins (skipped - shares primary)` } : {}),
            }
        }
        return preview
    }
    if (args.driverOverride) return run(args.driverOverride, args.tokenOverride ?? 'test-token')
    return withNuvioToken(args.accountId, args.connection, run)
}

export interface NuvioProfileCloneResult {
    addons?: { status: 'done'; added: number; kept: number } | { status: 'skipped'; reason: string } | { status: 'unchanged' }
    plugins?: { status: 'done'; added: number; kept: number } | { status: 'skipped'; reason: string } | { status: 'unchanged' }
}

function isSharedProfileError(error: unknown): boolean {
    return !!error && typeof error === 'object' && (error as { code?: unknown }).code === 'nuvio_shared_profile'
}

function sameAddonRows(a: readonly NuvioAddonRowLike[], b: readonly NuvioAddonRowLike[]): boolean {
    return a.length === b.length && a.every((row, i) => row.url === b[i].url && row.name === b[i].name && row.enabled === b[i].enabled && row.sort_order === b[i].sort_order)
}

function samePlugins(a: readonly NuvioPluginDescriptor[], b: readonly NuvioPluginDescriptor[]): boolean {
    return a.length === b.length && a.every((p, i) => p.url === b[i].url && p.name === b[i].name && p.enabled === b[i].enabled && (p.repo_type || '') === (b[i].repo_type || '') && p.sort_order === b[i].sort_order)
}

export async function cloneNuvioProfile(args: {
    accountId: string
    connection: Connection
    sourceIndex: number
    targetIndex: number
    mode: 'merge' | 'replace'
    includeAddons: boolean
    includePlugins: boolean
    expectedTargetFingerprint?: string
    driverOverride?: Driver
    tokenOverride?: string
}): Promise<NuvioProfileCloneResult> {
    if (args.sourceIndex === args.targetIndex) throw new Error('Source and target profiles must differ')
    const run = async (driver: Driver, token: string) => {
        const inputs = await fetchCloneInputs(driver, token, args.sourceIndex, args.targetIndex, args.includeAddons, args.includePlugins)
        // Drift check BEFORE any write, across all selected sections.
        assertTargetUnchanged(args.expectedTargetFingerprint, computeNuvioCloneTargetFingerprint({
            profiles: inputs.profiles, targetIndex: args.targetIndex,
            targetAddons: inputs.targetAddons, targetPlugins: inputs.targetPlugins,
            includeAddons: args.includeAddons, includePlugins: args.includePlugins, mode: args.mode,
        }))
        const result: NuvioProfileCloneResult = {}
        let mergedPlugins: NuvioPluginDescriptor[] | undefined

        if (args.includeAddons) {
            try {
                const targetShared = sharesPrimary(inputs.profiles, args.targetIndex, 'addons')
                const sourceShared = sharesPrimary(inputs.profiles, args.sourceIndex, 'addons')
                if (targetShared) {
                    result.addons = { status: 'skipped', reason: `Target profile ${args.targetIndex} shares the primary profile's addons - skipped (shares primary: switch target or disable in Nuvio app)` }
                } else if (sourceShared) {
                    result.addons = { status: 'skipped', reason: `Source profile ${args.sourceIndex} shares the primary profile's addons - skipped (shares primary)` }
                } else if (args.mode === 'replace' && inputs.sourceAddons.length === 0) {
                    result.addons = { status: 'skipped', reason: 'Replace refused: source profile has no addons (would wipe the target)' }
                } else {
                    const merged = mergeNuvioAddonRows(inputs.sourceAddons, inputs.targetAddons, args.mode)
                    const targetCanonical = mergeNuvioAddonRows([], inputs.targetAddons, 'merge').rows
                    if (sameAddonRows(merged.rows, targetCanonical)) {
                        result.addons = { status: 'unchanged' }
                    } else {
                        await driver.writeAddons(token, merged.rows.map(descriptorFromNuvioRow), args.targetIndex)
                        result.addons = { status: 'done', added: merged.added, kept: merged.kept }
                    }
                }
            } catch (error) {
                result.addons = isSharedProfileError(error)
                    ? { status: 'skipped', reason: error instanceof Error ? error.message : 'Skipped (shares primary)' }
                    : { status: 'skipped', reason: `Addons failed: ${error instanceof Error ? error.message : 'unknown error'}` }
            }
        }

        if (args.includePlugins) {
            try {
                const targetShared = sharesPrimary(inputs.profiles, args.targetIndex, 'plugins')
                const sourceShared = sharesPrimary(inputs.profiles, args.sourceIndex, 'plugins')
                if (targetShared) {
                    result.plugins = { status: 'skipped', reason: `Target profile ${args.targetIndex} shares the primary profile's plugins - skipped (shares primary: switch target or disable in Nuvio app)` }
                } else if (sourceShared) {
                    result.plugins = { status: 'skipped', reason: `Source profile ${args.sourceIndex} shares the primary profile's plugins - skipped (shares primary)` }
                } else if (args.mode === 'replace' && inputs.sourcePlugins.length === 0) {
                    result.plugins = { status: 'skipped', reason: 'Replace refused: source profile has no plugins (would wipe the target)' }
                } else {
                    const merged = mergePlugins(inputs.sourcePlugins, inputs.targetPlugins, args.mode)
                    const targetCanonical = mergePlugins([], inputs.targetPlugins, 'merge').plugins
                    if (samePlugins(merged.plugins, targetCanonical)) {
                        result.plugins = { status: 'unchanged' }
                    } else {
                        await driver.writePlugins(token, merged.plugins, args.targetIndex)
                        mergedPlugins = merged.plugins
                        result.plugins = { status: 'done', added: merged.added, kept: merged.kept }
                    }
                }
            } catch (error) {
                result.plugins = isSharedProfileError(error)
                    ? { status: 'skipped', reason: error instanceof Error ? error.message : 'Skipped (shares primary)' }
                    : { status: 'skipped', reason: `Plugins failed: ${error instanceof Error ? error.message : 'unknown error'}` }
            }
        }

        return { result, mergedPlugins, profiles: inputs.profiles }
    }
    const { result, mergedPlugins, profiles } = args.driverOverride
        ? await run(args.driverOverride, args.tokenOverride ?? 'test-token')
        : await withNuvioToken(args.accountId, args.connection, run)

    // Claimed-target mirror: if another AIOManager account claims the target
    // profile, its stale pluginList could wipe the cloned plugins on its next
    // background push. Mirror the merged list onto the claiming connection
    // (never the source connection itself); its addon state is left alone.
    if (!args.driverOverride && mergedPlugins && result.plugins?.status === 'done') {
        try {
            const { getProfileClaims, profileClaimKey, loginScope } = await import('@/lib/profile-claims')
            const { useAccountStore } = await import('@/store/accountStore')
            const { useConnectionStore } = await import('@/store/connectionStore')
            const credentials = args.connection.credentials || {}
            const claims = getProfileClaims(useAccountStore.getState().accounts, {
                baseUrl: credentials.baseUrl,
                loginId: loginScope(credentials),
                profiles: profiles.map(p => ({ id: String(p.id ?? ''), index: profileRowIndex(p) })),
            })
            const claim = claims.get(profileClaimKey({ platform: 'nuvio', profileId: String(args.targetIndex), baseUrl: credentials.baseUrl, loginId: loginScope(credentials) }))
            if (claim && claim.connectionId !== args.connection.id) {
                await useConnectionStore.getState().updateConnection(claim.accountId, claim.connectionId, { pluginList: mergedPlugins })
            }
        } catch {
            // The Nuvio write already landed; a failed mirror only risks the
            // pre-existing claimant-convergence hazard, not data loss here.
        }
    }
    return result
}
