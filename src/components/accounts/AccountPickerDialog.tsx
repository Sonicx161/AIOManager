import { AccountAvatar } from '@/components/accounts/AccountAvatar'
import { Button, type ButtonProps } from '@/components/ui/button'
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog'
import { Checkbox } from '@/components/ui/checkbox'
import { Label } from '@/components/ui/label'
import { ScrollArea } from '@/components/ui/scroll-area'
import { useAccountStore, getAccountEmail } from '@/store/accountStore'
import { accountMatchesQuery } from '@/lib/account-compat'
import { useUIStore } from '@/store/uiStore'
import { maskNameLevel, maskEmailLevel } from '@/lib/utils'
import { User, Search, X, Loader2 } from 'lucide-react'
import { Fragment, useCallback, useEffect, useRef, useState, useMemo } from 'react'
import type { ReactNode } from 'react'
import { Input } from '@/components/ui/input'
import { useToast } from '@/hooks/use-toast'
import { toggleSetValue } from '@/lib/set-utils'
import { defaultRangeExtractor, useVirtualizer, type Range } from '@tanstack/react-virtual'
import type { Account } from '@/types/account'

// Above this many matching accounts the row list is windowed: only rows near
// the scroll position mount, so opening the dialog and toggling a checkbox stop
// scaling with the account count. Searching and Select All still scan the full
// filtered list, which stays cheap string and Set work at workspace sizes. At
// or below it the list renders exactly as before. Selection state and Select
// All always operate on the full filtered list.
const WINDOWED_ROW_THRESHOLD = 40
const ROW_ESTIMATE_PX = 52
const ROW_GAP_PX = 4

interface AccountPickerDialogProps {
    open: boolean
    onOpenChange: (open: boolean) => void
    title: string
    description: string
    onConfirm: (accountIds: string[]) => Promise<void>
    confirmLabel?: string
    confirmPendingLabel?: string
    confirmVariant?: ButtonProps['variant']
    renderPreview?: (accountIds: string[]) => ReactNode
    // Accounts never offered as targets, e.g. the source of a clone or move.
    excludeAccountIds?: string[]
}

export function AccountPickerDialog({
    open,
    onOpenChange,
    title,
    description,
    onConfirm,
    confirmLabel = 'Confirm',
    confirmPendingLabel,
    confirmVariant = 'default',
    renderPreview,
    excludeAccountIds,
}: AccountPickerDialogProps) {
    const accounts = useAccountStore((state) => state.accounts)
    const isPrivacyModeEnabled = useUIStore(s => s.isPrivacyModeEnabled)
    const privacyLevelNames = useUIStore(s => s.privacyLevelNames)
    const privacyLevelEmail = useUIStore(s => s.privacyLevelEmail)
    const namePrivacy = isPrivacyModeEnabled ? privacyLevelNames : 0
    const emailPrivacy = isPrivacyModeEnabled ? privacyLevelEmail : 0
    const { toast } = useToast()
    const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
    const [searchQuery, setSearchQuery] = useState('')
    const [loading, setLoading] = useState(false)
    const [scrollRoot, setScrollRoot] = useState<HTMLDivElement | null>(null)
    const [focusedRowIndex, setFocusedRowIndex] = useState<number | null>(null)
    const focusRetryRef = useRef<number | null>(null)
    const cancelFocusRetry = useCallback(() => {
        if (focusRetryRef.current != null) {
            cancelAnimationFrame(focusRetryRef.current)
            focusRetryRef.current = null
        }
    }, [])
    const attachScrollRoot = useCallback((node: HTMLDivElement | null) => {
        setScrollRoot(node)
    }, [])

    const resetDialogState = useCallback(() => {
        cancelFocusRetry()
        setSelectedIds(new Set())
        setSearchQuery('')
        setFocusedRowIndex(null)
    }, [cancelFocusRetry])

    useEffect(() => {
        return () => {
            cancelFocusRetry()
        }
    }, [cancelFocusRetry])

    useEffect(() => {
        cancelFocusRetry()
        setFocusedRowIndex(null)
    }, [searchQuery, cancelFocusRetry])

    useEffect(() => {
        if (!open) {
            cancelFocusRetry()
        }
    }, [open, cancelFocusRetry])

    useEffect(() => {
        if (!open) {
            resetDialogState()
        }
    }, [open, resetDialogState])

    const filteredAccounts = useMemo(() => {
        const excluded = new Set(excludeAccountIds ?? [])
        const pool = excluded.size > 0 ? accounts.filter(acc => !excluded.has(acc.id)) : accounts
        if (!searchQuery.trim()) return pool
        return pool.filter(acc => accountMatchesQuery(acc, searchQuery))
    }, [accounts, searchQuery, excludeAccountIds])

    const selectedAccountIds = useMemo(() => Array.from(selectedIds), [selectedIds])

    const useWindowedRows = filteredAccounts.length > WINDOWED_ROW_THRESHOLD

    useEffect(() => {
        if (!useWindowedRows) {
            cancelFocusRetry()
            setFocusedRowIndex(null)
        }
    }, [useWindowedRows, cancelFocusRetry])
    // Keep the focused row mounted even after it scrolls out of the rendered
    // range, so keyboard focus and Space toggling never drop mid-gesture. The
    // focused index is inserted in sorted position, not appended: DOM order
    // must stay logical or Tab from an offscreen focused row jumps past the
    // list to the dialog footer.
    const rangeExtractor = useCallback((range: Range) => {
        const indexes = defaultRangeExtractor(range)
        if (focusedRowIndex == null || focusedRowIndex < 0 || focusedRowIndex >= filteredAccounts.length || indexes.includes(focusedRowIndex)) {
            return indexes
        }
        const insertAt = indexes.findIndex(index => index > focusedRowIndex)
        return insertAt === -1
            ? [...indexes, focusedRowIndex]
            : [...indexes.slice(0, insertAt), focusedRowIndex, ...indexes.slice(insertAt)]
    }, [focusedRowIndex, filteredAccounts.length])
    const virtualizer = useVirtualizer({
        count: filteredAccounts.length,
        getScrollElement: () => scrollRoot?.querySelector<HTMLDivElement>('[data-radix-scroll-area-viewport]') ?? null,
        estimateSize: () => ROW_ESTIMATE_PX,
        gap: ROW_GAP_PX,
        overscan: 5,
        rangeExtractor,
        getItemKey: (index) => filteredAccounts[index]?.id ?? index,
    })

    const toggleAccount = (id: string) => {
        setSelectedIds(prev => toggleSetValue(prev, id))
    }

    const renderAccountRow = (account: Account) => (
        <label
            className="flex items-center gap-3 p-2 hover:bg-muted/50 rounded-md cursor-pointer transition-colors"
        >
            <Checkbox
                checked={selectedIds.has(account.id)}
                onCheckedChange={() => toggleAccount(account.id)}
            />
            <div className="flex items-center gap-2 min-w-0">
                <AccountAvatar account={account} size="sm" />
                <div className="min-w-0">
                    <div className="flex items-center gap-2">
                        <p className="text-sm font-medium truncate">{maskNameLevel(account.name, namePrivacy)}</p>
                    </div>
                    <p className="text-xs text-muted-foreground truncate">{maskEmailLevel(getAccountEmail(account) || '', emailPrivacy)}</p>
                </div>
            </div>
        </label>
    )

    // Logical Tab order through a windowed list: when the next row is not
    // mounted (focused row scrolled offscreen, or tabbing past the overscan
    // edge), scroll it into the rendered range and move focus to it instead
    // of letting Tab land on whatever mounted row or footer control follows
    // the focused row in the DOM. Mounted neighbors keep native Tab behavior.
    const handleWindowedListKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
        if (event.key !== 'Tab') return
        cancelFocusRetry()
        if (focusedRowIndex == null || event.metaKey || event.ctrlKey || event.altKey) return
        const targetIndex = focusedRowIndex + (event.shiftKey ? -1 : 1)
        if (targetIndex < 0 || targetIndex >= filteredAccounts.length) return
        if (virtualizer.getVirtualItems().some(row => row.index === targetIndex)) return
        event.preventDefault()
        const container = event.currentTarget
        virtualizer.scrollToIndex(targetIndex, { align: 'auto' })
        let frames = 0
        const focusTargetRow = () => {
            focusRetryRef.current = null
            if (!container.isConnected) return
            const target = container.querySelector<HTMLElement>(`[data-index="${targetIndex}"] [role="checkbox"]`)
            if (target) {
                if (!container.isConnected) return
                target.focus()
                return
            }
            frames += 1
            if (frames > 90) return
            if (frames % 10 === 0) virtualizer.scrollToIndex(targetIndex, { align: 'auto' })
            focusRetryRef.current = requestAnimationFrame(focusTargetRow)
        }
        focusRetryRef.current = requestAnimationFrame(focusTargetRow)
    }

    const handleSelectAll = () => {
        if (selectedIds.size === filteredAccounts.length) {
            setSelectedIds(new Set())
        } else {
            setSelectedIds(new Set(filteredAccounts.map(a => a.id)))
        }
    }

    const handleOpenChange = (nextOpen: boolean) => {
        if (!nextOpen) {
            resetDialogState()
        }
        onOpenChange(nextOpen)
    }

    const handleConfirm = async () => {
        setLoading(true)
        try {
            await onConfirm(Array.from(selectedIds))
            handleOpenChange(false)
        } catch (error) {
            toast({
                title: `${confirmLabel} failed`,
                description: error instanceof Error ? error.message : 'Unknown error',
                variant: 'destructive',
            })
        } finally {
            setLoading(false)
        }
    }

    return (
        <Dialog open={open} onOpenChange={handleOpenChange}>
            <DialogContent className="sm:max-w-lg">
                <DialogHeader className="pr-12">
                    <DialogTitle>{title}</DialogTitle>
                    <DialogDescription>{description}</DialogDescription>
                </DialogHeader>

                <div className="min-w-0 space-y-4 py-4">
                    <div className="relative">
                        <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                        <Input
                            placeholder="Search accounts..."
                            className="pl-10"
                            value={searchQuery}
                            onChange={(e) => setSearchQuery(e.target.value)}
                        />
                        {searchQuery && (
                            <Button
                                variant="ghost"
                                size="icon"
                                className="absolute right-1 top-1/2 transform -translate-y-1/2 h-7 w-7 flex items-center justify-center"
                                onClick={() => setSearchQuery('')}
                            >
                                <X className="h-4 w-4" />
                            </Button>
                        )}
                    </div>

                    <div className="flex items-center justify-between px-2">
                        <Label className="text-xs font-medium text-muted-foreground">
                            {selectedIds.size} account{selectedIds.size !== 1 ? 's' : ''} selected
                        </Label>
                        <Button variant="link" size="sm" onClick={handleSelectAll} className="h-auto p-0 text-xs">
                            {selectedIds.size === filteredAccounts.length ? 'Deselect All' : 'Select All'}
                        </Button>
                    </div>

                    <ScrollArea ref={attachScrollRoot} data-theme-part="panel" className="h-64 rounded-md border p-2">
                        {useWindowedRows ? (
                            <div className="relative" style={{ height: virtualizer.getTotalSize() }} onKeyDown={handleWindowedListKeyDown}>
                                {virtualizer.getVirtualItems().map((virtualRow) => {
                                    const account = filteredAccounts[virtualRow.index]
                                    if (!account) return null
                                    return (
                                        <div
                                            key={virtualRow.key}
                                            ref={virtualizer.measureElement}
                                            data-index={virtualRow.index}
                                            style={{
                                                position: 'absolute',
                                                top: 0,
                                                left: 0,
                                                width: '100%',
                                                transform: `translateY(${virtualRow.start}px)`,
                                            }}
                                            onFocus={() => setFocusedRowIndex(virtualRow.index)}
                                            onBlur={(event) => {
                                                if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
                                                setFocusedRowIndex(current => current === virtualRow.index ? null : current)
                                            }}
                                        >
                                            {renderAccountRow(account)}
                                        </div>
                                    )
                                })}
                            </div>
                        ) : (
                            <div className="space-y-1">
                                {filteredAccounts.map((account) => (
                                    <Fragment key={account.id}>
                                        {renderAccountRow(account)}
                                    </Fragment>
                                ))}
                                {filteredAccounts.length === 0 && (
                                    <div className="flex flex-col items-center justify-center gap-3 py-10 text-center">
                                        <div className="rounded-full bg-muted/50 p-3 text-muted-foreground">
                                            <User className="h-6 w-6" />
                                        </div>
                                        <p className="text-sm text-muted-foreground">No accounts found</p>
                                    </div>
                                )}
                            </div>
                        )}
                    </ScrollArea>

                    {renderPreview && selectedAccountIds.length > 0 && (
                        <div className="min-w-0">
                            {renderPreview(selectedAccountIds)}
                        </div>
                    )}
                </div>

                <DialogFooter>
                    <Button variant="subtle" onClick={() => handleOpenChange(false)} disabled={loading}>
                        Cancel
                    </Button>
                    <Button variant={confirmVariant} onClick={handleConfirm} disabled={selectedIds.size === 0 || loading} className="gap-2">
                        {loading && <Loader2 className="h-4 w-4 animate-spin" />}
                        {loading ? (confirmPendingLabel ?? confirmLabel) : confirmLabel}
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    )
}
