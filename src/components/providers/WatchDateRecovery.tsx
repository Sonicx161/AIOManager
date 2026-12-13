import { useEffect, useMemo, useRef, useState } from 'react'
import { CalendarClock, CheckCircle2, FileJson, Link2, RotateCcw, ShieldCheck, Square } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { EmptyState } from '@/components/common/EmptyState'
import { AccountAvatar } from '@/components/common/AccountSwitcher'
import { useAccountStore } from '@/store/accountStore'
import { useAuthStore } from '@/store/authStore'
import { useUIStore } from '@/store/uiStore'
import { maskEmailLevel, maskNameLevel, maskProfileLevel } from '@/lib/utils'
import { migrationSourceLabel, watchMigrationSources } from '@/lib/watch-state/sources'
import { subscribeWorkspaceChanges } from '@/lib/workspace-persistence'
import { migrationErrorMessage } from '@/lib/watch-state/error-messages'
import { watchConnectionLabel } from './watch-migration-labels'
import { PlatformLogo } from './ConnectionPrimitives'
import type { Connection } from '@/types/connection'
import type { WatchDatePreview } from '@/lib/watch-state/recover-watch-dates'

const PAGE_SIZE = 50
const MAX_REPORT_BYTES = 20 * 1024 * 1024

interface Props {
    accountId: string
    connection: Connection
}

function LocalDate({ value }: { value: number | null }) {
    if (value === null) return <>No saved date</>
    const date = new Date(value)
    if (!Number.isFinite(date.getTime())) return <>No saved date</>
    return <time dateTime={date.toISOString()}>{date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</time>
}

export function WatchDateRecovery({ accountId, connection }: Props) {
    const accounts = useAccountStore(state => state.accounts)
    const encryptionKey = useAuthStore(state => state.encryptionKey)
    const privacy = useUIStore(state => state.isPrivacyModeEnabled)
    const nameLevel = useUIStore(state => state.privacyLevelNames)
    const emailLevel = useUIStore(state => state.privacyLevelEmail)
    const profileLevel = useUIStore(state => state.privacyLevelProfiles)
    const [sourceKind, setSourceKind] = useState<'connection' | 'report'>('connection')
    const [sourceAccountId, setSourceAccountId] = useState(accountId)
    const [sourceId, setSourceId] = useState('')
    const [report, setReport] = useState<unknown>(null)
    const [reportName, setReportName] = useState('')
    const [reportError, setReportError] = useState('')
    const [preview, setPreview] = useState<WatchDatePreview | null>(null)
    const [selected, setSelected] = useState<Set<string>>(new Set())
    const [busy, setBusy] = useState<'preview' | 'save' | 'reset' | null>(null)
    const [progress, setProgress] = useState('')
    const [error, setError] = useState('')
    const [saved, setSaved] = useState(false)
    const [resetRevision, setResetRevision] = useState<string>()
    const [page, setPage] = useState(0)
    const request = useRef<AbortController | null>(null)
    const fileRead = useRef(0)
    const heading = useRef<HTMLHeadingElement>(null)
    const sourceAccount = accounts.find(account => account.id === sourceAccountId)
    const sources = useMemo(() => sourceAccount ? watchMigrationSources(sourceAccount).filter(item => item.id !== connection.id || sourceAccount.id !== accountId) : [], [sourceAccount, accountId, connection.id])
    const selectedSource = sources.find(source => source.id === sourceId)
    const displayName = (value: string) => value.includes('@') ? maskEmailLevel(value, privacy ? emailLevel : 0) : maskNameLevel(value, privacy ? nameLevel : 0)
    const identifier = (value: string) => maskProfileLevel(value, privacy ? profileLevel : 0)
    const destination = accounts.find(account => account.id === accountId)
    const latestConnection = destination?.connections?.find(item => item.id === connection.id)
    const destinationLabel = watchConnectionLabel(latestConnection || connection, destination?.connections || [], destination, displayName, identifier)
    const correctionCount = latestConnection?.watchDateCorrections?.items?.length ?? 0
    const sourceInput = sourceKind === 'connection'
        ? (selectedSource && sourceId ? { accountId: sourceAccountId, connectionId: sourceId } : null)
        : (report !== null ? { report } : null)
    const pageCount = preview ? Math.max(1, Math.ceil(preview.rows.length / PAGE_SIZE)) : 1
    const shownPage = Math.min(page, pageCount - 1)
    const visibleRows = preview ? preview.rows.slice(shownPage * PAGE_SIZE, (shownPage + 1) * PAGE_SIZE) : []
    const allSelected = !!preview && preview.rows.length > 0 && selected.size === preview.rows.length

    useEffect(() => {
        heading.current?.focus({ preventScroll: true })
    }, [])

    useEffect(() => {
        const initialKey = useAuthStore.getState().encryptionKey
        const stop = () => { fileRead.current++; request.current?.abort() }
        const invalidate = () => {
            stop()
            setReport(null)
            setReportName('')
            setPreview(null)
            setResetRevision(undefined)
            setSelected(new Set())
            setProgress('')
            setError('The workspace, vault or connection changed. Preview again.')
        }
        const check = () => {
            const account = useAccountStore.getState().accounts.find(item => item.id === accountId)
            const active = account?.connections?.some(item => item.id === connection.id && item.enabled && item.generation === connection.generation)
            const auth = useAuthStore.getState()
            if (auth.isLocked || auth.encryptionKey !== initialKey || !active) invalidate()
        }
        const workspaceUnsubscribe = subscribeWorkspaceChanges(invalidate)
        const accountsUnsubscribe = useAccountStore.subscribe(check)
        const authUnsubscribe = useAuthStore.subscribe(check)
        window.addEventListener('pagehide', stop)
        return () => {
            stop()
            workspaceUnsubscribe()
            accountsUnsubscribe()
            authUnsubscribe()
            window.removeEventListener('pagehide', stop)
        }
    }, [accountId, connection.id, connection.generation])

    const chooseSourceKind = (kind: 'connection' | 'report') => {
        fileRead.current++
        setSourceKind(kind)
        setPreview(null)
        setSelected(new Set())
        setPage(0)
        setSaved(false)
        setError('')
        setProgress('')
        setReportError('')
    }

    const readReport = async (file: File | undefined) => {
        if (!file) return
        const read = ++fileRead.current
        setReport(null)
        setReportName('')
        setReportError('')
        setPreview(null)
        setSelected(new Set())
        setSaved(false)
        setError('')
        setProgress('')
        if (file.size > MAX_REPORT_BYTES) {
            setReportError('That file is larger than 20 MiB. Choose the original AIOManager import report.')
            return
        }
        try {
            const parsed: unknown = JSON.parse(await file.text())
            if (read !== fileRead.current) return
            if (!parsed || typeof parsed !== 'object' || !('version' in parsed) || parsed.version !== 1 || !('rows' in parsed) || !Array.isArray(parsed.rows)) throw new Error('invalid report')
            setReport(parsed)
            setReportName(file.name)
        } catch {
            if (read !== fileRead.current) return
            setReportError('That file is not a valid AIOManager import report. Choose the JSON report exported from an import.')
        }
    }

    const runPreview = async () => {
        if (request.current || !encryptionKey || !sourceInput) return
        const controller = new AbortController()
        request.current = controller
        setPreview(null)
        setSelected(new Set())
        setBusy('preview')
        setError('')
        setSaved(false)
        setProgress('Reading saved watch history…')
        try {
            const { previewWatchDates } = await import('@/lib/watch-state/recover-watch-dates')
            const result = await previewWatchDates({ accountId, connectionId: connection.id, source: sourceInput, signal: controller.signal })
            controller.signal.throwIfAborted()
            setPreview(result)
            setSelected(new Set())
            setPage(0)
            setProgress(result.rows.length ? `${result.rows.length.toLocaleString()} ${result.rows.length === 1 ? 'date is' : 'dates are'} ready to review.` : '')
        } catch (cause) {
            if (controller.signal.aborted) setProgress('Recovery stopped. Preview again when ready.')
            else {
                setProgress('')
                setError(migrationErrorMessage(cause, 'Could not read these watch dates. Check the source and try again.'))
            }
        } finally {
            controller.abort()
            if (request.current === controller) request.current = null
            setBusy(null)
        }
    }

    const save = async () => {
        if (!preview || !selected.size || request.current) return
        const ids = [...selected]
        const controller = new AbortController()
        request.current = controller
        setBusy('save')
        setError('')
        setProgress(`Saving ${ids.length.toLocaleString()} corrections to AIOManager watch history…`)
        try {
            await preview.save(ids, controller.signal)
            controller.signal.throwIfAborted()
            setSaved(true)
            setPreview(null)
            setSelected(new Set())
            setPage(0)
            setProgress('')
        } catch (cause) {
            if (controller.signal.aborted) setProgress('Saving stopped. Preview again before saving more corrections.')
            else {
                setProgress('')
                setError(migrationErrorMessage(cause, 'Could not save these corrections. Preview again and retry.'))
            }
        } finally {
            controller.abort()
            if (request.current === controller) request.current = null
            setBusy(null)
        }
    }

    const resetAll = async () => {
        if (request.current) return
        const controller = new AbortController()
        request.current = controller
        setBusy('reset')
        setError('')
        setProgress('Resetting saved date corrections…')
        try {
            const { resetWatchDates } = await import('@/lib/watch-state/recover-watch-dates')
            await resetWatchDates(accountId, connection.id, controller.signal, resetRevision)
            controller.signal.throwIfAborted()
            setResetRevision(undefined)
            setSaved(false)
            setPreview(null)
            setSelected(new Set())
            setPage(0)
            setProgress('All saved date corrections for this connection were reset. Remote watch history was not changed.')
        } catch (cause) {
            if (controller.signal.aborted) setProgress('Reset stopped.')
            else {
                setProgress('')
                setError(migrationErrorMessage(cause, 'Could not reset these corrections. Try again.'))
            }
        } finally {
            controller.abort()
            if (request.current === controller) request.current = null
            setBusy(null)
        }
    }

    const toggle = (id: string, value: boolean | 'indeterminate') => {
        setSelected(previous => {
            const next = new Set(previous)
            if (value === true) next.add(id)
            else next.delete(id)
            return next
        })
    }

    return <div className="space-y-4">
        <h3 ref={heading} tabIndex={-1} className="flex items-center gap-2 text-base font-semibold outline-none"><CalendarClock aria-hidden="true" className="h-4 w-4 text-primary" /><span className="min-w-0 break-words">{destination && displayName(destination.name)} · {destinationLabel}</span></h3>
        <p className="max-w-prose text-xs leading-relaxed text-muted-foreground">Choose the original connection or the report you exported after importing. Review each match before saving. Titles without a reliable original date are skipped.</p>
        {correctionCount > 0 && <p className="flex items-start gap-2 text-xs text-muted-foreground"><ShieldCheck aria-hidden="true" className="h-4 w-4 shrink-0" />{correctionCount.toLocaleString()} {correctionCount === 1 ? 'correction is' : 'corrections are'} already saved for this connection.</p>}

        <div data-theme-part="panel" className="space-y-3 rounded-2xl border border-border/40 bg-card p-4 shadow-sm">
            <div role="group" aria-label="Where to read the original dates from" className="flex flex-wrap gap-2">
                <Button size="sm" variant={sourceKind === 'connection' ? 'subtle' : 'ghost'} aria-pressed={sourceKind === 'connection'} disabled={!!busy} onClick={() => chooseSourceKind('connection')}><Link2 aria-hidden="true" />Original connection</Button>
                <Button size="sm" variant={sourceKind === 'report' ? 'subtle' : 'ghost'} aria-pressed={sourceKind === 'report'} disabled={!!busy} onClick={() => chooseSourceKind('report')}><FileJson aria-hidden="true" />Import report</Button>
            </div>
            {sourceKind === 'connection' ? <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-2">
                    <Label htmlFor="date-recovery-account">Source account</Label>
                    <Select value={sourceAccountId} onValueChange={value => { setSourceAccountId(value); setSourceId(''); setPreview(null); setSelected(new Set()) }} disabled={!!busy}>
                        <SelectTrigger id="date-recovery-account"><SelectValue placeholder="Choose an account" /></SelectTrigger>
                        <SelectContent>{accounts.map(account => <SelectItem key={account.id} value={account.id} textValue={displayName(account.name)} className="py-2">
                            <span className="flex min-w-0 items-center gap-2"><AccountAvatar account={account} /><span className="truncate">{displayName(account.name)}</span></span>
                        </SelectItem>)}</SelectContent>
                    </Select>
                </div>
                <div className="space-y-2">
                    <Label htmlFor="date-recovery-connection">Source connection</Label>
                    <Select value={sourceId} onValueChange={value => { setSourceId(value); setPreview(null); setSelected(new Set()) }} disabled={!!busy || !sources.length}>
                        <SelectTrigger id="date-recovery-connection"><SelectValue placeholder={sources.length ? 'Choose a connection' : 'No enabled source connections'} /></SelectTrigger>
                        <SelectContent>{sources.map(source => {
                            const label = watchConnectionLabel(source, sources, sourceAccount, displayName, identifier)
                            return <SelectItem key={source.id} value={source.id} textValue={label} className="py-2">
                                <span className="flex min-w-0 items-center gap-2" title={label}><span aria-hidden="true"><PlatformLogo platform={source.platform} isHydra={source.connectionType === 'hydra-outbound'} className="h-6 w-6 shrink-0" /></span><span className="min-w-0 truncate">{label}</span></span>
                            </SelectItem>
                        })}</SelectContent>
                    </Select>
                </div>
            </div> : <div className="space-y-2">
                <Label htmlFor="date-recovery-report">AIOManager import report (JSON, max 20 MiB)</Label>
                <Input id="date-recovery-report" type="file" accept="application/json,.json" disabled={!!busy} aria-describedby="date-recovery-report-help" onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; void readReport(file) }} />
                <p id="date-recovery-report-help" className="text-xs leading-relaxed text-muted-foreground">Choose the report exported from the import that saved these titles. It stays on this device.</p>
                {reportName && <p className="break-all text-xs text-muted-foreground">{privacy ? 'Report selected' : reportName}</p>}
                {reportError && <p role="alert" className="text-xs text-destructive">{reportError}</p>}
            </div>}
            <div className="flex flex-wrap items-center gap-2">
                <Button onClick={() => void runPreview()} disabled={!sourceInput || !encryptionKey || !!busy}>Preview dates</Button>
                {busy && <Button variant="outline" onClick={() => request.current?.abort()}><Square aria-hidden="true" />Stop</Button>}
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">{sourceKind === 'connection' ? (selectedSource ? `Dates are read from ${migrationSourceLabel(selectedSource, displayName)}. The original connection must still be available.` : 'Choose the original source connection.') : 'The exported result report is required when the original connection is no longer available.'}</p>
        </div>

        {preview && <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-2 text-xs">
                <Button size="sm" variant="subtle" disabled={!!busy || allSelected || !preview.rows.length} onClick={() => setSelected(new Set(preview.rows.map(row => row.id)))}>Select all {preview.rows.length.toLocaleString()}</Button>
                <Button size="sm" variant="ghost" disabled={!!busy || !selected.size} onClick={() => setSelected(new Set())}>Clear</Button>
                <span className="text-muted-foreground">{selected.size.toLocaleString()} selected</span>
            </div>
            {visibleRows.length ? <ul aria-label="Exact date corrections" className="space-y-2">{visibleRows.map(row => <li key={row.id} data-theme-part="card" className="space-y-2 rounded-2xl border border-border/40 bg-card/50 p-3 shadow-sm">
                <div className="flex items-start gap-3">
                    <Checkbox className="mt-2" checked={selected.has(row.id)} disabled={!!busy} onCheckedChange={value => toggle(row.id, value)} aria-label={`Save date correction for ${row.title}`} />
                    <div className="min-w-0 flex-1 space-y-2">
                        <p className="break-words text-sm font-semibold">{row.title}</p>
                        <dl className="grid gap-2 text-xs leading-relaxed text-muted-foreground sm:grid-cols-2">
                            <div className="rounded-lg bg-muted/30 px-2.5 py-2"><dt className="font-medium text-foreground">Saved date</dt><dd><LocalDate value={row.before} /></dd></div>
                            <div className="rounded-lg bg-muted/30 px-2.5 py-2"><dt className="font-medium text-foreground">Corrected date</dt><dd><LocalDate value={row.after} /></dd></div>
                        </dl>
                    </div>
                </div>
            </li>)}</ul> : <EmptyState title="No exact corrections" description="No new matches were found. A title needs an original date and either a missing date, a bulk import timestamp or a matching import report." />}
            {pageCount > 1 && <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground"><Button size="sm" variant="outline" disabled={shownPage === 0} onClick={() => setPage(shownPage - 1)}>Previous</Button><span>Page {shownPage + 1} of {pageCount}</span><Button size="sm" variant="outline" disabled={shownPage + 1 === pageCount} onClick={() => setPage(shownPage + 1)}>Next</Button></div>}
            <div className="flex flex-wrap items-center gap-2">
                <Button onClick={() => void save()} disabled={!selected.size || !!busy}>Save {selected.size.toLocaleString()} {selected.size === 1 ? 'correction' : 'corrections'}</Button>
                <Button variant="ghost" disabled={!!busy} onClick={() => { setPreview(null); setSelected(new Set()) }}>Cancel preview</Button>
            </div>
        </div>}

        {saved && !preview && <p role="status" className="flex items-start gap-2 text-xs text-muted-foreground"><CheckCircle2 aria-hidden="true" className="h-4 w-4 shrink-0 text-primary" />Saved to AIOManager watch history. The remote server was not changed.</p>}
        <div aria-live="polite" className="text-sm text-muted-foreground">{progress}</div>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}

        <div className="space-y-2 border-t border-border/40 pt-3">
            <p className="flex items-start gap-2 text-xs leading-relaxed text-muted-foreground"><ShieldCheck aria-hidden="true" className="h-4 w-4 shrink-0" />Corrections sync with your AIOManager workspace. Your media server and linked trackers keep their own dates.</p>
            {resetRevision && resetRevision === latestConnection?.watchDateCorrections?.revision ? <div role="alertdialog" aria-labelledby="date-recovery-reset-title" aria-describedby="date-recovery-reset-description" className="space-y-2 rounded-2xl border border-destructive/40 bg-destructive/5 p-3">
                <p id="date-recovery-reset-title" className="text-sm font-semibold">Reset all date corrections for this connection?</p>
                <p id="date-recovery-reset-description" className="text-xs leading-relaxed text-muted-foreground">This removes {correctionCount.toLocaleString()} saved {correctionCount === 1 ? 'correction' : 'corrections'} from AIOManager watch history. Remote watch history is not changed. You can recover dates again from the original connection or report.</p>
                <div className="flex flex-wrap gap-2">
                    <Button variant="destructive" size="sm" disabled={!!busy} onClick={() => void resetAll()}>Reset corrections</Button>
                    <Button variant="ghost" size="sm" disabled={!!busy} onClick={() => setResetRevision(undefined)}>Keep corrections</Button>
                </div>
            </div> : <Button variant="outline" size="sm" disabled={!!busy || !correctionCount} onClick={() => setResetRevision(latestConnection?.watchDateCorrections?.revision)}><RotateCcw aria-hidden="true" />Reset all corrections{correctionCount > 0 ? ` (${correctionCount.toLocaleString()})` : ''}</Button>}
        </div>
    </div>
}
