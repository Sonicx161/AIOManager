import { XCircle, AlertCircle, LoaderCircle, CheckCircle2 } from 'lucide-react'
import { Progress } from '@/components/ui/progress'
import { cn } from '@/lib/utils'
import { clampProgressPercent, formatProgressCount, resolveOperationPercent } from '@/lib/operation-progress-format'

export type OperationStatus = 'idle' | 'running' | 'cancelling' | 'complete' | 'cancelled' | 'error'

interface OperationProgressProps {
    status: OperationStatus
    current?: number
    total?: number
    /** Explicit bar/readout percent (0..100, clamped); overrides the current/total ratio when supplied. */
    percent?: number
    /** Work of unknown length: no fake percent or fraction, indeterminate rail instead. */
    indeterminate?: boolean
    label?: string
    detail?: string
    variant?: 'card' | 'bare'
    className?: string
}

export function OperationProgress({
    status,
    current,
    total,
    percent: percentProp,
    indeterminate = false,
    label,
    detail,
    variant = 'card',
    className,
}: OperationProgressProps) {
    if (status === 'idle') return null

    const isRunning = status === 'running' || status === 'cancelling'
    const hasTotal = typeof total === 'number' && Number.isFinite(total) && total > 0
    const isIndeterminate = indeterminate || !hasTotal
    const percent = isIndeterminate ? clampProgressPercent(percentProp) : resolveOperationPercent(current, total, percentProp)
    const hasPercent = !indeterminate && (hasTotal || (typeof percentProp === 'number' && Number.isFinite(percentProp)))
    const currentLabel = formatProgressCount(current)
    const totalLabel = formatProgressCount(total)
    const defaultLabel = isRunning
        ? 'Working...'
        : status === 'complete'
            ? 'Complete'
            : status === 'error'
                ? 'Failed'
                : 'Cancelled'

    const pillText = status === 'cancelling'
        ? 'Cancelling'
        : status === 'complete'
            ? 'Done'
            : status === 'error'
                ? 'Failed'
                : status === 'cancelled'
                    ? 'Cancelled'
                    : label?.toLowerCase().includes('sync') ? 'Syncing' : 'Working'

    const pillIcon = isRunning
        ? <LoaderCircle className="h-3 w-3 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
        : status === 'complete'
            ? <CheckCircle2 className="h-3 w-3 shrink-0" aria-hidden="true" />
            : status === 'error'
                ? <AlertCircle className="h-3 w-3 shrink-0" aria-hidden="true" />
                : <XCircle className="h-3 w-3 shrink-0" aria-hidden="true" />

    // A detail that merely restates the fraction adds noise next to the pill.
    const showDetail = !!detail && detail !== label && !(hasTotal && detail.startsWith(`${currentLabel} of ${totalLabel}`))

    const inner = (
        <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-3">
                <span className={cn(
                    'inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[10px] font-bold uppercase tracking-[0.08em]',
                    status === 'complete' && 'bg-success/15 text-success',
                    status === 'error' && 'bg-destructive/15 text-destructive',
                    status === 'cancelled' && 'bg-muted text-muted-foreground',
                    isRunning && 'bg-primary/15 text-primary',
                )}>
                    {pillIcon}
                    {pillText}
                </span>
                {hasPercent && (
                    <span className="shrink-0 text-[13px] font-bold tabular-nums">{percent}%</span>
                )}
            </div>
            <div className="flex items-baseline justify-between gap-3">
                <span className="min-w-0 truncate text-[13px] font-semibold">{label ?? defaultLabel}</span>
                {hasTotal && !indeterminate ? (
                    <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{currentLabel} / {totalLabel}</span>
                ) : showDetail ? (
                    <span className="min-w-0 truncate text-xs text-muted-foreground">{detail}</span>
                ) : null}
            </div>
            {hasTotal && !indeterminate && showDetail && (
                <div className="truncate text-xs text-muted-foreground">{detail}</div>
            )}
        </div>
    )

    const barLabel = label || defaultLabel
    const barClass = cn(
        'h-1.5',
        status === 'error' && '[&>*]:bg-destructive',
        status === 'complete' && '[&>*]:bg-success',
    )
    const bar = !indeterminate && (hasTotal || hasPercent)
        ? <Progress value={percent} shimmer={isRunning} aria-label={barLabel} className={barClass} />
        : isRunning
            ? <Progress indeterminate aria-label={barLabel} className="h-1.5" />
            : status === 'cancelled'
                ? <Progress value={0} aria-label={barLabel} className={barClass} />
                : <Progress value={100} aria-label={barLabel} className={barClass} />

    if (variant === 'bare') {
        return (
            <div role="status" aria-live="polite" aria-atomic="true" className={cn('space-y-2', className)}>
                {inner}
                {bar}
            </div>
        )
    }

    return (
        <div role="status" aria-live="polite" aria-atomic="true" data-theme-part="panel" className={cn(
            'rounded-2xl border border-border/50 bg-card/95 px-3.5 py-3 space-y-2.5 shadow-[inset_0_1px_0_hsl(var(--foreground)/0.06),0_1px_2px_hsl(var(--foreground)/0.05)]',
            status === 'error' && 'border-destructive/35',
            status === 'complete' && 'border-success/30',
            className,
        )}>
            {inner}
            {bar}
        </div>
    )
}
