import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { RefreshCw, Loader2, Pencil, Check, X, Trash2, Plus, BookOpen, Layers, User, Users, Crosshair, Download, AlertCircle, MoreHorizontal, Lock, Copy, ChevronUp, ChevronDown } from 'lucide-react'
import { AnimatedRefreshIcon } from '@/components/ui/AnimatedIcons'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Tooltip, TooltipTrigger } from '@/components/ui/tooltip'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { toast } from '@/hooks/use-toast'
import { cn, maskEmailLevel, maskNameLevel, maskProfileLevel } from '@/lib/utils'
import { Poster } from '@/components/common/Poster'
import { EmptyState } from '@/components/common/EmptyState'
import { NuvioPluginsPanel } from './NuvioPluginsTab'
import { NuvioAvatarImage, NuvioAvatarPicker } from './NuvioAvatarPicker'
import { cachedRead, isDisplayCacheFresh, peekDisplayCache } from '@/lib/display-read-cache'
import { readNuvioLibrary, readNuvioCollectionsRaw, writeNuvioCollections, copyNuvioCollectionsToProfile, NuvioHomeCollectionsUnsupportedError, readNuvioProfiles, readNuvioAvatars, renameNuvioProfile, createNuvioProfile, deleteNuvioProfile, holdForReadIdentity } from '@/lib/nuvio-data'
import type { NuvioLibraryItem, NuvioCollectionsRawRead, NuvioProfileRow } from '@/lib/nuvio-data'
import { createCollectionEntry, createCollectionFolderEntry, COLLECTION_VIEW_MODES, COLLECTION_TILE_SHAPES, getCollectionFolderSources, addAddonSourceToFolder, removeAddonSourceFromFolder, reorderAddonSourcesInFolder, addonCatalogSourceKey, folderPatchesForCollection, type CollectionPatch } from '@/lib/nuvio-collections'
import { catalogDirectory } from '@/lib/nuvio-app-setup'
import { getEffectiveManifest } from '@/lib/addon-utils'
import { stripManifestSuffix } from '@/lib/addon-url'
import { Switch } from '@/components/ui/switch'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { ReadOnlyBadge, WorkspaceError, WorkspaceLoading } from './workspace/SectionCard'
import { nuvioReadErrorMessage } from './workspace/workspace-model'
import type { NuvioAvatar } from '@/lib/nuvio-avatars'
import type { Connection, ConnectionStatus } from '@/types/connection'
import { downloadNuvioBackup } from '@/api/nuvio-backup'
import { NUVIO_BACKUP_COPY } from './nuvio-backup-copy'
import { useAccountStore } from '@/store/accountStore'
import { useUIStore } from '@/store/uiStore'
import { AccountAvatar } from '@/components/accounts/AccountAvatar'
import { getProfileClaims, resolveProfileState, profileClaimKey, loginScope } from '@/lib/profile-claims'
import type { ProfileRosterState } from '@/lib/profile-claims'
import { resolveNuvioSyncTarget, storedNuvioTargetId } from './nuvio-sync-target'
import { cloneNuvioProfile, previewNuvioProfileClone, type NuvioProfileClonePreview } from '@/lib/nuvio-profile-clone'
import { NuvioProfileTransferDialog } from './NuvioProfileTransferDialog'
import type { NuvioTargetProfile } from './nuvio-sync-target'
import { ProfileQuickAddReview } from './ProfileQuickAddReview'
import { nuvioReadIdentity } from './nuvio-identity'
import type { ProfileQuickAddEntry as NuvioQuickAddEntry } from '@/store/account/profileQuickAdd'

const errMsg = (e: unknown, fallback = 'Try again.') => (e instanceof Error ? e.message : fallback)

const NuvioReadOnly = () => <ReadOnlyBadge label="Read-only. Manage in Nuvio" />

// Identity-keyed resource loader. A boolean `cancelled` flag cannot tell two
// in-flight requests apart: after an identity switch the flag is false again,
// so the OLD request could overwrite the new one's data. A monotonic
// generation counter discards any response that is not from the newest
// request. Data is reset only when the identity (or eligibility) changes :
// a same-scope retry keeps the last successful data underneath the reload.
// Display-only reads are backed by the module SWR cache (nuvio-5): a remount
// or tab switch inside the TTL paints the last result with 0 requests, and a
// stale entry paints immediately while one background read revalidates. The
// caller keeps `revalidating` true until that re-read succeeds so roster
// actions never authorize against an unverified list. Plugins is excluded:
// its panel holds staged edits and never routes through this hook.
export function useNuvioResource<T>(load: () => Promise<T>, identity: string, enabled = true, kind = '') {
    const [data, setData] = useState<T | null>(null)
    const [loading, setLoading] = useState(true)
    const [error, setError] = useState<string | null>(null)
    const [revalidating, setRevalidating] = useState(false)
    const generation = useRef(0)
    const loadRef = useRef(load)
    const enabledRef = useRef(enabled)
    const keyRef = useRef('')
    loadRef.current = load
    enabledRef.current = enabled
    keyRef.current = `nuvio:${kind}:${identity}`

    const invalidate = useCallback(() => { generation.current++ }, [])

    const reload = useCallback(async () => {
        if (!enabledRef.current) return
        const gen = ++generation.current
        setLoading(true)
        setError(null)
        try {
            // Manual reloads bypass the cache and refresh the stored entry.
            const result = await cachedRead(keyRef.current, () => loadRef.current(), { force: true })
            if (gen !== generation.current) return
            setData(result)
        } catch (err) {
            if (gen !== generation.current) return
            setError(nuvioReadErrorMessage(err))
        } finally {
            if (gen === generation.current) setLoading(false)
        }
    }, [])

    useEffect(() => {
        // Invalidate anything still in flight for the previous scope: React runs
        // this before the previous effect's requests can be accepted, and every
        // scope start bumps past every previously issued generation.
        invalidate()
        setError(null)
        setRevalidating(false)
        if (!enabled) {
            setData(null)
            setLoading(false)
            return invalidate
        }
        const key = keyRef.current
        const cached = peekDisplayCache<T>(key)
        if (cached) {
            setData(cached.value)
            setLoading(false)
            // The profile roster backs index-addressed writes, so it always re-reads before unlocking.
            if (kind !== 'profiles' && isDisplayCacheFresh(cached)) return invalidate
            // Stale: keep the last result on screen while one background read refreshes it.
            setRevalidating(true)
            const gen = ++generation.current
            cachedRead(key, () => loadRef.current(), { force: kind === 'profiles' })
                .then(result => { if (gen === generation.current) setData(result) })
                .catch(err => { if (gen === generation.current) setError(nuvioReadErrorMessage(err)) })
                .finally(() => { if (gen === generation.current) { setRevalidating(false); setLoading(false) } })
            return invalidate
        }
        setData(null)
        setLoading(true)
        void reload()
        return invalidate
    }, [identity, enabled, kind, reload, invalidate])

    return { data, loading, error, revalidating, reload }
}

export function TabToolbar({ label, count, loading, onReload, icon, badge }: {
    label?: string
    count?: number
    loading: boolean
    onReload: () => void
    icon?: ReactNode
    badge?: ReactNode
}) {
    return (
        <div className="flex items-center gap-2 mb-4">
            {icon && (
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg border border-border/40 bg-muted/40 text-muted-foreground">
                    {icon}
                </span>
            )}
            {label && (
                <p className="text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground flex-1">{label}</p>
            )}
            {!label && <span className="flex-1" />}
            {badge}
            {count !== undefined && (
                <span className="flex h-5 min-w-5 items-center justify-center rounded-md bg-muted px-1.5 text-xs font-semibold text-muted-foreground">
                    {count}
                </span>
            )}
            <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7 flex items-center justify-center text-muted-foreground hover:text-foreground"
                onClick={onReload}
                disabled={loading}
                aria-label="Reload"
            >
                <AnimatedRefreshIcon isRefreshing={loading} className="h-3.5 w-3.5" />
            </Button>
        </div>
    )
}

const TabLoading = () => <WorkspaceLoading />

function TabError({ message, onRetry }: { message: string; onRetry: () => void }) {
    return <WorkspaceError message={message} onRetry={onRetry} />
}

// The read path (lib/nuvio-data withNuvio) keys off the connection id, the
// backend credentials and the stored profile scope. so those fields, not the
// whole connection object, form the resource identity. Unrelated connection
// churn (status/lastSync updates during a sync) must not re-issue reads.
export { nuvioReadIdentity }

function LibrarySection({ accountId, connection }: { accountId: string; connection: Connection }) {
    const identity = nuvioReadIdentity(accountId, connection, true)
    const load = useCallback(() => readNuvioLibrary(accountId, connection), [accountId, connection])
    const { data, loading, error, revalidating, reload } = useNuvioResource<NuvioLibraryItem[]>(load, identity, true, 'library')
    const items = data || []

    return (
        <div>
            <TabToolbar label="Library" count={data ? items.length : undefined} loading={loading || revalidating} onReload={reload} badge={<NuvioReadOnly />} />
            {error && !data ? <TabError message={error} onRetry={reload} /> : loading ? <TabLoading /> : items.length === 0 ? (
                <EmptyState
                    icon={<BookOpen className="h-5 w-5" />}
                    title="Library is empty"
                    description="Content you save on Nuvio will appear here."
                />
            ) : (
                <>
                {items.length >= 500 && <p className="mb-3 text-xs text-warning" role="status">Showing the first 500 library items. More may exist on Nuvio.</p>}
                <div className="grid grid-cols-3 gap-3 sm:grid-cols-5 md:grid-cols-6 lg:grid-cols-7">
                    {items.map((item, i) => (
                        <div key={`${item.content_id}-${i}`} className="group space-y-1.5">
                            <div className="relative aspect-[2/3] overflow-hidden rounded-xl border border-border/40 bg-muted shadow-sm transition-[transform,opacity,box-shadow] duration-200 group-hover:border-primary/50 group-hover:shadow-lg">
                                <Poster src={item.poster} itemId={item.content_id} itemType={item.content_type} alt={item.name} className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105" />
                            </div>
                            <Tooltip content={item.name || item.content_id}>
                              <TooltipTrigger asChild>
                                <p className="truncate text-[11px] font-medium leading-tight">
                                  {item.name || item.content_id}
                                </p>
                              </TooltipTrigger>
                            </Tooltip>
                            {(item.release_info || item.imdb_rating) && (
                                <p className="truncate text-xs text-muted-foreground">
                                    {[item.release_info, item.imdb_rating ? `★ ${item.imdb_rating}` : null].filter(Boolean).join(' · ')}
                                </p>
                            )}
                        </div>
                    ))}
                </div>
                </>
            )}
        </div>
    )
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
    !!value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null

function CollectionsSection({ accountId, connection }: { accountId: string; connection: Connection }) {
    const identity = nuvioReadIdentity(accountId, connection, true)
    const identityRef = useRef(identity)
    identityRef.current = identity
    const load = useCallback(() => readNuvioCollectionsRaw(accountId, connection), [accountId, connection])
    const { data, loading, error, revalidating, reload } = useNuvioResource<NuvioCollectionsRawRead>(load, identity, true, 'collections')
    const loadProfiles = useCallback(() => readNuvioProfiles(accountId, connection, { fresh: true }), [accountId, connection])
    const profilesRead = useNuvioResource<NuvioProfileRow[]>(loadProfiles, identity, true, 'collections-copy-profiles')
    const baseline = useMemo(
        () => (data?.shared ? (data.rawList || []).map(entry => JSON.parse(JSON.stringify(entry)) as Record<string, unknown>) : []),
        [data],
    )
    const [staged, setStaged] = useState<{ forData: unknown; list: Array<Record<string, unknown>> } | null>(null)
    const [confirmDeleteFolderKey, setConfirmDeleteFolderKey] = useState<string | null>(null)
    const [folderSourcePick, setFolderSourcePick] = useState<Record<string, string>>({})
    const [newFolderTitle, setNewFolderTitle] = useState<Record<string, string>>({})
    useEffect(() => { setStaged(null); setConfirmDeleteFolderKey(null); setFolderSourcePick({}); setNewFolderTitle({}) }, [identity])
    const work = staged && staged.forData === data ? staged.list : baseline
    const dirty = staged !== null && JSON.stringify(work) !== JSON.stringify(baseline)
    const [saving, setSaving] = useState(false)
    const [unsupported, setUnsupported] = useState(false)
    const [newTitle, setNewTitle] = useState('')
    const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
    const [copyTarget, setCopyTarget] = useState('')
    const [confirmReplace, setConfirmReplace] = useState(false)
    const [copying, setCopying] = useState(false)

    const update = (list: Array<Record<string, unknown>>) => setStaged({ forData: data, list })
    const patchEntry = (index: number, fields: Record<string, unknown>) =>
        update(work.map((entry, i) => (i === index ? { ...entry, ...fields } : entry)))
    const move = (index: number, dir: -1 | 1) => {
        const next = work.slice()
        const target = index + dir
        if (target < 0 || target >= next.length) return
        ;[next[index], next[target]] = [next[target], next[index]]
        update(next)
    }
    const str = (v: unknown) => (typeof v === 'string' ? v : '')

    // Installed-addon catalogs for the folder source picker (same directory
    // the Home layout editor matches against), with the transport base URL
    // an official addon source needs.
    const addons = useAccountStore(s => s.accounts.find(a => a.id === accountId)?.addons)
    const catalogDir = useMemo(
        () => catalogDirectory((addons || []).map(addon => ({ manifest: getEffectiveManifest(addon) }))),
        [addons],
    )
    const catalogOptions = useMemo(() => {
        const out: Array<{ key: string; source: Record<string, unknown>; label: string }> = []
        for (const addon of addons || []) {
            const manifest = getEffectiveManifest(addon)
            const addonId = str(manifest?.id)
            if (!addonId) continue
            const addonName = str(manifest?.name) || addonId
            const transport = str((addon as { transportUrl?: unknown }).transportUrl)
            const suffixAt = transport.search(/[?#]/)
            const head = suffixAt >= 0 ? transport.slice(0, suffixAt) : transport
            const base = stripManifestSuffix(head) + (suffixAt >= 0 ? transport.slice(suffixAt) : '')
            for (const cat of manifest.catalogs || []) {
                const type = str(cat.type).toLowerCase()
                const catalogId = str(cat.id)
                if (!type || !catalogId) continue
                if (/(^|[.])search$/i.test(catalogId)) continue
                const source: Record<string, unknown> = {
                    provider: 'addon', addonId, addonBaseUrl: base || null, addonName, type,
                    catalogId, catalogName: str(cat.name) || null, title: str(cat.name) || catalogId, genre: null,
                }
                const key = addonCatalogSourceKey(source)
                if (out.some(option => option.key === key)) continue
                out.push({ key, source, label: `${str(cat.name) || catalogId} · ${addonName} (${type})` })
            }
        }
        return out
    }, [addons])

    const rawFoldersOf = (entry: Record<string, unknown>): unknown[] =>
        Array.isArray(entry.folders) ? entry.folders : []

    // Staged folder edits spread the raw folder; the patch layer re-derives
    // catalogSources and validates on save (empty titles stage freely).
    const patchStagedFolder = (collectionIndex: number, folderIndex: number, folder: Record<string, unknown>) => {
        const folders = rawFoldersOf(work[collectionIndex])
        update(work.map((entry, i) => (i === collectionIndex
            ? { ...entry, folders: folders.map((f, fi) => (fi === folderIndex ? folder : f)) }
            : entry)))
    }
    const stagedFolderApply = (collectionIndex: number, folderIndex: number, apply: (folder: Record<string, unknown>) => Record<string, unknown>) => {
        const folder = asRecord(rawFoldersOf(work[collectionIndex])[folderIndex])
        if (!folder) return
        try {
            patchStagedFolder(collectionIndex, folderIndex, apply(folder))
        } catch (err) {
            toast({ title: 'Folder change not applied', description: errMsg(err), variant: 'destructive' })
        }
    }
    const moveStagedFolder = (collectionIndex: number, folderIndex: number, dir: -1 | 1) => {
        const folders = rawFoldersOf(work[collectionIndex]).slice()
        const target = folderIndex + dir
        if (target < 0 || target >= folders.length) return
        ;[folders[folderIndex], folders[target]] = [folders[target], folders[folderIndex]]
        update(work.map((entry, i) => (i === collectionIndex ? { ...entry, folders } : entry)))
    }
    const moveStagedSource = (collectionIndex: number, folderIndex: number, addonPos: number, dir: -1 | 1) => {
        stagedFolderApply(collectionIndex, folderIndex, folder => {
            const addonSources = getCollectionFolderSources(folder)
                .filter(source => { const p = str(source.provider).toLowerCase(); return !p || p === 'addon' })
            const keys = addonSources.map(source => addonCatalogSourceKey(source))
            const target = addonPos + dir
            if (target < 0 || target >= keys.length) return folder
            ;[keys[addonPos], keys[target]] = [keys[target], keys[addonPos]]
            return reorderAddonSourcesInFolder(folder, keys)
        })
    }
    const addStagedFolder = (collectionIndex: number, collectionKey: string) => {
        const title = (newFolderTitle[collectionKey] || '').trim()
        if (!title) return
        const id = typeof crypto !== 'undefined' && 'randomUUID' in crypto
            ? crypto.randomUUID()
            : `folder_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
        const folders = [...rawFoldersOf(work[collectionIndex]), createCollectionFolderEntry(title, id)]
        update(work.map((entry, i) => (i === collectionIndex ? { ...entry, folders } : entry)))
        setNewFolderTitle(prev => ({ ...prev, [collectionKey]: '' }))
    }

    const create = () => {
        const title = newTitle.trim()
        if (!title) return
        const id = typeof crypto !== 'undefined' && 'randomUUID' in crypto
            ? crypto.randomUUID()
            : `collection_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
        update([...work, createCollectionEntry(work.length ? work : baseline, title, id)])
        setNewTitle('')
    }

    const save = async () => {
        const baselineById = new Map(baseline.map(entry => [str(entry.id), entry]))
        // Touched collections (folders changed vs baseline) and newly created
        // (baseline-less) collections must stage valid folder identity;
        // untouched folders are preserved exactly as pulled.
        for (const entry of work) {
            const baseForCheck = baselineById.get(str(entry.id))
            if (baseForCheck && JSON.stringify(entry.folders ?? null) === JSON.stringify(baseForCheck.folders ?? null)) continue
            const seenFolderIds = new Set<string>()
            for (const folder of rawFoldersOf(entry)) {
                const record = asRecord(folder)
                if (!record) continue
                const folderId = str(record.id)
                if (!folderId || !str(record.title)) {
                    toast({ title: 'Folder needs a title', description: 'Every edited folder needs a title before saving.', variant: 'destructive' })
                    return
                }
                if (seenFolderIds.has(folderId)) {
                    toast({ title: 'Duplicate folder', description: 'Two folders in one collection share an id. Reload before saving.', variant: 'destructive' })
                    return
                }
                seenFolderIds.add(folderId)
            }
        }
        const workIds = work.map(entry => str(entry.id))
        const patches: CollectionPatch[] = []
        for (const entry of baseline) {
            if (!workIds.includes(str(entry.id))) patches.push({ kind: 'delete', id: str(entry.id) })
        }
        for (const entry of work) {
            if (!baselineById.has(str(entry.id))) patches.push({ kind: 'create', entry: { ...entry } })
        }
        for (const entry of work) {
            const base = baselineById.get(str(entry.id))
            if (!base) continue
            if (str(entry.title) !== str(base.title)) patches.push({ kind: 'rename', id: str(entry.id), title: str(entry.title) })
            const fields: Record<string, unknown> = {}
            if (!!entry.pinToTop !== !!base.pinToTop) fields.pinToTop = !!entry.pinToTop
            if (!!entry.showAllTab !== !!base.showAllTab) fields.showAllTab = !!entry.showAllTab
            if (!!entry.focusGlowEnabled !== !!base.focusGlowEnabled) fields.focusGlowEnabled = !!entry.focusGlowEnabled
            if (str(entry.viewMode) !== str(base.viewMode)) fields.viewMode = str(entry.viewMode)
            const backdrop = str(entry.backdropImageUrl) || null
            const baseBackdrop = str(base.backdropImageUrl) || null
            if (backdrop !== baseBackdrop) fields.backdropImageUrl = backdrop
            if (Object.keys(fields).length > 0) patches.push({ kind: 'setFields', id: str(entry.id), fields })
            patches.push(...folderPatchesForCollection(str(entry.id), base, entry))
        }
        const expectedOrder = [
            ...baseline.map(e => str(e.id)).filter(id => workIds.includes(id)),
            ...work.filter(e => !baselineById.has(str(e.id))).map(e => str(e.id)),
        ]
        if (JSON.stringify(workIds) !== JSON.stringify(expectedOrder) && workIds.length > 0) {
            patches.push({ kind: 'reorder', orderedIds: workIds })
        }
        if (patches.length === 0) return
        setSaving(true)
        try {
            await writeNuvioCollections(accountId, connection, patches, { identity, currentIdentity: () => identityRef.current })
            setStaged(null)
            setConfirmDeleteId(null)
            setConfirmDeleteFolderKey(null)
            toast({ title: 'Collections saved', description: 'Saved to Nuvio. If you also edit this in the Nuvio app, the most recent save wins.' })
            void reload()
        } catch (err) {
            if (err instanceof NuvioHomeCollectionsUnsupportedError) setUnsupported(true)
            toast({ title: 'Collections save failed', description: errMsg(err), variant: 'destructive' })
        } finally { setSaving(false) }
    }

    const copyToProfile = async (mode: 'merge' | 'replace') => {
        const target = Number(copyTarget)
        if (!Number.isFinite(target) || target <= 0) return
        setCopying(true)
        setConfirmReplace(false)
        try {
            await copyNuvioCollectionsToProfile(accountId, connection, { targetProfileId: target, mode })
            toast({ title: mode === 'merge' ? 'Collections merged into profile' : 'Collections replaced in profile' })
            void reload()
        } catch (err) {
            toast({ title: 'Profile copy failed', description: errMsg(err), variant: 'destructive' })
        } finally { setCopying(false) }
    }

    const editorDisabled = saving || unsupported || !data?.shared
    const profiles = profilesRead.data || []

    return (
        <div>
            <TabToolbar label="Collections" count={data?.shared ? work.length : undefined} loading={loading || revalidating} onReload={reload} />
            {error && !data ? <TabError message={error} onRetry={reload} /> : loading && !data ? <TabLoading /> : !data?.shared || unsupported ? (
                <EmptyState
                    icon={<Layers className="h-5 w-5" />}
                    title="Collections not shared"
                    description="This Nuvio server does not share collections."
                />
            ) : (
                <div className="space-y-3">
                    {work.length === 0 && !dirty ? (
                        <EmptyState
                            icon={<Layers className="h-5 w-5" />}
                            title="No collections"
                            description="Create one below, or collections you make on Nuvio will appear here."
                        />
                    ) : (
                        <div className="space-y-1.5">
                            {work.map((c, i) => {
                                const id = str(c.id)
                                const folders = Array.isArray(c.folders) ? c.folders : []
                                const viewMode = str(c.viewMode)
                                const viewOptions = viewMode && !(COLLECTION_VIEW_MODES as readonly string[]).includes(viewMode)
                                    ? [viewMode, ...COLLECTION_VIEW_MODES]
                                    : [...COLLECTION_VIEW_MODES]
                                return (
                                    <div
                                        key={id || i}
                                        className="rounded-2xl border border-border/40 bg-card shadow-sm px-3.5 py-2.5"
                                        data-theme-part="panel"
                                    >
                                        <div className="flex flex-wrap items-center gap-2">
                                            <div className="flex shrink-0 flex-col">
                                                <Button variant="ghost" size="icon" className="h-6 w-7" aria-label={`Move ${str(c.title) || 'collection'} up`} disabled={editorDisabled || i === 0} onClick={() => move(i, -1)}>↑</Button>
                                                <Button variant="ghost" size="icon" className="h-6 w-7" aria-label={`Move ${str(c.title) || 'collection'} down`} disabled={editorDisabled || i === work.length - 1} onClick={() => move(i, 1)}>↓</Button>
                                            </div>
                                            <Input
                                                value={str(c.title)}
                                                aria-label="Collection title"
                                                disabled={editorDisabled}
                                                onChange={e => patchEntry(i, { title: e.target.value })}
                                                className="h-8 min-w-[140px] flex-1 text-sm"
                                            />
                                            <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                                                Pin
                                                <Switch checked={!!c.pinToTop} disabled={editorDisabled} onCheckedChange={v => patchEntry(i, { pinToTop: v })} aria-label={`Pin ${str(c.title) || 'collection'} to top`} />
                                            </label>
                                            <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                                                Show all tab
                                                <Switch checked={c.showAllTab !== false} disabled={editorDisabled} onCheckedChange={v => patchEntry(i, { showAllTab: v })} aria-label={`Show all tab for ${str(c.title) || 'collection'}`} />
                                            </label>
                                            <Select value={viewMode} disabled={editorDisabled} onValueChange={v => patchEntry(i, { viewMode: v })}>
                                                <SelectTrigger aria-label="View mode" className="h-8 w-auto min-w-0 rounded-lg px-2 text-xs">
                                                    <SelectValue placeholder={viewOptions[0] ?? 'View mode'} />
                                                </SelectTrigger>
                                                <SelectContent>
                                                    {viewOptions.map(mode => <SelectItem key={mode} value={mode}>{mode}</SelectItem>)}
                                                </SelectContent>
                                            </Select>
                                            {confirmDeleteId === id ? (
                                                <Button variant="destructive" size="sm" className="h-8 shrink-0 text-xs" disabled={editorDisabled} onClick={() => { update(work.filter((_, idx) => idx !== i)); setConfirmDeleteId(null) }}>
                                                    Confirm delete
                                                </Button>
                                            ) : (
                                                <Button variant="ghost" size="icon" className="h-8 w-8 shrink-0 text-destructive/80 hover:bg-destructive/10" disabled={editorDisabled} aria-label={`Delete ${str(c.title) || 'collection'}`} onClick={() => setConfirmDeleteId(id)}>
                                                    <Trash2 className="h-4 w-4" />
                                                </Button>
                                            )}
                                        </div>
                                        <div className="mt-2 flex flex-wrap items-center gap-2 pl-9">
                                            <Input
                                                value={str(c.backdropImageUrl)}
                                                placeholder="Backdrop image URL"
                                                aria-label="Backdrop image URL"
                                                disabled={editorDisabled}
                                                onChange={e => patchEntry(i, { backdropImageUrl: e.target.value || null })}
                                                className="h-8 min-w-[180px] flex-1 text-xs"
                                            />
                                            <span className="text-[11px] text-muted-foreground/70">
                                                {folders.length} folder{folders.length === 1 ? '' : 's'}
                                                {confirmDeleteId === id ? ' · Delete is staged until Save' : ''}
                                            </span>
                                        </div>
                                        <div className="mt-2.5 space-y-2 sm:pl-9">
                                            {folders.length === 0 ? (
                                                <p className="px-1 text-[11px] text-muted-foreground/70">
                                                    No folders yet. A folder groups catalog sources into one row on Nuvio.
                                                </p>
                                            ) : folders.map((rawFolder, fi) => {
                                                const folder = asRecord(rawFolder)
                                                if (!folder) {
                                                    return (
                                                        <p key={fi} className="px-1 text-[11px] text-muted-foreground/70">
                                                            Unrecognized folder entry - kept as-is.
                                                        </p>
                                                    )
                                                }
                                                const folderId = str(folder.id)
                                                const folderKey = `${id || i}:${folderId || fi}`
                                                const sources = getCollectionFolderSources(folder)
                                                const addonSources = sources.filter(source => {
                                                    const provider = str(source.provider).toLowerCase()
                                                    return !provider || provider === 'addon'
                                                })
                                                const tileShape = str(folder.tileShape)
                                                const tileOptions = tileShape && !(COLLECTION_TILE_SHAPES as readonly string[]).includes(tileShape)
                                                    ? [tileShape, ...COLLECTION_TILE_SHAPES]
                                                    : [...COLLECTION_TILE_SHAPES]
                                                const stageFolder = (fields: Record<string, unknown>) =>
                                                    patchStagedFolder(i, fi, { ...folder, ...fields })
                                                const pickKey = folderSourcePick[folderKey] || ''
                                                return (
                                                    <div key={folderKey} className="space-y-2 rounded-xl border border-border/35 bg-muted/20 px-2.5 py-2">
                                                        <div className="flex flex-wrap items-center gap-1.5">
                                                            <div className="flex shrink-0 items-center gap-0.5">
                                                                <Button variant="ghost" size="icon" className="h-7 w-7 text-xs" aria-label={`Move folder ${str(folder.title) || 'folder'} up`} disabled={editorDisabled || fi === 0} onClick={() => moveStagedFolder(i, fi, -1)}>↑</Button>
                                                                <Button variant="ghost" size="icon" className="h-7 w-7 text-xs" aria-label={`Move folder ${str(folder.title) || 'folder'} down`} disabled={editorDisabled || fi === folders.length - 1} onClick={() => moveStagedFolder(i, fi, 1)}>↓</Button>
                                                            </div>
                                                            <Input
                                                                value={str(folder.title)}
                                                                aria-label="Folder title"
                                                                disabled={editorDisabled}
                                                                onChange={e => stageFolder({ title: e.target.value })}
                                                                className="h-7 min-w-[120px] flex-1 text-xs"
                                                            />
                                                            <Select value={tileShape} disabled={editorDisabled} onValueChange={v => stageFolder({ tileShape: v })}>
                                                                <SelectTrigger aria-label="Folder tile shape" className="h-7 w-auto min-w-0 rounded-lg px-1.5 text-xs">
                                                                    <SelectValue placeholder={tileOptions[0] ?? 'Tile shape'} />
                                                                </SelectTrigger>
                                                                <SelectContent>
                                                                    {tileOptions.map(shape => <SelectItem key={shape} value={shape}>{shape}</SelectItem>)}
                                                                </SelectContent>
                                                            </Select>
                                                            <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                                                                Hide title
                                                                <Switch checked={!!folder.hideTitle} disabled={editorDisabled} onCheckedChange={v => stageFolder({ hideTitle: v })} aria-label={`Hide title for folder ${str(folder.title) || 'folder'}`} />
                                                            </label>
                                                            {confirmDeleteFolderKey === folderKey ? (
                                                                <Button variant="destructive" size="sm" className="h-7 shrink-0 text-[11px]" disabled={editorDisabled} onClick={() => { update(work.map((entry, ci) => (ci === i ? { ...entry, folders: rawFoldersOf(entry).filter((_, idx) => idx !== fi) } : entry))); setConfirmDeleteFolderKey(null) }}>
                                                                    Confirm delete folder
                                                                </Button>
                                                            ) : (
                                                                <Button variant="ghost" size="icon" className="h-7 w-7 shrink-0 text-destructive/80 hover:bg-destructive/10" disabled={editorDisabled} aria-label={`Delete folder ${str(folder.title) || 'folder'}`} onClick={() => setConfirmDeleteFolderKey(folderKey)}>
                                                                    <Trash2 className="h-3.5 w-3.5" />
                                                                </Button>
                                                            )}
                                                        </div>
                                                        <div className="flex flex-wrap items-center gap-1.5">
                                                            <Input
                                                                value={str(folder.coverImageUrl)}
                                                                placeholder="Cover image URL"
                                                                aria-label="Folder cover image URL"
                                                                disabled={editorDisabled}
                                                                onChange={e => stageFolder({ coverImageUrl: e.target.value || null })}
                                                                className="h-7 min-w-[150px] flex-1 text-[11px]"
                                                            />
                                                            <Input
                                                                value={str(folder.coverEmoji)}
                                                                placeholder="Emoji"
                                                                aria-label="Folder cover emoji"
                                                                disabled={editorDisabled}
                                                                onChange={e => stageFolder({ coverEmoji: e.target.value || null })}
                                                                className="h-7 w-[76px] text-[11px]"
                                                            />
                                                            <Input
                                                                value={str(folder.focusGifUrl)}
                                                                placeholder="Focus GIF URL"
                                                                aria-label="Folder focus GIF URL"
                                                                disabled={editorDisabled}
                                                                onChange={e => stageFolder({ focusGifUrl: e.target.value || null })}
                                                                className="h-7 min-w-[140px] flex-1 text-[11px]"
                                                            />
                                                            <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                                                                Focus GIF
                                                                <Switch checked={folder.focusGifEnabled !== false} disabled={editorDisabled} onCheckedChange={v => stageFolder({ focusGifEnabled: v })} aria-label={`Enable focus GIF for folder ${str(folder.title) || 'folder'}`} />
                                                            </label>
                                                        </div>
                                                        {sources.length === 0 ? (
                                                            <p className="px-1 text-[11px] text-warning" role="status">
                                                                This folder has no sources and won&apos;t show on device
                                                            </p>
                                                        ) : (
                                                            <ul className="space-y-1">
                                                                {sources.map((source, si) => {
                                                                    const provider = str(source.provider).toLowerCase()
                                                                    if (provider && provider !== 'addon') {
                                                                        const label = provider === 'tmdb'
                                                                            ? `TMDB${str(source.tmdbSourceType) ? ` · ${str(source.tmdbSourceType)}` : ''}`
                                                                            : provider === 'trakt'
                                                                                ? 'Trakt'
                                                                                : provider
                                                                        return (
                                                                            <li key={si} className="flex items-center gap-1.5 px-1 text-[11px] text-muted-foreground">
                                                                                <span className="rounded bg-muted px-1.5 py-0.5 font-semibold uppercase tracking-wide">{label}</span>
                                                                                <span className="min-w-0 flex-1 truncate">
                                                                                    {str(source.title) || str(source.catalogName) || str(source.catalogId) || label}
                                                                                </span>
                                                                                <span className="shrink-0">Managed in Nuvio - kept as-is</span>
                                                                            </li>
                                                                        )
                                                                    }
                                                                    const sourceAddonId = str(source.addonId || source.addon_id)
                                                                    const sourceType = str(source.type)
                                                                    const matched = catalogDir.catalogs.has(`${sourceAddonId}:${sourceType}:${str(source.catalogId || source.catalog_id)}`)
                                                                        || catalogDir.catalogs.has(`${sourceAddonId}:${sourceType.toLowerCase()}:${str(source.catalogId || source.catalog_id)}`)
                                                                    const addonPos = addonSources.indexOf(source)
                                                                    const sourceTitle = str(source.title) || str(source.catalogName) || str(source.catalogId) || 'Catalog source'
                                                                    return (
                                                                        <li key={si} className="flex items-center gap-1.5 px-1 text-[11px]">
                                                                            <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', matched ? 'bg-emerald-500' : 'bg-amber-500')} aria-hidden="true" />
                                                                            <span className="min-w-0 flex-1 truncate">
                                                                                <span className="font-medium">{sourceTitle}</span>
                                                                                <span className="text-muted-foreground">
                                                                                    {' · '}
                                                                                    {str(source.addonName || source.addon_name) || sourceAddonId || 'Addon'}
                                                                                    {sourceType ? ` (${sourceType})` : ''}
                                                                                    {' · '}
                                                                                    {matched ? 'Installed addon' : 'Not in installed addons'}
                                                                                </span>
                                                                            </span>
                                                                            <div className="flex shrink-0 items-center gap-0.5">
                                                                                <Button variant="ghost" size="icon" className="h-6 w-6" aria-label={`Move source ${sourceTitle} up`} disabled={editorDisabled || addonPos === 0} onClick={() => moveStagedSource(i, fi, addonPos, -1)}><ChevronUp className="h-3 w-3" /></Button>
                                                                                <Button variant="ghost" size="icon" className="h-6 w-6" aria-label={`Move source ${sourceTitle} down`} disabled={editorDisabled || addonPos === addonSources.length - 1} onClick={() => moveStagedSource(i, fi, addonPos, 1)}><ChevronDown className="h-3 w-3" /></Button>
                                                                                <Button variant="ghost" size="icon" className="h-6 w-6 shrink-0 text-destructive/80 hover:bg-destructive/10" disabled={editorDisabled} aria-label={`Remove source ${sourceTitle}`} onClick={() => stagedFolderApply(i, fi, current => removeAddonSourceFromFolder(current, addonCatalogSourceKey(source)))}><Trash2 className="h-3 w-3" /></Button>
                                                                            </div>
                                                                        </li>
                                                                    )
                                                                })}
                                                            </ul>
                                                        )}
                                                        {catalogOptions.length === 0 ? (
                                                            <p className="px-1 text-[11px] text-muted-foreground/70">
                                                                No installed addon catalogs available to add. Sources already in this folder are kept.
                                                            </p>
                                                        ) : (
                                                            <div className="flex flex-wrap items-center gap-1.5">
                                                                <Select value={pickKey} disabled={editorDisabled} onValueChange={v => setFolderSourcePick(prev => ({ ...prev, [folderKey]: v }))}>
                                                                    <SelectTrigger aria-label={`Add catalog source to folder ${str(folder.title) || 'folder'}`} className="h-7 min-w-[150px] flex-1 rounded-lg px-1.5 text-[11px]">
                                                                        <SelectValue placeholder="Add a catalog source…" />
                                                                    </SelectTrigger>
                                                                    <SelectContent>
                                                                        {catalogOptions.map(option => {
                                                                            const taken = addonSources.some(source => addonCatalogSourceKey(source) === option.key)
                                                                            return <SelectItem key={option.key} value={option.key} disabled={taken}>{option.label}{taken ? ' (already in folder)' : ''}</SelectItem>
                                                                        })}
                                                                    </SelectContent>
                                                                </Select>
                                                                <Button
                                                                    size="sm" variant="outline"
                                                                    className="h-7 shrink-0 gap-1 text-[11px]"
                                                                    disabled={editorDisabled || !pickKey}
                                                                    onClick={() => {
                                                                        const option = catalogOptions.find(o => o.key === pickKey)
                                                                        if (!option) return
                                                                        stagedFolderApply(i, fi, current => addAddonSourceToFolder(current, option.source))
                                                                        setFolderSourcePick(prev => ({ ...prev, [folderKey]: '' }))
                                                                    }}
                                                                >
                                                                    <Plus className="h-3 w-3" /> Add source
                                                                </Button>
                                                            </div>
                                                        )}
                                                    </div>
                                                )
                                            })}
                                            <div className="flex flex-wrap items-center gap-1.5">
                                                <Input
                                                    value={newFolderTitle[`${id || i}`] || ''}
                                                    placeholder="New folder title"
                                                    aria-label="New folder title"
                                                    disabled={editorDisabled}
                                                    onChange={e => setNewFolderTitle(prev => ({ ...prev, [`${id || i}`]: e.target.value }))}
                                                    onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addStagedFolder(i, `${id || i}`) } }}
                                                    className="h-7 min-w-[140px] flex-1 text-[11px]"
                                                />
                                                <Button size="sm" variant="outline" className="h-7 shrink-0 gap-1 text-[11px]" disabled={editorDisabled || !(newFolderTitle[`${id || i}`] || '').trim()} onClick={() => addStagedFolder(i, `${id || i}`)}>
                                                    <Plus className="h-3 w-3" /> Add folder
                                                </Button>
                                            </div>
                                        </div>
                                    </div>
                                )
                            })}
                        </div>
                    )}

                    {dirty && (
                        <div className="flex items-center gap-2" role="status">
                            <span className="flex-1 text-xs text-muted-foreground">Unsaved collection changes.</span>
                            <Button variant="ghost" size="sm" className="h-8 text-xs" disabled={saving} onClick={() => { setStaged(null); setConfirmDeleteId(null); setConfirmDeleteFolderKey(null) }}>Discard</Button>
                            <Button size="sm" className="h-8 text-xs" disabled={saving} onClick={() => void save()}>{saving ? 'Saving…' : 'Save'}</Button>
                        </div>
                    )}

                    <div className="flex flex-wrap gap-2 border-t border-border/40 pt-3">
                        <Input
                            value={newTitle}
                            placeholder="New collection title"
                            aria-label="New collection title"
                            disabled={editorDisabled}
                            onChange={e => setNewTitle(e.target.value)}
                            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); create() } }}
                            className="h-8 min-w-[160px] flex-1 text-xs"
                        />
                        <Button size="sm" variant="outline" className="h-8 shrink-0 gap-1.5 text-xs" disabled={editorDisabled || !newTitle.trim()} onClick={create}>
                            <Plus className="h-3.5 w-3.5" /> Create collection
                        </Button>
                    </div>

                    {profiles.length > 0 && (
                        <div className="flex flex-wrap items-center gap-2 border-t border-border/40 pt-3">
                            <span className="text-xs text-muted-foreground">Copy to profile</span>
                            <Select value={copyTarget} disabled={copying} onValueChange={v => { setCopyTarget(v); setConfirmReplace(false) }}>
                                <SelectTrigger aria-label="Target profile" className="h-8 w-auto min-w-0 rounded-lg px-2 text-xs">
                                    <SelectValue placeholder="Choose profile…" />
                                </SelectTrigger>
                                <SelectContent>
                                    {profiles.map(p => <SelectItem key={p.id} value={String(p.profile_index)}>{p.name} (profile {p.profile_index})</SelectItem>)}
                                </SelectContent>
                            </Select>
                            <Button size="sm" variant="outline" className="h-8 text-xs" disabled={copying || !copyTarget} onClick={() => void copyToProfile('merge')}>
                                Merge copy
                            </Button>
                            {confirmReplace ? (
                                <Button size="sm" variant="destructive" className="h-8 text-xs" disabled={copying} onClick={() => void copyToProfile('replace')}>
                                    Confirm replace
                                </Button>
                            ) : (
                                <Button size="sm" variant="outline" className="h-8 text-xs" disabled={copying || !copyTarget} onClick={() => setConfirmReplace(true)}>
                                    Replace copy
                                </Button>
                            )}
                        </div>
                    )}
                    <p className="text-[11px] leading-relaxed text-muted-foreground/80">
                        Merge adds collections the target profile does not have yet. Replace overwrites the target profile's collections with this profile's.
                    </p>
                </div>
            )}
        </div>
    )
}

// ONE roster is both the sync-target picker and the profile manager (approved
// unified-roster direction): the radio column selects the target, each row
// states its role and ownership in words, and every occasional or destructive
// action lives in the row menu. There is no second list that a create, delete,
// rename, or switch could leave stale.
function NuvioProfilesRoster({ accountId, connection, status, activeProfileId, profiles, loading, revalidating, error, reload }: {
    accountId: string
    connection: Connection
    status?: ConnectionStatus
    activeProfileId?: string | null
    profiles: NuvioProfileRow[]
    loading: boolean
    revalidating: boolean
    error: string | null
    reload: () => Promise<void>
}) {
    const accounts = useAccountStore(s => s.accounts)
    const privacyEnabled = useUIStore(s => s.isPrivacyModeEnabled)
    const privacyLevelProfiles = useUIStore(s => s.privacyLevelProfiles)
    const privacyLevelNames = useUIStore(s => s.privacyLevelNames)
    const privacyLevelEmail = useUIStore(s => s.privacyLevelEmail)
    const profilePrivacyLevel = privacyEnabled ? privacyLevelProfiles : 0
    const profileLabel = useCallback((name?: string) => maskProfileLevel(name || 'Profile', profilePrivacyLevel), [profilePrivacyLevel])
    const accountLabel = (name: string) => name.includes('@')
        ? maskEmailLevel(name, privacyEnabled ? privacyLevelEmail : 0)
        : maskNameLevel(name, privacyEnabled ? privacyLevelNames : 0)
    const [busy, setBusy] = useState(false)
    const [editId, setEditId] = useState<string | null>(null)
    const [editName, setEditName] = useState('')
    const [newName, setNewName] = useState('')
    const [confirm, setConfirm] = useState<NuvioProfileRow | null>(null)
    const [quickAddEntries, setQuickAddEntries] = useState<NuvioQuickAddEntry[] | null>(null)
    const [switching, setSwitching] = useState(false)
    const [pending, setPending] = useState<NuvioTargetProfile | null>(null)
    const [cloneTarget, setCloneTarget] = useState<NuvioProfileRow | null>(null)
    const [cloneSourceId, setCloneSourceId] = useState('')
    const [cloneMode, setCloneMode] = useState<'merge' | 'replace'>('merge')
    const [cloneAddons, setCloneAddons] = useState(true)
    const [clonePlugins, setClonePlugins] = useState(true)
    const [clonePreview, setClonePreview] = useState<NuvioProfileClonePreview | null>(null)
    const [clonePreviewError, setClonePreviewError] = useState<string | null>(null)
    const [clonePreviewLoading, setClonePreviewLoading] = useState(false)
    const [cloneBusy, setCloneBusy] = useState(false)
    const [cloneOutcomes, setCloneOutcomes] = useState<string[]>([])
    const [avatars, setAvatars] = useState<NuvioAvatar[]>([])
    const [newAvatarId, setNewAvatarId] = useState('')
    const [editAvatarId, setEditAvatarId] = useState('')
    const avatarConnection = useMemo(() => ({ credentials: connection.credentials }), [connection.credentials])

    useEffect(() => {
        let cancelled = false
        void readNuvioAvatars(accountId, avatarConnection)
            .then(rows => { if (!cancelled) setAvatars(rows) })
            .catch(() => {})
        return () => { cancelled = true }
    }, [accountId, avatarConnection])

    // Account-level subscription: deleting an account must release its claim chip.
    const claims = useMemo(() => getProfileClaims(accounts, {
        baseUrl: connection.credentials?.baseUrl,
        loginId: loginScope(connection.credentials),
        profiles: profiles.map(profile => ({ id: profile.id, index: profile.profile_index })),
    }), [accounts, connection.credentials, profiles])
    const stale = !!error || status === 'expired'
    // Destructive actions stay off while the list is refreshing or unverified:
    // a rename/create/delete against a stale list is a write we can't stand behind.
    // A cached roster stays locked while its background revalidation runs and
    // after it fails: actions unlock only once the re-read succeeds.
    const actionsDisabled = stale || busy || loading || revalidating
    // A stale or still-loading list cannot back a target switch either.
    const switchDisabled = switching || loading || revalidating || !!error

    const openClaimedAccount = useCallback((claimAccountId: string) => {
        const owner = accounts.find(a => a.id === claimAccountId)
        if (!owner) return
        useUIStore.getState().openAddAccountDialog(owner)
    }, [accounts])

    const rosterBackend = connection.credentials?.baseUrl
    const rosterLogin = loginScope(connection.credentials)

    const rowState = (p: NuvioProfileRow): ProfileRosterState =>
        resolveProfileState(
            { platform: 'nuvio', profileId: String(p.profile_index), baseUrl: rosterBackend, loginId: rosterLogin },
            claims,
            accountId,
            connection.id,
        )

    const claimedOnRow = (p: NuvioProfileRow) => claims.get(profileClaimKey({ platform: 'nuvio', profileId: String(p.profile_index), baseUrl: rosterBackend, loginId: rosterLogin }))

    // The roster follows the SAME effective target the writer uses
    // (mapping > profileIndex > profileId, digits = index), including the
    // driver's primary-profile default when nothing is stored: the radio marks
    // that default like an explicit target, and the delete guard protects it.
    const currentTargetId = useMemo(
        () => storedNuvioTargetId({ credentials: connection.credentials, profileMapping: connection.profileMapping, activeProfileId }),
        [connection.credentials, connection.profileMapping, activeProfileId],
    )
    const target = useMemo(
        () => resolveNuvioSyncTarget(
            profiles.map(p => ({ id: p.id, index: p.profile_index, name: p.name })),
            currentTargetId,
        ),
        [profiles, currentTargetId],
    )
    const isTargetProfile = (p: NuvioProfileRow) =>
        !!target.active && target.active.id === p.id && target.active.index === p.profile_index

    const beginSwitch = (p: NuvioProfileRow) => {
        if (switchDisabled || isTargetProfile(p)) return
        // Opening one confirm closes the other: both replace addon state and
        // must never be armed at the same time.
        setConfirm(null)
        setCloneTarget(null)
        setPending({ id: p.id, index: p.profile_index, name: p.name })
    }

    const openClone = (p: NuvioProfileRow) => {
        if (actionsDisabled) return
        setConfirm(null)
        setPending(null)
        setEditId(null)
        setCloneOutcomes([])
        setClonePreview(null)
        setClonePreviewError(null)
        setCloneMode('merge')
        setCloneAddons(true)
        setClonePlugins(true)
        const defaultSource = target.active && target.active.id !== p.id
            ? target.active.id
            : profiles.find(x => x.id !== p.id)?.id || ''
        setCloneSourceId(defaultSource)
        setCloneTarget(p)
    }

    const cloneSource = cloneTarget ? profiles.find(p => p.id === cloneSourceId) : undefined

    useEffect(() => {
        if (!cloneTarget || !cloneSource) return
        let cancelled = false
        setClonePreviewLoading(true)
        setClonePreviewError(null)
        previewNuvioProfileClone({
            accountId,
            connection,
            sourceIndex: cloneSource.profile_index,
            targetIndex: cloneTarget.profile_index,
            mode: cloneMode,
            includeAddons: cloneAddons,
            includePlugins: clonePlugins,
        })
            .then(preview => { if (!cancelled) setClonePreview(preview) })
            .catch(e => { if (!cancelled) { setClonePreview(null); setClonePreviewError(errMsg(e, 'Could not load the clone preview.')) } })
            .finally(() => { if (!cancelled) setClonePreviewLoading(false) })
        return () => { cancelled = true }
        // cloneSource is derived from cloneSourceId; listing both is harmless.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [cloneTarget, cloneSourceId, cloneMode, cloneAddons, clonePlugins, accountId, connection])

    const cloneReplaceDisabled = !!clonePreview && clonePreviewLoading === false && (
        (cloneAddons && !!clonePreview.addons && clonePreview.addons.sourceCount === 0) ||
        (clonePlugins && !!clonePreview.plugins && clonePreview.plugins.sourceCount === 0)
    )

    const doCloneToProfile = async () => {
        if (!cloneTarget || !cloneSource || actionsDisabled || cloneBusy || clonePreviewLoading || clonePreviewError) return
        setCloneBusy(true)
        try {
            const result = await cloneNuvioProfile({
                accountId,
                connection,
                sourceIndex: cloneSource.profile_index,
                targetIndex: cloneTarget.profile_index,
                mode: cloneMode,
                includeAddons: cloneAddons,
                includePlugins: clonePlugins,
                expectedTargetFingerprint: clonePreview?.targetFingerprint,
            })
            const formatDomain = (label: string, outcome: { status: string; added?: number; kept?: number; reason?: string } | undefined) => {
                if (!outcome) return `${label}: not included`
                if (outcome.status === 'done') return `${label}: +${outcome.added ?? 0} added · ${outcome.kept ?? 0} kept`
                if (outcome.status === 'unchanged') return `${label}: unchanged (already up to date)`
                return `${label}: ${outcome.reason || 'skipped'}`
            }
            const lines: string[] = []
            if (cloneAddons) lines.push(formatDomain('Addons', result.addons))
            if (clonePlugins) lines.push(formatDomain('Plugins', result.plugins))
            setCloneOutcomes(lines)
            const claimedNote = claimedOnRow(cloneTarget)
                ? ' The claiming account’s addons will converge on its next sync.'
                : ''
            const addonsPart = result.addons?.status === 'done' ? `addons +${result.addons.added}` : null
            const pluginsPart = result.plugins?.status === 'done' ? `plugins +${result.plugins.added}` : null
            const anyDone = addonsPart || pluginsPart
            toast({
                title: anyDone ? `Cloned to ${profileLabel(cloneTarget.name)}` : 'Nothing cloned',
                description: anyDone
                    ? `Cloned to ${profileLabel(cloneTarget.name)}: ${[addonsPart, pluginsPart].filter(Boolean).join(', ')}.${claimedNote}`
                    : lines.join(' '),
                variant: anyDone ? undefined : 'destructive',
            })
        } catch (e) {
            toast({ title: 'Clone failed', description: errMsg(e), variant: 'destructive' })
        } finally {
            setCloneBusy(false)
        }
    }

    // Mirror the writer: mapping > profileIndex > profileId, digits resolve as
    // an index and anything else as a UUID. An empty stored target means the
    // driver's primary-profile default is the effective target.
    const doSwitch = useCallback(async (p: NuvioTargetProfile) => {
        if (switchDisabled) return
        const profileKey = p.index > 0 ? String(p.index) : p.id
        if (!profileKey) { toast({ title: 'Profile has no usable id', variant: 'destructive' }); return }
        setSwitching(true)
        try {
            const { setConnectionProfile } = await import('@/api/connection')
            await setConnectionProfile(connection.id, profileKey)
            const { invalidateNuvioToken } = await import('@/lib/nuvio-token-cache')
            const { invalidateNuvioProfileCache } = await import('@/lib/nuvio-profile-cache')
            invalidateNuvioToken(connection.id)
            invalidateNuvioProfileCache()
            const { updateConnection, syncConnections } = (await import('@/store/connectionStore')).useConnectionStore.getState()
            // The writer's credential fallback reads profileIndex BEFORE
            // profileId, so both fields must point at the chosen profile or
            // the switch would not move the effective push target.
            await updateConnection(accountId, connection.id, {
                ...(activeProfileId && connection.profileMapping?.[activeProfileId] !== undefined && p.index > 0
                    ? { profileMapping: { ...connection.profileMapping, [activeProfileId]: p.index } }
                    : {}),
                credentials: {
                    ...connection.credentials,
                    profileId: profileKey,
                    profileIndex: p.index > 0 ? String(p.index) : '',
                },
            })
            toast({ title: `Switched to ${profileLabel(p.name)}` })
            syncConnections(accountId).catch((err) => {
                toast({ title: 'Profile switched, but sync did not finish', description: err instanceof Error ? err.message : 'Addons may not have pushed to the new profile yet.', variant: 'destructive' })
            })
        } catch (err) {
            toast({ title: 'Could not switch profile', description: err instanceof Error ? err.message : 'Try again.', variant: 'destructive' })
        } finally {
            setSwitching(false)
            setPending(null)
        }
    }, [accountId, connection.id, connection.credentials, connection.profileMapping, activeProfileId, switchDisabled, profileLabel])

    const doRename = async (p: NuvioProfileRow) => {
        // Keyboard (Enter) path must respect the same gate as the buttons.
        if (actionsDisabled) return
        const name = editName.trim()
        if (!name || (name === p.name && editAvatarId === (p.avatar_id || ''))) { setEditId(null); return }
        setBusy(true)
        // Only send the avatar when it changed: an untouched row must never
        // clobber an unknown/custom avatar, while "Default" clears it with null.
        const avatarId = editAvatarId !== (p.avatar_id || '') ? (editAvatarId || null) : undefined
        try { await renameNuvioProfile(accountId, connection, p.id, name, avatarId); setEditId(null); await reload(); toast({ title: 'Profile renamed' }) }
        catch (e) { toast({ title: 'Profile update failed', description: errMsg(e), variant: 'destructive' }) }
        finally { setBusy(false) }
    }
    const used = new Set(profiles.map(p => p.profile_index))
    let nextIdx = 1
    while (used.has(nextIdx) && nextIdx <= 6) nextIdx++
    const canCreate = nextIdx <= 6

    const doCreate = async () => {
        if (actionsDisabled) return
        const name = newName.trim()
        if (!name || !canCreate) return
        setBusy(true)
        try { await createNuvioProfile(accountId, connection, { profileIndex: nextIdx, name, avatarId: newAvatarId || undefined }); setNewName(''); setNewAvatarId(''); await reload(); toast({ title: 'Profile created' }) }
        catch (e) { toast({ title: 'Create failed', description: errMsg(e), variant: 'destructive' }) }
        finally { setBusy(false) }
    }

    // Deleting the active sync target would leave pushes aimed at nothing, so
    // it is blocked until the target moves.
    const doDelete = async () => {
        if (!confirm) return
        if (actionsDisabled) return
        if (isTargetProfile(confirm)) {
            toast({ title: 'Switch the sync target first', description: `${profileLabel(confirm.name)} is this account's active sync target.`, variant: 'destructive' })
            return
        }
        setBusy(true)
        try { await deleteNuvioProfile(accountId, connection, confirm.profile_index); setConfirm(null); await reload(); toast({ title: 'Profile deleted' }) }
        catch (e) { toast({ title: 'Delete failed', description: errMsg(e), variant: 'destructive' }) }
        finally { setBusy(false) }
    }

    const unclaimedProfiles = profiles.filter(p => rowState(p) === 'unclaimed')
    const doQuickAddAll = () => setQuickAddEntries(unclaimedProfiles.map(p => ({
        profileIndex: p.profile_index,
        name: p.name,
        avatarColorHex: p.avatar_color_hex,
    })))

    return (
        <div>
            <TabToolbar label="Profiles" count={loading ? undefined : profiles.length} loading={loading || revalidating} onReload={reload} icon={<Users className="h-3.5 w-3.5" />} />
            <p className="-mt-2.5 mb-1 text-xs text-muted-foreground">Choose the Nuvio profile that receives this account's addons. Each profile can also have its own AIOManager account.</p>
            <p className="mb-3 text-[11px] leading-relaxed text-muted-foreground/80">
                Adding a profile as an account makes it a full account, just like the ones you already manage: its own addons, its own watch history. It stays on the same Nuvio login and nothing changes on Nuvio. You can delete the account anytime.
            </p>
            {error && profiles.length === 0 ? (
                <TabError message={error} onRetry={reload} />
            ) : loading && profiles.length === 0 ? <TabLoading /> : (
                <div className="space-y-1.5">
                    {(stale || revalidating) && (
                        <div data-theme-tone="status" data-theme-part="panel" role="status" data-nuvio="stale-banner" className="mb-1.5 flex items-center gap-2 rounded-xl border border-warning/30 bg-warning/8 px-3 py-2 text-[11px] text-muted-foreground">
                            <RefreshCw className="h-3 w-3 shrink-0" />
                            <span className="flex-1">Showing last known profiles. Switching and profile changes are off until this list refreshes.</span>
                            {!revalidating && <Button variant="ghost" size="sm" className="h-6 shrink-0 px-2 text-[11px]" onClick={() => reload()}>Retry</Button>}
                        </div>
                    )}

                    {target.danglingId && (
                        <div data-theme-tone="status" data-theme-part="panel" data-nuvio="dangling-banner" className="mb-1.5 flex items-start gap-2 rounded-xl border border-warning/20 bg-warning/10 px-3 py-2 text-xs text-warning">
                            <AlertCircle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                            <span>
                                Sync target profile {profileLabel(target.danglingId)} no longer exists on Nuvio. Pick a new target in the roster; pushes to the missing profile are refused until you switch.
                            </span>
                        </div>
                    )}

                    {target.isDefault && profiles.length > 0 && (
                        <p className="text-[11px] leading-relaxed text-muted-foreground" data-nuvio="default-target-hint">
                            No explicit target is stored yet, so pushes go to the primary profile. Choosing a target below records it.
                        </p>
                    )}

                    {profiles.length === 0 && (
                        <EmptyState
                            icon={<User className="h-5 w-5" />}
                            title="No profiles yet"
                            description="Create your first Nuvio profile below."
                        />
                    )}

                    {profiles.length > 0 && (
                        <div className="space-y-1.5" role="radiogroup" aria-label="Sync target" data-nuvio="roster">
                            {profiles.map(p => {
                                const state = rowState(p)
                                const claim = state === 'claimed' ? claimedOnRow(p) : undefined
                                const isTarget = isTargetProfile(p)
                                const profileAvatar = p.avatar_id ? avatars.find(a => a.id === p.avatar_id) : undefined
                                const statusText = state === 'active-here' ? 'Managed here' : state === 'claimed' ? (claim?.accountName ? `Managed on ${accountLabel(claim.accountName)}` : 'Managed') : 'Not managed'
                                const sheetSubtitle = `profile ${p.profile_index} · ${statusText}${p.pin_enabled === true ? ' · PIN locked' : ''}`
                                const pendingThis = !!pending && pending.id === p.id && pending.index === p.profile_index
                                return (
                                    <div
                                        key={p.id}
                                        data-nuvio="roster-row"
                                        data-is-target={isTarget}
                                        className={cn(
                                            'rounded-2xl border px-3.5 py-3 transition-colors',
                                            isTarget ? 'border-border/70 bg-muted/35' : 'border-border/40 bg-card',
                                            pendingThis && 'outline outline-1 outline-warning/50',
                                        )}
                                    >
{editId === p.id ? (
                                            <div className="flex flex-wrap items-center gap-2">
                                                <NuvioAvatarImage
                                                    avatar={profileAvatar}
                                                    baseUrl={connection.credentials?.baseUrl}
                                                    fallback={p.profile_index}
                                                    className="h-8 w-8 shrink-0 rounded-lg text-[11px] font-bold"
                                                    style={!profileAvatar && p.avatar_color_hex ? { backgroundColor: `${p.avatar_color_hex}26`, color: p.avatar_color_hex } : undefined}
                                                />
                                                <Input
                                                    value={editName}
                                                    onChange={e => setEditName(e.target.value)}
                                                    style={{ minWidth: 140 }}
                                                    className="h-7 flex-1 text-xs focus-visible:ring-1 focus-visible:ring-ring"
                                                    onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); doRename(p) } if (e.key === 'Escape') setEditId(null) }}
                                                    autoFocus
                                                    aria-label="New profile name"
                                                />
                                                <NuvioAvatarPicker
                                                    avatars={avatars}
                                                    value={editAvatarId}
                                                    onChange={setEditAvatarId}
                                                    baseUrl={connection.credentials?.baseUrl}
                                                    size="sm"
                                                    ariaLabel="Profile avatar"
                                                />
                                                <Button variant="ghost" size="icon" className="h-7 w-7 flex items-center justify-center shrink-0 text-muted-foreground hover:bg-muted hover:text-foreground" onClick={() => doRename(p)} disabled={busy} aria-label="Save profile">
                                                    <Check className="h-3.5 w-3.5" />
                                                </Button>
                                                <Button variant="ghost" size="icon" className="h-7 w-7 flex items-center justify-center shrink-0 text-muted-foreground" onClick={() => setEditId(null)} disabled={busy} aria-label="Cancel">
                                                    <X className="h-3.5 w-3.5" />
                                                </Button>
                                            </div>
                                        ) : (
                                            <>
                                                <div className="flex items-start gap-3">
                                                    <NuvioAvatarImage
                                                        avatar={profileAvatar}
                                                        baseUrl={connection.credentials?.baseUrl}
                                                        fallback={p.profile_index}
                                                        className="h-9 w-9 shrink-0 rounded-lg text-[11px] font-bold"
                                                        style={!profileAvatar && p.avatar_color_hex ? { backgroundColor: `${p.avatar_color_hex}26`, color: p.avatar_color_hex } : undefined}
                                                    />
                                                    <div className="min-w-0 flex-1">
                                                    <p className="truncate text-sm font-semibold">{profileLabel(p.name)}</p>
                                                    <p className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground/80">
                                                        <span className="font-mono whitespace-nowrap">profile {p.profile_index}</span>
                                                        {p.pin_enabled === true && (
                                                            <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-warning/30 bg-warning/10 px-1.5 py-0.5 text-warning"><Lock className="h-3 w-3 shrink-0" />PIN locked</span>
                                                        )}
                                                        {isTarget && target.isDefault && (
                                                            <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-border/50 bg-muted/40 px-1.5 py-0.5 text-foreground/75">default</span>
                                                        )}
                                                    </p>
                                                    </div>
                                                    <div className="flex shrink-0 items-center gap-1.5">
                                                <button
                                                    type="button"
                                                    disabled={actionsDisabled}
                                                    onClick={() => openClone(p)}
                                                    className="flex min-h-[36px] min-w-[36px] shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-50 sm:h-7 sm:w-7 sm:min-h-0 sm:min-w-0"
                                                    aria-label="Clone to this profile…"
                                                    data-nuvio="clone-to-profile"
                                                >
                                                    <Copy className="h-4 w-4 mx-auto" />
                                                </button>
                                                <DropdownMenu>
                                                    <DropdownMenuTrigger
                                                        className="flex min-h-[36px] min-w-[36px] shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:h-7 sm:w-7 sm:min-h-0 sm:min-w-0"
                                                        aria-label={`Actions for ${profileLabel(p.name)}`}
                                                        data-nuvio="row-menu"
                                                    >
                                                        <MoreHorizontal className="h-4 w-4" />
                                                    </DropdownMenuTrigger>
                                                    <DropdownMenuContent align="end" sheetHeader={<>
                                                        <NuvioAvatarImage
                                                            avatar={profileAvatar}
                                                            baseUrl={connection.credentials?.baseUrl}
                                                            fallback={p.profile_index}
                                                            className="h-9 w-9 shrink-0 rounded-lg text-[11px] font-bold"
                                                            style={!profileAvatar && p.avatar_color_hex ? { backgroundColor: `${p.avatar_color_hex}26`, color: p.avatar_color_hex } : undefined}
                                                        />
                                                        <div className="min-w-0">
                                                            <p className="truncate text-sm font-semibold text-foreground">{profileLabel(p.name)}</p>
                                                            <p className="truncate text-xs text-muted-foreground">{sheetSubtitle}</p>
                                                        </div>
                                                    </>}>
                                                        {!isTarget && (
                                                            <DropdownMenuItem className="gap-2" disabled={switchDisabled} onClick={() => beginSwitch(p)} data-nuvio="menu-set-target">
                                                                <Crosshair className="h-4 w-4" /> Set as sync target
                                                            </DropdownMenuItem>
                                                        )}
                                                        {state === 'unclaimed' && (
                                                            <DropdownMenuItem className="gap-2" disabled={actionsDisabled} onClick={() => setQuickAddEntries([{
                                                                profileIndex: p.profile_index,
                                                                name: p.name,
                                                                avatarColorHex: p.avatar_color_hex,
                                                            }])} data-nuvio="menu-add-account">
                                                                <Plus className="h-4 w-4" /> Add as account
                                                            </DropdownMenuItem>
                                                        )}
                                                        <DropdownMenuItem className="gap-2" disabled={actionsDisabled} onClick={() => { setEditId(p.id); setEditName(p.name); setEditAvatarId(p.avatar_id || '') }} data-nuvio="menu-rename">
                                                            <Pencil className="h-4 w-4" /> Edit profile
                                                        </DropdownMenuItem>
                                                        <DropdownMenuSeparator />
                                                        <DropdownMenuItem destructive className="gap-2" disabled={actionsDisabled} onClick={() => { setPending(null); setConfirm(p) }} data-nuvio="menu-delete">
                                                            <Trash2 className="h-4 w-4" /> Delete
                                                        </DropdownMenuItem>
                                                    </DropdownMenuContent>
                                                </DropdownMenu>
                                                    </div>
                                                </div>
                                                <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-border/30 pt-2.5">
                                                <button
                                                    type="button"
                                                    role="radio"
                                                    aria-checked={isTarget}
                                                    data-nuvio="target-radio"
                                                    disabled={isTarget || switchDisabled}
                                                    onClick={() => beginSwitch(p)}
                                                    className="flex min-h-[36px] min-w-0 items-center gap-2 rounded-lg px-1 py-1 text-left text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default"
                                                >
                                                    <span
                                                        aria-hidden="true"
                                                        className={cn(
                                                            'flex h-4 w-4 shrink-0 items-center justify-center rounded-full border transition-colors',
                                                            isTarget ? 'border-foreground' : 'border-muted-foreground/40',
                                                        )}
                                                    >
                                                        {isTarget && <span className="h-2 w-2 rounded-full bg-foreground/70" />}
                                                    </span>
                                                    <span className="truncate">{isTarget ? 'Receives these addons' : 'Send addons here'}</span>
                                                </button>
                                                {state === 'active-here' && (
                                                    <span data-theme-part="badge" className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border/60 bg-muted/50 px-1.5 py-0.5 text-[11px] font-medium text-foreground/80">
                                                        <Check className="h-3 w-3" />
                                                        Managed here
                                                    </span>
                                                )}
                                                {state === 'claimed' && claim && (
                                                    <Tooltip content={`Open ${accountLabel(claim.accountName)}`} side="top">
                                                        <button
                                                            type="button"
                                                            data-theme-part="badge"
                                                            onClick={() => openClaimedAccount(claim.accountId)}
                                                            className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-full border border-border/40 bg-muted/40 py-0.5 pl-0.5 pr-2 text-[11px] font-medium text-muted-foreground transition-colors hover:border-border/70 hover:text-foreground"
                                                        >
                                                            <AccountAvatar
                                                                size="sm"
                                                                showStatus={false}
                                                                account={{
                                                                    name: accountLabel(claim.accountName),
                                                                    email: maskEmailLevel(claim.accountEmail || '', privacyEnabled ? privacyLevelEmail : 0),
                                                                    emoji: claim.emoji,
                                                                    avatar: claim.avatar,
                                                                    status: claim.status ?? 'active',
                                                                }}
                                                            />
                                                            <span className="truncate">Managed separately · {accountLabel(claim.accountName)}</span>
                                                        </button>
                                                    </Tooltip>
                                                )}
                                                {state === 'unclaimed' && (
                                                    <span data-theme-part="badge" className="inline-flex shrink-0 items-center rounded-full border border-border/40 bg-muted/20 px-2 py-0.5 text-[11px] font-medium text-muted-foreground/80">
                                                        Not managed
                                                    </span>
                                                )}
                                                </div>
                                            </>
                                        )}
                                    </div>
                                )
                            })}
                        </div>
                    )}

                    {unclaimedProfiles.length >= 2 && (
                        <div className="flex justify-end pt-1">
                            <Button variant="outline" size="sm" className="h-7 gap-1.5 text-xs" onClick={doQuickAddAll} disabled={actionsDisabled} data-nuvio="bulk-add">
                                <Plus className="h-3.5 w-3.5" />
                                Add all unclaimed ({unclaimedProfiles.length})
                            </Button>
                        </div>
                    )}

                    {pending && (
                        <div data-theme-tone="status" data-theme-part="panel" data-nuvio="switch-confirm" className="rounded-2xl border border-warning/30 bg-warning/8 p-4 space-y-3 shadow-sm">
                            <p className="text-sm font-medium text-warning">Send this account's addons to <strong>{profileLabel(pending.name)}</strong>?</p>
                            <p className="text-xs text-muted-foreground">
                                This replaces that profile's current addons on Nuvio and can't be undone.
                                {target.active && target.active.id !== pending.id && <> Currently <strong>{profileLabel(target.active.name)}</strong> receives them.</>}
                            </p>
                            <div className="flex gap-2">
                                <Button size="sm" variant="subtle" className="h-8 flex-1 text-xs" onClick={() => setPending(null)} disabled={switching}>Cancel</Button>
                                <Button size="sm" className="h-8 flex-1 text-xs" onClick={() => doSwitch(pending)} disabled={switchDisabled}>
                                    {switching ? <><Loader2 className="h-3.5 w-3.5 animate-spin mr-1" />Switching…</> : 'Switch & sync'}
                                </Button>
                            </div>
                        </div>
                    )}

                    {confirm && (
                        <div data-theme-tone="status" data-theme-part="panel" data-nuvio="delete-confirm" className="rounded-2xl border border-destructive/30 bg-destructive/8 p-4 space-y-3 shadow-sm">
                            <p className="text-sm font-medium text-destructive">Delete <strong>{profileLabel(confirm.name)}</strong>?</p>
                            <p className="text-xs text-muted-foreground">This removes the profile and all its data on Nuvio (addons, plugins, collections, library and watch history) and can't be undone.</p>
                            {isTargetProfile(confirm) && (
                                <p data-theme-part="panel" className="rounded-xl bg-warning/10 border border-warning/20 px-3 py-2 text-xs text-warning">
                                    {profileLabel(confirm.name)} is this account's {target.isDefault ? 'default push profile (no explicit target is set, so Nuvio pushes land on the primary profile)' : 'active sync target'}. Switch the sync target to another profile above first, then delete.
                                </p>
                            )}
                            <div className="flex gap-2">
                                <Button size="sm" variant="subtle" className="h-8 flex-1 text-xs" onClick={() => setConfirm(null)} disabled={busy}>Cancel</Button>
                                <Button size="sm" variant="destructive" className="h-8 flex-1 text-xs" onClick={doDelete} disabled={actionsDisabled || isTargetProfile(confirm)}>Delete profile</Button>
                            </div>
                        </div>
                    )}

                    {cloneTarget && (
                        <div data-theme-tone="status" data-theme-part="panel" data-nuvio="clone-profile-confirm" className="rounded-2xl border border-border/60 bg-card p-4 space-y-3 shadow-sm">
                            <p className="text-sm font-medium">Clone to <strong>{profileLabel(cloneTarget.name)}</strong>?</p>
                            <div className="space-y-2 text-xs text-muted-foreground">
                                <label className="flex flex-wrap items-center gap-2">
                                    <span>From:</span>
                                    <Select value={cloneSourceId} onValueChange={setCloneSourceId} disabled={cloneBusy}>
                                        <SelectTrigger aria-label="Clone from profile" className="h-8 w-auto min-w-0 rounded-lg px-2 text-xs">
                                            <SelectValue placeholder="Clone from profile" />
                                        </SelectTrigger>
                                        <SelectContent>
                                            {profiles.filter(p => p.id !== cloneTarget.id).map(p => (
                                                <SelectItem key={p.id} value={p.id}>{profileLabel(p.name)} (profile {p.profile_index})</SelectItem>
                                            ))}
                                        </SelectContent>
                                    </Select>
                                </label>
                                <div className="flex flex-wrap gap-4">
                                    <label className="flex items-center gap-1.5">
                                        <input type="checkbox" checked={cloneAddons} onChange={e => setCloneAddons(e.target.checked)} disabled={cloneBusy || clonePreview?.addons?.sharedPrimary === true} />
                                        Addons{clonePreview?.addons?.sharedPrimary ? ' (shares primary)' : ''}
                                    </label>
                                    <label className="flex items-center gap-1.5">
                                        <input type="checkbox" checked={clonePlugins} onChange={e => setClonePlugins(e.target.checked)} disabled={cloneBusy || clonePreview?.plugins?.sharedPrimary === true} />
                                        Plugins{clonePreview?.plugins?.sharedPrimary ? ' (shares primary)' : ''}
                                    </label>
                                </div>
                                <div className="space-y-1">
                                    <label className="flex items-center gap-2">
                                        <input type="radio" name="profile-clone-mode" checked={cloneMode === 'merge'} onChange={() => setCloneMode('merge')} disabled={cloneBusy} />
                                        Merge - keep this profile&rsquo;s existing addons/plugins; add what&rsquo;s missing.
                                    </label>
                                    <label className="flex items-center gap-2">
                                        <input type="radio" name="profile-clone-mode" checked={cloneMode === 'replace'} onChange={() => setCloneMode('replace')} disabled={cloneBusy || cloneReplaceDisabled} />
                                        Replace - overwrite with the source profile&rsquo;s lists.
                                    </label>
                                    {cloneReplaceDisabled && (
                                        <p className="text-warning">Replace is off because a source list is empty - it would wipe this profile.</p>
                                    )}
                                </div>
                                {clonePreviewLoading && <p className="flex items-center gap-2"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading preview…</p>}
                                {clonePreviewError && <p role="alert" className="text-destructive">{clonePreviewError} Clone is off until the preview loads.</p>}
                                {!clonePreviewLoading && !clonePreviewError && clonePreview && (
                                    <div className="space-y-1">
                                        {cloneAddons && clonePreview.addons && (
                                            <p>{clonePreview.addons.sharedPrimary
                                                ? `Addons: ${clonePreview.addons.sharedReason || 'skipped (shares primary)'}`
                                                : `Addons: +${clonePreview.addons.added} added · ${clonePreview.addons.kept} kept · ${clonePreview.addons.droppedDuplicates} duplicates dropped`}</p>
                                        )}
                                        {clonePlugins && clonePreview.plugins && (
                                            <p>{clonePreview.plugins.sharedPrimary
                                                ? `Plugins: ${clonePreview.plugins.sharedReason || 'skipped (shares primary)'}`
                                                : `Plugins: +${clonePreview.plugins.added} added · ${clonePreview.plugins.kept} kept · ${clonePreview.plugins.droppedDuplicates} duplicates dropped`}</p>
                                        )}
                                    </div>
                                )}
                                {cloneOutcomes.map((line, i) => <p key={i}>{line}</p>)}
                                <p className="text-[11px]">To clone into a separate AIOManager account instead, use Batch Operations → Clone account.</p>
                            </div>
                            <div className="flex gap-2">
                                <Button size="sm" variant="subtle" className="h-8 flex-1 text-xs" onClick={() => setCloneTarget(null)} disabled={cloneBusy}>Cancel</Button>
                                <Button size="sm" className="h-8 flex-1 text-xs" onClick={() => doCloneToProfile()} disabled={cloneBusy || clonePreviewLoading || !!clonePreviewError || !cloneSource || (!cloneAddons && !clonePlugins)}>
                                    {cloneBusy ? <><Loader2 className="h-3.5 w-3.5 animate-spin mr-1" />Cloning…</> : 'Clone'}
                                </Button>
                            </div>
                        </div>
                    )}

                    {canCreate && (
                        <div className="flex min-w-0 flex-col gap-2 pt-2 border-t border-border/40 mt-2 sm:flex-row sm:flex-wrap sm:items-center" data-nuvio="create-profile">
                            <Input
                                value={newName}
                                onChange={e => setNewName(e.target.value)}
                                placeholder={`New profile name (slot ${nextIdx})`}
                                className="h-9 min-h-[36px] w-full min-w-0 text-xs focus-visible:ring-1 focus-visible:ring-ring sm:flex-1"
                                onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); doCreate() } }}
                                aria-label="New profile name"
                            />
                            <div className="flex min-w-0 items-center gap-2 sm:contents">
                                <NuvioAvatarPicker
                                    avatars={avatars}
                                    value={newAvatarId}
                                    onChange={setNewAvatarId}
                                    baseUrl={connection.credentials?.baseUrl}
                                    ariaLabel="New profile avatar"
                                />
                                <Button size="sm" variant="outline" className="min-h-[36px] shrink-0 gap-1.5 text-xs" onClick={doCreate} disabled={actionsDisabled || !newName.trim()}>
                                    <Plus className="h-3.5 w-3.5" /> Add
                                </Button>
                            </div>
                        </div>
                    )}
                    {!canCreate && (
                        <p className="pt-2 text-[11px] text-muted-foreground border-t border-border/40 mt-2">Nuvio allows up to 6 profiles per account.</p>
                    )}
                </div>
            )}

            {quickAddEntries !== null && (
                <ProfileQuickAddReview
                    open={!!quickAddEntries}
                    sourceAccountId={accountId}
                    sourceConnectionId={connection.id}
                    email={connection.credentials?.email || undefined}
                    entries={quickAddEntries}
                    onClose={() => { setQuickAddEntries(null); reload() }}
                />
            )}
        </div>
    )
}

function NuvioBackupButton({ accountId, connectionId }: { accountId: string; connectionId: string }) {
    const [backupBusy, setBackupBusy] = useState(false)

    const doBackup = async () => {
        setBackupBusy(true)
        try {
            await downloadNuvioBackup(accountId, connectionId)
            toast({ title: 'Backup downloaded' })
        } catch (e) {
            toast({ title: 'Backup failed', description: errMsg(e), variant: 'destructive' })
        } finally {
            setBackupBusy(false)
        }
    }

    return (
        <Button variant="outline" size="sm" className="h-8 shrink-0 gap-1.5 text-xs" onClick={doBackup} disabled={backupBusy}>
            {backupBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
            Download backup
        </Button>
    )
}

export function NuvioPluginsTab({ accountId, connection }: { accountId: string; connection: Connection }) {
    // Status and plugin-list rewrites must not re-run the panel's load and discard staged edits.
    const identity = nuvioReadIdentity(accountId, connection, true)
    const [held, setHeld] = useState(() => ({ identity, value: connection }))
    const next = holdForReadIdentity(held, identity, connection)
    if (next !== held) setHeld(next)
    return (
        <div data-theme-part="panel" className="rounded-2xl border border-border/40 bg-card/50 p-4 shadow-sm">
            <NuvioPluginsPanel accountId={accountId} connection={next.value} />
        </div>
    )
}

export function NuvioProfilesTab({ accountId, connection, status }: {
    accountId: string
    connection: Connection
    status?: ConnectionStatus
}) {
    const activeProfileId = useAccountStore(s => s.accounts.find(a => a.id === accountId)?.activeProfileId)
    const canSwitchProfile = status !== 'expired' && connection.capabilities.includes('profiles')
    // One roster is both the picker and the manager, so a create, delete,
    // rename, or target switch all read and write the same list and a deleted
    // target can never linger. The read is gated on the tab's own eligibility:
    // an expired or incapable connection must not issue profile reads at all.
    const identity = nuvioReadIdentity(accountId, connection, false)
    // Rename, create and delete address profiles by index, so the roster always reads Nuvio, never a cached list.
    const load = useCallback(() => readNuvioProfiles(accountId, connection, { fresh: true }), [accountId, connection])
    const { data, loading, error, revalidating, reload } = useNuvioResource<NuvioProfileRow[]>(load, identity, canSwitchProfile, 'profiles')
    const profiles = data || []
    const [transferOpen, setTransferOpen] = useState(false)

    if (!canSwitchProfile) {
        return (
            <div data-theme-part="panel" className="rounded-2xl border border-border/40 bg-card/50 p-4 shadow-sm">
                <p className="text-sm font-semibold">Nuvio profiles</p>
                <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                    {status === 'expired'
                        ? 'This connection needs re-authentication before its profiles can be loaded. Use Test or re-authenticate on the Connection tab.'
                        : 'This connection cannot manage Nuvio profiles.'}
                </p>
            </div>
        )
    }

    return (
        <div data-theme-part="panel" className="rounded-2xl border border-border/40 bg-card/50 p-4 shadow-sm">
            <NuvioProfilesRoster
                accountId={accountId}
                connection={connection}
                status={status}
                activeProfileId={activeProfileId}
                profiles={profiles}
                loading={loading}
                revalidating={revalidating}
                error={error}
                reload={reload}
            />
            <div className="flex justify-end pt-3">
                <Button variant="outline" size="sm" className="h-8 gap-1.5 text-xs" onClick={() => setTransferOpen(true)} data-nuvio="profile-transfer">
                    Transfer profile…
                </Button>
            </div>
            <NuvioProfileTransferDialog open={transferOpen} onOpenChange={setTransferOpen} accountId={accountId} connection={connection} />
        </div>
    )
}

export function NuvioLibraryTab({ accountId, connection }: { accountId: string; connection: Connection }) {
    return (
        <div data-theme-part="panel" className="rounded-2xl border border-border/40 bg-card/50 p-4 shadow-sm">
            <LibrarySection accountId={accountId} connection={connection} />
        </div>
    )
}

export function NuvioCollectionsTab({ accountId, connection }: { accountId: string; connection: Connection }) {
    return (
        <div data-theme-part="panel" className="rounded-2xl border border-border/40 bg-card/50 p-4 shadow-sm">
            <CollectionsSection accountId={accountId} connection={connection} />
        </div>
    )
}

export function NuvioBackupTab({ accountId, connection }: { accountId: string; connection: Connection }) {
    return (
        <div data-theme-part="panel" className="rounded-2xl border border-border/40 bg-card/50 p-4 shadow-sm space-y-3">
            <div className="min-w-0">
                <p className="text-sm font-semibold">Account backup</p>
                <p className="text-xs text-muted-foreground">Keep a safety copy of this Nuvio account.</p>
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground/80">{NUVIO_BACKUP_COPY}</p>
            <div className="flex flex-wrap gap-2">
                <NuvioBackupButton accountId={accountId} connectionId={connection.id} />
            </div>
        </div>
    )
}
