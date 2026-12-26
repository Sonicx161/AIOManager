import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { RoundSpinner } from '@/components/ui/AnimatedIcons'
import { CheckCircle2, ExternalLink, WifiOff } from 'lucide-react'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useEffect, useMemo, useState, useCallback } from 'react'
import pkg from '../../package.json'
import { useUIStore } from '@/store/uiStore'
import { useSyncStore } from '@/store/syncStore'
import { openWhenNoTextEntry } from '@/lib/text-entry-focus'
import {
    applyInlineFormatting,
    dedupeReleaseTitle,
    formatReleaseDate,
    parseReleaseBody,
    safeHttpsUrl,
    unseenSummary,
} from '@/lib/whats-new-parser'

interface Release {
    tag_name: string
    name: string
    body: string
    published_at: string
    html_url: string
}

const GITHUB_RELEASES_URL = 'https://api.github.com/repos/sonicx161/AIOManager/releases'

// Built-in notes carry no publish date: claiming today offline would be a guess.
const FALLBACK_RELEASE: Release = {
    tag_name: `v${pkg.version}`,
    name: `v${pkg.version}`,
    published_at: '',
    html_url: `https://github.com/sonicx161/AIOManager/releases/tag/v${pkg.version}`,
    body: `### Connections

- **RealStream** - RealStream was retired for RealFin, a Jellyfin app that works with regular Jellyfin servers and AIOStreams or AIOMetadata Jellyfin servers. Existing connections no longer sync and can be removed without affecting your addons or other connections.
- **Multi-platform connections** - Mirror your addon configuration to Stremio, Nuvio, and Hydra (inbound and outbound) from a single account.

- **Bidirectional reconciler** - The sync engine detects changes on both sides and propagates them. Addons added or removed on any connected platform sync to all others.

- **Connection API keys** - Credentials are encrypted at rest on the server using AES-256-GCM and never exposed to the client after initial setup.


### Discover

- **New Discover tab** - Browse and install community addons directly from the addon page.

### Security

- **SSRF protection with DNS resolution** - Server-side URL validation now resolves DNS to block private IP ranges, preventing internal network scanning.

- **Per-record sync salt** - Each sync payload uses a unique salt, preventing key derivation attacks across users.

- **Race condition mutexes** - Profile switching and sync writes are serialized to prevent data corruption under concurrent access.

- **Tombstone system** - Deleted addons are tracked with tombstones to prevent accidental resurrection during sync.

- **Backfill episode recovery** - Watch history repair now recovers missing episode data from available sources.

- **Anti-wipe guard** - Bulk addon removal is blocked unless triggered by a legitimate profile switch.

### UI

- **Container patterns** - Consistent card and wrapper styling across the app with proper border, shadow, and background treatment.

- **Button variants** - Toolbar and action buttons now use the \`outline\` variant for visual hierarchy. Dialog actions use \`subtle\`.

- **Connection cards** - Connections are displayed as clickable cards with hover lift and chevron indicators. No more three-dot menus.

### Fixes

- **Replay share links** - Share links for watch history replays now generate correctly.

- **Binge streak fixes** - Streak calculations now properly handle midnight boundaries and timezone offsets.
`
}

export function WhatsNewModal({ triggerOpen, onOpenChange }: {
    triggerOpen?: boolean
    onOpenChange?: (open: boolean) => void
}) {
    const currentVersion = pkg.version
    const open = useUIStore(s => s.isWhatsNewOpen)
    const setOpen = useUIStore(s => s.setWhatsNewOpen)
    const lastSeenVersion = useSyncStore(s => s.lastSeenVersion)
    const setLastSeenVersion = useSyncStore(s => s.setLastSeenVersion)
    const [releases, setReleases] = useState<Release[]>([])
    const [loading, setLoading] = useState(false)
    const [fetchError, setFetchError] = useState(false)
    const [selectedTag, setSelectedTag] = useState('')
    const [category, setCategory] = useState('All')

    const fetchReleases = useCallback(async () => {
        setLoading(true)
        setFetchError(false)
        try {
            const res = await fetch(`${GITHUB_RELEASES_URL}?per_page=5`)
            if (res.ok) {
                const data: Release[] = await res.json()
                const hasCurrent = data.some(r => r.tag_name.startsWith(`v${pkg.version}`) || r.tag_name.startsWith(pkg.version))
                setReleases(hasCurrent ? data : [FALLBACK_RELEASE, ...data])
            } else {
                setFetchError(true)
                setReleases([FALLBACK_RELEASE])
            }
        } catch {
            // Fallback to internal release if fetch completely fails (e.g., adblock, offline)
            setFetchError(true)
            setReleases([FALLBACK_RELEASE])
        } finally {
            setLoading(false)
        }
    }, [])

    useEffect(() => {
        if (open && releases.length === 0) {
            fetchReleases()
        }
    }, [open, releases.length, fetchReleases])

    useEffect(() => {
        // The operator console is not the app; release notes wait for the next app visit.
        if (window.location.pathname.startsWith('/dashboard')) return
        if (lastSeenVersion !== currentVersion) {
            // Small delay so the app finishes mounting first, and the dialog never pulls
            // focus out of a field the user is typing in.
            return openWhenNoTextEntry(() => setOpen(true), 1500)
        }
    }, [currentVersion, setOpen, lastSeenVersion])

    useEffect(() => {
        if (triggerOpen) {
            setOpen(true)
        }
    }, [triggerOpen, setOpen])

    const handleOpenChange = (value: boolean) => {
        setOpen(value)
        onOpenChange?.(value)
        if (!value) {
            setLastSeenVersion(currentVersion)
        }
    }

    const build = (pkg as { build?: number }).build
    const currentVersionStr = `${pkg.version}${build ? `+build.${build}` : ''}`
    const isCurrentTag = (tagName: string) => {
        const bare = tagName.replace(/^v/, '')
        return bare === currentVersionStr || bare === pkg.version
    }

    const selectedRelease = useMemo(() => {
        if (releases.length === 0) return null
        return releases.find(r => r.tag_name === selectedTag) ?? releases[0]
    }, [releases, selectedTag])

    const sections = useMemo(
        () => parseReleaseBody(selectedRelease?.body || ''),
        [selectedRelease],
    )

    const categories = useMemo(() => {
        const titles = sections.map(s => s.title).filter(Boolean)
        return ['All', ...titles.filter((title, i) => titles.indexOf(title) === i)]
    }, [sections])

    // A category from the previous release must not hide the new release body.
    const activeCategory = categories.includes(category) ? category : 'All'
    const visibleSections = activeCategory === 'All'
        ? sections
        : sections.filter(s => s.title === activeCategory)

    const unseen = useMemo(
        () => (lastSeenVersion && lastSeenVersion !== currentVersion)
            ? unseenSummary(releases.map(r => r.tag_name), lastSeenVersion)
            : '',
        [releases, lastSeenVersion, currentVersion],
    )

    const handleSelectRelease = (tag: string) => {
        setSelectedTag(tag)
        const next = releases.find(r => r.tag_name === tag)
        const nextTitles = next ? parseReleaseBody(next.body || '').map(s => s.title).filter(Boolean) : []
        if (category !== 'All' && !nextTitles.includes(category)) {
            setCategory('All')
        }
    }

    const usingFallback = fetchError && !loading
    const metaTitle = selectedRelease ? dedupeReleaseTitle(selectedRelease.tag_name, selectedRelease.name) : ''
    const metaDate = selectedRelease ? formatReleaseDate(selectedRelease.published_at) : ''
    const releaseUrl = selectedRelease ? safeHttpsUrl(selectedRelease.html_url) : ''
    const isFallbackSelected = selectedRelease?.tag_name === FALLBACK_RELEASE.tag_name
        && selectedRelease?.published_at === FALLBACK_RELEASE.published_at

    return (
        <Dialog open={open} onOpenChange={handleOpenChange}>
            <DialogContent className="surface-dialog flex max-h-[88vh] min-h-0 sm:w-[calc(100vw-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl">

                <DialogHeader className="flex-shrink-0 border-b border-border/40 px-5 pb-4 pt-5 sm:px-6">
                    <div className="min-w-0 pr-10">
                        <DialogTitle className="text-xl tracking-tight">What's New</DialogTitle>
                        <p className="mt-1 text-sm text-muted-foreground">
                            Latest updates, fixes, and quality-of-life improvements.
                        </p>
                    </div>
                    {releases.length > 0 && (
                        <div className="mt-4 flex flex-wrap items-center gap-2.5">
                            <div className="min-w-0">
                                <Select value={selectedRelease?.tag_name ?? ''} onValueChange={handleSelectRelease}>
                                    <SelectTrigger id="whats-new-version" aria-label="Choose release version" className="phone-target max-w-full rounded-lg py-2 pl-3 pr-3 text-sm font-semibold text-foreground">
                                        <SelectValue />
                                    </SelectTrigger>
                                    <SelectContent>
                                        {releases.map(release => (
                                            <SelectItem key={release.tag_name} value={release.tag_name}>
                                                {release.tag_name}{isCurrentTag(release.tag_name) ? ' (current)' : ''}
                                            </SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                            </div>
                            {unseen && (
                                <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                                    <span className="h-1.5 w-1.5 rounded-full bg-primary" aria-hidden="true" />
                                    {unseen}
                                </span>
                            )}
                        </div>
                    )}
                </DialogHeader>

                {releases.length > 0 && !loading && categories.length > 1 && (
                    <div
                        role="group"
                        aria-label="Filter by topic"
                        className="flex flex-shrink-0 gap-1.5 overflow-x-auto px-5 pb-3 pt-3 sm:px-6"
                    >
                        {categories.map(cat => (
                            <button
                                key={cat}
                                type="button"
                                aria-pressed={activeCategory === cat}
                                onClick={() => setCategory(cat)}
                                className={cat === activeCategory
                                    ? 'surface-pill phone-target shrink-0 rounded-full px-3.5 py-1.5 text-xs font-semibold text-foreground'
                                    : 'phone-target shrink-0 rounded-full border border-transparent px-3.5 py-1.5 text-xs font-semibold text-muted-foreground hover:text-foreground'}
                            >
                                {cat}
                            </button>
                        ))}
                    </div>
                )}

                <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3 sm:px-4 sm:py-4">
                    <div className="surface-well rounded-2xl p-4 sm:p-5">
                        {loading && (
                            <div className="flex items-center justify-center gap-2 py-14 text-sm text-muted-foreground" role="status">
                                <RoundSpinner className="h-5 w-5 animate-spin" />
                                Loading release notes...
                            </div>
                        )}

                        {!loading && releases.length === 0 && (
                            <div className="py-14 text-center text-sm text-muted-foreground">
                                No release notes available.
                            </div>
                        )}

                        {!loading && usingFallback && (
                            <div className="surface-card mb-4 flex items-start gap-2.5 rounded-xl p-3 text-sm text-muted-foreground" role="status">
                                <WifiOff className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                                <span className="min-w-0 flex-1">
                                    <span className="font-semibold text-foreground">Showing built-in notes. Could not reach GitHub.</span>
                                </span>
                                <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    onClick={() => { void fetchReleases() }}
                                    className="phone-target shrink-0 rounded-lg"
                                >
                                    Retry
                                </Button>
                            </div>
                        )}

                        {!loading && selectedRelease && (
                            <section>
                                <div className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1">
                                    <span className="text-sm font-bold text-primary">{selectedRelease.tag_name}</span>
                                    {metaTitle && (
                                        <span className="text-sm font-semibold text-foreground">{metaTitle}</span>
                                    )}
                                    {metaDate && !isFallbackSelected && (
                                        <span className="text-xs text-muted-foreground">{metaDate}</span>
                                    )}
                                    {isCurrentTag(selectedRelease.tag_name) && (
                                        <span className="inline-flex items-center gap-1 text-xs font-semibold text-success">
                                            <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                                            Current
                                        </span>
                                    )}
                                    {releaseUrl && (
                                        <a
                                            href={releaseUrl}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className="ml-auto inline-flex items-center gap-1 text-xs font-semibold text-primary hover:underline"
                                        >
                                            <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                                            GitHub
                                        </a>
                                    )}
                                </div>

                                {visibleSections.length === 0 && (
                                    <div className="py-10 text-center text-sm text-muted-foreground">
                                        Nothing in this topic for {selectedRelease.tag_name}.
                                    </div>
                                )}

                                {visibleSections.map((section, si) => (
                                    <div key={`${section.title}-${si}`} className="surface-card mb-4 rounded-2xl p-4 last:mb-0">
                                        {section.title && (
                                            <h3 className="mb-2 border-b border-border/30 pb-2 text-xs font-bold uppercase tracking-[0.14em] text-muted-foreground">
                                                {section.title}
                                            </h3>
                                        )}
                                        <div className="divide-y divide-border/40">
                                            {section.lines.map((line, li) => (
                                                line.kind === 'quote' ? (
                                                    <blockquote
                                                        key={li}
                                                        className="my-2 rounded-r-xl border-l-2 border-primary/30 bg-muted/30 py-2.5 pl-3 pr-2 text-sm italic leading-6 text-muted-foreground"
                                                    >
                                                        <span dangerouslySetInnerHTML={{ __html: applyInlineFormatting(line.text) }} />
                                                    </blockquote>
                                                ) : line.kind === 'bullet' ? (
                                                    <div key={li} className="flex gap-2.5 py-2.5 text-sm leading-6 text-muted-foreground">
                                                        <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-primary" aria-hidden="true" />
                                                        <span className="min-w-0 flex-1 break-words" dangerouslySetInnerHTML={{ __html: applyInlineFormatting(line.text) }} />
                                                    </div>
                                                ) : (
                                                    <p
                                                        key={li}
                                                        className="py-2.5 text-sm leading-6 text-muted-foreground break-words"
                                                        dangerouslySetInnerHTML={{ __html: applyInlineFormatting(line.text) }}
                                                    />
                                                )
                                            ))}
                                        </div>
                                    </div>
                                ))}
                            </section>
                        )}
                    </div>
                </div>

                <div className="flex flex-shrink-0 items-center justify-between gap-3 border-t border-border/40 px-4 py-3 sm:px-6">
                    <Button variant="ghost" size="sm" asChild className="phone-target gap-1.5 rounded-xl">
                        <a
                            href="https://github.com/sonicx161/AIOManager/releases"
                            target="_blank"
                            rel="noopener noreferrer"
                        >
                            <ExternalLink className="h-3.5 w-3.5" />
                            All Releases
                        </a>
                    </Button>
                    <Button size="sm" onClick={() => handleOpenChange(false)} className="phone-target rounded-xl px-5">
                        Got it
                    </Button>
                </div>
            </DialogContent>
        </Dialog>
    )
}
