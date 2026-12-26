import { useEffect, useRef } from 'react'
import { m } from 'framer-motion'
import { Check, PlayCircle, X } from 'lucide-react'
import { createIntentPrefetchScheduler } from '@/lib/idle-route-preload'
import { HOVER_INTENT_DELAY_MS, prefetchActivityDetail } from '@/lib/activity-detail-prefetch'
import { Poster } from '@/components/common/Poster'
import { AccountAvatar } from '@/components/accounts/AccountAvatar'
import { PlatformSourceBadge } from '@/components/activity/PlatformSourceBadge'
import { episodeIsShowNumber } from '@/lib/episode-resolution'
import { cn } from '@/lib/utils'
import type { ActivityItem } from '@/types/activity'
import type { Account } from '@/types/account'

interface UpNextCardProps {
    item: ActivityItem
    account?: Account
    watcherName?: string
    peerLabel?: string | null
    index: number
    preferredPoster?: string
    onOpen: () => void
    onDismiss: () => void
}

export function UpNextCard({ item, account, watcherName, peerLabel, index, preferredPoster, onOpen, onDismiss }: UpNextCardProps) {
    const intentRef = useRef<ReturnType<typeof createIntentPrefetchScheduler> | null>(null)
    if (!intentRef.current) {
        intentRef.current = createIntentPrefetchScheduler({
            delayMs: HOVER_INTENT_DELAY_MS,
            run: () => { void prefetchActivityDetail({ itemId: item.itemId, type: item.type, name: item.name, tmdbId: item.tmdbId }).catch(() => {}) },
        })
    }
    useEffect(() => () => { intentRef.current?.cancel() }, [])
    const progress = Math.round(item.progress)
    const isWatchedCompleted = progress >= 100
    const isEpisode = (item.type === 'series' || item.type === 'anime') && item.episode !== undefined && !episodeIsShowNumber(item)
    const live = item.mediaObservation?.kind === 'live' ? (item.mediaObservation.isPaused ? 'Paused' : 'Playing') : null
    // Corner badge clearance for the title: the badge sits 8px from the card
    // edge and grows 20px per extra icon (first icon 28px wide), so reserve
    // that width plus a gap inside the 10px card padding. Upper bound from
    // the raw source labels, capped at 4 icons.
    const sourceBadgeIcons = item.source ? Math.min(4, 1 + new Set(item.mediaSources ?? []).size) : 0
    const titleClearance = (['pr-3', 'pr-8', 'pr-[3.25rem]', 'pr-[4.5rem]', 'pr-[5.75rem]'] as const)[sourceBadgeIcons]

    return (
        <m.div
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: index * 0.04, duration: 0.25, ease: 'easeOut' }}
            className="group relative w-[16.5rem] shrink-0 cursor-pointer sm:w-60"
            onClick={onOpen}
            onPointerEnter={(e) => { if (e.pointerType === 'mouse') intentRef.current?.enter() }}
            onPointerLeave={() => intentRef.current?.leave()}
            onFocus={() => intentRef.current?.enter()}
            onBlur={() => intentRef.current?.leave()}
        >
            <button
                type="button"
                data-theme-part="button"
                aria-label={`Remove ${item.name} from Continue Watching`}
                className="absolute -right-1.5 -top-1.5 z-20 flex h-[22px] w-[22px] items-center justify-center rounded-full bg-black/55 text-white opacity-0 shadow-md ring-1 ring-white/15 backdrop-blur-md transition-all hover:bg-destructive hover:text-destructive-foreground focus-visible:opacity-100 group-hover:opacity-100"
                onClick={(e) => {
                    e.stopPropagation()
                    onDismiss()
                }}
            >
                <X className="h-3 w-3" />
            </button>
            <div className="surface-card surface-hover relative flex min-h-[104px] items-stretch gap-2.5 overflow-hidden rounded-2xl p-2.5">
                <div aria-hidden className="pointer-events-none absolute -inset-5">
                    <Poster
                        src={item.poster}
                        itemId={item.itemId}
                        itemType={item.type}
                        tmdbId={item.tmdbId}
                        name={item.name}
                        displayWidth={64}
                        preferredSrc={preferredPoster}
                        alt=""
                        className="h-full w-full scale-110 object-cover blur-xl saturate-150"
                    />
                </div>
                <div aria-hidden className="pointer-events-none absolute inset-0 bg-background/60 dark:bg-black/50" />
                <div aria-hidden className="pointer-events-none absolute inset-0 bg-gradient-to-r from-background/30 via-transparent to-transparent dark:from-black/30" />
                <div className="relative aspect-[2/3] w-[68px] shrink-0 self-start overflow-hidden rounded-[11px] bg-muted shadow-md ring-1 ring-black/10">
                    <Poster
                        src={item.poster}
                        itemId={item.itemId}
                        itemType={item.type}
                        tmdbId={item.tmdbId}
                        name={item.name}
                        alt=""
                        displayWidth={68}
                        preferredSrc={preferredPoster}
                        className="h-full w-full object-cover"
                        loading="lazy"
                    />
                    <div className="absolute inset-0 flex items-center justify-center bg-black/35 opacity-0 transition-opacity group-hover:opacity-100">
                        <PlayCircle className="h-7 w-7 text-white" />
                    </div>
                </div>
                <div className="relative flex min-w-0 flex-1 flex-col justify-between gap-1 py-0.5">
                    <div className={cn('min-w-0', titleClearance)}>
                        <p className="line-clamp-2 text-[13px] font-bold leading-tight text-foreground" title={item.name}>{item.name}</p>
                        {(isWatchedCompleted || isEpisode || live) && (
                            <div className="mt-1 flex min-w-0 flex-wrap items-center gap-1.5">
                                {isWatchedCompleted && (
                                    <span className="surface-pill inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-bold whitespace-nowrap text-success [--rx-fill:hsl(var(--success)/0.18)]">
                                        <Check className="h-3 w-3" strokeWidth={3.5} aria-hidden /> Watched
                                    </span>
                                )}
                                {isEpisode && (
                                    <span className="surface-pill inline-flex min-w-0 items-center gap-1.5 truncate rounded-full px-2 py-0.5 text-[11px] font-bold whitespace-nowrap text-foreground [--rx-fill:hsl(var(--primary)/0.18)]">
                                        <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-primary" />
                                        <span className="truncate">S{item.season ?? 1} · E{item.episode}</span>
                                    </span>
                                )}
                                {live && (
                                    <span className="surface-pill inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-bold whitespace-nowrap text-muted-foreground [--rx-fill:hsl(var(--muted)/0.5)]">
                                        <span aria-hidden className={cn('h-1.5 w-1.5 shrink-0 rounded-full', live === 'Paused' ? 'bg-warning' : 'animate-pulse bg-success')} />
                                        {live}
                                    </span>
                                )}
                            </div>
                        )}
                    </div>
                    <div className="mt-auto flex min-w-0 flex-col gap-1">
                        <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground max-sm:text-xs">
                            {account && <AccountAvatar account={account} size="xs" showStatus={false} className="!h-5 !w-5 md:!h-6 md:!w-6 shrink-0 [&_span]:!text-[10px] max-sm:[&_span]:!text-xs" />}
                            {watcherName && <span className="min-w-0 truncate font-medium">{watcherName}</span>}
                            {peerLabel && <span className="shrink-0 truncate text-[10px] text-muted-foreground/70" title={`Watched on ${peerLabel}`}>· {peerLabel}</span>}
                            {!isWatchedCompleted && (
                                <span className="ml-auto shrink-0 text-[11px] font-bold text-foreground tabular-nums">{progress}%</span>
                            )}
                        </div>
                        {!isWatchedCompleted && (
                            <div
                                role="progressbar"
                                aria-label="Watch progress"
                                aria-valuemin={0}
                                aria-valuemax={100}
                                aria-valuenow={Math.min(100, Math.max(0, progress))}
                                className="surface-well h-[5px] w-full overflow-hidden rounded-full"
                            >
                                <div className="h-full rounded-full bg-primary shadow-[0_0_6px_hsl(var(--primary)/0.45)]" style={{ width: `${Math.min(100, Math.max(0, progress))}%` }} />
                            </div>
                        )}
                    </div>
                </div>
                {item.source && (
                    <PlatformSourceBadge source={item.source} label={item.mediaObservation?.productName} mediaSources={item.mediaSources} className="left-auto right-2 top-2 transition-opacity duration-150 group-hover:opacity-0 group-focus-within:opacity-0" />
                )}
            </div>
        </m.div>
    )
}
