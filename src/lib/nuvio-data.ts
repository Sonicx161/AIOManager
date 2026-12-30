import type { Connection } from '@/types/connection'
import type { createNuvioDriver } from '@/lib/drivers/nuvio'
import type { NuvioAvatar } from './nuvio-avatars.ts'
import { readAvatarCatalogCached } from './nuvio-avatar-catalog-cache.ts'
import { isUnsupportedNuvioRead, mapMediaServers, type NuvioAppSetupRead, type NuvioMediaServerView } from './nuvio-app-setup.ts'
import {
    parseRawHomeSettings, patchHomeCatalogSettingsMany, homeUnknownKeyMismatch, homeItemKey,
    type HomePatch,
} from './nuvio-home-layout.ts'
import {
    parseRawCollections, patchCollectionsMany, collectionsUnknownKeyMismatch, mergeCollections,
    type CollectionPatch,
} from './nuvio-collections.ts'

type NuvioDriver = ReturnType<typeof createNuvioDriver>

export interface NuvioLibraryItem {
    content_id: string
    content_type?: string
    name?: string
    poster?: string
    poster_shape?: string
    background?: string
    description?: string
    release_info?: string
    imdb_rating?: string | number
    genres?: string[]
    addon_base_url?: string
    added_at?: number
}

export interface NuvioCollection {
    id?: string
    title?: string
    backdropImageUrl?: string
    pinToTop?: boolean
    viewMode?: string
    showAllTab?: boolean
    folders?: Array<Record<string, unknown>>
}

// Keeps the first value seen for a read identity, so a rewrite of the same target reuses it.
export function holdForReadIdentity<T>(held: { identity: string; value: T } | null, identity: string, value: T): { identity: string; value: T } {
    return held && held.identity === identity ? held : { identity, value }
}

async function withNuvio<T>(
    accountId: string,
    conn: Connection,
    fn: (driver: NuvioDriver, accessToken: string, profileId?: string | number) => Promise<T>,
): Promise<T> {
    const { fetchConnectionToken, hashRejectedToken, isNuvioJwtAuthError } = await import('@/api/connection')
    const { nuvioDriverFor } = await import('@/lib/drivers/factory')
    const { getOrFetchNuvioToken } = await import('@/lib/nuvio-token-cache')
    const scope = { accountId, baseUrl: conn.credentials?.baseUrl }
    let token = await getOrFetchNuvioToken(conn.id, () => fetchConnectionToken(accountId, conn.id, 'nuvio', conn.credentials?.baseUrl), scope)
    const driver = nuvioDriverFor(conn)
    try {
        return await fn(driver, token.accessToken, token.profileId ?? conn.credentials?.profileId)
    } catch (error) {
        const { isAuthError } = await import('@/store/accountStore')
        if (!isAuthError(error)) throw error
        // A JWT-type 401 names the exact rejected token by hash so the server force-revalidates it.
        const forcedHash = isNuvioJwtAuthError(error) ? await hashRejectedToken(token.accessToken) : undefined
        const { invalidateNuvioToken } = await import('@/lib/nuvio-token-cache')
        invalidateNuvioToken(conn.id)
        token = await getOrFetchNuvioToken(conn.id, () => fetchConnectionToken(accountId, conn.id, 'nuvio', conn.credentials?.baseUrl, forcedHash ? { rejectedTokenHash: forcedHash } : undefined), scope)
        return fn(driver, token.accessToken, token.profileId ?? conn.credentials?.profileId)
    }
}

export function readNuvioLibrary(accountId: string, conn: Connection): Promise<NuvioLibraryItem[]> {
    return withNuvio(accountId, conn, (d, t, p) => d.readLibrary(t, p)) as Promise<NuvioLibraryItem[]>
}

export function readNuvioCollections(accountId: string, conn: Connection): Promise<NuvioCollection[]> {
    return withNuvio(accountId, conn, (d, t, p) => d.readCollections(t, p)) as Promise<NuvioCollection[]>
}

// App setup reads are display-only; an older self-hosted backend without the function answers 404.
async function readAppSetup<T>(read: () => Promise<T[]>): Promise<NuvioAppSetupRead<T>> {
    try {
        return { shared: true, items: await read() }
    } catch (err) {
        if (isUnsupportedNuvioRead(err)) return { shared: false }
        throw err
    }
}

export function readNuvioMediaServers(accountId: string, conn: Connection): Promise<NuvioAppSetupRead<NuvioMediaServerView>> {
    return readAppSetup(async () => mapMediaServers(await withNuvio(accountId, conn, (d, t, p) => d.readMediaServers(t, p))))
}

export function readNuvioHomeLayout(accountId: string, conn: Connection): Promise<NuvioAppSetupRead<unknown>> {
    return readAppSetup(async () => {
        const rows = await withNuvio(accountId, conn, (d, t, p) => d.readHomeCatalogSettings(t, p))
        return Array.isArray(rows) ? rows : []
    })
}

// --- Home layout / collections raw-RMW writers ---------------------------------
// Both pushes are full-replace with no CAS upstream (last-write-wins). The guard
// is: fresh pull → patch the raw blob (unknown keys spread-preserved) → push →
// readback compare. Home/collections rows are strictly per-profile in SQL, so
// no shared-primary roster gate applies (strict profile resolution + readback
// is the guard) - intentionally unlike addons/plugins.

export const NUVIO_HOME_COLLECTIONS_LWW_COPY =
    'Saved to Nuvio. If you also edit this in the Nuvio app, the most recent save wins.'

export class NuvioHomeCollectionsUnsupportedError extends Error {
    unsupported = true
    constructor(message = 'This Nuvio server does not support home layout / collections sync.') {
        super(message)
        this.name = 'NuvioHomeCollectionsUnsupportedError'
    }
}

function isHomeCollectionsUnsupported(err: unknown): boolean {
    const shaped = err as { status?: number; data?: { code?: string } } | null
    return shaped?.status === 404 || shaped?.data?.code === 'PGRST202'
}

function rethrowUnsupported(err: unknown): never {
    if (isHomeCollectionsUnsupported(err)) throw new NuvioHomeCollectionsUnsupportedError()
    throw err
}

export type NuvioHomeLayoutRawRead =
    | { shared: false }
    | { shared: true; raw: Record<string, unknown> | null; updatedAt: string | null; noRow: boolean; malformed: boolean }

export async function readNuvioHomeLayoutRaw(accountId: string, conn: Connection): Promise<NuvioHomeLayoutRawRead> {
    try {
        const rows = await withNuvio(accountId, conn, (d, t, p) => d.readHomeCatalogSettings(t, p))
        const parsed = parseRawHomeSettings(rows)
        return { shared: true, ...parsed }
    } catch (err) {
        if (isHomeCollectionsUnsupported(err)) return { shared: false }
        throw err
    }
}

export type NuvioCollectionsRawRead =
    | { shared: false }
    | { shared: true; exists: boolean; rawList: Array<Record<string, unknown>> | null; updatedAt: string | null }

export async function readNuvioCollectionsRaw(accountId: string, conn: Connection): Promise<NuvioCollectionsRawRead> {
    try {
        const rows = await withNuvio(accountId, conn, (d, t, p) => d.readCollectionsRaw(t, p))
        return { shared: true, ...parseRawCollections(rows) }
    } catch (err) {
        if (isHomeCollectionsUnsupported(err)) return { shared: false }
        throw err
    }
}

export interface NuvioWriteGuard {
    /** Captured UI identity at save start; if it changes mid-flight the write aborts. */
    identity?: string
    currentIdentity?: () => string | undefined
}

function assertIdentityUnchanged(guard: NuvioWriteGuard | undefined): void {
    if (guard?.identity !== undefined && guard.currentIdentity && guard.currentIdentity() !== guard.identity) {
        throw new Error('Profile switched - reload before saving.')
    }
}

export async function writeNuvioHomeLayout(
    accountId: string,
    conn: Connection,
    patch: HomePatch | readonly HomePatch[],
    guard?: NuvioWriteGuard,
): Promise<Record<string, unknown>> {
    const patches = Array.isArray(patch) ? [...patch] : [patch]
    try {
        const rows = await withNuvio(accountId, conn, (d, t, p) => d.readHomeCatalogSettings(t, p))
        const parsed = parseRawHomeSettings(rows)
        if (parsed.malformed) throw new Error('Home layout changed/unavailable - reload before saving.')
        const base: Record<string, unknown> = parsed.raw ?? {}
        assertIdentityUnchanged(guard)
        const next = patchHomeCatalogSettingsMany(base, patches)
        assertIdentityUnchanged(guard)
        await withNuvio(accountId, conn, (d, t, p) => d.writeHomeCatalogSettings(t, next, p))
        const backRows = await withNuvio(accountId, conn, (d, t, p) => d.readHomeCatalogSettings(t, p))
        const back = parseRawHomeSettings(backRows)
        if (!back.raw) throw new Error('Home layout did not read back after saving - reload before saving again.')
        const mismatch = homeUnknownKeyMismatch(base, back.raw)
        if (mismatch) throw new Error(`Home layout saved but readback mismatch (${mismatch}) - reload to review.`)
        // Patched fields must have landed.
        const backByKey = new Map(((Array.isArray(back.raw.items) ? back.raw.items : []) as Array<Record<string, unknown>>)
            .filter(i => i && typeof i === 'object').map(i => [homeItemKey(i), i]))
        const nextItems = (Array.isArray(next.items) ? next.items : []) as Array<Record<string, unknown>>
        for (const item of nextItems) {
            const landed = backByKey.get(homeItemKey(item))
            if (!landed) throw new Error('Home layout saved but a row did not read back - reload to review.')
            if (landed.enabled !== item.enabled || String(landed.custom_title ?? landed.customTitle ?? '') !== String(item.custom_title ?? '')) {
                throw new Error('Home layout saved but a row change did not read back - reload to review.')
            }
        }
        return back.raw
    } catch (err) {
        rethrowUnsupported(err)
    }
}

export async function writeNuvioCollections(
    accountId: string,
    conn: Connection,
    patch: CollectionPatch | readonly CollectionPatch[],
    guard?: NuvioWriteGuard,
): Promise<Array<Record<string, unknown>>> {
    const patches = Array.isArray(patch) ? [...patch] : [patch]
    try {
        const rows = await withNuvio(accountId, conn, (d, t, p) => d.readCollectionsRaw(t, p))
        const pull = parseRawCollections(rows)
        if (!pull.exists && !patches.every(p => p.kind === 'create')) {
            throw new Error('Collections changed/unavailable - reload before saving.')
        }
        const base = pull.rawList ?? []
        assertIdentityUnchanged(guard)
        const next = patchCollectionsMany(base, patches)
        // An empty push deletes every collection: only deliberate delete/replace may do it.
        if (next.length === 0 && pull.exists && !patches.some(p => p.kind === 'delete' || p.kind === 'replaceAll')) {
            throw new Error('Refusing to clear all Nuvio collections without an explicit delete.')
        }
        assertIdentityUnchanged(guard)
        await withNuvio(accountId, conn, (d, t, p) => d.writeCollections(t, next, p))
        const backRows = await withNuvio(accountId, conn, (d, t, p) => d.readCollectionsRaw(t, p))
        const back = parseRawCollections(backRows)
        if (!back.exists || !back.rawList) throw new Error('Collections did not read back after saving - reload before saving again.')
        const mismatch = collectionsUnknownKeyMismatch(base, back.rawList)
        if (mismatch) throw new Error(`Collections saved but readback mismatch (${mismatch}) - reload to review.`)
        const backById = new Map(back.rawList.map(e => [String(e.id ?? ''), e]))
        for (const entry of next) {
            const landed = backById.get(String(entry.id ?? ''))
            if (!landed) throw new Error('Collections saved but an entry did not read back - reload to review.')
            if (String(landed.title ?? '') !== String(entry.title ?? '')) {
                throw new Error('Collections saved but a title change did not read back - reload to review.')
            }
        }
        return back.rawList
    } catch (err) {
        rethrowUnsupported(err)
    }
}

/** Same-login profile-to-profile collections copy (merge appends missing ids; replace is source-verbatim). */
export async function copyNuvioCollectionsToProfile(
    accountId: string,
    conn: Connection,
    opts: { sourceProfileId?: string | number; targetProfileId: string | number; mode: 'merge' | 'replace' },
): Promise<Array<Record<string, unknown>>> {
    try {
        return await withNuvio(accountId, conn, async (d, t) => {
            const sourceRows = await d.readCollectionsRaw(t, opts.sourceProfileId)
            const source = parseRawCollections(sourceRows)
            if (!source.exists) throw new Error('Source profile has no collections to copy.')
            if (opts.mode === 'replace') {
                const list = source.rawList ?? []
                await d.writeCollections(t, list, opts.targetProfileId)
                return list
            }
            const targetRows = await d.readCollectionsRaw(t, opts.targetProfileId)
            const target = parseRawCollections(targetRows)
            const next = mergeCollections(target.exists ? (target.rawList ?? []) : [], source.rawList ?? [])
            await d.writeCollections(t, next, opts.targetProfileId)
            const backRows = await d.readCollectionsRaw(t, opts.targetProfileId)
            const back = parseRawCollections(backRows)
            const mismatch = target.exists && back.rawList ? collectionsUnknownKeyMismatch(target.rawList ?? [], back.rawList) : null
            if (mismatch) throw new Error(`Collections copied but readback mismatch (${mismatch}) - reload to review.`)
            return back.rawList ?? next
        })
    } catch (err) {
        rethrowUnsupported(err)
    }
}

export interface NuvioProfileRow {
    id: string
    profile_index: number
    name: string
    avatar_color_hex?: string
    avatar_id?: string
    uses_primary_addons?: boolean
    pin_enabled?: boolean
}

export function readNuvioProfiles(accountId: string, conn: Connection, opts: { fresh?: boolean } = {}): Promise<NuvioProfileRow[]> {
    return withNuvio(accountId, conn, async (d, t) => {
        const rows = await d.pullProfiles(t, { fresh: opts.fresh })
        return rows.map(r => ({
            id: String(r.id ?? ''),
            profile_index: Number(r.profile_index ?? r.profileIndex ?? 0),
            name: String(r.name ?? 'Profile'),
            avatar_color_hex: typeof r.avatar_color_hex === 'string' ? r.avatar_color_hex : undefined,
            avatar_id: typeof r.avatar_id === 'string' ? r.avatar_id : undefined,
            uses_primary_addons: r.uses_primary_addons === true,
            pin_enabled: r.pin_enabled === true,
        }))
    })
}

export function renameNuvioProfile(accountId: string, conn: Connection, profileId: string, name: string, avatarId?: string | null): Promise<unknown> {
    return withNuvio(accountId, conn, (d, t) => d.renameProfile(t, profileId, name, avatarId))
}

export function createNuvioProfile(accountId: string, conn: Connection, params: { profileIndex: number; name: string; avatarColorHex?: string; avatarId?: string }): Promise<unknown> {
    return withNuvio(accountId, conn, (d, t) => d.createProfile(t, params))
}

// The avatar catalog is a key-only public RPC, so no connection token is needed.
// Memoized per backend baseUrl with single-flight; failures are not cached.
export function readNuvioAvatars(_accountId: string, conn: Pick<Connection, 'credentials'>): Promise<NuvioAvatar[]> {
    return readAvatarCatalogCached(conn.credentials?.baseUrl, () =>
        import('@/lib/drivers/factory').then(({ nuvioDriverFor }) => nuvioDriverFor(conn).getAvatarCatalog()))
}

export function deleteNuvioProfile(accountId: string, conn: Connection, profileId: string | number): Promise<unknown> {
    return withNuvio(accountId, conn, (d, t) => d.deleteProfile(t, profileId))
}

export function readNuvioMemberAccess(accountId: string, conn: Connection): Promise<unknown> {
    return withNuvio(accountId, conn, (d, t) => d.getMemberAccess(t))
}
