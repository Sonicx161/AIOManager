import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { ChevronDown, ChevronUp, Info } from 'lucide-react'
import { AnimatedRefreshIcon } from '@/components/ui/AnimatedIcons'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { toast } from '@/hooks/use-toast'
import { cn } from '@/lib/utils'
import { useAccountStore } from '@/store/accountStore'
import {
    readNuvioCollections, readNuvioHomeLayoutRaw, readNuvioMediaServers, writeNuvioHomeLayout,
    NUVIO_HOME_COLLECTIONS_LWW_COPY, NuvioHomeCollectionsUnsupportedError,
    type NuvioHomeLayoutRawRead,
} from '@/lib/nuvio-data'
import { catalogDirectory } from '@/lib/nuvio-app-setup'
import {
    catalogIdentity, hasLegacyHomeKeys, homeIdentityKey, homeItemIdentityOf,
    type HomeItemIdentity, type HomePatch,
} from '@/lib/nuvio-home-layout'
import { getEffectiveManifest } from '@/lib/addon-utils'
import type { Connection } from '@/types/connection'
import { SectionCard, WorkspaceError, WorkspaceLoading } from './workspace/SectionCard'
import { nuvioReadIdentity, useNuvioResource } from './NuvioWorkspace'

const Empty = ({ children }: { children: ReactNode }) => <p className="text-[13px] text-muted-foreground">{children}</p>
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

interface EditorRow {
    key: string
    identity: HomeItemIdentity
    customTitle: string
    enabled: boolean
    created: boolean
    manifestTitle: string
    source: string
    isCollection: boolean
}

interface DefaultEntry {
    identity: HomeItemIdentity
    title: string
    source: string
}

export function NuvioAppSetupTab({ accountId, connection }: { accountId: string; connection: Connection }) {
    const identity = nuvioReadIdentity(accountId, connection, true)
    const identityRef = useRef(identity)
    identityRef.current = identity
    const loadServers = useCallback(() => readNuvioMediaServers(accountId, connection), [accountId, connection])
    const loadLayout = useCallback(() => readNuvioHomeLayoutRaw(accountId, connection), [accountId, connection])
    const loadCollections = useCallback(() => readNuvioCollections(accountId, connection), [accountId, connection])
    const servers = useNuvioResource(loadServers, identity, true, 'media-servers')
    const layout = useNuvioResource<NuvioHomeLayoutRawRead>(loadLayout, identity, true, 'home-layout')
    const collectionsRead = useNuvioResource(loadCollections, identity, true, 'collections-home-titles')
    const addons = useAccountStore(s => s.accounts.find(a => a.id === accountId)?.addons)
    const directory = useMemo(() => catalogDirectory((addons || []).map(addon => ({ manifest: getEffectiveManifest(addon) }))), [addons])
    const collectionTitles = useMemo(() => new Map((collectionsRead.data || []).filter(c => c.id).map(c => [String(c.id), str(c.title)])), [collectionsRead.data])

    const baseline = useMemo(() => {
        if (!layout.data?.shared) return { raw: null as Record<string, unknown> | null, rows: [] as EditorRow[], malformed: false }
        const raw = layout.data.raw
        const items = (Array.isArray(raw?.items) ? (raw.items as Array<Record<string, unknown>>) : [])
            .filter(i => i && typeof i === 'object')
            .map((item, i) => ({ item, i }))
            .sort((a, b) => (Number(a.item.order) || 0) - (Number(b.item.order) || 0) || a.i - b.i)
        const rows: EditorRow[] = items.map(({ item }) => {
            const idn = homeItemIdentityOf(item)
            const key = homeIdentityKey(idn)
            const knownType = str(item.type)
            const known = directory.catalogs.get(`${idn.addonId}:${knownType}:${idn.catalogId}`)
                || directory.catalogs.get(`${idn.addonId}:${knownType.toLowerCase()}:${idn.catalogId}`)
            const manifestTitle = idn.isCollection
                ? (collectionTitles.get(idn.collectionId) || 'Collection')
                : (known?.catalogName || (idn.catalogId ? `${idn.catalogId}${knownType ? ` (${knownType})` : ''}` : 'Catalog'))
            return {
                key,
                identity: idn,
                customTitle: str(item.custom_title || item.customTitle),
                enabled: item.enabled !== false,
                created: false,
                manifestTitle,
                source: idn.isCollection ? 'Collection' : (known?.addonName || directory.addons.get(idn.addonId) || ''),
                isCollection: idn.isCollection,
            }
        })
        return { raw, rows, malformed: layout.data.malformed }
    }, [layout.data, directory, collectionTitles])

    const [staged, setStaged] = useState<{ forData: unknown; rows: EditorRow[] } | null>(null)
    useEffect(() => { setStaged(null) }, [identity])
    const rows = staged && staged.forData === layout.data ? staged.rows : baseline.rows
    const dirty = staged !== null && JSON.stringify(rows) !== JSON.stringify(baseline.rows)
    const [saving, setSaving] = useState(false)
    const [unsupported, setUnsupported] = useState(false)

    const update = (next: EditorRow[]) => setStaged({ forData: layout.data, rows: next })

    const defaults = useMemo<DefaultEntry[]>(() => {
        const present = new Set(rows.map(r => r.key))
        const out: DefaultEntry[] = []
        for (const addon of addons || []) {
            const manifest = getEffectiveManifest(addon)
            const addonId = str(manifest?.id)
            if (!addonId) continue
            const addonName = str(manifest?.name) || addonId
            for (const cat of manifest?.catalogs || []) {
                if (/(^|[.])search$/i.test(str(cat.id))) continue
                const identity = catalogIdentity(addonId, str(cat.type), str(cat.id))
                if (present.has(homeIdentityKey(identity))) continue
                out.push({ identity, title: str(cat.name) || str(cat.id), source: addonName })
            }
        }
        return out
    }, [addons, rows])

    const busy = servers.loading || servers.revalidating || layout.loading || layout.revalidating
    const refresh = () => { void servers.reload(); void layout.reload() }

    const move = (index: number, dir: -1 | 1) => {
        const next = rows.slice()
        const target = index + dir
        if (target < 0 || target >= next.length) return
        ;[next[index], next[target]] = [next[target], next[index]]
        update(next)
    }

    const toggleRow = (index: number) => {
        const row = rows[index]
        // A created (not-yet-saved) row shown again returns to defaults: no row exists remotely.
        if (row.created && !row.enabled) { update(rows.filter((_, i) => i !== index)); return }
        update(rows.map((r, i) => (i === index ? { ...r, enabled: !r.enabled } : r)))
    }

    const hideDefault = (entry: DefaultEntry) => {
        update([...rows, {
            key: homeIdentityKey(entry.identity),
            identity: entry.identity,
            customTitle: '',
            enabled: false,
            created: true,
            manifestTitle: entry.title,
            source: entry.source,
            isCollection: false,
        }])
    }

    const save = async () => {
        const baselineByKey = new Map(baseline.rows.map(r => [r.key, r]))
        const patches: HomePatch[] = []
        for (const row of rows) {
            const base = baselineByKey.get(row.key)
            if (row.created) {
                patches.push({ kind: 'setEnabled', identity: row.identity, enabled: false })
                if (row.customTitle) patches.push({ kind: 'setCustomTitle', identity: row.identity, title: row.customTitle })
            } else if (base) {
                if (row.enabled !== base.enabled) patches.push({ kind: 'setEnabled', identity: row.identity, enabled: row.enabled })
                if (row.customTitle !== base.customTitle) patches.push({ kind: 'setCustomTitle', identity: row.identity, title: row.customTitle })
            }
        }
        const expectedOrder = [
            ...baseline.rows.map(r => r.key).filter(k => rows.some(r => r.key === k)),
            ...rows.filter(r => r.created).map(r => r.key),
        ]
        const finalOrder = rows.map(r => r.key)
        if (JSON.stringify(finalOrder) !== JSON.stringify(expectedOrder) && finalOrder.length > 0) {
            patches.push({ kind: 'reorder', orderedKeys: finalOrder })
        }
        if (patches.length === 0) return
        setSaving(true)
        try {
            await writeNuvioHomeLayout(accountId, connection, patches, { identity, currentIdentity: () => identityRef.current })
            setStaged(null)
            toast({ title: 'Home layout saved', description: NUVIO_HOME_COLLECTIONS_LWW_COPY })
            void layout.reload()
        } catch (err) {
            if (err instanceof NuvioHomeCollectionsUnsupportedError) setUnsupported(true)
            toast({
                variant: 'destructive',
                title: 'Home layout save failed',
                description: err instanceof Error ? err.message : 'Try again.',
            })
        } finally { setSaving(false) }
    }

    const serverBody = servers.error && !servers.data ? <WorkspaceError message={servers.error} onRetry={servers.reload} />
        : !servers.data ? <WorkspaceLoading label="Loading media servers…" compact />
            : !servers.data.shared ? <Empty>This Nuvio server does not share media servers.</Empty>
                : servers.data.items.length === 0 ? <Empty>No media servers linked in the Nuvio app.</Empty>
                    : (
                        <ul className="divide-y divide-border/30">
                            {servers.data.items.map(server => (
                                <li key={server.key} className="flex min-w-0 items-center gap-3 py-2 first:pt-0 last:pb-0">
                                    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-muted/50 text-xs font-semibold text-muted-foreground" aria-hidden="true">{server.type.charAt(0)}</span>
                                    <div className="min-w-0">
                                        <p className="truncate text-[13px] font-semibold">{server.name}</p>
                                        <p className="truncate text-xs text-muted-foreground">{server.host ? `${server.type} · ${server.host}` : server.type}</p>
                                    </div>
                                </li>
                            ))}
                        </ul>
                    )

    const editorDisabled = unsupported || baseline.malformed || saving
    const layoutBody = layout.error && !layout.data ? <WorkspaceError message={layout.error} onRetry={layout.reload} />
        : !layout.data ? <WorkspaceLoading label="Loading home layout…" compact />
            : !layout.data.shared || unsupported ? <Empty>This Nuvio server does not share the home layout.</Empty>
                : baseline.malformed ? <Empty>Home layout on Nuvio could not be read safely. Reload before editing.</Empty>
                    : (
                        <div className="space-y-3">
                            {baseline.raw && !Array.isArray(baseline.raw.items) && hasLegacyHomeKeys(baseline.raw) && (
                                <p className="text-xs leading-relaxed text-muted-foreground" role="status">
                                    Legacy layout keys are preserved. Saving adds explicit home rows for your changes.
                                </p>
                            )}
                            {rows.length === 0 && defaults.length === 0 ? <Empty>This profile uses Nuvio's default home screen.</Empty> : (
                                <ol className="divide-y divide-border/30">
                                    {rows.map((row, i) => (
                                        <li key={row.key || i} className={cn('flex min-w-0 items-center gap-2 py-2 text-[13px] first:pt-0 last:pb-0', !row.enabled && 'text-muted-foreground')}>
                                            <span className="w-4 shrink-0 text-right text-xs tabular-nums text-muted-foreground">{i + 1}</span>
                                            <div className="min-w-0 flex-1">
                                                <Input
                                                    value={row.customTitle}
                                                    placeholder={row.manifestTitle}
                                                    aria-label={`Custom title for ${row.manifestTitle}`}
                                                    disabled={editorDisabled}
                                                    onChange={e => update(rows.map((r, idx) => (idx === i ? { ...r, customTitle: e.target.value } : r)))}
                                                    className="h-8 text-[13px]"
                                                />
                                                {(row.source || row.isCollection) && <p className="mt-0.5 truncate px-2 text-xs text-muted-foreground">{row.source}</p>}
                                            </div>
                                            <div className="flex shrink-0 items-center gap-1">
                                                <Button type="button" variant="ghost" size="icon" className="h-8 w-8" aria-label={`Move ${row.manifestTitle} up`} disabled={editorDisabled || i === 0} onClick={() => move(i, -1)}><ChevronUp className="h-4 w-4" /></Button>
                                                <Button type="button" variant="ghost" size="icon" className="h-8 w-8" aria-label={`Move ${row.manifestTitle} down`} disabled={editorDisabled || i === rows.length - 1} onClick={() => move(i, 1)}><ChevronDown className="h-4 w-4" /></Button>
                                                <Switch checked={row.enabled} disabled={editorDisabled} onCheckedChange={() => toggleRow(i)} aria-label={`${row.enabled ? 'Hide' : 'Show'} ${row.manifestTitle} on Home`} />
                                            </div>
                                        </li>
                                    ))}
                                </ol>
                            )}
                            {defaults.length > 0 && (
                                <div>
                                    <p className="mb-1 text-xs font-semibold text-muted-foreground">Not on Home layout (using defaults)</p>
                                    <ul className="divide-y divide-border/30">
                                        {defaults.map(entry => (
                                            <li key={homeIdentityKey(entry.identity)} className="flex min-w-0 items-center gap-2 py-1.5 text-[13px]">
                                                <span className="min-w-0 flex-1 truncate">{entry.title} <span className="text-xs text-muted-foreground">· {entry.source}</span></span>
                                                <Button type="button" variant="outline" size="sm" className="h-7 shrink-0 text-xs" disabled={editorDisabled} onClick={() => hideDefault(entry)}>Hide</Button>
                                            </li>
                                        ))}
                                    </ul>
                                </div>
                            )}
                            {dirty && (
                                <div className="flex items-center gap-2" role="status">
                                    <span className="flex-1 text-xs text-muted-foreground">Unsaved home layout changes.</span>
                                    <Button type="button" variant="ghost" size="sm" className="h-8 text-xs" disabled={saving} onClick={() => setStaged(null)}>Discard</Button>
                                    <Button type="button" size="sm" className="h-8 text-xs" disabled={saving} onClick={() => void save()}>{saving ? 'Saving…' : 'Save'}</Button>
                                </div>
                            )}
                        </div>
                    )

    return (
        <div className="space-y-3">
            <div className="grid gap-4 lg:grid-cols-2">
                <SectionCard title="Media servers" description="Servers this Nuvio profile is linked to in the app.">
                    {serverBody}
                </SectionCard>
                <SectionCard
                    title="Home layout"
                    description="Catalog rows on this profile's home screen, in order."
                    footer={(
                        <Button variant="outline" size="sm" className="h-11 gap-1.5 text-xs sm:h-8" onClick={refresh} disabled={busy}>
                            <AnimatedRefreshIcon isRefreshing={busy} className="h-3.5 w-3.5" />
                            Refresh
                        </Button>
                    )}
                >
                    {layoutBody}
                </SectionCard>
            </div>
            <p className="flex items-start gap-1.5 text-xs leading-relaxed text-muted-foreground">
                <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>Media servers are read-only here. Home layout edits save to Nuvio; if you also edit in the Nuvio app, the most recent save wins.</span>
            </p>
        </div>
    )
}
