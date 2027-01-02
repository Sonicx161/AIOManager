// The only 1 Hz subtree of a live activity card: the bar and the remaining-time
// badge own the interpolation, so a tick never re-renders the card around them.
import { memo } from 'react'
import { Progress } from '@/components/ui/progress'
import { useInterpolatedProgress } from '@/hooks/useInterpolatedProgress'
import { progressPercent, TICKS_PER_MILLISECOND, type ProgressSample } from '@/lib/jellyfin/progress-interpolation'
import { cn } from '@/lib/utils'

interface LiveProgressProps {
    sample: ProgressSample | null
    /** Item runtime in Jellyfin ticks; 0 means unknown. */
    runtimeTicks: number
    /** Percent from the last server snapshot, used before the first tick or without a runtime. */
    fallbackPercent: number
    className?: string
}

export const LiveProgressBar = memo(function LiveProgressBar({ sample, runtimeTicks, fallbackPercent }: LiveProgressProps) {
    const { positionTicks, ref } = useInterpolatedProgress(sample)
    const percent = sample && runtimeTicks > 0 ? progressPercent(positionTicks, runtimeTicks) : fallbackPercent
    if (!(percent > 0)) return null
    return (
        <div ref={ref} className="absolute bottom-0 left-0 right-0 h-1 bg-black/40">
            <div className="h-full bg-primary transition-[transform,opacity,box-shadow] duration-500" style={{ width: `${percent}%` }} />
        </div>
    )
})

export const LiveProgressBadge = memo(function LiveProgressBadge({ sample, runtimeTicks, fallbackPercent, className }: LiveProgressProps) {
    const { positionTicks, ref } = useInterpolatedProgress(sample)
    const percent = sample && runtimeTicks > 0 ? progressPercent(positionTicks, runtimeTicks) : fallbackPercent
    const badgePct = runtimeTicks > 0 || percent > 0 ? Math.min(99, Math.round(percent)) : undefined
    const remainingMinutes = runtimeTicks > 0 ? Math.max(0, Math.round((runtimeTicks - positionTicks) / TICKS_PER_MILLISECOND / 60000)) : 0
    if (badgePct === undefined) return null
    return (
        <div ref={ref} className={cn('flex min-w-0 flex-1 items-center gap-2', className)}>
            <Progress value={badgePct} aria-label="Watch progress" className="surface-well h-[5px] min-w-0 flex-1" />
            <span className="shrink-0 text-xs font-bold text-foreground tabular-nums">
                {badgePct}%{percent > 0 && remainingMinutes > 0 && ` · ${remainingMinutes}m`}
            </span>
        </div>
    )
})
