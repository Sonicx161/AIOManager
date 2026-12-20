import { useState, useCallback, useMemo, useRef } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Checkbox } from '@/components/ui/checkbox'
import { CopyButton } from '@/components/ui/copy-button'
import { ConfirmationDialog } from '@/components/ui/confirmation-dialog'
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from '@/components/ui/select'
import { useToast } from '@/hooks/use-toast'
import { useAccountStore } from '@/store/accountStore'
import {
    createAIOStreamsUser,
    deleteAIOStreamsUser,
    saveAIOStreamsPassword,
    removeAIOStreamsPassword,
    fetchAIOStreamsStatus,
    isAIOStreamsAddon,
    parseAIOStreamsUrl,
    sanitizeAIOStreamsConfigForCreate,
} from '@/lib/aiostreams-utils'
import { cn } from '@/lib/utils'
import {
    Plus, Trash2, Loader2, Check, AlertTriangle,
    UserPlus, Eye, EyeOff, Users,
} from 'lucide-react'
import { mapConcurrent } from '@/lib/concurrency'
import { KNOWN_AIOSTREAMS_INSTANCES, mergeInstanceOptions } from '@/lib/known-instances'
import { useNavigate } from 'react-router-dom'
import { useCredentialSaveQueue } from '@/components/addons/credential-save'
import { normalizeAddonUrl } from '@/lib/addon-url'

interface AIOStreamsActionsTabProps {
    sourceConfig: Record<string, unknown>
    baseUrl: string
    uuid: string
    targetOptions: { baseUrl: string }[]
    accountId: string
    transportUrl: string
    onClose: () => void
}

interface BatchResult {
    accountId: string
    accountName: string
    success: boolean
    uuid?: string
    installUrl?: string
    error?: string
    /** False when the remote user was created but the local vault write failed. */
    credentialSaved?: boolean
    /** Identity of the failed local write, for an in-place retry. */
    credentialKey?: string
}

const AIOSTREAMS_BATCH_CONCURRENCY = 4

export function AIOStreamsActionsTab({ sourceConfig, baseUrl, uuid, targetOptions, accountId, transportUrl, onClose }: AIOStreamsActionsTabProps) {
    const { toast } = useToast()
    const navigate = useNavigate()
    const accounts = useAccountStore(s => s.accounts)
    const installAddonToAccount = useAccountStore(s => s.installAddonToAccount)

    const accountById = useMemo(() => new Map(accounts.map(account => [account.id, account])), [accounts])

    const instanceUrls = useMemo(() => {
        const urls = new Set<string>()
        urls.add(baseUrl)
        targetOptions.forEach(t => urls.add(t.baseUrl))
        return Array.from(urls)
    }, [baseUrl, targetOptions])

    const selectOptions = useMemo(
        () => mergeInstanceOptions(instanceUrls, KNOWN_AIOSTREAMS_INSTANCES),
        [instanceUrls]
    )

    const [createBaseUrl, setCreateBaseUrl] = useState(baseUrl)
    const [customUrl, setCustomUrl] = useState('')
    const [useCustomUrl, setUseCustomUrl] = useState(false)
    const [createPassword, setCreatePassword] = useState('')
    const [showCreatePassword, setShowCreatePassword] = useState(false)
    const [prefillConfig, setPrefillConfig] = useState(true)
    const [creating, setCreating] = useState(false)
    const [createResult, setCreateResult] = useState<{ uuid: string; encryptedPassword: string; baseUrl: string } | null>(null)
    const [createVault, setCreateVault] = useState<{ key: string; saved: boolean } | null>(null)
    const [createError, setCreateError] = useState('')

    const [deletePassword, setDeletePassword] = useState('')
    const [showDeletePassword, setShowDeletePassword] = useState(false)
    const [showDeleteConfirm, setShowDeleteConfirm] = useState(false)
    const [deleting, setDeleting] = useState(false)

    const [addingToAccount, setAddingToAccount] = useState<string | null>(null)
    const [addedAccountIds, setAddedAccountIds] = useState<Set<string>>(new Set())
    const sourceLocationRef = useRef(`${window.location.pathname}${window.location.search}${window.location.hash}`)

    const [batchMode, setBatchMode] = useState(false)
    const [batchSelectedAccounts, setBatchSelectedAccounts] = useState<Set<string>>(new Set())
    const [batchPassword, setBatchPassword] = useState('')
    const [showBatchPassword, setShowBatchPassword] = useState(false)
    const [batchCreating, setBatchCreating] = useState(false)
    const [batchResults, setBatchResults] = useState<BatchResult[]>([])
    const [batchPrefill, setBatchPrefill] = useState(true)
    const [cleanup, setDeleteCleanup] = useState<{ scope: string; vaultKey: string; addonKey: string; vaultLabel: string; addonLabel: string; vaultDone: boolean; addonDone: boolean } | null>(null)

    const activeBaseUrl = useCustomUrl ? customUrl : createBaseUrl
    const {
        attempt: attemptCredentialSave,
        retry: retryCredentialSave,
        clear: clearCredentialSaves,
        pending: pendingCredentialSaves,
        retrying: retryingCredentialSaves,
    } = useCredentialSaveQueue(activeBaseUrl)

    // Deletion belongs to the source setup, independent of the create form.
    const profileId = accountById.get(accountId)?.activeProfileId
    const deleteScope = JSON.stringify([baseUrl, uuid, accountId])
    const deleteCleanup = cleanup?.scope === deleteScope ? cleanup : null
    const { attempt: attemptCleanup, retry: retryCleanup, pending: pendingCleanup, retrying: retryingCleanup } = useCredentialSaveQueue(deleteScope)

    const retryLocalStep = useCallback(async (key: string, isCleanup = false) => {
        const outcome = await (isCleanup ? retryCleanup : retryCredentialSave)(key)
        if (outcome === 'saved') {
            setCreateVault(prev => (prev?.key === key ? { ...prev, saved: true } : prev))
            setBatchResults(prev => prev.map(r => (r.credentialKey === key ? { ...r, credentialSaved: true } : r)))
            setDeleteCleanup(prev => {
                if (!prev) return prev
                if (prev.vaultKey === key) return { ...prev, vaultDone: true }
                if (prev.addonKey === key) return { ...prev, addonDone: true }
                return prev
            })
            toast({ title: 'Retry succeeded', description: 'The local step is now complete.' })
        } else if (outcome === 'failed') {
            toast({ title: 'Retry failed', description: 'The local step is still incomplete. Unlock the vault or sign in again, then retry.', variant: 'destructive' })
        }
    }, [retryCredentialSave, retryCleanup, toast])

    const handleCreate = useCallback(async () => {
        if (creating || !activeBaseUrl || !createPassword.trim()) return
        setCreating(true)
        setCreateError('')
        setCreateResult(null)
        setCreateVault(null)
        setAddedAccountIds(new Set())
        clearCredentialSaves()
        try {
            const password = createPassword.trim()
            try { await fetchAIOStreamsStatus(activeBaseUrl) } catch { throw new Error('Instance unreachable') }
            const config = prefillConfig ? sanitizeAIOStreamsConfigForCreate(sourceConfig) : {}
            const result = await createAIOStreamsUser(activeBaseUrl, password, config)
            const key = `${activeBaseUrl}\u0000${result.uuid}`
            const saveOutcome = await attemptCredentialSave(
                key,
                'Save the AIOStreams password to the vault',
                () => saveAIOStreamsPassword(activeBaseUrl, result.uuid, password),
            )
            setCreateVault({ key, saved: saveOutcome === 'saved' })
            setCreateResult({ ...result, baseUrl: activeBaseUrl })
            toast(saveOutcome === 'saved'
                ? { title: 'User created', description: `UUID: ${result.uuid.slice(0, 8)}…` }
                : { title: 'User created', description: 'The password could not be saved to the vault.', variant: 'destructive' })
        } catch (e: unknown) {
            setCreateError(e instanceof Error ? e.message : 'Failed to create user')
        } finally {
            setCreating(false)
        }
    }, [creating, activeBaseUrl, createPassword, prefillConfig, sourceConfig, attemptCredentialSave, clearCredentialSaves, toast])

    const handleDelete = useCallback(async () => {
        if (deleting || deleteCleanup || !deletePassword.trim()) return
        setDeleting(true)
        setDeleteCleanup(null)
        try {
            await deleteAIOStreamsUser(baseUrl, uuid, deletePassword)
            // The remote user is gone; the confirmation secret is no longer needed.
            setDeletePassword('')
            const vaultKey = 'delete:vault'
            const addonKey = 'delete:addon'
            const vaultLabel = 'Remove the saved password'
            const addonLabel = 'Detach the addon from the original profile'
            const vaultOutcome = await attemptCleanup(
                vaultKey,
                vaultLabel,
                () => removeAIOStreamsPassword(baseUrl, uuid),
            )
            const addonOutcome = await attemptCleanup(
                addonKey,
                addonLabel,
                () => {
                    // Idempotent: a retry after a partial removal must not add a second changelog entry.
                    const account = useAccountStore.getState().accounts.find(a => a.id === accountId)
                    if (account && account.activeProfileId !== profileId) throw new Error('Original profile required')
                    const target = normalizeAddonUrl(transportUrl)
                    if (!account?.addons.some(a => normalizeAddonUrl(a.transportUrl) === target)) return Promise.resolve()
                    return useAccountStore.getState().removeAddonFromAccount(accountId, transportUrl)
                },
            )
            if (vaultOutcome === 'saved' && addonOutcome === 'saved') {
                toast({ title: 'User deleted', description: 'The AIOStreams user, vault entry, and addon have been removed.' })
                onClose()
            } else {
                setDeleteCleanup({
                    scope: deleteScope,
                    vaultKey,
                    addonKey,
                    vaultLabel,
                    addonLabel,
                    vaultDone: vaultOutcome === 'saved',
                    addonDone: addonOutcome === 'saved',
                })
                toast({
                    title: 'User deleted. Cleanup incomplete',
                    description: 'Retry the remaining steps below. This will not delete the user again.',
                    variant: 'destructive',
                })
            }
        } catch {
            toast({
                title: 'Delete failed',
                description: 'The AIOStreams user could not be deleted. Check the password and try again.',
                variant: 'destructive',
            })
        } finally {
            setDeleting(false)
            setShowDeleteConfirm(false)
        }
    }, [deleting, baseUrl, uuid, deletePassword, accountId, transportUrl, deleteCleanup, deleteScope, profileId, attemptCleanup, toast, onClose])

    const handleAddToAccount = useCallback(async (accountId: string) => {
        if (!createResult) return
        setAddingToAccount(accountId)
        const sourceLocation = sourceLocationRef.current
        try {
            const addonUrl = `${createResult.baseUrl}/stremio/${createResult.uuid}/${createResult.encryptedPassword}/manifest.json`
            await installAddonToAccount(accountId, addonUrl)
            if (`${window.location.pathname}${window.location.search}${window.location.hash}` !== sourceLocation) {
                navigate(sourceLocation, { replace: true })
            }
            setAddedAccountIds(prev => new Set(prev).add(accountId))
            const acc = accountById.get(accountId)
            toast({ title: 'Addon installed', description: `Added to ${acc?.name || acc?.email || accountId}` })
        } catch (e: unknown) {
            toast({
                title: 'Install failed',
                description: e instanceof Error ? e.message : 'Unknown error',
                variant: 'destructive',
            })
        } finally {
            setAddingToAccount(null)
        }
    }, [createResult, installAddonToAccount, accountById, toast, navigate])

    const handleBatchCreate = useCallback(async () => {
        if (batchCreating || !activeBaseUrl || !batchPassword.trim() || batchSelectedAccounts.size === 0) return
        setBatchCreating(true)
        setBatchResults([])
        clearCredentialSaves()

        try {
            await fetchAIOStreamsStatus(activeBaseUrl)
        } catch {
            setBatchCreating(false)
            toast({ title: 'Instance unreachable', description: `Could not connect to ${activeBaseUrl}`, variant: 'destructive' })
            return
        }

        const skipped: BatchResult[] = []
        const toCreate: string[] = []

        for (const accountId of batchSelectedAccounts) {
            const acc = accountById.get(accountId)
            const accountName = acc?.name || acc?.email || accountId
            const alreadyHas = (acc?.addons || []).some(a => {
                if (!isAIOStreamsAddon(a)) return false
                const p = parseAIOStreamsUrl(a.transportUrl)
                return p?.baseUrl === activeBaseUrl
            })
            if (alreadyHas) {
                skipped.push({ accountId, accountName, success: false, error: 'Already has addon from this instance' })
            } else {
                toCreate.push(accountId)
            }
        }

        const results: BatchResult[] = [...skipped]
        const password = batchPassword.trim()
        const sourceLocation = sourceLocationRef.current
        const config = batchPrefill ? sanitizeAIOStreamsConfigForCreate(sourceConfig) : {}

        const createdResults = await mapConcurrent(toCreate, AIOSTREAMS_BATCH_CONCURRENCY, async (accountId) => {
            const acc = accountById.get(accountId)
            const accountName = acc?.name || acc?.email || accountId

            try {
                const result = await createAIOStreamsUser(activeBaseUrl, password, JSON.parse(JSON.stringify(config)))
                const credentialKey = `${activeBaseUrl}\u0000${result.uuid}`
                const saveOutcome = await attemptCredentialSave(
                    credentialKey,
                    'Save the AIOStreams password to the vault',
                    () => saveAIOStreamsPassword(activeBaseUrl, result.uuid, password),
                )
                const credentialSaved = saveOutcome === 'saved'

                const addonUrl = `${activeBaseUrl}/stremio/${result.uuid}/${result.encryptedPassword}/manifest.json`
                try {
                    await installAddonToAccount(accountId, addonUrl)
                    if (`${window.location.pathname}${window.location.search}${window.location.hash}` !== sourceLocation) {
                        navigate(sourceLocation, { replace: true })
                    }
                } catch {
                    return {
                        accountId,
                        accountName,
                        success: false,
                        uuid: result.uuid,
                        installUrl: addonUrl,
                        credentialSaved,
                        credentialKey,
                        error: 'User created, but the addon could not be installed.',
                    }
                }

                return { accountId, accountName, success: true, uuid: result.uuid, credentialSaved, credentialKey }
            } catch (e: unknown) {
                return {
                    accountId,
                    accountName,
                    success: false,
                    error: e instanceof Error ? e.message : 'Unknown error',
                }
            }
        })

        results.push(...createdResults)

        setBatchResults(results)
        setBatchCreating(false)

        const successCount = results.filter(r => r.success).length
        const failCount = results.filter(r => !r.success).length
        const skipCount = skipped.length
        const unsavedCount = results.filter(r => r.credentialSaved === false).length
        const unsavedNote = unsavedCount > 0 ? `, ${unsavedCount} password${unsavedCount !== 1 ? 's' : ''} not saved` : ''
        if (failCount === 0 && skipCount === 0 && unsavedCount === 0) {
            toast({ title: 'Batch create complete', description: `${successCount} user${successCount !== 1 ? 's' : ''} created and installed` })
        } else if (skipCount > 0 && failCount === skipCount && unsavedCount === 0) {
            toast({ title: 'Batch create skipped', description: `${skipCount} account${skipCount !== 1 ? 's' : ''} already had this instance`, variant: 'destructive' })
        } else {
            toast({ title: 'Batch create partially complete', description: `${successCount} succeeded, ${failCount} failed${unsavedNote}`, variant: 'destructive' })
        }
    }, [batchCreating, activeBaseUrl, batchPassword, batchSelectedAccounts, batchPrefill, sourceConfig, accountById, installAddonToAccount, toast, navigate, attemptCredentialSave, clearCredentialSaves])

    const toggleBatchAccount = (accountId: string) => {
        setBatchSelectedAccounts(prev => {
            const next = new Set(prev)
            if (next.has(accountId)) next.delete(accountId)
            else next.add(accountId)
            return next
        })
    }

    return (
        <div className="space-y-6">
            <div className="flex items-center gap-2">
                <p className="text-xs font-medium text-muted-foreground uppercase">Advanced user tools</p>
                <button
                    type="button"
                    data-theme-part="button"
                    onClick={() => setBatchMode(!batchMode)}
                    className="text-xs text-primary hover:underline ml-auto"
                >
                    {batchMode ? 'Single user' : 'Batch create'}
                </button>
            </div>

            {!batchMode ? (
                <div className="space-y-4">
                    <div className="space-y-2">
                        <label className="text-xs font-medium text-muted-foreground uppercase">Instance</label>
                        {useCustomUrl ? (
                            <div className="space-y-1.5">
                                <Input
                                    placeholder="https://your-instance.com"
                                    value={customUrl}
                                    onChange={e => setCustomUrl(e.target.value)}
                                    className="bg-background/50 border-muted h-11 font-mono text-sm"
                                />
                                <button type="button" data-theme-part="button" onClick={() => setUseCustomUrl(false)} className="text-xs text-primary hover:underline">
                                    Known instance
                                </button>
                            </div>
                        ) : (
                            <div className="space-y-1.5">
                                <Select value={createBaseUrl} onValueChange={setCreateBaseUrl}>
                                    <SelectTrigger className="h-11 font-mono text-sm">
                                        <SelectValue placeholder="Select instance" />
                                    </SelectTrigger>
                                    <SelectContent>
                                        {selectOptions.map(o => (
                                            <SelectItem key={o.value} value={o.value}>
                                                <span className="font-mono text-xs truncate max-w-[250px]">{o.label}</span>
                                            </SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                                <button type="button" data-theme-part="button" onClick={() => setUseCustomUrl(true)} className="text-xs text-primary hover:underline">
                                    Custom URL…
                                </button>
                            </div>
                        )}
                    </div>

                    <div className="space-y-2">
                        <label className="text-xs font-medium text-muted-foreground uppercase">Password</label>
                        <div className="relative">
                            <Input
                                type={showCreatePassword ? "text" : "password"}
                                placeholder="Password for the new user"
                                value={createPassword}
                                onChange={e => { setCreatePassword(e.target.value); setCreateError('') }}
                                className="bg-background/50 border-muted h-11 font-mono text-sm pr-9"
                                aria-label="New user password"
                            />
                            <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                className="absolute right-1 top-1/2 -translate-y-1/2 h-7 w-7 flex items-center justify-center text-muted-foreground hover:text-foreground"
                                onClick={() => setShowCreatePassword(v => !v)}
                                aria-label={showCreatePassword ? 'Hide password' : 'Show password'}
                            >
                                {showCreatePassword ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                            </Button>
                        </div>
                    </div>

                    <label className="flex items-center gap-2.5 cursor-pointer">
                        <Checkbox checked={prefillConfig} onCheckedChange={(c) => setPrefillConfig(c === true)} />
                        <span className="text-xs">Clone current config without runtime fields</span>
                    </label>

                    {createError && (
                        <div data-theme-tone="status" data-theme-part="panel" className="flex items-center gap-2 text-xs text-destructive bg-destructive/10 border border-destructive/20 rounded-xl px-3 py-2">
                            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                            {createError}
                        </div>
                    )}

                    <Button
                        onClick={handleCreate}
                        disabled={creating || !activeBaseUrl || !createPassword.trim()}
                        className="w-full gap-2 rounded-xl font-semibold text-xs"
                    >
                        {creating ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
                        {creating ? 'Creating…' : 'Create User'}
                    </Button>

                    {createResult && (
                        <div data-theme-tone="status" data-theme-part="panel" className="bg-success/5 border border-success/20 rounded-2xl p-4 space-y-3">
                            <div className="flex items-center gap-2">
                                <Check className="w-4 h-4 text-success" />
                                <p className="text-xs font-bold text-success">User created</p>
                            </div>
                            <div className="space-y-2">
                                <div className="space-y-0.5">
                                    <p className="text-xs font-medium text-muted-foreground uppercase">UUID</p>
                                    <div className="flex items-center gap-1.5">
                                        <p className="text-xs font-mono break-all">{createResult.uuid}</p>
                                        <CopyButton value={createResult.uuid} iconSize={12} variant="ghost" />
                                    </div>
                                </div>
                                <div className="space-y-0.5">
                                    <p className="text-xs font-medium text-muted-foreground uppercase">Encrypted Password</p>
                                    <div className="flex items-start gap-1.5">
                                        <p className="text-xs font-mono break-all flex-1">{createResult.encryptedPassword}</p>
                                        <CopyButton value={createResult.encryptedPassword} iconSize={12} variant="ghost" />
                                    </div>
                                </div>
                            </div>
                            {createVault?.saved === true ? (
                                <p className="text-xs text-muted-foreground flex items-center gap-1">
                                    <Check className="w-3 h-3 text-success" /> Password saved to vault. Treat install URLs as sensitive.
                                </p>
                            ) : (
                                <div role="status" className="flex items-center gap-2 text-xs text-destructive">
                                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                                    <span>User created, but the password was not saved to the vault.</span>
                                    {createVault && pendingCredentialSaves.some(p => p.key === createVault.key) ? (
                                        <button type="button" onClick={() => retryLocalStep(createVault.key)} disabled={retryingCredentialSaves.includes(createVault.key)}
                                            className="ml-auto font-semibold underline disabled:opacity-60">Retry</button>
                                    ) : (
                                        <span>Retry expired. Save the password manually.</span>
                                    )}
                                </div>
                            )}
                            <div className="pt-3 border-t border-success/10 space-y-1.5">
                                <p className="text-xs font-medium text-muted-foreground uppercase">Add to Account</p>
                                {accounts.map(acc => {
                                    const isAdded = addedAccountIds.has(acc.id)
                                    const isAdding = addingToAccount === acc.id
                                    return (
                                        <button
                                            key={acc.id}
                                            type="button"
                                            data-theme-part="button"
                                            onClick={() => !isAdded && !isAdding && handleAddToAccount(acc.id)}
                                            disabled={isAdding || isAdded}
                                            className={cn(
                                                'w-full flex items-center gap-2.5 px-3 py-2 rounded-lg border text-left text-xs transition-colors',
                                                isAdded
                                                    ? 'bg-success/10 border-success/20 text-success'
                                                    : 'border-border/30 hover:bg-muted/20'
                                            )}
                                        >
                                            {isAdded ? <Check className="w-3.5 h-3.5" /> : isAdding ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <UserPlus className="w-3.5 h-3.5 text-muted-foreground" />}
                                            <span className="font-semibold truncate">{acc.name || acc.email || acc.id}</span>
                                            {isAdded && <span className="text-xs ml-auto">Added</span>}
                                        </button>
                                    )
                                })}
                            </div>
                        </div>
                    )}
                </div>
            ) : (
                <div className="space-y-4">
                    <div className="space-y-2">
                        <label className="text-xs font-medium text-muted-foreground uppercase">Instance</label>
                        {useCustomUrl ? (
                            <div className="space-y-1.5">
                                <Input
                                    placeholder="https://your-instance.com"
                                    value={customUrl}
                                    onChange={e => setCustomUrl(e.target.value)}
                                    className="bg-background/50 border-muted h-11 font-mono text-sm"
                                />
                                <button type="button" data-theme-part="button" onClick={() => setUseCustomUrl(false)} className="text-xs text-primary hover:underline">
                                    Known instance
                                </button>
                            </div>
                        ) : (
                            <div className="space-y-1.5">
                                <Select value={createBaseUrl} onValueChange={setCreateBaseUrl}>
                                    <SelectTrigger className="h-11 font-mono text-sm">
                                        <SelectValue placeholder="Select instance" />
                                    </SelectTrigger>
                                    <SelectContent>
                                        {selectOptions.map(o => (
                                            <SelectItem key={o.value} value={o.value}>
                                                <span className="font-mono text-xs truncate max-w-[250px]">{o.label}</span>
                                            </SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                                <button type="button" data-theme-part="button" onClick={() => setUseCustomUrl(true)} className="text-xs text-primary hover:underline">
                                    Custom URL…
                                </button>
                            </div>
                        )}
                    </div>

                    <div className="space-y-2">
                        <label className="text-xs font-medium text-muted-foreground uppercase">Password for all users</label>
                        <div className="relative">
                            <Input
                                type={showBatchPassword ? "text" : "password"}
                                placeholder="Shared password"
                                value={batchPassword}
                                onChange={e => setBatchPassword(e.target.value)}
                                className="bg-background/50 border-muted h-11 font-mono text-sm pr-9"
                                aria-label="Batch user password"
                            />
                            <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                className="absolute right-1 top-1/2 -translate-y-1/2 h-7 w-7 flex items-center justify-center text-muted-foreground hover:text-foreground"
                                onClick={() => setShowBatchPassword(v => !v)}
                                aria-label={showBatchPassword ? 'Hide password' : 'Show password'}
                            >
                                {showBatchPassword ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                            </Button>
                        </div>
                    </div>

                    <label className="flex items-center gap-2.5 cursor-pointer">
                        <Checkbox checked={batchPrefill} onCheckedChange={(c) => setBatchPrefill(c === true)} />
                        <span className="text-xs">Clone current config without runtime fields</span>
                    </label>

                    <div className="space-y-2">
                        <div className="flex items-center justify-between">
                            <label className="text-xs font-medium text-muted-foreground uppercase">
                                Accounts ({batchSelectedAccounts.size} selected)
                            </label>
                            <button
                                type="button"
                                data-theme-part="button"
                                onClick={() => {
                                    setBatchSelectedAccounts(
                                        batchSelectedAccounts.size === accounts.length
                                            ? new Set()
                                            : new Set(accounts.map(a => a.id))
                                    )
                                }}
                                className="text-xs text-primary hover:underline"
                            >
                                {batchSelectedAccounts.size === accounts.length ? 'Deselect all' : 'Select all'}
                            </button>
                        </div>
                        <div className="space-y-1 max-h-40 overflow-y-auto">
                            {accounts.map(acc => {
                                const selected = batchSelectedAccounts.has(acc.id)
                                return (
                                    <button
                                        key={acc.id}
                                        type="button"
                                        role="checkbox"
                                        aria-checked={selected}
                                        data-theme-part="button"
                                        data-state={selected ? 'active' : 'inactive'}
                                        aria-label={`${selected ? 'Deselect' : 'Select'} ${acc.name || acc.email || acc.id}`}
                                        onClick={() => toggleBatchAccount(acc.id)}
                                        className={cn(
                                            'w-full flex items-center gap-2.5 px-3 py-2 rounded-lg border text-left text-xs transition-colors',
                                            selected
                                                ? 'border-primary/30 bg-primary/5'
                                                : 'border-border/30 hover:bg-muted/20'
                                        )}
                                    >
                                        <div data-theme-part="checkbox" className={cn(
                                            'w-4 h-4 rounded border flex items-center justify-center shrink-0',
                                            selected ? 'bg-primary border-primary' : 'border-border/40'
                                        )}>
                                            {selected && <Check className="w-2.5 h-2.5 text-primary-foreground" strokeWidth={3} />}
                                        </div>
                                        <span className="font-semibold truncate">{acc.name || acc.email || acc.id}</span>
                                    </button>
                                )
                            })}
                        </div>
                    </div>

                    {batchResults.length > 0 && (
                        <div className="space-y-1.5">
                            <p className="text-xs font-medium text-muted-foreground uppercase">Results</p>
                            {batchResults.map((r, i) => (
                                <div data-theme-tone="status" key={i} data-theme-part="panel" className={`flex items-center gap-2 px-3 py-2 rounded-lg border text-xs ${
                                    r.success ? 'bg-success/5 border-success/20' : 'bg-destructive/5 border-destructive/20'
                                }`}>
                                    <span className={r.success ? 'text-success' : 'text-destructive'}>
                                        {r.success ? '✓' : '✗'}
                                    </span>
                                    <span className="font-semibold truncate">{r.accountName}</span>
                                    {r.uuid && (
                                        <span className="text-muted-foreground font-mono truncate">{r.uuid.slice(0, 8)}…</span>
                                    )}
                                    {r.credentialSaved === false && (
                                        <span className="flex items-center gap-1 text-warning">
                                            <AlertTriangle className="w-3 h-3" /> Password not saved
                                            {r.credentialKey && pendingCredentialSaves.some(p => p.key === r.credentialKey) ? (
                                                <button type="button" onClick={() => retryLocalStep(r.credentialKey!)} disabled={retryingCredentialSaves.includes(r.credentialKey)}
                                                    className="font-semibold underline disabled:opacity-60">Retry</button>
                                            ) : (
                                                <span>Retry expired. Save the password manually.</span>
                                            )}
                                        </span>
                                    )}
                                    {!r.success && r.error && (
                                        <span className="text-destructive truncate ml-auto">{r.error}</span>
                                    )}
                                    {r.installUrl && (
                                        <CopyButton value={r.installUrl} variant="ghost" aria-label={`Copy install URL for ${r.accountName}`}>
                                            <span className="ml-1 text-xs font-medium">Copy URL</span>
                                        </CopyButton>
                                    )}
                                </div>
                            ))}
                        </div>
                    )}

                    <Button
                        onClick={handleBatchCreate}
                        disabled={batchCreating || !activeBaseUrl || !batchPassword.trim() || batchSelectedAccounts.size === 0}
                        className="w-full gap-2 rounded-xl font-semibold text-xs"
                    >
                        {batchCreating ? <Loader2 className="w-4 h-4 animate-spin" /> : <Users className="w-3.5 h-3.5" />}
                        {batchCreating
                            ? `Creating ${batchSelectedAccounts.size} users…`
                            : `Create and install for ${batchSelectedAccounts.size} account${batchSelectedAccounts.size !== 1 ? 's' : ''}`
                        }
                    </Button>
                </div>
            )}

            <div className="border-t border-border/10 pt-6 space-y-4">
                <p className="text-xs font-medium text-destructive/70 uppercase">Danger Zone</p>

                <div data-theme-tone="status" data-theme-part="panel" className="flex items-start gap-2 text-xs text-destructive/60 bg-destructive/5 border border-destructive/10 rounded-xl px-3 py-2.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                    <p>Permanently deletes <span className="font-mono font-bold">{uuid.slice(0, 8)}…</span> and all configuration.</p>
                </div>

                {deleteCleanup && (
                    <div role="status" data-theme-tone="status" data-theme-part="panel" className="space-y-2 rounded-xl border border-destructive/20 bg-destructive/5 px-3 py-2.5 text-xs">
                        <p className="flex items-center gap-2 font-semibold text-destructive">
                            <AlertTriangle className="w-3.5 h-3.5 shrink-0" /> User deleted. Finish local cleanup:
                        </p>
                        {[
                            { key: deleteCleanup.vaultKey, label: deleteCleanup.vaultLabel, done: deleteCleanup.vaultDone },
                            { key: deleteCleanup.addonKey, label: deleteCleanup.addonLabel, done: deleteCleanup.addonDone },
                        ].filter(step => !step.done).map(step => (
                            <div key={step.key} className="flex items-center gap-2">
                                <span className="min-w-0 flex-1 truncate">{step.label}</span>
                                {pendingCleanup.some(p => p.key === step.key) ? (
                                    <button type="button" onClick={() => retryLocalStep(step.key, true)} disabled={retryingCleanup.includes(step.key)}
                                        className="font-semibold underline disabled:opacity-60">Retry</button>
                                ) : (
                                    <span className="text-muted-foreground">Retry unavailable after the instance changed</span>
                                )}
                            </div>
                        ))}
                        {deleteCleanup.vaultDone && deleteCleanup.addonDone && (
                            <div className="flex items-center gap-2 text-success">
                                <Check className="w-3.5 h-3.5" /> Local cleanup complete.
                                <button type="button" onClick={onClose} className="ml-auto font-semibold underline">Close</button>
                            </div>
                        )}
                    </div>
                )}

                {!deleteCleanup && (<>
                <div className="space-y-2">
                    <label className="text-xs font-medium text-muted-foreground uppercase">Confirm password</label>
                    <div className="relative">
                        <Input
                            type={showDeletePassword ? "text" : "password"}
                                placeholder="Enter password to confirm"
                                value={deletePassword}
                                onChange={e => setDeletePassword(e.target.value)}
                                className="bg-background/50 border-muted h-11 font-mono text-sm pr-9"
                                aria-label="Confirm password for deletion"
                        />
                        <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="absolute right-1 top-1/2 -translate-y-1/2 h-7 w-7 flex items-center justify-center text-muted-foreground hover:text-foreground"
                                onClick={() => setShowDeletePassword(v => !v)}
                                aria-label={showDeletePassword ? 'Hide password' : 'Show password'}
                            >
                                {showDeletePassword ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                        </Button>
                    </div>
                </div>

                <Button
                    onClick={() => setShowDeleteConfirm(true)}
                    disabled={!deletePassword.trim()}
                    variant="destructive"
                    className="w-full gap-2 rounded-xl font-semibold text-xs"
                >
                    <Trash2 className="w-3.5 h-3.5" />
                    Delete User
                </Button>
                </>)}
            </div>

            <ConfirmationDialog
                open={showDeleteConfirm}
                onOpenChange={setShowDeleteConfirm}
                title="Delete this AIOStreams user?"
                description={
                    <span>
                        Permanently delete <span className="font-mono font-bold">{uuid.slice(0, 8)}…</span> from
                        <span className="font-mono"> {baseUrl}</span>?
                    </span>
                }
                confirmText="Delete permanently"
                isDestructive
                isLoading={deleting}
                onConfirm={handleDelete}
            />
        </div>
    )
}
