import { useCallback, useId, useRef, useState, useSyncExternalStore } from 'react'
import { toast } from '@/hooks/use-toast'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { getServerAddonReview, ReviewInitialSyncFailedError, ReviewInitialSyncIncompleteError, ReviewSyncBusyError, subscribeServerAddonReviews } from '@/lib/canonical-review'

type Review = NonNullable<ReturnType<typeof getServerAddonReview>>
const NO_SELECTION: ReadonlySet<number> = new Set()

export function ServerAddonReview({ accountId }: { accountId: string }) {
    const review = useSyncExternalStore(subscribeServerAddonReviews, () => getServerAddonReview(accountId))
    const [openFor, setOpenFor] = useState<Review | null>(null)
    const [selection, setSelection] = useState<{ review: Review; indexes: ReadonlySet<number> } | null>(null)
    const [failure, setFailure] = useState<{ review: Review; message: string } | null>(null)
    const [removing, setRemoving] = useState<Review | null>(null)
    const [busy, setBusy] = useState(false)
    const inFlight = useRef(false)
    const currentAccount = useRef(accountId)
    currentAccount.current = accountId
    const ids = useId()

    const open = !!review && openFor === review
    const selected = review && selection?.review === review ? selection.indexes : NO_SELECTION
    const error = review && failure?.review === review ? failure.message : null

    const toggle = useCallback((index: number) => {
        if (!review) return
        setRemoving(null)
        setSelection(previous => {
            const indexes = new Set(previous?.review === review ? previous.indexes : [])
            if (indexes.has(index)) indexes.delete(index)
            else indexes.add(index)
            return { review, indexes }
        })
        setFailure(null)
    }, [review])

    const submit = useCallback(async () => {
        if (!review || inFlight.current) return
        if (selected.size === 0 && removing !== review) {
            setRemoving(review)
            return
        }
        inFlight.current = true
        setBusy(true)
        setFailure(null)
        const target = accountId
        try {
            const { resolveServerAddonReview } = await import('@/store/account/accountCanonical')
            await resolveServerAddonReview(target, review, [...selected].sort((a, b) => a - b))
            if (currentAccount.current === target) setOpenFor(null)
        } catch (cause) {
            if (currentAccount.current !== target) return
            const pending = getServerAddonReview(target)
            if (pending === review) {
                const message = cause instanceof ReviewSyncBusyError || cause instanceof ReviewInitialSyncIncompleteError
                    || cause instanceof ReviewInitialSyncFailedError
                    ? cause.message : 'Could not verify this list. Please try again.'
                setFailure({ review, message })
            }
            else if (pending) toast({ title: 'The saved list changed. Review it again.' })
            else toast({ title: 'Sync incomplete', description: 'Check the addon list and refresh this account.', variant: 'destructive' })
        } finally {
            inFlight.current = false
            setBusy(false)
        }
    }, [accountId, review, selected, removing])

    if (!review) return null

    const count = review.names.length
    return (
        <>
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/40 surface-well px-3 py-1.5 text-xs text-muted-foreground" data-testid="server-addon-review-notice">
                <span>
                    {count === 1 ? '1 addon from your account needs review.' : `${count} addons from your account need review.`}
                </span>
                <Button
                    size="sm"
                    variant="ghost"
                    className="h-6 px-2 text-xs text-muted-foreground hover:text-foreground"
                    onClick={() => { setRemoving(null); setOpenFor(review) }}
                >
                    Review
                </Button>
            </div>

            <Dialog open={open} onOpenChange={next => { if (!next && !busy) setOpenFor(null) }}>
                <DialogContent className="max-h-[85dvh] max-w-md overflow-y-auto">
                    <DialogHeader>
                        <DialogTitle>Review addons from your account</DialogTitle>
                        <DialogDescription>
                            Select the addons to keep. Unchecked addons will be removed from this account.{' '}
                            {review.id
                                ? 'Refresh, automatic updates and Autopilot switches will resume after you save.'
                                : 'This device could not confirm the hold with the server. Saving will try again.'}
                        </DialogDescription>
                    </DialogHeader>

                    <div className="min-h-0 space-y-1 overflow-y-auto rounded-xl border border-border/40 surface-well p-2" role="group" aria-label="Addons to keep">
                        {review.names.map((name, index) => {
                            const id = `${ids}-${index}`
                            return (
                                <div key={index} className="flex items-center gap-3 rounded-lg px-2 py-2 hover:bg-muted/40">
                                    <Checkbox id={id} checked={selected.has(index)} onCheckedChange={() => toggle(index)} disabled={busy} />
                                    <Label htmlFor={id} className="min-w-0 flex-1 cursor-pointer truncate text-sm font-normal text-foreground">
                                        {name}
                                    </Label>
                                </div>
                            )
                        })}
                    </div>

                    <p className="text-xs leading-relaxed text-muted-foreground">
                        {selected.size === 0
                            ? removing === review ? 'Remove all listed addons from this account?' : 'Leave all unchecked to remove the listed addons.'
                            : `${selected.size} of ${count} selected. ${count - selected.size} will be removed from this account.`}
                    </p>
                    {error && <p role="alert" className="text-xs text-destructive">{error}</p>}

                    <DialogFooter>
                        <Button variant="subtle" onClick={() => setOpenFor(null)} disabled={busy}>
                            Cancel
                        </Button>
                        <Button onClick={submit} disabled={busy} variant={selected.size ? 'default' : 'destructive'}>
                            {busy ? 'Saving…' : selected.size ? 'Save selection' : removing === review ? 'Confirm removal' : 'Remove all listed'}
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </>
    )
}
