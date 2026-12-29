import { useState, useEffect, useMemo, useRef, useCallback, useSyncExternalStore } from 'react'
import { Film, Tv } from 'lucide-react'
import { cn, sanitizePosterUrl } from '@/lib/utils'
import { isProxyableUrl, getCinemetaPosterUrl } from '@/lib/cinemeta-utils'
import { fetchKitsuMeta, parseKitsuId } from '@/lib/kitsu-meta'
import { imdbIdFromPosterUrl, pickUniqueTmdbTitleMatch, splitTitleAndYear, type TmdbTitleCandidate, type TmdbTitleMatch } from '@/lib/activity-artwork'
import { clampProxyWidth, posterImageCandidates, proxyImageUrl, retargetImageUrl, sizeTmdbUrl, versionedProxyUrl } from '@/lib/image-proxy'
import { artIdentity, artSnapshot, clearArtFailures, markArtFailed, markArtLoaded, orderArtCandidates, publishedArt, subscribeArt, type ArtCandidate } from '@/lib/poster-art'
import { BoundedPromiseCache } from '@/lib/bounded-promise-cache'

interface PosterProps extends React.ImgHTMLAttributes<HTMLImageElement> {
    itemId?: string
    itemType?: string
    fallback?: boolean
    displayWidth?: number
    /** Tried ahead of the poster's own candidates (a Continue Watching loan). */
    preferredSrc?: string
    /** Row TMDB id: last-resort poster through the keyed /api/metadata/tmdb proxy. */
    tmdbId?: number
    /** Row title and year for the strict last-resort TMDB title search. */
    name?: string
    year?: number
}

function proxyUrl(url: string | undefined, width?: number): string | undefined {
    if (!url) return undefined
    if (isProxyableUrl(url) && !url.startsWith('/api/proxy-image')) {
        return proxyImageUrl(url, width)
    }
    // Stored poster URLs can already be proxied pass-throughs; re-point them at the
    // displayed width the same way (never signed avatar URLs, whose w is part of the signature).
    if (url.startsWith('/api/proxy-image') && !url.includes('kind=avatar')) {
        return width ? retargetImageUrl(url, width) ?? url : versionedProxyUrl(url)
    }
    return width ? sizeTmdbUrl(url, width) : url
}

function getCinemetaItemId(itemId: string | undefined): string | undefined {
    return itemId?.match(/tt\d+/i)?.[0]
}

const TMDB_TV_TYPES = new Set(['series', 'anime', 'episode', 'tv'])
// Long sessions can see tens of thousands of distinct titles: keep the dedupe
// benefit of the lookup caches without retaining every entry forever.
const TMDB_CACHE_LIMIT = 2000
// A resolved miss (no art, no key, transport failure) is cached briefly: it stops
// every mount of a no-art title from re-requesting, yet expires so a retry can succeed.
const TMDB_MISS_TTL_MS = 2 * 60_000
const tmdbPosterCache = new BoundedPromiseCache<string, string | undefined>(TMDB_CACHE_LIMIT, undefined, { missTtlMs: TMDB_MISS_TTL_MS })

/** Poster path by TMDB id through the keyed TMDB proxy; undefined when no key or no art exists. */
function fetchTmdbPosterUrl(tmdbId: number, itemType?: string): Promise<string | undefined> {
    const mediaType = TMDB_TV_TYPES.has(itemType || '') ? 'tv' : 'movie'
    const key = `${mediaType}:${tmdbId}`
    let request = tmdbPosterCache.get(key)
    if (!request) {
        request = (async () => {
            const { proxyFetch, TMDB_IMAGE_BASE } = await import('@/api/metadata/adapters/tmdb')
            const data = await proxyFetch<{ posters?: Array<{ file_path?: string }> }>(
                `${mediaType}/${tmdbId}/images?include_image_language=en,null`,
                AbortSignal.timeout(8_000),
            )
            const path = data?.posters?.find(poster => typeof poster.file_path === 'string' && poster.file_path)?.file_path
            return path ? `${TMDB_IMAGE_BASE}/w500${path}` : undefined
        })()
        tmdbPosterCache.set(key, request)
    }
    return request
}

const tmdbTitleCache = new BoundedPromiseCache<string, TmdbTitleMatch | undefined>(TMDB_CACHE_LIMIT, undefined, { missTtlMs: TMDB_MISS_TTL_MS })

/**
 * Strict last-resort artwork by exact title search through the keyed TMDB proxy.
 * Only a unique exact-title hit (and year, when known) resolves; a null payload
 * (no key configured, transport failure) resolves undefined.
 */
export function fetchTmdbArtworkByTitle(
    name: string,
    year: number | undefined,
    itemType?: string,
): Promise<TmdbTitleMatch | undefined> {
    const mediaType = TMDB_TV_TYPES.has(itemType || '') ? 'tv' : 'movie'
    // Row titles can carry a trailing "(YYYY)": TMDB must be queried with the
    // bare title, and TV search wants first_air_date_year (year is movie-only).
    const split = splitTitleAndYear(name, year)
    const title = split.title
    const knownYear = split.year
    const key = `${mediaType}:${title.toLowerCase()}:${knownYear ?? ''}`
    let request = tmdbTitleCache.get(key)
    if (!request) {
        request = (async () => {
            const { proxyFetch } = await import('@/api/metadata/adapters/tmdb')
            const params = new URLSearchParams({ query: title })
            if (knownYear) params.set(mediaType === 'tv' ? 'first_air_date_year' : 'year', String(knownYear))
            const data = await proxyFetch<{ results?: TmdbTitleCandidate[] }>(
                `search/${mediaType}?${params.toString()}`,
                AbortSignal.timeout(8_000),
            )
            return pickUniqueTmdbTitleMatch(title, knownYear, data?.results)
        })()
        tmdbTitleCache.set(key, request)
    }
    return request
}

if (typeof window !== 'undefined') window.addEventListener('online', clearArtFailures)

export function Poster({
    src,
    itemId,
    itemType,
    tmdbId,
    name,
    year,
    preferredSrc,
    className,
    fallback = true,
    displayWidth,
    sizes,
    ...props
}: PosterProps) {
    const [recoveredPoster, setRecoveredPoster] = useState<string>()
    const recoveryGenRef = useRef(0)
    const kitsuRecoveryRef = useRef<string | null>(null)
    const tmdbRecoveryRef = useRef<number | null>(null)
    // Set only when the TMDB id path completed with no usable (non-failed) URL:
    // that is the point where exact-title recovery may take over, TMDB id or not.
    const tmdbRecoveryYieldedRef = useRef(false)
    const titleRecoveryRef = useRef<string | null>(null)

    const width1x = displayWidth ? clampProxyWidth(displayWidth) : undefined

    const trimmedTitle = name?.trim()
    // Identity of the last-resort title search; null when the row has no usable name.
    const titleSearchKey = trimmedTitle ? `${itemType ?? ''}:${trimmedTitle.toLowerCase()}:${year ?? ''}` : null

    const { sources, identity, pinned } = useMemo(() => {
        const cleanSrc = sanitizePosterUrl(src)
        const effectiveSrc = typeof cleanSrc === 'string' && cleanSrc.trim() ? cleanSrc : undefined
        const cleanPinned = sanitizePosterUrl(preferredSrc)
        const pinnedBase = typeof cleanPinned === 'string' && cleanPinned.trim() ? cleanPinned : undefined
        const pinnedUrl = pinnedBase ? proxyUrl(pinnedBase, width1x) : undefined
        const pinned = pinnedBase && pinnedUrl ? { base: pinnedBase, url: pinnedUrl } : undefined
        const cinemetaItemId = getCinemetaItemId(itemId) ?? imdbIdFromPosterUrl(effectiveSrc)
        const own: ArtCandidate[] = []
        const add = (base: string | undefined) => {
            const url = proxyUrl(base, width1x)
            if (base && url && !own.some(c => c.base === base)) own.push({ base, url })
        }
        let hasEmbeddedFallback = false
        if (typeof effectiveSrc === 'string') {
            try {
                const parsed = new URL(effectiveSrc)
                for (const key of ['fallback', 'url']) {
                    const val = parsed.searchParams.get(key)
                    if (val && val.startsWith('http')) {
                        hasEmbeddedFallback = true
                        add(val)
                    }
                }
            } catch {}
        }
        if (!hasEmbeddedFallback) add(effectiveSrc)
        if (fallback && cinemetaItemId) add(getCinemetaPosterUrl(cinemetaItemId))
        const kitsuId = parseKitsuId(itemId)
        return {
            sources: own,
            identity: artIdentity({ imdbId: cinemetaItemId, tmdbId, itemType, kitsuId: kitsuId ? String(kitsuId) : undefined }),
            pinned,
        }
    }, [src, itemId, fallback, width1x, tmdbId, itemType, preferredSrc])

    useEffect(() => {
        recoveryGenRef.current += 1
        setRecoveredPoster(undefined)
        kitsuRecoveryRef.current = null
        tmdbRecoveryRef.current = null
        tmdbRecoveryYieldedRef.current = false
        titleRecoveryRef.current = null
    }, [sources, itemId, tmdbId, titleSearchKey])

    useEffect(() => () => { recoveryGenRef.current += 1 }, [])

    const own = useMemo(() => {
        const recovered = recoveredPoster ? proxyUrl(recoveredPoster, width1x) : undefined
        return recoveredPoster && recovered ? [{ base: recoveredPoster, url: recovered }, ...sources] : sources
    }, [recoveredPoster, sources, width1x])

    // Re-render only when this title's published art or one of this poster's sources changes.
    const artKeys = useMemo(() => {
        const pub = publishedArt(identity)
        return [...(identity ? [identity] : []), ...(pinned ? [pinned.base] : []), ...own.map(c => c.base), ...(pub ? [pub] : [])]
    }, [identity, own, pinned])
    const artKeysId = artKeys.join('|')
    // eslint-disable-next-line react-hooks/exhaustive-deps
    const subscribe = useCallback((listener: () => void) => subscribeArt(artKeys, listener), [artKeysId])
    const artVersion = useSyncExternalStore(subscribe, () => artSnapshot(artKeys))

    const candidates = useMemo(
        () => orderArtCandidates(own, identity, base => proxyUrl(base, width1x) ?? base, undefined, pinned),
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [own, identity, width1x, artVersion, pinned],
    )
    const current = candidates[0]
    const currentSrc = current?.url
    const srcSet = useMemo(() => {
        if (!currentSrc || !displayWidth) return undefined
        const hi = retargetImageUrl(currentSrc, displayWidth * 2)
        return hi && hi !== currentSrc ? `${currentSrc} 1x, ${hi} 2x` : undefined
    }, [currentSrc, displayWidth])
    // Width-descriptor ladder for `sizes` consumers: every candidate is a true
    // served pixel width, so the browser (which knows the DPR) always picks a file
    // at or above rendered px x DPR. Null for sources without sized variants ;
    // those keep the original source.
    const widthLadder = useMemo(() => {
        if (!sizes || !currentSrc) return null
        return posterImageCandidates(currentSrc)
    }, [currentSrc, sizes])
    const widthSrcSet = useMemo(
        () => widthLadder?.map(candidate => `${candidate.url} ${candidate.width}w`).join(', ') ?? undefined,
        [widthLadder],
    )

    useEffect(() => {
        const kitsuId = parseKitsuId(itemId)
        if (!kitsuId || candidates.length > 0 || kitsuRecoveryRef.current) return
        kitsuRecoveryRef.current = kitsuId
        let active = true
        const gen = recoveryGenRef.current
        void fetchKitsuMeta(kitsuId).then(meta => {
            if (active && recoveryGenRef.current === gen && meta?.poster) setRecoveredPoster(meta.poster)
        })
        return () => { active = false }
    }, [itemId, candidates.length])

    // A recovered URL counts only when it survives the failed-art filter: a
    // TMDB id (or title) hit that already failed renders no img and no onError.
    const recoveredUrlUsable = (url: string): boolean =>
        orderArtCandidates([{ base: url, url }], null, base => base).length > 0

    const attemptTitleRecovery = useCallback((): boolean => {
        if (!titleSearchKey || titleRecoveryRef.current === titleSearchKey) return false
        titleRecoveryRef.current = titleSearchKey
        const gen = recoveryGenRef.current
        void fetchTmdbArtworkByTitle(trimmedTitle!, year, itemType).then(match => {
            if (recoveryGenRef.current === gen && match?.posterUrl) setRecoveredPoster(match.posterUrl)
        })
        return true
    }, [titleSearchKey, trimmedTitle, year, itemType])

    // Rows that carry only a TMDB id (no poster, no IMDb identity) recover through the keyed proxy.
    useEffect(() => {
        if (typeof tmdbId !== 'number' || candidates.length > 0 || tmdbRecoveryRef.current === tmdbId) return
        tmdbRecoveryRef.current = tmdbId
        let active = true
        const gen = recoveryGenRef.current
        void fetchTmdbPosterUrl(tmdbId, itemType).then(url => {
            if (!active || recoveryGenRef.current !== gen) return
            if (url && recoveredUrlUsable(url)) {
                setRecoveredPoster(url)
                return
            }
            // The id path yielded nothing usable (no art, or only an already
            // failed URL): the exact-title search is the next and last resort.
            tmdbRecoveryYieldedRef.current = true
            attemptTitleRecovery()
        })
        return () => { active = false }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [tmdbId, candidates.length, itemType, titleSearchKey, trimmedTitle, year])

    // Last resort by exact title: no poster and no IMDb identity, or a numeric
    // TMDB id whose recovery already yielded no usable URL. Also fires when
    // every raw source was filtered out by the failed-art cache, leaving zero
    // usable candidates and no img element to raise onError (recoveredPoster
    // is a dep so a failed recovered URL re-arms this check).
    useEffect(() => {
        if (!titleSearchKey || candidates.length > 0 || titleRecoveryRef.current === titleSearchKey) return
        if (typeof tmdbId === 'number' && !tmdbRecoveryYieldedRef.current) return
        let active = true
        titleRecoveryRef.current = titleSearchKey
        const gen = recoveryGenRef.current
        void fetchTmdbArtworkByTitle(trimmedTitle!, year, itemType).then(match => {
            if (active && recoveryGenRef.current === gen && match?.posterUrl) setRecoveredPoster(match.posterUrl)
        })
        return () => { active = false }
    }, [titleSearchKey, tmdbId, candidates.length, trimmedTitle, year, itemType, recoveredPoster])

    // A failed image is skipped by every poster of this title, so the next candidate is the
    // same everywhere; recoveries run alongside and take over when they resolve.
    const handleError = () => {
        if (current) markArtFailed(identity, current.base)
        const kitsuId = parseKitsuId(itemId)
        const gen = recoveryGenRef.current
        if (kitsuId && !kitsuRecoveryRef.current) {
            kitsuRecoveryRef.current = kitsuId
            void fetchKitsuMeta(kitsuId).then(meta => {
                if (recoveryGenRef.current === gen && meta?.poster) setRecoveredPoster(meta.poster)
            })
            return
        }
        if (typeof tmdbId === 'number' && tmdbRecoveryRef.current !== tmdbId) {
            tmdbRecoveryRef.current = tmdbId
            void fetchTmdbPosterUrl(tmdbId, itemType).then(url => {
                if (recoveryGenRef.current !== gen) return
                if (url && recoveredUrlUsable(url)) setRecoveredPoster(url)
                else {
                    tmdbRecoveryYieldedRef.current = true
                    attemptTitleRecovery()
                }
            })
            return
        }
        attemptTitleRecovery()
    }

    if (!currentSrc) {
        return (
            <div className={cn(
                "w-full h-full flex items-center justify-center bg-muted/40 transition-[transform,opacity,box-shadow]",
                className
            )}>
                <div className="flex h-full w-full flex-col items-center justify-center gap-1.5 p-2">
                    {itemType === 'series' ? (
                        <Tv className="h-6 w-6 text-muted-foreground/30" />
                    ) : (
                        <Film className="h-6 w-6 text-muted-foreground/30" />
                    )}
                    {props.alt && (
                        <span className="line-clamp-2 text-center text-[10px] font-medium text-muted-foreground/50">{props.alt}</span>
                    )}
                </div>
            </div>
        )
    }

    return (
        <img
            loading="lazy"
            decoding="async"
            src={currentSrc}
            srcSet={widthSrcSet ?? srcSet}
            sizes={widthSrcSet ? sizes : undefined}
            className={cn("w-full h-full object-cover", className)}
            onError={handleError}
            {...props}
            onLoad={(event) => { if (current) markArtLoaded(identity, current.base); props.onLoad?.(event) }}
        />
    )
}
