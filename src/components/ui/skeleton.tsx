import { cn } from '@/lib/utils'

function Skeleton({
    className,
    ...props
}: React.HTMLAttributes<HTMLDivElement>) {
    return (
        <div
            data-theme-part="skeleton"
            className={cn(
                'animate-pulse rounded-md bg-muted/60',
                className
            )}
            {...props}
        />
    )
}

function StatCardSkeleton() {
    return (
        <div data-theme-part="card" className="rounded-lg border bg-card p-4 space-y-3">
            <Skeleton className="h-3 w-24" />
            <Skeleton className="h-8 w-32" />
            <Skeleton className="h-3 w-20" />
        </div>
    )
}

function ActivityItemSkeleton() {
    return (
        <div data-theme-part="card" className="flex items-center gap-4 rounded-lg border bg-card p-3">
            <Skeleton className="h-16 w-12 rounded-md flex-shrink-0" />
            <div className="space-y-2 flex-1 min-w-0">
                <Skeleton className="h-4 w-3/4" />
                <Skeleton className="h-3 w-1/2" />
                <Skeleton className="h-3 w-1/3" />
            </div>
            <Skeleton className="h-8 w-16 rounded-md flex-shrink-0" />
        </div>
    )
}

export {
    Skeleton,
    StatCardSkeleton,
    ActivityItemSkeleton,
}
