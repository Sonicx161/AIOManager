import { continueWatchingPosterFor } from '@/lib/activity-cw-poster'
import { useEffect, useLayoutEffect, useState, useRef, useMemo, useCallback, Suspense, type CSSProperties, type ReactNode } from 'react'
import { navEntryKey, clampScrollTop, decidePlacement, withScrollTop, cancelDeferredPlacementOnManualScroll, type ScrollPlacement } from '@/lib/modal-nav-scroll'
import { useSearchParams } from 'react-router-dom'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { toast } from '@/hooks/use-toast'
import { useTheme } from '@/contexts/ThemeContext'

import { Skeleton } from '@/components/ui/skeleton'
import { Poster, fetchTmdbArtworkByTitle } from '@/components/common/Poster'
import { detailArtwork, splitTitleAndYear } from '@/lib/activity-artwork'
import { fetchCinemetaDetail, formatSavedEpisodeRanges, type CinemetaMeta, type CinemetaCastMember, type CinemetaReview } from '@/lib/activity-utils'
import { fetchCinemetaDetailResult, clearCinemetaTransientBackoff } from '@/lib/cinemeta-cache'
import { hasUsableDetailMeta, detailDataSourceLabels, cachedDetailMetaSources, mergeDetailMetaFromCinemeta, mergeDetailMetaFromTmdb, parseDetailItemId, pickCinemetaSearchMatch, resolveDetailMetadata, resolveImdbTmdbDetail, type DetailMetaSources } from '@/lib/activity-detail-metadata'
import { buildActivityDetailKey, detailMetaIdentityMismatch, getActivityDetailCached, getDetailFromCache, putDetailToCache, type CachedActivityDetail } from '@/lib/activity-detail-cache'
import { bundleToCinemetaMeta, fetchServerActivityDetail, prefetchActivityDetail } from '@/lib/activity-detail-prefetch'
import { buildActivityDetailBase, buildActivityDetailIndex } from '@/lib/activity-detail-index'
import { resolveTrailerAsync, type TrailerResult } from '@/lib/trailer-resolver'
import { validYouTubeKey, youtubeEmbedUrl, youtubeThumbUrl } from '@/lib/youtube-key'
import { fetchTmdbDetailsAsMeta, fetchTmdbImdbId, proxyFetch, findTmdbByImdb, findTmdbByExternalId, fetchSeasonEpisodes, fetchSeasonsList, pickTmdbIdFromFind, searchCinemeta, type TmdbDetailsAsMetaResult } from '@/api/metadata/adapters/tmdb'
import { traceAsync } from '@/api/metadata/adapters/shared-fetch'
import { addToWatchlist, removeFromWatchlist, getWatchlist, getWatchlistTargets } from '@/lib/watchlist'
import { getPmdbRating } from '@/api/metadata/adapters/pmdb'
import { apiGet } from '@/lib/http-client'
import { cn } from '@/lib/utils'
import { UniversalPlayButton } from '@/components/activity/UniversalPlayButton'
import { Tooltip } from '@/components/ui/tooltip'
import { PinnedBarMaterial } from '@/components/activity/detail/bar-material'
import { dominantColorFromImageUrl, peekDominantColorFromImageUrl, deriveArtworkChrome, rgbCss, themeSurfaceColors, type ArtworkChrome } from '@/lib/artwork-color'
import { DialogBack, DialogAltHistory } from '@/components/ui/dialog'
import { useAccountStore } from '@/store/accountStore'
import { useUIStore } from '@/store/uiStore'
import { AccountAvatar } from '@/components/accounts/AccountAvatar'
import { maskedDisplayName } from '@/components/common/AccountSwitcher'
import { useWatchHistory, type HistoryEntry } from '@/hooks/useWatchHistory'
import { useMaskedAccountLabel } from '@/hooks/useMaskedAccountLabel'
import { pickModalHistory, shouldDeriveModalHistory } from '@/lib/activity-detail-history'
import { Star, Clock, Calendar, Play, ExternalLink, ChevronDown, ChevronUp, Film, Clapperboard, ArrowLeft, ArrowRight, User, ChevronLeft, ChevronRight, Tv, Sparkles, Languages, Building2, Layers, Users } from 'lucide-react'
import { RatingBadge, type ProviderRating } from '@/components/activity/detail/RatingBadge'
import { fetchAdditionalRatings, mergeRatingsKeepExisting } from '@/lib/ratings'
import { CastInitials } from '@/components/activity/detail/CastInitials'
import { JellyfinFavoriteControl, type JellyfinFavoritePerson } from '@/components/activity/detail/JellyfinFavoriteControl'
import { jellyfinFavoritesCapable } from '@/lib/jellyfin/favorites'
import { FilmPosterCard } from '@/components/activity/detail/FilmPosterCard'
import { seriesBaseItemId } from '@/components/activity/detail/episode-play'
import { heroCollapseState, type HeroCollapseGeometry } from '@/components/activity/detail/hero-collapse'
import { lazyChunk } from '@/lib/lazy-chunk'

// Detail-only panes: movies and closed series never load them.
const SeasonBrowser = lazyChunk(() => import('@/components/activity/detail/SeasonBrowser').then(m => ({ default: m.SeasonBrowser })))
const EpisodeDetailPage = lazyChunk(() => import('@/components/activity/detail/EpisodeDetailPage').then(m => ({ default: m.EpisodeDetailPage })))
const CastSection = lazyChunk(() => import('@/components/activity/detail/CastSection').then(m => ({ default: m.CastSection })))
const ReviewsSection = lazyChunk(() => import('@/components/activity/detail/ReviewsSection').then(m => ({ default: m.ReviewsSection })))
const WatchlistPicker = lazyChunk(() => import('@/components/activity/detail/WatchlistPicker').then(m => ({ default: m.WatchlistPicker })))
const LightboxViewer = lazyChunk(() => import('@/components/activity/detail/LightboxViewer').then(m => ({ default: m.LightboxViewer })))

// Below-fold sections mount their images only near the viewport, so opening
// a detail modal prioritizes hero, poster and cast instead of firing every
// gallery, trailer and related request at once.
function DeferredMount({ children, minHeight }: { children: ReactNode; minHeight: number }) {
    const ref = useRef<HTMLDivElement>(null)
    const [visible, setVisible] = useState(false)
    useEffect(() => {
        const el = ref.current
        if (!el) return
        if (typeof IntersectionObserver === 'undefined') { setVisible(true); return }
        const observer = new IntersectionObserver((entries) => {
            if (entries.some(entry => entry.isIntersecting)) {
                setVisible(true)
                observer.disconnect()
            }
        }, { rootMargin: '200px' })
        observer.observe(el)
        return () => observer.disconnect()
    }, [])
    return <div ref={ref} style={visible ? undefined : { minHeight }}>{visible ? children : null}</div>
}

// ── Types ─────────────────────────────────────────────────────────────────

export type { DetailItem } from '@/components/activity/detail/types'
import type { DetailItem, TmdbPersonSearchResponse, TmdbPersonCreditsResponse, FilmographyItem } from '@/components/activity/detail/types'
import type { Connection } from '@/types/connection'

export type { FilmographyItem } from '@/components/activity/detail/types'

interface ActivityDetailModalProps {
    open: boolean
    onOpenChange: (open: boolean) => void
    item: DetailItem | null
    /** Continue Watching posters by IMDb id, tried ahead of the shown item's own art. */
    cwPosterIndex?: ReadonlyMap<string, string>
    /** The caller's unscoped watch history; when omitted the modal derives its own. */
    watchHistory?: HistoryEntry[]
}

// ── Constants ─────────────────────────────────────────────────────────────

const CAST_DISPLAY_LIMIT = 20
const DESCRIPTION_COLLAPSE_LENGTH = 240
const TMDB_PROFILE_BASE = 'https://image.tmdb.org/t/p/w185'

const RATING_LABELS: Record<string, string> = {
    tomatoes: 'Rotten Tomatoes Tomatometer',
    popcorn: 'Rotten Tomatoes Audience Score',
    metacritic: 'Metacritic Metascore',
    imdb: 'IMDb Rating',
    trakt: 'Trakt Rating',
    letterboxd: 'Letterboxd Rating',
    tmdb: 'TMDB Rating',
    pmdb: 'PublicMetaDB Rating',
}

// ── Rating Fetchers ───────────────────────────────────────────────────────

async function getPmdbRatingFromImdb(
    imdbId: string,
    type: string,
): Promise<{ score: number | null; voteCount: number } | null> {
    try {
        const isTv = type === 'series' || type === 'anime'
        const mediaType = isTv ? 'tv' : 'movie'

        let tmdbId: number | null = null

        const cinemetaMeta = await fetchCinemetaDetail(imdbId, type)
        if (cinemetaMeta?.tmdbId) {
            tmdbId = cinemetaMeta.tmdbId
        }

        if (!tmdbId) {
            const data = await findTmdbByImdb(imdbId)
            tmdbId = pickTmdbIdFromFind(data, isTv)?.tmdbId ?? null
        }

        if (!tmdbId) return null
        const pmdb = await getPmdbRating(tmdbId, undefined, mediaType)
        if (!pmdb) return null
        return { score: pmdb.rating, voteCount: pmdb.voteCount }
    } catch {
        return null
    }
}

function getYear(meta: CinemetaMeta | null, item: DetailItem | null): string {
    if (meta?.released) return meta.released.slice(0, 4)
    if (meta?.year) return meta.year
    if (item?.firstWatched) {
        const y = new Date(item.firstWatched).getFullYear()
        if (!isNaN(y)) return String(y)
    }
    if (item?.year) return String(item.year)
    return ''
}

function getGenres(meta: CinemetaMeta | null, item: DetailItem | null): string[] {
    if (meta?.genre && typeof meta.genre === 'string') {
        const parsed = meta.genre.split(',').map(g => g.trim()).filter(Boolean)
        if (parsed.length > 0) return parsed
    }
    return item?.genres ?? []
}

function getDirectors(meta: CinemetaMeta | null): Array<{ name: string; photo?: string }> {
    if (!meta?.director) return []
    if (Array.isArray(meta.director)) {
        return (meta.director as Array<string | { name?: string; photo?: string }>)
            .map(d => {
                if (typeof d === 'string') return { name: d }
                return {
                    name: typeof d?.name === 'string' ? d.name : '',
                    photo: typeof d?.photo === 'string' ? d.photo : undefined,
                }
            })
            .filter(d => d.name.trim().length > 0 && !/^https?:\/\//i.test(d.name))
    }
    if (typeof meta.director === 'string') {
        return meta.director
            .split(',')
            .map(d => d.trim())
            .filter(d => d.length > 0 && !/^https?:\/\//i.test(d))
            .map(name => ({ name }))
    }
    return []
}

function getCrew(meta: CinemetaMeta | null): Array<{ name: string; role?: string; photo?: string }> {
    if (meta?.crew && Array.isArray(meta.crew) && meta.crew.length > 0) {
        return meta.crew
    }
    const directors = getDirectors(meta)
    return directors.map(d => ({ name: d.name, role: 'Director', photo: d.photo }))
}

/**
 * Cinemeta returns cast as either:
 *   - string[]  (just names, e.g. ["Matthew McConaughey", "Anne Hathaway"])
 *   - CinemetaCastMember[] (rich objects from TMDB enrichment or AIOMetadata)
 * This helper normalises both into the rich shape the UI expects.
 */
function getCast(
    meta: CinemetaMeta | null,
): Array<{ name: string; character?: string; photo?: string }> {
    if (!meta?.cast || meta.cast.length === 0) return []
    return (meta.cast as Array<string | CinemetaCastMember>)
        .map(c => {
            if (typeof c === 'string') return { name: c }
            return {
                name: typeof c?.name === 'string' ? c.name : '',
                character: typeof c?.character === 'string' ? c.character : undefined,
                photo: typeof c?.photo === 'string' ? c.photo : undefined,
            }
        })
        .filter(c => c.name.trim().length > 0)
        .slice(0, CAST_DISPLAY_LIMIT)
}

export interface PersonDetails {
    name: string
    photo?: string
    biography?: string
    birthday?: string
    deathday?: string
    placeOfBirth?: string
    knownFor?: string
}

export interface PersonFilmographyResult {
    person: PersonDetails
    movies: FilmographyItem[]
    series: FilmographyItem[]
    anime: FilmographyItem[]
}

export type NavEntry =
    | {
        kind: 'item'
        item: DetailItem
        scrollTop?: number
    }
    | {
        kind: 'person'
        scrollTop?: number
        name: string
        photo?: string
        role?: string
        biography?: string
        birthday?: string
        deathday?: string
        placeOfBirth?: string
        knownFor?: string
        movies: FilmographyItem[]
        series: FilmographyItem[]
        anime: FilmographyItem[]
        loading: boolean
        activeTab: 'all' | 'movies' | 'series' | 'anime'
    }
    | {
        kind: 'account'
        accountId: string
        scrollTop?: number
    }
    | {
        kind: 'episode'
        scrollTop?: number
        seriesName: string
        /** Base show id used to start this episode (never the series' native episode targets). */
        seriesItemId?: string
        seriesImdbId?: string
        seasonNumber: number
        episodeNumber: number
        episodeName: string
        episodeOverview?: string
        airDate?: string
        still?: string
        seriesTmdbId: number | null
        seriesPoster?: string
    }

// ── Deep-link URL encoding ─────────────────────────────────────────────────
//
// DESIGN CHOICE: the in-component navStack remains the source of truth (URL
// params cannot carry loaded filmography / episode data). Every nav change
// mirrors the CURRENT entry into the /activity search params - a deeper stack
// pushes a history entry so browser Back pops one nav level - and external
// param changes (browser back/forward) are reconciled back into the stack.
//
// Encoding (cumulative, the entry kind determines which keys are present):
//   item    → ?detail=<itemId>&type=<type>
//   episode → ?detail=<seriesId>&type=<type>&season=<n>&episode=<n>
//   account → ?detail=<itemId>&type=<type>&account=<accountId>
//   person  → …&person=<name>   (layered over whatever entry is below)
//
// Known limits (honest scope): the URL only encodes the nav path down to the
// current entry - deeper stack context (e.g. a person page two levels below a
// filmography-picked film) survives browser Back but not a fresh page load,
// and person filmography / episode details are re-fetched on restore.

const DETAIL_URL_KEYS = ['detail', 'type', 'person', 'account', 'season', 'episode'] as const

interface ParsedDetailParams {
    detail: string
    type?: string
    person?: string
    account?: string
    season?: number
    episode?: number
}

function parseDetailParams(sp: URLSearchParams): ParsedDetailParams | null {
    const detail = sp.get('detail')
    if (!detail) return null
    const season = sp.get('season')
    const episode = sp.get('episode')
    return {
        detail,
        type: sp.get('type') || undefined,
        person: sp.get('person') || undefined,
        account: sp.get('account') || undefined,
        season: season && /^\d+$/.test(season) ? Number(season) : undefined,
        episode: episode && /^\d+$/.test(episode) ? Number(episode) : undefined,
    }
}

function stripDetailParams(sp: URLSearchParams): URLSearchParams {
    const next = new URLSearchParams(sp.toString())
    for (const key of DETAIL_URL_KEYS) next.delete(key)
    return next
}

function paramsEqual(a: URLSearchParams, b: URLSearchParams): boolean {
    const aKeys = Array.from(a.keys())
    if (aKeys.length !== Array.from(b.keys()).length) return false
    for (const key of aKeys) {
        if (a.get(key) !== b.get(key)) return false
    }
    return true
}

/** Search params mirroring the current navStack state (null = modal closed). */
function paramsForStack(stack: NavEntry[]): URLSearchParams | null {
    const top = stack[stack.length - 1]
    if (!top) return null
    if (top.kind === 'item') {
        const sp = new URLSearchParams()
        sp.set('detail', top.item.itemId)
        sp.set('type', top.item.type)
        return sp
    }
    const below = paramsForStack(stack.slice(0, -1))
    if (!below) return null
    if (top.kind === 'episode') {
        below.set('season', String(top.seasonNumber))
        below.set('episode', String(top.episodeNumber))
    } else if (top.kind === 'account') {
        below.set('account', top.accountId)
    } else {
        below.set('person', top.name)
    }
    return below
}

function filmographyFallbackFor(item: DetailItem | null, role?: string): FilmographyItem | null {
    if (!item) return null
    return {
        id: item.itemId,
        title: item.name || 'Current Title',
        poster: item.poster,
        year: item.year,
        type: item.type === 'anime' ? 'anime' : item.type === 'series' ? 'series' : 'movie',
        job: role,
    }
}

function calculateAge(birthday?: string, deathday?: string | null): number | null {
    if (!birthday) return null
    const birth = new Date(birthday)
    if (isNaN(birth.getTime())) return null
    const end = deathday ? new Date(deathday) : new Date()
    let age = end.getFullYear() - birth.getFullYear()
    const m = end.getMonth() - birth.getMonth()
    if (m < 0 || (m === 0 && end.getDate() < birth.getDate())) {
        age--
    }
    return age >= 0 ? age : null
}

function formatPersonBirthInfo(birthday?: string, placeOfBirth?: string, deathday?: string): string | undefined {
    if (!birthday && !placeOfBirth) return undefined
    const parts: string[] = []
    if (birthday) {
        const birthDate = new Date(birthday)
        if (!isNaN(birthDate.getTime())) {
            const formattedDate = birthDate.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })
            const age = calculateAge(birthday, deathday)
            if (deathday) {
                parts.push(`Born ${formattedDate} (Died ${new Date(deathday).getFullYear()})`)
            } else if (age !== null) {
                parts.push(`Born ${formattedDate} (age ${age})`)
            } else {
                parts.push(`Born ${formattedDate}`)
            }
        }
    }
    if (placeOfBirth) {
        parts.push(birthday ? `in ${placeOfBirth}` : `Born in ${placeOfBirth}`)
    }
    return parts.join(' ')
}

function formatRuntime(runtimeStr?: string): string | undefined {
    if (!runtimeStr) return undefined
    const num = parseInt(runtimeStr.replace(/[^0-9]/g, ''), 10)
    if (!num || isNaN(num)) return runtimeStr
    const hrs = Math.floor(num / 60)
    const mins = num % 60
    if (hrs > 0 && mins > 0) return `${hrs}h ${mins}m`
    if (hrs > 0) return `${hrs}h`
    return `${mins}m`
}

async function fetchPersonFilmography(
    personName: string,
    currentFilm?: FilmographyItem | null
): Promise<PersonFilmographyResult> {
    const ensureCurrentFilm = (res: PersonFilmographyResult): PersonFilmographyResult => {
        if (!currentFilm) return res
        const normTitle = currentFilm.title.toLowerCase().trim()
        const allItems = [...res.movies, ...res.series, ...res.anime]
        const exists = allItems.some(i => i.id === currentFilm.id || i.title.toLowerCase().trim() === normTitle)
        if (!exists) {
            if (currentFilm.type === 'movie') {
                res.movies = [currentFilm, ...res.movies]
            } else if (currentFilm.type === 'anime') {
                res.anime = [currentFilm, ...res.anime]
            } else {
                res.series = [currentFilm, ...res.series]
            }
        }
        return res
    }

    // 1. Query TMDB search + person details with combined_credits via authenticated proxyFetch
    try {
        const searchData = await proxyFetch<TmdbPersonSearchResponse>(`search/person?query=${encodeURIComponent(personName)}`)
        if (searchData && Array.isArray(searchData.results) && searchData.results.length > 0) {
            const searchPerson = searchData.results[0]
            const personId = searchPerson.id

            const personData = await proxyFetch<TmdbPersonCreditsResponse>(`person/${personId}?append_to_response=combined_credits`)
            if (personData) {
                const photo = personData.profile_path ? `https://image.tmdb.org/t/p/w500${personData.profile_path}` : (searchPerson.profile_path ? `https://image.tmdb.org/t/p/w500${searchPerson.profile_path}` : undefined)
                const creditsData = personData.combined_credits
                const rawCast: Record<string, unknown>[] = Array.isArray(creditsData?.cast) ? creditsData.cast : []
                const rawCrew: Record<string, unknown>[] = Array.isArray(creditsData?.crew) ? creditsData.crew : []

                const combined = [...rawCast, ...rawCrew]
                const movieMap = new Map<string, FilmographyItem>()
                const seriesMap = new Map<string, FilmographyItem>()
                const animeMap = new Map<string, FilmographyItem>()

                for (const item of combined) {
                    const title = (item.title as string) || (item.name as string)
                    if (!title) continue
                    const date = (item.release_date as string) || (item.first_air_date as string) || ''
                    const year = date ? parseInt(date.slice(0, 4), 10) : undefined
                    const isTv = item.media_type === 'tv'
                    const genreIds = Array.isArray(item.genre_ids) ? item.genre_ids as number[] : []
                    const origLang = (item.original_language as string) || ''
                    const isAnimation = genreIds.includes(16)
                    const isAnimeItem = isTv && isAnimation && (origLang === 'ja' || (Array.isArray(item.origin_country) && (item.origin_country as string[]).includes('JP')))

                    const poster = item.poster_path ? `https://image.tmdb.org/t/p/w500${item.poster_path}` : undefined
                    const targetMap = !isTv ? movieMap : isAnimeItem ? animeMap : seriesMap
                    const itemId = item.id ? `tmdb:${item.id}` : ''

                    if (itemId && !targetMap.has(itemId)) {
                        targetMap.set(itemId, {
                            id: itemId,
                            title,
                            poster,
                            year,
                            type: !isTv ? 'movie' : isAnimeItem ? 'anime' : 'series',
                            character: item.character as string | undefined,
                            job: (item.job as string) || (item.department as string),
                            voteAverage: item.vote_average as number | undefined,
                        })
                    }
                }

                const movies = Array.from(movieMap.values()).sort((a, b) => (b.year ?? 0) - (a.year ?? 0))
                const series = Array.from(seriesMap.values()).sort((a, b) => (b.year ?? 0) - (a.year ?? 0))
                const anime = Array.from(animeMap.values()).sort((a, b) => (b.year ?? 0) - (a.year ?? 0))

                if (movies.length > 0 || series.length > 0 || anime.length > 0) {
                    return ensureCurrentFilm({
                        person: {
                            name: personData.name || personName,
                            photo,
                            biography: personData.biography?.trim() || undefined,
                            birthday: personData.birthday || undefined,
                            deathday: personData.deathday || undefined,
                            placeOfBirth: personData.place_of_birth || undefined,
                            knownFor: personData.known_for_department || undefined,
                        },
                        movies,
                        series,
                        anime,
                    })
                }
            }
        }
    } catch (e) { if (import.meta.env?.DEV) console.warn('[ActivityDetail] fetch failed:', e) }

    return ensureCurrentFilm({ person: { name: personName }, movies: [], series: [], anime: [] })
}

export function ActivityDetailModal({ open, onOpenChange, item, cwPosterIndex, watchHistory: providedWatchHistory }: ActivityDetailModalProps) {
    const { isLight, theme, customThemes } = useTheme()
    const [activeItem, setActiveItem] = useState<DetailItem | null>(item)
    // Meta and its owner live in one state slot: a successor item can never
    // render (or persist) the predecessor meta, because the derived value
    // below is null unless the owner key matches the current item key.
    const [metaRecord, setMetaRecord] = useState<{ ownerKey: string; meta: CinemetaMeta | null } | null>(null)
    // Active detail key mirror for async guards: a late retry for a previous
    // item must never apply (or persist) after navigation to a successor.
    const activeMetaKeyRef = useRef<string | null>(null)
    const applyMetaForOwner = useCallback((ownerKey: string, updater: (prev: CinemetaMeta | null) => CinemetaMeta | null) => {
        setMetaRecord(prev => {
            const prevMeta = prev && prev.ownerKey === ownerKey ? prev.meta : null
            const nextMeta = updater(prevMeta)
            return { ownerKey, meta: nextMeta }
        })
    }, [])
    // Which providers actually contributed the meta on screen, owner-scoped
    // like metaRecord so a successor item never inherits the stamp. Cinemeta
    // is marked only for a substantive Cinemeta answer, TMDB only when a TMDB
    // answer was applied (or a cached bundle carries TMDB fields).
    const [metaSourceRecord, setMetaSourceRecord] = useState<{ ownerKey: string; sources: DetailMetaSources } | null>(null)
    const markMetaSource = useCallback((ownerKey: string, patch: Partial<DetailMetaSources>) => {
        setMetaSourceRecord(prev => {
            const base: DetailMetaSources = prev && prev.ownerKey === ownerKey ? prev.sources : { cinemeta: false, tmdb: false }
            return { ownerKey, sources: { ...base, ...patch } }
        })
    }, [])
    const [resolvedImdbId, setResolvedImdbId] = useState<string | null>(null)
    const [heroAttempt, setHeroAttempt] = useState(0)
    const [titleBackdrop, setTitleBackdrop] = useState<string | undefined>()
    // The hero art fades in only after its bytes decode, so a backdrop landing
    // mid-animation composes smoothly instead of popping over the black fallback.
    const [heroReadySrc, setHeroReadySrc] = useState<string | null>(null)
    const [loading, setLoading] = useState(false)
    const [failed, setFailed] = useState(false)
    const [retryingDetail, setRetryingDetail] = useState(false)
    const [descExpanded, setDescExpanded] = useState(false)
    const [trailer, setTrailer] = useState<TrailerResult | null>(null)
    const [providerRatings, setProviderRatings] = useState<ProviderRating[]>([])
    const [lightboxIndex, setLightboxIndex] = useState<number | null>(null)
    const [lightboxZoom, setLightboxZoom] = useState(false)
    // Load the viewer on first open; it stays out of the modal chunk until then.
    const [lightboxSeen, setLightboxSeen] = useState(false)
    useEffect(() => { if (lightboxIndex !== null) setLightboxSeen(true) }, [lightboxIndex])
    const [barShown, setBarShown] = useState({ title: false, play: false, pinned: false })
    // True while a sticky section header sits flush under the pinned bar: the two
    // read as one joined block.
    const [barJoined, setBarJoined] = useState(false)
    const joinedRef = useRef(false)
    const barRef = useRef<HTMLDivElement>(null)
    const barTitleRef = useRef<HTMLParagraphElement>(null)
    const heroMediaRef = useRef<HTMLDivElement>(null)
    const heroTitleRef = useRef<HTMLDivElement>(null)
    const heroActionsRef = useRef<HTMLDivElement>(null)
    const barPlayRef = useRef<HTMLButtonElement>(null)
    const heroPlayRef = useRef<HTMLButtonElement>(null)
    const barCloseRef = useRef<HTMLButtonElement>(null)
    // Person branch: same pinned-bar machinery, own hero anchors.
    const personHeroRef = useRef<HTMLDivElement>(null)
    const personHeroTitleRef = useRef<HTMLDivElement>(null)

    const heroGhostBtn = isLight
        ? 'border border-border bg-card/80 text-foreground hover:bg-card'
        : 'border border-white/20 bg-white/10 text-white hover:bg-white/20'
    const heroFrostedBtn = isLight
        ? 'border-border bg-card/80 text-foreground hover:bg-card'
        : 'border-white/15 bg-white/10 text-white/90 hover:bg-white/25'
    const heroTabActive = isLight
        ? 'bg-primary text-primary-foreground shadow'
        : 'bg-white text-black shadow'
    const heroTabInactive = isLight
        ? 'bg-muted/50 text-foreground/70 hover:bg-muted'
        : 'bg-white/10 text-white/80 hover:bg-white/20'

    // The hero title scrolls with the content; the large-title bar effect only fades it (--tt-o).
    const heroTitleFadeStyle: CSSProperties = { opacity: 'var(--tt-o, 1)' }

    const scrollGalleryRef = useRef<HTMLDivElement>(null)
    const scrollTrailersRef = useRef<HTMLDivElement>(null)
    const scrollRelatedRef = useRef<HTMLDivElement>(null)
    const trailerSectionRef = useRef<HTMLDivElement>(null)
    // State-backed refs: the observer must attach whenever these mount, not only on open.
    const [detailScrollEl, setDetailScrollEl] = useState<HTMLDivElement | null>(null)
    // Mirrored ref for use inside nav callbacks (the state value can be stale there);
    // person/item branches reuse one DOM scroller, so its scrollTop survives branch
    // switches unless placement below resets/restores it explicitly.
    const detailScrollElRef = useRef<HTMLDivElement | null>(null)
    const setDetailScrollRef = useCallback((el: HTMLDivElement | null) => {
        detailScrollElRef.current = el
        setDetailScrollEl(el)
    }, [])
    // Pending scroll placement for the next entry identity; consumed by the layout
    // effect declared before the bar-measure effect.
    const scrollPlacementRef = useRef<ScrollPlacement | null>(null)
    const lastPlacedScrollRef = useRef<{ key: string; kind: string } | null>(null)
    const snapshotScrollTop = useCallback(() => detailScrollElRef.current?.scrollTop, [])
    const [watchlistTargets, setWatchlistTargets] = useState<Set<string>>(new Set())
    const [watchlistLoading, setWatchlistLoading] = useState(false)
    const [seriesTmdbId, setSeriesTmdbId] = useState<number | null>(null)

    // ── Adaptive Navigation Stack ─────────────────────────────────────────────
    const [navStack, setNavStack] = useState<NavEntry[]>([])
    const [forwardStack, setForwardStack] = useState<NavEntry[]>([])
    const [bioExpanded, setBioExpanded] = useState(false)

    // ── URL ↔ navStack sync (deep-link support) ──────────────────────────────
    const [searchParams, setSearchParams] = useSearchParams()
    // Refs mirror router/stack state so each sync effect below only reacts to
    // the dependency that actually changed (navStack vs searchParams).
    const searchParamsRef = useRef(searchParams)
    const setSearchParamsRef = useRef(setSearchParams)
    const navStackRef = useRef(navStack)
    const lastSyncedParamsRef = useRef<URLSearchParams | null>(null)
    const prevStackLenRef = useRef(0)
    const prevOpenRef = useRef(false)

    useEffect(() => { searchParamsRef.current = searchParams }, [searchParams])
    useEffect(() => { setSearchParamsRef.current = setSearchParams }, [setSearchParams])
    useEffect(() => { navStackRef.current = navStack }, [navStack])

    const applyPersonResult = useCallback((personName: string, res: PersonFilmographyResult) => {
        setNavStack(prev => {
            const next = [...prev]
            const lastIdx = next.length - 1
            if (lastIdx >= 0 && next[lastIdx].kind === 'person' && next[lastIdx].name === personName) {
                const cur = next[lastIdx]
                next[lastIdx] = {
                    ...cur,
                    name: res.person.name || cur.name,
                    photo: res.person.photo || cur.photo,
                    biography: res.person.biography,
                    birthday: res.person.birthday,
                    deathday: res.person.deathday,
                    placeOfBirth: res.person.placeOfBirth,
                    knownFor: res.person.knownFor,
                    movies: res.movies,
                    series: res.series,
                    anime: res.anime,
                    loading: false,
                }
            }
            return next
        })
    }, [])

    const markPersonLoadFailed = useCallback((personName: string) => {
        setNavStack(prev => {
            const next = [...prev]
            const lastIdx = next.length - 1
            if (lastIdx >= 0 && next[lastIdx].kind === 'person' && next[lastIdx].name === personName) {
                next[lastIdx] = { ...next[lastIdx], loading: false }
            }
            return next
        })
    }, [])

    useEffect(() => {
        if (open && item) {
            prevStackLenRef.current = 0
            // Deep-link/refresh: if the URL already describes this item with
            // nested nav (episode/account/person), rebuild that stack. Entries
            // needing fetches (person filmography) start loading and hydrate
            // in place; deep-linked episodes get their TMDB id patched once
            // the series meta resolves (see effect below).
            const p = parseDetailParams(searchParamsRef.current)
            if (p && p.detail === item.itemId && (p.person || p.account || (p.season != null && p.episode != null))) {
                const rebuilt: NavEntry[] = [{ kind: 'item', item }]
                if (p.season != null && p.episode != null) {
                    const showItemId = seriesBaseItemId(item.itemId)
                    rebuilt.push({
                        kind: 'episode',
                        seriesName: item.name || 'Series',
                        seriesItemId: showItemId,
                        seriesImdbId: showItemId?.startsWith('tt') ? showItemId : undefined,
                        seasonNumber: p.season,
                        episodeNumber: p.episode,
                        episodeName: `Episode ${p.episode}`,
                        seriesTmdbId: null,
                        seriesPoster: item.poster,
                    })
                } else if (p.account) {
                    rebuilt.push({ kind: 'account', accountId: p.account })
                }
                const personName = p.person
                if (personName) {
                    rebuilt.push({ kind: 'person', name: personName, movies: [], series: [], anime: [], loading: true, activeTab: 'all' })
                    fetchPersonFilmography(personName, filmographyFallbackFor(item))
                        .then(res => applyPersonResult(personName, res))
                        .catch(() => markPersonLoadFailed(personName))
                }
                scrollPlacementRef.current = decidePlacement(null, rebuilt[rebuilt.length - 1], 'push')
                setNavStack(rebuilt)
            } else {
                scrollPlacementRef.current = decidePlacement(null, { kind: 'item', item }, 'push')
                setNavStack([{ kind: 'item', item }])
            }
            lastPlacedScrollRef.current = null
            setForwardStack([])
            setActiveItem(item)
            setSeriesTmdbId(null)
            setBioExpanded(false)
        }
    }, [open, item, applyPersonResult, markPersonLoadFailed])

    const currentEntry = useMemo(
        () => navStack[navStack.length - 1] ?? (item ? { kind: 'item', item } : null),
        [navStack, item]
    )
    const previousEntry = navStack.length > 1 ? navStack[navStack.length - 2] : null

    // navStack → URL: a deeper stack PUSHes a history entry (browser Back pops
    // one nav level); shallower/in-place changes REPLACE so closing the modal
    // or its own Back button don't pollute history.
    useEffect(() => {
        const wasOpen = prevOpenRef.current
        prevOpenRef.current = open
        if (!open) {
            prevStackLenRef.current = 0
            if (wasOpen && parseDetailParams(searchParamsRef.current)) {
                lastSyncedParamsRef.current = null
                setSearchParamsRef.current(stripDetailParams(searchParamsRef.current), { replace: true })
            }
            return
        }
        // Wait for the opening effect to rebuild the stack before updating the URL.
        if (!wasOpen) return
        const grew = navStack.length > prevStackLenRef.current
        prevStackLenRef.current = navStack.length
        const desired = paramsForStack(navStack)
        if (!desired) return
        lastSyncedParamsRef.current = desired
        if (!paramsEqual(searchParamsRef.current, desired)) {
            setSearchParamsRef.current(desired, { replace: !grew })
        }
        // Router callback changes must not write stale modal state over Back/Forward navigation.
    }, [open, navStack])

    // URL → navStack: reconcile external param changes (browser back/forward)
    // back into the stack. Our own writes are recognised via
    // lastSyncedParamsRef; the open-flip commit is skipped because the open
    // effect above already restored any deep-linked state.
    const prevOpenForSyncRef = useRef(false)
    const onOpenChangeRef = useRef(onOpenChange)
    onOpenChangeRef.current = onOpenChange
    const hadDetailParamsRef = useRef(false)
    useEffect(() => {
        const wasOpen = prevOpenForSyncRef.current
        prevOpenForSyncRef.current = open
        const hadDetailParams = hadDetailParamsRef.current
        hadDetailParamsRef.current = open && !!parseDetailParams(searchParams)
        if (!open || !wasOpen) return
        if (lastSyncedParamsRef.current && paramsEqual(lastSyncedParamsRef.current, searchParams)) return
        lastSyncedParamsRef.current = searchParams
        const target = parseDetailParams(searchParams)
        if (!target) {
            if (hadDetailParams) onOpenChangeRef.current(false)
            return
        }
        const prev = navStackRef.current
        const baseEntry = prev.find((e): e is Extract<NavEntry, { kind: 'item' }> => e.kind === 'item')
        let stack: NavEntry[]
        let baseItem: DetailItem
        if (baseEntry && baseEntry.item.itemId === target.detail) {
            // Browser Back: pop entries no longer reflected in the URL.
            stack = [...prev]
            while (stack.length > 1) {
                const cur = paramsForStack(stack)
                if (cur && paramsEqual(cur, searchParams)) break
                stack.pop()
            }
            baseItem = baseEntry.item
        } else {
            // Forward nav to a different base film - rebuild around a minimal
            // item; the modal's metadata fetch fills in name/poster.
            baseItem = { itemId: target.detail, type: target.type || 'movie' }
            stack = [{ kind: 'item', item: baseItem }]
            setActiveItem(baseItem)
        }
        // Browser Forward / manual URL: re-add encoded entries that aren't in
        // the surviving stack (filmography re-fetches asynchronously).
        let personToFetch: string | null = null
        let top = stack[stack.length - 1]
        if (target.season != null && target.episode != null && top.kind === 'item') {
            const showItemId = seriesBaseItemId(target.detail)
            stack.push({
                kind: 'episode',
                seriesName: top.item.name || 'Series',
                seriesItemId: showItemId,
                seriesImdbId: showItemId?.startsWith('tt') ? showItemId : undefined,
                seasonNumber: target.season,
                episodeNumber: target.episode,
                episodeName: `Episode ${target.episode}`,
                // Reuse metadata only when Forward restores an episode of the same base series.
                seriesTmdbId: baseEntry?.item.itemId === target.detail ? seriesTmdbId : null,
                seriesPoster: top.item.poster,
            })
            top = stack[stack.length - 1]
        }
        if (target.account && top.kind === 'item') {
            stack.push({ kind: 'account', accountId: target.account })
            top = stack[stack.length - 1]
        }
        if (target.person && !(top.kind === 'person' && top.name === target.person && !top.loading)) {
            stack.push({ kind: 'person', name: target.person, movies: [], series: [], anime: [], loading: true, activeTab: 'all' })
            personToFetch = target.person
        }
        // Scroll placement for the URL-driven transition: save the outgoing top's
        // position onto its surviving copy, restore an existing entry (browser
        // Back), reset a newly pushed/rebuilt entry (browser Forward/deep link).
        {
            const prevTop = prev[prev.length - 1]
            const newTop = stack[stack.length - 1]
            if (prevTop && newTop) {
                const saved = snapshotScrollTop()
                if (saved !== undefined) {
                    const at = stack.findIndex(e => navEntryKey(e) === navEntryKey(prevTop))
                    if (at >= 0 && navEntryKey(stack[at]) !== navEntryKey(newTop)) {
                        stack[at] = withScrollTop(stack[at], saved) as NavEntry
                    }
                }
                const existedInPrev = prev.some(e => navEntryKey(e) === navEntryKey(newTop))
                scrollPlacementRef.current = decidePlacement(
                    navEntryKey(prevTop),
                    stack[stack.length - 1],
                    existedInPrev ? 'restore' : 'push',
                )
            }
        }
        setNavStack(stack)
        setForwardStack([])
        if (personToFetch) {
            const personName = personToFetch
            fetchPersonFilmography(personName, filmographyFallbackFor(baseItem))
                .then(res => applyPersonResult(personName, res))
                .catch(() => markPersonLoadFailed(personName))
        }
    }, [searchParams, open, seriesTmdbId, applyPersonResult, markPersonLoadFailed, snapshotScrollTop])

    // Deep-linked episodes are rebuilt without a TMDB id (the URL only carries
    // item ids); patch the entry once series meta resolves so EpisodeDetailPage
    // can fetch real episode details and season bounds.
    useEffect(() => {
        if (!seriesTmdbId) return
        setNavStack(prev => {
            const lastIdx = prev.length - 1
            if (lastIdx >= 0 && prev[lastIdx].kind === 'episode' && prev[lastIdx].seriesTmdbId === null) {
                const next = [...prev]
                next[lastIdx] = { ...prev[lastIdx], seriesTmdbId }
                return next
            }
            return prev
        })
    }, [seriesTmdbId])

    const [episodeSeasonBounds, setEpisodeSeasonBounds] = useState<{ maxEpisodes: number; hasPrev: boolean; hasNext: boolean } | null>(null)

    const episodeSeriesTmdbId = currentEntry?.kind === 'episode' ? currentEntry.seriesTmdbId : null
    const episodeSeasonNumber = currentEntry?.kind === 'episode' ? currentEntry.seasonNumber : null

    useEffect(() => {
        if (!episodeSeriesTmdbId) {
            setEpisodeSeasonBounds(null)
            return
        }
        let active = true
        fetchSeasonsList(episodeSeriesTmdbId)
            .then(seasons => {
                if (!active) return
                const sorted = seasons.filter(s => s.seasonNumber >= 1).sort((a, b) => a.seasonNumber - b.seasonNumber)
                const idx = sorted.findIndex(s => s.seasonNumber === episodeSeasonNumber)
                if (idx < 0) { setEpisodeSeasonBounds(null); return }
                setEpisodeSeasonBounds({
                    maxEpisodes: sorted[idx].episodeCount || 0,
                    hasPrev: idx > 0,
                    hasNext: idx < sorted.length - 1,
                })
            })
            .catch(() => { if (active) setEpisodeSeasonBounds(null) })
        return () => { active = false }
    }, [episodeSeriesTmdbId, episodeSeasonNumber])

    const accounts = useAccountStore(state => state.accounts)
    const maskedAccountLabel = useMaskedAccountLabel()

    const previousTitle = previousEntry
        ? previousEntry.kind === 'item'
            ? previousEntry.item.name || 'Details'
            : previousEntry.kind === 'person'
                ? previousEntry.name
                : previousEntry.kind === 'episode'
                    ? previousEntry.seriesName
                    : maskedAccountLabel(accounts.find(a => a.id === previousEntry.accountId))
        : ''

    // On reopen the previous item still sits in the one-entry stack until the
    // open effect rebuilds it; a differing prop item (a fresh tap) wins that
    // first paint, so the prior title never flashes or persists into the new one.
    const staleBaseEntry = open && !!item && navStack.length === 1 && currentEntry?.kind === 'item' && currentEntry.item.itemId !== item.itemId
    const renderItem: DetailItem | null = staleBaseEntry ? item : currentEntry?.kind === 'item' ? currentEntry.item : (activeItem ?? item)
    const currentMetaKey = renderItem?.itemId ? buildActivityDetailKey({ itemId: renderItem.itemId, type: renderItem.type }) : null
    useEffect(() => { activeMetaKeyRef.current = currentMetaKey }, [currentMetaKey])
    const meta: CinemetaMeta | null = metaRecord && currentMetaKey && metaRecord.ownerKey === currentMetaKey ? metaRecord.meta : null
    const metaSources: DetailMetaSources = metaSourceRecord && currentMetaKey && metaSourceRecord.ownerKey === currentMetaKey ? metaSourceRecord.sources : { cinemeta: false, tmdb: false }
    const preferredPoster = continueWatchingPosterFor(cwPosterIndex, renderItem?.itemId)

    // Resume ticks only for an unfinished title with a real position: a
    // completed watch starts over, and an unknown position sends nothing.
    const resumePositionMs = renderItem?.liveResume
        ?? renderItem?.mediaObservation?.positionMs
        ?? (renderItem?.isInProgress ? renderItem.watched : undefined)
    const startPositionTicks = renderItem !== null
        && (renderItem.progress ?? 0) < 95
        && typeof resumePositionMs === 'number' && Number.isFinite(resumePositionMs) && resumePositionMs > 0
        ? Math.round(resumePositionMs * 10_000)
        : undefined

    // The closed shell still handles navigation and exit animation, but does not
    // need another history derivation or another set of live query observers.
    const { history: derivedWatchHistory } = useWatchHistory(undefined, shouldDeriveModalHistory(open, providedWatchHistory), { sessions: false })
    const allWatchHistory = pickModalHistory(providedWatchHistory, derivedWatchHistory)

    const isPrivacyModeEnabled = useUIStore(s => s.isPrivacyModeEnabled)
    const privacyLevelNames = useUIStore(s => s.privacyLevelNames)

    // The lightbox must not reopen on the next title or a reopened modal.
    useEffect(() => { setLightboxIndex(null); setLightboxZoom(false) }, [open, renderItem?.itemId])

    const renderItemIdRef = useRef(renderItem?.itemId)
    useEffect(() => {
        renderItemIdRef.current = renderItem?.itemId
        setWatchlistLoading(false)
    }, [renderItem?.itemId])

    // Large-title bar: the bar overlays the hero transparently and only fades solid once the
    // hero's bottom edge passes under it. The hero title scrolls with the content and fades out
    // as it reaches the bar, then the bar's own title and thumbnail fade in (iOS-style handoff).
    // Nothing is moved by script, so nothing can lag behind compositor scrolling. Scroll frames
    // write CSS variables only; React state flips at the thresholds.
    // Person view: content loads and hydrates in place, so the collapse re-measures
    // on the loading and biography transitions as well as the item id.
    const detailContentKey = currentEntry?.kind === 'person'
        ? `${currentEntry.name}:${currentEntry.loading}:${currentEntry.biography?.length ?? 0}`
        : renderItem?.itemId
    // Scroll placement: declared before the bar effect below so the
    // bar measures post-placement geometry. Pushes land at 0 before paint; Back/
    // Forward restore the target entry's saved scrollTop (clamped). Person entries
    // still hydrating defer a restore until loading flips false (detailContentKey
    // re-runs this effect); a push placement (top 0) applies immediately so the old
    // position never flashes. Episodes always open at 0 via EpisodeDetailPage.
    const currentNavKey = currentEntry ? navEntryKey(currentEntry) : null
    const currentPersonLoading = currentEntry?.kind === 'person' ? currentEntry.loading : false
    useLayoutEffect(() => {
        if (!open || !currentNavKey || !currentEntry) return
        if (currentEntry.kind === 'episode') {
            if (scrollPlacementRef.current?.key === currentNavKey) scrollPlacementRef.current = null
            lastPlacedScrollRef.current = { key: currentNavKey, kind: currentEntry.kind }
            return
        }
        const el = detailScrollElRef.current
        const placement = scrollPlacementRef.current
        if (placement && placement.key === currentNavKey) {
            if (currentPersonLoading && placement.top > 0) return
            if (el) el.scrollTop = clampScrollTop(placement.top, el.scrollHeight, el.clientHeight)
            scrollPlacementRef.current = null
            lastPlacedScrollRef.current = { key: currentNavKey, kind: currentEntry.kind }
            return
        }
        if (lastPlacedScrollRef.current?.key === currentNavKey) return
        // Identity changed without an explicit placement (e.g. a person entry whose
        // name is corrected on hydration): preserve for same-kind person renames,
        // otherwise treat as a fresh push to the top.
        const sameKindPerson = lastPlacedScrollRef.current?.kind === 'person' && currentEntry.kind === 'person'
        if (el && !sameKindPerson) el.scrollTop = 0
        lastPlacedScrollRef.current = { key: currentNavKey, kind: currentEntry.kind }
    }, [open, currentEntry, currentNavKey, currentPersonLoading, detailContentKey, detailScrollEl])
    // Deferred person-restore cancellation: while a restore (top > 0) waits for
    // filmography hydration, a manual scroll/wheel/touch on the detail scroller
    // cancels it (and marks the entry placed) so late hydration never yanks the
    // user back to the saved offset. ScrollTop unchanged from the baseline
    // captured here (our own writes) does not cancel.
    useLayoutEffect(() => {
        if (!open || !currentPersonLoading || !currentNavKey || !detailScrollEl) return
        const el = detailScrollEl
        const baselineScrollTop = el.scrollTop
        const cancelOnManualScroll = (userInitiated: boolean) => {
            const placement = scrollPlacementRef.current
            const next = cancelDeferredPlacementOnManualScroll(placement, currentNavKey, el.scrollTop, baselineScrollTop, userInitiated)
            if (placement && next === null) {
                scrollPlacementRef.current = null
                lastPlacedScrollRef.current = { key: currentNavKey, kind: currentEntry?.kind ?? 'person' }
            }
        }
        const onScroll = () => cancelOnManualScroll(false)
        const onUserGesture = () => cancelOnManualScroll(true)
        el.addEventListener('scroll', onScroll, { passive: true })
        el.addEventListener('wheel', onUserGesture, { passive: true })
        el.addEventListener('touchstart', onUserGesture, { passive: true })
        return () => {
            el.removeEventListener('scroll', onScroll)
            el.removeEventListener('wheel', onUserGesture)
            el.removeEventListener('touchstart', onUserGesture)
        }
    }, [open, currentPersonLoading, currentNavKey, currentEntry?.kind, detailScrollEl])
    useEffect(() => {
        setBarShown({ title: false, play: false, pinned: false })
        setBarJoined(false)
        joinedRef.current = false
        if (barRef.current) delete barRef.current.dataset.joined
        const scroller = detailScrollEl
        const bar = barRef.current
        // The person filmography view reuses the same bar and handoff: its hero anchors
        // are the ident row and the large name, and its sticky filter pills join the bar.
        const isPerson = currentEntry?.kind === 'person'
        if (!open || (currentEntry?.kind !== 'item' && !isPerson) || !scroller || !bar) return
        let geo: HeroCollapseGeometry = {
            barHeight: bar.offsetHeight,
            barTitleTop: 0,
            barTitleHeight: 0,
            heroBottom: 0,
            heroTitleTop: 0,
            heroTitleHeight: 0,
            actionsBottom: Number.POSITIVE_INFINITY,
        }
        let frame = 0
        let shown = { title: false, play: false, pinned: false }
        const scrollerTop = () => scroller.getBoundingClientRect().top - scroller.scrollTop
        // Content elements are measured in doc space (stable while only scrollTop changes).
        const offsetIn = (el: HTMLElement) => el.getBoundingClientRect().top - scrollerTop()
        // Pinned bar parts never scroll, so their anchor is the offset from the scroller's top
        // edge at any scroll position; adding scrollTop here would shift the collapse window
        // whenever a re-measure happens mid-scroll (e.g. switching items in the open sheet).
        const pinnedTop = (el: HTMLElement) => el.getBoundingClientRect().top - scroller.getBoundingClientRect().top
        const measure = () => {
            const barTitle = barTitleRef.current
            const hero = isPerson ? personHeroRef.current : heroMediaRef.current
            const block = isPerson ? personHeroTitleRef.current : heroTitleRef.current
            const text = block?.firstElementChild instanceof HTMLElement ? block.firstElementChild : null
            const actions = isPerson ? null : heroActionsRef.current
            const textRect = text ? text.getBoundingClientRect() : null
            geo = {
                barHeight: bar.offsetHeight,
                barTitleTop: barTitle ? pinnedTop(barTitle) : 0,
                barTitleHeight: barTitle ? barTitle.getBoundingClientRect().height : 0,
                heroBottom: hero ? offsetIn(hero) + hero.getBoundingClientRect().height : 0,
                heroTitleTop: textRect ? offsetIn(text!) : 0,
                heroTitleHeight: textRect ? textRect.height : 0,
                // While loading there is no actions row; Play stays hidden until one exists.
                actionsBottom: actions ? offsetIn(actions) + actions.getBoundingClientRect().height : Number.POSITIVE_INFINITY,
            }
        }
        const apply = () => {
            frame = 0
            const f = heroCollapseState(scroller.scrollTop, geo)
            bar.style.setProperty('--bar-bg', String(f.bg))
            bar.style.setProperty('--bar-title', String(f.barTitleOpacity))
            bar.style.setProperty('--bar-thumb', String(f.thumb))
            bar.style.setProperty('--bar-play', String(f.play))
            // A sticky section header pinned right under the bar joins it into one
            // block: no shadow or line between the two.
            const stuckHeader = scroller.querySelector<HTMLElement>(isPerson ? '[data-person-pills]' : '[data-episodes-bar]')
            const joined = !!stuckHeader && stuckHeader.getBoundingClientRect().top - bar.getBoundingClientRect().bottom < 1
            if ((bar.dataset.joined === 'true') !== joined) bar.dataset.joined = joined ? 'true' : 'false'
            if (joined !== joinedRef.current) {
                joinedRef.current = joined
                setBarJoined(joined)
            }
            heroTitleRef.current?.style.setProperty('--tt-o', String(f.heroTitleOpacity))
            personHeroTitleRef.current?.style.setProperty('--tt-o', String(f.heroTitleOpacity))
            const next = { title: f.barTitleOpacity > 0.5, play: f.play > 0.5, pinned: f.bg > 0.5 }
            if (next.title !== shown.title || next.play !== shown.play || next.pinned !== shown.pinned) {
                if (shown.play && !next.play && document.activeElement === barPlayRef.current) {
                    (heroPlayRef.current ?? barCloseRef.current)?.focus({ preventScroll: true })
                }
                shown = next
                setBarShown(next)
            }
        }
        const onScroll = () => { if (!frame) frame = requestAnimationFrame(apply) }
        measure()
        apply()
        scroller.addEventListener('scroll', onScroll, { passive: true })
        const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
            if (frame) cancelAnimationFrame(frame)
            measure()
            apply()
        })
        ro?.observe(scroller)
        if (scroller.firstElementChild) ro?.observe(scroller.firstElementChild)
        if (heroTitleRef.current) ro?.observe(heroTitleRef.current)
        if (heroActionsRef.current) ro?.observe(heroActionsRef.current)
        if (personHeroRef.current) ro?.observe(personHeroRef.current)
        if (personHeroTitleRef.current) ro?.observe(personHeroTitleRef.current)
        // The title block has a fixed height: watch the title itself, which grows when a logo
        // loads and is swapped when metadata swaps the text title for a logo.
        let observedTitle: Element | null = null
        const watchTitle = () => {
            const next = heroTitleRef.current?.firstElementChild ?? null
            if (next === observedTitle) return
            if (observedTitle) ro?.unobserve(observedTitle)
            observedTitle = next
            if (next) ro?.observe(next)
        }
        watchTitle()
        const mo = typeof MutationObserver === 'undefined' || !heroTitleRef.current ? null : new MutationObserver(() => {
            watchTitle()
            measure()
            apply()
        })
        if (heroTitleRef.current) mo?.observe(heroTitleRef.current, { childList: true })
        return () => {
            scroller.removeEventListener('scroll', onScroll)
            ro?.disconnect()
            mo?.disconnect()
            if (frame) cancelAnimationFrame(frame)
        }
    }, [open, currentEntry?.kind, detailContentKey, detailScrollEl, loading])

    // The history-wide half does not change while stepping through items/accounts: build it
    // once, then derive only the target-dependent pieces per navigation step.
    const activityDetailBase = useMemo(
        () => buildActivityDetailBase({ history: allWatchHistory, accounts }),
        [allWatchHistory, accounts],
    )
    const activityDetailIndex = useMemo(() => buildActivityDetailIndex({
        history: allWatchHistory,
        accounts,
        item: renderItem,
        accountEntryId: currentEntry?.kind === 'account' ? currentEntry.accountId : null,
        privacyLevelNames: isPrivacyModeEnabled ? privacyLevelNames : 0,
        base: activityDetailBase,
    }), [allWatchHistory, accounts, activityDetailBase, renderItem, currentEntry, isPrivacyModeEnabled, privacyLevelNames])
    const { otherWatchers, watchersByItemId, seriesWatchedEpisodes, seriesEpisodeWatchers } = activityDetailIndex

    const savedEpisodeRanges = useMemo(
        () => renderItem?.importedSavedState ? formatSavedEpisodeRanges(renderItem.savedEpisodes) : [],
        [renderItem?.importedSavedState, renderItem?.savedEpisodes],
    )

    const accountFilms = activityDetailIndex.accountFilms

    useEffect(() => {
        if (!open || !renderItem?.itemId) return
        let active = true
        const itemId = renderItem.itemId
        getWatchlistTargets(itemId).then(async direct => {
            if (direct) {
                const targets = new Set<string>()
                if (direct.has('')) targets.add('')
                for (const a of accounts) if (direct.has(a.id)) targets.add(a.id)
                return targets
            }
            const [globalList, ...accountLists] = await Promise.all([
                getWatchlist().catch(() => []),
                ...accounts.map(a => getWatchlist(a.id).catch(() => [] as Awaited<ReturnType<typeof getWatchlist>>))
            ])
            const targets = new Set<string>()
            if (globalList.some(i => i.itemId === itemId)) targets.add('')
            accounts.forEach((a, i) => {
                if (accountLists[i]?.some(i => i.itemId === itemId)) targets.add(a.id)
            })
            return targets
        }).then(targets => {
            if (active) setWatchlistTargets(targets)
        }).catch(() => { })
        return () => { active = false }
    }, [open, renderItem?.itemId, accounts])

    const handleToggleWatchlistTarget = useCallback(async (target: string) => {
        if (!renderItem?.itemId || watchlistLoading) return
        const targetItemId = renderItem.itemId
        const itemId = targetItemId
        const itemType = renderItem.type === 'anime' ? 'series' : renderItem.type
        const itemName = renderItem.name
        const itemPoster = renderItem.poster
        const accountId = target === '' ? undefined : target
        const snapshot = watchlistTargets
        const wasPresent = snapshot.has(target)
        // Optimistic flip at 0 ms; a failed write restores this exact snapshot below.
        setWatchlistTargets(prev => { const s = new Set(prev); if (wasPresent) s.delete(target); else s.add(target); return s })
        setWatchlistLoading(true)
        try {
            if (wasPresent) {
                const ok = await traceAsync('watchlist-remove', () => removeFromWatchlist(itemId, accountId))
                if (!ok) throw new Error('watchlist write failed')
                toast({ title: 'Removed from Watchlist' })
            } else {
                const ok = await traceAsync('watchlist-add', () => addToWatchlist(itemId, itemType, itemName, itemPoster, accountId))
                if (!ok) throw new Error('watchlist write failed')
                const targetAccount = accounts.find(a => a.id === target)
                toast({ title: 'Added to Watchlist', description: target === '' ? 'Available in your universal catalog' : `Added to ${maskedAccountLabel(targetAccount)} watchlist` })
            }
        } catch {
            if (renderItemIdRef.current === targetItemId) {
                setWatchlistTargets(snapshot)
                toast({ variant: 'destructive', title: 'Watchlist update failed', description: 'Your watchlist was restored to its previous state.' })
            }
        } finally {
            if (renderItemIdRef.current === targetItemId) setWatchlistLoading(false)
        }
    }, [renderItem?.itemId, renderItem?.type, renderItem?.name, renderItem?.poster, watchlistTargets, watchlistLoading, accounts, maskedAccountLabel])

    const jfFavoritePeople = useMemo(() => {
        const seen = new Set<string>()
        const out: JellyfinFavoritePerson[] = []
        for (const account of accounts) {
            const connections: Connection[] = []
            for (const connection of account.connections ?? []) {
                if (connection.platform !== 'jellyfin' || !connection.enabled) continue
                if (!jellyfinFavoritesCapable(connection.mediaServer?.product)) continue
                if (seen.has(connection.id)) continue
                seen.add(connection.id)
                connections.push(connection)
            }
            if (connections.length > 0) out.push({ account, connections })
        }
        return out
    }, [accounts])

    const jfFavoriteIds = useMemo(() => {
        const ids: string[] = []
        const push = (value: string | null | undefined) => {
            if (!value) return
            if (!/^(?:tt\d{5,}|(?:tmdb|tvdb):\d+)$/i.test(value)) return
            if (!ids.includes(value)) ids.push(value)
        }
        push(renderItem?.itemId)
        push(resolvedImdbId)
        if (seriesTmdbId) push(`tmdb:${seriesTmdbId}`)
        if (typeof renderItem?.tmdbId === 'number' && renderItem.tmdbId > 0) push(`tmdb:${renderItem.tmdbId}`)
        return ids
    }, [renderItem?.itemId, renderItem?.tmdbId, resolvedImdbId, seriesTmdbId])
    const jfFavoriteSeries = renderItem?.type !== 'movie'

    // Activity rows may carry a native Jellyfin id; the app picker needs the
    // resolved provider id, with the episode suffix for an episode row.
    const appExternalId = useMemo(() => {
        const base = resolvedImdbId
            ?? (typeof renderItem?.tmdbId === 'number' && renderItem.tmdbId > 0 ? `tmdb:${renderItem.tmdbId}` : undefined)
            ?? (seriesTmdbId ? `tmdb:${seriesTmdbId}` : undefined)
        if (!base) return undefined
        const { season, episode } = renderItem ?? {}
        return renderItem?.type === 'episode' && typeof season === 'number' && typeof episode === 'number'
            ? `${base}:${season}:${episode}`
            : base
    }, [resolvedImdbId, renderItem, seriesTmdbId])

    // ── Back/forward history ─────────────────────────────────────────────────
    // The stack is bounded (12 like the sheet-history mockup); a back moves the
    // popped entry onto the forward stack, a new push clears it, and the hero
    // Back chip keeps its pop-one behaviour through the same handleGoBack.
    const MAX_NAV_STACK = 12

    const handleGoBack = () => {
        if (navStack.length > 1) {
            const saved = snapshotScrollTop()
            const outgoing = withScrollTop(navStack[navStack.length - 1], saved)
            const target = navStack[navStack.length - 2]
            scrollPlacementRef.current = decidePlacement(navEntryKey(outgoing), target, 'restore')
            setForwardStack(prev => [...prev, outgoing])
            setNavStack(prev => {
                const next = [...prev]
                next[next.length - 1] = withScrollTop(next[next.length - 1], saved)
                return next.slice(0, -1)
            })
            setBioExpanded(false)
        }
    }

    const handleGoForward = () => {
        if (forwardStack.length === 0) return
        const saved = snapshotScrollTop()
        const entry = forwardStack[forwardStack.length - 1]
        const currentTop = navStack[navStack.length - 1]
        scrollPlacementRef.current = decidePlacement(currentTop ? navEntryKey(currentTop) : null, entry, 'restore')
        setForwardStack(prev => prev.slice(0, -1))
        setNavStack(prev => {
            const next = prev.map((e, i) => (i === prev.length - 1 ? withScrollTop(e, saved) : e))
            return [...next, entry]
        })
        setBioExpanded(false)
    }

    const pushNavEntry = useCallback((entry: NavEntry) => {
        const saved = snapshotScrollTop()
        scrollPlacementRef.current = decidePlacement(null, entry, 'push')
        setForwardStack([])
        setNavStack(prev => {
            const withSaved = prev.map((e, i) => (i === prev.length - 1 ? withScrollTop(e, saved) : e))
            return withSaved.length >= MAX_NAV_STACK ? [...withSaved.slice(withSaved.length - MAX_NAV_STACK + 1), entry] : [...withSaved, entry]
        })
    }, [snapshotScrollTop])

    // Alt+Left/Right inside the sheet runs through the shared DialogAltHistory
    // stack, so the sheet's history participates in the same per-dialog
    // arbitration as every other sheet (deepest owner, nested dialogs suspend).
    const handleEpisodeClick = useCallback((data: {
        episodeNumber: number
        episodeName: string
        episodeOverview?: string
        airDate?: string
        still?: string
        seasonNumber: number
        seriesTmdbId: number | null
    }) => {
        const showItemId = seriesBaseItemId(renderItem?.itemId)
        pushNavEntry({
            kind: 'episode',
            seriesName: renderItem?.name || 'Series',
            seriesItemId: showItemId,
            seriesImdbId: showItemId?.startsWith('tt') ? showItemId : resolvedImdbId ?? undefined,
            seasonNumber: data.seasonNumber,
            episodeNumber: data.episodeNumber,
            episodeName: data.episodeName,
            episodeOverview: data.episodeOverview,
            airDate: data.airDate,
            still: data.still,
            seriesTmdbId: data.seriesTmdbId,
            seriesPoster: renderItem?.poster,
        })
    }, [renderItem?.name, renderItem?.poster, renderItem?.itemId, resolvedImdbId, pushNavEntry])

    const handleAccountClick = useCallback((accountId: string) => {
        pushNavEntry({ kind: 'account', accountId })
        setBioExpanded(false)
    }, [pushNavEntry])

    const handlePersonClick = useCallback((person: { name: string; photo?: string }, role: string) => {
        const personEntry: NavEntry = {
            kind: 'person',
            name: person.name,
            photo: person.photo,
            role,
            movies: [],
            series: [],
            anime: [],
            loading: true,
            activeTab: 'all',
        }

        pushNavEntry(personEntry)
        setBioExpanded(false)

        fetchPersonFilmography(person.name, filmographyFallbackFor(renderItem, role))
            .then(res => applyPersonResult(person.name, res))
            .catch(() => markPersonLoadFailed(person.name))
    }, [renderItem, applyPersonResult, markPersonLoadFailed, pushNavEntry])

    const handleSelectFilmFromFilmography = (film: FilmographyItem) => {
        const newItem: DetailItem = {
            itemId: film.id,
            type: film.type,
            name: film.title,
            poster: film.poster,
            year: film.year,
            voteAverage: film.voteAverage,
        }
        setActiveItem(newItem)
        pushNavEntry({ kind: 'item', item: newItem })
    }

    const handleSetFilmographyTab = (tab: 'all' | 'movies' | 'series' | 'anime') => {
        setNavStack(prev => {
            const next = [...prev]
            const lastIdx = next.length - 1
            if (lastIdx >= 0 && next[lastIdx].kind === 'person') {
                next[lastIdx] = { ...next[lastIdx], activeTab: tab }
            }
            return next
        })
    }

    const renderFilmographyTab = (tab: 'all' | 'movies' | 'series' | 'anime', label: string, count: number) => {
        if (currentEntry.kind !== 'person') return null
        const active = currentEntry.activeTab === tab
        return (
            <button
                type="button"
                data-theme-part="tab"
                data-state={active ? 'active' : 'inactive'}
                onClick={() => handleSetFilmographyTab(tab)}
                className={cn(
                    'flex min-h-[40px] flex-none items-center whitespace-nowrap rounded-full px-4 text-xs font-bold transition-all',
                    active ? heroTabActive : heroTabInactive
                )}
            >
                {label} ({count})
            </button>
        )
    }

    const trailerEmbedUrl = trailer ? youtubeEmbedUrl(trailer.youTubeId) : null
    const uniqueVideoKeyCount = meta?.videoList ? new Set(meta.videoList.map(v => validYouTubeKey(v.key)).filter(k => k !== null)).size : 0

    const handleNextTrailer = () => {
        if (!meta?.videoList || meta.videoList.length === 0) return
        const currentIndex = meta.videoList.findIndex(v => v.key === trailer?.youTubeId)
        for (let step = 1; step <= meta.videoList.length; step++) {
            const nextVid = meta.videoList[(currentIndex + step) % meta.videoList.length]
            if (!nextVid) continue
            const validKey = validYouTubeKey(nextVid.key)
            if (validKey === null || validKey === trailer?.youTubeId) continue
            setTrailer({ youTubeId: validKey, source: 'tmdb' })
            toast({
                title: 'Switched Clip',
                description: `Now playing: ${nextVid.name || nextVid.type}`,
            })
            return
        }
    }

    useEffect(() => {
        if (!open || !renderItem) return
        let active = true
        const cleanupAbort = new AbortController()
        const cinemetaAbort = new AbortController()
        performance.mark('detail:metadata:start')
        let metaEnded = false
        const markMetaEnd = () => {
            if (metaEnded) return
            metaEnded = true
            performance.mark('detail:metadata:end')
            performance.measure('detail:metadata', 'detail:metadata:start', 'detail:metadata:end')
        }
        const swrKey = buildActivityDetailKey({ itemId: renderItem.itemId, type: renderItem.type })
        const setMeta = (updater: (prev: CinemetaMeta | null) => CinemetaMeta | null) => applyMetaForOwner(swrKey, updater)
        applyMetaForOwner(swrKey, () => null)
        setMetaSourceRecord({ ownerKey: swrKey, sources: { cinemeta: false, tmdb: false } })
        setResolvedImdbId(null)
        setLoading(true)
        setFailed(false)
        setDescExpanded(false)
        setTrailer(null)
        setProviderRatings([])
        setSeriesTmdbId(null)
        setRetryingDetail(false)
        setHeroAttempt(0)
        setHeroReadySrc(null)
        setTitleBackdrop(undefined)

        // Instant SWR paint: show the cached detail first, then let the live
        // paths below (and the server SWR endpoint) progressively hydrate it.
        const paintCached = (cachedValue: CachedActivityDetail['value'] | null | undefined) => {
            const cachedMeta = cachedValue?.meta
            if (!active || !cachedMeta || !hasUsableDetailMeta(cachedMeta)) return
            setMeta(prev => mergeDetailMetaFromCinemeta(prev, cachedMeta))
            // Explicit stored or bundle sources win. Legacy entries without
            // sources fall back only to TMDB-exclusive rich fields, never to
            // a tmdbId alone (a Cinemeta answer can carry a moviedb id).
            const cachedSources = cachedDetailMetaSources({
                sources: cachedValue?.sources,
                bundle: cachedValue?.bundle as { sources?: DetailMetaSources } | undefined,
                meta: cachedMeta,
            })
            if (cachedSources.cinemeta || cachedSources.tmdb) {
                markMetaSource(swrKey, cachedSources)
            }
            setFailed(false)
        }
        paintCached(getDetailFromCache(swrKey)?.value)
        void getActivityDetailCached(swrKey).then(cached => paintCached(cached?.value)).catch(() => {})
        const prefetchSplit = splitTitleAndYear(renderItem.name ?? '', typeof renderItem.year === 'number' ? renderItem.year : undefined)
        void prefetchActivityDetail({
            itemId: renderItem.itemId,
            type: renderItem.type,
            name: prefetchSplit.title || renderItem.name,
            year: prefetchSplit.year,
        }).then(cached => paintCached(cached?.value)).catch(() => {})

        const parsedItemId = parseDetailItemId(renderItem.itemId)
        const cleanImdbId = parsedItemId.kind === 'imdb' ? parsedItemId.imdbId : null
        const cleanTmdbId = parsedItemId.kind === 'tmdb' ? parsedItemId.tmdbId : null
        const cleanTvdbId = parsedItemId.kind === 'tvdb' ? parsedItemId.tvdbId : null
        const preferTv = renderItem.type === 'series' || renderItem.type === 'anime' || renderItem.type === 'episode' || renderItem.type === 'tv'
        const mediaType = preferTv ? 'tv' as const : 'movie' as const
        const finishLoading = () => { if (active) { markMetaEnd(); setLoading(false) } }

        // Shared by every path: apply a TMDB answer without dropping what is shown.
        const applyTmdbMeta = (result: TmdbDetailsAsMetaResult, fetchExtras = true): boolean => {
            if (!active || !hasUsableDetailMeta(result.meta)) return false
            markMetaSource(swrKey, { tmdb: true })
            setMeta(prev => mergeDetailMetaFromTmdb(prev, {
                id: renderItem.itemId,
                ...result.meta,
            }))
            setFailed(false)
            if (result.imdbId) setResolvedImdbId(previous => previous ?? result.imdbId)
            if (result.meta.imdbRating) {
                const tmdbScore = parseFloat(result.meta.imdbRating)
                if (!isNaN(tmdbScore) && tmdbScore > 0) {
                    setProviderRatings(prev => mergeRatingsKeepExisting(prev, [{ source: 'tmdb', value: tmdbScore.toFixed(1) }]))
                }
            }
            const validTrailerKey = validYouTubeKey(result.trailerYouTubeId)
            if (validTrailerKey !== null) {
                setTrailer({ youTubeId: validTrailerKey, source: 'tmdb' })
            } else if (fetchExtras && result.imdbId) {
                resolveTrailerAsync({ imdbId: result.imdbId, type: renderItem.type })
                    .then(res => { if (active) setTrailer(prev => prev ?? res) })
                    .catch(() => { })
            }
            if (fetchExtras && result.imdbId) {
                fetchAdditionalRatings(result.imdbId)
                    .then(extra => {
                        if (active && extra.length > 0) setProviderRatings(prev => mergeRatingsKeepExisting(prev, extra))
                    })
                    .catch(() => { })
            }
            return true
        }

        // Last resort for a TMDB-only id: resolve an IMDb id, or search Cinemeta by name.
        const recoverViaCinemeta = async (preferredImdbId: string | null, fallbackName?: string): Promise<boolean> => {
            try {
                if (preferredImdbId?.startsWith('tt')) {
                    setResolvedImdbId(preferredImdbId)
                    const result = await traceAsync('cinemeta-fallback', () => resolveDetailMetadata(
                        () => fetchCinemetaDetailResult(preferredImdbId, renderItem.type, { interactive: true }),
                        {
                            signal: cleanupAbort.signal,
                            onBeforeRetry: () => clearCinemetaTransientBackoff(preferredImdbId, renderItem.type),
                        },
                    ))
                    if (!active) return false
                    if (!result || !hasUsableDetailMeta(result)) { setFailed(true); return false }
                    markMetaSource(swrKey, { cinemeta: true })
                    setMeta(prev => mergeDetailMetaFromCinemeta(prev, result))
                    setFailed(false)
                    resolveTrailerAsync({ imdbId: preferredImdbId, type: renderItem.type, cinemetaMeta: result })
                        .then(res => { if (active) setTrailer(prev => prev ?? res) })
                        .catch(() => { })
                    fetchAdditionalRatings(preferredImdbId)
                        .then(extra => {
                            if (active && extra.length > 0) setProviderRatings(prev => mergeRatingsKeepExisting(prev, extra))
                        })
                        .catch(() => { })
                    return true
                }
                if (!fallbackName) { if (active) setFailed(true); return false }
                const searchType = mediaType === 'tv' ? 'series' : 'movie'
                const fallbackSplit = splitTitleAndYear(fallbackName, typeof renderItem.year === 'number' ? renderItem.year : undefined)
                const metas = await searchCinemeta(fallbackSplit.title || fallbackName, cleanupAbort.signal, searchType)
                if (!active) return false
                const match = pickCinemetaSearchMatch(metas, fallbackSplit.title || fallbackName, searchType, fallbackSplit.year)
                if (!match?.id || !String(match.id).startsWith('tt')) { if (active) setFailed(true); return false }
                setResolvedImdbId(String(match.id))
                const cinemetaResult = await traceAsync('cinemeta-search', () => resolveDetailMetadata(
                    () => fetchCinemetaDetailResult(String(match.id), renderItem.type, { interactive: true }),
                    {
                        signal: cleanupAbort.signal,
                        onBeforeRetry: () => clearCinemetaTransientBackoff(String(match.id), renderItem.type),
                    },
                ))
                if (!active) return false
                if (!cinemetaResult || !hasUsableDetailMeta(cinemetaResult)) { setFailed(true); return false }
                markMetaSource(swrKey, { cinemeta: true })
                setMeta(prev => mergeDetailMetaFromCinemeta(prev, cinemetaResult))
                setFailed(false)
                resolveTrailerAsync({ imdbId: String(match.id), type: renderItem.type, cinemetaMeta: cinemetaResult })
                    .then(res => { if (active) setTrailer(prev => prev ?? res) })
                    .catch(() => { })
                fetchAdditionalRatings(String(match.id))
                    .then(extra => {
                        if (active && extra.length > 0) setProviderRatings(prev => mergeRatingsKeepExisting(prev, extra))
                    })
                    .catch(() => { })
                return true
            } catch {
                if (active) setFailed(true)
                return false
            }
        }

        // A keyed title search can turn a name-only failure into full TMDB detail.
        const recoverByTitle = async (): Promise<boolean> => {
            const rawTitle = renderItem.name?.trim()
            if (!rawTitle || !active) return false
            const split = splitTitleAndYear(rawTitle, typeof renderItem.year === 'number' ? renderItem.year : undefined)
            const title = split.title || rawTitle
            const year = split.year
            const match = await fetchTmdbArtworkByTitle(title, year, renderItem.type).catch(() => undefined)
            if (!active || !match?.tmdbId) return false
            const result = await traceAsync('tmdb-title', () => fetchTmdbDetailsAsMeta(match.tmdbId, mediaType, cleanupAbort.signal))
                .catch(() => null)
            if (!active || !result) return false
            if (mediaType === 'tv') setSeriesTmdbId(match.tmdbId)
            return applyTmdbMeta(result)
        }

        const tvdbRemoteIds = async (tvdbId: number): Promise<{ imdbId?: string; tmdbId?: number }> => {
            const payload = await apiGet<{ data?: { remoteIds?: Array<{ id?: string; type?: number; sourceName?: string }> } }>(
                `/metadata/tvdb/series/${tvdbId}/extended`, cleanupAbort.signal,
            ).catch(() => null)
            const remoteIds = Array.isArray(payload?.data?.remoteIds) ? payload.data.remoteIds : []
            let imdbId: string | undefined
            let tmdbId: number | undefined
            for (const remote of remoteIds) {
                const value = typeof remote?.id === 'string' ? remote.id.trim() : ''
                if (!value) continue
                const source = (remote.sourceName ?? '').toLowerCase()
                const type = typeof remote.type === 'number' ? remote.type : undefined
                if (!imdbId && /^tt\d+$/i.test(value) && (source === 'imdb' || type === 2)) imdbId = value.toLowerCase()
                if (!tmdbId && /^\d+$/.test(value) && (source.includes('themoviedb') || source === 'tmdb' || type === 10 || type === 12)) tmdbId = Number(value)
            }
            return { imdbId, tmdbId }
        }

        // A tvdb id is a native id: resolve its remote ids before falling back to a name.
        const recoverFromTvdb = async (tvdbId: number): Promise<boolean> => {
            const remote = await tvdbRemoteIds(tvdbId)
            if (!active) return false
            if (remote.tmdbId) {
                const result = await fetchTmdbDetailsAsMeta(remote.tmdbId, mediaType, cleanupAbort.signal).catch(() => null)
                if (!active) return false
                if (result && applyTmdbMeta(result)) {
                    if (mediaType === 'tv') setSeriesTmdbId(remote.tmdbId)
                    return true
                }
            }
            if (remote.imdbId) return recoverViaCinemeta(remote.imdbId, renderItem.name)
            return false
        }

        if (cleanTmdbId !== null) {
            // Path A: tmdb:ID - render TMDB immediately, Cinemeta only as fallback.
            const tmdbId = cleanTmdbId
            if (mediaType === 'tv') setSeriesTmdbId(tmdbId)
            traceAsync('tmdb-direct', () => fetchTmdbDetailsAsMeta(tmdbId, mediaType, cleanupAbort.signal))
                .then(result => {
                    if (!active) return
                    if (!applyTmdbMeta(result)) throw new Error('TMDB returned empty')
                    finishLoading()
                })
                .catch(async (err) => {
                    if (!active) return
                    if (import.meta.env.DEV) console.warn('[ActivityDetail] TMDB path failed, trying Cinemeta fallback:', err)
                    const fallbackImdb = await fetchTmdbImdbId(tmdbId, mediaType, cleanupAbort.signal).catch(() => null)
                    await recoverViaCinemeta(fallbackImdb, renderItem.name)
                })
                .finally(finishLoading)

        } else if (cleanImdbId !== null) {
            // Path B: tt* - Cinemeta and TMDB are independent; the first usable answer renders.
            const imdbId = cleanImdbId
            let settled = 0
            let delivered = false
            const markDelivered = () => {
                if (!active || delivered) return false
                delivered = true
                setFailed(false)
                finishLoading()
                return true
            }
            const deliver = (candidate: CinemetaMeta | null | undefined) => hasUsableDetailMeta(candidate) && markDelivered()
            const settle = () => {
                settled++
                if (!active || delivered || settled < 2) return
                setFailed(true)
                finishLoading()
            }

            const cinemetaPromise = traceAsync('cinemeta', () => resolveDetailMetadata(
                () => fetchCinemetaDetailResult(imdbId, renderItem.type, { interactive: true }),
                {
                    signal: cinemetaAbort.signal,
                    onBeforeRetry: () => clearCinemetaTransientBackoff(imdbId, renderItem.type),
                },
            ))

            // The row's own TMDB id wins over find-by-IMDb: a stub IMDb id must not pin the artwork to nothing.
            const rowTmdbId = typeof renderItem.tmdbId === 'number' && renderItem.tmdbId > 0 ? renderItem.tmdbId : undefined
            // Shared with the trailer fallback so a missing Cinemeta trailer reuses this request
            // instead of issuing a second TMDB details call for the same title.
            let tmdbDetailsPromise: Promise<{ trailerYouTubeId?: string | null } | null> | null = null
            const enrichFromTmdb = async (tmdbNumericId: number, type: 'movie' | 'tv', fresh = false): Promise<boolean> => {
                const request = fetchTmdbDetailsAsMeta(tmdbNumericId, type, cleanupAbort.signal, fresh ? { fresh: true } : undefined)
                tmdbDetailsPromise = request
                const result = await traceAsync('tmdb-enrich', () => request)
                if (!active) return false
                const applied = applyTmdbMeta(result, false)
                if (applied) cinemetaAbort.abort()
                return applied
            }
            if (rowTmdbId && mediaType === 'tv') setSeriesTmdbId(rowTmdbId)
            // A null find is transient: the helper retries it fresh, and an empty
            // row details result falls through to find, then title lookup.
            void resolveImdbTmdbDetail({
                rowTmdbId,
                rowMediaType: mediaType,
                isActive: () => active,
                find: async (fresh) => {
                    const data = await findTmdbByImdb(imdbId, cleanupAbort.signal, fresh ? { fresh: true } : undefined)
                    if (!active || data === null) return null
                    const picked = pickTmdbIdFromFind(data, preferTv)
                    if (!picked) return null
                    if (picked.via !== 'movie') setSeriesTmdbId(picked.tmdbId)
                    return { tmdbId: picked.tmdbId, mediaType: picked.mediaType }
                },
                fetchDetails: (tmdbNumericId, type, fresh) => enrichFromTmdb(tmdbNumericId, type, fresh),
                recoverByTitle: () => recoverByTitle(),
            })
                .catch(() => false)
                .then(applied => {
                    if (applied) markDelivered()
                    return applied
                })
                .finally(settle)

            // Kick off PMDB and additional ratings (MDBList / RT / Metacritic) in parallel
            traceAsync('pmdb', () => getPmdbRatingFromImdb(imdbId, renderItem.type))
                .then(r => {
                    if (import.meta.env?.DEV) console.log('[trace] pmdb result:', r ? `score=${r.score}` : 'null')
                    if (!active || !r || r.score === null) return
                    const score = r.score.toFixed(1)
                    setProviderRatings(prev => mergeRatingsKeepExisting(prev, [{ source: 'pmdb', value: score }]))
                })
                .catch(() => { })

            traceAsync('ratings', () => fetchAdditionalRatings(imdbId))
                .then(extra => {
                    if (!active || extra.length === 0) return
                    setProviderRatings(prev => mergeRatingsKeepExisting(prev, extra))
                })
                .catch(() => { })

            apiGet<CinemetaReview[]>(`/metadata/comments?imdbId=${encodeURIComponent(imdbId)}&type=${encodeURIComponent(renderItem.type || '')}`)
                .then(serverComments => {
                    if (!active || !Array.isArray(serverComments) || serverComments.length === 0) return
                    setMeta(prev => {
                        const base = prev ?? {} as CinemetaMeta
                        const existing = base.reviewsList || []
                        const combined = [...existing]
                        for (const r of serverComments) {
                            if (!combined.some(x => x.id === r.id || (x.author === r.author && x.content === r.content))) {
                                combined.push(r)
                            }
                        }
                        return { ...base, reviewsList: combined }
                    })
                })
                .catch(() => { })

            cinemetaPromise
                .then(result => {
                    if (!active) return
                    if (result) {
                        if (hasUsableDetailMeta(result)) markMetaSource(swrKey, { cinemeta: true })
                        setMeta(prev => mergeDetailMetaFromCinemeta(prev, result))
                        if (result.tmdbId && (renderItem.type === 'series' || renderItem.type === 'anime' || renderItem.type === 'episode')) {
                            setSeriesTmdbId(result.tmdbId)
                        }
                    }
                    resolveTrailerAsync({ imdbId, type: renderItem.type, cinemetaMeta: result, tmdbDetails: tmdbDetailsPromise })
                        .then(res => { if (active) setTrailer(prev => prev ?? res) })
                        .catch(() => { })
                    if (deliver(result)) cinemetaAbort.abort()
                })
                .catch(() => { })
                .finally(settle)

        } else if (cleanTvdbId !== null) {
            // Path A2: tvdb:ID - TMDB find by external id, then TVDB remote ids, then a title.
            const tvdbId = cleanTvdbId
            const rowTmdbId = typeof renderItem.tmdbId === 'number' && renderItem.tmdbId > 0 ? renderItem.tmdbId : undefined
            const findFromExternal = async (fresh: boolean) => {
                const data = await findTmdbByExternalId(String(tvdbId), 'tvdb_id', cleanupAbort.signal, fresh ? { fresh: true } : undefined)
                if (!active || data === null) return undefined
                return pickTmdbIdFromFind(data, preferTv) ?? null
            }
            const run = async () => {
                if (rowTmdbId) {
                    if (mediaType === 'tv') setSeriesTmdbId(rowTmdbId)
                    const result = await traceAsync('tmdb-direct', () => fetchTmdbDetailsAsMeta(rowTmdbId, mediaType, cleanupAbort.signal)).catch(() => null)
                    if (active && result && applyTmdbMeta(result)) return
                } else {
                    const first = await findFromExternal(false)
                    const resolved = first === null ? await findFromExternal(true) : first
                    if (resolved) {
                        if (mediaType === 'tv') setSeriesTmdbId(resolved.tmdbId)
                        const result = await fetchTmdbDetailsAsMeta(resolved.tmdbId, resolved.mediaType, cleanupAbort.signal).catch(() => null)
                        if (active && result && applyTmdbMeta(result)) return
                    }
                }
                if (await recoverFromTvdb(tvdbId)) return
                if (await recoverByTitle()) return
                await recoverViaCinemeta(null, renderItem.name)
            }
            void run().finally(finishLoading)

        } else {
            // Path C: unknown ID - row TMDB id, then a unique TMDB title, then Cinemeta by name.
            const rowTmdbId = typeof renderItem.tmdbId === 'number' && renderItem.tmdbId > 0 ? renderItem.tmdbId : undefined
            const run = async () => {
                if (rowTmdbId) {
                    if (mediaType === 'tv') setSeriesTmdbId(rowTmdbId)
                    const result = await traceAsync('tmdb-direct', () => fetchTmdbDetailsAsMeta(rowTmdbId, mediaType, cleanupAbort.signal)).catch(() => null)
                    if (active && result && applyTmdbMeta(result)) return
                }
                if (await recoverByTitle()) return
                await recoverViaCinemeta(null, renderItem.name)
            }
            void run().finally(finishLoading)
        }

        return () => { active = false; cleanupAbort.abort(); cinemetaAbort.abort() }
    }, [open, renderItem, applyMetaForOwner, markMetaSource])

    // Persist whatever usable detail landed so the next open paints instantly.
    // The atomic owner tuple is the guard: meta is only non-null when its
    // owner key matches the current item key, so a successor item can never
    // inherit (or persist) the predecessor meta, nested drill-downs included.
    useEffect(() => {
        if (!open || !hasUsableDetailMeta(meta) || !renderItem?.itemId || !metaRecord || !currentMetaKey) return
        if (metaRecord.ownerKey !== currentMetaKey) return
        const sources = metaSourceRecord && metaSourceRecord.ownerKey === currentMetaKey ? metaSourceRecord.sources : undefined
        void putDetailToCache(currentMetaKey, { meta: metaRecord.meta as CinemetaMeta, sources }).catch(() => {})
    }, [open, meta, metaRecord, metaSourceRecord, currentMetaKey, renderItem?.itemId])

    const handleRetryDetail = useCallback(async () => {
        if (!renderItem?.itemId || retryingDetail) return
        const retryItem = renderItem
        const retryKey = currentMetaKey
        if (!retryKey) return
        setRetryingDetail(true)
        try {
            const retrySplit = splitTitleAndYear(retryItem.name ?? '', typeof retryItem.year === 'number' ? retryItem.year : undefined)
            const bundle = await fetchServerActivityDetail(
                {
                    itemId: retryItem.itemId,
                    type: retryItem.type,
                    name: retrySplit.title || retryItem.name,
                    year: retrySplit.year,
                },
                { fresh: true },
            )
            // Navigation guard: a late retry for a previous item must never
            // overwrite (or persist into) the successor now on screen.
            if (activeMetaKeyRef.current !== retryKey) return
            const freshMeta = bundleToCinemetaMeta(bundle)
            // Identity guard: fold the row TMDB id (when the key carries only
            // an IMDb id) into the checked key so a conflicting tmdbId is
            // rejected by the same validator the cache uses, before apply.
            const identityKey = typeof retryItem.tmdbId === 'number' && !retryKey.includes(':tmdb:')
                ? `${retryKey}:tmdb:${retryItem.tmdbId}`
                : retryKey
            if (freshMeta && !detailMetaIdentityMismatch(identityKey, { meta: freshMeta, bundle })) {
                const bundleSources = cachedDetailMetaSources({ bundle, meta: freshMeta })
                const priorSources = metaSourceRecord && metaSourceRecord.ownerKey === retryKey ? metaSourceRecord.sources : { cinemeta: false, tmdb: false }
                const retrySources: DetailMetaSources = {
                    cinemeta: priorSources.cinemeta || bundleSources.cinemeta,
                    tmdb: priorSources.tmdb || bundleSources.tmdb,
                }
                if (retrySources.cinemeta || retrySources.tmdb) {
                    markMetaSource(retryKey, retrySources)
                }
                applyMetaForOwner(retryKey, prev => mergeDetailMetaFromTmdb(prev, freshMeta))
                setFailed(false)
                void putDetailToCache(retryKey, { meta: freshMeta, bundle, sources: retrySources }).catch(() => {})
            }
        } catch {
            /* keep the existing fallback banner */
        } finally {
            setRetryingDetail(false)
        }
    }, [renderItem, retryingDetail, applyMetaForOwner, currentMetaKey, markMetaSource, metaSourceRecord])

    const cast = useMemo(() => getCast(meta), [meta])
    const crew = useMemo(() => getCrew(meta), [meta])

    const artwork = renderItem ? detailArtwork({
        itemId: renderItem.itemId,
        itemPoster: renderItem.poster,
        itemBackdrop: renderItem.backdrop,
        metaPoster: meta?.poster,
        metaBackground: meta?.background,
        resolvedImdbId: resolvedImdbId ?? undefined,
        tmdbId: renderItem.tmdbId,
    }) : undefined
    // Production year from resolved metadata; only a real release year may gate the search.
    const titleSearchYear = useMemo(() => {
        const parsed = Number.parseInt(`${meta?.released ?? meta?.year ?? ''}`.slice(0, 4), 10)
        return Number.isFinite(parsed) && parsed > 1900 ? parsed : undefined
    }, [meta?.released, meta?.year])
    // Hero art's own strict last resort: the title search backdrop joins only after
    // the row backdrop and metadata enrichment (including the row TMDB id) came
    // back with nothing, and only as the final candidate in the error chain.
    useEffect(() => {
        const rawTitle = renderItem?.name?.trim()
        if (!open || !renderItem || !rawTitle || loading || meta?.background || renderItem.backdrop) {
            setTitleBackdrop(undefined)
            return
        }
        const split = splitTitleAndYear(rawTitle, titleSearchYear)
        const title = split.title || rawTitle
        let active = true
        void fetchTmdbArtworkByTitle(title, split.year, renderItem.type).then(match => {
            if (active) setTitleBackdrop(match?.backdropUrl)
        })
        return () => { active = false }
    }, [open, renderItem, loading, meta?.background, titleSearchYear])
    const backgroundCandidates = artwork
        ? [...artwork.backgroundCandidates, ...(titleBackdrop && !artwork.backgroundCandidates.includes(titleBackdrop) ? [titleBackdrop] : [])]
        : []
    const backgroundKey = backgroundCandidates.join('|')
    // A new candidate list (e.g. the TMDB backdrop landing) restarts the hero chain.
    useEffect(() => { setHeroAttempt(0) }, [backgroundKey])

    // Artwork colour: the pinned bar tint, Play popover glass and section
    // accents take the poster's dominant colour, muted into the card (title
    // contrast kept >= 4.5:1). The Play pill itself stays theme primary.
    // No-CORS poster hosts leave the neutral card chrome.
    // The async result is keyed by source url + theme, so a previous entry's
    // colour can never render for a new entry and a theme switch re-derives
    // against the fresh card/foreground tokens instead of stale ones.
    const [asyncArtworkChrome, setAsyncArtworkChrome] = useState<{ url: string; theme: typeof theme; chrome: ArtworkChrome | null } | null>(null)
    const posterUrl = artwork?.posterSrc ?? null
    // The bar tint follows the CURRENT nav entry only: a person view resolves its own
    // photo (neutral when there is none) and never keeps the previous entry's poster colour.
    const personPhotoUrl = currentEntry?.kind === 'person' && currentEntry.photo
        ? (currentEntry.photo.startsWith('http') ? currentEntry.photo : `${TMDB_PROFILE_BASE}${currentEntry.photo}`)
        : null
    const chromeSourceUrl = currentEntry?.kind === 'person' ? personPhotoUrl : posterUrl
    // Synchronous cache hit on (re)open: the artwork-derived bar tint and
    // accents are right on the first frame instead of flashing neutral for
    // one frame while the already-resolved promise settles. Cache misses
    // stay null here and only the async effect below fills them in.
    const cachedArtworkChrome = useMemo<ArtworkChrome | null>(() => {
        if (!open || !chromeSourceUrl) return null
        const dominant = peekDominantColorFromImageUrl(chromeSourceUrl)
        if (!dominant) return null
        const { card, fg } = themeSurfaceColors()
        return deriveArtworkChrome(dominant, card, fg)
        // eslint-disable-next-line react-hooks/exhaustive-deps -- theme/customThemes appear only as invalidation keys: the memo re-reads the live theme tokens via themeSurfaceColors()
    }, [open, chromeSourceUrl, theme, customThemes])
    const artworkChrome: ArtworkChrome | null = !open || !chromeSourceUrl
        ? null
        : asyncArtworkChrome && asyncArtworkChrome.url === chromeSourceUrl && asyncArtworkChrome.theme === theme
            ? asyncArtworkChrome.chrome
            : asyncArtworkChrome?.url === chromeSourceUrl
                // Same poster, new theme: hold neutral until the effect below
                // re-derives with the just-applied theme tokens.
                ? null
                : cachedArtworkChrome
    useEffect(() => {
        if (!open) { setAsyncArtworkChrome(null); return }
        if (!chromeSourceUrl) { setAsyncArtworkChrome(null); return }
        let active = true
        const applyDominant = (dominant: ReturnType<typeof peekDominantColorFromImageUrl>) => {
            if (!active) return
            if (!dominant) { setAsyncArtworkChrome({ url: chromeSourceUrl, theme, chrome: null }); return }
            const { card, fg } = themeSurfaceColors()
            setAsyncArtworkChrome({ url: chromeSourceUrl, theme, chrome: deriveArtworkChrome(dominant, card, fg) })
        }
        const peeked = peekDominantColorFromImageUrl(chromeSourceUrl)
        if (peeked !== undefined) {
            applyDominant(peeked)
            return () => { active = false }
        }
        void dominantColorFromImageUrl(chromeSourceUrl).then(applyDominant)
        return () => { active = false }
    }, [open, chromeSourceUrl, theme, customThemes])

    // Pinned-bar controls: the solid card bar always takes the theme foreground
    // with its contrasting focus ring.
    const barControlTone = 'text-foreground focus-visible:ring-ring/60'

    const renderBarHistory = () => (navStack.length > 1 || forwardStack.length > 0) ? (
        <div className="relative flex shrink-0 items-center gap-1">
            <button
                type="button"
                data-theme-part="button"
                data-bar-back=""
                onClick={handleGoBack}
                disabled={navStack.length <= 1}
                aria-label={previousEntry ? `Back to ${previousTitle}` : 'Back'}
                className={cn('pointer-events-auto relative flex h-11 w-11 items-center justify-center rounded-full transition-all hover:scale-105 active:scale-95 motion-reduce:transition-none motion-reduce:hover:scale-100 focus-visible:outline-none focus-visible:ring-2 disabled:pointer-events-none disabled:opacity-35 sm:h-9 sm:w-9', barControlTone)}
            >
                <ArrowLeft className="h-4 w-4" />
                <span className="sr-only">{previousEntry ? `Back to ${previousTitle}` : 'Back'}</span>
            </button>
            <button
                type="button"
                data-theme-part="button"
                data-bar-forward=""
                onClick={handleGoForward}
                disabled={forwardStack.length === 0}
                aria-label="Forward"
                className={cn('pointer-events-auto relative flex h-11 w-11 items-center justify-center rounded-full transition-all hover:scale-105 active:scale-95 motion-reduce:transition-none motion-reduce:hover:scale-100 focus-visible:outline-none focus-visible:ring-2 disabled:pointer-events-none disabled:opacity-35 sm:h-9 sm:w-9', barControlTone)}
            >
                <ArrowRight className="h-4 w-4" />
                <span className="sr-only">Forward</span>
            </button>
        </div>
    ) : null

    if (!renderItem) return null

    const title = meta?.name?.trim() || renderItem.name || 'Unknown Title'
    // The person and media pinned bars render the same round close button.
    const renderBarCloseButton = () => (
        <button
            ref={barCloseRef}
            type="button"
            data-theme-part="button"
            onClick={() => onOpenChange(false)}
            aria-label="Close"
            className={cn('pointer-events-auto relative flex h-11 w-11 shrink-0 items-center justify-center rounded-full border shadow-md backdrop-blur-sm transition-all hover:scale-105 active:scale-95 motion-reduce:transition-none motion-reduce:hover:scale-100 focus-visible:outline-none focus-visible:ring-2 sm:h-9 sm:w-9', isLight ? 'border-border/60 bg-card/90 text-foreground hover:bg-muted focus-visible:ring-ring/40' : 'border-white/15 bg-black/50 text-white/90 hover:bg-black/75 focus-visible:ring-white/40')}
        >
            <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
            <span className="sr-only">Close</span>
        </button>
    )
    // A fresh object per call keeps the play button's prop identity as before.
    const buildPlayItem = () => ({
        itemId: renderItem.itemId,
        type: renderItem.type,
        name: title,
        season: renderItem.season,
        episode: renderItem.episode,
        tmdbId: renderItem.tmdbId,
        sourceConnectionId: renderItem.sourceConnectionId,
        mediaTargets: renderItem.mediaTargets,
        externalId: appExternalId,
        startPositionTicks,
    })
    const dialogLabel = !currentEntry || currentEntry.kind === 'item'
        ? title
        : currentEntry.kind === 'person'
            ? currentEntry.name
            : currentEntry.kind === 'episode'
                ? currentEntry.seriesName
                : maskedAccountLabel(accounts.find(a => a.id === currentEntry.accountId))
    const { posterSrc, posterItemId, posterTmdbId } = artwork!
    const background = backgroundCandidates[heroAttempt]
    const heroReady = !!background && heroReadySrc === background
    // Artwork-coloured section accent; null keeps the theme's primary.
    const sectionAccent = artworkChrome ? { color: rgbCss(artworkChrome.accent) } : undefined
    // Each hero renders the same src twice (glow + image); a failure advances past that candidate once.
    const advanceHero = () => setHeroAttempt(value => (value === heroAttempt ? value + 1 : value))
    const year = getYear(meta, renderItem)
    const genres = getGenres(meta, renderItem)
    const description = meta?.description?.trim() || renderItem.description?.trim() || ''
    const rawVoteAverage = typeof renderItem.voteAverage === 'number' && renderItem.voteAverage > 0
        ? renderItem.voteAverage.toFixed(1)
        : undefined

    const imdbRating = meta?.imdbRating?.trim() || rawVoteAverage
    const runtime = meta?.runtime?.trim()

    const ratingMap = new Map<string, ProviderRating>()
    if (imdbRating) {
        ratingMap.set('imdb', { source: 'imdb', value: imdbRating })
    }
    const metaTmdbRating = meta?.tmdbRating?.trim() || rawVoteAverage
    if (metaTmdbRating && !ratingMap.has('tmdb')) {
        ratingMap.set('tmdb', { source: 'tmdb', value: metaTmdbRating })
    }
    for (const r of providerRatings) {
        if (!ratingMap.has(r.source)) {
            ratingMap.set(r.source, r)
        }
    }
    const allRatings = Array.from(ratingMap.values())

    const hasTraktOrLetterboxd = providerRatings.some(r => r.source === 'trakt' || r.source === 'letterboxd')
    const dataSources = detailDataSourceLabels({ sources: metaSources, meta, hasTraktOrLetterboxd })

    const canCollapse = description.length > DESCRIPTION_COLLAPSE_LENGTH

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent
                className={cn(
                    // Override the built-in DialogContent base styles (grid, gap-4, p-4/p-6, max-w-lg, max-h)
                    '!grid-cols-none !gap-0 !p-0',
                    // Structure
                    'flex flex-col overflow-hidden',
                    '!h-[92vh] supports-[height:1dvh]:!h-[92dvh] !max-h-[92vh] supports-[height:1dvh]:!max-h-[92dvh] rounded-t-3xl',
                    'sm:!max-w-6xl sm:!max-h-[92vh] supports-[height:1dvh]:sm:!max-h-[92dvh] sm:!h-auto text-card-foreground',
                )}
                hideClose
            >
                <DialogTitle className="sr-only">{dialogLabel || 'Details'}</DialogTitle>
                <DialogBack active={navStack.length > 1} onBack={handleGoBack} />
                <DialogAltHistory
                    active={open && (navStack.length > 1 || forwardStack.length > 0)}
                    canBack={navStack.length > 1}
                    canForward={forwardStack.length > 0}
                    onBack={handleGoBack}
                    onForward={handleGoForward}
                />
                {currentEntry?.kind === 'person' ? (
                    /* ══ PERSON FILMOGRAPHY VIEW (Separated Movies, Series & Anime) ══════════════════ */
                    // pt-0.5 keeps scrolled content off the sheet's top edge row, mirroring the title sheet.
                    <div className="relative flex min-h-0 flex-1 flex-col pt-0.5">
                        {/* Pinned person bar: the title sheet's machinery (sheet history, iOS handoff, joined pills) */}
                        <div
                            ref={barRef}
                            data-slim-bar=""
                            data-person-bar=""
                            data-sheet-drag-zone=""
                            className="group/bar pointer-events-none absolute inset-x-0 top-0 z-40 flex h-14 items-center gap-2 pl-2 pr-3 sm:pl-3"
                            style={{ '--bar-bg': 0, '--bar-title': 0 } as CSSProperties}
                        >
                            <PinnedBarMaterial />
                            {/* Round back/forward pair, reachable at any scroll depth */}
                            {renderBarHistory()}
                            {/* Small photo and name fade in only after the large name fades out */}
                            <div aria-hidden={!barShown.title} className="relative flex min-w-0 flex-1 items-center gap-2">
                                <div
                                    data-bar-photo=""
                                    className="relative h-7 w-7 shrink-0 overflow-hidden rounded-full bg-muted ring-1 ring-border/40"
                                    style={{ opacity: 'var(--bar-title)', transform: 'scale(calc(0.85 + 0.15 * var(--bar-title)))' } as CSSProperties}
                                >
                                    {currentEntry.photo ? (
                                        <img
                                            src={currentEntry.photo.startsWith('http') ? currentEntry.photo : `${TMDB_PROFILE_BASE}${currentEntry.photo}`}
                                            alt=""
                                            className="h-full w-full object-cover"
                                            loading="lazy"
                                        />
                                    ) : (
                                        <CastInitials name={currentEntry.name} />
                                    )}
                                </div>
                                <p ref={barTitleRef} data-bar-title="" className="min-w-0 flex-1 truncate text-xs font-bold text-foreground sm:text-sm" style={{ opacity: 'var(--bar-title)' }}>{currentEntry.name}</p>
                            </div>
                            {renderBarCloseButton()}
                        </div>

                        <div ref={setDetailScrollRef} className="scrollbar-hide min-h-0 flex-1 overflow-y-auto overscroll-contain" data-detail-scroll="">
                            <div className="overflow-x-clip">
                        {/* Person Header scrolls; the bar replaces it once the name fades out */}
                        <div data-sheet-drag-zone="" className={cn('relative px-4 pb-4 pt-14 sm:px-8 sm:pb-5 sm:pt-[60px]', isLight ? 'bg-muted/50 text-foreground' : 'bg-card text-white')}>
                            <div ref={personHeroRef} className="flex items-start gap-3 sm:gap-6">
                                {/* Person Avatar */}
                                <div className="relative h-20 w-20 shrink-0 overflow-hidden rounded-full border-2 border-primary/60 bg-muted shadow-2xl sm:h-24 sm:w-24">
                                    {currentEntry.photo ? (
                                        <img
                                            src={currentEntry.photo.startsWith('http') ? currentEntry.photo : `${TMDB_PROFILE_BASE}${currentEntry.photo}`}
                                            alt={currentEntry.name}
                                            className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
                                        />
                                    ) : (
                                        <CastInitials name={currentEntry.name} />
                                    )}
                                </div>

                                <div className="flex-1 min-w-0">
                                    <div className="flex flex-wrap items-center gap-2">
                                        <span data-theme-part="badge" className="rounded-md bg-primary/85 px-2 py-0.5 text-[11px] font-bold uppercase tracking-widest text-primary-foreground">
                                            {currentEntry.knownFor || currentEntry.role || 'Filmography'}
                                        </span>
                                    </div>
                                    <div ref={personHeroTitleRef}>
                                        <h2 style={heroTitleFadeStyle} className={cn('mt-1 text-xl font-extrabold sm:text-2xl tracking-tight sm:text-4xl', isLight ? 'text-foreground' : 'text-white')}>
                                            {currentEntry.name}
                                        </h2>
                                    </div>

                                    {/* Birth / Age / Place Info */}
                                    {(() => {
                                        const birthInfo = formatPersonBirthInfo(currentEntry.birthday, currentEntry.placeOfBirth, currentEntry.deathday)
                                        return birthInfo ? (
                                            <p className={cn('mt-1 text-xs font-medium', isLight ? 'text-muted-foreground' : 'text-white/80')}>
                                                {birthInfo}
                                            </p>
                                        ) : null
                                    })()}

                                    <p className={cn('mt-1 text-xs', isLight ? 'text-muted-foreground/70' : 'text-white/60')}>
                                        {currentEntry.loading
                                            ? 'Loading filmography...'
                                            : `${currentEntry.movies.length} Movies · ${currentEntry.series.length} TV Series${currentEntry.anime.length > 0 ? ` · ${currentEntry.anime.length} Anime` : ''}`
                                        }
                                    </p>
                                </div>
                            </div>

                            {/* Biography Card */}
                            {currentEntry.biography && (
                                <div data-theme-part="panel" className={cn('mt-4 rounded-xl border p-2.5 sm:p-3.5 text-xs leading-relaxed backdrop-blur-sm sm:text-sm', isLight ? 'border-border/40 bg-muted/30 text-muted-foreground' : 'border-white/10 bg-white/5 text-white/90')}>
                                    <p className={cn(!bioExpanded && 'line-clamp-3 sm:line-clamp-4')}>
                                        {currentEntry.biography}
                                    </p>
                                    {currentEntry.biography.length > 220 && (
                                        <button
                                            type="button"
                                            data-theme-part="button"
                                            onClick={() => setBioExpanded(!bioExpanded)}
                                            className="mt-1.5 inline-flex items-center gap-1 text-xs font-bold text-primary hover:underline"
                                        >
                                            {bioExpanded ? (
                                                <>Show Less <ChevronUp className="h-3 w-3" /></>
                                            ) : (
                                                <>Read Biography <ChevronDown className="h-3 w-3" /></>
                                            )}
                                        </button>
                                    )}
                                </div>
                            )}
                        </div>

                        {/* Category Filter Tabs: stick under the pinned bar and join it, like the episodes header */}
                        {!currentEntry.loading && (currentEntry.movies.length > 0 || currentEntry.series.length > 0 || currentEntry.anime.length > 0) && (
                            <div
                                data-person-pills=""
                                data-horizontal-scroll=""
                                data-joined={barJoined ? 'true' : undefined}
                                className={cn(
                                    'sticky top-[3.25rem] z-20 -mx-4 flex items-center gap-2 overflow-x-auto overscroll-contain px-4 pb-3 pt-3 scrollbar-hide sm:-mx-6 sm:px-6',
                                    barJoined
                                        ? 'border-b border-[color:var(--chrome-line)] bg-card shadow-[0_10px_24px_-12px_rgba(0,0,0,0.45)]'
                                        : 'border-b border-border/50 bg-card',
                                )}
                            >
                                {renderFilmographyTab('all', 'All', currentEntry.movies.length + currentEntry.series.length + currentEntry.anime.length)}
                                {currentEntry.movies.length > 0 && renderFilmographyTab('movies', 'Movies', currentEntry.movies.length)}
                                {currentEntry.series.length > 0 && renderFilmographyTab('series', 'TV Series', currentEntry.series.length)}
                                {currentEntry.anime.length > 0 && renderFilmographyTab('anime', 'Anime', currentEntry.anime.length)}
                            </div>
                        )}

                        {/* Filmography Posters Grid Body */}
                        <div className="space-y-6 px-4 py-4 sm:space-y-8 sm:px-6 sm:py-6">
                            {currentEntry.loading ? (
                                <div className="grid grid-cols-2 gap-3 sm:gap-4 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6">
                                    {Array.from({ length: 12 }).map((_, i) => (
                                        <div key={i} className="space-y-2">
                                            <Skeleton className="aspect-[2/3] w-full rounded-xl" />
                                            <Skeleton className="h-3 w-3/4 rounded" />
                                        </div>
                                    ))}
                                </div>
                            ) : currentEntry.movies.length === 0 && currentEntry.series.length === 0 && currentEntry.anime.length === 0 ? (
                                <div className="flex h-64 flex-col items-center justify-center text-center">
                                    <User className="h-10 w-10 text-muted-foreground/40 mb-2" />
                                    <p className="text-sm font-medium text-muted-foreground">No filmography entries found for this person.</p>
                                </div>
                            ) : (
                                <>
                                    {/* ── MOVIES SECTION ───────────────────────────────────── */}
                                    {(currentEntry.activeTab === 'all' || currentEntry.activeTab === 'movies') && currentEntry.movies.length > 0 && (
                                        <div>
                                            <h3 className="mb-3.5 flex items-center gap-2 border-b border-[color:var(--chrome-line)] pb-2 text-xs font-bold uppercase tracking-widest text-muted-foreground/80">
                                                <Film className="h-4 w-4 text-primary" style={sectionAccent} />
                                                Movies ({currentEntry.movies.length})
                                            </h3>
                                            <div className="grid grid-cols-2 gap-3 sm:gap-4 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6">
                                                {currentEntry.movies.map((film, idx) => (
                                                    <FilmPosterCard key={`movie-${film.id}-${idx}`} film={film} watchers={watchersByItemId.get(film.id) ?? []} onClick={() => handleSelectFilmFromFilmography(film)} />
                                                ))}
                                            </div>
                                        </div>
                                    )}

                                    {/* ── TV SERIES SECTION ────────────────────────────────── */}
                                    {(currentEntry.activeTab === 'all' || currentEntry.activeTab === 'series') && currentEntry.series.length > 0 && (
                                        <div>
                                            <h3 className="mb-3.5 flex items-center gap-2 border-b border-[color:var(--chrome-line)] pb-2 text-xs font-bold uppercase tracking-widest text-muted-foreground/80">
                                                <Clapperboard className="h-4 w-4 text-primary" style={sectionAccent} />
                                                TV Series ({currentEntry.series.length})
                                            </h3>
                                            <div className="grid grid-cols-2 gap-3 sm:gap-4 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6">
                                                {currentEntry.series.map((film, idx) => (
                                                    <FilmPosterCard key={`series-${film.id}-${idx}`} film={film} watchers={watchersByItemId.get(film.id) ?? []} onClick={() => handleSelectFilmFromFilmography(film)} />
                                                ))}
                                            </div>
                                        </div>
                                    )}

                                    {/* ── IME SECTION ────────────────────────────────────── */}
                                    {(currentEntry.activeTab === 'all' || currentEntry.activeTab === 'anime') && currentEntry.anime.length > 0 && (
                                        <div>
                                            <h3 className="mb-3.5 flex items-center gap-2 border-b border-[color:var(--chrome-line)] pb-2 text-xs font-bold uppercase tracking-widest text-muted-foreground/80">
                                                <Star className="h-4 w-4 text-amber-400" />
                                                Anime ({currentEntry.anime.length})
                                            </h3>
                                            <div className="grid grid-cols-2 gap-3 sm:gap-4 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6">
                                                {currentEntry.anime.map((film, idx) => (
                                                    <FilmPosterCard key={`anime-${film.id}-${idx}`} film={film} watchers={watchersByItemId.get(film.id) ?? []} onClick={() => handleSelectFilmFromFilmography(film)} />
                                                ))}
                                            </div>
                                        </div>
                                    )}
                                </>
                            )}
                        </div>
                            </div>
                        </div>
                    </div>
                ) : currentEntry?.kind === 'episode' ? (
                    <Suspense fallback={null}>
                    <EpisodeDetailPage
                        seriesName={currentEntry.seriesName}
                        seriesItemId={currentEntry.seriesItemId}
                        seriesImdbId={currentEntry.seriesImdbId}
                        seasonNumber={currentEntry.seasonNumber}
                        episodeNumber={currentEntry.episodeNumber}
                        episodeName={currentEntry.episodeName}
                        episodeOverview={currentEntry.episodeOverview}
                        airDate={currentEntry.airDate}
                        still={currentEntry.still}
                        seriesTmdbId={currentEntry.seriesTmdbId}
                        isAnime={renderItem?.type === 'anime'}
                        isLight={isLight}
                        maxEpisodesInSeason={episodeSeasonBounds?.maxEpisodes || null}
                        hasPrevSeason={episodeSeasonBounds?.hasPrev ?? false}
                        hasNextSeason={episodeSeasonBounds?.hasNext ?? false}
                        onPersonClick={handlePersonClick}
                        onAccountClick={handleAccountClick}
                        episodeWatchers={seriesEpisodeWatchers}
                        onGoBack={handleGoBack}
                        onGoForward={handleGoForward}
                        canForward={forwardStack.length > 0}
                        onClose={() => onOpenChange(false)}
                        onNavigateEpisode={(season: number, episode: number) => {
                            const applyNav = (s: number, e: number) => {
                                setNavStack(prev => {
                                    const next = [...prev]
                                    const lastIdx = next.length - 1
                                    if (lastIdx >= 0 && next[lastIdx].kind === 'episode') {
                                        const cur = next[lastIdx]
                                        next[lastIdx] = {
                                            ...cur,
                                            seasonNumber: s,
                                            episodeNumber: e,
                                            episodeName: `Loading S${s}E${e}...`,
                                            episodeOverview: undefined,
                                            airDate: undefined,
                                            still: undefined,
                                        }
                                    }
                                    return next
                                })
                            }
                            if (episode < 0) {
                                const targetSeason = season
                                const tid = currentEntry?.kind === 'episode' ? currentEntry.seriesTmdbId : null
                                if (tid) {
                                    fetchSeasonEpisodes(tid, targetSeason)
                                        .then(eps => {
                                            const last = eps.length > 0 ? Math.max(...eps.map(x => x.episodeNumber)) : 1
                                            applyNav(targetSeason, last)
                                        })
                                        .catch(() => applyNav(targetSeason, 1))
                                } else {
                                    applyNav(targetSeason, 1)
                                }
                            } else {
                                applyNav(season, episode)
                            }
                        }}
                    />
                    </Suspense>
                ) : currentEntry?.kind === 'account' ? (
                    <div className="flex h-[92vh] supports-[height:1dvh]:h-[92dvh] sm:h-[88vh] supports-[height:1dvh]:sm:h-[88dvh] flex-col overflow-hidden bg-card text-card-foreground">
                        <div className={cn('relative shrink-0 border-b border-border/40 px-4 py-4 sm:px-8 sm:py-5', isLight ? 'bg-muted/50 text-foreground' : 'bg-card text-white')}>
                            <button
                                type="button"
                                data-theme-part="button"
                                onClick={() => onOpenChange(false)}
                                aria-label="Close"
                                className={cn('absolute right-4 top-4 z-30 flex h-9 w-9 items-center justify-center rounded-full border shadow-lg backdrop-blur-md transition-all hover:scale-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 active:scale-95', heroFrostedBtn)}
                            >
                                <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                                    <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                                </svg>
                                <span className="sr-only">Close</span>
                            </button>

                            {/* Round back/forward pair beside the Back chip */}
                            {(navStack.length > 1 || forwardStack.length > 0) && (
                                <div className="mb-3 flex items-center gap-1">
                                    <button
                                        type="button"
                                        data-theme-part="button"
                                        onClick={handleGoBack}
                                        disabled={navStack.length <= 1}
                                        aria-label={previousEntry ? `Back to ${previousTitle}` : 'Back'}
                                        className="flex h-9 w-9 items-center justify-center rounded-full border shadow-lg backdrop-blur-md transition-all hover:scale-105 active:scale-95 motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 disabled:pointer-events-none disabled:opacity-35"
                                    >
                                        <ArrowLeft className="h-4 w-4" />
                                        <span className="sr-only">{previousEntry ? `Back to ${previousTitle}` : 'Back'}</span>
                                    </button>
                                    <button
                                        type="button"
                                        data-theme-part="button"
                                        onClick={handleGoForward}
                                        disabled={forwardStack.length === 0}
                                        aria-label="Forward"
                                        className="flex h-9 w-9 items-center justify-center rounded-full border shadow-lg backdrop-blur-md transition-all hover:scale-105 active:scale-95 motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 disabled:pointer-events-none disabled:opacity-35"
                                    >
                                        <ArrowRight className="h-4 w-4" />
                                        <span className="sr-only">Forward</span>
                                    </button>
                                </div>
                            )}
                            {previousEntry && (
                                <button
                                    type="button"
                                    data-theme-part="button"
                                    onClick={handleGoBack}
                                    className={cn('mb-3 inline-flex items-center gap-2 rounded-full px-4 py-1.5 text-xs font-bold backdrop-blur-md transition-all active:scale-95', heroGhostBtn)}
                                >
                                    <ArrowLeft className="h-4 w-4" />
                                    Back to {previousTitle}
                                </button>
                            )}

                            <div className="flex items-start gap-3 sm:gap-6">
                                <div className="h-20 w-20 shrink-0 sm:h-24 sm:w-24">
                                    {(() => {
                                        const acc = accounts.find(a => a.id === currentEntry.accountId)
                                        return acc
                                            ? <AccountAvatar account={acc} size="lg" className="!h-20 !w-20 sm:!h-24 sm:!w-24 rounded-full border-2 border-primary/60 shadow-2xl overflow-hidden" />
                                            : <div className="flex h-20 w-20 items-center justify-center rounded-full border-2 border-primary/60 bg-muted sm:h-24 sm:w-24"><Users className="h-8 w-8 text-muted-foreground" /></div>
                                    })()}
                                </div>

                                <div className="flex-1 min-w-0">
                                    <div className="flex flex-wrap items-center gap-2">
                                        <span data-theme-part="badge" className="rounded-md bg-primary/85 px-2 py-0.5 text-[11px] font-bold uppercase tracking-widest text-primary-foreground">
                                            Watch History
                                        </span>
                                    </div>
                                    <h2 className={cn('mt-1 text-xl font-extrabold sm:text-2xl tracking-tight sm:text-4xl', isLight ? 'text-foreground' : 'text-white')}>
                                        {maskedAccountLabel(accounts.find(a => a.id === currentEntry.accountId))}
                                    </h2>
                                    <p className={cn('mt-1 text-xs', isLight ? 'text-muted-foreground/70' : 'text-white/60')}>
                                        {accountFilms ? `${accountFilms.count} ${accountFilms.count === 1 ? 'title' : 'titles'} watched` : 'Loading history...'}
                                    </p>
                                </div>
                            </div>
                        </div>

                        <div ref={setDetailScrollRef} data-detail-scroll="" className="flex-1 overflow-y-auto overscroll-contain px-4 py-4 sm:px-6 sm:py-6 space-y-6 sm:space-y-8">
                            {!accountFilms || accountFilms.count === 0 ? (
                                <div className="flex h-64 flex-col items-center justify-center text-center">
                                    <Users className="h-10 w-10 text-muted-foreground/40 mb-2" />
                                    <p className="text-sm font-medium text-muted-foreground">No watch history found for this account.</p>
                                </div>
                            ) : (
                                <>
                                    {accountFilms.movies.length > 0 && (
                                        <div>
                                            <h3 className="mb-3.5 flex items-center gap-2 border-b border-[color:var(--chrome-line)] pb-2 text-xs font-bold uppercase tracking-widest text-muted-foreground/80">
                                                <Film className="h-4 w-4 text-primary" style={sectionAccent} />
                                                Movies ({accountFilms.movies.length})
                                            </h3>
                                            <div className="grid grid-cols-2 gap-3 sm:gap-4 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6">
                                                {accountFilms.movies.map(film => (
                                                    <FilmPosterCard key={`acc-movie-${film.id}`} film={{ id: film.id, title: film.title, poster: film.poster, type: film.type as 'movie' | 'series' | 'anime' }} watchers={watchersByItemId.get(film.id) ?? []} showSubtitle={false} onClick={() => handleSelectFilmFromFilmography({ id: film.id, title: film.title, poster: film.poster, type: film.type as 'movie' | 'series' | 'anime' })} />
                                                ))}
                                            </div>
                                        </div>
                                    )}

                                    {accountFilms.series.length > 0 && (
                                        <div>
                                            <h3 className="mb-3.5 flex items-center gap-2 border-b border-[color:var(--chrome-line)] pb-2 text-xs font-bold uppercase tracking-widest text-muted-foreground/80">
                                                <Clapperboard className="h-4 w-4 text-primary" style={sectionAccent} />
                                                TV Series ({accountFilms.series.length})
                                            </h3>
                                            <div className="grid grid-cols-2 gap-3 sm:gap-4 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6">
                                                {accountFilms.series.map(film => (
                                                    <FilmPosterCard key={`acc-series-${film.id}`} film={{ id: film.id, title: film.title, poster: film.poster, type: film.type as 'movie' | 'series' | 'anime' }} watchers={watchersByItemId.get(film.id) ?? []} showSubtitle={false} onClick={() => handleSelectFilmFromFilmography({ id: film.id, title: film.title, poster: film.poster, type: film.type as 'movie' | 'series' | 'anime' })} />
                                                ))}
                                            </div>
                                        </div>
                                    )}

                                    {accountFilms.anime.length > 0 && (
                                        <div>
                                            <h3 className="mb-3.5 flex items-center gap-2 border-b border-[color:var(--chrome-line)] pb-2 text-xs font-bold uppercase tracking-widest text-muted-foreground/80">
                                                <Star className="h-4 w-4 text-amber-400" />
                                                Anime ({accountFilms.anime.length})
                                            </h3>
                                            <div className="grid grid-cols-2 gap-3 sm:gap-4 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6">
                                                {accountFilms.anime.map(film => (
                                                    <FilmPosterCard key={`acc-anime-${film.id}`} film={{ id: film.id, title: film.title, poster: film.poster, type: film.type as 'movie' | 'series' | 'anime' }} watchers={watchersByItemId.get(film.id) ?? []} showSubtitle={false} onClick={() => handleSelectFilmFromFilmography({ id: film.id, title: film.title, poster: film.poster, type: film.type as 'movie' | 'series' | 'anime' })} />
                                                ))}
                                            </div>
                                        </div>
                                    )}
                                </>
                            )}
                        </div>
                    </div>
                ) : (
                    /* ══ MOVIE DETAIL VIEW ══════════════════════════════════════════ */
                    // pt-0.5 keeps scrolled content off the sheet's top edge row: a centered sheet can sit on a
                    // half pixel, and the composited scroller then snaps one row above what the pinned bar covers.
                    <div className="relative flex min-h-0 flex-1 flex-col pt-0.5">
                        {/* Large-title bar: fades in piece by piece as the hero passes under it */}
                        <div
                            ref={barRef}
                            data-slim-bar=""
                            data-sheet-drag-zone=""
                            className="group/bar pointer-events-none absolute inset-x-0 top-0 z-40 flex h-14 items-center gap-2 pl-2 pr-3 sm:pl-3"
                            style={{ '--bar-bg': 0, '--bar-title': 0 } as CSSProperties}
                        >
                            {/* Overshoots the sheet's top and side edges (the sheet clips it) so no border or fractional display scaling leaves a strip of content above the pinned bar. While a section header is stuck under the bar the two join into one block: the bar's own bottom line, rim and shadow drop out (the header's surface carries them at the block's bottom edge). */}
                            <PinnedBarMaterial />
                            {/* Round back/forward pair, reachable at any scroll depth */}
                            {renderBarHistory()}
                            <div aria-hidden={!barShown.title} className="relative flex min-w-0 flex-1 items-center gap-2">
                                <div
                                    data-bar-thumb=""
                                    className="relative h-10 w-7 shrink-0 overflow-hidden rounded-md bg-muted ring-1 ring-border/40"
                                    style={{ opacity: 'var(--bar-thumb)', transform: 'scale(calc(0.85 + 0.15 * var(--bar-thumb)))', ...(artworkChrome ? { '--tw-ring-color': `rgb(${artworkChrome.dominant.r} ${artworkChrome.dominant.g} ${artworkChrome.dominant.b} / 0.55)` } : {}) } as CSSProperties}
                                >
                                    <Poster src={posterSrc} itemId={posterItemId} tmdbId={posterTmdbId} itemType={renderItem.type} name={renderItem.name} year={titleSearchYear} preferredSrc={preferredPoster} alt="" className="h-full w-full object-cover" loading="lazy" />
                                </div>
                                <p ref={barTitleRef} data-bar-title="" className="min-w-0 flex-1 truncate text-xs font-bold text-foreground sm:text-sm" style={{ opacity: 'var(--bar-title)' }}>{title}</p>
                            </div>
                            <UniversalPlayButton
                                variant="bar"
                                item={buildPlayItem()}
                                accounts={accounts}
                                artworkChrome={artworkChrome}
                                buttonRef={barPlayRef}
                                ariaHidden={!barShown.play}
                                disabled={!barShown.play}
                                style={{ opacity: 'var(--bar-play)' }}
                                className={cn(barShown.play && 'pointer-events-auto')}
                            />
                            {renderBarCloseButton()}
                        </div>

                        <div ref={setDetailScrollRef} className="scrollbar-hide min-h-0 flex-1 overflow-y-auto overscroll-contain" data-detail-scroll="">
                            {/* Hero header (backdrop/poster/title/ratings + Play/Watchlist/Heart
                                action bar) is an opted-in drag zone: a swipe down starting here
                                hands off to sheet-dismiss via the ancestor-scroller handoff in
                                useSheetDrag ('header' mode), a tap still fires the button. The
                                wrapper closes before the scrollable body below, so Episodes /
                                Cast / Gallery / Reviews / Similar stay outside the zone. */}
                            <div data-sheet-drag-zone="" className="overflow-x-clip">
                                <div ref={heroMediaRef} className="relative w-full overflow-hidden bg-black text-white -mb-1 h-[clamp(110px,22vh,200px)] sm:h-[clamp(180px,24vh,380px)] lg:h-[clamp(220px,38vh,380px)]" style={{ transform: 'translateZ(0)' }}>
                            <div className="absolute inset-0 bg-black" aria-hidden="true" />
                            {background && (
                                <img
                                    src={background}
                                    alt=""
                                    aria-hidden="true"
                                    onError={advanceHero}
                                    className={cn(
                                        'absolute inset-0 h-full w-full object-cover filter blur-3xl scale-125 transition-opacity duration-300 motion-reduce:transition-none',
                                        heroReady ? 'opacity-40' : 'opacity-0',
                                    )}
                                />
                            )}

                            {loading && !background ? (
                                <Skeleton className="absolute inset-0 h-full w-full rounded-none" />
                            ) : background ? (
                                <img
                                    src={background}
                                    alt=""
                                    aria-hidden="true"
                                    loading="eager"
                                    decoding="async"
                                    onError={advanceHero}
                                    onLoad={() => setHeroReadySrc(background)}
                                    className={cn(
                                        'media-ring absolute inset-0 h-full w-full object-cover transition-opacity duration-300 motion-reduce:transition-none',
                                        heroReady ? 'opacity-95' : 'opacity-0',
                                    )}
                                    style={{
                                        maskImage: 'linear-gradient(to bottom, rgba(0,0,0,1) 0%, rgba(0,0,0,0.9) 70%, rgba(0,0,0,0) 100%)',
                                        WebkitMaskImage: 'linear-gradient(to bottom, rgba(0,0,0,1) 0%, rgba(0,0,0,0.9) 70%, rgba(0,0,0,0) 100%)',
                                    }}
                                />
                            ) : (
                                <div className="absolute inset-0 bg-black/90" />
                            )}

                            <div className="pointer-events-none absolute inset-x-0 top-0 h-16 bg-gradient-to-b from-black/50 via-black/15 to-transparent" />
                            <div className="pointer-events-none absolute inset-y-0 left-0 w-3/5 bg-gradient-to-r from-black/60 via-black/20 to-transparent" />

                        </div>

                        {/* ══ POSTER + TITLE ROW (overlaps hero) ═══════════════════ */}
                        <div className="relative -mt-16 px-4 sm:px-8">
                            <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:gap-6">

                                {/* Poster - taller on desktop */}
                                <div className="relative hidden aspect-[2/3] w-24 sm:block sm:w-32 shrink-0 overflow-hidden rounded-xl shadow-2xl ring-1 ring-white/10 sm:w-40 sm:rounded-2xl">
                                    {loading ? (
                                        <Skeleton className="h-full w-full rounded-none" />
                                    ) : (
                                        <Poster
                                            src={posterSrc}
                                            itemId={posterItemId}
                                            tmdbId={posterTmdbId}
                                            itemType={renderItem.type}
                                            name={renderItem.name}
                                            year={titleSearchYear}
                                            preferredSrc={preferredPoster}
                                            alt={title}
                                            className="media-ring h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
                                            loading="eager"
                                        />
                                    )}
                                </div>

                                {/* Title + meta block */}
                                <div className="min-w-0 flex-1 pb-1 sm:pb-2">
                                    {loading ? (
                                        <div className="space-y-2.5">
                                            <Skeleton className="h-8 w-3/4 rounded-lg" />
                                            <Skeleton className="h-4 w-1/2 rounded-lg" />
                                            <Skeleton className="h-4 w-1/3 rounded-lg" />
                                        </div>
                                    ) : (
                                        <>

                                            {/* Title - HD logo if available, text fallback */}
                                            <div ref={heroTitleRef} data-hero-title="" className="flex h-16 items-end sm:h-24">
                                                {meta?.logo ? (
                                                    <img
                                                        src={meta.logo}
                                                        alt={title}
                                                        style={heroTitleFadeStyle}
                                                        className="relative max-h-16 w-auto max-w-[90%] object-contain drop-shadow-lg sm:max-h-24"
                                                    />
                                                ) : (
                                                    <h2
                                                        style={heroTitleFadeStyle}
                                                        className="relative text-xl font-extrabold sm:text-2xl leading-tight tracking-tight text-white drop-shadow-sm sm:text-4xl"
                                                    >
                                                        {title}
                                                    </h2>
                                                )}
                                            </div>

                                            {/* Meta pills row */}
                                            <div className="mt-2 flex flex-wrap items-center gap-1.5">
                                                {year && (
                                                    <span className={cn('inline-flex items-center gap-1 text-sm font-medium', isLight ? 'text-muted-foreground' : 'text-white/80')}>
                                                        <Calendar className="h-3.5 w-3.5" />
                                                        {year}
                                                    </span>
                                                )}
                                                {runtime && (
                                                    <>
                                                        <span className={isLight ? 'text-border' : 'text-white/30'}>.</span>
                                                        <span className={cn('inline-flex items-center gap-1 text-sm font-medium', isLight ? 'text-muted-foreground' : 'text-white/80')}>
                                                            <Clock className="h-3.5 w-3.5" />
                                                            {formatRuntime(runtime)}
                                                        </span>
                                                    </>
                                                )}
                                                {meta?.certification && (
                                                    <span data-theme-part="badge" className={cn('ml-1 rounded-md border px-2 py-0.5 font-mono text-[11px] font-bold shadow-sm backdrop-blur-md', isLight ? 'border-border/40 bg-muted/40 text-foreground' : 'border-white/20 bg-white/10 text-white')}>
                                                        {meta.certification}
                                                    </span>
                                                )}
                                            </div>

                                            {/* Rating row - Platform Branded Badges */}
                                            {allRatings.length > 0 && (
                                                <div className="mt-2.5 flex flex-wrap items-center gap-2">
                                                    {allRatings.map((r, idx) => (
                                                        <Tooltip key={`${r.source}-${idx}`} content={RATING_LABELS[r.source] || `${r.source} Rating`}>
                                                            <RatingBadge rating={r} />
                                                        </Tooltip>
                                                    ))}
                                                </div>
                                            )}

                                            {/* Action buttons row - Authentic Apple TV Action Pills */}
                                            <div ref={heroActionsRef} className="mt-4 flex flex-row flex-wrap items-center gap-2 sm:gap-3">
                                                <UniversalPlayButton
                                                    variant="hero"
                                                    item={buildPlayItem()}
                                                    accounts={accounts}
                                                    artworkChrome={artworkChrome}
                                                    buttonRef={heroPlayRef}
                                                />
                                                <Suspense fallback={null}><WatchlistPicker
                                                    accounts={accounts}
                                                    watchlistTargets={watchlistTargets}
                                                    onToggle={handleToggleWatchlistTarget}
                                                    loading={watchlistLoading}
                                                /></Suspense>
                                                <JellyfinFavoriteControl
                                                    key={`${renderItem?.accountId ?? ''}:${renderItem?.itemId ?? ''}:${renderItem?.sourceConnectionId ?? ''}`}
                                                    open={open}
                                                    people={jfFavoritePeople}
                                                    canonicalIds={jfFavoriteIds}
                                                    series={jfFavoriteSeries}
                                                />
                                            </div>
                                        </>
                                    )}
                                </div>

                                {otherWatchers.length > 0 && (
                                    <div className="flex w-full items-center gap-2 pt-2 sm:w-auto sm:shrink-0 sm:flex-col sm:items-end sm:gap-2 sm:pb-2">
                                        <span className="text-[11px] font-bold uppercase tracking-widest text-muted-foreground/80 flex items-center gap-1.5">
                                            <Users className="h-3.5 w-3.5" /> Also watched
                                        </span>
                                        <div className="flex items-center -space-x-2">
                                            {otherWatchers.slice(0, 8).map(({ id }) => {
                                                const acc = accounts.find(a => a.id === id)
                                                if (!acc) return null
                                                const maskedName = maskedDisplayName(acc.name, acc.email, isPrivacyModeEnabled ? privacyLevelNames : 0)
                                                return (
                                                    <Tooltip key={id} content={maskedName}>
                                                        <button
                                                            type="button"
                                                            onClick={() => handleAccountClick(id)}
                                                            className="relative flex h-9 w-9 items-center justify-center rounded-full border-2 border-background bg-card overflow-hidden transition-transform hover:scale-110 hover:z-10"
                                                        >
                                                            <AccountAvatar
                                                                account={{ ...acc, name: maskedName }}
                                                                size="md"
                                                                showStatus={false}
                                                                className="!h-full !w-full rounded-full"
                                                            />
                                                        </button>
                                                    </Tooltip>
                                                )
                                            })}
                                        </div>
                                        {otherWatchers.length > 8 && <span className="text-[11px] text-muted-foreground">+{otherWatchers.length - 8}</span>}
                                    </div>
                                )}
                            </div>
                        </div>

                            </div>

                            {/* ══ SCROLLABLE DY ════════════════════════════════════════ */}
                            <div className="px-5 py-5 sm:px-8">
                            <div className="space-y-6">

                                {/* Loading skeletons */}
                                {loading && (
                                    <div className="space-y-2.5">
                                        <Skeleton className="h-3 w-full rounded" />
                                        <Skeleton className="h-3 w-11/12 rounded" />
                                        <Skeleton className="h-3 w-9/12 rounded" />
                                        <div className="flex flex-wrap gap-1.5 pt-1">
                                            <Skeleton className="h-6 w-16 rounded-full" />
                                            <Skeleton className="h-6 w-20 rounded-full" />
                                            <Skeleton className="h-6 w-14 rounded-full" />
                                        </div>
                                    </div>
                                )}

                                {/* Metadata unavailable notice */}
                                {failed && !loading && !hasUsableDetailMeta(meta) && (
                                    <div data-theme-part="panel" data-theme-tone="status" className="flex items-center gap-2 rounded-xl border border-warning/25 bg-warning/10 px-3 py-2.5 text-xs text-warning">
                                        <span className="flex-1">Detailed metadata unavailable. Showing basic info.</span>
                                        <button
                                            type="button"
                                            data-theme-part="button"
                                            onClick={() => void handleRetryDetail()}
                                            disabled={retryingDetail}
                                            className="inline-flex min-h-[28px] flex-none items-center rounded-full border border-warning/40 px-2.5 text-[11px] font-semibold text-warning transition-opacity hover:opacity-80 disabled:opacity-50"
                                        >
                                            {retryingDetail ? 'Retrying...' : 'Retry'}
                                        </button>
                                    </div>
                                )}

                                {/* Description - series-level, spoiler-free */}
                                {!loading && description && (
                                    <div className="space-y-1.5">
                                        {renderItem.season !== undefined && renderItem.episode !== undefined && (
                                            <p className="text-[10px] font-bold uppercase tracking-widest text-muted-foreground/50">
                                                Series Overview
                                            </p>
                                        )}
                                        <p className={cn(
                                            'text-sm leading-relaxed text-muted-foreground sm:text-base',
                                            !descExpanded && 'line-clamp-3 sm:line-clamp-4',
                                        )}>
                                            {description}
                                        </p>
                                        {canCollapse && (
                                            <button
                                                type="button"
                                                data-theme-part="button"
                                                className="mt-1.5 inline-flex items-center gap-1 text-xs font-semibold text-primary hover:underline"
                                                onClick={() => setDescExpanded(v => !v)}
                                            >
                                                {descExpanded
                                                    ? <><ChevronUp className="h-3 w-3" />Show less</>
                                                    : <><ChevronDown className="h-3 w-3" />Show more</>
                                                }
                                            </button>
                                        )}
                                    </div>
                                )}

                                {/* Genre pills */}
                                {!loading && genres.length > 0 && (
                                    <div className="flex flex-wrap gap-1.5">
                                        {genres.map(g => (
                                            <span
                                                key={g}
                                                data-theme-part="badge"
                                                className="rounded-full border border-border/50 bg-muted/40 px-2.5 py-0.5 text-xs font-medium text-foreground/70"
                                            >
                                                {g}
                                            </span>
                                        ))}
                                    </div>
                                )}

                                {/* ── SEASON / EPISODE OWSER ─────────────────────────────────── */}
                                {!loading && renderItem.importedSavedState && (renderItem.type === 'series' || renderItem.type === 'anime' || renderItem.type === 'episode') && (
                                    <div data-theme-part="panel" className="rounded-xl border border-border/40 bg-muted/30 px-3 py-2.5 text-xs text-muted-foreground">
                                        <span className="font-semibold text-foreground/80">
                                            {renderItem.savedEpisodes
                                                ? `${renderItem.savedEpisodes.episodeCount} ${renderItem.savedEpisodes.episodeCount === 1 ? 'episode' : 'episodes'} saved`
                                                : 'Saved episode history'}
                                        </span>
                                        {savedEpisodeRanges.length > 0 && (
                                            <span className="ml-2 font-mono font-bold text-muted-foreground/70">
                                                {savedEpisodeRanges.join(' · ')}
                                            </span>
                                        )}
                                        <span className="ml-2 opacity-70">watch dates unavailable (imported saved state)</span>
                                    </div>
                                )}
                                <Suspense fallback={null}>
                                <SeasonBrowser
                                    seriesTmdbId={seriesTmdbId}
                                    activeItem={activeItem}
                                    watchedEpisodes={seriesWatchedEpisodes}
                                    episodeWatchers={seriesEpisodeWatchers}
                                    isLight={isLight}
                                    loading={loading}
                                    joined={barJoined}
                                    onEpisodeClick={handleEpisodeClick}
                                />
                                </Suspense>

                                {/* ── WHERE TO WATCH ───────────────────────────────────── */}
                                {!loading && meta?.watchProviders && meta.watchProviders.length > 0 && (
                                    <div>
                                        <h3 className="mb-2 flex items-center gap-2 text-xs font-bold uppercase tracking-widest text-muted-foreground/80">
                                            <Play className="h-3.5 w-3.5 text-primary" />
                                            Where to Watch
                                        </h3>
                                        <div className="flex flex-wrap gap-2">
                                            {meta.watchProviders.map((p, i) => (
                                                <div key={i} className="flex items-center gap-1.5 rounded-lg border border-border/40 bg-muted/30 px-2.5 py-1.5">
                                                    {p.logo && (
                                                        <img src={p.logo} alt="" className="h-5 w-5 rounded object-cover" loading="lazy" />
                                                    )}
                                                    <span className="text-xs font-semibold text-foreground/80">{p.name}</span>
                                                </div>
                                            ))}
                                        </div>
                                    </div>
                                )}

                                {/* ── BACKDROP GALLERY ──────────────────────────────────── */}
                                {!loading && meta?.galleryBackdrops && meta.galleryBackdrops.length > 0 && (
                                    <DeferredMount minHeight={180}><div>
                                        <div className="mb-2 flex items-center justify-between">
                                            <h3 className="flex items-center gap-2 text-xs font-bold uppercase tracking-widest text-muted-foreground/80">
                                                <Film className="h-3.5 w-3.5 text-primary" />
                                                Gallery
                                            </h3>
                                            <div className="flex items-center gap-1">
                                                <button
                                                    type="button"
                                                    data-theme-part="button"
                                                    onClick={() => scrollGalleryRef.current?.scrollBy({ left: -320, behavior: 'smooth' })}
                                                    aria-label="Scroll gallery left"
                                                    className="flex h-7 w-7 items-center justify-center rounded-full border border-border/40 bg-muted/60 text-muted-foreground shadow-sm transition-all hover:bg-accent hover:text-foreground active:scale-95"
                                                >
                                                    <ChevronLeft className="h-4 w-4" />
                                                </button>
                                                <button
                                                    type="button"
                                                    data-theme-part="button"
                                                    onClick={() => scrollGalleryRef.current?.scrollBy({ left: 320, behavior: 'smooth' })}
                                                    aria-label="Scroll gallery right"
                                                    className="flex h-7 w-7 items-center justify-center rounded-full border border-border/40 bg-muted/60 text-muted-foreground shadow-sm transition-all hover:bg-accent hover:text-foreground active:scale-95"
                                                >
                                                    <ChevronRight className="h-4 w-4" />
                                                </button>
                                            </div>
                                        </div>
                                        <div ref={scrollGalleryRef} data-horizontal-scroll="" className="scrollbar-hide -mx-1 flex gap-2 overflow-x-auto overscroll-contain px-1 pb-1 scroll-smooth">
                                            {meta.galleryBackdrops.map((img, i) => (
                                                <button
                                                    key={i}
                                                    type="button"
                                                    onClick={() => { setLightboxIndex(i); setLightboxZoom(false) }}
                                                    className="group relative aspect-video w-48 shrink-0 overflow-hidden rounded-lg border border-border/30 bg-muted shadow-sm transition-all hover:border-border/60 hover:shadow-md sm:w-64"
                                                >
                                                    <img src={img} alt="" loading="lazy" decoding="async" className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105" />
                                                    <div className="absolute inset-0 flex items-center justify-center bg-black/0 opacity-0 transition-all group-hover:bg-black/20 group-hover:opacity-100">
                                                        <span className="rounded-full bg-black/60 px-2 py-1 text-[10px] font-bold text-white backdrop-blur-sm">Expand</span>
                                                    </div>
                                                </button>
                                            ))}
                                        </div>
                                    </div></DeferredMount>
                                )}

                                {!loading && (cast.length > 0 || crew.length > 0) && (
                                    <Suspense fallback={null}><CastSection
                                        cast={cast}
                                        crew={crew}
                                        isLight={isLight}
                                        onPersonClick={handlePersonClick}
                                    /></Suspense>
                                )}

                                {/* ── TRAILER ────────────────────────────────────────── */}
                                {!loading && trailer && trailerEmbedUrl && (
                                    <div id="modal-trailer-section" ref={trailerSectionRef}>
                                        <div className="mb-2.5 flex items-center justify-between">
                                            <h3 className="flex items-center gap-2 text-xs font-bold uppercase tracking-widest text-muted-foreground/80">
                                                <Film className="h-3.5 w-3.5 text-primary" />
                                                Trailer
                                                {trailer.source === 'tmdb' && (
                                                    <span className="rounded-full bg-primary/15 px-2 py-0.5 text-[10px] font-semibold uppercase text-primary">
                                                        TMDB
                                                    </span>
                                                )}
                                            </h3>
                                            {uniqueVideoKeyCount > 1 && (
                                                <button
                                                    type="button"
                                                    data-theme-part="button"
                                                    onClick={handleNextTrailer}
                                                    className="inline-flex items-center gap-1.5 rounded-full border border-border/50 bg-muted/40 px-3 py-1 text-xs font-bold text-muted-foreground transition-all hover:bg-primary/10 hover:text-primary active:scale-95"
                                                >
                                                    <Film className="h-3 w-3" />
                                                    Try Next Video
                                                </button>
                                            )}
                                        </div>
                                        <div className="relative aspect-video w-full overflow-hidden rounded-2xl border border-border/40 bg-black shadow-xl">
                                            <Tooltip content={`${title} trailer`}>
                                                <iframe
                                                    src={trailerEmbedUrl}
                                                    className="absolute inset-0 h-full w-full"
                                                    allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
                                                    allowFullScreen
                                                    loading="lazy"
                                                    referrerPolicy="strict-origin-when-cross-origin"
                                                    sandbox="allow-scripts allow-same-origin allow-presentation allow-popups"
                                                />
                                            </Tooltip>
                                        </div>
                                        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
                                            <span className="min-w-0 text-muted-foreground/70">
                                                Having trouble? Private or unavailable videos can be searched directly on YouTube.
                                            </span>
                                            <div className="flex items-center gap-2 shrink-0">
                                                {uniqueVideoKeyCount > 1 && (
                                                    <button
                                                        type="button"
                                                        data-theme-part="button"
                                                        onClick={handleNextTrailer}
                                                        className="inline-flex items-center gap-1 text-xs font-bold text-primary hover:underline"
                                                    >
                                                        ⏭ Switch Clip
                                                    </button>
                                                )}
                                                <a
                                                    data-theme-part="button"
                                                    href={`https://www.youtube.com/results?search_query=${encodeURIComponent(`${title} ${year || ''} trailer`)}`}
                                                    target="_blank"
                                                    rel="noopener noreferrer"
                                                    className="inline-flex items-center gap-1 text-xs font-bold text-primary hover:underline"
                                                >
                                                    <ExternalLink className="h-3 w-3" />
                                                    Search YouTube
                                                </a>
                                            </div>
                                        </div>
                                    </div>
                                )}

                                {/* No trailer */}
                                {!loading && !trailerEmbedUrl && (
                                    <div className="flex items-center gap-3 rounded-xl border border-dashed border-border/50 bg-muted/20 px-4 py-3">
                                        <Film className="h-4 w-4 shrink-0 text-muted-foreground/40" />
                                        <span className="text-xs text-muted-foreground">No trailer found.</span>
                                        <a
                                            data-theme-part="button"
                                            href={`https://www.youtube.com/results?search_query=${encodeURIComponent(`${title} ${year} trailer`)}`}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className="ml-auto inline-flex items-center gap-1 rounded-lg border border-border/40 bg-background/60 px-2.5 py-1 text-[11px] font-medium text-primary transition-colors hover:border-primary/30 hover:bg-primary/10"
                                        >
                                            <ExternalLink className="h-3 w-3" />
                                            Search YouTube
                                        </a>
                                    </div>
                                )}

                                {/* ── TRAILERS & EXTRA CLIPS CAROUSEL ─────────────────── */}
                                {!loading && meta?.videoList && meta.videoList.length > 1 && (
                                    <DeferredMount minHeight={200}><div className="mt-6">
                                        <div className="mb-3 flex items-center justify-between">
                                            <h3 className="flex items-center gap-2 text-xs font-bold uppercase tracking-widest text-muted-foreground/80">
                                                <Film className="h-3.5 w-3.5 text-primary" />
                                                Trailers & Extra Clips ({meta.videoList.length})
                                            </h3>
                                            <div className="flex items-center gap-1">
                                                <button
                                                    type="button"
                                                    data-theme-part="button"
                                                    onClick={() => scrollTrailersRef.current?.scrollBy({ left: -320, behavior: 'smooth' })}
                                                    className="flex h-7 w-7 items-center justify-center rounded-full border border-border/40 bg-muted/60 text-muted-foreground hover:text-foreground"
                                                >
                                                    <ChevronLeft className="h-4 w-4" />
                                                </button>
                                                <button
                                                    type="button"
                                                    data-theme-part="button"
                                                    onClick={() => scrollTrailersRef.current?.scrollBy({ left: 320, behavior: 'smooth' })}
                                                    className="flex h-7 w-7 items-center justify-center rounded-full border border-border/40 bg-muted/60 text-muted-foreground hover:text-foreground"
                                                >
                                                    <ChevronRight className="h-4 w-4" />
                                                </button>
                                            </div>
                                        </div>

                                        <div ref={scrollTrailersRef} data-horizontal-scroll="" className="scrollbar-hide -mx-1 flex gap-4 overflow-x-auto overscroll-contain px-1 pb-1 scroll-smooth">
                                            {meta.videoList.map((vid, idx) => (
                                                <button
                                                    type="button"
                                                    key={`vid-${vid.key}-${idx}`}
                                                    onClick={() => {
                                                        const validKey = validYouTubeKey(vid.key)
                                                        if (validKey === null) return
                                                        setTrailer({ youTubeId: validKey, source: 'tmdb' })
                                                        trailerSectionRef.current?.scrollIntoView({ behavior: 'smooth' })
                                                    }}
                                                    className="group relative flex w-56 shrink-0 flex-col gap-2 rounded-2xl border border-border/40 bg-card/60 p-2.5 shadow-md transition-all hover:border-primary/50 hover:shadow-xl text-left"
                                                >
                                                    <div className="relative aspect-video w-full overflow-hidden rounded-xl bg-muted">
                                                        <img
                                                            src={youtubeThumbUrl(vid.key) ?? undefined}
                                                            alt={vid.name}
                                                            className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
                                                            loading="lazy"
                                                            decoding="async"
                                                        />
                                                        <div className="absolute inset-0 flex items-center justify-center bg-black/40 opacity-80 group-hover:opacity-100 transition-opacity">
                                                            <div className="flex h-10 w-10 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-lg">
                                                                <Play className="h-4 w-4 fill-current ml-0.5" />
                                                            </div>
                                                        </div>
                                                        <span className="absolute bottom-2 left-2 rounded-md bg-black/80 px-2 py-0.5 text-[10px] font-extrabold uppercase text-white backdrop-blur-md">
                                                            {vid.type}
                                                        </span>
                                                    </div>
                                                    <Tooltip content={vid.name}>
                                                        <p className="line-clamp-1 text-xs font-bold text-foreground group-hover:text-primary">
                                                            {vid.name}
                                                        </p>
                                                    </Tooltip>
                                                </button>
                                            ))}
                                        </div>
                                    </div></DeferredMount>
                                )}

                                {/* ── CONTENT-ARE MORE LIKE THIS CAROUSEL ─────────────── */}
                                {!loading && meta?.relatedList && meta.relatedList.length > 0 && (
                                    <DeferredMount minHeight={220}><div className="mt-6">
                                        <div className="mb-3 flex items-center justify-between">
                                            <h3 className="flex items-center gap-2 text-xs font-bold uppercase tracking-widest text-muted-foreground/80">
                                                <Sparkles className="h-3.5 w-3.5 text-primary" />
                                                Related ({meta.relatedList.length})
                                            </h3>
                                            <div className="flex items-center gap-1">
                                                <button
                                                    type="button"
                                                    data-theme-part="button"
                                                    onClick={() => scrollRelatedRef.current?.scrollBy({ left: -320, behavior: 'smooth' })}
                                                    className="flex h-7 w-7 items-center justify-center rounded-full border border-border/40 bg-muted/60 text-muted-foreground hover:text-foreground"
                                                >
                                                    <ChevronLeft className="h-4 w-4" />
                                                </button>
                                                <button
                                                    type="button"
                                                    data-theme-part="button"
                                                    onClick={() => scrollRelatedRef.current?.scrollBy({ left: 320, behavior: 'smooth' })}
                                                    className="flex h-7 w-7 items-center justify-center rounded-full border border-border/40 bg-muted/60 text-muted-foreground hover:text-foreground"
                                                >
                                                    <ChevronRight className="h-4 w-4" />
                                                </button>
                                            </div>
                                        </div>

                                        <div ref={scrollRelatedRef} data-horizontal-scroll="" className="scrollbar-hide -mx-1 flex gap-4 overflow-x-auto overscroll-contain px-1 pb-1 scroll-smooth">
                                            {meta.relatedList.map((rel, idx) => (
                                                <FilmPosterCard
                                                    key={`rel-${rel.id}-${idx}`}
                                                    className="group flex w-32 shrink-0 flex-col items-center text-center focus:outline-none sm:w-36"
                                                    film={{ id: rel.id.startsWith('tmdb:') ? rel.id : `tmdb:${rel.id}`, title: rel.title, poster: rel.poster, year: rel.year ? Number(rel.year) : undefined, type: (rel.type === 'series' || rel.type === 'anime') ? 'series' : 'movie', voteAverage: rel.voteAverage }}
                                                    watchers={watchersByItemId.get(rel.id.startsWith('tmdb:') ? rel.id : `tmdb:${rel.id}`) ?? []}
                                                    showSubtitle={false}
                                                    onClick={() => {
                                                        const newItem: DetailItem = {
                                                            itemId: rel.id.startsWith('tmdb:') ? rel.id : `tmdb:${rel.id}`,
                                                            type: rel.type,
                                                            name: rel.title,
                                                            poster: rel.poster,
                                                            year: rel.year ? Number(rel.year) : undefined,
                                                            voteAverage: rel.voteAverage,
                                                        }
                                                        setActiveItem(newItem)
                                                        setNavStack(prev => [...prev, { kind: 'item', item: newItem }])
                                                    }}
                                                />
                                            ))}
                                        </div>
                                    </div></DeferredMount>
                                )}

                                {/* ── AUDIENCE REVIEWS & DISCUSSIONS ─────────────────── */}
                                {!loading && <Suspense fallback={null}><ReviewsSection reviews={meta?.reviewsList ?? []} /></Suspense>}

                                {/* ── PRODUCTION & NETWORK INFO PILLS ───────────────── */}
                                {!loading && (meta?.status || meta?.originalLanguage || (meta?.productionCompanies && meta.productionCompanies.length > 0) || (meta?.networks && meta.networks.length > 0) || meta?.collection) && (
                                    <div className="mt-6 flex flex-wrap items-center gap-2 pt-4 border-t border-border/40">
                                        {meta.collection && (
                                            <span data-theme-part="badge" className="rounded-full border border-amber-500/40 bg-amber-500/10 px-3 py-1 text-xs font-bold text-amber-600 dark:text-amber-400 flex items-center gap-1.5">
                                                <Layers className="h-3 w-3" />
                                                {meta.collection.name}
                                            </span>
                                        )}
                                        {meta.status && (
                                            <span data-theme-part="badge" className="rounded-full border border-primary/40 bg-primary/10 px-3 py-1 text-xs font-bold text-primary">
                                                Status: {meta.status}
                                            </span>
                                        )}
                                        {meta.originalLanguage && (
                                            <span data-theme-part="badge" className="rounded-full border border-border/50 bg-muted/40 px-3 py-1 text-xs font-bold text-muted-foreground flex items-center gap-1.5">
                                                <Languages className="h-3 w-3 text-primary" />
                                                Language: {meta.originalLanguage}
                                            </span>
                                        )}
                                        {meta.networks && meta.networks.length > 0 && (
                                            <span data-theme-part="badge" className="rounded-full border border-border/50 bg-muted/40 px-3 py-1 text-xs font-bold text-muted-foreground flex items-center gap-1.5">
                                                <Tv className="h-3 w-3 text-primary" />
                                                Network: {meta.networks.join(', ')}
                                            </span>
                                        )}
                                        {meta.productionCompanies && meta.productionCompanies.length > 0 && (
                                            <span data-theme-part="badge" className="rounded-full border border-border/50 bg-muted/40 px-3 py-1 text-xs font-bold text-muted-foreground flex items-center gap-1.5">
                                                <Building2 className="h-3 w-3 text-primary" />
                                                Studio: {meta.productionCompanies.slice(0, 2).join(', ')}
                                            </span>
                                        )}
                                    </div>
                                )}

                                <div className="h-2" />

                                {dataSources.length > 0 && (
                                    <div className="flex flex-wrap items-center gap-1.5 py-1">
                                        <span className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground/40">Data from</span>
                                        {dataSources.map(src => (
                                            <span key={src} data-theme-part="badge" className="rounded bg-muted/40 px-1.5 py-0.5 text-[10px] font-bold text-muted-foreground/60">
                                                {src}
                                            </span>
                                        ))}
                                    </div>
                                )}

                                <div className="h-2" />
                            </div>
                            </div>
                        </div>
                    </div>
                )}
            </DialogContent>

            {lightboxSeen && <Suspense fallback={null}><LightboxViewer
                images={meta?.galleryBackdrops ?? []}
                index={lightboxIndex}
                zoom={lightboxZoom}
                onClose={() => { setLightboxIndex(null); setLightboxZoom(false) }}
                onNavigate={(i: number) => { setLightboxIndex(i); setLightboxZoom(false) }}
                onToggleZoom={() => setLightboxZoom(z => !z)}
            /></Suspense>}
        </Dialog>
    )
}
