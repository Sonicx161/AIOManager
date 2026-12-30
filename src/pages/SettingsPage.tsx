import { applySectionFilter } from '@/lib/export-section-filter'
import { useState, useRef, useEffect, useMemo, useCallback, useSyncExternalStore, Suspense, type CSSProperties } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { m, AnimatePresence } from 'framer-motion'
import { cn } from '@/lib/utils'
import { isSyncioExport, parseSyncioExport } from '@/lib/syncio-import'
import { readAccountImport } from '@/lib/account-membership'
import { diffWatchHistoryImport, type WatchHistoryImportDiff } from '@/lib/event-tombstones'
import { useTheme, type Theme } from '@/contexts/ThemeContext'
import { useAccountStore } from '@/store/accountStore'
import { useAddonStore } from '@/store/addonStore'
import { useLibraryCache } from '@/store/libraryCache'
import { useUIStore } from '@/store/uiStore'
import { Button } from '@/components/ui/button'
import { Tooltip } from '@/components/ui/tooltip'
import { Switch } from '@/components/ui/switch'
import { toast } from '@/hooks/use-toast'
import { useDocumentTitle } from '@/hooks/use-document-title'
import { copyToClipboard } from '@/lib/clipboard'
import {
    AlertDialog,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import {
    Trash2,
    EyeOff,
    Download,
    Upload,
    ChevronLeft,
    AlertTriangle,
    CheckCircle2,
    ChevronRight,
    FileJson,
    Activity,
    KeyRound,
    Palette,
    User,
    Wrench,
    Zap,
} from 'lucide-react'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { ConfirmationDialog } from '@/components/ui/confirmation-dialog'
import { canInstall, subscribeInstall } from '@/lib/pwa'
import { lazyChunk } from '@/lib/lazy-chunk'


import { AccountSection } from '@/components/settings/AccountSection'
import { SyncSummarySection } from '@/components/settings/SyncSummarySection'
import { AutoUpdateSection } from '@/components/settings/AutoUpdateSection'
import { NotificationsSection } from '@/components/settings/NotificationsSection'
import { InstallAppCard } from '@/components/settings/InstallAppCard'
import { SettingsSearch, resolveSectionElement, searchSettings, SETTING_PAGE_LABELS, type SettingSearchEntry } from '@/components/settings/SettingsNavigation'
import { SettingsRootList } from '@/components/settings/SettingsRootList'
import { AccountNoticesList, AccountNoticesRootRow, NoticesReveal, NOTICES_TITLE } from '@/components/settings/AccountNoticesSection'
import { useNoticesVisible } from '@/hooks/useAccountNotices'
import { SettingsGroup, SettingsGroupFooter, SettingsRow } from '@/components/settings/SettingsRows'
import { nextLegacyJump, resolveSelectedPage, resolveSettingsPage, stripFadeState, stripScrollLeftForActiveTab, stripWheelTarget, SETTINGS_TAB_SHORT_LABELS, type SettingsPageId, type SettingsPageSelection } from '@/components/settings/settings-model'
import { resetRouteScroll } from '@/lib/route-scroll'
import { ToolbarShell } from '@/components/ui/toolbar-shell'
import { DashboardEntry } from '@/components/common/DashboardEntry'

type ImportPreview = {
    hasAccounts: boolean
    fileName: string
    sizeLabel: string
    version?: string
    exportedAt?: string
    counts: {
        accounts: number
        matchingAccounts: number
        savedAddons: number
        profiles: number
        failoverRules: number
        accountStates: number
        vaultKeys: number | string
        changelog: number
        settings: number
        watchEvents: number
        watchHistory?: WatchHistoryImportDiff
    }
    warnings: string[]
    errors: string[]
}

type PendingImport = {
    data: Record<string, unknown>
    preview: ImportPreview
}

// The Appearance tab is the only consumer of the full theme catalog, so it
// stays out of the Settings route chunk until that tab renders.
const ThemeSection = lazyChunk(() => import('@/components/settings/ThemeSection').then(m => ({ default: m.ThemeSection })))

// Only the selected Settings page mounts its sections, so each one loads on
// first use instead of riding the whole Settings route chunk.
const IntegrationsSection = lazyChunk(() => import('@/components/settings/IntegrationsSection').then(m => ({ default: m.IntegrationsSection })))
const ApiKeysSection = lazyChunk(() => import('@/components/settings/ApiKeysSection').then(m => ({ default: m.ApiKeysSection })))
const RememberedDevicesSection = lazyChunk(() => import('@/components/settings/RememberedDevicesSection').then(m => ({ default: m.RememberedDevicesSection })))
const SyncDiagnostics = lazyChunk(() => import('@/components/settings/SyncDiagnostics').then(m => ({ default: m.SyncDiagnostics })))
const RepairTools = lazyChunk(() => import('@/components/settings/RepairTools').then(m => ({ default: m.RepairTools })))
const AutopilotSafety = lazyChunk(() => import('@/components/settings/AutopilotSafety').then(m => ({ default: m.AutopilotSafety })))
const DangerZone = lazyChunk(() => import('@/components/settings/DangerZone').then(m => ({ default: m.DangerZone })))
const PrivacyControls = lazyChunk(() => import('@/components/settings/PrivacyControls').then(m => ({ default: m.PrivacyControls })))

// Reports when the lazy chunk has actually mounted so an in-flight anchor jump
// can correct its scroll position after the section's real height lands.
function ThemeSectionBoundary({ theme, setTheme, onReady }: {
    theme: Theme
    setTheme: (theme: Theme) => void
    onReady: () => void
}) {
    useEffect(() => { onReady() }, [onReady])
    return <ThemeSection theme={theme} setTheme={setTheme} />
}

function LazySectionFallback() {
    return <div className="h-24 animate-pulse rounded-2xl bg-muted/30" aria-hidden />
}

// Fires once the suspended section really mounted so an in-flight anchor jump
// can correct its scroll position after the section's height lands.
function SectionReady({ onReady }: { onReady: () => void }) {
    useEffect(() => { onReady() }, [onReady])
    return null
}

const asArray = (value: unknown): unknown[] => {
    if (Array.isArray(value)) return value
    if (value && typeof value === 'object') return Object.values(value)
    return []
}

const getPreviewAccounts = (data: Record<string, unknown>) => {
    return readAccountImport(data) || []
}

const getPreviewSavedAddons = (data: Record<string, unknown>) => asArray(
    data?.savedAddons ||
    data?.['stremio-manager:addon-library'] ||
    data?.templates ||
    (data?.addons as Record<string, unknown> | undefined)?.savedAddons ||
    (Array.isArray(data) ? data : null)
)

const getPreviewProfiles = (data: Record<string, unknown>) => asArray(data?.profiles || data?.['stremio-manager:profiles'])

const getPreviewFailoverRules = (data: Record<string, unknown>) => {
    if (Array.isArray(data?.failover)) return data.failover as unknown[]
    return asArray((data?.failover as Record<string, unknown> | undefined)?.rules || data?.['stremio-manager:failover-rules'])
}

const formatFileSize = (size: number) => {
    if (size < 1024) return `${size} B`
    if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
    return `${(size / (1024 * 1024)).toFixed(1)} MB`
}

const BACKUP_SECTIONS = [
    { key: 'accounts', label: 'Accounts & Connections', description: 'Stremio/Nuvio accounts, auth keys, addon configs' },
    { key: 'watchHistory', label: 'Watch History', description: 'Local watch events, snapshot and deletions' },
    { key: 'library', label: 'Saved Addons', description: 'Library snapshots, profiles, tags' },
    { key: 'vault', label: 'Vault Keys', description: 'Debrid service credentials' },
    { key: 'failover', label: 'Autopilot Rules', description: 'Failover rules and webhook config' },
    { key: 'settings', label: 'Settings & Themes', description: 'App settings, privacy, custom themes' },
    { key: 'notes', label: 'Notes', description: 'Sticky notes and trash' },
]

/** One backup section toggle row; the import and export dialogs render the same markup. */
function BackupSectionRow({ section, isSelected, onToggle }: {
    section: (typeof BACKUP_SECTIONS)[number]
    isSelected: boolean
    onToggle: () => void
}) {
    return (
        <button
            type="button"
            data-theme-part="button"
            aria-pressed={isSelected}
            onClick={onToggle}
            className={`flex w-full min-w-0 items-start gap-2 rounded-xl border p-2.5 text-left transition-colors ${isSelected ? 'border-primary/30 bg-primary/8' : 'border-border/30 bg-muted/20 opacity-60'}`}
        >
            <div className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border ${isSelected ? 'border-primary bg-primary text-primary-foreground' : 'border-muted-foreground/40'}`}>
                {isSelected && <CheckCircle2 className="h-3 w-3" />}
            </div>
            <div className="min-w-0 flex-1">
                <p className="break-words text-xs font-medium text-foreground">{section.label}</p>
                <p className="line-clamp-1 break-words text-xs text-muted-foreground">{section.description}</p>
            </div>
        </button>
    )
}


// Desktop renders the tab layout at lg and up; below lg the phone home list applies.
const DESKTOP_QUERY = '(min-width: 1024px)'
const subscribeDesktop = (notify: () => void) => {
    const query = window.matchMedia(DESKTOP_QUERY)
    query.addEventListener('change', notify)
    return () => query.removeEventListener('change', notify)
}
const isDesktopNow = () => window.matchMedia(DESKTOP_QUERY).matches

/** Desktop tabs: the five regroup A pages plus a set-apart Danger zone. */
const SETTINGS_TABS: readonly { id: SettingsPageId; icon: typeof User }[] = [
    { id: 'account-sync', icon: User },
    { id: 'appearance-privacy', icon: Palette },
    { id: 'keys', icon: KeyRound },
    { id: 'updates-activity', icon: Zap },
    { id: 'devices-maintenance', icon: Wrench },
    { id: 'danger-zone', icon: AlertTriangle },
]

export function SettingsPage() {
    useDocumentTitle('Settings')
    const { theme, setTheme } = useTheme()
    const accounts = useAccountStore(s => s.accounts)
    const exportAccounts = useAccountStore(s => s.exportAccounts)
    const importAccounts = useAccountStore(s => s.importAccounts)
    const initializeAddonStore = useAddonStore(s => s.initialize)
    const isPrivacyModeEnabled = useUIStore(s => s.isPrivacyModeEnabled)
    const togglePrivacyMode = useUIStore(s => s.togglePrivacyMode)
    const liveActivity = useUIStore(s => s.liveActivity)
    const setLiveActivity = useUIStore(s => s.setLiveActivity)
    const privacyLevelNames = useUIStore(s => s.privacyLevelNames)
    const privacyLevelUrls = useUIStore(s => s.privacyLevelUrls)
    const privacyLevelProfiles = useUIStore(s => s.privacyLevelProfiles)
    const privacyLevelEmail = useUIStore(s => s.privacyLevelEmail)
    const setPrivacyOption = useUIStore(s => s.setPrivacyOption)
    const { clear: clearLibraryCache, invalidate } = useLibraryCache()

    // Same availability rule as InstallAppCard: the section only renders when the browser can install.
    const [installable, setInstallable] = useState(canInstall())
    useEffect(() => subscribeInstall(setInstallable), [])
    // Same emptiness rule as SyncSummarySection; the anchor wrapper stays in the
    // DOM (empty:hidden) so search jumps always find it.
    const library = useAddonStore(s => s.library)
    const hasSyncedAddons = useMemo(() => Object.values(library).some(addon => addon.syncWithInstalled), [library])

    const location = useLocation()
    const navigate = useNavigate()
    // The selected page lives in the hash like the old tabs did; legacy tab ids
    // (general/appearance/data/advanced) resolve through settings-model so
    // existing /settings#... deep links still land on the right section.
    const hash = location.hash.slice(1)
    const page = resolveSettingsPage(hash)

    const navigateToPage = (next: SettingsPageSelection, replace = false) => {
        if (next === resolveSettingsPage(location.hash.slice(1))) return
        navigate({ pathname: location.pathname, search: location.search, hash: next === 'root' ? '' : `#${next}` }, { preventScrollReset: true, replace })
    }

    // Desktop tabs share the hash routing: /settings with no hash opens the
    // first tab, legacy tab ids resolve through settings-model. Tab switches
    // replace history so arrowing across tabs never stacks back steps.
    const isDesktop = useSyncExternalStore(subscribeDesktop, isDesktopNow, isDesktopNow)
    const noticesVisible = useNoticesVisible()
    const noticesOpen = !isDesktop && noticesVisible && hash === 'notices'
    const openNotices = () => navigate({ pathname: location.pathname, search: location.search, hash: '#notices' }, { preventScrollReset: true })
    const closeNotices = () => navigate({ pathname: location.pathname, search: location.search, hash: '' }, { preventScrollReset: true })
    const noticesHeadingRef = useRef<HTMLHeadingElement>(null)
    const noticesRowRef = useRef<HTMLButtonElement>(null)
    const noticesWasOpen = useRef(false)
    useEffect(() => {
        if (noticesOpen) noticesHeadingRef.current?.focus()
        else if (noticesWasOpen.current) noticesRowRef.current?.focus()
        noticesWasOpen.current = noticesOpen
    }, [noticesOpen])
    const activeTab = resolveSelectedPage(hash, true) ?? 'account-sync'
    const handleTabChange = (next: string) => {
        if (next === activeTab) return
        navigateToPage(next as SettingsPageId, true)
        // Instant top on tab switch; lives here (not in navigateToPage) so the
        // search-jump pendingDestination effect still wins afterwards.
        resetRouteScroll()
    }
    const handleBackToRoot = () => {
        navigateToPage('root')
        resetRouteScroll()
    }
    // The app header is sticky and its nav row can wrap, so section jumps
    // clear the measured header height. The floating nav pill sits inside
    // the header, so measure below its bottom edge plus a small gap.
    const [headerHeight, setHeaderHeight] = useState(105)
    useEffect(() => {
        const header = document.querySelector('header')
        if (!header) return
        const update = () => {
            const headerRect = header.getBoundingClientRect()
            const pill = header.querySelector('nav[aria-label="Main"], nav[aria-label="Dashboard"]') ?? header.querySelector('nav')
            const pillBottom = pill ? pill.getBoundingClientRect().bottom : 0
            setHeaderHeight(Math.max(headerRect.bottom, pillBottom) + 8)
        }
        update()
        const observer = new ResizeObserver(update)
        observer.observe(header)
        const pill = header.querySelector('nav')
        if (pill) observer.observe(pill)
        return () => observer.disconnect()
    }, [])
    // Tab strip overflow: edge fades signal hidden tabs and the wheel scrolls
    // the strip horizontally instead of the page.
    const tabStripRef = useRef<HTMLDivElement>(null)
    const [stripScroll, setStripScroll] = useState({ left: false, right: false })
    const updateStripScroll = useCallback(() => {
        const el = tabStripRef.current
        if (!el) return
        setStripScroll(stripFadeState(el.scrollLeft, el.clientWidth, el.scrollWidth))
    }, [])
    useEffect(() => {
        const el = tabStripRef.current
        if (!el) return
        // Keep the active tab in view on deep links, search jumps and arrows.
        const activeTrigger = el.querySelector<HTMLElement>('[role="tab"][data-state="active"], [data-state="active"]')
        if (activeTrigger) {
            const stripRect = el.getBoundingClientRect()
            const tabRect = activeTrigger.getBoundingClientRect()
            const tabOffsetLeft = tabRect.left - stripRect.left + el.scrollLeft
            const target = stripScrollLeftForActiveTab(el.scrollLeft, el.clientWidth, tabOffsetLeft, tabRect.width, el.scrollWidth)
            if (target !== el.scrollLeft) el.scrollLeft = target
        }
        updateStripScroll()
        const onWheel = (event: WheelEvent) => {
            const target = stripWheelTarget(el.scrollLeft, event.deltaY, el.scrollWidth - el.clientWidth)
            if (target === null) return
            event.preventDefault()
            el.scrollLeft = target
        }
        el.addEventListener('wheel', onWheel, { passive: false })
        window.addEventListener('resize', updateStripScroll)
        return () => {
            el.removeEventListener('wheel', onWheel)
            window.removeEventListener('resize', updateStripScroll)
        }
    }, [updateStripScroll, isDesktop, activeTab])

    // "Find a setting" search destination. The search itself lives in
    // SettingsNavigation; this only routes to the EXISTING page + section so
    // the URL-driven page history keeps working exactly as before.
    const [pendingDestination, setPendingDestination] = useState<{
        anchor: string
        heading?: string
        page: SettingsPageId
    } | null>(null)
    const [highlightedAnchor, setHighlightedAnchor] = useState<string | null>(null)
    // Remember the last anchor jump so it can be re-applied once the lazy
    // ThemeSection mounts and moves everything below it.
    const lastFocusTarget = useRef<{ anchor: string; heading?: string } | null>(null)
    const [themeSectionMounted, setThemeSectionMounted] = useState(false)
    const markThemeSectionMounted = useCallback(() => setThemeSectionMounted(true), [])
    const [lazySectionsMounted, setLazySectionsMounted] = useState(0)
    const markLazySectionMounted = useCallback(() => setLazySectionsMounted(n => n + 1), [])

    // Live query from the search field; non-empty queries filter the home list.
    const [rowQuery, setRowQuery] = useState('')
    const filterPages = useMemo(() => {
        if (!rowQuery.trim()) return null
        return searchSettings(rowQuery, 100).reduce((set, match) => set.add(match.entry.page), new Set<SettingsPageId>())
    }, [rowQuery])

    // A legacy deep link (#about, #repair, #notifications, ...) also names the
    // section it used to open, so queue the scroll-and-highlight flow for it.
    // Only consecutive identical hashes dedupe: moving away re-arms the guard.
    const handledLegacyHash = useRef<string | null>(null)
    useEffect(() => {
        const current = location.hash.slice(1)
        const jump = nextLegacyJump(handledLegacyHash.current, current)
        handledLegacyHash.current = current
        if (jump?.anchor) setPendingDestination({ anchor: jump.anchor, heading: undefined, page: jump.page })
    }, [location.hash])

    const handleSearchNavigate = (entry: SettingSearchEntry) => {
        setPendingDestination({ anchor: entry.anchor ?? entry.id, heading: entry.heading, page: entry.page })
        setRowQuery('')
        if (entry.page !== page) navigateToPage(entry.page)
    }

    useEffect(() => {
        if (!pendingDestination || pendingDestination.page !== page) return
        let cancelled = false
        const startedAt = performance.now()
        const tryFocusDestination = () => {
            if (cancelled) return
            const target = resolveSectionElement(pendingDestination.anchor, pendingDestination.heading)
            if (target) {
                target.scrollIntoView({ behavior: 'smooth', block: 'start' })
                target.setAttribute('tabindex', '-1')
                target.focus({ preventScroll: true })
                lastFocusTarget.current = { anchor: pendingDestination.anchor, heading: pendingDestination.heading }
                setHighlightedAnchor(pendingDestination.anchor)
                setPendingDestination(null)
            } else if (performance.now() - startedAt < 1500) {
                requestAnimationFrame(tryFocusDestination)
            } else {
                setPendingDestination(null)
            }
        }
        requestAnimationFrame(tryFocusDestination)
        return () => { cancelled = true }
    }, [page, pendingDestination])

    useEffect(() => {
        if (!highlightedAnchor) return
        const timeout = setTimeout(() => setHighlightedAnchor(null), 2200)
        return () => clearTimeout(timeout)
    }, [highlightedAnchor])

    // The target was resolvable before its lazy section loaded, so the smooth
    // scroll above ran against the short skeleton. Re-apply it whenever any
    // section mounts, otherwise #privacy, #keys and lower jumps land off target.
    useEffect(() => {
        const last = lastFocusTarget.current
        if (!last) return
        const target = resolveSectionElement(last.anchor, last.heading)
        if (!target) return
        target.scrollIntoView({ block: 'start' })
        target.focus({ preventScroll: true })
    }, [themeSectionMounted, lazySectionsMounted])

    const sectionAnchorClass = (anchor: string) =>
        cn(
            'scroll-mt-24 lg:scroll-mt-[var(--settings-scroll-clear)] rounded-3xl transition-shadow duration-700',
            highlightedAnchor === anchor && 'ring-2 ring-primary/40 ring-offset-4 ring-offset-background'
        )

    // Sentence-case heading above each section on the regrouped pages.
    const sectionHeading = (label: string) => (
        <h3 className="mb-2 text-xs font-semibold text-muted-foreground">{label}</h3>
    )

    const [showClearCacheConfirm, setShowClearCacheConfirm] = useState(false)
    const [isClearingCache, setIsClearingCache] = useState(false)

    const [exporting, setExporting] = useState(false)
    const [safetyExporting, setSafetyExporting] = useState(false)
    const [importing, setImporting] = useState(false)
    const [pendingImport, setPendingImport] = useState<PendingImport | null>(null)
    const [importAccountMode, setImportAccountMode] = useState<'merge' | 'restore'>('merge')
    const fileInputRef = useRef<HTMLInputElement>(null)
    const [showExportDialog, setShowExportDialog] = useState(false)
    const [exportSections, setExportSections] = useState<Set<string>>(new Set(['accounts', 'watchHistory', 'library', 'vault', 'failover', 'settings', 'notes']))
    const [importSections, setImportSections] = useState<Set<string>>(new Set(['accounts', 'watchHistory', 'library', 'vault', 'failover', 'settings', 'notes']))

    const toggleExportSection = (key: string) => {
        setExportSections(prev => {
            const next = new Set(prev)
            if (next.has(key)) next.delete(key)
            else next.add(key)
            return next
        })
    }

    const toggleImportSection = (key: string) => {
        setImportSections(prev => {
            const next = new Set(prev)
            if (next.has(key)) next.delete(key)
            else next.add(key)
            return next
        })
    }

    const resetFileInput = () => {
        if (fileInputRef.current) {
            fileInputRef.current.value = ''
        }
    }

    const buildImportPreview = (data: Record<string, unknown>, file: File, watchDiff?: WatchHistoryImportDiff): ImportPreview => {
        const errors: string[] = []
        const warnings: string[] = []
        const incomingAccounts = getPreviewAccounts(data)
        const savedAddons = getPreviewSavedAddons(data)
        const profiles = getPreviewProfiles(data)
        const failoverRules = getPreviewFailoverRules(data)
        const accountStates = data?.accountStates && typeof data.accountStates === 'object'
            ? Object.keys(data.accountStates).length
            : 0
        const vaultKeys = data?.vault !== undefined ? asArray(data.vault).length : 'N/A'
        const changelog = asArray(data?.changelog).length
        const settings = data?.settings && typeof data.settings === 'object'
            ? Object.keys(data.settings).length
            : 0
        const watchEvents = Array.isArray(data?.watchEvents) ? data.watchEvents.length : 0
        const deletedWatchEvents = data?.deletedWatchEvents && typeof data.deletedWatchEvents === 'object' && !Array.isArray(data.deletedWatchEvents)
            ? Object.keys(data.deletedWatchEvents).length
            : 0
        const hasWatchSnapshot = data?.watchSnapshot && typeof data.watchSnapshot === 'object' && !Array.isArray(data.watchSnapshot)
            ? 1
            : 0
        const matchingAccounts = incomingAccounts.filter((incoming) =>
            accounts.some(a => {
                const inc = incoming as Record<string, unknown>
                return a.id === inc.id || (!!a.email && typeof inc.email === 'string' && !!inc.email && a.email.toLowerCase() === inc.email.toLowerCase())
            })
        ).length
        const missingCredentials = (incomingAccounts as Record<string, unknown>[]).filter((incoming) => !incoming.authKey).length
        const invalidSavedAddonUrls = (savedAddons as Record<string, unknown>[]).filter((addon) => {
            if (!addon?.installUrl) return true
            try {
                const parsed = new URL(addon.installUrl as string)
                return !['http:', 'https:'].includes(parsed.protocol)
            } catch {
                return true
            }
        }).length

        const recognizedTotal =
            incomingAccounts.length +
            savedAddons.length +
            profiles.length +
            failoverRules.length +
            accountStates +
            (typeof vaultKeys === 'number' ? vaultKeys : 0) +
            changelog +
            settings +
            watchEvents +
            deletedWatchEvents +
            hasWatchSnapshot

        if (recognizedTotal === 0 && data.accounts === undefined) {
            errors.push('No recognizable AIOManager data was found in this JSON file.')
        }
        if (data.accounts === undefined) {
            warnings.push('This backup does not include accounts; it may only restore library data, settings, or diagnostics.')
        }
        if (missingCredentials > 0) {
            warnings.push(`${missingCredentials} account${missingCredentials !== 1 ? 's are' : ' is'} missing auth keys and may need to be re-authenticated after import.`)
        }
        if (invalidSavedAddonUrls > 0) {
            warnings.push(`${invalidSavedAddonUrls} saved addon${invalidSavedAddonUrls !== 1 ? 's have' : ' has'} invalid install URLs and will be skipped.`)
        }
        if (settings > 0) {
            warnings.push('Imported settings can update theme, privacy mode, library view, and custom themes.')
        }
        if (!data?.version) {
            warnings.push('This backup has no version marker; the importer will use compatibility recovery where possible.')
        }
        if (watchDiff && watchDiff.invalidIdEvents > 0) {
            warnings.push(`${watchDiff.invalidIdEvents} watch event${watchDiff.invalidIdEvents !== 1 ? 's have' : ' has'} no valid id and may not import as expected.`)
        }

        return {
            hasAccounts: data.accounts !== undefined,
            fileName: file.name,
            sizeLabel: formatFileSize(file.size),
            version: typeof data?.version === 'string' ? data.version : undefined,
            exportedAt: typeof data?.exportedAt === 'string' ? data.exportedAt : undefined,
            counts: {
                accounts: incomingAccounts.length,
                matchingAccounts,
                savedAddons: savedAddons.length,
                profiles: profiles.length,
                failoverRules: failoverRules.length,
                accountStates,
                vaultKeys,
                changelog,
                settings,
                watchEvents,
                watchHistory: watchDiff,
            },
            warnings,
            errors,
        }
    }

    const handleExport = () => {
        setExportSections(new Set(['accounts', 'watchHistory', 'library', 'vault', 'failover', 'settings', 'notes']))
        setShowExportDialog(true)
    }

    const downloadBackupJson = (json: string) => {
        const blob = new Blob([json], { type: 'application/json' })
        const url = URL.createObjectURL(blob)
        const now = new Date()
        const timestamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`

        const a = document.createElement('a')
        a.href = url
        a.download = `AIOManager-Backup-${timestamp}.json`
        document.body.appendChild(a)
        a.click()
        document.body.removeChild(a)
        URL.revokeObjectURL(url)
    }

    // Full current-state copy before an import; the preview dialog stays open.
    const handleDownloadSafetyCopy = async () => {
        setSafetyExporting(true)
        try {
            const json = await exportAccounts(true, new Set(BACKUP_SECTIONS.map(s => s.key)))
            downloadBackupJson(json)
            toast({ title: 'Safety copy downloaded', description: 'Your current data was saved as a backup file.' })
        } catch (error) {
            if (import.meta.env.DEV) console.error('Safety export failed:', error)
            toast({ variant: 'destructive', title: 'Export Failed', description: 'Could not download a safety copy.' })
        } finally {
            setSafetyExporting(false)
        }
    }

    const handleConfirmExport = async () => {
        setExporting(true)
        try {
            const json = await exportAccounts(true, exportSections)
            downloadBackupJson(json)
            toast({ title: 'Export Complete', description: 'Data downloaded.' })
            setShowExportDialog(false)
        } catch (error) {
            if (import.meta.env.DEV) console.error('Export failed:', error)
            toast({ variant: 'destructive', title: 'Export Failed', description: 'Could not export data.' })
        } finally {
            setExporting(false)
        }
    }

    const handleImportClick = () => {
        fileInputRef.current?.click()
    }

    const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0]
        if (!file) return

        if (file.size > 100 * 1024 * 1024) {
            toast({ variant: 'destructive', title: 'File Too Large', description: 'Import file must be under 100MB.' })
            resetFileInput()
            return
        }

        if (file.type !== 'application/json' && !file.name.endsWith('.json')) {
            toast({ variant: 'destructive', title: 'Invalid File', description: 'Select a valid JSON file.' })
            resetFileInput()
            return
        }

        try {
            const text = await file.text()
            let data: Record<string, unknown>
            try {
                data = JSON.parse(text) as Record<string, unknown>
            } catch {
                throw new Error('Invalid JSON format for import')
            }

            if (isSyncioExport(data)) {
                const { accounts: syncioAccounts, skipped } = parseSyncioExport(data)
                if (syncioAccounts.length === 0) {
                    throw new Error('No accounts with auth keys found in Syncio export')
                }
                data = {
                    accounts: syncioAccounts.map(a => ({
                        type: 'stremio',
                        authKey: a.authKey,
                        email: a.email,
                        name: a.name,
                    }))
                }
                if (skipped > 0) {
                    toast({ title: 'Syncio export detected', description: `Importing ${syncioAccounts.length} accounts, ${skipped} skipped.` })
                }
            }

            let watchDiff: WatchHistoryImportDiff | undefined
            try {
                const { useWatchEventStore } = await import('@/store/watchEventStore')
                const watchState = useWatchEventStore.getState()
                watchDiff = diffWatchHistoryImport(
                    { events: watchState.events, deletedEventKeys: watchState.deletedEventKeys },
                    data.watchEvents, data.deletedWatchEvents, data.watchSnapshot,
                )
            } catch { watchDiff = undefined }
            const preview = buildImportPreview(data, file, watchDiff)
            if (preview.errors.length > 0) {
                toast({ variant: 'destructive', title: 'Import Blocked', description: preview.errors[0] })
                return
            }
            setPendingImport({ data, preview })
            setImportAccountMode('merge')
            setImportSections(new Set(['accounts', 'watchHistory', 'library', 'vault', 'failover', 'settings', 'notes']))
        } catch (error) {
            if (import.meta.env.DEV) console.error('Import preview failed:', error)
            toast({ variant: 'destructive', title: 'Import Failed', description: error instanceof Error ? error.message : 'Failed to read import file' })
        } finally {
            resetFileInput()
        }
    }

    const handleConfirmImport = async () => {
        if (!pendingImport) return

        setImporting(true)
        try {
            // Already parsed for the preview: filter a shallow copy (preview survives
            // a cancel) and hand the object to the importer instead of re-parsing.
            const filtered = { ...pendingImport.data }
            applySectionFilter(filtered, importSections)
            await importAccounts(filtered, false, 'merge', undefined, undefined, importAccountMode)
            await initializeAddonStore()
            const accountCount = useAccountStore.getState().accounts.length
            const restoredAccounts = importSections.has('accounts') && pendingImport.preview.hasAccounts && importAccountMode === 'restore'
            toast({ title: 'Import Successful', description: restoredAccounts ? `Account list restored: ${accountCount} accounts. Other selected data was merged.` : `Selected data merged. You now have ${accountCount} accounts; existing accounts were kept.` })
            setPendingImport(null)
        } catch (error) {
            if (import.meta.env.DEV) console.error('Import failed:', error)
            toast({ variant: 'destructive', title: 'Import Failed', description: error instanceof Error ? error.message : 'Failed to import accounts' })
        } finally {
            setImporting(false)
        }
    }

    const handleClearActivity = () => {
        setShowClearCacheConfirm(true)
    }

    const handleConfirmClearCache = async () => {
        setIsClearingCache(true)
        try {
            await clearLibraryCache()
            const { useWatchEventStore } = await import('@/store/watchEventStore')
            useWatchEventStore.getState().reset()
            invalidate()
            setShowClearCacheConfirm(false)
            toast({ title: 'Activity Cleared', description: 'Watch history cache and event log have been cleared. Sync to rebuild.' })
        } catch (error) {
            if (import.meta.env.DEV) console.error('Clear history cache failed:', error)
            toast({ variant: 'destructive', title: 'Clear Failed', description: 'Could not clear the history cache. Nothing was removed.' })
        } finally {
            setIsClearingCache(false)
        }
    }

    // Per-page section stacks, shared by the phone drill-in pages and the desktop tabs.
    const renderAccountSyncSections = () => (
        <>
            <NoticesReveal show={isDesktop && noticesVisible} className="mb-0">
                <div className="pb-4 sm:pb-6">
                    <div data-settings-anchor="account-notices" className={sectionAnchorClass('account-notices')}>
                        <AccountNoticesList heading={sectionHeading(NOTICES_TITLE)} />
                    </div>
                </div>
            </NoticesReveal>
            <div data-settings-anchor="sync-identity" className={sectionAnchorClass('sync-identity')}>
                {sectionHeading('Sync identity')}
                <AccountSection />
            </div>
            <div data-settings-anchor="sync-connections" className={cn(sectionAnchorClass('sync-connections'), 'empty:hidden')}>
                {hasSyncedAddons && (
                    <>
                        {sectionHeading('Sync connections')}
                        <SyncSummarySection />
                    </>
                )}
            </div>
            <div data-settings-anchor="backup-restore" className={sectionAnchorClass('backup-restore')}>
                <div data-theme-part="panel" className="flex flex-col justify-between gap-4 sm:gap-5 rounded-[1.75rem] border border-border/45 bg-card/80 p-4 sm:p-5 lg:p-6 shadow-sm md:flex-row md:items-center">
                    <div className="flex flex-1 items-start gap-4">
                        <div className="space-y-1">
                            <h3 className="text-base font-semibold">Backup & Restore</h3>
                            <p className="text-sm text-muted-foreground max-w-md">
                                Export your configuration to a JSON file, or restore a saved backup.
                            </p>
                        </div>
                    </div>
                    <div className="grid shrink-0 grid-cols-2 gap-2 sm:flex [&>*:last-child:nth-child(odd)]:col-span-2">
                        <Button variant="outline" onClick={handleExport} disabled={exporting} className="w-full gap-2 sm:w-auto">
                            <Download className="h-4 w-4" />
                            {exporting ? 'Exporting...' : 'Export'}
                        </Button>
                        <Button variant="outline" onClick={handleImportClick} disabled={importing} className="w-full gap-2 sm:w-auto">
                            <Upload className="h-4 w-4" />
                            {importing ? 'Importing...' : 'Import'}
                        </Button>
                    </div>
                </div>
                <input
                    ref={fileInputRef}
                    type="file"
                    accept=".json,application/json"
                    onChange={handleFileChange}
                    className="hidden"
                />
            </div>

            <div data-settings-anchor="about" className={sectionAnchorClass('about')}>
                <div data-theme-part="panel" className="flex flex-col gap-4 rounded-[1.75rem] border border-border/45 bg-card/80 p-4 shadow-sm sm:flex-row sm:items-center sm:justify-between sm:p-5 lg:p-6">
                    <div className="flex items-center gap-3">
                        <div>
                            <h3 className="text-base font-semibold">About</h3>
                            <p className="text-xs lg:text-sm text-muted-foreground">Version & build information</p>
                        </div>
                    </div>
                    <div className="flex items-center gap-6 text-sm">
                        <div>
                            <p className="text-xs text-muted-foreground">Version</p>
                            <p className="mt-1 font-medium">{__BUILD_VERSION__}</p>
                        </div>
                        <Tooltip content="Click to copy the build identifier" side="top">
                            <button
                                type="button"
                                onClick={async () => {
                                    if (await copyToClipboard(__BUILD_COMMIT__)) {
                                        toast({ title: 'Copied', description: 'Build identifier copied to clipboard.' })
                                    } else {
                                        toast({ variant: 'destructive', title: 'Could not copy build identifier' })
                                    }
                                }}
                                className="rounded-md text-left transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-4 focus-visible:ring-offset-card"
                                data-theme-part="inline-action"
                                aria-label="Copy build identifier"
                            >
                                <span className="block text-xs text-muted-foreground">Build</span>
                                <span className="mt-1 block font-mono font-medium">{__BUILD_COMMIT__.slice(0, 7)}</span>
                            </button>
                        </Tooltip>
                    </div>
                </div>
            </div>
        </>
    )

    const renderAppearancePrivacySections = () => (
        <>
            <div data-settings-anchor="themes" className={sectionAnchorClass('themes')}>
                {sectionHeading('Theme')}
                <Suspense fallback={<div className="h-40 animate-pulse rounded-2xl bg-muted/30" />}>
                    <ThemeSectionBoundary theme={theme} setTheme={setTheme} onReady={markThemeSectionMounted} />
                </Suspense>
            </div>

            <div data-settings-anchor="privacy-mode" className={sectionAnchorClass('privacy-mode')}>
                {sectionHeading('Privacy mode')}
                <SettingsGroup>
                    <SettingsRow
                        icon={EyeOff}
                        label="Privacy mode"
                        htmlFor="privacy-mode"
                        trailing={
                            <Switch
                                id="privacy-mode"
                                checked={isPrivacyModeEnabled}
                                onCheckedChange={togglePrivacyMode}
                            />
                        }
                    />
                    <AnimatePresence initial={false}>
                        {isPrivacyModeEnabled && (
                            <m.div
                                initial={{ height: 0, opacity: 0 }}
                                animate={{ height: 'auto', opacity: 1 }}
                                exit={{ height: 0, opacity: 0 }}
                                transition={{ duration: 0.36, ease: [0.38, 0.8, 0.32, 1.07] }}
                                className="overflow-hidden"
                            >
                                <Suspense fallback={<LazySectionFallback />}>
                                    <SectionReady onReady={markLazySectionMounted} />
                                    <PrivacyControls
                                        namesLevel={privacyLevelNames}
                                        urlsLevel={privacyLevelUrls}
                                        profilesLevel={privacyLevelProfiles}
                                        emailLevel={privacyLevelEmail}
                                        onChange={setPrivacyOption}
                                    />
                                </Suspense>
                            </m.div>
                        )}
                    </AnimatePresence>
                    <SettingsGroupFooter>
                        Control how sensitive data appears across AIOManager
                    </SettingsGroupFooter>
                </SettingsGroup>
            </div>

        </>
    )

    const renderKeysSections = () => (
        <Suspense fallback={<LazySectionFallback />}>
            <SectionReady onReady={markLazySectionMounted} />
            <div data-settings-anchor="metadata-integrations" className={sectionAnchorClass('metadata-integrations')}>
                <IntegrationsSection />
            </div>

            <div data-settings-anchor="api-keys" className={sectionAnchorClass('api-keys')}>
                <ApiKeysSection />
            </div>
        </Suspense>
    )

    const renderUpdatesActivitySections = () => (
        <>
            <div data-settings-anchor="auto-update" className={sectionAnchorClass('auto-update')}>
                {sectionHeading('Auto-update')}
                <AutoUpdateSection />
            </div>

            <div data-settings-anchor="live-activity" className={sectionAnchorClass('live-activity')}>
                {sectionHeading('Live activity refresh')}
                <SettingsGroup>
                    <SettingsRow
                        icon={Activity}
                        label="Live activity refresh"
                        htmlFor="live-activity"
                        trailing={
                            <Switch
                                id="live-activity"
                                checked={liveActivity}
                                onCheckedChange={setLiveActivity}
                            />
                        }
                    />
                    <SettingsGroupFooter>
                        {liveActivity
                            ? (accounts.length > 10
                                ? <span className="text-warning/80">You have {accounts.length} accounts. Live refresh will send ~{accounts.length} requests to Stremio every 60 seconds ({accounts.length * 60} requests/hour). This may trigger rate limits.</span>
                                : <>Refresh progress every minute while Activity is open. Each refresh sends 1 request per account to Stremio. With {accounts.length} account{accounts.length !== 1 ? 's' : ''}, that's ~{accounts.length} requests every 60 seconds.</>
                            )
                            : 'Refresh progress every minute while Activity is open'}
                    </SettingsGroupFooter>
                </SettingsGroup>
            </div>

            <div data-settings-anchor="monitoring-alerts" className={sectionAnchorClass('monitoring-alerts')}>
                <NotificationsSection />
            </div>

            <div data-settings-anchor="history-cache" className={sectionAnchorClass('history-cache')}>
                {sectionHeading('History cache')}
                <SettingsGroup>
                    <SettingsRow
                        icon={Trash2}
                        label="Clear history cache"
                        trailing={
                            <Button variant="outline" onClick={handleClearActivity} className="h-8 shrink-0 gap-2 px-3 text-xs">
                                <Trash2 className="h-4 w-4" />
                                Clear Cache
                            </Button>
                        }
                    />
                    <SettingsGroupFooter>
                        Clear local activity and watch events. Sync again to rebuild the cache from your accounts.
                    </SettingsGroupFooter>
                </SettingsGroup>
            </div>
        </>
    )

    const renderDevicesMaintenanceSections = () => (
        <Suspense fallback={<LazySectionFallback />}>
            <SectionReady onReady={markLazySectionMounted} />
            {installable && (
                <div data-settings-anchor="install-app" className={sectionAnchorClass('install-app')}>
                    {sectionHeading('Install the app')}
                    <InstallAppCard />
                </div>
            )}

            <div data-settings-anchor="remembered-devices" className={sectionAnchorClass('remembered-devices')}>
                <RememberedDevicesSection />
            </div>

            <div data-settings-anchor="sync-diagnostics" className={sectionAnchorClass('sync-diagnostics')}>
                {sectionHeading('Diagnostics')}
                <SyncDiagnostics />
            </div>

            <div data-settings-anchor="repair-recovery" className={sectionAnchorClass('repair-recovery')}>
                {sectionHeading('Repair')}
                <AutopilotSafety />
                <RepairTools />
            </div>
        </Suspense>
    )

    const renderDangerZoneSections = () => (
        <Suspense fallback={<LazySectionFallback />}>
            <SectionReady onReady={markLazySectionMounted} />
            <div data-settings-anchor="danger-zone" className={sectionAnchorClass('danger-zone')}>
                <DangerZone />
            </div>
        </Suspense>
    )

    // The page sections render as ONE tree for the selected page regardless of
    // breakpoint; only the navigation chrome above swaps (tab bar vs home list
    // or back header), so crossing lg never remounts the page or loses input.
    const selectedPage = resolveSelectedPage(hash, isDesktop)

    return (
        <div className="min-w-0" style={{ '--settings-scroll-clear': `${headerHeight + 16}px` } as CSSProperties}>
            <DashboardEntry className="mb-3 ml-auto flex w-fit" />
            {isDesktop && <h1 className="sr-only">Settings</h1>}
            <Tabs value={activeTab} onValueChange={handleTabChange} className="w-full">
            {isDesktop ? (
                    <div className="mb-6">
                        <div className="flex items-stretch gap-3">
                            <div className="relative min-w-0 max-w-fit flex-1">
                                <TabsList ref={tabStripRef} onScroll={updateStripScroll} className="w-full min-w-0 flex-nowrap overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                                    {SETTINGS_TABS.map(tab => {
                                        const Icon = tab.icon
                                        return (
                                            <TabsTrigger
                                                key={tab.id}
                                                value={tab.id}
                                                className={cn(
                                                    'h-8 px-3.5 text-xs',
                                                    tab.id === 'danger-zone' ? '[&_svg]:text-destructive' : undefined,
                                                )}
                                            >
                                                <Icon className="h-3.5 w-3.5" />
                                                {SETTINGS_TAB_SHORT_LABELS[tab.id]}
                                            </TabsTrigger>
                                        )
                                    })}
                                </TabsList>
                                <span aria-hidden className={cn('pointer-events-none absolute inset-y-px left-px w-12 rounded-l-2xl bg-gradient-to-r from-card from-40% to-transparent transition-opacity', stripScroll.left ? 'opacity-100' : 'opacity-0')} />
                                <span aria-hidden className={cn('pointer-events-none absolute inset-y-px right-px w-12 rounded-r-2xl bg-gradient-to-l from-card from-40% to-transparent transition-opacity', stripScroll.right ? 'opacity-100' : 'opacity-0')} />
                                {stripScroll.left && (
                                    <button
                                        type="button"
                                        aria-label="Scroll settings tabs left"
                                        onClick={() => tabStripRef.current?.scrollBy({ left: -180, behavior: 'smooth' })}
                                        className="absolute left-0.5 top-1/2 z-10 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-full border border-border/50 bg-card shadow-sm hover:bg-muted/50"
                                    >
                                        <ChevronLeft className="h-3.5 w-3.5" aria-hidden />
                                    </button>
                                )}
                                {stripScroll.right && (
                                    <button
                                        type="button"
                                        aria-label="Scroll settings tabs right"
                                        onClick={() => tabStripRef.current?.scrollBy({ left: 180, behavior: 'smooth' })}
                                        className="absolute right-0.5 top-1/2 z-10 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-full border border-border/50 bg-card shadow-sm hover:bg-muted/50"
                                    >
                                        <ChevronRight className="h-3.5 w-3.5" aria-hidden />
                                    </button>
                                )}
                            </div>
                            <div className="ml-auto flex shrink-0 items-center rounded-2xl border border-border/40 bg-card p-1.5 shadow-sm">
                                <SettingsSearch compact className="w-56" popoverClassName="left-auto right-0 w-[22rem]" onNavigate={handleSearchNavigate} />
                            </div>
                        </div>
                    </div>
            ) : noticesOpen ? (
                <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                        <button
                            type="button"
                            onClick={closeNotices}
                            aria-label="Back to settings"
                            className="flex h-11 min-w-[64px] items-center gap-0.5 rounded-full pl-1 pr-1.5 text-sm font-semibold text-primary transition-colors hover:bg-primary/10"
                        >
                            <ChevronLeft className="h-4 w-4" aria-hidden />
                            Settings
                        </button>
                        <h1 ref={noticesHeadingRef} tabIndex={-1} className="min-w-0 flex-1 truncate text-center text-base font-bold outline-none">{NOTICES_TITLE}</h1>
                        <span className="min-w-[64px]" aria-hidden />
                    </div>
                    <div className="mt-4">
                        <AccountNoticesList />
                    </div>
                </div>
            ) : selectedPage === null ? (
                <div className="min-w-0">
                    <div className="mb-4 flex items-baseline gap-2">
                        <h1 className="text-page-title">Settings</h1>
                        <span className="text-xs font-medium text-muted-foreground">v{__BUILD_VERSION__}</span>
                    </div>
                    <ToolbarShell className="w-full p-3 min-h-16" contentClassName="w-full">
                        <SettingsSearch className="w-full" onNavigate={handleSearchNavigate} onQueryChange={setRowQuery} />
                    </ToolbarShell>
                    <SettingsRootList
                        activePage={page}
                        onSelect={navigateToPage}
                        filterPages={filterPages}
                        className="mt-4"
                        afterCard={<NoticesReveal show={!filterPages && noticesVisible}><AccountNoticesRootRow ref={noticesRowRef} onOpen={openNotices} /></NoticesReveal>}
                    />
                </div>
            ) : (
                <div className="flex items-center gap-1.5">
                    <button
                        type="button"
                        onClick={handleBackToRoot}
                        aria-label="Back to settings"
                        className="flex h-11 min-w-[64px] items-center gap-0.5 rounded-full pl-1 pr-1.5 text-sm font-semibold text-primary transition-colors hover:bg-primary/10"
                    >
                        <ChevronLeft className="h-4 w-4" aria-hidden />
                        Settings
                    </button>
                    <h1 className="min-w-0 flex-1 truncate text-center text-base font-bold">{SETTING_PAGE_LABELS[selectedPage]}</h1>
                    <span className="min-w-[64px]" aria-hidden />
                </div>
            )}

            {selectedPage !== null && (
                <div className="mt-4 min-w-0 space-y-4 sm:space-y-6">
                    {selectedPage === 'account-sync' && renderAccountSyncSections()}
                    {selectedPage === 'appearance-privacy' && renderAppearancePrivacySections()}
                    {selectedPage === 'keys' && renderKeysSections()}
                    {selectedPage === 'updates-activity' && renderUpdatesActivitySections()}
                    {selectedPage === 'devices-maintenance' && renderDevicesMaintenanceSections()}
                    {selectedPage === 'danger-zone' && renderDangerZoneSections()}
                </div>
            )}
            </Tabs>

            <AlertDialog
                open={!!pendingImport}
                onOpenChange={(open: boolean) => {
                    if (!open && !importing) setPendingImport(null)
                }}
            >
                <AlertDialogContent className="max-h-[88vh] w-[95vw] overflow-x-hidden overflow-y-auto sm:w-full sm:max-w-xl [&>*]:min-w-0">
                    <AlertDialogHeader>
                        <AlertDialogTitle className="flex items-center gap-2">
                            <FileJson className="h-5 w-5 text-primary" />
                            Preview Import
                        </AlertDialogTitle>
                        <AlertDialogDescription>
                            Review the backup contents before applying changes to this device.
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    {pendingImport && (
                        <div className="w-full min-w-0 max-w-full space-y-4 overflow-x-hidden px-4 pb-5 sm:px-6">
                            <div data-theme-part="panel" className="min-w-0 rounded-2xl border border-border/40 bg-muted/20 p-3 text-sm">
                                <div className="flex min-w-0 items-start justify-between gap-3">
                                    <div className="min-w-0">
                                        <p className="truncate font-medium text-foreground">{pendingImport.preview.fileName}</p>
                                        <p className="text-xs text-muted-foreground">
                                            {pendingImport.preview.sizeLabel}
                                            {pendingImport.preview.version ? ` / v${pendingImport.preview.version}` : ''}
                                            {pendingImport.preview.exportedAt ? ` / ${new Date(pendingImport.preview.exportedAt).toLocaleString()}` : ''}
                                        </p>
                                    </div>
                                    <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-success" />
                                </div>
                            </div>

                            <div className="grid min-w-0 grid-cols-2 gap-2 text-xs sm:grid-cols-3">
                                {[
                                    ['Accounts', pendingImport.preview.counts.accounts],
                                    ['Saved Addons', pendingImport.preview.counts.savedAddons],
                                    ['Profiles', pendingImport.preview.counts.profiles],
                                    ['Autopilot Rules', pendingImport.preview.counts.failoverRules],
                                    ['Vault Keys', pendingImport.preview.counts.vaultKeys],
                                    ['Settings', pendingImport.preview.counts.settings],
                                ].map(([label, count]) => (
                                    <div key={label} data-theme-part="panel" className="min-w-0 overflow-hidden rounded-xl border border-border/35 bg-background/60 p-3">
                                        <p className="text-base font-semibold tabular-nums text-foreground">{count}</p>
                                        <p className="break-words text-muted-foreground">{label}</p>
                                    </div>
                                ))}
                            </div>

                            <div data-theme-part="panel" className="min-w-0 max-w-full break-words rounded-2xl border border-border/35 bg-background/50 p-3 text-xs tabular-nums text-muted-foreground [&_p]:break-words">
                                <p>
                                    {pendingImport.preview.counts.matchingAccounts} account{pendingImport.preview.counts.matchingAccounts !== 1 ? 's' : ''} appear to match existing local accounts by ID or email.
                                </p>
                                {(pendingImport.preview.counts.accountStates > 0 || pendingImport.preview.counts.changelog > 0 || pendingImport.preview.counts.watchEvents > 0) && (
                                    <p className="mt-1">
                                        Also includes {pendingImport.preview.counts.accountStates} account state record{pendingImport.preview.counts.accountStates !== 1 ? 's' : ''}, {pendingImport.preview.counts.changelog} changelog entr{pendingImport.preview.counts.changelog !== 1 ? 'ies' : 'y'}{pendingImport.preview.counts.watchHistory ? '' : `, and ${pendingImport.preview.counts.watchEvents} watch event${pendingImport.preview.counts.watchEvents !== 1 ? 's' : ''}`}.
                                    </p>
                                )}
                                {pendingImport.preview.counts.watchHistory && (pendingImport.preview.counts.watchHistory.newEvents + pendingImport.preview.counts.watchHistory.backfillMerges + pendingImport.preview.counts.watchHistory.alreadyPresent + pendingImport.preview.counts.watchHistory.invalidIdEvents + pendingImport.preview.counts.watchHistory.newTombstoneStamps > 0 || pendingImport.preview.counts.watchHistory.snapshotWillReplace) && (
                                    <p className="mt-1">
                                        Watch history: {pendingImport.preview.counts.watchHistory.newEvents} new watch event{pendingImport.preview.counts.watchHistory.newEvents !== 1 ? 's' : ''}, {pendingImport.preview.counts.watchHistory.backfillMerges} existing backfill events to merge, {pendingImport.preview.counts.watchHistory.alreadyPresent} already present, {pendingImport.preview.counts.watchHistory.invalidIdEvents} with missing or invalid IDs, {pendingImport.preview.counts.watchHistory.newTombstoneStamps} new deletion stamps{pendingImport.preview.counts.watchHistory.snapshotWillReplace ? '; the watch snapshot will be replaced' : '; the watch snapshot will be kept'}. Counts are as of file selection; local changes before confirming can shift them.
                                    </p>
                                )}
                            </div>

                            <div className="min-w-0 space-y-1.5">
                                <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                                    <p className="min-w-0 text-xs font-semibold text-muted-foreground">Select what to import</p>
                                    <div className="flex shrink-0 gap-2">
                                        <button type="button" data-theme-part="button" onClick={() => setImportSections(new Set(BACKUP_SECTIONS.map(s => s.key)))} className="text-xs text-primary hover:underline">Select All</button>
                                        <button type="button" data-theme-part="button" onClick={() => setImportSections(new Set())} className="text-xs text-muted-foreground hover:underline">Clear</button>
                                    </div>
                                </div>
                                <div className="grid min-w-0 grid-cols-1 gap-1.5 sm:grid-cols-2 [&>*]:min-w-0">
                                    {BACKUP_SECTIONS.map(section => (
                                        <BackupSectionRow
                                            key={section.key}
                                            section={section}
                                            isSelected={importSections.has(section.key)}
                                            onToggle={() => toggleImportSection(section.key)}
                                        />
                                    ))}
                                </div>
                            </div>

                            {pendingImport.preview.hasAccounts && importSections.has('accounts') && (
                                <fieldset className="min-w-0 space-y-2 rounded-xl border border-border/35 p-3 text-sm">
                                    <legend className="px-1 font-medium">Account list</legend>
                                    <label className="flex min-w-0 items-start gap-2">
                                        <input type="radio" name="backup-account-mode" value="merge" checked={importAccountMode === 'merge'} onChange={() => setImportAccountMode('merge')} disabled={importing} className="mt-1 shrink-0" />
                                        <span className="min-w-0 break-words">Merge accounts <span className="block break-words text-xs text-muted-foreground">Keep existing accounts and add or update accounts from this file. The file count is not the final total.</span></span>
                                    </label>
                                    <label className="flex min-w-0 items-start gap-2">
                                        <input type="radio" name="backup-account-mode" value="restore" checked={importAccountMode === 'restore'} onChange={() => setImportAccountMode('restore')} disabled={importing} className="mt-1 shrink-0" />
                                        <span className="min-w-0 break-words">Restore account list <span className="block break-words text-xs text-muted-foreground">Replace your current {accounts.length} accounts with the {pendingImport.preview.counts.accounts} accounts in this file. Accounts absent from the file will be removed from AIOManager and this change will sync to your other devices. Other selected data is merged.</span></span>
                                    </label>
                                </fieldset>
                            )}

                            {pendingImport.preview.warnings.length > 0 && (
                                <div data-theme-tone="status" data-theme-part="panel" className="min-w-0 space-y-2 rounded-2xl border border-warning/25 bg-warning/10 p-3">
                                    <p className="flex items-center gap-2 text-xs font-semibold text-warning">
                                        <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                                        Import notes
                                    </p>
                                    <ul className="space-y-1 text-xs text-muted-foreground">
                                        {pendingImport.preview.warnings.map((warning) => (
                                            <li key={warning} className="min-w-0 break-words">- {warning}</li>
                                        ))}
                                    </ul>
                                </div>
                            )}
                        </div>
                    )}
                    <AlertDialogFooter className="flex min-w-0 flex-col-reverse flex-wrap gap-3 px-4 pb-4 pt-0 sm:flex-row sm:items-center sm:justify-between [&_button]:min-w-0 [&_button]:w-full sm:[&_button]:w-auto">
                        <Button
                            type="button"
                            variant="outline"
                            onClick={handleDownloadSafetyCopy}
                            disabled={importing || safetyExporting}
                            className="surface-raised phone-target h-11 rounded-full gap-2"
                        >
                            <Download className="h-4 w-4" />
                            {safetyExporting ? 'Downloading...' : 'Download current backup first'}
                        </Button>
                        <div className="flex w-full flex-col-reverse gap-3 sm:w-auto sm:flex-row sm:items-center">
                            <AlertDialogCancel disabled={importing} className="phone-target">Cancel</AlertDialogCancel>
                            <Button
                                type="button"
                                onClick={handleConfirmImport}
                                disabled={importing || importSections.size === 0}
                                className="phone-target h-11 rounded-full"
                            >
                                {importing ? 'Importing...' : importAccountMode === 'restore' && importSections.has('accounts') && pendingImport?.preview.hasAccounts ? `Restore ${pendingImport.preview.counts.accounts} Accounts` : 'Import Backup'}
                            </Button>
                        </div>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>

            <AlertDialog open={showExportDialog} onOpenChange={(open: boolean) => { if (!exporting) setShowExportDialog(open) }}>
                <AlertDialogContent className="max-w-lg">
                    <AlertDialogHeader>
                        <AlertDialogTitle className="flex items-center gap-2">
                            <Download className="h-5 w-5 text-primary" />
                            Export Backup
                        </AlertDialogTitle>
                        <AlertDialogDescription>
                            Choose what to include in your backup file.
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <div className="space-y-3 px-6 pb-5">
                        <div className="flex items-center justify-between">
                            <p className="text-xs font-semibold text-muted-foreground">Sections</p>
                            <div className="flex gap-2">
                                <button type="button" data-theme-part="button" onClick={() => setExportSections(new Set(BACKUP_SECTIONS.map(s => s.key)))} className="text-xs text-primary hover:underline">Select All</button>
                                <button type="button" data-theme-part="button" onClick={() => setExportSections(new Set())} className="text-xs text-muted-foreground hover:underline">Clear</button>
                            </div>
                        </div>
                        <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                            {BACKUP_SECTIONS.map(section => (
                                <BackupSectionRow
                                    key={section.key}
                                    section={section}
                                    isSelected={exportSections.has(section.key)}
                                    onToggle={() => toggleExportSection(section.key)}
                                />
                            ))}
                        </div>
                    </div>
                    <AlertDialogFooter>
                        <AlertDialogCancel disabled={exporting}>Cancel</AlertDialogCancel>
                        <Button
                            type="button"
                            onClick={handleConfirmExport}
                            disabled={exporting || exportSections.size === 0}
                            className="h-11 rounded-full"
                        >
                            {exporting ? 'Exporting...' : 'Download Backup'}
                        </Button>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>

            {/* Confirmation Dialog needed for SettingsPage specifically (Clear History Cache) */}
            <ConfirmationDialog
                open={showClearCacheConfirm}
                onOpenChange={(open) => {
                    if (!open && !isClearingCache) setShowClearCacheConfirm(open)
                }}
                title="Clear history cache?"
                description="Removes cached activity and watch events on this device. Your next sync rebuilds them from your connected accounts. Nothing is deleted on Stremio or Nuvio."
                confirmText="Clear cache"
                severity="warning"
                isLoading={isClearingCache}
                onConfirm={() => { void handleConfirmClearCache() }}
            />
        </div>
    )
}
