import { useCallback, useEffect, useMemo, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { toast } from '@/hooks/use-toast'
import { useAccountStore } from '@/store/accountStore'
import { readNuvioProfiles, NUVIO_HOME_COLLECTIONS_LWW_COPY, type NuvioProfileRow } from '@/lib/nuvio-data'
import {
    validateTransferFile, previewProfileTransfer, importProfileTransfer, exportNuvioProfile,
    copyProfileSectionsWithinLogin, transferFilename, TRANSFER_MAX_BYTES, TRANSFER_SECTION_KEYS,
    type TransferFile, type TransferPreview, type TransferSectionKey, type TransferImportResult,
} from '@/lib/nuvio-profile-transfer'
import type { Connection } from '@/types/connection'

const SECTION_LABELS: Record<TransferSectionKey, string> = {
    profile: 'Profile details',
    addons: 'Addons',
    plugins: 'Plugins',
    home: 'Home catalog settings',
    collections: 'Collections',
    profileSettings: 'App settings',
}
const SECRET_WARNING = 'This file contains your addon and plugin manifest URLs, which can contain embedded configuration tokens or credentials. Credential-like settings keys are stripped and no Nuvio password, email, or PIN is included, but the URLs themselves can still carry secrets. Handle this file like a private backup and store it somewhere safe.'

interface Props {
    open: boolean
    onOpenChange: (open: boolean) => void
    accountId: string
    connection: Connection
}

type Panel = 'file' | 'same' | 'export'

function nuvioConnectionOf(accountId: string, accounts: ReturnType<typeof useAccountStore.getState>['accounts']): Connection | undefined {
    const account = accounts.find(a => a.id === accountId)
    return (account?.connections || []).find(c => c.enabled && c.platform === 'nuvio')
}

export function NuvioProfileTransferDialog({ open, onOpenChange, accountId, connection }: Props) {
    const accounts = useAccountStore(s => s.accounts)
    const [panel, setPanel] = useState<Panel>('file')
    const [targetAccountId, setTargetAccountId] = useState(accountId)
    const [targetIndex, setTargetIndex] = useState('')
    const [sourceIndex, setSourceIndex] = useState('')
    const [targetProfiles, setTargetProfiles] = useState<NuvioProfileRow[]>([])
    const [sourceProfiles, setSourceProfiles] = useState<NuvioProfileRow[]>([])
    const [fileState, setFileState] = useState<{ file: TransferFile; strippedKeys: number; strippedFields: number } | null>(null)
    const [fileError, setFileError] = useState<string | null>(null)
    const [include, setInclude] = useState<Record<TransferSectionKey, boolean>>({
        profile: true, addons: true, plugins: true, home: true, collections: true, profileSettings: true,
    })
    const [mode, setMode] = useState<'merge' | 'replace'>('merge')
    const [preview, setPreview] = useState<TransferPreview | null>(null)
    const [previewError, setPreviewError] = useState<string | null>(null)
    const [previewLoading, setPreviewLoading] = useState(false)
    const [busy, setBusy] = useState(false)
    const [outcomes, setOutcomes] = useState<string[]>([])

    useEffect(() => { if (open) { setTargetAccountId(accountId); setOutcomes([]) } }, [open, accountId])

    const targetAccountOptions = useMemo(() => accounts.filter(a => (a.connections || []).some(c => c.enabled && c.platform === 'nuvio')), [accounts])
    const targetConnection = useMemo(
        () => nuvioConnectionOf(panel === 'same' ? accountId : targetAccountId, accounts) || (targetAccountId === accountId ? connection : undefined),
        [accounts, targetAccountId, accountId, connection, panel],
    )
    const effectiveTargetAccountId = panel === 'same' ? accountId : targetAccountId

    const includedKeys = useMemo(() => TRANSFER_SECTION_KEYS.filter(k => include[k]), [include])
    const fileSectionsPresent = useMemo(() => fileState
        ? TRANSFER_SECTION_KEYS.filter(k => fileState.file.sections[k] !== undefined)
        : TRANSFER_SECTION_KEYS, [fileState])

    // Fresh rosters for target + source pickers.
    useEffect(() => {
        if (!open) return
        let cancelled = false
        if (panel !== 'export' && targetConnection) {
            void readNuvioProfiles(effectiveTargetAccountId, targetConnection, { fresh: true })
                .then(rows => { if (!cancelled) setTargetProfiles(rows) })
                .catch(() => { if (!cancelled) setTargetProfiles([]) })
        }
        if (panel !== 'file') {
            void readNuvioProfiles(accountId, connection, { fresh: true })
                .then(rows => { if (!cancelled) setSourceProfiles(rows) })
                .catch(() => { if (!cancelled) setSourceProfiles([]) })
        }
        return () => { cancelled = true }
    }, [open, panel, effectiveTargetAccountId, targetConnection, accountId, connection])

    useEffect(() => {
        if (!open) return
        setTargetIndex('')
    }, [open, panel, effectiveTargetAccountId])

    const readTransferFile = async (file: File) => {
        setFileError(null)
        setFileState(null)
        setPreview(null)
        if (file.size > TRANSFER_MAX_BYTES) { setFileError('This transfer file is too large (over 5 MiB).'); return }
        try {
            const text = await file.text()
            const validated = validateTransferFile(text)
            setFileState(validated)
            const present = new Set(TRANSFER_SECTION_KEYS.filter(k => validated.file.sections[k] !== undefined))
            setInclude({
                profile: present.has('profile'), addons: present.has('addons'), plugins: present.has('plugins'),
                home: present.has('home'), collections: present.has('collections'), profileSettings: present.has('profileSettings'),
            })
        } catch (e) {
            setFileError(e instanceof Error ? e.message : 'This file could not be read.')
        }
    }

    // Preview (never import blind).
    useEffect(() => {
        if (!open || panel === 'export') return
        const targetNum = Number(targetIndex)
        if (!targetConnection || !Number.isSafeInteger(targetNum) || targetNum <= 0 || includedKeys.length === 0) {
            setPreview(null); setPreviewError(null); return
        }
        if (panel === 'file' && !fileState) { setPreview(null); return }
        if (panel === 'same') {
            const sourceNum = Number(sourceIndex)
            if (!Number.isSafeInteger(sourceNum) || sourceNum <= 0 || sourceNum === targetNum) { setPreview(null); setPreviewError(null); return }
        }
        let cancelled = false
        setPreviewLoading(true)
        setPreviewError(null)
        const run = async () => {
            if (panel === 'file' && fileState) {
                return previewProfileTransfer({ file: fileState.file, targetAccountId: effectiveTargetAccountId, targetConnection, targetIndex: targetNum, mode, include: includedKeys })
            }
            const exported = await exportNuvioProfile({ accountId, connection, sourceIndex: Number(sourceIndex), include: includedKeys })
            return previewProfileTransfer({ file: exported.file, targetAccountId: effectiveTargetAccountId, targetConnection, targetIndex: targetNum, mode, include: includedKeys })
        }
        void run()
            .then(p => { if (!cancelled) setPreview(p) })
            .catch(e => { if (!cancelled) { setPreview(null); setPreviewError(e instanceof Error ? e.message : 'Could not load the preview.') } })
            .finally(() => { if (!cancelled) setPreviewLoading(false) })
        return () => { cancelled = true }
    }, [open, panel, fileState, targetConnection, effectiveTargetAccountId, targetIndex, sourceIndex, accountId, connection, mode, includedKeys])

    const replaceDisabled = useMemo(() => {
        if (!preview) return false
        return TRANSFER_SECTION_KEYS.some(key => include[key] && preview.sections[key]?.sourceCount === 0)
    }, [preview, include])

    useEffect(() => { if (replaceDisabled && mode === 'replace') setMode('merge') }, [replaceDisabled, mode])

    const formatOutcome = useCallback((result: TransferImportResult) => {
        const label: Record<TransferSectionKey, string> = SECTION_LABELS
        const lines: string[] = []
        for (const key of TRANSFER_SECTION_KEYS) {
            const outcome = result[key]
            if (!outcome) continue
            const skipNote = outcome.skippedPlatforms?.length
                ? `Skipped platforms: ${outcome.skippedPlatforms.join(', ')}. `
                : ''
            const reasonNote = outcome.reason ? `${outcome.reason}. ` : ''
            if (outcome.status === 'done') lines.push(`${label[key]}: done${outcome.added !== undefined ? ` (+${outcome.added} added · ${outcome.kept ?? 0} kept${outcome.removed !== undefined ? ` · ${outcome.removed} removed` : ''})` : ''}${outcome.platforms?.length ? ` (${outcome.platforms.join(', ')})` : ''}${skipNote || reasonNote ? ` ${skipNote}${reasonNote}`.trimEnd() : ''}`)
            else if (outcome.status === 'unchanged') lines.push(`${label[key]}: unchanged (already up to date)${skipNote || reasonNote ? ` ${skipNote}${reasonNote}`.trimEnd() : ''}`)
            else lines.push(`${label[key]}: ${outcome.reason || outcome.status}${outcome.skippedPlatforms?.length ? ` (skipped platforms: ${outcome.skippedPlatforms.join(', ')})` : ''}`)
        }
        return lines
    }, [])

    const doExport = async () => {
        const sourceNum = Number(sourceIndex)
        if (!Number.isSafeInteger(sourceNum) || sourceNum <= 0 || includedKeys.length === 0) return
        setBusy(true)
        try {
            const { file, strippedKeys, skippedSections, skippedPlatforms } = await exportNuvioProfile({ accountId, connection, sourceIndex: sourceNum, include: includedKeys })
            const sourceRow = sourceProfiles.find(p => p.profile_index === sourceNum)
            const name = sourceRow?.name || file.source?.profile_name || 'profile'
            const blob = new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' })
            const url = URL.createObjectURL(blob)
            const a = document.createElement('a')
            a.href = url
            a.download = transferFilename(name)
            a.click()
            URL.revokeObjectURL(url)
            const skippedNote = [...skippedSections, ...skippedPlatforms].length > 0
                ? ` Skipped (unsupported on this server): ${[...skippedSections, ...skippedPlatforms].join(', ')}.`
                : ''
            setOutcomes([`Exported ${Object.keys(file.sections).length} section(s) for ${name}.${strippedKeys ? ` ${strippedKeys} credential-like key(s) stripped.` : ''}${skippedNote}`])
            toast({ title: `Exported ${name}`, description: SECRET_WARNING })
        } catch (e) {
            toast({ title: 'Export failed', description: e instanceof Error ? e.message : 'Try again.', variant: 'destructive' })
        } finally { setBusy(false) }
    }

    const doImport = async () => {
        if (!targetConnection || busy || previewLoading || previewError || !preview) return
        const targetNum = Number(targetIndex)
        if (!Number.isSafeInteger(targetNum) || targetNum <= 0) return
        setBusy(true)
        try {
            let result: TransferImportResult
            if (panel === 'file') {
                if (!fileState) return
                result = await importProfileTransfer({ file: fileState.file, targetAccountId: effectiveTargetAccountId, targetConnection, targetIndex: targetNum, mode, include: includedKeys, expectedTargetFingerprint: preview.targetFingerprint })
            } else {
                const sourceNum = Number(sourceIndex)
                if (!Number.isSafeInteger(sourceNum) || sourceNum <= 0 || sourceNum === targetNum) return
                result = await copyProfileSectionsWithinLogin({ accountId, connection, sourceIndex: sourceNum, targetIndex: targetNum, mode, include: includedKeys, expectedTargetFingerprint: preview.targetFingerprint })
            }
            const lines = formatOutcome(result)
            setOutcomes(lines)
            const doneCount = TRANSFER_SECTION_KEYS.filter(k => result[k]?.status === 'done').length
            const targetRow = targetProfiles.find(p => p.profile_index === targetNum)
            toast({
                title: doneCount ? `Transferred to ${targetRow?.name || `profile ${targetNum}`}` : 'Nothing transferred',
                description: lines.join(' '),
                variant: doneCount ? undefined : 'destructive',
            })
        } catch (e) {
            toast({ title: 'Transfer failed', description: e instanceof Error ? e.message : 'Try again.', variant: 'destructive' })
        } finally { setBusy(false) }
    }

    const confirmDisabled = panel === 'export'
        ? busy || !sourceIndex || includedKeys.length === 0
        : busy || previewLoading || !!previewError || !preview || !targetConnection || !targetIndex || (panel === 'file' && !fileState) || (panel === 'same' && (!sourceIndex || sourceIndex === targetIndex))

    const selectClass = 'h-8 w-full min-w-0 rounded-lg px-2 text-xs sm:w-auto sm:min-w-[160px]'

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="max-h-[90vh] w-full min-w-0 max-w-[100vw] overflow-x-hidden overflow-y-auto sm:max-w-[640px]">
                <DialogHeader>
                    <DialogTitle>Nuvio profile transfer</DialogTitle>
                    <DialogDescription>
                        Export or import a Nuvio profile, or copy sections between profiles. PINs are not transferred.
                        {' '}{NUVIO_HOME_COLLECTIONS_LWW_COPY}
                    </DialogDescription>
                </DialogHeader>

                <div className="grid min-w-0 grid-cols-3 gap-1.5 rounded-2xl bg-muted/40 p-1" role="tablist" aria-label="Transfer source">
                    {([['file', 'Import file'], ['same', 'Copy profile'], ['export', 'Export']] as Array<[Panel, string]>).map(([key, label]) => (
                        <Button key={key} size="sm" variant={panel === key ? 'default' : 'ghost'} className="h-8 min-w-0 whitespace-nowrap px-2 text-xs" onClick={() => { setPanel(key); setOutcomes([]); setPreview(null); setPreviewError(null) }}>
                            {label}
                        </Button>
                    ))}
                </div>

                {(panel === 'file' || panel === 'export') && (
                    <p className="rounded-xl bg-warning/10 border border-warning/20 px-3 py-2 text-xs text-warning" role="note">{SECRET_WARNING}</p>
                )}

                {panel === 'file' && (
                    <div className="space-y-2">
                        <label className="text-xs text-muted-foreground" htmlFor="nuvio-transfer-file">Transfer file</label>
                        <input
                            id="nuvio-transfer-file" type="file" accept="application/json,.json" className="block text-xs"
                            onChange={e => { const f = e.target.files?.[0]; if (f) void readTransferFile(f) }}
                        />
                        {fileError && <p className="text-xs text-destructive" role="alert">{fileError}</p>}
                        {fileState && (
                            <p className="text-xs text-muted-foreground">
                                Sections in file: {fileSectionsPresent.map(k => SECTION_LABELS[k]).join(', ')}.
                                {fileState.strippedKeys > 0 && ` ${fileState.strippedKeys} credential-like key(s) stripped.`}
                                {fileState.strippedFields > 0 && ` ${fileState.strippedFields} non-transferable field(s) ignored.`}
                            </p>
                        )}
                    </div>
                )}

                {panel !== 'export' && (
                    <div className="grid min-w-0 w-full grid-cols-1 gap-3 sm:flex sm:flex-wrap sm:items-end">
                        {panel === 'file' && (
                            <label className="flex min-w-0 flex-col gap-1 text-xs text-muted-foreground">Target account
                                <Select value={targetAccountId} onValueChange={setTargetAccountId}>
                                    <SelectTrigger className={selectClass} aria-label="Target account">
                                        <SelectValue placeholder="Target account" />
                                    </SelectTrigger>
                                    <SelectContent>
                                        {targetAccountOptions.map(a => <SelectItem key={a.id} value={a.id}>{a.name}</SelectItem>)}
                                    </SelectContent>
                                </Select>
                            </label>
                        )}
                        <label className="flex min-w-0 flex-col gap-1 text-xs text-muted-foreground">Target profile
                            <Select value={targetIndex} onValueChange={setTargetIndex}>
                                <SelectTrigger className={selectClass} aria-label="Target profile">
                                    <SelectValue placeholder="Choose profile…" />
                                </SelectTrigger>
                                <SelectContent>
                                    {targetProfiles.map(p => <SelectItem key={p.id} value={String(p.profile_index)}>{p.name} (profile {p.profile_index})</SelectItem>)}
                                </SelectContent>
                            </Select>
                        </label>
                        {panel === 'same' && (
                            <label className="flex min-w-0 flex-col gap-1 text-xs text-muted-foreground">Source profile
                                <Select value={sourceIndex} onValueChange={setSourceIndex}>
                                    <SelectTrigger className={selectClass} aria-label="Source profile">
                                        <SelectValue placeholder="Choose profile…" />
                                    </SelectTrigger>
                                    <SelectContent>
                                        {sourceProfiles.map(p => <SelectItem key={p.id} value={String(p.profile_index)}>{p.name} (profile {p.profile_index})</SelectItem>)}
                                    </SelectContent>
                                </Select>
                            </label>
                        )}
                    </div>
                )}

                {panel === 'export' && (
                    <label className="flex min-w-0 flex-col gap-1 text-xs text-muted-foreground">Profile to export
                        <Select value={sourceIndex} onValueChange={setSourceIndex}>
                            <SelectTrigger className={selectClass} aria-label="Profile to export">
                                <SelectValue placeholder="Choose profile…" />
                            </SelectTrigger>
                            <SelectContent>
                                {sourceProfiles.map(p => <SelectItem key={p.id} value={String(p.profile_index)}>{p.name} (profile {p.profile_index})</SelectItem>)}
                            </SelectContent>
                        </Select>
                    </label>
                )}

                <fieldset className="space-y-1">
                    <legend className="text-xs font-medium">Sections</legend>
                    {TRANSFER_SECTION_KEYS.map(key => {
                        const notInFile = panel === 'file' && fileState && !fileSectionsPresent.includes(key)
                        return (
                            <label key={key} className="flex items-center gap-2 text-xs">
                                <input type="checkbox" checked={!!include[key]} disabled={!!notInFile}
                                    onChange={e => setInclude(prev => ({ ...prev, [key]: e.target.checked }))} />
                                {SECTION_LABELS[key]}
                                {key === 'profile' && <span className="text-muted-foreground">(PINs are not transferred)</span>}
                                {notInFile && <span className="text-muted-foreground">not in file</span>}
                            </label>
                        )
                    })}
                </fieldset>

                {panel !== 'export' && (
                    <>
                        <fieldset className="space-y-1">
                            <legend className="text-xs font-medium">Mode</legend>
                            <label className="flex items-center gap-2 text-xs">
                                <input type="radio" name="nuvio-transfer-mode" checked={mode === 'merge'} onChange={() => setMode('merge')} />
                                Merge - keeps this profile&apos;s existing rows and settings; adds what&apos;s missing
                            </label>
                            <label className="flex items-center gap-2 text-xs">
                                <input type="radio" name="nuvio-transfer-mode" checked={mode === 'replace'} disabled={replaceDisabled} onChange={() => setMode('replace')} />
                                Replace - overwrites with the source (disabled when a checked section&apos;s source is empty)
                            </label>
                        </fieldset>

                        {previewLoading && <p className="flex items-center gap-2 text-xs text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" />Loading preview…</p>}
                        {previewError && <p className="text-xs text-destructive" role="alert">{previewError}</p>}
                        {preview && !previewLoading && (
                            <ul className="space-y-1 text-xs text-muted-foreground" aria-label="Transfer preview">
                                {TRANSFER_SECTION_KEYS.filter(k => include[k]).map(key => {
                                    const p = preview.sections[key]
                                    if (!p) return null
                                    if (p.skipped) return <li key={key}>{SECTION_LABELS[key]}: skipped ({p.skipped})</li>
                                    return (
                                        <li key={key}>
                                            {SECTION_LABELS[key]}: {p.platforms?.length ? `${p.platforms.join(', ')} · ` : ''}
                                            {p.added !== undefined ? `+${p.added} added · ${p.kept ?? 0} kept` : 'ready'}
                                            {p.sourceCount !== undefined ? ` · source ${p.sourceCount}` : ''}
                                        </li>
                                    )
                                })}
                            </ul>
                        )}
                    </>
                )}

                {outcomes.length > 0 && (
                    <ul className="space-y-1 text-xs" aria-label="Transfer outcomes">
                        {outcomes.map((line, i) => <li key={i}>{line}</li>)}
                    </ul>
                )}

                <DialogFooter>
                    <Button variant="outline" size="sm" className="text-xs" onClick={() => onOpenChange(false)} disabled={busy}>Cancel</Button>
                    {panel === 'export' ? (
                        <Button size="sm" className="text-xs" onClick={() => void doExport()} disabled={confirmDisabled}>
                            {busy ? 'Exporting…' : 'Export'}
                        </Button>
                    ) : (
                        <Button size="sm" className="text-xs" onClick={() => void doImport()} disabled={confirmDisabled}>
                            {busy ? 'Transferring…' : 'Confirm transfer'}
                        </Button>
                    )}
                </DialogFooter>
            </DialogContent>
        </Dialog>
    )
}
