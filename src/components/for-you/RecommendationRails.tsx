import type { ReactNode } from 'react'
import { ContentRail, ContentRailCard } from '@/components/ui/content-rail'
import type { DetailItem } from '@/components/activity/ActivityDetailModal'
import type { BucketItem } from '@/lib/rail-buckets'
import type { WatchlistItem } from '@/lib/watchlist'

interface RecommendationRailsProps {
    buckets: { movies: BucketItem[]; series: BucketItem[]; anime: BucketItem[] }
    watchlist: WatchlistItem[]
    onSelect: (item: DetailItem) => void
    subtitle: string
    isColdStart: boolean
    watchlistIcon: ReactNode
    watchlistCount?: number
}

const RAILS = [
    { bucket: 'movies', title: 'Movies', prefix: 'mv', itemType: 'movie', clickType: 'movie' },
    { bucket: 'series', title: 'Series', prefix: 'sr', itemType: 'series', clickType: 'series' },
    { bucket: 'anime', title: 'Anime', prefix: 'an', itemType: 'series', clickType: 'anime' },
] as const

/** The Watchlist + Movies/Series/Anime rails shared by For-You and Account Detail. */
export function RecommendationRails({ buckets, watchlist, onSelect, subtitle, isColdStart, watchlistIcon, watchlistCount }: RecommendationRailsProps) {
    const detailFor = (item: BucketItem, clickType: string): DetailItem => ({
        itemId: item.id,
        type: clickType === 'series' || clickType === 'anime' ? 'series' : 'movie',
        name: item.title,
        poster: item.poster,
        genres: item.genres,
        year: item.year,
        voteAverage: item.voteAverage,
        backdrop: item.backdrop,
    })
    const railSubtitle = isColdStart ? 'Trending now' : subtitle

    return (
        <>
            {watchlist.length > 0 && (
                <ContentRail title="Watchlist" icon={watchlistIcon} count={watchlistCount}>
                    {watchlist.map((item, i) => (
                        <ContentRailCard
                            key={`wl-${item.itemId}`}
                            title={item.name || 'Unknown'}
                            poster={item.poster}
                            itemId={item.itemId}
                            itemType={item.type === 'movie' ? 'movie' : 'series'}
                            index={i}
                            onClick={() => onSelect({
                                itemId: item.itemId,
                                type: item.type === 'movie' ? 'movie' : 'series',
                                name: item.name || 'Unknown',
                                poster: item.poster,
                            })}
                        />
                    ))}
                </ContentRail>
            )}

            {RAILS.map(({ bucket, title, prefix, itemType, clickType }) => buckets[bucket].length > 0 && (
                <ContentRail key={title} title={title} subtitle={railSubtitle} showGridToggle>
                    {buckets[bucket].map((item, i) => (
                        <ContentRailCard
                            key={`${prefix}-${item.id}`}
                            title={item.title}
                            poster={item.poster}
                            itemId={item.id}
                            itemType={itemType}
                            subtitle={[item.year, item.genres?.[0]].filter(Boolean).join(' · ')}
                            index={i}
                            onClick={() => onSelect(detailFor(item, clickType))}
                        />
                    ))}
                </ContentRail>
            ))}
        </>
    )
}
