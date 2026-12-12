import { Play } from 'lucide-react'
import { Tooltip } from '@/components/ui/tooltip'
import { RelativeTime } from '@/components/ui/relative-time'
import { AccountMediaPlayback, AccountWatchingNow } from './AccountMedia'
import { activityNowStatus } from '@/lib/jellyfin/now-status'
import type { MediaPlayback } from '@/lib/jellyfin/activity'
import { useEffect, useState } from 'react'
import { isUnresolvedActivityName } from '@/lib/activity-metadata-overlay'
import { fetchKitsuMeta, parseKitsuId, peekKitsuMeta } from '@/lib/kitsu-meta'
import type { ActivityItem } from '@/types/activity'

interface AccountLastWatchedProps {
    lastWatched: ActivityItem | null
    watchingNow: ActivityItem | null
    mediaPlayback: MediaPlayback | null
}

// Fetch only the visible Kitsu row. A changing account or episode must never
// display a late response for a different anime.
function useKitsuTitle(item: ActivityItem | null) {
    const id = item && isUnresolvedActivityName(item.name)
        ? parseKitsuId(item.itemId) ?? parseKitsuId(item.uniqueItemId) ?? parseKitsuId(item.name)
        : null
    const [resolved, setResolved] = useState<{ id: string, name: string } | null>(null)
    const cached = id ? peekKitsuMeta(id) : undefined
    useEffect(() => {
        if (!id || cached !== undefined) return
        let active = true
        void fetchKitsuMeta(id).then(meta => {
            if (active && meta?.name) setResolved({ id, name: meta.name })
        })
        return () => { active = false }
    }, [id, cached])
    return cached?.name ?? (id && resolved?.id === id ? resolved.name : item?.name)
}

export function AccountLastWatched({ lastWatched, watchingNow, mediaPlayback }: AccountLastWatchedProps) {
    const displayedActivity = mediaPlayback || !lastWatched ? null : watchingNow ?? lastWatched
    const displayedActivityName = useKitsuTitle(displayedActivity)

    if (mediaPlayback) {
        return (
            <div className="min-w-0 flex-[1_1_8.5rem]">
                <AccountMediaPlayback playback={mediaPlayback} />
            </div>
        )
    }
    if (!lastWatched) return null

    return (
        <div className="min-w-0 flex-[1_1_8.5rem]">
            {watchingNow ? (
                <AccountWatchingNow name={displayedActivityName ?? watchingNow.name} status={activityNowStatus(watchingNow) ?? 'playing'} />
            ) : (
                <div className="flex min-h-5 min-w-0 items-center gap-1.5 text-xs">
                    <Play className="h-3.5 w-3.5 shrink-0 text-muted-foreground/65" aria-hidden="true" />
                    <Tooltip content={displayedActivityName ?? lastWatched.name} side="top">
                        <span className="truncate font-medium text-foreground/80">{displayedActivityName ?? lastWatched.name}</span>
                    </Tooltip>
                    <RelativeTime timestamp={lastWatched.timestamp} className="ml-0.5 shrink-0 text-[11px] text-muted-foreground" />
                </div>
            )}
        </div>
    )
}
