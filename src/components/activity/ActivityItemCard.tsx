
import { useTheme } from '@/contexts/ThemeContext'
import { ActivityItem } from '@/types/activity'
import { formatDistanceToNow } from 'date-fns'
import { PlayCircle, Trash2, Check } from 'lucide-react'
import { lazy, memo, Suspense, useMemo, useRef, useState, useEffect } from 'react'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { Tooltip } from '@/components/ui/tooltip'

import { cn, openStremioDetail, maskNameLevel, maskEmailLevel } from '@/lib/utils'
import { resolveWatchBadgePct, formatSavedEpisodeRanges, MIN_PLAUSIBLE_WATCH_MS } from '@/lib/activity-utils'
import { continueWatchingPosterFor } from '@/lib/activity-cw-poster'
import { episodeIsShowNumber, formatEpisodeRange } from '@/lib/episode-resolution'
import { useUIStore } from '@/store/uiStore'
import { useAccountStore } from '@/store/accountStore'
import { Poster } from '@/components/common/Poster'
import { PlatformSourceBadge } from '@/components/activity/PlatformSourceBadge'
import { SwipeActionRow } from '@/components/activity/SwipeActionRow'
import { isReadOnlyMediaActivity, isTimeApproximate, type ActivityNowStatus } from '@/lib/jellyfin/activity'
import { useRelativeTimeValue } from '@/hooks/use-relative-time'
import { LiveProgressBadge, LiveProgressBar } from '@/components/activity/LiveActivityProgress'
import { progressAnchorMs, TICKS_PER_MILLISECOND } from '@/lib/jellyfin/progress-interpolation'
import { createIntentPrefetchScheduler, type IntentPrefetchScheduler } from '@/lib/idle-route-preload'
import { HOVER_INTENT_DELAY_MS, prefetchActivityDetail } from '@/lib/activity-detail-prefetch'

// App marks are a lazy chunk; the Now badge stays bare until it loads.
const LazyDeviceGlyph = lazy(() => import('@/components/activity/device-icons').then(module => ({ default: module.DeviceGlyph })))

function ItemAccountAvatar({ avatar, emoji, userName, showAvatar, onError }: {
    avatar?: string
    emoji?: string
    userName: string
    showAvatar: boolean
    onError: () => void
}) {
    return (
        <div
            data-theme-part="account-avatar"
            className="relative w-6 h-6 md:w-7 md:h-7 shrink-0 flex items-center justify-center overflow-hidden rounded-md"
        >
            {/* Same muted backdrop the global SquircleOverlay paints, kept local so skins
                can suppress the fixed squircle clip with --theme-avatar-filter and apply
                the theme radius instead (mirrors accounts/AccountAvatar). */}
            <div
                data-theme-part="account-avatar-surface"
                className="absolute inset-0 rounded-[inherit] bg-muted"
                style={{ filter: 'var(--theme-avatar-filter, url(#squircle))' }}
            />
            {showAvatar ? (
                <img
                    src={avatar}
                    alt=""
                    loading="lazy"
                    decoding="async"
                    onError={onError}
                    data-theme-part="account-avatar-image"
                    className="absolute inset-0 h-full w-full rounded-[inherit] object-cover z-10"
                    style={{ filter: 'var(--theme-avatar-filter, url(#squircle))' }}
                />
            ) : (
                <span className="relative z-10 text-xs font-bold text-muted-foreground">
                    {emoji ? emoji : userName[0]?.toUpperCase()}
                </span>
            )}
        </div>
    )
}

interface ActivityItemCardProps {
    entry: ActivityItem
    liveItem?: ActivityItem
    nowStatus?: ActivityNowStatus
    viewMode: 'grid' | 'list'
    isSelected: boolean
    isBulkMode: boolean
    cwPosterIndex?: ReadonlyMap<string, string>
    onToggleSelect?: (id: string | string[]) => void
    onDelete?: (id: string | string[], removeFromLibrary: boolean) => void
    onOpenDetail?: (item: ActivityItem) => void
}

const TMDB_TV_CARD_TYPES = new Set(['series', 'anime', 'episode', 'tv'])

async function warmActivityCardDetail(item: ActivityItem): Promise<void> {
    const jobs: Array<Promise<unknown>> = [
        import('@/components/activity/ActivityDetailModal').catch(() => null),
    ]
    if (typeof item.tmdbId === 'number' && item.tmdbId > 0) {
        const mediaType = TMDB_TV_CARD_TYPES.has(item.type) ? 'tv' : 'movie'
        jobs.push(import('@/api/metadata/adapters/tmdb').then(m => m.prefetchTmdbDetails(item.tmdbId!, mediaType)).catch(() => null))
    }
    jobs.push(prefetchActivityDetail({
        itemId: item.itemId,
        type: item.type,
        name: item.name,
        tmdbId: item.tmdbId,
    }).catch(() => null))
    await Promise.allSettled(jobs)
}

export const ActivityItemCard = memo(({
    entry,
    liveItem,
    nowStatus,
    viewMode,
    isSelected,
    isBulkMode,
    cwPosterIndex,
    onToggleSelect,
    onDelete,
    onOpenDetail
}: ActivityItemCardProps) => {
    const { isLight } = useTheme()
    const isPrivacyModeEnabled = useUIStore(s => s.isPrivacyModeEnabled)
    const privacyLevelNames = useUIStore(s => s.privacyLevelNames)
    const privacyLevelEmail = useUIStore(s => s.privacyLevelEmail)
    const privacyLevel = isPrivacyModeEnabled ? privacyLevelNames : 0

    const item = entry
    const preferredPoster = continueWatchingPosterFor(cwPosterIndex, item.itemId)
    const isEpisodeLike = item.type === 'series' || item.type === 'anime' || item.type === 'episode'
    // Imported saved watch state: bitfield-aggregate series carry a verified episode summary
    // (no watch dates, no resume); flagged-only movies keep their positive watched badge.
    const savedState = item.importedSavedState === true
    const hasEpisode = Number.isInteger(item.episode) && (item.episode ?? 0) > 0 && !episodeIsShowNumber(item)
    const episodeLabel = isEpisodeLike
        ? hasEpisode
            ? `S${item.season ?? 1} E${item.episode}`
            : item.episodeRange
                ? formatEpisodeRange(item.episodeRange)
                : savedState ? null : 'Episode unknown'
        : null
    const episodeUnknown = isEpisodeLike && !hasEpisode && !item.episodeRange && !savedState
    const episodeTitle = episodeUnknown ? 'The source recorded this show but not which episode was played' : episodeLabel ?? undefined
    // Legacy series aggregates can contain a zero episode and no measured playback.
    // Keep the history visible without claiming a 0% or completed episode.
    // Only the display follows the player. Keep history, actions and watch totals intact.
    const duration = liveItem?.duration || item.duration
    // Between polls the live position advances locally, gated by viewport and tab
    // visibility, so a Now Playing bar moves smoothly at zero network cost. The
    // ticker lives in the progress leaves below, never in this card.
    const liveObservation = liveItem?.mediaObservation?.kind === 'live' ? liveItem.mediaObservation : undefined
    const liveSample = liveObservation
        ? {
            positionTicks: Math.max(0, liveObservation.positionMs) * TICKS_PER_MILLISECOND,
            at: progressAnchorMs(liveObservation),
            paused: nowStatus === 'paused' || liveObservation.isPaused === true,
            runtimeTicks: duration > 0 ? duration * TICKS_PER_MILLISECOND : 0,
        }
        : null
    const runtimeTicks = duration > 0 ? duration * TICKS_PER_MILLISECOND : 0
    const position = liveItem
        ? liveItem.mediaObservation?.positionMs ?? liveItem.watched
        : item.watched
    const progress = liveItem
        ? (duration > 0 ? Math.min(100, position / duration * 100) : liveItem.progress)
        : item.progress
    const badgePct = liveItem
        ? (duration > 0 || progress > 0 ? Math.min(99, Math.round(progress)) : undefined)
        : isEpisodeLike && !hasEpisode && !(duration > 0) && !(progress > 0) ? undefined : resolveWatchBadgePct(item)
    const savedRanges = savedState && isEpisodeLike ? formatSavedEpisodeRanges(item.savedEpisodes) : []
    const savedCount = savedState ? item.savedEpisodes?.episodeCount : undefined

    const rawName = item.accountName || 'Unknown User'
    const userName = rawName.includes('@')
        ? (maskEmailLevel(rawName, privacyLevel) || rawName)
        : maskNameLevel(rawName, privacyLevel)

    const account = useAccountStore(s => s.accounts.find(a => a.id === item.accountId))
    const originId = item.sourceConnectionId || item.mediaObservation?.connectionId
    const origin = account?.connections?.find(connection => connection.id === originId)
    const peers = (account?.connections || []).filter(connection => connection.platform === (item.source || 'stremio') && connection.connectionType !== 'hydra-outbound')
    const connectionName = (connection?: typeof origin) => connection?.displayName || connection?.mediaServer?.userName || connection?.credentials?.email
    const originName = connectionName(origin)
    const maskedOrigin = originName?.includes('@')
        ? maskEmailLevel(originName, isPrivacyModeEnabled ? privacyLevelEmail : 0)
        : originName ? maskNameLevel(originName, privacyLevel) : ''
    const originNameIsUnique = !!originName && peers.filter(peer => connectionName(peer) === originName).length === 1
    let connectionLabel = ''
    if (origin && peers.length > 1) connectionLabel = maskedOrigin && originNameIsUnique
        ? maskedOrigin
        : `${maskedOrigin ? `${maskedOrigin} · ` : ''}Connection ${peers.findIndex(peer => peer.id === origin.id) + 1}`
    else if (originId && !origin) connectionLabel = 'Unlinked connection'
    else if (peers.length > 1) connectionLabel = 'Legacy history · connection unknown'
    const [avatarFailed, setAvatarFailed] = useState(false)
    useEffect(() => { setAvatarFailed(false) }, [account?.avatar])
    const showAvatar = !!account?.avatar && !avatarFailed

    const itemDate = useMemo(() => {
        const d = new Date(item.timestamp)
        // Placeholder watch dates (Stremio rows with missing/zero lastWatched) render as unknown
        // instead of "December 31, 2000" / "over 2025 years ago".
        return isNaN(d.getTime()) || d.getTime() < MIN_PLAUSIBLE_WATCH_MS ? null : d
    }, [item.timestamp])

    // Saved watch state has no watch date to claim: the slot labels the state itself,
    // never a fabricated watch or import date.
    const dateLabel = savedState
        ? 'Saved watch history'
        : (itemDate ? formatDistanceToNow(itemDate, { addSuffix: true }) : 'Unknown date')
    const approximate = !savedState && !!itemDate && isTimeApproximate(item)
    const relativeLabel = useRelativeTimeValue(itemDate)
    const shortDateLabel = itemDate ? relativeLabel ?? dateLabel : dateLabel

    const readOnly = isReadOnlyMediaActivity(item)
    const isLive = !!nowStatus
    const isPaused = nowStatus === 'paused'
    const nowDescription = nowStatus === 'playing'
        ? 'Playing now'
        : isPaused
            ? 'Playback paused'
            : 'Latest unfinished activity updated within the last 5 minutes'

    const remainingMinutes = duration && position ? Math.max(0, Math.round((duration - position) / 60000)) : 0

    const warmStateRef = useRef({ item, onOpenDetail, isBulkMode })
    warmStateRef.current = { item, onOpenDetail, isBulkMode }
    const intentRef = useRef<IntentPrefetchScheduler | null>(null)
    if (!intentRef.current) {
        intentRef.current = createIntentPrefetchScheduler({
            delayMs: HOVER_INTENT_DELAY_MS,
            run: () => {
                const warm = warmStateRef.current
                if (!warm.onOpenDetail || warm.isBulkMode) return
                void warmActivityCardDetail(warm.item)
            },
        })
    }
    useEffect(() => () => { intentRef.current?.cancel() }, [])
    // Touch also emits pointerenter, even when the gesture becomes a scroll.
    const intentEnter = (e: React.PointerEvent<HTMLElement>) => {
        if (e.pointerType === 'mouse') intentRef.current?.enter()
        else intentRef.current?.leave()
    }
    const intentLeave = () => intentRef.current?.leave()
    // Touch has no hover: start the detail prefetch on pointerdown so the chunk is warm by the tap's click.
    const intentDown = (e: React.PointerEvent<HTMLElement>) => {
        if (e.pointerType !== 'mouse') intentRef.current?.touch()
    }
    const intentFocus = (e: React.FocusEvent<HTMLElement>) => {
        if (e.currentTarget.matches(':focus-visible')) intentRef.current?.enter()
    }

    const handleClick = () => {
        if ((isBulkMode || isSelected) && !readOnly) {
            onToggleSelect?.(item.id)
            return
        }
        intentRef.current?.touch()
        if (onOpenDetail) {
            onOpenDetail(item)
        } else {
            openStremioDetail(item.type, item.itemId)
        }
    }

    const handleDelete = (e: React.MouseEvent) => {
        e.stopPropagation()
        if (!readOnly) onDelete?.(item.id, true)
    }


    const isWatchedCompleted = !isLive && badgePct !== undefined && badgePct >= 100
    const episodePillLabel = episodeLabel && !episodeUnknown ? episodeLabel.replace(' ', ' · ') : episodeLabel

    if (viewMode === 'grid') {
        return (
            <div
                data-selected={isSelected || undefined}
                className="surface-card surface-hover group flex h-full min-w-0 flex-col cursor-pointer rounded-2xl p-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
                role="button"
                tabIndex={0}
                onClick={handleClick}
                onPointerDown={intentDown}
                onPointerEnter={intentEnter}
                onPointerLeave={intentLeave}
                onFocus={intentFocus}
                onBlur={intentLeave}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleClick() } }}
            >

                <div className="relative aspect-[2/3] shrink-0 overflow-hidden rounded-[11px] bg-muted">

                    {isSelected && (
                        <>
                            <div aria-hidden className="pointer-events-none absolute inset-0 z-30 rounded-[11px] ring-2 ring-primary ring-inset" />
                            <div className="absolute top-2 right-2 z-30 flex h-6 w-6 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-lg animate-in zoom-in-50 duration-200">
                                <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={3}>
                                    <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                                </svg>
                            </div>
                        </>
                    )}

                    <Poster
                        src={item.poster}
                        itemId={item.itemId}
                        itemType={item.type}
                        tmdbId={item.tmdbId}
                        name={item.name}
                        preferredSrc={preferredPoster}
                        alt={item.name}
                        displayWidth={296}
                        sizes="(min-width: 1536px) 296px, (min-width: 1280px) 244px, (min-width: 1024px) 242px, (min-width: 768px) 238px, (min-width: 640px) 232px, (min-width: 480px) 288px, 204px"
                        className="w-full h-full object-cover transition-transform duration-500 group-hover:scale-105"
                        loading="lazy"
                    />

                    {item.source && <PlatformSourceBadge source={item.source} label={item.mediaObservation?.productName} mediaSources={item.mediaSources} />}


                    {!isBulkMode && !isSelected && (
                        <div className="absolute inset-0 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none">
                            <div className="rounded-full border border-white/25 bg-black/75 p-3 shadow-xl">
                                <PlayCircle className={`w-7 h-7 text-white ${isLight ? 'drop-shadow-lg' : 'drop-shadow-sm'}`} />
                            </div>
                        </div>
                    )}


                    {isLive && (
                        <div className={cn('absolute right-2 z-20', isSelected ? 'top-10' : 'top-2')}>
                            <Tooltip content={nowDescription} side="top">
                                <span className={cn(
                                    "inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs font-semibold uppercase tracking-wide shadow-xl",
                                    isPaused
                                        ? "border-amber-400/25 bg-black/65 text-amber-300"
                                        : "border-white/15 bg-black/65 text-white"
                                )}>
                                    <Suspense fallback={null}>
                                        <LazyDeviceGlyph device={{ client: item.mediaObservation?.productName }} badge={false} />
                                    </Suspense>
                                    <span className={cn("h-1.5 w-1.5 rounded-full", isPaused ? "bg-amber-400" : "bg-success")} /> {isPaused ? 'Paused' : 'Now'}
                                </span>
                            </Tooltip>
                        </div>
                    )}


                </div>

                <div className="flex min-w-0 flex-1 flex-col gap-1 px-1 pt-2 pb-1">
                    <p className="truncate text-xs font-bold leading-snug text-foreground" title={item.name}>{item.name}</p>

                    <div className="flex min-h-[42px] flex-col justify-between gap-1">
                        <div className="flex min-h-5 min-w-0 flex-wrap items-center gap-1.5">
                            {isWatchedCompleted && (
                                <span className="surface-pill inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-bold whitespace-nowrap text-success [--rx-fill:hsl(var(--success)/0.18)]">
                                    <Check className="h-3 w-3" strokeWidth={3.5} aria-hidden /> Watched
                                </span>
                            )}
                            {episodePillLabel && (
                                <span
                                    title={episodeTitle}
                                    className={cn(
                                        "surface-pill inline-flex min-w-0 items-center gap-1.5 truncate rounded-full px-2 py-0.5 text-[11px] font-bold whitespace-nowrap",
                                        episodeUnknown ? 'text-muted-foreground [--rx-fill:hsl(var(--muted)/0.5)]' : 'text-foreground [--rx-fill:hsl(var(--primary)/0.18)]'
                                    )}
                                >
                                    {!episodeUnknown && <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-primary" />}
                                    <span className="truncate">{episodePillLabel}</span>
                                </span>
                            )}
                            {savedState && isEpisodeLike && !episodeLabel && (
                                <span className="surface-pill inline-flex min-w-0 items-center rounded-full px-2 py-0.5 text-[11px] font-bold whitespace-nowrap text-foreground [--rx-fill:hsl(var(--muted)/0.5)]">
                                    <span className="truncate">{savedCount ? `${savedCount} ${savedCount === 1 ? 'episode' : 'episodes'} saved` : 'Saved episodes'}</span>
                                </span>
                            )}
                        </div>
                        <div className="flex min-h-[18px] items-center">
                            {isLive ? (
                                <LiveProgressBadge sample={liveSample} runtimeTicks={runtimeTicks} fallbackPercent={progress} />
                            ) : badgePct !== undefined && !isWatchedCompleted ? (
                                <div className="flex min-w-0 flex-1 items-center gap-2">
                                    <Progress value={badgePct} aria-label="Watch progress" className="surface-well h-[5px] min-w-0 flex-1" />
                                    <span className="shrink-0 text-xs font-bold text-foreground tabular-nums">{badgePct}%</span>
                                </div>
                            ) : null}
                        </div>
                    </div>

                    <div className="mt-auto flex min-w-0 items-center gap-1.5 pt-0.5">
                        <ItemAccountAvatar avatar={account?.avatar} emoji={account?.emoji} userName={userName} showAvatar={showAvatar} onError={() => setAvatarFailed(true)} />
                        <span className="min-w-0 truncate text-xs leading-snug text-muted-foreground font-medium" title={connectionLabel ? `${userName} · ${connectionLabel}` : undefined}>
                            {userName}
                        </span>
                        {!isLive && (
                            <span
                                className="ml-auto shrink-0 whitespace-nowrap font-mono text-xs leading-snug text-muted-foreground/60"
                                title={approximate ? 'Time approximate: these episodes were marked watched together' : itemDate && !savedState ? itemDate.toLocaleString() : undefined}
                            >
                                {savedState ? 'Saved' : `${approximate ? '~' : ''}${shortDateLabel}`}
                            </span>
                        )}
                    </div>
                </div>
            </div>
        )
    }

    return (
        <SwipeActionRow
            id={item.id}
            disabled={readOnly || isBulkMode}
            onDelete={onDelete ? () => onDelete(item.id, true) : undefined}
        >
        <div
            role="button"
            tabIndex={0}
            data-theme-part="card"
            className={cn(
                'group flex w-full min-w-0 items-center gap-3 overflow-hidden rounded-2xl border bg-card/70 p-3 shadow-sm transition-[transform,opacity,box-shadow] duration-200 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background md:gap-4 md:p-4',
                isSelected
                    ? `border-primary ring-2 ${isLight ? 'ring-primary/20' : 'ring-primary/10'} bg-primary/5`
                    : 'border-border/40 hover:border-border hover:bg-muted/25 hover:shadow-md'
            )}
            onClick={handleClick}
            onPointerDown={intentDown}
            onPointerEnter={intentEnter}
            onPointerLeave={intentLeave}
            onFocus={intentFocus}
            onBlur={intentLeave}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleClick() } }}
        >

            {isSelected && (
                <div className="shrink-0 w-5 h-5 rounded-full border-2 flex items-center justify-center transition-[transform,opacity,box-shadow] bg-primary border-primary">
                    <svg className="w-3 h-3 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={3}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                    </svg>
                </div>
            )}


            <div className="relative h-24 w-16 shrink-0 overflow-hidden rounded-2xl bg-muted shadow-sm md:h-28 md:w-20">
                <Poster
                    src={item.poster}
                    itemId={item.itemId}
                    itemType={item.type}
                    tmdbId={item.tmdbId}
                    name={item.name}
                    preferredSrc={preferredPoster}
                    displayWidth={80}
                    sizes="(min-width: 768px) 80px, 64px"
                    className="w-full h-full object-cover"
                    loading="lazy"
                />
                {item.source && <PlatformSourceBadge source={item.source} label={item.mediaObservation?.productName} mediaSources={item.mediaSources} />}
                {isLive && (
                    <div className="absolute inset-0 flex items-center justify-center bg-black/30">
                        <div className={cn(
                            "w-2 h-2 rounded-full",
                            isPaused
                                ? "bg-amber-400 shadow-sm shadow-amber-400/40"
                                : `bg-success animate-pulse ${isLight ? 'shadow-lg shadow-success/50' : 'shadow-sm shadow-success/20'}`
                        )} />
                    </div>
                )}
                <LiveProgressBar sample={liveSample} runtimeTicks={runtimeTicks} fallbackPercent={progress} />
            </div>


            <div className="min-w-0 flex-1 space-y-1.5">

                <div className="flex items-start justify-between gap-2">
                    <h4 className="min-w-0 line-clamp-2 break-words text-base font-bold leading-tight tracking-tight md:line-clamp-1 md:text-lg" title={item.name}>{item.name}</h4>
                    {isLive && (
                        <Tooltip content={nowDescription} side="top">
                            <span className={cn(
                                "shrink-0 inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs font-semibold uppercase",
                                isPaused
                                    ? "border-amber-400/25 bg-amber-400/10 text-amber-500"
                                    : "border-success/20 bg-success/10 text-success"
                            )}>
                                <Suspense fallback={null}>
                                    <LazyDeviceGlyph device={{ client: item.mediaObservation?.productName }} badge={false} />
                                </Suspense>
                                <span className={cn("h-1.5 w-1.5 rounded-full", isPaused ? "bg-amber-400" : "bg-success")} /> {isPaused ? 'Paused' : 'Now'}
                            </span>
                        </Tooltip>
                    )}
                </div>


                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">

                    <span data-theme-part="badge" className="inline-flex items-center rounded-full border border-border/40 bg-muted/45 px-2 py-0.5 text-xs font-semibold uppercase text-muted-foreground">
                        {item.type}
                    </span>

                    {episodeLabel && (
                        <span title={episodeTitle} className={cn('text-xs font-mono text-muted-foreground', episodeUnknown ? 'font-medium opacity-70' : 'font-bold')}>
                            {episodeLabel}
                        </span>
                    )}

                </div>


                <div className="flex items-center gap-3">
                    <div className="flex items-center gap-1.5">
                        <ItemAccountAvatar avatar={account?.avatar} emoji={account?.emoji} userName={userName} showAvatar={showAvatar} onError={() => setAvatarFailed(true)} />
                        <span className="min-w-0 truncate text-xs font-semibold text-muted-foreground" title={connectionLabel ? `${userName} · ${connectionLabel}` : undefined}>{userName}</span>
                    </div>
                    <span className="text-xs text-muted-foreground/60 font-mono">
                        {nowStatus === 'playing' ? 'Watching now' : isPaused ? 'Paused' : nowStatus === 'recent' ? 'Recently updated' : dateLabel}
                    </span>
                </div>


                {liveSample
                    ? <LiveProgressBadge sample={liveSample} runtimeTicks={runtimeTicks} fallbackPercent={progress} className="max-w-xs" />
                    : badgePct !== undefined && (badgePct >= 100 ? (
                        <span className="surface-pill inline-flex w-fit items-center gap-1 rounded-full px-2 py-0.5 text-xs font-bold text-success [--rx-fill:hsl(var(--success)/0.18)]">
                            <Check className="h-3.5 w-3.5" strokeWidth={3} aria-hidden />
                            Watched
                        </span>
                    ) : (
                    <div className="flex max-w-xs items-center gap-2">
                        <Progress value={badgePct} aria-label="Watch progress" className="surface-well h-[5px] flex-1" />
                        <span className="shrink-0 text-xs font-bold text-foreground tabular-nums">
                            {badgePct}%{progress > 0 && remainingMinutes > 0 && ` · ${remainingMinutes}m`}
                        </span>
                    </div>
                ))}

                {savedState && isEpisodeLike && (
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
                        <span className="font-semibold text-foreground/80">
                            {savedCount ? `${savedCount} ${savedCount === 1 ? 'episode' : 'episodes'} saved` : 'Saved episode history'}
                        </span>
                        {savedRanges.length > 0 && (
                            <span className="font-mono font-bold text-muted-foreground/70">
                                {savedRanges.join(' · ')}
                            </span>
                        )}
                        <span className="text-muted-foreground/60">watch dates unavailable</span>
                    </div>
                )}

            </div>

            {!readOnly && <Button
                variant="ghost"
                size="icon"
                className="inline-flex h-8 w-8 shrink-0 text-muted-foreground transition-opacity hover:text-destructive sm:opacity-0 sm:group-hover:opacity-100"
                onClick={handleDelete}
                aria-label="Delete activity item"
            >
                <Trash2 className="h-4 w-4" />
            </Button>}
        </div>
        </SwipeActionRow>
    )
})

ActivityItemCard.displayName = 'ActivityItemCard'
