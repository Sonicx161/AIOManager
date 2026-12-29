import { triggerSync } from '@/lib/sync-trigger'
import { apiFetch } from '@/lib/http-client'
import { getSyncPasswordHeader } from '@/lib/sync-auth'
import { captureSyncOwnership } from '@/store/sync-store-helpers'
import { useState } from 'react'
import { Switch } from '@/components/ui/switch'
import { Button } from '@/components/ui/button'
import { AlertTriangle, ChevronRight } from 'lucide-react'
import { toast } from '@/hooks/use-toast'
import localforage from 'localforage'
import { useAccountStore } from '@/store/accountStore'
import { useAddonStore } from '@/store/addonStore'
import { useFailoverStore } from '@/store/failoverStore'
import { useSyncStore } from '@/store/syncStore'
import { useAuthStore } from '@/store/authStore'
import { useVaultStore } from '@/store/vaultStore'
import { useNotesStore } from '@/store/notesStore'
import { useTheme } from '@/contexts/ThemeContext'
import { ConfirmationDialog } from '@/components/ui/confirmation-dialog'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { buildPurgeReview, captureLocalRules, confirmLocalPurge, summarizePurgeSelection, type PurgePreviewSummary } from '@/lib/autopilot-purge'

type DangerAction = {
    title: string
    description: string
    confirmText: string
    action: () => Promise<void>
}

interface DangerRowProps {
    title: string
    description: string
    count?: number
    disabled: boolean
    onClick: () => void
}

function DangerRow({ title, description, count, disabled, onClick }: DangerRowProps) {
    return (
        <button
            type="button"
            onClick={onClick}
            disabled={disabled}
            className="flex min-h-[56px] w-full items-center gap-3 py-3.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-45 enabled:hover:bg-muted/25"
        >
            <span className="min-w-0 flex-1">
                <span className="block text-sm font-semibold text-destructive">{title}</span>
                <span className="block text-xs leading-snug text-muted-foreground">{description}</span>
            </span>
            {count !== undefined && <span className="shrink-0 text-xs text-muted-foreground">{count}</span>}
            <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground/60" aria-hidden />
        </button>
    )
}

// The server preview crosses the network, so accept only the documented shape
// and drop malformed rules instead of trusting the payload blindly.
function readPurgePreview(value: unknown): PurgePreviewSummary | null {
    if (typeof value !== 'object' || value === null) return null
    const record = value as Record<string, unknown>
    if (!Array.isArray(record.rules)) return null
    const revision = typeof record.revision === 'string' ? record.revision : ''
    const rules: PurgePreviewSummary['rules'] = []
    for (const entry of record.rules) {
        if (typeof entry !== 'object' || entry === null) continue
        const rule = entry as Record<string, unknown>
        if (typeof rule.id !== 'string' || rule.id.length === 0) continue
        const ruleRevision = rule.revision ?? rule.updatedAt
        if (typeof ruleRevision !== 'string' && typeof ruleRevision !== 'number') continue
        rules.push({
            id: rule.id,
            accountId: typeof rule.accountId === 'string' ? rule.accountId : null,
            name: typeof rule.name === 'string' ? rule.name : null,
            isActive: typeof rule.isActive === 'boolean' ? rule.isActive : undefined,
            paused: typeof rule.paused === 'boolean' ? rule.paused : undefined,
            serverOnly: typeof rule.serverOnly === 'boolean' ? rule.serverOnly : undefined,
            revision: ruleRevision,
            updatedAt: typeof rule.updatedAt === 'number' ? rule.updatedAt : undefined,
        })
    }
    return { revision, rules }
}

export function DangerZone() {
    const accounts = useAccountStore(s => s.accounts)
    const wipeAccounts = useAccountStore(s => s.wipeAccounts)
    const library = useAddonStore(s => s.library)
    const resetAddons = useAddonStore(s => s.reset)
    const auth = useSyncStore(s => s.auth)
    const deleteRemoteAccount = useSyncStore(s => s.deleteRemoteAccount)
    const { setTheme } = useTheme()

    const savedAddonsCount = Object.keys(library).length
    const vaultKeysCount = useVaultStore((s) => s.keys.length)
    const clearVault = useVaultStore((s) => s.clearVault)
    const notesCount = useNotesStore((s) => s.notes.length)
    const trashCount = useNotesStore((s) => s.trash.length)
    const trashAllNotes = useNotesStore((s) => s.trashAllNotes)
    const emptyTrash = useNotesStore((s) => s.emptyTrash)

    const notesTotalCount = notesCount + trashCount

    const [unsafeMode, setUnsafeMode] = useState(false)
    const [pendingAction, setPendingAction] = useState<DangerAction | null>(null)
    const [isRunning, setIsRunning] = useState(false)
    const [resetRemoteFailed, setResetRemoteFailed] = useState(false)
    const [purgePreview, setPurgePreview] = useState<(PurgePreviewSummary & { isCurrent: () => boolean; localSnapshot: ReturnType<typeof captureLocalRules> }) | null>(null)
    const [purgeSelected, setPurgeSelected] = useState<Set<string>>(new Set())
    const [purgeLoading, setPurgeLoading] = useState(false)
    const [purgeRunning, setPurgeRunning] = useState(false)

    const executeDeleteAllAccounts = async () => {
        const { auth: syncAuth, serverUrl } = useSyncStore.getState()
        const failedServerCleanups: string[] = []
        if (syncAuth.isAuthenticated) {
            for (const account of accounts) {
                try {
                    const baseUrl = serverUrl || ''
                    const res = await apiFetch(`/accounts/${encodeURIComponent(account.id)}/server-state`, {
                        method: 'DELETE',
                        baseUrl: baseUrl.startsWith('http') ? baseUrl : undefined,
                    })
                    if (!res.ok) failedServerCleanups.push(account.id)
                } catch {
                    failedServerCleanups.push(account.id)
                }
            }
        }
        if (failedServerCleanups.length > 0) {
            const { queuePendingAccountServerCleanup } = await import('@/lib/account-server-cleanup')
            for (const id of failedServerCleanups) await queuePendingAccountServerCleanup(id)
        }
        const wipedAccountIds = new Set(accounts.map(a => a.id))
        useFailoverStore.setState(s => ({ rules: s.rules.filter(r => !wipedAccountIds.has(r.accountId)) }))
        await wipeAccounts()
        if (failedServerCleanups.length > 0) {
            toast({
                variant: 'destructive',
                title: 'Accounts deleted, server cleanup pending',
                description: `${failedServerCleanups.length} wiped account${failedServerCleanups.length !== 1 ? 's' : ''} still ha${failedServerCleanups.length === 1 ? 's' : 've'} Autopilot rules or sign-ins on the server. They are removed on the next sync.`,
            })
        } else {
            toast({ title: 'Accounts Deleted', description: 'All accounts have been removed.' })
        }
    }

    const executeDeleteAllAddons = async () => {
        await resetAddons()
        toast({ title: 'Saved Addons Deleted', description: 'All saved addons have been removed.' })
    }

    const executeWipeVault = async () => {
        await clearVault()
        toast({ title: 'Vault Wiped', description: 'All vault entries have been removed.' })
    }

    const executeWipeNotes = async () => {
        await trashAllNotes()
        await emptyTrash()
        toast({ title: 'Notes Wiped', description: 'All notes have been removed.' })
    }

    // Server-derived purge: the reviewed ids and content revisions come from the
    // server preview, never from this device's snapshot. Called without a review
    // (legacy path), it fetches the preview for the captured local ids and treats
    // it as an explicit all. Local rules are removed only for ids the server
    // confirms it deleted; failed, offline and concurrently created rules stay.
    const executePurgeAutopilot = async (
        reviewedInput: Array<{ id: string; revision: string }> = [],
        options: {
            expectAll?: boolean
            revision?: string
            selection?: { mode?: string; accountId?: string; ruleId?: string }
            localSnapshot?: ReturnType<typeof captureLocalRules>
            refreshOnStale?: (preview: PurgePreviewSummary) => void
        } = {},
    ): Promise<boolean> => {
        try {
            const failoverState = useFailoverStore.getState()
            const reviewedSnapshot = options.localSnapshot ?? captureLocalRules(useFailoverStore.getState().rules)

            // Bind this purge to the session that started it, synchronously: the
            // existing workspace/generation fence plus the exact auth and server
            // identity. Each await below is followed by a recheck.
            const ownership = captureSyncOwnership()
            const { auth: syncAuth, serverUrl } = useSyncStore.getState()
            const ownerUserId = syncAuth.id
            const ownerServerUrl = serverUrl
            const stillOwner = () => {
                const now = useSyncStore.getState()
                return !useAuthStore.getState().isLocked &&
                    ownership.current() &&
                    now.auth === syncAuth && now.auth.id === ownerUserId &&
                    now.auth.isAuthenticated === syncAuth.isAuthenticated &&
                    now.serverUrl === ownerServerUrl
            }
            const showInterrupted = () => toast({
                variant: 'destructive',
                title: 'Autopilot purge interrupted',
                description: 'Your sync account or workspace changed while the purge was running. Remaining rules were left untouched; check the current account and try again.',
            })

            if (!syncAuth.isAuthenticated) {
                toast({
                    variant: 'destructive',
                    title: 'Autopilot not purged',
                    description: 'Sign in to your AIOManager cloud account so the server copies can be removed, then try again. Your rules were kept.',
                })
                return false
            }

            // Derive the wire headers from the captured auth only.
            const authHeaders = {
                'x-sync-user': syncAuth.id,
                'x-sync-password': await getSyncPasswordHeader(syncAuth),
            }
            if (!stillOwner()) { showInterrupted(); return false }

            const baseUrl = ownerServerUrl || ''
            const requestBase = baseUrl.startsWith('http') ? baseUrl : undefined
            let reviewed = reviewedInput.map(entry => ({ id: entry.id, revision: String(entry.revision) }))
            let expectAll = options.expectAll === true
            let revision = options.revision
            const selection = options.selection

            if (reviewed.length === 0) {
                const previewRes = await apiFetch<PurgePreviewSummary>('/autopilot/purge-preview', {
                    method: 'POST',
                    baseUrl: requestBase,
                    authHeaders,
                    body: { selection, localRuleIds: failoverState.rules.map(r => r.id) },
                })
                if (!stillOwner()) { showInterrupted(); return false }
                if (!previewRes.ok) {
                    toast({ variant: 'destructive', title: 'Autopilot purge failed', description: 'The server could not list your Autopilot rules. Your rules were kept; try again.' })
                    return false
                }
                const preview = readPurgePreview(previewRes.data)
                if (!preview) {
                    toast({ variant: 'destructive', title: 'Autopilot purge failed', description: 'The server sent an unreadable Autopilot list. Your rules were kept; try again.' })
                    return false
                }
                reviewed = preview.rules.map(rule => ({ id: rule.id, revision: String(rule.revision ?? rule.updatedAt ?? 0) }))
                expectAll = true
                revision = preview.revision
            }
            if (reviewed.length === 0) {
                toast({ title: 'Nothing to purge', description: 'The server has no Autopilot rules for this selection.' })
                return false
            }

            // One atomic confirm: the server rechecks every reviewed id, owner and
            // revision, or refuses the whole list.
            const res = await apiFetch<{ deletedRuleIds?: unknown }>('/autopilot/purge-confirm', {
                method: 'POST',
                baseUrl: requestBase,
                authHeaders,
                body: { reviewed, expectAll, revision, selection },
            })
            if (!stillOwner()) { showInterrupted(); return false }
            if (!res.ok) {
                if (res.status === 409) {
                    toast({
                        variant: 'destructive',
                        title: 'Autopilot list changed',
                        description: 'The rules on the server changed since they were reviewed. The refreshed list is shown; review it again. Nothing was deleted.',
                    })
                    // HttpResult carries no error body: re-fetch the authoritative
                    // preview instead of guessing. The owner is rechecked before
                    // and after this request.
                    const refreshRes = await apiFetch<PurgePreviewSummary>('/autopilot/purge-preview', {
                        method: 'POST',
                        baseUrl: requestBase,
                        authHeaders,
                        body: { selection, localRuleIds: useFailoverStore.getState().rules.map(r => r.id) },
                    })
                    if (!stillOwner()) { showInterrupted(); return false }
                    const fresh = refreshRes.ok ? readPurgePreview(refreshRes.data) : null
                    if (fresh) options.refreshOnStale?.(fresh)
                } else {
                    toast({ variant: 'destructive', title: 'Autopilot purge failed', description: 'The server could not be reached or rejected the purge. Your rules are kept for retry.' })
                }
                return false
            }

            const latestRules = useFailoverStore.getState().rules
            const confirmed = confirmLocalPurge(reviewed, res.data, reviewedSnapshot, latestRules)
            if (!confirmed) {
                toast({ variant: 'destructive', title: 'Check Autopilot rules', description: 'The server did not confirm the selected rules. Local rules were kept. Reopen the review to check the server.' })
                return false
            }
            const { deletedIds, remaining } = confirmed
            if (remaining.length !== latestRules.length) useFailoverStore.setState({ rules: remaining })
            // Persist the newest state, not a stale snapshot: a concurrent edit
            // that lands between the state update and this write is re-written.
            const localforageModule = await import('localforage')
            for (let attempt = 0; attempt < 3; attempt++) {
                if (!stillOwner()) { showInterrupted(); return false }
                const latest = useFailoverStore.getState().rules
                await localforageModule.default.setItem('aioman:failover-rules', latest)
                if (useFailoverStore.getState().rules === latest) break
            }
            if (!stillOwner()) { showInterrupted(); return false }

            if (deletedIds.size > 0) triggerSync()
            const keptEdits = useFailoverStore.getState().rules.filter(rule => deletedIds.has(rule.id)).length
            toast({
                title: 'Autopilot Purged',
                description: `${deletedIds.size} rule${deletedIds.size === 1 ? '' : 's'} deleted from the server${keptEdits > 0 ? `. Kept ${keptEdits} changed local rule${keptEdits === 1 ? '' : 's'}` : ''}.`,
            })
            return true
        } catch (e) {
            if (import.meta.env.DEV) console.error('Purge failed:', e)
            toast({ variant: 'destructive', title: 'Purge Failed', description: 'Could not purge all autopilot rules.' })
            return false
        }
    }

    const capturePurgeOwner = () => {
        const { auth: syncAuth, serverUrl } = useSyncStore.getState()
        const owner = { id: syncAuth.id, serverUrl, authenticated: syncAuth.isAuthenticated }
        return {
            ...owner,
            isCurrent: () => {
                const now = useSyncStore.getState()
                return !useAuthStore.getState().isLocked &&
                    now.auth === syncAuth && now.auth.id === owner.id &&
                    now.auth.isAuthenticated === owner.authenticated &&
                    now.serverUrl === owner.serverUrl
            },
        }
    }

    const fetchPurgePreview = async (selection?: { mode?: string; accountId?: string; ruleId?: string }) => {
        const owner = capturePurgeOwner()
        if (!owner.authenticated) {
            toast({
                variant: 'destructive',
                title: 'Autopilot not purged',
                description: 'Sign in to your AIOManager cloud account so the server copies can be listed and removed.',
            })
            return null
        }
        const { auth: syncAuth } = useSyncStore.getState()
        const baseUrl = owner.serverUrl || ''
        const authHeaders = {
            'x-sync-user': owner.id,
            'x-sync-password': await getSyncPasswordHeader(syncAuth),
        }
        // Deriving the header awaits: never send it for a stale owner.
        if (!owner.isCurrent()) {
            toast({ variant: 'destructive', title: 'Autopilot purge interrupted', description: 'Your sync account or lock state changed. Try again.' })
            return null
        }
        try {
            const res = await apiFetch<PurgePreviewSummary>('/autopilot/purge-preview', {
                method: 'POST',
                baseUrl: baseUrl.startsWith('http') ? baseUrl : undefined,
                authHeaders,
                body: { selection, localRuleIds: useFailoverStore.getState().rules.map(r => r.id) },
            })
            if (!owner.isCurrent()) {
                toast({ variant: 'destructive', title: 'Autopilot purge interrupted', description: 'Your sync account or lock state changed. Try again.' })
                return null
            }
            if (!res.ok) {
                toast({ variant: 'destructive', title: 'Autopilot purge failed', description: 'The server could not list your Autopilot rules. Your rules were kept; try again.' })
                return null
            }
            const preview = readPurgePreview(res.data)
            if (!preview) {
                toast({ variant: 'destructive', title: 'Autopilot purge failed', description: 'The server sent an unreadable Autopilot list. Your rules were kept; try again.' })
                return null
            }
            return preview
        } catch {
            toast({ variant: 'destructive', title: 'Autopilot purge failed', description: 'The server could not be reached. Your rules were kept; try again.' })
            return null
        }
    }

    const openPurgeReview = async () => {
        if (!unsafeMode) {
            toast({ variant: 'destructive', title: 'Enable Unsafe Mode', description: 'You must enable Unsafe Mode first.' })
            return
        }
        const owner = capturePurgeOwner()
        const localSnapshot = captureLocalRules(useFailoverStore.getState().rules)
        setPurgeLoading(true)
        try {
            const preview = await fetchPurgePreview()
            // The dialog is only opened for the owner that asked for it.
            if (!preview || !owner.isCurrent()) return
            if (!preview.rules.length) {
                toast({ title: 'No Autopilot rules', description: 'This workspace has no rules on this server.' })
                return
            }
            setPurgePreview({ ...preview, isCurrent: owner.isCurrent, localSnapshot })
            setPurgeSelected(new Set())
        } finally {
            setPurgeLoading(false)
        }
    }

    const confirmPurge = async () => {
        if (!purgePreview) return
        if (!unsafeMode || !purgePreview.isCurrent()) {
            setPurgePreview(null)
            toast({ title: 'Review expired', description: 'Open cleanup again to review the current workspace.' })
            return
        }
        const plan = buildPurgeReview(purgePreview, purgeSelected)
        if (plan.reviewed.length === 0) return
        const owner = capturePurgeOwner()
        setPurgeRunning(true)
        try {
            const ok = await executePurgeAutopilot(plan.reviewed, {
                localSnapshot: purgePreview.localSnapshot,
                expectAll: plan.expectAll,
                revision: plan.revision,
                refreshOnStale: preview => {
                    // A refreshed preview must not land on a different owner's dialog.
                    if (!owner.isCurrent()) return
                    setPurgePreview({ ...preview, isCurrent: owner.isCurrent, localSnapshot: captureLocalRules(useFailoverStore.getState().rules) })
                    setPurgeSelected(new Set())
                },
            })
            if (ok && owner.isCurrent()) setPurgePreview(null)
        } finally {
            setPurgeRunning(false)
        }
    }

    const togglePurgeRule = (id: string) => setPurgeSelected(prev => {
        const next = new Set(prev)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        return next
    })

    const togglePurgeAccount = (accountId: string | null) => setPurgeSelected(prev => {
        const ids = (purgePreview?.rules || []).filter(rule => (rule.accountId || null) === accountId).map(rule => rule.id)
        const next = new Set(prev)
        const all = ids.length > 0 && ids.every(id => next.has(id))
        for (const id of ids) {
            if (all) next.delete(id)
            else next.add(id)
        }
        return next
    })

    const purgeSummary = purgePreview ? summarizePurgeSelection(purgePreview, purgeSelected) : null

    const wipeLocalData = async () => {
        try { await localforage.clear() } catch {}
        try { localStorage.clear() } catch {}
        setTheme('dark')
        toast({ title: 'Reset Complete', description: 'Application has been reset.' })
        setTimeout(() => { window.location.href = '/' }, 500)
    }

    const executeResetAll = async () => {
        try {
            if (auth.isAuthenticated) {
                try {
                    await deleteRemoteAccount()
                    toast({ title: 'Cloud Data Deleted', description: 'Sync account removed from server.' })
                } catch (e) {
                    if (import.meta.env.DEV) console.error('Remote delete failed', e)
                    setResetRemoteFailed(true)
                    return
                }
            }
            await wipeLocalData()
        } catch (e) {
            if (import.meta.env.DEV) console.error('Reset failed', e)
            toast({ variant: "destructive", title: "Reset Failed", description: "Could not clear database." })
        }
    }

    const handleRetryResetAll = () => {
        setResetRemoteFailed(false)
        void executeResetAll()
    }

    const handleWipeLocalOnly = () => {
        setResetRemoteFailed(false)
        void wipeLocalData()
    }

    const requestDangerAction = (action: DangerAction) => {
        if (!unsafeMode) {
            toast({ variant: 'destructive', title: 'Enable Unsafe Mode', description: 'You must enable Unsafe Mode first.' })
            return
        }
        setPendingAction(action)
    }

    const confirmDangerAction = async () => {
        if (!pendingAction) return
        setIsRunning(true)
        try {
            await pendingAction.action()
            setPendingAction(null)
            setUnsafeMode(false)
        } finally {
            setIsRunning(false)
        }
    }

    return (
        <>
            <div className="space-y-3 sm:space-y-4">
                <div data-theme-part="panel" className="rounded-[1.75rem] border border-border/45 bg-card/80 px-4 py-3.5 shadow-sm">
                    <div className="flex items-center gap-3">
                        <div className="min-w-0 flex-1">
                            <p className="text-sm font-semibold">Unlock actions</p>
                            <p className="text-xs text-muted-foreground">Wipe buttons stay disabled until this is on</p>
                        </div>
                        <Switch
                            id="unsafe-mode"
                            checked={unsafeMode}
                            onCheckedChange={setUnsafeMode}
                            className="shrink-0 data-[state=checked]:bg-destructive"
                        />
                    </div>
                </div>

                <div data-theme-part="panel" className="divide-y divide-border/25 rounded-[1.75rem] border border-border/45 bg-card/80 px-4 shadow-sm">
                        <DangerRow
                            title="Wipe accounts"
                            description={`Removes ${accounts.length} local account${accounts.length !== 1 ? 's' : ''}, their installed addon state and autopilot rules`}
                            count={accounts.length}
                            disabled={accounts.length === 0 || !unsafeMode || isRunning}
                            onClick={() => requestDangerAction({
                                title: 'Wipe all accounts?',
                                description: `This permanently removes ${accounts.length} local account${accounts.length !== 1 ? 's' : ''}, their installed addon state and their Autopilot rules from AIOManager. It does not delete the connected accounts themselves.`,
                                confirmText: 'Wipe Accounts',
                                action: executeDeleteAllAccounts,
                            })}
                        />
                        <DangerRow
                            title="Wipe library"
                            description="Removes every saved addon, tag and profile on this device"
                            count={savedAddonsCount}
                            disabled={savedAddonsCount === 0 || !unsafeMode || isRunning}
                            onClick={() => requestDangerAction({
                                title: 'Wipe saved addon library?',
                                description: `This permanently removes ${savedAddonsCount} saved addon${savedAddonsCount !== 1 ? 's' : ''}, tags, and reusable library entries from this device.`,
                                confirmText: 'Wipe Library',
                                action: executeDeleteAllAddons,
                            })}
                        />
                        <DangerRow
                            title="Review Autopilot rules"
                            description="Choose which rules to delete, including rules only on this server."
                            disabled={!unsafeMode || isRunning || purgeLoading}
                            onClick={() => { void openPurgeReview() }}
                        />
                        <DangerRow
                            title="Wipe vault"
                            description="Removes debrid credentials and syncs the erasure across devices"
                            count={vaultKeysCount}
                            disabled={vaultKeysCount === 0 || !unsafeMode || isRunning}
                            onClick={() => requestDangerAction({
                                title: 'Wipe all vault entries?',
                                description: `This permanently removes all ${vaultKeysCount} vault entr${vaultKeysCount === 1 ? 'y' : 'ies'} from this device and syncs the erasure across devices.`,
                                confirmText: 'Wipe Vault',
                                action: executeWipeVault,
                            })}
                        />
                        <DangerRow
                            title="Wipe notes"
                            description="Removes all notes, including anything in the Deleted folder"
                            count={notesTotalCount}
                            disabled={notesTotalCount === 0 || !unsafeMode || isRunning}
                            onClick={() => requestDangerAction({
                                title: 'Wipe all notes?',
                                description: `This permanently removes all ${notesTotalCount} note${notesTotalCount !== 1 ? 's' : ''}, including anything in Deleted.`,
                                confirmText: 'Wipe Notes',
                                action: executeWipeNotes,
                            })}
                        />
                </div>

                <div data-theme-part="panel" className="rounded-[1.75rem] border border-border/45 bg-card/80 px-4 shadow-sm">
                    <DangerRow
                        title="Delete all AIOManager data"
                        description="Clears this device and removes the sync account from the server, then reloads the app"
                        disabled={!unsafeMode || isRunning}
                        onClick={() => requestDangerAction({
                            title: 'Delete all AIOManager data?',
                            description: 'This clears local storage, IndexedDB, accounts, saved addons, vault keys, settings, and attempts to remove the sync account from the server before reloading the app.',
                            confirmText: 'Delete All Data',
                            action: executeResetAll,
                        })}
                    />
                </div>

                <p className="px-1 text-xs leading-relaxed text-muted-foreground">
                    Two steps, always: turn on unlock actions, then confirm in a dialog that names exactly what is deleted. Wiping here never deletes the connected accounts themselves.
                </p>
            </div>
            <ConfirmationDialog
                open={!!pendingAction}
                onOpenChange={(open) => {
                    if (!open && !isRunning) setPendingAction(null)
                }}
                title={pendingAction?.title || 'Confirm destructive action'}
                description={pendingAction?.description || ''}
                confirmText={pendingAction?.confirmText || 'Confirm'}
                cancelText="Keep Data"
                isDestructive
                isLoading={isRunning}
                onConfirm={confirmDangerAction}
            />
            <Dialog open={purgePreview !== null} onOpenChange={(open) => { if (!open && !purgeRunning) setPurgePreview(null) }}>
                <DialogContent className="sm:max-w-lg">
                    <DialogHeader>
                        <DialogTitle className="flex items-center gap-2">
                            <AlertTriangle className="w-5 h-5 text-destructive" />
                            Review Autopilot purge
                        </DialogTitle>
                    </DialogHeader>
                    <p className="text-sm leading-relaxed text-foreground/70">
                        Choose rules to delete from this workspace on this server. The list includes paused rules and rules saved on other devices. To stop automatic changes temporarily, use Stop Autopilot in Settings.
                    </p>
                    <div className="flex flex-wrap items-center gap-2">
                        <Button size="sm" variant="outline" onClick={() => setPurgeSelected(new Set((purgePreview?.rules || []).map(rule => rule.id)))}>Select all</Button>
                        <Button size="sm" variant="ghost" onClick={() => setPurgeSelected(new Set())}>Clear</Button>
                        {purgeSummary && (
                            <span className="text-xs text-muted-foreground">
                                {purgeSummary.selected} selected · {purgeSummary.paused} paused · {purgeSummary.serverOnly} server-only
                            </span>
                        )}
                    </div>
                    <div className="max-h-[45vh] overflow-y-auto rounded-xl border border-border/50">
                        {(purgePreview?.rules || []).map((rule, index) => {
                            const accountId = rule.accountId || null
                            const previousAccountId = index > 0 ? ((purgePreview?.rules || [])[index - 1]?.accountId || null) : undefined
                            return (
                                <div key={rule.id}>
                                    {accountId !== previousAccountId && (
                                        <button
                                            type="button"
                                            onClick={() => togglePurgeAccount(accountId)}
                                            className="flex w-full items-center justify-between gap-2 border-b border-border/30 surface-well px-3 py-1.5 text-left text-[11px] font-semibold uppercase tracking-wide text-muted-foreground hover:bg-muted/50"
                                        >
                                            <span className="truncate">{accountId || 'Unassigned account'}</span>
                                            <span className="shrink-0 font-normal normal-case">select account</span>
                                        </button>
                                    )}
                                    <label className="flex cursor-pointer items-center gap-2.5 px-3 py-2 text-sm hover:bg-muted/20">
                                        <input
                                            type="checkbox"
                                            checked={purgeSelected.has(rule.id)}
                                            onChange={() => togglePurgeRule(rule.id)}
                                            className="h-4 w-4 shrink-0 accent-destructive"
                                        />
                                        <span className="min-w-0 flex-1 truncate">{rule.name || rule.id}</span>
                                        {rule.paused && <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">Paused</span>}
                                        {rule.serverOnly && <span className="shrink-0 rounded-full bg-warning/15 px-2 py-0.5 text-[10px] font-medium text-warning">Server only</span>}
                                    </label>
                                </div>
                            )
                        })}
                    </div>
                    <div className="flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:justify-end">
                        <Button variant="ghost" onClick={() => setPurgePreview(null)} disabled={purgeRunning}>Keep Data</Button>
                        <Button variant="destructive" onClick={() => { void confirmPurge() }} disabled={purgeRunning || (purgeSummary?.selected || 0) === 0}>
                            {purgeRunning ? 'Purging…' : `Purge ${purgeSummary?.selected || 0}`}
                        </Button>
                    </div>
                </DialogContent>
            </Dialog>
            <Dialog open={resetRemoteFailed} onOpenChange={(open) => { if (!open) setResetRemoteFailed(false) }}>
                <DialogContent className="sm:max-w-md">
                    <DialogHeader>
                        <DialogTitle className="flex items-center gap-2">
                            <AlertTriangle className="w-5 h-5 text-warning" />
                            Cloud delete failed
                        </DialogTitle>
                    </DialogHeader>
                    <p className="text-sm text-foreground/70 leading-relaxed">
                        The sync account could not be deleted from the server. Your cloud data and Autopilot rules stay on the server.
                    </p>
                    <div className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-end gap-2 pt-2 [&_button]:rounded-full [&_button]:px-4">
                        <Button variant="ghost" onClick={() => setResetRemoteFailed(false)}>Not now</Button>
                        <Button variant="outline" onClick={handleWipeLocalOnly}>Wipe this device only</Button>
                        <Button onClick={handleRetryResetAll}>Retry</Button>
                    </div>
                </DialogContent>
            </Dialog>
        </>
    )
}
