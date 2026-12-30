import { useCallback, useEffect, useRef, useState } from 'react'
import { Plus, Trash2, Loader2, Copy, Link, ArrowUp, ArrowDown } from 'lucide-react'
import { AnimatedRefreshIcon } from '@/components/ui/AnimatedIcons'
import { Button } from '@/components/ui/button'
import { Tooltip } from '@/components/ui/tooltip'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { toast } from '@/hooks/use-toast'
import { cn } from '@/lib/utils'
import { EmptyState } from '@/components/common/EmptyState'
import { useConnectionStore } from '@/store/connectionStore'
import { useAccountStore } from '@/store/accountStore'
import { AccountPickerDialog } from '@/components/accounts/AccountPickerDialog'
import { readNuvioPlugins, writeNuvioPlugins, mergePlugins, movePlugin, pluginUrlKey, reindexPlugins } from '@/lib/nuvio-plugins'
import { groupNuvioCloneTargets, runNuvioCloneGroups } from '@/lib/nuvio-clone'
import type { Connection, NuvioPluginDescriptor } from '@/types/connection'
import { connectionLabel } from './ConnectionPrimitives'

const sameList = (a: NuvioPluginDescriptor[], b: NuvioPluginDescriptor[]) =>
    a.length === b.length && a.every((p, i) =>
        p.url === b[i].url && p.name === b[i].name && p.enabled === b[i].enabled && (p.repo_type || '') === (b[i].repo_type || ''))

export function NuvioPluginsPanel({ accountId, connection }: { accountId: string; connection: Connection }) {
    const [plugins, setPlugins] = useState<NuvioPluginDescriptor[]>(connection.pluginList || [])
    const [baseline, setBaseline] = useState<NuvioPluginDescriptor[]>(connection.pluginList || [])
    const [loading, setLoading] = useState(false)
    const [saving, setSaving] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const [newUrl, setNewUrl] = useState('')
    const [newName, setNewName] = useState('')
    const [newRepoType, setNewRepoType] = useState('')
    const [cloneOpen, setCloneOpen] = useState(false)
    const [cloneMode, setCloneMode] = useState<'merge' | 'replace'>('merge')
    const repoTypeDatalistId = 'nuvio-plugin-repo-types'
    // Observed values only: there is no verified repo_type enum in-repo, so the
    // datalist is seeded from values already present in the loaded list.
    const observedRepoTypes = [...new Set(baseline.map(p => p.repo_type).filter((v): v is string => !!v))]

    const updateConnection = useConnectionStore(s => s.updateConnection)
    const accounts = useAccountStore(s => s.accounts)
    const dirty = !sameList(plugins, baseline)

    const cloneToAccounts = async (targetIds: string[]) => {
        let skipped = 0
        const targets = []
        for (const tid of targetIds) {
            const target = accounts.find(a => a.id === tid)
            const tconn = (target?.connections || []).find(c => c.enabled && c.platform === 'nuvio')
            if (tid === accountId || !tconn) { skipped++; continue }
            targets.push({ accountId: tid, connectionId: tconn.id, baseUrl: tconn.credentials?.baseUrl, connection: tconn })
        }
        // One write per backend origin at a time, a few independent backends in parallel.
        // Each target is read live first so Merge can preserve its existing rows.
        const groups = groupNuvioCloneTargets(targets)
        let addedTotal = 0
        let keptTotal = 0
        const { ok, failed } = await runNuvioCloneGroups(groups, 4, async target => {
            const live = await readNuvioPlugins(target.accountId, target.connection)
            const merged = mergePlugins(baseline, live, cloneMode)
            await writeNuvioPlugins(target.accountId, target.connection, merged.plugins)
            updateConnection(target.accountId, target.connectionId, { pluginList: merged.plugins })
            addedTotal += merged.added
            keptTotal += merged.kept
        })
        setCloneOpen(false)
        toast({
            title: ok > 0 ? 'Plugins cloned' : 'Nothing cloned',
            description: `${ok} account(s) updated (+${addedTotal} added, ${keptTotal} kept)` + (skipped ? `, ${skipped} skipped (no Nuvio connection)` : '') + (failed ? `, ${failed} failed` : '') + '.',
            variant: ok > 0 ? undefined : 'destructive',
        })
    }

    const loadGen = useRef(0)

    const load = useCallback(async () => {
        const gen = ++loadGen.current
        setLoading(true)
        setError(null)
        try {
            const rows = await readNuvioPlugins(accountId, connection)
            if (loadGen.current !== gen) return
            setPlugins(rows)
            setBaseline(rows)
        } catch (err) {
            if (loadGen.current !== gen) return
            setError(err instanceof Error ? err.message : 'Could not load plugins. Try re-authenticating this connection.')
        } finally {
            if (loadGen.current === gen) setLoading(false)
        }
    }, [accountId, connection])

    useEffect(() => {
        load()
        const genRef = loadGen
        return () => { genRef.current++ }
    }, [load])

    const addPlugin = () => {
        const url = newUrl.trim()
        if (!url) return
        if (plugins.some(p => pluginUrlKey(p.url) === pluginUrlKey(url))) {
            toast({ title: 'Plugin already added', variant: 'destructive' })
            return
        }
        const repoType = newRepoType.trim()
        setPlugins(prev => reindexPlugins([...prev, { url, name: newName.trim() || url, enabled: true, sort_order: prev.length, ...(repoType ? { repo_type: repoType } : {}) }]))
        setNewUrl('')
        setNewName('')
        setNewRepoType('')
    }

    const toggle = (i: number) => setPlugins(prev => prev.map((p, idx) => idx === i ? { ...p, enabled: !p.enabled } : p))
    const move = (i: number, dir: -1 | 1) => setPlugins(prev => movePlugin(prev, i, dir))
    const rename = (i: number, name: string) => setPlugins(prev => prev.map((p, idx) => idx === i ? { ...p, name } : p))
    const setRepoType = (i: number, repoType: string) => setPlugins(prev => prev.map((p, idx) => idx === i ? { ...p, repo_type: repoType.trim() ? repoType : undefined } : p))
    const remove = (i: number) => setPlugins(prev => reindexPlugins(prev.filter((_, idx) => idx !== i)))

    const save = async () => {
        setSaving(true)
        try {
            // Drivers reindex by array position on write; persist that same
            // ordering so the stored sort_order fields agree with the platform
            // (otherwise shouldPushPlugins would push forever after a reorder).
            const ordered = reindexPlugins(plugins)
            await writeNuvioPlugins(accountId, connection, ordered)
            updateConnection(accountId, connection.id, { pluginList: ordered })
            setPlugins(ordered)
            setBaseline(ordered)
            toast({ title: 'Plugins saved', description: `Synced ${ordered.length} plugin${ordered.length === 1 ? '' : 's'} to ${connectionLabel(connection)}.` })
        } catch (err) {
            toast({ title: 'Could not save plugins', description: err instanceof Error ? err.message : 'Try again.', variant: 'destructive' })
        } finally {
            setSaving(false)
        }
    }

    return (
        <div className="space-y-4">

            <div className="flex items-center gap-2">
                <p className="text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground flex-1">Plugins</p>
                {baseline.length > 0 && (
                    <span data-theme-part="badge" className="flex h-5 min-w-5 items-center justify-center rounded-md bg-muted px-1.5 text-xs font-semibold text-muted-foreground">
                        {plugins.length}
                    </span>
                )}
                <Tooltip content={dirty ? 'Save changes before cloning' : 'Clone these plugins to other accounts'}>
                    <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 gap-1.5 text-xs text-muted-foreground hover:text-foreground"
                        onClick={() => setCloneOpen(true)}
                        disabled={loading || saving || dirty || baseline.length === 0}
                    >
                        <Copy className="h-3.5 w-3.5" /> Clone
                    </Button>
                </Tooltip>
                <Button
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7 flex items-center justify-center text-muted-foreground hover:text-foreground"
                    onClick={load}
                    disabled={loading || saving}
                    aria-label="Reload plugins"
                >
                    <AnimatedRefreshIcon isRefreshing={loading} className="h-3.5 w-3.5" />
                </Button>
            </div>

            <AccountPickerDialog
                open={cloneOpen}
                onOpenChange={setCloneOpen}
                title="Clone Plugins"
                description="Copy this profile's plugins to other accounts that have a Nuvio connection. Accounts without one are skipped."
                onConfirm={cloneToAccounts}
                confirmLabel="Clone"
                renderPreview={() => (
                    <div data-theme-part="panel" className="space-y-2 rounded-2xl border border-border/40 bg-muted/20 px-3.5 py-3">
                        <p className="text-xs font-semibold">Clone mode</p>
                        <label className="flex items-center gap-2 text-xs">
                            <input type="radio" name="plugin-clone-mode" checked={cloneMode === 'merge'} onChange={() => setCloneMode('merge')} />
                            Merge - keep each target's existing plugins (and their names, enabled state and order); add what's missing.
                        </label>
                        <label className="flex items-center gap-2 text-xs">
                            <input type="radio" name="plugin-clone-mode" checked={cloneMode === 'replace'} onChange={() => setCloneMode('replace')} />
                            Replace - overwrite each target's plugins with this list.
                        </label>
                    </div>
                )}
            />

            <datalist id={repoTypeDatalistId}>
                {observedRepoTypes.map(value => <option key={value} value={value} />)}
            </datalist>


            {error && (
                <div data-theme-tone="status" data-theme-part="panel" className="rounded-xl bg-destructive/10 border border-destructive/20 px-3.5 py-2.5 text-sm text-destructive">{error}</div>
            )}


            {loading && !error && (
                <div className="flex items-center justify-center gap-2 py-16 text-xs text-muted-foreground">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading…
                </div>
            )}


            {!loading && !error && (
                <div className="space-y-1.5">
                    {plugins.length === 0 && (
                        <EmptyState
                            icon={<Link className="h-5 w-5" />}
                            title="No plugins yet"
                            description="Add a plugin URL below to get started."
                        />
                    )}
                    {plugins.map((p, i) => (
                        <div
                            key={`${p.url}-${i}`}
                            data-theme-part="panel"
                            className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-2 rounded-2xl border border-border/40 bg-card px-3.5 py-2.5 shadow-sm transition-[background-color,border-color,box-shadow,transform] duration-200 hover:-translate-y-0.5 hover:border-border/70 hover:bg-card/95 hover:shadow-md sm:flex-nowrap sm:gap-3"
                        >
                            <div className="order-1 flex shrink-0 flex-col">
                                <Button variant="ghost" size="icon" className="h-5 w-7 shrink-0" onClick={() => move(i, -1)} disabled={i === 0} aria-label={`Move ${p.name || p.url} up`}>
                                    <ArrowUp className="h-3.5 w-3.5" />
                                </Button>
                                <Button variant="ghost" size="icon" className="h-5 w-7 shrink-0" onClick={() => move(i, 1)} disabled={i === plugins.length - 1} aria-label={`Move ${p.name || p.url} down`}>
                                    <ArrowDown className="h-3.5 w-3.5" />
                                </Button>
                            </div>
                            <Input
                                value={p.name}
                                onChange={e => rename(i, e.target.value)}
                                aria-label="Plugin name"
                                className={cn('order-2 h-7 min-w-0 flex-1 text-xs font-medium sm:w-40 sm:flex-none', !p.enabled && 'text-muted-foreground line-through')}
                            />
                            <Switch
                                checked={p.enabled}
                                onCheckedChange={() => toggle(i)}
                                className="order-3 shrink-0 sm:order-5"
                                aria-label={`${p.enabled ? 'Disable' : 'Enable'} plugin`}
                            />
                            <Button
                                variant="ghost"
                                size="icon"
                                className="order-4 flex h-7 w-7 shrink-0 items-center justify-center text-muted-foreground hover:text-destructive sm:order-6"
                                onClick={() => remove(i)}
                                aria-label="Remove plugin"
                            >
                                <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                            <div className="order-5 min-w-0 w-full space-y-1 sm:order-3 sm:w-auto sm:flex-1">
                                <Input
                                    value={p.repo_type || ''}
                                    onChange={e => setRepoType(i, e.target.value)}
                                    aria-label="Plugin repo_type"
                                    placeholder="Repo type (optional)"
                                    list={repoTypeDatalistId}
                                    className="h-7 w-full min-w-0 text-xs sm:w-56"
                                />
                                <p className="truncate text-[11px] text-muted-foreground/70">{p.url}</p>
                            </div>
                        </div>
                    ))}
                </div>
            )}


            {!loading && !error && (
                <div className="flex flex-col gap-2 border-t border-border/40 pt-4 sm:flex-row">
                    <Input
                        value={newUrl}
                        onChange={e => setNewUrl(e.target.value)}
                        placeholder="Plugin URL"
                        className="h-8 min-w-0 flex-1 text-xs"
                        onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addPlugin() } }}
                    />
                    <Input
                        value={newName}
                        onChange={e => setNewName(e.target.value)}
                        placeholder="Name (optional)"
                        className="h-8 min-w-0 text-xs sm:w-40"
                        onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addPlugin() } }}
                    />
                    <Input
                        value={newRepoType}
                        onChange={e => setNewRepoType(e.target.value)}
                        placeholder="Repo type (optional)"
                        aria-label="New plugin repo_type"
                        list={repoTypeDatalistId}
                        className="h-8 min-w-0 text-xs sm:w-56"
                        onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addPlugin() } }}
                    />
                    <Button size="sm" variant="outline" className="h-8 gap-1.5 text-xs shrink-0" onClick={addPlugin} disabled={!newUrl.trim()}>
                        <Plus className="h-3.5 w-3.5" /> Add
                    </Button>
                </div>
            )}


            {dirty && (
                <div data-theme-tone="status" data-theme-part="panel" className="flex items-center justify-between gap-3 rounded-2xl border border-warning/30 bg-warning/10 px-3.5 py-2.5 shadow-sm">
                    <p className="text-xs text-warning">Saving will replace this profile's plugins on Nuvio.</p>
                    <div className="flex gap-2 shrink-0">
                        <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => setPlugins(baseline)} disabled={saving}>
                            Discard
                        </Button>
                        <Button size="sm" className="h-7 gap-1.5 text-xs" onClick={save} disabled={saving}>
                            {saving && <Loader2 className="h-3 w-3 animate-spin" />}
                            Save
                        </Button>
                    </div>
                </div>
            )}
        </div>
    )
}
