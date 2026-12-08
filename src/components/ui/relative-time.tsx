import { useRelativeTimeValue } from '@/hooks/use-relative-time'
import { cn } from '@/lib/utils'

interface RelativeTimeProps {
    timestamp: number | Date | null | undefined
    className?: string
}

/** Isolated live `<time>` leaf: only this node re-renders on the smart ticker,
 * so memoized cards keep their identity while the label stays current. */
export function RelativeTime({ timestamp, className }: RelativeTimeProps) {
    const label = useRelativeTimeValue(timestamp)
    return <time className={cn('tabular-nums', className)}>{label}</time>
}
